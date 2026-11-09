#!/usr/bin/env bash
set -euo pipefail
PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_DIR"
# 源码依赖的构建安装子进程也必须禁用缓存。
export PIP_NO_CACHE_DIR=1 PIP_DEFAULT_TIMEOUT=30 PIP_RETRIES=2
PYTHON_BIN="${LOCAL_OCR_SETUP_PYTHON:-python3}"
"$PYTHON_BIN" -c 'import sys; assert (3,10) <= sys.version_info[:2] < (3,14), "Use Python 3.10-3.13"'
"$PYTHON_BIN" -m venv .venv-ocr
.venv-ocr/bin/python -m pip install --upgrade pip
.venv-ocr/bin/python -m pip install -r ocr/requirements.txt
.venv-ocr/bin/python ocr/worker.py --prepare
echo 'Local OCR is ready. Restart the bot to use it.'
