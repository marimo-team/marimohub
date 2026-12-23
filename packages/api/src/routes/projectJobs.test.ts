import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createServices, NotebookId, paths, SnapshotId, UnavailableError } from '@marimo-hub/core';
import type { ProjectId } from '@marimo-hub/core';
import { ACTOR, localResourceSecurity, makeSubjectContext, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

describe('project job definitions', () => {
	let bucket: MemoryBucket;
	let services: ReturnType<typeof createServices>;
	let pid: ProjectId;
	let nid: NotebookId;
	let request: ReturnType<typeof createTestApi>['request'];
	const base = () => `/projects/${pid}/jobs`;
	const list = async (query = '') =>
		expectOk(await request('GET', base() + query), 'projects.jobs.list');
	const notebook = async () =>
		services.notebooks.createNotebook(pid, { title: 'Analysis', description: '', code: '' }, ACTOR);
	const restrictedRequest = () =>
		createTestApi({
			bucket,
			deps: {
				resourceSecurity: localResourceSecurity(
					['UNCLASSIFIED', 'SECRET'],
					makeSubjectContext({ compartments: [] }),
				),
			},
		}).request;
	const restrict = async (id: NotebookId) => {
		const meta = await services.notebooks.getNotebookMeta(pid, id);
		await bucket.put(
			paths.project(pid).notebook(id).meta,
			JSON.stringify({
				...meta,
				security_labels: { classification: 'SECRET', compartments: ['finance'] },
			}),
		);
	};

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		services = createServices(bucket);
		pid = (await services.projects.createProject({ name: 'team', description: '' }, ACTOR)).id;
		nid = (await notebook()).id;
		request = createTestApi({ bucket }).request;
	});

	it('lists same-named paused, scheduled and manual jobs without history and matches notebook reads', async () => {
		const other = await notebook();
		const schedule = { cron: '0 9 * * *', timezone: 'America/New_York' };
		const name = 'Refresh';
		const manual = await services.jobs.createJob(pid, nid, { name }, ACTOR);
		const paused = await services.jobs.createJob(
			pid,
			nid,
			{ name, schedule, enabled: false },
			ACTOR,
		);
		const scheduled = await services.jobs.createJob(pid, other.id, { name, schedule }, ACTOR);
		const response = await request('GET', base());
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		const { items, next_cursor } = await expectOk(response, 'projects.jobs.list');
		expect(next_cursor).toBeNull();
		expect(items.map((j) => j.id)).toEqual([manual.id, paused.id, scheduled.id]);
		expect(items[0]).toMatchObject({
			notebook_title: 'Analysis',
			name,
			updated_at: manual.updated_at,
			actions: { trigger: true, manage: true },
		});
		expect(items[0].next_scheduled_at).toBeUndefined();
		expect(items[1].next_scheduled_at).toBeUndefined();
		expect(Date.parse(items[2].next_scheduled_at!)).toBeGreaterThan(Date.now());
		const url = `/projects/${pid}/notebooks/${nid}/jobs`;
		expect((await expectOk(await request('GET', url), 'jobs.list')).items).toEqual(
			items.slice(0, 2),
		);
		expect(await expectOk(await request('GET', `${url}/${manual.id}`), 'jobs.get')).toEqual(
			items[0],
		);
		expect((await list(`?notebook_id=${other.id}&q=FReS`)).items).toEqual([items[2]]);
	});

	it('pages within a notebook and resumes older filtered cursors without replaying jobs', async () => {
		await notebook();
		const target = await notebook();
		const after = await notebook();
		await services.jobs.createJob(pid, nid, { name: 'before' }, ACTOR);
		const first = await services.jobs.createJob(pid, target.id, { name: 'first' }, ACTOR);
		const second = await services.jobs.createJob(pid, target.id, { name: 'second' }, ACTOR);
		await services.jobs.createJob(pid, after.id, { name: 'after' }, ACTOR);
		const query = `?notebook_id=${target.id}&limit=1`;
		const page = await list(query);
		expect(page.items.map((job) => job.id)).toEqual([first.id]);
		const [scope, position] = JSON.parse(atob(page.next_cursor!)) as [string, string];
		const [snapshot, notebookIndex, jobIndex] = position.split('.');
		expect([notebookIndex, jobIndex]).toEqual(['2', '1']);
		const resume = (offset: string) => {
			const cursor = btoa(JSON.stringify([scope, `${snapshot}.${offset}`]));
			return `${query}&cursor=${encodeURIComponent(cursor)}`;
		};
		await services.jobs.createJob(pid, target.id, { name: 'new' }, ACTOR);
		const rest = await list(`${query}&cursor=${encodeURIComponent(page.next_cursor!)}`);
		expect(rest.items.map((job) => job.id)).toEqual([second.id]);
		expect(rest.next_cursor).toBeNull();
		expect(await list(resume('1.0'))).toEqual(page);
		expect(await list(resume('3.0'))).toEqual({ items: [], next_cursor: null });
		for (const offset of ['1.1', '2.2', '3.1', '4.0'])
			await expectError(await request('GET', base() + resume(offset)), 400);
	});

	it('keeps sparse filtered pages scoped and stops before reading a newly restricted job', async () => {
		const target = await notebook();
		await services.jobs.createJob(pid, target.id, { name: 'other' }, ACTOR);
		await services.jobs.createJob(pid, target.id, { name: 'match' }, ACTOR);
		expect(await list(`?limit=1&notebook_id=${nid}`)).toEqual({ items: [], next_cursor: null });
		const query = `?limit=1&notebook_id=${target.id}&q=match`;
		const first = await list(query);
		expect(first.items).toEqual([]);
		expect(first.next_cursor).not.toBeNull();
		const cursor = encodeURIComponent(first.next_cursor!);
		await expectError(
			await request('GET', `${base()}?notebook_id=${nid}&q=match&cursor=${cursor}`),
			400,
		);
		await restrict(target.id);
		request = restrictedRequest();
		const get = vi.spyOn(bucket, 'get');
		expect(await list(`${query}&cursor=${cursor}`)).toEqual({ items: [], next_cursor: null });
		expect(get.mock.calls.some(([key]) => key.endsWith('/job.json'))).toBe(false);
	});

	it('advances through empty, missing and unmatched entries with scoped cursors', async () => {
		const n = await notebook();
		const stale = await services.jobs.createJob(pid, n.id, { name: 'match' }, ACTOR);
		await bucket.delete(paths.project(pid).notebook(n.id).job(stale.id).head);
		await services.jobs.createJob(pid, n.id, { name: 'different' }, ACTOR);
		const found = await services.jobs.createJob(pid, n.id, { name: 'match' }, ACTOR);
		let page = await list('?q=match&limit=1');
		for (let i = 0; i < 3; i++) {
			expect(page.items).toEqual([]);
			expect(page.next_cursor).not.toBeNull();
			const cursor = encodeURIComponent(page.next_cursor!);
			await expectError(await request('GET', `${base()}?q=other&cursor=${cursor}`), 400);
			page = await list(`?q=match&limit=1&cursor=${cursor}`);
		}
		expect(page.items.map((j) => j.id)).toEqual([found.id]);
		expect(page.next_cursor).toBeNull();
		await expectError(await request('GET', `${base()}?cursor=broken`), 400);
		for (const query of ['limit=0', 'notebook_id=bad', 'unknown=bad'])
			await expectError(await request('GET', `${base()}?${query}`), 422);
	});

	it.each(['delete', 'edit'] as const)(
		'keeps the next page stable after %s on the preceding job',
		async (change) => {
			const first = await services.jobs.createJob(pid, nid, { name: 'first' }, ACTOR);
			const second = await services.jobs.createJob(pid, nid, { name: 'second' }, ACTOR);
			const page = await list('?limit=1');
			expect(page.items.map((item) => item.id)).toEqual([first.id]);
			if (change === 'delete') await services.jobs.beginDelete(pid, nid, first.id, ACTOR);
			else await services.jobs.updateJob(pid, nid, first.id, { name: 'changed' }, ACTOR);
			await services.jobs.createJob(pid, nid, { name: 'after scan' }, ACTOR);
			await services.notebooks.updateNotebook(pid, nid, { title: 'Renamed' }, ACTOR);
			const rest = await list(`?cursor=${encodeURIComponent(page.next_cursor!)}`);
			expect(rest.items.map((item) => item.id)).toEqual([second.id]);
			expect(rest.items[0].notebook_title).toBe('Renamed');
			expect(rest.next_cursor).toBeNull();
		},
	);

	it('rechecks access and deletion on continuation and avoids reading denied heads', async () => {
		const reader = uid('reader');
		await services.projects.addMember(pid, { user_id: reader }, 'viewer', ACTOR);
		await services.jobs.createJob(pid, nid, { name: 'first' }, ACTOR);
		const second = await services.jobs.createJob(pid, nid, { name: 'second' }, ACTOR);
		const third = await services.jobs.createJob(pid, nid, { name: 'third' }, ACTOR);
		request = createTestApi({
			bucket,
			userId: reader,
			deps: { policy: { defaultRole: undefined } },
		}).request;
		const page = await list('?limit=1');
		const query = `?cursor=${encodeURIComponent(page.next_cursor!)}`;
		await services.jobs.beginDelete(pid, nid, second.id, ACTOR);
		expect((await list(query)).items.map((item) => item.id)).toEqual([third.id]);
		await services.projects.removeMember(pid, reader, ACTOR);
		const read = vi.spyOn(bucket, 'get');
		await expectError(await request('GET', base() + query), 404);
		expect(read.mock.calls.some(([key]) => key.endsWith('/job.json'))).toBe(false);
	});

	it('rejects expired, malformed and out-of-range cursors without issuing an arbitrary read', async () => {
		await services.jobs.createJob(pid, nid, { name: '日本語' }, ACTOR);
		await services.jobs.createJob(pid, nid, { name: '日本語' }, ACTOR);
		const q = encodeURIComponent('日本');
		const page = await list(`?q=${q}&limit=1`);
		const [scope, position] = JSON.parse(atob(page.next_cursor!)) as [string, string];
		const snapshot = position.split('.')[0];
		const get = vi.spyOn(bucket, 'get');
		for (const invalid of [
			'../outside.0.1',
			'bad.0.1',
			`${snapshot}.0.0`,
			`${snapshot}.0.2`,
			`${snapshot}.1.0`,
			`${snapshot}.0.1.extra`,
			`${snapshot}.0.-1`,
			`${snapshot}.0.1e0`,
			`${SnapshotId.create()}.0.1`,
		]) {
			const cursor = encodeURIComponent(btoa(JSON.stringify([scope, invalid])));
			await expectError(await request('GET', `${base()}?q=${q}&cursor=${cursor}`), 400);
		}
		expect(
			get.mock.calls.some(([key]) => key.includes('outside') || key.endsWith('/job.json')),
		).toBe(false);
		expect(
			(await list(`?q=${q}&cursor=${encodeURIComponent(page.next_cursor!)}`)).items,
		).toHaveLength(1);
	});

	it('propagates notebook lookup failures before expanding candidates', async () => {
		await services.jobs.createJob(pid, nid, { name: 'job' }, ACTOR);
		const api = createTestApi({ bucket });
		const read = vi.spyOn(api.deps.services.jobs, 'getIndexedJob');
		vi.spyOn(api.deps.services.notebooks, 'getNotebookMeta').mockRejectedValueOnce(
			new UnavailableError('unavailable'),
		);
		await expectError(await api.request('GET', base()), 503);
		expect(read).not.toHaveBeenCalled();
	});

	it('fails the page on storage errors and allows a clean retry', async () => {
		const api = createTestApi({ bucket });
		await services.jobs.createJob(pid, nid, { name: 'a' }, ACTOR);
		await services.jobs.createJob(pid, nid, { name: 'b' }, ACTOR);
		vi.spyOn(api.deps.services.jobs, 'isDeleting').mockRejectedValueOnce(
			new UnavailableError('unavailable'),
		);
		await expectError(await api.request('GET', base()), 503);
		expect(
			(await expectOk(await api.request('GET', base()), 'projects.jobs.list')).items,
		).toHaveLength(2);
	});

	it('fails closed for misplaced job definitions on run and job reads', async () => {
		const job = await services.jobs.createJob(pid, nid, { name: 'expected' }, ACTOR);
		const other = await services.jobs.createJob(pid, nid, { name: 'other' }, ACTOR);
		const run = await services.jobRuns.enqueue({
			job,
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 60,
		});
		await bucket.put(paths.project(pid).notebook(nid).job(job.id).head, JSON.stringify(other));
		const jobPath = `/projects/${pid}/notebooks/${nid}/jobs/${job.id}`;
		for (const url of [jobPath, `${jobPath}/runs/${run.run_id}`, `/projects/${pid}/runs`]) {
			await expectError(await request('GET', url), 503);
		}
		expect((await list()).items.map((item) => item.id)).toEqual([other.id]);
	});

	it('bounds reads by scanned jobs and distinct notebooks even when the filter misses', async () => {
		for (let i = 0; i < 6; i++) await services.jobs.createJob(pid, nid, { name: 'other' }, ACTOR);
		const get = vi.spyOn(bucket, 'get');
		const head = vi.spyOn(bucket, 'head');
		const page = await list('?limit=3&q=absent');
		expect(page.items).toEqual([]);
		expect(page.next_cursor).not.toBeNull();
		expect(get.mock.calls.filter(([key]) => key.endsWith('/job.json'))).toHaveLength(3);
		const reads = get.mock.calls.filter(([key]) => key === paths.project(pid).notebook(nid).meta);
		expect(reads).toHaveLength(2);
		expect(reads[1][1]?.ifNoneMatch).toBeDefined();
		expect(
			head.mock.calls.filter(([key]) => key.startsWith('_system/job-deletions/')),
		).toHaveLength(3);
		expect(get.mock.calls.length + head.mock.calls.length).toBeLessThanOrEqual(14);
	});

	it('gives denied and nonexistent notebook filters identical pagination without reading hidden jobs', async () => {
		for (let i = 0; i < 3; i++) await services.jobs.createJob(pid, nid, { name: 'hidden' }, ACTOR);
		await restrict(nid);
		request = restrictedRequest();
		const get = vi.spyOn(bucket, 'get');
		const missing = await list(`?limit=1&notebook_id=${NotebookId.create()}`);
		expect(missing).toEqual({ items: [], next_cursor: null });
		expect(await list(`?limit=1&notebook_id=${nid}`)).toEqual(missing);
		expect(await list('?limit=1')).toEqual(missing);
		expect(get.mock.calls.some(([key]) => key.endsWith('/job.json'))).toBe(false);
	});

	it('does not expose denied job counts through continuation or forged offsets', async () => {
		const hidden = await notebook();
		for (let i = 0; i < 3; i++)
			await services.jobs.createJob(pid, hidden.id, { name: 'hidden' }, ACTOR);
		const last = await notebook();
		const visible = await services.jobs.createJob(pid, last.id, { name: 'visible' }, ACTOR);
		const first = await list('?limit=1');
		const partial = await list('?limit=2');
		await restrict(hidden.id);
		request = restrictedRequest();
		const [scope, position] = JSON.parse(atob(first.next_cursor!)) as [string, string];
		const page = await list(`?limit=1&cursor=${encodeURIComponent(first.next_cursor!)}`);
		expect(page.items).toEqual([]);
		expect(partial.items).toHaveLength(1);
		expect(await list(`?limit=1&cursor=${encodeURIComponent(partial.next_cursor!)}`)).toEqual(page);
		for (const offset of [2, 3, 100]) {
			const cursor = encodeURIComponent(
				btoa(JSON.stringify([scope, position.replace(/0$/, String(offset))])),
			);
			expect(await list(`?limit=1&cursor=${cursor}`)).toEqual(page);
		}
		const next = await list(`?limit=1&cursor=${encodeURIComponent(page.next_cursor!)}`);
		expect(next.items.map((item) => item.id)).toEqual([visible.id]);
	});

	it('rechecks notebook labels, moves and deletion after discovery', async () => {
		const job = await services.jobs.createJob(pid, nid, { name: 'restricted' }, ACTOR);
		const run = await services.jobRuns.enqueue({
			job,
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 60,
		});
		request = restrictedRequest();
		expect((await list()).items).toHaveLength(1);
		const meta = await services.notebooks.getNotebookMeta(pid, nid);
		const key = paths.project(pid).notebook(nid).meta;
		for (const patch of [
			{ security_labels: { classification: 'SECRET', compartments: ['finance'] } },
			{ move_id: 'moving' },
			{ status: 'deleted' },
		]) {
			await bucket.put(key, JSON.stringify({ ...meta, ...patch }));
			expect((await list()).items).toEqual([]);
			expect(
				(await expectOk(await request('GET', `/projects/${pid}/runs`), 'projects.runs.list')).items,
			).toEqual([]);
			await expectError(
				await request('GET', `/projects/${pid}/notebooks/${nid}/jobs/${job.id}/runs/${run.run_id}`),
				'move_id' in patch ? 409 : 404,
			);
		}
	});

	it('skips jobs that start moving or deleting between the scan and hydration', async () => {
		const moving = await services.jobs.createJob(pid, nid, { name: 'moving' }, ACTOR);
		const other = await notebook();
		const deleting = await services.jobs.createJob(pid, other.id, { name: 'deleting' }, ACTOR);
		const retained = await services.jobs.createJob(pid, other.id, { name: 'retained' }, ACTOR);
		const api = createTestApi({ bucket });
		const { jobs } = api.deps.services;
		const scan = jobs.scanProjectJobsPage.bind(jobs);
		vi.spyOn(jobs, 'scanProjectJobsPage').mockImplementationOnce(async (...args) => {
			const page = await scan(...args);
			const meta = await services.notebooks.getNotebookMeta(pid, moving.notebook_id);
			await bucket.put(
				paths.project(pid).notebook(nid).meta,
				JSON.stringify({ ...meta, move_id: 'in-flight' }),
			);
			await services.jobs.beginDelete(pid, other.id, deleting.id, ACTOR);
			return page;
		});
		const page = await expectOk(await api.request('GET', base()), 'projects.jobs.list');
		expect(page.items.map((item) => item.id)).toEqual([retained.id]);
	});

	it('gates the project and Jobs before reading definitions', async () => {
		const off = createTestApi({ bucket, deps: { jobs: undefined } }).request;
		const outsider = createTestApi({
			bucket,
			userId: uid('outsider'),
			deps: { policy: { defaultRole: undefined } },
		}).request;
		await expectError(await off('GET', base()), 404);
		for (const path of [base(), `/projects/${pid}/runs`]) {
			await expectError(await off('GET', `${path}?limit=0`), 404);
		}
		await expectError(await outsider('GET', base()), 404);
	});
});
