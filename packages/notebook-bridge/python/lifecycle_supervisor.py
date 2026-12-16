import ctypes
from contextlib import contextmanager, nullcontext
import fcntl
import json
import os
from pathlib import Path
import select
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid

from lifecycle_socket import socket_path


class LifecycleError(Exception):
    pass


def exchange(path, request, timeout=20, on_wait=None):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(timeout)
        with socket_path(path) as address:
            connection.connect(address)
        connection.sendall(json.dumps(request).encode() + b"\n")
        deadline = time.monotonic() + timeout
        response = bytearray()
        while b'\n' not in response and len(response) < 1024 * 1024:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError('CAPTURE_UNAVAILABLE')
            if not select.select([connection], [], [], min(0.1, remaining))[0]:
                if on_wait:
                    on_wait()
                continue
            chunk = connection.recv(min(65536, 1024 * 1024 - len(response)))
            if not chunk:
                break
            response.extend(chunk)
    result = json.loads(response)
    if not result.get("ok"):
        raise LifecycleError(result.get("code", "CAPTURE_UNAVAILABLE"))
    return result


class ProcessTree:
    def __init__(self, root):
        self.root = root

    def table(self):
        result = {}
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                fields = (entry / "stat").read_text().rsplit(")", 1)[1].split()
                result[int(entry.name)] = (int(fields[1]), fields[19], fields[0])
            except (FileNotFoundError, ProcessLookupError):
                pass
        return result

    def identity(self, pid):
        try:
            return (Path('/proc') / str(pid) / 'stat').read_text().rsplit(')', 1)[1].split()[19]
        except (FileNotFoundError, ProcessLookupError):
            return None

    def signal(self, pid, identity, sig, guard=nullcontext):
        try:
            descriptor = os.pidfd_open(pid)
        except ProcessLookupError:
            return
        try:
            if self.identity(pid) == identity:
                with guard():
                    signal.pidfd_send_signal(descriptor, sig)
        except ProcessLookupError:
            pass
        finally:
            os.close(descriptor)

    def freeze(self, frozen, excluded=(), before_signal=lambda: None, deadline=None, guard=nullcontext):
        deadline = deadline if deadline is not None else time.monotonic() + 20
        visited = {self.root}
        while True:
            if time.monotonic() >= deadline or len(visited) > 1024:
                raise LifecycleError('CAPTURE_DRAIN_TIMEOUT')
            table = self.table()
            children = [(pid, entry) for pid, entry in table.items()
                        if entry[0] in visited and pid not in visited]
            if not children:
                return frozen
            for pid, (_, identity, state) in children:
                if time.monotonic() >= deadline or len(visited) > 1024:
                    raise LifecycleError('CAPTURE_DRAIN_TIMEOUT')
                if pid not in excluded:
                    with guard():
                        frozen[pid] = identity
                    before_signal()
                    self.signal(pid, identity, signal.SIGSTOP, guard=guard)
                    process_deadline = min(deadline, time.monotonic() + 2)
                    while True:
                        current = self.table().get(pid)
                        if not current or current[1] != identity or current[2] in ("T", "t", "Z"):
                            break
                        if time.monotonic() >= process_deadline:
                            raise LifecycleError("CAPTURE_DRAIN_TIMEOUT")
                        time.sleep(0.005)
                visited.add(pid)

    def resume(self, processes):
        for pid, identity in reversed(list(processes.items())):
            self.signal(pid, identity, signal.SIGCONT)

    def stop(self, processes):
        for pid, identity in processes.items():
            self.signal(pid, identity, signal.SIGKILL)


