"""Liveness only: waiting for the first QQ scan is a normal state."""

import os
import sys
import time
from pathlib import Path
from urllib.request import build_opener, ProxyHandler


def main():
    # Never send loopback health requests through user-supplied HTTP proxies.
    opener = build_opener(ProxyHandler({}))
    role = os.environ.get("STREAM_ROBOT_SERVICE", "combined")
    if role == "napcat" and os.environ.get("NAPCAT_START_MODE") == "manual":
        directory = Path(os.environ.get("NAPCAT_CONTROL_DIR") or "/app/napcat-control")
        try:
            if not (directory / "enabled").exists() and time.time() - (directory / "waiting").stat().st_mtime < 10:
                return 0
        except FileNotFoundError:
            pass
    callback = f"http://127.0.0.1:{os.environ.get('ONEBOT_EVENT_PORT') or '3001'}/onebot/event"
    urls = {
        "bot": (callback,),
        "napcat": ("http://127.0.0.1:6099/webui/",),
        "combined": (callback, "http://127.0.0.1:6099/webui/"),
    }.get(role)
    if urls is None:
        return 1
    for url in urls:
        try:
            with opener.open(url, timeout=4) as response:
                if response.status != 200:
                    return 1
                response.read(1)
        except Exception:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
