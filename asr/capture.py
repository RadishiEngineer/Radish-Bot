"""Bounded, local audio capture for the Windows ASR experiment.

No audio is uploaded. Local media files are opened with PyAV; an explicitly
requested public Bilibili room is resolved with Streamlink's Python API. The
Bilibili plugin may download video too, but only its first audio track is decoded.
There is no cookie loading, browser automation, external FFmpeg process or ASR.

Import ``open_source`` and ``iter_pcm_chunks`` for streaming processing. Consume
chunks promptly rather than retaining them; close the iterator if stopping early.
The experiment runner should apply a process wall timeout as well: a third-party
Python file-like object's blocked read is not always interruptible by PyAV.
"""

from __future__ import annotations

import argparse
import contextlib
from dataclasses import dataclass
import io
import json
import math
from pathlib import Path
import re
import sys
from typing import BinaryIO, Iterator
import wave


SAMPLE_RATE = 16_000
SAMPLE_BYTES = 2
MAX_SECONDS = 120
MAX_CHUNK_SECONDS = 30
MAX_NETWORK_BYTES = 128 * 1024 * 1024
NETWORK_READ_BYTES = 32 * 1024
NETWORK_TIMEOUT_SECONDS = 10


class CaptureError(RuntimeError):
    """An expected source, dependency or decoding failure."""


@dataclass(frozen=True)
class PCMChunk:
    """Mono 16 kHz signed 16-bit little-endian PCM and relative audio offsets."""

    index: int
    start_seconds: float
    end_seconds: float
    pcm: bytes
    sample_rate: int = SAMPLE_RATE

    @property
    def duration_seconds(self) -> float:
        return len(self.pcm) / (self.sample_rate * SAMPLE_BYTES)


def _limits(chunk_seconds: float, max_seconds: float) -> tuple[int, int]:
    if not math.isfinite(chunk_seconds) or not 1 <= chunk_seconds <= MAX_CHUNK_SECONDS:
        raise ValueError("chunk_seconds must be between 1 and 30")
    if not math.isfinite(max_seconds) or not 0 < max_seconds <= MAX_SECONDS:
        raise ValueError("max_seconds must be greater than 0 and at most 120")
    return int(chunk_seconds * SAMPLE_RATE) * SAMPLE_BYTES, int(max_seconds * SAMPLE_RATE) * SAMPLE_BYTES


def validate_room_id(room: str | int) -> str:
    """Accept a positive decimal room ID, never an arbitrary URL."""
    if isinstance(room, bool) or not re.fullmatch(r"[0-9]{1,18}", str(room)):
        raise ValueError("room must be a positive numeric Bilibili room ID")
    value = int(room)
    if value <= 0:
        raise ValueError("room must be a positive numeric Bilibili room ID")
    return str(value)


def validate_local_file(file: str | Path) -> Path:
    """Resolve a real local file before PyAV sees it; reject URLs and UNC paths."""
    raw = str(file)
    if raw.startswith(("\\\\", "//")) or re.match(r"^[A-Za-z][A-Za-z0-9+.-]*://", raw):
        raise ValueError("file must be a local media file, not a URL or network share")
    # Protocol-like inputs (file:, http:, pipe:, etc.) must not become PyAV URLs.
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", raw) and not re.match(r"^[A-Za-z]:[\\/]", raw):
        raise ValueError("file must be a local media file, not a protocol URL")
    try:
        path = Path(file).expanduser().resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ValueError("local media file does not exist") from exc
    if not path.is_file() or str(path).startswith(("\\\\", "//")):
        raise ValueError("file must be a regular local media file")
    return path


class _BoundedReader(io.RawIOBase):
    """Bound network reads and the experiment's total downloaded media bytes."""

    def __init__(self, stream: BinaryIO, max_bytes: int = MAX_NETWORK_BYTES):
        super().__init__()
        self.stream = stream
        self.max_bytes = max_bytes
        self.bytes_read = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return False

    def read(self, size: int = -1) -> bytes:
        if self.closed:
            raise ValueError("read of closed stream")
        if size == 0:
            return b""
        if self.bytes_read >= self.max_bytes:
            raise CaptureError("Public stream exceeded the 128 MiB download limit; use a shorter sample.")
        amount = min(size if size >= 0 else NETWORK_READ_BYTES, NETWORK_READ_BYTES, self.max_bytes - self.bytes_read)
        data = self.stream.read(amount)
        if data is None:
            raise CaptureError("Public stream returned no readable data.")
        self.bytes_read += len(data)
        return data

    def close(self) -> None:
        try:
            if not self.closed:
                self.stream.close()
        finally:
            super().close()


