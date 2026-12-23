import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxInstance } from '../../ports/sandbox';
import { makeFakeSandbox } from '../../testing';
import { shellQuote } from '../runtime/shell';
import { jobShellCommand, JOB_OUTPUT_FILE, parseExitCode } from './JobRunner';
import { paths } from '../../paths';
import { CURRENT_JOB_RUN_VERSION, JOB_CAPTURE_KINDS } from '../../schema';
import type { JobRun } from '../../schema';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { reconstruct } from '../../testing/readJobCapture';
import type { CaptureKind } from './jobCapture';
import { JobRunService } from './JobRunService';
import { JOB_CAPTURE_FILES, MAX_JOB_CAPTURE_BYTES } from './liveCapture';
import { identity, liveRunner, runnerFixture } from './liveRunner.fixture';
import { readRunEvents, readRunFollowShell } from './runFollow';
import type { LiveJobRun, RunFollowEvent } from './runFollow';

// An interpreter whose marimo serves the host protocol, as a live-run sandbox image must
// provide. It is not MARIMO_INTEGRATION_PYTHON: that suite accepts older marimo releases.
const python = process.env.MARIMO_HOST_INTEGRATION_PYTHON;
// Optional: an interpreter whose marimo predates the host protocol, for the fallback path.
const legacyPython = process.env.MARIMO_LEGACY_INTEGRATION_PYTHON;

function runnerWith(setup: string) {
	return `${runnerFixture}\n${setup}\nsys.exit(main())`;
}

const cell = (body: string, signature = '_()') =>
	`@app.cell\ndef ${signature}:\n${body
		.split('\n')
		.map((line) => `    ${line}`)
		.join('\n')}\n    return\n`;
const notebook = (...cells: string[]) =>
	`import marimo\n\napp = marimo.App()\n\n\n${cells.join('\n\n')}\n\nif __name__ == "__main__":\n    app.run()\n`;

const NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    import marimo as mo

    print("value:", mo.cli_args().get("value"), flush=True)
    mo.md(f"rendered {mo.cli_args().get('value')}")
    return (mo,)


@app.cell
def _(mo):
    if mo.cli_args().get("fail"):
        raise RuntimeError("boom")
    return


@app.cell
def _(mo):
    mo.md("independent")
    return


if __name__ == "__main__":
    app.run()
`;

const RECORDED = notebook(
	`@app.cell
def seed():
    import marimo as mo
    import time
    value = 21
    mo.md("initial result")
    return mo, time, value
`,
	cell(
		`mo.output.replace(mo.md("intermediate"))
time.sleep(0.2)
mo.output.clear()
mo.md(f"final result {value * 2}")`,
		'update(mo, time, value)',
	),
	cell('raise RuntimeError(f"synthetic failure {value}")', 'failure(value)'),
);

const SLOW = `import marimo

app = marimo.App()


@app.cell
def _():
    import time

    import marimo as mo

    print("started", flush=True)
    time.sleep(6)
    mo.md("slow cell done")
    return


if __name__ == "__main__":
    app.run()
`;

const EMPTY = `import marimo

app = marimo.App()

if __name__ == "__main__":
    app.run()
