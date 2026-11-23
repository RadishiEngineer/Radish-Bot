"""Exercise shutdown and restart boundaries without launching QQ."""

import contextlib
import io
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import supervisor


class SupervisorTests(unittest.TestCase):
    def test_bot_exit_restarts_only_bot(self):
        napcat = Mock(pid=100, poll=Mock(return_value=None))
        bot = Mock(pid=200, poll=Mock(return_value=7))
        replacement = Mock(pid=300, poll=Mock(return_value=None))
        commands = [("NapCat", ["napcat"], "/app", {}), ("Bot", ["bot"], "/opt/bot", {})]
        checks = iter([False, False, False, False, True])
        with patch.object(supervisor.subprocess, "Popen", side_effect=[napcat, bot, replacement]) as launch, \
                patch.object(supervisor, "stop_children") as stop, \
                patch.object(supervisor.time, "sleep"), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(supervisor.supervise(commands, lambda: next(checks), restart_delay=0), 0)
        self.assertEqual(launch.call_count, 3)
        self.assertEqual(launch.call_args_list[2].args[0], ["bot"])
        self.assertEqual(stop.call_args_list[0].args[0], [("Bot", bot)])
        self.assertEqual(stop.call_args_list[1].args[0], [("NapCat", napcat), ("Bot", replacement)])

    def test_bot_role_reads_credentials_without_touching_napcat(self):
        secrets = {"NAPCAT_TOKEN": "a" * 64, "ONEBOT_EVENT_TOKEN": "b" * 64, "NAPCAT_WEBUI_TOKEN": "c" * 64}
        with patch.object(supervisor, "read_credentials", return_value=secrets) as read, \
                patch.object(supervisor, "prepare") as prepare, \
                patch.object(supervisor, "prepare_bot_webui_password", return_value="d" * 40), \
                patch.object(supervisor.signal, "signal"), \
                patch.dict(os.environ, {"STREAM_ROBOT_SERVICE": "bot"}), \
                patch.object(supervisor, "supervise", return_value=0) as run:
            self.assertEqual(supervisor.main(), 0)
        read.assert_called_once()
        prepare.assert_not_called()
        commands = run.call_args.args[0]
        self.assertEqual([command[0] for command in commands], ["Bot"])
        self.assertEqual(commands[0][3]["NAPCAT_HTTP_URL"], "http://napcat:3000")
        self.assertEqual(commands[0][3]["STREAM_ROBOT_UPDATE_MODE"], "image")
        self.assertEqual(commands[0][3]["STREAM_ROBOT_WEBUI_PASSWORD"], "d" * 40)

    def test_unexpected_exit_stops_both_services(self):
        napcat = Mock(pid=100, poll=Mock(return_value=0))
        bot = Mock(pid=200, poll=Mock(return_value=None))
        commands = [("NapCat", ["napcat"], "/app", {}), ("Bot", ["bot"], "/opt/bot", {})]
        with patch.object(supervisor.subprocess, "Popen", side_effect=[napcat, bot]) as launch, \
                patch.object(supervisor, "stop_children") as stop, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(supervisor.supervise(commands, lambda: False), 1)
        self.assertEqual(launch.call_count, 2)
        self.assertTrue(all(call.kwargs["start_new_session"] for call in launch.call_args_list))
        stop.assert_called_once_with([("NapCat", napcat), ("Bot", bot)], 12)

    def test_second_service_start_failure_cleans_first(self):
        napcat = Mock(pid=100)
        commands = [("NapCat", ["napcat"], "/app", {}), ("Bot", ["bot"], "/opt/bot", {})]
        with patch.object(supervisor.subprocess, "Popen", side_effect=[napcat, FileNotFoundError()]), \
                patch.object(supervisor, "stop_children") as stop, contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(FileNotFoundError):
                supervisor.supervise(commands, lambda: False)
        stop.assert_called_once_with([("NapCat", napcat)], 12)

    def test_stop_request_returns_success(self):
        napcat, bot = Mock(pid=100), Mock(pid=200)
        commands = [("NapCat", ["napcat"], "/app", {}), ("Bot", ["bot"], "/opt/bot", {})]
        requests = iter([False, False, True])
        with patch.object(supervisor.subprocess, "Popen", side_effect=[napcat, bot]), \
                patch.object(supervisor, "stop_children") as stop, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(supervisor.supervise(commands, lambda: next(requests)), 0)
        stop.assert_called_once()

    def test_stubborn_descendants_receive_group_kill(self):
        child = Mock(pid=100, poll=Mock(return_value=0))
        calls = []
        with patch.object(supervisor.os, "killpg", create=True, side_effect=lambda pid, sig: calls.append((pid, sig))), \
                patch.object(supervisor.signal, "SIGKILL", 9, create=True):
            supervisor.stop_children([("NapCat", child)], grace_seconds=0)
        self.assertEqual(calls, [(100, signal.SIGTERM), (100, signal.SIGKILL if hasattr(signal, "SIGKILL") else 9)])
        child.wait.assert_called_once()

    def test_environment_separates_napcat_and_bot_auth(self):
        secrets = {"NAPCAT_TOKEN": "a" * 64, "ONEBOT_EVENT_TOKEN": "b" * 64, "NAPCAT_WEBUI_TOKEN": "c" * 64}
        with patch.object(supervisor, "prepare", return_value=secrets), \
                patch.object(supervisor, "prepare_bot_webui_password", return_value="d" * 40), \
                patch.object(supervisor.signal, "signal"), \
                patch.dict(os.environ, {"WEBUI_TOKEN": "old-bot-token", "MODE": "ws", "ONEBOT_URL": "old",
                                        "STREAM_ROBOT_SERVICE": "combined", "STREAM_ROBOT_WEBUI_PASSWORD": "old"}), \
                patch.object(supervisor, "supervise", return_value=0) as run:
            self.assertEqual(supervisor.main(), 0)
        commands = run.call_args.args[0]
        napcat, bot = commands
        self.assertEqual(napcat[2], "/app")
        self.assertEqual(napcat[3]["WEBUI_TOKEN"], secrets["NAPCAT_WEBUI_TOKEN"])
        self.assertNotIn("MODE", napcat[3])
        self.assertNotIn("ONEBOT_URL", napcat[3])
        self.assertNotIn("STREAM_ROBOT_WEBUI_PASSWORD", napcat[3])
        self.assertNotIn("WEBUI_TOKEN", bot[3])
        self.assertEqual(bot[3]["NAPCAT_TOKEN"], secrets["NAPCAT_TOKEN"])
        self.assertEqual(bot[3]["ONEBOT_EVENT_TOKEN"], secrets["ONEBOT_EVENT_TOKEN"])
        self.assertEqual(bot[3]["NAPCAT_HTTP_URL"], "http://127.0.0.1:3000")
        self.assertEqual(bot[3]["WEB_HOST"], "0.0.0.0")
        self.assertEqual(bot[3]["STREAM_ROBOT_WEBUI_PASSWORD"], "d" * 40)
        self.assertEqual(bot[3]["STREAM_ROBOT_SERVICE"], "combined")

    @unittest.skipUnless(os.name == "posix", "real process groups require Linux/POSIX")
    def test_real_failed_child_terminates_sibling(self):
        # A real process is used on Linux to ensure shutdown reaches the sibling.
        with tempfile.TemporaryDirectory() as temp:
            pidfile = Path(temp) / "sibling.pid"
            survivor = "import os,time,pathlib; pathlib.Path(" + repr(str(pidfile)) + ").write_text(str(os.getpid())); time.sleep(60)"
            failure = "import time; time.sleep(0.5); raise SystemExit(7)"
            commands = [("survivor", [sys.executable, "-c", survivor], temp, dict(os.environ)),
                        ("failure", [sys.executable, "-c", failure], temp, dict(os.environ))]
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(supervisor.supervise(commands, lambda: False, grace_seconds=2), 1)
            self.assertTrue(pidfile.is_file())
            with self.assertRaises(ProcessLookupError):
                os.kill(int(pidfile.read_text()), 0)


if __name__ == "__main__":
    unittest.main()
