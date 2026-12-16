import { observeRuntimeSave } from '../sandboxProxy';
import { RuntimeCaptureClient, RuntimeCaptureError } from '@marimo-hub/core/runtime-capture';
import { connectMcpClient, mcpPrincipal } from '../testing/mcp';
import { mockRuntimeCapture } from '../testing/runtimeCapture';
import { afterEach, expect, it, vi } from 'vitest';
import { ConflictError, SessionCaptureCoordinator, createSandboxId, paths } from '@marimo-hub/core';

import {
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox,
	queuedBackgroundWork,
	uid,
} from '@marimo-hub/core/testing';
import { createInitializedBucket, createTestApi, expectOk, expectError } from '../testing';

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});
async function fixture(requireWorkspaceOnStop = false, kernel: 'dead' | 'alive' = 'alive') {
	const bucket = await createInitializedBucket();
	const fake = makeFakeSandbox();
	const api = createTestApi({
		bucket,
		compute: fakeComputeFrom(fake.instance),
		deps: {
			kernelProbe: async () => kernel,
			sandbox: {
				bucket: { name: 'test', endpoint: '' },
				hostname: 'localhost',
				workdir: '/workspace',
				persistWorkspace: requireWorkspaceOnStop ? 'workspace' : 'source',
				requireWorkspaceOnStop,
			},
		},
	});
	const { projects, notebooks, sessions } = api.deps.services;
	const project = await projects.createProject({ name: 'Stop', description: '' }, ACTOR);
	const notebook = await notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: 'durable' },
		ACTOR,
	);
	const session = await sessions.createSession({
		project_id: project.id,
		notebook_id: notebook.id,
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
	});
	await sessions.claimEditor(project.id, notebook.id, session.session_id, 'shared');
	await sessions.setRunning(project.id, session.session_id, 'https://kernel.example');
	const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue({
		critical: {
			status: 'failed',
			code: 'SOURCE_UNAVAILABLE',
			retryable: true,
			cause: new Error('private endpoint secret'),
		},
		workspace: { status: 'skipped' },
		runtimeState: 'running',
	});
	const path = `/projects/${project.id}/notebooks/${notebook.id}/sessions/${session.session_id}`;
	const stop = (key: string, query = '') =>
		api.request('DELETE', `${path}?wait=true${query}`, undefined, { 'Idempotency-Key': key });
	return {
		bucket,
		api,
		sessions,
		projects,
		project,
		notebook,
		session,
		path,
		stop,
		capture,
		...fake,
	};
}

it('captures the final edit on the first graceful stop during a follow-up save', async () => {
	const env = await fixture();
	env.capture.mockRestore();
	const queue = queuedBackgroundWork();
	env.api.deps.backgroundWork = queue.work;
	const request = new Request('http://runtime/api/kernel/save', { method: 'POST' });
	let code = '';
	const save = async (edit: string) => {
		code = edit;
		await observeRuntimeSave(env.api.deps, request, new Response(), {
			kind: 'forward',
			projectId: env.project.id,
			sessionId: env.session.session_id,
			targetUrl: request.url,
		});
	};

	const followUp = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const overlap = Promise.withResolvers<void>();
	let token: string | undefined;
	let generation = 0;
	let commits = 0;
	env.instance.requestLifecycle = async (directory, action) => {
		if (action.action === 'status') {
			if (generation === 0) {
				// The first checkpoint sees newer edits than the generation it can acknowledge.
				await save('# second');
				await save('# final');
			}
			if (token) overlap.resolve();
			return JSON.stringify({
				ok: true,
				generation,
				state: token ? 'preparing' : 'running',
				token,
			});
		}
		if (action.action === 'prepare') {
			if (token) return JSON.stringify({ ok: false, code: 'CAPTURE_BUSY' });
			token = String(action.token);
			generation++;
			if (generation === 2) {
				followUp.resolve();
				await release.promise;
			}
			const checkpoint = `${directory}/captures/${token}`;
			await env.instance.writeFiles([
				{ path: `${checkpoint}/notebook.py`, content: code },
				{
					path: `${checkpoint}/__marimo__/session/notebook.py.json`,
					content: JSON.stringify({ generation }),
				},
			]);
			return JSON.stringify({ ok: true, state: 'paused', token, checkpoint });
		}
		if (action.token !== token) return JSON.stringify({ ok: false, code: 'CAPTURE_EXPIRED' });
		if (action.action === 'commit-stop') {
			commits++;
			return JSON.stringify({ ok: true, state: 'stopped', token });
		}
		token = undefined;
		return JSON.stringify({ ok: true, state: 'running' });
	};

	await save('# first');
	const saving = queue.runAll();
	await followUp.promise;
	const ids = [env.project.id, env.notebook.id] as const;
	expect(await env.api.deps.services.notebooks.getNotebookContent(...ids)).toBe('# final');
	const stopping = env.stop('save-and-stop');
	await overlap.promise;
	const concurrent = await env.stop('save-and-stop');
	release.resolve();
	await saving;
	await expectOk(await stopping);
	await expectOk(concurrent, 202);
	expect(commits).toBe(1);
	expect(env.calls.destroy).toBe(1);
	const stored = await env.sessions.getSession(env.project.id, env.session.session_id);
	expect(stored.save_dirty).toBeUndefined();
	const recovered = createTestApi({ bucket: env.bucket }).deps.services.notebooks;
	expect(await recovered.getNotebookContent(...ids)).toBe('# final');
	const [version] = (await recovered.beginSessionCapture(...ids)).versions;
	expect(stored.stop?.version_id).toBe(version.version_id);
	const snapshot = paths
		.project(env.project.id)
		.notebook(env.notebook.id)
		.version(version.version_id)
		.capture(version.session_snapshot!.capture_id!).session;
	expect(await (await env.bucket.get(snapshot))!.json()).toEqual({ generation: 3 });
});