def _choose_stream(streams: dict):
    for name in ("audio_only", "audio", "audio_opus", "audio_aac"):
        if name in streams:
            return streams[name]
    for name, stream in streams.items():
        if name.startswith("audio_"):
            return stream
    if "worst" in streams:
        return streams["worst"]
    # Bilibili's plugin exposes HTTP/HLS transport names rather than resolutions.
    for name in ("hls", "httpstream", "best"):
        if name in streams:
            return streams[name]
    raise CaptureError("No supported public audio/video stream was available for this room.")


@contextlib.contextmanager
def open_source(*, file: str | Path | None = None, room: str | int | None = None) -> Iterator[Path | BinaryIO]:
    """Open exactly one local file or public Bilibili room, with bounded buffers.

    ``room`` always generates ``https://live.bilibili.com/<positive-id>``. No
    existing app credentials or Streamlink CLI config files are read. Room audio
    can be unavailable when offline, restricted, or rejected by the service.
    """
    if (file is None) == (room is None):
        raise ValueError("provide exactly one of file or room")
    if file is not None:
        yield validate_local_file(file)
        return
    room_id = validate_room_id(room)
    try:
        from streamlink import Streamlink
    except ImportError as exc:
        raise CaptureError("Streamlink is required for room capture; install the ASR requirements.") from exc

    session = Streamlink()
    reader = None
    try:
        for name, value in {
            "http-timeout": NETWORK_TIMEOUT_SECONDS,
            "stream-timeout": NETWORK_TIMEOUT_SECONDS,
            "stream-segment-timeout": NETWORK_TIMEOUT_SECONDS,
            "stream-segment-attempts": 1,
            "stream-segment-threads": 1,
            "hls-playlist-reload-attempts": 1,
            "stream-segmented-duration": MAX_SECONDS,
            "ringbuffer-size": 2 * 1024 * 1024,
            "hls-live-edge": 1,
            "hls-segment-stream-data": True,
            "http-trust-env": False,
            "webbrowser": False,
        }.items():
            session.set_option(name, value)
        streams = session.streams(f"https://live.bilibili.com/{room_id}")
        if not streams:
            raise CaptureError("No public stream is available; the room may be offline or restricted.")
        reader = _BoundedReader(_choose_stream(streams).open())
    except CaptureError:
        session.http.close()
        raise
    except Exception as exc:
        session.http.close()
        raise CaptureError("Could not open public room audio; the room may be offline or restricted.") from exc
    try:
        yield reader
    finally:
        try:
            reader.close()
        finally:
            session.http.close()


def _resampled_frames(container, resampler):
    if not container.streams.audio:
        raise CaptureError("The media contains no audio track.")
    audio = container.streams.audio[0]
    # Do not decode video frames, even if the transport carries video packets.
    for packet in container.demux(audio):
        for frame in packet.decode():
            # Real-time sources may have discontinuous PTS; use sample offsets
            # for this bounded experiment rather than accumulating AV timing.
            frame.pts = None
            yield from resampler.resample(frame)
    yield from resampler.resample(None)


