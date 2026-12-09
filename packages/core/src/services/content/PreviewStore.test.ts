import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { createNotebookId, createPreviewId, createProjectId, PreviewId } from '../../ids';
import { ACTOR } from '../../testing/fixtures';
import { ConflictError, NotFoundError, ResourceExhaustedError } from '../../errors';
import {
	PreviewStore,
	PREVIEW_LIMITS,
	previewProjectKey,
	previewWorkKey,
	previewReceiptsKey,
	previewActiveProjectPrefix,
	previewActiveProjectKey,
	previewCleanupCursorKey,
	previewAutomationKey,
	previewAutomationPrefix,
} from './PreviewStore';
import { PreviewIntentSchema, PreviewRecordSchema } from './notebookPreviews';
import { PreviewReconcileSchema } from './previewAutomation';
import type { PreviewReconcile } from './previewAutomation';

function fixture() {
	const bucket = new MemoryBucket();
	const store = new PreviewStore(bucket);
	const pid = createProjectId();
	const intent = (id = createPreviewId()) =>
		PreviewIntentSchema.parse({
			schema_version: 1,
			id,
			project_id: pid,
			notebook_id: createNotebookId(),
			name: 'Preview',
			source: { type: 'branch', branch: 'feature' },
			repository: 'owner/repo',
			root_path: '',
			entry_notebook: 'app.py',
			created_by: ACTOR,
			created_at: new Date().toISOString(),
			expires_at: new Date(Date.now() + 86400000).toISOString(),
			request_fingerprint: 'request',
			state: 'active',
			preparation: 'pending',
			revisions: [],
		});
	return { bucket, store, pid, intent };
}
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('PreviewStore membership and receipts', () => {
	it('retains membership until moved preview receipts are retired, including failed cleanup retries', async () => {
		const { bucket, store, pid, intent } = fixture();
		const first = await store.receipt(pid, 'first', 'one');
		const second = await store.receipt(pid, 'second', 'two');
		const record = intent(first.id);
		await store.reserve(record);
		await store.reserve({ ...intent(second.id), notebook_id: record.notebook_id });
		const prune = store.pruneReceipts.bind(store);
		vi.spyOn(store, 'pruneReceipts')
			.mockImplementationOnce(prune)
			.mockRejectedValueOnce(new Error('receipt write failed'));
		await expect(store.finishMove(pid, record.notebook_id)).rejects.toThrow('receipt write failed');
		expect((await store.project(pid)).entries).toHaveLength(2);
		const marker = previewActiveProjectKey(pid, (await store.project(pid)).work_id!);
		await store.finishMove(pid, record.notebook_id);
		expect((await store.project(pid)).entries).toEqual([]);
		expect(await bucket.head(marker)).toBeNull();
		expect(await store.nextProjects('cleanup')).toEqual([]);
		const receipts = await (await bucket.get(previewReceiptsKey(pid)))!
			.json()
			.then(z.object({ entries: z.array(z.object({ deleted: z.boolean() })) }).parse);
		expect(receipts.entries).toHaveLength(2);
		expect(receipts.entries.every((entry) => entry.deleted)).toBe(true);
		await expect(store.receipt(pid, 'second', 'two')).rejects.toThrow('deleted');
	});

	it('reserves a single membership under concurrent retries', async () => {
		const { store, pid, intent } = fixture();
		const record = intent();
		const results = await Promise.all([store.reserve(record), store.reserve(record)]);
		expect(results).toEqual([record, record]);
		expect((await store.project(pid)).entries).toHaveLength(1);
	});

	it('enforces project capacity under concurrent creation and retains deleting slots', async () => {
		const { store, pid, intent } = fixture();
		for (let i = 0; i < PREVIEW_LIMITS.perProject - 1; i++) await store.reserve(intent());
		const results = await Promise.allSettled([store.reserve(intent()), store.reserve(intent())]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
		expect(
			(results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
		).toBeInstanceOf(ResourceExhaustedError);
		const record = (await store.project(pid)).entries[0].intent;
		await store.markCleaned(record);
		await expect(store.reserve(intent())).rejects.toThrow(ResourceExhaustedError);
		await store.forget(record);
		await expect(store.reserve(intent())).resolves.toBeDefined();
	});

	it('fences a delayed create after its membership has been reclaimed', async () => {
		const { store, intent } = fixture();
		const record = intent();
		const deadline = Date.now() + PREVIEW_LIMITS.creationMs;
		await store.reserve(record);
		vi.spyOn(Date, 'now').mockReturnValue(deadline);
		expect(await store.reserve(record, deadline)).toEqual(record);
		await store.forget(record);
		await expect(store.reserve(record, deadline)).rejects.toThrow(ConflictError);
	});

	it('replays receipts, rejects changed requests and retains deletion until expiry', async () => {
		const { store, pid } = fixture();
		const first = await store.receipt(pid, 'key', 'one');
		expect(await store.receipt(pid, 'key', 'one')).toEqual(first);
		await expect(store.receipt(pid, 'key', 'two')).rejects.toThrow(ConflictError);
		await store.pruneReceipts(pid, first.id);
		await expect(store.receipt(pid, 'key', 'one')).rejects.toThrow('deleted');
		vi.spyOn(Date, 'now').mockReturnValue(first.expires_at);
		const next = await store.receipt(pid, 'key', 'two');
		expect(next.id).not.toBe(first.id);
	});

	it('bounds receipt history independently and prunes it without listing previews', async () => {
		const { store, bucket, pid } = fixture();
		const first = await store.receipt(pid, 'key', 'one');
		await bucket.put(
			previewReceiptsKey(pid),
			JSON.stringify({
				entries: Array.from({ length: PREVIEW_LIMITS.receiptsPerProject }, (_, i) => ({
					...first,
					key: String(i),
				})),
			}),
		);
		await expect(store.receipt(pid, 'overflow', 'one')).rejects.toThrow(ResourceExhaustedError);
		vi.spyOn(Date, 'now').mockReturnValue(first.expires_at);
		await store.pruneReceipts(pid);
		expect(await (await bucket.get(previewReceiptsKey(pid)))!.json()).toEqual({ entries: [] });
		const reads = vi.spyOn(bucket, 'get');
		await store.project(pid);
		expect(reads).toHaveBeenCalledExactlyOnceWith(previewProjectKey(pid));
	});
});

function automationFixture() {
	const context = fixture();
	const record = {
		...context.intent(),
		pull_request: 1,
		automation: { key: 'original', revision: 0, commit: 'a'.repeat(40) },
	};
	const event = (order: number, action: PreviewReconcile['event'] = 'synchronize') =>
		PreviewReconcileSchema.parse({
			repository: record.repository,
			pull_request: record.pull_request,
			event: action,
			commit: record.automation.commit,
			workflow_id: '1',
			run_id: String(order),
			run_number: order,
			event_at: record.created_at,
			policy: {},
		});
	const reconcile = (order: number, action: PreviewReconcile['event'] = 'synchronize') =>
		context.store.reconcileAutomation(record, event(order, action), 'feature', 'b'.repeat(64));
	return { ...context, record, event, reconcile };
}

describe('PreviewStore automation history', () => {
	it.each(['closed', 'expired'] as const)(
		'archives %s replay fences without consuming active capacity',
		async (state) => {
			const { store, bucket, pid, record, event, reconcile } = automationFixture();
			const group = await reconcile(1);
			const retired = { ...group, state, floor: group.run_number, heads: [] };
			await bucket.put(
				previewProjectKey(pid),
				JSON.stringify({
					entries: [],
					automations: [
						retired,
						...Array.from({ length: 999 }, (_, index) => ({
							...retired,
							key: `history-${index}`,
							pull_request: index + 2,
						})),
					],
				}),
			);
			await expect(
				store.reconcileAutomation(
					{
						...record,
						automation: { ...record.automation, key: 'new-pr' },
					},
					{ ...event(1), pull_request: 1001 },
					'feature',
					'b'.repeat(64),
				),
			).resolves.toMatchObject({ state: 'active' });
			expect((await store.project(pid)).automations).toHaveLength(1);
			await expect(reconcile(1)).resolves.toMatchObject({ state, heads: [] });
			expect((await store.project(pid)).entries).toHaveLength(1);
			expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
				state,
				floor: 1,
				heads: [],
			});
			const archive = await bucket.get(previewAutomationKey(pid, record.automation.key));
			expect(await archive!.json()).not.toHaveProperty('heads');
		},
	);

	it('keeps admitting new PRs after more than 1,000 completed lifecycles', async () => {
		const { store, bucket, pid, record, event } = automationFixture();
		for (let index = 0; index <= PREVIEW_LIMITS.automationsPerProject; index++) {
			const desired = {
				...record,
				pull_request: index + 1,
				automation: { ...record.automation, key: `pr-${index}` },
			};
			const opened = await store.reconcileAutomation(
				desired,
				{ ...event(1), pull_request: index + 1 },
				'feature',
				'b'.repeat(64),
			);
			await store.closeAutomation(pid, desired.automation.key, opened.revision);
			const [entry] = (await store.project(pid)).entries;
			expect(entry.intent.state).toBe('deleting');
			await store.markCleaned(entry.intent);
			await store.forget(entry.intent);
		}
		expect((await store.project(pid)).automations).toEqual([]);
		expect((await store.project(pid)).entries).toEqual([]);
		const archives = await bucket.list({ prefix: previewAutomationPrefix(pid), limit: 2000 });
		expect(archives.objects).toHaveLength(1001);
		const replay = await store.reconcileAutomation(
			{ ...record, automation: { ...record.automation, key: 'pr-0' } },
			event(1),
			'feature',
			'b'.repeat(64),
		);
		expect(replay).toMatchObject({ state: 'closed', heads: [] });
		expect((await store.project(pid)).entries).toEqual([]);
	}, 20_000);

	it('reopens from its archived fence and rejects older events', async () => {
		const { store, pid, record, reconcile } = automationFixture();
		const first = await reconcile(1);
		await reconcile(2, 'closed');
		expect((await store.project(pid)).entries[0].intent.state).toBe('deleting');
		const reopened = await reconcile(3, 'reopened');
		expect(reopened.heads[0].intent.id).not.toBe(first.heads[0].intent.id);
		await reconcile(2, 'closed');
		expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
			state: 'active',
			run_number: 3,
		});
		expect(
			(await store.project(pid)).entries.filter((entry) => entry.intent.state === 'active'),
		).toHaveLength(1);
	});

	it.each(['archive', 'project'] as const)(
		'recovers a failed %s write without trusting a speculative retirement',
		async (failure) => {
			const { store, bucket, pid, record, reconcile } = automationFixture();
			await reconcile(1);
			const put = bucket.put.bind(bucket);
			let failed = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
				const key =
					failure === 'archive'
						? previewAutomationKey(pid, record.automation.key)
						: previewProjectKey(pid);
				if (!failed && args[0] === key) {
					failed = true;
					throw new Error('interrupted archival');
				}
				return put(...args);
			});
			await expect(reconcile(2, 'closed')).rejects.toThrow('interrupted archival');
			expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
				state: 'active',
				run_number: 1,
			});
			expect((await store.project(pid)).entries[0].intent.state).toBe('active');
			await reconcile(2, 'closed');
			expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
				state: 'closed',
				run_number: 2,
			});
			expect((await store.project(pid)).automations).toEqual([]);
			expect((await store.project(pid)).entries[0].intent.state).toBe('deleting');
		},
	);

	it('keeps a concurrent reopen authoritative over a retired archive', async () => {
		const { store, bucket, pid, record, reconcile } = automationFixture();
		await reconcile(1);
		const put = bucket.put.bind(bucket);
		const archived = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let delayed = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
			if (!delayed && args[0] === previewProjectKey(pid)) {
				delayed = true;
				archived.resolve();
				await resume.promise;
			}
			return put(...args);
		});
		const close = reconcile(2, 'closed');
		try {
			await archived.promise;
			await reconcile(3, 'reopened');
			expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
				state: 'active',
				run_number: 3,
			});
			await reconcile(4, 'closed');
		} finally {
			resume.resolve();
			await close;
		}
		expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
			state: 'closed',
			run_number: 4,
		});
	});

	it('retains the newer event when concurrent closures share a revision', async () => {
		const { store, bucket, pid, record, reconcile } = automationFixture();
		await reconcile(1);
		const put = bucket.put.bind(bucket);
		const archived = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let delayed = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
			if (!delayed && args[0] === previewProjectKey(pid)) {
				delayed = true;
				archived.resolve();
				await resume.promise;
			}
			return put(...args);
		});
		const first = reconcile(2, 'closed');
		try {
			await archived.promise;
			await reconcile(3, 'closed');
		} finally {
			resume.resolve();
			await first;
		}
		expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
			state: 'closed',
			run_number: 3,
		});
	});

	it('copies archived history on moves, retains source fences, and preserves newer destination state', async () => {
		const { store, bucket, pid, record, event, reconcile } = automationFixture();
		await reconcile(1);
		await reconcile(2, 'closed');
		const destination = createProjectId();
		await store.copyForMove(pid, destination, record.notebook_id);
		await store.finishMove(pid, record.notebook_id);
		expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
			state: 'closed',
			run_number: 2,
		});
		expect(await store.getAutomation(destination, record.automation.key)).toMatchObject({
			state: 'closed',
			run_number: 2,
		});
		await store.reconcileAutomation(
			{ ...record, project_id: destination },
			event(3, 'reopened'),
			'feature',
			'b'.repeat(64),
		);
		await store.copyForMove(pid, destination, record.notebook_id);
		const moved = await store.getAutomation(destination, record.automation.key);
		expect(moved).toMatchObject({ state: 'active', run_number: 3 });
		expect(moved!.heads[0].intent.project_id).toBe(destination);
		expect(await bucket.get(previewAutomationKey(pid, record.automation.key))).not.toBeNull();
	});

	it('fences a concurrent first delivery when closing a group absent from the project head', async () => {
		const { store, bucket, pid, record, reconcile } = automationFixture();
		await bucket.put(previewProjectKey(pid), JSON.stringify({ entries: [], automations: [] }));
		const get = bucket.get.bind(bucket);
		const readArchive = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let delayed = false;
		vi.spyOn(bucket, 'get').mockImplementation(async (...args) => {
			const object = await get(...args);
			if (!delayed && args[0] === previewAutomationKey(pid, record.automation.key)) {
				delayed = true;
				readArchive.resolve();
				await resume.promise;
			}
			return object;
		});
		const opening = reconcile(1, 'opened');
		try {
			await readArchive.promise;
			await reconcile(2, 'closed');
		} finally {
			resume.resolve();
		}
		expect(await opening).toMatchObject({ state: 'closed', run_number: 2, heads: [] });
		expect((await store.project(pid)).entries).toEqual([]);
	});

	it('bounds active groups while permitting retired history to grow', async () => {
		const { store, bucket, pid, record, event, reconcile } = automationFixture();
		const group = await reconcile(1);
		await bucket.put(
			previewProjectKey(pid),
			JSON.stringify({
				entries: [],
				automations: Array.from({ length: PREVIEW_LIMITS.automationsPerProject }, (_, index) => ({
					...group,
					key: `active-${index}`,
					heads: [],
				})),
			}),
		);
		await expect(reconcile(1)).rejects.toThrow(ResourceExhaustedError);
		await expect(
			store.reconcileAutomation(record, event(2, 'closed'), 'feature', 'b'.repeat(64)),
		).resolves.toMatchObject({ state: 'closed' });
		expect((await store.project(pid)).automations).toHaveLength(
			PREVIEW_LIMITS.automationsPerProject,
		);
		expect(await store.getAutomation(pid, record.automation.key)).toMatchObject({
			state: 'closed',
			run_number: 2,
		});
	});

	it('archives legacy retired groups before removing the source of a move', async () => {
		const { store, bucket, pid, record, reconcile } = automationFixture();
		const group = await reconcile(1);
		await bucket.put(
			previewProjectKey(pid),
			JSON.stringify({
				entries: [],
				automations: [{ ...group, state: 'closed', floor: 1, heads: [] }],
			}),
		);
		const destination = createProjectId();
		await store.copyForMove(pid, destination, record.notebook_id);
		await store.finishMove(pid, record.notebook_id);
		for (const projectId of [pid, destination]) {
			expect((await store.project(projectId)).automations).toEqual([]);
			expect(await store.getAutomation(projectId, record.automation.key)).toMatchObject({
				state: 'closed',
				floor: 1,
			});
		}
	});

	it('stores only desired configuration when reserving and cleaning runtime records', async () => {
		const { store, bucket, pid, record } = automationFixture();
		const runtime = PreviewRecordSchema.parse({
			...record,
			preparation: 'failed',
			revisions: [],
			demand: true,
			cleanup_after: Date.now(),
			lease: { token: 'attempt', expires_at: Date.now() + 1000 },
		});
		await store.reserve(runtime);
		const readIntent = async () =>
			(
				await (await bucket.get(previewProjectKey(pid)))!
					.json()
					.then(
						z.object({ entries: z.array(z.object({ intent: z.record(z.string(), z.unknown()) })) })
							.parse,
					)
			).entries[0].intent;
		const runtimeKeys = [
			'preparation',
			'demand',
			'lease',
			'revisions',
			'admissions',
			'cleanup_after',
		];
		for (const key of runtimeKeys) expect(await readIntent()).not.toHaveProperty(key);
		await store.markCleaned(runtime);
		expect(await readIntent()).toMatchObject({ state: 'deleted' });
		for (const key of runtimeKeys) expect(await readIntent()).not.toHaveProperty(key);
	});
});

