"""Offline capture checks: python -m unittest discover -s test -p test_asr_capture.py."""

import contextlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest import mock
import wave


MODULE_PATH = Path(__file__).resolve().parents[1] / "asr" / "capture.py"
SPEC = importlib.util.spec_from_file_location("asr_capture_under_test", MODULE_PATH)
capture = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = capture
SPEC.loader.exec_module(capture)


class FakeFrame:
    def __init__(self, samples, value=b"\x01\x00", padding=0):
        self.samples = samples
        self.planes = (value * samples + b"\xff" * padding,)
        self.pts = 123


class FakeContainer:
    def __init__(self, frames, has_audio=True):
        self.frames = frames
        self.audio = object()
        self.streams = types.SimpleNamespace(audio=[self.audio] if has_audio else [])
        self.closed = False
        self.decoded_frames = 0
        self.demux_source = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.closed = True

    def demux(self, audio):
        self.demux_source = audio
        for frame in self.frames:
            def decode(frame=frame):
                self.decoded_frames += 1
                return [frame]
            yield types.SimpleNamespace(decode=decode)


def fake_av(container, flush_frames=()):
    class FakeResampler:
        def __init__(self, **kwargs):
            assert kwargs == {"format": "s16", "layout": "mono", "rate": 16000}

        def resample(self, frame):
            if frame is None:
                return flush_frames
            assert frame.pts is None
            return [frame]

    return types.SimpleNamespace(open=mock.Mock(return_value=container), AudioResampler=FakeResampler)


class CaptureChunkTests(unittest.TestCase):
    def chunks(self, frames, chunk_seconds=1, max_seconds=120, flush_frames=()):
        container = FakeContainer(frames)
        av = fake_av(container, flush_frames)
        with mock.patch.dict(sys.modules, {"av": av}):
            chunks = list(capture.iter_pcm_chunks(io.BytesIO(), chunk_seconds, max_seconds))
        self.assertTrue(container.closed)
        self.assertIs(container.demux_source, container.audio)
        return chunks, container

    def test_cross_frame_boundaries_and_plane_padding(self):
        chunks, _ = self.chunks([FakeFrame(10_000, padding=64), FakeFrame(20_000, padding=128), FakeFrame(4_000)])
        self.assertEqual([len(chunk.pcm) for chunk in chunks], [32000, 32000, 4000])
        self.assertEqual([(c.start_seconds, c.end_seconds) for c in chunks], [(0, 1), (1, 2), (2, 2.125)])
        self.assertEqual([c.index for c in chunks], [0, 1, 2])
        self.assertTrue(all(c.sample_rate == 16000 for c in chunks))
        self.assertEqual(b"".join(c.pcm for c in chunks), b"\x01\x00" * 34000)
        self.assertEqual(chunks[-1].duration_seconds, .125)

    def test_duration_cap_stops_decoding_without_consuming_all_frames(self):
        chunks, container = self.chunks([FakeFrame(15_000)] * 1000, max_seconds=2.25)
        self.assertEqual([len(chunk.pcm) for chunk in chunks], [32000, 32000, 8000])
        self.assertEqual(chunks[-1].end_seconds, 2.25)
        self.assertEqual(container.decoded_frames, 3)

    def test_one_frame_can_span_several_chunks(self):
        chunks, _ = self.chunks([FakeFrame(50_000)])
        self.assertEqual([len(c.pcm) for c in chunks], [32000, 32000, 32000, 4000])

    def test_exact_boundary_does_not_emit_empty_chunk(self):
        chunks, _ = self.chunks([FakeFrame(32000)])
        self.assertEqual([len(c.pcm) for c in chunks], [32000, 32000])

    def test_resampler_tail_is_flushed(self):
        chunks, _ = self.chunks([FakeFrame(15000)], flush_frames=[FakeFrame(1000)])
        self.assertEqual([len(c.pcm) for c in chunks], [32000])

    def test_generator_close_releases_container(self):
        container = FakeContainer([FakeFrame(16000)] * 100)
        with mock.patch.dict(sys.modules, {"av": fake_av(container)}):
            chunks = capture.iter_pcm_chunks(io.BytesIO(), 1, 120)
            next(chunks)
            self.assertFalse(container.closed)
            chunks.close()
        self.assertTrue(container.closed)
        self.assertEqual(container.decoded_frames, 1)

    def test_missing_audio_track_has_actionable_error(self):
        container = FakeContainer([], has_audio=False)
        with mock.patch.dict(sys.modules, {"av": fake_av(container)}):
            with self.assertRaisesRegex(capture.CaptureError, "no audio track"):
                list(capture.iter_pcm_chunks(io.BytesIO()))
        self.assertTrue(container.closed)

    def test_decode_exception_does_not_expose_stream_url(self):
        container = FakeContainer([])
        av = fake_av(container)
        av.open.side_effect = RuntimeError("https://example.test/signed?token=secret")
        with mock.patch.dict(sys.modules, {"av": av}):
            with self.assertRaisesRegex(capture.CaptureError, "Audio decoding failed") as raised:
                list(capture.iter_pcm_chunks(io.BytesIO()))
        self.assertNotIn("secret", str(raised.exception))

    def test_invalid_duration_limits_are_rejected_before_import(self):
        for chunk_seconds, max_seconds in [(0, 10), (31, 10), (1, 0), (1, 121), (float("nan"), 10), (1, float("inf"))]:
            with self.subTest(chunk_seconds=chunk_seconds, max_seconds=max_seconds):
                with self.assertRaises(ValueError):
                    list(capture.iter_pcm_chunks(io.BytesIO(), chunk_seconds, max_seconds))


