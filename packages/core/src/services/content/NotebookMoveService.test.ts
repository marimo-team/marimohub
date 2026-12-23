import {
	captureFixture,
	delayedCaptureUpload,
	startLiveRun,
	stageJobEvents,
	SOURCE_MARKER,
} from '../../testing/jobCapture';
import { Millis } from '../../duration';
import { toPublicJobRun } from '../../schema';
import { toSharedJobRunSummary } from '../jobs/access';
import { z } from 'zod';
import {
	ConflictError,
	ForbiddenError,
	ResourceExhaustedError,
	UnavailableError,
} from '../../errors';
import { PreviewRecordSchema } from './notebookPreviews';
import { PREVIEW_LIMITS, previewProjectKey } from './PreviewStore';
import { thumbnailPng } from '../../testing/thumbnail';
import { NotebookMoveSchema } from './notebookMoveRecord';
import { describe, expect, it, vi } from 'vitest';
import { createServices } from '../index';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { ACTOR } from '../../testing';
import { queuedBackgroundWork } from '../../testing/backgroundWork';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { createNotebookId, createPreviewId, ProjectId, SandboxId, SessionId } from '../../ids';
import type { NotebookId } from '../../ids';
import type { NotebookMeta } from '../../schema';
import type { BackgroundWork } from '../../ports/backgroundWork';
import { MAX_VERSIONS } from './NotebookService';

async function setup(backgroundWork?: BackgroundWork) {
	const bucket = new MemoryBucket();
	const services = createServices(bucket, undefined, { backgroundWork });
	await services.catalog.initialize(ACTOR);
	const from = await services.projects.createProject({ name: 'Source', description: '' }, ACTOR);
	const to = await services.projects.createProject({ name: 'Destination', description: '' }, ACTOR);
	const notebook = await services.notebooks.createNotebook(
		from.id,
		{
			title: 'Analysis',
			description: 'Description',
			code: 'print(1)',
			readme: '# Read me',
			entry_notebook: 'src/app.py',
			workspaceFiles: [{ path: 'data.bin', bytes: new Uint8Array([0, 255, 42]) }],
		},
		ACTOR,
	);
	const input = {
		source: from.id,
		destination: to.id,
		notebookId: notebook.id,
		actor: ACTOR,
		expectedVersion: notebook.updated_at,
		authorize: vi.fn(async () => {}),
	};
	return { bucket, services, from, to, notebook, input };
}

const allowCancel = async () => {};

async function moveRecord(bucket: Bucket, nid: NotebookId) {
	const object = await bucket.get(paths.notebookMove(nid));
	return object ? NotebookMoveSchema.parse(await object.json()) : null;
}

function movedBinaryFile(pid: ProjectId, nid: NotebookId) {
	const prefix = `${paths.project(pid).notebook(nid).base}/`;
	return (key: string) => key.startsWith(prefix) && key.endsWith('/data.bin');
}

function pauseWrite(bucket: MemoryBucket, matches: (key: string) => boolean) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const put = bucket.put.bind(bucket);
	const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
		if (matches(key)) {
			spy.mockRestore();
			entered.resolve();
			await resume.promise;
		}
		return put(key, ...args);
	});
	return { entered: entered.promise, resume: resume.resolve };
}

function interruptCopy(bucket: MemoryBucket, targetKey: string | ((key: string) => boolean)) {
	const put = bucket.put.bind(bucket);
	const spy = vi.spyOn(bucket, 'put').mockImplementation(async (target, ...args) => {
		if (typeof targetKey === 'string' ? target === targetKey : targetKey(target)) {
			spy.mockRestore();
			throw new Error('copy interrupted');
		}
		return put(target, ...args);
	});
}

async function expireMoveLease(bucket: Bucket, nid: NotebookId) {
	const record = (await moveRecord(bucket, nid))!;
	await bucket.put(
		paths.notebookMove(nid),
		JSON.stringify({
			...record,
			lease: { ...record.lease, expires_at: 0 },
		}),
	);
}

type Services = Awaited<ReturnType<typeof setup>>['services'];

/** Catalog projects without the source entry's `moving` stamp, which a pending move keeps. */
async function unstampedProjects(services: Services) {
	return (await services.catalog.getCurrentSnapshot()).projects.map((project) => ({
		...project,
		notebooks: project.notebooks.map(({ moving: _moving, ...entry }) => entry),
	}));
}

/** Parks a move inside its copying phase, after the source has been fenced. */
function pauseCopy(services: Services) {
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const copy = services.notebooks.thumbnails.copyForMove.bind(services.notebooks.thumbnails);
	vi.spyOn(services.notebooks.thumbnails, 'copyForMove').mockImplementationOnce(async (...args) => {
		entered.resolve();
		await resume.promise;
		return copy(...args);
	});
	return { entered: entered.promise, resume: () => resume.resolve() };
}

function previewIntent(pid: ProjectId, nid: NotebookId) {
	return PreviewRecordSchema.parse({
		schema_version: 1,
		id: createPreviewId(),
		project_id: pid,
		notebook_id: nid,
		name: 'Preview',
		source: { type: 'branch', branch: 'feature' },
		repository: 'owner/repo',
		root_path: '',
		entry_notebook: 'app.py',
		created_by: ACTOR,
		created_at: new Date().toISOString(),
		expires_at: new Date(Date.now() + 86_400_000).toISOString(),
		request_fingerprint: 'request',
		state: 'active',
		preparation: 'ready',
		revisions: [],
	});
}

