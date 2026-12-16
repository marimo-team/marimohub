import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { createNotebookId, createProjectId, createSandboxId } from '../../ids';
import { SessionService } from './SessionService';
import { ConflictError, NotFoundError } from '../../errors';
import { paths } from '../../paths';
import { SessionSchema } from '../../schema';
import { execResult } from '../../ports/sandbox';

afterEach(() => vi.restoreAllMocks());

async function fixture() {
	const bucket = new MemoryBucket();
	const first = new SessionService(bucket);
	const second = new SessionService(bucket);
	const session = await first.createSession({
		project_id: createProjectId(),
		notebook_id: createNotebookId(),
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
	});
	return { first, second, session };
}

describe('durable stop attempts', () => {
	it('admits one cross-worker attempt and replays the same request', async () => {
		const { first, second, session } = await fixture();
		const request = { key: 'first' };
		const [a, b] = await Promise.all([
			first.requestStop(session.project_id, session.session_id, request),
			second.requestStop(session.project_id, session.session_id, request),
		]);
		expect(a.stop?.id).toBe(b.stop?.id);
		const lease = crypto.randomUUID();
		expect(await first.claimStop(a, lease)).not.toBeNull();
		expect(await second.claimStop(b, crypto.randomUUID())).toBeNull();
		await expect(
			second.requestStop(session.project_id, session.session_id, {
				key: 'force',
				force: true,
				previousId: a.stop!.id,
			}),
		).rejects.toBeInstanceOf(ConflictError);
	});

	it('retains a resumed session and requires acknowledgement for retry or force', async () => {
		const { first, second, session } = await fixture();
		const attempt = await first.requestStop(session.project_id, session.session_id, {
			key: 'initial',
		});
		const lease = crypto.randomUUID();
		await first.claimStop(attempt, lease);
		const retained = await first.updateStop(attempt, lease, {
			outcome: 'retained',
			runtime_state: 'running',
			failure: { code: 'SOURCE_UNAVAILABLE', retryable: true },
		});
		expect(retained.status).toBe('running');
		expect(retained.sandbox_reclaimed_at).toBeUndefined();
		await expect(second.requestStop(session.project_id, session.session_id)).rejects.toBeInstanceOf(
			ConflictError,
		);
		await expect(
			second.requestStop(session.project_id, session.session_id, { key: 'retry' }),
		).rejects.toBeInstanceOf(ConflictError);
		const forced = await second.requestStop(session.project_id, session.session_id, {
			key: 'force',
			force: true,
			previousId: retained.stop!.id,
		});
		expect(forced.stop).toMatchObject({ force: true, previous_id: retained.stop!.id });
		await expect(first.updateStop(attempt, lease, { outcome: 'stopped' })).rejects.toBeInstanceOf(
			ConflictError,
		);
		await expect(
			first.requestStop(session.project_id, session.session_id, { key: 'initial' }),
		).rejects.toBeInstanceOf(ConflictError);
	});

	it('fences an evicted request using its previous attempt id', async () => {
		const { first, session } = await fixture();
		let previousId: string | undefined;
		for (let index = 0; index < 19; index++) {
			const attempt = await first.requestStop(session.project_id, session.session_id, {
				key: `request-${index}`,
				previousId,
			});
			const lease = crypto.randomUUID();
			await first.claimStop(attempt, lease);
			await first.updateStop(attempt, lease, { outcome: 'retained', runtime_state: 'running' });
			previousId = attempt.stop!.id;
		}
		const current = await first.getSession(session.project_id, session.session_id);
		expect(current.stop_receipts).toHaveLength(16);
		await expect(
			first.requestStop(session.project_id, session.session_id, { key: 'request-0' }),
		).rejects.toBeInstanceOf(ConflictError);
	});

	it('does not claim a runtime is running when resume was not confirmed', async () => {
		const { first, session } = await fixture();
		const attempt = await first.requestStop(session.project_id, session.session_id);
		const lease = crypto.randomUUID();
		await first.claimStop(attempt, lease);
		const result = await first.updateStop(attempt, lease, {
			outcome: 'uncertain',
			runtime_state: 'unknown',
		});
		expect(result.status).toBe('terminating');
	});
});

import { ACTOR, fakeComputeFrom, makeFakeSandbox, setupTestEnv } from '../../testing';
import { SessionRetirer } from './SessionRetirer';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import { RuntimeCaptureClient, RuntimeCaptureError } from './runtimeCapture';

