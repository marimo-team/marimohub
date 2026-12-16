import asyncio
from contextlib import nullcontext
import threading
import signal
import socket
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import types
import unittest
from unittest.mock import patch
import uuid

from lifecycle import install, CaptureGate, CaptureUnsupported, DrainMiddleware, read_file, write_file
from lifecycle_socket import socket_path
from lifecycle_supervisor import LifecycleError, ProcessTree, Supervisor, recover_dead_supervisor


class RuntimeCompatibilityTests(unittest.TestCase):
    def test_unvalidated_versions_fail_before_installing_hooks(self):
        for version in ('0.23.10', '0.27.0', '1.0.0'):
            with self.subTest(version=version), patch('importlib.metadata.version', return_value=version), patch('importlib.import_module') as imports:
                with self.assertRaisesRegex(CaptureUnsupported, 'CAPTURE_RUNTIME_UNSUPPORTED'):
                    install()
                imports.assert_not_called()


class FakeTree:
    def __init__(self):
        self.paused = []
        self.resumed = []
        self.stopped = []
        self.fail = False

    def identity(self, pid):
        return 'server-generation'

    def freeze(self, frozen, excluded=(), before_signal=lambda: None, deadline=None, guard=nullcontext):
        with guard():
            frozen[20] = 'kernel-generation'
        before_signal()
        if self.fail:
            raise LifecycleError('CAPTURE_DRAIN_TIMEOUT')
        with guard():
            self.paused.append(20)
            if 10 not in excluded:
                frozen[10] = 'server-generation'

    def resume(self, frozen):
        self.resumed.append(dict(frozen))

    def stop(self, frozen):
        self.stopped.append(dict(frozen))


class SupervisorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.tree = FakeTree()
        self.now = 0
        self.supervisor = Supervisor(self.temp.name, 10, self.tree, clock=lambda: self.now)
        self.supervisor.native = lambda *args, **kwargs: {'ok': True}
        self.supervisor.checkpoint = lambda *args: {'ok': True}
        self.token = str(uuid.uuid4())

    def prepare(self):
        return self.supervisor.handle({'action': 'prepare', 'token': self.token, 'generation': self.supervisor.generation, 'entry': 'n.py', 'workdir': '/workspace'})

    def operation(self, action):
        return self.supervisor.handle({'action': action, 'token': self.token})

    def test_only_current_paused_token_can_renew_within_hard_limit(self):
        self.prepare()
        self.now = 45
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
            self.supervisor.handle({'action': 'renew', 'token': str(uuid.uuid4())})
        for self.now in range(45, 600, 45):
            self.assertEqual(self.operation('renew')['state'], 'paused')
        self.now = 600
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
            self.operation('renew')
        self.assertTrue(self.tree.resumed)

    def test_prepare_forwards_checkpoint_sizes_on_retry(self):
        sizes = {'code': 5, 'session': 2}
        self.supervisor.checkpoint = lambda *args: {'ok': True, 'artifact_sizes': sizes}
        self.assertEqual(self.prepare()['artifact_sizes'], sizes)
        self.assertEqual(self.prepare()['artifact_sizes'], sizes)

    def test_resume_wakes_checkpoint_that_stops_after_initial_signal(self):
        wake = threading.Event()
        received = []
        self.supervisor.frozen = {10: 'server-generation'}
        self.tree.resume = lambda processes: (received.append(processes), wake.set())
        self.supervisor.native = Supervisor.native.__get__(self.supervisor)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            with socket_path(Path(self.temp.name) / 'native.sock') as address:
                listener.bind(address)
            listener.listen()
            listener.settimeout(2)

            def native():
                with listener.accept()[0] as connection:
                    connection.recv(4096)
                    if wake.wait(2):
                        connection.sendall(b'{"ok":true}\n')

            thread = threading.Thread(target=native, daemon=True)
            thread.start()
            try:
                self.assertTrue(self.supervisor.native('resume', generation=1)['ok'])
            finally:
                thread.join(3)
        self.assertEqual(received, [{10: 'server-generation'}])

    def test_dead_supervisor_recovers_a_journal_written_during_cancellation(self):
        self.prepare()
        self.supervisor.save_attempt('resuming')
        with patch('lifecycle_supervisor.ProcessTree', return_value=self.tree), patch('lifecycle_supervisor.exchange', return_value={'ok': True}) as native:
            self.assertEqual(recover_dead_supervisor(self.temp.name)['state'], 'running')
        self.assertTrue(self.tree.resumed)
        self.assertEqual(native.call_args.args[1], {'action': 'resume', 'generation': self.supervisor.generation})
        self.assertFalse(Path(self.supervisor.attempt['checkpoint']).exists())

    def test_identity_failure_cleans_up_preparing_attempt(self):
        with patch.object(self.tree, 'identity', side_effect=OSError('proc unavailable')):
            with self.assertRaisesRegex(OSError, 'proc unavailable'):
                self.prepare()
        self.assertIsNone(self.supervisor.attempt)
        self.assertEqual(json.loads(self.supervisor.journal.read_text())['state'], 'aborted')
        self.token = str(uuid.uuid4())
        self.assertEqual(self.prepare()['state'], 'paused')

    def test_watchdog_recovers_while_prepare_io_is_blocked(self):
        for stage in ('identity', 'journal', 'checkpoint', 'final_journal'):
            with self.subTest(stage=stage):
                self.tree = FakeTree()
                self.supervisor = Supervisor(self.temp.name, 10, self.tree, clock=lambda: self.now)
                self.now = 0
                self.token = str(uuid.uuid4())
                gate = types.SimpleNamespace(closed=False)
                entered, release, recovered = threading.Event(), threading.Event(), threading.Event()
                errors = []
                calls = []
                original_write = self.supervisor.write_record

                def stall():
                    entered.set()
                    if not release.wait(5):
                        raise TimeoutError('test did not release prepare')

                def native(action, **fields):
                    if action == 'drain':
                        gate.closed = True
                    else:
                        gate.closed = False
                    return {'ok': True}

                def write(path, value):
                    if value.get('state') == 'preparing':
                        calls.append(value)
                        if stage == 'journal' and len(calls) == 2:
                            stall()
                    if stage == 'final_journal' and value.get('state') == 'paused':
                        stall()
                    original_write(path, value)

                def identity(pid):
                    if stage == 'identity':
                        stall()
                    return 'server-generation'

                def checkpoint(*args):
                    if stage == 'checkpoint':
                        stall()
                    return {'ok': True}

                self.tree.identity = identity
                self.supervisor.write_record = write
                self.supervisor.native = native
                self.supervisor.checkpoint = checkpoint

                def prepare():
                    try:
                        self.prepare()
                    except Exception as error:
                        errors.append(error)

                def expire():
                    self.supervisor.expire()
                    recovered.set()

                preparing = threading.Thread(target=prepare, daemon=True)
                watchdog = threading.Thread(target=expire, daemon=True)
                preparing.start()
                try:
                    self.assertTrue(entered.wait(2))
                    paused = list(self.tree.paused)
                    self.now = 61
                    watchdog.start()
                    self.assertTrue(recovered.wait(2), 'watchdog blocked behind prepare I/O')
                    self.assertFalse(gate.closed)
                    self.assertTrue(preparing.is_alive())
                    with self.assertRaisesRegex(LifecycleError, 'CAPTURE_BUSY'):
                        self.supervisor.handle({'action': 'prepare', 'token': str(uuid.uuid4()), 'generation': self.supervisor.generation})
                finally:
                    release.set()
                    preparing.join(2)
                    if watchdog.ident:
                        watchdog.join(2)
                self.assertFalse(preparing.is_alive())
                self.assertFalse(watchdog.is_alive())
                self.assertEqual([str(error) for error in errors], ['CAPTURE_EXPIRED'])
                self.assertEqual(self.tree.paused, paused)
                self.assertIsNone(self.supervisor.attempt)
                self.assertEqual(json.loads(self.supervisor.journal.read_text())['state'], 'aborted')
                with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
                    self.operation('commit-stop')
                self.token = str(uuid.uuid4())
                self.now = 62
                self.assertEqual(self.prepare()['state'], 'paused')
                self.operation('abort')

    def test_cancel_during_signal_identity_lookup_cannot_send_late_sigstop(self):
        self.prepare()
        attempt = self.supervisor.attempt
        attempt['state'] = 'preparing'
        tree = ProcessTree(1)
        errors = []
        entered, release = threading.Event(), threading.Event()

        def identity(pid):
            entered.set()
            release.wait(5)
            return 'identity'

        def freeze():
            try:
                tree.signal(20, 'identity', signal.SIGSTOP, guard=lambda: self.supervisor.preparing(attempt))
            except LifecycleError as error:
                errors.append(str(error))

        with patch.object(tree, 'identity', identity), patch('os.pidfd_open', return_value=123, create=True), patch('os.close'), patch('signal.pidfd_send_signal', create=True) as send:
            thread = threading.Thread(target=freeze, daemon=True)
            thread.start()
            try:
                self.assertTrue(entered.wait(2))
                self.operation('abort')
            finally:
                release.set()
                thread.join(2)
            send.assert_not_called()
        self.assertEqual(errors, ['CAPTURE_EXPIRED'])

    def test_expiry_resumes_and_rejects_delayed_commit(self):
        self.assertEqual(self.prepare()['state'], 'paused')
        self.now = 61
        self.supervisor.expire()
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
            self.operation('commit-stop')
        self.assertEqual(len(self.tree.resumed), 1)
        self.assertFalse(self.tree.stopped)

    def test_pending_stop_receipt_cannot_race_watchdog_or_abort(self):
        self.prepare()
        entered, release = threading.Event(), threading.Event()
        original = self.supervisor.write_receipt
        replies = []

        def write(receipt):
            entered.set()
            if not release.wait(5):
                raise TimeoutError('test did not release stop receipt')
            original(receipt)

        with patch.object(self.supervisor, 'write_receipt', write):
            thread = threading.Thread(target=lambda: replies.append(self.operation('commit-stop')), daemon=True)
            thread.start()
            try:
                self.assertTrue(entered.wait(2))
                self.now = 61
                self.supervisor.expire()
                with self.assertRaisesRegex(LifecycleError, 'CAPTURE_ALREADY_STOPPED'):
                    self.operation('abort')
                self.assertFalse(self.tree.resumed)
            finally:
                release.set()
                thread.join(2)
        self.assertEqual(replies[0]['state'], 'stopped')
        self.assertFalse(self.tree.resumed)

    def test_commit_receipt_prevents_watchdog_and_explicit_resume(self):
        self.prepare()
        self.assertEqual(self.operation('commit-stop')['state'], 'stopped')
        self.now = 61
        self.supervisor.expire()
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_ALREADY_STOPPED'):
            self.operation('abort')
        self.assertFalse(self.tree.resumed)
        self.assertTrue(self.tree.stopped)
        self.assertEqual(self.operation('commit-stop')['state'], 'stopped')

    def test_partial_freeze_failure_resumes_every_stopped_process(self):
        self.tree.fail = True
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_DRAIN_TIMEOUT'):
            self.prepare()
        self.assertEqual(self.tree.resumed, [{10: 'server-generation', 20: 'kernel-generation'}])
        self.assertIsNone(self.supervisor.attempt)

    def test_journal_failure_resumes_and_fences_retry_after_disk_recovers(self):
        for fail_after in (0, 1, 3):
            with self.subTest(fail_after=fail_after):
                original = self.supervisor.write_record
                calls = 0
                generation = self.supervisor.generation
                token = str(uuid.uuid4())
                self.token = token

                def failing_write(*args):
                    nonlocal calls
                    calls += 1
                    if calls > fail_after:
                        raise OSError('disk unavailable')
                    return original(*args)

                with patch.object(self.supervisor, 'write_record', failing_write):
                    with self.assertRaises(OSError):
                        self.prepare()
                self.assertIsNone(self.supervisor.attempt)
                self.assertTrue(self.tree.resumed)
                with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
                    self.supervisor.handle({'action': 'prepare', 'token': token, 'generation': generation})
                self.token = str(uuid.uuid4())
                self.assertEqual(self.prepare()['state'], 'paused')
                self.operation('abort')

    def test_abort_journal_failure_does_not_leave_a_busy_runtime(self):
        self.prepare()
        with patch.object(self.supervisor, 'write_record', side_effect=OSError('disk unavailable')):
            with self.assertRaises(OSError):
                self.operation('abort')
        self.assertIsNone(self.supervisor.attempt)
        self.token = str(uuid.uuid4())
        self.assertEqual(self.prepare()['state'], 'paused')
        self.operation('abort')

    def test_uncertain_stop_receipt_can_be_retried_without_resuming(self):
        self.prepare()
        original = self.supervisor.write_receipt

        def lost_ack(receipt):
            original(receipt)
            raise OSError('ack lost')

        with patch.object(self.supervisor, 'write_receipt', lost_ack), patch.object(self.supervisor, 'recover_stop', side_effect=OSError('receipt unreadable')):
            with self.assertRaisesRegex(OSError, 'receipt unreadable'):
                self.operation('commit-stop')
        self.now = 61
        self.supervisor.expire()
        self.assertFalse(self.tree.resumed)
        self.assertEqual(self.operation('commit-stop')['state'], 'stopped')
        self.assertFalse(self.tree.resumed)

    def test_restart_after_lost_commit_ack_never_resumes(self):
        self.prepare()
        original = self.supervisor.write_receipt

        def lost_ack(receipt):
            original(receipt)
            raise OSError('ack lost')

        self.supervisor.write_receipt = lost_ack
        with self.assertRaises(OSError):
            self.operation('commit-stop')
        self.now = 61
        self.supervisor.expire()
        recovered = Supervisor(self.temp.name, 10, self.tree)
        self.assertEqual(recovered.handle({'action': 'commit-stop', 'token': self.token})['state'], 'stopped')
        self.assertFalse(self.tree.resumed)

    def test_concurrent_prepare_cannot_replace_active_token(self):
        self.prepare()
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_BUSY'):
            self.supervisor.handle({'action': 'prepare', 'token': str(uuid.uuid4())})
        self.assertEqual(self.supervisor.attempt['token'], self.token)

    def test_expired_prepare_cannot_recreate_token_after_checkpoint_cleanup(self):
        result = self.prepare()
        self.operation('abort')
        self.assertFalse(Path(result['checkpoint']).exists())
        with self.assertRaisesRegex(LifecycleError, 'CAPTURE_EXPIRED'):
            self.supervisor.handle({'action': 'prepare', 'token': self.token, 'generation': 0})


class GateTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.gate = CaptureGate()
        self.gate.app = types.SimpleNamespace(state=types.SimpleNamespace(session_manager=types.SimpleNamespace(sessions={})))

    async def control(self, **request):
        reader = asyncio.StreamReader()
        reader.feed_data(json.dumps(request).encode() + b'\n')
        reader.feed_eof()
        replies = []

        async def drain():
            pass

        writer = types.SimpleNamespace(write=lambda data: replies.append(json.loads(data)), drain=drain, close=lambda: None)
        await self.gate.control(reader, writer)
        return replies[0]

    async def test_html_opt_out_preserves_nested_session_recovery_and_rejects_corrupt_state(self):
        await self.control(action="drain", generation=1)
        with tempfile.TemporaryDirectory() as directory, patch("lifecycle.importlib.import_module"):
            root = Path(directory)
            entry = Path("nested/report.v2.py")
            session = entry.parent / "__marimo__" / "session" / (entry.name + ".json")
            html = entry.parent / "__marimo__" / (entry.stem + ".html")
            (root / session.parent).mkdir(parents=True)
            (root / entry).write_text("x = 1")
            (root / html).write_text("<p>old</p>")
            (root / session).write_text("{}")
            request = {"workdir": directory, "entry": str(entry), "include_html": False}

            destination = root / "saved"
            with patch("lifecycle.read_file", wraps=read_file) as read:
                reply = self.gate.checkpoint({**request, "checkpoint": str(destination)})
                self.assertEqual(reply["artifact_sizes"], {"code": 5, "session": 2})
                self.assertNotIn((root.resolve(), html), [call.args for call in read.call_args_list])
            self.assertEqual((destination / entry).read_text(), "x = 1")
            self.assertEqual((destination / session).read_text(), "{}")
            self.assertFalse((destination / html).exists())

            (root / "pyproject.toml").write_text("π")
            reply = self.gate.checkpoint({**request, "include_html": True, "checkpoint": str(root / "complete")})
            self.assertEqual(reply["artifact_sizes"], {"code": 5, "session": 2, "deps": 2, "html": 10})

            (root / session).write_text("invalid JSON")
            with self.assertRaises(json.JSONDecodeError):
                self.gate.checkpoint({**request, "checkpoint": str(root / "retry")})

    async def test_expired_native_checkpoint_never_self_stops(self):
        await self.control(action='drain', generation=1)
        with tempfile.TemporaryDirectory() as directory, patch.object(self.gate, 'checkpoint', return_value={'ok': True}), patch('os.kill') as kill:
            reply = await self.control(action='checkpoint', generation=1, deadline=0, checkpoint=directory)
            self.assertEqual(reply['code'], 'CAPTURE_EXPIRED')
            kill.assert_not_called()
        await self.control(action='resume', generation=1)
        self.assertFalse(self.gate.closed)

    async def test_resume_fences_delayed_native_commands(self):
        await self.control(action='resume', generation=1)
        self.assertEqual((await self.control(action='drain', generation=1))['code'], 'CAPTURE_EXPIRED')
        self.assertEqual((await self.control(action='checkpoint', generation=1))['code'], 'CAPTURE_EXPIRED')
        self.assertFalse(self.gate.closed)
        self.assertTrue((await self.control(action='drain', generation=2))['ok'])
        await self.control(action='resume', generation=1)
        self.assertTrue(self.gate.closed)
        await self.control(action='resume', generation=2)
        self.assertFalse(self.gate.closed)

    async def test_resume_fences_drain_already_waiting_for_active_requests(self):
        self.gate.active.add('request')
        draining = asyncio.create_task(self.control(action='drain', generation=1))
        await asyncio.sleep(0)
        self.assertTrue(self.gate.closed)
        await self.control(action='resume', generation=1)
        self.gate.active.clear()
        self.gate.activity_changed.set()
        self.assertEqual((await draining)['code'], 'CAPTURE_EXPIRED')
        self.assertFalse(self.gate.closed)
        self.assertFalse(self.gate.notifications_closed)

    async def test_background_capture_releases_queued_requests_once(self):
        replies = []
        entered = []

        async def app(scope, receive, send):
            entered.append(scope['method'])

        async def send(message):
            replies.append(message)

        middleware = DrainMiddleware(app, self.gate)
        await self.control(action='drain', generation=1, background=True)
        read, edit = [asyncio.create_task(middleware({'type': 'http', 'method': method}, None, send))
                      for method in ('GET', 'POST')]
        await asyncio.sleep(0)
        self.assertFalse(read.done())
        self.assertFalse(edit.done())
        self.assertFalse(self.gate.active)
        self.assertFalse(entered)
        await self.control(action='resume', generation=1)
        await asyncio.gather(read, edit)
        self.assertCountEqual(entered, ['GET', 'POST'])
        self.assertFalse(replies)

    async def test_terminal_capture_rejects_waiter_woken_by_background_resume(self):
        async def app(scope, receive, send):
            self.fail('admitted during terminal capture')

        replies = []
        async def send(message):
            replies.append(message)

        await self.control(action='drain', generation=1, background=True)
        waiting = asyncio.create_task(DrainMiddleware(app, self.gate)(
            {'type': 'http', 'method': 'POST'}, None, send))
        await asyncio.sleep(0)
        self.assertEqual(self.gate.waiters, 1)
        await self.control(action='resume', generation=1)
        await self.control(action='drain', generation=2)
        await waiting
        self.assertEqual(replies[0]['status'], 503)
        self.assertEqual(self.gate.waiters, 0)

    async def test_background_capture_bounds_wait_and_frees_cancelled_slots(self):
        async def app(scope, receive, send):
            self.fail('admitted before resume')

        replies = []
        async def send(message):
            replies.append(message)
        def request():
            return DrainMiddleware(app, self.gate)({'type': 'http', 'method': 'POST'}, None, send)
        await self.control(action='drain', generation=1, background=True)
        with patch('lifecycle.MAX_CAPTURE_WAITERS', 1):
            waiting = asyncio.create_task(request())
            await asyncio.sleep(0)
            await request()
            self.assertEqual(replies[0]['status'], 503)
            waiting.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await waiting
            self.assertEqual(self.gate.waiters, 0)
            with patch('lifecycle.CAPTURE_WAIT_SECONDS', 0):
                await request()
            self.assertEqual(self.gate.waiters, 0)
            self.assertEqual(replies[-2]['status'], 503)

    async def test_drains_admitted_http_and_rejects_new_mutations(self):
        entered = asyncio.Event()
        finish = asyncio.Event()
        replies = []

        async def app(scope, receive, send):
            entered.set()
            await finish.wait()

        async def send(message):
            replies.append(message)

        middleware = DrainMiddleware(app, self.gate)
        scope = {'type': 'http', 'method': 'POST'}
        request = asyncio.create_task(middleware(scope, None, send))
        await entered.wait()
        draining = asyncio.create_task(self.gate.drain())
        await asyncio.sleep(0)
        self.assertFalse(draining.done())
        await middleware(scope, None, send)
        self.assertEqual(replies[0]['status'], 503)
        finish.set()
        await request
        await draining
        self.assertTrue(self.gate.notifications_closed)
        self.gate.resume()
        self.assertFalse(self.gate.closed)

    async def test_checkpoint_resume_preserves_live_websocket_and_gates_frames(self):
        waiting = asyncio.Event()
        processed = asyncio.Event()
        incoming = asyncio.Queue()
        outgoing = []

        async def receive():
            waiting.set()
            return await incoming.get()

        async def send(message):
            outgoing.append(message)

        async def app(scope, receive, send):
            await send({'type': 'websocket.accept'})
            await receive()
            processed.set()

        connection = asyncio.create_task(DrainMiddleware(app, self.gate)({'type': 'websocket'}, receive, send))
        try:
            await waiting.wait()
            await self.gate.drain()
            incoming.put_nowait({'type': 'websocket.receive', 'text': 'edit'})
            await asyncio.sleep(0)
            self.assertFalse(processed.is_set())
            self.assertEqual(outgoing, [{'type': 'websocket.accept'}])
            self.gate.resume()
            await connection
            self.assertTrue(processed.is_set())
        finally:
            connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)

    async def test_notifications_are_replayed_once_after_resume(self):
        values = []
        await self.gate.drain()
        self.gate.notification(values.append, b'one')
        self.gate.notification(values.append, b'two')
        self.assertEqual(values, [])
        self.gate.resume()
        self.assertEqual(values, [b'one', b'two'])

    async def test_autosave_failure_is_not_mistaken_for_a_successful_drain(self):
        self.gate.autosave_failed = True
        with self.assertRaisesRegex(CaptureUnsupported, 'CAPTURE_NATIVE_SAVE_FAILED'):
            await self.gate.drain()
        self.gate.resume()
        self.assertFalse(self.gate.closed)


