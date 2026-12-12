import { afterEach, expect, it, vi } from 'vitest';
import { createServices, ProxyExposure, UnavailableError } from '@marimo-hub/core';
import { backgroundWorkFrom } from '@marimo-hub/core/ports/background-work';
import type { BackgroundWork } from '@marimo-hub/core/ports/background-work';
import type { SessionId } from '@marimo-hub/core';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox,
	RecordingBucket,
	serializedEditorPage,
	uid,
} from '@marimo-hub/core/testing';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectCreatedSession,
	expectOk,
} from '../testing';
import type { SessionCreateResult } from './sessionStart';

async function fixture(
	role?: 'app-user' | 'viewer' | 'editor' | 'manager',
	backgroundWork?: BackgroundWork,
) {
	const inner = await createInitializedBucket();
	const bucket = new RecordingBucket(inner);
	const { instance, calls } = makeFakeSandbox();
	const compute = fakeComputeFrom(instance);
	const api = createTestApi({
		bucket: inner,
		compute,
		userId: role ? uid('startup-reader') : ACTOR,
		deps: {
			backgroundWork,
			bucket,
			services: createServices(bucket),
			...(role ? { policy: { defaultRole: role, viewerMode: 'applications' as const } } : {}),
		},
	});
	const project = await api.deps.services.projects.createProject(
		{ name: 'Startup', description: '' },
		ACTOR,
	);
	const notebook = await api.deps.services.notebooks.createNotebook(
		project.id,
		{ title: 'Notebook', description: '', code: 'import marimo as mo' },
		ACTOR,
	);
	const path = `/projects/${project.id}/notebooks/${notebook.id}/sessions`;
	return { ...api, bucket, inner, compute, instance, calls, path, project, notebook };
}
const headers = { Accept: 'text/event-stream' };
function resultFrom(body: string): SessionCreateResult {
	const data = body
		.split('\n\n')
		.find((event) => event.startsWith('event: result\n'))!
		.split('\ndata: ')[1];
	return (JSON.parse(data) as { data: SessionCreateResult }).data;
}
afterEach(() => vi.restoreAllMocks());

it.each(['edit', 'app'] as const)(
	'streams a queued %s start before completion and preserves the final result',
	async (mode) => {
		const env = await fixture();
		const ready = Promise.withResolvers<void>();
		env.instance.ready = () => ready.promise;
		const create = env.compute.create.bind(env.compute);
		vi.spyOn(env.compute, 'create').mockImplementation((id, options) => {
			options?.onProgress?.({ phase: 'allocating', detail: 'Waiting in queue' });
			return create(id, options);
		});
		const response = await env.request('POST', env.path, { mode }, headers);
		expect(response.headers.get('content-type')).toContain('text/event-stream');
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(response.headers.get('x-accel-buffering')).toBe('no');
		expect(response.headers.has('etag')).toBe(false);
		const reader = response.body!.getReader();
		let body = '';
		try {
			while (!body.includes(mode === 'edit' ? 'event: progress' : ': connected'))
				body += new TextDecoder().decode((await reader.read()).value);
			expect(body).not.toContain('event: result');
		} finally {
			ready.resolve();
		}
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			body += new TextDecoder().decode(next.value);
		}
		const result = resultFrom(body);
		if (mode === 'app') {
			expect(body).not.toContain('event: progress');
			expect(body).not.toContain('Waiting in queue');
		}
		expect(result.status).toBe('running');
		if (mode === 'app') expect(result.app_assignment).toBeDefined();
		expect(result).not.toHaveProperty('startup');
		expect(body).not.toContain('startup_completion');
		const stored = await env.deps.services.sessions.getSession(
			env.project.id,
			result.session_id as SessionId,
		);
		expect(stored.startup).toMatchObject({
			phase: 'starting',
			sandbox_id: stored.sandbox_id,
		});
		expect(stored).not.toHaveProperty('startup_request_id');
	},
);

it.each(['app-user', 'viewer', 'editor', 'manager'] as const)(
	'withholds app startup progress from %s users',
	async (role) => {
		const env = await fixture(role);
		const create = env.compute.create.bind(env.compute);
		const spy = vi.spyOn(env.compute, 'create').mockImplementation((id, options) => {
			options?.onProgress?.({ phase: 'allocating', detail: 'Private infrastructure detail' });
			return create(id, options);
		});
		const response = await env.request('POST', env.path, { mode: 'app' }, headers);
		const body = await response.text();
		expect(resultFrom(body).status).toBe('running');
		expect(spy).toHaveBeenCalled();
		expect(spy.mock.calls[0][1]?.onProgress).toBeTypeOf('function');
		expect(body).not.toContain('event: progress');
		expect(body).not.toContain('Private infrastructure detail');
	},
);

