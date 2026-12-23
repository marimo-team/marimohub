import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { runnerFixture } from './liveRunner.fixture';

async function runFixture(script: string, ...args: string[]) {
	const program = `${runnerFixture}
import io
follower = Follower({"url":"http://host","token":"private"}, "nb")
${script}`;
	const { stdout, stderr } = await promisify(execFile)('python3', ['-c', program, ...args], {
		timeout: 3000,
	});
	expect(stderr).toBe('');
	expect(stdout).not.toContain('private');
	return stdout.trim();
}

const captureScript = String.raw`
RECONNECTS = 2
SNAPSHOT_SECONDS = 0.25
kind, streams, FRAME_BYTES, room = json.loads(sys.argv[1])
if room is not None:
    CAPTURE_BYTES = SUMMARY_BYTES + room
requests = []

def call(url, token, headers, timeout):
    requests.append(headers.get("Last-Event-ID"))
    stream = streams.pop(0)
    if stream is None:
        time.sleep(10)
    if stream == "bad-utf8":
        return io.BytesIO(b"event: cell\ndata: {\"code\":\"\xff\"}\n\nevent: ready\ndata: {}\n\n")
    if stream == "timeout":
        raise TimeoutError("private")
    if stream == "legacy":
        assert url.endswith(",analysis")
        raise HTTPError(url, 400, "private", {}, io.BytesIO())
    return io.BytesIO(stream.encode())

with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / "capture"
    follower.run_id = "host-run"
    with Capture(follower, path, kind) as capture:
        capture.worker.join(0.5)
        follower.outcome = "succeeded"
    print(json.dumps(requests))
    print(path.read_text(), end="")
`;

async function capture(
	kind: 'events' | 'snapshot',
	streams: (string | null)[],
	limit = 1024,
	room?: number,
) {
	const stdout = await runFixture(captureScript, JSON.stringify([kind, streams, limit, room]));
	const lines = stdout.split('\n').map((line) => JSON.parse(line));
	const requests = lines.shift();
	const summary = lines.pop();
	return { requests, summary, events: lines };
}

const ready = 'id: 1\nevent: ready\ndata: {}\n\n';
const output =
	'id: 2\nevent: output\ndata: {"request_id":"corr",\r\ndata: "values":["こんにちは",NaN,Infinity,-Infinity]}\r\n\r\n';
const done =
	'id: 3\nevent: run\ndata: {"run":{"id":"host-run","state":{"status":"completed"}}}\n\n';

it('keeps repeated frames, replay, reset and removals in observation order', async () => {
	const reset = 'event: reset\ndata: {}\n\n';
	const removal = 'event: output.removed\ndata: {"id":"o"}\n\n';
	const { requests, events, summary } = await capture('events', [
		`${ready}${output}${output}`,
		`${output}${ready}${reset}${ready}${removal}${done}`,
	]);
	expect(requests).toEqual([null, '2']);
	expect(summary).toMatchObject({
		status: 'incomplete',
		reason: 'reset',
		connections: 2,
		count: 9,
	});
	expect(events.map((e) => [e.seq, e.connection, e.phase, e.event, e.id])).toEqual([
		[1, 1, 'snapshot', 'ready', '1'],
		[2, 1, 'live', 'output', '2'],
		[3, 1, 'live', 'output', '2'],
		[4, 2, 'replay', 'output', '2'],
		[5, 2, 'replay', 'ready', '1'],
		[6, 2, 'snapshot', 'reset', null],
		[7, 2, 'snapshot', 'ready', '1'],
		[8, 2, 'live', 'output.removed', null],
		[9, 2, 'live', 'run', '3'],
	]);
	for (const event of events.slice(1, 4)) {
		expect(event.observed_at_ms).toBeGreaterThan(0);
		expect(event.data).toBe(
			'{"request_id":"corr",\n"values":["こんにちは",NaN,Infinity,-Infinity]}',
		);
	}
});

it('only saves allowed frames through ready, retaining data verbatim', async () => {
	const excluded = ['console', 'variable', 'attachment', 'command', 'custom', 'input']
		.map((name) => `event: ${name}\ndata: private\n\n`)
		.join('');
	const { events, summary } = await capture('snapshot', [excluded + output + ready + done]);
	expect(events.map((e) => e.event)).toEqual(['output', 'ready']);
	expect(events[0].data).toContain('NaN,Infinity,-Infinity');
	expect(summary.status).toBe('complete');
});

it('does not promote a partial ready frame at EOF', async () => {
	const { events, summary } = await capture('snapshot', [output + ready.trimEnd()]);
	expect(events).toHaveLength(1);
	expect(summary).toMatchObject({ status: 'incomplete', reason: 'disconnected' });
});

it('bounds a stalled peer even when the socket never returns', async () => {
	const { summary } = await capture('snapshot', [null]);
	expect(summary).toMatchObject({ status: 'incomplete', reason: 'timeout', count: 0 });
});

it.each(['snapshot', 'events'] as const)(
	'stops before a huge unterminated %s line',
	async (kind) => {
		const { events, summary } = await capture(kind, [`event: output\ndata: ${'x'.repeat(4096)}`]);
		expect(events).toEqual([]);
		expect(summary).toMatchObject({ status: 'truncated', reason: 'frame_limit' });
	},
);