describe('PreviewStore artifact quotas', () => {
	it('charges reservations before uploads and releases only explicitly reclaimed artifacts', async () => {
		const { store, pid, intent } = fixture();
		const record = intent();
		await store.reserve(record);
		const nid = createNotebookId();
		await store.reserveArtifact(record, nid, PREVIEW_LIMITS.bytesPerProject);
		await store.reserveArtifact(record, nid, PREVIEW_LIMITS.bytesPerProject);
		await expect(store.reserveArtifact(record, createNotebookId(), 1)).rejects.toThrow(
			ResourceExhaustedError,
		);
		await expect(
			store.commitArtifactBytes(record, nid, PREVIEW_LIMITS.bytesPerProject + 1),
		).rejects.toThrow(ResourceExhaustedError);
		await store.commitArtifactBytes(record, nid, 100);
		await store.reserveArtifact(record, createNotebookId(), 1);
		await store.releaseArtifact(record, nid);
		expect((await store.project(pid)).entries[0].artifacts).toHaveLength(1);
		await expect(store.commitArtifactBytes(record, nid, 0)).rejects.toThrow(NotFoundError);
		await store.forget(record);
		await store.releaseArtifact(record, nid);
		await expect(store.reserveArtifact(record, nid, 1)).rejects.toThrow(NotFoundError);
	});

	it('bounds revision count even for zero-byte artifacts', async () => {
		const { store, intent } = fixture();
		const record = intent();
		await store.reserve(record);
		for (let i = 0; i < PREVIEW_LIMITS.revisionsPerPreview; i++)
			await store.reserveArtifact(record, createNotebookId(), 0);
		await expect(store.reserveArtifact(record, createNotebookId(), 0)).rejects.toThrow(
			ResourceExhaustedError,
		);
	});

	it('shares the byte budget across previews and competing workers', async () => {
		const { store, intent } = fixture();
		const a = await store.reserve(intent());
		const b = await store.reserve(intent());
		const results = await Promise.allSettled([
			store.reserveArtifact(a, createNotebookId(), PREVIEW_LIMITS.bytesPerProject),
			store.reserveArtifact(b, createNotebookId(), PREVIEW_LIMITS.bytesPerProject),
		]);
		expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
	});
});

