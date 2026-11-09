param(
    [ValidateSet('tiny', 'base')][string]$Model = 'tiny',
    [string]$Python = 'python',
    [switch]$SkipModelDownload
)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This prototype setup targets Windows. Linux deployment has not been validated.'
}
$asrProjectRoot = Split-Path -Parent $PSScriptRoot
$asrEnvironment = Join-Path $asrProjectRoot '.venv-asr'
$asrPython = Join-Path $asrEnvironment 'Scripts/python.exe'
if (-not (Test-Path -LiteralPath $asrPython)) {
    & $Python -m venv $asrEnvironment
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create the project-local ASR environment.' }
}
& $asrPython -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) and sys.maxsize > 2**32 else 1)'
if ($LASTEXITCODE -ne 0) { throw 'Local ASR requires 64-bit Python 3.10 or newer; this prototype was tested with Python 3.10.' }
& $asrPython -m pip install --disable-pip-version-check --only-binary=:all: -r (Join-Path $asrProjectRoot 'asr/requirements-windows.txt')
if ($LASTEXITCODE -ne 0) { throw 'Failed to install local ASR dependencies.' }
if (-not $SkipModelDownload) {
    & $asrPython (Join-Path $asrProjectRoot 'asr/prepare.py') --model $Model
    if ($LASTEXITCODE -ne 0) { throw 'Failed to prepare local ASR model weights.' }
}
Write-Output 'Windows local ASR setup complete. Recognition uses local CPU INT8; audio is not uploaded.'
