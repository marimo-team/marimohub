import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { SandboxId } from '@marimo-hub/core/ids';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { SandboxInstance } from '@marimo-hub/core/ports/sandbox';
import { listFilesFailure } from '@marimo-hub/core/ports/sandbox';
import { expectExecResult, expectFileResult } from '@marimo-hub/core/testing/result-assertions';
import {
	computeContract,
	CONTRACT_HIDDEN_FILE,
	CONTRACT_LAUNCH_SETUP_EXIT_CODE,
	CONTRACT_LAUNCH_SETUP_OUTPUT,
	CONTRACT_SANDBOX_ID,
	CONTRACT_VISIBLE_FILE,
} from '@marimo-hub/core/testing/compute-contract';
import { buildMarimoLaunch, MARIMO_VERSION_COMMAND } from '@marimo-hub/core/marimo-launch';
import { LocalCompute, prepareMarimoCommand, rewriteSandboxPaths, rewriteWorkspace } from './index';

// Some CI runners and containers disable IPv6, so binding ::1 fails for reasons unrelated to the adapter.
const ipv6Loopback = await new Promise<boolean>((resolve) => {
	const server = net.createServer();
	server.once('error', () => resolve(false));
	server.listen(0, '::1', () => server.close(() => resolve(true)));
});

const compute = new LocalCompute();
const created: SandboxId[] = [];