it.each([
	['missing data', 'event: ready\n\n'],
	['invalid ready JSON', 'event: ready\ndata: {\n\n'],
	['invalid UTF-8', 'bad-utf8'],
])('rejects a corrupt snapshot (%s)', async (_name, stream) => {
	const { summary } = await capture('snapshot', [stream]);
	expect(summary).toMatchObject({ status: 'incomplete', reason: 'stream_error' });
});

it('distinguishes a socket timeout from EOF', async () => {
	const { summary } = await capture('snapshot', ['timeout']);
	expect(summary).toMatchObject({ status: 'incomplete', reason: 'timeout' });
});

it('retries without analysis on a host that rejects that kind', async () => {
	const { summary, requests } = await capture('snapshot', ['legacy', ready]);
	expect(summary).toMatchObject({ status: 'complete', connections: 1 });
	expect(requests).toEqual([null, null]);
});

it('requires a host run even when the follower finishes successfully', async () => {
	const result = await runFixture(`
follower.outcome = "succeeded"
capture = Capture(follower, None, "events")
capture.ready = True
print(json.dumps(capture.result()))`);
	expect(JSON.parse(result)).toEqual(['incomplete', 'no_run']);
});

it('does not count a restored terminal state as live execution', async () => {
	const { summary } = await capture('events', [done + ready, null]);
	expect(summary.status).toBe('incomplete');
});

it.each(['events', 'snapshot'] as const)(
	'counts encoded bytes and retains only whole %s records',
	async (kind) => {
		const first = await capture('snapshot', [output + ready]);
		const size = Buffer.byteLength(`${JSON.stringify(first.events[0])}\n`);
		const exact = await capture(kind, [output + ready], 1024, size);
		expect(exact.events).toHaveLength(1);
		expect(exact.events[0].data).toBe(first.events[0].data);
		expect(exact.summary).toMatchObject({ status: 'truncated', reason: 'byte_limit', count: 1 });
		const short = await capture(kind, [output + ready], 1024, size - 1);
		expect(short.events).toHaveLength(0);
		expect(short.summary).toMatchObject({ status: 'truncated', reason: 'byte_limit', count: 0 });
	},
);

const followScript = String.raw`
time.sleep = lambda _: None
mode = sys.argv[1]
posts = requests = 0

def call(url, token, method="GET", body=None, headers=None, timeout=None):
    global posts, requests
    if method == "PUT":
        return io.BytesIO(b'{"state":{"status":"ready"}}')
    if method == "POST":
        posts += 1
        assert posts == 1
        if mode == "missing-id":
            return io.BytesIO(b'{"id":null,"state":{"status":"running"}}')
        if mode == "eof":
            raise EOFError()
        if mode == "invalid-json":
            return io.BytesIO(b'{')
        if mode == "lost":
            raise OSError("private")
        return io.BytesIO(b'{"id":"r","state":{"status":"running"}}')

    requests += 1
    assert requests <= RECONNECTS + (3 if mode == "progress" else 1)
    if requests == 1:
        return io.BytesIO(b'event: cell\ndata: {"cell":{"id":"c","etag":"e"}}\n\n'
                          b'id: 1\nevent: ready\ndata: {}\n\n')
    if mode == "progress":
        if requests == RECONNECTS + 1:
            return io.BytesIO(b'event: execution\ndata: {"execution":{"run_id":"r","id":"x","state":{"status":"running"}}}\n\n')
        if requests <= RECONNECTS + 2:
            return io.BytesIO(b'id: 1\nevent: ready\ndata: {}\n\n')
    if mode == "advancing-eof":
        assert headers["Last-Event-ID"] == str(requests - 1)
        return io.BytesIO(f'id: {requests}\nevent: ready\ndata: {{}}\n\n'.encode())
    assert headers["Last-Event-ID"] == "1"
    if mode == "repeated-eof":
        return io.BytesIO(b'id: 1\nevent: ready\ndata: {}\n\n')
    return io.BytesIO(b'event: runtime\ndata: {"runtime":{"state":{"status":"ready"}}}\n\n'
                      b'event: run\ndata: {"run":{"id":"r","state":{"status":"completed","outcome":{"kind":"succeeded"}}}}\n\n')

try:
    print(follower.follow())
except RunnerError as error:
    print(error)
assert posts == 1
if mode in ("repeated-eof","advancing-eof"):
    assert requests == RECONNECTS + 1
elif mode not in ("resume", "progress"):
    assert requests == 1`;

it.each(['lost', 'missing-id', 'eof', 'invalid-json'])(
	'does not resubmit after an ambiguous acknowledgement (%s)',
	async (mode) => {
		expect(await runFixture(followScript, mode)).toMatch(
			/Could not confirm|did not return a run ID/,
		);
	},
);

it.each(['repeated-eof', 'advancing-eof'])(
	'bounds repeated EOF for ready-only streams (%s)',
	async (mode) => {
		expect(await runFixture(followScript, mode)).toContain(
			'Lost the marimo event stream (EOFError)',
		);
	},
);

it('resumes an acknowledged run after EOF without executing it again', async () => {
	expect(await runFixture(followScript, 'resume')).toBe('succeeded');
});

it('resets the reconnect budget when a matching execution advances', async () => {
	expect(await runFixture(followScript, 'progress')).toBe('succeeded');
});
