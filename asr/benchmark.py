#!/usr/bin/env python3
"""Measure the local ASR worker without uploading audio or downloading a model.

Run with the ASR virtualenv Python, or pass --python to select its interpreter.
Reports describe one worker process tree; the benchmark controller is excluded.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import platform
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from typing import Any
import wave
from datetime import datetime, timezone


PREFIX = "@@ASR@@"
MIB = 1024 * 1024
MAX_PROTOCOL_LINE = 1024 * 1024
MAX_PENDING_EVENTS = 128
WORKER_PATH = Path(__file__).with_name("worker.py")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class BenchmarkError(RuntimeError):
    pass


class WorkerProtocol:
    """Drain both pipes promptly while bounding protocol memory and line size."""

    def __init__(self, process: subprocess.Popen[str]):
        self.process = process
        self.events: queue.Queue[dict[str, Any]] = queue.Queue(MAX_PENDING_EVENTS)
        self.failure: str | None = None
        self.ignored_stdout_lines = 0
        self.stderr_lines = 0
        self.threads = [
            threading.Thread(target=self._read_stdout, daemon=True),
            threading.Thread(target=self._read_stderr, daemon=True),
        ]
        for thread in self.threads:
            thread.start()

    def _put(self, event: dict[str, Any]) -> None:
        try:
            self.events.put_nowait(event)
        except queue.Full:
            self.failure = "Worker exceeded the bounded pending-event limit"

    def _read_stdout(self) -> None:
        try:
            while True:
                line = self.process.stdout.readline(MAX_PROTOCOL_LINE + 1)
                if not line:
                    break
                if len(line) > MAX_PROTOCOL_LINE:
                    self.failure = "Worker exceeded the protocol line limit"
                    break
                if not line.startswith(PREFIX):
                    self.ignored_stdout_lines += 1
                    continue
                try:
                    event = json.loads(line[len(PREFIX):])
                except (ValueError, TypeError):
                    self.failure = "Worker sent malformed protocol JSON"
                    break
                if not isinstance(event, dict) or not isinstance(event.get("type"), str):
                    self.failure = "Worker sent an invalid protocol object"
                    break
                self._put(event)
        except (OSError, ValueError):
            # Closing pipes during bounded shutdown can interrupt a reader.
            pass
        finally:
            self._put({"type": "__eof__"})

    def _read_stderr(self) -> None:
        try:
            while True:
                # Never retain worker output, which could contain audio text.
                line = self.process.stderr.readline(MAX_PROTOCOL_LINE + 1)
                if not line:
                    break
                self.stderr_lines += 1
                if len(line) > MAX_PROTOCOL_LINE:
                    self.failure = "Worker exceeded the stderr line limit"
                    break
        except (OSError, ValueError):
            pass

    def wait_for(self, expected: str, timeout: float, request_id: str | None = None,
                 on_loading=None) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            if self.failure:
                raise BenchmarkError(self.failure)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BenchmarkError(f"Worker {expected} timed out after {timeout:g} seconds")
            try:
                event = self.events.get(timeout=min(0.1, remaining))
            except queue.Empty:
                if self.process.poll() is not None:
                    raise BenchmarkError(f"Worker exited before {expected} (exit code {self.process.returncode})")
                continue
            kind = event["type"]
            if kind == "loading" and expected == "ready":
                if on_loading:
                    on_loading()
                continue
            if kind == "error":
                # Do not persist arbitrary worker text or input paths in errors.
                code = event.get("code")
                suffix = f" ({code})" if isinstance(code, str) and code.replace("_", "").isalnum() else ""
                raise BenchmarkError(f"Worker reported an error{suffix}")
            if kind == "__eof__":
                raise BenchmarkError(f"Worker closed stdout before {expected}")
            if kind != expected:
                raise BenchmarkError(f"Unexpected worker event while waiting for {expected}")
            if request_id is not None and event.get("id") != request_id:
                raise BenchmarkError("Worker returned a mismatched request ID")
            return event

    def join(self, timeout: float = 0.5) -> None:
        deadline = time.monotonic() + timeout
        for thread in self.threads:
            thread.join(max(0, deadline - time.monotonic()))


class MemorySampler:
    """Poll aggregate process-tree memory at the same sampled instant.

    RSS can count shared pages more than once across processes. Private bytes are
    Windows committed private memory, not RSS; they are absent on other hosts.
    """

    def __init__(self, psutil_module, pid: int, interval: float = 0.1):
        self.psutil = psutil_module
        self.root = psutil_module.Process(pid)
        self.interval = interval
        self.started = time.monotonic()
        self.phase = "startup"
        self.phase_lock = threading.Lock()
        self.sample_lock = threading.Lock()
        self.samples: list[dict[str, Any]] = []
        self.tracked = {pid: self.root}
        self.process_names = {}
        self.stopped = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> None:
        self.sample()
        self.thread.start()

    def set_phase(self, phase: str) -> None:
        self.sample()
        with self.phase_lock:
            self.phase = phase
        self.sample()

    def sample(self) -> None:
        with self.sample_lock:
            with self.phase_lock:
                phase = self.phase
            failures = 0
            try:
                for child in self.root.children(recursive=True):
                    self.tracked[child.pid] = child
            except (self.psutil.NoSuchProcess, self.psutil.AccessDenied):
                failures += 1
            rss = 0
            private = 0
            all_private = True
            observed = 0
            dead = []
            processes = []
            for pid, process in list(self.tracked.items()):
                try:
                    info = process.memory_info()
                    rss += info.rss
                    value = getattr(info, "private", None)
                    if value is None:
                        all_private = False
                    else:
                        private += value
                    if pid not in self.process_names:
                        name_getter = getattr(process, "name", None)
                        try:
                            self.process_names[pid] = name_getter() if callable(name_getter) else None
                        except (self.psutil.NoSuchProcess, self.psutil.AccessDenied):
                            self.process_names[pid] = None
                    processes.append({"pid": pid, "name": self.process_names[pid], "rss_bytes": info.rss, "private_bytes": value})
                    observed += 1
                except self.psutil.NoSuchProcess:
                    dead.append(pid)
                except self.psutil.AccessDenied:
                    failures += 1
            for pid in dead:
                self.tracked.pop(pid, None)
            self.samples.append({
                "timestamp_utc": utc_now(),
                "elapsed_seconds": round(time.monotonic() - self.started, 6),
                "phase": phase,
                "process_count": observed,
                "rss_bytes": rss,
                "private_bytes": private if all_private and observed and not failures else None,
                "read_failures": failures,
                "processes": processes,
            })

    def _run(self) -> None:
        while not self.stopped.wait(self.interval):
            self.sample()

    def stop(self) -> None:
        self.stopped.set()
        if self.thread.is_alive():
            self.thread.join(timeout=max(1.0, self.interval * 2))
        self.sample()


def summarize_memory(samples: list[dict[str, Any]]) -> dict[str, Any]:
    def peak(items):
        if not items:
            return {"sample_count": 0, "rss_peak_mib": None, "private_peak_mib": None}
        private_values = [s["private_bytes"] for s in items if s["private_bytes"] is not None]
        return {
            "sample_count": len(items),
            "rss_peak_mib": round(max(s["rss_bytes"] for s in items) / MIB, 3),
            "private_peak_mib": round(max(private_values) / MIB, 3) if private_values else None,
            "max_process_count": max(s["process_count"] for s in items),
            "memory_read_failures": sum(s["read_failures"] for s in items),
        }

    phases = list(dict.fromkeys(s["phase"] for s in samples))
    result = {"overall": peak(samples), "phases": {phase: peak([s for s in samples if s["phase"] == phase]) for phase in phases}}
    result["warm_transcriptions"] = peak([s for s in samples if s["phase"].startswith("warm_transcription_")])
    return result


def audio_metadata(path: Path) -> dict[str, Any]:
    try:
        with wave.open(str(path), "rb") as audio:
            rate = audio.getframerate()
            duration = audio.getnframes() / rate
            channels = audio.getnchannels()
            sample_width = audio.getsampwidth()
    except (wave.Error, OSError, EOFError, ZeroDivisionError) as error:
        raise BenchmarkError("Input must be a readable, non-empty PCM WAV file") from error
    if duration <= 0:
        raise BenchmarkError("Input WAV has no audio frames")
    if duration > 30:
        raise BenchmarkError("Input WAV must be no longer than 30 seconds; split longer recordings into chunks")
    digest = hashlib.sha256()
    with path.open("rb") as audio_file:
        for block in iter(lambda: audio_file.read(1024 * 1024), b""):
            digest.update(block)
    return {"path": str(path), "bytes": path.stat().st_size, "duration_seconds": duration,
            "sample_rate_hz": rate, "channels": channels, "sample_width_bytes": sample_width,
            "sha256": digest.hexdigest()}


def model_metadata(path: Path) -> dict[str, Any]:
    if not path.is_dir():
        raise BenchmarkError("--model-dir must point to an already downloaded local model directory")
    files = [entry for entry in path.rglob("*") if entry.is_file()]
    size = sum(entry.stat().st_size for entry in files)
    return {"name": path.name, "path": str(path), "directory_file_bytes": size,
            "directory_file_mib": round(size / MIB, 3), "file_count": len(files),
            "download_bytes": None,
            "size_note": "Sum of existing file lengths, including symlink targets; network download size was not measured. This is not process memory."}


def offline_environment() -> dict[str, str]:
    environment = dict(os.environ)
    environment.update({"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
                        "HF_HUB_DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1",
                        "PYTHONUTF8": "1", "PYTHONUNBUFFERED": "1"})
    # This also applies to the capture child: avoid a second BLAS thread pool
    # for PCM conversion. The ASR worker sets its own inference thread count.
    environment.update({name: "1" for name in (
        "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS", "OMP_NUM_THREADS",
    )})
    return environment


def local_path(value) -> Path:
    value = str(value)
    if ("\x00" in value or value.startswith(("\\\\", "//"))
            or (re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", value)
                and not re.match(r"^[a-zA-Z]:[\\/]", value))):
        raise BenchmarkError("Use local filesystem paths; URLs and network paths are not accepted")
    path = Path(value).expanduser().resolve()
    if str(path).startswith(("\\\\", "//")):
        raise BenchmarkError("Use local filesystem paths; network paths are not accepted")
    return path


def cleanup_worker(process, sampler, psutil_module, grace_seconds: float = 1.0) -> dict[str, Any]:
    """Close stdin, then bound termination/kill waits for root and known children."""
    tracked = dict(sampler.tracked) if sampler is not None else {}
    # Windows virtualenv python.exe can be a launcher for another python.exe.
    # Capture descendants before closing stdin or terminating that launcher.
    try:
        for child in psutil_module.Process(process.pid).children(recursive=True):
            tracked[child.pid] = child
    except (psutil_module.NoSuchProcess, psutil_module.AccessDenied):
        pass
    mode = "graceful"
    try:
        if process.stdin:
            process.stdin.close()
    except (OSError, ValueError):
        pass
    try:
        process.wait(timeout=grace_seconds)
    except subprocess.TimeoutExpired:
        mode = "terminate"
        try:
            process.terminate()
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=grace_seconds)
        except subprocess.TimeoutExpired:
            mode = "kill"
            try:
                process.kill()
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=grace_seconds)
            except subprocess.TimeoutExpired:
                mode = "kill_timeout"
    remaining_children = []
    if tracked:
        children = [p for pid, p in list(tracked.items()) if pid != process.pid]
        for child in children:
            try:
                child.terminate()
            except (psutil_module.NoSuchProcess, psutil_module.AccessDenied):
                pass
        if children:
            _, alive = psutil_module.wait_procs(children, timeout=grace_seconds)
            for child in alive:
                try:
                    child.kill()
                except (psutil_module.NoSuchProcess, psutil_module.AccessDenied):
                    pass
            _, alive = psutil_module.wait_procs(alive, timeout=grace_seconds)
            remaining_children = [p.pid for p in alive]
    return {"method": mode, "exit_code": process.poll(), "remaining_child_pids": remaining_children}


def close_process_pipes(process, protocol=None) -> None:
    """Avoid blocking close on a pipe still locked by an inherited reader."""
    if protocol:
        protocol.join()
    for index, name in enumerate(["stdin", "stdout", "stderr"]):
        if protocol and index > 0 and protocol.threads[index - 1].is_alive():
            continue
        pipe = getattr(process, name, None)
        if pipe:
            try:
                pipe.close()
            except (OSError, ValueError):
                pass


def write_reports(output_dir: Path, report: dict[str, Any], samples: list[dict[str, Any]]) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    with (output_dir / "report.json").open("w", encoding="utf-8") as report_file:
        json.dump(report, report_file, ensure_ascii=False, indent=2, allow_nan=False)
        report_file.write("\n")
    with (output_dir / "memory-samples.csv").open("w", newline="", encoding="utf-8-sig") as csv_file:
        writer = csv.DictWriter(csv_file, fieldnames=["timestamp_utc", "elapsed_seconds", "phase", "process_count", "rss_mib", "private_mib", "read_failures", "process_memory_mib_json"])
        writer.writeheader()
        for sample in samples:
            writer.writerow({key: sample[key] for key in ["timestamp_utc", "elapsed_seconds", "phase", "process_count", "read_failures"]} |
                            {"rss_mib": round(sample["rss_bytes"] / MIB, 6),
                             "private_mib": round(sample["private_bytes"] / MIB, 6) if sample["private_bytes"] is not None else "",
                             "process_memory_mib_json": json.dumps([
                                 {"pid": process["pid"], "name": process.get("name"), "rss_mib": round(process["rss_bytes"] / MIB, 6),
                                  "private_mib": round(process["private_bytes"] / MIB, 6) if process["private_bytes"] is not None else None}
                                 for process in sample.get("processes", [])], separators=(",", ":"))})


def run_benchmark(args, psutil_module=None, worker_path: Path | None = None) -> dict[str, Any]:
    if psutil_module is None:
        try:
            import psutil as psutil_module
        except ImportError as error:
            raise BenchmarkError("psutil is required; install the local ASR requirements first") from error
    model = local_path(args.model_dir)
    audio = local_path(args.audio)
    output_dir = Path(args.output_dir).resolve()
    initial_memory = psutil_module.virtual_memory()
    available_memory = getattr(initial_memory, "available", None)
    report = {
        "schema_version": 1, "status": "running", "started_at_utc": utc_now(),
        "measurement": "real process-tree samples from this run", "memory_unit": "MiB (1048576 bytes)",
        "scope": "Local ASR worker and descendants; benchmark controller and other applications excluded",
        "limitations": ["Peaks are sampled and may miss activity shorter than the sampling interval.",
                        "Summed process RSS can count shared pages more than once.",
                        "Samples with memory-read failures can undercount RSS; read failures are recorded.",
                        "Windows private memory is committed private bytes, separate from RSS.",
                        "A fresh worker is measured; operating-system file caches are not flushed."],
        "host": {"platform": platform.platform(), "machine": platform.machine(), "processor": platform.processor(),
                 "logical_cpu_count": psutil_module.cpu_count(logical=True),
                 "physical_cpu_count": psutil_module.cpu_count(logical=False),
                 "total_memory_mib": round(initial_memory.total / MIB, 3),
                 "available_memory_mib_at_start": round(available_memory / MIB, 3) if available_memory is not None else None,
                 "benchmark_python": sys.version, "worker_python": str(Path(shutil.which(str(args.python)) or args.python).resolve())},
        "model": model_metadata(model), "audio": audio_metadata(audio),
        "settings": {"cpu_threads": args.threads, "blas_threads": 1, "repeat": args.repeat, "sampling_interval_seconds": args.interval,
                     "startup_timeout_seconds": args.startup_timeout, "task_timeout_seconds": args.task_timeout,
                     "language": args.language, "offline": True, "include_transcript": args.include_transcript},
        "runs": [],
    }
    process = sampler = protocol = None
    started = time.monotonic()
    try:
        command = [str(args.python), "-u", str(worker_path or WORKER_PATH), "--model-dir", str(model),
                   "--threads", str(args.threads), "--language", args.language,
                   "--max-seconds", "30"]
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, encoding="utf-8", errors="replace", bufsize=1,
                                   env=offline_environment(), creationflags=creationflags, shell=False)
        protocol = WorkerProtocol(process)
        sampler = MemorySampler(psutil_module, process.pid, args.interval)
        sampler.start()
        load_started = None

        def begin_load():
            nonlocal load_started
            if load_started is not None:
                raise BenchmarkError("Worker emitted loading more than once")
            load_started = time.monotonic()
            sampler.set_phase("model_load")

        ready = protocol.wait_for("ready", max(0, args.startup_timeout - (time.monotonic() - started)), on_loading=begin_load)
        ready_at = time.monotonic()
        sampler.set_phase("ready_idle")
        report["startup"] = {"wall_seconds": round(ready_at - started, 6),
                             "before_model_load_seconds": round(load_started - started, 6) if load_started else None,
                             "model_load_wall_seconds": round(ready_at - load_started, 6) if load_started else None,
                             "worker_reported_load_seconds": ready.get("load_seconds"),
                             "device": ready.get("device"), "compute_type": ready.get("compute_type")}
        for number in range(1, args.repeat + 1):
            phase = "first_transcription" if number == 1 else f"warm_transcription_{number - 1}"
            sampler.set_phase(phase)
            run_started = time.monotonic()
            request_id = f"benchmark-{number}"
            request = {"type": "transcribe", "id": request_id, "path": str(audio)}
            process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
            process.stdin.flush()
            result = protocol.wait_for("result", max(0, args.task_timeout - (time.monotonic() - run_started)), request_id=request_id)
            duration = time.monotonic() - run_started
            sampler.sample()
            text = result.get("text", "")
            segments = result.get("segments", [])
            if not isinstance(text, str) or not isinstance(segments, list):
                raise BenchmarkError("Worker result had invalid text or segment fields")
            run = {"number": number, "phase": phase, "wall_seconds": round(duration, 6),
                   "real_time_factor": round(duration / report["audio"]["duration_seconds"], 6),
                   "worker_transcribe_seconds": result.get("transcribe_seconds"),
                   "text_characters": len(text), "segment_count": len(segments),
                   "detected_language": result.get("language")}
            if args.include_transcript:
                run["transcript"] = text
                run["segments"] = segments
            report["runs"].append(run)
            sampler.set_phase("ready_idle")
        report["status"] = "complete"
    except (BenchmarkError, OSError, ValueError) as error:
        report["status"] = "failed"
        report["error"] = str(error)
    except (psutil_module.NoSuchProcess, psutil_module.AccessDenied):
        report["status"] = "failed"
        report["error"] = "Worker exited or became inaccessible before memory sampling could begin"
    finally:
        if sampler:
            sampler.set_phase("shutdown")
        if process:
            report["cleanup"] = cleanup_worker(process, sampler, psutil_module, getattr(args, "shutdown_grace", 1.0))
        if sampler:
            sampler.stop()
        if protocol:
            protocol.join()
            report["protocol"] = {"ignored_stdout_lines": protocol.ignored_stdout_lines, "stderr_lines": protocol.stderr_lines,
                                  "reader_threads_still_running": sum(thread.is_alive() for thread in protocol.threads)}
        close_process_pipes(process, protocol)
        report["wall_seconds"] = round(time.monotonic() - started, 6)
        report["finished_at_utc"] = utc_now()
        available_memory = getattr(psutil_module.virtual_memory(), "available", None)
        report["host"]["available_memory_mib_at_end"] = round(available_memory / MIB, 3) if available_memory is not None else None
        samples = sampler.samples if sampler else []
        report["memory"] = summarize_memory(samples)
        write_reports(output_dir, report, samples)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--python", default=sys.executable, help="Python interpreter with the local ASR dependencies")
    parser.add_argument("--model-dir", required=True, help="Existing local CTranslate2 model directory; never downloaded here")
    parser.add_argument("--audio", required=True, help="Local PCM WAV used for every repeat")
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--repeat", type=int, default=3, help="Total transcriptions: first plus warmed repeats")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--language", choices=["zh", "en", "auto"], default="zh")
    parser.add_argument("--interval", type=float, default=0.1)
    parser.add_argument("--startup-timeout", type=float, default=120.0)
    parser.add_argument("--task-timeout", type=float, default=120.0)
    parser.add_argument("--include-transcript", action="store_true", help="Opt in to saving recognized text to the local JSON report")
    return parser


def main(argv=None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not 1 <= args.threads <= 16 or not 1 <= args.repeat <= 100:
        parser.error("threads must be 1..16 and repeat must be 1..100")
    if not 0.02 <= args.interval <= 5 or not 0.1 <= args.startup_timeout <= 3600 or not 0.1 <= args.task_timeout <= 3600:
        parser.error("interval must be 0.02..5 seconds and timeouts must be 0.1..3600 seconds")
    try:
        report = run_benchmark(args)
    except (BenchmarkError, OSError) as error:
        print(f"Benchmark failed: {error}", file=sys.stderr)
        return 1
    print(f"Status: {report['status']}")
    print(f"Report: {Path(args.output_dir).resolve() / 'report.json'}")
    print(f"Worker tree peak RSS: {report['memory']['overall']['rss_peak_mib']} MiB")
    private = report["memory"]["overall"]["private_peak_mib"]
    if private is not None:
        print(f"Worker tree peak private commit: {private} MiB")
    if report["status"] != "complete":
        print(f"Error: {report.get('error', 'Unknown error')}", file=sys.stderr)
    return 0 if report["status"] == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