it.each(['edit', 'app'] as const)(
	'uses exactly the JSON %s start bucket-operation counts',
	async (mode) => {
		const counts = [];
		for (const streaming of [false, true]) {
			const env = await fixture();
			for (const calls of Object.values(env.bucket.calls)) calls.length = 0;
			const response = await env.request(
				'POST',
				env.path,
				{ mode },
				streaming ? headers : undefined,
			);
			const result = streaming
				? resultFrom(await response.text())
				: await expectCreatedSession(response);
			expect(result.status).toBe('running');
			counts.push(
				Object.fromEntries(
					Object.entries(env.bucket.calls).map(([key, calls]) => [key, calls.length]),
				),
			);
		}
		expect(counts[1]).toEqual(counts[0]);
	},
);

it('returns a normal authorization error before opening a stream', async () => {
	const env = await fixture();
	await env.deps.services.projects.deleteProject(env.project.id, ACTOR);
	await expectError(await env.request('POST', env.path, undefined, headers), 404);
});

it('returns reused sessions immediately without inventing progress', async () => {
	const env = await fixture();
	const first = await expectCreatedSession(await env.request('POST', env.path));
	const response = await env.request('POST', env.path, undefined, headers);
	const body = await response.text();
	expect(body).not.toContain('event: progress');
	expect(resultFrom(body)).toMatchObject({ reused: true, session_id: first.session_id });
});

it('continues provisioning after the response reader disconnects', async () => {
	const env = await fixture();
	const ready = Promise.withResolvers<void>();
	env.instance.ready = () => ready.promise;
	const running = vi.spyOn(env.deps.services.sessions, 'completeStartup');
	const response = await env.request('POST', env.path, undefined, headers);
	await response.body!.cancel();
	ready.resolve();
	await vi.waitFor(() => expect(running).toHaveBeenCalled());
});

it.each(['edit', 'app'] as const)(
	'cleans up a failed %s start and sends a safe terminal error',
	async (mode) => {
		const env = await fixture();
		env.instance.ready = async () => {
			throw new Error('Secret provider credentials');
		};
		const response = await env.request('POST', env.path, { mode }, headers);
		const body = await response.text();
		expect(response.status).toBe(200);
		expect(body).toContain('event: error');
		expect(body).toContain('SERVICE_UNAVAILABLE');
		expect(body).not.toContain('Secret provider credentials');
		expect(body).not.toContain('event: result');
		expect(env.calls.destroy).toBe(1);
		const stored = await env.deps.services.sessions.listSessions();
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({ status: 'failed', error: { code: 'SERVICE_UNAVAILABLE' } });
		expect(
			(await env.deps.services.sessions.getEditorClaim(env.project.id, env.notebook.id))
				?.session_id ?? null,
		).toBeNull();
	},
);

it('denies an unauthorized caller before sending progress or allocating compute', async () => {
	const env = await fixture();
	const create = vi.spyOn(env.compute, 'create');
	const stranger = createTestApi({
		bucket: env.inner,
		compute: env.compute,
		userId: uid('stranger'),
	});
	const response = await stranger.request('POST', env.path, undefined, headers);
	expect(response.headers.get('content-type')).toContain('application/json');
	await expectError(response, 403, 'FORBIDDEN');
	expect(create).not.toHaveBeenCalled();
	expect(await env.deps.services.sessions.listSessions()).toHaveLength(0);
});

it('compensates and sends a terminal error when authorization expires during startup', async () => {
	const env = await fixture();
	const now = Date.now();
	const deadline = now + 60_000;
	const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
	const expose = env.instance.exposePort.bind(env.instance);
	env.instance.exposePort = async (...args) => {
		const result = await expose(...args);
		clock.mockReturnValue(deadline);
		return result;
	};
	const editor = createTestApi({
		bucket: env.inner,
		compute: env.compute,
		deps: {
			authenticator: {
				authenticate: async () => ({
					credential: { kind: 'development' },
					id: uid('group-editor'),
					email: 'editor@example.com',
					entitlements: ['default-role:editor'],
					entitlementsExpiresAt: new Date(deadline).toISOString(),
				}),
			},
		},
	});
	const response = await editor.request('POST', env.path, undefined, headers);
	expect(response.status).toBe(200);
	const body = await response.text();
	expect(body).toContain('event: error');
	expect(body).toContain('FORBIDDEN');
	expect(body).not.toContain('event: result');
	expect(env.calls.destroy).toBe(1);
	expect(await env.deps.services.sessions.listSessions()).toEqual([
		expect.objectContaining({
			status: 'failed',
			error: expect.objectContaining({ code: 'FORBIDDEN' }),
		}),
	]);
});