function newSandbox() {
	const id = `sb-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
	created.push(id);
	return compute.create(id);
}

function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
		throw error;
	}
}

async function waitForPid(sandbox: SandboxInstance, path: string): Promise<number> {
	let pid = 0;
	await expect
		.poll(
			async () => {
				const result = await sandbox.readFile(path);
				if (result.success) pid = Number(result.content.trim());
				return pid;
			},
			{ timeout: 5000, interval: 20 },
		)
		.toBeGreaterThan(0);
	return pid;
}

afterEach(async () => {
	for (const id of created.splice(0)) {
		await compute.create(id).destroy();
	}
});

/**
 * A tiny HTTP server that binds whatever `--port` is passed (stands in for the
 * `marimo edit … --port 2718` command, so the adapter's port rewrite applies).
 */
const serverCmdOn = (port: number, host = '127.0.0.1') =>
	`node -e "const i=process.argv.indexOf('--port');const p=+process.argv[i+1];require('http').createServer((_,r)=>r.end('ok')).listen(p,'${host}')" -- --port ${port}`;
const SERVER_CMD = serverCmdOn(2718);
const serverCmdOnQuotedOption = (option: '--port' | '--bind-addr', value: string) =>
	`node -e "const i=process.argv.findIndex(v=>v==='--port'||v==='--bind-addr');const v=process.argv[i+1];const p=+v.slice(v.lastIndexOf(':')+1);require('http').createServer((_,r)=>r.end('ok')).listen(p,'127.0.0.1')" -- '${option}' '${value}'`;

// An uncommon port for the contract launch cases: the never-ready probes hit the
// logical port directly (no `--port` to rewrite), and a developer's live marimo
// on 2718 would make them false-ready.
const CONTRACT_LAUNCH_LOCAL_PORT = 43119;

describe('prepareMarimoCommand (pure)', () => {
	it.each([true, false])('supplies marimo inside the CHIPS=%s wrapper', (cookiePartitioned) => {
		for (const mode of ['edit', 'app'] as const) {
			const { start } = buildMarimoLaunch({
				notebookFile: 'notebook.py',
				port: 2718,
				host: '127.0.0.1',
				mode,
				tokenPasswordFile: '/tmp/token',
				cookiePartitioned,
			});
			const prepared = prepareMarimoCommand(start, '127.0.0.1');
			expect(prepared).toBe(start.replace('uv run ', 'uv run --with marimo '));
			expect(prepareMarimoCommand(prepared, '127.0.0.1')).toBe(prepared);
		}
	});

	it.each(['127.0.0.1', '0.0.0.0'])(
		'supplies marimo for both the version lookup and runtime launch on %s',
		(bindHost) => {
			const { start } = buildMarimoLaunch({
				notebookFile: 'notebook.py',
				port: 2718,
				host: bindHost,
				runtimePackages: ['marimo-studio==0.4.1'],
			});
			const prepared = prepareMarimoCommand(start, bindHost);
			expect(prepared).toContain(
				MARIMO_VERSION_COMMAND.replace('uv run ', 'uv run --with marimo '),
			);
			expect(prepared).toContain(
				'&& uv run --with marimo --no-sync --with "marimo==$marimohub_marimo_version"',
			);
			expect(prepared.match(/--host/g)).toHaveLength(1);
			expect(prepareMarimoCommand(prepared, bindHost)).toBe(prepared);
		},
	);
	it('installs marimo after a workspace Python path prefix', () => {
		const command =
			'export PYTHONPATH="$PWD${PYTHONPATH:+:$PYTHONPATH}" && uv run --no-sync marimo edit reports/revenue.py';
		expect(prepareMarimoCommand(command, '127.0.0.1')).toBe(
			command.replace('uv run ', 'uv run --with marimo '),
		);
	});
	it('passes non-`uv run` commands through untouched', () => {
		expect(prepareMarimoCommand('echo hi', '0.0.0.0')).toBe('echo hi');
	});

	it('injects `--with marimo` into a uv run command', () => {
		expect(prepareMarimoCommand('uv run marimo edit --port 2718', '127.0.0.1')).toBe(
			'uv run --with marimo marimo edit --port 2718',
		);
	});

	it('injects `--with marimo` when setup commands prefix the uv run command', () => {
		const command = 'if test -f pyproject.toml; then uv sync; fi && uv run --no-sync marimo edit';
		expect(prepareMarimoCommand(command, '127.0.0.1')).toBe(
			'if test -f pyproject.toml; then uv sync; fi && uv run --with marimo --no-sync marimo edit',
		);
	});

	it('does not double-inject `--with marimo`', () => {
		const already = 'uv run --with marimo marimo edit';
		expect(prepareMarimoCommand(already, '127.0.0.1')).toBe(already);
	});

	it('appends `--host <bindHost>` in Docker mode (non-loopback bind)', () => {
		expect(prepareMarimoCommand('uv run marimo edit', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 0.0.0.0',
		);
	});

	it('does NOT append `--host` when binding loopback (host mode)', () => {
		expect(prepareMarimoCommand('uv run marimo edit', '127.0.0.1')).toBe(
			'uv run --with marimo marimo edit',
		);
	});

	it('does NOT append `--host` when one is already present', () => {
		expect(prepareMarimoCommand('uv run marimo edit --host 1.2.3.4', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 1.2.3.4',
		);
	});

	it('appends `--host` to the launch segment when setup commands prefix it (Docker mode)', () => {
		const command = 'if test -f pyproject.toml; then uv sync; fi && uv run --no-sync marimo edit';
		expect(prepareMarimoCommand(command, '0.0.0.0')).toBe(
			'if test -f pyproject.toml; then uv sync; fi && uv run --with marimo --no-sync marimo edit --host 0.0.0.0',
		);
	});

	it('appends `--host` to the launch segment, not a trailing command (Docker mode)', () => {
		expect(prepareMarimoCommand('uv run marimo edit && sh notify.sh', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 0.0.0.0 && sh notify.sh',
		);
	});

	it('scopes `--host` detection to the launch segment, ignoring a trailing flag', () => {
		expect(prepareMarimoCommand('uv run marimo edit && tool --host 1.2.3.4', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 0.0.0.0 && tool --host 1.2.3.4',
		);
	});

	it('stops the launch segment at a pipe, not a trailing command (Docker mode)', () => {
		expect(prepareMarimoCommand('uv run marimo edit | tee log', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 0.0.0.0 | tee log',
		);
	});

	it('stops the launch segment at a semicolon, not a trailing command (Docker mode)', () => {
		expect(prepareMarimoCommand('uv run marimo edit; touch done', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit --host 0.0.0.0; touch done',
		);
	});

	it('does not truncate the launch segment at an `&&` inside quotes', () => {
		expect(prepareMarimoCommand('uv run marimo edit -c "a && b"', '0.0.0.0')).toBe(
			'uv run --with marimo marimo edit -c "a && b" --host 0.0.0.0',
		);
	});

	it('rewrites only the launch segment of the composed uv-script-pins command', () => {
		const plan = buildMarimoLaunch(
			{ notebookFile: 'apps/dash.py', port: 2718, host: '0.0.0.0' },
			'uv-script-pins',
		);
		const command = [...plan.setup.map(({ command }) => command), plan.start].join(' && ');
		const prepared = prepareMarimoCommand(command, '0.0.0.0');
		expect(prepared.split(' && ').slice(0, -1)).toEqual(command.split(' && ').slice(0, -1));
		expect(prepared).toContain('uv run --with marimo --no-sync marimo --quiet edit');
		expect(prepared.match(/--with marimo/g)).toHaveLength(1);
		// The strategy's own --host must not be doubled by the bind-host append.
		expect(prepared.match(/--host/g)).toHaveLength(1);
	});
});

// Runs the real setup commands through `sh` with a logging uv stub — locally
// (unlike in a sandbox image) UV_PROJECT_ENVIRONMENT and VIRTUAL_ENV are
// typically unset, and the pin install must fall back to `.venv` rather than
// expanding to `--python ""`.
describe('uv-script-pins setup execution', () => {
	const setup = buildMarimoLaunch(
		{ notebookFile: 'app.py', port: 2718, host: '127.0.0.1' },
		'uv-script-pins',
	)
		.setup.map(({ command }) => command)
		.join(' && ');

	async function runSetup(extraEnv: NodeJS.ProcessEnv, pyproject?: string, parserExit?: number) {
		const dir = await mkdtemp(path.join(os.tmpdir(), 'marimohub-uvstub-'));
		const workdir = path.join(dir, 'work');
		const logFile = path.join(dir, 'uv.log');
		await mkdir(workdir);
		await writeFile(
			path.join(dir, 'uv'),
			'#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$UV_LOG"\nif [ "$1" = venv ]; then mkdir -p "$2"; fi\n',
			{ mode: 0o755 },
		);
		await writeFile(path.join(dir, 'python3'), `#!/bin/sh\nexit ${parserExit ?? 2}\n`, {
			mode: 0o755,
		});
		if (pyproject !== undefined) await writeFile(path.join(workdir, 'pyproject.toml'), pyproject);
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
			UV_LOG: logFile,
		};
		delete env.UV_PROJECT_ENVIRONMENT;
		delete env.VIRTUAL_ENV;
		delete env.UV_NO_BUILD;
		Object.assign(env, extraEnv);
		try {
			await promisify(execFile)('sh', ['-c', setup], { cwd: workdir, env });
			return { log: await readFile(logFile, 'utf8'), workdir };
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}

	it('creates and targets .venv when UV_PROJECT_ENVIRONMENT and VIRTUAL_ENV are unset', async () => {
		const { log } = await runSetup({});
		expect(log).toContain('venv .venv\n');
		expect(log).toContain('pip install --python .venv -r');
		expect(log).not.toContain('--no-build');
		expect(log).not.toMatch(/--python\s+--/);
		// The requirements file lands inside the (lifecycle-managed) pin env.
		const exportPath = /-o (\S+)/.exec(log)?.[1];
		expect(exportPath).toBe('.venv/marimohub-script-requirements.txt');
		expect(log).toContain(`-r ${exportPath}`);
	});

	it('targets an existing UV_PROJECT_ENVIRONMENT without recreating it', async () => {
		const envDir = await mkdtemp(path.join(os.tmpdir(), 'marimohub-envdir-'));
		try {
			const { log } = await runSetup({ UV_PROJECT_ENVIRONMENT: envDir });
			expect(log).not.toContain('venv ');
			expect(log).toContain(`pip install --python ${envDir} -r`);
		} finally {
			await rm(envDir, { recursive: true, force: true });
		}
	});

	it.each(['true', '1', 'YES', 'on', 'TrUe'])(
		'disables inline source builds when UV_NO_BUILD=%s',
		async (value) => {
			const { log } = await runSetup({ UV_NO_BUILD: value });
			expect(log).toContain('pip install --python .venv --no-build -r');
		},
	);

	it.each(['false', '0', 'NO', 'off', 'FaLsE'])(
		'leaves inline build configuration unchanged when UV_NO_BUILD=%s',
		async (value) => {
			const { log } = await runSetup({ UV_NO_BUILD: value });
			expect(log).toContain('pip install --python .venv -r');
		},
	);

	it('rejects an invalid UV_NO_BUILD value', async () => {
		await expect(runSetup({ UV_NO_BUILD: 'invalid' })).rejects.toThrow(
			'UV_NO_BUILD must be a boolean',
		);
	});

	it('does not inspect or install marimo during setup', async () => {
		const { log } = await runSetup({});
		expect(log).not.toContain('marimo==');
		expect(log).toContain('export --script app.py');
	});

	it('propagates a missing or failed TOML parser before starting uv', async () => {
		await expect(runSetup({}, '[project]\ndependencies = [', 1)).rejects.toBeDefined();
	});
});

describe('rewriteWorkspace (pure)', () => {
	it('rewrites every /workspace reference to the sandbox root', () => {
		expect(rewriteWorkspace('cat /workspace/a /workspace/b', '/root')).toBe(
			`cat ${path.join('/root', '/workspace')}/a ${path.join('/root', '/workspace')}/b`,
		);
	});

	it('leaves commands without /workspace untouched', () => {
		expect(rewriteWorkspace('echo hello', '/root')).toBe('echo hello');
	});
});

describe('rewriteSandboxPaths (pure)', () => {
	it('does not remap an already resolved capture workdir', () => {
		const command = `python3 client.py '{"workdir":"/root/workspace"}'`;
		expect(rewriteSandboxPaths(command, '/root')).toBe(command);
		expect(rewriteSandboxPaths(`cat /workspace/a /root/workspace/b`, '/root')).toBe(
			`cat /root/workspace/a /root/workspace/b`,
		);
	});

	it('maps the kernel token file into the sandbox root', () => {
		expect(
			rewriteSandboxPaths(
				"marimo edit --token-password-file '/tmp/.marimohub-kernel-token'",
				'/root',
			),
		).toBe("marimo edit --token-password-file '/root/tmp/.marimohub-kernel-token'");
	});
});

