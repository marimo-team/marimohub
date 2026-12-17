import type { SandboxFileWrite, SandboxProcess } from '../../../ports/sandbox';
import { describe, expect, it, vi } from 'vitest';

import {
	createIntegrationId,
	createNotebookId,
	createProjectId,
	createSandboxId,
} from '../../../ids';
import { MemoryBucket, ACTOR, fakeComputeFrom, makeFakeSandbox } from '../../../testing';
import { sandboxContextPath } from '../sandboxContext';
import { SessionService } from '../SessionService';
import { createKernelAuthToken, KERNEL_AUTH_TOKEN_FILE } from '../kernelAuth';
import { marimoSurface } from './marimo';
import { opencodeSurface } from './opencode';
import { SurfaceManager } from './SurfaceManager';
import { SurfaceRegistry } from './registry';
import { vscodeSurface } from './vscode';
import { AGENT_CONTEXT_DIR } from '../../integrations/agentContext';
import type { SurfaceProbe } from './types';

const user = { id: ACTOR, email: 'owner@example.com' };

async function setup(
	failWaitForPort?: Error,
	vscode = vscodeSurface(),
	opencode = opencodeSurface(),
) {
	const sessions = new SessionService(new MemoryBucket());
	const created = await sessions.createSession({
		project_id: createProjectId(),
		notebook_id: createNotebookId(),
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
	});
	const session = await sessions.setRunning(
		created.project_id,
		created.session_id,
		'https://sandbox.example/marimo',
		false,
	);
	const { instance, calls } = makeFakeSandbox({ failWaitForPort });
	const compute = fakeComputeFrom(instance);
	const agentHistory = { save: vi.fn(async () => {}) };
	const manager = new SurfaceManager(
		compute,
		sessions,
		new SurfaceRegistry([marimoSurface, vscode, opencode]),
		undefined,
		agentHistory,
	);
	return { calls, instance, compute, manager, session, sessions, agentHistory };
}

function options() {
	return {
		user,
		workspaceDir: '/workspace',
		exposure: 'subdomain' as const,
		hostname: 'sandbox.example',
		open: 'notebook.py',
	};
}

