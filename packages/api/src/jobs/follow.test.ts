import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeAuthenticators, createServices, SandboxId } from '@marimo-hub/core';
import type {
	AuthCredential,
	ExecResult,
	JobRun,
	NotebookId,
	ProjectId,
	SandboxProvider,
	UserId,
	ViewerMode,
} from '@marimo-hub/core';
import {
	ACTOR,
	SOURCE_MARKER,
	localResourceSecurity,
	makeFakeSandbox,
	makeSubjectContext,
	uid,
} from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { DEFAULT_JOBS_CONFIG } from '../context';
import type { ApiDeps } from '../context';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { RUN_FOLLOW_PATH } from './follow';

const VIEWER = uid('viewer-1');
const EDITOR = uid('editor-1');
const WORKDIR = '/workspace';
const SANDBOX = SandboxId.parse('sb-0123456789abcdef');
const SHELL = `<script type="module" src="https://example.org/assets/index.js"></script>
<script>Object.defineProperty(window,"__MARIMO_MOUNT_CONFIG__", {value:Object.freeze({
"version":"0.26.0","notebook":{"version":"1","cells":[{"id":"cell1","code":"private-shell"}]},"session":null,
"runtimeConfig": [{"url": "https://marimohub-follow.invalid/runtime", "authToken": "marimohub-follow-token"}]})});</script>`;