it.each([
	['stalled capture', 'RUNTIME_CAPTURE_UNAVAILABLE'],
	['lost ownership', 'RUNTIME_CAPTURE_UNAVAILABLE'],
	['missing source', 'SOURCE_MISSING'],
] as const)('retains the editor after a busy checkpoint with %s', async (failure, code) => {
	const env = await fixture();
	env.capture.mockRestore();
	mockRuntimeCapture();
	const runtime = RuntimeCaptureClient.prototype;
	const prepare = vi
		.mocked(runtime.prepare)
		.mockRejectedValueOnce(new RuntimeCaptureError('CAPTURE_BUSY'));
	vi.mocked(runtime.status)
		.mockRejectedValueOnce(new RuntimeCaptureError('CAPTURE_BUSY'))
		.mockResolvedValue({ ok: true, state: failure === 'stalled capture' ? 'paused' : 'running' });
	if (failure === 'lost ownership')
		vi.spyOn(env.sessions, 'assertCaptureOwnership')
			.mockResolvedValueOnce()
			.mockRejectedValue(new ConflictError('Lost editor claim'));
	prepare.mockRejectedValue(new RuntimeCaptureError('SOURCE_MISSING', 'running'));
	vi.useFakeTimers();
	const stopping = env.stop('busy');
	await vi.advanceTimersByTimeAsync(10_000);
	await expectError(await stopping, 409, 'SESSION_PERSISTENCE_REQUIRED');
	const stored = await env.sessions.getSession(env.project.id, env.session.session_id);
	expect(stored.stop).toMatchObject({
		outcome: 'retained',
		failure: { code },
	});
	expect(prepare).toHaveBeenCalledTimes(failure === 'missing source' ? 2 : 1);
	expect(runtime.commitStop).not.toHaveBeenCalled();
	expect(runtime.resume).not.toHaveBeenCalled();
	expect(env.calls.destroy).toBe(0);
	expect(await env.sessions.getEditorClaim(env.project.id, env.notebook.id)).toMatchObject({
		session_id: env.session.session_id,
	});
});

it('returns a sanitized retained outcome, replays the header key, and requires a deliberate predecessor for force', async () => {
	const env = await fixture();
	await expectError(await env.stop('first'), 409, 'SESSION_PERSISTENCE_REQUIRED');
	const retained = await expectOk(await env.api.request('GET', env.path), 'sessions.get');
	expect(retained).toMatchObject({
		status: 'running',
		stop: {
			outcome: 'retained',
			trigger: 'interactive',
			force: false,
			runtime_state: 'running',
			failure: { code: 'SOURCE_UNAVAILABLE', retryable: true },
		},
	});
	expect(JSON.stringify(retained)).not.toMatch(
		/private endpoint|request_key|lease_id|runtime_directory|requested_by/,
	);
	await expectError(await env.stop('first'), 409, 'SESSION_PERSISTENCE_REQUIRED');
	expect(env.capture).toHaveBeenCalledOnce();
	await expectError(await env.stop('force', '&force=true'), 409, 'CONFLICT');
	expect(env.calls.destroy).toBe(0);
	await expectOk(await env.stop('force', `&force=true&previous_attempt_id=${retained.stop!.id}`));
	expect(env.capture).toHaveBeenCalledOnce();
	expect(env.calls.destroy).toBe(1);
	await expectOk(await env.stop('force', `&force=true&previous_attempt_id=${retained.stop!.id}`));
	expect(env.calls.destroy).toBe(1);
	const stored = await env.sessions.getSession(env.project.id, env.session.session_id);
	expect(stored.stop?.requested_by).toBe(ACTOR);
});

