import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	AppPoolService,
	BadRequestError,
	ResourceExhaustedError,
	createNotebookId,
	createSandboxId,
	createServices,
	WarmPoolService,
	WarmPoolStore,
	WarmPoolClaimExpiredError,
	SubdomainExposure,
	paths,
} from '@marimo-hub/core';
import type { SandboxProvider, SchedulingMetadata, Session } from '@marimo-hub/core';
import { ACTOR, uid, makeFakeSandbox, makeSession } from '@marimo-hub/core/testing';
import type { SandboxConfig } from '../context';
import type { FakeSandboxOptions } from '@marimo-hub/core/testing';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	expectCreatedSession,
} from '../testing';
import { captureLogEvents } from '../testing/logs';
import { failSandboxContextPublication } from '../testing/sandboxContext';

async function setup(
	options: FakeSandboxOptions = {},
	{
		providerLifetimeMs,
		mode,
		images,
	}: { providerLifetimeMs?: number; mode?: 'edit' | 'app'; images?: string[] } = {},
) {
	const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
	const bucket = await createInitializedBucket();
	const services = createServices(bucket);
	const project = await services.projects.createProject({ name: 'Warm', description: '' }, ACTOR);
	const notebook = await services.notebooks.createNotebook(
		project.id,
		{ title: 'Notebook', description: '', code: 'import marimo as mo' },
		ACTOR,
	);
	const fake = makeFakeSandbox(options);
	const create = vi.fn(() => fake.instance);
	const compute: SandboxProvider = {
		warmPool: providerLifetimeMs === undefined ? undefined : { maxLifetimeMs: providerLifetimeMs },
		create,
		connectExisting: () => fake.instance,
		proxy: async () => null,
	};
	const warmPool = new WarmPoolService(
		new WarmPoolStore(bucket, 'kubernetes'),
		compute,
		services.sessions,
		{
			enabled: true,
			size: 1,
			profiles: mode
				? [
						{ key: 'edit', name: 'edit', resources: { cpu: 2 } },
						{ key: 'app', name: 'app', resources: { cpu: 1 } },
					]
				: [{ key: 'default', resources: {}, image: images?.[0] }],
			creationTimeoutMs: 300_000,
			minimumRemainingMs: 60_000,
			providerLifetimeMs,
		},
		metrics,
	);
	const sandbox: Partial<SandboxConfig> = mode
		? {
				computeProfiles: [{ name: 'edit', resources: { cpu: 2 } }],
				appComputeProfiles: [{ name: 'app', resources: { cpu: 1 } }],
			}
		: {};
	const api = createTestApi({
		bucket,
		compute,
		deps: {
			metrics,
			warmPool,
			...(mode || images
				? {
						sandbox: {
							bucket: { name: 'test', endpoint: '' },
							hostname: 'localhost',
							workdir: '/workspace',
							persistWorkspace: 'source',
							images,
							...sandbox,
						},
					}
				: {}),
		},
	});
	const projectPath = `/projects/${project.id}`;
	const notebookPath = `${projectPath}/notebooks/${notebook.id}`;
	async function patchScheduling(
		scope: 'project' | 'notebook',
		scheduling_metadata: SchedulingMetadata | null,
	) {
		const target = scope === 'project' ? projectPath : notebookPath;
		const response = await api.request('PATCH', target, { scheduling_metadata });
		return expectOk(response, scope === 'project' ? 'projects.update' : 'notebooks.update');
	}
	return {
		metrics,
		bucket,
		services,
		project,
		notebook,
		fake,
		create,
		compute,
		warmPool,
		api,
		patchScheduling,
		projectPath,
		notebookPath,
		path: `${notebookPath}/sessions`,
	};
}

async function setupWarmReplacement() {
	const w = await setup();
	await w.warmPool.sweep();
	const oldId = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
	const cold = makeFakeSandbox();
	vi.spyOn(w.compute, 'create').mockImplementation((id) =>
		id === oldId ? w.fake.instance : cold.instance,
	);
	return { ...w, oldId, cold };
}

async function seedEditorClaim(
	w: Awaited<ReturnType<typeof setup>>,
	overrides: Partial<Session> = {},
) {
	const holder = makeSession({
		project_id: w.project.id,
		notebook_id: w.notebook.id,
		status: 'expired',
		sandbox_id: createSandboxId(),
		...overrides,
	});
	await w.bucket.put(paths.session(w.project.id, holder.session_id), JSON.stringify(holder));
	await w.bucket.put(
		paths.editorClaim(w.project.id, w.notebook.id),
		JSON.stringify({
			session_id: holder.session_id,
			sharing: holder.editor_sandbox_sharing ?? 'shared',
			claimed_at: holder.started_at,
		}),
	);
	return holder;
}

afterEach(() => vi.restoreAllMocks());