async function stopFixture(sharing?: 'shared' | 'exclusive') {
	const env = await setupTestEnv();
	const project = await env.projects.createProject({ name: 'Stops', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: '# durable' },
		ACTOR,
	);
	const session = await env.sessions.createSession({
		project_id: project.id,
		notebook_id: notebook.id,
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
		editor_sandbox_sharing: sharing,
	});
	await env.sessions.claimEditor(project.id, notebook.id, session.session_id, sharing ?? 'shared');
	const { instance, calls } = makeFakeSandbox();
	const retirer = new SessionRetirer({
		...env,
		compute: fakeComputeFrom(instance),
		persistWorkspace: 'source',
		automaticThumbnails: false,
	});
	const requested = await env.sessions.requestStop(project.id, session.session_id, {
		key: 'initial',
	});
	return { ...env, project, notebook, session, instance, calls, retirer, requested };
}

describe('safe retirement', () => {
	it('publishes notebook edits and stops even if the final chat export fails', async () => {
		const f = await preparedStopFixture('exclusive');
		const key = paths.project(f.project.id).notebook(f.notebook.id).agentHistory(ACTOR);
		const saved = {
			session: f.session.session_id,
			workdir: '/workspace',
			entries: { 'opencode/ses_one': 'original' },
		};
		await f.bucket.put(key, JSON.stringify(saved));
		const exec = f.instance.exec.bind(f.instance);
		vi.spyOn(f.instance, 'exec').mockImplementation((cmd, options) =>
			cmd.includes('marimohub-agent-history')
				? Promise.resolve(execResult(false, '', 'export failed'))
				: exec(cmd, options),
		);
		const stopped = await f.retirer.stop(f.requested);
		expect(stopped.stop?.outcome).toBe('stopped');
		expect(await f.sessions.ownsEditorClaim(stopped)).toBe(false);
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# durable');

		expect(await (await f.bucket.get(key))?.json()).toEqual({
			...saved,
			session: null,
		});
	});

	it('keeps the editor and its capacity after failed persistence; force requires a separate acknowledged request', async () => {
		const env = await stopFixture();
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue({
			critical: {
				status: 'failed',
				code: 'SOURCE_UNAVAILABLE',
				retryable: true,
				cause: new Error('private detail'),
			},
			workspace: { status: 'skipped' },
			runtimeState: 'running',
		});
		const retained = await env.retirer.stop(env.requested);
		expect(retained).toMatchObject({
			status: 'running',
			stop: { outcome: 'retained', failure: { code: 'SOURCE_UNAVAILABLE' } },
		});
		expect(env.calls.destroy).toBe(0);
		expect(await env.sessions.ownsEditorClaim(retained)).toBe(true);
		const force = await env.sessions.requestStop(env.project.id, env.session.session_id, {
			key: 'force',
			previousId: retained.stop!.id,
			force: true,
		});
		const stopped = await env.retirer.stop(force);
		expect(stopped.stop?.outcome).toBe('stopped');
		expect(env.calls.destroy).toBe(1);
		expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
	});

	it('never destroys when the checkpoint expired before commit-stop', async () => {
		const env = await stopFixture();
		const token = crypto.randomUUID();
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue({
			critical: {
				status: 'durable',
				capturedAt: new Date().toISOString(),
				publication: {
					versionId: (await env.notebooks.getNotebookSource(env.project.id, env.notebook.id))
						.current_version_id!,
					newVersion: false,
					capturedHtml: false,
					capturedSession: false,
				},
			},
			workspace: { status: 'skipped' },
			runtime: { token, directory: '/checkpoint' },
			runtimeState: 'paused',
		});
		vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockRejectedValue(new Error('expired'));
		await env.retirer.stop(env.requested);
		expect(env.calls.destroy).toBe(0);
		const current = await env.sessions.getSession(env.project.id, env.session.session_id);
		expect(current.stop).toMatchObject({ outcome: 'durable', runtime_token: token });
	});

	it('retries cleanup after a lost commit-stop acknowledgement using its durable runtime token', async () => {
		const env = await stopFixture();
		const token = crypto.randomUUID();
		const lease = crypto.randomUUID();
		await env.sessions.claimStop(env.requested, lease);
		const recorded = await env.sessions.updateStop(env.requested, lease, {
			outcome: 'durable',
			runtime_token: token,
			runtime_directory: '/checkpoint',
		});
		const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 4 * 60_000);
		vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockResolvedValue({
			ok: true,
			state: 'stopped',
			token,
		});
		const commit = vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
		try {
			const stopped = await env.retirer.stop(recorded);
			expect(stopped.stop?.outcome).toBe('stopped');
			expect(capture).not.toHaveBeenCalled();
			expect(commit).toHaveBeenCalledWith({ token, directory: '/checkpoint' });
			expect(env.calls.destroy).toBe(1);
		} finally {
			time.mockRestore();
		}
	});
});

