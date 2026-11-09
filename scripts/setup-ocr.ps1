$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$previousPipNoCacheDir = $env:PIP_NO_CACHE_DIR
$previousPipTimeout = $env:PIP_DEFAULT_TIMEOUT
$previousPipRetries = $env:PIP_RETRIES
Push-Location -LiteralPath $projectDir
try {
    # 环境变量会传给源码构建子进程；仅主命令加 --no-cache-dir 不足以覆盖它们。
    $env:PIP_NO_CACHE_DIR = '1'
    $env:PIP_DEFAULT_TIMEOUT = '30'
    $env:PIP_RETRIES = '2'
    $pythonBin = if ($env:LOCAL_OCR_SETUP_PYTHON) { $env:LOCAL_OCR_SETUP_PYTHON } else { 'python' }
    & $pythonBin -c 'import sys; sys.exit(not ((3,10) <= sys.version_info[:2] < (3,14)))'
    if ($LASTEXITCODE -ne 0) { throw 'Python version check failed' }
    & $pythonBin -m venv .venv-ocr
    if ($LASTEXITCODE -ne 0) { throw 'Cannot create OCR virtual environment' }
    & '.venv-ocr/Scripts/python.exe' -m pip install --upgrade pip --no-cache-dir --progress-bar off --timeout 30 --retries 2
    if ($LASTEXITCODE -ne 0) { throw 'Cannot update pip' }
    & '.venv-ocr/Scripts/python.exe' -m pip install -r ocr/requirements.txt --no-cache-dir --progress-bar off --timeout 30 --retries 2
    if ($LASTEXITCODE -ne 0) { throw 'Cannot install OCR dependencies' }
    & '.venv-ocr/Scripts/python.exe' ocr/worker.py --prepare
    if ($LASTEXITCODE -ne 0) { throw 'Cannot initialize OCR models' }
    Write-Host 'Local OCR is ready. Restart the bot to use it.'
} finally {
    $env:PIP_NO_CACHE_DIR = $previousPipNoCacheDir
    $env:PIP_DEFAULT_TIMEOUT = $previousPipTimeout
    $env:PIP_RETRIES = $previousPipRetries
    Pop-Location
}
