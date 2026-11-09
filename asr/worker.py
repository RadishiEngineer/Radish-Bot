"""Persistent, offline CPU ASR worker for the Windows local audio prototype.

Only inherited stdin/stdout are used; there is no HTTP server or cloud backend.
JSONL requests: {"action":"transcribe","id":1,"path":"local.wav"}.
Replies start with @@ASR@@; audio and transcripts never leave this process tree.
Model downloads belong to the separate setup step, never to this worker.
"""

import argparse
import contextlib
import gc
import json
import logging
import math
import os
from pathlib import Path
import re
import stat
import sys
import time

PREFIX = "@@ASR@@"
SAMPLE_RATE = 16000
MAX_BYTES = 32 * 1024 * 1024
MAX_SECONDS = 30
MAX_LINE = 16 * 1024
MAX_SEGMENTS = 256
MAX_TEXT = 6000
MODEL_FILES = ("model.bin", "config.json", "tokenizer.json")
# Explicit demuxers prevent a renamed playlist from opening network resources.
AUDIO_FORMATS = {
    ".wav": "wav", ".flac": "flac", ".mp3": "mp3", ".ogg": "ogg",
    ".opus": "ogg", ".aac": "aac", ".m4a": "mov", ".mp4": "mov",
}
MESSAGES = {
    "invalid_request": "Expected a JSON object with a supported action and local audio path.",
    "request_too_large": "Request exceeds the JSONL size limit.",
    "invalid_language": "Use a Whisper language code or auto.",
    "invalid_settings": "Use 1 to 16 CPU threads and an audio limit of 1 to 30 seconds.",
    "invalid_path": "Audio must be an existing local file; URLs and network paths are not accepted.",
    "unsupported_audio": "Unsupported local audio format; use WAV, FLAC, MP3, OGG, AAC, or M4A.",
    "audio_too_large": "Audio file exceeds the 32 MiB limit.",
    "audio_too_long": "Audio exceeds the configured chunk duration; split it into shorter chunks.",
    "empty_audio": "Audio has no decodable samples.",
    "decode_failed": "Local audio could not be decoded.",
    "missing_dependencies": "Local ASR dependencies are missing; run the Windows setup step first.",
    "missing_model": "A complete local model directory is required; run the setup step first.",
    "model_load_failed": "Local CPU model could not be loaded; check the model and Windows runtime.",
    "transcribe_failed": "Local audio transcription failed.",
    "invalid_result": "Transcription returned invalid or excessive output.",
}


class ASRError(Exception):
    """Public error code only: never include filenames, audio, or library errors."""

    def __init__(self, code):
        self.code = code if code in MESSAGES else "transcribe_failed"
        super().__init__(MESSAGES[self.code])