it('treats a retained stop whose sandbox is already reclaimed as stopped', async () => {
	const env = await fixture();
	await expectError(await env.stop('first'), 409, 'SESSION_PERSISTENCE_REQUIRED');
	await env.sessions.markSandboxReclaimed(
		env.project.id,
		env.session.session_id,
		new Date().toISOString(),
	);
	await expectOk(await env.stop('first'), 200);
	expect(env.calls.destroy).toBe(0);
});

it('returns 202 for an owned attempt and rejects a force upgrade while it is running', async () => {
	const env = await fixture();
	const pending = await env.sessions.requestStop(env.project.id, env.session.session_id, {
		key: 'pending',
	});
	await env.sessions.claimStop(pending, crypto.randomUUID());
	await expectOk(await env.stop('pending'), 202);
	await expectError(
		await env.stop('force', `&force=true&previous_attempt_id=${pending.stop!.id}`),
		409,
		'CONFLICT',
	);
	expect(env.capture).not.toHaveBeenCalled();
	expect(env.calls.destroy).toBe(0);
});

it('rejects conflicting request identities before recording stop intent', async () => {
	const env = await fixture();
	await expectError(await env.stop('header', '&request_key=query'), 400, 'BAD_REQUEST');
	expect(
		(await env.sessions.getSession(env.project.id, env.session.session_id)).stop,
	).toBeUndefined();
});

it('requires the same stop permission for forced deletion', async () => {
	const env = await fixture();
	const viewer = uid('viewer');
	await env.projects.addMember(env.project.id, { user_id: viewer }, 'viewer', ACTOR);
	const client = createTestApi({
		bucket: env.bucket,
		userId: viewer,
		compute: fakeComputeFrom(env.instance),
	});
	await expectError(
		await client.request('DELETE', `${env.path}?wait=true&force=true`),
		403,
		'FORBIDDEN',
	);
	expect(env.calls.destroy).toBe(0);
	expect(
		(await env.sessions.getSession(env.project.id, env.session.session_id)).stop,
	).toBeUndefined();
});

async function requiredStop(kernel: 'dead' | 'alive' = 'alive') {
	mockRuntimeCapture();
	const env = await fixture(true, kernel);
	env.capture.mockRestore();
	vi.mocked(RuntimeCaptureClient.prototype.prepare).mockImplementation(async () => {
		const token = crypto.randomUUID();
		vi.mocked(RuntimeCaptureClient.prototype.status).mockResolvedValue({
			ok: true,
			state: 'stopped',
			token,
		});
		return { directory: '/checkpoint', token };
	});
	await env.instance.writeFiles([{ path: '/checkpoint/notebook.py', content: '# latest' }]);
	return env;
}

it.each(['MCP stop', 'dead editor replacement'])(
	'retains the editor when required workspace capture fails during %s',
	async (operation) => {
		const env = await requiredStop('dead');
		const list = env.instance.listFiles.bind(env.instance);
		vi.spyOn(env.instance, 'listFiles').mockImplementation(async (path, options) => {
			if (path === '/workspace') throw new Error('Workspace unavailable');
			return list(path, options);
		});
		if (operation === 'MCP stop') {
			const client = await connectMcpClient(env.api.deps, { ...mcpPrincipal, id: ACTOR });
			const result = await client.callTool({
				name: 'stop_session',
				arguments: { project: env.project.id, session_id: env.session.session_id },
			});
			expect(result.structuredContent).toMatchObject({
				stopped: false,
				stop_outcome: 'retained',
				failure: { code: 'WORKSPACE_CAPTURE_FAILED' },
			});
		} else {
			await expectError(
				await env.api.request(
					'POST',
					`/projects/${env.project.id}/notebooks/${env.notebook.id}/sessions`,
				),
				409,
				'SESSION_PERSISTENCE_REQUIRED',
			);
		}
		expect(env.calls.destroy).toBe(0);
		expect(await env.sessions.getEditorClaim(env.project.id, env.notebook.id)).toMatchObject({
			session_id: env.session.session_id,
		});
	},
);