`;

describe.skipIf(!python)('live job runner against real marimo', { timeout: 120_000 }, () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'marimohub-live-runner-'));
		await mkdir(join(root, '__marimo__'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	interface RunOptions {
		file?: string;
		interpreter?: string;
		runner?: string;
		/** Called once the runner process exists. */
		started?: (child: ReturnType<typeof spawn>) => void;
	}

	async function run(source: string, parameters: string[] = [], options: RunOptions = {}) {
		const file = options.file ?? 'notebook.py';
		await mkdir(join(root, file, '..'), { recursive: true });
		await writeFile(join(root, file), source);
		const output = JOB_OUTPUT_FILE;
		const args = ['-c', options.runner ?? liveRunner, file, '-o', output, ...parameters];
		const started = Date.now();
		const result = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
			stdout: string;
			stderr: string;
		}>((resolve) => {
			// A legacy interpreter must not pick up the primary one's marimo from PYTHONPATH.
			const env =
				options.interpreter === undefined ? process.env : { ...process.env, PYTHONPATH: undefined };
			const child = spawn(options.interpreter ?? python!, args, { cwd: root, env });
			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
			child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
			const guard = setTimeout(() => child.kill('SIGKILL'), 100_000);
			child.on('close', (code, signal) => {
				clearTimeout(guard);
				resolve({ code, signal, stdout, stderr });
			});
			options.started?.(child);
		});
		const seconds = (Date.now() - started) / 1000;
		const html = await readFile(join(root, output), 'utf8').catch(() => null);
		return {
			...result,
			html,
			seconds,
			files: await readdir(join(root, '__marimo__')),
		};
	}

	async function capture(kind: CaptureKind, status: string | string[] = 'complete') {
		const path = join(root, '__marimo__', JOB_CAPTURE_FILES[kind]);
		const info = await stat(path);
		expect(info.mode & 0o777).toBe(0o600);
		expect(info.size).toBeLessThanOrEqual(MAX_JOB_CAPTURE_BYTES);
		const text = await readFile(path, 'utf8');
		const lines = text.trimEnd().split('\n');
		const summary = JSON.parse(lines.pop()!);
		expect(
			[status].flat(),
			`${kind} stopped after ${summary.count} events (${summary.reason})`,
		).toContain(summary.status);
		expect(summary).toMatchObject({
			...identity,
			format: 'marimohub.job-events.v1',
			type: 'summary',
			kind,
			count: lines.length,
		});
		const events = lines.map((line, index) => {
			const item = JSON.parse(line) as { event: string; data: string; seq: number };
			expect(item.seq).toBe(index + 1);
			expect(item.event).not.toBe('console');
			return item;
		});
		if (kind === 'events' && summary.status !== 'complete')
			expect(reconstruct(text).completeHistory).toBe(false);
		return { summary, events, size: info.size };
	}

	const exec = (command: string, args: string[]) =>
		new Promise<{ success: true; stdout: string; stderr: string }>((resolve) => {
			execFile(command, args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (_e, stdout, stderr) =>
				resolve({ success: true, stdout, stderr }),
			);
		});
	const sandbox = {
		exec: (command: string) => exec('sh', ['-c', command]),
		readFile: async (path: string) =>
			readFile(path, 'utf8').then(
				(content) => ({ success: true as const, content }),
				() => ({ success: false as const, content: '' as const, error: { code: 'NOT_FOUND' } }),
			),
	} as unknown as SandboxInstance;
	const live = () => ({ live: { workdir: root } }) as LiveJobRun;

	/** Read the run's stream as a follower would, until its host is gone. */
	async function follow(batches: (events: RunFollowEvent[]) => void = () => {}) {
		const events: RunFollowEvent[] = [];
		let cursor: string | undefined;
		for (let attempt = 0; attempt < 400; attempt++) {
			const batch = await readRunEvents(sandbox, live(), cursor);
			if ('gone' in batch) {
				if (events.length > 0) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
				continue;
			}
			batches(batch.events);
			events.push(...batch.events);
			cursor = batch.events.findLast((event) => event.id)?.id ?? cursor;
		}
		return { events, cursor };
	}

	const hostDescriptor = async () =>
		JSON.parse(await readFile(join(root, '__marimo__/.job_host.json'), 'utf8')) as {
			url: string;
		};
	const listening = (port: number) =>
		new Promise<boolean>((resolve) => {
			const socket = connect(port, '127.0.0.1');
			socket.once('connect', () => {
				socket.destroy();
				resolve(true);
			});
			socket.once('error', () => resolve(false));
		});

	it.each(['export', 'live'])(
		'passes each job parameter as one argument through the %s runner',
		async (mode) => {
			const received = join(root, 'received.json');
			const source = notebook(
				cell(`import json
from pathlib import Path
import marimo as mo
Path(${JSON.stringify(received)}).write_text(json.dumps(mo.cli_args().to_dict()))`),
			);
			await writeFile(join(root, 'notebook.py'), source);
			const runner = mode === 'live' ? `-c ${shellQuote(liveRunner)}` : '-m marimo export html';
			const start = `${shellQuote(python!)} ${runner} notebook.py -o ${JOB_OUTPUT_FILE}`;
			const text = {
				note: '--extra=1',
				expression: 'a=b=c',
				empty: '',
				raw: "  O'Brien $HOME; $(echo changed)  ",
				separator: '--',
				lines: 'one\n--extra=two',
			};
			const command = await jobShellCommand(makeFakeSandbox().instance, root, start, {
				timeout_seconds: 60,
				live: mode === 'live' ? { workdir: root } : undefined,
				parameters: {
					...text,
					count: '-2',
					code: '001',
					publish: 'false',
					ratio: '-1.25',
				},
			});
			const { stdout, stderr } = await exec('sh', ['-c', command]);
			expect(parseExitCode(stdout), stderr).toBe(0);
			expect(stderr).not.toContain('exporting without a live view');
			expect(JSON.parse(await readFile(received, 'utf8'))).toEqual({
				...text,
				count: -2,
				code: 1,
				publish: false,
				ratio: -1.25,
			});
		},
	);

	it('reconstructs a failed attempt from private bucket objects after host teardown', async () => {
		// Check real credentials in memory without writing them to a fixture or test output.
		const runner = runnerWith(String.raw`