it('preserves the final deletion check after the stream opens', async () => {
	const env = await fixture();
	const ready = Promise.withResolvers<void>();
	env.instance.ready = () => ready.promise;
	const response = await env.request('POST', env.path, undefined, headers);
	try {
		await env.deps.services.projects.deleteProject(env.project.id, ACTOR);
	} finally {
		ready.resolve();
	}
	const body = await response.text();
	expect(body).toContain('event: error');
	expect(body).toContain('NOT_FOUND');
	expect(body).not.toContain('event: result');
});

it.each(['before', 'after'] as const)(
	'retains recoverable runtime after failure %s the running write',
	async (timing) => {
		const env = await fixture();
		const sessions = env.deps.services.sessions;
		const write = sessions.completeStartup.bind(sessions);
		const error = new Error('Private storage failure');
		let committedStatus: string | undefined;
		vi.spyOn(sessions, 'completeStartup').mockImplementation(async (...args) => {
			if (timing === 'after') committedStatus = (await write(...args)).status;
			throw error;
		});
		const response = await env.request('POST', env.path, undefined, headers);
		const body = await response.text();
		expect(body).toContain('event: error');
		expect(body).not.toContain('event: result');
		expect(body).not.toContain(error.message);
		expect(committedStatus).toBe(timing === 'after' ? 'running' : undefined);
		expect(env.calls.destroy).toBe(0);
		expect(await sessions.listByProject(env.project.id)).toEqual([
			expect.objectContaining({
				status: timing === 'after' ? 'running' : 'starting',
				startup_completion: expect.objectContaining({
					startup: expect.objectContaining({ phase: 'starting' }),
				}),
			}),
		]);
	},
);

it.each(['before', 'after', 'stalled'] as const)(
	'does not block or fail a healthy launch for progress storage failure: %s',
	async (failure) => {
		const work: Promise<unknown>[] = [];
		const env = await fixture(
			undefined,
			backgroundWorkFrom((task) => work.push(task)),
		);
		const ready = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const stalled = Promise.withResolvers<void>();
		env.instance.ready = () => ready.promise;
		const sessions = env.deps.services.sessions;
		const write = sessions.recordStartupProgress.bind(sessions);
		let committedStatus: string | undefined;
		vi.spyOn(sessions, 'recordStartupProgress').mockImplementation(async (...args) => {
			if (failure === 'after') committedStatus = (await write(...args)).status;
			entered.resolve();
			if (failure === 'stalled') {
				await stalled.promise;
				return write(...args);
			}
			throw new Error('Private progress storage failure');
		});
		const response = await env.request('POST', env.path, undefined, headers);
		await entered.promise;
		ready.resolve();
		try {
			const body = await response.text();
			const result = resultFrom(body);
			expect(result.status).toBe('running');
			expect(body).not.toContain('event: error');
			expect(body).not.toContain('Private progress storage failure');
			expect(env.calls.destroy).toBe(0);
			expect(committedStatus).toBe(failure === 'after' ? 'starting' : undefined);
			expect(
				await sessions.getStartupStatus(env.project.id, result.session_id as SessionId),
			).toMatchObject({ status: 'running', startup: { phase: 'starting' }, error: null });
		} finally {
			stalled.resolve();
			await Promise.all(work);
		}
		const stored = await sessions.listByProject(env.project.id);
		expect(stored[0]).toMatchObject({ status: 'running', startup: { phase: 'starting' } });
	},
);

function errorFrom(body: string) {
	const data = body
		.split('\n\n')
		.find((event) => event.startsWith('event: error\n'))!
		.split('\ndata: ')[1];
	return (JSON.parse(data) as { error: Record<string, unknown> }).error;
}

