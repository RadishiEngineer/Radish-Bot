"""Build matching clean source and Docker Compose release archives."""
import argparse
import importlib.util
import json
from pathlib import Path
import re
import sys
import zipfile

sys.dont_write_bytecode = True

DOCKER_README_LINKS = (
    (b"](../../README.md#", b"](README.source.md#"),
    (b"](../../docs/", b"](docs/"),
    (b"](../../LICENSE)", b"](LICENSE)"),
    (b"](../../ocr/", b"](ocr/"),
)
DOCKER_GUIDE_LINK = b"](deploy/docker/README.md)"
PACKAGED_DOCKER_GUIDE_LINK = b"](README.md)"

def load_builder(root):
    spec = importlib.util.spec_from_file_location(
        "source_builder", root / "scripts" / "build-source-release.py"
    )
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    return builder


def replace_version(data, prefix, version):
    pattern = re.escape(prefix.encode()) + rb"\d+\.\d+\.\d+"
    result, count = re.subn(pattern, prefix.encode() + version.encode(), data)
    if count != 1:
        raise ValueError(f"Expected exactly one version after {prefix!r}")
    return result


def verify_archive(builder, path, manifest_name, files, manifest, extra=None):
    prefix = manifest["package"] + "/"
    expected = dict(files)
    expected[manifest_name] = builder.encode_json(manifest)
    if extra:
        expected.update(extra)
    with zipfile.ZipFile(path) as archive:
        if sorted(archive.namelist()) != sorted(prefix + name for name in expected):
            raise ValueError(f"Unexpected archive entries: {path}")
        for name, data in expected.items():
            if archive.read(prefix + name) != data:
                raise ValueError(f"Archive content mismatch: {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    repository = Path(__file__).resolve().parent.parent
    parser.add_argument("--source", type=Path, default=repository)
    parser.add_argument("--docker-template", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--secret-env", action="append", type=Path, default=[])
    args = parser.parse_args()
    builder = load_builder(args.source)
    template_root = args.docker_template or args.source / builder.DOCKER_TEMPLATE_PATH
    if args.docker_template is None and not template_root.exists() and (args.source / "Dockerfile").is_file():
        template_root = args.source
    if not builder.VERSION_RE.fullmatch(args.version):
        parser.error("version must be X.Y.Z")
    source = builder.collect_files(args.source, include_deploy=True)
    source_readme = args.source / "README.source.md"
    rebuilding_docker_release = template_root.resolve() == args.source.resolve()
    if rebuilding_docker_release and source_readme.is_file():
        if builder.is_link(source_readme):
            raise ValueError("Invalid source README")
        source["README.md"] = source_readme.read_bytes().replace(
            PACKAGED_DOCKER_GUIDE_LINK, DOCKER_GUIDE_LINK
        )
    old_version = builder.project_version(source)
    if tuple(map(int, args.version.split("."))) < tuple(map(int, old_version.split("."))):
        parser.error(f"version must be {old_version} or newer")
    if args.version != old_version:
        for name in ("package.json", "package-lock.json"):
            document = json.loads(source[name])
            document["version"] = args.version
            if name == "package-lock.json":
                document["packages"][""]["version"] = args.version
            source[name] = builder.encode_json(document)

    template_prefix = builder.DOCKER_TEMPLATE_PATH.as_posix() + "/"
    docker = {name: data for name, data in source.items() if not name.startswith(template_prefix)}
    for name in builder.DOCKER_TEMPLATE_FILES:
        path = template_root / name
        if builder.is_link(path) or not path.is_file():
            raise ValueError(f"Invalid Docker template file: {name}")
        docker[name] = path.read_bytes()
    docker["README.source.md"] = source["README.md"].replace(DOCKER_GUIDE_LINK, PACKAGED_DOCKER_GUIDE_LINK)
    docker_readme = docker["README.md"]
    if rebuilding_docker_release:
        for source_link, packaged_link in DOCKER_README_LINKS:
            docker_readme = docker_readme.replace(packaged_link, source_link)
    docker_readme = replace_version(docker_readme, "当前版本 `", args.version)
    docker["README.md"] = replace_version(docker_readme, "radishbot-docker-", args.version)
    docker["Dockerfile"] = replace_version(docker["Dockerfile"], "ARG APP_VERSION=", args.version)
    docker["compose.yaml"] = replace_version(docker["compose.yaml"], 'APP_VERSION: "', args.version)
    for name in builder.DOCKER_TEMPLATE_FILES:
        source[template_prefix + name] = docker[name]
    for source_link, packaged_link in DOCKER_README_LINKS:
        docker["README.md"] = docker["README.md"].replace(source_link, packaged_link)
    env_paths = [args.source / ".env", template_root / ".env", *args.secret_env]
    builder.require_no_secrets(source, env_paths)
    builder.require_no_secrets(docker, env_paths)
    if builder.project_version(source) != builder.project_version(docker):
        raise ValueError("Version mismatch between source and Docker")

    args.output.mkdir(parents=True, exist_ok=False)
    source_dir = args.output / "source"
    for name, data in source.items():
        target = source_dir / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    source_zip = args.output / f"radishbot-source-{args.version}.zip"
    source_manifest = builder.build_source(source_dir, source_zip, args.secret_env, source_dir)
    verify_archive(builder, source_zip, "SOURCE_MANIFEST.json", source, source_manifest)

    docker_name = f"radishbot-docker-{args.version}"
    docker_zip = args.output / (docker_name + ".zip")
    if docker_zip.name.encode() not in docker["README.md"]:
        raise ValueError("Docker README does not reference the generated archive")
    docker_manifest = {
        "schemaVersion": 1,
        "type": "docker-compose-build-release",
        "package": docker_name,
        "version": args.version,
        "sourceArchive": source_zip.name,
        "sourceSha256": builder.sha(source_zip.read_bytes()),
        "files": [
            {"path": name, "size": len(data), "sha256": builder.sha(data)}
            for name, data in sorted(docker.items())
        ],
    }
    hashes = "".join(f"{item['sha256']}  {item['path']}\n" for item in docker_manifest["files"]).encode()
    with zipfile.ZipFile(docker_zip, "w") as archive:
        for name, data in sorted({
            **docker,
            "DOCKER_MANIFEST.json": builder.encode_json(docker_manifest),
            "MANIFEST.sha256": hashes,
        }.items()):
            builder.add_zip_file(archive, f"{docker_name}/{name}", data)
    builder.write_sidecars(docker_zip, docker_manifest)
    verify_archive(builder, docker_zip, "DOCKER_MANIFEST.json", docker, docker_manifest,
                   {"MANIFEST.sha256": hashes})
    builder.materialize(docker, args.output / "docker", source_manifest)
    docker_dir = args.output / "docker"
    (docker_dir / "SOURCE_MANIFEST.json").unlink()
    (docker_dir / "DOCKER_MANIFEST.json").write_bytes(builder.encode_json(docker_manifest))
    (docker_dir / "MANIFEST.sha256").write_bytes(hashes)
    for path in (source_zip, docker_zip):
        print(f"{path.name}: {path.stat().st_size:,} bytes, SHA-256 {builder.sha(path.read_bytes())}")


if __name__ == "__main__":
    main()
