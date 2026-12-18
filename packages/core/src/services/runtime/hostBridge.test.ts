import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { UnavailableError } from '../../errors';
import type { SandboxInstance } from '../../ports/sandbox';
import { HOST_BRIDGE_CLIENT, hostBridgeCommand, requestRuntimeHost } from './hostBridge';
import { KERNEL_AUTH_TOKEN_FILE } from './kernelAuth';

const run = promisify(execFile);

const bridgeFixture = String.raw`
import io, os, sys, types
from pathlib import Path
xdg = types.ModuleType("marimo._utils.xdg")
xdg.marimo_state_dir = lambda: Path(os.environ["XDG_STATE_HOME"])
sys.modules["marimo._utils.xdg"] = xdg
host = types.ModuleType("marimo._server.host")
host.HOST_API_PATH = "/api/marimo/v1"
sys.modules["marimo._server.host"] = host
__name__ = "host_bridge"
${HOST_BRIDGE_CLIENT}
`;

function runBridgeFixture(script: string, ...args: string[]) {
	return run('python3', ['-c', `${bridgeFixture}\n${script}`, ...args]);
}

describe.concurrent('runtime host bridge', () => {
	it.each(['initial', 'reset'])(
		'requires a complete %s snapshot on EOF or timeout',
		async (kind) => {
			const assertions = String.raw`
initial = sys.argv[1] == "initial"
prefix = b"" if initial else b"event: reset\ndata: {}\n\n"
partial = prefix + b'event: cell\ndata: {"cell": {"id": "c"}}\n\n'
class TimedOut(io.BytesIO):
    def readline(self, limit):
        line = super().readline(limit)
        if not line:
            raise TimeoutError()
        return line
for response in (io.BytesIO(partial), TimedOut(partial)):
    try:
        events(response, snapshot=initial)
    except RuntimeError as error:
        assert str(error) == "Incomplete host snapshot"
    else:
        raise AssertionError("Accepted an incomplete snapshot")
complete = partial + b"id: cursor\nevent: ready\ndata: {}\n\n"
result = events(TimedOut(complete), snapshot=initial)
assert result[-1]["event"] == "ready"
assert result[-1]["id"] == "cursor"
assert len(result) == (2 if initial else 3)
live = b'id: live\nevent: cell\ndata: {"cell": {"id": "c"}}\n\n'
for response in (io.BytesIO(live), TimedOut(live)):
    assert events(response) == [{"event": "cell", "id": "live", "data": {"cell": {"id": "c"}}}]
`;
			await runBridgeFixture(assertions, kind);
		},
	);

	it('flushes sparse live data promptly and leaves a disconnected frame for replay', async () => {
		await runBridgeFixture(String.raw`
class Sparse(io.BytesIO):
    def readline(self, limit):
        line = super().readline(limit)
        if not line:
            time.sleep(3)
        return line

opening = b'id: 0\nevent: ready\ndata: {}\n\n'
live = b'id: 1\nevent: cell\ndata: {}\n\n'
partial = b'id: 2\nevent: cell\ndata: {"value":"\xc3'
start = time.monotonic()
batch = events(Sparse(opening + live))
assert time.monotonic() - start < 1
assert [e["id"] for e in batch] == ["0", "1"]
assert events(io.BytesIO(live + partial)) == batch[-1:]
assert events(io.BytesIO(partial + b'\xa9"}\n\n'), cursor="1")[0]["id"] == "2"

for invalid in (b'event: cell\ndata: {}\n\n', live):
    try:
        events(io.BytesIO(invalid), cursor="1")
    except RuntimeError as error:
        assert str(error) == "Invalid host cursor"
    else:
        raise AssertionError("Accepted a live event without cursor progress")
`);
	});

	it('replays only the interrupted event and rejects a reset cut off before ready', async () => {
		await runBridgeFixture(String.raw`
class Broken(io.BytesIO):
    def readline(self, limit):
        line = super().readline(limit)
        if not line:
            raise IncompleteRead(b"partial chunk")
        return line

first = b'id: 1\r\nevent: output\r\ndata: {"output":\r\ndata: {"id":"first"}}\r\n\r\n'
second = b'id: 2\nevent: output.removed\ndata: {"id":"first"}\n'
batch = events(Broken(first + second), cursor="0")
assert batch == [{"id": "1", "event": "output", "data": {"output": {"id": "first"}}}]
assert events(io.BytesIO(second + b"\n"), cursor=batch[-1]["id"])[0]["id"] == "2"
for tail in (b"", b"event: ready\ndata: {}\n\n"):
    try:
        events(Broken(b"event: reset\ndata: {}\n\n" + tail), cursor="2")
    except RuntimeError as error:
        assert str(error) in ("Incomplete host snapshot", "Invalid host cursor")
    else:
        raise AssertionError("Accepted a reset without a resumable ready")
`);
	});

	it('accepts a frame exactly at the wire limit and rejects one more byte', async () => {
		await runBridgeFixture(String.raw`
head = b'id: 1\nevent: output\ndata: {"value":"'
tail = b'"}\n\n'
payload = b'x' * (EVENT_LIMIT - len(head) - len(tail))
assert events(io.BytesIO(head + payload + tail), cursor="0")[0]["id"] == "1"
try:
    events(io.BytesIO(head + payload + b'x' + tail), cursor="0")
except TooLarge as error:
    assert "8 MiB" in str(error)
else:
    raise AssertionError("Accepted a frame one byte over the limit")
`);
	});

	it('resumes over 8 MiB of live data from the last complete event in each batch', async () => {
		await runBridgeFixture(String.raw`
frame = b'event: output\ndata: {"value":"' + b'x' * (36 * 1024) + b'"}\n\n'
records = [b'id: %d\n' % i + frame for i in range(1, 257)]
assert len(b''.join(records)) > 8 * 1024 * 1024
seen = []
cursor = "0"
while len(seen) < len(records):
    response = io.BytesIO(b''.join(records[int(cursor):]))
    batch = events(response, cursor=cursor)
    assert 0 < len(batch) < len(records)
    assert len(encode(batch)) < 2 * 1024 * 1024
    seen.extend(int(e["id"]) for e in batch)
    cursor = batch[-1]["id"]
assert seen == list(range(1, 257))
`);
	});

	it('keeps large snapshots atomic through ready and bounds both initial and reset snapshots', async () => {
		await runBridgeFixture(String.raw`
frame = b'event: output\ndata: {"value":"' + "é".encode() * (512 * 1024) + b'"}\n\n'
ready = b'id: end\nevent: ready\ndata: {}\n\n'
for prefix in (b"", b"event: reset\ndata: {}\n\n"):
    def read(body):
        return events(io.BytesIO(prefix + body + ready), snapshot=not prefix)
    batch = read(frame * 9)
    assert len(batch) == 10 + bool(prefix)
    assert batch[-1]["id"] == "end"
    assert len(encode(batch)) < 16 * 1024 * 1024
    for oversized in (frame * 12, b'event: cell\ndata: {}\n\n' * 10_000):
        try:
            read(oversized)
        except TooLarge as error:
            assert "Narrow kinds" in str(error)
        else:
            raise AssertionError("Accepted an oversized snapshot")
`);
	});

	it('delivers a valid prefix before rejecting a single oversized event', async () => {
		await runBridgeFixture(String.raw`
first = b'id: 1\nevent: cell\ndata: {}\n\n'
large = b'id: 2\nevent: output\n' + (b'data: ' + b'x' * (1024 * 1024) + b'\n') * 8 + b'\n'
assert events(io.BytesIO(first + large)) == [{"id": "1", "event": "cell", "data": {}}]
try:
    events(io.BytesIO(large), cursor="1")
except TooLarge as error:
    assert "8 MiB" in str(error)
else:
    raise AssertionError("Retried the same cursor")
`);
	});

	it.each(['snapshot', 'live'])('relays non-finite output in a %s batch', async (kind) => {
		const fixture = String.raw`
values = [float("nan"), float("inf"), float("-inf"), 1.5, None, "literal NaN"]
media = {"mimetype": "application/json", "data": {"values": values}}
frames = "event: output\ndata: " + json.dumps({"output": {"media": media}}) + "\n\n"
frames += 'event: cell\ndata: {"cell":{"id":"next"}}\n\n'
if sys.argv[1] == "snapshot":
    frames += "id: cursor\nevent: ready\ndata: {}\n\n"
else:
    frames = "id: 1\n" + frames.replace("event: cell", "id: 2\nevent: cell")
batch = events(io.BytesIO(frames.encode()), snapshot=sys.argv[1] == "snapshot")
print(json.dumps({"status": 200, "notebook": {"id": "local", "operations": []}, "events": batch}))
`;
		const { stdout } = await runBridgeFixture(fixture, kind);
		const sandbox = {
			writeFiles: vi.fn(),
			exec: vi.fn().mockResolvedValue({ success: true, stdout }),
		} as unknown as SandboxInstance;
		const { events } = await requestRuntimeHost(sandbox, {
			method: 'GET',
			path: '/events',
			notebookPath: '/workspace/notebook.py',
		});
		expect(events).toEqual([
			{
				event: 'output',
				...(kind === 'live' ? { id: '1' } : {}),
				data: {
					output: {
						media: {
							mimetype: 'application/json',
							data: {
								values: ['NaN', 'Infinity', '-Infinity', 1.5, null, 'literal NaN'],
							},
						},
					},
				},
			},
			{ event: 'cell', ...(kind === 'live' ? { id: '2' } : {}), data: { cell: { id: 'next' } } },
			...(kind === 'snapshot' ? [{ event: 'ready', id: 'cursor', data: {} }] : []),
		]);
	});

	it.each([
		{ auth: ['--no-token'], port: 2718, bridgeLauncher: undefined },
		{
			auth: ['--token-password-file', KERNEL_AUTH_TOKEN_FILE],
			port: 2718,
			bridgeLauncher: undefined,
		},
		{ auth: ['--no-token'], port: 43128, bridgeLauncher: '/host root/marimo-bridge.py' },
	])(
		'finds the matching notebook with $auth on port $port (bridge=$bridgeLauncher)',
		async ({ auth, port, bridgeLauncher }) => {
			const script = String.raw`
import json, shlex, sys, tempfile, types
from pathlib import Path
with tempfile.TemporaryDirectory() as directory:
    request = Path(directory) / "request.json"
    request.write_text(json.dumps({"method": "GET", "path": "/events", "notebookPath": "/workspace/notebook.py"}))
    source = shlex.split(sys.argv[1])[2].replace(
        json.dumps("/tmp/host-bridge-test-request.json"), json.dumps(str(request)))
    prefix, marker, body = source.partition("\ntry:\n    for args, runtime in discover_runtimes(")
    assert marker
    exec(prefix)
    options = json.loads(sys.argv[2])
    port = str(options["port"])
    entry = [options["bridgeLauncher"]] if options.get("bridgeLauncher") else ["-m", "marimo"]
    server_args = ["python", *entry, "edit", "--port", port, *options["auth"]]
    other_args = [arg if arg != port else "2719" for arg in server_args]
    unrelated = ["python", "-m", "unrelated", "--port", port, "--no-token"]
    commands = lambda timeout, launcher: iter([unrelated, other_args, server_args])
    calls = []
    def execute(command, **kwargs):
        config = json.loads(kwargs["input"])
        calls.append(config)
        assert request.exists()
        reply = {"error": "Notebook absent"} if config["port"] == 2719 else {
            "status": 200, "notebook": {"id": "local", "operations": []}, "events": []}
        return types.SimpleNamespace(returncode=0, stdout=json.dumps(reply))
    subprocess.run = execute
    exec(marker + body)
    assert len(calls) == (1 if "--no-token" in server_args else 2)
    assert calls[-1]["server_args"] == server_args
    assert calls[-1]["request"]["notebookPath"] == "/workspace/notebook.py"
    assert not request.exists()
`;
			const result = await run('python3', [
				'-c',
				script,
				hostBridgeCommand('/tmp/host-bridge-test-request.json', port, bridgeLauncher),
				JSON.stringify({ auth, port, bridgeLauncher }),
			]);
			expect(JSON.parse(result.stdout)).toMatchObject({ status: 200, notebook: { id: 'local' } });
		},
	);

	it.each([
		{ name: 'supervisor first', expected: 170 },
		{ name: 'server first', serverFirst: true, expected: 170 },
		{ name: 'separate state directories', otherSupervisorDir: true, expected: 170 },
		{ name: 'stale server start time', started: 2000, expected: null },
		{ name: 'record only in supervisor directory', otherServerDir: true, expected: null },
	])('checks the discovery record for identical command lines ($name)', async (scenario) => {
		const script = String.raw`
import tempfile
from datetime import timezone
options = json.loads(sys.argv[1])
args = ["python", "/tmp/marimo-bridge.py", "--quiet", "edit", "notebook.py", "--port", "2718"]
cfg = {"port": 2718, "base_url": "/prefix", "server_args": args}
with tempfile.TemporaryDirectory() as root:
    state = Path(root) / "hosts-v1"
    state.mkdir()
    record = state / "host.json"
    record.write_text(json.dumps({
        "version": 1, "url": "http://127.0.0.1:2718/prefix/api/marimo/v1", "token": "server",
        "process": {"pid": 170, "started_at": datetime.fromtimestamp(1000, timezone.utc).isoformat()},
    }))
    record.chmod(0o600)
    other = str(Path(root) / "other")
    def candidate(pid, directory):
        return types.SimpleNamespace(pid=pid, info={"cmdline": args},
                                     environ=lambda: {"XDG_STATE_HOME": directory})
    supervisor = candidate(157, other if options.get("otherSupervisorDir") else root)
    server = candidate(170, other if options.get("otherServerDir") else root)
    processes = [server, supervisor] if options.get("serverFirst") else [supervisor, server]
    psutil = types.ModuleType("psutil")
    psutil.Error = OSError
    psutil.process_iter = lambda attrs: processes
    psutil.Process = lambda pid: types.SimpleNamespace(
        create_time=lambda: options.get("started", 1000))
    sys.modules["psutil"] = psutil
    try:
        print(discover(cfg)["process"]["pid"])
    except RuntimeError as error:
        assert str(error) == "Host discovery unavailable"
        print("null")
`;
		const { stdout } = await runBridgeFixture(script, JSON.stringify(scenario));
		expect(JSON.parse(stdout)).toBe(scenario.expected);
	});

	it('uses the server state directory, selects the exact notebook, and keeps bearer requests on loopback', async () => {
		const script = String.raw`
import tempfile, threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
root = Path(tempfile.mkdtemp())
state = root / "hosts-v1"
state.mkdir()
psutil = types.ModuleType("psutil")
psutil.Process = lambda pid: types.SimpleNamespace(create_time=lambda: 1000)
psutil.Error = OSError
server_args = ["python", "-m", "marimo", "edit", "--port", "2718"]
psutil.process_iter = lambda attrs: [
    types.SimpleNamespace(pid=999, info={"cmdline": ["unrelated"]}),
    types.SimpleNamespace(pid=os.getpid(), info={"cmdline": server_args},
                          environ=lambda: {"XDG_STATE_HOME": str(root)}),
]
sys.modules["psutil"] = psutil
os.environ["XDG_STATE_HOME"] = str(root / "wrong-exec-state")
seen = []
redirected = []
redirect_path = None
class RedirectTarget(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        redirected.append(self.headers.get("Authorization"))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")
target = ThreadingHTTPServer(("127.0.0.1", 0), RedirectTarget)
threading.Thread(target=target.serve_forever, daemon=True).start()
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        seen.append((self.path, self.headers.get("Authorization")))
        if self.path.split("?")[0] == redirect_path:
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:" + str(target.server_port) + "/stolen")
            self.end_headers()
            self.wfile.write(b"{}")
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if self.path.endswith("/events?kinds=output"):
            self.wfile.write(b'event: output\ndata: {"value":"' + b"x" * EVENT_LIMIT)
            return
        if self.path.split("?")[0].endswith("/events") and "/notebooks/" not in self.path:
            records = [
                ("project", {"project": {"id": "p", "root": "/workspace"}}),
                ("notebook", {"notebook": {"id": "wrong", "project_id": "p", "path": "other.py", "operations": []}}),
                ("notebook", {"notebook": {"id": "right", "project_id": "p", "path": "notebook.py", "operations": ["notebook.edit"]}}),
            ]
        else:
            records = [("cell", {"cell": {"id": "c", "notebook_id": "right", "code": "x = 1"}})]
        for kind, value in records:
            self.wfile.write(("event: " + kind + "\ndata: " + json.dumps(value) + "\n\n").encode())
        self.wfile.write(b"id: c1\nevent: ready\ndata: {}\n\n")
    def do_POST(self):
        seen.append((self.path, self.headers.get("Authorization"), self.headers.get("Idempotency-Key"),
                     json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"document":{"notebook_id":"right"},"cells":{}}')
server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
record = state / "host.json"
record.write_text(json.dumps({"version": 1, "url": "http://127.0.0.1:" + str(server.server_port) + "/prefix/api/marimo/v1",
    "token": "private-token", "process": {"pid": os.getpid(), "started_at": datetime.fromtimestamp(1000, timezone.utc).isoformat()}}))
record.chmod(0o600)

cfg = {"port": server.server_port, "base_url": "/prefix", "server_args": server_args,
       "request": {"method": "GET", "path": "/events", "notebookPath": "/workspace/notebook.py"}}
result = run(cfg)
assert result["notebook"]["id"] == "right"
assert result["events"][0]["event"] == "cell"
assert result["events"][-1]["id"] == "c1"
cfg["request"]["path"] = "/events?kinds=output"
large = run(cfg)
assert large["status"] == large["body"]["status"] == 413
assert "Reduce" in large["body"]["detail"] and "events" not in large
cfg["request"] = {"method": "POST", "path": "/edits", "notebookPath": "/workspace/notebook.py",
                  "headers": {"Idempotency-Key": "retry"}, "body": {"changes": []}}
assert run(cfg)["status"] == 200
assert seen[0][0] == "/prefix/api/marimo/v1/events?kinds=project,notebook"
assert seen[-1] == ("/prefix/api/marimo/v1/notebooks/right/edits", "Bearer private-token", "retry", {"changes": []})
from unittest.mock import patch
cfg["request"]["redispatchBefore"] = 240_000
def delayed_catalog(*args, **kwargs):
    catalog = events_before_delay(*args, **kwargs)
    clock.return_value = 301_000_000_000
    return catalog
events_before_delay = events
with patch("time.time_ns", return_value=239_000_000_000) as clock, patch.dict(globals(), events=delayed_catalog):
    try:
        run(cfg)
        raise AssertionError("Sent a retry after catalog discovery crossed its deadline")
    except TimeoutError as error:
        assert "retry deadline" in str(error)
assert sum(len(request) == 4 for request in seen) == 1
del cfg["request"]["redispatchBefore"]
assert all(request[1] == "Bearer private-token" for request in seen)
assert "private-token" not in json.dumps(result)
assert os.environ["XDG_STATE_HOME"] == str(root)
saved_record = record.read_text()
public_record = json.loads(saved_record)
public_record["url"] = public_record["url"].replace("127.0.0.1", "203.0.113.1")
record.write_text(json.dumps(public_record))
request_count = len(seen)
try:
    run(cfg)
    raise AssertionError("public host URL was accepted")
except RuntimeError as error:
    assert str(error) == "Host discovery unavailable"
assert len(seen) == request_count
record.write_text(saved_record)
cfg["request"] = {"method": "GET", "path": "/events", "notebookPath": "/workspace/notebook.py"}
for redirect_path in ("/prefix/api/marimo/v1/events", "/prefix/api/marimo/v1/notebooks/right/events"):
    try:
        run(cfg)
        raise AssertionError("redirect was accepted")
    except HTTPError as error:
        assert error.code == 302
assert redirected == [], redirected
redirect_path = None
wrong_process = json.loads(saved_record)
wrong_process["process"]["pid"] += 1
record.write_text(json.dumps(wrong_process))
try:
    discover(cfg)
    raise AssertionError("another process's discovery record was accepted")
except RuntimeError:
    pass
record.write_text(saved_record)
record.chmod(0o644)
try:
    discover(cfg)
    raise AssertionError("public discovery record was accepted")
except RuntimeError:
    pass
server.shutdown()
target.shutdown()
`;
		await runBridgeFixture(script);
	});

	it.each(['writeFiles', 'exec'] as const)('sanitizes %s failures', async (operation) => {
		const sandbox = {
			writeFiles: vi.fn().mockResolvedValue(undefined),
			exec: vi.fn(),
		};
		sandbox[operation].mockRejectedValue(new Error('private runtime credentials'));
		const failure = requestRuntimeHost(sandbox as unknown as SandboxInstance, {
			method: 'GET',
			path: '/catalog',
			notebookPath: '/workspace/notebook.py',
		});
		await expect(failure).rejects.toBeInstanceOf(UnavailableError);
		await expect(failure).rejects.toThrow('The runtime host API is unavailable');
		if (operation === 'writeFiles') expect(sandbox.exec).not.toHaveBeenCalled();
	});

	it('preserves cancellation errors without starting sandbox work', async () => {
		const controller = new AbortController();
		const reason = new Error('request cancelled');
		controller.abort(reason);
		const sandbox = { writeFiles: vi.fn(), exec: vi.fn() };
		await expect(
			requestRuntimeHost(
				sandbox as unknown as SandboxInstance,
				{ method: 'GET', path: '/catalog', notebookPath: '/workspace/notebook.py' },
				controller.signal,
			),
		).rejects.toBe(reason);
		expect(sandbox.writeFiles).not.toHaveBeenCalled();
		expect(sandbox.exec).not.toHaveBeenCalled();
	});

	it('does not dispatch after cancellation during a pending request write', async () => {
		const controller = new AbortController();
		const reason = new Error('request cancelled');
		let finishWrite!: () => void;
		const writing = new Promise<void>((resolve) => {
			finishWrite = resolve;
		});
		let startedWrite!: () => void;
		const started = new Promise<void>((resolve) => {
			startedWrite = resolve;
		});
		const sandbox = {
			writeFiles: vi.fn(() => {
				startedWrite();
				return writing;
			}),
			exec: vi.fn(),
		};
		const pending = requestRuntimeHost(
			sandbox as unknown as SandboxInstance,
			{ method: 'POST', path: '/edits', notebookPath: '/workspace/notebook.py' },
			controller.signal,
		);
		await started;
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		finishWrite();
		await writing;
		expect(sandbox.exec).not.toHaveBeenCalled();
	});

	it('keeps large request bodies out of shell arguments and sanitizes failures', async () => {
		const writeFiles = vi.fn().mockResolvedValue(undefined);
		const exec = vi.fn().mockResolvedValue({
			success: true,
			stdout: JSON.stringify({
				status: 200,
				notebook: { id: 'local', operations: [] },
				body: {},
			}),
			stderr: '',
		});
		const sandbox = {
			writeFiles,
			exec,
			resolveProcessUrl: () => 'http://127.0.0.1:43128',
			resolveProcessPath: (path: string) => `/host root${path}`,
		} as unknown as SandboxInstance;
		const code = 'x'.repeat(256_000);
		await requestRuntimeHost(
			sandbox,
			{
				method: 'POST',
				path: '/edits',
				notebookPath: '/workspace/notebook.py',
				body: { code },
			},
			undefined,
			{ sandboxId: 'test-sandbox', launcher: 'marimo-bridge.py' },
		);
		expect(writeFiles.mock.calls[0][0][0].content).toContain(code);
		expect(exec.mock.calls[0][0]).toBe(
			hostBridgeCommand(
				`/host root${writeFiles.mock.calls[0][0][0].path}`,
				43128,
				'/host root/tmp/marimohub-bridge/test-sandbox/marimo-bridge.py',
			),
		);
		expect(exec.mock.calls[0][0]).not.toContain(code);
		expect(exec.mock.calls[0][0]).toContain('unlink');
		exec.mockResolvedValue({ success: true, stdout: 'private-token', stderr: '' });
		await expect(
			requestRuntimeHost(sandbox, {
				method: 'GET',
				path: '/catalog',
				notebookPath: '/workspace/notebook.py',
			}),
		).rejects.toThrow('The runtime host API is unavailable');
	});
});