class FileTests(unittest.TestCase):
    def test_non_regular_files_reject_without_waiting_for_a_fifo_writer(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            os.mkfifo(root / 'fifo')
            (root / 'directory').mkdir()
            script = """
from pathlib import Path
import sys
from lifecycle import read_file, CaptureUnsupported
try:
    read_file(Path(sys.argv[1]), Path(sys.argv[2]))
except CaptureUnsupported as error:
    assert str(error) == 'CAPTURE_INVALID_PATH', str(error)
else:
    raise AssertionError('Non-regular file accepted')
"""
            for name in ('fifo', 'directory'):
                with self.subTest(name=name):
                    result = subprocess.run(
                        [sys.executable, '-c', script, temp, name],
                        cwd=Path(__file__).parent, capture_output=True, text=True, timeout=3,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)

    def test_bounded_reads_reject_symlinks_and_oversized_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'source.py').write_text('12345')
            (root / 'link.py').symlink_to(root / 'source.py')
            with self.assertRaises(OSError):
                read_file(root, Path('link.py'))
            with patch('lifecycle.MAX_ARTIFACT_BYTES', 4):
                with self.assertRaisesRegex(CaptureUnsupported, 'ARTIFACT_TOO_LARGE'):
                    read_file(root, Path('source.py'))
                with self.assertRaisesRegex(CaptureUnsupported, 'ARTIFACT_TOO_LARGE'):
                    write_file(root / 'snapshot.json', ['123', '45'])


if __name__ == '__main__':
    unittest.main()
