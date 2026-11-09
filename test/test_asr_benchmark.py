"""No model, psutil installation, audio device, or network required."""

import argparse
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import time
import types
import unittest
from unittest import mock
import wave


MODULE_PATH = Path(__file__).resolve().parents[1] / "asr" / "benchmark.py"
SPEC = importlib.util.spec_from_file_location("asr_benchmark", MODULE_PATH)
benchmark = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(benchmark)


class FakePsutil:
    class NoSuchProcess(Exception):
        pass

    class AccessDenied(Exception):
        pass

    def __init__(self):
        self.processes = {}

    def Process(self, pid):
        if pid not in self.processes:
            self.processes[pid] = FakeProcess(pid)
        return self.processes[pid]

    @staticmethod
    def cpu_count(logical=True):
        return 8 if logical else 4

    @staticmethod
    def virtual_memory():
        return types.SimpleNamespace(total=16 * 1024 * benchmark.MIB)

    @staticmethod
    def wait_procs(processes, timeout):
        return (processes, [])


class FakeProcess:
    def __init__(self, pid, rss=10 * benchmark.MIB, private=20 * benchmark.MIB):
        self.pid = pid
        self.rss = rss
        self.private = private
        self.descendants = []
        self.terminated = False
        self.killed = False

    def children(self, recursive=True):
        return self.descendants

    def memory_info(self):
        return types.SimpleNamespace(rss=self.rss, private=self.private)

    def terminate(self):
        self.terminated = True

    def kill(self):
        self.killed = True


class MemoryTests(unittest.TestCase):
    def test_phase_peaks_sum_same_sample_instead_of_independent_process_peaks(self):
        psutil = FakePsutil()
        root = psutil.Process(11)
        child = psutil.Process(12)
        root.descendants = [child]
        sampler = benchmark.MemorySampler(psutil, root.pid)
        root.rss, child.rss = 100 * benchmark.MIB, 5 * benchmark.MIB
        sampler.sample()
        sampler.phase = "first_transcription"
        root.rss, child.rss = 5 * benchmark.MIB, 100 * benchmark.MIB
        sampler.sample()
        peaks = benchmark.summarize_memory(sampler.samples)
        self.assertEqual(peaks["overall"]["rss_peak_mib"], 105)
        self.assertEqual(peaks["phases"]["startup"]["rss_peak_mib"], 105)
        self.assertEqual(peaks["phases"]["first_transcription"]["max_process_count"], 2)
        self.assertEqual(peaks["overall"]["private_peak_mib"], 40)

    def test_missing_private_measurement_is_unavailable_not_zero(self):
        psutil = FakePsutil()
        root = psutil.Process(11)
        root.private = None
        sampler = benchmark.MemorySampler(psutil, root.pid)
        sampler.sample()
        self.assertIsNone(sampler.samples[0]["private_bytes"])
        self.assertIsNone(benchmark.summarize_memory(sampler.samples)["overall"]["private_peak_mib"])

    def test_inaccessible_child_marks_sample_incomplete(self):
        psutil = FakePsutil()
        child = psutil.Process(12)
        child.memory_info = mock.Mock(side_effect=FakePsutil.AccessDenied())
        psutil.Process(11).descendants = [child]
        sampler = benchmark.MemorySampler(psutil, 11)
        sampler.sample()
        self.assertEqual(sampler.samples[0]["read_failures"], 1)
        self.assertIsNone(sampler.samples[0]["private_bytes"])

    def test_warm_peaks_exclude_first_run(self):
        samples = [{"phase": phase, "rss_bytes": rss * benchmark.MIB, "private_bytes": None,
                    "process_count": 1, "read_failures": 0}
                   for phase, rss in [("first_transcription", 100), ("warm_transcription_1", 20), ("warm_transcription_2", 30)]]
        self.assertEqual(benchmark.summarize_memory(samples)["warm_transcriptions"]["rss_peak_mib"], 30)

    def test_cleanup_escalates_and_reaps_known_children(self):
        process = mock.Mock(pid=11)
        process.wait.side_effect = [subprocess.TimeoutExpired("worker", 0.1),
                                    subprocess.TimeoutExpired("worker", 0.1), None]
        process.poll.return_value = -9
        child = FakeProcess(12)
        psutil = FakePsutil()
        psutil.wait_procs = mock.Mock(side_effect=[([], [child]), ([child], [])])
        sampler = types.SimpleNamespace(tracked={11: FakeProcess(11), 12: child})
        result = benchmark.cleanup_worker(process, sampler, psutil, grace_seconds=0.1)
        process.stdin.close.assert_called_once()
        process.terminate.assert_called_once()
        process.kill.assert_called_once()
        self.assertTrue(child.terminated)
        self.assertTrue(child.killed)
        self.assertEqual(result["method"], "kill")
        self.assertEqual(result["remaining_child_pids"], [])