it('keeps retained editor ownership, index membership, and capacity despite a stale heartbeat', async () => {
	const env = await stopFixture();
	vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue({
		critical: {
			status: 'failed',
			code: 'SOURCE_UNAVAILABLE',
			retryable: true,
			cause: new Error('unavailable'),
		},
		workspace: { status: 'skipped' },
		runtimeState: 'running',
	});
	await env.retirer.stop(env.requested);
	vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 48 * 60 * 60_000);
	expect(await env.sessions.expireStale()).toBe(0);
	await env.sessions.reconcileSessionIndexes(await env.sessions.listSessions());
	expect(await env.sessions.reapTerminated()).toBe(0);
	expect(await env.sessions.countActiveForUser(ACTOR)).toBe(1);
	expect(
		await env.sessions.ownsEditorClaim(
			await env.sessions.getSession(env.project.id, env.session.session_id),
		),
	).toBe(true);
});

it('clears only the captured dirty generation when another native save is acknowledged', async () => {
	const { first, session } = await fixture();
	const versionId = (await import('../../ids')).createVersionId();
	const a = await first.acknowledgeRuntimeSave(session.project_id, session.session_id);
	const b = await first.acknowledgeRuntimeSave(session.project_id, session.session_id);
	const committedA = await first.recordDurableCapture(a, new Date().toISOString(), versionId);
	expect(committedA.save_dirty?.id).toBe(b.save_dirty?.id);
	const committedB = await first.recordDurableCapture(b, new Date().toISOString(), versionId);
	expect(committedB.save_dirty).toBeUndefined();
});

it('resumes finalization after a stopped receipt was saved but the terminal transition failed', async () => {
	const env = await stopFixture();
	const forced = await env.sessions.requestStop(env.project.id, env.session.session_id);
	const lease = crypto.randomUUID();
	await env.sessions.claimStop(forced, lease);
	await env.sessions.markSandboxReclaimed(
		env.project.id,
		env.session.session_id,
		new Date().toISOString(),
	);
	const stopped = await env.sessions.updateStop(forced, lease, {
		outcome: 'stopped',
		runtime_state: 'stopped',
	});
	const terminal = vi
		.spyOn(env.sessions, 'markTerminated')
		.mockRejectedValueOnce(new Error('lost terminal write'));
	await expect(env.retirer.stop(stopped)).rejects.toThrow('lost terminal write');
	const result = await env.retirer.stop(stopped);
	expect(result.status).toBe('terminated');
	expect(terminal).toHaveBeenCalledTimes(2);
	expect(await env.sessions.ownsEditorClaim(result)).toBe(false);
	expect(env.calls.destroy).toBe(0);
});

it('invalidates an automatic stop if the user returns before the worker resumes it', async () => {
	const env = await stopFixture();
	const lease = crypto.randomUUID();
	await env.sessions.claimStop(env.requested, lease);
	const retained = await env.sessions.updateStop(env.requested, lease, {
		outcome: 'retained',
		runtime_state: 'running',
	});
	const automatic = await env.sessions.requestStop(env.project.id, env.session.session_id, {
		key: 'idle',
		previousId: retained.stop!.id,
		trigger: 'idle',
	});
	const key = (await import('../../paths')).paths.session(env.project.id, env.session.session_id);
	await env.bucket.put(
		key,
		JSON.stringify({ ...automatic, last_heartbeat: new Date(Date.now() + 1000).toISOString() }),
	);
	const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
	const result = await env.retirer.stop(automatic);
	expect(result.stop).toMatchObject({
		outcome: 'retained',
		failure: { code: 'STOP_NO_LONGER_ELIGIBLE' },
	});
	expect(capture).not.toHaveBeenCalled();
	expect(env.calls.destroy).toBe(0);
});

it('security expiry preempts a wedged ordinary stop lease and fences its delayed worker', async () => {
	const env = await stopFixture();
	const lease = crypto.randomUUID();
	await env.sessions.claimStop(env.requested, lease);
	const key = (await import('../../paths')).paths.session(env.project.id, env.session.session_id);
	const current = await env.sessions.getSession(env.project.id, env.session.session_id);
	await env.bucket.put(
		key,
		JSON.stringify({
			...current,
			authorization_expires_at: new Date(Date.now() - 1000).toISOString(),
		}),
	);
	const security = await env.sessions.requestStop(env.project.id, env.session.session_id, {
		trigger: 'security',
		force: true,
	});
	expect(security.stop?.id).not.toBe(env.requested.stop?.id);
	await expect(
		env.sessions.updateStop(env.requested, lease, { outcome: 'durable' }),
	).rejects.toBeInstanceOf(ConflictError);
	expect((await env.retirer.stop(security)).stop).toMatchObject({
		trigger: 'security',
		outcome: 'stopped',
	});
	expect(env.calls.destroy).toBe(1);
});