describe('NotebookMoveService', () => {
	it('moves versioned views with their history, independently of the live workspace', async () => {
		const { services, from, to, notebook, input } = await setup();
		const { notebooks } = services;
		const view = 'studio/dashboard.html';
		const bytes = new TextEncoder().encode('A');
		await notebooks.workspace.write(from.id, notebook.id, view, bytes, ACTOR);
		await notebooks.commitSession(
			from.id,
			notebook.id,
			{ code: 'print(1)', supportingRoots: ['studio'], supportingFiles: new Map([[view, bytes]]) },
			ACTOR,
		);
		const version = (await notebooks.getNotebookSource(from.id, notebook.id)).current_version_id!;
		await notebooks.workspace.delete(from.id, notebook.id, view, { actor: ACTOR });
		const updated = await notebooks.getNotebookMeta(from.id, notebook.id);
		await services.moves.move({ ...input, expectedVersion: updated.updated_at });
		await expect(notebooks.workspace.read(to.id, notebook.id, view)).rejects.toThrow();
		await notebooks.restoreVersion(to.id, notebook.id, version, ACTOR);
		expect((await notebooks.workspace.read(to.id, notebook.id, view)).bytes).toEqual(bytes);
	});

	it('drops scheduling overrides authorized in the source project', async () => {
		const { services, from, to, notebook, input } = await setup();
		const updated = await services.notebooks.updateNotebook(
			from.id,
			notebook.id,
			{ scheduling_metadata: { labels: { queue: 'batch' } } },
			ACTOR,
		);
		await services.moves.move({ ...input, expectedVersion: updated.updated_at });
		expect(
			(await services.notebooks.getNotebookMeta(to.id, notebook.id)).scheduling_metadata,
		).toBeUndefined();
	});

	it('rejects working-branch notebooks before claiming or changing a move', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const key = paths.project(from.id).notebook(notebook.id).source;
		const source = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(
			key,
			JSON.stringify({
				...source,
				type: 'git',
				provider: 'github',
				repo: 'owner/repo',
				branch: `marimohub/${from.id}/${notebook.id}`,
				root_path: '',
				sync_mode: 'pull',
				commit: 'base',
				last_synced_at: null,
				working_branch: {
					id: 'a'.repeat(64),
					base_branch: 'main',
					fork_commit: 'base',
					created_by: ACTOR,
				},
			}),
		);
		const before = await services.catalog.getCurrentSnapshot();
		const put = vi.spyOn(bucket, 'put');

		await expect(services.moves.move(input)).rejects.toThrow(ConflictError);
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect(put).not.toHaveBeenCalled();
		expect(await services.catalog.getCurrentSnapshot()).toEqual(before);
		expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
	});

	it.each([false, true])(
		'prunes copied history after queued source work, including chained moves (%s)',
		async (chained) => {
			const background = queuedBackgroundWork();
			const { bucket, services, from, to, notebook, input } = await setup(background.work);
			const oldest = (await services.notebooks.listVersions(from.id, notebook.id))[0].version_id;
			let updated = notebook;
			for (let i = 0; i < MAX_VERSIONS + 2; i++) {
				updated = await services.notebooks.updateNotebook(
					from.id,
					notebook.id,
					{ code: `v${i}` },
					ACTOR,
				);
			}
			let moveInput = { ...input, expectedVersion: updated.updated_at };
			let moved = await services.moves.move(moveInput);
			const oldProjects = [from.id];
			if (chained) {
				const third = await services.projects.createProject(
					{ name: 'Third', description: '' },
					ACTOR,
				);
				moveInput = {
					...moveInput,
					source: to.id,
					destination: third.id,
					expectedVersion: moved.updated_at,
				};
				moved = await services.moves.move(moveInput);
				oldProjects.push(to.id);
			}
			const destination = moved.project_id;
			expect(await services.notebooks.listVersions(destination, notebook.id)).toHaveLength(
				MAX_VERSIONS + 3,
			);
			const liveSession = await services.sessions.createSession({
				project_id: destination,
				notebook_id: notebook.id,
				user_id: ACTOR,
				mode: 'app',
				source_version_id: oldest,
			});
			await background.runAll();
			expect(await services.notebooks.listVersions(destination, notebook.id)).toHaveLength(
				MAX_VERSIONS + 1,
			);
			expect((await services.notebooks.getVersion(destination, notebook.id, oldest)).code).toBe(
				'print(1)',
			);
			expect(await services.notebooks.getNotebookContent(destination, notebook.id)).toBe(
				`v${MAX_VERSIONS + 1}`,
			);
			for (const pid of oldProjects) {
				expect(await bucket.get(paths.versionPruneCutoff(pid, notebook.id))).toBeNull();
				expect(
					(await bucket.list({ prefix: `${paths.project(pid).notebook(notebook.id).base}/` }))
						.objects,
				).toHaveLength(0);
			}
			await services.sessions.markFailed(destination, liveSession.session_id);
			await services.moves.move(moveInput);
			await background.runAll();
			expect(await services.notebooks.listVersions(destination, notebook.id)).toHaveLength(
				MAX_VERSIONS,
			);
			expect(
				await bucket.get(paths.project(destination).notebook(notebook.id).version(oldest).meta),
			).toBeNull();
		},
	);

	it.each([
		{
			name: 'a rename',
			write: (services: Services, pid: ProjectId, nid: NotebookId) =>
				services.notebooks.updateNotebook(pid, nid, { title: 'Renamed' }, ACTOR),
			marker: '"Renamed"',
		},
		{
			name: 'a label change',
			write: (services: Services, pid: ProjectId, nid: NotebookId) =>
				services.notebooks.setSecurityLabels(
					pid,
					nid,
					{ classification: 'SECRET', compartments: [] },
					ACTOR,
				),
			marker: '"SECRET"',
		},
	])('refuses $name that read the metadata before the fence', async ({ write, marker }) => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const paused = pauseCopy(services);
		const metaKey = paths.project(from.id).notebook(notebook.id).meta;
		const put = bucket.put.bind(bucket);
		let moving: Promise<NotebookMeta> | undefined;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			if (!moving && key === metaKey && typeof bytes === 'string' && bytes.includes(marker)) {
				moving = services.moves.move(input);
				await paused.entered;
			}
			return put(key, bytes, options);
		});
		await expect(write(services, from.id, notebook.id)).rejects.toMatchObject({
			code: 'MOVE_IN_PROGRESS',
		});
		paused.resume();
		await moving;
		const moved = await services.notebooks.getNotebook(to.id, notebook.id);
		expect(moved.meta).toMatchObject({ title: 'Analysis' });
		expect(moved.meta).not.toHaveProperty('security_labels');
		expect(await services.notebooks.listNotebooks(to.id)).toMatchObject([{ title: 'Analysis' }]);
	});

	it('refuses to publish when the fenced source metadata changed during the copy', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		const paused = pauseCopy(services);
		const moving = services.moves.move(input);
		await paused.entered;
		const key = paths.project(from.id).notebook(notebook.id).meta;
		const fenced = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...fenced, title: 'Bypassed' }));
		paused.resume();
		await expect(moving).rejects.toThrow('Notebook changed');
		const [fencedEntry] = (await services.catalog.getCurrentSnapshot()).projects.find(
			(project) => project.id === from.id,
		)!.notebooks;
		expect(fencedEntry).toEqual({
			...before.projects.find((project) => project.id === from.id)!.notebooks[0],
			moving: {
				move_id: (await moveRecord(bucket, notebook.id))!.id,
				destination_project_id: to.id,
			},
		});
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect((await services.catalog.getCurrentSnapshot()).projects).toEqual(before.projects);
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).toMatchObject({
			title: 'Bypassed',
		});
		expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
	});

	it('refuses to publish when the source record changed during the copy', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const paused = pauseCopy(services);
		const moving = services.moves.move(input);
		await paused.entered;
		const key = paths.project(from.id).notebook(notebook.id).source;
		const source = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...source, entry_notebook: 'other.py' }));
		paused.resume();
		await expect(moving).rejects.toThrow('Notebook changed');
		expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
	});

	it('releases the notebook when an admitted job operation cannot be drained', async () => {
		const { bucket, services, from, notebook, input } = await setup();
		const job = await services.jobs.createJob(
			from.id,
			notebook.id,
			{ name: 'Daily', enabled: true },
			ACTOR,
		);
		await services.jobRuns.withJobMutation(job, async () => {});
		const wait = vi.spyOn(services.jobRuns, 'waitForJobMutations');
		vi.spyOn(services.jobRuns, 'withJobMutation').mockRejectedValue(
			new UnavailableError('Job is busy; retry the operation'),
		);
		await expect(services.moves.move(input)).rejects.toThrow('Job is busy');
		expect(wait).toHaveBeenCalledWith(from.id, notebook.id, { strict: true });
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).not.toHaveProperty(
			'move_id',
		);
	});

	it('releases the notebook when a preview reserves a runtime before the fence', async () => {
		const { bucket, services, from, notebook, input } = await setup();
		const own = previewIntent(from.id, notebook.id);
		await bucket.put(
			previewProjectKey(from.id),
			JSON.stringify({ entries: [{ intent: own, artifacts: [] }] }),
		);
		await bucket.put(paths.preview(from.id, notebook.id, own.id), JSON.stringify(own));
		const capacity = services.previews.store.assertMoveCapacity.bind(services.previews.store);
		vi.spyOn(services.previews.store, 'assertMoveCapacity').mockImplementationOnce(
			async (...args) => {
				await services.previews.store.reserveArtifact(own, createNotebookId(), 1);
				return capacity(...args);
			},
		);
		await expect(services.moves.move(input)).rejects.toThrow('Wait for preview preparation');
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).not.toHaveProperty(
			'move_id',
		);
	});

	it('refuses a destination at its preview limit before fencing the source', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const own = previewIntent(from.id, notebook.id);
		await bucket.put(
			previewProjectKey(from.id),
			JSON.stringify({ entries: [{ intent: own, artifacts: [] }] }),
		);
		await bucket.put(paths.preview(from.id, notebook.id, own.id), JSON.stringify(own));
		await bucket.put(
			previewProjectKey(to.id),
			JSON.stringify({
				entries: Array.from({ length: PREVIEW_LIMITS.perProject }, () => ({
					intent: previewIntent(to.id, createNotebookId()),
					artifacts: [],
				})),
			}),
		);
		const metaKey = paths.project(from.id).notebook(notebook.id).meta;
		const put = vi.spyOn(bucket, 'put');
		await expect(services.moves.move(input)).rejects.toBeInstanceOf(ResourceExhaustedError);
		expect(put.mock.calls.filter(([key]) => key === metaKey)).toEqual([]);
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
	});

	it('refuses a session admitted between preflight and the fence, then releases the notebook', async () => {
		const { bucket, services, from, notebook, input } = await setup();
		const ready = services.sessions.assertReadyForMove.bind(services.sessions);
		vi.spyOn(services.sessions, 'assertReadyForMove').mockImplementationOnce(async (pid, ids) => {
			await ready(pid, ids);
			await services.sessions.createSession({
				project_id: from.id,
				notebook_id: notebook.id,
				user_id: ACTOR,
			});
		});
		await expect(services.moves.move(input)).rejects.toThrow('Stop notebook');
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).not.toHaveProperty(
			'move_id',
		);
		expect((await services.notebooks.listNotebooks(from.id))[0].moving).toBeUndefined();
	});

	it('stamps the source catalog entry once across a takeover', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const stamps = vi.spyOn(services.catalog, 'updateNotebookEntry');
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const ready = services.sessions.assertReadyForMove.bind(services.sessions);
		vi.spyOn(services.sessions, 'assertReadyForMove')
			.mockImplementationOnce(ready)
			.mockImplementationOnce(async (...args) => {
				entered.resolve();
				await resume.promise;
				return ready(...args);
			});
		const paused = services.moves.move(input);
		await entered.promise;
		await expireMoveLease(bucket, notebook.id);
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		resume.resolve();
		await expect(paused).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(
			stamps.mock.calls.filter(([operation]) => operation === 'notebook.move.fence'),
		).toHaveLength(1);
	});

	it('waits for an admitted job operation and drops the source operation claims', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const job = await services.jobs.createJob(
			from.id,
			notebook.id,
			{ name: 'Daily', enabled: true },
			ACTOR,
		);
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const operation = services.jobRuns.withJobMutation(job, async () => {
			entered.resolve();
			await finish.promise;
		});
		await entered.promise;
		let moved = false;
		const moving = services.moves.move(input).finally(() => {
			moved = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(moved).toBe(false);
		finish.resolve();
		await operation;
		await expect(moving).resolves.toMatchObject({ project_id: to.id });
		expect(
			(await bucket.list({ prefix: paths.jobOperationClaimsForNotebook(from.id, notebook.id) }))
				.objects,
		).toEqual([]);
	});

	it('authorizes cancellation against the fenced notebook before changing anything', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const record = (await moveRecord(bucket, notebook.id))!;
		const deny = vi.fn(async () => {
			throw new ForbiddenError('denied');
		});
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, deny),
		).rejects.toThrow('denied');
		expect(deny).toHaveBeenCalledWith({
			sourceProject: expect.objectContaining({ id: from.id }),
			notebook: expect.objectContaining({ id: notebook.id, move_id: record.id }),
		});
		expect(await moveRecord(bucket, notebook.id)).toEqual(record);
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'MOVE_IN_PROGRESS',
		});

		await bucket.delete([paths.notebookMove(notebook.id)]);
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, deny),
		).rejects.toThrow('denied');
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'MOVE_IN_PROGRESS',
		});
	});

	it('deletes a completed move record when the moved notebook is hard-deleted', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const moved = await services.moves.move(input);
		await services.notebooks.deleteNotebook(to.id, notebook.id, ACTOR, moved.updated_at);
		await services.notebooks.hardDeleteNotebook(to.id, notebook.id);
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
	});

	it('removes the completed move record when the destination project is purged', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		await services.moves.move(input);
		await services.projects.deleteProject(to.id, ACTOR);
		await services.projects.hardDeleteProject(to.id);
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
	});

	it('requests fresh crawls for both projects in the publishing snapshot write', async () => {
		const { services, from, to, input } = await setup();
		await services.moves.move(input);
		const snapshot = await services.catalog.getCurrentSnapshot();
		const tokens = [from, to].map(
			(project) => snapshot.projects.find((entry) => entry.id === project.id)?.search_refresh,
		);
		expect(tokens[0]).toBeDefined();
		expect(tokens[1]).toBe(tokens[0]);
		// A replayed completed move rewrites nothing.
		await services.moves.move(input);
		const replayed = await services.catalog.getCurrentSnapshot();
		expect(JSON.stringify(replayed.projects)).toBe(JSON.stringify(snapshot.projects));
	});

	it.each(['committed', 'pending'] as const)(
		'releases the notebook when the copying-phase write loses its %s response',
		async (outcome) => {
			const { bucket, services, from, to, notebook, input } = await setup();
			const put = bucket.put.bind(bucket);
			let failed = false;
			let lateWrite: (() => ReturnType<typeof put>) | undefined;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
				if (
					!failed &&
					key === paths.notebookMove(notebook.id) &&
					typeof bytes === 'string' &&
					NotebookMoveSchema.parse(JSON.parse(bytes)).phase === 'copying'
				) {
					failed = true;
					if (outcome === 'committed') await put(key, bytes, options);
					else lateWrite = () => put(key, bytes, options);
					throw new Error('phase response lost');
				}
				return put(key, bytes, options);
			});
			await expect(services.moves.move(input)).rejects.toThrow('phase response lost');
			expect(await moveRecord(bucket, notebook.id)).toBeNull();
			expect(
				(await services.notebooks.getNotebook(from.id, notebook.id)).meta.move_id,
			).toBeUndefined();
			if (lateWrite)
				await expect(lateWrite()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
			await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
			expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
		},
	);

	it('rejects a move to the same project without changing the notebook', async () => {
		const { services, from, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		await expect(services.moves.move({ ...input, destination: from.id })).rejects.toMatchObject({
			code: 'CONFLICT',
		});
		expect(await services.catalog.getCurrentSnapshot()).toEqual(before);
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
	});

	it('refuses a second destination while a move is pending', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const third = await services.projects.createProject({ name: 'Third', description: '' }, ACTOR);
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		await expect(services.moves.move({ ...input, destination: third.id })).rejects.toThrow(
			'in progress',
		);
		expect(await services.notebooks.listNotebooks(third.id)).toEqual([]);
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
	});

	it('hides the notebook from readers and writers in both projects while copying', async () => {
		const { services, from, to, notebook, input } = await setup();
		const paused = pauseCopy(services);
		const moving = services.moves.move(input);
		await paused.entered;
		try {
			await expect(services.moves.move(input)).rejects.toThrow('already running');
			for (const project of [from, to]) {
				await expect(services.notebooks.getNotebook(project.id, notebook.id)).rejects.toMatchObject(
					{ code: 'MOVE_IN_PROGRESS' },
				);
				await expect(
					services.notebooks.updateNotebook(project.id, notebook.id, { code: 'print(9)' }, ACTOR),
				).rejects.toMatchObject({ code: 'MOVE_IN_PROGRESS' });
			}
			// Project settings stay editable; only the notebook in transit is fenced.
			await services.projects.updateProject(from.id, { description: 'Edited' }, ACTOR);
			const [listed] = await services.notebooks.listNotebooks(from.id);
			expect(listed).toMatchObject({ moving: { destination_project_id: to.id } });
			expect(listed).not.toHaveProperty('moving.move_id');
			expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
		} finally {
			paused.resume();
			await moving;
		}
		const [arrived] = await services.notebooks.listNotebooks(to.id);
		expect(arrived).toMatchObject({ id: notebook.id });
		expect(arrived.moving).toBeUndefined();
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it('rechecks authorization before publication and resumes only after authorization is restored', async () => {
		const { services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		input.authorize
			.mockResolvedValueOnce()
			.mockResolvedValueOnce()
			.mockRejectedValueOnce(new ForbiddenError('Access revoked'));
		await expect(services.moves.move(input)).rejects.toThrow('Access revoked');
		expect(await unstampedProjects(services)).toEqual(before.projects);
		for (const project of [from, to]) {
			await expect(services.notebooks.getNotebook(project.id, notebook.id)).rejects.toMatchObject({
				code: 'MOVE_IN_PROGRESS',
			});
		}
		input.authorize.mockRejectedValueOnce(new ForbiddenError('Access still revoked'));
		await expect(services.moves.move(input)).rejects.toThrow('Access still revoked');
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
	});

	it('blocks both active jobs and terminal runs awaiting finalization', async () => {
		const { services, from, to, notebook, input } = await setup();
		const job = await services.jobs.createJob(
			from.id,
			notebook.id,
			{ name: 'Daily', enabled: true },
			ACTOR,
		);
		const run = await services.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
		await expect(services.moves.move(input)).rejects.toThrow('jobs and their finalization');
		await services.jobRuns.transition(run, 'provision');
		await services.jobRuns.transition(run, 'start');
		await services.jobRuns.transition(run, 'succeed', () => ({ exit_code: 0 }));
		await expect(services.moves.move(input)).rejects.toThrow('jobs and their finalization');
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		await services.jobRuns.deleteMarker(run);
		await services.moves.move(input);
		expect(await services.jobRuns.getRun(to.id, notebook.id, job.id, run.run_id)).toMatchObject({
			status: 'succeeded',
		});
	});

	it('requires snapshot cleanup and resumes cleanup after source objects have been deleted', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const snapshot = { snapshot_id: 'snapshot-1', captured_at: new Date().toISOString() };
		await services.notebooks.setFsSnapshot(from.id, notebook.id, snapshot);
		await expect(services.moves.move(input)).rejects.toThrow('snapshot cleanup is unavailable');
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		const reclaimSnapshot = vi
			.fn(async () => {})
			.mockRejectedValueOnce(new Error('cleanup unavailable'));
		await expect(services.moves.move({ ...input, reclaimSnapshot })).rejects.toThrow(
			'cleanup unavailable',
		);
		expect(await bucket.get(paths.project(from.id).notebook(notebook.id).meta)).toBeNull();
		// Publication already happened, so the destination serves the notebook during cleanup.
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
		await services.moves.move({ ...input, reclaimSnapshot });
		expect(reclaimSnapshot).toHaveBeenCalledTimes(2);
		expect(reclaimSnapshot).toHaveBeenLastCalledWith(snapshot);
		expect(await services.notebooks.getFsSnapshot(to.id, notebook.id)).toBeNull();
		const catalog = await services.catalog.getCurrentSnapshot();
		expect(catalog.projects.find((p) => p.id === from.id)?.notebook_count).toBe(0);
		expect(catalog.projects.find((p) => p.id === to.id)?.notebook_count).toBe(1);
	});

	it('refuses mismatched bytes when resuming a partially copied notebook', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const [version] = await services.notebooks.listVersions(from.id, notebook.id);
		const key = paths.project(to.id).notebook(notebook.id).version(version.version_id).code;
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (target, bytes, options) => {
			if (target === key && !(await bucket.get(key))) {
				await put(key, 'different bytes');
				throw new Error('copy interrupted');
			}
			return put(target, bytes, options);
		});
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		await expect(services.moves.move(input)).rejects.toThrow('destination contains different data');
		expect(await (await bucket.get(key))!.text()).toBe('different bytes');
		expect(
			await (await bucket.get(
				paths.project(from.id).notebook(notebook.id).version(version.version_id).code,
			))!.text(),
		).toBe('print(1)');
		expect(
			(await services.catalog.getCurrentSnapshot()).projects.find((p) => p.id === from.id)
				?.notebook_count,
		).toBe(1);
	});

	async function setupCaptureJob() {
		const context = await setup();
		const { bucket, services, from, to, notebook, input } = context;
		const runs = services.jobRuns;
		const job = await services.jobs.createJob(from.id, notebook.id, { name: 'Daily' }, ACTOR);
		const queued = await runs.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
		const files = (pid: ProjectId) =>
			paths.project(pid).notebook(notebook.id).job(job.id).run(queued.run_id);
		const uploads = async () =>
			(await bucket.list({ prefix: paths.jobCaptureUploadsPrefix })).objects;
		const sweep = () => runs.pruneStaleMarkers(Date.now() + Millis.days(8));
		const reverse = (expectedVersion: string) => ({
			...input,
			source: to.id,
			destination: from.id,
			expectedVersion,
		});
		return { ...context, runs, job, queued, files, uploads, sweep, reverse };
	}

	async function setupPublishedCapture(keepUploadMarker = false) {
		const context = await setupCaptureJob();
		const { bucket, runs, queued, uploads } = context;
		const marker = await runs.getMarker(queued);
		if (keepUploadMarker)
			vi.spyOn(bucket, 'delete').mockRejectedValueOnce(new Error('marker removal failed'));
		const { raw, events } = await stageJobEvents(runs, queued);
		await runs.transition(queued, 'succeed', () => ({ capture: { events } }));
		await runs.deleteMarker(queued);
		expect(await uploads()).toHaveLength(keepUploadMarker ? 1 : 0);
		return { ...context, marker, raw, events };
	}

	async function setupLateCapture() {
		const context = await setupCaptureJob();
		const { bucket, from, runs, queued, files } = context;
		const run = await startLiveRun(runs, queued);
		const raw = captureFixture(run, 'snapshot');
		const snapshot = await runs.putCapture(run, 'snapshot', new TextEncoder().encode(raw));
		expect(snapshot).toBeDefined();
		const upload = delayedCaptureUpload(bucket, files(from.id).events);
		vi.spyOn(bucket, 'put').mockImplementation(upload.intercept);
		const pending = runs.putCapture(
			run,
			'events',
			new TextEncoder().encode(captureFixture(run, 'events')),
		);
		await upload.dispatched;
		await runs.transition(run, 'succeed', () => ({ capture: { snapshot } }));
		await runs.deleteMarker(run);
		return { ...context, raw, upload, pending };
	}

	it('excludes a late private capture during a move even before the upload returns', async () => {
		const { bucket, services, from, to, input, files, upload, pending, uploads } =
			await setupLateCapture();
		const copy = services.jobRuns.copyForMove.bind(services.jobRuns);
		vi.spyOn(services.jobRuns, 'copyForMove').mockImplementation(async (...args) => {
			await upload.commit();
			return copy(...args);
		});
		await services.moves.move(input);
		upload.acknowledge();
		await pending;
		expect(await bucket.head(files(to.id).record)).not.toBeNull();
		expect(await bucket.head(files(to.id).events)).toBeNull();
		expect(await bucket.head(files(from.id).events)).toBeNull();
		expect(await uploads()).toHaveLength(0);
	});

	it('defers cleanup when a late upload is acknowledged on the active source', async () => {
		const { bucket, services, input, from, to, files, upload, pending, sweep, uploads } =
			await setupLateCapture();
		const pause = pauseCopy(services);
		const moving = services.moves.move(input);
		try {
			await pause.entered;
			await upload.commit();
			upload.acknowledge();
			expect(await pending).toBeUndefined();
			await sweep();
			expect(await bucket.head(files(from.id).events)).not.toBeNull();
			expect(await uploads()).toHaveLength(1);
		} finally {
			pause.resume();
			await moving;
		}
		await sweep();
		expect(await bucket.head(files(from.id).events)).toBeNull();
		expect(await bucket.head(files(to.id).events)).toBeNull();
		expect(await uploads()).toHaveLength(0);
	});

	it('drains live retention that started before the move copies any run files', async () => {
		const { bucket, services, runs, job, files, to, input } = await setupPublishedCapture();
		const deleting = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const remove = bucket.delete.bind(bucket);
		vi.spyOn(bucket, 'delete').mockImplementationOnce(async (keys) => {
			deleting.resolve();
			await resume.promise;
			await remove(keys);
		});
		const pruning = runs.pruneJob(job, 1, Date.now() + Millis.days(1));
		await deleting.promise;
		const wait = vi.spyOn(runs, 'waitForJobMutations');
		const copy = vi.spyOn(runs, 'copyForMove');
		const moving = services.moves.move(input);
		try {
			await vi.waitFor(() => expect(wait).toHaveBeenCalled());
			expect(copy).not.toHaveBeenCalled();
		} finally {
			resume.resolve();
			await moving;
		}
		expect(await pruning).toBe(1);
		expect(copy).toHaveBeenCalledOnce();
		const destination = files(to.id);
		expect(await bucket.head(destination.record)).toBeNull();
		expect(await bucket.head(destination.events)).toBeNull();
	});

	it('rechecks publication if a return move finishes during the upload sweep', async () => {
		const { bucket, services, from, input, files, reverse, sweep, uploads, raw } =
			await setupPublishedCapture(true);
		const first = await services.moves.move(input);
		const target = files(from.id).events;
		const head = bucket.head.bind(bucket);
		const probe = vi.spyOn(bucket, 'head').mockImplementation(async (key) => {
			if (key === target) {
				probe.mockRestore();
				await services.moves.move(reverse(first.updated_at));
			}
			return head(key);
		});
		await sweep();
		expect(await uploads()).toHaveLength(0);
		expect(await (await bucket.get(target))!.text()).toBe(raw);
	});

	it('discards a missing run read that spans a move out and back', async () => {
		const capture = await setupPublishedCapture(true);
		const { bucket, services, from, input, files, reverse, sweep, uploads, raw } = capture;
		const target = files(from.id);
		const get = bucket.get.bind(bucket);
		const probe = vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			if (key !== target.record) return get(key);
			probe.mockRestore();
			const first = await services.moves.move(input);
			const missing = await get(key);
			await services.moves.move(reverse(first.updated_at));
			return missing;
		});
		await sweep();
		expect(await (await get(target.events))?.text()).toBe(raw);
		await sweep();
		expect(await uploads()).toHaveLength(0);
	});

	it.each(['upload marker', 'dangling marker', 'source retention', 'destination retention'])(
		'protects both copies from %s cleanup while a published capture moves back',
		async (cleanup) => {
			const capture = await setupPublishedCapture(true);
			const { bucket, services, from, to, job, runs, queued, files } = capture;
			const first = await services.moves.move(capture.input);
			const destination = paths.project(from.id).notebook(job.notebook_id).job(job.id);
			const target = files(from.id);
			const source = files(to.id);
			const pause = pauseWrite(bucket, (key) => key === target.record);
			const moving = services.moves.move(capture.reverse(first.updated_at));
			try {
				await pause.entered;
				await vi.waitFor(async () => {
					expect(await bucket.head(target.events)).not.toBeNull();
					expect(await bucket.head(destination.runIndex(queued.run_id))).not.toBeNull();
				});
				expect(await bucket.head(target.record)).toBeNull();
				if (cleanup === 'upload marker') await capture.sweep();
				else if (cleanup === 'dangling marker')
					expect(await runs.pruneDanglingMarker(capture.marker!)).toBe(false);
				else {
					const project_id = cleanup === 'source retention' ? to.id : from.id;
					expect(
						await runs.pruneJob({ ...job, project_id }, 1, Date.now() + Millis.days(1), 1, 100),
					).toBe(0);
				}
				expect(await bucket.head(target.events)).not.toBeNull();
				expect(await bucket.head(source.events)).not.toBeNull();
				expect(await capture.uploads()).toHaveLength(1);
			} finally {
				pause.resume();
				await moving;
			}
			await capture.sweep();
			expect(await capture.uploads()).toHaveLength(0);
			expect(await bucket.head(source.events)).toBeNull();
			expect(await (await bucket.get(target.events))!.text()).toBe(capture.raw);
			const run = await runs.getRun(from.id, job.notebook_id, job.id, queued.run_id);
			expect(run.capture).toEqual({ events: capture.events });
		},
	);

	it.each(['first move', 'return move'])(
		'reclaims late bytes with the retained receipt after the %s',
		async (step) => {
			const capture = await setupLateCapture();
			const { bucket, services, from, to, notebook, input, files, upload } = capture;
			const receipt = () => moveRecord(bucket, notebook.id);
			const first = await services.moves.move(input);
			const original = await receipt();
			expect(original).toMatchObject({ phase: 'complete', source: from.id, destination: to.id });
			let receiptId = original?.id;
			await capture.sweep();
			expect(await capture.uploads()).toHaveLength(0);

			let transfer = input;
			if (step === 'return move') {
				transfer = capture.reverse(first.updated_at);
				const pause = pauseCopy(services);
				const moving = services.moves.move(transfer);
				await pause.entered;
				try {
					const active = await receipt();
					expect(active).toMatchObject({ phase: 'copying', source: to.id, destination: from.id });
					expect(active?.id).not.toBe(receiptId);
					receiptId = active?.id;
					await upload.commit();
					await capture.sweep();
					expect(await bucket.head(files(from.id).events)).not.toBeNull();
				} finally {
					pause.resume();
					await moving;
				}
			} else {
				await upload.commit();
			}

			const completed = await receipt();
			expect(completed).toMatchObject({
				id: receiptId,
				phase: 'complete',
				source: transfer.source,
				destination: transfer.destination,
			});
			expect(await bucket.head(files(from.id).events)).not.toBeNull();
			await capture.sweep();
			expect(await bucket.head(files(from.id).events)).toBeNull();
			expect(await bucket.head(files(to.id).events)).toBeNull();
			expect(await (await bucket.get(files(transfer.destination).snapshot))!.text()).toBe(
				capture.raw,
			);
			expect(await receipt()).toEqual(completed);
			expect((await services.moves.move(transfer)).project_id).toBe(transfer.destination);
			upload.acknowledge();
			await capture.pending;
		},
	);

	it('preserves identity, binary files, history, jobs and app slugs, and updates both catalog entries', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		await services.notebooks.updateNotebook(from.id, notebook.id, { code: 'print(2)' }, ACTOR);
		const before = await services.notebooks.getNotebook(from.id, notebook.id);
		const versions = await services.notebooks.listVersions(from.id, notebook.id);
		const job = await services.jobs.createJob(
			from.id,
			notebook.id,
			{ name: 'Daily', enabled: true },
			ACTOR,
		);
		const thumbnail = await services.notebooks.thumbnails.setCustom(
			from.id,
			notebook.id,
			thumbnailPng(),
		);
		const run = await services.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
		const { raw, events } = await stageJobEvents(services.jobRuns, run);
		const output = await services.jobRuns.putOutputs(run, {
			html: '<html>Results</html>',
			logs: 'done',
		});
		await services.jobRuns.transition(run, 'succeed', () => ({
			output,
			capture: { events },
			exit_code: 0,
		}));
		await services.jobRuns.deleteMarker(run);
		await services.deepLinks.register(
			'analysis',
			{ kind: 'app', project_id: from.id, notebook_id: notebook.id },
			ACTOR,
		);
		const result = await services.moves.move({ ...input, expectedVersion: before.meta.updated_at });
		expect(result).toMatchObject({
			id: notebook.id,
			project_id: to.id,
			author: notebook.author,
			created_at: notebook.created_at,
		});
		expect(result).not.toHaveProperty('move_id');
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(2)');
		expect((await services.notebooks.getNotebook(to.id, notebook.id)).readme).toBe('# Read me');
		expect(await services.notebooks.listVersions(to.id, notebook.id)).toEqual(versions);
		expect((await services.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes).toEqual(
			new Uint8Array([0, 255, 42]),
		);
		expect(await services.jobs.getJob(to.id, notebook.id, job.id)).toMatchObject({
			id: job.id,
			project_id: to.id,
			enabled: true,
		});
		expect((await services.deepLinks.resolve('analysis')).target.project_id).toBe(to.id);
		expect(await services.notebooks.thumbnails.metadata(to.id, notebook.id)).toEqual(thumbnail);
		const movedRun = await services.jobRuns.getRun(to.id, notebook.id, job.id, run.run_id);
		expect(movedRun).toMatchObject({ project_id: to.id, status: 'succeeded', output });
		expect(await services.jobRuns.readHtml(movedRun)).toBe('<html>Results</html>');
		expect(await services.jobRuns.readLogs(movedRun)).toBe('done');
		const files = (project: ProjectId) =>
			paths.project(project).notebook(notebook.id).job(job.id).run(run.run_id);
		expect(await bucket.head(files(from.id).events)).toBeNull();
		expect(await (await bucket.get(files(to.id).events))!.text()).toBe(raw);
		expect(movedRun.capture?.events).toEqual(events);
		for (const view of [toPublicJobRun(movedRun), toSharedJobRunSummary(movedRun)]) {
			expect(view).not.toHaveProperty('capture');
			expect(JSON.stringify(view)).not.toContain(SOURCE_MARKER);
		}
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
		const snapshot = await services.catalog.getCurrentSnapshot();
		expect(snapshot.projects.find((p) => p.id === from.id)).toMatchObject({
			notebook_count: 0,
			notebooks: [],
		});
		expect(snapshot.projects.find((p) => p.id === to.id)).toMatchObject({
			notebook_count: 1,
			notebooks: [{ id: notebook.id, jobs: [{ id: job.id }] }],
		});
	});

	it('replays a completed move without duplicating the notebook and allows a move back', async () => {
		const { services, from, to, notebook, input } = await setup();
		const result = await services.moves.move(input);
		expect(await services.moves.move(input)).toEqual(result);
		await services.moves.move({
			...input,
			source: to.id,
			destination: from.id,
			expectedVersion: result.updated_at,
		});
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
	});

	it('moves past an abandoned workspace and copies only live files on the return move', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const orphan = paths
			.project(to.id)
			.notebook(notebook.id)
			.workspaceAt('01ARZ3NDEKTSV4RRFFQ69G5FAV')
			.workspaceFile('orphan.bin');
		await bucket.put(orphan, 'abandoned');
		const moved = await services.moves.move(input);
		await expect(
			services.notebooks.workspace.read(to.id, notebook.id, 'orphan.bin'),
		).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
		await services.moves.move({
			...input,
			source: to.id,
			destination: from.id,
			expectedVersion: moved.updated_at,
		});
		const files = await services.notebooks.listWorkspaceFiles(from.id, notebook.id);
		expect(files.map((file) => file.path)).not.toContain('orphan.bin');
		expect(
			(await services.notebooks.workspace.read(from.id, notebook.id, 'data.bin')).bytes,
		).toEqual(new Uint8Array([0, 255, 42]));
	});

	it('refuses a destination collision without overwriting its objects', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const key = paths.project(to.id).notebook(notebook.id).code;
		await bucket.put(key, 'unrelated');
		await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(await (await bucket.get(key))!.text()).toBe('unrelated');
	});

	it('rejects active sessions and leaves no record or fence after a preflight rejection', async () => {
		const { bucket, services, from, notebook, input } = await setup();
		const session = await services.sessions.createSession({
			project_id: from.id,
			notebook_id: notebook.id,
			user_id: ACTOR,
		});
		await expect(services.moves.move(input)).rejects.toThrow('Stop notebook');
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).not.toHaveProperty(
			'move_id',
		);
		await services.sessions.markFailed(from.id, session.session_id, {
			code: 'FAILED',
			message: 'failed',
		});
		await expect(services.moves.move(input)).resolves.toMatchObject({ id: notebook.id });
	});

	it('rejects stale source writes after completion', async () => {
		const { services, from, notebook, input } = await setup();
		await services.moves.move(input);
		await expect(
			services.notebooks.workspace.write(
				from.id,
				notebook.id,
				'late.txt',
				new Uint8Array([1]),
				ACTOR,
			),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});

	it('resumes an interrupted copy while keeping both locations hidden', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'MOVE_IN_PROGRESS',
		});
		// The destination metadata is copied last, so the partial copy is not found at all.
		await expect(services.notebooks.getNotebook(to.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
		await expect(services.moves.move(input)).resolves.toMatchObject({
			id: notebook.id,
			project_id: to.id,
		});
	});

	it('does not double-count a catalog commit whose response was lost', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const put = bucket.put.bind(bucket);
		let publishing = false;
		let failed = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			const result = await put(key, bytes, options);
			if (typeof bytes === 'string' && bytes.includes('"operation":"notebook.move"'))
				publishing = true;
			if (publishing && !failed && key === paths.catalog) {
				failed = true;
				throw new Error('lost response');
			}
			return result;
		});
		await expect(services.moves.move(input)).rejects.toThrow('lost response');
		await services.moves.move(input);
		expect(
			(await services.catalog.getCurrentSnapshot()).projects.find((p) => p.id === to.id),
		).toMatchObject({ notebook_count: 1, notebooks: [{ id: notebook.id }] });
	});

	it('takes over a crashed executor once its lease expires', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const key = paths.notebookMove(notebook.id);
		const record = (await moveRecord(bucket, notebook.id))!;
		expect(record).toMatchObject({ phase: 'copying', lease: null });
		const lease = (expires_at: number) =>
			bucket.put(
				key,
				JSON.stringify({ ...record, lease: { executor: 'lost-process', expires_at } }),
			);
		await lease(Date.now() + 60_000);
		await expect(services.moves.move(input)).rejects.toThrow('already running');
		await expect(services.catalog.planRecovery({ mode: 'rebuild' })).rejects.toThrow(
			'pending notebook moves',
		);
		await lease(Date.now() - 1);
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
		await expect(services.catalog.planRecovery({ mode: 'rebuild' })).resolves.toBeDefined();
	});

	it('cancels an unpublished move and restores the source notebook', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const record = (await moveRecord(bucket, notebook.id))!;
		await bucket.put(
			paths.notebookMove(notebook.id),
			JSON.stringify({
				...record,
				lease: { executor: 'running', expires_at: Date.now() + 60_000 },
			}),
		);
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel),
		).rejects.toThrow('already running');
		await bucket.put(paths.notebookMove(notebook.id), JSON.stringify(record));
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect(await moveRecord(bucket, notebook.id)).toBeNull();
		expect((await services.catalog.getCurrentSnapshot()).projects).toEqual(before.projects);
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		expect(
			(await bucket.list({ prefix: `${paths.project(to.id).notebook(notebook.id).base}/` }))
				.objects,
		).toEqual([]);
		await services.notebooks.updateNotebook(from.id, notebook.id, { code: 'print(5)' }, ACTOR);
		const current = await services.notebooks.getNotebook(from.id, notebook.id);
		await expect(
			services.moves.move({ ...input, expectedVersion: current.meta.updated_at }),
		).resolves.toMatchObject({ project_id: to.id });
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(5)');
	});

	it('does not cancel a published move', async () => {
		const { services, from, to, notebook, input } = await setup();
		const reclaimSnapshot = vi.fn(async () => {
			throw new Error('cleanup unavailable');
		});
		await services.notebooks.setFsSnapshot(from.id, notebook.id, {
			snapshot_id: 'snapshot-1',
			captured_at: new Date().toISOString(),
		});
		await expect(services.moves.move({ ...input, reclaimSnapshot })).rejects.toThrow(
			'cleanup unavailable',
		);
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel),
		).rejects.toThrow('published');
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it('revalidates a notebook that changed after a rejected preflight', async () => {
		const { services, from, notebook, input } = await setup();
		const session = await services.sessions.createSession({
			project_id: from.id,
			notebook_id: notebook.id,
			user_id: ACTOR,
		});
		await expect(services.moves.move(input)).rejects.toThrow('Stop notebook');
		await services.sessions.markFailed(from.id, session.session_id, {
			code: 'FAILED',
			message: 'failed',
		});
		await services.notebooks.updateNotebook(from.id, notebook.id, { code: 'print(3)' }, ACTOR);
		await expect(services.moves.move(input)).rejects.toMatchObject({
			code: 'PRECONDITION_FAILED',
		});
		const current = await services.notebooks.getNotebook(from.id, notebook.id);
		await services.moves.move({ ...input, expectedVersion: current.meta.updated_at });
		expect(await services.notebooks.getNotebookContent(input.destination, notebook.id)).toBe(
			'print(3)',
		);
	});

	it('requires uploads to finish and carries their completed receipts and bytes', async () => {
		const { services, from, to, notebook, input } = await setup();
		const workspace = services.notebooks.workspace;
		const upload = await workspace.startUpload(
			from.id,
			notebook.id,
			{ path: 'upload.bin', size: 3 },
			ACTOR,
		);
		await expect(services.moves.move(input)).rejects.toThrow('Finish or cancel workspace uploads');
		await workspace.putUploadPart(
			from.id,
			notebook.id,
			upload.id,
			1,
			new Uint8Array([1, 2, 3]),
			ACTOR,
		);
		const result = await workspace.completeUpload(from.id, notebook.id, upload.id, ACTOR);
		await services.moves.move(input);
		expect(await workspace.getUpload(to.id, notebook.id, upload.id, ACTOR)).toMatchObject({
			status: 'complete',
		});
		expect(await workspace.completeUpload(to.id, notebook.id, upload.id, ACTOR)).toEqual(result);
	});

	it('authorizes a replay against the live destination notebook', async () => {
		const { services, to, notebook, input } = await setup();
		await services.moves.move(input);
		await services.notebooks.updateNotebook(to.id, notebook.id, { title: 'Renamed' }, ACTOR);
		input.authorize.mockClear();
		await services.moves.move(input);
		expect(input.authorize).toHaveBeenLastCalledWith(
			expect.objectContaining({ notebook: expect.objectContaining({ title: 'Renamed' }) }),
		);
		await services.notebooks.deleteNotebookWithMutation(to.id, notebook.id, ACTOR);
		await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
	});

	it('rejects metadata that changed between the preflight comparison and the fence', async () => {
		const { services, from, notebook, input } = await setup();
		const ready = services.jobs.assertReadyForMove.bind(services.jobs);
		vi.spyOn(services.jobs, 'assertReadyForMove').mockImplementationOnce(async (pid, nid) => {
			await services.notebooks.updateNotebook(pid, nid, { title: 'Renamed late' }, ACTOR);
			return ready(pid, nid);
		});
		await expect(services.moves.move(input)).rejects.toThrow('Notebook changed');
		const current = await services.notebooks.getNotebook(from.id, notebook.id);
		expect(current.meta).toMatchObject({ title: 'Renamed late' });
		expect(current.meta).not.toHaveProperty('move_id');
		await expect(
			services.moves.move({ ...input, expectedVersion: current.meta.updated_at }),
		).resolves.toMatchObject({ title: 'Renamed late' });
	});

	it('waits for an admitted workspace mutation before copying', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const file = paths.project(from.id).notebook(notebook.id).workspaceFile('data.bin');
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		// An admitted writer that has passed its checks but not yet written its bytes.
		const mutation = services.notebooks.workspace.withMutation(
			from.id,
			notebook.id,
			{},
			async () => {
				entered.resolve();
				await finish.promise;
				await bucket.put(file, new Uint8Array([7]));
			},
		);
		await entered.promise;
		let moved = false;
		const moving = services.moves.move(input).finally(() => {
			moved = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(moved).toBe(false);
		finish.resolve();
		await mutation;
		await moving;
		expect((await services.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes).toEqual(
			new Uint8Array([7]),
		);
	});

	it.each([
		{
			title: 'can move again after a cancelled executor finishes an outstanding destination write',
			arrival: 'before retry',
		},
		{
			title: 'preserves the retried move when the cancelled executor finishes its write later',
			arrival: 'after retry',
		},
	])('$title', async ({ arrival }) => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const paused = pauseWrite(bucket, movedBinaryFile(to.id, notebook.id));
		const moving = services.moves.move(input);
		await paused.entered;
		try {
			await expireMoveLease(bucket, notebook.id);
			await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
			if (arrival === 'before retry') {
				paused.resume();
				await expect(moving).rejects.toThrow();
				const plan = await services.catalog.planRecovery({ mode: 'rebuild' });
				expect(plan.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
				expect(plan.projects.find((p) => p.id === to.id)?.notebooks).toEqual([]);
			}
			await services.notebooks.workspace.write(
				from.id,
				notebook.id,
				'data.bin',
				new Uint8Array([7]),
				ACTOR,
			);
			await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		} finally {
			paused.resume();
			await Promise.allSettled([moving]);
		}
		expect((await services.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes).toEqual(
			new Uint8Array([7]),
		);
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it.each(['cancel and retry', 'take over'] as const)(
		'keeps a deleted file absent when a late workspace write follows %s',
		async (operation) => {
			const { bucket, services, from, to, notebook, input } = await setup();
			const paused = pauseWrite(bucket, movedBinaryFile(to.id, notebook.id));
			const stale = services.moves.move(input);
			await paused.entered;
			try {
				await expireMoveLease(bucket, notebook.id);
				const replica = createServices(bucket);
				if (operation === 'cancel and retry') {
					await replica.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
					await replica.notebooks.workspace.delete(from.id, notebook.id, 'data.bin');
				}
				await replica.moves.move({ ...input, expectedVersion: undefined });
				if (operation === 'take over') {
					expect(
						(await replica.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes,
					).toEqual(new Uint8Array([0, 255, 42]));
					await replica.notebooks.workspace.delete(to.id, notebook.id, 'data.bin');
				}
			} finally {
				paused.resume();
				await Promise.allSettled([stale]);
			}

			const live = createServices(bucket).notebooks;
			await expect(live.workspace.read(to.id, notebook.id, 'data.bin')).rejects.toThrow(
				'not found',
			);
			expect(
				(await live.workspace.list(to.id, notebook.id)).items.map((item) => item.path),
			).not.toContain('data.bin');
			expect(
				(await live.listWorkspaceFiles(to.id, notebook.id)).map((file) => file.path),
			).not.toContain('data.bin');
			expect(await live.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
		},
	);

	it('keeps a published notebook when an earlier retry resumes after checking its cancelled destination', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		const dest = paths.project(to.id).notebook(notebook.id);
		await bucket.put(
			paths.project(to.id).cancelledNotebookMove(notebook.id),
			JSON.stringify({ move_id: 'cancelled' }),
		);
		await bucket.put(dest.workspaceFile('data.bin'), 'old data');
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const snapshot = services.catalog.getCurrentSnapshot.bind(services.catalog);
		vi.spyOn(services.catalog, 'getCurrentSnapshot').mockImplementationOnce(async (...args) => {
			const observed = await snapshot(...args);
			entered.resolve();
			await resume.promise;
			return observed;
		});
		const stale = services.moves.move(input);
		await entered.promise;
		try {
			await expireMoveLease(bucket, notebook.id);
			await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		} finally {
			resume.resolve();
			await Promise.allSettled([stale]);
		}
		expect((await services.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes).toEqual(
			new Uint8Array([0, 255, 42]),
		);
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it.each(['retry', 'cancellation'] as const)(
		'fences takeover with a dispatched %s destination delete',
		async (operation) => {
			const { bucket, services, from, to, notebook, input } = await setup();
			const dest = paths.project(to.id).notebook(notebook.id);
			const cancel = () =>
				services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
			if (operation === 'retry') {
				await bucket.put(
					paths.project(to.id).cancelledNotebookMove(notebook.id),
					JSON.stringify({ move_id: 'cancelled' }),
				);
				await bucket.put(dest.workspaceFile('data.bin'), 'old data');
			} else {
				interruptCopy(bucket, dest.meta);
				await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
			}
			const deletingFile =
				operation === 'retry'
					? (key: string) => key === dest.workspaceFile('data.bin')
					: movedBinaryFile(to.id, notebook.id);
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const del = bucket.delete.bind(bucket);
			let paused = false;
			vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
				if (!paused && [keys].flat().some(deletingFile)) {
					paused = true;
					entered.resolve();
					await resume.promise;
				}
				await del(keys);
			});
			const pending = operation === 'retry' ? services.moves.move(input) : cancel();
			await entered.promise;
			try {
				await expireMoveLease(bucket, notebook.id);
				await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'CONFLICT' });
				await expect(cancel()).rejects.toMatchObject({ code: 'CONFLICT' });
			} finally {
				resume.resolve();
				await pending;
			}
			if (operation === 'cancellation') await services.moves.move(input);
			expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
			expect(
				(await services.notebooks.workspace.read(to.id, notebook.id, 'data.bin')).bytes,
			).toEqual(new Uint8Array([0, 255, 42]));
		},
	);

	it('cancels before a paused catalog publication can commit', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const mutate = services.catalog.mutateSnapshot.bind(services.catalog);
		vi.spyOn(services.catalog, 'mutateSnapshot').mockImplementation(async (...args) => {
			if (args[0] === 'notebook.move') {
				entered.resolve();
				await resume.promise;
			}
			return mutate(...args);
		});
		const stale = services.moves.move(input);
		await entered.promise;
		try {
			await expireMoveLease(bucket, notebook.id);
			await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		} finally {
			resume.resolve();
			await Promise.allSettled([stale]);
		}
		expect((await services.notebooks.listNotebooks(from.id)).map((entry) => entry.id)).toContain(
			notebook.id,
		);
		expect(await services.notebooks.listNotebooks(to.id)).toEqual([]);
	});

	it('keeps the returning notebook safe while the previous source deletion is in flight', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const file = paths.project(from.id).notebook(notebook.id).workspaceFile('data.bin');
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const del = bucket.delete.bind(bucket);
		vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
			if ([keys].flat().includes(file)) {
				entered.resolve();
				await resume.promise;
			}
			await del(keys);
		});
		const moving = services.moves.move(input);
		await entered.promise;
		try {
			await expireMoveLease(bucket, notebook.id);
			await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'CONFLICT' });
		} finally {
			resume.resolve();
			await moving;
		}
		const reverse = { ...input, source: to.id, destination: from.id, expectedVersion: undefined };
		await services.moves.move(reverse);
		expect(
			(await services.notebooks.workspace.read(from.id, notebook.id, 'data.bin')).bytes,
		).toEqual(new Uint8Array([0, 255, 42]));
	});

	it('resumes published cleanup after cancellation races a committed publication', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const publish = services.catalog.mutateSnapshot.bind(services.catalog);
		vi.spyOn(services.catalog, 'mutateSnapshot').mockImplementation(async (...args) => {
			const result = await publish(...args);
			if (args[0] === 'notebook.move') throw new Error('lost response');
			return result;
		});
		await expect(services.moves.move(input)).rejects.toThrow('lost response');
		const record = (await moveRecord(bucket, notebook.id))!;
		await bucket.put(
			paths.notebookMove(notebook.id),
			JSON.stringify({ ...record, phase: 'cancelling' }),
		);
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel),
		).rejects.toThrow('published');
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({
			phase: 'published',
			lease: null,
		});
		await services.moves.move(input);
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it('keeps cancellation retryable after a cleanup list fails before dispatch', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		interruptCopy(bucket, paths.project(to.id).notebook(notebook.id).meta);
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const list = bucket.list.bind(bucket);
		let failed = false;
		vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
			if (!failed && options?.prefix === paths.project(to.id).notebook(notebook.id).jobsPrefix) {
				failed = true;
				throw new Error('list unavailable');
			}
			return list(options);
		});
		const cancel = () =>
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		await expect(cancel()).rejects.toThrow('list unavailable');
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({
			phase: 'cancelling',
			lease: null,
		});
		await cancel();
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
	});

	it('keeps an unacknowledged destination delete fenced across service restarts', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const dest = paths.project(to.id).notebook(notebook.id);
		interruptCopy(bucket, dest.meta);
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const del = bucket.delete.bind(bucket);
		let dispatched: string | string[] | undefined;
		const deletingFile = movedBinaryFile(to.id, notebook.id);
		vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
			if ([keys].flat().some(deletingFile)) {
				dispatched = keys;
				throw new Error('delete acknowledgement lost');
			}
			return del(keys);
		});
		const cancellation = { source: from.id, notebookId: notebook.id };
		await expect(services.moves.cancel(cancellation, allowCancel)).rejects.toThrow(
			'delete acknowledgement lost',
		);
		await expireMoveLease(bucket, notebook.id);
		const restarted = createServices(bucket);
		await expect(restarted.moves.cancel(cancellation, allowCancel)).rejects.toThrow(
			'cleanup is in flight',
		);
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({
			phase: 'cancelling',
			cleanup: 'destination',
		});
		expect(dispatched).toBeDefined();
		await del(dispatched!);
	});

	it('retries a cancellation whose cleanup claim committed but lost its acknowledgement', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const dest = paths.project(to.id).notebook(notebook.id);
		interruptCopy(bucket, dest.meta);
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const put = bucket.put.bind(bucket);
		let failed = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, opts) => {
			const result = await put(key, value, opts);
			if (
				!failed &&
				key === paths.notebookMove(notebook.id) &&
				typeof value === 'string' &&
				NotebookMoveSchema.parse(JSON.parse(value)).cleanup === 'destination'
			) {
				failed = true;
				throw new Error('claim acknowledgement lost');
			}
			return result;
		});
		const cancel = () =>
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		await expect(cancel()).rejects.toThrow('claim acknowledgement lost');
		const staged = await bucket.list({ prefix: `${dest.base}/workspace-generations/` });
		expect(
			staged.objects.map((object) => object.key).some(movedBinaryFile(to.id, notebook.id)),
		).toBe(true);
		await cancel();
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
	});

	it('stops a stale executor from publishing after its lease was taken over and cancelled', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		const paused = pauseCopy(services);
		const stale = services.moves.move(input);
		await paused.entered;
		await expireMoveLease(bucket, notebook.id);
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		paused.resume();
		await expect(stale).rejects.toThrow('ownership changed');
		expect((await services.catalog.getCurrentSnapshot()).projects).toEqual(before.projects);
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		await expect(services.notebooks.getNotebook(to.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});

	it('refuses to cancel once the catalog shows the publication, even with a lost response', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const put = bucket.put.bind(bucket);
		let publishing = false;
		let failed = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			const result = await put(key, bytes, options);
			if (typeof bytes === 'string' && bytes.includes('"operation":"notebook.move"'))
				publishing = true;
			if (publishing && !failed && key === paths.catalog) {
				failed = true;
				throw new Error('lost response');
			}
			return result;
		});
		await expect(services.moves.move(input)).rejects.toThrow('lost response');
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({ phase: 'copying' });
		await expect(
			services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel),
		).rejects.toThrow('published');
		await services.moves.move(input);
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
	});

	it('keeps destination app pool members admitted before a cleanup retry', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const reclaimSnapshot = vi
			.fn(async () => {})
			.mockRejectedValueOnce(new Error('cleanup unavailable'));
		await services.notebooks.setFsSnapshot(from.id, notebook.id, {
			snapshot_id: 'snapshot-1',
			captured_at: new Date().toISOString(),
		});
		await expect(services.moves.move({ ...input, reclaimSnapshot })).rejects.toThrow(
			'cleanup unavailable',
		);
		const key = paths.appPool(to.id, notebook.id);
		const pool = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		expect(pool).not.toHaveProperty('deleted_at');
		const member = {
			session_id: SessionId.create(),
			sandbox_id: SandboxId.create(),
			user_id: ACTOR,
			state: 'ready',
			created_at: Date.now(),
			operation_token: 'token',
			operation_expires_at: Date.now() + 60_000,
		};
		await bucket.put(key, JSON.stringify({ ...pool, members: [member] }));
		await services.moves.move({ ...input, reclaimSnapshot });
		expect(await (await bucket.get(key))!.json()).toMatchObject({ members: [member] });
	});

	it('rejects a deleted notebook, a missing destination, and a notebook without a source record', async () => {
		const { bucket, services, from, notebook, input } = await setup();
		await expect(
			services.moves.move({ ...input, destination: ProjectId.create() }),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await bucket.delete([paths.project(from.id).notebook(notebook.id).source]);
		await expect(services.moves.move(input)).rejects.toThrow('Notebook source not found');
		const second = await services.notebooks.createNotebook(
			from.id,
			{ title: 'Second', description: '', code: 'print(2)' },
			ACTOR,
		);
		await services.notebooks.deleteNotebookWithMutation(from.id, second.id, ACTOR);
		await expect(
			services.moves.move({ ...input, notebookId: second.id, expectedVersion: undefined }),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(await moveRecord(bucket, second.id)).toBeNull();
	});

	it('cannot publish into a destination deleted mid-copy, and cancel restores the source', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		const copy = services.notebooks.thumbnails.copyForMove.bind(services.notebooks.thumbnails);
		vi.spyOn(services.notebooks.thumbnails, 'copyForMove').mockImplementationOnce(
			async (...args) => {
				await services.projects.deleteProject(to.id, ACTOR);
				return copy(...args);
			},
		);
		await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({ phase: 'copying', lease: null });
		await expect(services.moves.move(input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect(await services.notebooks.getNotebookContent(from.id, notebook.id)).toBe('print(1)');
		const after = await services.catalog.getCurrentSnapshot();
		expect(after.projects.find((p) => p.id === from.id)).toEqual(
			before.projects.find((p) => p.id === from.id),
		);
	});

	it('lets a different actor resume with the original precondition only', async () => {
		const { bucket, services, to, notebook, input } = await setup();
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
		const other = { ...input, actor: 'someone-else' as typeof ACTOR };
		await expect(services.moves.move({ ...other, expectedVersion: 'stale' })).rejects.toMatchObject(
			{ code: 'PRECONDITION_FAILED' },
		);
		await expect(services.moves.move(other)).resolves.toMatchObject({ project_id: to.id });
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({
			phase: 'complete',
			actor: ACTOR,
		});
	});

	it('does not release a move whose lease was taken over during preflight', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const ready = services.sessions.assertReadyForMove.bind(services.sessions);
		vi.spyOn(services.sessions, 'assertReadyForMove').mockImplementationOnce(async (...args) => {
			entered.resolve();
			await resume.promise;
			return ready(...args);
		});
		const paused = services.moves.move(input);
		await entered.promise;
		await expireMoveLease(bucket, notebook.id);
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		resume.resolve();
		// The stale executor notices the source is gone or that its save lost ownership.
		await expect(paused).rejects.toMatchObject({ code: 'CONFLICT' });
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({ phase: 'complete' });
		expect(await services.notebooks.getNotebookContent(to.id, notebook.id)).toBe('print(1)');
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});

	it('keeps app links when the source project is deleted after move publication', async () => {
		const { services, from, to, notebook, input } = await setup();
		await services.deepLinks.register(
			'analysis',
			{ kind: 'app', project_id: from.id, notebook_id: notebook.id },
			ACTOR,
		);
		const transfer = services.deepLinks.moveNotebook.bind(services.deepLinks);
		vi.spyOn(services.deepLinks, 'moveNotebook').mockImplementationOnce(async (...args) => {
			await services.projects.deleteProject(from.id, ACTOR);
			await transfer(...args);
		});
		await services.moves.move(input);
		await expect(services.deepLinks.resolve('analysis')).resolves.toMatchObject({
			target: { project_id: to.id, notebook_id: notebook.id },
		});
	});

	it('does not acknowledge an app link left behind during move cleanup', async () => {
		const { services, from, to, notebook, input } = await setup();
		const transfer = services.deepLinks.moveNotebook.bind(services.deepLinks);
		let registered = false;
		vi.spyOn(services.deepLinks, 'moveNotebook').mockImplementationOnce(async (...args) => {
			await transfer(...args);
			try {
				await services.deepLinks.register(
					'late',
					{ kind: 'app', project_id: from.id, notebook_id: notebook.id },
					ACTOR,
				);
				registered = true;
			} catch (error) {
				expect(error).toMatchObject({ status: expect.toBeOneOf([404, 409]) });
			}
		});
		await services.moves.move(input);
		if (registered) {
			await expect(services.deepLinks.resolve('late')).resolves.toMatchObject({
				target: { project_id: to.id, notebook_id: notebook.id },
			});
		}
	});

	it('retains a custom thumbnail when a replacement races a cancelled move', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const thumbnails = services.notebooks.thumbnails;
		await thumbnails.setCustom(from.id, notebook.id, thumbnailPng());
		const head = paths.project(from.id).notebook(notebook.id).thumbnail;
		const put = bucket.put.bind(bucket);
		const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
			const result = await put(key, ...args);
			if (key === head) {
				spy.mockRestore();
				interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
				await expect(services.moves.move(input)).rejects.toThrow('copy interrupted');
			}
			return result;
		});
		await thumbnails.setCustom(from.id, notebook.id, thumbnailPng()).catch((error: unknown) => {
			expect(error).toMatchObject({ code: 'MOVE_IN_PROGRESS' });
		});
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect(await thumbnails.image(from.id, notebook.id)).not.toBeNull();
	});

	it('finishes cleanup idempotently after a failure following publication', async () => {
		const { services, from, to, notebook, input } = await setup();
		await services.deepLinks.register(
			'analysis',
			{ kind: 'app', project_id: from.id, notebook_id: notebook.id },
			ACTOR,
		);
		vi.spyOn(services.deepLinks, 'moveNotebook').mockRejectedValueOnce(new Error('link outage'));
		await expect(services.moves.move(input)).rejects.toThrow('link outage');
		expect((await services.deepLinks.resolve('analysis')).target.project_id).toBe(from.id);
		await services.moves.move(input);
		expect((await services.deepLinks.resolve('analysis')).target.project_id).toBe(to.id);
		const today = new Date().toISOString().slice(0, 10);
		const events = (await services.events.getEvents(today)).filter(
			(event) => event.event === 'notebook.move.received',
		);
		expect(events).toHaveLength(1);
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});

	it('refuses cancellation from a non-source project and repairs an orphaned fence', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		await expect(
			services.moves.cancel({ source: to.id, notebookId: notebook.id }, allowCancel),
		).rejects.toMatchObject({ code: 'NOT_FOUND' });
		const key = paths.project(from.id).notebook(notebook.id).meta;
		const meta = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...meta, move_id: 'lost-move' }));
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'MOVE_IN_PROGRESS',
		});
		await expect(services.moves.move(input)).rejects.toThrow('lost move');
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect((await services.notebooks.getNotebook(from.id, notebook.id)).meta).not.toHaveProperty(
			'move_id',
		);
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
	});

	it('moves two notebooks of the same project concurrently', async () => {
		const { services, from, to, notebook, input } = await setup();
		const second = await services.notebooks.createNotebook(
			from.id,
			{ title: 'Second', description: '', code: 'print(2)' },
			ACTOR,
		);
		await Promise.all([
			services.moves.move(input),
			services.moves.move({ ...input, notebookId: second.id, expectedVersion: second.updated_at }),
		]);
		expect((await services.notebooks.listNotebooks(to.id)).map((entry) => entry.id).sort()).toEqual(
			[notebook.id, second.id].sort(),
		);
		expect(await services.notebooks.listNotebooks(from.id)).toEqual([]);
		const snapshot = await services.catalog.getCurrentSnapshot();
		expect(snapshot.projects.find((p) => p.id === from.id)?.notebook_count).toBe(0);
		expect(snapshot.projects.find((p) => p.id === to.id)?.notebook_count).toBe(2);
	});

	it('leaves deep links and thumbnails on the source after a cancelled move', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		await services.deepLinks.register(
			'analysis',
			{ kind: 'app', project_id: from.id, notebook_id: notebook.id },
			ACTOR,
		);
		const thumbnail = await services.notebooks.thumbnails.setCustom(
			from.id,
			notebook.id,
			thumbnailPng(),
		);
		const current = await services.notebooks.getNotebook(from.id, notebook.id);
		interruptCopy(bucket, movedBinaryFile(to.id, notebook.id));
		await expect(
			services.moves.move({ ...input, expectedVersion: current.meta.updated_at }),
		).rejects.toThrow('copy interrupted');
		await services.moves.cancel({ source: from.id, notebookId: notebook.id }, allowCancel);
		expect((await services.deepLinks.resolve('analysis')).target.project_id).toBe(from.id);
		expect(await services.notebooks.thumbnails.metadata(from.id, notebook.id)).toEqual(thumbnail);
		expect(
			(await bucket.list({ prefix: `${paths.project(to.id).notebook(notebook.id).base}/` }))
				.objects,
		).toEqual([]);
		expect(await bucket.get(paths.appPool(from.id, notebook.id))).not.toBeNull();
		expect(
			await (await bucket.get(paths.appPool(from.id, notebook.id)))!
				.json()
				.then(z.object({ deleted_at: z.number().optional() }).parse),
		).not.toHaveProperty('deleted_at');
	});

	it('stops copying when another executor holds the lease, then resumes once it is free', async () => {
		const { bucket, services, from, to, notebook, input } = await setup();
		const before = await services.catalog.getCurrentSnapshot();
		const paused = pauseCopy(services);
		const stale = services.moves.move(input);
		await paused.entered;
		const record = (await moveRecord(bucket, notebook.id))!;
		const key = paths.notebookMove(notebook.id);
		await bucket.put(
			key,
			JSON.stringify({
				...record,
				lease: { executor: 'other', expires_at: Date.now() + 60_000 },
			}),
		);
		paused.resume();
		await expect(stale).rejects.toThrow('ownership changed');
		expect(await unstampedProjects(services)).toEqual(before.projects);
		expect(await moveRecord(bucket, notebook.id)).toMatchObject({
			lease: { executor: 'other' },
		});
		await bucket.put(key, JSON.stringify({ ...record, lease: null }));
		await expect(services.moves.move(input)).resolves.toMatchObject({ project_id: to.id });
		await expect(services.notebooks.getNotebook(from.id, notebook.id)).rejects.toMatchObject({
			code: 'NOT_FOUND',
		});
	});
});