describe('PreviewStore scheduling', () => {
	it('schedules active projects without reading a hundred retained empty heads', async () => {
		const { store, bucket, pid, intent } = fixture();
		for (let i = 0; i < 100; i++)
			await bucket.put(previewProjectKey(createProjectId()), JSON.stringify({ entries: [] }));
		const record = await store.reserve(intent());
		const reads = vi.spyOn(bucket, 'get');
		const lists = vi.spyOn(bucket, 'list');
		expect(await store.nextProjects('cleanup')).toEqual([pid]);
		expect(await store.nextProjects('prepare')).toEqual([pid]);
		expect(reads.mock.calls.filter(([key]) => key.startsWith('_system/preview-projects/'))).toEqual(
			[[previewProjectKey(pid)], [previewProjectKey(pid)]],
		);
		expect(
			lists.mock.calls.every(([options]) => options?.prefix === previewActiveProjectPrefix),
		).toBe(true);
		await store.forget(record);
		expect(await bucket.head(previewProjectKey(pid))).not.toBeNull();
		expect(await store.nextProjects('cleanup')).toEqual([]);
		expect((await bucket.list({ prefix: previewActiveProjectPrefix })).objects).toEqual([]);
		await store.reserve(intent());
		expect(await store.nextProjects('cleanup')).toEqual([pid]);
	});

	it('reclaims a marker left by an interrupted reservation', async () => {
		const { store, bucket, pid, intent } = fixture();
		const put = bucket.put.bind(bucket);
		const writes = vi
			.spyOn(bucket, 'put')
			.mockImplementation((key, value, options) =>
				key === previewProjectKey(pid)
					? Promise.reject(new Error('storage unavailable'))
					: put(key, value, options),
			);
		await expect(store.reserve(intent())).rejects.toThrow('storage unavailable');
		writes.mockRestore();
		expect((await bucket.list({ prefix: previewActiveProjectPrefix })).objects).toHaveLength(1);
		expect(await store.nextProjects('cleanup')).toEqual([]);
		expect((await bucket.list({ prefix: previewActiveProjectPrefix })).objects).toEqual([]);
	});

	it('retries failed marker removal without delaying other active projects', async () => {
		const { store, bucket, pid, intent } = fixture();
		const record = await store.reserve(intent());
		const key = previewActiveProjectKey(pid, (await store.project(pid)).work_id!);
		const remove = bucket.delete.bind(bucket);
		const failing = vi
			.spyOn(bucket, 'delete')
			.mockImplementation((target) =>
				target === key ? Promise.reject(new Error('delete unavailable')) : remove(target),
			);
		await expect(store.forget(record)).rejects.toThrow('delete unavailable');
		const active = { ...intent(), project_id: createProjectId() };
		await store.reserve(active);
		expect(await store.nextProjects('cleanup')).toEqual([active.project_id]);
		expect(await bucket.head(key)).not.toBeNull();
		failing.mockRestore();
		expect(await store.nextProjects('cleanup')).toEqual([active.project_id]);
		expect(await bucket.head(key)).toBeNull();
	});

	it('retains unreadable project work and continues scheduling healthy projects', async () => {
		const { store, bucket, pid, intent } = fixture();
		await store.reserve(intent());
		const key = previewActiveProjectKey(pid, (await store.project(pid)).work_id!);
		const head = await (await bucket.get(previewProjectKey(pid)))!.text();
		await bucket.put(previewProjectKey(pid), 'corrupt');
		const active = { ...intent(), project_id: createProjectId() };
		await store.reserve(active);
		expect(await store.nextProjects('cleanup')).toEqual([active.project_id]);
		expect(await bucket.head(key)).not.toBeNull();
		await bucket.put(previewProjectKey(pid), head);
		expect((await store.nextProjects('cleanup')).sort()).toEqual([pid, active.project_id].sort());
	});

	it('fences a pending publication before removing its marker', async () => {
		const { store, bucket, pid, intent } = fixture();
		const put = bucket.put.bind(bucket);
		const arrived = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === previewProjectKey(pid) && !blocked) {
				blocked = true;
				arrived.resolve();
				await resume.promise;
			}
			return put(key, value, options);
		});
		const reserving = store.reserve(intent());
		await arrived.promise;
		try {
			expect(await store.nextProjects('cleanup')).toEqual([]);
		} finally {
			resume.resolve();
		}
		await reserving;
		expect(await store.nextProjects('cleanup')).toEqual([pid]);
		const project = await store.project(pid);
		expect(await bucket.head(previewActiveProjectKey(pid, project.work_id!))).not.toBeNull();
	});

	it('does not remove a new activation when final cleanup overlaps creation', async () => {
		const { store, bucket, pid, intent } = fixture();
		const first = await store.reserve(intent());
		const old = (await store.project(pid)).work_id!;
		const remove = bucket.delete.bind(bucket);
		const arrived = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		vi.spyOn(bucket, 'delete').mockImplementation(async (key) => {
			if (key === previewActiveProjectKey(pid, old)) {
				arrived.resolve();
				await resume.promise;
			}
			return remove(key);
		});
		const forgetting = store.forget(first);
		await arrived.promise;
		try {
			await store.reserve(intent());
		} finally {
			resume.resolve();
		}
		await forgetting;
		expect((await store.project(pid)).work_id).not.toBe(old);
		expect(await store.nextProjects('cleanup')).toEqual([pid]);
	});

	it('keeps a marker whose publication completes during orphan inspection', async () => {
		const { store, bucket, pid, intent } = fixture();
		const put = bucket.put.bind(bucket);
		const arrived = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === previewProjectKey(pid)) {
				arrived.resolve();
				await resume.promise;
			}
			return put(key, value, options);
		});
		const reserving = store.reserve(intent());
		await arrived.promise;
		const project = store.project.bind(store);
		vi.spyOn(store, 'project').mockImplementationOnce(async (id) => {
			const stale = await project(id);
			resume.resolve();
			await reserving;
			return stale;
		});
		expect(await store.nextProjects('cleanup')).toEqual([]);
		expect(await store.nextProjects('cleanup')).toEqual([pid]);
		expect((await bucket.list({ prefix: previewActiveProjectPrefix })).objects).toHaveLength(1);
	});

	it('bounds orphan scanning and resumes to reach active work', async () => {
		const { store, bucket, pid, intent } = fixture();
		for (let i = 0; i < PREVIEW_LIMITS.projectsPerTick * PREVIEW_LIMITS.workPagesPerTick; i++)
			await bucket.put(previewActiveProjectKey(pid, `!orphan-${i}`), '{}');
		const record = intent();
		await store.reserve(record);
		const lists = vi.spyOn(bucket, 'list');
		expect(await store.nextProjects('cleanup')).toEqual([]);
		expect(lists).toHaveBeenCalledTimes(PREVIEW_LIMITS.workPagesPerTick);
		expect(await store.nextProjects('cleanup')).toEqual([record.project_id]);
	});

	it('enforces global and per-project concurrency, recovers leases, and fences stale releases', async () => {
		const { store, pid } = fixture();
		const id = PreviewId.parse(`prev-${'a'.repeat(16)}`);
		const first = (await store.claim(pid, id))!;
		expect(await store.claim(pid, PreviewId.parse(`prev-${'b'.repeat(16)}`))).toBeUndefined();
		for (let i = 1; i < PREVIEW_LIMITS.concurrency; i++)
			expect(await store.claim(createProjectId(), id)).toBeDefined();
		expect(await store.claim(createProjectId(), id)).toBeUndefined();
		vi.spyOn(Date, 'now').mockReturnValue(first.expires_at);
		const replacement = (await store.claim(pid, id))!;
		await store.release(first.token);
		expect(await store.claim(pid, id)).toBeUndefined();
		await store.release(replacement.token);
		expect(await store.claim(pid, id)).toBeDefined();
	});

	it('prioritizes queued projects across store instances without starving rotation', async () => {
		const { bucket, store, intent } = fixture();
		const projects = [];
		for (let i = 0; i < 8; i++) {
			const record = { ...intent(), project_id: createProjectId() };
			await store.reserve(record);
			projects.push(record.project_id);
		}
		projects.sort();
		const pending = projects.slice(-3);
		await Promise.all(pending.map((pid) => store.prioritize(pid)));
		await store.prioritize(pending[0]);
		const restarted = new PreviewStore(bucket);
		const first = await restarted.nextProjects('prepare');
		expect(first.slice(0, 3).sort()).toEqual(pending);
		expect(first[3]).toBe(projects[0]);
		for (const pid of pending) await store.prioritize(pid);
		const next = await restarted.nextProjects('prepare');
		expect(next.slice(0, 3)).toEqual(pending);
		expect(next[3]).toBe(projects[1]);
		expect(await restarted.nextProjects('cleanup')).toEqual(projects.slice(0, 4));
	});

	it.each([
		{ position: 'first', indexes: [0, 1, 2] },
		{ position: 'interleaved', indexes: [1, 3, 5] },
		{ position: 'last', indexes: [5, 6, 7] },
	])(
		'preserves a distinct rotating slot with pending projects $position in the scan',
		async ({ indexes }) => {
			const { store, intent } = fixture();
			const projects = Array.from({ length: 8 }, () => createProjectId()).sort();
			for (const project_id of projects) await store.reserve({ ...intent(), project_id });
			const pending = indexes.map((index) => projects[index]);
			const rotating = projects.filter((pid) => !pending.includes(pid));
			for (const expected of rotating) {
				for (const pid of pending) await store.prioritize(pid);
				expect(await store.nextProjects('prepare')).toEqual([...pending, expected]);
			}
		},
	);

	it('does not lose a priority request racing with the preparation cursor CAS', async () => {
		const { bucket, store, pid } = fixture();
		const next = createProjectId();
		await store.prioritize(pid);
		vi.spyOn(store, 'projectPage').mockResolvedValue({ projects: [], cursor: undefined });
		const put = bucket.put.bind(bucket);
		let raced = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, data, options) => {
			if (key === previewWorkKey && !raced) {
				raced = true;
				await new PreviewStore(bucket).prioritize(next);
			}
			return put(key, data, options);
		});
		const first = await store.nextProjects('prepare');
		const second = await store.nextProjects('prepare');
		expect([...first, ...second].sort()).toEqual([pid, next].sort());
	});

	it('rotates bounded project pages independently for preparation and cleanup', async () => {
		const { store, intent } = fixture();
		const projects = [];
		for (let i = 0; i < PREVIEW_LIMITS.projectsPerTick + 1; i++) {
			const record = { ...intent(), project_id: createProjectId() };
			await store.reserve(record);
			projects.push(record.project_id);
		}
		const first = await store.nextProjects('prepare');
		expect(first).toHaveLength(PREVIEW_LIMITS.projectsPerTick);
		expect(await store.nextProjects('cleanup')).toEqual(first);
		const second = await store.nextProjects('prepare');
		expect([...first, ...second].sort()).toEqual(projects.sort());
		expect(await store.nextProjects('prepare')).toEqual(first);
	});
});