def iter_pcm_chunks(
    source: str | Path | BinaryIO,
    chunk_seconds: float = 10,
    max_seconds: float = MAX_SECONDS,
) -> Iterator[PCMChunk]:
    """Yield bounded PCM chunks without retaining an entire recording.

    The final chunk can be shorter. Offsets are relative to decoded sample zero,
    not wall-clock timestamps or the original broadcaster's clock. Maximum PCM
    output is 3.84 MB and the application buffer is at most one 30-second chunk.
    Close this generator when abandoning it early to release the PyAV container.
    File-like ownership remains with its caller (normally ``open_source``).
    """
    chunk_bytes, max_bytes = _limits(chunk_seconds, max_seconds)
    if isinstance(source, (str, Path)):
        av_source = str(validate_local_file(source))
    elif hasattr(source, "read"):
        av_source = source
    else:
        raise ValueError("source must be a local file or a readable binary stream")
    try:
        import av
    except ImportError as exc:
        raise CaptureError("PyAV is required for audio decoding; install the ASR requirements.") from exc

    buffer = bytearray()
    emitted_bytes = 0
    index = 0
    try:
        with av.open(
            av_source,
            mode="r",
            buffer_size=NETWORK_READ_BYTES,
            timeout=(NETWORK_TIMEOUT_SECONDS, NETWORK_TIMEOUT_SECONDS),
            options={"probesize": str(2 * 1024 * 1024), "analyzeduration": "5000000", "protocol_whitelist": "file,pipe"},
        ) as container:
            resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
            for frame in _resampled_frames(container, resampler):
                # An audio plane may contain padding; only real PCM samples count.
                pcm = memoryview(frame.planes[0]).cast("B")[: frame.samples * SAMPLE_BYTES]
                offset = 0
                while offset < len(pcm) and emitted_bytes + len(buffer) < max_bytes:
                    take = min(len(pcm) - offset, chunk_bytes - len(buffer), max_bytes - emitted_bytes - len(buffer))
                    buffer.extend(pcm[offset:offset + take])
                    offset += take
                    if len(buffer) == chunk_bytes or emitted_bytes + len(buffer) == max_bytes:
                        end_bytes = emitted_bytes + len(buffer)
                        yield PCMChunk(index, emitted_bytes / (SAMPLE_RATE * SAMPLE_BYTES), end_bytes / (SAMPLE_RATE * SAMPLE_BYTES), bytes(buffer))
                        emitted_bytes = end_bytes
                        index += 1
                        buffer.clear()
                if emitted_bytes >= max_bytes:
                    return
            if buffer:
                end_bytes = emitted_bytes + len(buffer)
                yield PCMChunk(index, emitted_bytes / (SAMPLE_RATE * SAMPLE_BYTES), end_bytes / (SAMPLE_RATE * SAMPLE_BYTES), bytes(buffer))
    except CaptureError:
        raise
    except Exception as exc:
        raise CaptureError("Audio decoding failed; use a supported local media file or public room stream.") from exc


def write_wav(chunk: PCMChunk, path: str | Path) -> None:
    """Write one chunk as a WAV file without replacing an existing artifact."""
    with Path(path).open("xb") as handle:
        with wave.open(handle, "wb") as output:
            output.setnchannels(1)
            output.setsampwidth(SAMPLE_BYTES)
            output.setframerate(chunk.sample_rate)
            output.writeframes(chunk.pcm)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Capture bounded local 16 kHz WAV chunks. No audio upload or automatic replies.")
    source_group = parser.add_mutually_exclusive_group(required=True)
    source_group.add_argument("--file", type=Path, help="existing local audio/video file; URLs are rejected")
    source_group.add_argument("--room", help="positive public Bilibili room ID; no cookies are loaded")
    parser.add_argument("--seconds", type=float, default=60, help="maximum decoded audio duration (greater than 0, at most 120)")
    parser.add_argument("--chunk-seconds", type=float, default=10, help="chunk duration (1 to 30 seconds)")
    parser.add_argument("--out-dir", required=True, type=Path, help="explicit local output directory, initially empty")
    args = parser.parse_args(argv)
    try:
        _limits(args.chunk_seconds, args.seconds)
        output_dir = args.out_dir.expanduser().resolve()
        if str(output_dir).startswith(("\\\\", "//")):
            raise ValueError("out-dir must be a local directory")
        if output_dir.exists() and (not output_dir.is_dir() or any(output_dir.iterdir())):
            raise ValueError("out-dir must be empty to avoid replacing existing artifacts")
        # Validate before creating an output directory or accessing the network.
        if args.file is not None:
            validate_local_file(args.file)
        else:
            validate_room_id(args.room)
        output_dir.mkdir(parents=True, exist_ok=True)
        records = []
        with open_source(file=args.file, room=args.room) as source:
            with contextlib.closing(iter_pcm_chunks(source, args.chunk_seconds, args.seconds)) as chunks:
                for chunk in chunks:
                    filename = f"chunk-{chunk.index:03d}.wav"
                    write_wav(chunk, output_dir / filename)
                    record = {"file": filename, "index": chunk.index, "start_seconds": chunk.start_seconds, "end_seconds": chunk.end_seconds, "pcm_bytes": len(chunk.pcm)}
                    records.append(record)
                    print(json.dumps({"event": "chunk", **record}), flush=True)
        if not records:
            raise CaptureError("No audio samples were decoded.")
        manifest = {"sample_rate": SAMPLE_RATE, "channels": 1, "sample_format": "s16le", "source_type": "file" if args.file is not None else "bilibili_public_room", "chunks": records}
        with (output_dir / "manifest.json").open("x", encoding="utf-8") as handle:
            json.dump(manifest, handle, ensure_ascii=False, indent=2)
        print(json.dumps({"event": "complete", "chunks": len(records), "duration_seconds": records[-1]["end_seconds"]}), flush=True)
        return 0
    except (CaptureError, ValueError, OSError) as exc:
        print(json.dumps({"event": "error", "message": str(exc)}, ensure_ascii=False), file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
