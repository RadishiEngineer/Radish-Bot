"""Updater security, crash recovery, dependency and health rollback regression tests."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import time
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('updater_under_test', ROOT / 'scripts' / 'apply-incremental-update.py')
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)
spec = importlib.util.spec_from_file_location('manager_under_test', ROOT / 'scripts' / 'update-manager.py')
manager_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manager_module)

BOT = '''import http.server,json,os
from pathlib import Path
class Handler(http.server.BaseHTTPRequestHandler):
 def do_GET(self):
  if self.path != '/api/update/health' or self.headers.get('X-Update-Health-Token') != os.environ['STREAM_ROBOT_HEALTH_TOKEN']:
   self.send_response(403);self.end_headers();return
  data=json.dumps({'ok':True,'pid':os.getpid(),'version':json.loads(Path('package.json').read_text())['version'],'instance':os.environ['STREAM_ROBOT_INSTANCE_ID']}).encode()
  self.send_response(200);self.end_headers();self.wfile.write(data)
 def log_message(self,*args):pass
http.server.HTTPServer(('127.0.0.1',int(os.environ['WEB_PORT'])),Handler).serve_forever()
'''
BAD_BOT = "from pathlib import Path\nPath('data/config.json').write_text('bad-data')\nPath('guild1.db').write_text('bad-db')\nraise RuntimeError('intentional startup failure')\n"


def save(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content if isinstance(content, str) else json.dumps(content), encoding='utf-8')


class Updates(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='robot-update-test-')
        self.root = Path(self.temporary.name)
        self.target = self.root / 'bot'
        self.package = self.root / 'release'
        save(self.target / 'package.json', {'name': 'test-bot', 'version': '1.0.0', 'dependencies': {}})
        save(self.target / 'package-lock.json', {'name': 'test-bot', 'version': '1.0.0', 'lockfileVersion': 3, 'packages': {'': {'version': '1.0.0', 'dependencies': {}}}})
        save(self.target / 'src' / 'bot.py', BOT)
        save(self.target / 'src' / 'old.js', 'old')
        save(self.target / '.env', 'SECRET=preserved\n')
        save(self.target / 'data' / 'config.json', '{"saved": true}')
        save(self.target / 'data' / 'report.bin', 'report')
        save(self.target / 'guild1.db', 'database')
        save(self.target / 'guild1.db-wal', 'wal')
        save(self.target / 'node_modules' / 'native.node', 'old-native')
        self.manifest = {'schemaVersion': 2, 'fromVersion': '1.0.0', 'toVersion': '1.1.0', 'dataSchemaVersion': 1, 'rollbackCompatible': True, 'files': [], 'baselineFiles': [{'path': name, 'sha256': update.digest(self.target / name)} for name in ['package.json', 'package-lock.json', 'src/bot.py', 'src/old.js']]}
        package = update.read_json(self.target / 'package.json')
        package['version'] = '1.1.0'
        lock = update.read_json(self.target / 'package-lock.json')
        lock['version'] = lock['packages']['']['version'] = '1.1.0'
        self.add('package.json', json.dumps(package))
        self.add('package-lock.json', json.dumps(lock))
        self.add('src/old.js', 'new')
        self.add('src/new.js', 'added')
        self.write_manifest()

    def tearDown(self):
        self.temporary.cleanup()

    def add(self, name, content=None, operation='write'):
        previous = self.target / name
        source = self.package / 'payload' / name
        if operation == 'write':
            save(source, content)
        entry = {'path': name, 'operation': operation, 'size': source.stat().st_size if operation == 'write' else 0,
                 'sha256': update.digest(source) if operation == 'write' else None,
                 'previousSha256': update.digest(previous) if previous.is_file() else None}
        self.manifest['files'] = [old for old in self.manifest['files'] if old['path'] != name]
        self.manifest['files'].append(entry)

    def write_manifest(self):
        save(self.package / 'manifest.json', self.manifest)

    def transaction(self):
        self.write_manifest()
        return update.Transaction(self.target, self.package)

    def assert_restored(self):
        self.assertEqual(update.read_json(self.target / 'package.json')['version'], '1.0.0')
        self.assertEqual((self.target / 'src/old.js').read_text(), 'old')
        self.assertFalse((self.target / 'src/new.js').exists())
        self.assertEqual((self.target / 'data/config.json').read_text(), '{"saved": true}')
        self.assertEqual((self.target / 'data/report.bin').read_text(), 'report')
        self.assertEqual((self.target / 'guild1.db').read_text(), 'database')
        self.assertEqual((self.target / 'guild1.db-wal').read_text(), 'wal')
        self.assertEqual((self.target / '.env').read_text(), 'SECRET=preserved\n')

    def test_version_only_lock_does_not_install_dependencies(self):
        transaction = self.transaction()
        self.assertFalse(transaction.validate()['dependenciesChanged'])
        transaction.prepare()
        with mock.patch.object(update, 'run') as run:
            transaction.install({})
            run.assert_not_called()
        transaction.commit()
        self.assertFalse(update.Transaction(self.target).recover())
        self.assertEqual(update.read_json(self.target / 'package.json')['version'], '1.1.0')
        self.assertEqual((self.target / 'guild1.db').read_text(), 'database')

    def test_delete_file_is_restored_after_crash(self):
        self.add('src/old.js', operation='delete')
        transaction = self.transaction()
        transaction.prepare()
        transaction.install({})
        self.assertFalse((self.target / 'src/old.js').exists())
        # A fresh object emulates a new updater after abrupt process death.
        self.assertTrue(update.Transaction(self.target).recover())
        self.assert_restored()
        self.assertFalse(update.Transaction(self.target).recover())

    def test_failed_npm_restores_code_data_databases_and_dependencies(self):
        package = update.read_json(self.package / 'payload/package.json')
        package['dependencies'] = {'new-native': '1.0.0'}
        lock = update.read_json(self.package / 'payload/package-lock.json')
        lock['packages']['']['dependencies'] = package['dependencies']
        self.add('package.json', json.dumps(package))
        self.add('package-lock.json', json.dumps(lock))
        transaction = self.transaction()
        self.assertTrue(transaction.validate()['dependenciesChanged'])
        transaction.prepare()
        def failed_install(*args, **kwargs):
            save(self.target / 'node_modules/native.node', 'new-native')
            save(self.target / 'data/config.json', 'new-data')
            save(self.target / 'data/extra.json', '{}')
            save(self.target / 'guild1.db', 'new-db')
            save(self.target / 'new.sqlite-shm', 'new-shm')
            raise RuntimeError('npm ci failed')
        with mock.patch.object(update, 'run_tracked', side_effect=failed_install), mock.patch.object(update, 'npm_command', return_value=['npm', 'ci']):
            with self.assertRaisesRegex(RuntimeError, 'npm ci failed'):
                transaction.install({})
        update.Transaction(self.target).recover()
        self.assert_restored()
        self.assertEqual((self.target / 'node_modules/native.node').read_text(), 'old-native')
        self.assertFalse((self.target / 'data/extra.json').exists())
        self.assertFalse((self.target / 'new.sqlite-shm').exists())

    def test_mid_file_failure_rolls_back_and_keeps_control_files(self):
        transaction = self.transaction()
        transaction.prepare()
        save(transaction.control / 'status.json', '{"control": true}')
        original = update.copy_atomic
        count = 0
        def interrupt(source, destination):
            nonlocal count
            count += 1
            if count == 3:
                raise OSError('disk fault')
            return original(source, destination)
        with mock.patch.object(update, 'copy_atomic', side_effect=interrupt):
            with self.assertRaisesRegex(OSError, 'disk fault'):
                transaction.install({})
        self.assertTrue(update.Transaction(self.target).recover())
        self.assert_restored()
        self.assertEqual(update.read_json(transaction.control / 'status.json'), {'control': True})

    def test_crash_during_backup_does_not_restore_partial_data(self):
        transaction = self.transaction()
        with mock.patch.object(update.shutil, 'copytree', side_effect=OSError('disk full')):
            with self.assertRaisesRegex(OSError, 'disk full'):
                transaction.prepare()
        self.assertTrue(update.Transaction(self.target).recover())
        self.assert_restored()

    def test_payload_and_baseline_hashes_are_strict(self):
        save(self.target / 'src/old.js', 'user modification')
        with self.assertRaisesRegex(ValueError, 'Locally modified'):
            self.transaction().validate()
        save(self.target / 'src/old.js', 'old')
        save(self.package / 'payload/src/old.js', 'tampered')
        with self.assertRaisesRegex(ValueError, 'integrity'):
            self.transaction().validate()
        self.assert_restored()

    def test_untouched_local_code_and_incomplete_baseline_are_rejected(self):
        save(self.target / 'src/bot.py', BOT + '\n# locally changed untouched file')
        with self.assertRaisesRegex(ValueError, 'baseline file'):
            self.transaction().validate()
        save(self.target / 'src/bot.py', BOT)
        baseline = self.manifest.pop('baselineFiles')
        with self.assertRaisesRegex(ValueError, 'baselineFiles'):
            self.transaction().validate()
        self.manifest['baselineFiles'] = baseline
        self.manifest['files'][-1]['previousSha256'] = baseline[0]['sha256']
        with self.assertRaisesRegex(ValueError, 'disagrees with baselineFiles'):
            self.transaction().validate()

    def test_legacy_skipped_version_and_migrations_are_rejected(self):
        for key, value, error in [('schemaVersion', 1, 'Legacy'), ('fromVersion', '0.9.0', 'upgrade path'), ('dataSchemaVersion', 2, 'Data migrations'), ('rollbackCompatible', False, 'Data migrations')]:
            original = self.manifest[key]
            self.manifest[key] = value
            with self.assertRaisesRegex(ValueError, error):
                self.transaction().validate()
            self.manifest[key] = original

    def test_protected_traversal_private_and_windows_paths(self):
        for path in ['../src/a.js', '/src/a.js', 'src/../../.env', '.env', 'data/a.json', 'src/data/a.db', 'scripts/.env.private', 'src/CON.txt', 'src/a.js.', 'src\\a.js', 'src//a.js', 'src/./a.js']:
            with self.subTest(path=path), self.assertRaises(ValueError):
                update.safe_path(self.target, path)

    def test_asr_only_accepts_reviewed_top_level_source_paths(self):
        reviewed = {
            'worker.py', 'capture.py', 'benchmark.py', 'preview.py', 'prepare.py',
            'download-test-sample.py', 'requirements-windows.txt', 'README.md',
        }
        self.assertEqual(update.ASR_FILES, reviewed)
        self.assertEqual(manager_module.updater.ASR_FILES, reviewed)
        for name in reviewed:
            self.assertEqual(update.safe_path(self.target, 'asr/' + name), self.target / 'asr' / name)
        rejected = [
            'asr', 'asr/audio.wav', 'asr/model.bin', 'asr/local-model.json',
            'asr/transcripts.jsonl', 'asr/unreviewed.py', 'asr/notes.md',
            'asr/models/model.bin', 'asr/models/README.md', 'asr/models/worker.py',
            'asr/cache/worker.py', 'asr/data/preview.py', 'asr/nested/requirements-windows.txt',
            'asr/.cache/worker.py', 'asr/.venv-asr/worker.py', 'asr/WORKER.py',
        ]
        for name in rejected:
            with self.subTest(name=name), self.assertRaises(ValueError):
                update.safe_path(self.target, name)

    def test_asr_update_and_recovery_preserve_audio_and_do_not_install_dependencies(self):
        for name in update.ASR_FILES:
            self.add('asr/' + name, 'reviewed ASR source\n')
        runtime = {
            'asr/audio.wav': 'local private audio', 'asr/model.bin': 'local model weights',
            'asr/transcripts.jsonl': 'local private transcript',
            '.venv-asr/environment.txt': 'existing optional ASR environment',
            '.cache/asr-models/model.bin': 'cached local model',
        }
        for name, content in runtime.items():
            save(self.target / name, content)
        transaction = self.transaction()
        self.assertFalse(transaction.validate()['dependenciesChanged'])
        transaction.prepare()
        with mock.patch.object(update, 'run') as run, mock.patch.object(update, 'run_tracked') as run_tracked:
            transaction.install({})
            run.assert_not_called()
            run_tracked.assert_not_called()
        for name in update.ASR_FILES:
            self.assertEqual((self.target / 'asr' / name).read_text(), 'reviewed ASR source\n')
        for name, content in runtime.items():
            self.assertEqual((self.target / name).read_text(), content)
        self.assertTrue(update.Transaction(self.target).recover())
        self.assert_restored()
        for name in update.ASR_FILES:
            self.assertFalse((self.target / 'asr' / name).exists())
        for name, content in runtime.items():
            self.assertEqual((self.target / name).read_text(), content)

    def test_asr_transcript_payload_rejected_before_mutation(self):
        self.add('asr/transcripts.jsonl', 'must never overwrite local transcript')
        with self.assertRaisesRegex(ValueError, 'protected ASR files'):
            self.transaction().validate()
        self.assert_restored()
        self.assertFalse((self.target / 'asr').exists())

    def test_case_collision_rejected(self):
        entry = dict(self.manifest['files'][-1], path='src/NEW.js')
        self.manifest['files'].append(entry)
        with self.assertRaisesRegex(ValueError, 'colliding'):
            self.transaction().validate()

    def test_file_lock_is_exclusive_and_releases(self):
        lock = self.target / 'data/update-control/update.lock'
        with update.FileLock(lock):
            with self.assertRaisesRegex(RuntimeError, 'holds'):
                with update.FileLock(lock):
                    pass
        with update.FileLock(lock):
            pass

    def test_symlink_parent_rejected(self):
        link = self.target / 'src/link'
        try:
            link.symlink_to(self.root, target_is_directory=True)
        except OSError:
            self.skipTest('This Windows account cannot create symlinks')
        with self.assertRaisesRegex(ValueError, 'Symlinks'):
            update.safe_path(self.target, 'src/link/file.js')

    def test_health_requires_token_pid_instance_and_version(self):
        fake = mock.MagicMock()
        fake.__enter__.return_value.read.return_value = json.dumps({'ok': True, 'pid': 12, 'instance': 'right', 'version': '1.0.0'}).encode()
        opener = mock.Mock()
        opener.open.return_value = fake
        with mock.patch.object(update.urllib.request, 'build_opener', return_value=opener):
            self.assertTrue(update.health_ready(12, 'right', 'secret', '1.0.0', {}))
            self.assertFalse(update.health_ready(13, 'right', 'secret', '1.0.0', {}))
            self.assertFalse(update.health_ready(12, 'wrong', 'secret', '1.0.0', {}))
            self.assertFalse(update.health_ready(12, 'right', 'secret', '1.1.0', {}))
            self.assertEqual(opener.open.call_args.args[0].get_header('X-update-health-token'), 'secret')

    def test_process_identity_prevents_pid_reuse_kill(self):
        with mock.patch.object(update, 'process_identity', return_value='other-process'):
            with self.assertRaisesRegex(RuntimeError, 'identity changed'):
                update.terminate_process(123, 'old-process')

    def test_tracked_command_cleans_maintenance_identity(self):
        control = self.target / 'data/update-control'
        update.run_tracked([sys.executable, '-c', "from pathlib import Path;Path('tracked.txt').write_text('completed')"], self.target, os.environ.copy(), control, 10)
        self.assertEqual((self.target / 'tracked.txt').read_text(), 'completed')
        self.assertFalse((control / 'maintenance.json').exists())
        with self.assertRaisesRegex(RuntimeError, 'npm ci failed'):
            update.run_tracked([sys.executable, '-c', 'raise SystemExit(1)'], self.target, os.environ.copy(), control, 10)
        self.assertFalse((control / 'maintenance.json').exists())

    def test_maintenance_worker_stops_command_after_parent_pipe_eof(self):
        command = [sys.executable, '-c', "from pathlib import Path;import time;Path('started').write_text('yes');time.sleep(10);Path('escaped').write_text('bad')"]
        process = subprocess.Popen([sys.executable, '-u', '-c', update.MAINTENANCE_WORKER, json.dumps(command)], cwd=self.target,
                                   stdin=subprocess.PIPE, start_new_session=os.name != 'nt',
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        identity = update.process_identity(process.pid)
        try:
            process.stdin.write(b'go\n')
            process.stdin.flush()
            deadline = time.monotonic() + 5
            while not (self.target / 'started').exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertTrue((self.target / 'started').exists())
            process.stdin.close()  # Equivalent to abrupt manager death.
            self.assertNotEqual(process.wait(timeout=5), 0)
            self.assertFalse((self.target / 'escaped').exists())
        finally:
            if process.poll() is None:
                update.terminate_process(process.pid, identity, process)
            if not process.stdin.closed:
                process.stdin.close()

    def test_managed_environment_rejects_unsupported_binding_data_and_image_mode(self):
        for key, value, message in [('WEB_HOST', '::1', 'WEB_HOST'), ('STREAM_ROBOT_DATA_DIR', str(self.root / 'external'), 'project data'), ('STREAM_ROBOT_UPDATE_MODE', 'image', 'Docker image')]:
            with self.subTest(key=key), mock.patch.dict(os.environ, {key: value}), self.assertRaisesRegex(ValueError, message):
                update.environment(self.target)

    def test_ocr_dependency_changes_rejected_without_mutation(self):
        self.add('ocr/requirements.txt', 'different environment')
        with self.assertRaisesRegex(ValueError, 'OCR dependency changes'):
            self.transaction().validate()
        self.assert_restored()

    def test_supervisor_failed_startup_restores_and_restarts_old_bot(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        save(self.target / '.env', 'WEB_PORT=' + str(port) + '\nSECRET=preserved\n')
        self.add('src/bot.py', BAD_BOT)
        self.write_manifest()
        release = self.target / 'update-inbox/test-release'
        shutil.copytree(self.package, release)
        supervisor = manager_module.Manager(self.target, [sys.executable, 'src/bot.py'], 8)
        try:
            with mock.patch.object(manager_module.updater, 'runtime_check'):
                supervisor.start()
                before = supervisor.child.pid
                result = supervisor.process_request({'id': 'failed-start-test', 'release': 'test-release'})
                self.assertFalse(result['ok'])
                self.assertIn('Bot exited during startup', result['error'])
                self.assertEqual(supervisor.status['state'], 'running')
                self.assertNotEqual(supervisor.child.pid, before)
                self.assertIsNone(supervisor.child.poll())
                self.assertEqual(result['version'], '1.0.0')
                self.assertEqual((self.target / 'data/config.json').read_text(), '{"saved": true}')
                self.assertEqual((self.target / 'guild1.db').read_text(), 'database')
                self.assertEqual(update.read_json(supervisor.control / 'transaction.json')['phase'], 'rolled-back')
        finally:
            supervisor.stop()

    def test_supervisor_success_commits_and_records_result(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        save(self.target / '.env', 'WEB_PORT=' + str(port) + '\n')
        release = self.target / 'update-inbox/test-release'
        shutil.copytree(self.package, release)
        supervisor = manager_module.Manager(self.target, [sys.executable, 'src/bot.py'], 8)
        try:
            with mock.patch.object(manager_module.updater, 'runtime_check'):
                supervisor.start()
                result = supervisor.process_request({'id': 'success-test', 'release': 'test-release'})
                self.assertTrue(result['ok'])
                self.assertEqual(result['version'], '1.1.0')
                self.assertEqual(update.read_json(supervisor.control / 'transaction.json')['phase'], 'committed')
                self.assertIsNone(supervisor.child.poll())
        finally:
            supervisor.stop()


if __name__ == '__main__':
    unittest.main(verbosity=2)