def configure_offline(threads=2):
    """Override inherited hub settings before importing any inference libraries."""
    for name in (
        "HF_HUB_OFFLINE", "HF_HUB_DISABLE_TELEMETRY", "HF_HUB_DISABLE_IMPLICIT_TOKEN",
        "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE", "DO_NOT_TRACK",
    ):
        os.environ[name] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    # NumPy otherwise creates a machine-sized BLAS pool on Windows. Each
    # thread can commit a large native workspace even for short audio chunks.
    # Whisper inference has its own explicit CPU thread limit below.
    for name in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
        os.environ[name] = "1"
    os.environ["OMP_NUM_THREADS"] = str(threads)
    for name in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN", "HUGGINGFACE_HUB_TOKEN"):
        os.environ.pop(name, None)
    for name in ("faster_whisper", "huggingface_hub", "httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.CRITICAL + 1)


def local_path(value, code="invalid_path"):
    if not isinstance(value, str) or not value.strip() or len(value) > 4096:
        raise ASRError(code)
    # Drive letters are allowed; URL schemes, UNC/SMB, devices and NUL are not.
    if "\x00" in value or value.startswith(("\\\\", "//")):
        raise ASRError(code)
    if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", value) and not re.match(r"^[a-zA-Z]:[\\/]", value):
        raise ASRError(code)
    try:
        path = Path(value).expanduser().resolve(strict=True)
        if str(path).startswith(("\\\\", "//")):
            raise ASRError(code)
        return path
    except (OSError, RuntimeError, ValueError):
        raise ASRError(code) from None


def model_directory(value):
    path = local_path(value, "missing_model")
    if not path.is_dir() or any(not (path / name).is_file() for name in MODEL_FILES):
        raise ASRError("missing_model")
    return path


def language_code(value):
    if value is None or value == "auto":
        return None
    if not isinstance(value, str) or not re.fullmatch(r"[a-z]{2,3}", value):
        raise ASRError("invalid_language")
    # Match the language codes actually understood by Whisper. No free-form prompt.
    codes = (
        "en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro "
        "da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br "
        "eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am "
        "yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue"
    ).split()
    if value not in codes:
        raise ASRError("invalid_language")
    return value


def validate_settings(threads, max_seconds):
    if (isinstance(threads, bool) or not isinstance(threads, int) or not 1 <= threads <= 16
            or isinstance(max_seconds, bool) or not isinstance(max_seconds, (int, float))
            or not math.isfinite(max_seconds) or not 1 <= max_seconds <= MAX_SECONDS):
        raise ASRError("invalid_settings")


def audio_file(value):
    path = local_path(value)
    try:
        info = path.stat()
        if not stat.S_ISREG(info.st_mode):
            raise ASRError("invalid_path")
        if info.st_size > MAX_BYTES:
            raise ASRError("audio_too_large")
        if info.st_size == 0:
            raise ASRError("empty_audio")
        if path.suffix.lower() not in AUDIO_FORMATS:
            raise ASRError("unsupported_audio")
        return path
    except OSError:
        raise ASRError("invalid_path") from None


def decode_local_audio(value, max_seconds=MAX_SECONDS):
    """Decode into a bounded mono 16 kHz float array; no external ffmpeg process."""
    path = audio_file(value)
    try:
        import av
        import numpy as np
    except ImportError:
        raise ASRError("missing_dependencies") from None
    limit = int(max_seconds * SAMPLE_RATE)
    pieces = []
    sample_count = 0

    def collect(frame):
        nonlocal sample_count
        array = frame.to_ndarray().reshape(-1)
        sample_count += len(array)
        if sample_count > limit:
            raise ASRError("audio_too_long")
        pieces.append(array)

    try:
        # Python opens a regular local file. FFmpeg never receives a URL/path.
        with path.open("rb") as local_file:
            if os.fstat(local_file.fileno()).st_size > MAX_BYTES:
                raise ASRError("audio_too_large")
            with av.open(local_file, mode="r", format=AUDIO_FORMATS[path.suffix.lower()],
                         options={"protocol_whitelist": "file,pipe"}) as container:
                if not container.streams.audio:
                    raise ASRError("empty_audio")
                stream = container.streams.audio[0]
                stream.thread_type = "NONE"
                if stream.duration is not None and stream.time_base is not None:
                    if float(stream.duration * stream.time_base) > max_seconds + 0.01:
                        raise ASRError("audio_too_long")
                resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
                for frame in container.decode(audio=0):
                    frame.pts = None
                    for resampled in resampler.resample(frame):
                        collect(resampled)
                for resampled in resampler.resample(None):
                    collect(resampled)
        if not sample_count:
            raise ASRError("empty_audio")
        return np.concatenate(pieces).astype(np.float32) / 32768.0
    except ASRError:
        raise
    except Exception:
        raise ASRError("decode_failed") from None
    finally:
        # PyAV's resampler may keep native objects in reference cycles between chunks.
        # This mirrors faster-whisper's decoder cleanup and stabilizes repeat use.
        if "resampler" in locals():
            del resampler
        gc.collect()


def finite_number(value):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ASRError("invalid_result") from None
    if not math.isfinite(number):
        raise ASRError("invalid_result")
    return number


class LocalASRWorker:
    def __init__(self, model_dir, threads=2, language="zh", max_seconds=MAX_SECONDS):
        validate_settings(threads, max_seconds)
        self.language = language_code(language)
        self.max_seconds = max_seconds
        self.model_path = model_directory(model_dir)
        configure_offline(threads)
        started = time.perf_counter()
        try:
            from faster_whisper import WhisperModel
        except (ImportError, OSError):
            raise ASRError("missing_dependencies") from None
        try:
            self.model = WhisperModel(
                str(self.model_path), device="cpu", compute_type="int8",
                cpu_threads=threads, num_workers=1, local_files_only=True,
            )
        except Exception:
            raise ASRError("model_load_failed") from None
        self.load_seconds = time.perf_counter() - started

    def ready(self):
        return {
            "type": "ready", "pid": os.getpid(),
            "model": re.sub(r"[^a-zA-Z0-9_.-]", "_", self.model_path.name)[:80],
            "device": "cpu", "compute_type": "int8",
            "load_seconds": round(self.load_seconds, 4), "source": "local_audio",
        }

    def transcribe(self, path, language=None):
        selected_language = self.language if language is None else language_code(language)
        started = time.perf_counter()
        audio = decode_local_audio(path, self.max_seconds)
        duration = len(audio) / SAMPLE_RATE
        try:
            segments, info = self.model.transcribe(
                audio, language=selected_language, task="transcribe", beam_size=1,
                best_of=1, temperature=0, vad_filter=True,
                condition_on_previous_text=False, initial_prompt=None,
                word_timestamps=False, without_timestamps=False,
            )
            output = []
            texts = []
            text_length = 0
            # Consume the lazy generator inside the timing/error boundary.
            for segment in segments:
                if len(output) >= MAX_SEGMENTS or not isinstance(segment.text, str):
                    raise ASRError("invalid_result")
                text = segment.text.strip()
                text_length += len(text)
                if text_length > MAX_TEXT:
                    raise ASRError("invalid_result")
                start = finite_number(segment.start)
                end = finite_number(segment.end)
                if start < 0 or start > duration or end < start or end > duration + 1:
                    raise ASRError("invalid_result")
                entry = {"start": round(start, 3), "end": round(min(end, duration), 3), "text": text}
                for name in ("no_speech_prob", "avg_logprob"):
                    value = getattr(segment, name, None)
                    if value is not None:
                        entry[name] = round(finite_number(value), 5)
                output.append(entry)
                if text:
                    texts.append(text)
            detected = getattr(info, "language", None)
            if detected is not None:
                language_code(detected)
            elapsed = round(time.perf_counter() - started, 4)
            result = {
                "type": "result", "text": " ".join(texts), "segments": output,
                "language": detected or selected_language or "unknown",
                "duration_seconds": round(duration, 4), "elapsed_seconds": elapsed,
                "duration": round(duration, 4), "transcribe_seconds": elapsed,
                "source": "local_audio", "speaker": "unknown",
            }
            probability = getattr(info, "language_probability", None)
            if probability is not None:
                result["language_probability"] = round(finite_number(probability), 5)
            return result
        except ASRError:
            raise
        except Exception:
            raise ASRError("transcribe_failed") from None


def send(stream, value):
    stream.write(PREFIX + json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")
    stream.flush()


def error_response(error, request_id=None, fatal=False):
    code = error.code if isinstance(error, ASRError) else "transcribe_failed"
    return {"type": "error", "id": request_id, "code": code,
            "error": MESSAGES[code], "fatal": fatal}


def request_id(request):
    value = request.get("id")
    if value is None or (isinstance(value, int) and not isinstance(value, bool)):
        return value
    if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_.-]{1,80}", value):
        return value
    raise ASRError("invalid_request")


def serve(worker, stdin, stdout):
    while True:
        try:
            line = stdin.readline(MAX_LINE + 1)
        except UnicodeError:
            send(stdout, error_response(ASRError("invalid_request")))
            return 1
        if not line:
            return 0
        if len(line) > MAX_LINE:
            while line and not line.endswith("\n"):
                line = stdin.readline(MAX_LINE + 1)
            send(stdout, error_response(ASRError("request_too_large")))
            continue
        if not line.strip():
            continue
        current_id = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ASRError("invalid_request")
            current_id = request_id(request)
            action = request.get("action", request.get("type"))
            if action == "shutdown":
                send(stdout, {"type": "bye", "id": current_id})
                return 0
            if action != "transcribe":
                raise ASRError("invalid_request")
            with open(os.devnull, "w", encoding="utf-8") as quiet:
                with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                    result = worker.transcribe(request.get("path"), request.get("language"))
            result["id"] = current_id
            send(stdout, result)
        except (ValueError, TypeError, RecursionError):
            send(stdout, error_response(ASRError("invalid_request"), current_id))
        except Exception as error:
            send(stdout, error_response(error, current_id))


class ProtocolArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ASRError("invalid_settings")


def main(argv=None, stdin=None, stdout=None):
    stdin = sys.stdin if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    # Explicit UTF-8 avoids Windows codepage changes corrupting Chinese JSONL.
    for stream in (stdin, stdout):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="strict")
    parser = ProtocolArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--language", default="zh")
    parser.add_argument("--max-seconds", type=float, default=MAX_SECONDS)
    try:
        args = parser.parse_args(argv)
        validate_settings(args.threads, args.max_seconds)
        language_code(args.language)
        model_directory(args.model_dir)
        configure_offline()
        send(stdout, {"type": "loading", "pid": os.getpid()})
        with open(os.devnull, "w", encoding="utf-8") as quiet:
            with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                worker = LocalASRWorker(args.model_dir, args.threads, args.language, args.max_seconds)
        send(stdout, worker.ready())
    except Exception as error:
        send(stdout, error_response(error, fatal=True))
        return 1
    try:
        return serve(worker, stdin, stdout)
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