describe('session warm sandbox assignment', () => {
	it('applies notebook overrides per key to a fresh allocation and records the effective policy', async () => {
		const w = await setup();
		w.compute.validateSchedulingMetadata = vi.fn();
		await w.warmPool.sweep();
		const reserve = vi.spyOn(w.warmPool, 'reserve');
		const project = {
			labels: { queue: 'batch', region: 'east' },
			annotations: { priority: 'low' },
		};
		const notebook = { labels: { queue: 'interactive' }, annotations: { priority: 'high' } };
		const effective = {
			labels: { queue: 'interactive', region: 'east' },
			annotations: { priority: 'high' },
		};
		expect(await w.patchScheduling('project', project)).toMatchObject({
			scheduling_metadata: project,
		});
		expect(await w.patchScheduling('notebook', notebook)).toMatchObject({
			scheduling_metadata: notebook,
		});
		const session = await expectCreatedSession(await w.api.request('POST', w.path));
		expect(reserve).not.toHaveBeenCalled();
		expect(w.create).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({ schedulingMetadata: effective }),
		);
		expect(session.scheduling_metadata).toEqual(effective);
		expect(
			(await w.services.sessions.getSession(w.project.id, session.session_id)).scheduling_metadata,
		).toEqual(effective);
	});

	it('validates a notebook override independently of a revoked project default', async () => {
		const w = await setup();
		w.compute.validateSchedulingMetadata = vi.fn();
		await w.patchScheduling('project', { labels: { queue: 'batch' } });
		w.compute.validateSchedulingMetadata = ({ labels }) => {
			if (labels?.queue === 'batch') throw new BadRequestError('Queue no longer approved');
		};

		const override = { annotations: { priority: 'normal' } };
		await w.patchScheduling('notebook', override);
		await expectError(await w.api.request('POST', w.path), 400, 'BAD_REQUEST');
		expect(w.create).not.toHaveBeenCalled();

		const replacement = { ...override, labels: { queue: 'interactive' } };
		await w.patchScheduling('notebook', replacement);
		const session = await expectCreatedSession(await w.api.request('POST', w.path));
		expect(session.scheduling_metadata).toEqual(replacement);
	});

	it('rejects malformed or disallowed settings atomically and blocks per-session overrides', async () => {
		const w = await setup();
		const { request } = w.api;
		const approved = { labels: { queue: 'batch' } };
		w.compute.validateSchedulingMetadata = ({ labels }) => {
			if (labels?.queue !== 'batch') throw new BadRequestError('Unapproved queue');
		};
		await w.patchScheduling('project', approved);
		await w.patchScheduling('notebook', approved);
		for (const target of [w.projectPath, w.notebookPath]) {
			await expectError(
				await request('PATCH', target, {
					description: 'invalid',
					scheduling_metadata: { labels: { queue: 1 } },
				}),
				422,
				'VALIDATION_ERROR',
			);
			await expectError(
				await request('PATCH', target, {
					description: 'invalid',
					scheduling_metadata: { labels: { queue: 'admin' } },
				}),
				400,
				'BAD_REQUEST',
			);
		}
		const project = await w.services.projects.getProject(w.project.id);
		const notebook = await w.services.notebooks.getNotebookMeta(w.project.id, w.notebook.id);
		for (const stored of [project, notebook])
			expect(stored).toMatchObject({ description: '', scheduling_metadata: approved });
		await expectError(
			await request('POST', w.path, { scheduling_metadata: approved }),
			422,
			'VALIDATION_ERROR',
		);
		expect(w.create).not.toHaveBeenCalled();
	});

	it('returns to the warm pool after removing the last effective setting', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const member = (await w.warmPool.store.read()).pools[0].members[0];
		w.compute.validateSchedulingMetadata = vi.fn();
		await w.patchScheduling('project', { labels: { queue: 'batch' } });
		await w.patchScheduling('project', null);
		await w.patchScheduling('notebook', { labels: {}, annotations: {} });
		const session = await expectCreatedSession(await w.api.request('POST', w.path));
		const stored = await w.services.sessions.getSession(w.project.id, session.session_id);
		expect(stored.sandbox_id).toBe(member.sandbox_id);
		expect(stored.scheduling_metadata).toBeUndefined();
	});

	it.each(['edit', 'app'] as const)(
		'does not fall back to a warm Pod when scheduled %s boot fails',
		async (mode) => {
			const w = await setupWarmReplacement();
			const scheduling_metadata = { annotations: { priority: 'low' } };
			w.compute.validateSchedulingMetadata = vi.fn();
			await w.services.projects.updateProject(w.project.id, { scheduling_metadata }, ACTOR);
			w.cold.instance.ready = async () => {
				throw new Error('placement rejected');
			};
			await expectError(await w.api.request('POST', w.path, { mode }), 503, 'SERVICE_UNAVAILABLE');
			const [session] = await w.services.sessions.listSessions(w.notebook.id);
			expect(session).toMatchObject({
				status: 'failed',
				scheduling_metadata,
				sandbox_reclaimed_at: expect.any(String),
			});
			expect(w.cold.calls.destroy).toBe(1);
			expect(w.fake.calls.destroy).toBe(0);
			expect((await w.warmPool.store.getMember(w.oldId))?.state).toBe('ready');
		},
	);

	it.each(['edit', 'app'] as const)(
		'reuses a running %s session after its scheduling policy is revoked',
		async (mode) => {
			const w = await setup();
			const metadata = { labels: { queue: 'batch' } };
			w.compute.validateSchedulingMetadata = vi.fn();
			await w.patchScheduling('project', metadata);
			const open = async () => expectCreatedSession(await w.api.request('POST', w.path, { mode }));
			const original = await open();
			w.compute.validateSchedulingMetadata = () => {
				throw new BadRequestError('Queue no longer approved');
			};
			await expect(open()).resolves.toMatchObject({
				session_id: original.session_id,
				reused: true,
				scheduling_metadata: metadata,
			});
			expect(w.create).toHaveBeenCalledOnce();
		},
	);

	it('releases the app reservation if scheduling metadata is disabled before launch', async () => {
		const w = await setup();
		w.compute.validateSchedulingMetadata = vi.fn();
		await w.patchScheduling('notebook', { labels: { queue: 'batch' } });
		delete w.compute.validateSchedulingMetadata;
		const reserve = vi.spyOn(w.warmPool, 'reserve');
		const body = { mode: 'app', app_visit_id: 'visit' };
		await expectError(await w.api.request('POST', w.path, body), 400, 'BAD_REQUEST');
		const pool = new AppPoolService(w.bucket, w.services.sessions);
		expect(await pool.store.read(w.project.id, w.notebook.id)).toMatchObject({
			members: [],
			assignments: [],
		});
		expect(reserve).not.toHaveBeenCalled();
		expect(w.create).not.toHaveBeenCalled();
		expect(await w.services.sessions.listSessions(w.notebook.id)).toEqual([]);
		await w.patchScheduling('notebook', null);
		await expectCreatedSession(await w.api.request('POST', w.path, body));
	});

	it('requires project management permission for overrides and rechecks revoked policy before boot', async () => {
		const w = await setup();
		const editor = uid('queue-editor');
		await w.services.projects.addMember(w.project.id, { user_id: editor }, 'editor', ACTOR);
		const { request } = w.api;
		const body = { scheduling_metadata: { labels: { queue: 'batch' } } };
		await expectError(await request('PATCH', w.projectPath, body), 400);
		w.compute.validateSchedulingMetadata = vi.fn();
		const other = createTestApi({ bucket: w.bucket, compute: w.compute, userId: editor });
		await expectError(await other.request('PATCH', w.projectPath, body), 403);
		await expectError(await other.request('PATCH', w.notebookPath, body), 403);
		await w.services.projects.updateMemberRole(w.project.id, editor, 'manager', ACTOR);
		await expectOk(await other.request('PATCH', w.notebookPath, body), 'notebooks.update');
		await w.services.projects.updateMemberRole(w.project.id, editor, 'editor', ACTOR);
		await expectError(
			await other.request('PATCH', w.notebookPath, { scheduling_metadata: null }),
			403,
		);
		delete w.compute.validateSchedulingMetadata;
		await expectError(await request('POST', w.path), 400);
		expect(w.create).not.toHaveBeenCalled();
		const cleared = await w.patchScheduling('notebook', null);
		expect(cleared.scheduling_metadata).toBeUndefined();
	});

	it.each(['denied', 'timeout'])(
		'keeps the assigned sandbox and reports a %s metadata update once',
		async (failure) => {
			const w = await setup();
			await w.warmPool.sweep();
			const member = (await w.warmPool.store.read()).pools[0].members[0];
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const api = createTestApi({
				bucket: w.bucket,
				compute: w.compute,
				deps: { warmPool: w.warmPool, metrics },
			});
			const log = captureLogEvents('background_work_failed');
			const patch = Promise.withResolvers<void>();
			const setIdentity = vi.fn((_notebook: unknown, _signal: AbortSignal) => patch.promise);
			if (failure === 'denied')
				setIdentity.mockRejectedValue(Object.assign(new Error('Forbidden'), { code: 403 }));
			w.fake.instance.setNotebookIdentity = setIdentity;
			vi.useFakeTimers();
			try {
				const response = await expectCreatedSession(await api.request('POST', w.path));
				expect(setIdentity).toHaveBeenCalledExactlyOnceWith(
					{ projectId: w.project.id, notebookId: w.notebook.id, title: 'Notebook' },
					expect.any(AbortSignal),
				);
				if (failure === 'timeout') {
					await vi.advanceTimersByTimeAsync(4_999);
					expect(setIdentity.mock.calls[0][1].aborted).toBe(false);
					await vi.advanceTimersByTimeAsync(1);
					expect(setIdentity.mock.calls[0][1].aborted).toBe(true);
					patch.reject(new Error('Late transport failure'));
				}
				await vi.advanceTimersByTimeAsync(0);
				expect(log.events()).toEqual([
					expect.objectContaining({
						operation: 'warm_pool.notebook_identity',
						error: failure === 'denied' ? { name: 'Error', code: 403 } : { name: 'Error' },
						sandbox_id: member.sandbox_id,
						session_id: response.session_id,
					}),
				]);
				expect(
					metrics.increment.mock.calls.filter(([metric]) => metric === 'background.failed'),
				).toEqual([['background.failed', 1, { label: 'warm_pool.notebook_identity' }]]);
				expect(
					await w.services.sessions.getSession(w.project.id, response.session_id),
				).toMatchObject({ status: 'running', sandbox_id: member.sandbox_id });
			} finally {
				patch.resolve();
				vi.useRealTimers();
			}
		},
	);

	it.each(['edit', 'app'] as const)('claims the %s profile from a warm pool', async (mode) => {
		const w = await setup({}, { mode });
		await w.warmPool.sweep();
		const claim = vi.spyOn(w.warmPool, 'reserve');
		const response = await expectCreatedSession(await w.api.request('POST', w.path, { mode }));
		expect(claim).toHaveBeenCalledWith(
			expect.objectContaining({ profile: mode, resources: { cpu: mode === 'edit' ? 2 : 1 } }),
		);
		expect(response.compute_profile).toBe(mode);
		expect(response.compute_resources).toMatchObject({ cpu: mode === 'edit' ? 2 : 1 });
		expect(w.create).toHaveBeenCalledTimes(2);
	});

	it.each(['warm', 'legacy-warm', 'cold-fallback'] as const)(
		'preserves the provider lifetime boundary after idle and provisioning time: %s',
		async (scenario) => {
			let now = Date.now();
			vi.spyOn(Date, 'now').mockImplementation(() => now);
			const lifetime = 60 * 60_000;
			const w = await setup({}, { providerLifetimeMs: lifetime });
			await w.warmPool.sweep();
			const original = (await w.warmPool.store.read()).pools[0].members[0];
			const setIdentity = vi.fn(async () => {});
			w.fake.instance.setNotebookIdentity = setIdentity;
			expect(original.sandbox_deadline_at).toBe(original.checked_at + lifetime);
			if (scenario === 'legacy-warm') {
				await w.warmPool.store.mutate((record) => {
					delete record.pools[0].members[0].sandbox_deadline_at;
				});
			} else if (scenario === 'cold-fallback') {
				vi.spyOn(w.warmPool, 'handoff').mockRejectedValueOnce(new WarmPoolClaimExpiredError());
			}
			now += 10 * 60_000;
			const start = w.fake.instance.startProcess.bind(w.fake.instance);
			vi.spyOn(w.fake.instance, 'startProcess').mockImplementation(async (...args) => {
				now += 2 * 60_000;
				return start(...args);
			});
			const response = await expectCreatedSession(await w.api.request('POST', w.path));
			const stored = await w.services.sessions.getSession(w.project.id, response.session_id);
			expect(stored.sandbox_deadline_at).toBe(
				new Date(
					scenario === 'cold-fallback' ? now + lifetime : original.checked_at + lifetime,
				).toISOString(),
			);
			expect(setIdentity).toHaveBeenCalledTimes(scenario === 'cold-fallback' ? 0 : 1);
			if (scenario === 'cold-fallback') expect(stored.sandbox_id).not.toBe(original.sandbox_id);
			else expect(stored.sandbox_id).toBe(original.sandbox_id);
		},
	);

	it.each(
		(['shared', 'exclusive'] as const).flatMap((sharing) =>
			(['expired', 'terminating', 'terminated', 'failed'] as const).flatMap((status) =>
				[false, true].map((warm) => ({ sharing, status, warm })),
			),
		),
	)(
		'rejects a $status $sharing holder before allocation (warm=$warm)',
		async ({ sharing, status, warm }) => {
			const w = await setup();
			if (warm) await w.warmPool.sweep();
			const poolBefore = await w.warmPool.store.read();
			await seedEditorClaim(w, { status, editor_sandbox_sharing: sharing });
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const api = createTestApi({
				bucket: w.bucket,
				compute: w.compute,
				deps: {
					warmPool: warm ? w.warmPool : undefined,
					policy: { editorSandboxSharing: sharing },
					metrics,
				},
			});
			const claim = vi.spyOn(w.warmPool, 'reserve');
			const log = captureLogEvents('session_provision');
			w.create.mockClear();
			vi.useFakeTimers();
			try {
				const response = api.request('POST', w.path);
				await vi.advanceTimersByTimeAsync(10_000);
				await expectError(await response, 409, 'EDIT_SESSION_RETIRING');
			} finally {
				vi.useRealTimers();
			}
			expect(claim).not.toHaveBeenCalled();
			expect(w.create).not.toHaveBeenCalled();
			expect(await w.warmPool.store.read()).toEqual(poolBefore);
			expect(await w.services.sessions.listSessions()).toHaveLength(1);
			expect(metrics.increment).toHaveBeenCalledWith('sessions.editor_claim.lost', 1, {
				phase: 'preflight',
			});
			const provisionEvents = log.events();
			expect(provisionEvents).toEqual([
				expect.objectContaining({
					project_id: w.project.id,
					notebook_id: w.notebook.id,
					editor_claim_lost: true,
					editor_claim_lost_phase: 'preflight',
					success: false,
				}),
			]);
		},
	);

	it.each(['reclaimed', 'missing-sandbox', 'temporary'] as const)(
		'allows a new editor when the old claim does not block it: %s',
		async (scenario) => {
			const w = await setup();
			const holder = await seedEditorClaim(w, {
				sandbox_id: scenario === 'missing-sandbox' ? undefined : createSandboxId(),
				sandbox_reclaimed_at: scenario === 'reclaimed' ? new Date().toISOString() : undefined,
				editor_sandbox_sharing: 'exclusive',
			});
			const api = createTestApi({
				bucket: w.bucket,
				compute: w.compute,
				deps: {
					policy: { editorSandboxSharing: 'exclusive' },
				},
			});
			const started = await expectCreatedSession(
				await api.request(
					'POST',
					w.path,
					scenario === 'temporary' ? { edit_intent: 'temporary' } : undefined,
				),
			);
			expect(started.session_id).not.toBe(holder.session_id);
			expect(started.status).toBe('running');
			expect(
				(await w.services.sessions.getEditorClaim(w.project.id, w.notebook.id))?.session_id,
			).toBe(scenario === 'temporary' ? holder.session_id : started.session_id);
		},
	);

	it.each([-1, 0, 1])(
		'honors the provider claim deadline before taking warm capacity (%s ms)',
		async (offset) => {
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			const w = await setup();
			await w.warmPool.sweep();
			const holder = await seedEditorClaim(w, {
				sandbox_deadline_at: new Date(now + offset).toISOString(),
			});
			const claim = vi.spyOn(w.warmPool, 'reserve');
			const response = await w.api.request('POST', w.path);
			if (offset > 0) {
				await expectError(response, 409, 'EDIT_SESSION_RETIRING');
				expect(claim).not.toHaveBeenCalled();
			} else {
				const started = await expectCreatedSession(response);
				expect(started.status).toBe('running');
				expect(started.session_id).not.toBe(holder.session_id);
				expect(claim).toHaveBeenCalledOnce();
			}
		},
	);

	it('rejects a retiring takeover replacement before taking warm capacity', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const displaced = await seedEditorClaim(w, { sandbox_reclaimed_at: new Date().toISOString() });
		const replacement = makeSession({
			project_id: w.project.id,
			notebook_id: w.notebook.id,
			user_id: ACTOR,
			status: 'expired',
			sandbox_id: createSandboxId(),
		});
		await w.bucket.put(
			paths.session(w.project.id, replacement.session_id),
			JSON.stringify(replacement),
		);
		await w.services.sessions.reserveTakeover(w.project.id, w.notebook.id, {
			takeoverId: 'retiring-replacement',
			requestedBy: ACTOR,
			expectedHolder: displaced.session_id,
			expectedActivity: 'idle',
		});
		await w.services.sessions.setTakeoverPhase(
			w.project.id,
			w.notebook.id,
			'retiring-replacement',
			'ready',
			replacement.session_id,
		);
		const claim = vi.spyOn(w.warmPool, 'reserve');
		w.create.mockClear();
		await expectError(await w.api.request('POST', w.path), 409, 'EDIT_SESSION_RETIRING');
		expect(claim).not.toHaveBeenCalled();
		expect(w.create).not.toHaveBeenCalled();
		expect(
			(await w.services.sessions.getEditorClaim(w.project.id, w.notebook.id))?.transfer
				?.replacement_session_id,
		).toBe(replacement.session_id);
	});

	it('returns a warm member when post-create cap admission rejects the session', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const warmId = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
		const api = createTestApi({
			bucket: w.bucket,
			compute: w.compute,
			maxConcurrentSessionsPerUser: 1,
			deps: { warmPool: w.warmPool },
		});
		vi.spyOn(api.deps.services.sessions, 'listActiveForUser').mockRejectedValueOnce(
			new ResourceExhaustedError('cap reached'),
		);
		w.create.mockClear();
		await expectError(await api.request('POST', w.path), 429, 'RESOURCE_EXHAUSTED');
		expect(w.create).not.toHaveBeenCalled();
		expect(w.fake.calls.destroy).toBe(0);
		expect((await w.warmPool.store.read()).pools[0].members).toEqual([
			expect.objectContaining({ sandbox_id: warmId, state: 'ready', assigned: false }),
		]);
		expect(await api.deps.services.sessions.listSessions(w.notebook.id)).toEqual([
			expect.objectContaining({ status: 'failed', sandbox_reclaimed_at: expect.any(String) }),
		]);
	});

	it('returns an untouched warm claim after losing editor admission', async () => {
		const w = await setup();
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		const api = createTestApi({
			bucket: w.bucket,
			compute: w.compute,
			deps: { warmPool: w.warmPool, metrics },
		});
		await w.warmPool.sweep();
		const warmId = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
		const writes = [...w.fake.calls.writeFiles];
		let holder: Session | undefined;
		const claim = w.warmPool.reserve.bind(w.warmPool);
		vi.spyOn(w.warmPool, 'reserve').mockImplementationOnce(async (request) => {
			const result = await claim(request);
			holder = await seedEditorClaim(w);
			return result;
		});
		await expectError(await api.request('POST', w.path), 409, 'EDIT_SESSION_RETIRING');
		expect(
			metrics.increment.mock.calls.filter(([name]) => name === 'sessions.editor_claim.lost'),
		).toEqual([['sessions.editor_claim.lost', 1, { phase: 'claim' }]]);
		expect(holder).toBeDefined();
		expect(
			(await w.services.sessions.getEditorClaim(w.project.id, w.notebook.id))?.session_id,
		).toBe(holder!.session_id);
		expect(w.fake.calls.writeFiles).toEqual(writes);
		const rejected = (await w.services.sessions.listSessions()).filter(
			(session) => session.session_id !== holder!.session_id,
		);
		expect(rejected).toHaveLength(1);
		expect(rejected[0].status).toBe('terminated');
		expect(rejected[0].sandbox_reclaimed_at).toEqual(expect.any(String));
		expect(w.fake.calls.destroy).toBe(0);
		expect(
			(await w.warmPool.store.read()).pools[0].members
				.filter((member) => member.sandbox_id === warmId)
				.map((member) => member.state),
		).toEqual(['ready']);
	});

	it.each(['reserve', 'holder'] as const)(
		'does not take warm capacity when the stored %s is corrupt',
		async (record) => {
			const w = await setup();
			await w.warmPool.sweep();
			const holder = await seedEditorClaim(w);
			const before = await w.warmPool.store.read();
			await w.bucket.put(
				record === 'reserve'
					? paths.editorClaim(w.project.id, w.notebook.id)
					: paths.session(w.project.id, holder.session_id),
				'{invalid JSON',
			);
			const claim = vi.spyOn(w.warmPool, 'reserve');
			w.create.mockClear();
			const response = await w.api.request('POST', w.path);
			expect(response.headers.get('Retry-After')).toBe('2');
			await expectError(response, 503, 'SERVICE_UNAVAILABLE');
			expect(claim).not.toHaveBeenCalled();
			expect(w.create).not.toHaveBeenCalled();
			expect(await w.warmPool.store.read()).toEqual(before);
		},
	);

	it('can replace a dangling claim whose holder record has disappeared', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const holder = await seedEditorClaim(w);
		await w.bucket.delete(paths.session(w.project.id, holder.session_id));
		const started = await expectCreatedSession(await w.api.request('POST', w.path));
		expect(started.status).toBe('running');
		expect(started.session_id).not.toBe(holder.session_id);
		expect(
			(await w.services.sessions.getEditorClaim(w.project.id, w.notebook.id))?.session_id,
		).toBe(started.session_id);
	});

	it('does not allocate when the holder cannot be read', async () => {
		const w = await setup();
		const started = await expectCreatedSession(await w.api.request('POST', w.path));
		await w.services.sessions.markTerminated(w.project.id, started.session_id);
		vi.spyOn(w.api.deps.services.sessions, 'getSession').mockRejectedValueOnce(
			new Error('storage unavailable'),
		);
		const claim = vi.spyOn(w.warmPool, 'reserve');
		w.create.mockClear();
		expect((await w.api.request('POST', w.path)).status).toBe(500);
		expect(claim).not.toHaveBeenCalled();
		expect(w.create).not.toHaveBeenCalled();
	});

	it.each(['edit', 'app'])(
		'uses the warm sandbox for %s and keeps reuse ahead of warm allocation',
		async (mode) => {
			const w = await setup();
			await w.warmPool.sweep();
			const member = (await w.warmPool.store.read()).pools[0].members[0];
			const response = await expectCreatedSession(await w.api.request('POST', w.path, { mode }));
			const session = await w.services.sessions.getSession(w.project.id, response.session_id);
			expect(session.sandbox_id).toBe(member.sandbox_id);
			expect(w.create).toHaveBeenCalledOnce();
			expect(w.fake.calls.startProcess).toHaveLength(1);
			if (mode === 'app') {
				const record = await (await w.bucket.get(paths.appPool(w.project.id, w.notebook.id)))!
					.json()
					.then(z.object({ members: z.array(z.object({ sandbox_id: z.string() })) }).parse);
				expect(record.members[0].sandbox_id).toBe(member.sandbox_id);
			}
			await w.warmPool.sweep();
			const claim = vi.spyOn(w.warmPool, 'reserve');
			const reused = await expectCreatedSession(await w.api.request('POST', w.path, { mode }));
			expect(reused.session_id).toBe(session.session_id);
			expect(reused.reused).toBe(true);
			expect(w.metrics.increment.mock.calls.filter(([name]) => name === 'sessions.start')).toEqual(
				['warm', 'reuse'].map((path) => ['sessions.start', 1, { mode, path, outcome: 'success' }]),
			);
			expect(w.metrics.increment).toHaveBeenCalledWith(
				'sandbox.provision',
				1,
				expect.objectContaining({ source: 'pool', outcome: 'success' }),
			);
			expect(w.metrics.histogram).toHaveBeenCalledWith(
				'sessions.ready_seconds',
				expect.any(Number),
				{ mode, path: 'reuse' },
			);
			expect(claim).not.toHaveBeenCalled();
		},
	);

	it.each(['edit', 'app'])(
		'falls back to a fresh sandbox after a %s claim is reaped before session publication',
		async (mode) => {
			const w = await setupWarmReplacement();
			const { oldId, cold } = w;
			const claim = w.warmPool.reserve.bind(w.warmPool);
			vi.spyOn(w.warmPool, 'reserve').mockImplementationOnce(async (request) => {
				const result = await claim(request);
				await w.warmPool.store.mutate((record) => {
					record.pools[0].members[0].operation_until = 0;
				});
				await new WarmPoolService(w.warmPool.store, w.compute, w.services.sessions, {
					...w.warmPool.config,
					enabled: false,
				}).sweep();
				return result;
			});
			const response = await expectCreatedSession(await w.api.request('POST', w.path, { mode }));
			const session = await w.services.sessions.getSession(w.project.id, response.session_id);
			expect(session.sandbox_id).not.toBe(oldId);
			expect(w.metrics.increment.mock.calls.filter(([name]) => name === 'sessions.start')).toEqual([
				['sessions.start', 1, { mode, path: 'cold', outcome: 'success' }],
			]);
			expect(
				w.metrics.increment.mock.calls
					.filter(([name, , tags]) => name === 'sandbox.provision' && tags.source === 'user')
					.map(([, , tags]) => tags),
			).toEqual([
				expect.objectContaining({ attempt: 'first', outcome: 'failure', path: 'warm' }),
				expect.objectContaining({ attempt: 'retry', outcome: 'success', path: 'cold' }),
			]);
			expect(session.status).toBe('running');
			expect(session.sandbox_reclaimed_at).toBeUndefined();
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect(cold.calls.startProcess).toHaveLength(1);
			if (mode === 'app') {
				const pool = await new AppPoolService(w.bucket, w.services.sessions).store.read(
					w.project.id,
					w.notebook.id,
				);
				expect(pool?.members[0].sandbox_id).toBe(session.sandbox_id);
			}
		},
	);

	it('keeps delayed cleanup of an expired claim separate from its cold replacement', async () => {
		const w = await setupWarmReplacement();
		const { oldId, cold } = w;
		vi.spyOn(w.warmPool, 'handoff').mockRejectedValueOnce(new WarmPoolClaimExpiredError());
		vi.spyOn(w.fake.instance, 'destroy').mockRejectedValueOnce(new Error('delete unavailable'));
		const response = await expectCreatedSession(
			await w.api.request('POST', w.path, { mode: 'edit' }),
		);
		const session = await w.services.sessions.getSession(w.project.id, response.session_id);
		expect(session.sandbox_id).not.toBe(oldId);
		expect((await w.warmPool.store.read()).pools[0].members[0].state).toBe('retiring');
		await w.warmPool.sweep();
		expect(cold.calls.destroy).toBe(0);
		expect(await w.services.sessions.getSession(w.project.id, session.session_id)).toMatchObject({
			status: 'running',
			sandbox_id: session.sandbox_id,
		});
		expect(
			(await w.services.sessions.getSession(w.project.id, session.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
	});

	it.each(['edit', 'app'])(
		'replaces the published %s record when an overlapping probe fails',
		async (mode) => {
			const w = await setupWarmReplacement();
			const { oldId, cold } = w;
			const probe = Promise.withResolvers<void>();
			vi.spyOn(w.warmPool, 'probe').mockImplementationOnce(() => probe.promise);
			const published = vi.spyOn(w.api.deps.services.sessions, 'createSessionWithEtag');
			const replace = vi.spyOn(w.api.deps.services.sessions, 'replaceStartingSandbox');
			const request = w.api.request('POST', w.path, { mode });
			await vi.waitFor(() => expect(published).toHaveBeenCalledOnce());
			expect(w.fake.calls.writeFiles).toEqual([]);
			probe.reject(new Error('unhealthy sandbox'));
			const response = await expectCreatedSession(await request);
			const session = await w.services.sessions.getSession(w.project.id, response.session_id);
			expect(replace).toHaveBeenCalledWith(
				w.project.id,
				session.session_id,
				oldId,
				session.sandbox_id,
			);
			expect(session.sandbox_id).not.toBe(oldId);
			expect(session.sandbox_reclaimed_at).toBeUndefined();
			expect(cold.calls.startProcess).toHaveLength(1);
			if (mode === 'app') {
				const pool = await new AppPoolService(w.bucket, w.services.sessions).store.read(
					w.project.id,
					w.notebook.id,
				);
				expect(pool?.members[0].sandbox_id).toBe(session.sandbox_id);
			}
		},
	);

	it.each(['stopping', 'failed', 'replaced'] as const)(
		'rejects warm handoff when the published session is %s during the probe',
		async (change) => {
			const w = await setup();
			await w.warmPool.sweep();
			const probeGate = Promise.withResolvers<void>();
			const probe = w.warmPool.probe.bind(w.warmPool);
			vi.spyOn(w.warmPool, 'probe').mockImplementationOnce(async (claim) => {
				await probe(claim);
				await probeGate.promise;
			});
			const published = vi.spyOn(w.api.deps.services.sessions, 'createSessionWithEtag');
			const pending = w.api.request('POST', w.path);
			try {
				await vi.waitFor(() => expect(published).toHaveBeenCalledOnce());
				const { value: session } = await published.mock.results[0].value;
				switch (change) {
					case 'stopping':
						await w.services.sessions.beginTerminating(w.project.id, session.session_id);
						break;
					case 'failed':
						await w.services.sessions.markFailed(w.project.id, session.session_id);
						break;
					case 'replaced':
						await w.services.sessions.replaceStartingSandbox(
							w.project.id,
							session.session_id,
							session.sandbox_id,
							createSandboxId(),
						);
						break;
				}
			} finally {
				probeGate.resolve();
			}
			await expectError(await pending, 409, 'CONFLICT');
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect(w.fake.calls.setEnvVars).toEqual([]);
			expect(w.fake.calls.startProcess).toEqual([]);
			expect(w.fake.calls.destroy).toBe(1);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		},
	);

	it('rereads the published session before handoff and records warm probe time', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const get = vi.spyOn(w.services.sessions, 'getSession');
		const handoff = vi.spyOn(w.warmPool, 'handoff');
		const log = captureLogEvents('session_provision');
		let now = Date.now();
		vi.spyOn(Date, 'now').mockImplementation(() => now);
		const projects = w.api.deps.services.projects;
		const getProject = projects.getProject.bind(projects);
		vi.spyOn(projects, 'getProject').mockImplementationOnce(async (...args) => {
			const project = await getProject(...args);
			now += 25;
			return project;
		});
		const probe = w.warmPool.probe.bind(w.warmPool);
		vi.spyOn(w.warmPool, 'probe').mockImplementationOnce(async (claim) => {
			await probe(claim);
			now += 75;
		});
		const response = await expectCreatedSession(await w.api.request('POST', w.path));
		expect(handoff).toHaveBeenCalledExactlyOnceWith(expect.anything());
		expect(get).toHaveBeenCalledExactlyOnceWith(w.project.id, response.session_id);
		const events = log.events();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			warm_probe_ms: 75,
			total_ms: 100,
			auth_reuse_ms: 25,
			stop_wait_ms: 0,
			success: true,
		});
	});

	it('overlaps exposure preparation with handoff and prepares again after expiry', async () => {
		const w = await setupWarmReplacement();
		const { oldId, cold } = w;
		const handoff = Promise.withResolvers<void>();
		vi.spyOn(w.warmPool, 'handoff').mockImplementationOnce(() => handoff.promise);
		const prepare = vi.spyOn(SubdomainExposure.prototype, 'prepare');
		const request = w.api.request('POST', w.path, { mode: 'edit' });
		await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
		expect(w.fake.calls.writeFiles).toEqual([]);
		expect(w.fake.calls.setEnvVars).toEqual([]);
		handoff.reject(new WarmPoolClaimExpiredError());
		const response = await expectCreatedSession(await request);
		const session = await w.services.sessions.getSession(w.project.id, response.session_id);
		expect(session.sandbox_id).not.toBe(oldId);
		expect(prepare.mock.calls[1][0].sandboxId).toBe(session.sandbox_id);
		expect(cold.calls.startProcess).toHaveLength(1);
		expect(cold.calls.destroy).toBe(0);
	});

	it('waits for an in-flight handoff before abandoning a failed exposure preparation', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const assigned = Promise.withResolvers<void>();
		const handoff = w.warmPool.handoff.bind(w.warmPool);
		vi.spyOn(w.warmPool, 'handoff').mockImplementationOnce(async (...args) => {
			await assigned.promise;
			return handoff(...args);
		});
		const prepare = vi
			.spyOn(SubdomainExposure.prototype, 'prepare')
			.mockRejectedValueOnce(new Error('exposure unavailable'));
		const abandon = vi.spyOn(w.warmPool, 'abandon');
		const request = w.api.request('POST', w.path, { mode: 'edit' });
		try {
			await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
			expect(abandon).not.toHaveBeenCalled();
			expect(w.fake.calls.destroy).toBe(0);
		} finally {
			assigned.resolve();
		}
		await expectError(await request, 500);
		expect(abandon).toHaveBeenCalledOnce();
		expect(w.fake.calls.destroy).toBe(1);
		expect(w.fake.calls.writeFiles).toEqual([]);
		expect(w.fake.calls.setEnvVars).toEqual([]);
		expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		expect(await w.services.sessions.listSessions(w.notebook.id)).toMatchObject([
			{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
		]);
	});

	it.each(['edit', 'app'] as const)(
		'reclaims the replacement when cold boot fails after a warm %s probe failure',
		async (mode) => {
			const w = await setupWarmReplacement();
			const { oldId, cold } = w;
			cold.instance.ready = async () => {
				throw new Error('cold boot failed');
			};
			vi.spyOn(w.warmPool, 'probe').mockRejectedValueOnce(new Error('warm probe failed'));
			await expectError(await w.api.request('POST', w.path, { mode }), 503, 'SERVICE_UNAVAILABLE');
			const [session] = await w.services.sessions.listSessions(w.notebook.id);
			expect(session.sandbox_id).not.toBe(oldId);
			expect(session).toMatchObject({ status: 'failed', sandbox_reclaimed_at: expect.any(String) });
			expect(w.fake.calls.destroy).toBe(1);
			expect(cold.calls.destroy).toBe(1);
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect(cold.calls.writeFiles).toEqual([]);
			expect(cold.calls.setEnvVars).toEqual([]);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		},
	);

	it.each([false, true])(
		'does not boot a replacement after its record update fails (committed: %s)',
		async (committed) => {
			const w = await setup();
			await w.warmPool.sweep();
			const oldId = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
			const create = vi.spyOn(w.compute, 'create');
			create.mockClear();
			vi.spyOn(w.warmPool, 'probe').mockRejectedValueOnce(new Error('warm probe failed'));
			const sessions = w.api.deps.services.sessions;
			const replace = sessions.replaceStartingSandbox.bind(sessions);
			vi.spyOn(sessions, 'replaceStartingSandbox').mockImplementationOnce(async (...args) => {
				if (committed) await replace(...args);
				throw new Error('replacement response lost');
			});
			await expectError(await w.api.request('POST', w.path, { mode: 'app' }), 500);
			const [session] = await sessions.listSessions(w.notebook.id);
			expect(session).toMatchObject({ status: 'failed', sandbox_reclaimed_at: expect.any(String) });
			expect(session.sandbox_id === oldId).toBe(!committed);
			expect(create.mock.calls.every(([id]) => id === oldId)).toBe(true);
			expect(w.fake.calls.destroy).toBe(1);
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		},
	);

	it.each(
		['edit', 'app'].flatMap((mode) => ['warm', 'cold'].map((runtime) => ({ mode, runtime }))),
	)(
		'does not prefetch a mutable $mode workspace before publication ($runtime)',
		async ({ mode, runtime }) => {
			const w = await setup();
			if (runtime === 'warm') await w.warmPool.sweep();
			else w.api.deps.warmPool = undefined;
			w.api.deps.sandbox.bucket.mountable = false;
			const publishing = Promise.withResolvers<void>();
			const publish = Promise.withResolvers<void>();
			const sessions = w.api.deps.services.sessions;
			const create = sessions.createSessionWithEtag.bind(sessions);
			vi.spyOn(sessions, 'createSessionWithEtag').mockImplementationOnce(async (input) => {
				publishing.resolve();
				await publish.promise;
				return create(input);
			});
			const prefix = paths.project(w.project.id).notebook(w.notebook.id).workspacePrefix;
			const dataKey = `${prefix}data.txt`;
			await w.bucket.put(dataKey, 'workspace data');
			const list = vi.spyOn(w.bucket, 'list');
			const get = vi.spyOn(w.bucket, 'get');
			const request = w.api.request('POST', w.path, { mode });
			try {
				await publishing.promise;
				expect(list.mock.calls.filter(([options]) => options?.prefix === prefix)).toEqual([]);
				expect(get).not.toHaveBeenCalledWith(dataKey);
				expect(w.fake.calls.writeFiles).toEqual([]);
			} finally {
				publish.resolve();
			}
			await expectOk(await request);
			expect(list.mock.calls.filter(([options]) => options?.prefix === prefix)).not.toEqual([]);
			expect(get).toHaveBeenCalledWith(dataKey);
		},
	);

	it('prefetches an immutable synced workspace before publication without writing to the sandbox', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const { meta } = await w.services.notebooks.synced.create(
			w.project.id,
			{
				title: 'Synced notebook',
				description: '',
				repo: 'owner/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			},
			ACTOR,
		);
		const { versionId } = await w.services.notebooks.synced.sync(w.project.id, meta.id, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: '',
			commit: 'commit-aaaa',
			files: [{ path: 'app.py', bytes: new TextEncoder().encode('import marimo') }],
		});
		const archive = paths
			.project(w.project.id)
			.notebook(meta.id)
			.version(versionId!).workspaceArchive;
		const publishing = Promise.withResolvers<void>();
		const publish = Promise.withResolvers<void>();
		const sessions = w.api.deps.services.sessions;
		const create = sessions.createSessionWithEtag.bind(sessions);
		vi.spyOn(sessions, 'createSessionWithEtag').mockImplementationOnce(async (input) => {
			publishing.resolve();
			await publish.promise;
			return create(input);
		});
		const get = vi.spyOn(w.bucket, 'get');
		const request = w.api.request(
			'POST',
			`/projects/${w.project.id}/notebooks/${meta.id}/sessions`,
		);
		try {
			await publishing.promise;
			expect(get).toHaveBeenCalledWith(archive);
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect(w.fake.calls.setEnvVars).toEqual([]);
		} finally {
			publish.resolve();
		}
		await expectOk(await request);
		expect(get.mock.calls.filter(([key]) => key === archive)).toHaveLength(1);
		expect(w.fake.calls.writeFiles.length).toBeGreaterThan(0);
	});

	it('uses ordinary creation on a pool miss', async () => {
		const w = await setup();
		await expectOk(await w.api.request('POST', w.path, { mode: 'edit' }));
		expect(w.create).toHaveBeenCalledOnce();
		expect((await w.warmPool.store.read()).pools).toEqual([]);
	});

	it('starts an app cold on its override image and leaves the warm base image for an editor', async () => {
		const images = ['image-a:v1', 'image-b:v1'];
		const w = await setup({}, { images });
		await w.services.notebooks.updateNotebook(
			w.project.id,
			w.notebook.id,
			{
				base_image: images[0],
				app_base_image: images[1],
			},
			ACTOR,
		);
		await w.warmPool.sweep();
		const warmId = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
		w.create.mockClear();
		const app = await expectCreatedSession(await w.api.request('POST', w.path, { mode: 'app' }));
		const cold = await w.services.sessions.getSession(w.project.id, app.session_id);
		expect(cold.sandbox_id).not.toBe(warmId);
		expect(w.create).toHaveBeenCalledExactlyOnceWith(
			cold.sandbox_id,
			expect.objectContaining({ image: images[1] }),
		);
		const editor = await expectCreatedSession(
			await w.api.request('POST', w.path, { mode: 'edit' }),
		);
		expect(await w.services.sessions.getSession(w.project.id, editor.session_id)).toMatchObject({
			sandbox_id: warmId,
		});
		expect(w.create).toHaveBeenCalledOnce();
	});

	it('falls back to cold creation when only the warm ownership record is unavailable', async () => {
		const w = await setup();
		const get = w.bucket.get.bind(w.bucket);
		vi.spyOn(w.bucket, 'get').mockImplementation((key) => {
			if (key === paths.warmPool('kubernetes')) throw new Error('pool storage unavailable');
			return get(key);
		});
		await expectOk(await w.api.request('POST', w.path, { mode: 'edit' }));
		expect(w.create).toHaveBeenCalledOnce();
		expect(w.fake.calls.startProcess).toHaveLength(1);
	});

	it('reclaims a warm app claim when its reservation cannot be rebound', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		vi.spyOn(AppPoolService.prototype, 'bindWarmSandbox').mockRejectedValue(
			new Error('reservation expired'),
		);
		const response = await w.api.request('POST', w.path, { mode: 'app' });
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(w.fake.calls.writeFiles).toEqual([]);
		expect(w.fake.calls.setEnvVars).toEqual([]);
		expect(w.fake.calls.destroy).toBeGreaterThan(0);
		expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		const reservation = await new AppPoolService(w.bucket, w.services.sessions).store.read(
			w.project.id,
			w.notebook.id,
		);
		expect(reservation?.members ?? []).toEqual([]);
	});

	it.each(['edit', 'app'])(
		'reclaims the warm sandbox after a failed %s kernel launch',
		async (mode) => {
			const w = await setup({ failWaitForPort: new Error('kernel did not start') });
			await w.warmPool.sweep();
			const response = await w.api.request('POST', w.path, { mode });
			expect(response.status).toBeGreaterThanOrEqual(400);
			expect(w.fake.calls.startProcess).toHaveLength(1);
			expect(w.fake.calls.destroy).toBe(1);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
			const sessions = await w.services.sessions.listSessions(w.notebook.id);
			expect(sessions).toHaveLength(1);
			expect(sessions[0]).toMatchObject({
				status: 'failed',
				sandbox_reclaimed_at: expect.any(String),
			});
		},
	);

	it('destroys once when app admission fails after warm provisioning succeeds', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		vi.spyOn(AppPoolService.prototype, 'complete').mockRejectedValue(
			new Error('admission expired'),
		);
		const response = await w.api.request('POST', w.path, { mode: 'app' });
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(w.fake.calls.startProcess).toHaveLength(1);
		expect(w.fake.calls.destroy).toBe(1);
		expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		const [session] = await w.services.sessions.listSessions(w.notebook.id);
		expect(session.sandbox_reclaimed_at).toEqual(expect.any(String));
	});

	it.each(['edit', 'app'])(
		'keeps a warm %s sandbox running if context publication fails',
		async (mode) => {
			const w = await setup();
			await w.warmPool.sweep();
			failSandboxContextPublication(w.fake.instance);
			await expectOk(await w.api.request('POST', w.path, { mode }));
			expect(w.fake.calls.startProcess).toHaveLength(1);
			expect(w.fake.calls.destroy).toBe(0);
			const [session] = await w.services.sessions.listSessions(w.notebook.id);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([
				expect.objectContaining({
					state: 'claimed',
					assigned: true,
					sandbox_id: session.sandbox_id,
					destination: expect.objectContaining({ session_id: session.session_id }),
				}),
			]);
			expect(session.status).toBe('running');
			expect(session.sandbox_reclaimed_at).toBeUndefined();
			expect(session.sandbox_url).toBeTruthy();
		},
	);

	it('enforces the project app limit before claiming warm capacity', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		await w.services.sessions.createSession({
			project_id: w.project.id,
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			mode: 'app',
		});
		const claim = vi.spyOn(w.warmPool, 'reserve');
		const api = createTestApi({
			bucket: w.bucket,
			compute: w.compute,
			deps: {
				warmPool: w.warmPool,
				policy: { maxAppsPerProject: 1 },
			},
		});
		const response = await api.request('POST', w.path, { mode: 'app' });
		expect(response.status).toBe(429);
		expect(claim).not.toHaveBeenCalled();
		expect(w.fake.calls.startProcess).toEqual([]);
		expect((await w.warmPool.store.read()).pools[0].members[0].state).toBe('ready');
	});

	it.each(['edit', 'app'])(
		'cleans up after a committed %s session PUT loses its response',
		async (mode) => {
			const w = await setup();
			await w.warmPool.sweep();
			const id = (await w.warmPool.store.read()).pools[0].members[0].sandbox_id;
			const put = w.bucket.put.bind(w.bucket);
			let failed = false;
			vi.spyOn(w.bucket, 'put').mockImplementation(async (key, body, options) => {
				const result = await put(key, body, options);
				if (!failed && key.includes('/sessions/')) {
					failed = true;
					throw new Error('session PUT response lost');
				}
				return result;
			});
			const response = await w.api.request('POST', w.path, { mode });
			expect(response.status).toBeGreaterThanOrEqual(400);
			expect(failed).toBe(true);
			expect((await w.services.sessions.listSessions(w.notebook.id))[0].sandbox_id).toBe(id);
			expect(w.fake.calls.writeFiles).toEqual([]);
			expect(w.fake.calls.destroy).toBeGreaterThan(0);
			expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		},
	);

	it.each(['cold', 'warm'] as const)(
		'reclaims a %s sandbox when ingress publication fails after launch',
		async (runtime) => {
			const w = await setup();
			if (runtime === 'warm') await w.warmPool.sweep();
			else w.api.deps.warmPool = undefined;
			const publication = Promise.withResolvers<void>();
			const url = 'https://kernel.example';
			w.fake.instance.prepareExposure = async () => ({ url });
			w.fake.instance.exposePort = async () => {
				await publication.promise;
				return { url };
			};
			let responded = false;
			const pending = Promise.resolve(w.api.request('POST', w.path)).then((response) => {
				responded = true;
				return response;
			});
			try {
				await vi.waitFor(() => expect(w.fake.calls.startProcess).toHaveLength(1));
				expect(responded).toBe(false);
			} finally {
				publication.reject(new Error('ingress unavailable'));
			}
			await expectError(await pending, 503, 'SERVICE_UNAVAILABLE');
			expect(w.fake.calls.destroy).toBe(1);
			const [failed] = await w.services.sessions.listSessions(w.notebook.id);
			expect(failed).toMatchObject({ status: 'failed', sandbox_reclaimed_at: expect.any(String) });
			expect(
				(await w.services.sessions.getEditorClaim(w.project.id, w.notebook.id))?.session_id,
			).toBeNull();
			if (runtime === 'warm') expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		},
	);

	it('retains failed request cleanup so maintenance can retry destruction', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		vi.spyOn(w.warmPool, 'handoff').mockRejectedValue(new Error('handoff expired'));
		const destroy = vi
			.spyOn(w.fake.instance, 'destroy')
			.mockRejectedValue(new Error('provider unavailable'));
		const response = await w.api.request('POST', w.path, { mode: 'edit' });
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect((await w.warmPool.store.read()).pools[0].members[0].state).toBe('retiring');
		expect(w.fake.calls.writeFiles).toEqual([]);
		const [failed] = await w.services.sessions.listSessions(w.notebook.id);
		expect(failed.status).toBe('failed');
		expect(failed.sandbox_reclaimed_at).toBeUndefined();
		destroy.mockRestore();
		await w.warmPool.sweep();
		expect(w.fake.calls.destroy).toBe(1);
		expect(await w.services.sessions.getSession(w.project.id, failed.session_id)).toMatchObject({
			status: 'failed',
			sandbox_reclaimed_at: expect.any(String),
		});
		expect((await w.warmPool.store.read()).pools[0].members.map((member) => member.state)).toEqual([
			'ready',
		]);
	});

	it('destroys the claimed sandbox when session publication fails', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		const put = w.bucket.put.bind(w.bucket);
		vi.spyOn(w.bucket, 'put').mockImplementation((key, body, options) => {
			if (key.includes('/sessions/')) throw new Error('session write failed');
			return put(key, body, options);
		});
		const response = await w.api.request('POST', w.path, { mode: 'edit' });
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(w.fake.calls.destroy).toBeGreaterThan(0);
		expect((await w.warmPool.store.read()).pools[0].members).toEqual([]);
		expect(w.fake.calls.writeFiles).toEqual([]);
	});

	it('fences a lost handoff before writing notebook data', async () => {
		const w = await setup();
		await w.warmPool.sweep();
		vi.spyOn(w.warmPool, 'handoff').mockRejectedValue(new Error('expired handoff'));
		const response = await w.api.request('POST', w.path, { mode: 'edit' });
		expect(response.status).toBeGreaterThanOrEqual(400);
		expect(w.fake.calls.writeFiles).toEqual([]);
		expect(w.fake.calls.setEnvVars).toEqual([]);
		expect(w.fake.calls.destroy).toBeGreaterThan(0);
	});
});

