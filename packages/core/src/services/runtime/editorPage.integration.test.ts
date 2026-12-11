import { spawn, exec as nodeExec } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARIMO_PORT } from '../../constants';
import type { SandboxInstance } from '../../ports/sandbox';
import { editorPageMountConfig as mountConfig } from '../../testing/editorPage';
import {
	buildEditorPage,
	captureEditorPage,
	EDITOR_PAGE_CLIENT,
	EditorPageSchema,
	MAX_EDITOR_PAGE_BYTES,
	renderEditorPage,
} from './editorPage';
import { requestRuntimeHost } from './hostBridge';
import type { HostRequest } from './hostBridge';
import { createKernelAuthToken, KERNEL_AUTH_TOKEN_FILE } from './kernelAuth';

const python = process.env.MARIMO_INTEGRATION_PYTHON;
const exec = promisify(nodeExec);
const ROUTE = '/proxy/token-a';
const ASSETS = 'https://cdn.example.com/marimo@{version}/dist';
const NOTEBOOK = `import marimo

__generated_with = "0.26.0"
app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo
    return (mo,)


@app.cell(hide_code=True)
def named_cell(mo):
    text = "π </script><script>alert(1)</script> $& 日本語"
    mo.md(text)
    return


if __name__ == "__main__":
    app.run()
`;

const SIDE_EFFECT_NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def selected():
    with open("runs.txt", "a") as _file:
        _file.write("ran\\n")
    return


@app.cell
def unrelated():
    with open("other.txt", "a") as _file:
        _file.write("other\\n")
    return
`;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as { port: number };
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function workspace(source = NOTEBOOK) {
	const root = await mkdtemp(join(tmpdir(), 'mhub-editor-page-'));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, 'notebook.py'), source);
	return root;
}

async function server(
	options: { assets?: boolean; authenticated?: boolean; source?: string; autoRun?: boolean } = {},
) {
	const root = await workspace(options.source);
	if (options.autoRun !== undefined)
		await writeFile(
			join(root, '.marimo.toml'),
			`[runtime]\nauto_instantiate = ${options.autoRun}\n`,
		);
	const port = await freePort();
	const token = createKernelAuthToken();
	const tokenFile = join(root, 'token');
	if (options.authenticated) await writeFile(tokenFile, token, { mode: 0o600 });
	const child = spawn(
		python!,
		[
			'-m',
			'marimo',
			'--quiet',
			'edit',
			'notebook.py',
			'--no-skew-protection',
			'--headless',
			...(options.authenticated ? ['--token', '--token-password-file', tokenFile] : ['--no-token']),
			'--host',
			'127.0.0.1',
			'--port',
			String(port),
			...(options.assets === false ? [] : [`--asset-url=${ASSETS}`]),
			`--base-url=${ROUTE}`,
		],
		// A private home keeps the developer's own marimo configuration out of the page.
		{ cwd: root, stdio: 'ignore', detached: true, env: { ...process.env, HOME: root } },
	);
	cleanup.push(async () => {
		if (child.exitCode === null && child.pid) {
			const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
			process.kill(-child.pid, 'SIGKILL');
			await exited;
		}
	});
	await expect
		.poll(
			async () => {
				if (child.exitCode !== null) throw new Error('marimo exited');
				try {
					const response = await fetch(`http://127.0.0.1:${port}${ROUTE}/health`, {
						signal: AbortSignal.timeout(1_000),
					});
					return response.status;
				} catch {
					return 0;
				}
			},
			{ timeout: 30_000 },
		)
		.toBe(200);
	const sandbox = {
		resolveProcessUrl: (url: string) => url.replace(`:${MARIMO_PORT}`, `:${port}`),
		async writeFiles(files) {
			await Promise.all(files.map(({ path, content }) => writeFile(path, content)));
		},
		async exec(command, execOptions) {
			try {
				const result = await exec(command.replaceAll(KERNEL_AUTH_TOKEN_FILE, tokenFile), {
					timeout: execOptions?.timeout,
					maxBuffer: 16 * 1024 * 1024,
				});
				return { success: true, ...result };
			} catch {
				return { success: false, stdout: '', stderr: '', error: { code: 'COMMAND_FAILED' } };
			}
		},
	} as SandboxInstance;
	return { root, port, token, tokenFile, sandbox, path: join(root, 'notebook.py') };
}

