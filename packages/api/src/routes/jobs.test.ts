import { createRunId, RunId, JobId } from '@marimo-hub/core/ids';
import type { NotebookId } from '@marimo-hub/core/ids';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	composeAuthenticators,
	expandTokenGrantPreset,
	createServices,
	paths,
	SandboxId,
} from '@marimo-hub/core';
import type {
	AuthorizationAction,
	JobRun,
	ProjectId,
	SandboxProvider,
	UserId,
} from '@marimo-hub/core';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { DEFAULT_JOBS_CONFIG } from '../context';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	expectPage,
} from '../testing';

const VIEWER = uid('viewer-1');
const EDITOR = uid('editor-1');

describe('Job routes', () => {
	let bucket: MemoryBucket;
	let request: ReturnType<typeof createTestApi>['request'];
	let services: ReturnType<typeof createServices>;
	let pid: ProjectId;
	let nid: NotebookId;
	let destroyed: string[];

	const as = (userId: UserId) => createTestApi({ bucket, userId, compute }).request;

	let compute: SandboxProvider;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		services = createServices(bucket);
		destroyed = [];
		compute = {
			create: (id) => ({ destroy: async () => void destroyed.push(id) }) as never,
			proxy: async () => null,
		};
		const project = await services.projects.createProject({ name: 'p', description: '' }, ACTOR);
		pid = project.id;
		await services.projects.addMember(pid, { user_id: VIEWER }, 'viewer', ACTOR);
		await services.projects.addMember(pid, { user_id: EDITOR }, 'editor', ACTOR);
		const notebook = await services.notebooks.createNotebook(
			pid,
			{ title: 'nb', description: '', code: 'import marimo' },
			ACTOR,
		);
		nid = notebook.id;
		request = createTestApi({
			bucket,
			compute,
			deps: { policy: { defaultRole: undefined } },
		}).request;
	});

	const withLimit = (maxQueuedRunsPerJob?: number) =>
		createTestApi({
			bucket,
			compute,
			deps: { jobs: { ...DEFAULT_JOBS_CONFIG, maxQueuedRunsPerJob } },
		}).request;

	const base = (notebookId = nid) => `/projects/${pid}/notebooks/${notebookId}/jobs`;
	const createJob = async (body: Record<string, unknown> = { name: 'nightly' }, who = request) => {
		const job = await expectOk(await who('POST', base(), body), 'jobs.create', 201);
		return { ...job, id: JobId.parse(job.id) };
	};

	it('isolates consumer submissions and applies current sharing and execution policies', async () => {
		const other = uid('viewer-2');
		await services.projects.addMember(pid, { user_id: other }, 'app-user', ACTOR);
		const first = as(VIEWER);
		const second = as(other);
		const job = await createJob({ name: 'consumer', consumer_execution: true });
		const url = `${base()}/${job.id}`;
		const body = { parameters: { value: '42' }, tags: { app: 'someone-elses-app' } };
		const headers = { 'Idempotency-Key': 'same-key' };
		const a = await expectOk(
			await first('POST', `${url}/runs`, body, headers),
			'jobs.runs.trigger',
			201,
		);
		const b = await expectOk(
			await second('POST', `${url}/runs`, body, headers),
			'jobs.runs.trigger',
			201,
		);
		expect(a.triggered_by).toBe(VIEWER);
		expect(b.triggered_by).toBe(other);
		expect(a.run_id).not.toBe(b.run_id);
		expect(
			(await expectOk(await first('POST', `${url}/runs`, body, headers), 'jobs.runs.trigger', 201))
				.run_id,
		).toBe(a.run_id);
		await expectError(await second('GET', `${url}/runs/${a.run_id}`), 404);
		expect(await expectPage(await second('GET', `${url}/runs`))).toHaveLength(1);
		expect(
			await expectPage(
				await second('GET', `/projects/${pid}/runs?tag_key=app&tag_value=someone-elses-app`),
			),
		).toHaveLength(1);
		await expectOk(await as(EDITOR)('GET', `${url}/runs/${a.run_id}`));
		await expectError(await second('PATCH', url, { consumer_history: 'shared' }), 403);
		await expectError(await second('DELETE', url, undefined, { 'if-match': job.updated_at }), 403);
		await expectOk(await request('PATCH', url, { consumer_history: 'shared' }));
		const shared = await expectOk(await second('GET', `${url}/runs/${a.run_id}`), 'jobs.runs.get');
		expect(shared.parameters).toBeUndefined();
		expect(
			(await expectOk(await first('GET', `${url}/runs/${a.run_id}`), 'jobs.runs.get')).parameters,
		).toEqual(body.parameters);
		const stored = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(a.run_id));
		await services.jobRuns.transition(stored, 'fail', () => ({
			error: { code: 'FAILED', message: 'Owner diagnostic' },
		}));
		expect(
			(await expectOk(await second('GET', `${url}/runs/${a.run_id}`), 'jobs.runs.get')).error,
		).toBeUndefined();
		const failed = await expectOk(await first('GET', `${url}/runs/${a.run_id}`), 'jobs.runs.get');
		expect(failed.error?.message).toBe('Owner diagnostic');
		expect(failed).not.toHaveProperty('diagnostic_summary');
		const before = a.source_version_id;
		await services.notebooks.updateNotebook(pid, nid, { code: 'new source' }, ACTOR);
		const reused = await expectOk(
			await second('POST', `${url}/runs`, { parameters: body.parameters }),
			'jobs.runs.trigger',
			201,
		);
		expect(reused.triggered_by).toBe(other);
		expect(reused.source_version_id).not.toBe(before);

		expect(
			(await expectOk(await second('GET', `${url}/runs/${a.run_id}`), 'jobs.runs.get')).parameters,
		).toEqual(body.parameters);
		await expectError(await first('GET', `${url}/runs/${a.run_id}/logs`), 403);
		await expectOk(
			await request('PATCH', url, { consumer_history: 'private', consumer_execution: false }),
		);
		await expectError(await second('GET', `${url}/runs/${a.run_id}`), 404);
		await expectError(await first('POST', `${url}/runs`, body, headers), 403);
		await services.projects.removeMember(pid, VIEWER, ACTOR);
		await expectError(await first('GET', `${url}/runs/${a.run_id}`), 404);
	});

	it('limits attempt diagnostics to the triggerer and editors and keeps logs editor-only', async () => {
		const other = uid('other-consumer');
		await services.projects.addMember(pid, { user_id: other }, 'app-user', ACTOR);
		const owner = as(VIEWER);
		const peer = as(other);
		const editor = as(EDITOR);
		const job = await createJob({ name: 'diagnostics', consumer_execution: true });
		const url = `${base()}/${job.id}`;
		const { run_id } = await expectOk(
			await owner('POST', `${url}/runs`, {}),
			'jobs.runs.trigger',
			201,
		);
		const path = `${url}/runs/${run_id}`;
		const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(run_id));
		const diagnostic_summary = 'Check the date column.';
		const error = { code: 'NOTEBOOK_FAILED', message: 'Notebook failed' };
		await services.jobRuns.setDiagnosticSummary(run, diagnostic_summary);
		await services.jobRuns.putOutputs(run, { html: '', logs: 'raw traceback' });
		await services.jobRuns.transition(run, 'fail', () => ({ error }));

		await expectError(await peer('GET', path), 404);
		expect(await expectOk(await owner('GET', path))).toMatchObject({ diagnostic_summary, error });
		await expectOk(await request('PATCH', url, { consumer_history: 'shared' }));
		for (const reader of [owner, editor, peer]) {
			const detail = await expectOk(await reader('GET', path));
			const history = await expectPage(await reader('GET', `${url}/runs`));
			const project = await expectPage(await reader('GET', `/projects/${pid}/runs`));
			for (const item of [detail, history[0], project[0]]) {
				expect(item).toMatchObject({ run_id, status: 'failed' });
				expect(JSON.stringify(item)).not.toContain('raw traceback');
				if (reader === peer) {
					expect(item).not.toHaveProperty('diagnostic_summary');
					expect(item).not.toHaveProperty('error');
				} else {
					expect(item).toMatchObject({ diagnostic_summary, error });
				}
			}
		}
		for (const reader of [owner, peer]) await expectError(await reader('GET', `${path}/logs`), 403);
		expect(await (await editor('GET', `${path}/logs`)).text()).toBe('raw traceback');
		await services.projects.removeMember(pid, VIEWER, ACTOR);
		await expectError(await owner('GET', path), 404);
	});

	it.each([
		[false, 'private'],
		[false, 'shared'],
		[true, 'private'],
		[true, 'shared'],
	] as const)('keeps execution=%s independent from history=%s', async (execution, history) => {
		const job = await createJob({
			name: 'policy',
			consumer_execution: execution,
			consumer_history: history,
		});
		const url = `${base()}/${job.id}`;
		const run = await expectOk(await request('POST', `${url}/runs`), 'jobs.runs.trigger', 201);
		const consumer = as(VIEWER);
		const read = await consumer('GET', `${url}/runs/${run.run_id}`);
		if (history === 'shared') await expectOk(read);
		else await expectError(read, 404);
		const trigger = await consumer('POST', `${url}/runs`);
		if (execution) await expectOk(trigger, 201);
		else await expectError(trigger, 403);
	});

	it('rejects forged identity and changed idempotent payloads without enqueueing extra runs', async () => {
		const job = await createJob({ name: 'consumer', consumer_execution: true });
		const url = `${base()}/${job.id}/runs`;
		const consumer = as(VIEWER);
		await expectError(await consumer('POST', url, { triggered_by: ACTOR }), 422);
		const headers = { 'Idempotency-Key': 'consumer-request' };
		await expectOk(await consumer('POST', url, { parameters: { x: '1' } }, headers), 201);
		await expectError(await consumer('POST', url, { parameters: { x: '2' } }, headers), 422);
		expect(await expectPage(await request('GET', url))).toHaveLength(1);
		await services.projects.removeMember(pid, VIEWER, ACTOR);
		await expectError(await consumer('POST', url, { parameters: { x: '1' } }, headers), 404);
		expect(await expectPage(await request('GET', url))).toHaveLength(1);
	});

	it('does not let matching tags cross job policies or expose artifacts', async () => {
		const allowed = await createJob({ name: 'allowed', consumer_execution: true });
		const restricted = await createJob({ name: 'restricted' });
		const consumer = as(VIEWER);
		const body = { tags: { app: 'same-app' } };
		const hidden = await expectOk(
			await request('POST', `${base()}/${restricted.id}/runs`, body),
			'jobs.runs.trigger',
			201,
		);
		const own = await expectOk(
			await consumer('POST', `${base()}/${allowed.id}/runs`, body),
			'jobs.runs.trigger',
			201,
		);
		await expectError(await consumer('POST', `${base()}/${restricted.id}/runs`, body), 403);
		await expectError(
			await consumer('GET', `${base()}/${restricted.id}/runs/${hidden.run_id}`),
			404,
		);
		const results = await expectPage(
			await consumer('GET', `/projects/${pid}/runs?tag_key=app&tag_value=same-app`),
			'projects.runs.list',
		);
		expect(results.map((run) => run.run_id)).toEqual([own.run_id]);
		const stored = await services.jobRuns.getRun(
			pid,
			nid,
			restricted.id,
			RunId.parse(hidden.run_id),
		);
		await services.jobRuns.putOutputs(stored, {
			html: '<p>private output</p>',
			logs: 'private log',
		});
		await expectOk(
			await request('PATCH', `${base()}/${restricted.id}`, { consumer_history: 'shared' }),
		);
		await expectOk(await consumer('GET', `${base()}/${restricted.id}/runs/${hidden.run_id}`));
		await expectError(
			await consumer('GET', `${base()}/${restricted.id}/runs/${hidden.run_id}/html`),
			404,
		);
		await expectError(
			await consumer('GET', `${base()}/${restricted.id}/runs/${hidden.run_id}/logs`),
			403,
		);
		await expectOk(await consumer('POST', `${base()}/${allowed.id}/runs/${own.run_id}/cancel`));
	});

	it.each([
		{ consumer_execution: 'true' },
		{ consumer_execution: null },
		{ consumer_history: 'public' },
		{ consumer_history: null },
	])('rejects invalid consumer policy %j without changing the job', async (policy) => {
		await expectError(await request('POST', base(), { name: 'invalid', ...policy }), 422);
		expect(await expectPage(await request('GET', base()))).toEqual([]);
		const job = await createJob();
		expect(job).toMatchObject({ consumer_execution: false, consumer_history: 'private' });
		await expectError(await request('PATCH', `${base()}/${job.id}`, policy), 422);
		expect(await expectOk(await request('GET', `${base()}/${job.id}`))).toEqual(job);
	});

	const executionGrants = [
		{ actions: ['project.read'], allowed: false },
		{ actions: ['app.read'], allowed: false },
		{ actions: ['project.read', 'job.trigger'], allowed: true },
		{ actions: ['app.read', 'job.trigger'], allowed: true },
		{ actions: ['notebook.write'], allowed: true },
	] as const;
	const scoped = (actions: readonly AuthorizationAction[]) =>
		createTestApi({
			bucket,
			subject: {
				credential: {
					kind: 'personal-access-token',
					id: 'scoped',
					grant: { actions: [...actions], projects: [pid] },
				},
			},
		}).request;

	it.each(executionGrants)(
		'requires an execution grant for $actions',
		async ({ actions, allowed }) => {
			const job = await createJob({ name: 'consumer', consumer_execution: true });
			const url = `${base()}/${job.id}/runs`;
			const headers = { 'Idempotency-Key': 'scoped-run' };
			const response = await scoped(actions)('POST', url, {}, headers);
			if (allowed) {
				await expectOk(response, 201);
				await expectError(await scoped(['project.read'])('POST', url, {}, headers), 403);
			} else await expectError(response, 403);
			expect(await expectPage(await request('GET', url))).toHaveLength(allowed ? 1 : 0);
		},
	);

	it.each(executionGrants)(
		'checks $actions before stopping the credential owner’s run',
		async ({ actions, allowed }) => {
			const job = await createJob();
			const url = `${base()}/${job.id}/runs`;
			const run = await expectOk(await request('POST', url), 'jobs.runs.trigger', 201);
			const response = await scoped(actions)('POST', `${url}/${run.run_id}/cancel`);
			if (allowed) await expectOk(response);
			else await expectError(response, 403);
			expect(await expectOk(await request('GET', `${url}/${run.run_id}`))).toMatchObject({
				status: allowed ? 'cancelled' : 'queued',
			});
		},
	);

	it('does not let a job.trigger grant bypass source visibility or project scope', async () => {
		const job = await createJob({ name: 'consumer', consumer_execution: true });
		const other = await services.projects.createProject({ name: 'other', description: '' }, ACTOR);
		for (const grant of [
			{ actions: ['job.trigger'] as const, projects: [pid] },
			{ actions: ['app.read', 'job.trigger'] as const, projects: [other.id] },
		]) {
			const scoped = createTestApi({
				bucket,
				subject: {
					credential: {
						kind: 'personal-access-token',
						id: 'restricted',
						grant: { ...grant, actions: [...grant.actions] },
					},
				},
			}).request;
			await expectError(
				await scoped('POST', `${base()}/${job.id}/runs`),
				grant.projects[0] === pid ? 403 : 404,
			);
		}
		expect(await expectPage(await request('GET', `${base()}/${job.id}/runs`))).toEqual([]);
	});

	it('creates, lists, reads, updates, and deletes a job with an ETag', async () => {
		const created = await createJob({
			name: 'nightly',
			schedule: { cron: '0 6 * * *', timezone: 'Europe/Berlin' },
			parameters: { region: 'eu' },
			retry: { max_retries: 1 },
			notifications: { on: ['failure'] },
		});
		expect(created).toMatchObject({
			name: 'nightly',
			enabled: true,
			concurrency_policy: 'forbid',
			retry: { max_retries: 1, backoff_seconds: 60 },
			parameters: { region: 'eu' },
			notifications: { on: ['failure'] },
			created_by: ACTOR,
		});

		expect((await expectPage(await request('GET', base()), 'jobs.list')).map((j) => j.id)).toEqual([
			created.id,
		]);
		const read = await request('GET', `${base()}/${created.id}`);
		expect(read.headers.get('etag')).toBe(`"${created.updated_at}"`);

		const updated = await expectOk(
			await request(
				'PATCH',
				`${base()}/${created.id}`,
				{ enabled: false, schedule: null, parameters: null },
				{ 'if-match': created.updated_at },
			),
			'jobs.update',
		);
		expect(updated).toMatchObject({ enabled: false });
		expect(updated.schedule).toBeUndefined();
		expect(updated.parameters).toBeUndefined();

		await expectError(
			await request(
				'PATCH',
				`${base()}/${created.id}`,
				{ name: 'x' },
				{ 'if-match': created.updated_at },
			),
			412,
			'PRECONDITION_FAILED',
		);
		await expectError(
			await request('DELETE', `${base()}/${created.id}`, undefined, {
				'if-match': created.updated_at,
			}),
			412,
			'PRECONDITION_FAILED',
		);
		const missingPrecondition = await expectError(
			await request('DELETE', `${base()}/${created.id}`),
			422,
			'VALIDATION_ERROR',
		);
		expect(missingPrecondition.message).toContain('if-match');

		await expectOk(
			await request('DELETE', `${base()}/${created.id}`, undefined, {
				'if-match': updated.updated_at,
			}),
		);
		await expectError(await request('GET', `${base()}/${created.id}`), 404, 'NOT_FOUND');
	});

	it('pages job definitions through the cursor', async () => {
		const jobs = [];
		for (let index = 0; index < 3; index++) jobs.push(await createJob({ name: `job ${index}` }));
		const ordered = [...jobs].sort(
			(a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
		);
		const first = await expectOk(await request('GET', `${base()}?limit=2`), 'jobs.list');
		expect(first.items.map((job) => job.id)).toEqual(ordered.slice(0, 2).map((job) => job.id));
		expect(first.next_cursor).not.toBeNull();
		const second = await expectOk(
			await request('GET', `${base()}?limit=2&cursor=${encodeURIComponent(first.next_cursor!)}`),
			'jobs.list',
		);
		expect(second.items.map((job) => job.id)).toEqual([ordered[2].id]);
		expect(second.next_cursor).toBeNull();
		await expectError(await request('GET', `${base()}?cursor=garbage`), 400);
	});

	it('rejects invalid schedules, unknown fields, and over-limit timeouts', async () => {
		await expectError(
			await request('POST', base(), { name: 'x', schedule: { cron: 'nope', timezone: 'UTC' } }),
			422,
			'VALIDATION_ERROR',
		);
		await expectError(
			await request('POST', base(), {
				name: 'x',
				schedule: { cron: '* * * * *', timezone: 'Mars/Base' },
			}),
			422,
			'VALIDATION_ERROR',
		);
		await expectError(
			await request('POST', base(), { name: 'x', bogus: true }),
			422,
			'VALIDATION_ERROR',
		);
		await expectError(
			await request('POST', base(), {
				name: 'x',
				timeout_seconds: DEFAULT_JOBS_CONFIG.maxTimeoutMs / 1000 + 1,
			}),
			422,
			'VALIDATION_ERROR',
		);
		await expectError(
			await request('POST', base(), { name: 'x', notifications: { on: [] } }),
			422,
			'VALIDATION_ERROR',
		);
	});

	it('enforces the per-notebook cap from the deployment config', async () => {
		const capped = createTestApi({
			bucket,
			compute,
			deps: { jobs: { ...DEFAULT_JOBS_CONFIG, maxPerNotebook: 1 } },
		}).request;
		await createJob({ name: 'one' }, capped);
		await expectError(await capped('POST', base(), { name: 'two' }), 429, 'RESOURCE_EXHAUSTED');
	});

	it('applies the role matrix: viewers read, editors mutate', async () => {
		const job = await createJob({ name: 'shared', consumer_history: 'shared' });
		const viewer = as(VIEWER);
		const editor = as(EDITOR);

		expect(await expectPage(await viewer('GET', base()))).toHaveLength(1);
		await expectOk(await viewer('GET', `${base()}/${job.id}`));
		await expectError(await viewer('POST', base(), { name: 'nope' }), 403, 'FORBIDDEN');
		await expectError(
			await viewer('PATCH', `${base()}/${job.id}`, { name: 'nope' }),
			403,
			'FORBIDDEN',
		);
		await expectError(await viewer('POST', `${base()}/${job.id}/runs`), 403, 'FORBIDDEN');
		await expectError(
			await viewer('DELETE', `${base()}/${job.id}`, undefined, { 'if-match': job.updated_at }),
			403,
			'FORBIDDEN',
		);

		const run = await expectOk(
			await editor('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		expect(run).toMatchObject({ status: 'queued', trigger: 'manual', triggered_by: EDITOR });
		// Sharing does not grant log access or cancellation.
		expect(await expectPage(await viewer('GET', `${base()}/${job.id}/runs`))).toHaveLength(1);
		await expectOk(await viewer('GET', `${base()}/${job.id}/runs/${run.run_id}`));
		await expectError(
			await viewer('GET', `${base()}/${job.id}/runs/${run.run_id}/logs`),
			403,
			'FORBIDDEN',
		);
		await expectError(
			await viewer('POST', `${base()}/${job.id}/runs/${run.run_id}/cancel`),
			403,
			'FORBIDDEN',
		);
		await expectOk(await editor('POST', `${base()}/${job.id}/runs/${run.run_id}/cancel`));
	});

	it('triggers a run without provisioning and lists runs newest first', async () => {
		const job = await createJob({ name: 'manual', timeout_seconds: 120, parameters: { a: '1' } });
		const first = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		const second = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`, { parameters: { a: '2' } }),
			'jobs.runs.trigger',
			201,
		);
		expect(first).toMatchObject({ status: 'queued', timeout_seconds: 120, parameters: { a: '1' } });
		expect(second.parameters).toEqual({ a: '2' });
		expect(first.source_version_id).toMatch(/^ver_/);
		expect(destroyed).toEqual([]);
		expect(await bucket.head(paths.jobRunMarker(pid, RunId.parse(first.run_id)))).not.toBeNull();

		const runs = await expectPage(
			await request('GET', `${base()}/${job.id}/runs`),
			'jobs.runs.list',
		);
		expect(runs.map((r) => r.run_id)).toEqual([second.run_id, first.run_id]);
		const page = await expectOk(
			await request('GET', `${base()}/${job.id}/runs?limit=1`),
			'jobs.runs.list',
		);
		expect(page.items.map((r) => r.run_id)).toEqual([second.run_id]);
		expect(page.next_cursor).not.toBeNull();
	});

	it('replays a trigger with the same Idempotency-Key', async () => {
		const job = await createJob();
		const headers = { 'idempotency-key': 'trigger-1' };
		const a = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`, undefined, headers),
			'jobs.runs.trigger',
			201,
		);
		const b = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`, undefined, headers),
			'jobs.runs.trigger',
			201,
		);
		expect(b.run_id).toBe(a.run_id);
		expect(await expectPage(await request('GET', `${base()}/${job.id}/runs`))).toHaveLength(1);
	});

	it('accepts bounded cooperative grace without destroying a running sandbox', async () => {
		const job = await createJob();
		const run = await services.jobRuns.enqueue({
			job: await services.jobs.getJob(pid, nid, job.id),
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 600,
		});
		await services.jobRuns.transition(run, 'provision', () => ({
			sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
		}));
		await services.jobRuns.transition(run, 'start');
		const url = `${base()}/${job.id}/runs/${run.run_id}/cancel`;
		await expectError(await request('POST', url, { grace_seconds: 301 }), 422);
		const stopped = await expectOk(
			await request('POST', url, { grace_seconds: 30 }),
			'jobs.runs.cancel',
		);
		expect(stopped.status).toBe('running');
		expect(stopped.stop_request).toBeDefined();
		expect(destroyed).toEqual([]);
		expect((await expectOk(await request('POST', url), 'jobs.runs.cancel')).status).toBe(
			'cancelled',
		);
		expect(destroyed).toHaveLength(1);
	});

	it('cancels an active run and destroys its sandbox', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		const sandboxId = SandboxId.parse('sb-0123456789abcdef');
		const jobDefinition = await services.jobs.getJob(pid, nid, job.id);
		await services.jobRuns.transition(
			{ ...jobDefinition, run_id: queued.run_id, job_id: job.id } as unknown as JobRun,
			'provision',
			() => ({ sandbox_id: sandboxId }),
		);
		const cancelled = await expectOk(
			await request('POST', `${base()}/${job.id}/runs/${queued.run_id}/cancel`),
			'jobs.runs.cancel',
		);
		expect(cancelled).toMatchObject({ status: 'cancelled', cancelled_by: ACTOR });
		expect(destroyed).toEqual([sandboxId]);
		const finishEvents = (
			await services.events.getEvents(new Date().toISOString().slice(0, 10))
		).filter((event) => event.event === 'job.run.finish' && event.run_id === queued.run_id);
		expect(finishEvents).toHaveLength(1);
		expect(finishEvents[0]).toMatchObject({ status: 'cancelled', actor: ACTOR });
		const again = await expectOk(
			await request('POST', `${base()}/${job.id}/runs/${queued.run_id}/cancel`),
			'jobs.runs.cancel',
		);
		expect(again.status).toBe('cancelled');
		expect(destroyed).toHaveLength(1);
	});

	it('audits cancellation of a queued run as a terminal finish', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);

		const cancelled = await expectOk(
			await request('POST', `${base()}/${job.id}/runs/${queued.run_id}/cancel`),
			'jobs.runs.cancel',
		);

		expect(cancelled).toMatchObject({ status: 'cancelled', cancelled_by: ACTOR });
		expect(destroyed).toEqual([]);
		const runEvents = (
			await services.events.getEvents(new Date().toISOString().slice(0, 10))
		).filter((event) => event.run_id === queued.run_id);
		expect(runEvents.filter((event) => event.event === 'job.run.cancel')).toHaveLength(1);
		expect(runEvents.filter((event) => event.event === 'job.run.finish')).toEqual([
			expect.objectContaining({ status: 'cancelled', actor: ACTOR }),
		]);
	});

	it('deleting a job cancels its active runs first', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		await expectOk(
			await request('DELETE', `${base()}/${job.id}`, undefined, {
				'if-match': job.updated_at,
			}),
		);
		expect(await bucket.head(paths.jobRunMarker(pid, RunId.parse(queued.run_id)))).toBeNull();
		expect(await services.jobRuns.listActive()).toEqual([]);
	});

	it('deleting a job removes its runs from project history', async () => {
		const job = await createJob();
		const other = await createJob({ name: 'other' });
		await expectOk(await request('POST', `${base()}/${job.id}/runs`), 201);
		const kept = await expectOk(
			await request('POST', `${base()}/${other.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		await expectOk(
			await request('DELETE', `${base()}/${job.id}`, undefined, {
				'if-match': job.updated_at,
			}),
		);
		const page = await services.jobRuns.listProjectRunsPage(pid, 10);
		expect(page.items.map((run) => run.run_id)).toEqual([kept.run_id]);
		expect((await bucket.list({ prefix: paths.project(pid).runIndexPrefix })).objects).toHaveLength(
			1,
		);
	});

	it('finishes deletion after repeated finish-audit failures', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
		const sandboxId = SandboxId.parse('sb-0123456789abcdef');
		await services.jobRuns.transition(run, 'provision', () => ({ sandbox_id: sandboxId }));

		const api = createTestApi({ bucket, compute });
		const originalAppend = api.deps.services.events.append.bind(api.deps.services.events);
		let finishAttempts = 0;
		vi.spyOn(api.deps.services.events, 'append').mockImplementation((event, options) => {
			if (event.event === 'job.run.finish') {
				finishAttempts++;
				return Promise.reject(new Error('audit store unavailable'));
			}
			return originalAppend(event, options);
		});

		await expectOk(
			await api.request('DELETE', `${base()}/${job.id}`, undefined, {
				'if-match': job.updated_at,
			}),
		);

		expect(finishAttempts).toBe(3);
		expect(destroyed).toEqual([sandboxId]);
		expect(await bucket.head(paths.jobRunMarker(pid, RunId.parse(queued.run_id)))).toBeNull();
		await expectError(await api.request('GET', `${base()}/${job.id}`), 404, 'NOT_FOUND');
	});

	it('rejects a trigger that overlaps deletion', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
		await services.jobRuns.transition(run, 'provision', () => ({
			sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
		}));
		let releaseDestroy!: () => void;
		const destroyBlocked = new Promise<void>((resolve) => {
			releaseDestroy = resolve;
		});
		let destroyStarted!: () => void;
		const destroying = new Promise<void>((resolve) => {
			destroyStarted = resolve;
		});
		compute.create = (id) =>
			({
				destroy: async () => {
					destroyed.push(id);
					destroyStarted();
					await destroyBlocked;
				},
			}) as never;

		const deleting = request('DELETE', `${base()}/${job.id}`, undefined, {
			'if-match': job.updated_at,
		});
		await destroying;
		await expectError(await request('POST', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
		releaseDestroy();
		await expectOk(await deleting);
		expect(await services.jobRuns.listActive()).toEqual([]);
	});

	async function withPat(actions: AuthorizationAction[] | '*') {
		const issued = await services.tokens.create(
			{ name: 'jobs', grant: { actions, projects: [pid] } },
			ACTOR,
		);
		const pat = createTestApi({
			bucket,
			deps: {
				authenticator: composeAuthenticators(services.tokens, { authenticate: async () => null }),
			},
		});
		return (method: string, path: string) =>
			pat.request(method, path, undefined, { Authorization: `Bearer ${issued.token}` });
	}

	it('leaves a queued run unchanged when its owner uses a read-preset PAT', async () => {
		const job = await createJob();
		const url = `${base()}/${job.id}/runs`;
		const queued = await expectOk(await request('POST', url), 'jobs.runs.trigger', 201);
		const rid = RunId.parse(queued.run_id);
		const read = () => services.jobRuns.getRun(pid, nid, job.id, rid);
		const before = await read();
		const reader = await withPat(expandTokenGrantPreset('read'));
		await expectOk(await reader('GET', `${url}/${rid}`));
		await expectError(await reader('POST', `${url}/${rid}/cancel`), 403);
		expect(await read()).toEqual(before);
		await expectOk(await as(EDITOR)('POST', `${url}/${rid}/cancel`));
		expect((await read()).status).toBe('cancelled');
	});

	it.each(['ordinary', 'live'])(
		'serves only rendered %s exports to output-only consumers',
		async (kind) => {
			const actor = uid('app-user');
			await services.projects.addMember(pid, { user_id: actor }, 'app-user', ACTOR);
			const job = await createJob({ name: 'report', consumer_execution: true });
			const consumer = kind === 'ordinary' ? as(actor) : await withPat(['app.read', 'job.trigger']);
			const url = `${base()}/${job.id}/runs`;
			const queued = await expectOk(await consumer('POST', url), 'jobs.runs.trigger', 201);
			const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
			const provisioned = await services.jobRuns.transition(run, 'provision', () => ({
				sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
			}));
			const running = await services.jobRuns.transition(provisioned.run, 'start', () =>
				kind === 'live' ? { live: { workdir: '/workspace' } } : {},
			);
			const hidden = `private-${kind}`;
			const html = `<script type="module" src="https://example.org/assets/index.js"></script>
			<script>window.__MARIMO_EXPORT_CONTEXT__={notebookCode:"${hidden}-export"}</script>
			<script>Object.defineProperty(window,"__MARIMO_MOUNT_CONFIG__",{value:Object.freeze(${JSON.stringify(
				{
					version: '0.26.0',
					notebook: {
						version: '1',
						cells: [{ id: 'c1', code: hidden, name: hidden, code_hash: hidden }],
					},
					session: {
						version: '1',
						cells: [
							{
								id: 'c1',
								code_hash: hidden,
								console: [{ text: hidden }],
								outputs: [
									{ type: 'data', data: { 'text/html': '<b>42</b>' }, code: hidden },
									{ type: 'error', traceback: hidden },
								],
							},
						],
					},
				},
			)})})</script><marimo-code hidden>${hidden}-encoded</marimo-code>`;
			const output = await services.jobRuns.putOutputs(running.run, { html });
			await services.jobRuns.transition(running.run, 'succeed', () => ({ output }));
			const path = `${url}/${queued.run_id}/html`;
			const response = await consumer('GET', path);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
			const rendered = await response.text();
			expect(rendered).not.toContain(hidden);
			expect(rendered).toContain('42');
			expect(rendered).toContain('"metadata":{"marimo_version":"0.26.0"');
			expect(rendered).toContain('"console":[]');
			expect(rendered).toContain('"showAppCode":false');
			expect(await (await as(EDITOR)('GET', path)).text()).toBe(html);
		},
	);

	it('rechecks source permission after reading a stored export', async () => {
		const job = await createJob({ name: 'report', consumer_execution: true });
		const url = `${base()}/${job.id}/runs`;
		const who = createTestApi({ bucket, userId: VIEWER });
		const run = await expectOk(await who.request('POST', url), 'jobs.runs.trigger', 201);
		vi.spyOn(who.deps.services.jobRuns, 'readHtml').mockImplementationOnce(async () => {
			await services.projects.updateMemberRole(pid, VIEWER, 'app-user', ACTOR);
			return '<html>private-export</html>';
		});
		const response = await who.request('GET', `${url}/${run.run_id}/html`);
		expect(response.status).toBe(404);
		expect(await response.text()).not.toContain('private-export');
	});

	it('serves run output raw and logs to editors, enveloped 404 when absent', async () => {
		const job = await createJob();
		const queued = await expectOk(
			await request('POST', `${base()}/${job.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		const runPath = `${base()}/${job.id}/runs/${queued.run_id}`;
		await expectError(await request('GET', `${runPath}/html`), 404, 'NO_RUN_OUTPUT');
		await expectError(await request('GET', `${runPath}/logs`), 404, 'NO_RUN_OUTPUT');

		const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
		await services.jobRuns.putOutputs(run, { html: '<html>out</html>', logs: 'line 1' });

		const html = await request('GET', `${runPath}/html`);
		expect(html.status).toBe(200);
		expect(html.headers.get('content-type')).toContain('text/html');
		expect(html.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
		expect(html.headers.get('x-marimohub-run-id')).toBe(queued.run_id);
		expect(await html.text()).toBe('<html>out</html>');
		const outputOnly = await withPat(['app.read']);
		await expectError(await outputOnly('GET', `${runPath}/html`), 404, 'NO_RUN_OUTPUT');

		const viewerHtml = await as(VIEWER)('GET', `${runPath}/html`);
		expect(viewerHtml.status).toBe(404);

		const logs = await request('GET', `${runPath}/logs`);
		expect(logs.status).toBe(200);
		expect(logs.headers.get('content-type')).toContain('text/plain');
		expect(await logs.text()).toBe('line 1');
	});

	it('404s a run under a different job', async () => {
		const a = await createJob({ name: 'a' });
		const b = await createJob({ name: 'b' });
		const run = await expectOk(
			await request('POST', `${base()}/${a.id}/runs`),
			'jobs.runs.trigger',
			201,
		);
		await expectError(
			await request('GET', `${base()}/${b.id}/runs/${run.run_id}`),
			404,
			'NOT_FOUND',
		);
	});

	it('hides jobs of a deleted notebook', async () => {
		const job = await createJob();
		await services.notebooks.deleteNotebook(pid, nid, ACTOR);
		await expectError(await request('GET', `${base()}/${job.id}`), 404, 'NOT_FOUND');
		await expectError(await request('POST', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
	});

	it.each([20, undefined])(
		'bounds and advertises the default queue with setting %s',
		async (limit) => {
			const job = await createJob();
			const api = withLimit(limit);
			const url = `${base()}/${job.id}/runs`;
			for (let i = 0; i < 20; i++) await expectOk(await api('POST', url), 201);
			await expectError(await api('POST', url), 429, 'RESOURCE_EXHAUSTED');
			const capabilities = await expectOk(await api('GET', '/capabilities'), 'capabilities');
			expect(capabilities.jobs.max_queued_runs_per_job).toBe(20);
		},
	);

	it('bounds concurrent manual triggers atomically', async () => {
		const job = await createJob();
		const responses = await Promise.all(
			Array.from({ length: 24 }, async () => request('POST', `${base()}/${job.id}/runs`)),
		);
		expect(responses.filter((response) => response.status === 201)).toHaveLength(20);
		expect(responses.filter((response) => response.status === 429)).toHaveLength(4);
		expect(await expectPage(await request('GET', `${base()}/${job.id}/runs`))).toHaveLength(20);
	});

	it('accepts a 100-run burst across API replicas and replays at capacity', async () => {
		const replicas = [withLimit(100), withLimit(100)];
		const job = await createJob();
		const url = `${base()}/${job.id}/runs`;
		const responses = await Promise.all(
			Array.from({ length: 100 }, async (_, i) =>
				replicas[i % 2]('POST', url, undefined, { 'idempotency-key': `burst-${i}` }),
			),
		);
		const runs = await Promise.all(
			responses.map((response) => expectOk(response, 'jobs.runs.trigger', 201)),
		);
		expect(new Set(runs.map((run) => run.run_id)).size).toBe(100);
		expect(runs.every((run) => run.status === 'queued')).toBe(true);
		await expectError(await replicas[0]('POST', url), 429, 'RESOURCE_EXHAUSTED');
		const replay = await expectOk(
			await replicas[1]('POST', url, undefined, {
				'idempotency-key': 'burst-0',
			}),
			'jobs.runs.trigger',
			201,
		);
		expect(replay.run_id).toBe(runs[0].run_id);
		await expectOk(await replicas[0]('POST', `${url}/${runs[0].run_id}/cancel`));
		await expectOk(await replicas[1]('POST', url), 201);
		const capabilities = await expectOk(await replicas[0]('GET', '/capabilities'), 'capabilities');
		expect(capabilities.jobs.max_queued_runs_per_job).toBe(100);
	}, 30_000);

	describe('queue admission boundaries', () => {
		it.each(['marker', 'record', 'malformed'] as const)(
			'rejects new work without losing accepted requests when a run has an invalid %s',
			async (kind) => {
				const job = await createJob();
				const url = `${base()}/${job.id}/runs`;
				const headers = { 'idempotency-key': 'accepted' };
				const accepted = await expectOk(
					await request('POST', url, undefined, headers),
					'jobs.runs.trigger',
					201,
				);
				const rid = RunId.parse(accepted.run_id);
				const key =
					kind === 'marker'
						? paths.jobRunMarker(pid, rid)
						: paths.project(pid).notebook(nid).job(job.id).run(rid).record;
				const original = await (await bucket.get(key))!.text();
				const broken = kind === 'malformed' ? '{' : original.replace(rid, createRunId());
				await bucket.put(key, broken);

				await expectError(await request('POST', url), 503, 'SERVICE_UNAVAILABLE');
				await bucket.put(key, original);
				const replay = await expectOk(
					await request('POST', url, undefined, headers),
					'jobs.runs.trigger',
					201,
				);
				expect(replay.run_id).toBe(rid);
				expect(await expectPage(await request('GET', url))).toHaveLength(1);
				await expectOk(await request('POST', url), 201);
			},
		);

		it('preserves queued runs when the limit decreases and admits again only below it', async () => {
			const job = await createJob();
			const url = `${base()}/${job.id}/runs`;
			const high = withLimit(3);
			const runs = [];
			for (let i = 0; i < 3; i++)
				runs.push(await expectOk(await high('POST', url), 'jobs.runs.trigger', 201));
			const low = withLimit(1);
			await expectError(await low('POST', url), 429, 'RESOURCE_EXHAUSTED');
			expect(
				(await expectPage(await low('GET', url), 'jobs.runs.list')).every(
					(run) => run.status === 'queued',
				),
			).toBe(true);
			for (const run of runs) {
				await expectError(await low('POST', url), 429, 'RESOURCE_EXHAUSTED');
				await expectOk(await low('POST', `${url}/${run.run_id}/cancel`));
			}
			expect((await expectOk(await low('POST', url), 'jobs.runs.trigger', 201)).status).toBe(
				'queued',
			);
		});

		it('counts scheduled runs and delayed retries while isolating each job queue', async () => {
			const job = await createJob();
			const other = await createJob({ name: 'other' });
			const definition = await services.jobs.getJob(pid, nid, job.id);
			const scheduled = await services.jobRuns.enqueue({
				job: definition,
				trigger: 'schedule',
				timeoutSeconds: 60,
				scheduledFor: new Date().toISOString(),
			});
			await services.jobRuns.enqueue({
				job: definition,
				trigger: 'schedule',
				timeoutSeconds: 60,
				retryOf: scheduled.run_id,
				eligibleAt: new Date(Date.now() + 60_000).toISOString(),
			});
			const limited = withLimit(1);
			const url = `${base()}/${job.id}/runs`;
			await expectError(await limited('POST', url), 429, 'RESOURCE_EXHAUSTED');
			await expectOk(await limited('POST', `${base()}/${other.id}/runs`), 201);
			await expectOk(await limited('POST', `${url}/${scheduled.run_id}/cancel`));
			await expectError(await limited('POST', url), 429, 'RESOURCE_EXHAUSTED');
		});

		it.each([
			['provisioning', ['provision']],
			['running', ['provision', 'start']],
			['failed', ['provision', 'fail']],
			['timed_out', ['provision', 'timeout']],
			['cancelled', ['provision', 'cancel']],
			['succeeded', ['provision', 'start', 'succeed']],
		] as const)(
			'excludes %s runs even before their markers are cleaned up',
			async (status, events) => {
				const job = await createJob();
				const limited = withLimit(1);
				const url = `${base()}/${job.id}/runs`;
				const accepted = await expectOk(await limited('POST', url), 'jobs.runs.trigger', 201);
				const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(accepted.run_id));
				for (const event of events) await services.jobRuns.transition(run, event);
				expect(
					(await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(run.run_id))).status,
				).toBe(status);
				expect(await bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
				expect((await expectOk(await limited('POST', url), 'jobs.runs.trigger', 201)).status).toBe(
					'queued',
				);
				await expectError(await limited('POST', url), 429, 'RESOURCE_EXHAUSTED');
			},
		);

		it('does not consume an idempotency key on overload and serializes duplicate retries', async () => {
			const job = await createJob();
			const url = `${base()}/${job.id}/runs`;
			const limited = withLimit(1);
			const accepted = await expectOk(await limited('POST', url), 'jobs.runs.trigger', 201);
			const headers = { 'idempotency-key': 'retry-after-overload' };
			await expectError(await limited('POST', url, undefined, headers), 429, 'RESOURCE_EXHAUSTED');
			await expectOk(await limited('POST', `${url}/${accepted.run_id}/cancel`));
			const responses = await Promise.all(
				Array.from({ length: 8 }, async () => withLimit(1)('POST', url, undefined, headers)),
			);
			const retries = await Promise.all(
				responses.map((response) => expectOk(response, 'jobs.runs.trigger', 201)),
			);
			expect(new Set(retries.map((run) => run.run_id)).size).toBe(1);
			expect(retries[0].run_id).not.toBe(accepted.run_id);
			expect(await expectPage(await limited('GET', url))).toHaveLength(2);
		});
	});

	it('advertises the job limits on capabilities', async () => {
		const capabilities = await expectOk(await request('GET', '/capabilities'), 'capabilities');
		expect(capabilities.jobs).toEqual({
			available: true,
			max_per_notebook: 5,
			max_queued_runs_per_job: 20,
			default_timeout_seconds: 1800,
			max_timeout_seconds: 14_400,
			run_retention_days: 30,
		});
	});

	describe('unhappy paths', () => {
		it.each([
			['an empty name', { name: '' }],
			['an over-long name', { name: 'x'.repeat(121) }],
			['a timeout below the minimum', { name: 'x', timeout_seconds: 59 }],
			['a six-field cron', { name: 'x', schedule: { cron: '0 0 0 * * *', timezone: 'UTC' } }],
			['an unknown concurrency policy', { name: 'x', concurrency_policy: 'sometimes' }],
			[
				'duplicate notification events',
				{ name: 'x', notifications: { on: ['failure', 'failure'] } },
			],
			['a parameter key that is not flag-safe', { name: 'x', parameters: { '1abc': 'v' } }],
			[
				'too many parameters',
				{
					name: 'x',
					parameters: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, 'v'])),
				},
			],
			['too many retries', { name: 'x', retry: { max_retries: 6 } }],
			['an unknown field', { name: 'x', color: 'red' }],
		])('rejects a create with %s', async (_label, body) => {
			await expectError(await request('POST', base(), body), 422, 'VALIDATION_ERROR');
			expect(await expectPage(await request('GET', base()))).toEqual([]);
		});

		it('rejects an empty or invalid update and leaves the job untouched', async () => {
			const job = await createJob();
			await expectError(await request('PATCH', `${base()}/${job.id}`, {}), 422, 'VALIDATION_ERROR');
			await expectError(
				await request('PATCH', `${base()}/${job.id}`, {
					schedule: { cron: 'nope', timezone: 'UTC' },
				}),
				422,
				'VALIDATION_ERROR',
			);
			await expectError(
				await request('PATCH', `${base()}/${job.id}`, { timeout_seconds: 10 }),
				422,
				'VALIDATION_ERROR',
			);
			expect(await expectOk(await request('GET', `${base()}/${job.id}`))).toEqual(job);
		});

		it('404s unknown ids and 422s malformed ones', async () => {
			const job = await createJob();
			await expectError(await request('GET', `${base()}/job-0000000000000000`), 404, 'NOT_FOUND');
			await expectError(await request('GET', `${base()}/not-a-job`), 422, 'VALIDATION_ERROR');
			await expectError(
				await request('GET', `${base()}/${job.id}/runs/run_00000000000000000000000000`),
				404,
				'NOT_FOUND',
			);
			await expectError(
				await request('GET', `${base()}/${job.id}/runs/nope`),
				422,
				'VALIDATION_ERROR',
			);
			await expectError(
				await request('DELETE', `${base()}/job-0000000000000000`, undefined, {
					'if-match': '2000-01-01T00:00:00.000Z',
				}),
				404,
				'NOT_FOUND',
			);
			await expectError(
				await request('POST', `${base()}/job-0000000000000000/runs`),
				404,
				'NOT_FOUND',
			);
		});

		it('rejects invalid per-run parameter overrides without enqueueing', async () => {
			const job = await createJob();
			await expectError(
				await request('POST', `${base()}/${job.id}/runs`, { parameters: { 'bad key': 'v' } }),
				422,
				'VALIDATION_ERROR',
			);
			await expectError(
				await request('POST', `${base()}/${job.id}/runs`, { extra: true }),
				422,
				'VALIDATION_ERROR',
			);
			expect(await expectPage(await request('GET', `${base()}/${job.id}/runs`))).toEqual([]);
		});

		it('a per-run parameter override does not change the stored job', async () => {
			const job = await createJob({ name: 'p', parameters: { a: '1' } });
			await expectOk(
				await request('POST', `${base()}/${job.id}/runs`, { parameters: { a: '2' } }),
				201,
			);
			expect(
				(await expectOk(await request('GET', `${base()}/${job.id}`), 'jobs.get')).parameters,
			).toEqual({ a: '1' });
		});

		it('masks reads as 404 and denies writes 403 for a non-member under a members-only default role', async () => {
			const job = await createJob();
			const stranger = as(uid('stranger'));
			await expectError(await stranger('GET', base()), 404, 'NOT_FOUND');
			await expectError(await stranger('GET', `${base()}/${job.id}`), 404, 'NOT_FOUND');
			await expectError(await stranger('GET', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
			// Writes take the editor gate first — the same 403 every notebook write route gives.
			await expectError(await stranger('POST', base(), { name: 'x' }), 403, 'FORBIDDEN');
			await expectError(await stranger('POST', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
		});

		it('404s once the project is soft-deleted', async () => {
			const job = await createJob();
			await services.projects.deleteProject(pid, ACTOR);
			await expectError(await request('GET', base()), 404, 'NOT_FOUND');
			await expectError(await request('POST', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
		});

		it('replays a create with the same Idempotency-Key instead of creating twice', async () => {
			const headers = { 'idempotency-key': 'create-1' };
			const a = await expectOk(
				await request('POST', base(), { name: 'once' }, headers),
				'jobs.create',
				201,
			);
			const b = await expectOk(
				await request('POST', base(), { name: 'once' }, headers),
				'jobs.create',
				201,
			);
			expect(b.id).toBe(a.id);
			expect(await expectPage(await request('GET', base()))).toHaveLength(1);
		});

		it('still cancels when the sandbox destroy fails', async () => {
			const job = await createJob();
			const queued = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
			await services.jobRuns.transition(run, 'provision', () => ({
				sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
			}));
			const failingCompute: SandboxProvider = {
				create: () =>
					({
						destroy: async () => {
							throw new Error('provider down');
						},
					}) as never,
				proxy: async () => null,
			};
			const api = createTestApi({ bucket, compute: failingCompute });
			const cancelled = await expectOk(
				await api.request('POST', `${base()}/${job.id}/runs/${queued.run_id}/cancel`),
				'jobs.runs.cancel',
			);
			expect(cancelled.status).toBe('cancelled');
		});

		it('pages run history through the cursor', async () => {
			const job = await createJob();
			const ids: string[] = [];
			for (let i = 0; i < 3; i++) {
				ids.push(
					(
						await expectOk(
							await request('POST', `${base()}/${job.id}/runs`),
							'jobs.runs.trigger',
							201,
						)
					).run_id,
				);
			}
			const first = await expectOk(
				await request('GET', `${base()}/${job.id}/runs?limit=2`),
				'jobs.runs.list',
			);
			expect(first.items.map((r) => r.run_id)).toEqual([ids[2], ids[1]]);
			const second = await expectOk(
				await request(
					'GET',
					`${base()}/${job.id}/runs?limit=2&cursor=${encodeURIComponent(first.next_cursor!)}`,
				),
				'jobs.runs.list',
			);
			expect(second.items.map((r) => r.run_id)).toEqual([ids[0]]);
			expect(second.next_cursor).toBeNull();
			await expectError(await request('GET', `${base()}/${job.id}/runs?cursor=garbage`), 400);
		});

		it('404s output and logs of a run under another job', async () => {
			const a = await createJob({ name: 'a' });
			const b = await createJob({ name: 'b' });
			const run = await expectOk(
				await request('POST', `${base()}/${a.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			await expectError(
				await request('GET', `${base()}/${b.id}/runs/${run.run_id}/html`),
				404,
				'NOT_FOUND',
			);
			await expectError(
				await request('GET', `${base()}/${b.id}/runs/${run.run_id}/logs`),
				404,
				'NOT_FOUND',
			);
		});

		it('keeps the notebook’s other jobs when one is deleted', async () => {
			const a = await createJob({ name: 'a' });
			const b = await createJob({ name: 'b' });
			await expectOk(
				await request('DELETE', `${base()}/${a.id}`, undefined, {
					'if-match': a.updated_at,
				}),
			);
			expect(
				(await expectPage(await request('GET', base()), 'jobs.list')).map((j) => j.id),
			).toEqual([b.id]);
		});

		it('advertises custom job limits on capabilities', async () => {
			const api = createTestApi({
				bucket,
				deps: {
					jobs: {
						...DEFAULT_JOBS_CONFIG,
						maxPerNotebook: undefined,
						defaultTimeoutMs: 600_000 as never,
						runRetentionMs: (7 * 24 * 3_600_000) as never,
					},
				},
			});
			const capabilities = await expectOk(
				await api.request('GET', '/capabilities'),
				'capabilities',
			);
			expect(capabilities.jobs).toMatchObject({
				max_per_notebook: null,
				default_timeout_seconds: 600,
				run_retention_days: 7,
			});
		});
	});

	describe('when jobs are off', () => {
		it('answers 404 on the whole surface and advertises the feature as unavailable', async () => {
			const job = await createJob();
			const off = createTestApi({ bucket, deps: { jobs: undefined } }).request;
			await expectError(await off('GET', base()), 404, 'NOT_FOUND');
			await expectError(await off('POST', base(), { name: 'x' }), 404, 'NOT_FOUND');
			await expectError(await off('POST', `${base()}/${job.id}/runs`), 404, 'NOT_FOUND');
			await expectError(
				await off('GET', `${base()}/${job.id}/runs/run_01HXYZ33333RSTUVWXYZABCDEF/logs`),
				404,
				'NOT_FOUND',
			);
			const capabilities = await expectOk(await off('GET', '/capabilities'), 'capabilities');
			expect(capabilities.jobs).toEqual({
				available: false,
				max_per_notebook: null,
				max_queued_runs_per_job: null,
				default_timeout_seconds: null,
				max_timeout_seconds: null,
				run_retention_days: null,
			});
		});

		it('drops the job alert kinds from the selectable project-alert kinds', async () => {
			const projectAlerts = {
				store: {} as never,
				dispatcher: { dispatch: async () => {} } as never,
				maxDestinations: 10,
			};
			const on = createTestApi({ bucket, deps: { projectAlerts } }).request;
			const off = createTestApi({ bucket, deps: { projectAlerts, jobs: undefined } }).request;
			const onKinds = (await expectOk(await on('GET', '/capabilities'), 'capabilities'))
				.project_alerts.selectable_kinds as string[];
			const offKinds = (await expectOk(await off('GET', '/capabilities'), 'capabilities'))
				.project_alerts.selectable_kinds as string[];
			expect(onKinds).toContain('job.run.failed');
			expect(offKinds.some((kind) => kind.startsWith('job.'))).toBe(false);
			expect(offKinds).toEqual(onKinds.filter((kind) => !kind.startsWith('job.')));
		});
	});

	describe('integration with deletes and provenance', () => {
		it('cancels the notebook’s active runs and destroys their sandboxes when the notebook is deleted', async () => {
			const job = await createJob();
			const queued = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const active = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(active.run_id));
			await services.jobRuns.transition(run, 'provision', () => ({
				sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
			}));

			await expectOk(await request('DELETE', `/projects/${pid}/notebooks/${nid}`));

			expect(destroyed).toEqual(['sb-0123456789abcdef']);
			expect((await services.jobRuns.listActive()).map(({ run }) => run?.status)).toEqual([
				'cancelled',
				'cancelled',
			]);
			for (const id of [queued.run_id, active.run_id]) {
				expect((await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(id))).status).toBe(
					'cancelled',
				);
			}
		});

		it('cancels every notebook’s runs when the project is deleted', async () => {
			const job = await createJob();
			const queued = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			await expectOk(await request('DELETE', `/projects/${pid}`));
			expect(
				(await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id))).status,
			).toBe('cancelled');
			expect((await services.jobRuns.listActive()).map(({ run }) => run?.status)).toEqual([
				'cancelled',
			]);
		});

		it('continues cleanup after a partially failed notebook-run cancellation', async () => {
			const job = await createJob();
			const first = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const second = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const firstRun = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(first.run_id));
			const secondRun = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(second.run_id));
			await services.jobRuns.transition(firstRun, 'provision', () => ({
				sandbox_id: SandboxId.parse('sb-0123456789abcdef'),
			}));
			await services.jobRuns.transition(secondRun, 'provision', () => ({
				sandbox_id: SandboxId.parse('sb-1234567890abcdef'),
			}));

			const api = createTestApi({ bucket, compute });
			vi.spyOn(api.deps.services.jobRuns, 'cancelRunsOfNotebook').mockImplementationOnce(
				async (_projectId, _notebookId, actor) => {
					await api.deps.services.jobRuns.cancel(firstRun, actor);
					throw new Error('bucket write failed');
				},
			);

			await expectOk(await api.request('DELETE', `/projects/${pid}/notebooks/${nid}`));

			expect(new Set(destroyed)).toEqual(new Set(['sb-0123456789abcdef', 'sb-1234567890abcdef']));
			for (const runId of [first.run_id, second.run_id]) {
				expect((await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(runId))).status).toBe(
					'cancelled',
				);
			}
			const events = await services.events.getEvents(new Date().toISOString().slice(0, 10));
			expect(
				events.filter(
					(event) =>
						event.event === 'job.run.finish' &&
						[first.run_id, second.run_id].includes(event.run_id as string),
				),
			).toHaveLength(2);
		});

		it('exposes the image and compute profile a run provisioned with', async () => {
			const job = await createJob();
			const queued = await expectOk(
				await request('POST', `${base()}/${job.id}/runs`),
				'jobs.runs.trigger',
				201,
			);
			const run = await services.jobRuns.getRun(pid, nid, job.id, RunId.parse(queued.run_id));
			await services.jobRuns.transition(run, 'provision', () => ({
				image: 'ghcr.io/org/gpu:1',
				compute_profile: 'large',
				compute_resources: { cpu: 4, memory_bytes: 8_000_000, gpu: 'A100' },
			}));
			const read = await expectOk(
				await request('GET', `${base()}/${job.id}/runs/${queued.run_id}`),
				'jobs.runs.get',
			);
			expect(read).toMatchObject({
				image: 'ghcr.io/org/gpu:1',
				compute_profile: 'large',
				compute_resources: { cpu: 4, memory_bytes: 8_000_000, gpu: 'A100' },
			});
		});
	});

	it('does not replay a job create across notebooks with the same Idempotency-Key', async () => {
		const nid2 = (
			await services.notebooks.createNotebook(
				pid,
				{ title: 'two', description: '', code: 'import marimo' },
				ACTOR,
			)
		).id;
		const headers = { 'idempotency-key': 'job-create-1' };
		const first = await expectOk(
			await request('POST', base(), { name: 'nightly' }, headers),
			'jobs.create',
			201,
		);
		expect(first.notebook_id).toBe(nid);

		const second = await expectOk(
			await request('POST', base(nid2), { name: 'nightly' }, headers),
			'jobs.create',
			201,
		);
		expect(second.notebook_id).toBe(nid2);
		expect(second.id).not.toBe(first.id);
		expect(
			(await expectPage(await request('GET', base(nid2)), 'jobs.list')).map((j) => j.id),
		).toEqual([second.id]);
	});

	it('does not replay a run trigger across jobs with the same Idempotency-Key', async () => {
		const jobA = await expectOk(await request('POST', base(), { name: 'a' }), 'jobs.create', 201);
		const jobB = await expectOk(await request('POST', base(), { name: 'b' }), 'jobs.create', 201);
		const headers = { 'idempotency-key': 'trigger-1' };
		const runA = await expectOk(
			await request('POST', `${base()}/${jobA.id}/runs`, undefined, headers),
			'jobs.runs.trigger',
			201,
		);
		expect(runA.job_id).toBe(jobA.id);

		const runB = await expectOk(
			await request('POST', `${base()}/${jobB.id}/runs`, undefined, headers),
			'jobs.runs.trigger',
			201,
		);
		expect(runB.job_id).toBe(jobB.id);
		expect(runB.run_id).not.toBe(runA.run_id);
		expect(await expectPage(await request('GET', `${base()}/${jobB.id}/runs`))).toHaveLength(1);
	});
});
