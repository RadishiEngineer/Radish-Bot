"""Host-side immutable Bot image update with backup, lock and health rollback.

Run from the Docker project: python docker/update-image.py --image IMAGE@sha256:DIGEST
This tool never recreates the NapCat service or writes into a running container.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

from bootstrap import HTTP_CLIENT_NAME, read_credentials


DIGEST_REFERENCE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$")
EVENT_PROBE = """
import hashlib, hmac, json, sys
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener
token = json.loads(Path('/app/napcat/config/stream-robot-secrets.json').read_text(encoding='utf-8'))['ONEBOT_EVENT_TOKEN']
body = b'{"post_type":"meta_event","meta_event_type":"heartbeat","self_id":0}'
signature = hmac.new(token.encode(), body, hashlib.sha1).hexdigest()
request = Request(sys.argv[1], data=body, headers={
    'Content-Type': 'application/json', 'X-Signature': 'sha1=' + signature,
})
with build_opener(ProxyHandler({})).open(request, timeout=8) as response:
    if response.status != 200 or json.load(response).get('status') != 'ok':
        raise SystemExit(1)
"""


def verify_event_adapter(project, environment, runner, compose):
    resolved = json.loads(runner(compose + ["config", "--format", "json"], project, environment))
    bot_environment = resolved["services"]["stream-robot"]["environment"]
    port = str(bot_environment.get("ONEBOT_EVENT_PORT") or "3001")
    if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
        raise RuntimeError("Invalid Bot callback port in Compose")
    url = f"http://stream-robot:{port}/onebot/event"
    napcat_config = project / "data" / "napcat"
    token = read_credentials(napcat_config)["ONEBOT_EVENT_TOKEN"]
    accounts = [napcat_config / "onebot11.json", *sorted(napcat_config.glob("onebot11_*.json"))]
    for file in accounts:
        network = json.loads(file.read_text(encoding="utf-8-sig")).get("network", {})
        managed = [item for item in network.get("httpClients", []) if item.get("name") == HTTP_CLIENT_NAME]
        if (len(managed) != 1 or managed[0].get("enable") is not True or managed[0].get("url") != url
                or not hmac.compare_digest(str(managed[0].get("token") or ""), token)):
            raise RuntimeError("NapCat callback settings do not match Compose. Upgrade both services before updating Bot alone.")
    return url


def verify_signed_event(project, environment, runner, compose, url):
    runner(compose + ["exec", "-T", "napcat", "python3", "-c", EVENT_PROBE, url], project, environment)


def release_qq_hold(hold):
    with hold.open("w", encoding="utf-8") as handle:
        handle.write(str(time.time_ns() // 1_000_000) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(hold, hold.with_name(".qq-update-resumed"))


def run_command(command, project, environment):
    result = subprocess.run(command, cwd=project, env=environment, text=True,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise RuntimeError(f"{' '.join(command[:3])} failed; inspect Docker/Compose logs")
    return result.stdout.strip()


def wait_healthy(project, environment, timeout, runner=run_command):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        identifier = runner(["docker", "compose", "-f", "compose.yaml", "ps", "-q", "stream-robot"], project, environment)
        if identifier:
            state = json.loads(runner(["docker", "inspect", "--format", "{{json .State}}", identifier], project, environment))
            if state.get("Running") and state.get("Health", {}).get("Status") == "healthy":
                return
            if state.get("Status") in {"dead", "exited"}:
                break
        time.sleep(2)
    raise RuntimeError("Bot did not pass its startup health check")


def write_image_setting(project, image):
    path = project / ".env"
    text = path.read_text(encoding="utf-8-sig") if path.exists() else ""
    line = f"STREAM_ROBOT_IMAGE={image}"
    pattern = r"(?m)^(?:export\s+)?STREAM_ROBOT_IMAGE\s*=.*$"
    text = re.sub(pattern, line, text) if re.search(pattern, text) else text.rstrip("\n") + "\n" + line + "\n"
    descriptor, temporary_name = tempfile.mkstemp(prefix=".env-update-", dir=project)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.chmod(path.stat().st_mode & 0o777 if path.exists() else 0o600)
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def update(image, project, timeout=180, runner=run_command, health=wait_healthy):
    if not DIGEST_REFERENCE.fullmatch(image):
        raise ValueError("Use an immutable image reference ending in @sha256:<64 lowercase hex digits>")
    project = Path(project).resolve()
    if not (project / "compose.yaml").is_file():
        raise ValueError("Project directory must contain compose.yaml")
    if (project / ".env").is_symlink() or (project / ".update-backups").is_symlink():
        raise ValueError(".env and .update-backups must not be symlinks")
    lock = project / ".docker-update.lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise RuntimeError("Another update holds .docker-update.lock; verify no updater is running before removing a stale lock") from None
    try:
        (lock / "owner.json").write_text(json.dumps({"pid": os.getpid(), "started": datetime.now(timezone.utc).isoformat()}), encoding="utf-8")
        environment = dict(os.environ)
        compose = ["docker", "compose", "-f", "compose.yaml"]
        identifier = runner(compose + ["ps", "-q", "stream-robot"], project, environment)
        if not identifier:
            raise RuntimeError("Start the current Bot service before updating; its image is required for rollback")
        previous = runner(["docker", "inspect", "--format", "{{.Image}}", identifier], project, environment)
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", previous):
            raise RuntimeError("Cannot resolve the existing immutable image ID")
        mounts = json.loads(runner(["docker", "inspect", "--format", "{{json .Mounts}}", identifier], project, environment))
        data = project / "data" / "bot"
        if data.resolve() != data.absolute():
            raise RuntimeError("data/bot and its parent must not be symlinks")
        if not any(item.get("Destination") == "/opt/stream-robot/data" and
                   Path(item.get("Source", "")).resolve() == data.resolve() for item in mounts):
            raise RuntimeError("This updater requires the standard ./data/bot bind mount")
        if data.is_symlink() or any(path.is_symlink() for path in data.rglob("*")):
            raise RuntimeError("Resolve symlinks in data/bot before updating so the backup is self-contained")
        qq_hold = data / ".qq-update-hold"
        if qq_hold.exists():
            raise RuntimeError("A previous QQ send hold is still present; check the previous update outcome")
        callback = verify_event_adapter(project, environment, runner, compose)
        # Pulling and validating the candidate happens while the old Bot runs.
        runner(["docker", "pull", image], project, environment)
        runner(["docker", "run", "--rm", "--network", "none", "--entrypoint", "node", image,
                "-e", "require('@napi-rs/canvas'); require('@node-rs/jieba'); require('./src/qq-outbox')"], project, environment)
        runner(["docker", "run", "--rm", "--network", "none", "--entrypoint", "npm", image,
                "run", "ocr:check"], project, environment)
        backup = project / ".update-backups" / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        backup.mkdir(parents=True, mode=0o700)
        (backup / "image.json").write_text(json.dumps({"previous": previous, "candidate": image}, indent=2), encoding="utf-8")
        stopped = False
        backed_up = False
        try:
            with qq_hold.open("x", encoding="utf-8") as hold:
                hold.write("QQ delivery stays paused until the candidate is committed.\n")
            # A failed stop can still have stopped part of the service. Recovery
            # must restart the old image even when this command returns failure.
            stopped = True
            runner(compose + ["stop", "-t", "30", "stream-robot"], project, environment)
            shutil.copytree(data, backup / "data", ignore=lambda directory, names:
                [qq_hold.name] if Path(directory) == data else [])
            backed_up = True
            candidate_environment = dict(environment, STREAM_ROBOT_IMAGE=image)
            runner(compose + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "stream-robot"], project, candidate_environment)
            health(project, candidate_environment, timeout, runner=runner)
            verify_signed_event(project, candidate_environment, runner, compose, callback)
            write_image_setting(project, image)
            release_qq_hold(qq_hold)
            return backup
        except BaseException as error:
            if stopped:
                rollback_environment = dict(environment, STREAM_ROBOT_IMAGE=previous)
                try:
                    if backed_up:
                        runner(compose + ["stop", "-t", "30", "stream-robot"], project, rollback_environment)
                        # Preserve candidate data for investigation. Old code is
                        # always paired with pre-update data, including SQLite.
                        if data.exists():
                            data.rename(backup / "failed-data")
                        shutil.copytree(backup / "data", data)
                        qq_hold.touch(exist_ok=False)
                    runner(compose + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "stream-robot"], project, rollback_environment)
                    health(project, rollback_environment, timeout, runner=runner)
                    verify_signed_event(project, rollback_environment, runner, compose, callback)
                    # Persist the exact old ID so a later compose up cannot
                    # resolve a changed mutable tag or return to the candidate.
                    write_image_setting(project, previous)
                    release_qq_hold(qq_hold)
                except Exception:
                    raise RuntimeError(f"Update and rollback startup failed; restore {backup} and previous image {previous} manually") from error
                raise RuntimeError(f"Update failed; previous Bot image and data restored. Backup: {backup}") from error
            raise
    finally:
        shutil.rmtree(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", required=True)
    parser.add_argument("--project", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--timeout", type=int, default=180)
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error("--timeout must be positive")
    try:
        backup = update(args.image, args.project, args.timeout)
        print(f"Bot updated and healthy; NapCat was left running. Backup: {backup}")
    except (OSError, ValueError, RuntimeError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
