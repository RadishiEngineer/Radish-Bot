"""Host-side update failure checks with an isolated fake Docker runner."""

import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from bootstrap import prepare


spec = importlib.util.spec_from_file_location("update_image", Path(__file__).with_name("update-image.py"))
update_image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update_image)


class ImageUpdateTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name)
        (self.project / "compose.yaml").write_text("services: {}", encoding="utf-8")
        self.data = self.project / "data" / "bot"
        self.data.mkdir(parents=True)
        self.napcat = self.project / "data" / "napcat"
        with patch.dict(os.environ, {"ONEBOT_EVENT_PORT": "3002"}):
            prepare(self.napcat, split_services=True)
        (self.data / "state.db").write_bytes(b"original-state")
        (self.project / ".env").write_bytes(b"PRIVATE_SETTING=keep-me\nSTREAM_ROBOT_IMAGE=old-image\n")
        self.commands = []
        self.old_image = "sha256:" + "a" * 64
        self.new_image = "ghcr.io/example/stream-robot@sha256:" + "b" * 64

    def runner(self, command, project, environment):
        self.commands.append((command, environment.get("STREAM_ROBOT_IMAGE")))
        if "ps" in command:
            return "bot-container"
        if "{{.Image}}" in command:
            return self.old_image
        if "{{json .Mounts}}" in command:
            return json.dumps([{"Destination": "/opt/stream-robot/data", "Source": str(self.data)}])
        if "config" in command:
            return json.dumps({"services": {"stream-robot": {"environment": {"ONEBOT_EVENT_PORT": "3002"}}}})
        if "stop" in command or "exec" in command:
            self.assertTrue((self.data / ".qq-update-hold").is_file())
        return ""

    def test_success_preserves_data_and_pins_only_bot(self):
        def health(*args, **kwargs):
            self.assertTrue((self.data / ".qq-update-hold").is_file())

        backup = update_image.update(self.new_image, self.project, runner=self.runner, health=health)
        self.assertEqual((backup / "data" / "state.db").read_bytes(), b"original-state")
        self.assertEqual((self.data / "state.db").read_bytes(), b"original-state")
        settings = (self.project / ".env").read_text(encoding="utf-8")
        self.assertIn("PRIVATE_SETTING=keep-me", settings)
        self.assertIn("STREAM_ROBOT_IMAGE=" + self.new_image, settings)
        up = [command for command, image in self.commands if "up" in command]
        self.assertEqual(len(up), 1)
        self.assertIn("--no-deps", up[0])
        self.assertEqual(up[0][-1], "stream-robot")
        self.assertFalse((self.project / ".docker-update.lock").exists())
        self.assertFalse((self.data / ".qq-update-hold").exists())
        self.assertGreater(int((self.data / ".qq-update-resumed").read_text()), 0)
        probes = [command for command, image in self.commands if "exec" in command]
        self.assertEqual(probes[0][-1], "http://stream-robot:3002/onebot/event")

    def test_failed_start_restores_data_and_previous_image(self):
        checks = []

        def health(project, environment, timeout, runner):
            checks.append(environment["STREAM_ROBOT_IMAGE"])
            if len(checks) == 1:
                self.assertTrue((self.data / ".qq-update-hold").is_file())
                (self.data / "state.db").write_bytes(b"new-incompatible-format")
                raise RuntimeError("simulated bad start")
            self.assertTrue((self.data / ".qq-update-hold").is_file())

        with self.assertRaisesRegex(RuntimeError, "previous Bot image and data restored"):
            update_image.update(self.new_image, self.project, runner=self.runner, health=health)
        self.assertEqual(checks, [self.new_image, self.old_image])
        self.assertEqual((self.data / "state.db").read_bytes(), b"original-state")
        restored_env = (self.project / ".env").read_text(encoding="utf-8")
        self.assertIn("PRIVATE_SETTING=keep-me", restored_env)
        self.assertIn("STREAM_ROBOT_IMAGE=" + self.old_image, restored_env)
        failed_data = list((self.project / ".update-backups").glob("*/failed-data/state.db"))
        self.assertEqual(failed_data[0].read_bytes(), b"new-incompatible-format")
        self.assertFalse((self.project / ".docker-update.lock").exists())
        self.assertFalse((self.data / ".qq-update-hold").exists())
        self.assertGreater(int((self.data / ".qq-update-resumed").read_text()), 0)

    def test_migration_requires_matching_napcat_adapter(self):
        with patch.dict(os.environ, {"ONEBOT_EVENT_PORT": "3001"}):
            prepare(self.napcat, split_services=True)
        with self.assertRaisesRegex(RuntimeError, "Upgrade both services"):
            update_image.update(self.new_image, self.project, runner=self.runner)
        self.assertFalse(any("stop" in command for command, _ in self.commands))

    def test_failed_signed_event_probe_rolls_back(self):
        def runner(command, project, environment):
            if "exec" in command and environment.get("STREAM_ROBOT_IMAGE") == self.new_image:
                raise RuntimeError("signed event probe failed")
            return self.runner(command, project, environment)

        with self.assertRaisesRegex(RuntimeError, "previous Bot image and data restored"):
            update_image.update(self.new_image, self.project, runner=runner, health=lambda *args, **kwargs: None)
        self.assertIn("STREAM_ROBOT_IMAGE=" + self.old_image, (self.project / ".env").read_text())

    def test_existing_lock_blocks_update_before_docker_calls(self):
        (self.project / ".docker-update.lock").mkdir()
        with self.assertRaisesRegex(RuntimeError, "Another update"):
            update_image.update(self.new_image, self.project, runner=self.runner)
        self.assertEqual(self.commands, [])
        self.assertTrue((self.project / ".docker-update.lock").exists())

    def test_mutable_tags_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "immutable"):
            update_image.update("ghcr.io/example/stream-robot:latest", self.project, runner=self.runner)
        self.assertEqual(self.commands, [])

    def test_pull_failure_keeps_running_bot_untouched(self):
        def runner(command, project, environment):
            if command[:2] == ["docker", "pull"]:
                raise RuntimeError("pull failed")
            return self.runner(command, project, environment)

        with self.assertRaisesRegex(RuntimeError, "pull failed"):
            update_image.update(self.new_image, self.project, runner=runner)
        self.assertFalse(any("stop" in command for command, image in self.commands))
        self.assertEqual((self.data / "state.db").read_bytes(), b"original-state")
        self.assertFalse((self.project / ".docker-update.lock").exists())

    def test_cancelled_start_rolls_back_before_releasing_lock(self):
        checks = []

        def health(project, environment, timeout, runner):
            checks.append(environment["STREAM_ROBOT_IMAGE"])
            if len(checks) == 1:
                raise KeyboardInterrupt()

        with self.assertRaisesRegex(RuntimeError, "previous Bot image and data restored"):
            update_image.update(self.new_image, self.project, runner=self.runner, health=health)
        self.assertEqual(checks, [self.new_image, self.old_image])
        self.assertFalse((self.project / ".docker-update.lock").exists())

    def test_candidate_ocr_failure_does_not_stop_current_bot(self):
        def runner(command, project, environment):
            if command[-2:] == ["run", "ocr:check"]:
                raise RuntimeError("candidate OCR failed")
            return self.runner(command, project, environment)

        with self.assertRaisesRegex(RuntimeError, "candidate OCR failed"):
            update_image.update(self.new_image, self.project, runner=runner)
        self.assertFalse(any("stop" in command for command, image in self.commands))
        self.assertEqual((self.data / "state.db").read_bytes(), b"original-state")

    def test_partial_stop_failure_restarts_previous_bot(self):
        def runner(command, project, environment):
            if "stop" in command:
                raise RuntimeError("stop failed after stopping Bot")
            return self.runner(command, project, environment)

        with self.assertRaisesRegex(RuntimeError, "previous Bot image and data restored"):
            update_image.update(self.new_image, self.project, runner=runner, health=lambda *args, **kwargs: None)
        starts = [(command, image) for command, image in self.commands if "up" in command]
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0][1], self.old_image)
        self.assertEqual((self.data / "state.db").read_bytes(), b"original-state")


if __name__ == "__main__":
    unittest.main()
