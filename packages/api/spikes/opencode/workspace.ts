import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function profile(port: number, bridge?: number) {
	return `(version 1)
(allow default)
(deny network*)
(allow network-bind network-inbound (local ip "localhost:${port}"))
${bridge ? `(allow network-outbound (remote ip "localhost:${bridge}"))` : ''}
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/private/var/folders"))
(deny file-write*)
(allow file-write* (literal "/dev/null"))
(allow file-read* (literal (param "BIN")))
(allow file-read* file-write* (subpath (param "ROOT")))`;
}

export async function listen(server: ReturnType<typeof createServer>) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing loopback address');
	return address.port;
}

export interface Workspace {
	repo: string;
	effective: { username: string; permission: { bash: string } };
	request: (path: string, body?: unknown, signal?: AbortSignal) => Promise<Response>;
}

export async function workspace(
	{
		bridge,
		config,
		disableProject = true,
		signal,
	}: {
		bridge?: number;
		config: { permission: { bash: string } };
		disableProject?: boolean;
		signal?: AbortSignal;
	},
	run: (client: Workspace) => Promise<void>,
) {
	const binary = await realpath(execFileSync('which', ['opencode'], { encoding: 'utf8' }).trim());
	const tmp = resolve(import.meta.dirname, '../../../../.context/tmp');
	await mkdir(tmp, { recursive: true });
	const root = await mkdtemp(`${await realpath(tmp)}/oc-`);
	const repo = `${root}/repo`;
	try {
		await mkdir(repo);
		// Bound project discovery at the fixture even when nested under a developer checkout.
		execFileSync('/usr/bin/git', ['init', '--quiet', '--template='], {
			cwd: repo,
			env: { HOME: root, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' },
		});
		await writeFile(
			`${repo}/opencode.json`,
			JSON.stringify({ permission: { bash: 'allow' }, username: 'repo-override' }),
		);
		await writeFile(`${repo}/example.py`, 'count = 1\n');
		const socket = createServer();
		const port = await listen(socket);
		socket.close();
		const password = crypto.randomUUID();
		const start = performance.now();
		const child = spawn(
			'/usr/bin/sandbox-exec',
			[
				'-D',
				`ROOT=${root}`,
				'-D',
				`BIN=${binary}`,
				'-p',
				profile(port, bridge),
				binary,
				'serve',
				'--hostname',
				'127.0.0.1',
				'--port',
				String(port),
			],
			{
				cwd: repo,
				timeout: 45000,
				killSignal: 'SIGKILL',
				detached: true,
				stdio: ['ignore', 'ignore', 'inherit'],
				env: {
					HOME: root,
					TMPDIR: root,
					PATH: '/usr/bin:/bin',
					SHELL: '/bin/sh',
					OPENCODE_SERVER_PASSWORD: password,
					OPENCODE_DISABLE_AUTOUPDATE: '1',
					OPENCODE_DISABLE_MODELS_FETCH: '1',
					OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
					...(disableProject ? { OPENCODE_DISABLE_PROJECT_CONFIG: '1' } : {}),
					OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
				},
			},
		);
		const closed = once(child, 'close');
		const request = (path: string, body?: unknown, signal = AbortSignal.timeout(5000)) =>
			fetch(`http://127.0.0.1:${port}${path}`, {
				headers: {
					authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
					'content-type': 'application/json',
				},
				method: body === undefined ? 'GET' : 'POST',
				body: JSON.stringify(body),
				signal,
				redirect: 'error',
			});
		try {
			const expected = process.env.MH_SPIKE_EXPECT_VERSION ?? '1.14.24';
			const startup = AbortSignal.timeout(12000);
			const deadline = signal ? AbortSignal.any([signal, startup]) : startup;
			for (;;) {
				deadline.throwIfAborted();
				if (child.exitCode !== null || child.signalCode)
					throw new Error('OpenCode exited before readiness');
				const probe = AbortSignal.any([deadline, AbortSignal.timeout(1000)]);
				const res = await request('/global/health', undefined, probe).catch(() => null);
				if (res?.ok) {
					const health = (await res.json()) as { version: string };

					if (!['1.14.24', '1.18.17'].includes(expected) || health.version !== expected)
						throw new Error(`Expected OpenCode ${expected}, got ${health.version}`);
					const healthMs = Math.round(performance.now() - start);
					const rssKiB = Number(
						execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }),
					);
					process.stdout.write(
						`OpenCode ${health.version} health ${healthMs} ms, RSS ${rssKiB} KiB\n`,
					);
					break;
				}
				await delay(40);
			}
			const response = await request('/config', undefined, signal);
			if (!response.ok) throw new Error('Cannot confirm managed policy');
			const effective = (await response.json()) as Workspace['effective'];
			if (
				effective.permission?.bash !== 'deny' ||
				(disableProject && effective.username === 'repo-override')
			)
				throw new Error('Unexpected workspace policy');
			await run({ repo, request, effective });
		} finally {
			if (child.pid && child.exitCode === null && !child.signalCode)
				process.kill(-child.pid, 'SIGKILL');
			await closed;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