tokens = set()
request, publish = call, Capture.publish

def remember(url, token, *args, **kwargs):
    tokens.add(token.encode())
    return request(url, token, *args, **kwargs)

def checked_publish(self, lines, summary):
    if not tokens or any(token in line for token in tokens for line in [*lines, summary]):
        return
    publish(self, lines, summary)

call, Capture.publish = remember, checked_publish`);
		const result = await run(RECORDED, [], { runner });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain('synthetic failure 21');
		expect(result.files).not.toContain('.job_host.json');

		const bucket = new MemoryBucket();
		const runs = new JobRunService(bucket);
		const attempt: JobRun = {
			...identity,
			schema_version: CURRENT_JOB_RUN_VERSION,
			trigger: 'manual',
			status: 'running',
			live: { workdir: root },
			timeout_seconds: 120,
			queued_at: new Date().toISOString(),
		};
		const files = paths
			.project(attempt.project_id)
			.notebook(attempt.notebook_id)
			.job(attempt.job_id)
			.run(attempt.run_id);
		await bucket.put(files.record, JSON.stringify(attempt));
		const descriptors: JobRun['capture'] = {};
		for (const kind of JOB_CAPTURE_KINDS) {
			const bytes = await readFile(join(root, '__marimo__', JOB_CAPTURE_FILES[kind]));
			descriptors[kind] = await runs.putCapture(attempt, kind, bytes);
			expect(descriptors[kind]).toMatchObject({ status: 'complete', bytes: bytes.length });
		}
		const { run: terminal } = await runs.transition(attempt, 'fail', () => ({
			capture: descriptors,
		}));
		expect(terminal.capture).toEqual(descriptors);
		await rm(root, { recursive: true });
		async function retained(kind: CaptureKind) {
			const text = await (await bucket.get(files[kind]))!.text();
			expect(
				/authorization|bearer|marimo-attachment|idempotency-key|marimo-session-id|last-event-id/i.test(
					text,
				),
			).toBe(false);
			return text;
		}
		const trace = await retained('events');
		const final = await retained('snapshot');
		const history = reconstruct(trace);
		const snapshot = reconstruct(final);
		expect(history.completeHistory).toBe(true);
		expect(snapshot.completeHistory).toBe(false);
		expect(history.order).toHaveLength(3);
		expect(history.order).toEqual(snapshot.order);
		expect([...history.failedCells]).toEqual([history.order[2]]);
		expect(history.failedCells).toEqual(snapshot.failedCells);
		expect(history.outputs).toEqual(snapshot.outputs);
		expect(history.outputs.size).toBe(2);
		const values = [...history.outputs.values()].join('');
		expect(values).toContain('initial result');
		expect(values).toContain('final result 42');
		expect(values).not.toContain('intermediate');
		expect(
			trace
				.split('\n')
				.some((line) => line.includes('"event":"output"') && line.includes('intermediate')),
		).toBe(true);
	});

	it.runIf(process.env.MARIMO_CAPTURE_BENCH === '1')(
		'measures live recording overhead',
		{ timeout: 300_000 },
		async () => {
			const off = runnerWith(
				'from contextlib import nullcontext\nCapture = lambda *_: nullcontext()',
			);
			const timings: Record<'on' | 'off' | CaptureKind, number[]> = {
				off: [],
				on: [],
				events: [],
				snapshot: [],
			};
			for (let pair = -1; pair < 10; pair++) {
				for (const enabled of [pair % 2 === 0, pair % 2 !== 0]) {
					const result = await run(RECORDED, [], { runner: enabled ? liveRunner : off });
					expect(result.code).toBe(1);
					expect(result.stderr).toContain('synthetic failure 21');
					expect(result.html?.includes('final result 42')).toBe(true);
					if (pair >= 0) timings[enabled ? 'on' : 'off'].push(result.seconds);
					for (const kind of JOB_CAPTURE_KINDS) {
						if (!enabled) {
							expect(result.files).not.toContain(JOB_CAPTURE_FILES[kind]);
							continue;
						}
						const { size } = await capture(kind);
						if (pair >= 0) timings[kind].push(size);
					}
				}
			}
			console.log(JSON.stringify(timings));
		},
	);

	it('runs every cell once, forwards parameters, and writes the export', async () => {
		const result = await run(NOTEBOOK, ['--', '--value', '42']);

		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
		expect(result.stdout).toBe('value: 42\n');
		expect(result.html).toContain('rendered 42');
		expect(result.html).toContain('independent');
		const snapshot = await capture('snapshot');
		const trace = await capture('events');
		expect(snapshot.events.at(-1)?.event).toBe('ready');
		expect(snapshot.events.map((item) => item.event)).toEqual(
			expect.arrayContaining(['cell', 'analysis', 'execution', 'output']),
		);
		expect(snapshot.summary.host_run_id).toEqual(expect.any(String));
		expect(snapshot.summary.host_run_id).not.toBe(identity.run_id);
		expect(trace.summary.host_run_id).toBe(snapshot.summary.host_run_id);
		expect(trace.events.at(-1)?.data).toContain(snapshot.summary.host_run_id);
		// The follower descriptor carries the host token and must not outlive the server.
		expect(result.files).not.toContain('.job_host.json');
	});

	it('exits 1 for a failed cell, keeps independent cells, and still writes the export', async () => {
		const result = await run(NOTEBOOK, ['--', '--value', '7', '--fail', 'yes']);

		expect(result.code).toBe(1);
		expect(result.stdout).toBe('value: 7\n');
		expect(result.stderr).toContain('RuntimeError: boom');
		for (const kind of ['events', 'snapshot'] as const) {
			const { events } = await capture(kind);
			expect(events.some((e) => e.event === 'execution' && e.data.includes('boom'))).toBe(true);
		}
		expect(result.html).toContain('independent');
	});

	it('retains intermediate outputs without a viewer and leaves final state in the snapshot', async () => {
		const result = await run(
			notebook(
				cell(`import marimo as mo
