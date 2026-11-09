"""External bot supervisor: serialized updates, health validation, automatic rollback.

Run this outside Docker; use a service manager to restart this supervisor itself.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import sys
import threading
import time
import uuid

spec = importlib.util.spec_from_file_location('stream_robot_updater', Path(__file__).with_name('apply-incremental-update.py'))
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)


class Manager:
    def __init__(self, target, command, startup_timeout=60):
        self.transaction = updater.Transaction(target)
        self.target, self.control = self.transaction.target, self.transaction.control
        self.command, self.startup_timeout = command, startup_timeout
        self.env = updater.environment(self.target)
        self.id = uuid.uuid4().hex
        self.child, self.session = None, None
        self.shutdown = threading.Event()
        self.status_lock = threading.Lock()
        self.status = {'managerId': self.id, 'state': 'starting', 'pid': None, 'version': self.version()}
        self.heartbeat_thread = None

    def version(self):
        return updater.read_json(self.target / 'package.json')['version']

    def publish(self, state=None, **fields):
        with self.status_lock:
            if state:
                self.status['state'] = state
            self.status.update(fields)
            self.status['updatedAt'] = self.status['heartbeatAt'] = updater.now()
            updater.atomic_json(self.control / 'status.json', self.status)

    def heartbeat(self):
        while not self.shutdown.wait(2):
            try:
                self.publish()
            except Exception as error:
                # Never continue accepting updates after losing the control dir.
                print('Supervisor heartbeat failed: ' + str(error), file=sys.stderr)
                self.shutdown.set()

    def cleanup_previous_child(self):
        path = updater.ensure_plain(self.control / 'session.json')
        if path.exists():
            session = updater.read_json(path)
            updater.terminate_process(session['pid'], session['identity'])
            path.unlink()

    def start(self):
        self.publish('starting', pid=None, version=self.version())
        self.child, self.session = updater.spawn_child(self.target, self.command, self.env, self.id)
        updater.atomic_json(self.control / 'session.json', self.session)
        self.publish(pid=self.child.pid)
        try:
            updater.wait_healthy(self.child, self.session, self.version(), self.env, self.startup_timeout)
        except BaseException:
            self.stop()
            raise
        self.publish('running', pid=self.child.pid, version=self.version())

    def stop(self):
        if self.child:
            updater.terminate_process(self.child.pid, self.session['identity'], self.child)
            self.child = self.session = None
            (self.control / 'session.json').unlink(missing_ok=True)
        self.publish(pid=None)

    def request_package(self, request):
        release = request.get('release')
        request_id = request.get('id')
        if not isinstance(release, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,100}', release) or release.endswith('.'):
            raise ValueError('Invalid local release name')
        if not isinstance(request_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', request_id):
            raise ValueError('Invalid request identifier')
        return updater.ensure_plain(self.target / 'update-inbox' / release)

    def process_request(self, request):
        result = {'id': request.get('id'), 'release': request.get('release'), 'ok': False}
        transaction = None
        try:
            with updater.FileLock(self.control / 'update.lock'):
                self.publish('checking')
                transaction = updater.Transaction(self.target, self.request_package(request))
                transaction.validate()
                updater.runtime_check(self.target, self.env)
                if self.shutdown.is_set():
                    raise RuntimeError('Supervisor is stopping')
                self.publish('stopping')
                self.stop()
                try:
                    transaction.prepare()
                    self.publish('updating')
                    transaction.install(self.env)
                    updater.runtime_check(self.target, self.env)
                    if self.shutdown.is_set():
                        raise RuntimeError('Supervisor is stopping')
                    self.start()
                    transaction.commit()
                    result['ok'] = True
                except BaseException:
                    self.publish('rolling-back')
                    self.stop()
                    transaction.recover()
                    updater.runtime_check(self.target, self.env)
                    if not self.shutdown.is_set():
                        self.start()
                    raise
        except Exception as error:
            result['error'] = str(error)[:2000]
            incomplete = transaction and transaction.journal_path.exists() and updater.read_json(transaction.journal_path).get('phase') not in {'committed', 'rolled-back'}
            if incomplete:
                # Failed rollback must never expose a mixed release as ready.
                self.shutdown.set()
                self.publish('error')
            elif self.child and self.child.poll() is None:
                self.publish('running')
            else:
                self.publish('error')
        finally:
            result.update(version=self.version(), at=updater.now())
            updater.atomic_json(self.control / 'result.json', result)
            self.publish(lastUpdate=result)
        return result

    def run(self):
        with updater.FileLock(self.control / 'manager.lock'):
            self.publish('starting')
            self.heartbeat_thread = threading.Thread(target=self.heartbeat, daemon=True)
            self.heartbeat_thread.start()
            try:
                with updater.FileLock(self.control / 'update.lock'):
                    self.cleanup_previous_child()
                    if self.transaction.recover():
                        self.publish('rolling-back')
                    processing = self.control / 'request.processing.json'
                    if processing.exists():
                        stale = updater.read_json(processing)
                        result = {'id': stale.get('id'), 'release': stale.get('release'), 'ok': False,
                                  'error': 'Supervisor restarted during the request; any incomplete transaction was restored',
                                  'version': self.version(), 'at': updater.now()}
                        updater.atomic_json(self.control / 'result.json', result)
                        self.publish(lastUpdate=result)
                        processing.unlink()
                updater.runtime_check(self.target, self.env)
                self.start()
                failures = 0
                while not self.shutdown.wait(0.5):
                    if self.child and self.child.poll() is not None:
                        self.stop()
                        failures += 1
                        self.publish('starting', restartCount=failures)
                        if self.shutdown.wait(min(30, 2 ** min(failures, 5))):
                            break
                        try:
                            self.start()
                        except Exception as error:
                            self.publish('error', error=str(error)[:1000])
                            # Keep supervising even when startup fails.
                            continue
                    elif self.child is None:
                        failures += 1
                        if self.shutdown.wait(min(30, 2 ** min(failures, 5))):
                            break
                        try:
                            self.start()
                        except Exception as error:
                            self.publish('error', error=str(error)[:1000])
                            continue
                    request_path = updater.ensure_plain(self.control / 'request.json')
                    if request_path.exists() and self.status.get('state') == 'running':
                        processing = updater.ensure_plain(self.control / 'request.processing.json')
                        os.replace(request_path, processing)
                        try:
                            request = updater.read_json(processing)
                            if not isinstance(request, dict):
                                raise ValueError('Invalid update request')
                            self.process_request(request)
                        except Exception as error:
                            result = {'ok': False, 'error': str(error)[:1000], 'at': updater.now()}
                            updater.atomic_json(self.control / 'result.json', result)
                            self.publish(lastUpdate=result)
                        finally:
                            processing.unlink(missing_ok=True)
            finally:
                self.shutdown.set()
                self.stop()
                if self.heartbeat_thread:
                    self.heartbeat_thread.join(timeout=5)
                self.publish('stopped', pid=None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', nargs='?', type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument('--command', help='JSON argv, default ["node","src/index.js"]')
    parser.add_argument('--startup-timeout', type=int, default=60)
    args = parser.parse_args()
    command = json.loads(args.command) if args.command else ['node', 'src/index.js']
    if not isinstance(command, list) or not command or not all(isinstance(value, str) and value for value in command):
        raise ValueError('command must be a nonempty JSON array of strings')
    if not 5 <= args.startup_timeout <= 300:
        raise ValueError('startup-timeout must be between 5 and 300 seconds')
    manager = Manager(args.target, command, args.startup_timeout)
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, lambda *_: manager.shutdown.set())
    manager.run()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('Update supervisor failed: ' + str(error), file=sys.stderr)
        sys.exit(1)