"""Build a reproducible, allowlisted source release without local runtime data."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import zipfile

ROOT = Path(__file__).resolve().parent.parent
TOP_FILES = {".env.example", ".gitignore", ".dockerignore", ".htaccess", ".zcodeignore", "LICENSE", "package.json", "package-lock.json", "README.md", "SHARE_README.md"}
DIRECTORIES = {"src", "public", "docs", "test", "scripts", "ocr", "asr", "resources"}
BLOCKED_PARTS = {".git", ".hg", ".svn", ".aws", ".agents", ".codex", ".ssh", "node_modules", "data", "db", "database", "databases", "backup", "backups", "update-backups", "update-inbox", "update-control", ".update-control", "updates", "cache", "caches", "audit", "audits", ".webui-audit", "webui-verification", "logs", "runtime", "tmp", "temp", "sessions", "reports", "screenshots", "uploads", "napcat.shell", "venv", ".venv", ".venv-ocr", "__pycache__", "coverage", "test-results", "playwright-report"}
REVIEWED_CODE_FILES = {"test/webui-no-token.test.js", "test/live-report-snapshot-chart.test.js"}
CI_FILES = {".github/workflows/ci.yml"}
DOCKER_TEMPLATE_PATH = Path("deploy/docker")
DOCKER_TEMPLATE_FILES = (
    ".dockerignore", ".env.example", "Dockerfile", "compose.yaml", "compose.registry.yaml", "README.md",
    "docker/bootstrap.py", "docker/healthcheck.py", "docker/supervisor.py", "docker/update-image.py",
    "docker/test_bootstrap.py", "docker/test_supervisor.py", "docker/test_update_image.py",
    "docker/publish-image.yml.example",
)
CODE_SUFFIXES = {".js", ".cjs", ".mjs", ".py", ".sh", ".ps1"}
OCR_FILES = {"worker.py", "requirements.txt", "THIRD_PARTY_NOTICES.md", "LICENSE-RapidOCR.txt", "LICENSE-PaddleOCR.txt", "models/manifest.json", "models/det.onnx", "models/cls.onnx", "models/rec.onnx"}
ASR_FILES = {"worker.py", "capture.py", "benchmark.py", "preview.py", "prepare.py", "download-test-sample.py", "requirements-windows.txt", "README.md"}
ASSET_NAMES = {"bold.ttf", "normal.ttf", "cloud.ttf", "emoji.ttf", "box.png", "business.png", "captain.png", "commander.png", "face.png", "governor.png", "link.png", "mask.png", "personal.png", "tb.png", "tick.png", "tick_big.png", "time.png", "tv.png", "video.png", "vip.png"}
SENSITIVE_NAME = re.compile(r"(?:^|[._-])(?:secrets?|credentials?|cookies?|tokens?|private|backups?|caches?|audits?|snapshots?|bak|dump)(?:[._-]|$)", re.I)
VERSION_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


def sha(data):
    return hashlib.sha256(data).hexdigest()


def included(relative):
    relative = PurePosixPath(relative.as_posix() if isinstance(relative, Path) else relative)
    name = relative.as_posix()
    if name in TOP_FILES:
        return True
    if relative.is_absolute() or any(part in {"", ".", ".."} for part in relative.parts) or "\\" in name or ":" in name:
        return False
    if any(part.endswith((".", " ")) or re.match(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", part, re.I) for part in relative.parts):
        return False
    if name in REVIEWED_CODE_FILES:
        return True
    if any(part.casefold() in BLOCKED_PARTS or part.startswith(".") or SENSITIVE_NAME.search(part) for part in relative.parts):
        return False
    if not relative.parts or relative.parts[0] not in DIRECTORIES:
        return False
    group = relative.parts[0]
    if group == "ocr":
        return "/".join(relative.parts[1:]) in OCR_FILES
    if group == "asr":
        return "/".join(relative.parts[1:]) in ASR_FILES
    if group == "resources":
        return len(relative.parts) == 3 and relative.parts[1] == "starbot" and relative.name in ASSET_NAMES
    if group == "docs":
        return relative.suffix == ".md"
    if group == "public":
        return relative.suffix in {".js", ".css", ".html", ".svg", ".png", ".ico", ".woff", ".woff2"}
    if group == "src" and name == "src/live-report/package.json":
        return True
    return relative.suffix in CODE_SUFFIXES or relative.suffix == ".md"


def is_link(path):
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def collect_files(root, *, include_ci=False, include_deploy=False, legacy_baseline=False):
    root = Path(root)
    if is_link(root):
        raise ValueError("Source root must not be a symlink or junction")
    root = root.resolve()
    result, portable_names = {}, {}
    for directory, child_dirs, files in os.walk(root, followlinks=False):
        directory = Path(directory)
        kept = []
        for name in sorted(child_dirs):
            child = directory / name
            relative = child.relative_to(root)
            if relative.parts[0] not in DIRECTORIES or any(part.casefold() in BLOCKED_PARTS or part.startswith(".") or SENSITIVE_NAME.search(part) for part in relative.parts):
                continue
            # The ASR prototype ships only reviewed files at its directory root.
            # Never traverse downloaded weights, audio, transcripts or nested data.
            if relative.parts[0] == "asr" and len(relative.parts) > 1:
                continue
            if is_link(child):
                raise ValueError("Source contains symlink or junction: " + relative.as_posix())
            kept.append(name)
        child_dirs[:] = kept
        for name in sorted(files):
            path = directory / name
            relative = path.relative_to(root)
            # Read the retired installer only to record its deletion in updates.
            if not included(relative) and not (legacy_baseline and relative.as_posix() == "install.sh"):
                continue
            folded = relative.as_posix().casefold()
            if folded in portable_names:
                raise ValueError("Case-insensitive path collision: " + relative.as_posix())
            portable_names[folded] = relative.as_posix()
            if is_link(path) or not path.is_file():
                raise ValueError("Source contains non-regular file: " + relative.as_posix())
            result[relative.as_posix()] = path.read_bytes()
    if include_ci:
        for name in CI_FILES:
            path = root / name
            for part in [path.parent.parent, path.parent, path]:
                if part.exists() or part.is_symlink():
                    if is_link(part):
                        raise ValueError("CI path contains symlink or junction: " + name)
            if path.exists():
                if not path.is_file():
                    raise ValueError("CI path must be a regular file: " + name)
                result[name] = path.read_bytes()
    if include_deploy:
        template = root / DOCKER_TEMPLATE_PATH
        if template.exists() or template.is_symlink():
            for name in DOCKER_TEMPLATE_FILES:
                relative = DOCKER_TEMPLATE_PATH / name
                path = root / relative
                for part in (path, *path.parents):
                    if part == root:
                        break
                    if (part.exists() or part.is_symlink()) and is_link(part):
                        raise ValueError("Docker template contains symlink or junction: " + relative.as_posix())
                if not path.is_file():
                    raise ValueError("Docker template is missing: " + relative.as_posix())
                result[relative.as_posix()] = path.read_bytes()
    return dict(sorted(result.items()))



def scan_secrets(files, env_paths):
    """Return variable names and file paths only; never print credential values."""
    credentials = set()
    placeholders = re.compile(r'^(?:<.*>|(?:your|replace|change|example|placeholder|token|apikey)[ _-].*|[xX*]{12,}|请.*|替换.*|填写.*)$', re.I)
    for env_path in env_paths:
        env_path = Path(env_path)
        if not env_path.is_file():
            continue
        for line in env_path.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip().removeprefix("export ").strip()
            value = value.strip()
            if value.startswith(("\"", "'")) and len(value) >= 2 and value[-1] == value[0]:
                value = value[1:-1]
            else:
                value = re.split(r"\s+#", value, maxsplit=1)[0].rstrip()
            if re.search(r"TOKEN|KEY|COOKIE|SECRET|PASSWORD", key, re.I) and len(value) >= 12 and not placeholders.fullmatch(value):
                credentials.add((key, value.encode("utf-8")))
    return [{"variable": key, "path": name} for key, value in sorted(credentials) for name, data in files.items() if value in data]


def require_no_secrets(files, env_paths):
    matches = scan_secrets(files, env_paths)
    if matches:
        raise ValueError("Runtime credential detected in release source:\n" + "\n".join(item["variable"] + ": " + item["path"] for item in matches))


def project_version(files):
    package = json.loads(files["package.json"].decode("utf-8-sig"))
    version = package.get("version", "")
    if package.get("name") != "stream-robot" or not VERSION_RE.fullmatch(version):
        raise ValueError("Expected stream-robot package.json with an explicit stable X.Y.Z version")
    lock = json.loads(files["package-lock.json"].decode("utf-8-sig"))
    if lock.get("version") != version or lock.get("packages", {}).get("", {}).get("version") != version:
        raise ValueError("package.json and package-lock.json versions must agree")
    return version


def add_zip_file(archive, name, data):
    info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100755 if name.endswith(".sh") else 0o100644) << 16
    archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def encode_json(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def write_sidecars(output, manifest):
    output.with_suffix(output.suffix + ".sha256").write_text(sha(output.read_bytes()) + "  " + output.name + "\n", encoding="ascii")
    output.with_suffix(".manifest.json").write_bytes(encode_json(manifest))


def materialize(files, destination, manifest):
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    if is_link(destination):
        raise ValueError("Clean release directory must not be a symlink or junction")
    expected = set(files) | {"SOURCE_MANIFEST.json"}
    for existing in destination.rglob("*"):
        if is_link(existing):
            raise ValueError("Clean release directory contains a symlink or junction")
        if existing.is_file() and existing.relative_to(destination).as_posix() not in expected:
            raise ValueError("Clean release directory contains an unlisted file: " + existing.relative_to(destination).as_posix())
    for name, data in files.items():
        target = destination.joinpath(*PurePosixPath(name).parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    (destination / "SOURCE_MANIFEST.json").write_bytes(encode_json(manifest))


def build_source(root, output, secret_envs=None, destination=None):
    files = collect_files(root, include_ci=True, include_deploy=True)
    require_no_secrets(files, [Path(root) / ".env", *(secret_envs or [])])
    version = project_version(files)
    manifest = {
        "schemaVersion": 1,
        "type": "source-release",
        "package": "stream-robot-" + version,
        "version": version,
        "requirements": {"node": ">=22 <25", "python": ">=3.10 <3.14"},
        "excluded": ["real environment/configuration", "runtime data and databases", "dependencies and virtual environments", "updates, backups, caches and audits"],
        "files": [{"path": name, "size": len(data), "sha256": sha(data)} for name, data in files.items()],
    }
    output = Path(output)
    source_root = Path(root).resolve()
    output_path = output.resolve()
    if output_path == source_root or source_root in output_path.parents and (
        included(output_path.relative_to(source_root)) or output_path.relative_to(source_root).as_posix() in CI_FILES or
        (source_root / DOCKER_TEMPLATE_PATH) in output_path.parents
    ):
        raise ValueError("Output must be outside allowlisted source paths")
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w") as archive:
        label = manifest["package"]
        add_zip_file(archive, label + "/SOURCE_MANIFEST.json", encode_json(manifest))
        for name, data in files.items():
            add_zip_file(archive, label + "/" + name, data)
    write_sidecars(output, manifest)
    if destination is not None:
        materialize(files, destination, manifest)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", type=Path, default=ROOT)
    parser.add_argument("--directory", type=Path, help="Also create a clean source directory from the same allowlist")
    parser.add_argument("--secret-env", type=Path, action="append", default=[], help="Also scan values from another private .env; credentials are never printed")
    args = parser.parse_args()
    manifest = build_source(args.source, args.output, args.secret_env, args.directory)
    print("Built {}: {} allowlisted files ({:.2f} MiB)".format(args.output, len(manifest["files"]), args.output.stat().st_size / 1048576))


if __name__ == "__main__":
    main()