import time
mo.output.replace(mo.md("intermediate"))
time.sleep(0.2)
mo.output.clear()
time.sleep(0.2)
mo.md("final state")`),
			),
		);
		expect(result.code).toBe(0);
		const outputs = async (kind: CaptureKind) =>
			(await capture(kind)).events.filter((e) => e.event === 'output').map((e) => e.data);
		const trace = await outputs('events');
		const snapshot = await outputs('snapshot');
		expect(trace.join('')).toContain('intermediate');
		expect(snapshot.join('')).not.toContain('intermediate');
		expect(snapshot.join('')).toContain('final state');
		expect(trace.at(-1)).toContain('final state');
	});

	it('keeps a full snapshot after transient outputs exhaust the recording budget', async () => {
		const result = await run(
			notebook(
				cell(`import marimo as mo
import time
for letter in "abcd":
    mo.output.replace(mo.plain_text(letter * 5_000_000))
    time.sleep(0.3)
mo.md("small final output")`),
			),
		);
		expect(result.code).toBe(0);
		expect(result.html).toContain('small final output');
		expect((await capture('events', 'truncated')).summary.reason).toBe('byte_limit');
		const snapshot = await capture('snapshot');
		expect(
			snapshot.events.some((e) => e.event === 'output' && e.data.includes('small final output')),
		).toBe(true);
	});

	it('records a missing file error without losing the export', async () => {
		const result = await run(notebook(cell('open("missing.csv")')));
		expect(result.code).toBe(1);
		expect(result.html).toContain('<html');
		expect(
			(await capture('snapshot')).events.some(
				(e) => e.event === 'execution' && e.data.includes('FileNotFoundError'),
			),
		).toBe(true);
	});

	async function expectSuccessfulExport(runner: string) {
		const result = await run(NOTEBOOK, ['--', '--value', '5'], { runner });
		expect(result.code).toBe(0);
		expect(result.stdout).toBe('value: 5\n');
		expect(result.stderr).toBe('');
		expect(result.html).toContain('rendered 5');
	}

	it('keeps the trace and HTML when the final connection closes before ready', async () => {
		const runner = runnerWith(String.raw`