class Supervisor:
    def __init__(self, directory, worker, tree=None, clock=time.monotonic):
        self.directory = Path(directory)
        self.worker = worker
        self.tree = tree or ProcessTree(os.getpid())
        self.clock = clock
        self.lock = threading.RLock()
        self.operation_lock = threading.Lock()
        self.recovery_lock = threading.Lock()
        self.attempt = None
        self.frozen = {}
        self.journal_failed = False
        self.receipt = self.directory / "stop.json"
        self.journal = self.directory / "attempt.json"
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.generation = json.loads(self.journal.read_text()).get('generation', 0) if self.journal.exists() else 0
        self.recover_stop()

    def recover_stop(self):
        if self.receipt.exists():
            receipt = json.loads(self.receipt.read_text())
            self.frozen = {int(pid): identity for pid, identity in receipt["processes"].items()}
            self.attempt = {"token": receipt["token"], "state": "stopped"}
            self.tree.stop(self.frozen)

    def native(self, action, **fields):
        processes = dict(self.frozen)
        # A checkpoint can self-stop after the first SIGCONT but before servicing
        # resume. Keep waking it until the native gate acknowledges cancellation.
        wake = (lambda: self.tree.resume(processes)) if action == 'resume' else None
        return exchange(self.directory / "native.sock", {"action": action, **fields}, on_wait=wake)

    def checkpoint(self, checkpoint, request):
        ready = checkpoint / "ready.json"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(20)
            with socket_path(self.directory / "native.sock") as address:
                connection.connect(address)
            payload = {
                "action": "checkpoint",
                "checkpoint": str(checkpoint),
                "entry": request["entry"],
                "workdir": request["workdir"],
                "include_html": request.get("include_html", True),
                "generation": request["generation"] + 1,
                "deadline": request["deadline"],
            }
            connection.sendall(json.dumps(payload).encode() + b"\n")
            deadline = self.clock() + 20
            while self.clock() < deadline:
                worker = self.tree.table().get(self.worker)
                if ready.exists() and worker and worker[2] in ("T", "t"):
                    return json.loads(ready.read_text())
                if select.select([connection], [], [], 0.01)[0]:
                    response = json.loads(connection.makefile("rb").readline(1024 * 1024))
                    raise LifecycleError(response.get("code", "CAPTURE_UNAVAILABLE"))
        raise LifecycleError("CAPTURE_DRAIN_TIMEOUT")

    def write_receipt(self, value):
        self.write_record(self.receipt, value)

    def write_record(self, path, value):
        temporary = path.with_suffix(".tmp")
        with temporary.open("w") as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(self.directory, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def save_attempt(self, state=None):
        with self.lock:
            value = {"generation": self.generation, "worker": self.worker, **(self.attempt or {}), "processes": dict(self.frozen), **({"state": state} if state else {})}
        self.write_record(self.journal, value)

    @contextmanager
    def preparing(self, attempt):
        with self.lock:
            if self.attempt is not attempt or attempt['state'] != 'preparing':
                raise LifecycleError('CAPTURE_EXPIRED')
            if self.clock() >= attempt['deadline']:
                raise LifecycleError('CAPTURE_DRAIN_TIMEOUT')
            yield

    def abort(self, expected=None):
        with self.lock:
            attempt = self.attempt
            if not attempt or expected is not None and attempt is not expected:
                return
            if attempt['state'] in ('committing', 'stopped'):
                raise LifecycleError("CAPTURE_ALREADY_STOPPED")
            if not self.recovery_lock.acquire(blocking=False):
                raise LifecycleError('CAPTURE_BUSY')
            attempt['state'] = 'resuming'
            processes = dict(self.frozen)
            generation = self.generation
        try:
            self.tree.resume(processes)
            self.native("resume", generation=generation)
            # The old operation owns its journal writes until it exits. Recovery must
            # not wait for that I/O, or let a new attempt race its eventual completion.
            if not self.operation_lock.acquire(blocking=False):
                return
            try:
                with self.lock:
                    if self.attempt is not attempt:
                        return
                try:
                    if attempt.get("checkpoint"):
                        shutil.rmtree(attempt["checkpoint"], ignore_errors=True)
                    self.save_attempt("aborted")
                    self.journal_failed = False
                except BaseException:
                    self.journal_failed = True
                    raise
                finally:
                    with self.lock:
                        self.attempt = None
                        self.frozen = {}
            finally:
                self.operation_lock.release()

        finally:
            self.recovery_lock.release()

    def expire(self):
        with self.lock:
            attempt = self.attempt
            expired = attempt and (self.attempt['state'] == 'resuming' or self.attempt["state"] in ('preparing', 'paused') and self.clock() >= self.attempt["deadline"])
        if expired:
            self.abort(attempt)

    def prepare(self, request):
        token = request['token']
        with self.lock:
            if self.attempt:
                if self.attempt['token'] == token:
                    return {"ok": True, **self.attempt}
                raise LifecycleError("CAPTURE_BUSY")
            if request.get('generation') != self.generation:
                raise LifecycleError('CAPTURE_EXPIRED')
            if self.recovery_lock.locked() or not self.operation_lock.acquire(blocking=False):
                raise LifecycleError('CAPTURE_BUSY')
            self.generation += 1
            checkpoint = self.directory / "captures" / token
            now = self.clock()
            attempt = {"token": token, "state": "preparing", "deadline": now + 60,
                       "hard_deadline": now + 600, "checkpoint": str(checkpoint)}
            self.attempt = attempt
        try:
            try:
                if self.journal_failed:
                    self.save_attempt('aborted')
                    self.journal_failed = False
                checkpoint.mkdir(mode=0o700, parents=True, exist_ok=False)
                worker_identity = self.tree.identity(self.worker)
                with self.preparing(attempt):
                    if worker_identity is not None:
                        self.frozen[self.worker] = worker_identity
                self.save_attempt()
                with self.preparing(attempt):
                    pass
                self.native("drain", generation=request['generation'] + 1, background=request.get("background") is True)
                guard = lambda: self.preparing(attempt)
                self.tree.freeze(self.frozen, excluded=(self.worker,), before_signal=self.save_attempt, deadline=attempt['deadline'], guard=guard)
                with guard():
                    pass
                reply = self.checkpoint(checkpoint, {**request, 'deadline': attempt['deadline']})
                before = set(self.frozen)
                self.tree.freeze(self.frozen, before_signal=self.save_attempt, deadline=attempt['deadline'], guard=guard)
                with guard():
                    if set(self.frozen) - before - {self.worker}:
                        raise LifecycleError("CAPTURE_WRITERS_CHANGED")
                    attempt['capabilities'] = reply.get('capabilities')
                    if 'artifact_sizes' in reply:
                        attempt['artifact_sizes'] = reply['artifact_sizes']
                self.save_attempt('paused')
                with guard():
                    attempt['state'] = 'paused'
                    return {"ok": True, **attempt}
            finally:
                self.operation_lock.release()
        except BaseException:
            self.abort(attempt)
            raise

    def commit_stop(self, token):
        with self.lock:
            if not self.attempt or self.attempt['token'] != token:
                raise LifecycleError('CAPTURE_EXPIRED')
            if self.attempt['state'] not in ('paused', 'committing', 'stopped'):
                raise LifecycleError('CAPTURE_NOT_PREPARED')
            if self.recovery_lock.locked() or not self.operation_lock.acquire(blocking=False):
                raise LifecycleError('CAPTURE_BUSY')
            self.attempt['state'] = 'committing'
        try:
            try:
                # An uncertain receipt write must be resolved before any resume.
                self.write_receipt({"token": token, "state": "stopped", "processes": self.frozen})
            except BaseException:
                if self.receipt.exists():
                    self.recover_stop()
                else:
                    with self.lock:
                        self.attempt['state'] = 'paused'
                raise
            with self.lock:
                self.attempt['state'] = 'stopped'
            self.tree.stop(self.frozen)
            return {"ok": True, "state": "stopped", "token": token}
        finally:
            self.operation_lock.release()

    def handle(self, request):
        self.expire()
        action = request.get("action")
        if action == 'status':
            with self.lock:
                return {"ok": True, "generation": self.generation, **(self.attempt or {'state': 'running'})}
        token = request.get("token")
        try:
            uuid.UUID(token)
        except (ValueError, TypeError, AttributeError):
            raise LifecycleError("INVALID_CAPTURE_TOKEN")
        if action == 'prepare':
            return self.prepare(request)
        if action == 'commit-stop':
            return self.commit_stop(token)
        with self.lock:
            if not self.attempt or self.attempt["token"] != token:
                raise LifecycleError("CAPTURE_EXPIRED")
            attempt = self.attempt
            if action == "renew":
                now = self.clock()
                if attempt["state"] != "paused" or now >= attempt["deadline"]:
                    raise LifecycleError("CAPTURE_EXPIRED")
                attempt["deadline"] = min(now + 60, attempt["hard_deadline"])
                return {"ok": True, "state": "paused", "token": token}
        if action == "abort":
            self.abort(attempt)
            return {"ok": True, "state": "running"}
        raise LifecycleError("UNKNOWN_CAPTURE_OPERATION")


def recover_dead_supervisor(directory):
    directory = Path(directory)
    with (directory / 'supervisor.lock').open('a') as lifetime:
        try:
            fcntl.flock(lifetime, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise LifecycleError('CAPTURE_UNAVAILABLE')
        tree = ProcessTree(os.getpid())
        receipt = directory / 'stop.json'
        if receipt.exists():
            saved = json.loads(receipt.read_text())
            tree.stop({int(pid): identity for pid, identity in saved['processes'].items()})
            return {'ok': True, 'state': 'stopped', 'token': saved['token']}
        journal = directory / 'attempt.json'
        if journal.exists():
            saved = json.loads(journal.read_text())
            if saved['state'] in ('preparing', 'paused', 'resuming'):
                processes = {int(pid): identity for pid, identity in saved['processes'].items()}
                tree.resume(processes)
                exchange(directory / 'native.sock', {'action': 'resume', 'generation': saved['generation']}, on_wait=lambda: tree.resume(processes))
                checkpoint = directory / 'captures' / saved['token']
                shutil.rmtree(checkpoint, ignore_errors=True)
        (directory / 'capability.json').write_text(json.dumps({'supported': False, 'protocol': 1}))
        return {'ok': True, 'state': 'running', 'supported': False}


def supervise(argv):
    if sys.platform != "linux":
        raise LifecycleError("CAPTURE_PLATFORM_UNSUPPORTED")
    # Adopt orphaned descendants so double-forked runtime writers remain owned.
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise LifecycleError("CAPTURE_PLATFORM_UNSUPPORTED")
    directory = Path(os.environ["MARIMOHUB_LIFECYCLE_DIR"])
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    lifetime = (directory / 'supervisor.lock').open('a')
    fcntl.flock(lifetime, fcntl.LOCK_EX | fcntl.LOCK_NB)
    worker = None if (directory / "stop.json").exists() else subprocess.Popen([sys.executable, *argv], env={**os.environ, "MARIMOHUB_LIFECYCLE_CHILD": "1"})
    supervisor = Supervisor(directory, worker.pid if worker else None)

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                request = json.loads(self.rfile.readline(64 * 1024))
                response = supervisor.handle(request)
            except LifecycleError as error:
                response = {"ok": False, "code": str(error)}
            except Exception:
                response = {"ok": False, "code": "CAPTURE_UNAVAILABLE"}
            self.wfile.write(json.dumps(response).encode() + b"\n")

    class Server(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    control = directory / "control.sock"
    if control.exists():
        control.unlink()
    with socket_path(control) as address:
        server = Server(address, Handler)
    os.chmod(control, 0o600)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        while worker and worker.poll() is None or supervisor.attempt and supervisor.attempt["state"] == "stopped":
            try:
                supervisor.expire()
            except Exception:
                pass
            time.sleep(0.1)
    finally:
        server.shutdown()
        if supervisor.attempt and supervisor.attempt["state"] != "stopped":
            supervisor.abort()
    return worker.returncode if worker else 0
