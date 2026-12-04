"""Build an exact-version incremental update from an explicit unpacked baseline."""
import argparse
import importlib.util
import json
from pathlib import Path
import zipfile

ROOT = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("source_release", Path(__file__).with_name("build-source-release.py"))
policy = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(policy)
TOP_FILES, DIRECTORIES = policy.TOP_FILES, policy.DIRECTORIES
included, sha = policy.included, policy.sha


def build_incremental(root, baseline, output):
    root, baseline, output = Path(root), Path(baseline), Path(output)
    current = policy.collect_files(root)
    previous = policy.collect_files(baseline, legacy_baseline=True)
    policy.require_no_secrets(current, [root / ".env"])
    to_version = policy.project_version(current)
    from_version = policy.project_version(previous, legacy_baseline=True)
    if from_version == to_version:
        raise ValueError("Baseline and release must have different versions; assign each release a new version")
    if tuple(int(part) for part in from_version.split("-")[0].split(".")) >= tuple(int(part) for part in to_version.split("-")[0].split(".")):
        raise ValueError("Build a forward upgrade from an explicitly older baseline")
    entries, payload = [], {}
    for name in sorted(set(current) | set(previous)):
        old, new = previous.get(name), current.get(name)
        if old == new:
            continue
        entries.append({"operation": "write" if new is not None else "delete", "path": name, "size": len(new) if new is not None else 0, "sha256": sha(new) if new is not None else None, "previousSha256": sha(old) if old is not None else None})
        if new is not None:
            payload[name] = new
    label = "radishbot-update-{}-to-{}".format(from_version, to_version)
    manifest = {
        "schemaVersion": 2,
        "package": label,
        "fromVersion": from_version,
        "baselineFiles": [{"path": name, "sha256": sha(data)} for name, data in previous.items()],
        "toVersion": to_version,
        "dataSchemaVersion": 1,
        "rollbackCompatible": True,
        "requirements": {"node": ">=22 <25", "python": ">=3.10 <3.14", "ocrEnvironmentUnchanged": previous.get("ocr/requirements.txt") == current.get("ocr/requirements.txt")},
        "baseline": "Explicit unpacked release " + from_version + "; previousSha256 identifies each changed/deleted baseline file",
        "preserved": [".env", "data/", "databases", "node_modules/", ".venv-ocr/"],
        "files": entries,
    }
    if output.resolve() == root.resolve() or root.resolve() in output.resolve().parents and included(output.resolve().relative_to(root.resolve())):
        raise ValueError("Output must be outside allowlisted source paths")
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w") as archive:
        policy.add_zip_file(archive, label + "/manifest.json", policy.encode_json(manifest))
        for name in ("apply-incremental-update.py", "update-manager.py"):
            updater = current.get("scripts/" + name)
            if updater is not None:
                policy.add_zip_file(archive, label + "/" + name, updater)
        if "docs/update-safety.md" in current:
            policy.add_zip_file(archive, label + "/README.md", current["docs/update-safety.md"])
        for name, data in payload.items():
            policy.add_zip_file(archive, label + "/payload/" + name, data)
    policy.write_sidecars(output, manifest)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--source", type=Path, default=ROOT)
    args = parser.parse_args()
    manifest = build_incremental(args.source, args.baseline, args.output)
    print("Built {}: {} operations, {:.2f} MiB ({} -> {})".format(args.output, len(manifest["files"]), args.output.stat().st_size / 1048576, manifest["fromVersion"], manifest["toVersion"]))


if __name__ == "__main__":
    main()