describe('LocalCompute file ops', () => {
	it('kills the command process group when exec times out', async () => {
		const sb = newSandbox();
		const result = await sb.exec('mkdir -p /workspace; sleep 0.15; touch /workspace/late.txt', {
			timeout: 20,
		});

		expect(result).toMatchObject({
			success: false,
			stderr: expect.stringContaining('command timed out after 20ms'),
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expectFileResult(await sb.readFile('/workspace/late.txt'), {
			success: false,
			error: { code: 'NOT_FOUND' },
		});
	});

	it('places sandboxes beneath the configured root', async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'marimohub-local-root-'));
		const local = new LocalCompute({ root });
		const id = 'sb-configured-root' as SandboxId;
		const sandboxRoot = path.join(root, `marimohub-sandbox-${id}`);
		try {
			const sb = local.create(id);
			await sb.writeFiles([{ path: '/workspace/notebook.py', content: 'print(1)' }]);

			await expect(readFile(path.join(sandboxRoot, 'workspace/notebook.py'), 'utf8')).resolves.toBe(
				'print(1)',
			);
			await sb.destroy();
			await expect(access(sandboxRoot)).rejects.toThrow();
		} finally {
			await local[Symbol.asyncDispose]();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('round-trips files under the workspace and maps /workspace paths', async () => {
		const sb = newSandbox();
		const mkdir = await sb.exec('mkdir -p /workspace');
		expect(mkdir.success).toBe(true);

		await sb.writeFiles([{ path: '/workspace/notebook.py', content: 'print(1)' }]);
		const read = await sb.readFile('/workspace/notebook.py');
		expectFileResult(read, { success: true, content: 'print(1)' });

		const list = await sb.listFiles('/workspace');
		expect(list.success).toBe(true);
		expect(list.files.map((f) => f.name)).toContain('notebook.py');
	});

	it('returns relative paths and directories from recursive listings', async () => {
		const sb = newSandbox();
		expect((await sb.exec('mkdir -p /workspace/empty /workspace/nested')).success).toBe(true);
		await sb.writeFiles([{ path: '/workspace/nested/data.txt', content: 'data' }]);

		const list = await sb.listFiles('/workspace', { recursive: true });

		expect(list.success).toBe(true);
		expect(list.files).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					absolutePath: '/workspace/empty',
					relativePath: 'empty',
					type: 'directory',
				}),
				expect.objectContaining({
					absolutePath: '/workspace/nested/data.txt',
					relativePath: 'nested/data.txt',
					type: 'file',
				}),
			]),
		);
	});

	it('removes a sandbox destroyed during its first streamed write', async () => {
		const tmp = await mkdtemp(path.join(os.tmpdir(), 'marimohub-local-root-'));
		const root = path.join(tmp, 'new', 'nested', 'root');
		const local = new LocalCompute({ root });
		const id = 'sb-stream-destroy' as SandboxId;
		try {
			const sb = local.create(id);
			async function* chunks() {
				yield new Uint8Array([1]);
			}
			const write = () => sb.writeFileStream!('/workspace/data', chunks(), 1);
			const writing = write();
			const destroying = sb.destroy();
			await expect(writing).rejects.toThrow(/destroyed/);
			await destroying;
			await expect(write()).rejects.toThrow(/destroyed/);
			await expect(access(path.join(root, `marimohub-sandbox-${id}`))).rejects.toThrow();
		} finally {
			await local[Symbol.asyncDispose]();
			await rm(tmp, { recursive: true, force: true });
		}
	});

	it('waits for active writes before destroying and rejects later writes', async () => {
		const id = `sb-write-destroy-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		const sb = compute.create(id);
		const root = path.join(os.tmpdir(), `marimohub-sandbox-${id}`);
		const writes = Array.from({ length: 100 }, (_, index) => ({
			path: `/workspace/${index}/file.txt`,
			content: 'content',
		}));

		const writing = sb.writeFiles(writes);
		const destroying = sb.destroy();
		await expect(writing).resolves.toBeUndefined();
		await expect(destroying).resolves.toBeUndefined();

		await expect(access(root)).rejects.toThrow();
		await expect(sb.writeFiles([{ path: '/workspace/late.txt', content: 'late' }])).rejects.toThrow(
			/destroyed/,
		);
	});

	it('returns NOT_FOUND reading a missing file', async () => {
		const sb = newSandbox();
		const read = await sb.readFile('/workspace/nope.py');
		expectFileResult(read, { success: false, error: { code: 'NOT_FOUND' } });
	});

	it('rejects mountBucket so the provisioner falls back to copy', async () => {
		const sb = newSandbox();
		await expect(
			sb.mountBucket({ bucketName: 'b', endpoint: 'e', mountPath: '/m', prefix: 'p' }),
		).rejects.toThrow();
	});

	it('hides dotfiles by default and includes them with includeHidden', async () => {
		const sb = newSandbox();
		await sb.writeFiles([{ path: '/workspace/visible.py', content: 'x' }]);
		await sb.writeFiles([{ path: '/workspace/.hidden', content: 'y' }]);

		const def = await sb.listFiles('/workspace');
		expect(def.files.map((f) => f.name)).toContain('visible.py');
		expect(def.files.map((f) => f.name)).not.toContain('.hidden');

		const all = await sb.listFiles('/workspace', { includeHidden: true });
		expect(all.files.map((f) => f.name)).toContain('.hidden');
	});

	it('returns success:false listing a missing directory', async () => {
		const sb = newSandbox();
		expect(await sb.listFiles('/workspace/does-not-exist')).toEqual(listFilesFailure());
	});

	it('gitCheckout throws when the clone fails', async () => {
		const sb = newSandbox();
		// A nonexistent source fails fast (no network); robust even if git is absent
		// (then sh reports command-not-found, still a non-zero exit → same throw).
		await expect(sb.gitCheckout('/nonexistent/repo.git', { targetDir: 'cloned' })).rejects.toThrow(
			/git checkout failed/,
		);
	});
});

describe('LocalCompute env propagation', () => {
	it('setEnvVars are visible to a started process', async () => {
		const sb = newSandbox();
		await sb.setEnvVars({ MH_TEST_VAR: 'hello-env' });

		// A short-lived process that writes its view of the env var to a file.
		const cmd = `node -e "require('fs').writeFileSync('/workspace/env.txt', process.env.MH_TEST_VAR || 'MISSING')"`;
		await sb.startProcess(cmd, { cwd: '/workspace' });

		// The process is detached; poll until it has written the file.
		let content = '';
		for (let i = 0; i < 50; i++) {
			const read = await sb.readFile('/workspace/env.txt');
			if (read.success && read.content) {
				content = read.content;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(content).toBe('hello-env');
	});

	it('onlyIfUnset vars apply when the environment does not define them', async () => {
		const sb = newSandbox();
		await sb.setEnvVars({ MH_TEST_DEFAULT: 'fallback' }, { onlyIfUnset: true });

		const cmd = `node -e "require('fs').writeFileSync('/workspace/env-default.txt', process.env.MH_TEST_DEFAULT || 'MISSING')"`;
		await sb.startProcess(cmd, { cwd: '/workspace' });

		let content = '';
		for (let i = 0; i < 50; i++) {
			const read = await sb.readFile('/workspace/env-default.txt');
			if (read.success && read.content) {
				content = read.content;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(content).toBe('fallback');
	});

	it('onlyIfUnset vars defer to a value the process environment already has', async () => {
		const sb = newSandbox();
		await sb.setEnvVars({ MH_TEST_DEFAULT: 'from-env' });
		await sb.setEnvVars({ MH_TEST_DEFAULT: 'fallback' }, { onlyIfUnset: true });

		const cmd = `node -e "require('fs').writeFileSync('/workspace/env-forced.txt', process.env.MH_TEST_DEFAULT || 'MISSING')"`;
		await sb.startProcess(cmd, { cwd: '/workspace' });

		let content = '';
		for (let i = 0; i < 50; i++) {
			const read = await sb.readFile('/workspace/env-forced.txt');
			if (read.success && read.content) {
				content = read.content;
				break;
			}
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(content).toBe('from-env');
	});
});

describe('LocalCompute process lifecycle', () => {
	it('runs checked setup and readiness through the combined launcher', async () => {
		const sb = newSandbox();
		const result = await sb.launchProcess!(`test -f setup.flag && ${SERVER_CMD}`, {
			setup: `printf '%s' '--port 9999' > setup-port.txt && printf setup-ok > setup.flag`,
			cwd: '/workspace',
			port: 2718,
			startupTimeout: 15_000,
		});
		if (!result.success) throw new Error(JSON.stringify(result));
		expect(result).toMatchObject({
			success: true,
			timings: {
				setup: expect.any(Number),
				start: expect.any(Number),
				waitport: expect.any(Number),
			},
		});
		const { url } = await sb.exposePort(2718, { hostname: 'ignored' });
		expect(await (await fetch(url)).text()).toBe('ok');
		expect(await sb.readFile('/workspace/setup-port.txt')).toMatchObject({
			success: true,
			content: '--port 9999',
		});
		const pid = Number(result.process.id);
		await result.process.kill();
		await expect.poll(() => processIsAlive(pid), { timeout: 5000, interval: 20 }).toBe(false);
	}, 15_000);

	it('prepares a marimo launch before wrapping it in the supervisor', async () => {
		const stubDir = await mkdtemp(path.join(os.tmpdir(), 'marimohub-launch-'));
		const uvLog = path.join(stubDir, 'uv.log');
		await writeFile(
			path.join(stubDir, 'uv'),
			`#!/bin/sh
printf '%s\n' "$*" > "$UV_LOG"
with_marimo=0
port=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --with) [ "\${2:-}" = marimo ] && with_marimo=1; shift 2 ;;
    --port) port="\${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done
