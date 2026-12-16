import { z } from 'zod';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import { RuntimeCaptureClient } from './runtimeCapture';
import { WarmPoolStore } from './WarmPoolStore';
import { execResult, readFileFailure } from '../../ports/sandbox';
import {
	makeFakeSandbox,
	ACTOR,
	appClaimHolder,
	makeLocalSource,
	makeSession,
	MemoryBucket,
	RecordingCompute,
} from '../../testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createNotebookId,
	createProjectId,
	createSandboxId,
	createSessionId,
	createVersionId,
} from '../../ids';
import type { SandboxId } from '../../ids';
import { paths } from '../../paths';
import { Millis } from '../../duration';
import { NotFoundError } from '../../errors';
import type { SandboxInstance, SandboxProvider } from '../../ports/sandbox';
import type { Session } from '../../schema';

import { CatalogService } from '../catalog/CatalogService';
import { NotebookService } from '../content/NotebookService';
import { AppPoolService } from './AppPoolService';
import { ReconciliationService } from './ReconciliationService';
import { SandboxDiagnosticLease } from './SandboxDiagnosticLease';
import { SessionService } from './SessionService';
import { SessionRetirer } from './SessionRetirer';

describe('ReconciliationService', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;
	let notebooks: NotebookService;
	let compute: RecordingCompute;
	let reconciler: ReconciliationService;

	const notebookId = createNotebookId();
	const projectId = createProjectId();
	// Sandbox ids must be well-formed: the session schema validates `sandbox_id`,
	// and the reconciler matches it against the provider's reported ids.
	const terminalId = createSandboxId();
	const goneId = createSandboxId();
	const healthyId = createSandboxId();
	const orphanId = createSandboxId();
	const inflightId = createSandboxId();

	afterEach(() => {
		vi.restoreAllMocks();
	});

	beforeEach(() => {
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
		notebooks = new NotebookService(bucket, new CatalogService(bucket));
		compute = new RecordingCompute();
		const attach = compute.connectExisting.bind(compute);
		vi.spyOn(compute, 'connectExisting').mockImplementation((id) => ({
			...attach(id),
			readFileBounded: async (path) =>
				path === '/workspace/notebook.py'
					? { success: true, content: 'print(1)' }
					: readFileFailure('NOT_FOUND'),
		}));
		reconciler = new ReconciliationService(sessions, notebooks, compute, bucket, 'source');
		vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue({
			token: crypto.randomUUID(),
			directory: '/workspace',
		});
		vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
		vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
		// Rule 1 commits the session's edits before destroying the sandbox; stub the
		// notebook metadata (local source → edits persist) and commitSession so the
		// cases that don't assert it don't need a populated catalog. The teardown
		// wiring itself is asserted in its own test below.
		vi.spyOn(notebooks, 'getNotebook').mockResolvedValue({ source: makeLocalSource() } as never);
		vi.spyOn(notebooks, 'prepareSessionCapture').mockResolvedValue({
			source: makeLocalSource(),
		} as never);
		vi.spyOn(notebooks, 'commitSession').mockResolvedValue({
			versionId: createVersionId(),
			newVersion: false,
			capturedHtml: false,
			capturedSession: false,
		});
	});

	const createSession = (sandboxId: SandboxId) =>
		sessions.createSession({
			notebook_id: notebookId,
			project_id: projectId,
			user_id: ACTOR,
			sandbox_id: sandboxId,
		});

	const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

	/** Write a session record directly, for statuses the service has no setter for. */
	async function putSession(overrides: Partial<Session>): Promise<Session> {
		const session = makeSession({ project_id: projectId, notebook_id: notebookId, ...overrides });
		await bucket.put(
			paths.session(session.project_id, session.session_id),
			JSON.stringify(session),
		);
		return session;
	}

	it('separates GPU requests on retained records from live sessions', async () => {
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		sessions = new SessionService(bucket, metrics);
		const now = iso(0);
		await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			compute_resources: { gpu: 'A100:2' },
			stop: {
				id: crypto.randomUUID(),
				trigger: 'idle',
				force: false,
				outcome: 'retained',
				runtime_state: 'running',
				requested_at: now,
				updated_at: now,
			},
		});
		await sessions.expireStale();
		expect(metrics.gauge).toHaveBeenCalledWith('sessions.live', 0);
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.gpu_allocated', 2, {
			mode: 'edit',
			state: 'unreclaimed',
			compute: 'gpu',
		});
	});

	it('counts devices separately, resets gauges and excludes reclaimed orphans', async () => {
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		sessions = new SessionService(bucket, metrics);
		const service = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			undefined,
			{ metrics },
		);
		const live = await putSession({
			status: 'running',
			sandbox_id: healthyId,
			last_heartbeat: iso(0),
			compute_resources: { gpu: 'A100:4' },
		});
		const tags = { mode: 'edit', state: 'running', compute: 'gpu' };
		await sessions.expireStale();
		expect(metrics.gauge).toHaveBeenCalledWith('sessions.active', 1, tags);
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.gpu_allocated', 4, tags);
		compute.active = [{ id: orphanId, createdAt: iso(-60000) }];
		await service.reconcile({ orphanGraceMs: 120000 });
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.orphans', 1);
		expect(metrics.increment).toHaveBeenCalledWith('sessions.stop', 1, {
			mode: 'edit',
			reason: 'provider_loss',
			outcome: 'lost',
		});
		await sessions.markSandboxReclaimed(projectId, live.session_id, iso(0));
		metrics.gauge.mockClear();
		await sessions.expireStale();
		await service.reconcile({ orphanGraceMs: 0 });
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.orphans', 0);
		expect(metrics.gauge).toHaveBeenCalledWith(
			'sandbox.orphan_discovery_timestamp_seconds',
			expect.any(Number),
		);
		vi.spyOn(compute, 'listActive').mockRejectedValueOnce(new Error('inventory failed'));
		await expect(service.reconcile()).rejects.toThrow('inventory failed');
		expect(metrics.gauge).toHaveBeenLastCalledWith(
			'sandbox.orphan_discovery_timestamp_seconds',
			-1,
		);
		expect(metrics.gauge).toHaveBeenCalledWith('sessions.active', 0, tags);
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.gpu_allocated', 0, tags);
	});

	it.each(['coreweave', 'kubernetes', 'external-provider'])(
		'protects %s warm sandboxes and fails closed on unreadable ownership',
		async (backend) => {
			const store = new WarmPoolStore(bucket, backend);
			await store.mutate((record) => {
				record.pools.push({
					key: 'default',
					failures: 0,
					retry_at: 0,
					members: [
						{
							sandbox_id: inflightId,
							state: 'creating',
							token: 'token',
							assigned: false,
							created_at: Date.now() - 60_000,
							checked_at: 0,
							ready_until: Date.now() + 60_000,
							operation_until: Date.now() + 60_000,
						},
					],
				});
			});
			compute.active = [
				{ id: inflightId, createdAt: iso(-60_000) },
				{ id: orphanId, createdAt: iso(-60_000) },
			];
			expect((await reconciler.reconcile({ orphanGraceMs: 1_000 })).orphanSandboxIds).toEqual([
				orphanId,
			]);
			await bucket.put(paths.warmPool(backend), '{broken');
			expect((await reconciler.reconcile({ orphanGraceMs: 1_000 })).orphansReaped).toBeNull();
		},
	);

	it('skips orphan deletion when warm-pool ownership cannot be listed', async () => {
		compute.active = [{ id: orphanId, createdAt: iso(-60_000) }];
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, 'list').mockImplementation((options) => {
			if (options?.prefix === paths.warmPoolsPrefix) throw new Error('ownership listing failed');
			return list(options);
		});
		expect((await reconciler.reconcile({ orphanGraceMs: 1_000 })).orphansReaped).toBeNull();
		expect(compute.destroyed).toEqual([]);
	});

	it('Rule 3: leaves a recordless sandbox alone when an active job run owns it', async () => {
		const jobSandboxId = createSandboxId();
		compute.active = [
			{ id: jobSandboxId, createdAt: iso(-60 * 60 * 1000) },
			{ id: orphanId, createdAt: iso(-60 * 60 * 1000) },
		];
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => [jobSandboxId],
			},
		);

		const result = await aware.reconcile();

		expect(result.orphansReaped).toBe(1);
		expect(compute.destroyed).toEqual([orphanId]);
	});

	it('Rule 3: does not treat a terminal run marker as live sandbox ownership', async () => {
		const jobSandboxId = createSandboxId();
		compute.active = [{ id: jobSandboxId, createdAt: iso(-60 * 60 * 1000) }];
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => [],
				listActive: async () => [{ run: { sandbox_id: jobSandboxId, status: 'succeeded' } }],
			},
		);

		const result = await aware.reconcile();

		expect(result.orphansReaped).toBe(1);
		expect(compute.destroyed).toEqual([jobSandboxId]);
	});

	it('Rule 3: skips orphan reaping for the sweep when the job-run index is unreadable', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		compute.active = [{ id: orphanId, createdAt: iso(-60 * 60 * 1000) }];
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => {
					throw new Error('bucket down');
				},
			},
		);

		const result = await aware.reconcile();

		expect(result.orphansReaped).toBeNull();
		expect(compute.destroyed).toEqual([]);
		expect(result.skipped).toBe(false);
	});

	it('Rule 3: skips orphan reaping when an active job-run record is unreadable', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		compute.active = [{ id: orphanId, createdAt: iso(-60 * 60 * 1000) }];
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => [],
				listActive: async () => [{ run: null }],
			},
		);

		const result = await aware.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBeNull();
		expect(compute.destroyed).toEqual([]);
	});

	it('Rule 3: skips orphan reaping when job-run marker enumeration is incomplete', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		compute.active = [{ id: orphanId, createdAt: iso(-60 * 60 * 1000) }];
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => [],
				listActiveSnapshot: async () => ({ entries: [], complete: false }),
			},
		);

		const result = await aware.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBeNull();
		expect(compute.destroyed).toEqual([]);
	});

	it('Rule 3: preserves timestamp-less orphan markers when active ownership is unavailable', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		compute.active = [{ id: inflightId }];
		const markerKey = paths.reconcileOrphan(inflightId);
		await bucket.put(markerKey, JSON.stringify({ first_seen: Date.now() - 60_000 }));
		const aware = new ReconciliationService(
			sessions,
			notebooks,
			compute,
			bucket,
			'source',
			undefined,
			{
				activeSandboxIds: async () => {
					throw new Error('bucket down');
				},
			},
		);

		await aware.reconcile({ orphanGraceMs: 1_000 });

		expect(await bucket.get(markerKey)).not.toBeNull();
		expect(compute.destroyed).toEqual([]);
	});

	it('skips cleanly when the provider cannot enumerate', async () => {
		const noList: SandboxProvider = {
			create: () => ({}) as unknown as SandboxInstance,
			async proxy() {
				return null;
			},
		};
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		const r = new ReconciliationService(
			sessions,
			notebooks,
			noList,
			bucket,
			'source',
			undefined,
			undefined,
			{ metrics },
		);

		const result = await r.reconcile();
		expect(metrics.gauge).toHaveBeenCalledWith('sandbox.orphan_discovery_timestamp_seconds', 0);
		expect(metrics.gauge).not.toHaveBeenCalledWith('sandbox.orphans', expect.anything());
		expect(result).toEqual({
			skipped: true,
			reclaimed: 0,
			unreclaimedTerminal: 0,
			oldestUnreclaimedAgeMs: null,
			markedDead: 0,
			orphansReaped: null,
			orphanSandboxIds: [],
			markedDeadSessions: [],
		});
	});

	it.each([false, true])(
		'reclaims an idle expired claim with listActive=%s and no listed sandbox',
		async (enumerates) => {
			const session = await putSession({
				status: 'expired',
				sandbox_id: terminalId,
				started_at: iso(-60 * 60_000),
				last_heartbeat: iso(-60 * 60_000),
			});
			await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
			compute.active = [{ id: terminalId }];
			const provider: SandboxProvider = {
				connectExisting: compute.connectExisting.bind(compute),
				create: compute.create.bind(compute),
				proxy: async () => null,
				...(enumerates ? { listActive: async () => [] } : {}),
			};
			const service = new ReconciliationService(sessions, notebooks, provider, bucket, 'source');
			const result = await service.reconcile();
			expect(result).toMatchObject({
				reclaimed: 1,
				unreclaimedTerminal: 0,
				oldestUnreclaimedAgeMs: null,
			});
			expect(
				(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
			).toBeDefined();
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
			expect((await service.reconcile()).reclaimed).toBe(0);
		},
	);

	it('clears a backlog of expired sessions whose sandboxes are already gone', async () => {
		const records = await Promise.all(
			Array.from({ length: 7 }, async () => {
				const session = await putSession({
					notebook_id: createNotebookId(),
					status: 'expired',
					sandbox_id: createSandboxId(),
					started_at: iso(-25 * 24 * 60 * 60_000),
					last_heartbeat: iso(-25 * 24 * 60 * 60_000),
				});
				await sessions.claimEditor(projectId, session.notebook_id, session.session_id, 'shared');
				return session;
			}),
		);
		const { instance, calls } = makeFakeSandbox();
		vi.spyOn(instance, 'exec').mockRejectedValue(new NotFoundError('Sandbox is gone'));
		const create = vi.fn(() => {
			throw new Error('Must not allocate a replacement');
		});
		const service = new ReconciliationService(
			sessions,
			notebooks,
			{ create, connectExisting: () => instance, proxy: async () => null },
			bucket,
			'source',
		);

		expect(await service.reclaimTerminalSessions()).toEqual({
			reclaimed: 7,
			unreclaimedTerminal: 0,
			oldestUnreclaimedAgeMs: null,
		});
		for (const session of records) {
			expect(
				(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
			).toBeDefined();
			expect(
				(await sessions.getEditorClaim(projectId, session.notebook_id))?.session_id,
			).toBeNull();
		}
		expect((await service.reclaimTerminalSessions()).reclaimed).toBe(0);
		expect(calls.destroy).toBe(7);
		expect(create).not.toHaveBeenCalled();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
	});

	it('retries failed terminal destruction and reports the retained claim', async () => {
		const session = await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			started_at: iso(-60 * 60_000),
			last_heartbeat: iso(-60 * 60_000),
		});
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const { instance } = makeFakeSandbox({ execResult: execResult(true, '0', '') });
		const destroy = vi.spyOn(instance, 'destroy').mockRejectedValueOnce(new Error('provider down'));
		const service = new ReconciliationService(
			sessions,
			notebooks,
			{ create: () => instance, connectExisting: () => instance, proxy: async () => null },
			bucket,
			'source',
		);
		expect(await service.reconcile()).toMatchObject({
			reclaimed: 0,
			unreclaimedTerminal: 1,
			oldestUnreclaimedAgeMs: expect.any(Number),
		});
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
		expect((await service.reconcile()).reclaimed).toBe(1);
		expect(destroy).toHaveBeenCalledTimes(2);
	});

	it('bounds claim pages across 2k reclaimed records and caches released claims', async () => {
		for (let i = 0; i < 2000; i++) {
			const session = await putSession({
				notebook_id: createNotebookId(),
				status: 'terminated',
				sandbox_id: terminalId,
				sandbox_reclaimed_at: iso(0),
			});
			await bucket.put(
				paths.editorClaim(projectId, session.notebook_id),
				JSON.stringify({ session_id: null, sharing: 'shared', claimed_at: iso(0) }),
			);
		}
		const get = vi.spyOn(bucket, 'get');
		const reclaim = vi.spyOn(SessionRetirer.prototype, 'reclaim');
		expect(await reconciler.reclaimTerminalSessions()).toEqual({
			reclaimed: 0,
			unreclaimedTerminal: 0,
			oldestUnreclaimedAgeMs: null,
		});
		expect(get).toHaveBeenCalledTimes(2100);
		for (let page = 1; page < 20; page++) {
			get.mockClear();
			await reconciler.reclaimTerminalSessions();
			expect(get).toHaveBeenCalledTimes(100);
		}
		get.mockClear();
		await reconciler.reclaimTerminalSessions();
		expect(reclaim).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});

	it('retries a failed claim release after the sandbox is marked reclaimed', async () => {
		const session = await putSession({ status: 'terminated', sandbox_id: terminalId });
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const put = bucket.put.bind(bucket);
		const claimKey = paths.editorClaim(projectId, notebookId);
		let failRelease = true;
		vi.spyOn(bucket, 'put').mockImplementation((key, ...args) => {
			if (key === claimKey && failRelease) {
				throw new Error('claim write unavailable');
			}
			return put(key, ...args);
		});
		expect((await reconciler.reclaimTerminalSessions()).reclaimed).toBe(1);
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
		failRelease = false;
		const restarted = new ReconciliationService(sessions, notebooks, compute, bucket, 'source');
		expect(await restarted.reclaimTerminalSessions()).toEqual({
			reclaimed: 0,
			unreclaimedTerminal: 0,
			oldestUnreclaimedAgeMs: null,
		});
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
		expect(compute.destroyed).toEqual([terminalId]);
	});

	it.each(['list', 'read', 'corrupt'] as const)(
		'keeps reclaiming sessions when claim cleanup has a %s failure and retries cleanup',
		async (failure) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const reclaimed = await putSession({
				status: 'terminated',
				sandbox_id: terminalId,
				sandbox_reclaimed_at: iso(0),
			});
			await sessions.claimEditor(projectId, notebookId, reclaimed.session_id, 'shared');
			const claimKey = paths.editorClaim(projectId, notebookId);
			const claim = await (await bucket.get(claimKey))!.text();
			const pendingId = createSandboxId();
			await putSession({
				notebook_id: createNotebookId(),
				status: 'terminated',
				sandbox_id: pendingId,
			});
			const list = bucket.list.bind(bucket);
			const get = bucket.get.bind(bucket);
			const listSpy = vi.spyOn(bucket, 'list').mockImplementation((options) => {
				if (failure === 'list' && options?.prefix === '_system/editors/')
					throw new Error('listing unavailable');
				return list(options);
			});
			const getSpy = vi.spyOn(bucket, 'get').mockImplementation((key) => {
				if (failure === 'read' && key === claimKey) throw new Error('read unavailable');
				return get(key);
			});
			if (failure === 'corrupt') await bucket.put(claimKey, 'invalid');
			expect((await reconciler.reclaimTerminalSessions()).reclaimed).toBe(1);
			expect(compute.destroyed).toEqual([pendingId]);
			listSpy.mockRestore();
			getSpy.mockRestore();
			if (failure === 'corrupt') await bucket.put(claimKey, claim);
			expect((await reconciler.reclaimTerminalSessions()).reclaimed).toBe(0);
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
			expect(compute.destroyed).toEqual([pendingId]);
		},
	);
	it.each(['edit', 'app'] as const)(
		'releases an orphaned %s claim after session retention and restart',
		async (mode) => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const session = await putSession({
				mode,
				status: 'terminated',
				sandbox_id: terminalId,
				sandbox_reclaimed_at: iso(-86_400_000),
				last_heartbeat: iso(-86_400_000),
			});
			const key =
				mode === 'edit'
					? paths.editorClaim(projectId, notebookId)
					: paths.appClaim(projectId, notebookId);
			await bucket.put(
				key,
				JSON.stringify({
					session_id: session.session_id,
					sharing: 'shared',
					claimed_at: iso(-86_400_000),
				}),
			);
			const put = bucket.put.bind(bucket);
			const failed = vi.spyOn(bucket, 'put').mockImplementation((target, ...args) => {
				if (target === key) throw new Error('claim writes unavailable');
				return put(target, ...args);
			});
			await reconciler.reclaimTerminalSessions();
			expect(await sessions.reapTerminated(Millis.of(1))).toBe(1);
			failed.mockRestore();
			const restarted = new ReconciliationService(sessions, notebooks, compute, bucket, 'source');
			await restarted.reclaimTerminalSessions();
			expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: null });
			expect(compute.destroyed).toEqual([]);
		},
	);

	it.each(['edit', 'app'] as const)(
		'protects a fresh recordless %s claim until the publication grace expires',
		async (mode) => {
			vi.useFakeTimers();
			try {
				const sessionId = createSessionId();
				const key =
					mode === 'edit'
						? paths.editorClaim(projectId, notebookId)
						: paths.appClaim(projectId, notebookId);
				await bucket.put(
					key,
					JSON.stringify({ session_id: sessionId, sharing: 'shared', claimed_at: iso(0) }),
				);
				await reconciler.reclaimTerminalSessions();
				expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: sessionId });
				vi.setSystemTime(Date.now() + 15 * 60_000);
				await reconciler.reclaimTerminalSessions();
				expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: null });
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('revalidates the timestamp before releasing a cached recordless claim', async () => {
		const sessionId = createSessionId();
		const key = paths.editorClaim(projectId, notebookId);
		const claim = { session_id: sessionId, sharing: 'shared', claimed_at: iso(-86_400_000) };
		await bucket.put(key, JSON.stringify(claim));
		vi.spyOn(sessions, 'getSession').mockImplementationOnce(async () => {
			await bucket.put(key, JSON.stringify({ ...claim, claimed_at: iso(0) }));
			throw new NotFoundError('not published');
		});
		await reconciler.reclaimTerminalSessions();
		expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: sessionId });
	});

	it('preserves a successor claim acquired during cleanup', async () => {
		const session = await putSession({ status: 'terminated', sandbox_reclaimed_at: iso(0) });
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const successor = await putSession({ status: 'running' });
		const get = sessions.getSession.bind(sessions);
		vi.spyOn(sessions, 'getSession').mockImplementationOnce(async (...args) => {
			const old = await get(...args);
			await sessions.claimEditor(projectId, notebookId, successor.session_id, 'shared');
			return old;
		});
		await reconciler.reclaimTerminalSessions();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			successor.session_id,
		);
	});

	it('retains a claim when its session read fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const sessionId = createSessionId();
		const key = paths.editorClaim(projectId, notebookId);
		await bucket.put(
			key,
			JSON.stringify({ session_id: sessionId, sharing: 'shared', claimed_at: iso(-86_400_000) }),
		);
		vi.spyOn(sessions, 'getSession').mockRejectedValueOnce(new Error('read unavailable'));
		await reconciler.reclaimTerminalSessions();
		expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: sessionId });
		await reconciler.reclaimTerminalSessions();
		expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: null });
	});

	it('preserves an editor transfer after the original session record is removed', async () => {
		const sessionId = createSessionId();
		const key = paths.editorClaim(projectId, notebookId);
		await bucket.put(
			key,
			JSON.stringify({
				session_id: sessionId,
				sharing: 'shared',
				claimed_at: iso(-86_400_000),
				transfer: {
					takeover_id: 'takeover',
					requested_by: ACTOR,
					expected_activity: 'idle',
					phase: 'ready',
					requested_at: iso(-60_000),
				},
			}),
		);
		await reconciler.reclaimTerminalSessions();
		expect(await (await bucket.get(key))!.json()).toMatchObject({
			session_id: sessionId,
			transfer: { takeover_id: 'takeover' },
		});
	});

	it('advances past a settled slow batch so later stale claims are not starved', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			const notebookIds = Array.from({ length: 9 }, () => createNotebookId()).sort();
			const live = await putSession({ notebook_id: notebookIds[0], status: 'running' });
			const staleId = createSessionId();
			for (const [index, nid] of notebookIds.entries()) {
				await bucket.put(
					paths.editorClaim(projectId, nid),
					JSON.stringify({
						session_id: index === 0 ? live.session_id : index === 8 ? staleId : null,
						sharing: 'shared',
						claimed_at: iso(-86_400_000),
					}),
				);
			}
			const get = sessions.getSession.bind(sessions);
			vi.spyOn(sessions, 'getSession').mockImplementation(async (...args) => {
				if (args[1] === live.session_id) await new Promise((resolve) => setTimeout(resolve, 6_000));
				return get(...args);
			});
			const laterKey = paths.editorClaim(projectId, notebookIds[8]);
			const first = reconciler.reclaimTerminalSessions();
			await vi.advanceTimersByTimeAsync(5_000);
			await first;
			await vi.advanceTimersByTimeAsync(1_000);
			expect(await (await bucket.get(laterKey))!.json()).toMatchObject({ session_id: staleId });
			await reconciler.reclaimTerminalSessions();
			expect(await (await bucket.get(laterKey))!.json()).toMatchObject({ session_id: null });
			expect((await sessions.getEditorClaim(projectId, notebookIds[0]))?.session_id).toBe(
				live.session_id,
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('bounds a hung claim listing without delaying sandbox reclamation or overlapping scans', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			await putSession({ status: 'terminated', sandbox_id: terminalId });
			const missingId = createSessionId();
			const key = paths.editorClaim(projectId, notebookId);
			await bucket.put(
				key,
				JSON.stringify({ session_id: missingId, sharing: 'shared', claimed_at: iso(-86_400_000) }),
			);
			const list = bucket.list.bind(bucket);
			const stalled = Promise.withResolvers<Awaited<ReturnType<typeof bucket.list>>>();
			let block = true;
			const scans = vi.spyOn(bucket, 'list').mockImplementation((options) => {
				if (block && options?.prefix === '_system/editors/') return stalled.promise;
				return list(options);
			});
			const first = reconciler.reclaimTerminalSessions();
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await first).toMatchObject({ reclaimed: 1 });
			expect(compute.destroyed).toEqual([terminalId]);
			await putSession({ status: 'terminated', sandbox_id: goneId });
			expect(await reconciler.reclaimTerminalSessions()).toMatchObject({ reclaimed: 1 });
			expect(
				scans.mock.calls.filter(([options]) => options?.prefix === '_system/editors/'),
			).toHaveLength(1);
			block = false;
			stalled.resolve(await list({ prefix: '_system/editors/' }));
			await vi.advanceTimersByTimeAsync(0);
			expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: missingId });
			await reconciler.reclaimTerminalSessions();
			expect(await (await bucket.get(key))!.json()).toMatchObject({ session_id: null });
			expect(
				scans.mock.calls.filter(([options]) => options?.prefix === '_system/editors/'),
			).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['2', '', '0'])(
		'maintenance requires a confirmed idle expired kernel: %j',
		async (output) => {
			const session = await putSession({
				status: 'expired',
				sandbox_id: terminalId,
				started_at: iso(-60 * 60_000),
			});
			await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
			const { instance, calls } = makeFakeSandbox({ execResult: execResult(true, output, '') });
			const provider = {
				create: () => instance,
				connectExisting: () => instance,
				proxy: async () => null,
			};
			const service = new ReconciliationService(sessions, notebooks, provider, bucket, 'source');
			expect((await service.reclaimTerminalSessions()).reclaimed).toBe(output === '0' ? 1 : 0);
			expect(calls.destroy).toBe(output === '0' ? 1 : 0);
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
				output === '0' ? null : session.session_id,
			);
		},
	);

	it('counts only pending terminal work and reports the oldest retained heartbeat', async () => {
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now);
		const failed = await putSession({
			status: 'failed',
			sandbox_id: terminalId,
			last_heartbeat: new Date(now - 60 * 60_000).toISOString(),
		});
		await putSession({
			status: 'expired',
			sandbox_id: goneId,
			started_at: new Date(now - 60_000).toISOString(),
			last_heartbeat: new Date(now - 60_000).toISOString(),
		});
		await putSession({ status: 'terminated', sandbox_id: healthyId });
		await putSession({ status: 'running', sandbox_id: createSandboxId() });
		await putSession({
			status: 'failed',
			sandbox_id: createSandboxId(),
			sandbox_reclaimed_at: new Date(now).toISOString(),
		});
		const { instance } = makeFakeSandbox();
		const destroy = vi.spyOn(instance, 'destroy');
		const provider: SandboxProvider = {
			proxy: async () => null,
			create: (id) => {
				if (id === failed.sandbox_id) throw new Error('compute unavailable');
				return instance;
			},
		};
		const service = new ReconciliationService(sessions, notebooks, provider, bucket, 'source');
		expect(await service.reclaimTerminalSessions()).toEqual({
			reclaimed: 1,
			unreclaimedTerminal: 2,
			oldestUnreclaimedAgeMs: 60 * 60_000,
		});
		expect(destroy).toHaveBeenCalledOnce();
	});

	it('reclaims healthy sessions while another sandbox destruction is stalled', async () => {
		const stalled = await putSession({ status: 'terminated', sandbox_id: terminalId });
		const healthy = await putSession({ status: 'terminated', sandbox_id: healthyId });
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const provider: SandboxProvider = {
			proxy: async () => null,
			create: (id) => {
				const { instance } = makeFakeSandbox();
				if (id === terminalId)
					instance.destroy = async () => {
						entered.resolve();
						await finish.promise;
					};
				return instance;
			},
		};
		const service = new ReconciliationService(sessions, notebooks, provider, bucket, 'source');
		const pending = service.reclaimTerminalSessions();
		try {
			await entered.promise;
			await vi.waitFor(async () => {
				expect(
					(await sessions.getSession(projectId, healthy.session_id)).sandbox_reclaimed_at,
				).toBeDefined();
			});
			expect(
				(await sessions.getSession(projectId, stalled.session_id)).sandbox_reclaimed_at,
			).toBeUndefined();
		} finally {
			finish.resolve();
		}
		expect(await pending).toEqual({
			reclaimed: 2,
			unreclaimedTerminal: 0,
			oldestUnreclaimedAgeMs: null,
		});
	});

	it('reclaims before a failed provider enumeration', async () => {
		const session = await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			started_at: iso(-60 * 60_000),
		});
		compute.active = [{ id: terminalId }];
		vi.spyOn(compute, 'listActive').mockRejectedValue(new Error('list failed'));
		await expect(reconciler.reconcile()).rejects.toThrow('list failed');
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
	});

	it('shares one short thumbnail deadline across a reconciliation burst', async () => {
		for (const id of [terminalId, goneId]) {
			const session = await createSession(id);
			await sessions.terminate(projectId, session.session_id);
		}
		compute.active = [{ id: terminalId }, { id: goneId }];
		const started = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
		const reclaim = vi.spyOn(SessionRetirer.prototype, 'reclaim').mockImplementation(async () => {
			clock.mockReturnValue(started + 4000);
			return { reclaimed: true, saved: false };
		});
		await reconciler.reconcile();
		expect(reclaim).toHaveBeenCalledTimes(2);
		expect(reclaim.mock.calls.map((call) => call[1]?.thumbnailDeadlineAt)).toEqual([
			started + 3000,
			started + 3000,
		]);
	});

	it('Rule 1: tears down a still-running sandbox behind a terminal record', async () => {
		const session = await createSession(terminalId);
		await sessions.terminate(projectId, session.session_id);
		compute.active = [{ id: terminalId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		// A saving reclaim destroys twice — teardown's destroy, then the confirming
		// one that gates `sandbox_reclaimed_at` (idempotent per the compute contract).
		expect(compute.destroyed).toContain(terminalId);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.sandbox_reclaimed_at).toBeDefined();
	});

	it('Rule 1: commits the expired session with the right actor before destroying', async () => {
		await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			sandbox_url: 'https://kernel.example',
			started_at: iso(-60 * 60_000),
		});
		compute.active = [{ id: terminalId }];

		await reconciler.reconcile();

		// Regression: teardown must receive the NotebookService and the session's
		// user as actor. Previously it got the bucket and a boolean, so the
		// save-on-reap commit silently never ran.
		expect(vi.mocked(notebooks.commitSession)).toHaveBeenCalledWith(
			projectId,
			notebookId,
			expect.anything(),
			ACTOR,
			expect.anything(),
			undefined,
			expect.anything(),
		);
		expect(compute.destroyed).toContain(terminalId);
	});

	it('Rule 1: destroys WITHOUT committing when a live session owns the notebook', async () => {
		// The expired sandbox's content is stale by definition: committing it would
		// clobber the head version the live session is writing, mirror-delete the
		// workspace keys it created, and rewind the FS-snapshot pointer.
		await putSession({ status: 'expired', sandbox_id: terminalId, started_at: iso(-60 * 60_000) });
		const live = await createSession(healthyId);
		await sessions.setRunning(projectId, live.session_id, 'https://kernel.example');
		compute.active = [{ id: terminalId }, { id: healthyId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		expect(compute.destroyed).toEqual([terminalId]);
		expect(notebooks.commitSession).not.toHaveBeenCalled();
	});

	it('Rule 1: leaves a freshly expired record alone until past the provision grace', async () => {
		// `expireStale()` runs immediately before reconcile, so a provision slower
		// than the heartbeat TTL lands here `expired` while still restoring files.
		const session = await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			started_at: iso(-60_000),
		});
		compute.active = [{ id: terminalId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(0);
		expect(compute.destroyed).toEqual([]);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.sandbox_reclaimed_at).toBeUndefined();
	});

	it('Rule 1: a ready record skips the provision grace once its kernel is confirmed idle', async () => {
		const started = iso(-6 * 60_000);
		const session = await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			started_at: started,
			surfaces: { marimo: { status: 'ready', port: 2718, started_at: started } },
		});
		compute.active = [{ id: terminalId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		expect(compute.destroyed).toEqual([terminalId]);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.sandbox_reclaimed_at).toBeDefined();
	});

	it('Rule 1: counts a reclaim that exceeds its budget as unreclaimed', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await putSession({ status: 'terminated', sandbox_id: terminalId });
		vi.spyOn(SessionRetirer.prototype, 'reclaim').mockReturnValue(new Promise(() => {}));
		try {
			const pending = reconciler.reclaimTerminalSessions();
			await vi.advanceTimersByTimeAsync(60_000);
			await expect(pending).resolves.toMatchObject({ reclaimed: 0, unreclaimedTerminal: 1 });
		} finally {
			vi.useRealTimers();
		}
	});

	it('Rule 1: does not re-enter a timed-out reclaim until it settles', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		await putSession({ status: 'terminated', sandbox_id: terminalId });
		const hung = Promise.withResolvers<{ reclaimed: false; reason: 'destroy_failed' }>();
		const reclaim = vi.spyOn(SessionRetirer.prototype, 'reclaim').mockReturnValue(hung.promise);
		try {
			const first = reconciler.reclaimTerminalSessions();
			await vi.advanceTimersByTimeAsync(60_000);
			await expect(first).resolves.toMatchObject({ unreclaimedTerminal: 1 });

			await expect(reconciler.reclaimTerminalSessions()).resolves.toMatchObject({
				unreclaimedTerminal: 1,
			});
			expect(reclaim).toHaveBeenCalledOnce();

			const drained = vi.fn();
			const draining = reconciler.drain().then(drained);
			await vi.advanceTimersByTimeAsync(0);
			expect(drained).not.toHaveBeenCalled();
			hung.resolve({ reclaimed: false, reason: 'destroy_failed' });
			await draining;
			expect(drained).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(0);
			reclaim.mockResolvedValue({ reclaimed: true, saved: false });
			await expect(reconciler.reclaimTerminalSessions()).resolves.toMatchObject({
				reclaimed: 1,
				unreclaimedTerminal: 0,
			});
			expect(reclaim).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('Rule 1: expireStale cannot make reconciliation commit after authorization expiry', async () => {
		const session = await putSession({
			status: 'running',
			sandbox_id: terminalId,
			started_at: iso(-60 * 60_000),
			last_heartbeat: iso(-10 * 60_000),
			authorization_expires_at: iso(-1),
		});
		compute.active = [{ id: terminalId }];

		expect(await sessions.expireStale()).toBe(1);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('expired');
		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		expect(compute.destroyed).toEqual([terminalId]);
		expect(notebooks.commitSession).not.toHaveBeenCalled();
	});

	it('Rule 1: authorization expiry at the boundary overrides provision grace', async () => {
		const now = Date.parse('2026-08-04T12:00:00.000Z');
		vi.spyOn(Date, 'now').mockReturnValue(now);
		const session = await putSession({
			status: 'expired',
			sandbox_id: terminalId,
			started_at: new Date(now - 60_000).toISOString(),
			authorization_expires_at: new Date(now).toISOString(),
		});
		compute.active = [{ id: terminalId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		expect(compute.destroyed).toEqual([terminalId]);
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
	});

	it('Rule 1: counts reclaimed only once the destroy is confirmed', async () => {
		const session = await createSession(terminalId);
		await sessions.terminate(projectId, session.session_id);
		compute.active = [{ id: terminalId }];
		vi.mocked(compute.connectExisting).mockReturnValue({
			async destroy() {
				throw new Error('destroy boom');
			},
		} as unknown as SandboxInstance);

		const result = await reconciler.reconcile();

		// The sandbox is still alive, so the metric must not claim a recovered leak
		// and the one-shot marker must stay unset for the next pass to retry.
		expect(result.reclaimed).toBe(0);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.sandbox_reclaimed_at).toBeUndefined();
	});

	it('Rule 2: marks a record failed when its sandbox has vanished', async () => {
		const session = await createSession(goneId);
		await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
		compute.active = []; // sandbox is no longer live

		const result = await reconciler.reconcile();

		expect(result.markedDead).toBe(1);
		expect(compute.destroyed).toEqual([]);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.status).toBe('failed');
	});

	it('preserves a session that finishes provisioning after provider enumeration', async () => {
		const session = await createSession(healthyId);
		const list = compute.listActive.bind(compute);
		vi.spyOn(compute, 'listActive').mockImplementationOnce(async () => {
			const snapshot = await list();
			compute.active = [{ id: healthyId }];
			await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
			return snapshot;
		});

		await reconciler.reconcile();
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('running');
	});

	it('Rule 2: leaves a fresh starting record alone while its provision is in flight', async () => {
		// The record is published while the cold boot is still in flight, so a fresh
		// `starting` record with no live sandbox is a provision, not a corpse.
		const session = await createSession(goneId);
		compute.active = [];

		const result = await reconciler.reconcile();

		expect(result.markedDead).toBe(0);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.status).toBe('starting');
	});

	it('Rule 2: respects a pool startup lease longer than the generic grace', async () => {
		const pool = new AppPoolService(bucket, sessions);
		const versionId = createVersionId();
		await bucket.put(
			paths.project(projectId).notebook(notebookId).source,
			JSON.stringify({
				schema_version: 1,
				type: 'local',
				current_version_id: versionId,
			}),
		);
		const admission = await pool.admit({
			projectId,
			notebookId,
			userId: ACTOR,
			versionId,
			startupMs: 3_600_000,
		});
		const session = await putSession({
			session_id: admission.member.session_id,
			sandbox_id: admission.member.sandbox_id,
			mode: 'app',
			app_pool: true,
			status: 'starting',
			started_at: iso(-20 * 60_000),
			last_heartbeat: iso(-20 * 60_000),
		});
		compute.active = [];
		expect(await sessions.expireStale()).toBe(0);
		expect((await reconciler.reconcile()).markedDead).toBe(0);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('starting');
		await bucket.delete(paths.appPool(projectId, notebookId));
		expect(await sessions.expireStale()).toBe(1);
	});

	it('Rule 2: fails a starting record once past the provision grace', async () => {
		const session = await putSession({
			status: 'starting',
			sandbox_id: goneId,
			started_at: iso(-20 * 60_000), // past RECLAIM_PROVISION_GRACE_MS (15m)
		});
		compute.active = [];

		const result = await reconciler.reconcile();

		expect(result.markedDead).toBe(1);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.status).toBe('failed');
	});

	it('leaves a healthy running session untouched', async () => {
		const session = await createSession(healthyId);
		await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
		compute.active = [{ id: healthyId }];

		const result = await reconciler.reconcile();

		expect(result).toMatchObject({ reclaimed: 0, markedDead: 0, orphansReaped: 0 });
		expect(compute.destroyed).toEqual([]);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.status).toBe('running');
	});

	it('Rule 3: reaps an orphan sandbox with no record past the grace window', async () => {
		compute.active = [{ id: orphanId, createdAt: new Date(Date.now() - 60_000).toISOString() }];

		const result = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBe(1);
		expect(result.orphanSandboxIds).toEqual([orphanId]);
		expect(compute.destroyed).toEqual([orphanId]);
	});

	it('Rule 3: leaves a fresh recordless sandbox alone (within grace window)', async () => {
		compute.active = [{ id: inflightId, createdAt: new Date().toISOString() }];

		const result = await reconciler.reconcile();

		expect(result.orphansReaped).toBe(0);
		expect(compute.destroyed).toEqual([]);
	});

	it('Rule 3: protects an active sandbox diagnostic beyond the orphan grace window', async () => {
		compute.active = [
			{ id: orphanId, createdAt: new Date(Date.now() - 60 * 60_000).toISOString() },
		];
		const leases = new SandboxDiagnosticLease(bucket);
		await leases.acquire(ACTOR, orphanId, 2 * 60 * 60_000);

		const protectedResult = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		expect(protectedResult.orphansReaped).toBe(0);
		expect(compute.destroyed).toEqual([]);
		await leases.release(ACTOR, orphanId);

		const releasedResult = await reconciler.reconcile({ orphanGraceMs: 1_000 });
		expect(releasedResult.orphansReaped).toBe(1);
		expect(compute.destroyed).toEqual([orphanId]);
	});

	it('Rule 3: fails closed when diagnostic lease ownership cannot be parsed', async () => {
		compute.active = [
			{ id: orphanId, createdAt: new Date(Date.now() - 60 * 60_000).toISOString() },
		];
		await bucket.put(
			paths.sandboxDiagnosticLease(ACTOR),
			JSON.stringify({ sandbox_id: orphanId, expires_at: 'not-a-date' }),
		);
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(reconciler.reconcile({ orphanGraceMs: 1_000 })).rejects.toThrow();

		expect(compute.destroyed).toEqual([]);
		const line = log.mock.calls.find((call) =>
			String(call[0]).includes('corrupt_sandbox_diagnostic_lease_blocked_reconciliation'),
		)?.[0] as string;
		expect(line).not.toContain('not-a-date');
	});

	it('Rule 3: applies the grace window to an orphan with no createdAt', async () => {
		// A cold boot starts before its session record is published, so a brand-new
		// sandbox the provider has not yet timestamped is an in-flight provision, not
		// a leak. With unknown age we cannot prove it is older than the grace window,
		// so it must be left alone — not reaped on sight.
		compute.active = [{ id: inflightId }];

		const result = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBe(0);
		expect(compute.destroyed).toEqual([]);
		// First sighting is recorded durably so the grace is anchored, not forgotten.
		expect(await bucket.get(paths.reconcileOrphan(inflightId))).not.toBeNull();
	});

	it('Rule 3: reaps a timestamp-less orphan once its first-seen marker exceeds the grace', async () => {
		compute.active = [{ id: inflightId }]; // no createdAt
		// A prior sighting old enough that the grace has since elapsed — the leak is
		// bounded, not indefinite.
		await bucket.put(
			paths.reconcileOrphan(inflightId),
			JSON.stringify({ first_seen: Date.now() - 60_000 }),
		);

		const result = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBe(1);
		expect(compute.destroyed).toEqual([inflightId]);
		// The marker is cleaned up after the orphan is reaped.
		expect(await bucket.get(paths.reconcileOrphan(inflightId))).toBeNull();
	});

	it('Rule 3: resets a future-dated marker so a bad clock cannot defer reaping forever', async () => {
		compute.active = [{ id: inflightId }]; // no createdAt
		// A marker dated in the future (clock skew / tampering) would otherwise push
		// the grace out indefinitely.
		await bucket.put(
			paths.reconcileOrphan(inflightId),
			JSON.stringify({ first_seen: Date.now() + 3_600_000 }),
		);

		const result = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		// Not reaped on sight, but the marker is rewritten to a non-future time so a
		// later sweep will reap it within one grace window.
		expect(result.orphansReaped).toBe(0);
		const marker = await (await bucket.get(paths.reconcileOrphan(inflightId)))!
			.json()
			.then(z.object({ first_seen: z.number() }).parse);
		expect(marker.first_seen).toBeLessThanOrEqual(Date.now());
	});

	it('Rule 3: replaces malformed marker JSON and logs without its bytes', async () => {
		compute.active = [{ id: inflightId }];
		await bucket.put(paths.reconcileOrphan(inflightId), '{"secret":"do-not-log"');
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		const result = await reconciler.reconcile({ orphanGraceMs: 1_000 });

		expect(result.orphansReaped).toBe(0);
		const marker = await (await bucket.get(paths.reconcileOrphan(inflightId)))!
			.json()
			.then(z.object({ first_seen: z.number() }).parse);
		expect(marker.first_seen).toBeLessThanOrEqual(Date.now());
		const line = log.mock.calls.find((call) =>
			String(call[0]).includes('corrupt_orphan_marker_replaced'),
		)?.[0] as string;
		expect(line).toContain('invalid_json');
		expect(line).not.toContain('do-not-log');
	});

	it('Rule 1: retains an expired editor when the capture fails', async () => {
		const session = await putSession({
			status: 'expired',
			sandbox_url: 'https://kernel.example',
			sandbox_id: terminalId,
			started_at: iso(-60 * 60_000),
		});
		compute.active = [{ id: terminalId }];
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
		expect((await reconciler.reconcile()).reclaimed).toBe(0);
		expect(compute.destroyed).toEqual([]);
		expect((await sessions.getSession(projectId, session.session_id)).stop).toMatchObject({
			outcome: 'retained',
			runtime_state: 'running',
		});
	});

	it('Rule 1: reclaims a lingering sandbox behind a terminating record', async () => {
		const session = await createSession(goneId);
		await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
		await sessions.beginTerminating(projectId, session.session_id);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
		// Teardown stalled/crashed: the sandbox is still live and billing while the
		// record sits in `terminating`. The provider-truth net must destroy it.
		compute.active = [{ id: goneId }];

		const result = await reconciler.reconcile();

		expect(result.reclaimed).toBe(1);
		expect(compute.destroyed).toContain(goneId);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
	});

	it('Rule 2 does not misfire on a terminating record whose sandbox vanished', async () => {
		const session = await createSession(healthyId);
		await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
		await sessions.beginTerminating(projectId, session.session_id); // -> terminating
		compute.active = []; // sandbox already gone

		const result = await reconciler.reconcile();

		// An explicit stop must not be downgraded to `failed`.
		expect(result.markedDead).toBe(0);
		expect(compute.destroyed).toEqual([]);
		const stored = await sessions.getSession(projectId, session.session_id);
		expect(stored.status).toBe('terminating');
	});

	describe('app sessions', () => {
		const createApp = async (sandboxId: SandboxId) => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
				sandbox_id: sandboxId,
				mode: 'app',
			});
			await sessions.claimApp(projectId, notebookId, session.session_id);
			return session;
		};

		const claim = () => appClaimHolder(bucket, projectId, notebookId);

		it('Rule 1: destroys a terminal app without committing, and releases its claim', async () => {
			const session = await createApp(terminalId);
			await sessions.terminate(projectId, session.session_id);
			expect(await claim()).toBe(session.session_id);
			compute.active = [{ id: terminalId }];

			const result = await reconciler.reconcile();

			expect(result.reclaimed).toBe(1);
			expect(compute.destroyed).toEqual([terminalId]);
			// An app never writes back — reclaiming one must not cut a version.
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect(await claim()).toBeNull();
		});

		it('Rule 2: marks a vanished live app failed and releases its claim', async () => {
			const session = await createApp(goneId);
			await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
			compute.active = [];

			const result = await reconciler.reconcile();

			expect(result.markedDead).toBe(1);
			const stored = await sessions.getSession(projectId, session.session_id);
			expect(stored.status).toBe('failed');
			expect(await claim()).toBeNull();
		});

		it('retains the app claim when the failed-session write cannot commit', async () => {
			const session = await createApp(goneId);
			await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
			const key = paths.session(projectId, session.session_id);
			const put = bucket.put.bind(bucket);
			vi.spyOn(bucket, 'put').mockImplementation((...args) => {
				if (args[0] === key) throw new Error('session storage unavailable');
				return put(...args);
			});

			await reconciler.reconcile();
			expect((await sessions.getSession(projectId, session.session_id)).status).toBe('running');
			expect(await claim()).toBe(session.session_id);
		});

		it('Rule 2: keeps the app claim while a fresh starting app is still provisioning', async () => {
			const session = await createApp(goneId);
			compute.active = [];

			const result = await reconciler.reconcile();

			expect(result.markedDead).toBe(0);
			expect((await sessions.getSession(projectId, session.session_id)).status).toBe('starting');
			expect(await claim()).toBe(session.session_id);
		});
	});

	it.each(['surface stop', 'sandbox handle'])(
		'continues reconciling after a %s failure',
		async (failure) => {
			const badId = createSandboxId();
			const goodId = createSandboxId();
			const orphanId = createSandboxId();
			const destroyed: string[] = [];
			const bad = makeFakeSandbox().instance;
			vi.spyOn(bad, 'exec').mockImplementation(async (cmd) =>
				cmd.includes('/api/status/connections')
					? execResult(true, '0', '')
					: execResult(false, '', 'sandbox unavailable', 'BACKEND_ERROR'),
			);
			bad.destroy = async () => {
				destroyed.push(badId);
			};
			const instanceFor = (id: string): SandboxInstance => {
				if (id === badId) {
					if (failure === 'sandbox handle') throw new Error('Sandbox unavailable');
					return bad;
				}
				const { instance } = makeFakeSandbox({ execResult: execResult(true, '0', '') });
				instance.destroy = async () => {
					destroyed.push(id);
				};
				return instance;
			};
			const compute: SandboxProvider = {
				create: (id) => instanceFor(id),
				connectExisting: (id) => instanceFor(id),
				proxy: async () => null,
				listActive: async () => [
					{ id: badId, createdAt: iso(-60 * 60 * 1000) },
					{ id: goodId, createdAt: iso(-60 * 60 * 1000) },
					{ id: orphanId, createdAt: iso(-60 * 60 * 1000) },
				],
			};

			// Visit the failing record before the healthy one.
			const [first, second] = ['sess-00000000000000aa', 'sess-00000000000000bb'] as const;
			const failing = await putSession({
				status: 'expired',
				sandbox_url: 'https://kernel.example',
				started_at: iso(-60 * 60 * 1000),
				last_heartbeat: iso(-30 * 60 * 1000),
				session_id: first as Session['session_id'],
				sandbox_id: badId,
				surfaces: {
					vscode: {
						status: 'ready',
						port: 8443,
						url: 'https://vscode.example',
						started_at: iso(0),
					},
				},
			});
			const healthy = await putSession({
				status: 'expired',
				started_at: iso(-60 * 60 * 1000),
				last_heartbeat: iso(-30 * 60 * 1000),
				session_id: second as Session['session_id'],
				sandbox_id: goodId,
			});

			const reconciler = new ReconciliationService(sessions, notebooks, compute, bucket, 'source');

			await expect(reconciler.reconcile()).resolves.toMatchObject({ orphansReaped: 1 });
			expect(destroyed.toSorted()).toEqual([goodId, orphanId].toSorted());
			const failedSession = await sessions.getSession(projectId, failing.session_id);
			expect(failedSession.sandbox_reclaimed_at).toBeUndefined();
			expect(
				(await sessions.getSession(projectId, healthy.session_id)).sandbox_reclaimed_at,
			).toBeDefined();
		},
	);
});
