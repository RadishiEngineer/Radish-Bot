"""Offline tests: synthetic child processes, no ASR models or network access."""

import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import textwrap
import time
import types
import unittest
from unittest import mock


ASR_DIR = Path(__file__).resolve().parents[1] / "asr"
with mock.patch.object(sys, "path", [str(ASR_DIR)] + sys.path):
    SPEC = importlib.util.spec_from_file_location("local_asr_preview", ASR_DIR / "preview.py")
    preview = importlib.util.module_from_spec(SPEC)
    SPEC.loader.exec_module(preview)


class FakeProcess:
    def __init__(self, pid):
        self.pid = pid
        self.descendants = []
        self.terminated = False
        self.killed = False

    def children(self, recursive=True):
        return self.descendants

    def memory_info(self):
        return types.SimpleNamespace(rss=10 * preview.benchmark.MIB, private=20 * preview.benchmark.MIB)

    def name(self):
        return "python.exe"

    def terminate(self):
        self.terminated = True

    def kill(self):
        self.killed = True


class FakePsutil:
    class NoSuchProcess(Exception):
        pass

    class AccessDenied(Exception):
        pass

    def __init__(self):
        self.processes = {}

    def Process(self, pid):
        return self.processes.setdefault(pid, FakeProcess(pid))

    @staticmethod
    def cpu_count(logical=True):
        return 4

    @staticmethod
    def virtual_memory():
        return types.SimpleNamespace(total=8192 * preview.benchmark.MIB, available=4096 * preview.benchmark.MIB)

    @staticmethod
    def wait_procs(processes, timeout):
        return processes, []


CHUNK = {
    "type": "chunk", "index": 1, "start_seconds": 0, "end_seconds": 2,
    "duration_seconds": 2, "processing_seconds": 0.25,
    "real_time_factor": 0.125, "characters": 7, "segment_count": 1,
}


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.model = self.root / "test-local-model"
        self.model.mkdir()
        self.audio = self.root / "test-local.wav"
        self.audio.write_bytes(b"fixture-not-decoded-by-supervisor")
        self.args = preview.build_parser().parse_args([
            "--model-dir", str(self.model), "--audio", str(self.audio),
            "--seconds", "10", "--chunk-seconds", "2", "--report-dir", str(self.root / "report"),
            "--timeout", "2", "--startup-timeout", "1", "--task-timeout", "1",
        ])
        self.args.shutdown_grace = 0.1
        self.stdout = io.StringIO()

    def run_pipeline(self, code):
        path = self.root / "synthetic-pipeline.py"
        path.write_text(textwrap.dedent(code), encoding="utf-8")
        with contextlib.redirect_stdout(self.stdout):
            return preview.run_preview(self.args, psutil_module=FakePsutil(), pipeline_path=path)

    def events_program(self, events, suffix=""):
        return "import json, os, sys\nassert os.environ['HF_HUB_OFFLINE'] == '1'\n" + "\n".join(
            "print('@@ASR@@' + " + repr(json.dumps(event)) + ", flush=True)" for event in events
        ) + "\n" + suffix

    def assert_temporary_audio_removed(self):
        self.assertEqual(list(Path(self.args.report_dir).glob(".preview-audio-*")), [])

    def test_success_metrics_no_text_retained_without_opt_in(self):
        event = CHUNK | {"text": "private conversation"}
        report = self.run_pipeline(self.events_program([
            {"type": "phase", "phase": "model_load"},
            {"type": "preview_ready", "load_seconds": 0.2}, event, {"type": "complete"},
        ]))
        self.assertEqual(report["status"], "complete")
        self.assertEqual(report["processed_seconds"], 2)
        self.assertEqual(report["characters"], 7)
        self.assertEqual(report["processing_real_time_factor"], 0.125)
        self.assertEqual(report["model_load_seconds"], 0.2)
        self.assertEqual(report["host"]["available_memory_mib_at_start"], 4096)
        self.assertEqual(report["host"]["available_memory_mib_at_end"], 4096)
        saved = (Path(self.args.report_dir) / "report.json").read_text(encoding="utf-8")
        self.assertNotIn("private conversation", saved)
        self.assertEqual(self.stdout.getvalue(), "")
        self.assertTrue(report["temporary_audio_removed"])
        self.assertTrue((Path(self.args.report_dir) / "memory-samples.csv").is_file())
        self.assert_temporary_audio_removed()

    def test_save_transcript_is_an_independent_explicit_flag(self):
        self.args.save_transcript = True
        report = self.run_pipeline(self.events_program([CHUNK | {"text": "local text"}, {"type": "complete"}]))
        self.assertEqual(report["chunks"][0]["text"], "local text")
        self.assertEqual(self.stdout.getvalue(), "")

    def test_show_text_does_not_save_it_and_escapes_control_characters(self):
        self.args.show_text = True
        report = self.run_pipeline(self.events_program([CHUNK | {"text": "hello\x1b[31m"}, {"type": "complete"}]))
        self.assertNotIn("text", report["chunks"][0])
        self.assertNotIn("\x1b", self.stdout.getvalue())
        self.assertIn("\\u001b", self.stdout.getvalue())

    def test_capture_error_keeps_partial_metrics_and_redacts_diagnostics(self):
        secret = "https://example.invalid/private?token=secret C:/private/audio.wav"
        program = self.events_program([
            CHUNK, {"type": "error", "code": "capture_failed", "message": secret},
        ], "print(" + repr(secret) + ", file=sys.stderr, flush=True)")
        report = self.run_pipeline(program)
        self.assertEqual(report["status"], "failed")
        self.assertEqual(report["error_code"], "capture_failed")
        self.assertEqual(report["processed_seconds"], 2)
        self.assertEqual(report["chunk_count"], 1)
        self.assertNotIn("token=secret", json.dumps(report))
        self.assertEqual(self.stdout.getvalue(), "")
        self.assert_temporary_audio_removed()

    def test_blocked_capture_is_killed_and_leftover_wav_removed(self):
        self.args.timeout = 0.2
        report = self.run_pipeline('''
            import pathlib, sys, time
            directory = pathlib.Path(sys.argv[sys.argv.index('--temp-dir') + 1])
            (directory / 'unfinished.wav').write_bytes(b'private audio')
            time.sleep(60)
        ''')
        self.assertEqual(report["error_code"], "pipeline_timeout")
        self.assertLess(report["wall_seconds"], 3)
        self.assertIsNotNone(report["cleanup"]["exit_code"])
        self.assert_temporary_audio_removed()

    def test_invalid_metrics_cannot_break_json_report(self):
        report = self.run_pipeline(self.events_program([CHUNK | {"duration_seconds": float("nan")}]))
        self.assertEqual(report["error_code"], "protocol_failed")
        self.assertEqual(report["chunks"], [])
        with (Path(self.args.report_dir) / "report.json").open(encoding="utf-8") as handle:
            self.assertEqual(json.load(handle)["status"], "failed")

    def test_no_audio_is_failure(self):
        report = self.run_pipeline(self.events_program([{"type": "complete"}]))
        self.assertEqual(report["error_code"], "capture_failed")

    def test_process_crash_generates_safe_failure_report(self):
        report = self.run_pipeline("raise RuntimeError('https://example.invalid/signed?token=hidden')")
        self.assertEqual(report["error_code"], "pipeline_failed")
        self.assertNotIn("token=hidden", json.dumps(report))
        self.assert_temporary_audio_removed()

    def test_keyboard_interrupt_runs_cleanup(self):
        reader = types.SimpleNamespace(is_alive=lambda: False)
        protocol = types.SimpleNamespace(failure=None, threads=[reader, reader], join=lambda: None,
                                         events=types.SimpleNamespace(get=mock.Mock(side_effect=KeyboardInterrupt)))
        with mock.patch.object(preview.benchmark, "WorkerProtocol", return_value=protocol):
            report = self.run_pipeline("import time; time.sleep(60)")
        self.assertEqual(report["error_code"], "cancelled")
        self.assertIsNotNone(report["cleanup"]["exit_code"])
        self.assert_temporary_audio_removed()

    def test_url_audio_is_rejected_before_child_launch(self):
        self.args.audio = "https://example.invalid/file.wav"
        with mock.patch.object(preview.subprocess, "Popen") as popen:
            with self.assertRaises(ValueError):
                preview.run_preview(self.args, psutil_module=FakePsutil())
        popen.assert_not_called()