class ProtocolTests(unittest.TestCase):
    def protocol_for(self, stdout):
        process = types.SimpleNamespace(stdout=io.StringIO(stdout), stderr=io.StringIO(""), poll=lambda: None)
        protocol = benchmark.WorkerProtocol(process)
        protocol.join()
        return protocol

    def test_malformed_json_rejected(self):
        protocol = self.protocol_for("@@ASR@@{invalid}\n")
        with self.assertRaisesRegex(benchmark.BenchmarkError, "malformed"):
            protocol.wait_for("ready", 0.1)

    def test_line_length_is_bounded(self):
        with mock.patch.object(benchmark, "MAX_PROTOCOL_LINE", 100):
            protocol = self.protocol_for("@@ASR@@" + "x" * 101)
        with self.assertRaisesRegex(benchmark.BenchmarkError, "line limit"):
            protocol.wait_for("ready", 0.1)

    def test_event_queue_is_bounded(self):
        with mock.patch.object(benchmark, "MAX_PENDING_EVENTS", 2):
            protocol = self.protocol_for(('@@ASR@@{"type":"ready"}\n') * 20)
        self.assertLessEqual(protocol.events.qsize(), 2)
        with self.assertRaisesRegex(benchmark.BenchmarkError, "pending-event limit"):
            protocol.wait_for("ready", 0.1)

    def test_mismatched_request_is_rejected(self):
        protocol = self.protocol_for('@@ASR@@{"type":"result","id":"wrong"}\n')
        with self.assertRaisesRegex(benchmark.BenchmarkError, "mismatched"):
            protocol.wait_for("result", 0.1, "expected")

    def test_arbitrary_worker_error_text_is_not_exposed(self):
        secret = "recognised private conversation"
        protocol = self.protocol_for('@@ASR@@' + json.dumps({"type": "error", "message": secret}) + "\n")
        with self.assertRaises(benchmark.BenchmarkError) as caught:
            protocol.wait_for("ready", 0.1)
        self.assertNotIn(secret, str(caught.exception))


class SubprocessTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.model = self.root / "tiny-local"
        self.model.mkdir()
        (self.model / "model.bin").write_bytes(b"model-file")
        self.audio = self.root / "local.wav"
        with wave.open(str(self.audio), "wb") as audio:
            audio.setnchannels(1)
            audio.setsampwidth(2)
            audio.setframerate(16000)
            audio.writeframes(b"\x00\x00" * 1600)
        self.args = argparse.Namespace(python=sys.executable, model_dir=str(self.model), audio=str(self.audio),
                                       threads=2, repeat=3, output_dir=str(self.root / "results"),
                                       interval=0.02, startup_timeout=2.0, task_timeout=0.5,
                                       language="zh", include_transcript=False, shutdown_grace=0.1)

    def run_worker(self, code):
        worker = self.root / "fake-worker.py"
        worker.write_text(textwrap.dedent(code), encoding="utf-8")
        return benchmark.run_benchmark(self.args, psutil_module=FakePsutil(), worker_path=worker)

    def test_measures_phases_writes_reports_and_omits_transcript(self):
        report = self.run_worker('''
            import json, os, sys, time
            assert os.environ['HF_HUB_OFFLINE'] == '1'
            assert os.environ['TRANSFORMERS_OFFLINE'] == '1'
            def emit(data):
                print('@@ASR@@' + json.dumps(data), flush=True)
            emit({'type': 'loading'})
            time.sleep(0.03)
            emit({'type': 'ready', 'device': 'cpu', 'compute_type': 'int8', 'load_seconds': 0.03})
            for line in sys.stdin:
                request = json.loads(line)
                time.sleep(0.03)
                emit({'type': 'result', 'id': request['id'], 'text': 'private local transcript',
                      'segments': [{'text': 'private local transcript'}], 'transcribe_seconds': 0.03, 'language': 'zh'})
        ''')
        self.assertEqual(report["status"], "complete")
        self.assertEqual(len(report["runs"]), 3)
        self.assertAlmostEqual(report["audio"]["duration_seconds"], 0.1)
        self.assertEqual(report["model"]["directory_file_bytes"], 10)
        self.assertIsNone(report["model"]["download_bytes"])
        self.assertGreater(report["runs"][0]["real_time_factor"], 0)
        self.assertGreater(report["startup"]["model_load_wall_seconds"], 0)
        for phase in ["startup", "model_load", "first_transcription", "warm_transcription_1", "warm_transcription_2"]:
            self.assertIn(phase, report["memory"]["phases"])
        self.assertEqual(report["cleanup"]["exit_code"], 0)
        contents = (Path(self.args.output_dir) / "report.json").read_text(encoding="utf-8")
        self.assertNotIn("private local transcript", contents)
        self.assertTrue((Path(self.args.output_dir) / "memory-samples.csv").is_file())

    def test_process_failure_still_produces_failure_report(self):
        report = self.run_worker("raise SystemExit(7)")
        self.assertEqual(report["status"], "failed")
        self.assertEqual(report["cleanup"]["exit_code"], 7)
        self.assertTrue((Path(self.args.output_dir) / "report.json").is_file())
        self.assertLess(report["wall_seconds"], 2.0)

    def test_transcription_timeout_terminates_worker_with_bounded_waits(self):
        self.args.task_timeout = 0.15
        started = time.monotonic()
        report = self.run_worker('''
            import sys, time
            print('@@ASR@@{"type":"ready"}', flush=True)
            sys.stdin.readline()
            time.sleep(60)
        ''')
        self.assertEqual(report["status"], "failed")
        self.assertIn("timed out", report["error"])
        self.assertIn(report["cleanup"]["method"], ["terminate", "kill"])
        self.assertLess(time.monotonic() - started, 3.0)
        self.assertIsNotNone(report["cleanup"]["exit_code"])

    def test_startup_timeout_also_stops_silent_worker(self):
        self.args.startup_timeout = 0.15
        report = self.run_worker("import time; time.sleep(60)")
        self.assertEqual(report["status"], "failed")
        self.assertIn("timed out", report["error"])
        self.assertEqual(report["runs"], [])
        self.assertLess(report["wall_seconds"], 3.0)
        self.assertIsNotNone(report["cleanup"]["exit_code"])

    def test_transcript_saved_only_with_explicit_option(self):
        self.args.repeat = 1
        self.args.include_transcript = True
        report = self.run_worker('''
            import json, sys
            print('@@ASR@@{"type":"ready"}', flush=True)
            for line in sys.stdin:
                request = json.loads(line)
                print('@@ASR@@' + json.dumps({'type': 'result', 'id': request['id'], 'text': 'local text', 'segments': []}), flush=True)
        ''')
        self.assertEqual(report["runs"][0]["transcript"], "local text")


if __name__ == "__main__":
    unittest.main()