describe('following a live run', () => {
	let bucket: MemoryBucket;
	let services: ReturnType<typeof createServices>;
	let pid: ProjectId;
	let nid: NotebookId;
	let jid: string;
	/** Replies the in-sandbox follow client gives, in order; the last one repeats. */
	let batches: string[];
	let cursors: string[];
	let attached: unknown[];
	let compute: SandboxProvider;
	/** Overrides the in-sandbox follow client for one test. */
	let exec: ((command: string) => Promise<ExecResult>) | undefined;
	/** With a faked clock, the relay's own sleeps move it forward; the 15 s ping does not. */
	let sleepsAdvanceClock: boolean;

	const api = (
		userId: UserId = ACTOR,
		liveRuns = true,
		credential?: AuthCredential,
		viewerMode: ViewerMode = 'static',
	) =>
		createTestApi({
			bucket,
			userId,
			subject: credential && { credential },
			compute,
			deps: {
				policy: { viewerMode },
				jobs: {
					...DEFAULT_JOBS_CONFIG,
					liveRuns: liveRuns ? { signingSecret: 'secret' } : undefined,
				},
				sandbox: { appBaseUrl: 'https://hub.example/' } as never,
				sleep: async (ms, signal) => {
					signal?.throwIfAborted();
					if (sleepsAdvanceClock && ms !== 15_000) vi.setSystemTime(Date.now() + ms);
					await new Promise((resolve) => setTimeout(resolve, 1));
					signal?.throwIfAborted();
				},
			},
		});

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		services = createServices(bucket);
		batches = ['{"gone": true}'];
		cursors = [];
		attached = [];
		const { instance } = makeFakeSandbox({
			files: {
				[`${WORKDIR}/__marimo__/.job_follow.html`]: SHELL,
				[`${WORKDIR}/__marimo__/.job_snapshot.ndjson`]: SOURCE_MARKER,
				[`${WORKDIR}/__marimo__/.job_events.ndjson`]: SOURCE_MARKER,
			},
		});
		exec = undefined;
		sleepsAdvanceClock = false;
		instance.exec = async (command) => {
			cursors.push(/ '([^']*)'(?: outputs| rendered)?$/.exec(command)?.[1] ?? '?');
			if (exec) return exec(command);
			const stdout = batches.length > 1 ? batches.shift()! : batches[0];
			return { success: true, stdout, stderr: '' };
		};
		compute = {
			create: () => {
				throw new Error('following must not create a sandbox');
			},
			connectExisting: (id, options) => {
				attached.push([id, options]);
				return instance;
			},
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
		const job = await services.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
		jid = job.id;
	});

	async function liveRun(
		live = true,
		options: { triggeredBy?: UserId; deadlineMs?: number; reconnectReference?: string | null } = {},
	): Promise<JobRun> {
		const job = await services.jobs.getJob(pid, nid, jid as never);
		const queued = await services.jobRuns.enqueue({
			job,
			trigger: 'manual',
			triggeredBy: options.triggeredBy ?? ACTOR,
			timeoutSeconds: 900,
		});
		const provisioned = await services.jobRuns.transition(queued, 'provision', () => ({
			sandbox_id: SANDBOX,
			deadline_at: new Date(Date.now() + (options.deadlineMs ?? 900_000)).toISOString(),
		}));
		const reference = options.reconnectReference === null ? {} : { reconnect_reference: 'ref-1' };
		return (
			await services.jobRuns.transition(provisioned.run, 'start', () =>
				live ? { live: { workdir: WORKDIR }, ...reference } : {},
			)
		).run;
	}

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	const events = (...items: { event: string; id?: string; data: string }[]) =>
		JSON.stringify({ events: items });
	const until = async (condition: () => boolean) => {
		while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1));
	};
	const body = (response: Response) => response.text();

	const runPath = (run: JobRun) =>
		`/projects/${pid}/notebooks/${nid}/jobs/${jid}/runs/${run.run_id}`;
	const followPath = (run: JobRun) => `${runPath(run)}/follow`;

	async function view(run: JobRun, who = api(), headers?: Record<string, string>) {
		const response = await who.request('POST', followPath(run), undefined, headers);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		const data = await expectOk(response, 'jobs.runs.follow');
		const token = /"authToken":\s*"([^"]+)"/.exec(data.html)?.[1];
		expect(token).toMatch(/^mhub_follow_/);
		return { ...data, token: token! };
	}

	const stream = (app: ReturnType<typeof api>['app'], token: string, headers = {}) =>
		app.request(`${RUN_FOLLOW_PATH}/sse?session_id=s1`, {
			headers: { Authorization: `Bearer ${token}`, ...headers },
		});

	describe('host dashboard outputs', () => {
		const path = (run: JobRun) =>
			`/api/host/v1/notebooks/${pid}:${nid}/jobs/${jid}/runs/${run.run_id}/outputs`;
		const headers = { Authorization: 'Bearer dashboard', 'Last-Event-ID': 'e:0' };
		const subscribe = (app: ReturnType<typeof api>['app'], run: JobRun) =>
			app.request(path(run), { headers });
		const dashboard = (
			viewerMode: ViewerMode = 'applications',
			credential: AuthCredential = {
				kind: 'personal-access-token',
				id: 'dashboard',
				grant: { projects: [pid], actions: ['project.read'] },
			},
		) => api(VIEWER, true, credential, viewerMode);

		it.each(['dashboard', 'follow'])('projects chart bundles on the %s stream', async (surface) => {
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const bundle = (data: string) => ({
				event: 'output',
				data: JSON.stringify({
					output: {
						id: 'chart',
						execution_id: 'exec',
						media: { mimetype: 'application/vnd.marimo+mimebundle', data },
					},
				}),
			});
			batches = [
				events(
					bundle('private-invalid'),
					bundle(JSON.stringify({ 'application/vnd.marimo+error': 'private-error' })),
					bundle(
						JSON.stringify({
							'image/png': 'data:image/png;base64,chart',
							'application/vnd.marimo+traceback': 'private-trace',
							__metadata__: { 'image/png': { width: 508, height: 208, source: 'private-code' } },
						}),
					),
					{ event: 'ready', id: 'e:1', data: '{}' },
				),
				'{"gone":true}',
			];
			let response: Response;
			if (surface === 'dashboard') {
				response = await subscribe(dashboard().app, run);
			} else {
				await services.projects.updateMemberRole(pid, VIEWER, 'app-user', ACTOR);
				const who = api(VIEWER);
				const { token } = await view(run, who);
				response = await stream(who.app, token, { 'Last-Event-ID': 'e:0' });
			}
			await services.jobRuns.transition(run, 'succeed');
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).not.toContain('private');
			expect(text.match(/event: output\n/g)).toHaveLength(1);
			expect(text).toContain('data:image/png;base64,chart');
			expect(text).toContain('508');
			expect(text.includes('execution_id')).toBe(surface === 'follow');
			expect(text).toContain('id: e:1');
		});

		it('resumes only rendered media from the viewer’s own live run', async () => {
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const who = dashboard();
			const media = { mimetype: 'text/html', data: '<b>42</b>', source: 'private' };
			const rendered = { id: 'o1', execution_id: 'private', media, operations: ['runtime.run'] };
			batches = [
				events(
					{ event: 'reset', data: '{"reason":"private"}' },
					...[
						'runtime',
						'cell',
						'console',
						'notebook',
						'input',
						'document',
						'execution',
						'variable',
						'out\nput',
					].map((event) => ({ event, data: 'private' })),
					{ event: 'output', data: 'broken' },
					{
						event: 'output',
						data: JSON.stringify({
							output: {
								id: 'trace',
								media: { mimetype: 'application/vnd.marimo+traceback', data: 'private' },
							},
						}),
					},
					{ event: 'output', data: '{"output":{"id":"x","media":{"data":{"code":"private"}}}}' },
					{ event: 'output', data: JSON.stringify({ output: rendered, request_id: 'private' }) },
					{ event: 'ready', id: 'e:1', data: '{"runtime":"private"}' },
					{ event: 'output', id: 'e:2', data: '{"output":{"id":"o1","media":null}}' },
					{ event: 'output.removed', id: 'e:3', data: '{"id":"o1","code":"private"}' },
				),
				'{"gone":true}',
			];
			const response = await who.app.request(`${path(run)}?kinds=cell,runtime`, { headers });
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/event-stream');
			await services.jobRuns.transition(run, 'succeed');
			expect(await response.text()).toBe(
				'event: reset\ndata: {}\n\n' +
					'event: output\ndata: {"output":{"id":"o1","media":{"mimetype":"text/html","data":"<b>42</b>"}}}\n\n' +
					'id: e:1\nevent: ready\ndata: {}\n\n' +
					'id: e:2\nevent: output\ndata: {"output":{"id":"o1","media":null}}\n\n' +
					'id: e:3\nevent: output.removed\ndata: {"id":"o1"}\n\n',
			);
			expect(cursors).toEqual(['e:0', 'e:3']);
			expect(attached).toEqual([[SANDBOX, { reconnectReference: 'ref-1' }]]);
		});

		it('rejects static viewers, other runs, invalid scopes and non-read requests before connecting', async () => {
			const other = await liveRun();
			const { app } = dashboard();
			expect((await subscribe(app, other)).status).toBe(404);
			await services.jobRuns.transition(other, 'succeed');
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const url = path(run);
			expect((await app.request(url)).status).toBe(401);
			expect((await dashboard('static').app.request(url, { headers })).status).toBe(404);
			const denied = dashboard('applications', {
				kind: 'personal-access-token',
				id: 'limited',
				grant: { projects: [pid], actions: ['session.attach'] },
			});
			expect((await denied.app.request(url, { headers })).status).toBe(403);
			for (const method of ['POST', 'PATCH', 'DELETE', 'HEAD'])
				expect((await app.request(url, { headers, method })).status).toBe(404);
			for (const invalid of [
				url.replace(nid, `${nid}:sess-0123456789abcdef`),
				url.replace(jid, 'bad'),
				url.replace(run.run_id, 'bad'),
			])
				expect((await app.request(invalid, { headers })).status).toBe(404);
			expect(
				(await app.request(`${url.split('/jobs/')[0]}/events?kinds=output`, { headers })).status,
			).toBe(403);
			await services.jobRuns.transition(run, 'succeed');
			expect((await app.request(url, { headers })).status).toBe(409);
			expect(attached).toEqual([]);
		});

		it('does not fall back to starting compute when live runs or reconnection are unavailable', async () => {
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const disabled = api(
				VIEWER,
				false,
				{ kind: 'personal-access-token', id: 'disabled' },
				'applications',
			);
			expect((await subscribe(disabled.app, run)).status).toBe(409);
			compute = { ...compute, connectExisting: undefined };
			expect((await subscribe(dashboard().app, run)).status).toBe(409);
			expect(attached).toEqual([]);
		});

		it.each(['credential', 'run'] as const)(
			'stops at the exact %s deadline even inside the recheck interval',
			async (deadline) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				const run = await liveRun(true, {
					triggeredBy: VIEWER,
					deadlineMs: deadline === 'run' ? 1000 : 60000,
				});
				const { app } = dashboard('applications', {
					kind: 'personal-access-token',
					id: 'short-lived',
					expiresAt: new Date(
						Date.now() + (deadline === 'credential' ? 1000 : 60000),
					).toISOString(),
				});
				exec = async () => {
					vi.setSystemTime(Date.now() + 1000);
					return {
						success: true,
						stdout: events({
							event: 'output',
							id: 'e:1',
							data: '{"output":{"id":"late","media":null}}',
						}),
						stderr: '',
					};
				};
				const response = await subscribe(app, run);
				expect(response.status).toBe(200);
				expect(await response.text()).toBe('');
				expect(cursors).toEqual(['e:0']);
				expect((await subscribe(app, run)).status).toBe(deadline === 'credential' ? 401 : 409);
				expect(attached).toHaveLength(1);
			},
		);

		it('rejects a run under a different valid job and a private editor ID', async () => {
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const job = await services.jobs.createJob(pid, nid, { name: 'other' }, ACTOR);
			const session = await services.sessions.createSession({
				project_id: pid,
				notebook_id: nid,
				user_id: ACTOR,
				mode: 'edit',
				ephemeral: true,
			});
			const { app } = dashboard();
			for (const url of [
				path(run).replace(jid, job.id),
				path(run).replace(nid, `${nid}:${session.session_id}`),
			]) {
				expect((await app.request(url, { headers })).status).toBe(404);
			}
			expect(attached).toEqual([]);
		});

		it('refuses a new stream after another replica suspends a previously authorized viewer', async () => {
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const { app } = dashboard();
			const response = await subscribe(app, run);
			expect(response.status).toBe(200);
			await response.body!.cancel();
			await services.identities.setSuspension(VIEWER, true);
			expect((await subscribe(app, run)).status).toBe(404);
			expect(attached).toHaveLength(1);
		});

		it.each([
			'membership',
			'credential',
			'labels',
			'suspension',
			'identity',
			'run status',
		] as const)('discards a delayed batch after a change in %s', async (reason) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const run = await liveRun(true, { triggeredBy: VIEWER });
			const who = dashboard('ephemeral-sandbox');
			exec = async () => {
				if (reason === 'suspension') await services.identities.setSuspension(VIEWER, true);
				if (reason === 'identity')
					vi.spyOn(who.deps.authenticator, 'authenticate').mockResolvedValue({
						id: EDITOR,
						email: 'editor@example.com',
						credential: { kind: 'personal-access-token', id: 'new-user' },
					});
				if (reason === 'run status') await services.jobRuns.transition(run, 'succeed');
				if (reason === 'membership') await services.projects.removeMember(pid, VIEWER, ACTOR);
				if (reason === 'credential')
					vi.spyOn(who.deps.authenticator, 'authenticate').mockResolvedValue(null);
				if (reason === 'labels')
					await services.notebooks.setSecurityLabels(
						pid,
						nid,
						{ classification: 'SECRET', compartments: [] },
						ACTOR,
					);
				vi.setSystemTime(Date.now() + 11_000);
				return {
					success: true,
					stdout: events({ event: 'ready', id: 'e:1', data: '{}' }),
					stderr: '',
				};
			};
			const response = await subscribe(who.app, run);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe('');
			expect(cursors).toEqual(['e:0']);
		});
	});

	it('advertises follow for output readers on live, attachable deployments without touching compute', async () => {
		const run = await liveRun(true, { triggeredBy: VIEWER });
		const url = followPath(run).replace('/follow', '');
		for (const [reader, follow] of [
			[api(EDITOR), true],
			[api(VIEWER), true],
			[api(EDITOR, false), false],
		] as const) {
			const detail = await expectOk(await reader.request('GET', url), 'jobs.runs.get');
			expect(detail.actions?.follow).toBe(follow);
		}
		const expired = await liveRun(true, { deadlineMs: -1000 });
		const expiredUrl = followPath(expired).replace('/follow', '');
		expect(
			(await expectOk(await api(EDITOR).request('GET', expiredUrl), 'jobs.runs.get')).actions
				?.follow,
		).toBe(false);
		compute = { ...compute, connectExisting: undefined };
		expect(
			(await expectOk(await api(EDITOR).request('GET', url), 'jobs.runs.get')).actions?.follow,
		).toBe(false);
		expect(attached).toEqual([]);
	});

	it('marks a live run and binds its view to this deployment and a private token', async () => {
		const run = await liveRun();
		const who = api();

		expect((await expectOk(await who.request('GET', runPath(run)), 'jobs.runs.get')).live).toBe(
			true,
		);
		const { html, expires_at, token } = await view(run, who);

		expect(html).toContain('"url": "https://hub.example/api/run-follow/v1"');
		expect(html).not.toContain('marimohub-follow');
		expect(html).not.toContain(SOURCE_MARKER);
		expect(Date.parse(expires_at)).toBeLessThanOrEqual(Date.parse(run.deadline_at!));
		expect(Date.parse(expires_at)).toBeGreaterThan(Date.now());
		expect(attached).toEqual([[SANDBOX, { reconnectReference: 'ref-1' }]]);
		// The frame runs notebook-authored scripts; the token must not reveal who is watching.
		expect(
			Buffer.from(token.slice('mhub_follow_'.length), 'base64url').toString('latin1'),
		).not.toContain(ACTOR);
	});

	it('offers the view to editors and the triggering user only', async () => {
		const run = await liveRun();

		await expectOk(await api(EDITOR).request('POST', followPath(run)));
		await expectError(await api(VIEWER).request('POST', followPath(run)), 404);
	});

	it.each([
		['the run does not execute under a marimo host', async () => liveRun(false), true],
		['live runs are off', async () => liveRun(), false],
	] as const)('answers RUN_NOT_FOLLOWABLE when %s', async (_name, make, liveRuns) => {
		const run = await make();

		await expectError(
			await api(ACTOR, liveRuns).request('POST', followPath(run)),
			409,
			'RUN_NOT_FOLLOWABLE',
		);

		expect(attached).toEqual([]);
	});

	it('answers RUN_NOT_FOLLOWABLE for a finished run and before the host serves a view', async () => {
		const run = await liveRun();
		const { instance } = makeFakeSandbox();
		compute = { ...compute, connectExisting: () => instance };
		await expectError(await api().request('POST', followPath(run)), 409, 'RUN_NOT_FOLLOWABLE');

		const finished = await services.jobRuns.transition(run, 'succeed');
		await expectError(
			await api().request('POST', followPath(finished.run)),
			409,
			'RUN_NOT_FOLLOWABLE',
		);
	});

	it('relays the stream read-only, resumes from the last cursor, and ends with the run', async () => {
		const run = await liveRun();
		const who = api();
		const { token } = await view(run, who);
		batches = [
			JSON.stringify({
				events: [
					{
						event: 'notebook',
						data: '{"notebook":{"id":"nb-1","operations":["runtime.run","notebook.edit"]}}',
					},
					{ event: 'ready', id: 'e:1', data: '{}' },
				],
			}),
			JSON.stringify({
				events: [{ event: 'output', id: 'e:2', data: '{"output":{"value":NaN}}' }],
			}),
			'{"gone": true}',
		];
		const finishing = (async () => {
			while (batches.length > 1) await new Promise((resolve) => setTimeout(resolve, 1));
			await services.jobRuns.transition(run, 'succeed');
		})();

		const response = await stream(who.app, token);
		const text = await response.text();
		await finishing;

		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('text/event-stream');
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(text).toBe(
			'event: notebook\ndata: {"notebook":{"id":"nb-1","operations":[]}}\n\n' +
				'id: e:1\nevent: ready\ndata: {}\n\n' +
				'id: e:2\nevent: output\ndata: {"output":{"value":NaN}}\n\n',
		);
		expect(cursors.slice(0, 3)).toEqual(['', 'e:1', 'e:2']);
	});

	it('serves HEAD without starting a relay or consuming a follower slot', async () => {
		const run = await liveRun();
		const who = api();
		const { token } = await view(run, who);
		const response = await who.app.request(`${RUN_FOLLOW_PATH}/sse`, {
			method: 'HEAD',
			headers: { Authorization: `Bearer ${token}` },
		});
		await services.jobRuns.transition(run, 'succeed');
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Type')).toBe('text/event-stream');
		expect(cursors).toEqual([]);
	});

	it('resumes a reconnecting follower from its Last-Event-ID', async () => {
		const run = await liveRun();
		const who = api();
		const { token } = await view(run, who);
		await services.jobRuns.transition(run, 'succeed');
		const live = await liveRun();
		const second = await view(live, who);
		batches = ['{"gone": true}'];
		const ending = (async () => {
			while (cursors.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
			await services.jobRuns.transition(live, 'succeed');
		})();

		// The token of the finished run no longer opens a stream.
		expect((await stream(who.app, token)).status).toBe(409);
		await (await stream(who.app, second.token, { 'Last-Event-ID': 'e:41' })).text();
		await ending;

		expect(cursors[0]).toBe('e:41');
	});

	it('rejects a missing, forged, or foreign-deployment token', async () => {
		const run = await liveRun();
		const who = api();
		const { token } = await view(run, who);

		expect((await who.app.request(`${RUN_FOLLOW_PATH}/sse`)).status).toBe(401);
		expect((await stream(who.app, `${token}x`)).status).toBe(401);
		expect((await stream(api(ACTOR, false).app, token)).status).toBe(401);
		expect(cursors).toEqual([]);
	});

	async function consumerView(role: 'viewer' | 'app-user') {
		if (role === 'app-user') await services.projects.updateMemberRole(pid, VIEWER, role, ACTOR);
		const run = await liveRun(true, { triggeredBy: VIEWER });
		const who = api(VIEWER);
		return { run, who, ...(await view(run, who)) };
	}

	function completedExecution(outcome: Record<string, unknown>, marker = 'private') {
		const time = new Date().toISOString();
		return {
			event: 'execution',
			data: JSON.stringify({
				execution: {
					id: 'exec',
					created_at: time,
					cell_id: 'cell1',
					runtime_id: 'rt',
					run_id: 'run',
					code_fingerprint: marker,
					state: {
						status: 'completed',
						started_at: time,
						completed_at: time,
						outcome,
						depends_on: { [marker]: {} },
					},
				},
			}),
		};
	}

	it('keeps source out of the app user’s shell, snapshot and resumed stream', async () => {
		const { run, who, html, token } = await consumerView('app-user');
		await expectError(await who.request('GET', `/projects/${pid}/notebooks/${nid}/content`), 404);
		expect(html).not.toContain('private-shell');
		expect(html).toContain('"showAppCode":false');
		expect(html).toContain('"id":"cell1"');
		expect((await view(run, api(EDITOR))).html).toContain('private-shell');

		for (const cursor of ['', 'e:1']) {
			const hidden = cursor ? 'private-resume' : 'private-snapshot';
			const revision = { notebook_id: 'nb', version: 1, etag: hidden };
			const batch = events(
				{ event: 'reset', data: JSON.stringify({ reason: hidden }) },
				{
					event: 'cell',
					data: JSON.stringify({ cell: { ...revision, id: 'cell1', name: hidden, code: hidden } }),
				},
				{
					event: 'document',
					data: JSON.stringify({
						document: { ...revision, order: ['cell1'], app_config: { source: hidden } },
					}),
				},
				completedExecution({ kind: 'succeeded' }, hidden),
				{
					event: 'output',
					data: JSON.stringify({
						output: {
							id: 'out',
							execution_id: 'exec',
							media: { mimetype: 'text/html', data: '<b>42</b>', source: hidden },
						},
					}),
				},
				{
					event: 'output',
					data: JSON.stringify({
						output: {
							id: 'trace',
							execution_id: 'exec',
							media: { mimetype: 'application/vnd.marimo+traceback', data: hidden },
						},
					}),
				},
				{ event: 'console', data: hidden },
				{ event: 'cell', data: hidden },
				{ event: 'ready', id: 'e:2', data: JSON.stringify({ source: hidden }) },
			);
			batches = [batch, '{"error":true}'];
			const response = await stream(who.app, token, cursor ? { 'Last-Event-ID': cursor } : {});
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).not.toContain(hidden);
			expect(text).toContain('"code":""');
			expect(text).toContain('"order":["cell1"]');
			expect(text).toContain('"cell_id":"cell1"');
			expect(text).toContain('"execution_id":"exec"');
			expect(text).toContain('<b>42</b>');
			expect(text).toContain('id: e:2');
		}
		expect(cursors).toEqual(['', 'e:2', 'e:1', 'e:2']);
	});

	const failure = {
		kind: 'failed',
		error: { message: 'private-error', traceback: { data: 'private-trace' } },
	};

	it.each([
		['viewer', false],
		['viewer', true],
		['app-user', true],
	] as const)(
		'filters failure details on a %s’s own stream (promoted after issuance: %s)',
		async (role, promote) => {
			const { run, who, token, html } = await consumerView(role);
			await expectError(await who.request('GET', `${runPath(run)}/logs`), 403);
			if (promote) await services.projects.updateMemberRole(pid, VIEWER, 'editor', ACTOR);
			const skipped = { kind: 'skipped', message: 'private-reason' };
			batches = [
				events(
					completedExecution(failure),
					completedExecution(skipped),
					{ event: 'console', data: 'private-console' },
					{ event: 'output.removed', data: '{"id":"out","code":"private-code"}' },
					{
						event: 'output',
						data: '{"output":{"id":"out","execution_id":"exec","media":{"mimetype":"text/plain","data":"visible"}}}',
					},
					{ event: 'ready', id: 'e:2', data: '{}' },
				),
				'{"gone":true}',
			];
			const response = await stream(who.app, token, { 'Last-Event-ID': 'e:1' });
			await services.jobRuns.transition(run, 'fail');
			expect(response.status).toBe(200);
			const text = await response.text();
			expect(text).not.toContain('private');
			expect(text).toContain('Cell failed');
			expect(text).toContain('Cell skipped');
			expect(text).toContain('event: output.removed');
			expect(text).toContain('visible');
			expect(html).not.toContain('private-shell');
		},
	);

	it.each(['viewer', 'app-user'] as const)(
		'ends unfiltered access on demotion to %s even for the triggerer',
		async (role) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const run = await liveRun(true, { triggeredBy: EDITOR });
			const who = api(EDITOR);
			const { token, html } = await view(run, who);
			expect(html).toContain('private-shell');
			exec = async () => {
				await services.projects.updateMemberRole(pid, EDITOR, role, ACTOR);
				vi.setSystemTime(Date.now() + 10_000);
				return { success: true, stdout: events(completedExecution(failure)), stderr: '' };
			};
			expect(await (await stream(who.app, token)).text()).toBe('');
			expect((await stream(who.app, token)).status).toBe(404);
			expect((await view(run, who)).html).not.toContain('private-shell');
		},
	);

	function patApi(resourceSecurity?: ApiDeps['resourceSecurity']) {
		return createTestApi({
			bucket,
			deps: {
				...api().deps,
				resourceSecurity,
				authenticator: composeAuthenticators(services.tokens, { authenticate: async () => null }),
			},
		});
	}

	it.each(['project.read', 'notebook.write'] as const)(
		'rechecks %s on a labeled notebook for an editor PAT',
		async (action) => {
			const run = await liveRun();
			const security = localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext());
			const evaluate = security.constraints.evaluate.bind(security.constraints);
			vi.spyOn(security.constraints, 'evaluate').mockImplementation(
				async (context, requested, resource, signal) =>
					requested === action && context?.classification !== 'SECRET'
						? { satisfied: false, reason: 'constraint' }
						: evaluate(context, requested, resource, signal),
			);
			await services.notebooks.setSecurityLabels(
				pid,
				nid,
				{ classification: 'UNCLASSIFIED', compartments: [] },
				ACTOR,
			);
			await api().request('GET', '/me');
			const issued = await services.tokens.create(
				{
					name: 'follow',
					grant: { projects: [pid], actions: ['app.read', 'project.read', 'notebook.write'] },
				},
				ACTOR,
			);
			const who = patApi(security);
			const headers = { Authorization: `Bearer ${issued.token}` };
			const full = await view(run, who, headers);
			expect(full.html).toContain('private-shell');
			const failedBatch = () => [events(completedExecution(failure)), '{"error":true}'];
			batches = failedBatch();
			expect(await (await stream(who.app, full.token)).text()).toContain('private-trace');

			vi.spyOn(who.deps.services.jobRuns, 'readHtml').mockImplementationOnce(async () => {
				vi.spyOn(security.subjectContext!, 'resolve').mockResolvedValue(
					makeSubjectContext({ classification: 'UNCLASSIFIED' }),
				);
				return '<html>private-export</html>';
			});
			await expectError(
				await who.request('GET', `${runPath(run)}/html`, undefined, headers),
				404,
				'NO_RUN_OUTPUT',
			);
			expect((await stream(who.app, full.token)).status).toBe(404);
			const limited = await view(run, who, headers);
			expect(limited.html).not.toContain('private-shell');
			batches = failedBatch();
			const text = await (await stream(who.app, limited.token)).text();
			expect(text).not.toContain('private');
			expect(text).toContain('Cell failed');
		},
	);

	it.each(['expiry', 'revocation'])('ends new and open streams on PAT %s', async (reason) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		await api().request('GET', '/me');
		const issued = await services.tokens.create({ name: 'follow', expiresInDays: 1 }, ACTOR);
		const deadline = Date.parse(issued.record.expires_at!);
		vi.setSystemTime(deadline - 30_000);
		const run = await liveRun();
		const pat = patApi();
		const { token, expires_at } = await view(run, pat, { Authorization: `Bearer ${issued.token}` });
		expect(expires_at).toBe(issued.record.expires_at);
		exec = async () => {
			if (reason === 'revocation') await services.tokens.revoke(ACTOR, issued.record.id);
			vi.setSystemTime(reason === 'expiry' ? deadline : Date.now() + 10_000);
			return {
				success: true,
				stdout: events({ event: 'ready', id: 'late', data: '{}' }),
				stderr: '',
			};
		};
		const response = await stream(pat.app, token);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('');
		expect((await stream(pat.app, token)).status).toBe(reason === 'expiry' ? 401 : 404);
		expect(cursors).toHaveLength(1);
	});

	it('bounds a view by the authenticating credential and rejects it after PAT revocation', async () => {
		const run = await liveRun();
		const issued = await services.tokens.create({ name: 'follow' }, ACTOR);
		const expiresAt = new Date(Date.now() + 30_000).toISOString();
		const who = api(ACTOR, true, {
			kind: 'personal-access-token',
			id: issued.record.id,
			expiresAt,
		});
		const { token, expires_at } = await view(run, who);
		expect(expires_at).toBe(expiresAt);

		await services.tokens.revoke(ACTOR, issued.record.id);
		expect((await stream(who.app, token)).status).toBe(404);
		expect(cursors).toEqual([]);
	});

	it('stops serving a follower who lost access or was suspended', async () => {
		const run = await liveRun();
		const editor = api(EDITOR);
		const { token } = await view(run, editor);

		await services.projects.removeMember(pid, EDITOR, ACTOR);
		expect((await stream(editor.app, token)).status).toBe(404);

		const owner = api();
		const mine = await view(run, owner);
		await owner.deps.services.identities.isSuspended(ACTOR);
		await services.identities.setSuspension(ACTOR, true);
		expect((await stream(owner.app, mine.token)).status).toBe(404);
		expect(cursors).toEqual([]);
	});

	it('serves the frontend liveness probe and preflight without credentials', async () => {
		const { app } = api();

		const health = await app.request(`${RUN_FOLLOW_PATH}/health`);
		expect(health.status).toBe(200);
		expect(health.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(await health.json()).toEqual({ status: 'healthy' });

		const preflight = await app.request(`${RUN_FOLLOW_PATH}/sse`, {
			method: 'OPTIONS',
			headers: { 'Access-Control-Request-Headers': 'authorization,marimo-session-id' },
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe(
			'authorization,marimo-session-id',
		);
	});

	it('answers every other marimo route as unsupported', async () => {
		const { app } = api();

		const response = await app.request(`${RUN_FOLLOW_PATH}/api/kernel/function_call`, {
			method: 'POST',
			body: '{}',
		});

		expect(response.status).toBe(501);
		expect(response.headers.get('Content-Type')).toBe('application/problem+json');
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(await response.json()).toMatchObject({
			type: 'urn:marimo:problem:unsupported-operation',
		});
	});
	describe('unhappy paths', () => {
		it('refuses a view of a run that is past its deadline', async () => {
			const run = await liveRun(true, { deadlineMs: -1_000 });

			await expectError(await api().request('POST', followPath(run)), 409, 'RUN_NOT_FOLLOWABLE');
		});

		it.each(['revocation', 'demotion', 'completion'] as const)(
			'withholds the follow shell after %s during a read',
			async (reason) => {
				const run = await liveRun(true, { triggeredBy: EDITOR });
				const issued = await services.tokens.create({ name: 'view' }, EDITOR);
				const { instance } = makeFakeSandbox();
				instance.readFile = async () => {
					if (reason === 'revocation') await services.tokens.revoke(EDITOR, issued.record.id);
					if (reason === 'demotion')
						await services.projects.updateMemberRole(pid, EDITOR, 'viewer', ACTOR);
					if (reason === 'completion') await services.jobRuns.transition(run, 'succeed');
					return { success: true, content: SHELL };
				};
				compute = { ...compute, connectExisting: () => instance };
				const who = api(EDITOR, true, { kind: 'personal-access-token', id: issued.record.id });
				const response = await who.request('POST', followPath(run));
				expect(response.status).toBe(reason === 'completion' ? 409 : 404);
				expect(await response.text()).not.toContain('private-shell');
			},
		);

		it('withholds the view if its credential expires during the sandbox read', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			const run = await liveRun(true, { deadlineMs: 1_000 });
			const { instance } = makeFakeSandbox();
			instance.readFile = async () => {
				vi.setSystemTime(Date.parse(run.deadline_at!));
				return { success: true, content: SHELL };
			};
			compute = { ...compute, connectExisting: () => instance };

			await expectError(await api().request('POST', followPath(run)), 409, 'RUN_NOT_FOLLOWABLE');
		});

		it('follows a run whose provider gave no reconnect reference', async () => {
			const run = await liveRun(true, { reconnectReference: null });

			await view(run);

			expect(attached).toEqual([[SANDBOX, { reconnectReference: undefined }]]);
		});

		it('answers 503 when the view cannot be read from the sandbox', async () => {
			const run = await liveRun();
			const { instance } = makeFakeSandbox({
				files: { [`${WORKDIR}/__marimo__/.job_follow.html`]: '<html>no placeholders</html>' },
			});
			compute = { ...compute, connectExisting: () => instance };

			await expectError(await api().request('POST', followPath(run)), 503, 'SERVICE_UNAVAILABLE');
		});

		it('stops serving a follower who was demoted to viewer', async () => {
			const run = await liveRun();
			const editor = api(EDITOR);
			const { token } = await view(run, editor);

			await services.projects.updateMemberRole(pid, EDITOR, 'viewer', ACTOR);

			expect((await stream(editor.app, token)).status).toBe(404);
			expect(cursors).toEqual([]);
		});

		it('ends an open stream when the follower loses access', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			sleepsAdvanceClock = true;
			const run = await liveRun();
			const editor = api(EDITOR);
			const { token } = await view(run, editor);
			batches = [events({ event: 'ready', id: 'e:1', data: '{}' })];

			const response = await stream(editor.app, token);
			await until(() => cursors.length >= 2);
			await services.projects.removeMember(pid, EDITOR, ACTOR);
			const polled = cursors.length;

			expect(await body(response)).toContain('event: ready');
			// The recheck runs every 10 s of relay time, at 250 ms per batch.
			expect(cursors.length - polled).toBeLessThanOrEqual(45);
		});

		it('ends an open stream when its token expires', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			sleepsAdvanceClock = true;
			// The token expires with the run's deadline, 20 s of relay time away.
			const run = await liveRun(true, { deadlineMs: 20_000 });
			const who = api();
			const { token, expires_at } = await view(run, who);
			batches = [events({ event: 'ready', id: 'e:1', data: '{}' })];

			await body(await stream(who.app, token));

			expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(expires_at));
			expect((await stream(who.app, token)).status).toBe(401);
		});

		it.each(['expired', 'revoked'] as const)(
			'discards a delayed batch when access is %s',
			async (reason) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				const run = await liveRun(true, { deadlineMs: 60_000 });
				const editor = api(EDITOR);
				const { token, expires_at } = await view(run, editor);
				exec = async () => {
					if (reason === 'expired') {
						vi.setSystemTime(Date.parse(expires_at));
					} else {
						await services.projects.removeMember(pid, EDITOR, ACTOR);
						vi.setSystemTime(Date.now() + 11_000);
					}
					return { success: true, stdout: events({ event: 'output', data: 'late' }), stderr: '' };
				};

				expect(await body(await stream(editor.app, token))).toBe('');
				expect(cursors).toHaveLength(1);
			},
		);

		it('ends quietly when the sandbox is gone because the run finished', async () => {
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			exec = async () => {
				await services.jobRuns.transition(run, 'succeed');
				throw new Error('sandbox not found');
			};

			const response = await stream(who.app, token);

			expect(response.status).toBe(200);
			expect(await body(response)).toBe('');
			expect(log).not.toHaveBeenCalled();
		});

		it('ends and reports an unexpected read failure while the run is still live', async () => {
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			exec = async () => {
				throw new Error('exec transport failed');
			};

			expect(await body(await stream(who.app, token))).toBe('');

			expect(
				log.mock.calls.filter((call) => String(call[0]).includes('run_follow_stream_failed')),
			).toHaveLength(1);
		});

		it('ends without a report when the follow client cannot read the host', async () => {
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			exec = async () => ({ success: true, stdout: '{"error": true}', stderr: '' });

			expect(await body(await stream(who.app, token))).toBe('');

			expect(log).not.toHaveBeenCalled();
			expect(cursors).toHaveLength(1);
		});

		it('ends after the grace period when the host never serves', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			sleepsAdvanceClock = true;
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			batches = ['{"gone": true}'];

			expect(await body(await stream(who.app, token))).toBe('');

			// One probe per second for the 30 s grace period.
			expect(cursors.length).toBeGreaterThanOrEqual(25);
			expect(cursors.length).toBeLessThanOrEqual(35);
		});

		it('drops a malformed notebook record and keeps relaying', async () => {
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			batches = [
				events(
					{ event: 'notebook', data: 'not json' },
					{ event: 'note\nbook', data: 'not json' },
					{ event: 'notebook', data: '{"notebook":"x"}' },
					{ event: 'notebook', data: 'null' },
					{ event: 'out\nput', id: 'e:1\r\nevent: close', data: 'line one\nline\rtwo' },
				),
				'{"gone": true}',
			];
			const finishing = until(() => batches.length === 1).then(() =>
				services.jobRuns.transition(run, 'succeed'),
			);

			const text = await body(await stream(who.app, token));
			await finishing;

			expect(text).toBe('id: e:1event: close\nevent: output\ndata: line one\ndata: linetwo\n\n');
		});

		it('limits concurrent followers of one run and frees a slot when one disconnects', async () => {
			const run = await liveRun();
			const who = api();
			const { token } = await view(run, who);
			batches = [events({ event: 'ready', id: 'e:1', data: '{}' })];
			const open = (signal?: AbortSignal) =>
				who.app.request(`${RUN_FOLLOW_PATH}/sse`, {
					headers: { Authorization: `Bearer ${token}` },
					signal,
				});
			const first = new AbortController();
			const streams = [await open(first.signal)];
			for (let i = 1; i < 8; i++) streams.push(await open());

			expect(streams.map((response) => response.status)).toEqual(Array(8).fill(200));
			await expectError(await open(), 429, 'RESOURCE_EXHAUSTED');

			first.abort();
			await streams[0].body?.cancel().catch(() => {});
			let reopened = await open();
			for (let i = 0; i < 200 && reopened.status === 429; i++) {
				await new Promise((resolve) => setTimeout(resolve, 5));
				reopened = await open();
			}
			expect(reopened.status).toBe(200);

			await services.jobRuns.transition(run, 'succeed');
			exec = async () => ({ success: true, stdout: '{"gone": true}', stderr: '' });
			await Promise.all([...streams.slice(1), reopened].map((response) => response.text()));
			expect((await open()).status).toBe(409);
		});

		it('does not serve the follow endpoint from a deployment without jobs', async () => {
			const run = await liveRun();
			const { token } = await view(run);
			const off = createTestApi({ bucket, compute, deps: { jobs: undefined } });

			expect((await stream(off.app, token)).status).toBe(401);
			await expectError(await off.request('POST', followPath(run)), 404);
		});
	});
});