describe('PreviewStore no-op mutations', () => {
	it('skips writes when membership, receipts, or claims are unchanged', async () => {
		const { store, bucket, pid, intent } = fixture();
		const record = await store.reserve(intent());
		await store.receipt(pid, 'key', 'one');
		const nid = createNotebookId();
		await store.reserveArtifact(record, nid, 1);
		const claim = (await store.claim(pid, record.id))!;
		const writes = vi.spyOn(bucket, 'put');
		await store.reserveArtifact(record, nid, 1);
		await store.releaseArtifact(record, createNotebookId());
		await store.pruneReceipts(pid);
		await store.pruneReceipts(createProjectId());
		expect(await store.claim(pid, record.id)).toBeUndefined();
		await store.release('unknown-token');
		expect(writes).not.toHaveBeenCalled();
		await store.release(claim.token);
		expect(writes).toHaveBeenCalledOnce();
	});

	it('fences an idempotent reservation replay against concurrent cleanup', async () => {
		const { store, pid, intent } = fixture();
		const record = await store.reserve(intent());
		const { revision } = await store.project(pid);
		expect(await store.reserve(record)).toEqual(record);
		expect((await store.project(pid)).revision).not.toBe(revision);
	});

	it('advances scheduling cursors only when they move and never seeds claims into cleanup', async () => {
		const { store, bucket, intent } = fixture();
		await store.reserve(intent());
		const writes = vi.spyOn(bucket, 'put');
		await store.nextProjects('cleanup');
		await store.nextProjects('prepare');
		expect(writes).not.toHaveBeenCalled();
		expect(await bucket.head(previewCleanupCursorKey)).toBeNull();
		for (let i = 0; i < PREVIEW_LIMITS.projectsPerTick; i++)
			await store.reserve({ ...intent(), project_id: createProjectId() });
		await store.nextProjects('cleanup');
		expect(await (await bucket.get(previewCleanupCursorKey))!.json()).toEqual({
			cursor: expect.any(String),
		});
	});

	it('still fences a pending publication when removing inactive work', async () => {
		const { store, bucket, pid, intent } = fixture();
		const record = await store.reserve(intent());
		const workId = (await store.project(pid)).work_id!;
		await store.forget(record);
		const before = (await store.project(pid)).revision;
		await bucket.put(previewActiveProjectKey(pid, workId), '{}');
		expect(await store.nextProjects('cleanup')).toEqual([]);
		expect((await store.project(pid)).revision).not.toBe(before);
	});
});

it('rejects delayed artifact reservations after lease expiry or cleanup', async () => {
	const { store, intent } = fixture();
	const record = await store.reserve(intent());
	await expect(store.reserveArtifact(record, createNotebookId(), 1, Date.now())).rejects.toThrow(
		ConflictError,
	);
	await store.markCleaned(record);
	await expect(store.reserveArtifact(record, createNotebookId(), 1)).rejects.toThrow(NotFoundError);
});