it('logs an unexpected in-stream failure and cites the request id', async () => {
	const env = await fixture();
	const log = vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(env.compute, 'create').mockImplementation(() => {
		throw new Error('provider secret detail');
	});
	const response = await env.request('POST', env.path, undefined, {
		...headers,
		'X-Request-Id': 'startup-request-1',
	});
	expect(response.status).toBe(200);
	const body = await response.text();
	expect(errorFrom(body)).toEqual({
		code: 'INTERNAL_ERROR',
		message: 'Internal error — ref startup-request-1',
		status: 500,
	});
	expect(body).not.toContain('provider secret detail');
	const logged = log.mock.calls
		.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
		.find((entry) => entry.event === 'request_error');
	expect(logged).toMatchObject({
		request_id: 'startup-request-1',
		status: 500,
		project_id: env.project.id,
		notebook_id: env.notebook.id,
		error: expect.objectContaining({ message: 'provider secret detail' }),
	});
});

it('carries the retry hint for a retriable in-stream failure', async () => {
	const env = await fixture();
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(env.compute, 'create').mockImplementation(() => {
		throw new UnavailableError('No sandbox capacity');
	});
	const response = await env.request('POST', env.path, undefined, headers);
	expect(errorFrom(await response.text())).toEqual({
		code: 'SERVICE_UNAVAILABLE',
		message: 'No sandbox capacity',
		status: 503,
		retry_after_ms: 2000,
	});
});

async function instantNotebookPreviewFixture(options: {
	page: boolean;
	instantNotebookPreview?: boolean;
	body?: Record<string, unknown>;
	exclusiveEditors?: boolean;
	/** Keep the session record unwritten until `record.resolve()`. */
	holdRecord?: boolean;
	/** Runs after the notebook is saved and before the start request. */
	before?: (env: Awaited<ReturnType<typeof fixture>>) => Promise<void>;
}) {
	const env = await fixture();
	const sandbox = {
		...env.deps.sandbox,
		appBaseUrl: 'https://hub.example.com',
		exposure: new ProxyExposure('instant-preview-test-secret-of-32-bytes!!'),
		instantNotebookPreview: options.instantNotebookPreview ?? true,
	};
	const api = createTestApi({
		bucket: env.inner,
		compute: env.compute,
		deps: {
			bucket: env.bucket,
			services: env.deps.services,
			sandbox,
			...(options.exclusiveEditors
				? { policy: { editorSandboxSharing: 'exclusive' as const } }
				: {}),
		},
	});
	const code = 'import marimo as mo';
	if (options.page)
		await api.deps.services.notebooks.commitSession(
			env.project.id,
			env.notebook.id,
			{
				code,
				page: await serializedEditorPage(code, '<html><body>saved notebook</body></html>'),
			},
			ACTOR,
		);
	const ready = Promise.withResolvers<void>();
	env.instance.ready = () => ready.promise;
	// Holds the start request just before it writes the session record.
	const record = Promise.withResolvers<void>();
	const createRecord = api.deps.services.sessions.createSessionWithEtag.bind(
		api.deps.services.sessions,
	);
	vi.spyOn(api.deps.services.sessions, 'createSessionWithEtag').mockImplementation(
		async (...args) => {
			await record.promise;
			return createRecord(...args);
		},
	);
	if (!options.holdRecord) record.resolve();
	await options.before?.(env);
	const response = await api.request('POST', env.path, options.body ?? { mode: 'edit' }, headers);
	const grantCookie = response.headers.get('set-cookie');
	const reader = response.body!.getReader();
	let body = '';
	const readUntil = async (marker: string) => {
		while (!body.includes(marker)) {
			const next = await reader.read();
			if (next.done) break;
			body += new TextDecoder().decode(next.value);
		}
		return body;
	};
	/** The editor URL from the startup stream, read before the session runs. */
	const announcedUrl = async () => {
		const events = await readUntil('event: editor-page');
		expect(events).not.toContain('event: result');
		const data = events.split('event: editor-page\ndata: ')[1].split('\n\n')[0];
		return (JSON.parse(data) as { url: string }).url;
	};
	const editorUrl = (url: string, cookie?: string) =>
		api.app.request(new URL(url).pathname, cookie ? { headers: { cookie } } : undefined);
	return {
		...env,
		api,
		ready,
		record,
		grantCookie,
		readUntil,
		announcedUrl,
		editorUrl,
		calls: env.calls,
	};
}

