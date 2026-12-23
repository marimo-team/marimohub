import { loseNextPutResponse } from '../../testing/loseNextPutResponse';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
	ValidationError,
} from '../../errors';
import { JobId } from '../../ids';
import type { NotebookId, ProjectId } from '../../ids';
import { paths } from '../../paths';
import { ACTOR, setupTestEnv } from '../../testing';
import type { ProjectJobCursor } from './JobsService';
import { indexedJobs, jobIndexEntry, nextScheduledAt } from './JobsService';

describe('JobsService', () => {
	const canRead = async () => true;
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let pid: ProjectId;
	let nid: NotebookId;

	beforeEach(async () => {
		env = await setupTestEnv();
		const project = await env.projects.createProject({ name: 'p', description: '' }, ACTOR);
		pid = project.id;
		const notebook = await env.notebooks.createNotebook(
			pid,
			{ title: 'nb', description: '', code: 'import marimo' },
			ACTOR,
		);
		nid = notebook.id;
	});

	it('bounds catalog traversal across empty notebooks, filtered jobs and partial notebooks', async () => {
		for (let i = 0; i < 7; i++) {
			await env.notebooks.createNotebook(pid, { title: 'empty', description: '', code: '' }, ACTOR);
		}
		const last = await env.notebooks.createNotebook(
			pid,
			{ title: 'last', description: '', code: '' },
			ACTOR,
		);
		const jobs = [];
		for (let i = 0; i < 3; i++)
			jobs.push(await env.jobs.createJob(pid, last.id, { name: 'same' }, ACTOR));
		const check = vi.fn(canRead);
		const filtered = await env.jobs.scanProjectJobsPage(pid, 3, {
			onlyNotebook: last.id,
			canRead: check,
		});
		expect(filtered.items.map((item) => item.entry.id)).toEqual(jobs.map((job) => job.id));
		expect(filtered.next).toBeNull();
		expect(check.mock.calls).toEqual([[last.id]]);

		let cursor: ProjectJobCursor | undefined;
		const pages = [];
		do {
			const page = await env.jobs.scanProjectJobsPage(pid, 3, {
				position: cursor,
				canRead,
			});
			pages.push(page.items.map((item) => item.entry.id));
			cursor = page.next ?? undefined;
		} while (cursor);
		expect(pages).toEqual([[], [], [jobs[0].id], [jobs[1].id, jobs[2].id]]);
	});

	it('charges a denied notebook once, regardless of job count, and resumes at the next notebook', async () => {
		for (let i = 0; i < 4; i++) await env.jobs.createJob(pid, nid, { name: 'denied' }, ACTOR);
		const other = await env.notebooks.createNotebook(
			pid,
			{ title: 'visible', description: '', code: '' },
			ACTOR,
		);
		const job = await env.jobs.createJob(pid, other.id, { name: 'visible' }, ACTOR);
		const check = vi.fn(async (id: NotebookId) => id !== nid);
		const denied = await env.jobs.scanProjectJobsPage(pid, 1, { canRead: check });
		expect(denied.items).toEqual([]);
		expect(denied.next).toMatchObject({ notebookIndex: 1, jobIndex: 0 });
		expect(check).toHaveBeenCalledOnce();
		const page = await env.jobs.scanProjectJobsPage(pid, 1, {
			canRead: check,
			position: denied.next!,
		});
		expect(page.items.map((item) => item.entry.id)).toEqual([job.id]);
		expect(page.next).toBeNull();
	});

	it('rejects changed and deleting heads after a catalog scan', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'first' }, ACTOR);
		const scan = async () => (await env.jobs.scanProjectJobsPage(pid, 1, { canRead })).items[0];
		const original = await scan();
		await env.jobs.updateJob(pid, nid, job.id, { name: 'updated' }, ACTOR);
		expect(await env.jobs.getIndexedJob(original)).toBeUndefined();
		const updated = await scan();
		expect((await env.jobs.getIndexedJob(updated))?.name).toBe('updated');
		await env.jobs.beginDelete(pid, nid, job.id, ACTOR);
		expect(await env.jobs.getIndexedJob(updated)).toBeUndefined();
	});

	it('isolates malformed and misplaced heads but propagates storage failures', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'example' }, ACTOR);
		const [candidate] = (await env.jobs.scanProjectJobsPage(pid, 1, { canRead })).items;
		const key = paths.project(pid).notebook(nid).job(job.id).head;
		await env.bucket.put(key, JSON.stringify({ ...job, id: JobId.create() }));
		expect(await env.jobs.getIndexedJob(candidate)).toBeUndefined();
		await env.bucket.put(key, 'invalid');
		expect(await env.jobs.getIndexedJob(candidate)).toBeUndefined();
		vi.spyOn(env.bucket, 'get').mockRejectedValue(new Error('storage unavailable'));
		await expect(env.jobs.getIndexedJob(candidate)).rejects.toThrow('storage unavailable');
		await expect(env.jobs.listJobsPage(pid, nid, 1)).rejects.toThrow('storage unavailable');
	});

	it('blocks moves while deferred job deletion still retains a head', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'deleting' }, ACTOR);
		const destination = await env.projects.createProject(
			{ name: 'destination', description: '' },
			ACTOR,
		);
		await env.jobs.beginDelete(pid, nid, job.id, ACTOR);
		expect(await env.jobs.listJobs(pid, nid)).toEqual([]);
		expect(await env.bucket.head(paths.project(pid).notebook(nid).job(job.id).head)).not.toBeNull();
		await expect(env.jobs.assertReadyForMove(pid, nid)).rejects.toThrow('job deletion');
		await expect(env.jobs.copyForMove(pid, destination.id, nid)).rejects.toThrow('job deletion');
		expect(
			await env.bucket.head(paths.project(destination.id).notebook(nid).job(job.id).head),
		).toBeNull();
		await env.jobs.finishDelete(pid, nid, job.id);
		await expect(env.jobs.assertReadyForMove(pid, nid)).resolves.toBeUndefined();
		await env.jobs.copyForMove(pid, destination.id, nid);
		expect(await env.jobs.listJobs(destination.id, nid)).toEqual([]);
	});

	it('does not republish a job deleted after its head was read', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'deleted' }, ACTOR);
		await env.jobs.beginDelete(pid, nid, job.id, ACTOR);
		await env.jobs.finishDelete(pid, nid, job.id);
		await env.jobs.republishIndex(job);
		expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toEqual([]);
	});

	it('creates a definition, indexes it in the snapshot, and lists it', async () => {
		const job = await env.jobs.createJob(
			pid,
			nid,
			{ name: 'nightly', schedule: { cron: '0 6 * * *', timezone: 'Europe/Berlin' } },
			ACTOR,
		);
		expect(job).toMatchObject({
			name: 'nightly',
			enabled: true,
			concurrency_policy: 'forbid',
			created_by: ACTOR,
			project_id: pid,
			notebook_id: nid,
		});
		expect(await env.bucket.head(paths.project(pid).notebook(nid).job(job.id).head)).not.toBeNull();

		const snapshot = await env.catalog.getCurrentSnapshot();
		expect([...indexedJobs(snapshot)]).toEqual([
			{
				projectId: pid,
				notebookId: nid,
				entry: {
					id: job.id,
					enabled: true,
					schedule: { cron: '0 6 * * *', timezone: 'Europe/Berlin' },
					updated_at: job.updated_at,
				},
			},
		]);
		expect(await env.jobs.listJobs(pid, nid)).toEqual([job]);
		expect(await env.jobs.getJob(pid, nid, job.id)).toEqual(job);
	});

	it('validates the cron expression, time zone, and timeout ceiling', async () => {
		await expect(
			env.jobs.createJob(
				pid,
				nid,
				{ name: 'x', schedule: { cron: 'bogus', timezone: 'UTC' } },
				ACTOR,
			),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			env.jobs.createJob(
				pid,
				nid,
				{ name: 'x', schedule: { cron: '* * * * *', timezone: 'Nowhere/Land' } },
				ACTOR,
			),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			env.jobs.createJob(pid, nid, { name: 'x', timeout_seconds: 7200 }, ACTOR, {
				maxTimeoutSeconds: 3600,
			}),
		).rejects.toThrow('MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS');
		expect(await env.jobs.listJobs(pid, nid)).toEqual([]);
	});

	it('enforces the per-notebook definition cap', async () => {
		await env.jobs.createJob(pid, nid, { name: 'one' }, ACTOR, { maxPerNotebook: 1 });
		await expect(
			env.jobs.createJob(pid, nid, { name: 'two' }, ACTOR, { maxPerNotebook: 1 }),
		).rejects.toBeInstanceOf(ResourceExhaustedError);
	});

	it('enforces the per-notebook cap across concurrent creates', async () => {
		const results = await Promise.allSettled([
			env.jobs.createJob(pid, nid, { name: 'one' }, ACTOR, { maxPerNotebook: 1 }),
			env.jobs.createJob(pid, nid, { name: 'two' }, ACTOR, { maxPerNotebook: 1 }),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
		expect(await env.jobs.listJobs(pid, nid)).toHaveLength(1);
		expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toHaveLength(1);
	});

	it('paginates definitions with a keyset cursor', async () => {
		const created = [];
		for (let index = 0; index < 3; index++) {
			created.push(await env.jobs.createJob(pid, nid, { name: `job ${index}` }, ACTOR));
		}
		const ordered = [...created].sort(
			(a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
		);
		const first = await env.jobs.listJobsPage(pid, nid, 2);
		expect(first.items.map((job) => job.id)).toEqual(ordered.slice(0, 2).map((job) => job.id));
		expect(first.next).not.toBeNull();
		const second = await env.jobs.listJobsPage(pid, nid, 2, first.next!);
		expect(second.items.map((job) => job.id)).toEqual([ordered[2].id]);
		expect(second.next).toBeNull();
	});

	it('updates through CAS, clears optional fields with null, and re-indexes', async () => {
		const job = await env.jobs.createJob(
			pid,
			nid,
			{ name: 'nightly', schedule: { cron: '0 6 * * *', timezone: 'UTC' }, timeout_seconds: 600 },
			ACTOR,
		);
		const updated = await env.jobs.updateJob(
			pid,
			nid,
			job.id,
			{
				enabled: false,
				schedule: null,
				timeout_seconds: null,
				retry: { max_retries: 2, backoff_seconds: 30 },
			},
			ACTOR,
			job.updated_at,
		);
		expect(updated.enabled).toBe(false);
		expect(updated.schedule).toBeUndefined();
		expect(updated.timeout_seconds).toBeUndefined();
		expect(updated.retry).toEqual({ max_retries: 2, backoff_seconds: 30 });
		expect(updated.updated_at > job.updated_at).toBe(true);

		const entry = [...indexedJobs(await env.catalog.getCurrentSnapshot())][0].entry;
		expect(entry).toEqual({ id: job.id, enabled: false, updated_at: updated.updated_at });
	});

	it('does not let a delayed older update overwrite the snapshot index', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
		const updateNotebookEntry = env.catalog.updateNotebookEntry.bind(env.catalog);
		let releaseFirst!: () => void;
		const firstBlocked = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let reachedFirst!: () => void;
		const firstReached = new Promise<void>((resolve) => {
			reachedFirst = resolve;
		});
		let updateCalls = 0;
		vi.spyOn(env.catalog, 'updateNotebookEntry').mockImplementation(async (...args) => {
			if (args[0] === 'job.update' && ++updateCalls === 1) {
				reachedFirst();
				await firstBlocked;
			}
			return updateNotebookEntry(...args);
		});

		const older = env.jobs.updateJob(pid, nid, job.id, { enabled: false }, ACTOR);
		await firstReached;
		const newer = await env.jobs.updateJob(pid, nid, job.id, { enabled: true }, ACTOR);
		releaseFirst();
		await older;

		const entry = [...indexedJobs(await env.catalog.getCurrentSnapshot())][0].entry;
		expect(entry).toMatchObject({ enabled: true, updated_at: newer.updated_at });
	});

	it('rejects a stale If-Match version', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
		await expect(
			env.jobs.updateJob(pid, nid, job.id, { name: 'renamed' }, ACTOR, '2000-01-01T00:00:00.000Z'),
		).rejects.toBeInstanceOf(PreconditionFailedError);
	});

	it('deletes the whole job subtree and drops the index entry', async () => {
		const job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
		const jobPaths = paths.project(pid).notebook(nid).job(job.id);
		await env.bucket.put(jobPaths.occurrence('20260902T0600Z'), '{}');
		await env.jobs.beginDelete(pid, nid, job.id, ACTOR, job.updated_at);
		expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toEqual([]);
		expect(await env.jobs.isDeleting(job)).toBe(true);
		await env.jobs.finishDelete(pid, nid, job.id);
		expect(await env.jobs.isDeleting(job)).toBe(false);
		expect(await env.bucket.head(jobPaths.head)).toBeNull();
		expect(await env.bucket.head(jobPaths.occurrence('20260902T0600Z'))).toBeNull();
		expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toEqual([]);
		await expect(env.jobs.getJob(pid, nid, job.id)).rejects.toThrow('not found');
	});

	it('omits jobs of soft-deleted notebooks from the index view', async () => {
		await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
		await env.notebooks.deleteNotebook(pid, nid, ACTOR);
		expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toEqual([]);
	});

	describe('unhappy paths', () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it('keeps the job cap in sync with listed jobs after a lost create acknowledgement', async () => {
			const lost = loseNextPutResponse(env.bucket, paths.catalog);
			const limits = { maxPerNotebook: 1 };
			await env.jobs
				.createJob(pid, nid, { name: 'nightly' }, ACTOR, limits)
				.catch((error: unknown) => {
					expect(error).toBe(lost);
				});
			if ((await env.jobs.listJobs(pid, nid)).length === 0) {
				await env.jobs.createJob(pid, nid, { name: 'replacement' }, ACTOR, limits);
			}
			expect(await env.jobs.listJobs(pid, nid)).toHaveLength(1);
		});

		it('keeps the schedule index consistent after a lost update acknowledgement', async () => {
			const job = await env.jobs.createJob(
				pid,
				nid,
				{ name: 'nightly', schedule: { cron: '0 6 * * *', timezone: 'UTC' } },
				ACTOR,
			);
			const lost = loseNextPutResponse(env.bucket, paths.catalog);
			await env.jobs
				.updateJob(pid, nid, job.id, { enabled: false }, ACTOR)
				.catch((error: unknown) => {
					expect(error).toBe(lost);
				});

			const head = await env.jobs.getJob(pid, nid, job.id);
			const snapshot = await env.catalog.getCurrentSnapshot();
			expect([...indexedJobs(snapshot)].map(({ entry }) => entry)).toEqual([jobIndexEntry(head)]);
		});

		it('allows a notebook move after losing the acknowledgement of a job head deletion', async () => {
			const job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
			await env.jobs.beginDelete(pid, nid, job.id, ACTOR);
			const head = paths.project(pid).notebook(nid).job(job.id).head;
			const remove = env.bucket.delete.bind(env.bucket);
			vi.spyOn(env.bucket, 'delete').mockImplementation(async (keys) => {
				await remove(keys);
				if (keys === head) throw new Error('delete response lost');
			});
			await env.jobs.finishDelete(pid, nid, job.id).catch((error: unknown) => {
				expect(error).toHaveProperty('message', 'delete response lost');
			});

			await expect(env.jobs.getJob(pid, nid, job.id)).rejects.toBeInstanceOf(NotFoundError);
			await expect(env.jobs.assertReadyForMove(pid, nid)).resolves.toBeUndefined();
		});

		it('skips a corrupt definition when listing and logs it', async () => {
			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const good = await env.jobs.createJob(pid, nid, { name: 'good' }, ACTOR);
			const corruptA = JobId.create();
			const corruptB = JobId.create();
			const notebook = paths.project(pid).notebook(nid);
			await env.bucket.put(notebook.job(corruptA).head, '{not json');
			await env.bucket.put(notebook.job(corruptB).head, JSON.stringify({ id: 'nope' }));
			await env.bucket.put(notebook.jobIndex('2026-09-02T00:00:00.000Z', corruptA), '');
			await env.bucket.put(notebook.jobIndex('2026-09-02T00:00:01.000Z', corruptB), '');
			expect((await env.jobs.listJobs(pid, nid)).map((j) => j.id)).toEqual([good.id]);
			expect(errorSpy).toHaveBeenCalledTimes(2);
			expect(errorSpy.mock.calls[0][0]).toContain('stored_object_skipped');
		});

		it('throws NotFoundError for an unknown job on get, update, and delete', async () => {
			const missing = JobId.create();
			await expect(env.jobs.getJob(pid, nid, missing)).rejects.toBeInstanceOf(NotFoundError);
			await expect(
				env.jobs.updateJob(pid, nid, missing, { name: 'x' }, ACTOR),
			).rejects.toBeInstanceOf(NotFoundError);
			await expect(env.jobs.beginDelete(pid, nid, missing, ACTOR)).rejects.toBeInstanceOf(
				NotFoundError,
			);
		});

		it('does not cap definitions when no limit is configured', async () => {
			for (let i = 0; i < 6; i++) await env.jobs.createJob(pid, nid, { name: `job ${i}` }, ACTOR);
			expect(await env.jobs.listJobs(pid, nid)).toHaveLength(6);
		});

		it('rejects an empty or over-long name at the schema boundary', async () => {
			await expect(env.jobs.createJob(pid, nid, { name: '' }, ACTOR)).rejects.toThrow();
			await expect(
				env.jobs.createJob(pid, nid, { name: 'x'.repeat(121) }, ACTOR),
			).rejects.toThrow();
			expect(await env.jobs.listJobs(pid, nid)).toEqual([]);
		});

		it('validates a new schedule and the timeout ceiling on update', async () => {
			const job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
			await expect(
				env.jobs.updateJob(
					pid,
					nid,
					job.id,
					{ schedule: { cron: '* * *', timezone: 'UTC' } },
					ACTOR,
				),
			).rejects.toBeInstanceOf(ValidationError);
			await expect(
				env.jobs.updateJob(pid, nid, job.id, { timeout_seconds: 9999 }, ACTOR, undefined, {
					maxTimeoutSeconds: 600,
				}),
			).rejects.toBeInstanceOf(ValidationError);
			expect(await env.jobs.getJob(pid, nid, job.id)).toEqual(job);
		});

		it('indexes both of two concurrent creates despite the catalog CAS race', async () => {
			const [a, b] = await Promise.all([
				env.jobs.createJob(pid, nid, { name: 'a' }, ACTOR),
				env.jobs.createJob(pid, nid, { name: 'b' }, ACTOR),
			]);
			const ids = [...indexedJobs(await env.catalog.getCurrentSnapshot())].map(
				(entry) => entry.entry.id,
			);
			expect(ids.sort()).toEqual([a.id, b.id].sort());
		});

		it('removes the definition when the index write fails', async () => {
			vi.spyOn(env.catalog, 'updateNotebookEntry').mockRejectedValueOnce(new Error('catalog down'));
			await expect(env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR)).rejects.toThrow(
				'catalog down',
			);
			expect(await env.jobs.listJobs(pid, nid)).toEqual([]);
			expect([...indexedJobs(await env.catalog.getCurrentSnapshot())]).toEqual([]);
		});

		it('removes the definition when the immutable pagination index write fails', async () => {
			const put = env.bucket.put.bind(env.bucket);
			vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...args) => {
				if (key.includes('/job-index/')) throw new Error('index down');
				return put(key, ...args);
			});

			await expect(env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR)).rejects.toThrow(
				'index down',
			);
			expect(await env.jobs.listJobs(pid, nid)).toEqual([]);
			expect(
				(
					await env.bucket.list({
						prefix: paths.project(pid).notebook(nid).jobsPrefix,
					})
				).objects,
			).toEqual([]);
		});

		it('restores the definition when catalog synchronization rejects an update', async () => {
			const job = await env.jobs.createJob(pid, nid, { name: 'nightly', enabled: true }, ACTOR);
			vi.spyOn(env.catalog, 'updateNotebookEntry').mockRejectedValueOnce(new Error('catalog down'));

			await expect(
				env.jobs.updateJob(pid, nid, job.id, { name: 'changed', enabled: false }, ACTOR),
			).rejects.toThrow('catalog down');

			expect(await env.jobs.getJob(pid, nid, job.id)).toEqual(job);
			expect([...indexedJobs(await env.catalog.getCurrentSnapshot())][0].entry).toMatchObject({
				id: job.id,
				enabled: true,
				updated_at: job.updated_at,
			});
		});
	});
	it('index entries clear a stale schedule when spread over an older entry', async () => {
		const job = await env.jobs.createJob(
			pid,
			nid,
			{ name: 'nightly', schedule: { cron: '0 6 * * *', timezone: 'UTC' } },
			ACTOR,
		);
		const unscheduled = await env.jobs.updateJob(pid, nid, job.id, { schedule: null }, ACTOR);
		const entry = jobIndexEntry(unscheduled);
		expect(Object.hasOwn(entry, 'schedule')).toBe(true);
		expect({ ...jobIndexEntry(job), ...entry }.schedule).toBeUndefined();
	});
});

it('evaluates only enabled schedules with a future occurrence in the configured timezone', () => {
	const now = Date.parse('2026-01-02T14:00:00Z');
	const schedule = { cron: '0 9 * * *', timezone: 'America/New_York' };
	expect(nextScheduledAt({ enabled: true, schedule }, now)).toBe('2026-01-03T14:00:00.000Z');
	expect(nextScheduledAt({ enabled: false, schedule }, now)).toBeUndefined();
	expect(nextScheduledAt({ enabled: true }, now)).toBeUndefined();
	expect(
		nextScheduledAt({ enabled: true, schedule: { ...schedule, timezone: 'Invalid/Zone' } }, now),
	).toBeUndefined();
	for (const cron of ['invalid', '0 0 31 2 *']) {
		expect(
			nextScheduledAt({ enabled: true, schedule: { ...schedule, cron } }, now),
		).toBeUndefined();
	}
});
