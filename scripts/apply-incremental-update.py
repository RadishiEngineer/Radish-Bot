"""Strict v2 update validation and crash-recoverable offline transactions."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

TOP_FILES = {'.env.example', '.gitignore', '.dockerignore', '.htaccess', '.zcodeignore', 'install.sh', 'LICENSE', 'package.json', 'package-lock.json', 'README.md', 'SHARE_README.md'}
DIRECTORIES = {'src', 'public', 'docs', 'test', 'scripts', 'ocr', 'asr', 'resources'}
ASR_FILES = {'worker.py', 'capture.py', 'benchmark.py', 'preview.py', 'prepare.py', 'download-test-sample.py', 'requirements-windows.txt', 'README.md'}
FORBIDDEN = {'data', 'node_modules', 'update-inbox', 'update-backups', 'update-control', '__pycache__', '.git', '.aws', '.codex', '.venv-ocr'}
SHA = re.compile(r'^[0-9a-f]{64}$')
SEMVER = re.compile(r'^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')


def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def digest(path):
    result = hashlib.sha256()
    with Path(path).open('rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()


def is_link(path):
    if not path.exists() and not path.is_symlink():
        return False
    return path.is_symlink() or bool(getattr(path.lstat(), 'st_file_attributes', 0) & 0x400)


def ensure_plain(path):
    path = Path(path).absolute()
    for part in [path, *path.parents]:
        if is_link(part):
            raise ValueError('Symlinks/junctions are unsupported: ' + str(path))
    return path


def safe_path(root, relative):
    if not isinstance(relative, str):
        raise ValueError('Invalid package path')
    rel = PurePosixPath(relative)
    if not relative or rel.is_absolute() or rel.as_posix() != relative or '..' in rel.parts or '\\' in relative or ':' in relative:
        raise ValueError('Invalid package path: ' + relative)
    if rel.parts[0] not in DIRECTORIES and relative not in TOP_FILES:
        raise ValueError('Package attempts to overwrite protected files: ' + relative)
    # ASR is an optional local experiment: only reviewed source can be updated.
    # Audio, weights, transcripts, environments and nested files stay protected.
    if rel.parts[0] == 'asr' and '/'.join(rel.parts[1:]) not in ASR_FILES:
        raise ValueError('Package attempts to overwrite protected ASR files: ' + relative)
    for part in rel.parts:
        if part.casefold() in FORBIDDEN or part.casefold().startswith('.env') and relative != '.env.example':
            raise ValueError('Runtime/private package file: ' + relative)
        if part.endswith(('.', ' ')) or re.match(r'^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)', part, re.I):
            raise ValueError('Invalid portable path: ' + relative)
    result = ensure_plain(Path(root).joinpath(*rel.parts))
    result.resolve().relative_to(Path(root).resolve())
    return result


def atomic_json(path, value):
    path = ensure_plain(Path(path))
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.update-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(value, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        if os.name != 'nt':
            directory = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8-sig'))


class FileLock:
    """OS locks release on crashes; their files are never unlinked."""
    def __init__(self, path):
        self.path, self.handle = Path(path), None

    def __enter__(self):
        ensure_plain(self.path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        handle = self.path.open('a+b')
        try:
            if os.name == 'nt':
                import msvcrt
                if not self.path.stat().st_size:
                    handle.write(b'0')
                    handle.flush()
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, IOError):
            handle.close()
            raise RuntimeError('Another updater/manager holds ' + self.path.name)
        self.handle = handle
        return self

    def __exit__(self, *args):
        if self.handle:
            if os.name == 'nt':
                import msvcrt
                self.handle.seek(0)
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.handle.fileno(), fcntl.LOCK_UN)
            self.handle.close()
            self.handle = None


def environment(target):
    result = dict(os.environ)
    envfile = ensure_plain(target / '.env')
    if envfile.is_file():
        for line in envfile.read_text(encoding='utf-8-sig').splitlines():
            match = re.match(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*?)\s*$', line)
            if match:
                value = match[2]
                if len(value) >= 2 and value[0] == value[-1] and value[0] in '\"\'':
                    value = value[1:-1]
                else:
                    value = value.split(' #', 1)[0].rstrip()
                result.setdefault(match[1], value)
    if result.get('WEB_HOST', '127.0.0.1') != '127.0.0.1':
        raise ValueError('Managed updates require WEB_HOST=127.0.0.1 for authenticated local startup verification')
    custom_data = result.get('STREAM_ROBOT_DATA_DIR', '').strip()
    if custom_data and Path(custom_data).resolve() != (target / 'data').resolve():
        raise ValueError('Managed updates require the project data directory')
    if result.get('STREAM_ROBOT_DOCKER') == '1' or result.get('STREAM_ROBOT_CONTAINER') == '1' or result.get('STREAM_ROBOT_UPDATE_MODE') == 'image':
        raise ValueError('In-container source updates are disabled; replace the Docker image')
    return result


def run(command, target, env, timeout=600):
    subprocess.run(command, cwd=target, env=env, check=True, timeout=timeout,
                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)


# A gate plus a parent-owned pipe closes the spawn-to-journal crash window.
# npm never starts until its supervisor identity is durable. EOF kills its tree.
MAINTENANCE_WORKER = r"""
import json,os,signal,subprocess,sys,threading
if sys.stdin.buffer.readline() != b'go\n':
    raise SystemExit(1)
