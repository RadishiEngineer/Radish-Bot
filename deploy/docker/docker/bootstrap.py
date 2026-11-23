"""Prepare private local OneBot connections before starting NapCat.

Only the two named adapters belong to this deployment. Other user settings and
adapters are preserved. Credentials are never written to stdout or exceptions.
"""

import json
import os
from pathlib import Path
import secrets
import tempfile


DEFAULT_CONFIG_DIR = Path("/app/napcat/config")
SECRET_FILE = "stream-robot-secrets.json"
SECRET_KEYS = ("NAPCAT_TOKEN", "ONEBOT_EVENT_TOKEN", "NAPCAT_WEBUI_TOKEN")
HTTP_SERVER_NAME = "stream-robot-http"
HTTP_CLIENT_NAME = "stream-robot-events"
NETWORK_KEYS = (
    "httpServers", "httpSseServers", "httpClients",
    "websocketServers", "websocketClients", "plugins",
)


class BootstrapError(RuntimeError):
    """An actionable startup failure that does not disclose credentials."""


def _read_object(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        raise BootstrapError(f"Cannot read valid JSON from {path.name}; repair or restore this file.") from None
    if not isinstance(value, dict):
        raise BootstrapError(f"{path.name} must contain a JSON object; the original file was preserved.")
    return value


def _validate_config(path, config):
    network = config.get("network", {})
    if not isinstance(network, dict):
        raise BootstrapError(f"{path.name}: network must be an object; the original file was preserved.")
    for key in NETWORK_KEYS:
        adapters = network.get(key, [])
        if not isinstance(adapters, list) or any(not isinstance(item, dict) for item in adapters):
            raise BootstrapError(f"{path.name}: network.{key} must be an array of objects; the original file was preserved.")
    names = [item.get("name") for item in network.get("httpServers", [])]
    client_names = [item.get("name") for item in network.get("httpClients", [])]
    if names.count(HTTP_SERVER_NAME) > 1 or client_names.count(HTTP_CLIENT_NAME) > 1:
        raise BootstrapError(f"{path.name}: duplicate managed adapter names; repair this configuration.")
    for key in ("httpServers", "httpSseServers", "websocketServers"):
        for adapter in network.get(key, []):
            if key == "httpServers" and adapter.get("name") == HTTP_SERVER_NAME:
                continue
            if adapter.get("enable") and str(adapter.get("port")) == "3000":
                host = adapter.get("host", "127.0.0.1")
                if host in ("", "127.0.0.1", "localhost", "0.0.0.0", "::", "::0"):
                    raise BootstrapError(f"{path.name}: another enabled adapter uses port 3000; change its port before starting.")


def _write_object(path, value, private=False):
    """Replace one file atomically; never leave a half-written configuration."""
    temporary_path = None
    try:
        descriptor, temporary_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
        temporary_path = Path(temporary_name)
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        if private:
            temporary_path.chmod(0o600)
        os.replace(temporary_path, path)
    except OSError:
        raise BootstrapError(f"Cannot save {path.name}; check the configuration volume permissions.") from None
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def _load_secrets(path):
    if not path.exists():
        return {key: secrets.token_urlsafe(36) for key in SECRET_KEYS}
    values = _read_object(path)
    if any(not isinstance(values.get(key), str) or len(values[key]) < (1 if key == "NAPCAT_WEBUI_TOKEN" else 16) for key in SECRET_KEYS):
        raise BootstrapError(f"{path.name} is missing valid credentials; restore it from a backup.")
    return {key: values[key] for key in SECRET_KEYS}


def _update_adapter(adapters, name, settings):
    for adapter in adapters:
        if adapter.get("name") == name:
            adapter.update(settings)
            return
    adapters.append(settings)


def _configure(config, credentials, split_services=False, event_port=3001):
    network = config.setdefault("network", {})
    for key in NETWORK_KEYS:
        network.setdefault(key, [])
    _update_adapter(network["httpServers"], HTTP_SERVER_NAME, {
        "name": HTTP_SERVER_NAME,
        "enable": True,
        "host": "0.0.0.0" if split_services else "127.0.0.1",
        "port": 3000,
        "enableCors": False,
        "enableWebsocket": False,
        "messagePostFormat": "array",
        "token": credentials["NAPCAT_TOKEN"],
        "debug": False,
    })
    _update_adapter(network["httpClients"], HTTP_CLIENT_NAME, {
        "name": HTTP_CLIENT_NAME,
        "enable": True,
        "url": f"http://{'stream-robot' if split_services else '127.0.0.1'}:{event_port}/onebot/event",
        "messagePostFormat": "array",
        "reportSelfMessage": False,
        "token": credentials["ONEBOT_EVENT_TOKEN"],
        "debug": False,
    })
    config.setdefault("musicSignUrl", "")
    config.setdefault("enableLocalFile2Url", False)
    config.setdefault("parseMultMsg", False)
    return config


def prepare(config_dir=DEFAULT_CONFIG_DIR, split_services=False):
    """Initialize persistent credentials and adapters, returning credentials.

    Existing webui.json belongs to NapCat: its current password is preserved and
    mirrored into the secrets file, including passwords changed after QQ login.
    The supervisor maps NAPCAT_WEBUI_TOKEN only into the NapCat child process.
    """
    directory = Path(config_dir)
    try:
        directory.mkdir(parents=True, exist_ok=True)
    except OSError:
        raise BootstrapError("Cannot create the NapCat configuration directory; check volume permissions.") from None

    # Validate every existing account before writing any files.
    default_path = directory / "onebot11.json"
    paths = [default_path] + sorted(directory.glob("onebot11_*.json"))
    documents = []
    for path in paths:
        config = _read_object(path) if path.exists() else {}
        _validate_config(path, config)
        documents.append((path, config))
    secret_path = directory / SECRET_FILE
    credentials = _load_secrets(secret_path)
    raw_event_port = os.environ.get("ONEBOT_EVENT_PORT", "") or "3001"
    if not raw_event_port.isascii() or not raw_event_port.isdecimal() or not 1 <= int(raw_event_port) <= 65535:
        raise BootstrapError("ONEBOT_EVENT_PORT must be a valid port number.")
    event_port = int(raw_event_port)
    webui_path = directory / "webui.json"
    if webui_path.exists():
        webui = _read_object(webui_path)
        if webui.get("host", "0.0.0.0") != "0.0.0.0" or webui.get("port", 6099) != 6099:
            raise BootstrapError("webui.json must listen on 0.0.0.0:6099 for the container port mapping; update that file first.")
        if not isinstance(webui.get("token"), str) or not webui["token"]:
            raise BootstrapError("webui.json is missing its NapCat login password; repair that file first.")
        credentials["NAPCAT_WEBUI_TOKEN"] = webui["token"]
    else:
        webui = {"host": "0.0.0.0", "port": 6099, "prefix": "", "token": credentials["NAPCAT_WEBUI_TOKEN"], "loginRate": 3}

    # Create webui.json before upstream extraction can copy its default token.
    _write_object(secret_path, credentials, private=True)
    if not webui_path.exists():
        _write_object(webui_path, webui, private=True)
    for path, config in documents:
        updated = _configure(config, credentials, split_services=split_services, event_port=event_port)
        _write_object(path, updated, private=True)
    return credentials


def read_credentials(config_dir=DEFAULT_CONFIG_DIR):
    """Bot containers only read credentials created by the NapCat container."""
    path = Path(config_dir) / SECRET_FILE
    if not path.is_file():
        raise BootstrapError("NapCat credentials are not initialized; start the NapCat service first.")
    return _load_secrets(path)


def prepare_bot_webui_password(data_dir):
    """Keep the dashboard login in the Bot-only data volume."""
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "webui-auth.json"
    if path.is_symlink():
        raise BootstrapError("webui-auth.json must be a regular file.")
    if path.exists():
        password = _read_object(path).get("password")
        if not isinstance(password, str) or len(password) < 24:
            raise BootstrapError("webui-auth.json contains an invalid dashboard password.")
        return password
    password = secrets.token_urlsafe(32)
    _write_object(path, {"password": password}, private=True)
    return password
