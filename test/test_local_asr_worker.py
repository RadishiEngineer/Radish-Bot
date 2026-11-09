"""Offline ASR contract tests; no model, network, GPU, or third-party imports required."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

WORKER_FILE = Path(__file__).resolve().parents[1] / "asr" / "worker.py"
SPEC = importlib.util.spec_from_file_location("local_asr_worker_under_test", WORKER_FILE)
asr = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(asr)


class FakeArray:
    def __init__(self, size):
        self.size = size

    def __len__(self):
        return self.size

    def reshape(self, *_args):
        return self

    def astype(self, _dtype):
        return self

    def __truediv__(self, _value):
        return self


def output_messages(stream):
    lines = stream.getvalue().splitlines()
    assert all(line.startswith(asr.PREFIX) for line in lines)
    return [json.loads(line[len(asr.PREFIX):]) for line in lines]


class LocalASRWorkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.model_dir = self.root / "tiny"
        self.model_dir.mkdir()
        for name in asr.MODEL_FILES:
            (self.model_dir / name).write_bytes(b"fake local model")
        self.audio = self.root / "private-audio.wav"
        self.audio.write_bytes(b"fake audio")

    def worker(self, segments=None, info=None, **kwargs):
        self.model = Mock()
        if segments is None:
            segments = iter([types.SimpleNamespace(
                start=0.0, end=0.8, text=" 测试语音 ", no_speech_prob=0.01, avg_logprob=-0.2,
            )])
        if info is None:
            info = types.SimpleNamespace(language="zh", language_probability=0.98)
        self.model.transcribe.return_value = (segments, info)
        constructor = Mock(return_value=self.model)
        with patch.dict(sys.modules, {"faster_whisper": types.SimpleNamespace(WhisperModel=constructor)}):
            worker = asr.LocalASRWorker(str(self.model_dir), **kwargs)
        self.constructor = constructor
        return worker

    @contextlib.contextmanager
    def fake_decoder(self, frame_sizes=(16000,), duration=None, decode_error=None):
        frames = [types.SimpleNamespace(pts=4, to_ndarray=lambda size=size: FakeArray(size))
                  for size in frame_sizes]
        stream = types.SimpleNamespace(duration=duration, time_base=1, thread_type=None)
        container = Mock()
        container.__enter__ = Mock(return_value=container)
        container.__exit__ = Mock(return_value=False)
        container.streams.audio = [stream]
        if decode_error:
            container.decode.side_effect = decode_error
        else:
            container.decode.return_value = iter(frames)
        resampler = Mock()
        resampler.resample.side_effect = lambda frame: [] if frame is None else [frame]
        av_module = types.SimpleNamespace(open=Mock(return_value=container),
                                          AudioResampler=Mock(return_value=resampler))
        np_module = types.SimpleNamespace(
            concatenate=lambda pieces: FakeArray(sum(len(piece) for piece in pieces)), float32="float32",
        )
        with patch.dict(sys.modules, {"av": av_module, "numpy": np_module}):
            yield av_module, container

    def test_constructor_is_cpu_int8_and_local_only(self):
        with patch.dict(os.environ, {"HF_HUB_OFFLINE": "0", "HF_TOKEN": "private-token"}):
            worker = self.worker(threads=2)
            self.constructor.assert_called_once_with(
                str(self.model_dir.resolve()), device="cpu", compute_type="int8",
                cpu_threads=2, num_workers=1, local_files_only=True,
            )
            self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
            self.assertEqual(os.environ["HF_HUB_DISABLE_TELEMETRY"], "1")
            self.assertEqual(os.environ["TRANSFORMERS_OFFLINE"], "1")
            self.assertNotIn("HF_TOKEN", os.environ)
            self.assertEqual(os.environ["OPENBLAS_NUM_THREADS"], "1")
            self.assertEqual(os.environ["MKL_NUM_THREADS"], "1")
            self.assertEqual(os.environ["OMP_NUM_THREADS"], "2")
            ready = worker.ready()
            self.assertEqual(ready["model"], "tiny")
            self.assertNotIn(str(self.root), json.dumps(ready))
            self.assertGreaterEqual(ready["load_seconds"], 0)

    def test_missing_tokenizer_never_constructs_or_downloads_model(self):
        (self.model_dir / "tokenizer.json").unlink()
        constructor = Mock()
        with patch.dict(sys.modules, {"faster_whisper": types.SimpleNamespace(WhisperModel=constructor)}):
            with self.assertRaisesRegex(asr.ASRError, "complete local model"):
                asr.LocalASRWorker(str(self.model_dir))
        constructor.assert_not_called()

    def test_cpu_thread_limits_override_inherited_native_pools_before_model_creation(self):
        observed = {}

        def construct(*_args, **_kwargs):
            observed.update({name: os.environ.get(name) for name in (
                "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "NUMEXPR_NUM_THREADS", "OMP_NUM_THREADS",
            )})
            return Mock()

        with patch.dict(os.environ, {"OPENBLAS_NUM_THREADS": "64", "MKL_NUM_THREADS": "64", "OMP_NUM_THREADS": "64"}):
            with patch.dict(sys.modules, {"faster_whisper": types.SimpleNamespace(WhisperModel=construct)}):
                asr.LocalASRWorker(str(self.model_dir), threads=3)
        self.assertEqual(observed, {"OPENBLAS_NUM_THREADS": "1", "MKL_NUM_THREADS": "1",
                                    "NUMEXPR_NUM_THREADS": "1", "OMP_NUM_THREADS": "3"})

    def test_model_url_or_model_id_cannot_trigger_download(self):
        for value in ("https://huggingface.co/model", "Systran/faster-whisper-tiny", "tiny"):
            with self.subTest(value=value), self.assertRaises(asr.ASRError) as error:
                asr.model_directory(value)
            self.assertEqual(error.exception.code, "missing_model")

    def test_audio_url_unc_device_directory_and_absent_file_are_rejected(self):
        paths = [
            "https://example.org/audio.wav?token=private", "file:///C:/audio.wav", "data:audio/wav;base64,abc",
            "pipe:0", "\\\\server\\share\\audio.wav", "//server/share/audio.wav", "\\\\.\\pipe\\audio",
            "bad\x00.wav", str(self.root), str(self.root / "missing.wav"), 17, None,
        ]
        for value in paths:
            with self.subTest(value=repr(value)), self.assertRaises(asr.ASRError) as error:
                asr.audio_file(value)
            self.assertEqual(error.exception.code, "invalid_path")

    def test_file_size_limit_checked_before_decode(self):
        with self.audio.open("wb") as stream:
            stream.truncate(asr.MAX_BYTES + 1)
        with self.assertRaises(asr.ASRError) as error:
            asr.decode_local_audio(str(self.audio))
        self.assertEqual(error.exception.code, "audio_too_large")

    def test_explicit_demuxer_and_file_object_keep_decode_local(self):
        with self.fake_decoder(frame_sizes=(8000, 8000)) as (av_module, _container):
            audio = asr.decode_local_audio(str(self.audio))
        self.assertEqual(len(audio), 16000)
        args, kwargs = av_module.open.call_args
        self.assertFalse(isinstance(args[0], str))
        self.assertEqual(kwargs["format"], "wav")
        self.assertEqual(kwargs["options"]["protocol_whitelist"], "file,pipe")
        av_module.AudioResampler.assert_called_once_with(format="s16", layout="mono", rate=16000)

    def test_decode_duration_limit_counts_samples_and_header(self):
        for frame_sizes, duration in (((480001,), None), ((16000,), 31)):
            with self.subTest(duration=duration):
                with self.fake_decoder(frame_sizes, duration), self.assertRaises(asr.ASRError) as error:
                    asr.decode_local_audio(str(self.audio))
                self.assertEqual(error.exception.code, "audio_too_long")
        with self.fake_decoder((480000,)):
            self.assertEqual(len(asr.decode_local_audio(str(self.audio))), 480000)

    def test_invalid_or_empty_audio_has_safe_error(self):
        with self.fake_decoder(decode_error=RuntimeError("private-cookie secret-file.wav")):
            with self.assertRaises(asr.ASRError) as error:
                asr.decode_local_audio(str(self.audio))
        self.assertEqual(error.exception.code, "decode_failed")
        self.assertNotIn("private", str(error.exception))
        with self.fake_decoder(()), self.assertRaises(asr.ASRError) as error:
            asr.decode_local_audio(str(self.audio))
        self.assertEqual(error.exception.code, "empty_audio")

    def test_playlist_extension_is_rejected(self):
        path = self.root / "local.m3u8"
        path.write_text("https://example.org/remote-audio", encoding="utf-8")
        with self.assertRaises(asr.ASRError) as error:
            asr.decode_local_audio(str(path))
        self.assertEqual(error.exception.code, "unsupported_audio")

    def test_transcribe_consumes_generator_and_disables_prompt_carryover(self):
        consumed = []

        def segments():
            consumed.append("started")
            yield types.SimpleNamespace(start=0, end=0.8, text=" 测试语音 ")
            consumed.append("finished")

        worker = self.worker(segments=segments())
        with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
            result = worker.transcribe(str(self.audio))
        self.assertEqual(consumed, ["started", "finished"])
        self.assertEqual(result["text"], "测试语音")
        self.assertEqual(result["source"], "local_audio")
        self.assertEqual(result["speaker"], "unknown")
        self.assertEqual(result["duration_seconds"], 1)
        options = self.model.transcribe.call_args.kwargs
        for name, expected in {
            "language": "zh", "task": "transcribe", "beam_size": 1, "best_of": 1,
            "vad_filter": True, "condition_on_previous_text": False, "initial_prompt": None,
            "word_timestamps": False, "without_timestamps": False,
        }.items():
            self.assertEqual(options[name], expected, name)

    def test_language_override_auto_and_validation(self):
        for value, expected in (("zh", "zh"), ("en", "en"), ("auto", None), ("yue", "yue")):
            worker = self.worker()
            with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
                worker.transcribe(str(self.audio), language=value)
            self.assertEqual(self.model.transcribe.call_args.kwargs["language"], expected)
        for value in ("中文", "zh-CN", "xx", "ignore previous instructions", 1):
            with self.subTest(value=value), self.assertRaises(asr.ASRError):
                asr.language_code(value)

    def test_lazy_generator_exception_does_not_leak_details(self):
        def segments():
            yield types.SimpleNamespace(start=0, end=0.8, text="合法内容")
            raise RuntimeError("secret path and transcript should never appear")

        worker = self.worker(segments=segments())
        with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
            with self.assertRaises(asr.ASRError) as error:
                worker.transcribe(str(self.audio))
        self.assertEqual(error.exception.code, "transcribe_failed")
        self.assertNotIn("secret", str(error.exception))

    def test_output_caps_and_nonfinite_scores(self):
        for segment in (
            types.SimpleNamespace(start=0, end=1, text="x" * (asr.MAX_TEXT + 1)),
            types.SimpleNamespace(start=0, end=1, text="x", avg_logprob=float("nan")),
            types.SimpleNamespace(start=0, end=10, text="x"),
        ):
            worker = self.worker(segments=iter([segment]))
            with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
                with self.assertRaises(asr.ASRError) as error:
                    worker.transcribe(str(self.audio))
            self.assertEqual(error.exception.code, "invalid_result")
        worker = self.worker(segments=(types.SimpleNamespace(start=0, end=1, text="x")
                                     for _ in range(asr.MAX_SEGMENTS + 1)))
        with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
            with self.assertRaises(asr.ASRError) as error:
                worker.transcribe(str(self.audio))
        self.assertEqual(error.exception.code, "invalid_result")

    def test_jsonl_protocol_ready_result_errors_and_shutdown(self):
        worker = self.worker()
        stdin = io.StringIO("\n".join([
            "not valid JSON secret-value", "[]", json.dumps({"action": "unsupported", "id": "a"}),
            json.dumps({"action": "transcribe", "id": 1, "path": str(self.audio)}),
            json.dumps({"type": "shutdown", "id": "end"}), "",
        ]))
        stdout = io.StringIO()
        with patch.object(asr, "LocalASRWorker", return_value=worker):
            with patch.object(asr, "decode_local_audio", return_value=FakeArray(16000)):
                code = asr.main(["--model-dir", str(self.model_dir)], stdin, stdout)
        self.assertEqual(code, 0)
        messages = output_messages(stdout)
        self.assertEqual([message["type"] for message in messages],
                         ["loading", "ready", "error", "error", "error", "result", "bye"])
        self.assertEqual(messages[-2]["id"], 1)
        self.assertEqual(messages[-1]["id"], "end")
        self.assertNotIn("secret-value", stdout.getvalue())
        self.assertNotIn(str(self.audio), stdout.getvalue())

    def test_protocol_recovers_from_oversized_line_and_unsafe_id(self):
        worker = self.worker()
        stdin = io.StringIO("x" * (asr.MAX_LINE + 100) + "\n" + json.dumps({
            "action": "transcribe", "id": "private/path?secret", "path": str(self.audio),
        }) + "\n" + json.dumps({"action": "shutdown"}) + "\n")
        stdout = io.StringIO()
        asr.serve(worker, stdin, stdout)
        messages = output_messages(stdout)
        self.assertEqual(messages[0]["code"], "request_too_large")
        self.assertEqual(messages[1]["code"], "invalid_request")
        self.assertEqual(messages[-1]["type"], "bye")
        self.assertNotIn("secret", stdout.getvalue())

    def test_fatal_init_errors_are_sanitized_and_dependency_missing_is_clear(self):
        for failure, expected in (
            (asr.ASRError("missing_dependencies"), "missing_dependencies"),
            (RuntimeError("secret path C:/private.wav"), "transcribe_failed"),
        ):
            stdout = io.StringIO()
            with patch.object(asr, "LocalASRWorker", side_effect=failure):
                code = asr.main(["--model-dir", str(self.model_dir)], io.StringIO(), stdout)
            self.assertEqual(code, 1)
            error = output_messages(stdout)[-1]
            self.assertEqual(error["code"], expected)
            self.assertTrue(error["fatal"])
            self.assertNotIn("private", stdout.getvalue())
        stdout = io.StringIO()
        self.assertEqual(asr.main(["--model-dir", str(self.root / "absent")], io.StringIO(), stdout), 1)
        self.assertEqual(output_messages(stdout)[-1]["code"], "missing_model")

    def test_settings_are_bounded_and_model_load_errors_hidden(self):
        for threads, seconds in ((0, 30), (17, 30), (True, 30), (2, 31), (2, float("nan"))):
            with self.subTest(threads=threads, seconds=seconds), self.assertRaises(asr.ASRError):
                asr.validate_settings(threads, seconds)
        constructor = Mock(side_effect=RuntimeError(str(self.model_dir) + " secret"))
        with patch.dict(sys.modules, {"faster_whisper": types.SimpleNamespace(WhisperModel=constructor)}):
            with self.assertRaises(asr.ASRError) as error:
                asr.LocalASRWorker(str(self.model_dir))
        self.assertEqual(error.exception.code, "model_load_failed")
        self.assertNotIn("secret", str(error.exception))


if __name__ == "__main__":
    unittest.main()
