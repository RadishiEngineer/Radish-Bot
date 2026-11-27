"""Supervise an isolated Bot or NapCat service; support legacy combined mode."""

from __future__ import annotations

import os
from pathlib import Path
import signal
import subprocess
import sys
import time

from bootstrap import BootstrapError, prepare, prepare_bot_webui_password, read_credentials


BOT_ROOT = Path(__file__).resolve().parent.parent


def wait_for_napcat_start(stop_requested):
    directory = Path(os.environ.get("NAPCAT_CONTROL_DIR") or "/app/napcat-control")
    directory.mkdir(parents=True, exist_ok=True)
    enabled = directory / "enabled"
    waiting = directory / "waiting"
    print("[container] waiting for NapCat start from Bot WebUI", flush=True)
    try:
        while not stop_requested() and not enabled.is_file():
            waiting.touch()
            time.sleep(0.7)
        return not stop_requested()
    finally:
        waiting.unlink(missing_ok=True)


def stop_children(children, grace_seconds=12):
    """QQ, Xvfb and the OCR worker inherit their parent's process group."""
    for name, child in children:
        try:
            os.killpg(child.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + grace_seconds
    while time.monotonic() < deadline:
        # Reap leaders but also check for surviving descendants in their groups.
        running = False
        for name, child in children:
            child.poll()
            try:
                os.killpg(child.pid, 0)
                running = True
            except ProcessLookupError:
                pass
        if not running:
            break
        time.sleep(0.1)
    for name, child in children:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()


def supervise(commands, stop_requested, grace_seconds=12, restart_delay=2):
    children = []
    restarts = {}
    try:
        for name, command, cwd, env in commands:
            if stop_requested():
                return 0
            child = subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True)
            children.append((name, child))
            print(f"[container] {name} started (pid {child.pid})", flush=True)
        while not stop_requested():
            for index, (name, child) in enumerate(children):
                if child is None:
                    command, cwd, env, retry_at, failures = restarts[name]
                    if time.monotonic() < retry_at:
                        continue
                    try:
                        child = subprocess.Popen(command, cwd=cwd, env=env, start_new_session=True)
                    except OSError:
                        delay = min(30, restart_delay * 2 ** min(failures, 4))
                        restarts[name] = (command, cwd, env, time.monotonic() + delay, failures + 1)
                        print(f"[container] {name} restart failed; retrying in {delay}s", flush=True)
                        continue
                    children[index] = (name, child)
                    print(f"[container] {name} restarted (pid {child.pid})", flush=True)
                    continue
                code = child.poll()
                if code is not None:
                    if name != "Bot":
                        print(f"[container] {name} exited ({code}); stopping its service", flush=True)
                        return 1
                    # Reap OCR descendants before starting another Bot. NapCat is
                    # left running even for a clean/unexpected Bot exit.
                    stop_children([(name, child)], grace_seconds)
                    command, cwd, env = next(spec[1:] for spec in commands if spec[0] == name)
                    failures = restarts.get(name, (None, None, None, None, 0))[4]
                    delay = min(30, restart_delay * 2 ** min(failures, 4))
                    restarts[name] = (command, cwd, env, time.monotonic() + delay, failures + 1)
                    children[index] = (name, None)
                    print(f"[container] Bot exited ({code}); restarting Bot in {delay}s", flush=True)
            time.sleep(0.2)
        return 0
    finally:
        stop_children([(name, child) for name, child in children if child is not None], grace_seconds)


def main():
    stopping = False

    def request_stop(signum, frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    try:
        role = os.environ.get("STREAM_ROBOT_SERVICE", "combined")
        if role not in {"combined", "napcat", "bot"}:
            raise BootstrapError("STREAM_ROBOT_SERVICE must be bot, napcat or combined.")
        secrets = read_credentials() if role == "bot" else prepare(split_services=role == "napcat")
        common = dict(os.environ)
        # The upstream variable has a different meaning: NapCat's own WebUI login.
        common.pop("WEBUI_TOKEN", None)
        napcat_env = dict(common)
        napcat_env["WEBUI_TOKEN"] = secrets["NAPCAT_WEBUI_TOKEN"]
        napcat_env.pop("MODE", None)
        napcat_env.pop("ONEBOT_URL", None)
        napcat_env.pop("STREAM_ROBOT_WEBUI_PASSWORD", None)
        bot_env = dict(common)
        bot_env.update({
            "STREAM_ROBOT_SERVICE": role,
            "WEB_HOST": "0.0.0.0",
            "WEB_PORT": "3001",
            "NAPCAT_HTTP_URL": "http://napcat:3000" if role == "bot" else "http://127.0.0.1:3000",
            "NAPCAT_TOKEN": secrets["NAPCAT_TOKEN"],
            "NAPCAT_WEBUI_URL": "http://napcat:6099" if role == "bot" else "http://127.0.0.1:6099",
            "NAPCAT_WEBUI_CONFIG": "/app/napcat/config/webui.json",
            "ONEBOT_EVENT_TOKEN": secrets["ONEBOT_EVENT_TOKEN"],
            "STREAM_ROBOT_DATA_DIR": str(BOT_ROOT / "data"),
            "STREAM_ROBOT_UPDATE_MODE": "image",
        })
        if role != "napcat":
            bot_env["STREAM_ROBOT_WEBUI_PASSWORD"] = prepare_bot_webui_password(BOT_ROOT / "data")
        commands = [
            ("NapCat", ["bash", "/app/entrypoint.sh"], "/app", napcat_env),
            ("Bot", ["node", str(BOT_ROOT / "src" / "index.js")], str(BOT_ROOT), bot_env),
        ]
        if role == "napcat":
            commands = commands[:1]
            if os.environ.get("NAPCAT_START_MODE") == "manual" and not wait_for_napcat_start(lambda: stopping):
                return 0
        elif role == "bot":
            commands = commands[1:]
        return supervise(commands, lambda: stopping)
    except BootstrapError as error:
        print(f"[container] {error}", file=sys.stderr, flush=True)
        return 1
    except Exception as error:
        # Do not echo config content, environment values, or secrets on failure.
        print(f"[container] startup failed: {type(error).__name__}; check configuration and volume permissions", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