[ "$with_marimo" -eq 1 ] || exit 64
[ -n "$port" ] || exit 65
exec "$NODE_BIN" -e 'const p=Number(process.argv[1]);require("http").createServer((_,r)=>r.end("ok")).listen(p,"127.0.0.1")' "$port"
`,
			{ mode: 0o755 },
		);
		const sb = newSandbox();
		try {
			const command = buildMarimoLaunch({
				notebookFile: 'notebook.py',
				port: 2718,
				host: '127.0.0.1',
			}).start;
			const result = await sb.launchProcess!(command, {
				cwd: '/workspace',
				env: {
					PATH: `${stubDir}:${process.env.PATH}`,
					UV_LOG: uvLog,
					NODE_BIN: process.execPath,
				},
				port: 2718,
				startupTimeout: 15_000,
			});
			if (!result.success) throw new Error(JSON.stringify(result));
			expect(await readFile(uvLog, 'utf8')).toContain('run --with marimo');
			const { url } = await sb.exposePort(2718, { hostname: 'ignored' });
			expect(await (await fetch(url)).text()).toBe('ok');
			await result.process.kill();
		} finally {
			await rm(stubDir, { recursive: true, force: true });
		}
	}, 15_000);

	it.each([
		{
			name: 'setup exit',
			setup: 'printf setup-failed >&2; exit 7',
			command: SERVER_CMD,
			timeout: 5000,
			reason: 'setup_exit',
			output: 'setup-failed',
		},
		{
			name: 'setup timeout',
			setup: 'sleep 10',
			command: SERVER_CMD,
			timeout: 20,
			reason: 'setup_timeout',
			output: '',
		},
		{
			name: 'early kernel exit',
			command: 'printf kernel-failed >&2; exit 9',
			timeout: 5000,
			reason: 'kernel_exit',
			output: 'kernel-failed',
		},
		{
			name: 'readiness timeout',
			command: 'sleep 10',
			timeout: 20,
			reason: 'readiness_timeout',
			output: '',
		},
	] as const)('reports $name with filtered logs and timings', async (testCase) => {
		const sb = newSandbox();
		const result = await sb.launchProcess!(testCase.command, {
			...(testCase.setup ? { setup: testCase.setup } : {}),
			cwd: '/workspace',
			port: CONTRACT_LAUNCH_LOCAL_PORT,
			startupTimeout: testCase.timeout,
		});
		expect(result).toMatchObject({
			success: false,
			reason: testCase.reason,
			timings: {
				setup: expect.any(Number),
				start: expect.any(Number),
				waitport: expect.any(Number),
			},
		});
		if (result.success) throw new Error('expected launch failure');
		expect(result.stdout + result.stderr).toContain(testCase.output);
		expect(result.stderr).not.toContain('__MARIMOHUB_LAUNCH_');
		for (const timing of Object.values(result.timings)) expect(timing).toBeGreaterThanOrEqual(0);
	});

	it('reserves one stable public port before launch, including concurrent preparations', async () => {
		const sandbox = newSandbox();
		const options = { hostname: 'ignored' };
		const [first, second] = await Promise.all([
			sandbox.prepareExposure!(2718, options),
			sandbox.prepareExposure!(2718, options),
		]);
		expect(second).toEqual(first);
		const process = await sandbox.startProcess(SERVER_CMD, { cwd: '/workspace' });
		await process.waitForPort(2718, { timeout: 5000 });
		const exposed = await sandbox.exposePort(2718, options);
		expect(exposed).toEqual(first);
		expect(await (await fetch(exposed.url)).text()).toBe('ok');
	});

	it('holds an unstarted port until destroy and permits retry after a reservation failure', async () => {
		const first = newSandbox();
		const reserved = await first.prepareExposure!(2718, { hostname: '' });
		if (!reserved) throw new Error('missing reserved URL');
		const port = Number(new URL(reserved.url).port);
		const ranged = new LocalCompute({ ports: { start: port, end: port } });
		const second = ranged.create(
			`sb-reserve-${Math.random().toString(36).slice(2, 10)}` as SandboxId,
		);
		try {
			await expect(second.prepareExposure!(2718, { hostname: '' })).rejects.toThrow(/no free port/);
			await first.destroy();
			expect(await second.prepareExposure!(2718, { hostname: '' })).toEqual(reserved);
		} finally {
			await second.destroy();
		}
	});

	it.each([80, 2718])('maps logical port %i to a real free port and serves there', async (port) => {
		const sb = newSandbox();
		const proc = await sb.startProcess(serverCmdOn(port), { cwd: '/workspace' });
		await proc.waitForPort(port, { timeout: 15_000 });
		expect(sb.resolveProcessPath?.('/workspace/notebook.py')).toMatch(
			/\/marimohub-sandbox-[^/]+\/workspace\/notebook\.py$/,
		);
		await expect(sb.isPortReady?.(port, { mode: 'http', path: '/' })).resolves.toBe(true);

		const { url } = await sb.exposePort(port, { hostname: 'ignored' });
		expect(url).toMatch(/^http:\/\/localhost:\d+$/);
		expect(new URL(url).port).not.toBe(String(port));
		const processUrl = sb.resolveProcessUrl?.(`http://127.0.0.1:${port}/proxy/routing-token/`);
		expect(processUrl).toBe(`http://127.0.0.1:${new URL(url).port}/proxy/routing-token/`);
		expect(await (await fetch(processUrl!)).text()).toBe('ok');

		const res = await fetch(url);
		expect(await res.text()).toBe('ok');
	});

	it.each([
		['127.0.0.1', '127.0.0.1'],
		['0.0.0.0', '127.0.0.1'],
		['localhost', 'localhost'],
		['::1', '[::1]'],
		['::', '[::1]'],
		['2001:db8::1', '[2001:db8::1]'],
	])('resolves process URLs bound to %s through %s', async (bindHost, hostname) => {
		const local = new LocalCompute({ bindHost });
		const sb = local.create(`sb-host-${Math.random().toString(36).slice(2, 10)}` as SandboxId);
		try {
			expect(
				sb.resolveProcessUrl?.('http://127.0.0.1:2718/proxy/session/?key=value#fragment'),
			).toBe(`http://${hostname}:2718/proxy/session/?key=value#fragment`);
		} finally {
			await sb.destroy();
		}
	});

	it.skipIf(!ipv6Loopback).each(['::1', '::'])(
		'maps ports and checks readiness for an IPv6 listener on %s',
		async (bindHost) => {
			const local = new LocalCompute({ bindHost });
			const sb = local.create(`sb-ipv6-${Math.random().toString(36).slice(2, 10)}` as SandboxId);
			try {
				const proc = await sb.startProcess(serverCmdOn(2718, bindHost), { cwd: '/workspace' });
				await proc.waitForPort(2718, { timeout: 15_000 });
				const exposed = await sb.exposePort(2718, { hostname: '' });
				const processUrl = sb.resolveProcessUrl?.('http://127.0.0.1:2718/proxy/session/');
				expect(processUrl).toBe(`http://[::1]:${new URL(exposed.url).port}/proxy/session/`);
				expect(await (await fetch(processUrl!)).text()).toBe('ok');
				await expect(
					sb.isPortReady?.(2718, { mode: 'http', path: '/proxy/session/' }),
				).resolves.toBe(true);
				await proc.kill();
				await expect.poll(() => sb.isPortReady?.(2718), { timeout: 5000 }).toBe(false);
			} finally {
				await sb.destroy();
			}
		},
	);

	it.each([
		['--port', serverCmdOnQuotedOption('--port', '2718')],
		['--bind-addr', serverCmdOnQuotedOption('--bind-addr', '127.0.0.1:2718')],
	] as const)('maps shell-quoted %s arguments to a real free port', async (_option, command) => {
		const sb = newSandbox();
		const proc = await sb.startProcess(command, { cwd: '/workspace' });
		await proc.waitForPort(2718, { timeout: 15_000 });

		const { url } = await sb.exposePort(2718, { hostname: 'ignored' });
		expect(url).not.toContain(':2718');
		expect(await (await fetch(url)).text()).toBe('ok');
	});

	it('gives concurrent sandboxes different real ports', async () => {
		const a = newSandbox();
		const b = newSandbox();
		const pa = await a.startProcess(SERVER_CMD, { cwd: '/workspace' });
		const pb = await b.startProcess(SERVER_CMD, { cwd: '/workspace' });
		await pa.waitForPort(2718, { timeout: 15_000 });
		await pb.waitForPort(2718, { timeout: 15_000 });
		const ua = (await a.exposePort(2718, { hostname: '' })).url;
		const ub = (await b.exposePort(2718, { hostname: '' })).url;
		expect(ua).not.toBe(ub);
		const kernelUrl = 'http://127.0.0.1:2718/proxy/session/';
		expect(a.resolveProcessUrl?.(kernelUrl)).toBe(
			`http://127.0.0.1:${new URL(ua).port}/proxy/session/`,
		);
		expect(b.resolveProcessUrl?.(kernelUrl)).toBe(
			`http://127.0.0.1:${new URL(ub).port}/proxy/session/`,
		);
	});

	it('rejects waitForPort with stderr when the process exits early', async () => {
		const sb = newSandbox();
		const proc = await sb.startProcess(
			'node -e "console.error(\'boom\'); process.exit(1)" -- --port 2718',
		);
		await expect(proc.waitForPort(2718, { timeout: 5_000 })).rejects.toThrow(/boom|exited/);
	});

	it('allocates within a configured port range (Docker mode)', async () => {
		const ranged = new LocalCompute({ ports: { start: 2740, end: 2745 } });
		const id = `sb-range-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		const sb = ranged.create(id);
		try {
			const proc = await sb.startProcess(SERVER_CMD, { cwd: '/workspace' });
			await proc.waitForPort(2718, { timeout: 15_000 });
			const { url } = await sb.exposePort(2718, { hostname: '' });
			const port = Number(new URL(url).port);
			expect(port).toBeGreaterThanOrEqual(2740);
			expect(port).toBeLessThanOrEqual(2745);
		} finally {
			await sb.destroy();
		}
	});
});

describe('LocalCompute security & limits', () => {
	it('writeFiles must not allow path traversal outside the sandbox root', async () => {
		// The sandbox root sits one level under os.tmpdir(), so a single `..` in the
		// write path escapes it (mapPath is a bare path.join with no containment check).
		const rand = Math.random().toString(36).slice(2, 10);
		const escaped = path.join(os.tmpdir(), `mh-traversal-${rand}.txt`);
		const sb = newSandbox();
		try {
			await sb.writeFiles([{ path: `/../mh-traversal-${rand}.txt`, content: 'pwned' }]);
			// Secure behaviour: the traversal must NOT have written outside the root.
			await expect(access(escaped)).rejects.toThrow();
		} finally {
			await rm(escaped, { force: true });
		}
	});

	it('startProcess throws when the configured port range is exhausted', async () => {
		// Occupy a single-port range so allocatePort scans it and finds nothing free.
		const srv = net.createServer();
		const port = await new Promise<number>((resolve) => {
			srv.listen(0, '127.0.0.1', () => {
				const addr = srv.address();
				resolve(typeof addr === 'object' && addr ? addr.port : 0);
			});
		});
		const ranged = new LocalCompute({ ports: { start: port, end: port } });
		const id = `sb-exhaust-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		const sb = ranged.create(id);
		try {
			await expect(sb.startProcess(SERVER_CMD, { cwd: '/workspace' })).rejects.toThrow(
				/no free port/,
			);
		} finally {
			await sb.destroy();
			// close() is fire-and-forget (returns the server, not a promise); await the
			// actual close so the port is freed before teardown to avoid cross-test flakes.
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
	});

	it('destroy is idempotent when called twice and after never starting', async () => {
		const id = `sb-idempotent-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		const sb = compute.create(id);
		await expect(sb.destroy()).resolves.toBeUndefined();
		await expect(sb.destroy()).resolves.toBeUndefined();
	});

	it('exposePort ignores the app-provided hostname (kernel host is the configured host)', async () => {
		// Documents that the local backend serves the kernel on its own host and does
		// NOT honour the hostname passed for cross-origin isolation (dev-only backend).
		const sb = newSandbox();
		const { url } = await sb.exposePort(2718, { hostname: 'kernels.example.com' });
		expect(url).not.toContain('kernels.example.com');
		expect(url.startsWith('http://localhost:')).toBe(true);
	});
});

describe('LocalCompute registry & teardown', () => {
	it('strict attachment fails missing, never-started, and stopped instances on first use', async () => {
		const id = `sb-connect-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		await expect(compute.connectExisting(id).exec('true')).rejects.toThrow(NotFoundError);
		const sandbox = compute.create(id);
		await expect(compute.connectExisting(id).readFile('/workspace/x')).rejects.toThrow(
			NotFoundError,
		);
		const process = await sandbox.startProcess('sleep 60');
		expect(compute.connectExisting(id)).toBe(sandbox);
		await process.kill();
		await expect.poll(() => compute.listActive()).toEqual([]);
		const stopped = compute.connectExisting(id);
		await expect(stopped.exec('true')).rejects.toThrow(NotFoundError);
		await stopped.destroy();
		await stopped.destroy();
		await expect(compute.connectExisting(id).exec('true')).rejects.toThrow(NotFoundError);
	});

	it('rejects attachment synchronously once disposed', async () => {
		const disposed = new LocalCompute();
		await disposed[Symbol.asyncDispose]();
		expect(() => disposed.connectExisting('sb-disposed' as SandboxId)).toThrow('disposed');
	});

	it('a reconnected instance cannot recreate a removed workspace root', async () => {
		const id = `sb-connect-root-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		const sandbox = compute.create(id);
		await sandbox.writeFiles([{ path: '/workspace/notebook.py', content: 'saved' }]);
		await sandbox.startProcess('sleep 60');
		const connected = compute.connectExisting(id);
		expect(await connected.readFile('/workspace/notebook.py')).toMatchObject({
			success: true,
			content: 'saved',
		});
		const root = path.join(os.tmpdir(), `marimohub-sandbox-${id}`);
		await rm(root, { recursive: true, force: true });
		await expect(connected.exec('true')).rejects.toThrow();
		await expect(access(root)).rejects.toThrow();
		await connected.destroy();
		await connected.destroy();
	});

	it('returns the same instance for the same id', () => {
		const id = `sb-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		expect(compute.create(id)).toBe(compute.create(id));
	});

	it('destroy kills processes and removes the temp root', async () => {
		const id = `sb-destroy-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		const sb = compute.create(id);
		await sb.writeFiles([{ path: '/workspace/notebook.py', content: 'x' }]);
		const proc = await sb.startProcess(SERVER_CMD, { cwd: '/workspace' });
		await proc.waitForPort(2718, { timeout: 15_000 });
		const { url } = await sb.exposePort(2718, { hostname: '' });

		await sb.destroy();

		// Port no longer served.
		await expect(fetch(url)).rejects.toThrow();
	});

	it('destroy terminates a kernel started by the combined supervisor', async () => {
		const id = `sb-launch-destroy-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		const sb = compute.create(id);
		const result = await sb.launchProcess!(SERVER_CMD, {
			cwd: '/workspace',
			port: 2718,
			startupTimeout: 15_000,
		});
		if (!result.success) throw new Error(JSON.stringify(result));
		const { url } = await sb.exposePort(2718, { hostname: '' });

		await sb.destroy();

		await expect(fetch(url)).rejects.toThrow();
	}, 15_000);

	it('proxy is a no-op', async () => {
		expect(await compute.proxy()).toBeNull();
	});

	it('disposes every sandbox and rejects later creates', async () => {
		const local = new LocalCompute();
		try {
			const first = local.create('sb-dispose-first' as SandboxId);
			const second = local.create('sb-dispose-second' as SandboxId);
			const firstProcess = await first.startProcess(SERVER_CMD, { cwd: '/workspace' });
			const secondProcess = await second.startProcess(SERVER_CMD, { cwd: '/workspace' });
			await Promise.all([
				firstProcess.waitForPort(2718, { timeout: 15_000 }),
				secondProcess.waitForPort(2718, { timeout: 15_000 }),
			]);
			const urls = await Promise.all([
				first.exposePort(2718, { hostname: '' }),
				second.exposePort(2718, { hostname: '' }),
			]);

			await local[Symbol.asyncDispose]();
			await expect(local[Symbol.asyncDispose]()).resolves.toBeUndefined();

			for (const { url } of urls) await expect(fetch(url)).rejects.toThrow();
			await expect(first.startProcess(SERVER_CMD)).rejects.toThrow(/destroyed/);
			expect(() => local.create('sb-after-dispose' as SandboxId)).toThrow(/disposed/);
		} finally {
			await local[Symbol.asyncDispose]();
		}
	});
});