class PipelineTests(unittest.TestCase):
    def test_one_worker_process_reused_and_each_chunk_wav_removed(self):
        with tempfile.TemporaryDirectory() as temp:
            args = types.SimpleNamespace(model_dir=temp, audio="local.wav", room=None, threads=2, language="zh",
                                         startup_timeout=1, task_timeout=1, chunk_seconds=1, seconds=2,
                                         temp_dir=temp, show_text=False, save_transcript=False)
            process = types.SimpleNamespace(stdin=io.StringIO(), pid=123)
            protocol = types.SimpleNamespace(wait_for=mock.Mock(side_effect=[
                {"load_seconds": 0.1}, {"text": "first", "segments": []}, {"text": "second", "segments": []},
            ]))
            def chunks(*unused, **kwargs):
                for index in range(2):
                    yield preview.capture.PCMChunk(index, index, index + 1, b"\x00\x00" * 16000)
                    self.assertEqual(list(Path(temp).glob("*.wav")), [])
            wire = io.StringIO()
            with (mock.patch.object(sys, "stdout", wire),
                  mock.patch.object(preview.subprocess, "Popen", return_value=process) as popen,
                  mock.patch.object(preview.benchmark, "WorkerProtocol", return_value=protocol),
                  mock.patch.object(preview.benchmark, "cleanup_worker", return_value={"exit_code": 0, "remaining_child_pids": []}),
                  mock.patch.object(preview.benchmark, "close_process_pipes"),
                  mock.patch.dict(sys.modules, {"psutil": FakePsutil()}),
                  mock.patch.object(preview.capture, "open_source", return_value=contextlib.nullcontext("source")),
                  mock.patch.object(preview.capture, "iter_pcm_chunks", side_effect=chunks)):
                result = preview.internal_pipeline(args)
            self.assertEqual(result, 0)
            popen.assert_called_once()
            self.assertFalse(popen.call_args.kwargs["shell"])
            self.assertEqual(popen.call_args.kwargs["env"]["HF_HUB_OFFLINE"], "1")
            self.assertEqual(len(process.stdin.getvalue().splitlines()), 2)
            self.assertNotIn("first", wire.getvalue())
            self.assertIn('"type": "complete"', wire.getvalue())
            self.assertEqual(list(Path(temp).glob("*.wav")), [])

    def test_cleanup_snapshots_launcher_descendants_without_sampler(self):
        psutil = FakePsutil()
        child = psutil.Process(22)
        psutil.Process(11).descendants = [child]
        process = mock.Mock(pid=11)
        process.poll.return_value = 0
        result = preview.benchmark.cleanup_worker(process, None, psutil, grace_seconds=0.1)
        self.assertTrue(child.terminated)
        self.assertEqual(result["remaining_child_pids"], [])


if __name__ == "__main__":
    unittest.main()
