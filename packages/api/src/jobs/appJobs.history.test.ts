import { JobRunResponseSchema } from './schemas';
import { runPage } from '../testing/runPage';
import { describe, expect, it } from 'vitest';

import { ACTOR, uid } from '@marimo-hub/core/testing';
import { expectOk } from '../testing';

import { createAppJobsFixture } from '../testing/appJobs';
const tags = { app: 'immutable-demo' };
const query = { tag_key: 'app', tag_value: tags.app };

describe('app project history', () => {
	it('projects shared cross-notebook history and rechecks live sharing and source access', async () => {
		const f = await createAppJobsFixture();
		const bob = await f.visitAs(uid('bob'));
		const source = await f.services.notebooks.createNotebook(
			f.project.id,
			{ title: 'other version', description: '', code: 'v1' },
			ACTOR,
		);
		const shared = await f.services.jobs.createJob(
			f.project.id,
			source.id,
			{ name: 'shared', consumer_history: 'shared' },
			ACTOR,
		);
		const enqueue = async (job = shared) =>
			f.services.jobRuns.enqueue({
				job,
				trigger: 'manual',
				triggeredBy: bob.user,
				tags,
				parameters: { secret: 'input' },
				metadata: { report: 's3://results/report', rows: 12 },
				timeoutSeconds: 60,
				sourceVersionId: (await f.services.notebooks.getNotebookSource(f.project.id, source.id))
					.current_version_id!,
			});
		const older = await enqueue();
		const diagnostic_summary = 'Choose a smaller input.';
		const error = { code: 'NOTEBOOK_FAILED', message: 'Notebook failed' };
		await f.services.jobRuns.setDiagnosticSummary(older, diagnostic_summary);
		await f.services.jobRuns.transition(older, 'fail', () => ({ error }));
		await f.services.notebooks.updateNotebook(f.project.id, source.id, { code: 'v2' }, ACTOR);
		const newer = await enqueue();
		expect(newer.source_version_id).not.toBe(older.source_version_id);
		const privateRun = await enqueue(f.job);
		const history = () =>
			f.call('list_project_runs', query).then((response) => expectOk(response, runPage.parse));
		const page = await history();
		expect(page.items.map((r) => r.run_id)).toEqual([newer.run_id, older.run_id]);
		expect(page.items[0]).not.toHaveProperty('parameters');
		expect(page.items[0]).not.toHaveProperty('error');
		expect(page.items.map((item) => item.metadata)).toEqual([
			{ report: 's3://results/report', rows: 12 },
			{ report: 's3://results/report', rows: 12 },
		]);
		expect(page.items[1]).not.toHaveProperty('diagnostic_summary');
		expect(page.items[1]).not.toHaveProperty('error');
		const own = await expectOk(await bob.call('list_project_runs', query), runPage.parse);
		expect(own.items.find((item) => item.run_id === older.run_id)).toMatchObject({
			diagnostic_summary,
			error,
		});
		expect(page.items[1].parameters).toEqual({ secret: 'input' });
		expect(page.items.some((r) => r.run_id === privateRun.run_id)).toBe(false);
		expect((await f.call('trigger', { job_id: shared.id })).status).toBe(404);
		expect((await f.call('get_run', { job_id: shared.id, run_id: older.run_id })).status).toBe(404);
		await f.services.jobs.updateJob(
			f.project.id,
			source.id,
			shared.id,
			{ consumer_history: 'private' },
			ACTOR,
		);
		expect((await history()).items).toEqual([]);
		await f.services.jobs.updateJob(
			f.project.id,
			source.id,
			shared.id,
			{ consumer_history: 'shared' },
			ACTOR,
		);
		await f.services.notebooks.setSecurityLabels(
			f.project.id,
			source.id,
			{ classification: 'SECRET', compartments: ['finance'] },
			ACTOR,
		);
		expect((await history()).items).toEqual([]);
	});

	it('normalizes native JSON filters and REST query filters to the same page', async () => {
		const f = await createAppJobsFixture();
		const bob = await f.visitAs(uid('filter-bob'));
		await f.services.jobs.updateJob(
			f.project.id,
			f.notebook.id,
			f.job.id,
			{ consumer_history: 'shared' },
			ACTOR,
		);
		const own = await expectOk(await f.call('trigger'), JobRunResponseSchema.loose().parse);
		const other = await expectOk(await bob.call('trigger'), JobRunResponseSchema.loose().parse);
		const filter = { status: 'active', triggered_by_me: true, limit: 1 };
		const json = await expectOk(await f.call('list_project_runs', filter), runPage.parse);
		const rest = await expectOk(
			await f.client.request(
				'GET',
				`/projects/${f.project.id}/runs?status=active&triggered_by_me=true&limit=1`,
			),
			'projects.runs.list',
		);
		expect(json).toEqual(rest);
		expect(json.items).toEqual([]);
		expect(json.next_cursor).not.toBeNull();
		const next = await expectOk(
			await f.call('list_project_runs', { ...filter, cursor: rest.next_cursor }),
			runPage.parse,
		);
		expect(next.items.map((run) => run.run_id)).toEqual([own.run_id]);
		const all = await expectOk(
			await f.call('list_project_runs', { triggered_by_me: false }),
			runPage.parse,
		);
		expect(all.items.map((run) => run.run_id)).toEqual([other.run_id, own.run_id]);
		for (const run of all.items) {
			for (const field of ['notebook_title', 'job_name', 'actions'])
				expect(run).not.toHaveProperty(field);
		}
		const explicit = await expectOk(
			await f.call('list_project_runs', { triggered_by_me: false, triggered_by: bob.user }),
			runPage.parse,
		);
		expect(explicit.items.map((run) => run.run_id)).toEqual([other.run_id]);
		expect((await f.call('get_run', { job_id: f.job.id, run_id: other.run_id })).status).toBe(403);
	});

	it('keeps colliding tags and foreign cursors inside the admitted project', async () => {
		const f = await createAppJobsFixture();
		const other = await createAppJobsFixture();
		for (let i = 0; i < 2; i++) {
			await expectOk(await other.call('trigger', { job_id: other.job.id, input: { tags } }));
		}
		const foreign = await expectOk(
			await other.call('list_project_runs', { ...query, limit: 1 }),
			runPage.parse,
		);
		expect(foreign.next_cursor).not.toBeNull();
		expect((await expectOk(await f.call('list_project_runs', query), runPage.parse)).items).toEqual(
			[],
		);
		expect(
			(await f.call('list_project_runs', { ...query, cursor: foreign.next_cursor })).status,
		).toBe(400);
		// A cursor is a position, not a grant: even a forged local scope cannot select another project.
		const [scope, position] = JSON.parse(atob(foreign.next_cursor!)) as [string, string];
		const forged = btoa(JSON.stringify([scope.replace(other.project.id, f.project.id), position]));
		expect(
			(
				await expectOk(
					await f.call('list_project_runs', { ...query, cursor: forged }),
					runPage.parse,
				)
			).items,
		).toEqual([]);
		await f.services.projects.removeMember(f.project.id, f.user, ACTOR);
		expect((await f.call('list_project_runs', query)).status).not.toBe(200);
	});

	it('preserves empty-page continuation and rejects scope injection and reused filter cursors', async () => {
		const f = await createAppJobsFixture();
		const bob = await f.visitAs(uid('bob'));
		const own = await expectOk(
			await f.call('trigger', { job_id: f.job.id, input: { tags } }),
			JobRunResponseSchema.loose().parse,
		);
		await expectOk(await bob.call('trigger', { job_id: f.job.id, input: { tags } }));
		const filter = { ...query, status: 'active', triggered_by_me: true, limit: 1 };
		const first = await expectOk(await f.call('list_project_runs', filter), runPage.parse);
		expect(first.items).toEqual([]);
		expect(first.next_cursor).not.toBeNull();
		const next = await expectOk(
			await f.call('list_project_runs', { ...filter, cursor: first.next_cursor }),
			runPage.parse,
		);
		expect(next.items.map((r) => r.run_id)).toEqual([own.run_id]);
		expect(next.next_cursor).toBeNull();
		for (const body of [
			{ ...filter, cursor: 'forged' },
			{ ...filter, cursor: first.next_cursor, tag_value: 'other' },
			{ ...filter, cursor: first.next_cursor, status: 'failed' },
			{ ...query, notebook_id: f.notebook.id },
			{ ...query, project_id: f.project.id },
			{ tag_key: 'app' },
			{ triggered_by: bob.user, triggered_by_me: true },
		])
			expect((await f.call('list_project_runs', body)).status).toBe(400);
		expect(
			(await bob.call('list_project_runs', { ...filter, cursor: first.next_cursor })).status,
		).toBe(400);
		await expectOk(await f.leave());
		expect((await f.call('list_project_runs', query)).status).toBe(403);
	});
});
