"""Offline deployment regression checks; run: python docker/test_bootstrap.py."""

import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from bootstrap import BootstrapError, HTTP_CLIENT_NAME, HTTP_SERVER_NAME, SECRET_FILE, SECRET_KEYS, prepare, read_credentials


class BootstrapTests(unittest.TestCase):
    def test_split_services_use_private_compose_addresses(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {"ONEBOT_EVENT_PORT": "3002"}):
                credentials = prepare(directory, split_services=True)
            config = json.loads((Path(directory) / "onebot11.json").read_text(encoding="utf-8"))
            self.assertEqual(config["network"]["httpServers"][0]["host"], "0.0.0.0")
            self.assertEqual(config["network"]["httpClients"][0]["url"], "http://stream-robot:3002/onebot/event")
            before = {path.name: path.read_bytes() for path in Path(directory).iterdir()}
            self.assertEqual(read_credentials(directory), credentials)
            self.assertEqual({path.name: path.read_bytes() for path in Path(directory).iterdir()}, before)

    def test_bot_cannot_generate_missing_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(BootstrapError, "not initialized"):
                read_credentials(directory)
            self.assertEqual(list(Path(directory).iterdir()), [])

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)

    def read(self, name="onebot11.json"):
        return json.loads((self.directory / name).read_text(encoding="utf-8"))

    def write(self, name, value):
        (self.directory / name).write_text(json.dumps(value), encoding="utf-8")

    def test_first_start_creates_private_independent_connections(self):
        credentials = prepare(self.directory)
        self.assertEqual(set(credentials), set(SECRET_KEYS))
        self.assertEqual(len(set(credentials.values())), 3)
        self.assertTrue(all(len(value) >= 32 for value in credentials.values()))
        self.assertEqual(self.read(SECRET_FILE), credentials)
        network = self.read()["network"]
        server = network["httpServers"][0]
        client = network["httpClients"][0]
        self.assertEqual((server["host"], server["port"]), ("127.0.0.1", 3000))
        self.assertEqual(server["token"], credentials["NAPCAT_TOKEN"])
        self.assertEqual(client["url"], "http://127.0.0.1:3001/onebot/event")
        self.assertEqual(client["token"], credentials["ONEBOT_EVENT_TOKEN"])
        self.assertNotIn("WEBUI_TOKEN", credentials)
        webui = self.read("webui.json")
        self.assertEqual(webui["token"], credentials["NAPCAT_WEBUI_TOKEN"])
        self.assertEqual((webui["host"], webui["port"]), ("0.0.0.0", 6099))

    def test_restart_keeps_secrets_and_does_not_duplicate_adapters(self):
        first = prepare(self.directory)
        initial = self.read()
        second = prepare(self.directory)
        self.assertEqual(first, second)
        self.assertEqual(initial, self.read())
        self.assertEqual(len(self.read()["network"]["httpServers"]), 1)
        self.assertEqual(len(self.read()["network"]["httpClients"]), 1)

    def test_existing_accounts_keep_other_fields_and_adapters(self):
        custom_server = {"name": "custom", "enable": True, "host": "127.0.0.1", "port": 4000, "token": "unrelated"}
        custom_client = {"name": "other-client", "enable": False, "url": "http://example.invalid/events"}
        self.write("onebot11_123456.json", {
            "network": {
                "httpServers": [custom_server, {"name": HTTP_SERVER_NAME, "port": 9999, "extra": "keep"}],
                "httpClients": [custom_client, {"name": HTTP_CLIENT_NAME, "url": "http://old.invalid"}],
                "websocketClients": [{"name": "other-ws", "enable": False}],
                "extension": "keep-network-extension",
            },
            "parseMultMsg": True,
            "extension": {"value": "keep-top-level-extension"},
        })
        self.write("webui.json", {"host": "0.0.0.0", "token": "existing-napcat-ui-password", "port": 6099})
        credentials = prepare(self.directory)
        account = self.read("onebot11_123456.json")
        self.assertEqual(account["network"]["httpServers"][0], custom_server)
        self.assertEqual(account["network"]["httpClients"][0], custom_client)
        self.assertEqual(account["network"]["httpServers"][1]["extra"], "keep")
        self.assertEqual(account["network"]["httpServers"][1]["token"], credentials["NAPCAT_TOKEN"])
        self.assertEqual(account["network"]["httpClients"][1]["token"], credentials["ONEBOT_EVENT_TOKEN"])
        self.assertTrue(account["parseMultMsg"])
        self.assertEqual(account["extension"]["value"], "keep-top-level-extension")
        self.assertEqual(account["network"]["extension"], "keep-network-extension")
        self.assertEqual(self.read("webui.json")["token"], "existing-napcat-ui-password")
        self.assertEqual(credentials["NAPCAT_WEBUI_TOKEN"], "existing-napcat-ui-password")

    def test_webui_password_changed_after_login_is_preserved(self):
        first = prepare(self.directory)
        webui = self.read("webui.json")
        webui["token"] = "user-changed-napcat-password"
        self.write("webui.json", webui)
        original = (self.directory / "webui.json").read_bytes()
        second = prepare(self.directory)
        self.assertEqual(second["NAPCAT_WEBUI_TOKEN"], webui["token"])
        self.assertEqual(second["NAPCAT_TOKEN"], first["NAPCAT_TOKEN"])
        self.assertEqual(second["ONEBOT_EVENT_TOKEN"], first["ONEBOT_EVENT_TOKEN"])
        self.assertEqual((self.directory / "webui.json").read_bytes(), original)

    def test_corrupt_account_does_not_overwrite_any_existing_config(self):
        self.write("onebot11.json", {"parseMultMsg": True})
        path = self.directory / "onebot11_123456.json"
        path.write_text('{"secret":"do-not-disclose", BROKEN', encoding="utf-8")
        original = (self.directory / "onebot11.json").read_bytes()
        with self.assertRaises(BootstrapError) as caught:
            prepare(self.directory)
        self.assertNotIn("do-not-disclose", str(caught.exception))
        self.assertEqual((self.directory / "onebot11.json").read_bytes(), original)
        self.assertFalse((self.directory / SECRET_FILE).exists())
        self.assertIn("BROKEN", path.read_text(encoding="utf-8"))

    def test_invalid_network_shape_is_preserved(self):
        for value in ({"network": []}, {"network": {"httpClients": "invalid"}}, {"network": {"httpServers": ["invalid"]}}):
            with self.subTest(value=value):
                self.write("onebot11.json", value)
                original = (self.directory / "onebot11.json").read_bytes()
                with self.assertRaises(BootstrapError):
                    prepare(self.directory)
                self.assertEqual((self.directory / "onebot11.json").read_bytes(), original)

    def test_conflicting_listener_fails_before_writing(self):
        self.write("onebot11.json", {"network": {"httpServers": [{"name": "user-api", "enable": True, "host": "0.0.0.0", "port": 3000}]}})
        original = (self.directory / "onebot11.json").read_bytes()
        with self.assertRaisesRegex(BootstrapError, "port 3000"):
            prepare(self.directory)
        self.assertEqual((self.directory / "onebot11.json").read_bytes(), original)
        self.assertFalse((self.directory / SECRET_FILE).exists())

    def test_corrupt_secrets_are_not_rotated_or_disclosed(self):
        self.write(SECRET_FILE, {"NAPCAT_TOKEN": "do-not-disclose"})
        original = (self.directory / SECRET_FILE).read_bytes()
        with self.assertRaises(BootstrapError) as caught:
            prepare(self.directory)
        self.assertEqual((self.directory / SECRET_FILE).read_bytes(), original)
        self.assertFalse((self.directory / "onebot11.json").exists())
        self.assertNotIn("do-not-disclose", str(caught.exception))

    def test_unmapped_webui_port_or_host_fails_before_writing(self):
        for webui in ({"host": "127.0.0.1", "port": 6099, "token": "private-value"}, {"host": "0.0.0.0", "port": 6100, "token": "private-value"}):
            with self.subTest(webui=webui):
                self.write("webui.json", webui)
                original = (self.directory / "webui.json").read_bytes()
                with self.assertRaises(BootstrapError) as caught:
                    prepare(self.directory)
                self.assertNotIn("private-value", str(caught.exception))
                self.assertEqual((self.directory / "webui.json").read_bytes(), original)
                self.assertFalse((self.directory / SECRET_FILE).exists())

    def test_secrets_are_not_printed(self):
        output = io.StringIO()
        errors = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
            credentials = prepare(self.directory)
            prepare(self.directory)
        self.assertEqual(output.getvalue(), "")
        self.assertEqual(errors.getvalue(), "")
        for value in credentials.values():
            self.assertNotIn(value, output.getvalue() + errors.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