it('falls back once after a stalled warm reconnect and fences late cleanup', async () => {
	const w = await setupWarmReplacement();
	const late = Promise.withResolvers<void>();
	const deleted = Promise.withResolvers<void>();
	w.fake.instance.ready = () => late.promise;
	const exec = vi.spyOn(w.fake.instance, 'exec');
	const destroy = vi
		.spyOn(w.fake.instance, 'destroy')
		.mockImplementationOnce(() => deleted.promise);
	const port = Promise.withResolvers<void>();
	const launch = w.cold.instance.startProcess.bind(w.cold.instance);
	w.cold.instance.startProcess = async (...args) => ({
		...(await launch(...args)),
		waitForPort: () => port.promise,
	});
	vi.useFakeTimers();
	try {
		let done = false;
		const request = Promise.resolve(w.api.request('POST', w.path)).finally(() => {
			done = true;
		});
		await vi.advanceTimersByTimeAsync(2500);
		expect(w.cold.calls.startProcess).toHaveLength(1);
		expect(done).toBe(false);
		port.resolve();
		const response = await expectCreatedSession(await request);
		const session = await w.services.sessions.getSession(w.project.id, response.session_id);
		expect(session.sandbox_id).not.toBe(w.oldId);
		expect((await w.warmPool.store.getMember(w.oldId))?.state).toBe('retiring');
		late.resolve();
		deleted.resolve();
		await vi.advanceTimersByTimeAsync(0);
		expect(exec).not.toHaveBeenCalled();
		expect(w.fake.calls.writeFiles).toEqual([]);
		expect(destroy).toHaveBeenCalledOnce();
		const create = w.compute.create;
		w.compute.create = (id, options) =>
			id === w.oldId ? create(id, options) : makeFakeSandbox().instance;
		await w.warmPool.sweep();
		expect(w.cold.calls.destroy).toBe(0);
		expect(
			(await w.services.sessions.getSession(w.project.id, response.session_id))
				.sandbox_reclaimed_at,
		).toBeUndefined();
		expect(await w.warmPool.store.getMember(w.oldId)).toBeUndefined();
	} finally {
		late.resolve();
		deleted.resolve();
		port.resolve();
		vi.useRealTimers();
	}
});