async function preparedStopFixture(sharing?: 'exclusive') {
	const env = await stopFixture(sharing);
	await env.instance.writeFiles([{ path: '/checkpoint/notebook.py', content: '# durable' }]);
	const checkpoint = { token: crypto.randomUUID(), directory: '/checkpoint' };
	const prepare = vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue(checkpoint);
	const resume = vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
	const commitStop = vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
	const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
	const compute = fakeComputeFrom(env.instance);
	const freshWorker = () => {
		const sessions = new SessionService(env.bucket);
		return {
			sessions,
			retirer: new SessionRetirer({
				...env,
				sessions,
				compute,
				persistWorkspace: 'source',
				automaticThumbnails: false,
			}),
		};
	};
	return { ...env, checkpoint, prepare, resume, commitStop, capture, compute, freshWorker };
}

it.each(['attach', 'exec'] as const)(
	'reconciles lost destroy acknowledgement after provider-confirmed absence during %s',
	async (confirmation) => {
		const env = await preparedStopFixture();
		let exists = true;
		const destroy = vi.spyOn(env.instance, 'destroy').mockImplementation(async () => {
			exists = false;
			throw new Error('Destroy acknowledgement lost');
		});
		const exec = env.instance.exec.bind(env.instance);
		vi.spyOn(env.instance, 'exec').mockImplementation((command, options) => {
			if (!exists) throw new NotFoundError('Provider confirms sandbox absent');
			return exec(command, options);
		});
		if (confirmation === 'attach')
			env.compute.connectExisting = () => {
				if (!exists) throw new NotFoundError('Provider confirms sandbox absent');
				return env.instance;
			};
		const pending = await env.retirer.stop(env.requested);
		expect(pending.stop).toMatchObject({ outcome: 'stopping', runtime_state: 'stopped' });
		expect(pending.sandbox_reclaimed_at).toBeUndefined();
		expect(await env.sessions.ownsEditorClaim(pending)).toBe(true);
		expect(env.commitStop).toHaveBeenCalledOnce();
		const worker = env.freshWorker();
		const stopped = await worker.retirer.stop(
			await worker.sessions.getSession(env.project.id, env.session.session_id),
		);
		expect(stopped).toMatchObject({
			status: 'terminated',
			stop: { outcome: 'stopped', finalized_at: expect.any(String) },
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(await worker.sessions.ownsEditorClaim(stopped)).toBe(false);
		expect(env.capture).toHaveBeenCalledOnce();
		expect(destroy).toHaveBeenCalledOnce();
	},
);

it('keeps ownership after destroy timeouts until a later worker confirms destruction', async () => {
	const env = await preparedStopFixture();
	const destroy = vi
		.spyOn(env.instance, 'destroy')
		.mockRejectedValueOnce(new Error('Provider timeout'))
		.mockRejectedValueOnce(new Error('Provider still unavailable'))
		.mockResolvedValue();
	vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockResolvedValue({
		ok: true,
		state: 'stopped',
		token: env.checkpoint.token,
	});
	await env.retirer.stop(env.requested);
	const worker = env.freshWorker();
	const pending = await worker.retirer.stop(
		await worker.sessions.getSession(env.project.id, env.session.session_id),
	);
	expect(pending.stop?.outcome).toBe('stopping');
	expect(pending.sandbox_reclaimed_at).toBeUndefined();
	expect(await worker.sessions.ownsEditorClaim(pending)).toBe(true);
	expect(await worker.sessions.countActiveForUser(ACTOR)).toBe(1);
	const stopped = await env.freshWorker().retirer.stop(pending);
	expect(stopped).toMatchObject({
		status: 'terminated',
		stop: { outcome: 'stopped' },
		sandbox_reclaimed_at: expect.any(String),
	});
	expect(await worker.sessions.ownsEditorClaim(stopped)).toBe(false);
	expect(env.capture).toHaveBeenCalledOnce();
	expect(destroy).toHaveBeenCalledTimes(3);
});

it.each(
	['capture receipt', 'checkpoint receipt'].flatMap((boundary) =>
		[false, true].map((committed) => ({ boundary, committed })),
	),
)(
	'resumes without destruction after failed $boundary write (committed=$committed)',
	async ({ boundary, committed }) => {
		const env = await preparedStopFixture();
		const put = env.bucket.put.bind(env.bucket);
		const key = paths.session(env.project.id, env.session.session_id);
		let injected = false;
		const write = vi.spyOn(env.bucket, 'put').mockImplementation(async (path, body, options) => {
			if (path === key && typeof body === 'string' && !injected) {
				const value = SessionSchema.parse(JSON.parse(body));
				if (
					boundary === 'capture receipt'
						? value.last_durable_capture && value.stop?.outcome === 'capturing'
						: value.stop?.outcome === 'durable'
				) {
					injected = true;
					if (committed) await put(path, body, options);
					throw new Error('Receipt write acknowledgement failed');
				}
			}
			return put(path, body, options);
		});
		try {
			const retained = await env.retirer.stop(env.requested);
			expect(injected).toBe(true);
			expect(retained).toMatchObject({
				status: 'running',
				stop: {
					outcome: 'uncertain',
					runtime_state: 'running',
					failure: { code: 'CAPTURE_RECEIPT_FAILED' },
				},
			});
			expect(env.resume).toHaveBeenCalledOnce();
			expect(env.commitStop).not.toHaveBeenCalled();
			expect(env.calls.destroy).toBe(0);
			expect(await env.sessions.ownsEditorClaim(retained)).toBe(true);
			const worker = env.freshWorker();
			await worker.retirer.stop(retained);
			expect(env.prepare).toHaveBeenCalledOnce();
			const retry = await worker.sessions.requestStop(env.project.id, env.session.session_id, {
				key: 'repaired',
				previousId: retained.stop!.id,
			});
			expect((await worker.retirer.stop(retry)).stop?.outcome).toBe('stopped');
			expect(env.calls.destroy).toBe(1);
		} finally {
			write.mockRestore();
		}
	},
);

it.each(
	['fence', 'reclaim marker', 'stopping receipt'].flatMap((boundary) =>
		[false, true].map((committed) => ({ boundary, committed })),
	),
)(
	'retries failed $boundary after confirmed absence (committed=$committed)',
	async ({ boundary, committed }) => {
		const env = await preparedStopFixture();
		env.compute.connectExisting = () => {
			throw new NotFoundError('Provider confirms sandbox absent');
		};
		const create = vi.spyOn(env.compute, 'create');
		const key = paths.session(env.project.id, env.session.session_id);
		const source = paths.project(env.project.id).notebook(env.notebook.id).source;
		const put = env.bucket.put.bind(env.bucket);
		let injected = false;
		vi.spyOn(env.bucket, 'put').mockImplementation(async (path, body, options) => {
			if (typeof body === 'string' && !injected) {
				const session = path === key ? SessionSchema.parse(JSON.parse(body)) : undefined;
				const matches =
					boundary === 'fence'
						? path === source
						: boundary === 'reclaim marker'
							? !!session?.sandbox_reclaimed_at
							: session?.stop?.outcome === 'stopping';
				if (matches) {
					injected = true;
					if (committed) await put(path, body, options);
					throw new Error('Cleanup acknowledgement failed');
				}
			}
			return put(path, body, options);
		});
		const first = env.freshWorker();
		const pending = await first.retirer.stop(env.requested);
		expect(injected).toBe(true);
		expect(pending.stop?.outcome).toBe(
			boundary === 'stopping receipt' && !committed ? 'pending' : 'stopping',
		);
		expect(await first.sessions.ownsEditorClaim(pending)).toBe(true);
		const second = env.freshWorker();
		const stopped = await second.retirer.stop(pending);
		expect(stopped).toMatchObject({
			status: 'terminated',
			stop: { outcome: 'stopped', finalized_at: expect.any(String) },
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(await second.sessions.ownsEditorClaim(stopped)).toBe(false);
		expect(env.capture).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(env.calls.destroy).toBe(0);
	},
);

it.each(['status', 'prepare', 'abort'] as const)(
	'releases ownership and capacity when the provider confirms absence during capture %s',
	async (action) => {
		const env = await stopFixture();
		vi.spyOn(env.instance, 'exec').mockImplementation(async (command) => {
			if (command.includes(`"action":"${action}"`))
				throw new NotFoundError('Provider confirms sandbox absent');
			if (command.includes('"action":"prepare"')) throw new Error('Prepare reply lost');
			return execResult(true, JSON.stringify({ ok: true, state: 'running', generation: 0 }), '');
		});
		const stopped = await env.retirer.stop(env.requested);
		expect(stopped).toMatchObject({
			status: 'terminated',
			stop: { outcome: 'stopped', finalized_at: expect.any(String) },
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
		expect(await env.sessions.countActiveForUser(ACTOR)).toBe(0);
		expect(env.calls.destroy).toBe(0);
	},
);

it.each(['timeout', 'source', 'storage'] as const)(
	'keeps ownership when capture fails because of %s without confirmed runtime absence',
	async (failure) => {
		const env = await stopFixture();
		if (failure === 'storage')
			vi.spyOn(env.notebooks, 'prepareSessionCapture').mockRejectedValue(
				new NotFoundError('Missing object'),
			);
		vi.spyOn(env.instance, 'exec').mockImplementation(async (command) => {
			if (failure === 'timeout') throw new Error('Provider timeout');
			if (command.includes('"action":"prepare"'))
				return execResult(true, JSON.stringify({ ok: false, code: 'SOURCE_MISSING' }), '');
			return execResult(true, JSON.stringify({ ok: true, state: 'running', generation: 0 }), '');
		});
		const retained = await env.retirer.stop(env.requested);
		expect(retained.stop?.outcome).toBe('retained');
		expect(retained.sandbox_reclaimed_at).toBeUndefined();
		expect(await env.sessions.ownsEditorClaim(retained)).toBe(true);
		expect(await env.sessions.countActiveForUser(ACTOR)).toBe(1);
		expect(env.calls.destroy).toBe(0);
	},
);

it('records secondary shutdowns after a failed capture so background capture and restart work', async () => {
	const env = await stopFixture();
	for (const surface of ['vscode', 'opencode'] as const)
		await env.sessions.setSurfaceState(env.project.id, env.session.session_id, surface, {
			status: 'stopping',
			attempt_id: crypto.randomUUID(),
		});
	vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockRejectedValueOnce(
		new RuntimeCaptureError('SOURCE_MISSING', 'running'),
	);
	const retained = await env.retirer.stop(env.requested);
	expect(retained.stop?.outcome).toBe('retained');
	for (const surface of ['vscode', 'opencode'] as const)
		expect(retained.surfaces?.[surface]?.status).toBe('stopped');
	const prepare = vi
		.spyOn(RuntimeCaptureClient.prototype, 'prepare')
		.mockRejectedValue(new RuntimeCaptureError('SOURCE_MISSING', 'running'));
	const capture = new SessionCaptureCoordinator({
		...env,
		compute: fakeComputeFrom(env.instance),
		persistWorkspace: 'source',
	});
	const result = await capture.capture(retained, env.instance);
	expect(result.critical).toMatchObject({ code: 'SOURCE_MISSING' });
	expect(prepare).toHaveBeenCalledTimes(2);
	for (const surface of ['vscode', 'opencode'] as const)
		expect(
			(await env.sessions.beginSurfaceStart(env.project.id, env.session.session_id, surface))
				.transitioned,
		).toBe(true);
});

it('records each secondary shutdown independently when one process refuses to stop', async () => {
	const env = await stopFixture();
	for (const surface of ['vscode', 'opencode'] as const)
		await env.sessions.setSurfaceState(env.project.id, env.session.session_id, surface, {
			status: 'stopping',
			attempt_id: crypto.randomUUID(),
		});
	vi.spyOn(env.instance, 'exec').mockImplementation(async (command) =>
		execResult(!command.includes('opencode'), '', ''),
	);
	const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
	const retained = await env.retirer.stop(env.requested);
	expect(retained.surfaces?.vscode?.status).toBe('stopped');
	expect(retained.surfaces?.opencode?.status).toBe('failed');
	expect(retained.stop?.outcome).toBe('uncertain');
	expect(capture).not.toHaveBeenCalled();
	expect(env.calls.destroy).toBe(0);
	expect(await env.sessions.ownsEditorClaim(retained)).toBe(true);
});

it.each([true, false])(
	'does not overwrite a superseding surface stop when execution succeeds=%s',
	async (success) => {
		const env = await stopFixture();
		const newerAttempt = crypto.randomUUID();
		await env.sessions.setSurfaceState(env.project.id, env.session.session_id, 'vscode', {
			status: 'stopping',
			attempt_id: crypto.randomUUID(),
		});
		vi.spyOn(env.instance, 'exec').mockImplementation(async () => {
			await env.sessions.setSurfaceState(env.project.id, env.session.session_id, 'vscode', {
				status: 'stopping',
				attempt_id: newerAttempt,
			});
			return execResult(success, '', '');
		});
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
		const retained = await env.retirer.stop(env.requested);
		expect(retained.surfaces?.vscode).toMatchObject({
			status: 'stopping',
			attempt_id: newerAttempt,
		});
		expect(capture).not.toHaveBeenCalled();
		expect(env.calls.destroy).toBe(0);
	},
);

it('cleans up a missing sandbox discovered while stopping a secondary surface', async () => {
	const env = await stopFixture();
	await env.sessions.setSurfaceState(env.project.id, env.session.session_id, 'vscode', {
		status: 'stopping',
		attempt_id: crypto.randomUUID(),
	});
	vi.spyOn(env.instance, 'exec').mockRejectedValue(new NotFoundError('Sandbox absent'));
	const stopped = await env.retirer.stop(env.requested);
	expect(stopped.stop?.outcome).toBe('stopped');
	expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
	expect(await env.sessions.countActiveForUser(ACTOR)).toBe(0);
	expect(env.calls.destroy).toBe(0);
});

it('cleans up confirmed runtime absence while resuming after a failed capture', async () => {
	const env = await stopFixture();
	vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue({
		token: crypto.randomUUID(),
		directory: '/checkpoint',
	});
	vi.spyOn(env.instance, 'exec').mockRejectedValue(new NotFoundError('Sandbox absent'));
	const stopped = await env.retirer.stop(env.requested);
	expect(stopped.stop?.outcome).toBe('stopped');
	expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
	expect(await env.sessions.countActiveForUser(ACTOR)).toBe(0);
});

it.each(['reconcileRetained', 'reclaim'] as const)(
	'%s finishes an unknown-runtime retained stop once the provider confirms absence',
	async (entry) => {
		const env = await stopFixture();
		const lease = crypto.randomUUID();
		await env.sessions.claimStop(env.requested, lease);
		const retained = await env.sessions.updateStop(env.requested, lease, {
			outcome: 'uncertain',
			runtime_state: 'unknown',
			failure: { code: 'RUNTIME_CAPTURE_UNAVAILABLE', retryable: true },
		});
		await env.sessions.releaseStopLease(retained, lease);
		vi.spyOn(env.instance, 'exec').mockRejectedValue(new NotFoundError('Sandbox absent'));
		const fence = vi.spyOn(env.notebooks, 'fenceSessionPublications');
		if (entry === 'reclaim') {
			await env.sessions.markTerminated(env.project.id, env.session.session_id);
			expect(await env.retirer.reclaim(retained)).toEqual({ reclaimed: true, saved: false });
		} else {
			await env.retirer.reconcileRetained(retained);
		}
		const current = await env.sessions.getSession(env.project.id, env.session.session_id);
		expect(current.stop).toMatchObject({ outcome: 'stopped', previous_id: retained.stop!.id });
		expect(fence).toHaveBeenCalled();
		expect(await env.sessions.ownsEditorClaim(current)).toBe(false);
		expect(await env.sessions.countActiveForUser(ACTOR)).toBe(0);
		expect(env.calls.destroy).toBe(0);
	},
);

it('fences publication before releasing a receipt finalized by sandbox reclamation', async () => {
	const env = await stopFixture();
	const lease = crypto.randomUUID();
	await env.sessions.claimStop(env.requested, lease);
	const retained = await env.sessions.updateStop(env.requested, lease, {
		outcome: 'retained',
		runtime_state: 'running',
	});
	await env.sessions.releaseStopLease(retained, lease);
	const reclaimed = await env.sessions.markSandboxReclaimed(
		env.project.id,
		env.session.session_id,
		new Date().toISOString(),
		env.session.sandbox_id,
	);
	expect(reclaimed.stop?.outcome).toBe('stopped');
	const order: string[] = [];
	vi.spyOn(env.notebooks, 'fenceSessionPublications').mockImplementation(async () => {
		order.push('fence');
		return undefined as never;
	});
	const release = env.sessions.releaseEditorFor.bind(env.sessions);
	vi.spyOn(env.sessions, 'releaseEditorFor').mockImplementation(async (session) => {
		order.push('release');
		return release(session);
	});
	const stopped = await env.retirer.stop(reclaimed);
	expect(order).toEqual(['fence', 'release']);
	expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
});

it.each(['matching', 'missing', 'stale', 'newer save'] as const)(
	'recovers a lost commit with unavailable lifecycle and %s stop receipt',
	async (receipt) => {
		const env = await preparedStopFixture();
		await env.instance.writeFiles([{ path: '/checkpoint/notebook.py', content: '# latest' }]);
		env.commitStop.mockRejectedValue(new RuntimeCaptureError('CAPTURE_UNAVAILABLE'));
		const pending = await env.retirer.stop(env.requested);
		expect(pending.stop?.outcome).toBe('durable');
		vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockRejectedValue(
			new RuntimeCaptureError('CAPTURE_UNAVAILABLE'),
		);
		if (receipt !== 'missing')
			await env.instance.writeFiles([
				{
					path: `/tmp/marimohub-bridge/${env.session.sandbox_id}/lifecycle/stop.json`,
					content: JSON.stringify({
						state: 'stopped',
						token: receipt === 'stale' ? crypto.randomUUID() : env.checkpoint.token,
						processes: {},
					}),
				},
			]);
		if (receipt === 'newer save')
			await env.sessions.acknowledgeRuntimeSave(env.project.id, env.session.session_id);
		const worker = env.freshWorker();
		const result = await worker.retirer.reclaim(pending);
		expect(result.reclaimed).toBe(receipt === 'matching');
		expect(env.calls.destroy).toBe(receipt === 'matching' ? 1 : 0);
		expect(await worker.sessions.ownsEditorClaim(pending)).toBe(receipt !== 'matching');
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# latest',
		);
		expect(env.capture).toHaveBeenCalledOnce();
	},
);

it('retries confirmed stop after restart and waits for provider absence across workers', async () => {
	const env = await preparedStopFixture();
	vi.spyOn(env.instance, 'destroy')
		.mockRejectedValueOnce(new Error('lost response'))
		.mockResolvedValue();
	const pending = await env.retirer.stop(env.requested);
	expect(pending.stop?.runtime_state).toBe('stopped');
	vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockRejectedValue(
		new RuntimeCaptureError('CAPTURE_UNAVAILABLE'),
	);
	const active = vi
		.fn()
		.mockResolvedValueOnce([{ id: env.session.sandbox_id }])
		.mockResolvedValue([]);
	Object.assign(env.compute, { listActive: active });
	const first = await env.freshWorker().retirer.stop(pending);
	expect(first.sandbox_reclaimed_at).toBeUndefined();
	expect(await env.sessions.ownsEditorClaim(first)).toBe(true);
	expect(active).toHaveBeenCalledOnce();
	await Promise.all([env.freshWorker().retirer.stop(first), env.freshWorker().retirer.stop(first)]);
	const stopped = await env.sessions.getSession(env.project.id, first.session_id);
	expect(stopped.status).toBe('terminated');
	expect(stopped.sandbox_reclaimed_at).toBeDefined();
	expect(await env.sessions.ownsEditorClaim(stopped)).toBe(false);
	expect(env.capture).toHaveBeenCalledOnce();
	expect(env.commitStop).toHaveBeenCalledOnce();
});

it('does not accept a stop receipt across a racing dirty generation', async () => {
	const env = await preparedStopFixture();
	env.commitStop.mockRejectedValue(new RuntimeCaptureError('CAPTURE_UNAVAILABLE'));
	const pending = await env.retirer.stop(env.requested);
	vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockRejectedValue(
		new RuntimeCaptureError('CAPTURE_UNAVAILABLE'),
	);
	vi.spyOn(RuntimeCaptureClient.prototype, 'hasStopReceipt').mockImplementationOnce(async () => {
		await env.sessions.acknowledgeRuntimeSave(env.project.id, pending.session_id);
		return true;
	});
	const result = await env.freshWorker().retirer.stop(pending);
	expect(result.save_dirty).toBeDefined();
	expect(result.stop?.outcome).toBe('durable');
	expect(env.calls.destroy).toBe(0);
});

it('finishes a lost commit after independent confirmation that compute disappeared', async () => {
	const env = await preparedStopFixture();
	env.commitStop.mockRejectedValue(new RuntimeCaptureError('CAPTURE_UNAVAILABLE'));
	const pending = await env.retirer.stop(env.requested);
	vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockRejectedValue(
		new RuntimeCaptureError('CAPTURE_UNAVAILABLE'),
	);
	env.instance.isAbsent = async () => true;
	const result = await env.freshWorker().retirer.stop(pending);
	expect(result.status).toBe('terminated');
	expect(result.sandbox_reclaimed_at).toBeDefined();
	expect(env.calls.destroy).toBe(0);
});

it('leaves a stalled recovery pending and releases the lease for a fresh status check', async () => {
	const env = await preparedStopFixture();
	vi.spyOn(env.instance, 'destroy').mockRejectedValueOnce(new Error('delete failed'));
	const pending = await env.retirer.stop(env.requested);
	const late = Promise.withResolvers<{ ok: true; state: string; token: string }>();
	vi.spyOn(RuntimeCaptureClient.prototype, 'status')
		.mockReturnValueOnce(late.promise)
		.mockResolvedValue({ ok: true, state: 'stopped', token: env.checkpoint.token });
	vi.useFakeTimers();
	try {
		const retry = env.freshWorker().retirer.stop(pending);
		await vi.advanceTimersByTimeAsync(10000);
		expect((await retry).sandbox_reclaimed_at).toBeUndefined();
		late.resolve({ ok: true, state: 'paused', token: crypto.randomUUID() });
		expect(env.calls.destroy).toBe(0);
		const recovered = await env.freshWorker().retirer.stop(pending);
		expect(recovered.status).toBe('terminated');
		expect(env.calls.destroy).toBe(1);
	} finally {
		vi.useRealTimers();
	}
});
