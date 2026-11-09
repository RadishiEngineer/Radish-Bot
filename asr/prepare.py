"""Explicit model download step. Recognition itself always runs offline."""
from pathlib import Path
import argparse
import hashlib
import json
import os
import sys

MODELS = {
    "tiny": {"repo": "Systran/faster-whisper-tiny", "revision": "d90ca5fe260221311c53c58e660288d3deb8d356"},
    "base": {"repo": "Systran/faster-whisper-base", "revision": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"},
}
FILES = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt", "README.md"]
ROOT = Path(__file__).resolve().parent.parent


def prepare(model, model_root):
    selected = MODELS[model]
    target = Path(model_root).resolve() / ("faster-whisper-" + model)
    # This command downloads only public model weights. No audio or credentials are inputs.
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    from huggingface_hub import snapshot_download
    snapshot_download(repo_id=selected["repo"], revision=selected["revision"],
                      allow_patterns=FILES, local_dir=str(target), max_workers=1, token=False)
    records = []
    for name in FILES:
        path = target / name
        if not path.is_file():
            raise RuntimeError("模型文件不完整，请重试准备步骤。")
        digest = hashlib.sha256()
        with path.open("rb") as handle:
            for data in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(data)
        records.append({"name": name, "bytes": path.stat().st_size, "sha256": digest.hexdigest()})
    manifest = {"model": model, "repo": selected["repo"], "revision": selected["revision"],
                "files": records, "total_bytes": sum(record["bytes"] for record in records)}
    (target / "local-model.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def main():
    parser = argparse.ArgumentParser(description="Download public, revision-pinned local ASR weights (no audio input).")
    parser.add_argument("--model", choices=MODELS, default="tiny")
    parser.add_argument("--model-root", type=Path, default=ROOT / ".cache" / "asr-models")
    args = parser.parse_args()
    try:
        manifest = prepare(args.model, args.model_root)
    except Exception:
        print(json.dumps({"ok": False, "error": "模型准备失败，请检查网络及磁盘空间后重试；没有处理或上传音频。"}, ensure_ascii=False))
        return 1
    print(json.dumps({"ok": True, "model": manifest["model"], "revision": manifest["revision"],
                      "model_bytes": manifest["total_bytes"]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
