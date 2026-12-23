import { describe, expect, it, vi, afterEach } from 'vitest';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { toPublicJobRun } from '@marimo-hub/core';
import { createAppJobsFixture } from '../testing/appJobs';
import { runPage } from '../testing/runPage';
import { expectOk } from '../testing';

afterEach(() => vi.restoreAllMocks());

async function fixture() {
	const f = await createAppJobsFixture();
	const run = await f.services.jobRuns.enqueue({
		job: f.job,
		trigger: 'manual',
		triggeredBy: f.user,
		timeoutSeconds: 600,
		metadata: { initial: true },
	});
	await f.services.jobRuns.transition(run, 'provision', () => ({
		deadline_at: new Date(Date.now() + 600_000).toISOString(),
	}));
	const token = await f.services.jobRuns.issueExecutionCredential(run);
	await f.services.jobRuns.transition(run, 'start');
	const call = (op: string, body: unknown = {}, credential = token) =>
		f.client.app.request(`http://hub.test/api/job-execution/v1/${op}`, {
			method: 'POST',
			headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
	const setSummary = (summary: unknown, credential?: string) =>
		call('set_diagnostic_summary', { summary }, credential);
	return { ...f, run, token, callRun: call, setSummary };
}

describe('job execution credentials', () => {
	it('replaces bounded plain text only with the execution credential for this attempt', async () => {
		const f = await fixture();
		expect((await f.setSummary('visitor', f.credential)).status).toBe(403);
		expect(
			(await f.callRun('set_diagnostic_summary', { summary: 'wrong', run_id: 'other' })).status,
		).toBe(400);
		expect(await expectOk(await f.setSummary('Check the date column.'))).toMatchObject({
			diagnostic_summary: 'Check the date column.',
			metadata: { initial: true },
		});
		const summary = '📊'.repeat(512);
		await expectOk(await f.setSummary(summary));
		for (const invalid of [
			null,
			42,
			{},
			[],
			'',
			' \n',
			'\u200b\u200d\ufe0f',
			' \u2060\t',
			'bad\0',
			'\u001b[31m',
			'\ud800',
			'\udc00',
			'\udc00\ud800',
			'\ud800\n\udc00',
			'\ud800\r\udc00',
			'\ud800\r\n\udc00',
			'\ud800\t\udc00',
			`${summary}x`,
		]) {
			expect((await f.setSummary(invalid)).status, JSON.stringify(invalid)).toBe(400);
		}
		expect((await f.setSummary('x'.repeat(20_000))).status).toBe(413);
		await f.services.jobRuns.transition(f.run, 'fail');
		expect((await f.setSummary('late')).status).toBe(409);
		expect(
			await expectOk(await f.call('get_run', { job_id: f.job.id, run_id: f.run.run_id })),
		).toMatchObject({
			diagnostic_summary: summary,
			status: 'failed',
		});
	});

	it('keeps live summaries private across shared visits and revocation', async () => {
		const f = await fixture();
		const peer = await f.visitAs(uid('peer'));
		const ref = { job_id: f.job.id, run_id: f.run.run_id };
		const summary = 'Check column 👩‍💻.\r\n\tExpected <date> & <amount>.';
		await expectOk(await f.setSummary(summary));
		await f.services.jobs.updateJob(
			f.project.id,
			f.notebook.id,
			f.job.id,
			{ consumer_history: 'shared' },
			ACTOR,
		);
		expect(await expectOk(await f.call('list_active_runs'))).toMatchObject([
			{ run_id: ref.run_id, diagnostic_summary: summary },
		]);
		expect(await expectOk(await peer.call('list_active_runs'))).toEqual([]);
		expect((await peer.call('get_run', ref)).status).toBe(403);
		const page = await expectOk(await peer.call('list_project_runs', {}), runPage.parse);
		expect(page.items).toMatchObject([{ run_id: ref.run_id, status: 'running' }]);
		expect(page.items[0]).not.toHaveProperty('diagnostic_summary');
		await f.services.projects.removeMember(f.project.id, f.user, ACTOR);
		for (const [operation, body] of [
			['get_run', ref],
			['list_active_runs', { job_id: ref.job_id }],
			['list_project_runs', {}],
		] as const) {
			const response = await f.call(operation, body);
			expect(response.status).toBe(403);
			expect(await response.json()).not.toHaveProperty('data');
		}
	});

	it('flushes metadata and diagnostics before stop acknowledgement and rejects late writes', async () => {
		const f = await fixture();
		await expectOk(
			await f.call('stop', {
				job_id: f.job.id,
				run_id: f.run.run_id,
				input: { grace_seconds: 30 },
			}),
		);
		expect(await expectOk(await f.callRun('get_run'))).toMatchObject({
			status: 'running',
			stop_request: { requested_by: f.user },
		});
		await expectOk(
			await f.callRun('patch_metadata', {
				report: 'https://app.test/result',
				saved: true,
				initial: null,
			}),
		);
		const summary = 'Saved the first batch.';
		await expectOk(await f.setSummary(summary));
		expect(await expectOk(await f.callRun('acknowledge_stop'))).toMatchObject({
			diagnostic_summary: summary,
			status: 'cancelled',
			metadata: { report: 'https://app.test/result', saved: true },
		});
		expect((await f.callRun('patch_metadata', { saved: false })).status).toBe(409);
		expect((await f.setSummary('late')).status).toBe(409);
		expect((await f.callRun('acknowledge_stop')).status).toBe(200);
	});

	it('rejects visitor tokens, forged tokens, expired tokens and unknown operations', async () => {
		const f = await fixture();
		expect((await f.callRun('get_run', {}, f.credential)).status).toBe(403);
		expect((await f.callRun('get_run', {}, `${f.token}a`)).status).toBe(403);
		expect((await f.callRun('trigger')).status).toBe(404);
		expect((await f.callRun('acknowledge_stop')).status).toBe(409);
		vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600_001);
		expect((await f.callRun('patch_metadata', { result: 1 })).status).toBe(403);
		expect((await f.setSummary('expired')).status).toBe(403);
	});

	it('rejects credentials retargeted to another run, attempt, or project', async () => {
		const f = await fixture();
		const other = await f.services.jobRuns.enqueue({
			job: f.job,
			trigger: 'manual',
			timeoutSeconds: 600,
		});
		const prefix = 'mhub_run_';
		const claims = JSON.parse(
			Buffer.from(f.token.slice(prefix.length), 'base64url').toString(),
		) as Record<string, unknown>;
		for (const patch of [
			{ run_id: other.run_id },
			{ attempt: f.run.attempt + 1 },
			{ project_id: 'not-a-project' },
		]) {
			const token = `${prefix}${Buffer.from(JSON.stringify({ ...claims, ...patch })).toString('base64url')}`;
			expect((await f.callRun('patch_metadata', { saved: true }, token)).status).toBe(403);
			expect((await f.setSummary('other', token)).status).toBe(403);
		}
		expect(
			(await f.services.jobRuns.getRun(f.project.id, f.notebook.id, f.job.id, other.run_id))
				.metadata,
		).toBeUndefined();
	});

	it('rejects malformed and oversized patch bodies without changing metadata', async () => {
		const f = await fixture();
		for (const patch of [null, [], { nested: {} }, { value: 'x'.repeat(2049) }]) {
			expect((await f.callRun('patch_metadata', patch)).status).toBe(400);
		}
		expect((await f.callRun('patch_metadata', { value: 'x'.repeat(20_000) })).status).toBe(413);
		expect(await expectOk(await f.callRun('get_run'))).toMatchObject({
			metadata: { initial: true },
		});
	});

	it('has no run selector or authority to mutate tags, parameters or status', async () => {
		const f = await fixture();
		expect((await f.callRun('patch_metadata', { tags: { app: 'forged' } })).status).toBe(400);
		await expectOk(
			await f.callRun('patch_metadata', { status: 'succeeded', run_id: 'another-run' }),
		);
		const run = await f.services.jobRuns.getRun(
			f.project.id,
			f.notebook.id,
			f.job.id,
			f.run.run_id,
		);
		expect(run.status).toBe('running');
		expect(run.run_id).toBe(f.run.run_id);
		expect(toPublicJobRun(run)).not.toHaveProperty('execution_credential_hash');
		expect(toPublicJobRun(run)).not.toHaveProperty('initial_metadata');
	});
});
