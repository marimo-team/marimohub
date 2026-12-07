import { spawn, exec as nodeExec } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARIMO_PORT } from '../../constants';
import type { SandboxInstance } from '../../ports/sandbox';
import {
	disableHtmlAutoExport,
	HTML_SNAPSHOT_POLICY_DIR,
	htmlSnapshotPolicyFiles,
} from './htmlSnapshotPolicy';
import { shellQuote } from './shell';
import { bootstrapKernel } from './kernelBootstrap';
import { createKernelAuthToken, KERNEL_AUTH_TOKEN_FILE } from './kernelAuth';
import { executeInKernel, listKernelSessions } from './kernelExecute';

const python = process.env.MARIMO_INTEGRATION_PYTHON;
const exec = promisify(nodeExec);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function runtime(
	autoRun: boolean,
	prefix = '',
	fault?: 'fail' | 'delay' | 'startup-delay' | 'catalog-delay' | 'attachment-delay',
	authenticated = true,
	options: { bridge?: boolean; disableHtmlSnapshots?: boolean } = {},
) {
	const { bridge, disableHtmlSnapshots } = options;
	const root = await mkdtemp(join(tmpdir(), 'mhub-bootstrap-'));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const token = createKernelAuthToken();
	const tokenFile = join(root, 'token');
	if (authenticated) await writeFile(tokenFile, token, { mode: 0o600 });
	await writeFile(join(root, '.marimo.toml'), `[runtime]\nauto_instantiate = ${autoRun}\n`);
	await writeFile(
		join(root, 'notebook.py'),
		`import marimo
app = marimo.App(${disableHtmlSnapshots ? 'auto_download=["html", "markdown"]' : ''})
@app.cell
def _():
    from pathlib import Path
    _p = Path("runs.txt")
    _p.write_text(_p.read_text() + "x" if _p.exists() else "x")
    initial_value = 41
    return (initial_value,)
if __name__ == "__main__":
    app.run()
`,
	);
	const serverMain = String.raw`
import os, socket, sys

if __name__ == "__main__":
    # Keep the same bound socket across exec; --port remains visible to discovery.
    fd = os.environ.pop("MARIMO_TEST_SOCKET_FD", None)
    if fd is None:
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.set_inheritable(True)
        os.environ["MARIMO_TEST_SOCKET_FD"] = str(listener.fileno())
        os.execv(sys.executable, [sys.executable, *sys.argv, "--port", str(listener.getsockname()[1])])
    listener = socket.socket(fileno=int(fd))
    print(listener.getsockname()[1], flush=True)

    import uvicorn
    original_run = uvicorn.Server.run
    uvicorn.Server.run = lambda self: original_run(self, sockets=[listener])
    if ${fault === 'fail' || fault === 'delay' ? 'True' : 'False'}:
        from marimo._session.session import SessionImpl as Session
        original = Session.instantiate
        def faulty(self, *args, **kwargs):
            from pathlib import Path
            if ${fault === 'fail' ? 'True' : 'False'} and not Path("recover").exists():
                raise RuntimeError("private initialization error")
            Session.instantiate = original
            original(self, *args, **kwargs)
            import time
            time.sleep(2)
        if ${fault === 'fail' ? 'True' : 'False'}:
            from importlib.metadata import version
            if tuple(map(int, version("marimo").split(".")[:2])) >= (0, 26):
                # Connection-time initialization replaced the HTTP instantiate endpoint.
                from marimo._server.session_manager import SessionManager
                create = SessionManager.create_session
                async def fail_creation(self, *args, **kwargs):
                    from pathlib import Path
                    if not Path("recover").exists():
                        raise RuntimeError("private initialization error")
                    return await create(self, *args, **kwargs)
                SessionManager.create_session = fail_creation
            else:
                Session.instantiate = faulty
        else:
            Session.instantiate = faulty
    if ${fault === 'startup-delay' ? 'True' : 'False'}:
        import asyncio
        from marimo._server.session_manager import SessionManager
        create = SessionManager._create_session
        async def delayed_startup(self, *args, **kwargs):
            session = await create(self, *args, **kwargs)
            await asyncio.sleep(2)
            return session
        SessionManager._create_session = delayed_startup
    if ${fault === 'catalog-delay' || fault === 'attachment-delay' ? 'True' : 'False'}:
        import asyncio
        from marimo._server.host.session import SessionEventStream
        prepare = SessionEventStream._prepare_session
        async def delayed_catalog(self, session):
            SessionEventStream._prepare_session = prepare
            await prepare(self, session)
            await asyncio.sleep(${fault === 'attachment-delay' ? 2 : 0.25})
        SessionEventStream._prepare_session = delayed_catalog
    sys.argv[0] = "marimo"
    from marimo._cli.cli import main
    main(prog_name="marimo")
`;
	const launcher = join(root, bridge ? 'custom bridge.py' : 'marimo');
	await writeFile(launcher, serverMain);
	const args = [
		launcher,
		'--quiet',
		'edit',
		'notebook.py',
		'--headless',
		...(authenticated ? ['--token', '--token-password-file', tokenFile] : ['--no-token']),
		'--host',
		'127.0.0.1',
		...(prefix ? [`--base-url=${prefix}`] : []),
	];
	let executable = python!;
	let argv = args;
	if (disableHtmlSnapshots) {
		for (const file of htmlSnapshotPolicyFiles) {
			const path = join(root, file.path);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, file.content);
		}
		executable = 'sh';
		argv = [
			'-c',
			disableHtmlAutoExport(
				join(root, HTML_SNAPSHOT_POLICY_DIR),
				`exec ${[python!, ...args].map(shellQuote).join(' ')}`,
			),
		];
	}
	const child = spawn(executable, argv, {
		cwd: root,
		env: disableHtmlSnapshots
			? {
					...process.env,
					_MARIMO_APP_OVERLOAD_AUTO_DOWNLOAD: '[html]',
					MARIMO_SERVER_ASGI_MIDDLEWARE_ALLOWLIST: 'another_plugin',
					MARIMO_SERVER_ASGI_MIDDLEWARE_DENYLIST: 'other, MARIMOHUB_HTML_SNAPSHOT_POLICY',
				}
			: process.env,
		stdio: ['ignore', 'pipe', 'pipe'],
		detached: true,
	});
	cleanup.push(async () => {
		if (child.exitCode === null && child.pid) {
			const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
			process.kill(-child.pid, 'SIGKILL');
			await exited;
		}
	});
	let output = '';
	let stderr = '';
	child.stdout.on('data', (value: Buffer) => {
		output += value.toString();
	});
	child.stderr.on('data', (value: Buffer) => {
		stderr += value.toString();
	});
	await expect
		.poll(
			() => {
				if (child.exitCode !== null) throw new Error(`marimo exited: ${stderr}`);
				return output.includes('\n');
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
	const port = Number(output.split('\n')[0]);
	expect(port).toBeGreaterThan(0);
	const base = `http://127.0.0.1:${port}${prefix}`;
	await expect
		.poll(
			async () => {
				try {
					return (
						await fetch(`${base}/`, {
							headers: authenticated ? { Authorization: `Bearer ${token}` } : {},
							signal: AbortSignal.timeout(1_000),
						})
					).status;
				} catch {
					return 0;
				}
			},
			{ timeout: 15_000 },
		)
		.toBe(200);
	const sandbox = {
		resolveProcessPath: (path: string) =>
			path === '/tmp/marimohub-bridge/sb-test/custom bridge.py' ? launcher : path,
		resolveProcessUrl: (url: string) => url.replace(`:${MARIMO_PORT}`, `:${port}`),
		async exec(command, options) {
			try {
				const result = await exec(command.replaceAll(KERNEL_AUTH_TOKEN_FILE, tokenFile), {
					timeout: options?.timeout,
					maxBuffer: 1024 * 1024,
				});
				return { success: true, ...result };
			} catch {
				return { success: false, stdout: '', stderr: '', error: { code: 'COMMAND_FAILED' } };
			}
		},
	} as SandboxInstance;
	const request = { kernelAuthToken: authenticated ? token : undefined };
	return {
		root,
		tokenFile,
		base,
		token,
		sandbox,
		request,
		async execute(code: string) {
			// Ready permits a running kernel; state assertions need its startup cell to finish.
			if (autoRun) {
				await expect
					.poll(() => readFile(join(root, 'runs.txt'), 'utf8').catch(() => ''), {
						timeout: 10_000,
					})
					.toBe('x');
			}
			const sessions = await listKernelSessions(base, request);
			expect(sessions).toHaveLength(1);
			return executeInKernel(
				base,
				{ sessionId: sessions[0].id, code },
				{ ...request, timeoutMs: 15_000 },
			);
		},
	};
}

async function attachBrowser(rt: Awaited<ReturnType<typeof runtime>>, autoRun?: boolean) {
	const browser = String.raw`
import json, sys
from html.parser import HTMLParser
from urllib.request import Request, urlopen
from websockets.sync.client import connect
cfg = json.loads(sys.stdin.readline())
auth = {"Authorization": "Bearer " + cfg["token"]}
with connect(cfg["base"].replace("http:", "ws:") + "/ws?session_id=browser-session", additional_headers=auth) as ws:
    cells = []
    while True:
        event = json.loads(ws.recv(timeout=15))
        if event.get("event") == "cell":
            cells.append(event["data"]["cell"])
        notification = event.get("data", {}).get("marimo", {}) if event.get("event") == "marimo" else event
        if notification.get("op") == "kernel-ready":
            break
    if "autoRun" in cfg and event.get("op") == "kernel-ready":
        class Token(HTMLParser):
            def handle_starttag(self, tag, attrs):
                if tag == "marimo-server-token":
                    self.value = dict(attrs)["data-token"]
        token = Token()
        with urlopen(Request(cfg["base"] + "/", headers=auth), timeout=15) as response:
            token.feed(response.read().decode())
        headers = {**auth, "Marimo-Server-Token": token.value,
                   "Marimo-Session-Id": "browser-session", "Content-Type": "application/json"}
        body = json.dumps({"objectIds": [], "values": [], "autoRun": cfg["autoRun"]}).encode()
        with urlopen(Request(cfg["base"] + "/api/kernel/instantiate", data=body, headers=headers), timeout=15) as response:
            assert json.load(response)["success"] is True
    print(json.dumps(event["data"] if event.get("op") == "kernel-ready" else {"codes": [cell["code"] for cell in cells], "cell_ids": [cell["id"] for cell in cells]}), flush=True)
    sys.stdin.readline()
`;
	const browserProcess = spawn(python!, ['-c', browser], { stdio: 'pipe' });
	browserProcess.stdin.write(`${JSON.stringify({ base: rt.base, token: rt.token, autoRun })}\n`);
	cleanup.push(async () => {
		browserProcess.kill();
	});
	let output = '';
	browserProcess.stdout.on('data', (value: Buffer) => {
		output += value.toString();
	});
	await expect.poll(() => output.includes('\n'), { timeout: 15_000 }).toBe(true);
	const ready = JSON.parse(output.split('\n')[0]) as {
		resumed?: boolean;
		codes: string[];
		cell_ids: string[];
	};
	return { browserProcess, ready };
}

describe.skipIf(!python)('real marimo headless bootstrap', () => {
	it('skips notebook-requested HTML auto-exports and still exports Markdown and manual HTML', async () => {
		const rt = await runtime(true, '/nested/prefix', undefined, true, {
			disableHtmlSnapshots: true,
		});
		await attachBrowser(rt, true);
		const headers = { Authorization: `Bearer ${rt.token}` };
		const page = await (await fetch(`${rt.base}/`, { headers })).text();
		const skewToken = page.match(/<marimo-server-token\s+data-token="([^"]+)"/)?.[1];
		expect(skewToken).toBeTruthy();
		const post = (path: string, body: object) =>
			fetch(`${rt.base}/api/export/${path}`, {
				method: 'POST',
				headers: {
					...headers,
					'Marimo-Session-Id': 'browser-session',
					'Marimo-Server-Token': skewToken!,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(body),
			});
		const body = { download: true, files: [], includeCode: true };
		expect((await post('auto_export/html', body)).status).toBe(304);
		expect((await post('auto_export/markdown', { download: false })).status).toBe(200);
		const manual = await post('html', body);
		expect(manual.status).toBe(200);
		expect(await manual.text()).toContain('<html');
		await expect
			.poll(() => readFile(join(rt.root, '__marimo__/notebook.md'), 'utf8').catch(() => ''))
			.toContain('initial_value');
		await expect(readFile(join(rt.root, '__marimo__/notebook.html'))).rejects.toMatchObject({
			code: 'ENOENT',
		});
	}, 30_000);
	it.each([
		{ authenticated: false, autoRun: true },
		{ authenticated: false, autoRun: false },
		{ authenticated: true, autoRun: true },
	])(
		'bootstraps a bridge with auth=$authenticated and auto execution=$autoRun without a browser',
		async ({ authenticated, autoRun }) => {
			const rt = await runtime(autoRun, '/bridge/prefix', undefined, authenticated, {
				bridge: true,
			});
			if (!authenticated) {
				expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000 })).toMatchObject({
					status: 'awaiting_client',
					diagnostics: { stage: 'discovery', reason: 'runtime_not_found' },
				});
			}
			const options = {
				timeoutMs: 15_000,
				bridge: { sandboxId: 'sb-test', launcher: 'custom bridge.py' },
			};
			expect(await bootstrapKernel(rt.sandbox, { ...options, inspectOnly: true })).toMatchObject({
				status: 'initializing',
			});
			expect(await listKernelSessions(rt.base, rt.request)).toEqual([]);
			for (let attempt = 0; attempt < 2; attempt++) {
				expect(await bootstrapKernel(rt.sandbox, options)).toMatchObject({
					status: 'ready',
					diagnostics: { runtime_kind: 'bridge', authenticated },
				});
			}
			expect(await rt.execute('print(globals().get("initial_value", "disabled"))')).toMatchObject({
				success: true,
				stdout: autoRun ? '41\n' : 'disabled\n',
			});
			expect(
				await rt.execute(
					'from pathlib import Path; print(Path("runs.txt").read_text() if Path("runs.txt").exists() else "disabled")',
				),
			).toMatchObject({ success: true, stdout: autoRun ? 'x\n' : 'disabled\n' });
		},
		30_000,
	);
	it.each([
		{ autoRun: true, authenticated: true },
		{ autoRun: false, authenticated: true },
		{ autoRun: true, authenticated: false },
		{ autoRun: false, authenticated: false },
	])(
		'initializes with auto execution $autoRun and authentication $authenticated, serializes starts, and preserves state',
		async ({ autoRun, authenticated }) => {
			const rt = await runtime(autoRun, '/nested/prefix', undefined, authenticated);
			expect(
				await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000, inspectOnly: true }),
			).toMatchObject({
				status: 'initializing',
			});
			expect(await listKernelSessions(rt.base, rt.request)).toEqual([]);
			const starts = await Promise.all(
				[1, 2, 3].map(() => bootstrapKernel(rt.sandbox, { timeoutMs: 15_000 })),
			);
			expect(starts).toMatchObject(Array(3).fill({ status: 'ready' }));
			const initial = await rt.execute('print(globals().get("initial_value", "disabled"))');
			expect(initial).toMatchObject({
				completed: true,
				success: true,
				stdout: autoRun ? '41\n' : 'disabled\n',
			});
			expect(
				await rt.execute(`import marimo._code_mode as cm
async with cm.get_context() as ctx:
    cid = ctx.create_cell("live_values = []")
    ctx.run_cell(cid)
`),
			).toMatchObject({ success: true });
			expect(await rt.execute('live_values.append(99)')).toMatchObject({ success: true });
			expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 15_000 })).toMatchObject({
				status: 'ready',
			});
			expect(await rt.execute('print(live_values[0])')).toMatchObject({ stdout: '99\n' });
			expect(
				await rt.execute(
					'from pathlib import Path; print(Path("runs.txt").read_text() if Path("runs.txt").exists() else "disabled")',
				),
			).toMatchObject({ stdout: autoRun ? 'x\n' : 'disabled\n' });
			expect(
				await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000, inspectOnly: true }),
			).toMatchObject({
				status: 'ready',
			});
		},
		60_000,
	);

	it('rejects invalid authentication without exposing credentials', async () => {
		const rt = await runtime(true);
		await writeFile(rt.tokenFile, createKernelAuthToken());
		expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000 })).toMatchObject({
			status: 'unavailable',
		});
		expect(await listKernelSessions(rt.base, rt.request)).toEqual([]);
	}, 30_000);

	it.each(['fail', 'delay', 'startup-delay', 'attachment-delay'] as const)(
		'recovers from initialization %s without rerunning cells',
		async (fault) => {
			const rt = await runtime(true, '', fault);
			expect(
				await bootstrapKernel(rt.sandbox, { timeoutMs: fault === 'fail' ? 5_000 : 1_000 }),
			).toMatchObject({ status: fault === 'fail' ? 'unavailable' : 'initializing' });
			if (fault === 'fail') await writeFile(join(rt.root, 'recover'), '');
			expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 10_000 })).toMatchObject({
				status: 'ready',
			});
			const result = await rt.execute(
				'from pathlib import Path; print(Path("runs.txt").read_text())',
			);
			expect(result, JSON.stringify(result)).toMatchObject({ success: true, stdout: 'x\n' });
		},
		30_000,
	);

	it('waits for kernel initialization after the host catalog is ready', async () => {
		const rt = await runtime(true, '', 'catalog-delay');
		expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 10_000 })).toMatchObject({
			status: 'ready',
		});
		const result = await rt.execute(
			'from pathlib import Path; print(Path("runs.txt").read_text())',
		);
		expect(result, JSON.stringify(result)).toMatchObject({ success: true, stdout: 'x\n' });
	}, 30_000);

	it('retries initialization within one wait window without rerunning cells', async () => {
		const rt = await runtime(true, '', 'delay');
		const probe = vi.spyOn(rt.sandbox, 'exec');
		expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 10_000 })).toMatchObject({
			status: 'ready',
		});
		expect(probe.mock.calls.length).toBeGreaterThan(1);
		expect(
			await rt.execute('from pathlib import Path; print(Path("runs.txt").read_text())'),
		).toMatchObject({ success: true, stdout: 'x\n' });
	}, 30_000);

	it.each([true, false])(
		'inspects a browser-created kernel with auto execution %s',
		async (autoRun) => {
			const rt = await runtime(autoRun, '/browser/prefix');
			const { browserProcess } = await attachBrowser(rt, autoRun);
			expect(
				await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000, inspectOnly: true }),
			).toMatchObject({
				status: 'ready',
			});
			expect((await listKernelSessions(rt.base, rt.request))[0].id).toBe('browser-session');
			expect(browserProcess.exitCode).toBeNull();
			expect(await rt.execute('print(globals().get("initial_value", "disabled"))')).toMatchObject({
				success: true,
				stdout: autoRun ? '41\n' : 'disabled\n',
			});
			expect(
				await rt.execute(
					'from pathlib import Path; print(Path("runs.txt").read_text() if Path("runs.txt").exists() else "disabled")',
				),
			).toMatchObject({ stdout: autoRun ? 'x\n' : 'disabled\n' });
		},
		30_000,
	);

	it('a browser resumes variables and editable cells under a new session ID', async () => {
		const rt = await runtime(true);
		expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 15_000 })).toMatchObject({
			status: 'ready',
		});
		expect(
			await rt.execute(`import marimo._code_mode as cm
async with cm.get_context() as ctx:
    cid = ctx.create_cell("edited_value = 17; live_values = []")
    ctx.run_cell(cid)
`),
		).toMatchObject({ success: true });
		expect(await rt.execute('live_values.append(73)')).toMatchObject({ success: true });
		const oldId = (await listKernelSessions(rt.base, rt.request))[0].id;
		const { browserProcess, ready } = await attachBrowser(rt);
		if (ready.resumed !== undefined) expect(ready.resumed).toBe(true);
		expect(ready.codes).toContain('edited_value = 17; live_values = []');
		const newId = (await listKernelSessions(rt.base, rt.request))[0].id;
		expect(newId).toBe('browser-session');
		expect(newId).not.toBe(oldId);
		expect(
			await bootstrapKernel(rt.sandbox, { timeoutMs: 5_000, inspectOnly: true }),
		).toMatchObject({
			status: 'ready',
		});
		expect(await rt.execute('print(live_values[0], initial_value)')).toMatchObject({
			success: true,
			stdout: '73 41\n',
		});
		expect(await bootstrapKernel(rt.sandbox, { timeoutMs: 15_000 })).toMatchObject({
			status: 'ready',
		});
		expect((await listKernelSessions(rt.base, rt.request))[0].id).toBe(newId);
		expect(browserProcess.exitCode).toBeNull();
		const cellId = ready.cell_ids[ready.codes.indexOf('edited_value = 17; live_values = []')];
		expect(
			await rt.execute(`import marimo._code_mode as cm
async with cm.get_context() as ctx:
    ctx.edit_cell(${JSON.stringify(cellId)}, code="edited_value = 23")
print(cm.get_context().cells[${JSON.stringify(cellId)}].code)
`),
		).toMatchObject({ success: true, stdout: expect.stringContaining('edited_value = 23\n') });
		const stale = await fetch(`${rt.base}/api/kernel/execute`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${rt.token}`,
				'Content-Type': 'application/json',
				'Marimo-Session-Id': oldId,
			},
			body: JSON.stringify({ code: 'raise Exception("must not execute")' }),
		});
		expect(stale.status).toBe(500);
		expect(await stale.json()).toMatchObject({ detail: `Invalid session id: ${oldId}` });
	}, 60_000);
});