it('joins required workspace copying and checkpoint publication before retiring the editor', async () => {
	const env = await requiredStop();
	const release = Promise.withResolvers<void>();
	const commit = env.api.deps.services.notebooks.commitSession.bind(
		env.api.deps.services.notebooks,
	);
	const publication = vi
		.spyOn(env.api.deps.services.notebooks, 'commitSession')
		.mockImplementation(async (...args) => {
			await release.promise;
			return commit(...args);
		});
	const list = vi
		.spyOn(env.instance, 'listFiles')
		.mockResolvedValue({ success: false, files: [], error: { code: 'BACKEND_ERROR' } });
	const stopping = env.stop('first');
	try {
		await vi.waitFor(() => expect(publication).toHaveBeenCalledOnce());
		expect(list).toHaveBeenCalledWith('/workspace', expect.objectContaining({ recursive: true }));
		expect(env.calls.destroy).toBe(0);
	} finally {
		release.resolve();
	}
	await expectError(await stopping, 409, 'SESSION_PERSISTENCE_REQUIRED');
	const stored = await env.sessions.getSession(env.project.id, env.session.session_id);
	expect(stored.stop).toMatchObject({
		outcome: 'retained',
		failure: { code: 'WORKSPACE_CAPTURE_FAILED' },
	});
	expect(env.calls.destroy).toBe(0);
	list.mockRestore();
	await expectOk(await env.stop('retry', `&previous_attempt_id=${stored.stop!.id}`));
	expect(env.calls.destroy).toBe(1);
});

it('drains the workspace copy before resuming after uncertain publication', async () => {
	const env = await requiredStop();
	const release = Promise.withResolvers<void>();
	const list = env.instance.listFiles.bind(env.instance);
	const listing = vi.spyOn(env.instance, 'listFiles').mockImplementation(async (path, options) => {
		if (path === '/workspace') await release.promise;
		return list(path, options);
	});
	const commit = vi
		.spyOn(env.api.deps.services.notebooks, 'commitSession')
		.mockRejectedValueOnce(new Error('lost publication response'));
	const stopping = env.stop('publish');
	try {
		await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
		expect(listing).toHaveBeenCalledWith('/workspace', expect.anything());
		await expectOk(await env.stop('publish'), 202);
		expect(RuntimeCaptureClient.prototype.resume).not.toHaveBeenCalled();
		expect(env.calls.destroy).toBe(0);
	} finally {
		release.resolve();
	}
	await expectError(await stopping, 409, 'SESSION_PERSISTENCE_REQUIRED');
	expect(RuntimeCaptureClient.prototype.resume).toHaveBeenCalledOnce();
	expect(RuntimeCaptureClient.prototype.commitStop).not.toHaveBeenCalled();
	expect(env.calls.destroy).toBe(0);
	const stored = await env.sessions.getSession(env.project.id, env.session.session_id);
	expect(stored.stop).toMatchObject({ outcome: 'uncertain', require_workspace: true });
	await expectOk(await env.stop('retry', `&previous_attempt_id=${stored.stop!.id}`));
	expect(env.calls.destroy).toBe(1);
});

it('does not accept reclamation without a required save receipt', async () => {
	const env = await requiredStop();
	await env.sessions.markSandboxReclaimed(
		env.project.id,
		env.session.session_id,
		new Date().toISOString(),
	);
	await expectError(await env.stop('missing'), 409, 'SESSION_PERSISTENCE_REQUIRED');
	expect(RuntimeCaptureClient.prototype.prepare).not.toHaveBeenCalled();
});

it('retries failed destruction without recapturing or releasing the claim early', async () => {
	const env = await requiredStop();
	vi.spyOn(env.instance, 'destroy').mockRejectedValueOnce(new Error('unavailable'));
	await expectOk(await env.stop('destroy'), 202);
	const claim = () => env.sessions.getEditorClaim(env.project.id, env.notebook.id);
	expect((await claim())?.session_id).toBe(env.session.session_id);
	await expectOk(await env.stop('destroy'));
	await expectOk(await env.stop('destroy'));
	expect((await claim())?.session_id).toBeNull();
	expect(RuntimeCaptureClient.prototype.prepare).toHaveBeenCalledOnce();
	expect(env.calls.destroy).toBe(1);
});

it('refuses to retire a different checkpoint during stop recovery', async () => {
	const env = await requiredStop();
	vi.spyOn(env.instance, 'destroy').mockRejectedValueOnce(new Error('unavailable'));
	await expectOk(await env.stop('destroy'), 202);
	vi.mocked(RuntimeCaptureClient.prototype.status).mockResolvedValue({
		ok: true,
		state: 'paused',
		token: crypto.randomUUID(),
	});
	await expectError(await env.stop('destroy'), 409, 'SESSION_PERSISTENCE_REQUIRED');
	expect(RuntimeCaptureClient.prototype.commitStop).toHaveBeenCalledOnce();
	expect(env.calls.destroy).toBe(0);
	expect((await env.sessions.getEditorClaim(env.project.id, env.notebook.id))?.session_id).toBe(
		env.session.session_id,
	);
});