def parent_gone():
    os.read(0, 1)
    if os.name == 'nt':
        subprocess.run(['taskkill','/PID',str(os.getpid()),'/T','/F'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
        os._exit(1)
    os.killpg(os.getpgrp(),signal.SIGKILL)
threading.Thread(target=parent_gone,daemon=True).start()
command=json.loads(sys.argv[1])
os._exit(subprocess.call(command, stdin=subprocess.DEVNULL))
"""


def run_tracked(command, target, env, control, timeout=600):
    session_path = ensure_plain(control / 'maintenance.json')
    process = subprocess.Popen([sys.executable, '-u', '-c', MAINTENANCE_WORKER, json.dumps(command)],
                               cwd=target, env=env, stdin=subprocess.PIPE, start_new_session=os.name != 'nt',
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
    identity = process_identity(process.pid)
    try:
        if not identity:
            raise RuntimeError('Cannot determine maintenance process identity')
        atomic_json(session_path, {'pid': process.pid, 'identity': identity})
        process.stdin.write(b'go\n')
        process.stdin.flush()
        if process.wait(timeout=timeout):
            raise RuntimeError('npm ci failed; restoring the previous dependency tree')
    finally:
        if process.poll() is None:
            if identity:
                terminate_process(process.pid, identity, process)
            else:
                process.terminate()
                process.wait(timeout=10)
        process.stdin.close()
        session_path.unlink(missing_ok=True)


def cleanup_maintenance(control):
    path = ensure_plain(control / 'maintenance.json')
    if path.exists():
        session = read_json(path)
        terminate_process(session['pid'], session['identity'])
        path.unlink()


def npm_command(*args):
    executable = shutil.which('npm.cmd' if os.name == 'nt' else 'npm')
    if not executable:
        raise RuntimeError('npm is required')
    return [executable, *args]


def ocr_enabled(target, env):
    if env.get('LOCAL_OCR_PYTHON') or (target / '.venv-ocr').exists():
        return True
    config = target / 'data' / 'config.json'
    if config.is_file():
        def enabled(value):
            if isinstance(value, dict):
                if value.get('moderationEnabled') and value.get('moderationOcrEnabled', True):
                    return True
                return any(enabled(child) for child in value.values())
            return isinstance(value, list) and any(enabled(child) for child in value)
        return enabled(read_json(config))
    return False


def runtime_check(target, env):
    if not (3, 10) <= sys.version_info[:2] < (3, 14):
        raise RuntimeError('Python 3.10 through 3.13 is required')
    version = subprocess.check_output(['node', '--version'], cwd=target, env=env, text=True).strip()
    match = re.fullmatch(r'v(\d+)\.(\d+)\.(\d+)', version)
    if not match or not 22 <= int(match[1]) < 25:
        raise RuntimeError('Node.js >=22 <25 is required')
    run(['node', '-e', "require('@napi-rs/canvas');require('@node-rs/jieba');require('express');require('ws');"], target, env, 60)
    if ocr_enabled(target, env):
        # The existing worker requires local models; no setup/download is run.
        for name in ('det.onnx', 'cls.onnx', 'rec.onnx'):
            if not ensure_plain(target / 'ocr' / 'models' / name).is_file():
                raise RuntimeError('OCR is enabled but local models are missing; initialize OCR before updating')
        run(npm_command('run', 'ocr:check'), target, env, 180)


def copy_atomic(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.robot-update-', dir=destination.parent)
    os.close(fd)
    try:
        shutil.copy2(source, temporary)
        with open(temporary, 'r+b') as handle:
            os.fsync(handle.fileno())
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def root_databases(target):
    pattern = re.compile(r'.*\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$', re.I)
    return [ensure_plain(path) for path in target.iterdir() if pattern.fullmatch(path.name) and path.is_file()]


def sync_tree(root):
    for base, directories, files in os.walk(root):
        for name in files:
            with (Path(base) / name).open('r+b') as handle:
                os.fsync(handle.fileno())


def plain_tree(root):
    ensure_plain(root)
    if root.exists():
        for base, directories, files in os.walk(root, followlinks=False):
            for name in directories + files:
                ensure_plain(Path(base) / name)


class Transaction:
    def __init__(self, target, package=None):
        self.target = ensure_plain(Path(target).absolute())
        self.control = ensure_plain(self.target / 'data' / 'update-control')
        self.journal_path = self.control / 'transaction.json'
        self.package = ensure_plain(Path(package).absolute()) if package else None
        self.plan = None
        self.journal = None

    def validate(self):
        if not (self.target / 'src').is_dir() or not (self.target / 'package.json').is_file():
            raise ValueError('Target is not an existing Stream Robot project')
        manifest_path = ensure_plain(self.package / 'manifest.json')
        if manifest_path.stat().st_size > 4 * 1024 * 1024:
            raise ValueError('Manifest exceeds limit')
        manifest = read_json(manifest_path)
        if manifest.get('schemaVersion') != 2:
            raise ValueError('Legacy update packages are unsupported; rebuild a schemaVersion 2 package')
        if manifest.get('dataSchemaVersion') != 1 or manifest.get('rollbackCompatible') is not True:
            raise ValueError('Data migrations/incompatible rollback are unsupported')
        if manifest.get('requirements', {}).get('ocrEnvironmentUnchanged', True) is not True:
            raise ValueError('OCR environment migrations are unsupported; prepare a compatible environment first')
        old_package = read_json(self.target / 'package.json')
        current, wanted = old_package.get('version'), manifest.get('toVersion')
        if not isinstance(current, str) or not isinstance(wanted, str) or not SEMVER.fullmatch(current) or not SEMVER.fullmatch(wanted):
            raise ValueError('Stable semantic versions (major.minor.patch) are required')
        supported = manifest.get('fromVersions', [manifest.get('fromVersion')])
        if not isinstance(supported, list) or current not in supported:
            raise ValueError('Unsupported upgrade path from ' + current + '; install the required intermediate release')
        if tuple(map(int, wanted.split('.'))) <= tuple(map(int, current.split('.'))):
            raise ValueError('Target release must be newer than the installed version')
        baseline_entries = manifest.get('baselineFiles')
        if not isinstance(baseline_entries, list) or not baseline_entries or len(baseline_entries) > 10000:
            raise ValueError('A complete baselineFiles manifest is required; rebuild the update package')
        baseline, baseline_seen = {}, set()
        for entry in baseline_entries:
            if not isinstance(entry, dict):
                raise ValueError('Invalid baseline file metadata')
            name, expected = entry.get('path'), entry.get('sha256')
            destination = safe_path(self.target, name)
            if name.casefold() in baseline_seen:
                raise ValueError('Duplicate/case-colliding baseline path: ' + name)
            baseline_seen.add(name.casefold())
            if not isinstance(expected, str) or not SHA.fullmatch(expected):
                raise ValueError('Invalid baseline hash: ' + name)
            if not destination.is_file() or digest(destination) != expected:
                raise ValueError('Locally modified/incompatible baseline file: ' + name)
            baseline[name] = expected
        if 'package.json' not in baseline or 'package-lock.json' not in baseline:
            raise ValueError('The baseline must include package.json and package-lock.json')
        entries, seen, total = manifest.get('files'), set(), 0
        if not isinstance(entries, list) or not entries or len(entries) > 10000:
            raise ValueError('Invalid file manifest')
        changes = []
        for entry in entries:
            name, operation = entry['path'], entry.get('operation')
            source, destination = safe_path(self.package / 'payload', name), safe_path(self.target, name)
            if name.casefold() in seen:
                raise ValueError('Duplicate/case-colliding path: ' + name)
            seen.add(name.casefold())
            previous = entry.get('previousSha256')
            if previous is not None and (not isinstance(previous, str) or not SHA.fullmatch(previous)):
                raise ValueError('Invalid previous hash: ' + name)
            if previous != baseline.get(name) or previous is None and name in baseline:
                raise ValueError('Changed file previousSha256 disagrees with baselineFiles: ' + name)
            if name.casefold() in baseline_seen and name not in baseline:
                raise ValueError('Changed file spelling disagrees with the baseline path: ' + name)
            if destination.exists() and not destination.is_file():
                raise ValueError('Destination is not a regular file: ' + name)
            actual = digest(destination) if destination.exists() else None
            if actual != previous:
                raise ValueError('Locally modified/incompatible file (no force override): ' + name)
            if operation == 'write':
                size, expected = entry.get('size'), entry.get('sha256')
                if type(size) is not int or size < 0 or not isinstance(expected, str) or not SHA.fullmatch(expected):
                    raise ValueError('Invalid write metadata: ' + name)
                if not source.is_file() or source.stat().st_size != size or digest(source) != expected:
                    raise ValueError('Payload integrity check failed: ' + name)
                total += size
            elif operation == 'delete':
                if previous is None or entry.get('sha256') is not None or entry.get('size') != 0 or name in {'package.json', 'package-lock.json'}:
                    raise ValueError('Invalid deletion metadata: ' + name)
            else:
                raise ValueError('Invalid file operation: ' + name)
            changes.append(entry)
        if total > 1024 * 1024 * 1024:
            raise ValueError('Payload exceeds 1 GiB limit')
        paths = {entry['path']: entry for entry in changes}
        def resulting(name):
            return self.package / 'payload' / name if name in paths else self.target / name
        candidate = read_json(resulting('package.json'))
        if candidate.get('version') != wanted:
            raise ValueError('Resulting package.json version does not match toVersion')
        lock = read_json(resulting('package-lock.json'))
        if lock.get('version') != wanted or lock.get('packages', {}).get('', {}).get('version') != wanted:
            raise ValueError('Resulting lockfile version does not match toVersion')
        for key in ('dependencies', 'devDependencies', 'optionalDependencies'):
            if lock.get('packages', {}).get('', {}).get(key, {}) != candidate.get(key, {}):
                raise ValueError('package.json and lockfile dependency declarations disagree')
        dependency_change = any(old_package.get(key, {}) != candidate.get(key, {}) for key in ('dependencies', 'devDependencies', 'optionalDependencies'))
        dependency_change = dependency_change or 'package-lock.json' in paths and self._lock_dependencies(read_json(self.target / 'package-lock.json')) != self._lock_dependencies(lock)
        if any(entry['path'].startswith('ocr/requirements') for entry in changes):
            raise ValueError('OCR dependency changes require a separately prepared environment')
        if dependency_change:
            ensure_plain(self.target / 'node_modules')
        plain_tree(self.target / 'data')
        self.plan = {'fromVersion': current, 'toVersion': wanted, 'files': changes, 'dependenciesChanged': bool(dependency_change)}
        return self.plan

    @staticmethod
    def _lock_dependencies(lock):
        value = json.loads(json.dumps(lock))
        value.pop('version', None)
        value.get('packages', {}).get('', {}).pop('version', None)
        return value

    def prepare(self):
        # Revalidate after stopping the bot, before taking backups.
        self.validate()
        if self.journal_path.exists() and read_json(self.journal_path).get('phase') not in {'committed', 'rolled-back'}:
            raise RuntimeError('Incomplete previous update; recovery is required')
        parent = ensure_plain(self.target / 'update-backups')
        parent.mkdir(exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix=uuid.uuid4().hex + '-', dir=parent))
        self.journal = {'id': backup.name, 'phase': 'preparing', 'createdAt': now(), 'backup': backup.name,
                        'plan': self.plan, 'dataExisted': (self.target / 'data').exists(),
                        'modulesExisted': (self.target / 'node_modules').exists(),
                        'rootDatabases': [path.name for path in root_databases(self.target)]}
        self._phase('preparing')
        for entry in self.plan['files']:
            source = safe_path(self.target, entry['path'])
            if entry['previousSha256'] is not None:
                saved = backup / 'code' / entry['path']
                saved.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source, saved)
        data = self.target / 'data'
        if data.exists():
            shutil.copytree(data, backup / 'data', ignore=lambda path, names: ['update-control'] if Path(path) == data else [])
        for name in self.journal['rootDatabases']:
            (backup / 'databases').mkdir(exist_ok=True)
            shutil.copy2(self.target / name, backup / 'databases' / name)
        if self.plan['dependenciesChanged'] and self.journal['modulesExisted']:
            shutil.copytree(self.target / 'node_modules', backup / 'node_modules')
        sync_tree(backup)
        atomic_json(backup / 'restore.json', self.journal)
        self._phase('prepared')
        return backup

    def _phase(self, phase):
        self.journal['phase'] = phase
        self.journal['updatedAt'] = now()
        atomic_json(self.journal_path, self.journal)

    def install(self, env):
        self._phase('applying')
        for entry in self.plan['files']:
            destination = safe_path(self.target, entry['path'])
            if entry['operation'] == 'delete':
                destination.unlink()
            else:
                source = safe_path(self.package / 'payload', entry['path'])
                if digest(source) != entry['sha256']:
                    raise ValueError('Payload changed after validation: ' + entry['path'])
                copy_atomic(source, destination)
        if self.plan['dependenciesChanged']:
            self._phase('dependencies')
            run_tracked(npm_command('ci', '--no-audit', '--no-fund'), self.target, env, self.control)
        self._phase('verifying')

    def commit(self):
        self._phase('committed')

    def recover(self):
        cleanup_maintenance(self.control)
        if not self.journal_path.exists():
            return False
        journal = read_json(self.journal_path)
        if journal.get('phase') in {'committed', 'rolled-back'}:
            return False
        self.journal, self.plan = journal, journal['plan']
        backup_name = journal.get('backup', '')
        if not re.fullmatch(r'[0-9a-f]{32}-[A-Za-z0-9_-]+', backup_name):
            raise ValueError('Invalid recovery backup path')
        backup = ensure_plain(self.target / 'update-backups' / backup_name)
        if journal['phase'] in {'preparing', 'prepared'}:
            self._phase('rolled-back')
            return True
        if not (backup / 'restore.json').is_file():
            raise RuntimeError('Recovery backup is incomplete; refusing to start mixed code')
        self._phase('rolling-back')
        for entry in self.plan['files']:
            destination = safe_path(self.target, entry['path'])
            if entry['previousSha256'] is None:
                if destination.exists():
                    destination.unlink()
            else:
                saved = ensure_plain(backup / 'code' / entry['path'])
                if digest(saved) != entry['previousSha256']:
                    raise RuntimeError('Recovery code backup hash mismatch: ' + entry['path'])
                copy_atomic(saved, destination)
        data = ensure_plain(self.target / 'data')
        plain_tree(data)
        data.mkdir(exist_ok=True)
        for path in data.iterdir():
            if path.name != 'update-control':
                shutil.rmtree(path) if path.is_dir() else path.unlink()
        if (backup / 'data').exists():
            shutil.copytree(backup / 'data', data, dirs_exist_ok=True)
        for database in root_databases(self.target):
            database.unlink()
        for name in journal.get('rootDatabases', []):
            if name != Path(name).name or not re.fullmatch(r'.*\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?', name, re.I):
                raise ValueError('Invalid database recovery path')
            copy_atomic(ensure_plain(backup / 'databases' / name), ensure_plain(self.target / name))
        if self.plan['dependenciesChanged']:
            modules = ensure_plain(self.target / 'node_modules')
            if modules.exists():
                shutil.rmtree(modules)
            if journal['modulesExisted']:
                shutil.copytree(backup / 'node_modules', modules)
        self._phase('rolled-back')
        return True


def health_port(env):
    port = int(env.get('WEB_PORT', '3001'))
    if not 1 <= port <= 65535:
        raise ValueError('Invalid WEB_PORT')
    return port


def health_ready(pid, instance, token, version, env):
    request = urllib.request.Request('http://127.0.0.1:{}/api/update/health'.format(health_port(env)), headers={'X-Update-Health-Token': token})
    try:
        # Never send the secret to an environment-configured HTTP proxy.
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(request, timeout=2) as response:
            value = json.loads(response.read(8192))
        return value.get('ok') is True and value.get('pid') == pid and value.get('instance') == instance and value.get('version') == version
    except (OSError, ValueError):
        return False


def process_identity(pid):
    """Creation identity avoids terminating an unrelated process after PID reuse."""
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME), ctypes.POINTER(wintypes.FILETIME)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, int(pid))
        if not handle:
            return None
        try:
            values = [wintypes.FILETIME() for _ in range(4)]
            if not kernel.GetProcessTimes(handle, *(ctypes.byref(value) for value in values)):
                return None
            return str((values[0].dwHighDateTime << 32) | values[0].dwLowDateTime)
        finally:
            kernel.CloseHandle(handle)
    try:
        return Path('/proc/{}/stat'.format(int(pid))).read_text().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def terminate_process(pid, identity, child=None):
    import signal
    if not identity or process_identity(pid) != identity:
        if child and child.poll() is not None or process_identity(pid) is None:
            return
        raise RuntimeError('Process identity changed; refusing to terminate an unrelated process')
    if os.name == 'nt':
        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        os.killpg(pid, signal.SIGTERM)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if child and child.poll() is not None or process_identity(pid) != identity:
            return
        time.sleep(0.1)
    if os.name == 'nt':
        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        os.killpg(pid, signal.SIGKILL)
    if child:
        child.wait(timeout=10)
    if process_identity(pid) == identity and not (child and child.poll() is not None):
        raise RuntimeError('Child did not stop; refusing to modify live files')


def spawn_child(target, command, env, manager_id):
    instance, token = uuid.uuid4().hex, uuid.uuid4().hex + uuid.uuid4().hex
    child_env = dict(env, STREAM_ROBOT_MANAGED='1', STREAM_ROBOT_MANAGER_ID=manager_id, STREAM_ROBOT_MANAGER_PID=str(os.getpid()),
                     STREAM_ROBOT_INSTANCE_ID=instance, STREAM_ROBOT_HEALTH_TOKEN=token)
    child = subprocess.Popen(command, cwd=target, env=child_env, start_new_session=os.name != 'nt',
                             creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP if os.name == 'nt' else 0)
    identity = process_identity(child.pid)
    if not identity:
        child.terminate()
        child.wait(timeout=10)
        raise RuntimeError('Cannot determine child creation identity')
    return child, {'pid': child.pid, 'identity': identity, 'instance': instance, 'healthToken': token, 'managerId': manager_id}


def wait_healthy(child, session, version, env, timeout=60):
    deadline, successes = time.monotonic() + timeout, 0
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise RuntimeError('Bot exited during startup: ' + str(child.returncode))
        if health_ready(child.pid, session['instance'], session['healthToken'], version, env):
            successes += 1
            if successes >= 3:
                return
        else:
            successes = 0
        time.sleep(1)
    raise RuntimeError('Bot startup health verification timed out')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', type=Path)
    parser.add_argument('--package', type=Path, default=Path(__file__).resolve().parent)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--check', action='store_true')
    group.add_argument('--apply', action='store_true')
    group.add_argument('--recover', action='store_true')
    parser.add_argument('--offline', action='store_true', help='Assert that the bot has been stopped')
    parser.add_argument('--verify-command', help='JSON startup argv, e.g. ["node","src/index.js"]; must expose managed health')
    args = parser.parse_args()
    transaction = Transaction(args.target, args.package)
    env = environment(transaction.target)
    if args.check:
        plan = transaction.validate()
        runtime_check(transaction.target, env)
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        print('Package and installed runtime are compatible; no files changed.')
        return 0
    if not args.offline:
        raise ValueError('Direct online updates are forbidden. Use update-manager.py, or stop the bot and specify --offline')
    with FileLock(transaction.control / 'manager.lock'), FileLock(transaction.control / 'update.lock'):
        session_path = ensure_plain(transaction.control / 'session.json')
        if session_path.exists():
            previous_session = read_json(session_path)
            terminate_process(previous_session['pid'], previous_session['identity'])
            session_path.unlink()
        with socket.socket() as probe:
            if probe.connect_ex(('127.0.0.1', health_port(env))) == 0:
                raise RuntimeError('Web port is in use; stop the existing bot before an offline update')
        if transaction.recover():
            print('Incomplete transaction restored. The bot remains stopped.')
        if args.recover:
            return 0
        if not args.verify_command:
            raise ValueError('Offline apply requires --verify-command with the managed startup argv')
        command = json.loads(args.verify_command)
        if not isinstance(command, list) or not command or not all(isinstance(value, str) and value for value in command):
            raise ValueError('verify-command must be a nonempty JSON array of strings')
        transaction.validate()
        runtime_check(transaction.target, env)
        child, session = None, None
        try:
            transaction.prepare()
            transaction.install(env)
            runtime_check(transaction.target, env)
            child, session = spawn_child(transaction.target, command, env, 'offline-' + uuid.uuid4().hex)
            atomic_json(transaction.control / 'session.json', session)
            wait_healthy(child, session, transaction.plan['toVersion'], env)
            terminate_process(child.pid, session['identity'], child)
            child = None
            transaction.commit()
        except BaseException:
            if child:
                terminate_process(child.pid, session['identity'], child)
            transaction.recover()
            raise
        finally:
            if session:
                (transaction.control / 'session.json').unlink(missing_ok=True)
        print('Update committed after startup verification. Start update-manager.py to supervise the bot.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as error:
        print('Update failed (offline bot remains stopped): ' + str(error), file=sys.stderr)
        sys.exit(1)