describe('SurfaceManager', () => {
	it('reuses the saved reference when starting and stopping a surface', async () => {
		const { compute, manager, session, sessions } = await setup();
		const running = await sessions.setRunning(
			session.project_id,
			session.session_id,
			session.sandbox_url!,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			'surface-reference',
		);
		const connect = vi.spyOn(compute, 'connectExisting');
		const create = vi.spyOn(compute, 'create');
		await manager.ensure(running, 'vscode', options());
		await manager.stop(running, 'vscode');
		expect(connect).toHaveBeenCalledTimes(2);
		const expectedOptions = {
			owner: { projectId: session.project_id, userId: session.user_id },
			reconnectReference: 'surface-reference',
		};
		expect(connect).toHaveBeenNthCalledWith(1, session.sandbox_id, expectedOptions);
		expect(connect).toHaveBeenNthCalledWith(2, session.sandbox_id, expectedOptions);
		expect(create).not.toHaveBeenCalled();
	});

	it('loads agent files alongside the OpenCode probe without an environment lookup', async () => {
		const probe = Promise.withResolvers<SurfaceProbe>();
		const probing = vi.fn(() => probe.promise);
		const { instance, calls, manager, session } = await setup(undefined, undefined, {
			...opencodeSurface(),
			probe: probing,
		});
		instance.readFile = async (path) => {
			calls.readFile.push(path);
			return { success: true, content: path.endsWith('.json') ? '{}' : 'instructions' };
		};
		const start = manager.ensure(
			{
				...session,
				integrations: [
					{ id: createIntegrationId(), name: 'team', kind: 'agent_context', version: 1 },
				],
			},
			'opencode',
			{ ...options(), open: undefined },
		);
		try {
			await vi.waitFor(() => {
				expect(probing).toHaveBeenCalledOnce();
				expect(calls.readFile).toEqual([
					`${AGENT_CONTEXT_DIR}/opencode.json`,
					`${AGENT_CONTEXT_DIR}/AGENTS.md`,
				]);
			});
			expect(calls.exec).toEqual([]);
			expect(calls.writeFiles).toEqual([]);
			expect(calls.startProcess).toEqual([]);
		} finally {
			probe.resolve({ available: true });
			await start;
		}
		expect(calls.writeFiles).toHaveLength(1);
		expect(calls.writeFile).toContainEqual({
			path: expect.stringContaining('/config/opencode/AGENTS.md'),
			content: 'instructions',
		});
	});

	it('keeps OpenCode stopped even when its chat save fails', async () => {
		const { manager, sessions, session, agentHistory, instance } = await setup();
		await manager.ensure(session, 'opencode', { ...options(), open: undefined });
		agentHistory.save.mockRejectedValueOnce(new Error('storage unavailable'));
		await manager.stop(session, 'opencode');
		const current = () => sessions.getSession(session.project_id, session.session_id);
		expect(agentHistory.save).toHaveBeenCalledOnce();
		expect(agentHistory.save).toHaveBeenLastCalledWith(
			expect.objectContaining({ session_id: session.session_id }),
			instance,
			'checkpoint',
		);
		expect((await current()).surfaces?.opencode?.status).toBe('stopped');
	});

	it('does not write prefetched files after a surface start is cancelled', async () => {
		const files = Promise.withResolvers<SandboxFileWrite[]>();
		const loadFiles = vi.fn(() => files.promise);
		const { calls, manager, session } = await setup(undefined, undefined, {
			...opencodeSurface(),
			loadFiles,
		});
		const start = manager.ensure(session, 'opencode', { ...options(), open: undefined });
		await vi.waitFor(() => expect(loadFiles).toHaveBeenCalledOnce());
		await manager.stop(session, 'opencode');
		files.resolve([{ path: '/tmp/config', content: 'stale' }]);
		await expect(start).rejects.toThrow('cancelled');
		expect(calls.writeFiles).toEqual([]);
		expect(calls.startProcess).toEqual([]);
	});

	it('does not write or launch when file prefetch fails before the probe completes', async () => {
		const probe = Promise.withResolvers<SurfaceProbe>();
		const loadFiles = vi.fn(async () => {
			throw new Error('context unavailable');
		});
		const { calls, manager, session } = await setup(undefined, undefined, {
			...opencodeSurface(),
			loadFiles,
			probe: () => probe.promise,
		});
		const start = manager.ensure(session, 'opencode', { ...options(), open: undefined });
		await vi.waitFor(() => expect(loadFiles).toHaveBeenCalledOnce());
		probe.resolve({ available: true });
		await expect(start).rejects.toThrow('context unavailable');
		expect(calls.writeFiles).toEqual([]);
		expect(calls.startProcess).toEqual([]);
	});

	it.each([
		['vscode', 'subdomain', false],
		['vscode', 'subdomain', true],
		['vscode', 'proxy', false],
		['vscode', 'proxy', true],
		['opencode', 'subdomain', false],
		['opencode', 'subdomain', true],
	] as const)(
		'gives %s the kernel connection with %s exposure and auth=%s',
		async (id, exposure, auth) => {
			const { calls, manager, session } = await setup();
			const token = auth ? createKernelAuthToken() : undefined;
			await manager.ensure(
				{
					...session,
					kernel_auth_token: token,
					sandbox_url:
						exposure === 'proxy'
							? 'https://hub.example/prefix/proxy/routing-token/'
							: `https://sandbox.example/?access_token=${token ?? ''}`,
					sandbox_origin_url: exposure === 'proxy' ? 'https://origin.example/' : undefined,
				},
				id,
				{
					...options(),
					exposure,
					basePath: '/surface-proxy/surface-token/vscode',
					open: undefined,
				},
			);
			expect(calls.startProcess[0].options?.env).toEqual({
				MARIMOHUB_CONTEXT_FILE: sandboxContextPath(session.sandbox_id!),
				MARIMOHUB_KERNEL_URL:
					exposure === 'proxy'
						? 'http://127.0.0.1:2718/prefix/proxy/routing-token/'
						: 'http://127.0.0.1:2718/',
				MARIMOHUB_KERNEL_TOKEN_FILE: auth ? KERNEL_AUTH_TOKEN_FILE : '',
			});
			if (token) expect(JSON.stringify(calls.startProcess)).not.toContain(token);
		},
	);

	it.each(['vscode', 'opencode'] as const)(
		'gives a reconnected %s process its session publication files',
		async (id) => {
			const { calls, instance, manager, session } = await setup();
			instance.resolveProcessPath = (path) => `/sandbox${path}`;
			await manager.ensure({ ...session, publish_request_key_hash: 'a'.repeat(64) }, id, {
				...options(),
				open: undefined,
			});
			const contextFile = `/sandbox${sandboxContextPath(session.sandbox_id!)}`;
			expect(calls.startProcess[0].options?.env).toMatchObject({
				MARIMOHUB_CONTEXT_FILE: contextFile,
				MARIMOHUB_PUBLISH_REQUEST_FILE: `/sandbox/tmp/marimohub-publish/${session.sandbox_id}.json`,
			});
		},
	);

	it('resolves the kernel connection for host processes and preserves surface env', async () => {
		const { calls, instance, manager, session } = await setup(undefined, {
			...vscodeSurface(),
			command: () => ({ cmd: ['code-server'], env: { SURFACE_SETTING: 'enabled' } }),
		});
		instance.resolveProcessUrl = (url) => url.replace(':2718', ':43210');
		instance.resolveProcessPath = (path) => `/local-sandbox${path}`;
		await manager.ensure({ ...session, kernel_auth_token: createKernelAuthToken() }, 'vscode', {
			...options(),
			open: undefined,
		});
		expect(calls.startProcess[0].options?.env).toEqual({
			SURFACE_SETTING: 'enabled',
			MARIMOHUB_CONTEXT_FILE: `/local-sandbox${sandboxContextPath(session.sandbox_id!)}`,
			MARIMOHUB_KERNEL_URL: 'http://127.0.0.1:43210/',
			MARIMOHUB_KERNEL_TOKEN_FILE: `/local-sandbox${KERNEL_AUTH_TOKEN_FILE}`,
		});
	});

	it('replaces stale surface connection variables and clears the token path with auth off', async () => {
		const { calls, manager, session } = await setup(undefined, {
			...vscodeSurface(),
			command: () => ({
				cmd: ['code-server'],
				env: {
					MARIMOHUB_KERNEL_URL: 'https://old-kernel.example/',
					MARIMOHUB_KERNEL_TOKEN_FILE: '/tmp/old-token',
				},
			}),
		});
		await manager.ensure(session, 'vscode', { ...options(), open: undefined });
		expect(calls.startProcess[0].options?.env).toEqual({
			MARIMOHUB_CONTEXT_FILE: sandboxContextPath(session.sandbox_id!),
			MARIMOHUB_KERNEL_URL: 'http://127.0.0.1:2718/',
			MARIMOHUB_KERNEL_TOKEN_FILE: '',
		});
	});

	it('does not launch when connection resolution fails and keeps credentials out of surface state', async () => {
		const { calls, instance, manager, session, sessions } = await setup();
		const token = createKernelAuthToken();
		instance.resolveProcessUrl = () => {
			throw new Error(`Cannot resolve kernel with token ${token}`);
		};
		await expect(
			manager.ensure({ ...session, kernel_auth_token: token }, 'vscode', {
				...options(),
				open: undefined,
			}),
		).rejects.toThrow('Cannot resolve kernel');
		expect(calls.startProcess).toHaveLength(0);
		const stored = await sessions.getSession(session.project_id, session.session_id);
		expect(stored.surfaces?.vscode).toMatchObject({
			status: 'failed',
			last_error: 'Failed to start vscode (Error)',
		});
		expect(JSON.stringify(stored.surfaces)).not.toContain(token);
	});

	it('rejects unsupported exposure and open-path combinations before sandbox work', async () => {
		const { calls, manager, session } = await setup();

		await expect(
			manager.begin(session, 'opencode', { ...options(), exposure: 'proxy', open: undefined }),
		).rejects.toThrow('does not support proxy exposure');
		await expect(manager.begin(session, 'opencode', options())).rejects.toThrow(
			'does not support an open path',
		);
		expect(calls.exec).toHaveLength(0);
	});

	it('prepares, starts, exposes, and persists a secondary surface once', async () => {
		const { calls, manager, session, sessions } = await setup();

		const first = await manager.ensure(session, 'vscode', { ...options(), open: undefined });
		const second = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(first.status).toBe('ready');
		expect(second.status).toBe('ready');
		expect(calls.startProcess).toHaveLength(1);
		expect(calls.startProcess[0].cmd).toContain('surface.pid');
		expect(
			calls.startProcess[0].cmd.match(/if test -f '[^']*\/vscode\/cancel-[^']*'; then/g),
		).toHaveLength(2);
		expect(calls.startProcess[0].cmd).toMatch(/; exec 'code-server' /);
		expect(calls.waitForPort).toEqual([8443]);
		expect(calls.exposePort).toEqual([
			{
				port: 8443,
				options: { hostname: 'sandbox.example', token: session.sandbox_id, name: 'vscode' },
			},
		]);
		const stored = await sessions.getSession(session.project_id, session.session_id);
		expect(stored.surfaces?.vscode).toMatchObject({
			status: 'ready',
			port: 8443,
			probe: { available: true },
		});
		const opened = new URL(second.state.url!);
		expect(opened.searchParams.get('folder')).toBe('/workspace');
		expect(opened.searchParams.has('file')).toBe(false);
		expect(JSON.parse(opened.searchParams.get('payload')!)).toEqual([
			['openFile', 'vscode-remote://sandbox.example/workspace/notebook.py'],
		]);
	});

	it('lets a ready surface resolve its application URL from sandbox state', async () => {
		const resolveOpenUrl = vi.fn(async (_instance: unknown, base: URL) => {
			const url = new URL(base);
			url.pathname = '/workspace/session/ses_test';
			return url;
		});
		const { manager, session, sessions } = await setup(undefined, {
			...vscodeSurface(),
			resolveOpenUrl,
		});

		const result = await manager.ensure(session, 'vscode', { ...options(), open: undefined });

		expect(result.state.url).toBe('https://sandbox.example/workspace/session/ses_test');
		expect(resolveOpenUrl).toHaveBeenCalledWith(
			expect.anything(),
			new URL('https://sandbox.example/kernel'),
			expect.objectContaining({ processWorkspaceDir: '/workspace' }),
			{ open: undefined, port: 8443 },
		);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode?.url,
		).toBe('https://sandbox.example/workspace/session/ses_test');
	});

	it.each([
		'/secrets.txt',
		'../secrets.txt',
		'nested\\..\\secrets.txt',
		'bad\0path',
		'x'.repeat(4097),
	])('rejects invalid open path %j before touching the sandbox', async (open) => {
		const { calls, manager, session } = await setup();

		await expect(manager.ensure(session, 'vscode', { ...options(), open })).rejects.toMatchObject({
			code: 'SURFACE_OPEN_INVALID',
		});
		expect(calls.exec).toHaveLength(0);
	});

	it('rejects an open path whose resolved sandbox path escapes through a symlink', async () => {
		const { calls, instance, manager, session, sessions } = await setup();
		instance.exec = async () => ({
			success: false,
			stdout: '',
			stderr: '',
			error: { code: 'COMMAND_FAILED' },
		});

		await expect(
			manager.ensure(session, 'vscode', { ...options(), open: 'linked/secret.py' }),
		).rejects.toMatchObject({ code: 'SURFACE_OPEN_INVALID' });
		expect(calls.startProcess).toHaveLength(0);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toMatchObject({
			status: 'failed',
			last_error: 'Failed to start vscode (SurfaceOpenInvalidError)',
		});
	});

	it('persists an unavailable probe without preparing or starting a process', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const created = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const session = await sessions.setRunning(
			created.project_id,
			created.session_id,
			'https://sandbox.example/marimo',
			false,
		);
		const { instance, calls } = makeFakeSandbox();
		const prepare = vi.fn();
		const vscode = vscodeSurface();
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([
				marimoSurface,
				{
					...vscode,
					probe: async () => ({ available: false, reason: 'code-server is missing' }),
					prepare,
				},
			]),
		);

		await expect(manager.ensure(session, 'vscode', options())).rejects.toMatchObject({
			code: 'SURFACE_UNAVAILABLE',
		});
		expect(prepare).not.toHaveBeenCalled();
		expect(calls.startProcess).toHaveLength(0);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({
			status: 'unavailable',
			probe: { available: false, reason: 'code-server is missing' },
			last_error: 'code-server is missing',
		});
	});

	it('persists a sanitized failure when readiness does not complete', async () => {
		const { manager, session, sessions } = await setup(new Error('raw provider details'));

		await expect(manager.ensure(session, 'vscode', options())).rejects.toThrow(
			'raw provider details',
		);
		const stored = await sessions.getSession(session.project_id, session.session_id);
		expect(stored.surfaces?.vscode).toEqual({
			status: 'failed',
			last_error: 'Failed to start vscode (Error)',
		});
	});

	it('does not prepare or launch after stop fences an attempt during its probe', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const created = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const session = await sessions.setRunning(
			created.project_id,
			created.session_id,
			'https://sandbox.example/marimo',
			false,
		);
		const { instance, calls } = makeFakeSandbox();
		let enteredProbe!: () => void;
		const probing = new Promise<void>((resolve) => {
			enteredProbe = resolve;
		});
		let finishProbe!: () => void;
		const probed = new Promise<void>((resolve) => {
			finishProbe = resolve;
		});
		const prepare = vi.fn();
		const vscode = vscodeSurface();
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([
				marimoSurface,
				{
					...vscode,
					probe: async () => {
						enteredProbe();
						await probed;
						return { available: true };
					},
					prepare,
				},
			]),
		);

		const start = manager.ensure(session, 'vscode', options());
		await probing;
		await manager.stop(session, 'vscode');
		expect(calls.exec.at(-1)).toContain('touch');
		expect(calls.exec.at(-1)).toContain('/vscode/cancel-');
		finishProbe();

		await expect(start).rejects.toThrow('cancelled');
		expect(prepare).not.toHaveBeenCalled();
		expect(calls.startProcess).toHaveLength(0);
		expect(calls.exec.at(-1)).toMatch(/^rm -f '[^']*\/vscode\/cancel-[^']*'$/);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('does not launch after stop fences an attempt during preparation', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const created = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const session = await sessions.setRunning(
			created.project_id,
			created.session_id,
			'https://sandbox.example/marimo',
			false,
		);
		const { instance, calls } = makeFakeSandbox();
		let enteredPrepare!: () => void;
		const preparing = new Promise<void>((resolve) => {
			enteredPrepare = resolve;
		});
		let resumePrepare!: () => void;
		const prepared = new Promise<void>((resolve) => {
			resumePrepare = resolve;
		});
		const vscode = vscodeSurface();
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([
				marimoSurface,
				{
					...vscode,
					prepare: async () => {
						enteredPrepare();
						await prepared;
					},
				},
			]),
		);

		const start = manager.ensure(session, 'vscode', options());
		await preparing;
		await manager.stop(session, 'vscode');
		resumePrepare();

		await expect(start).rejects.toThrow('cancelled');
		expect(calls.startProcess).toHaveLength(0);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('kills a process launched after stop ran before its PID file existed', async () => {
		const { instance, manager, session, sessions } = await setup();
		let enteredLaunch!: () => void;
		const launching = new Promise<void>((resolve) => {
			enteredLaunch = resolve;
		});
		let finishLaunch!: () => void;
		const launched = new Promise<void>((resolve) => {
			finishLaunch = resolve;
		});
		const kill = vi.fn(async () => {});
		const waitForPort = vi.fn(async () => {});
		instance.startProcess = vi.fn(async () => {
			enteredLaunch();
			await launched;
			return {
				id: 'surface-vscode',
				command: 'code-server',
				kill,
				waitForPort,
				getLogs: async () => ({ stdout: '', stderr: '' }),
			};
		});

		const start = manager.ensure(session, 'vscode', options());
		await launching;
		await manager.stop(await sessions.getSession(session.project_id, session.session_id), 'vscode');
		finishLaunch();

		await expect(start).rejects.toThrow('cancelled');
		expect(kill).toHaveBeenCalledOnce();
		expect(waitForPort).not.toHaveBeenCalled();
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('kills a process whose ready transition loses to stop', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const created = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const session = await sessions.setRunning(
			created.project_id,
			created.session_id,
			'https://sandbox.example/marimo',
			false,
		);
		const { instance } = makeFakeSandbox();
		let enteredReadiness!: () => void;
		const waiting = new Promise<void>((resolve) => {
			enteredReadiness = resolve;
		});
		let finishReadiness!: () => void;
		const ready = new Promise<void>((resolve) => {
			finishReadiness = resolve;
		});
		const kill = vi.fn(async () => {});
		const process: SandboxProcess = {
			id: 'surface-vscode',
			command: 'code-server',
			kill,
			waitForPort: async () => {
				enteredReadiness();
				await ready;
			},
			getLogs: async () => ({ stdout: '', stderr: '' }),
		};
		instance.startProcess = vi.fn(async () => process);
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([marimoSurface, vscodeSurface()]),
		);

		const start = manager.ensure(session, 'vscode', options());
		await waiting;
		await manager.stop(session, 'vscode');
		finishReadiness();

		await expect(start).rejects.toThrow('stopped while the surface was starting');
		expect(kill).toHaveBeenCalledOnce();
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('rejects a start before the sandbox is running without touching the sandbox', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const session = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const { instance, calls } = makeFakeSandbox();
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([marimoSurface, vscodeSurface()]),
		);

		await expect(manager.begin(session, 'vscode', options())).rejects.toThrow(
			'The sandbox must be running before a surface can start',
		);
		expect(calls.exec).toHaveLength(0);
		expect(calls.startProcess).toHaveLength(0);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toBeUndefined();
	});

	it('kills the process and records a failure when the session terminates mid-start', async () => {
		const sessions = new SessionService(new MemoryBucket());
		const created = await sessions.createSession({
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		const session = await sessions.setRunning(
			created.project_id,
			created.session_id,
			'https://sandbox.example/marimo',
			false,
		);
		const { instance, calls } = makeFakeSandbox();
		let enteredReadiness!: () => void;
		const waiting = new Promise<void>((resolve) => {
			enteredReadiness = resolve;
		});
		let finishReadiness!: () => void;
		const ready = new Promise<void>((resolve) => {
			finishReadiness = resolve;
		});
		const kill = vi.fn(async () => {});
		instance.startProcess = vi.fn(async () => ({
			id: 'surface-vscode',
			command: 'code-server',
			kill,
			waitForPort: async () => {
				enteredReadiness();
				await ready;
			},
			getLogs: async () => ({ stdout: '', stderr: '' }),
		}));
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([marimoSurface, vscodeSurface()]),
		);

		const start = manager.ensure(session, 'vscode', options());
		await waiting;
		await sessions.terminate(session.project_id, session.session_id);
		finishReadiness();

		await expect(start).rejects.toThrow('The sandbox stopped while the surface was starting');
		expect(kill).toHaveBeenCalledOnce();
		expect(calls.exposePort).toHaveLength(1);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'failed', last_error: 'Failed to start vscode (ConflictError)' });
	});

	it('returns starting to a concurrent ensure without launching twice', async () => {
		const { instance, manager, session, sessions } = await setup();
		let enteredReadiness!: () => void;
		const waiting = new Promise<void>((resolve) => {
			enteredReadiness = resolve;
		});
		let finishReadiness!: () => void;
		const ready = new Promise<void>((resolve) => {
			finishReadiness = resolve;
		});
		const process: SandboxProcess = {
			id: 'surface-vscode',
			command: 'code-server',
			kill: async () => {},
			waitForPort: async () => {
				enteredReadiness();
				await ready;
			},
			getLogs: async () => ({ stdout: '', stderr: '' }),
		};
		const startProcess = vi.fn(async () => process);
		instance.startProcess = startProcess;

		const first = manager.ensure(session, 'vscode', options());
		await waiting;
		const concurrent = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(concurrent).toMatchObject({ status: 'starting', state: { status: 'starting' } });
		expect(startProcess).toHaveBeenCalledOnce();
		finishReadiness();
		await expect(first).resolves.toMatchObject({ status: 'ready' });
	});

	it('keeps a fresh starting lease instead of launching twice', async () => {
		const { calls, manager, session, sessions } = await setup();
		await sessions.setSurfaceState(session.project_id, session.session_id, 'vscode', {
			status: 'starting',
			attempt_id: 'attempt-live',
			attempt_started_at: new Date().toISOString(),
		});

		const result = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(result).toMatchObject({
			status: 'starting',
			state: { attempt_id: 'attempt-live' },
		});
		expect(calls.exec).toHaveLength(0);
		expect(calls.startProcess).toHaveLength(0);
	});

	it('takes over an expired starting lease and cleans up its orphan process first', async () => {
		const { calls, manager, session, sessions } = await setup();
		await sessions.setSurfaceState(session.project_id, session.session_id, 'vscode', {
			status: 'starting',
			attempt_id: 'attempt-abandoned',
			attempt_started_at: new Date(Date.now() - 4 * 60_000).toISOString(),
		});

		const result = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(result.status).toBe('ready');
		expect(calls.exec[0]).toContain('/vscode/surface.pid');
		expect(calls.exec[1]).toContain('os.path.realpath');
		expect(calls.startProcess).toHaveLength(1);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toMatchObject({ status: 'ready', proxy_path: 'strip-prefix' });
	});

	it('takes over a legacy starting attempt that has no lease timestamp', async () => {
		const { calls, manager, session, sessions } = await setup();
		await sessions.setSurfaceState(session.project_id, session.session_id, 'vscode', {
			status: 'starting',
			attempt_id: 'attempt-before-leases',
		});

		const result = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			{ ...options(), open: undefined },
		);

		expect(result.status).toBe('ready');
		expect(calls.exec[0]).toContain('/vscode/surface.pid');
		expect(calls.startProcess).toHaveLength(1);
	});

	it('uses the workspace path visible to the editor process in the open URL', async () => {
		const { calls, instance, manager, session } = await setup();
		instance.resolveProcessPath = () => '/tmp/local sandbox/workspace';

		const result = await manager.ensure(session, 'vscode', options());
		const url = new URL(result.state.url!);

		expect(url.searchParams.get('folder')).toBe('/tmp/local sandbox/workspace');
		expect(JSON.parse(url.searchParams.get('payload')!)).toEqual([
			['openFile', 'vscode-remote://sandbox.example/tmp/local%20sandbox/workspace/notebook.py'],
		]);
		expect(JSON.parse(String(calls.writeFile[0].content))).toMatchObject({
			'python.defaultInterpreterPath': '/tmp/local sandbox/workspace/.venv/bin/python',
		});
	});

	it('checks OpenVSCode readiness beneath its configured proxy base path', async () => {
		const { calls, manager, session } = await setup(
			undefined,
			vscodeSurface({ flavor: 'openvscode' }),
		);

		await manager.ensure(session, 'vscode', {
			...options(),
			exposure: 'proxy',
			basePath: '/surface-proxy/token/vscode',
		});

		expect(calls.waitForPortOptions.at(-1)).toMatchObject({
			mode: 'http',
			path: '/surface-proxy/token/vscode/',
		});
	});

	it('restarts a ready surface when its process is no longer healthy', async () => {
		const { calls, instance, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', { ...options(), open: undefined });
		const exec = instance.exec.bind(instance);
		let failedHealthCheck = false;
		instance.exec = async (cmd, execOptions) => {
			if (!failedHealthCheck && cmd.includes('kill -0') && !cmd.includes('kill -TERM')) {
				failedHealthCheck = true;
				return {
					success: false,
					stdout: '',
					stderr: '',
					error: { code: 'COMMAND_FAILED' },
				};
			}
			return exec(cmd, execOptions);
		};

		const result = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(result.status).toBe('ready');
		expect(failedHealthCheck).toBe(true);
		expect(calls.startProcess).toHaveLength(2);
	});

	it('restarts an alive surface when its HTTP endpoint is no longer ready', async () => {
		const { calls, instance, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', { ...options(), open: undefined });
		instance.isPortReady = vi.fn(async () => false);

		const result = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);

		expect(result.status).toBe('ready');
		expect(instance.isPortReady).toHaveBeenCalledWith(8443, {
			mode: 'http',
			path: '/healthz',
		});
		expect(calls.startProcess).toHaveLength(2);
	});

	it('does not commit stopped while process termination is pending', async () => {
		const { calls, instance, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', options());
		const exec = instance.exec.bind(instance);
		let enteredStop!: () => void;
		const stopping = new Promise<void>((resolve) => {
			enteredStop = resolve;
		});
		let finishStop!: () => void;
		const stopped = new Promise<void>((resolve) => {
			finishStop = resolve;
		});
		instance.exec = async (cmd, execOptions) => {
			if (cmd.includes('kill -TERM')) {
				enteredStop();
				await stopped;
			}
			return exec(cmd, execOptions);
		};
		const current = await sessions.getSession(session.project_id, session.session_id);

		const stop = manager.stop(current, 'vscode');
		await stopping;
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toMatchObject({ status: 'stopping', attempt_id: expect.any(String) });
		finishStop();
		await stop;
		expect(calls.exec.at(-1)).toContain('else exit 1; fi');
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('allows only the CAS owner to run and complete a concurrent stop', async () => {
		const { instance, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', options());
		const exec = instance.exec.bind(instance);
		let enteredStop!: () => void;
		const stopping = new Promise<void>((resolve) => {
			enteredStop = resolve;
		});
		let finishStop!: () => void;
		const stopped = new Promise<void>((resolve) => {
			finishStop = resolve;
		});
		let stopCommands = 0;
		instance.exec = async (cmd, execOptions) => {
			if (cmd.includes('kill -TERM')) {
				stopCommands += 1;
				if (stopCommands === 1) {
					enteredStop();
					await stopped;
				}
			}
			return exec(cmd, execOptions);
		};
		const current = await sessions.getSession(session.project_id, session.session_id);
		const first = manager.stop(current, 'vscode');
		await stopping;

		const concurrent = await manager.stop(current, 'vscode').catch((error: unknown) => error);
		finishStop();
		await first;
		expect(concurrent).toMatchObject({ code: 'CONFLICT' });
		expect(stopCommands).toBe(1);
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'stopped' });
	});

	it('recovers an abandoned surface stop after the final state write fails', async () => {
		const { manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', options());
		vi.spyOn(sessions, 'setSurfaceStateForStopAttempt').mockRejectedValueOnce(
			new Error('Storage unavailable'),
		);
		await expect(manager.stop(session, 'vscode')).rejects.toThrow('Storage unavailable');
		const current = await sessions.getSession(session.project_id, session.session_id);
		expect(current.surfaces?.vscode?.status).toBe('stopping');

		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(Date.now() + 60 * 60_000);
			await manager.stop(current, 'vscode');
			expect(
				(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
			).toEqual({ status: 'stopped' });
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not report a failed stop command as stopped', async () => {
		const { instance, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', options());
		const exec = instance.exec.bind(instance);
		instance.exec = async (cmd, execOptions) => {
			if (cmd.includes('kill -TERM')) {
				return {
					success: false,
					stdout: '',
					stderr: 'permission denied',
					error: { code: 'COMMAND_FAILED' },
				};
			}
			return exec(cmd, execOptions);
		};
		const current = await sessions.getSession(session.project_id, session.session_id);

		await expect(manager.stop(current, 'vscode')).rejects.toMatchObject({
			code: 'SERVICE_UNAVAILABLE',
		});
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toEqual({ status: 'failed', last_error: 'Failed to stop vscode' });
	});

	it('rejects a restart while a stop is in progress', async () => {
		const { calls, manager, session, sessions } = await setup();
		await sessions.setSurfaceState(session.project_id, session.session_id, 'vscode', {
			status: 'stopping',
		});

		await expect(manager.ensure(session, 'vscode', options())).rejects.toMatchObject({
			code: 'CONFLICT',
		});
		expect(calls.startProcess).toHaveLength(0);
	});

	it('does not let an old starter overwrite a replacement attempt', async () => {
		const { instance, manager, session, sessions } = await setup();
		let firstEntered!: () => void;
		const firstWaiting = new Promise<void>((resolve) => {
			firstEntered = resolve;
		});
		let finishFirst!: () => void;
		const firstReady = new Promise<void>((resolve) => {
			finishFirst = resolve;
		});
		const firstKill = vi.fn(async () => {});
		const secondKill = vi.fn(async () => {});
		const processes: SandboxProcess[] = [
			{
				id: 'surface-vscode-1',
				command: 'code-server',
				kill: firstKill,
				waitForPort: async () => {
					firstEntered();
					await firstReady;
				},
				getLogs: async () => ({ stdout: '', stderr: '' }),
			},
			{
				id: 'surface-vscode-2',
				command: 'code-server',
				kill: secondKill,
				waitForPort: async () => {},
				getLogs: async () => ({ stdout: '', stderr: '' }),
			},
		];
		instance.startProcess = vi.fn(async () => processes.shift()!);

		const first = manager.ensure(session, 'vscode', options());
		await firstWaiting;
		await manager.stop(session, 'vscode');
		const replacement = await manager.ensure(
			await sessions.getSession(session.project_id, session.session_id),
			'vscode',
			options(),
		);
		expect(replacement.status).toBe('ready');

		finishFirst();
		await expect(first).rejects.toThrow('stopped while the surface was starting');
		expect(firstKill).toHaveBeenCalledOnce();
		expect(secondKill).not.toHaveBeenCalled();
		expect(
			(await sessions.getSession(session.project_id, session.session_id)).surfaces?.vscode,
		).toMatchObject({ status: 'ready', port: 8443 });
	});

	it('passes the session owner when creating the sandbox handle to start a surface', async () => {
		const { compute, manager, session } = await setup();

		await manager.ensure(session, 'vscode', options());

		expect(compute.lastCreateOptions?.owner).toEqual({
			projectId: session.project_id,
			userId: session.user_id,
		});
	});

	it('passes the session owner when creating the sandbox handle to stop a surface', async () => {
		const { compute, manager, session, sessions } = await setup();
		await manager.ensure(session, 'vscode', options());
		const create = vi.spyOn(compute, 'create');

		await manager.stop(await sessions.getSession(session.project_id, session.session_id), 'vscode');

		expect(create).toHaveBeenCalledWith(
			session.sandbox_id,
			expect.objectContaining({
				owner: { projectId: session.project_id, userId: session.user_id },
			}),
		);
	});
});