it('announces the editor URL and serves the saved page while the sandbox starts', async () => {
	const env = await instantNotebookPreviewFixture({ page: true });
	try {
		const url = await env.announcedUrl();
		expect(url).toMatch(/^https:\/\/hub\.example\.com\/proxy\/[^/]+\/$/);
		const page = await env.editorUrl(url);
		expect(page.status).toBe(200);
		expect(await page.text()).toContain('saved notebook');
		env.ready.resolve();
		const result = resultFrom(await env.readUntil('event: result'));
		// The frame keeps this URL when the session runs, so it never reloads.
		expect(result.sandbox_url).toBe(url);
		expect(env.calls.startProcess.at(-1)?.cmd).toContain('--no-skew-protection');
	} finally {
		env.ready.resolve();
	}
});

it.each([
	['the version has no saved page', { page: false }],
	['instant notebook preview is disabled', { page: true, instantNotebookPreview: false }],
])('starts normally when %s', async (_name, options) => {
	const env = await instantNotebookPreviewFixture(options);
	env.ready.resolve();
	const body = await env.readUntil('event: result');
	expect(body).not.toContain('event: editor-page');
	expect(resultFrom(body).status).toBe('running');
});

it('does not announce an editor page for an app session', async () => {
	const env = await instantNotebookPreviewFixture({ page: true, body: { mode: 'app' } });
	env.ready.resolve();
	const body = await env.readUntil('event: result');
	expect(body).not.toContain('event: editor-page');
	expect(resultFrom(body).status).toBe('running');
});

it('stops serving the saved page when the announced start fails', async () => {
	const env = await instantNotebookPreviewFixture({ page: true });
	const url = await env.announcedUrl();
	expect((await env.editorUrl(url)).status).toBe(200);
	env.ready.reject(new UnavailableError('no capacity: private-node-7'));
	expect(await env.readUntil('event: error')).toContain('event: error');
	const page = await env.editorUrl(url);
	expect(page.status).toBe(410);
	expect(await page.text()).not.toContain('saved notebook');
});

it('announces the URL only to the caller that starts the session', async () => {
	const env = await instantNotebookPreviewFixture({ page: true });
	try {
		await env.announcedUrl();
		const sessions = await expectOk(
			await env.api.request('GET', `/projects/${env.project.id}/sessions`),
			'sessions.list',
		);
		// A starting session still has no connection URL in the regular API.
		expect(sessions.items).toMatchObject([{ status: 'starting' }]);
		expect(sessions.items[0].sandbox_url).toBeUndefined();
	} finally {
		env.ready.resolve();
	}
});

it('announces the editor URL at authorization, before the session record exists', async () => {
	const env = await instantNotebookPreviewFixture({ page: true, holdRecord: true });
	try {
		const url = await env.announcedUrl();
		const sessions = () => env.api.deps.services.sessions.listByProject(env.project.id);
		expect(await sessions()).toEqual([]);

		// The start response carries the grant for exactly this session's route.
		const [pair, ...attributes] = env.grantCookie!.split('; ');
		expect(pair).toMatch(/^mhub_editor_page=[\w-]+\.[\w-]+\.[\w-]+$/);
		expect(attributes).toEqual([
			`Path=${new URL(url).pathname.replace(/\/$/, '')}`,
			'Max-Age=60',
			'HttpOnly',
			'SameSite=Strict',
			'Secure',
		]);

		const page = await env.editorUrl(url, pair);
		expect(page.status).toBe(200);
		expect(await page.text()).toContain('saved notebook');
		expect((await env.editorUrl(url)).status).toBe(404);
		expect(await sessions()).toEqual([]);

		env.record.resolve();
		env.ready.resolve();
		const result = resultFrom(await env.readUntil('event: result'));
		// The session is created under the announced id, so the frame's URL stays valid.
		expect(result.sandbox_url).toBe(url);
		expect((await sessions()).map((session) => session.session_id)).toEqual([result.session_id]);
	} finally {
		env.record.resolve();
		env.ready.resolve();
	}
});