function runtimeHost(fixture: Awaited<ReturnType<typeof server>>) {
	const request = (req: Omit<HostRequest, 'notebookPath'>) =>
		requestRuntimeHost(fixture.sandbox, { notebookPath: fixture.path, ...req });
	const events = (kind: string) => request({ method: 'GET', path: `/events?kinds=${kind}` });
	return {
		request,
		run(cell: { id: string; etag: string }, key: string) {
			return request({
				method: 'POST',
				path: '/runtime/runs',
				headers: { 'Idempotency-Key': key },
				body: { cells: [{ id: cell.id, etag: cell.etag }] },
			});
		},
		async cells() {
			return (await events('cell'))
				.events!.filter((e) => e.event === 'cell')
				.map((e) => e.data.cell as { id: string; name: string; code: string; etag: string });
		},
		async waitForReady() {
			await expect
				.poll(
					async () =>
						(await events('runtime')).events?.find((e) => e.event === 'runtime')?.data.runtime,
					{ timeout: 15_000 },
				)
				.toMatchObject({ state: { status: 'ready' } });
		},
	};
}

/** Run the client as the launcher does: the server's interpreter, configuration on stdin. */
async function client(config: Record<string, unknown>) {
	const child = spawn(python!, ['-c', EDITOR_PAGE_CLIENT], { stdio: ['pipe', 'pipe', 'pipe'] });
	let stdout = '';
	child.stdout.on('data', (value: Buffer) => {
		stdout += value.toString();
	});
	child.stdin.end(JSON.stringify(config));
	const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
	return { code, stdout };
}