class SourceTests(unittest.TestCase):
    def test_source_validation_rejects_urls_and_network_shares(self):
        for value in ["https://live.bilibili.com/123", "file:///C:/audio.wav", "pipe:0", "http:example", "\\\\server\\share\\audio.wav", "//server/share/audio.wav"]:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    capture.validate_local_file(value)

    def test_real_local_file_only(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "audio.wav"
            path.write_bytes(b"test")
            self.assertEqual(capture.validate_local_file(path), path.resolve())
            with self.assertRaises(ValueError):
                capture.validate_local_file(temp)
            with self.assertRaises(ValueError):
                capture.validate_local_file(Path(temp) / "missing.wav")

    def test_positive_room_id_only(self):
        self.assertEqual(capture.validate_room_id("0009308312"), "9308312")
        for value in ["", "0", -1, "+123", "12/3", "https://live.bilibili.com/123", True, "1;echo x", "9999999999999999999"]:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    capture.validate_room_id(value)

    def test_exactly_one_source_is_required(self):
        for kwargs in [{}, {"file": "any.wav", "room": "123"}]:
            with self.assertRaises(ValueError):
                with capture.open_source(**kwargs):
                    pass

    def test_streamlink_fixed_url_limits_stream_selection_and_cleanup(self):
        stream = io.BytesIO(b"audio")
        audio_stream = types.SimpleNamespace(open=mock.Mock(return_value=stream))
        video_stream = types.SimpleNamespace(open=mock.Mock())
        session = types.SimpleNamespace(set_option=mock.Mock(), http=types.SimpleNamespace(close=mock.Mock()), streams=mock.Mock(return_value={"audio_only": audio_stream, "worst": video_stream}))
        streamlink = types.SimpleNamespace(Streamlink=mock.Mock(return_value=session))
        with mock.patch.dict(sys.modules, {"streamlink": streamlink}):
            with capture.open_source(room="9308312") as reader:
                self.assertEqual(reader.read(), b"audio")
                self.assertFalse(stream.closed)
        session.streams.assert_called_once_with("https://live.bilibili.com/9308312")
        session.set_option.assert_any_call("ringbuffer-size", 2 * 1024 * 1024)
        session.set_option.assert_any_call("stream-timeout", 10)
        session.set_option.assert_any_call("stream-segment-attempts", 1)
        session.set_option.assert_any_call("webbrowser", False)
        session.set_option.assert_any_call("http-trust-env", False)
        self.assertTrue(stream.closed)
        session.http.close.assert_called_once()
        video_stream.open.assert_not_called()

    def test_streamlink_uses_worst_when_audio_only_not_exposed(self):
        selected = object()
        self.assertIs(capture._choose_stream({"best": object(), "worst": selected}), selected)

    def test_streamlink_failure_closes_session_without_echoing_signed_url(self):
        session = types.SimpleNamespace(set_option=mock.Mock(), http=types.SimpleNamespace(close=mock.Mock()), streams=mock.Mock(side_effect=RuntimeError("https://example.test/?token=secret")))
        with mock.patch.dict(sys.modules, {"streamlink": types.SimpleNamespace(Streamlink=lambda: session)}):
            with self.assertRaises(capture.CaptureError) as raised:
                with capture.open_source(room=123):
                    pass
        self.assertNotIn("secret", str(raised.exception))
        session.http.close.assert_called_once()

    def test_network_reader_byte_limit_and_small_reads(self):
        stream = io.BytesIO(b"a" * 100_000)
        reader = capture._BoundedReader(stream, max_bytes=40_000)
        self.assertEqual(len(reader.read(-1)), 32768)
        self.assertEqual(len(reader.read(50_000)), 7232)
        self.assertEqual(reader.read(0), b"")
        with self.assertRaises(capture.CaptureError):
            reader.read(1)
        reader.close()
        self.assertTrue(stream.closed)


class OutputTests(unittest.TestCase):
    def test_wav_format_and_refusal_to_overwrite(self):
        chunk = capture.PCMChunk(0, 0, .5, b"\x01\x00" * 8000)
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp) / "chunk.wav"
            capture.write_wav(chunk, output)
            with wave.open(str(output), "rb") as wav:
                self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate(), wav.getnframes()), (1, 2, 16000, 8000))
                self.assertEqual(wav.readframes(8000), chunk.pcm)
            with self.assertRaises(FileExistsError):
                capture.write_wav(chunk, output)

    def test_cli_writes_bounded_manifest_without_source_path(self):
        with tempfile.TemporaryDirectory() as temp:
            source = Path(temp) / "sensitive-source.wav"
            source.write_bytes(b"test")
            output_dir = Path(temp) / "out"
            container = FakeContainer([FakeFrame(20000)])
            with mock.patch.dict(sys.modules, {"av": fake_av(container)}), contextlib.redirect_stdout(io.StringIO()):
                result = capture.main(["--file", str(source), "--seconds", "1.25", "--chunk-seconds", "1", "--out-dir", str(output_dir)])
            self.assertEqual(result, 0)
            manifest_text = (output_dir / "manifest.json").read_text(encoding="utf-8")
            manifest = json.loads(manifest_text)
            self.assertEqual([c["pcm_bytes"] for c in manifest["chunks"]], [32000, 8000])
            self.assertEqual(manifest["source_type"], "file")
            self.assertNotIn("sensitive-source", manifest_text)
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(capture.main(["--file", str(source), "--out-dir", str(output_dir)]), 1)


if __name__ == "__main__":
    unittest.main()