it.each([8, 16, 32])('bounds stalled warm fallback for %i simultaneous launches', async (count) => {
	const w = await setup();
	const pool = new WarmPoolService(
		new WarmPoolStore(w.bucket, 'test'),
		w.compute,
		w.services.sessions,
		{
			enabled: true,
			size: 2,
			profiles: [{ key: 'default', resources: {} }],
			creationTimeoutMs: 300000,
			minimumRemainingMs: 60000,
		},
	);
	await pool.sweep();
	const old = new Set((await pool.store.read()).pools[0].members.map((m) => m.sandbox_id));
	const api = createTestApi({ bucket: w.bucket, compute: w.compute, deps: { warmPool: pool } });
	const endpoints = [];
	for (let i = 0; i < count; i++) {
		const nb = await w.services.notebooks.createNotebook(
			w.project.id,
			{ title: `Notebook ${i}`, description: '', code: '# ok' },
			ACTOR,
		);
		endpoints.push(`/projects/${w.project.id}/notebooks/${nb.id}/sessions`);
	}
	vi.useFakeTimers();
	try {
		const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
		const created: number[] = [];
		const start = Date.now();
		const warm = makeFakeSandbox().instance;
		warm.ready = () => wait(12000);
		warm.destroy = () => wait(5000);
		w.compute.connectExisting = () => warm;
		w.compute.create = (id) => {
			if (old.has(id)) return warm;
			const cold = makeFakeSandbox().instance;
			cold.ready = async () => {
				created.push(Date.now() - start);
				await wait(1300);
				await wait(1700);
			};
			const launch = cold.startProcess.bind(cold);
			cold.startProcess = async (...args) => ({
				...(await launch(...args)),
				waitForPort: () => wait(1800),
			});
			return cold;
		};
		const requests = Promise.all(
			endpoints.map(async (path) => {
				const response = await api.request('POST', path);
				return [response.status, Date.now() - start];
			}),
		);
		await vi.advanceTimersByTimeAsync(20000);
		const results = await requests;
		expect(old.size).toBe(2);
		expect(created.filter((ms) => ms >= 2000)).toHaveLength(2);
		expect(results.every(([, elapsed]) => elapsed >= 4800)).toBe(true);
		expect(created).toHaveLength(count);
		expect(Math.max(...created)).toBeLessThanOrEqual(2500);
		expect(results.every(([status]) => status === 200)).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

it('uses the successful warm readiness probe once before kernel launch', async () => {
	const w = await setup();
	await w.warmPool.sweep();
	const ready = vi.fn(async () => {});
	w.fake.instance.ready = ready;
	await expectCreatedSession(await w.api.request('POST', w.path));
	expect(ready).toHaveBeenCalledOnce();
	expect(w.fake.calls.startProcess).toHaveLength(1);
});
