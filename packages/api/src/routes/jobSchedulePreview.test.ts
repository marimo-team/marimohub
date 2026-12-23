import { createServices, paths } from '@marimo-hub/core';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

const schedule = { cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' };

async function fixture() {
	const bucket = await createInitializedBucket();
	const services = createServices(bucket);
	const project = await services.projects.createProject({ name: 'p', description: '' }, ACTOR);
	const notebook = await services.notebooks.createNotebook(
		project.id,
		{ title: 'nb', description: '', code: 'import marimo' },
		ACTOR,
	);
	const { request } = createTestApi({ bucket });
	const base = `/projects/${project.id}/notebooks/${notebook.id}/jobs`;
	return {
		bucket,
		services,
		project,
		notebook,
		base,
		path: `${base}/preview-schedule`,
		request,
		catalogJob: async () => {
			const page = await expectOk(
				await request('GET', `/projects/${project.id}/jobs`),
				'projects.jobs.list',
			);
			expect(page.items).toHaveLength(1);
			return page.items[0];
		},
	};
}

afterEach(() => vi.restoreAllMocks());

it('previews strictly after the server clock across DST without creating a job', async () => {
	const { request, path, services, project, notebook } = await fixture();
	vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-27T08:00Z'));
	expect(await expectOk(await request('POST', path, schedule), 'jobs.previewSchedule')).toEqual({
		evaluated_at: '2026-03-27T08:00:00.000Z',
		occurrences: ['2026-03-30', '2026-03-31', '2026-04-01', '2026-04-02', '2026-04-03'].map(
			(d) => `${d}T07:00:00.000Z`,
		),
	});
	expect(await services.jobs.listJobs(project.id, notebook.id)).toEqual([]);
	expect(
		await expectOk(await request('POST', path, { ...schedule, cron: '0 0 31 2 *' })),
	).toMatchObject({ occurrences: [] });
});

it('keeps the catalog and preview in sync through a clock change and schedule edits', async () => {
	const { request, path, base, catalogJob } = await fixture();
	const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-03T15:29Z'));
	const draft = { cron: '25,40 2 * * *', timezone: 'Australia/Lord_Howe' };
	const { occurrences } = await expectOk(
		await request('POST', path, draft),
		'jobs.previewSchedule',
	);
	expect(occurrences.slice(0, 2)).toEqual(['2026-10-03T15:40:00.000Z', '2026-10-03T15:55:00.000Z']);
	const job = await expectOk(
		await request('POST', base, { name: 'report', schedule: draft }),
		'jobs.create',
		201,
	);
	expect(job.next_scheduled_at).toBe(occurrences[0]);
	expect((await catalogJob()).next_scheduled_at).toBe(occurrences[0]);

	clock.mockReturnValue(Date.parse(occurrences[0]));
	expect((await catalogJob()).next_scheduled_at).toBe(occurrences[1]);
	const url = `${base}/${job.id}`;
	for (const [patch, next] of [
		[{ enabled: false }, undefined],
		[{ enabled: true }, occurrences[1]],
		[{ schedule: { ...draft, cron: '0 0 31 2 *' } }, undefined],
		[{ schedule: null }, undefined],
	] as const) {
		const updated = await expectOk(await request('PATCH', url, patch), 'jobs.update');
		expect(updated.next_scheduled_at).toBe(next);
		expect((await catalogJob()).next_scheduled_at).toBe(next);
	}
});

it.each([
	{ cron: '0 9 * * *', timezone: '+02:00', next: '2026-01-02T07:00:00.000Z' },
	{ cron: 'Fri Jan 2 2026 08:00', timezone: 'UTC', next: '2026-01-02T08:00:00.000Z' },
	{ cron: '0 9 * * *', timezone: 'Mars/Base', next: undefined },
])(
	'preserves a saved $cron in $timezone on rename even if preview rejects it',
	async ({ next, ...saved }) => {
		const { bucket, project, notebook, services, request, path, base, catalogJob } =
			await fixture();
		const job = await services.jobs.createJob(project.id, notebook.id, { name: 'old' }, ACTOR);
		await bucket.put(
			paths.project(project.id).notebook(notebook.id).job(job.id).head,
			JSON.stringify({ ...job, schedule: saved }),
		);
		vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T07:00Z'));
		await expectError(await request('POST', path, saved), 422, 'VALIDATION_ERROR');
		await expectOk(await request('PATCH', `${base}/${job.id}`, { name: 'renamed' }));
		const renamed = await catalogJob();
		expect(renamed).toMatchObject({ id: job.id, name: 'renamed', schedule: saved });
		expect(renamed.next_scheduled_at).toBe(next);
	},
);

it.each([
	{ cron: 'Jan 1 2030 12:34 GMT' },
	{ cron: '* * * * * *' },
	{ timezone: 'Mars/Base' },
	{ timezone: '+02:00' },
	{ timezone: 'UTC ' },
	{ cron: '   ' },
	{ timezone: '' },
	{ timezone: 'x'.repeat(65) },
	{ cron: 'x'.repeat(101) },
])('validates like save for %j', async (invalid) => {
	const { request, base, path } = await fixture();
	const body = { ...schedule, ...invalid };
	await expectError(await request('POST', path, body), 422, 'VALIDATION_ERROR');
	await expectError(
		await request('POST', base, { name: 'report', schedule: body }),
		422,
		'VALIDATION_ERROR',
	);
});

it('rejects a replacement date or offset without changing the saved schedule', async () => {
	const { request, base, services, project, notebook, catalogJob } = await fixture();
	const job = await services.jobs.createJob(
		project.id,
		notebook.id,
		{ name: 'report', schedule },
		ACTOR,
	);
	for (const change of [{ cron: 'Jan 1 2030 12:34 GMT' }, { timezone: '+02:00' }]) {
		await expectError(
			await request('PATCH', `${base}/${job.id}`, { schedule: { ...schedule, ...change } }),
			422,
			'VALIDATION_ERROR',
		);
	}
	expect(await services.jobs.getJob(project.id, notebook.id, job.id)).toEqual(job);
	expect((await catalogJob()).schedule).toEqual(schedule);
});

it('requires enabled Jobs and author access', async () => {
	const { bucket, services, project, path } = await fixture();
	const off = createTestApi({ bucket, deps: { jobs: undefined } }).request;
	await expectError(await off('POST', path, {}), 404);
	for (const role of ['viewer', 'editor'] as const) {
		const userId = uid(role);
		await services.projects.addMember(project.id, { user_id: userId }, role, ACTOR);
		const response = await createTestApi({ bucket, userId }).request('POST', path, schedule);
		if (role === 'viewer') await expectError(response, 403);
		else await expectOk(response);
	}
});

it('limits previews to the project and notebook.write scope, including write-only tokens', async () => {
	const { bucket, services, project, path } = await fixture();
	const other = await services.projects.createProject({ name: 'Other', description: '' }, ACTOR);
	for (const grant of [
		{ actions: ['notebook.write'], projects: [project.id], status: 200 },
		{ actions: ['project.read', 'job.trigger'], projects: [project.id], status: 403 },
		{ actions: ['notebook.write'], projects: [other.id], status: 404 },
	] as const) {
		const { request } = createTestApi({
			bucket,
			subject: {
				credential: {
					kind: 'personal-access-token',
					id: 'scoped',
					grant: { actions: [...grant.actions], projects: [...grant.projects] },
				},
			},
		});
		const response = await request('POST', path, schedule);
		if (grant.status === 200) await expectOk(response);
		else await expectError(response, grant.status);
	}
});

it('ignores client clock and count overrides and validates the notebook before evaluating', async () => {
	const { request, path, notebook, project, services } = await fixture();
	vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T23:59:59.999Z'));
	const body = {
		cron: '* * * * *',
		timezone: 'UTC',
		count: 1000,
		evaluated_at: '2025-01-01T00:00:00Z',
	};
	expect(await expectOk(await request('POST', path, body))).toEqual({
		evaluated_at: '2026-12-31T23:59:59.999Z',
		occurrences: ['00', '01', '02', '03', '04'].map((minute) => `2027-01-01T00:${minute}:00.000Z`),
	});
	await services.notebooks.deleteNotebook(project.id, notebook.id, ACTOR);
	await expectError(await request('POST', path, { ...schedule, timezone: 'Mars/Base' }), 404);
});