original = Capture.consume

def interrupt(self, response):
    if self.kind == "snapshot":
        for line in bounded_lines(response):
            if line in (b"\n", b"\r\n"):
                response.close()
                raise EOFError()
    return original(self, response)

Capture.consume = interrupt`);
		await expectSuccessfulExport(runner);
		expect((await capture('snapshot', 'incomplete')).summary.reason).toBe('disconnected');
		await capture('events');
	});

	it('preserves a failed run and trace when the snapshot cannot be published', async () => {
		await mkdir(join(root, '__marimo__', JOB_CAPTURE_FILES.snapshot));
		const result = await run(NOTEBOOK, ['--', '--value', '7', '--fail', 'yes']);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe('value: 7\n');
		expect(result.stderr).toContain('RuntimeError: boom');
		expect(result.stderr).not.toContain('.job_snapshot');
		expect(result.html).toContain('independent');
		expect(result.files.some((name) => name.startsWith('tmp'))).toBe(false);
		await capture('events');
	});

	it.each(['events', 'snapshot'] as const)('exports once when %s never connects', async (kind) => {
		const runner = runnerWith(String.raw`
original = Capture.stream

def stall(self):
    if self.kind == "${kind}":
        threading.Event().wait()
    return original(self)

Capture.stream = stall`);
		await expectSuccessfulExport(runner);
		expect((await capture(kind, 'incomplete')).summary).toMatchObject({
			reason: 'timeout',
			count: 0,
			connections: 0,
		});
		await capture(kind === 'events' ? 'snapshot' : 'events');
	});

	it('ignores results saved by an earlier session of the notebook', async () => {
		await run(NOTEBOOK, ['--', '--value', '1']);

		const result = await run(NOTEBOOK, ['--', '--value', '2']);

		expect(result.stdout).toBe('value: 2\n');
		expect(result.html).toContain('rendered 2');
		expect(result.html).not.toContain('rendered 1');
	});

	it('loads the export from the configured asset origin, with stylesheets marked as marimo’s own', async () => {
		const result = await run(NOTEBOOK, [
			'--asset-url',
			'https://assets.example/marimo/{version}',
			'--',
			'--value',
			'3',
		]);

		expect(result.code).toBe(0);
		expect(result.html).toMatch(
			/<link rel="stylesheet" title="marimo" crossorigin href="https:\/\/assets\.example\/marimo\/\d[^/]*\/assets\//,
		);
		expect(result.html).not.toContain('cdn.jsdelivr.net');
	});

	it('exports a notebook without cells', async () => {
		const result = await run(EMPTY);

		expect(result.code).toBe(0);
		expect(result.html).toContain('<html');
		const { summary } = await capture('events', ['complete', 'incomplete']);
		expect(summary.status).toBe(summary.host_run_id ? 'complete' : 'incomplete');
		await capture('snapshot');
	});

	it('lets a follower read the run while it executes, and nothing after it ends', async () => {
		const target = { url: 'https://hub.example/api/run-follow/v1', token: 'mhub_follow_x.y' };

		expect(await readRunEvents(sandbox, live(), undefined)).toEqual({ gone: true });
		expect(await readRunFollowShell(sandbox, live(), target)).toBeUndefined();

		const finished = run(SLOW);
		let shell: string | undefined;
		const pending: Promise<void>[] = [];
		const { events, cursor } = await follow(() => {
			if (shell === undefined && pending.length === 0) {
				pending.push(
					readRunFollowShell(sandbox, live(), target).then((html) => {
						shell = html;
					}),
				);
			}
		});
		await Promise.all(pending);
		const result = await finished;

		expect(result.code).toBe(0);
		expect(shell).toContain('"url": "https://hub.example/api/run-follow/v1"');
		expect(shell).toContain('"authToken": "mhub_follow_x.y"');
		expect(shell).not.toContain('marimohub-follow');
		const names = events.map((event) => event.event);
		expect(names.slice(0, names.indexOf('ready'))).toEqual(
			expect.arrayContaining(['notebook', 'cell', 'document']),
		);
		// The host exits as soon as the run is exported, so the last batch can precede completion.
		expect(names).toContain('run');
		expect(names).toContain('execution');
		// A follower renders outputs only, so the client never asks for these.
		expect(names).not.toContain('console');
		expect(names).not.toContain('variable');
		expect(await readRunEvents(sandbox, live(), cursor)).toEqual({ gone: true });
		expect(result.files).not.toContain('.job_follow.html');
	});

	it('keeps a run with several multi-megabyte outputs followable and exports them in full', async () => {
		const big = notebook(
			'@app.cell\ndef _():\n    import time\n    import marimo as mo\n    return mo, time\n',
			...['a', 'b', 'c', 'd'].map((letter) =>
				cell(`time.sleep(1)\nmo.plain_text("${letter}" * 5_000_000)`, '_(mo, time)'),
			),
			cell('time.sleep(6)\nmo.md("after the large outputs")', '_(mo, time)'),
		);
		const finished = run(big);
		const sizes: number[] = [];

		const { events } = await follow((batch) =>
			sizes.push(batch.reduce((total, event) => total + event.data.length, 0)),
		);
		const result = await finished;

		expect(result.code).toBe(0);
		expect(Math.max(...sizes)).toBeLessThan(1024 * 1024);
		const outputs = events.filter((event) => event.event === 'output');
		expect(
			outputs.filter((event) => event.data.includes('too large to follow live')).length,
		).toBeGreaterThanOrEqual(1);
		expect(outputs.every((event) => event.data.length < 100_000)).toBe(true);
		expect(result.html!.length).toBeGreaterThan(15_000_000);
		const trace = await capture('events', 'truncated');
		expect(trace.summary.reason).toBe('byte_limit');
		expect(trace.events.some((e) => e.event === 'output' && e.data.length > 4_000_000)).toBe(true);

		const snapshot = await capture('snapshot', ['truncated', 'incomplete']);
		expect(snapshot.events.some((e) => e.event === 'ready')).toBe(false);
		if (snapshot.summary.status === 'truncated') {
			expect(snapshot.summary.reason).toBe('byte_limit');
		} else {
			expect(['disconnected', 'timeout']).toContain(snapshot.summary.reason);
		}
	});

	it('fails within seconds when the kernel exits, where the export would hang', async () => {
		const result = await run(notebook(cell('import os\nprint("before", flush=True)\nos._exit(7)')));

		expect(result.code).toBe(2);
		expect(result.seconds).toBeLessThan(40);
		expect(result.stdout).toBe('before\n');
		expect(result.stderr).toContain('The kernel exited with error code 7');
		if (result.files.includes(JOB_CAPTURE_FILES.snapshot)) {
			expect((await capture('snapshot')).events.at(-1)?.event).toBe('ready');
			await capture('events');
		} else {
			await capture('events', 'incomplete');
		}
		expect(result.html).toBeNull();
	});

	it('fails a cell that reads standard input instead of waiting for it', async () => {
		const result = await run(notebook(cell('name = input("name? ")')));

		expect(result.code).toBe(1);
		expect(result.seconds).toBeLessThan(40);
		expect(result.stderr).toContain('EOFError');
		expect(result.html).toContain('<html');
	});

	it.each([
		['a cell exits the interpreter', cell('import sys\nsys.exit(3)'), 'SystemExit: 3'],
		['a cell has a syntax error', cell('x = (1 +'), 'SyntaxError'],
	])('exits 1 and still runs independent cells when %s', async (_name, broken, message) => {
		const result = await run(notebook(broken, cell('print("independent", flush=True)')));

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(message);
		expect(result.stdout).toContain('independent');
		expect(result.html).toContain('<html');
	});

	it('exits 1 when two cells define the same name', async () => {
		const result = await run(
			notebook(
				'@app.cell\ndef _():\n    x = 1\n    return (x,)\n',
				'@app.cell\ndef _():\n    x = 2\n    return (x,)\n',
			),
		);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain('Multiple cells define x');
		expect(result.html).toContain('<html');
	});

	it('treats mo.stop and disabled cells as success', async () => {
		const result = await run(
			notebook(
				'@app.cell\ndef _():\n    import marimo as mo\n    return (mo,)\n',
				'@app.cell\ndef _(mo):\n    mo.stop(True, mo.md("stopped here"))\n    x = 1\n    return (x,)\n',
				cell('print("downstream", x)', '_(x)'),
				'@app.cell(disabled=True)\ndef _():\n    y = 1\n    return (y,)\n',
				cell('print("needs y", y)', '_(y)'),
				cell('print("independent", flush=True)'),
			),
		);

		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
		expect(result.stdout).toBe('independent\n');
		expect(result.html).toContain('stopped here');
	});

	it('keeps paths and parameter values with spaces, quotes, and non-ASCII text intact', async () => {
		const result = await run(
			notebook(
				cell(
					'import json\nimport marimo as mo\nprint(json.dumps(mo.cli_args().to_dict(), ensure_ascii=False), flush=True)',
				),
			),
			['--', '--value', `it's "q" $HOME; rm -rf /`, '--empty', '', '--text', 'héllo wörld'],
			{ file: 'sub dir/ünï code.py' },
		);

		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual({
			value: `it's "q" $HOME; rm -rf /`,
			empty: '',
			text: 'héllo wörld',
		});
	});

	it('stops its server and removes its follower files when terminated mid-run', async () => {
		let port = 0;
		const result = await run(SLOW, [], {
			started: (child) => {
				void (async () => {
					for (let attempt = 0; attempt < 600 && port === 0; attempt++) {
						port = await hostDescriptor().then(
							(descriptor) => Number(new URL(descriptor.url).port),
							() => 0,
						);
						if (port === 0) await new Promise((resolve) => setTimeout(resolve, 50));
					}
					child.kill('SIGTERM');
				})();
			},
		});

		expect(result.code).toBe(143);
		expect(port).toBeGreaterThan(0);
		expect(await listening(port)).toBe(false);
		expect(result.files).not.toContain('.job_host.json');
		expect(result.files).not.toContain('.job_follow.html');
		expect(result.files).not.toContain(JOB_CAPTURE_FILES.snapshot);
		await capture('events', 'incomplete');
		expect(result.html).toBeNull();
	});

	it('exits when terminated before its server has started', async () => {
		const result = await run(SLOW, [], {
			started: (child) => setTimeout(() => child.kill('SIGTERM'), 300),
		});

		// The interpreter may die on the signal before the runner has installed its handler.
		expect(result.code === 143 || result.signal === 'SIGTERM').toBe(true);
		expect(result.seconds).toBeLessThan(20);
		expect(result.html).toBeNull();
		expect(result.files).toEqual([]);
	});

	it('starts marimo through a launcher, for the live run and for the fallback', async () => {
		// Stands in for the hub's launcher: it records its arguments, then runs marimo. The guard
		// matters because the kernel process re-imports the main module.
		await writeFile(
			join(root, 'launcher.py'),
			[
				'import runpy, sys',
				'if __name__ == "__main__":',
				'    open("launched.txt", "a").write(" ".join(sys.argv[1:3]) + "\\n")',
				'    sys.argv[0] = "marimo"',
				'    runpy.run_module("marimo", run_name="__main__")',
			].join('\n'),
		);
		const launcher = ['--launcher', join(root, 'launcher.py')];

		const live = await run(NOTEBOOK, [...launcher, '--', '--value', '6']);
		const fallback = await run('print("just a script")\n', launcher);

		expect(live.code).toBe(0);
		expect(live.stdout).toBe('value: 6\n');
		expect(fallback.stderr).toContain('this run cannot be followed');
		expect(fallback.files).not.toContain(JOB_CAPTURE_FILES.snapshot);
		expect(fallback.files).not.toContain(JOB_CAPTURE_FILES.events);
		const launched = (await readFile(join(root, 'launched.txt'), 'utf8')).trim().split('\n');
		expect(launched.map((line) => line.split(' ')[0])).toEqual(['edit', 'edit', 'export']);
	});

	it('falls back to the plain export for a script that is not a notebook', async () => {
		const result = await run('print("just a script")\n');

		expect(result.stderr).toContain('this run cannot be followed');
		expect(result.stderr).toContain('exporting without a live view');
		expect(result.code).not.toBe(0);
		expect(result.html).toBeNull();
	});

	it.skipIf(!legacyPython)(
		'falls back to the plain export when marimo has no host protocol',
		async () => {
			for (const name of Object.values(JOB_CAPTURE_FILES))
				await writeFile(join(root, '__marimo__', name), 'stale', { mode: 0o600 });
			const result = await run(NOTEBOOK, ['--', '--value', '9'], { interpreter: legacyPython });

			expect(result.stderr).toContain('this run cannot be followed');
			expect(result.code).toBe(0);
			expect(result.html).toContain('rendered 9');
			expect(result.files).not.toContain('.job_host.json');
			for (const name of Object.values(JOB_CAPTURE_FILES)) expect(result.files).not.toContain(name);
		},
	);

	describe('follow client against a broken host', () => {
		const descriptor = (url: string) =>
			writeFile(
				join(root, '__marimo__/.job_host.json'),
				JSON.stringify({ url, token: 't', notebook_id: 'nb-1', notebook: 'notebook.py' }),
			);

		async function host(respond: Parameters<typeof createServer>[1]) {
			const server = createServer(respond);
			await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
			await descriptor(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
			return server;
		}

		it('reports a host that is not serving for an empty, corrupt, or stale descriptor', async () => {
			await writeFile(join(root, '__marimo__/.job_host.json'), '');
			expect(await readRunEvents(sandbox, live(), undefined)).toEqual({ gone: true });

			await writeFile(join(root, '__marimo__/.job_host.json'), '{"url": ');
			expect(await readRunEvents(sandbox, live(), undefined)).toEqual({ gone: true });

			const server = await host(() => {});
			await new Promise((resolve) => server.close(resolve));
			expect(await readRunEvents(sandbox, live(), 'e:1')).toEqual({ gone: true });
		});

		it('requests only outputs from the host for dashboards', async () => {
			let url: string | undefined;
			const server = await host((request, response) => {
				url = request.url;
				response.writeHead(200, { 'Content-Type': 'text/event-stream' });
				response.end('id: e:1\nevent: ready\ndata: {}\n\n');
			});
			try {
				expect(await readRunEvents(sandbox, live(), undefined, undefined, 'outputs')).toEqual({
					events: [{ event: 'ready', id: 'e:1', data: '{}' }],
				});
				expect(url).toMatch(/\/events\?kinds=output$/);
			} finally {
				server.close();
			}
		});

		it('rejects a host that refuses the request', async () => {
			const server = await host((_request, response) => {
				response.writeHead(400).end('{"title": "kinds has no kind named output"}');
			});

			await expect(readRunEvents(sandbox, live(), undefined)).rejects.toMatchObject({
				code: 'SERVICE_UNAVAILABLE',
			});
			server.close();
		});

		it('replaces an output that cannot fit a reply, and leaves the next event for the next reply', async () => {
			const output = (id: string, megabytes: number) =>
				`{"output":{"id":"${id}","execution_id":"x1","media":{"mimetype":"text/plain","data":"${'x'.repeat(megabytes * 1024 * 1024)}"}}}`;
			const server = await host((_request, response) => {
				response.writeHead(200, { 'Content-Type': 'text/event-stream' });
				response.write(`id: e:1\nevent: output\ndata: ${output('o1', 5)}\n\n`);
				response.write(`id: e:2\nevent: output\ndata: ${output('o2', 3)}\n\n`);
				response.write(`id: e:3\nevent: output\ndata: ${output('o3', 3)}\n\n`);
			});

			const batch = await readRunEvents(sandbox, live(), 'e:0');
			server.closeAllConnections();
			server.close();

			const events = 'events' in batch ? batch.events : [];
			expect(events.map((event) => event.id)).toEqual(['e:1', 'e:2']);
			expect(JSON.parse(events[0].data)).toEqual({
				output: {
					id: 'o1',
					execution_id: 'x1',
					media: {
						mimetype: 'text/plain',
						data: 'This output is too large to follow live. It appears when the run finishes.',
					},
				},
			});
			expect(events[1].data).toHaveLength(output('o2', 3).length);
		});

		it('rejects a snapshot the host never completes', { timeout: 30_000 }, async () => {
			const server = await host((_request, response) => {
				response.writeHead(200, { 'Content-Type': 'text/event-stream' });
				response.write(`event: cell\ndata: {"cell":{"id":"c1"}}\n\n`);
			});

			await expect(readRunEvents(sandbox, live(), undefined)).rejects.toMatchObject({
				code: 'SERVICE_UNAVAILABLE',
			});
			server.closeAllConnections();
			server.close();
		});
	});

	it('exits 2 without an export when the arguments are malformed', async () => {
		const result = await run(NOTEBOOK, ['--unexpected']);

		expect(result.code).toBe(2);
		expect(result.html).toBeNull();
	});
});