it('announces at authorization again after an earlier editor released the notebook', async () => {
	const env = await instantNotebookPreviewFixture({
		page: true,
		before: async (base) => {
			const { sessions } = base.deps.services;
			const earlier = await sessions.createSession({
				project_id: base.project.id,
				notebook_id: base.notebook.id,
				user_id: ACTOR,
			});
			await sessions.claimEditor(base.project.id, base.notebook.id, earlier.session_id, 'shared');
			await sessions.releaseEditorFor(earlier);
			await sessions.markTerminated(base.project.id, earlier.session_id);
			// The released claim record remains, with no holder.
			expect(await sessions.getEditorClaim(base.project.id, base.notebook.id)).toMatchObject({
				session_id: null,
			});
		},
	});
	env.ready.resolve();
	expect(env.grantCookie).toContain('mhub_editor_page=');
	expect(resultFrom(await env.readUntil('event: result')).status).toBe('running');
});

it('announces the admitted editor after a retry with the stream already open', async () => {
	const env = await instantNotebookPreviewFixture({
		page: true,
		before: async ({ project, notebook, deps }) => {
			const { sessions } = deps.services;
			const holder = await sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: ACTOR,
			});
			await sessions.claimEditor(project.id, notebook.id, holder.session_id, 'shared');
			await sessions.beginTerminating(project.id, holder.session_id);
			const isRetiring = sessions.isClaimRetiring.bind(sessions);
			vi.spyOn(sessions, 'isClaimRetiring').mockImplementationOnce(async (...args) => {
				const result = await isRetiring(...args);
				await sessions.markTerminated(project.id, holder.session_id);
				await sessions.releaseEditorFor(holder);
				return result;
			});
		},
	});
	try {
		expect(env.grantCookie).toBeNull();
		const url = await env.announcedUrl();
		expect((await env.editorUrl(url)).status).toBe(200);
	} finally {
		env.ready.resolve();
		await env.readUntil('event: result');
	}
});

it('issues no grant while another editor holds the notebook', async () => {
	const env = await instantNotebookPreviewFixture({
		page: true,
		before: async (base) => {
			const other = await base.deps.services.sessions.createSession({
				project_id: base.project.id,
				notebook_id: base.notebook.id,
				user_id: ACTOR,
			});
			await base.deps.services.sessions.claimEditor(
				base.project.id,
				base.notebook.id,
				other.session_id,
				'shared',
			);
		},
	});
	env.ready.resolve();
	// That session would be reused or retired, so no id can be promised up front.
	expect(env.grantCookie).toBeNull();
	// Let the request settle either way; only the missing grant matters here.
	await env.readUntil('event: result');
});

it.each([
	[
		'a temporary editor',
		{ page: true, body: { mode: 'edit', edit_intent: 'temporary' }, exclusiveEditors: true },
	],
	['an app', { page: true, body: { mode: 'app' } }],
	['a notebook without a saved page', { page: false }],
	['a deployment without instant notebook preview', { page: true, instantNotebookPreview: false }],
] as const)('shows no saved page to %s', async (_name, options) => {
	const env = await instantNotebookPreviewFixture(options);
	env.ready.resolve();
	expect(env.grantCookie).toBeNull();
	const body = await env.readUntil('event: result');
	expect(body).not.toContain('event: editor-page');
	expect(resultFrom(body).status).toBe('running');
});

it('issues no grant to a caller that cannot start an editor', async () => {
	const env = await fixture('app-user');
	const sandbox = {
		...env.deps.sandbox,
		appBaseUrl: 'https://hub.example.com',
		exposure: new ProxyExposure('instant-preview-test-secret-of-32-bytes!!'),
		instantNotebookPreview: true,
	};
	const api = createTestApi({
		bucket: env.inner,
		compute: env.compute,
		userId: uid('startup-reader'),
		deps: {
			bucket: env.bucket,
			services: env.deps.services,
			sandbox,
			policy: { defaultRole: 'app-user', viewerMode: 'applications' },
		},
	});
	const code = 'import marimo as mo';
	await api.deps.services.notebooks.commitSession(
		env.project.id,
		env.notebook.id,
		{ code, page: await serializedEditorPage(code) },
		ACTOR,
	);
	const response = await api.request('POST', env.path, { mode: 'edit' }, headers);
	expect(response.status).toBe(403);
	expect(response.headers.get('set-cookie')).toBeNull();
});

it('starts without a grant when the client does not follow the stream', async () => {
	const env = await instantNotebookPreviewFixture({ page: true });
	env.ready.resolve();
	await env.readUntil('event: result');
	const second = await fixture();
	const response = await second.request('POST', second.path, { mode: 'edit' });
	expect(response.headers.get('set-cookie')).toBeNull();
	expect((await expectCreatedSession(response)).status).toBe('running');
});
