"""Persistent RapidOCR CPU worker. Only JSON over inherited stdin/stdout; no ports."""
import base64
import contextlib
import io
import json
import math
from pathlib import Path
import sys
import warnings

PROTOCOL = sys.stdout
PREFIX = "@@OCR@@"
MAX_BYTES = 8 * 1024 * 1024
MAX_LINE = ((MAX_BYTES + 2) // 3) * 4 + 256
MODEL_DIR = Path(__file__).resolve().parent / "models"
MODEL_FILES = {"Det": "det.onnx", "Cls": "cls.onnx", "Rec": "rec.onnx"}


def send(value):
    PROTOCOL.write(PREFIX + json.dumps(value, ensure_ascii=False, allow_nan=False) + "\n")
    PROTOCOL.flush()


def engine_params(local=True):
    from rapidocr import EngineType, LangDet, LangRec, ModelType, OCRVersion
    params = {
        "Global.text_score": 0.0,
        "Global.max_side_len": 2048,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
    }
    for stage in MODEL_FILES:
        params[stage + ".engine_type"] = EngineType.ONNXRUNTIME
        params[stage + ".model_type"] = ModelType.MOBILE
        params[stage + ".ocr_version"] = OCRVersion.PPOCRV4
    params["Det.lang_type"] = LangDet.CH
    params["Rec.lang_type"] = LangRec.CH
    if local:
        for stage, name in MODEL_FILES.items():
            model = MODEL_DIR / name
            if not model.is_file():
                raise RuntimeError("OCR models missing; run setup first")
            params[stage + ".model_path"] = str(model)
    return params


def build_engine(local=True):
    from rapidocr import RapidOCR
    return RapidOCR(params=engine_params(local))


def recognize(engine, data_url):
    if not isinstance(data_url, str) or len(data_url) > MAX_LINE:
        raise ValueError("Invalid image")
    header, encoded = data_url.split(",", 1)
    if header not in ["data:image/" + ext + ";base64" for ext in ("png", "jpeg", "gif", "webp")]:
        raise ValueError("Invalid image type")
    raw = base64.b64decode(encoded, validate=True)
    if not raw or len(raw) > MAX_BYTES:
        raise ValueError("Image exceeds limit")
    from PIL import Image
    import numpy as np
    # 防止小文件声明超大像素导致内存耗尽。GIF 仅识别首帧。
    Image.MAX_IMAGE_PIXELS = 16_000_000
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(raw)) as image:
            if image.width * image.height > 16_000_000:
                raise ValueError("Image pixel limit")
            image.seek(0)
            if image.mode in ("RGBA", "LA") or "transparency" in image.info:
                rgba = image.convert("RGBA")
                background = Image.new("RGBA", rgba.size, "white")
                image = Image.alpha_composite(background, rgba).convert("RGB")
            else:
                image = image.convert("RGB")
            image.thumbnail((2048, 2048))
            output = engine(np.asarray(image)[:, :, ::-1].copy())
    texts = []
    for text, score in zip(output.txts or (), output.scores or ()):
        confidence = float(score)
        if not isinstance(text, str) or not math.isfinite(confidence):
            raise ValueError("Invalid OCR result")
        texts.append({"text": text, "confidence": min(1.0, max(0.0, confidence))})
    if len(texts) > 2000 or sum(len(entry["text"]) for entry in texts) > 16000:
        raise ValueError("OCR output exceeds limit")
    return {"texts": texts}


def prepare():
    # 仅安装阶段允许 RapidOCR 下载模型；运行阶段所有路径都指向本地。
    import shutil
    from rapidocr.inference_engine.base import FileInfo, InferSession
    if all((MODEL_DIR / name).is_file() for name in MODEL_FILES.values()):
        build_engine(local=True)
        print("RapidOCR CPU local models ready (no download).")
        return
    engine = build_engine(local=False)
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    for stage, name in MODEL_FILES.items():
        cfg = engine.cfg[stage]
        info = InferSession.get_model_url(FileInfo(cfg.engine_type, cfg.ocr_version, cfg.task_type, cfg.lang_type, cfg.model_type))
        source = Path(engine.cfg.Global.model_root_dir) / Path(info["model_dir"]).name
        shutil.copyfile(source, MODEL_DIR / name)
    build_engine(local=True)
    print("RapidOCR CPU models ready.")


def main():
    if "--prepare" in sys.argv:
        prepare()
        return
    try:
        with contextlib.redirect_stdout(sys.stderr):
            engine = build_engine()
    except Exception:
        send({"fatal": True})
        return
    send({"ready": True})
    while True:
        line = sys.stdin.readline(MAX_LINE + 1)
        if not line:
            break
        if len(line) > MAX_LINE or not line.endswith("\n"):
            send({"fatal": True})
            break
        request_id = None
        try:
            request = json.loads(line)
            request_id = request["id"]
            with contextlib.redirect_stdout(sys.stderr):
                result = recognize(engine, request["image"])
            send({"id": request_id, **result})
        except Exception:
            send({"id": request_id, "error": "recognition_failed"})


if __name__ == "__main__":
    main()
