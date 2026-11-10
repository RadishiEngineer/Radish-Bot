"""Release tests verify privacy boundaries and exact upgrade manifests."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SCRIPTS = Path(__file__).resolve().parent.parent / 'scripts'


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), SCRIPTS / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


source = load('build-source-release')
update = load('build-incremental-update')
apply_update = load('apply-incremental-update')


def write(root, name, data):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data.encode('utf-8') if isinstance(data, str) else data)


def project(root, version):
    write(root, 'package.json', json.dumps({'name': 'stream-robot', 'version': version, 'engines': {'node': '>=22 <25'}}))
    write(root, 'package-lock.json', json.dumps({'name': 'stream-robot', 'version': version, 'packages': {'': {'name': 'stream-robot', 'version': version}}}))
    write(root, 'src/index.js', 'console.log("ready");\n')
    write(root, '.env.example', 'NAPCAT_TOKEN=\nSTREAM_ROBOT_UPDATE_ADMIN_TOKEN=\n')
    write(root, 'ocr/requirements.txt', 'rapidocr==3.9.2\n')


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='robot-release-test-')
        self.root = Path(self.temp.name)
        self.project = self.root / 'project'
        project(self.project, '1.1.0')

    def tearDown(self):
        self.temp.cleanup()

    def test_source_excludes_injected_secrets_and_runtime_files(self):
        injected = ['.env', '.env.production', 'guild1.db', 'guild1.db-shm', 'guild1.db-wal', 'archive.sqlite3', 'data/config.json', 'data/live-report-data.json', 'data/ai-context.json', 'node_modules/fake/index.js', '.git/config', 'update-backups/old/src/index.js', 'update-inbox/release/manifest.json', '.update-control/commands/request.json', '.update-manager.lock', '.cache/trace.js', '.webui-audit/page.png', 'src/data/state.js', 'src/backups/config.js', 'src/update-backups-20261014/old.js', 'public/cache-20261014/local.png', 'public/audit-20261014/page.png', 'src/cache/credentials.js', 'src/secret-token.js', 'src/keys.pem', 'src/config.local.json', 'src/private.json', 'public/uploads/local.png', 'docs/webui-verification/audit.md', 'docs/audit/report.md', 'test/database/dump.js', 'scripts/.env.js', 'ocr/models/private.onnx', 'resources/starbot/private.png', 'resources/unreviewed/asset.png']
        injected.append('install.sh')
        for name in injected:
            write(self.project, name, 'SENSITIVE DO NOT SHIP')
        write(self.project, 'docs/guide.md', '# Guide\n')
        write(self.project, 'test/webui-no-token.test.js', '// reviewed auth regression')
        write(self.project, 'test/live-report-snapshot-chart.test.js', '// npm test references this file')
        write(self.project, '.github/workflows/ci.yml', 'name: CI\n')
        write(self.project, '.github/workflows/private.yml', 'SENSITIVE DO NOT SHIP')
        write(self.project, 'src/live-report/package.json', '{"type":"module"}')
        write(self.project, 'ocr/models/det.onnx', b'model')
        write(self.project, 'resources/starbot/bold.ttf', b'font')
        archive_path = self.root / 'source.zip'
        manifest = source.build_source(self.project, archive_path)
        names = {entry['path'] for entry in manifest['files']}
        self.assertIn('test/live-report-snapshot-chart.test.js', names)
        self.assertIn('.github/workflows/ci.yml', names)
        self.assertNotIn('.github/workflows/private.yml', names)
        self.assertNotIn('.github/workflows/ci.yml', source.collect_files(self.project))
        self.assertFalse(names.intersection(injected))
        self.assertTrue({'.env.example', 'src/index.js', 'docs/guide.md', 'src/live-report/package.json', 'ocr/models/det.onnx', 'resources/starbot/bold.ttf', 'test/webui-no-token.test.js'} <= names)
        with zipfile.ZipFile(archive_path) as archive:
            for entry in manifest['files']:
                data = archive.read('stream-robot-1.1.0/' + entry['path'])
                self.assertEqual(hashlib.sha256(data).hexdigest(), entry['sha256'])
                self.assertEqual(len(data), entry['size'])
                self.assertNotIn(b'SENSITIVE DO NOT SHIP', data)
        self.assertEqual(archive_path.with_suffix('.zip.sha256').read_text().split()[0], hashlib.sha256(archive_path.read_bytes()).hexdigest())

    def test_real_env_credential_in_source_is_rejected_without_printing_value(self):
        value = 'test-secret-unique-value-123456789'
        write(self.project, '.env', 'NAPCAT_TOKEN=' + value + '\nOPENAI_API_KEY="' + value + '"\nEXAMPLE_KEY=replace_with_your_key\n')
        write(self.project, 'src/leaked.js', 'const value = "' + value + '";')
        matches = source.scan_secrets(source.collect_files(self.project), [self.project / '.env'])
        self.assertEqual(matches, [{'variable': 'NAPCAT_TOKEN', 'path': 'src/leaked.js'}, {'variable': 'OPENAI_API_KEY', 'path': 'src/leaked.js'}])
        with self.assertRaises(ValueError) as error:
            source.build_source(self.project, self.root / 'leak.zip')
        self.assertIn('NAPCAT_TOKEN: src/leaked.js', str(error.exception))
        self.assertNotIn(value, str(error.exception))

    def test_asr_source_release_only_ships_reviewed_prototype_files(self):
        reviewed = {
            'worker.py', 'capture.py', 'benchmark.py', 'preview.py', 'prepare.py',
            'download-test-sample.py', 'requirements-windows.txt', 'README.md',
        }
        for name in reviewed:
            write(self.project, 'asr/' + name, 'reviewed prototype source\n')
        injected = {
            'asr/local.wav', 'asr/model.bin', 'asr/local-model.json', 'asr/transcripts.jsonl',
            'asr/unreviewed.py', 'asr/test-sentence.txt', 'asr/notes.md',
            'asr/models/model.bin', 'asr/models/worker.py', 'asr/models/README.md',
            'asr/audio/chunk.wav', 'asr/audio/preview.py', 'asr/recordings/worker.py',
            'asr/nested/requirements-windows.txt', 'asr/nested/README.md',
            'asr/cache/worker.py', 'asr/data/README.md', 'asr/.cache/transcripts.jsonl',
            '.venv-asr/Lib/site-packages/local.py', '.cache/asr-fixtures/zh-public-test.wav',
            '.cache/asr-models/faster-whisper-tiny/model.bin',
        }
        for name in injected:
            write(self.project, name, 'ASR RUNTIME DATA MUST NOT SHIP')
            self.assertFalse(source.included(name), name)
        archive_path = self.root / 'asr-source.zip'
        manifest = source.build_source(self.project, archive_path)
        asr_names = {entry['path'] for entry in manifest['files'] if entry['path'].startswith('asr/')}
        self.assertEqual(asr_names, {'asr/' + name for name in reviewed})
        self.assertEqual(source.ASR_FILES, reviewed)
        self.assertEqual(apply_update.ASR_FILES, reviewed)
        with zipfile.ZipFile(archive_path) as archive:
            for name in archive.namelist():
                self.assertNotIn(b'ASR RUNTIME DATA MUST NOT SHIP', archive.read(name))
            self.assertIn('stream-robot-1.1.0/asr/requirements-windows.txt', archive.namelist())

    def test_asr_incremental_release_uses_same_source_allowlist(self):
        baseline = self.root / 'baseline'
        project(baseline, '1.0.0')
        write(baseline, 'asr/worker.py', '# previous reviewed worker')
        write(baseline, 'asr/requirements-windows.txt', 'faster-whisper==1.1.1\n')
        write(baseline, 'asr/transcripts.jsonl', 'OLD ASR PRIVATE TRANSCRIPT')
        write(self.project, 'asr/worker.py', '# updated reviewed worker')
        write(self.project, 'asr/requirements-windows.txt', 'faster-whisper==1.2.1\n')
        write(self.project, 'asr/models/model.bin', b'LOCAL ASR MODEL')
        write(self.project, 'asr/nested/worker.py', 'UNREVIEWED NESTED SOURCE')
        write(self.project, 'asr/transcripts.jsonl', 'NEW ASR PRIVATE TRANSCRIPT')
        archive_path = self.root / 'asr-update.zip'
        manifest = update.build_incremental(self.project, baseline, archive_path)
        entries = {entry['path']: entry for entry in manifest['files']}
        self.assertEqual({name for name in entries if name.startswith('asr/')},
                         {'asr/worker.py', 'asr/requirements-windows.txt'})
        self.assertEqual(entries['asr/worker.py']['previousSha256'], source.sha(b'# previous reviewed worker'))
        baseline_asr = {entry['path'] for entry in manifest['baselineFiles'] if entry['path'].startswith('asr/')}
        self.assertEqual(baseline_asr, {'asr/worker.py', 'asr/requirements-windows.txt'})
        with zipfile.ZipFile(archive_path) as archive:
            prefix = manifest['package'] + '/payload/'
            self.assertIn(prefix + 'asr/requirements-windows.txt', archive.namelist())
            self.assertFalse(any('transcripts.jsonl' in name or 'model.bin' in name for name in archive.namelist()))

    def test_clean_directory_uses_only_the_archive_allowlist(self):
        write(self.project, 'data/config.json', 'private runtime')
        destination = self.root / 'clean'
        manifest = source.build_source(self.project, self.root / 'clean.zip', destination=destination)
        self.assertEqual({path.relative_to(destination).as_posix() for path in destination.rglob('*') if path.is_file()}, {entry['path'] for entry in manifest['files']} | {'SOURCE_MANIFEST.json'})
        write(destination, '.env', 'operator environment')
        with self.assertRaises(ValueError):
            source.materialize(source.collect_files(self.project), destination, manifest)
        self.assertTrue((destination / '.env').exists())

    def test_source_archive_is_reproducible(self):
        first, second = self.root / 'first.zip', self.root / 'second.zip'
        source.build_source(self.project, first)
        source.build_source(self.project, second)
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_incremental_records_exact_versions_writes_deletions_and_hashes(self):
        baseline = self.root / 'baseline'
        project(baseline, '1.0.0')
        write(baseline, 'src/removed.js', 'old code')
        write(baseline, '.env', 'old secret')
        write(self.project, 'src/new.js', 'new code')
        write(baseline, 'install.sh', '# legacy NapCat installer')
        write(self.project, 'install.sh', '# stray local installer')
        write(self.project, 'scripts/apply-incremental-update.py', '# standalone apply')
        write(self.project, 'scripts/update-manager.py', '# external manager')
        manifest = update.build_incremental(self.project, baseline, self.root / 'update.zip')
        self.assertEqual((manifest['schemaVersion'], manifest['fromVersion'], manifest['toVersion']), (2, '1.0.0', '1.1.0'))
        self.assertEqual(manifest['dataSchemaVersion'], 1)
        self.assertIs(manifest['rollbackCompatible'], True)
        self.assertIs(manifest['requirements']['ocrEnvironmentUnchanged'], True)
        entries = {entry['path']: entry for entry in manifest['files']}
        self.assertEqual(entries['install.sh'], {'operation': 'delete', 'path': 'install.sh', 'size': 0, 'sha256': None, 'previousSha256': source.sha(b'# legacy NapCat installer')})
        self.assertEqual(entries['src/removed.js'], {'operation': 'delete', 'path': 'src/removed.js', 'size': 0, 'sha256': None, 'previousSha256': source.sha(b'old code')})
        self.assertEqual(entries['src/new.js']['operation'], 'write')
        self.assertIsNone(entries['src/new.js']['previousSha256'])
        self.assertEqual(entries['package.json']['previousSha256'], source.sha((baseline / 'package.json').read_bytes()))
        self.assertNotIn('.env', entries)
        self.assertEqual({entry['path']: entry['sha256'] for entry in manifest['baselineFiles']}, {name: source.sha(data) for name, data in source.collect_files(baseline, legacy_baseline=True).items()})
        self.assertIn('src/index.js', {entry['path'] for entry in manifest['baselineFiles']})
        with zipfile.ZipFile(self.root / 'update.zip') as archive:
            prefix = manifest['package'] + '/'
            self.assertNotIn(prefix + 'payload/src/removed.js', archive.namelist())
            self.assertNotIn(prefix + 'payload/install.sh', archive.namelist())
            self.assertIn(prefix + 'apply-incremental-update.py', archive.namelist())
            self.assertIn(prefix + 'update-manager.py', archive.namelist())

    def test_ocr_dependency_changes_are_declared(self):
        baseline = self.root / 'baseline'
        project(baseline, '1.0.0')
        write(self.project, 'ocr/requirements.txt', 'rapidocr==4.0.0\n')
        manifest = update.build_incremental(self.project, baseline, self.root / 'ocr-update.zip')
        self.assertIs(manifest['requirements']['ocrEnvironmentUnchanged'], False)

    def test_same_or_newer_baselines_are_rejected(self):
        for version in ('1.1.0', '1.2.0', '2.0.0'):
            baseline = self.root / ('baseline-' + version)
            project(baseline, version)
            with self.assertRaises(ValueError):
                update.build_incremental(self.project, baseline, self.root / ('update-' + version + '.zip'))

    def test_prerelease_versions_are_rejected_before_packaging(self):
        project(self.project, '1.1.0-rc.1')
        with self.assertRaises(ValueError):
            source.build_source(self.project, self.root / 'prerelease.zip')

    def test_mismatched_lockfile_versions_are_rejected(self):
        write(self.project, 'package-lock.json', '{"version":"1.0.0","packages":{"":{"version":"1.0.0"}}}')
        with self.assertRaises(ValueError):
            source.build_source(self.project, self.root / 'bad.zip')

    def test_symlink_or_junction_is_rejected(self):
        # The walker sees the resolved root even when the input uses an alias.
        project_path = self.project / 'src' / '..'
        linked = self.project.resolve() / 'src' / 'linked'
        linked.mkdir()
        original = source.is_link
        with patch.object(source, 'is_link', side_effect=lambda path: path == linked or original(path)):
            with self.assertRaisesRegex(ValueError, 'symlink or junction'):
                source.collect_files(project_path)

    def test_paths_cannot_escape_or_target_sensitive_files(self):
        for name in ('../src/index.js', '/src/index.js', 'src/../data/config.js', 'src\\data.js', 'src/a:b.js', 'src/.env', 'src/update-control/command.js', 'src/CON.js', 'src/nul/index.js', 'src/trailing./index.js'):
            self.assertFalse(source.included(name), name)


if __name__ == '__main__':
    unittest.main()