describe('LocalCompute listActive', () => {
	it('reports only sandboxes with a live kernel process', async () => {
		// A created-but-not-started sandbox has no live children → not listed.
		const idleId = `sb-idle-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(idleId);
		compute.create(idleId);
		expect((await compute.listActive()).map((s) => s.id)).not.toContain(idleId);

		// A sandbox with a running process IS listed.
		const runningId = `sb-run-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(runningId);
		const sb = compute.create(runningId);
		const proc = await sb.startProcess(SERVER_CMD, { cwd: '/workspace' });
		await proc.waitForPort(2718, { timeout: 15_000 });

		let active = await compute.listActive();
		expect(active.map((s) => s.id)).toContain(runningId);
		expect(active.find((s) => s.id === runningId)?.createdAt).toBeTruthy();

		// After destroy it drops out.
		await sb.destroy();
		active = await compute.listActive();
		expect(active.map((s) => s.id)).not.toContain(runningId);
	});
});

describe('LocalCompute process hygiene', () => {
	it.each([
		{ code: 0, success: true },
		{ code: 7, success: false },
	])(
		'destroy removes descendants after an ordinary exec exits with $code',
		async ({ code, success }) => {
			const ownUid = process.getuid?.();
			if (ownUid === undefined || !Number.isSafeInteger(ownUid) || ownUid < 0)
				throw new Error('POSIX process UID is required for descendant ownership');
			const sb = newSandbox();
			const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
			let witness:
				| Readonly<{ identity: string; pid: number; pgid: number; uid: number }>
				| undefined;
			const observe = async (pid: number) => {
				try {
					const { stdout } = await promisify(execFile)(
						'/bin/ps',
						['-p', String(pid), '-o', 'pid=,pgid=,uid=,lstart=,stat='],
						{ timeout: 1000 },
					);
					const fields = stdout.trim().split(/\s+/);
					if (fields.length !== 9) throw new Error('owned process identity unreadable');
					return {
						identity: fields.slice(0, 8).join(' '),
						uid: Number(fields[2]),
						state: fields[8],
					};
				} catch (error) {
					if ((error as { code?: number }).code === 1) return null;
					throw error;
				}
			};
			const remember = async () => {
				const file = await sb.readFile('descendant.identity');
				if (!file.success) throw new Error('owned descendant witness missing');
				const identity = file.content.trim().split(/\s+/).join(' ');
				const fields = identity.split(' ');
				const pid = Number(fields[0]);
				const pgid = Number(fields[1]);
				const uid = Number(fields[2]);
				const birth = fields.slice(3).join(' ');
				if (
					fields.length !== 8 ||
					!/^[1-9]\d*$/.test(fields[0]) ||
					!/^[1-9]\d*$/.test(fields[1]) ||
					!/^\d+$/.test(fields[2]) ||
					!Number.isSafeInteger(pid) ||
					pid <= 1 ||
					pid === process.pid ||
					!Number.isSafeInteger(pgid) ||
					pgid <= 1 ||
					pgid === process.pid ||
					!Number.isSafeInteger(uid) ||
					uid !== ownUid ||
					!/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d \d{4}$/.test(
						birth,
					)
				) {
					throw new Error('invalid owned descendant witness');
				}
				witness = Object.freeze({ identity, pid, pgid, uid });
			};
			const errors: unknown[] = [];
			try {
				const child =
					"process.on('SIGTERM', () => {}); const fs = require('node:fs'); const cp = require('node:child_process'); const identity = cp.execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'pid=,pgid=,uid=,lstart=']); fs.writeFileSync('descendant.identity.tmp', identity); fs.renameSync('descendant.identity.tmp', 'descendant.identity'); setInterval(() => {}, 1000);";
				const result = await sb.exec(
					`${quote(process.execPath)} -e ${quote(child)} >/dev/null 2>&1 & count=0; while [ ! -s descendant.identity ]; do count=$((count+1)); test "$count" -lt 200 || exit 91; sleep 0.01; done; printf 'ordinary-output'; printf 'ordinary-error' >&2; exit ${code}`,
					{ timeout: 5000 },
				);
				await remember();
				const owned = witness!;
				expectExecResult(result, { success, stdout: 'ordinary-output', stderr: 'ordinary-error' });
				await sb.destroy();
				await expect
					.poll(
						async () => {
							const current = await observe(owned.pid);
							if (current && (current.identity !== owned.identity || current.uid !== ownUid))
								throw new Error('owned descendant identity changed');
							return current !== null && !current.state.startsWith('Z');
						},
						{ timeout: 1000, interval: 20 },
					)
					.toBe(false);
			} catch (error) {
				errors.push(error);
			}
			try {
				if (!witness) await remember();
				const owned = witness!;
				const current = await observe(owned.pid);
				if (current && !current.state.startsWith('Z')) {
					if (
						current.identity !== owned.identity ||
						current.uid !== owned.uid ||
						current.uid !== ownUid
					)
						throw new Error('owned descendant identity changed before cleanup');
					process.kill(owned.pid, 'SIGKILL');
					await expect
						.poll(
							async () => {
								const remaining = await observe(owned.pid);
								if (
									remaining &&
									(remaining.identity !== owned.identity || remaining.uid !== ownUid)
								)
									throw new Error('owned descendant identity changed after cleanup');
								return remaining !== null && !remaining.state.startsWith('Z');
							},
							{ timeout: 1000, interval: 20 },
						)
						.toBe(false);
				}
			} catch (error) {
				errors.push(error);
			}
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1)
				throw new AggregateError(errors, 'Descendant check and cleanup failed');
		},
	);

	it('execStream does not deadlock when the command floods stderr', async () => {
		const sb = newSandbox();
		const stream = await sb.execStream(
			`node -e "process.stderr.write('e'.repeat(256 * 1024)); process.stdout.write('done')"`,
		);
		expect(await new Response(stream).text()).toBe('done');
	}, 15_000);

	it('destroy kills a live execStream child', async () => {
		const sb = newSandbox();
		const stream = await sb.execStream('sleep 30');
		const drained = new Response(stream).text();
		await sb.destroy();
		await expect(drained).resolves.toBe('');
	}, 10_000);

	it('cancelling an execStream kills the child', async () => {
		const sb = newSandbox();
		const stream = await sb.execStream('echo $$ > direct.pid; sleep 30');
		const pid = await waitForPid(sb, 'direct.pid');
		expect(processIsAlive(pid)).toBe(true);
		await stream.cancel();
		await expect.poll(() => processIsAlive(pid), { timeout: 5000, interval: 20 }).toBe(false);
	}, 10_000);

	it('cancelling an execStream reader kills the process group', async () => {
		const sb = newSandbox();
		const stream = await sb.execStream('sleep 30 & echo $! > descendant.pid; wait');
		const reader = stream.getReader();
		const pid = await waitForPid(sb, 'descendant.pid');
		expect(processIsAlive(pid)).toBe(true);
		await reader.cancel();
		await expect.poll(() => processIsAlive(pid), { timeout: 5000, interval: 20 }).toBe(false);
	}, 10_000);

	it('exec retains only the trailing output', async () => {
		const sb = newSandbox();
		const res = await sb.exec(`node -e "process.stdout.write('a'.repeat(300 * 1024))"`);
		expect(res.success).toBe(true);
		expect(res.stdout.length).toBeLessThanOrEqual(64 * 1024);
		expect(res.stdout.endsWith('a')).toBe(true);
	});

	it('exec decodes multi-byte UTF-8 split across chunks', async () => {
		const sb = newSandbox();
		const res = await sb.exec(
			`node -e "process.stdout.write(Buffer.from([0xc3])); setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 100)"`,
		);
		expect(res.success).toBe(true);
		expect(res.stdout).toBe('é');
	});

	it('startProcess logs are capped to the trailing output', async () => {
		const sb = newSandbox();
		const proc = await sb.startProcess(
			`node -e "process.stdout.write('b'.repeat(300 * 1024)); setInterval(() => {}, 1000)"`,
			{ cwd: '/workspace' },
		);
		let logs = { stdout: '', stderr: '' };
		for (let i = 0; i < 50; i++) {
			logs = await proc.getLogs();
			if (logs.stdout.length > 0) break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(logs.stdout.length).toBeGreaterThan(0);
		expect(logs.stdout.length).toBeLessThanOrEqual(64 * 1024);
		await proc.kill();
	});

	it('destroy evicts the instance so the id maps to a fresh one', async () => {
		const id = `sb-evict-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		const sb = compute.create(id);
		expect(compute.create(id)).toBe(sb);
		await sb.destroy();
		expect(compute.create(id)).not.toBe(sb);
	});

	it('a stale destroy does not evict a replacement instance', async () => {
		const id = `sb-stale-${Math.random().toString(36).slice(2, 10)}` as SandboxId;
		created.push(id);
		const first = compute.create(id);
		await first.destroy();
		const second = compute.create(id);
		await first.destroy();
		expect(compute.create(id)).toBe(second);
	});
});

computeContract('LocalCompute', () => new LocalCompute(), {
	mountFallsBack: true,
	secondaryPort: 8443,
	semantics: {
		failingCommand: 'false',
		absentFile: { path: '/workspace/contract-absent.txt', code: 'NOT_FOUND' },
		hiddenFiles: {
			dir: '/workspace',
			seed: (inst) =>
				inst.writeFiles([
					{ path: `/workspace/${CONTRACT_VISIBLE_FILE}`, content: 'v' },
					{ path: `/workspace/${CONTRACT_HIDDEN_FILE}`, content: 'h' },
				]),
		},
		launch: {
			port: CONTRACT_LAUNCH_LOCAL_PORT,
			shortStartupTimeout: 100,
			commands: {
				ready: serverCmdOn(CONTRACT_LAUNCH_LOCAL_PORT),
				neverReady: 'sleep 30',
				failingSetup: `printf '%s' '${CONTRACT_LAUNCH_SETUP_OUTPUT}' >&2; exit ${CONTRACT_LAUNCH_SETUP_EXIT_CODE}`,
				hangingSetup: 'sleep 30',
			},
		},
		envProbe: (name) => `printenv ${name}`,
		preexistingEnv: {
			name: 'MH_CONTRACT_ENV_PREEXISTING',
			value: 'host',
			setup: async () => {
				const previous = process.env.MH_CONTRACT_ENV_PREEXISTING;
				process.env.MH_CONTRACT_ENV_PREEXISTING = 'host';
				return () => {
					if (previous === undefined) delete process.env.MH_CONTRACT_ENV_PREEXISTING;
					else process.env.MH_CONTRACT_ENV_PREEXISTING = previous;
				};
			},
		},
	},
});

afterAll(async () => {
	await new LocalCompute().create(CONTRACT_SANDBOX_ID).destroy();
});

describe('bounded artifact reads', () => {
	it.each([Number.NaN, Infinity, -Infinity, -1, 0.5])(
		'rejects an invalid output cap before executing: %s',
		async (maxOutputBytes) => {
			const sandbox = newSandbox();
			await expect(
				sandbox.exec('touch /workspace/invalid-cap-ran', { maxOutputBytes }),
			).rejects.toThrow('byte limit');
			expectFileResult(await sandbox.readFile('/workspace/invalid-cap-ran'), {
				success: false,
				error: { code: 'NOT_FOUND' },
			});
		},
	);

	it.each(["quote'file", 'spaces and $dollars', 'line\nbreak', 'unicodé'])(
		'reads literal filenames safely: %s',
		async (name) => {
			const sb = newSandbox();
			const filename = `/workspace/${name}`;
			await sb.writeFiles([{ path: filename, content: 'ok' }]);
			expectFileResult(await sb.readFileBounded!(filename, { maxBytes: 2, timeoutMs: 2000 }), {
				success: true,
				content: 'b2s=',
				encoding: 'base64',
			});
		},
	);

	it('accepts an empty file with a zero-byte budget and refuses missing files and directories', async () => {
		const sb = newSandbox();
		await sb.writeFiles([{ path: '/workspace/empty', content: '' }]);
		const options = { maxBytes: 0, timeoutMs: 2000 };
		expectFileResult(await sb.readFileBounded!('/workspace/empty', options), {
			success: true,
			content: '',
			encoding: 'base64',
		});
		expectFileResult(await sb.readFileBounded!('/workspace', options), {
			success: false,
			error: expect.objectContaining({ code: 'READ_FAILED', reason: 'not_regular' }),
		});
		for (const path of ['/workspace/missing', '/workspace/missing/parent/file'])
			expectFileResult(await sb.readFileBounded!(path, options), {
				success: false,
				error: expect.objectContaining({ code: 'NOT_FOUND', reason: 'not_found' }),
			});
	});

	it('preserves binary contents and rejects oversize files, links, and FIFOs', async () => {
		const sb = newSandbox();
		await sb.writeFiles([{ path: '/workspace/file.bin', content: new Uint8Array([0, 255, 1]) }]);
		const options = { maxBytes: 3, timeoutMs: 2000 };
		expect(await sb.readFileBounded!('/workspace/file.bin', options)).toEqual({
			success: true,
			content: 'AP8B',
			encoding: 'base64',
		});
		expectFileResult(
			await sb.readFileBounded!('/workspace/file.bin', { ...options, maxBytes: 2 }),
			{
				success: false,
				error: expect.objectContaining({ code: 'READ_FAILED', reason: 'size_limit' }),
			},
		);
		expectExecResult(
			await sb.exec(
				'ln -s file.bin /workspace/link && ln -s missing /workspace/dangling && mkfifo /workspace/pipe && mkdir /workspace/dir && ln -s dir /workspace/dir-link',
			),
			{ success: true },
		);
		await sb.writeFiles([{ path: '/workspace/dir/file', content: 'ok' }]);
		for (const name of ['link', 'dangling', 'pipe', 'dir-link/file', 'file.bin/child'])
			expectFileResult(await sb.readFileBounded!(`/workspace/${name}`, options), {
				success: false,
				error: expect.objectContaining({ code: 'READ_FAILED' }),
			});
	}, 20_000);

	it('distinguishes permission errors from missing notebooks', async (context) => {
		if (process.getuid?.() === 0) context.skip('Root bypasses file permissions');
		const sb = newSandbox();
		await sb.writeFiles([{ path: '/workspace/private.py', content: 'private notebook' }]);
		expectExecResult(await sb.exec('chmod 000 /workspace/private.py'), { success: true });
		try {
			const result = await sb.readFileBounded!('/workspace/private.py', {
				maxBytes: 100,
				timeoutMs: 2000,
			});
			expectFileResult(result, {
				success: false,
				content: '',
				error: expect.objectContaining({
					code: 'READ_FAILED',
					reason: 'permission_denied',
					exec_code: 'COMMAND_FAILED',
					stdout_bytes: 0,
				}),
			});
			expect(JSON.stringify(result)).not.toContain('private notebook');
		} finally {
			await sb.exec('chmod 600 /workspace/private.py');
		}
	});

	it.each(['../outside', '/workspace/../../outside'])(
		'returns a refusal for a path outside the sandbox: %s',
		async (filename) => {
			expectFileResult(
				await newSandbox().readFileBounded!(filename, { maxBytes: 10, timeoutMs: 100 }),
				{ success: false, error: { code: 'READ_FAILED' } },
			);
		},
	);
});

it('keeps agent home files inside the local sandbox and exposes them through HOME', async () => {
	const sandbox = newSandbox();
	const home = await sandbox.getHomeDirectory?.();
	expect(home).toBe('/home/appuser');
	await sandbox.writeFiles([{ path: `${home}/.claude/CLAUDE.md`, content: 'Use polars.' }]);
	expectExecResult(await sandbox.exec('cat "$HOME/.claude/CLAUDE.md"'), { stdout: 'Use polars.' });
	expectExecResult(await sandbox.exec(`printf '%s' "$HOME"`), {
		stdout: sandbox.resolveProcessPath?.(home!),
	});
});
