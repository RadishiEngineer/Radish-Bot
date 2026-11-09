#!/usr/bin/env python3
"""Bounded local audio-to-text preview, without chat APIs or automatic replies.

A supervisor measures the capture/ASR process tree and can stop a blocked media
read. Temporary audio chunks are owned and removed by the supervisor. Recognition
uses an existing local model; only an explicitly selected public room is fetched.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import time

import benchmark
import capture


ERRORS = {
    "capture_failed": "Audio capture failed or the public room is unavailable.",
    "worker_failed": "Local speech recognition failed or exceeded its time limit.",
    "pipeline_failed": "The local preview process failed.",
    "pipeline_timeout": "The preview exceeded its absolute wall time limit.",
    "protocol_failed": "The local preview returned an invalid response.",
    "cancelled": "The preview was interrupted.",
    "invalid_configuration": "Check the local model, audio source, and preview settings.",
}


def emit(event, stream):
    stream.write(benchmark.PREFIX + json.dumps(event, ensure_ascii=False, allow_nan=False) + "\n")
    stream.flush()


def internal_pipeline(args) -> int:
    """Runs only in an isolated child; the supervisor enforces the wall deadline."""
    wire = sys.stdout
    process = protocol = None
    processed = 0.0
    count = 0
    status = "complete"
    error_code = None
    stage = "worker"
    cleanup = None
    try:
        emit({"type": "phase", "phase": "model_load"}, wire)
        startup_started = time.monotonic()
        command = [sys.executable, "-u", str(Path(__file__).with_name("worker.py")),
                   "--model-dir", args.model_dir, "--threads", str(args.threads),
                   "--language", args.language, "--max-seconds", "30"]
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, encoding="utf-8", errors="replace", bufsize=1, shell=False,
                                   env=benchmark.offline_environment(),
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0)
        protocol = benchmark.WorkerProtocol(process)
        ready = protocol.wait_for("ready", max(0, args.startup_timeout - (time.monotonic() - startup_started)))
        emit({"type": "preview_ready", "worker_pid": process.pid,
              "load_seconds": ready.get("load_seconds"), "device": ready.get("device"),
              "compute_type": ready.get("compute_type")}, wire)
        stage = "capture"
        emit({"type": "phase", "phase": "capture"}, wire)
        # Do not forward library diagnostics, which can contain signed URLs.
        with open(os.devnull, "w", encoding="utf-8") as quiet:
            with contextlib.redirect_stdout(quiet), contextlib.redirect_stderr(quiet):
                with capture.open_source(file=args.audio, room=args.room) as source:
                    chunks = capture.iter_pcm_chunks(source, chunk_seconds=args.chunk_seconds, max_seconds=args.seconds)
                    try:
                        iterator = iter(chunks)
                        while True:
                            stage = "capture"
                            emit({"type": "phase", "phase": "capture"}, wire)
                            try:
                                chunk = next(iterator)
                            except StopIteration:
                                break
                            stage = "worker"
                            emit({"type": "phase", "phase": "transcription"}, wire)
                            path = Path(args.temp_dir) / f"chunk-{count:04d}.wav"
                            started = time.monotonic()
                            try:
                                capture.write_wav(chunk, path)
                                request_id = f"preview-{count}"
                                request = {"type": "transcribe", "id": request_id, "path": str(path)}
                                process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
                                process.stdin.flush()
                                result = protocol.wait_for("result", max(0, args.task_timeout - (time.monotonic() - started)), request_id=request_id)
                            finally:
                                path.unlink(missing_ok=True)
                            elapsed = time.monotonic() - started
                            text = result.get("text", "")
                            segments = result.get("segments", [])
                            if not isinstance(text, str) or not isinstance(segments, list):
                                raise benchmark.BenchmarkError("Invalid result")
                            processed += chunk.duration_seconds
                            count += 1
                            event = {"type": "chunk", "index": count, "start_seconds": chunk.start_seconds,
                                     "end_seconds": chunk.end_seconds, "duration_seconds": chunk.duration_seconds,
                                     "processing_seconds": round(elapsed, 6),
                                     "real_time_factor": round(elapsed / chunk.duration_seconds, 6),
                                     "characters": len(text), "segment_count": len(segments)}
                            if args.show_text or args.save_transcript:
                                event["text"] = text
                            emit(event, wire)
                    finally:
                        chunks.close()
        if not count:
            raise capture.CaptureError("No audio")
    except (Exception, KeyboardInterrupt) as error:
        status = "failed"
        error_code = "cancelled" if isinstance(error, KeyboardInterrupt) else ("capture_failed" if stage == "capture" else "worker_failed")
    finally:
        if process:
            import psutil
            # Only the ASR worker lives beneath this child. The supervisor also
            # knows the whole tree and handles forced pipeline termination.
            try:
                cleanup = benchmark.cleanup_worker(process, None, psutil, grace_seconds=1.0)
                if cleanup["exit_code"] is None or cleanup["remaining_child_pids"]:
                    status, error_code = "failed", "worker_failed"
            except Exception:
                status, error_code = "failed", "worker_failed"
            benchmark.close_process_pipes(process, protocol)
    if status == "failed":
        emit({"type": "error", "code": error_code, "processed_seconds": processed, "chunk_count": count}, wire)
        return 1
    emit({"type": "complete", "processed_seconds": processed, "chunk_count": count, "worker_cleanup": cleanup}, wire)
    return 0


def validate_arguments(args):
    capture._limits(args.chunk_seconds, args.seconds)
    if not 1 <= args.threads <= 16:
        raise ValueError("invalid threads")
    if not all(math.isfinite(value) and 0.1 <= value <= 300 for value in [args.startup_timeout, args.task_timeout]):
        raise ValueError("invalid timeouts")
    if args.timeout is not None and (not math.isfinite(args.timeout) or not 0.1 <= args.timeout <= 900):
        raise ValueError("invalid wall timeout")
    args.model_dir = str(benchmark.local_path(args.model_dir))
    if not Path(args.model_dir).is_dir():
        raise ValueError("missing local model")
    args.report_dir = str(benchmark.local_path(args.report_dir))
    if args.audio is not None:
        args.audio = str(capture.validate_local_file(args.audio))
    else:
        args.room = capture.validate_room_id(args.room)


def validated_chunk(event):
    fields = ["index", "start_seconds", "end_seconds", "duration_seconds", "processing_seconds", "real_time_factor", "characters", "segment_count"]
    try:
        result = {key: event[key] for key in fields}
    except KeyError:
        raise benchmark.BenchmarkError("protocol_failed") from None
    for key, value in result.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise benchmark.BenchmarkError("protocol_failed")
    if (result["duration_seconds"] <= 0 or result["duration_seconds"] > 30
            or result["end_seconds"] <= result["start_seconds"]
            or any(not isinstance(result[key], int) for key in ["index", "characters", "segment_count"])):
        raise benchmark.BenchmarkError("protocol_failed")
    return result


def run_preview(args, psutil_module=None, pipeline_path=None):
    if psutil_module is None:
        import psutil as psutil_module
    validate_arguments(args)
    output_dir = Path(args.report_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    timeout = args.timeout if args.timeout is not None else args.seconds + args.startup_timeout + args.task_timeout + 15
    initial_memory = psutil_module.virtual_memory()
    available_memory = getattr(initial_memory, "available", None)
    report = {
        "schema_version": 1, "kind": "local_asr_preview", "status": "running",
        "started_at_utc": benchmark.utc_now(), "source": "public_room" if args.room is not None else "local_file",
        "room_id": args.room, "model_name": Path(args.model_dir).name,
        "settings": {"seconds": args.seconds, "chunk_seconds": args.chunk_seconds, "threads": args.threads, "blas_threads": 1,
                     "language": args.language, "absolute_timeout_seconds": timeout, "sample_interval_seconds": 0.1,
                     "save_transcript": args.save_transcript, "audio_upload": False, "automatic_replies": False},
        "scope": "Capture/decoder pipeline process and ASR worker descendants; supervisor and other applications excluded",
        "memory_unit": "MiB (1048576 bytes)",
        "memory_notes": ["Peaks are sampled; sub-interval peaks may be missed.",
                         "Summed RSS may count shared pages more than once.",
                         "Private memory is Windows committed private bytes, separate from RSS."],
        "host": {"logical_cpu_count": psutil_module.cpu_count(logical=True),
                 "total_memory_mib": round(initial_memory.total / benchmark.MIB, 3),
                 "available_memory_mib_at_start": round(available_memory / benchmark.MIB, 3) if available_memory is not None else None},
        "chunks": [], "processed_seconds": 0.0, "characters": 0,
    }
    process = sampler = protocol = None
    started = time.monotonic()
    temp = tempfile.TemporaryDirectory(prefix=".preview-audio-", dir=output_dir)
    try:
        command = [sys.executable, "-u", str(pipeline_path or Path(__file__).resolve()), "--internal-run",
                   "--model-dir", args.model_dir, "--seconds", str(args.seconds), "--chunk-seconds", str(args.chunk_seconds),
                   "--threads", str(args.threads), "--language", args.language, "--report-dir", args.report_dir,
                   "--startup-timeout", str(args.startup_timeout), "--task-timeout", str(args.task_timeout),
                   "--temp-dir", temp.name]
        command += ["--room", args.room] if args.room is not None else ["--audio", args.audio]
        if args.show_text:
            command.append("--show-text")
        if args.save_transcript:
            command.append("--save-transcript")
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, encoding="utf-8", errors="replace", bufsize=1, shell=False,
                                   env=benchmark.offline_environment(),
                                   creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0)
        protocol = benchmark.WorkerProtocol(process)
        sampler = benchmark.MemorySampler(psutil_module, process.pid, interval=0.1)
        sampler.start()
        while True:
            remaining = timeout - (time.monotonic() - started)
            if remaining <= 0:
                raise TimeoutError()
            if protocol.failure:
                raise benchmark.BenchmarkError("protocol_failed")
            try:
                event = protocol.events.get(timeout=min(0.1, remaining))
            except queue.Empty:
                if process.poll() is not None:
                    raise benchmark.BenchmarkError("pipeline_failed")
                continue
            kind = event.get("type")
            if kind == "phase":
                if event.get("phase") not in {"capture", "transcription", "model_load"}:
                    raise benchmark.BenchmarkError("protocol_failed")
                sampler.set_phase(event["phase"])
            elif kind == "preview_ready":
                load_seconds = event.get("load_seconds")
                if ("model_load_seconds" in report or isinstance(load_seconds, bool)
                        or not isinstance(load_seconds, (int, float)) or not math.isfinite(load_seconds) or load_seconds < 0):
                    raise benchmark.BenchmarkError("protocol_failed")
                report["model_load_seconds"] = event.get("load_seconds")
                report["device"] = "cpu"
                report["compute_type"] = "int8"
            elif kind == "chunk":
                chunk = validated_chunk(event)
                if chunk["index"] != len(report["chunks"]) + 1 or len(report["chunks"]) >= 120:
                    raise benchmark.BenchmarkError("protocol_failed")
                text = event.get("text")
                if args.show_text and isinstance(text, str):
                    # JSON escaping prevents terminal control sequences from
                    # being interpreted while preserving Chinese characters.
                    print(json.dumps({"chunk": chunk["index"], "text": text}, ensure_ascii=False), flush=True)
                if args.save_transcript and isinstance(text, str):
                    chunk["text"] = text
                report["chunks"].append(chunk)
                report["processed_seconds"] += chunk["duration_seconds"]
                report["characters"] += chunk["characters"]
            elif kind == "complete":
                if not report["chunks"]:
                    raise benchmark.BenchmarkError("capture_failed")
                worker_cleanup = event.get("worker_cleanup")
                if isinstance(worker_cleanup, dict):
                    report["worker_cleanup"] = {key: worker_cleanup.get(key) for key in ["method", "exit_code", "remaining_child_pids"]}
                report["status"] = "complete"
                break
            elif kind == "error":
                code = event.get("code")
                raise benchmark.BenchmarkError(code if code in ERRORS else "pipeline_failed")
            else:
                raise benchmark.BenchmarkError("pipeline_failed" if kind == "__eof__" else "protocol_failed")
    except TimeoutError:
        report.update(status="failed", error_code="pipeline_timeout", error=ERRORS["pipeline_timeout"])
    except KeyboardInterrupt:
        report.update(status="failed", error_code="cancelled", error=ERRORS["cancelled"])
    except (Exception, KeyboardInterrupt) as error:
        code = str(error) if isinstance(error, benchmark.BenchmarkError) and str(error) in ERRORS else "pipeline_failed"
        report.update(status="failed", error_code=code, error=ERRORS[code])
    finally:
        if sampler:
            sampler.set_phase("shutdown")
        if process:
            try:
                report["cleanup"] = benchmark.cleanup_worker(process, sampler, psutil_module, grace_seconds=getattr(args, "shutdown_grace", 1.0))
                if report["cleanup"]["exit_code"] is None or report["cleanup"]["remaining_child_pids"]:
                    report.update(status="failed", error_code="pipeline_failed", error=ERRORS["pipeline_failed"])
            except Exception:
                report.update(status="failed", error_code="pipeline_failed", error=ERRORS["pipeline_failed"])
        if sampler:
            sampler.stop()
        benchmark.close_process_pipes(process, protocol)
        try:
            target = Path(temp.name).resolve()
            if target.parent != output_dir.resolve() or not target.name.startswith(".preview-audio-"):
                raise OSError("Temporary audio directory validation failed")
            temp.cleanup()
            report["temporary_audio_removed"] = True
        except OSError:
            report["temporary_audio_removed"] = False
            report.update(status="failed", error_code="pipeline_failed", error=ERRORS["pipeline_failed"])
        report["chunk_count"] = len(report["chunks"])
        report["wall_seconds"] = round(time.monotonic() - started, 6)
        report["processing_seconds"] = round(sum(chunk["processing_seconds"] for chunk in report["chunks"]), 6)
        report["processing_real_time_factor"] = round(report["processing_seconds"] / report["processed_seconds"], 6) if report["processed_seconds"] else None
        report["finished_at_utc"] = benchmark.utc_now()
        available_memory = getattr(psutil_module.virtual_memory(), "available", None)
        report["host"]["available_memory_mib_at_end"] = round(available_memory / benchmark.MIB, 3) if available_memory is not None else None
        samples = sampler.samples if sampler else []
        report["memory"] = benchmark.summarize_memory(samples)
        benchmark.write_reports(output_dir, report, samples)
    return report


def build_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", required=True)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--room", help="Public numeric Bilibili room ID; no account cookies loaded")
    sources.add_argument("--audio", help="Existing local audio/video file")
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--chunk-seconds", type=float, default=10)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--language", choices=["zh", "en", "auto"], default="zh")
    parser.add_argument("--report-dir", required=True)
    parser.add_argument("--show-text", action="store_true", help="Print recognized text to this local terminal")
    parser.add_argument("--save-transcript", action="store_true", help="Save recognized text in the local JSON report")
    parser.add_argument("--startup-timeout", type=float, default=120)
    parser.add_argument("--task-timeout", type=float, default=120)
    parser.add_argument("--timeout", type=float, default=None, help="Absolute wall limit, up to 900 seconds")
    parser.add_argument("--internal-run", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--temp-dir", help=argparse.SUPPRESS)
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.internal_run:
        return internal_pipeline(args)
    try:
        report = run_preview(args)
    except (OSError, ValueError, ImportError, benchmark.BenchmarkError):
        print(ERRORS["invalid_configuration"], file=sys.stderr)
        return 1
    print(f"Status: {report['status']}; chunks: {report['chunk_count']}; audio: {report['processed_seconds']:.2f} seconds")
    print(f"Pipeline tree peak RSS: {report['memory']['overall']['rss_peak_mib']} MiB")
    print(f"Report: {Path(args.report_dir) / 'report.json'}")
    if report["status"] != "complete":
        print(report["error"], file=sys.stderr)
    return 0 if report["status"] == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