describe.skipIf(!python)('editor page capture with marimo', () => {
	it('captures a page that renders the saved notebook at another session route', async () => {
		const f = await server();
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		const captured = await captureEditorPage(f.sandbox, 'nb', f.path, { metrics });
		expect(metrics.increment).toHaveBeenCalledWith('editor_page.capture', 1, {
			outcome: 'success',
		});
		const page = JSON.parse(captured!) as ReturnType<typeof buildEditorPage>;
		expect(page.marimo_version).toMatch(/^\d+\.\d+\.\d+/);
		expect(page.source_sha256).toBe(
			createHash('sha256')
				.update(await readFile(f.path))
				.digest('hex'),
		);
		// The capturing session's route must not survive in a page for another session.
		expect(page.html).not.toContain(ROUTE);

		const session = { version: '1', metadata: {}, cells: [{ id: 'a', outputs: [], console: [] }] };
		const html = renderEditorPage(page, session, '/hub/proxy/token-b')!;
		const config = mountConfig(html);
		expect(config.session).toEqual(session);
		expect(config.version).toBe(page.marimo_version);
		expect(config.mode).toBe('edit');
		expect(String(config.filename)).toMatch(/notebook\.py$/);
		const cells = (config.notebook as { cells: { code: string; name: string }[] }).cells;
		expect(cells.map((cell) => cell.name)).toEqual(['_', 'named_cell']);
		expect(cells[1].code).toContain('π </script><script>alert(1)</script> $& 日本語');
		// marimo records its route as a server override; the page must name the new session.
		expect((config.configOverrides as { server: { base_url: string } }).server.base_url).toBe(
			'/hub/proxy/token-b',
		);
		// The notebook text reaches the page as data only.
		expect(html).not.toContain('<script>alert(1)</script>');
		// Every asset comes from the shared origin, which exists before the sandbox does.
		expect(html).not.toMatch(/\s(?:src|href)=["']\.\//);
		expect(html).toContain('https://cdn.example.com/marimo@');
		expect(html).not.toContain(ROUTE);
	}, 60_000);

	it.each([
		{ attach: 'host', autoRun: false },
		{ attach: 'host', autoRun: true },
		{ attach: 'editor', autoRun: false },
		{ attach: 'editor', autoRun: true },
	])(
		'hands a saved cell to a fresh $attach with auto_instantiate=$autoRun',
		async ({ attach, autoRun }) => {
			const before = await server({ source: SIDE_EFFECT_NOTEBOOK });
			const captured = await captureEditorPage(before.sandbox, 'nb', before.path, {});
			const page = EditorPageSchema.parse(JSON.parse(captured!));
			const { notebook } = mountConfig(renderEditorPage(page, undefined, ROUTE)!);
			const saved = (
				notebook as { cells: { id: string; name: string; code: string }[] }
			).cells.find((cell) => cell.name === 'selected')!;

			const after = await server({ source: SIDE_EFFECT_NOTEBOOK, autoRun });
			const { request: host, cells, run, waitForReady } = runtimeHost(after);
			const runs = join(after.root, 'runs.txt');
			const other = join(after.root, 'other.txt');
			await Promise.all([writeFile(runs, ''), writeFile(other, '')]);
			if (attach === 'host') {
				const started = await host({
					method: 'PUT',
					path: '/runtime',
					headers: { 'Idempotency-Key': 'start' },
				});
				expect(started.status, JSON.stringify(started.body)).toBe(202);
			} else {
				const { notebook } = await host({ method: 'GET', path: '/catalog' });
				const socket = new WebSocket(
					`ws://127.0.0.1:${after.port}${ROUTE}/api/marimo/v1/notebooks/${notebook.id}/events/ws?session_id=preview-reader`,
				);
				cleanup.push(async () => socket.close());
			}
			await waitForReady();
			const live = (await cells()).find((cell) => cell.id === saved.id)!;
			expect(live).toMatchObject({ id: saved.id, code: saved.code });
			const stale = await run({ id: saved.id, etag: `embedded:${saved.id}` }, 'stale');
			expect(stale.status, JSON.stringify(stale.body)).toBe(412);
			const ranOnAttach = attach === 'editor' && autoRun;
			const startupRuns = ranOnAttach ? 'ran\n' : '';
			await expect.poll(() => readFile(runs, 'utf8')).toBe(startupRuns);
			const first = await run(live, 'first-click');
			expect(first.status, JSON.stringify(first.body)).toBe(202);
			const retry = await run(live, 'first-click');
			expect(first.body).toHaveProperty('id', expect.any(String));
			expect(retry.body).toMatchObject({ id: (first.body as { id: string }).id });
			await expect
				.poll(() => readFile(runs, 'utf8'), { timeout: 10_000 })
				.toBe(`${startupRuns}ran\n`);
			expect(await readFile(other, 'utf8')).toBe(ranOnAttach ? 'other\n' : '');
		},
		60_000,
	);

	it('rejects a changed retry payload and stale live revisions without executing another cell', async () => {
		const f = await server({ source: SIDE_EFFECT_NOTEBOOK, autoRun: false });
		const { request, cells, run, waitForReady } = runtimeHost(f);
		const started = await request({
			method: 'PUT',
			path: '/runtime',
			headers: { 'Idempotency-Key': 'start' },
		});
		expect(started.status).toBe(202);
		await waitForReady();
		const document = await cells();
		const selected = document.find((cell) => cell.name === 'selected')!;
		const other = document.find((cell) => cell.name === 'unrelated')!;
		const first = await run(selected, 'gesture');
		expect(first.status).toBe(202);
		const changedRetry = await run(other, 'gesture');
		expect(changedRetry.status, JSON.stringify(changedRetry.body)).toBe(409);
		await expect
			.poll(() => readFile(join(f.root, 'runs.txt'), 'utf8'), { timeout: 10_000 })
			.toBe('ran\n');

		const changed = await request({
			method: 'POST',
			path: '/edits',
			headers: { 'Idempotency-Key': 'edit' },
			body: {
				changes: [
					{
						kind: 'replace_cell',
						base_etag: selected.etag,
						cell: { id: selected.id, code: 'pass' },
					},
				],
			},
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const stale = await run(selected, 'late-gesture');
		expect(stale.status, JSON.stringify(stale.body)).toBe(412);
		const removed = await request({
			method: 'POST',
			path: '/edits',
			headers: { 'Idempotency-Key': 'remove' },
			body: { changes: [{ kind: 'delete_cell', base_etag: other.etag, id: other.id }] },
		});
		expect(removed.status, JSON.stringify(removed.body)).toBe(200);
		const missing = await run(other, 'removed-gesture');
		expect(missing).toMatchObject({
			status: 412,
			body: { type: 'urn:marimo:problem:precondition-failed', cell: null },
		});
		expect(await readFile(join(f.root, 'runs.txt'), 'utf8')).toBe('ran\n');
		await expect(readFile(join(f.root, 'other.txt'))).rejects.toHaveProperty('code', 'ENOENT');
	}, 60_000);

	it('captures from a server that requires the kernel token', async () => {
		const f = await server({ authenticated: true });
		expect(JSON.parse((await captureEditorPage(f.sandbox, 'nb', f.path, {}))!)).toHaveProperty(
			'html',
		);
		const base = { port: f.port, base_url: ROUTE, notebook_path: f.path };
		const wrongToken = join(f.root, 'wrong-token');
		await writeFile(wrongToken, createKernelAuthToken());
		for (const config of [
			{ ...base, authenticated: false, token_file: f.tokenFile },
			{ ...base, authenticated: true, token_file: wrongToken },
			{ ...base, authenticated: true, token_file: join(f.root, 'missing-token') },
		]) {
			const result = await client(config);
			expect(result.code).not.toBe(0);
			// A login page must never be stored as the notebook's editor page.
			expect(result.stdout).not.toContain('<html');
		}
	}, 60_000);

	it('reports files that are not marimo notebooks as skipped', async () => {
		const root = await workspace();
		const base = { port: 1, base_url: ROUTE, authenticated: false, token_file: '' };
		await writeFile(join(root, 'notes.md'), '# Notes\n');
		await writeFile(join(root, 'script.py'), 'print("a plain script")\n');
		await writeFile(join(root, 'broken.py'), 'import marimo\napp = marimo.App(\n');
		await writeFile(join(root, 'huge.py'), `x = "${'a'.repeat(MAX_EDITOR_PAGE_BYTES)}"\n`);
		await writeFile(
			join(root, 'latin1.py'),
			Buffer.from([0x78, 0x20, 0x3d, 0x20, 0x22, 0xe9, 0x22]),
		);
		// marimo itself cannot open a notebook that starts with a byte order mark.
		await writeFile(
			join(root, 'bom.py'),
			Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(NOTEBOOK)]),
		);
		const outcome = async (name: string) => {
			const result = await client({ ...base, notebook_path: join(root, name) });
			expect(result.code).toBe(0);
			return (JSON.parse(result.stdout) as { skipped: string }).skipped;
		};
		expect(await outcome('notes.md')).toBe('not_python');
		expect(await outcome('huge.py')).toBe('source_too_large');
		for (const name of ['script.py', 'broken.py', 'latin1.py', 'bom.py'])
			expect(['not_a_notebook', 'unparseable_source']).toContain(await outcome(name));
	}, 60_000);

	it('fails when the notebook is missing or the server does not answer', async () => {
		const root = await workspace();
		const base = { base_url: ROUTE, authenticated: false, token_file: '' };
		// marimo opens an empty file as an empty notebook, so the client goes on to the server.
		await writeFile(join(root, 'empty.py'), '');
		const empty = await client({
			...base,
			port: await freePort(),
			notebook_path: join(root, 'empty.py'),
		});
		expect(empty.code).not.toBe(0);
		const missing = await client({ ...base, port: 1, notebook_path: join(root, 'missing.py') });
		expect(missing.code).not.toBe(0);
		const closed = await client({
			...base,
			port: await freePort(),
			notebook_path: join(root, 'notebook.py'),
		});
		expect(closed.code).not.toBe(0);
		expect(closed.stdout).toBe('');
	}, 60_000);

	it('captures nothing when no marimo server runs in the sandbox', async () => {
		const root = await workspace();
		const port = await freePort();
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		const sandbox = {
			resolveProcessUrl: (url: string) => url.replace(`:${MARIMO_PORT}`, `:${port}`),
			exec: async (command: string) => ({ success: true, ...(await exec(command)) }),
		} as unknown as SandboxInstance;
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		expect(
			await captureEditorPage(sandbox, 'nb', join(root, 'notebook.py'), { metrics }),
		).toBeUndefined();
		log.mockRestore();
		expect(metrics.increment).toHaveBeenCalledWith('editor_page.capture', 1, {
			outcome: 'failed',
			stage: 'server',
		});
	}, 60_000);

	it('rejects a page whose assets only the sandbox can serve', async () => {
		const f = await server({ assets: false });
		const reply = await client({
			port: f.port,
			base_url: ROUTE,
			authenticated: false,
			token_file: '',
			notebook_path: f.path,
		});
		expect(reply.code).toBe(0);
		expect(() => buildEditorPage(JSON.parse(reply.stdout))).toThrow(/assets from its sandbox/);
	}, 60_000);

	it('proves the source that the page shows when it uses CRLF line endings', async () => {
		const source = NOTEBOOK.replaceAll('\n', '\r\n');
		const f = await server({ source });
		const page = JSON.parse((await captureEditorPage(f.sandbox, 'nb', f.path, {}))!) as {
			source_sha256: string;
			html: string;
		};
		expect(page.source_sha256).toBe(createHash('sha256').update(source).digest('hex'));
		const config = mountConfig(renderEditorPage(page as never, undefined, ROUTE)!);
		expect((config.notebook as { cells: unknown[] }).cells).toHaveLength(2);
	}, 60_000);
});
