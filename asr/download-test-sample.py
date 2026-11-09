"""Download the public FunASR Chinese test fixture, never upload local audio."""

import hashlib
import io
import json
from pathlib import Path
import urllib.request
import wave

SOURCE = "https://isv-data.oss-cn-hangzhou.aliyuncs.com/ics/MaaS/ASR/test_audio/asr_example_zh.wav"
PROVENANCE = "https://github.com/modelscope/FunASR"
TARGET = Path(__file__).resolve().parents[1] / ".cache" / "asr-fixtures" / "zh-public-test.wav"
MAX_BYTES = 5 * 1024 * 1024


def main():
    request = urllib.request.Request(SOURCE, headers={"User-Agent": "stream-robot-local-asr-test/1.0"})
    with urllib.request.urlopen(request, timeout=40) as response:
        content = response.read(MAX_BYTES + 1)
    if len(content) > MAX_BYTES:
        raise RuntimeError("Public test fixture exceeds the download limit")
    with wave.open(io.BytesIO(content), "rb") as audio:
        duration = audio.getnframes() / audio.getframerate()
        metadata = {"duration_seconds": duration, "sample_rate": audio.getframerate(),
                    "channels": audio.getnchannels(), "sample_width": audio.getsampwidth()}
    if not 0 < duration <= 30:
        raise RuntimeError("Public test fixture must be at most 30 seconds")
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    TARGET.write_bytes(content)
    print(json.dumps({"source": SOURCE, "provenance": PROVENANCE,
                      "sha256": hashlib.sha256(content).hexdigest(), "bytes": len(content), **metadata}))


if __name__ == "__main__":
    main()
