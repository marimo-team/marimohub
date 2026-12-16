import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createServices,
	paths,
	NotebookId as NotebookIdFactory,
	ProjectId as ProjectIdFactory,
	ProxyExposure,
	SessionId as SessionIdFactory,
	signEditorPageGrant,
	signProxyToken,
	UnavailableError,
} from '@marimo-hub/core';
import type { Authenticator, NotebookId, ProjectId, SessionId, UserId } from '@marimo-hub/core';
import {
	ACTOR,
	captureConsole,
	editorPageMountConfig,
	editorPageTemplate,
	serializedEditorPage,
	TEST_KERNEL_AUTH_TOKEN,
	uid,
} from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { createInitializedBucket, makeTestDeps } from './testing';
import {
	authorizeProxyRequest,
	authorizeProxyUpgrade,
	sandboxProxyMiddleware,
} from './sandboxProxy';

const SECRET = 'a-test-signing-secret-at-least-32-bytes-long!!';
const ORIGIN = 'http://kernel.internal:2718';
const CODE = 'import marimo as mo';

function authAs(userId: UserId | null): Authenticator {
	return {
		authenticate: async () =>
			userId
				? { id: userId, email: `${userId}@example.com`, credential: { kind: 'development' } }
				: null,
	};
}

describe('sandbox proxy for a starting editor', () => {
	let bucket: MemoryBucket;
	let services: ReturnType<typeof createServices>;
	let pid: ProjectId;
	let nid: NotebookId;
	let sessionId: SessionId;
	let token: string;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		services = createServices(bucket);
		pid = (await services.projects.createProject({ name: 'P', description: '' }, ACTOR)).id;
		nid = (
			await services.notebooks.createNotebook(
				pid,
				{ title: 'N', description: '', code: 'old' },
				ACTOR,
			)
		).id;
		sessionId = (
			await services.sessions.createSession({
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
				kernel_auth_token: TEST_KERNEL_AUTH_TOKEN,
			})
		).session_id;
		token = await signProxyToken(pid, sessionId, SECRET);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	async function savePage(session?: unknown) {
		await services.notebooks.commitSession(
			pid,
			nid,
			{
				code: CODE,
				session: session === undefined ? undefined : JSON.stringify(session),
				page: await serializedEditorPage(CODE, editorPageTemplate()),
			},
			ACTOR,
		);
	}

	function app(
		options: {
			user?: UserId | null;
			instantNotebookPreview?: boolean;
			appBaseUrl?: string;
			assetUrl?: string;
			/** End every wait at once, as if the sandbox never started. */
			neverStarts?: boolean;
		} = {},
	) {
		const sleeps: number[] = [];
		const deps = makeTestDeps(bucket, {
			authenticator: authAs(options.user === undefined ? ACTOR : options.user),
			sleep: async (ms) => {
				sleeps.push(ms);
				if (options.neverStarts) throw new Error('stop waiting');
			},
			sandbox: {
				bucket: { name: 'test', endpoint: '' },
				hostname: 'localhost',
				workdir: '/workspace',
				persistWorkspace: 'source',
				exposure: new ProxyExposure(SECRET),
				instantNotebookPreview: options.instantNotebookPreview ?? true,
				appBaseUrl: options.appBaseUrl,
				assetUrl: options.assetUrl,
			},
		});
		const hono = new Hono();
		hono.use('*', sandboxProxyMiddleware(deps));
		return {
			deps,
			sleeps,
			get: (path = '/', init?: RequestInit) =>
				hono.request(`https://hub.example.com/proxy/${token}${path}`, init),
		};
	}

	const setRunning = () =>
		services.sessions.setRunning(pid, sessionId, `/proxy/${token}/`, false, ORIGIN);

	it('serves the saved page with its outputs before the sandbox runs', async () => {
		await savePage({
			version: '1',
			cells: [{ id: 'a', code_hash: null, outputs: [], console: [] }],
		});
		const response = await app().get('/?theme=dark');
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
		expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
		const html = await response.text();
		expect(editorPageMountConfig(html).session).toEqual({
			version: '1',
			cells: [{ id: 'a', code_hash: null, outputs: [], console: [] }],
		});
		expect(html).toContain(`<base href="/proxy/${token}/" />`);
		expect(html).toContain('data-marimohub="editor-page"');
	});

	it('returns the retry document when the saved page read stalls', async () => {
		const { deps, get } = app();
		const started = Promise.withResolvers<void>();
		vi.spyOn(deps.services.notebooks, 'getEditorPage').mockImplementation(() => {
			started.resolve();
			return new Promise(() => {});
		});
		vi.useFakeTimers();
		try {
			const pending = get('/');
			await started.promise;
			await vi.advanceTimersByTimeAsync(2000);
			const response = await pending;
			expect(response.status).toBe(503);
			expect(await response.text()).toContain('http-equiv="refresh"');
		} finally {
			vi.useRealTimers();
		}
	});

	it('routes the page below a deployment prefix', async () => {
		await savePage();
		const response = await app({ appBaseUrl: 'https://example.com/hub/' }).get();
		expect(await response.text()).toContain(`<base href="/hub/proxy/${token}/" />`);
	});

	it('serves no page without the feature, and never contacts compute', async () => {
		await savePage();
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		const response = await app({ instantNotebookPreview: false }).get();
		expect(response.status).toBe(410);
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		['an unauthenticated caller', null, 401],
		['a caller outside the project', uid('user_stranger'), 404],
	] as const)('withholds the page from %s', async (_name, user, status) => {
		await savePage({ version: '1', cells: [] });
		const response = await app({ user }).get();
		expect([status, 403]).toContain(response.status);
		expect(await response.text()).not.toContain('editor-page');
	});

	it('withholds the page for an invalid routing token', async () => {
		await savePage();
		token = `${token}x`;
		expect((await app().get()).status).toBe(403);
	});

	it('holds a page request until the sandbox runs, then forwards it', async () => {
		await savePage();
		const fetch = vi.fn(async (_url: string | URL | Request) => new Response('ok'));
		vi.stubGlobal('fetch', fetch);
		const { get, sleeps, deps } = app();
		deps.sleep = async (ms) => {
			sleeps.push(ms);
			if (sleeps.length === 2) await setRunning();
		};
		const response = await get('/health');
		expect(response.status).toBe(200);
		expect(sleeps).toHaveLength(2);
		expect(fetch).toHaveBeenCalledOnce();
		expect(String(fetch.mock.calls[0][0])).toBe(`${ORIGIN}/proxy/${token}/health`);
	});

	it('shares one poll loop between the requests a page holds open', async () => {
		await savePage();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('ok')),
		);
		const { get, sleeps, deps } = app();
		const getSession = vi.spyOn(deps.services.sessions, 'getSession');
		deps.sleep = async (ms) => {
			sleeps.push(ms);
			if (sleeps.length === 3) await setRunning();
		};
		const before = getSession.mock.calls.length;
		const responses = await Promise.all([get('/health'), get('/api/version'), get('/api/status')]);
		expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
		expect(sleeps).toHaveLength(3);
		// Three admissions before and after the wait, plus one read per poll.
		expect(getSession.mock.calls.length - before).toBeLessThanOrEqual(3 + 3 + 3);
	});

	it('answers 503 with a retry hint while the sandbox is still starting', async () => {
		await savePage();
		const now = vi.spyOn(Date, 'now');
		let clock = 1_000_000;
		now.mockImplementation(() => clock);
		const { get, deps } = app();
		deps.sleep = async (ms) => {
			clock += ms;
		};
		const response = await get('/health');
		now.mockRestore();
		expect(response.status).toBe(503);
		expect(response.headers.get('retry-after')).toBe('1');
		expect(await response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
	});

	it('answers 503 when the session cannot be watched', async () => {
		await savePage();
		const { get, deps } = app();
		deps.sleep = async () => {
			throw new Error('timer unavailable');
		};
		expect((await get('/health')).status).toBe(503);
	});

	it('rejects held requests once the session fails', async () => {
		await savePage();
		const { get, deps, sleeps } = app();
		deps.sleep = async (ms) => {
			sleeps.push(ms);
			await services.sessions.markFailed(pid, sessionId, { code: 'UNAVAILABLE', message: 'boom' });
		};
		expect((await get('/health')).status).toBe(410);
	});

	it('answers the editor URL with a page that asks again when the version has no saved page', async () => {
		const { get, sleeps } = app();
		const waiting = await get('/?theme=dark');
		expect(waiting.status).toBe(503);
		expect(waiting.headers.get('content-type')).toBe('text/html; charset=utf-8');
		expect(waiting.headers.get('cache-control')).toBe('private, no-store');
		const html = await waiting.text();
		// A frame never retries a navigation; without this it would show an error forever.
		expect(html).toContain('<meta http-equiv="refresh" content="2">');
		expect(html).not.toContain(token);
		// Answered at once: a held navigation would trip the app's "not loading" notice.
		expect(sleeps).toEqual([]);

		await setRunning();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('<html>live</html>')),
		);
		expect(await (await get('/?theme=dark')).text()).toBe('<html>live</html>');
	});

	it('forwards the document to the kernel once the session runs', async () => {
		await savePage();
		await setRunning();
		const fetch = vi.fn(async () => new Response('<html>live</html>'));
		vi.stubGlobal('fetch', fetch);
		expect(await (await app().get('/')).text()).toBe('<html>live</html>');
	});

	it.each([
		['the page request arrives first', true],
		['the running-only request arrives first', false],
	])(
		'answers each caller by its own policy when admissions coalesce: %s',
		async (_name, pageFirst) => {
			await savePage();
			const { deps } = app();
			// Hold the session read so the second caller joins the first caller's load.
			const gate = Promise.withResolvers<void>();
			const getSession = deps.services.sessions.getSession.bind(deps.services.sessions);
			const reads = vi
				.spyOn(deps.services.sessions, 'getSession')
				.mockImplementation(async (...args) => {
					await gate.promise;
					return getSession(...args);
				});
			const request = () => new Request(`https://hub.example.com/proxy/${token}/`);
			const page = () => authorizeProxyRequest(request(), deps, true, true);
			const runningOnly = () => authorizeProxyRequest(request(), deps);
			const first = pageFirst ? page() : runningOnly();
			await vi.waitFor(() => expect(reads).toHaveBeenCalled());
			const second = pageFirst ? runningOnly() : page();
			await new Promise((resolve) => setTimeout(resolve, 10));
			gate.resolve();
			const [pageDecision, runningOnlyDecision] = pageFirst
				? [await first, await second]
				: [await second, await first];
			expect(pageDecision).toMatchObject({ kind: 'starting', sessionId });
			expect(runningOnlyDecision).toMatchObject({ kind: 'reject', status: 410 });
		},
	);

	describe('unhappy paths', () => {
		const metricCalls = (deps: { metrics?: unknown }) =>
			(deps.metrics as { increment: ReturnType<typeof vi.fn> }).increment.mock.calls.filter(
				([name]) => name === 'editor_page.served',
			);

		function instrumented(options: Parameters<typeof app>[0] = {}) {
			const env = app(options);
			env.deps.metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() } as never;
			return env;
		}

		it('redirects the editor URL without its trailing slash, keeping the query', async () => {
			await savePage();
			const response = await app().get('?theme=dark');
			expect(response.status).toBe(308);
			// Relative, so it is also correct behind a prefix that a reverse proxy strips.
			expect(response.headers.get('location')).toBe(`${token}/?theme=dark`);
			const target = new URL(
				response.headers.get('location')!,
				`https://example.com/hub/proxy/${token}`,
			);
			expect(target.pathname).toBe(`/hub/proxy/${token}/`);
		});

		it('asks again later when storage fails while reading the page', async () => {
			await savePage();
			const { get, deps } = instrumented();
			vi.spyOn(deps.services.notebooks, 'getEditorPage').mockRejectedValue(
				new Error('storage unavailable: secret-detail'),
			);
			const logs = captureConsole();
			const response = await get('/');
			logs.restore();
			expect(response.status).toBe(503);
			const html = await response.text();
			expect(html).toContain('http-equiv="refresh"');
			expect(html).not.toContain('secret-detail');
			expect(metricCalls(deps)).toEqual([['editor_page.served', 1, { outcome: 'error' }]]);
			const line = logs.lines.find((entry) => entry.includes('editor_page_unavailable'));
			expect(line).toBeDefined();
			expect(line).not.toContain(token);
			expect(line).not.toContain('secret-detail');
		});

		describe('a frame opened below the editor URL', () => {
			const navigate = { 'sec-fetch-mode': 'navigate', accept: 'text/html,*/*;q=0.8' };

			it.each([
				['fetch metadata', navigate],
				['an HTML accept header on an insecure origin', { accept: 'text/html,*/*;q=0.8' }],
			])('gets a document that asks again, recognized by %s', async (_name, headers) => {
				await savePage();
				const { get, sleeps } = app();
				const response = await get('/notebooks/other.py?theme=dark', { headers });
				expect(response.status).toBe(503);
				expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
				const html = await response.text();
				expect(html).toContain('http-equiv="refresh"');
				// The saved page is the editor's own document, not this path's.
				expect(html).not.toContain('editor-page');
				// Answered at once; a navigation held to its limit would end in a JSON error.
				expect(sleeps).toEqual([]);
			});

			it('reaches the kernel once the session runs', async () => {
				await savePage();
				await setRunning();
				const fetch = vi.fn(
					async (_url: string | URL | Request) => new Response('<html>live</html>'),
				);
				vi.stubGlobal('fetch', fetch);
				const response = await app().get('/notebooks/other.py', { headers: navigate });
				expect(await response.text()).toBe('<html>live</html>');
				expect(String(fetch.mock.calls[0][0])).toBe(`${ORIGIN}/proxy/${token}/notebooks/other.py`);
			});

			it.each([
				['a script fetch that accepts HTML', { 'sec-fetch-mode': 'cors', accept: 'text/html' }],
				['a request for JSON', { accept: 'application/json, text/html' }],
				['a request without headers', {}],
			])('is not mistaken for %s', async (_name, headers) => {
				await savePage();
				const response = await app({ neverStarts: true }).get('/api/status', { headers });
				expect(response.status).toBe(503);
				expect(response.headers.get('content-type')).toContain('application/json');
			});

			it('holds a form post instead of answering it with a document', async () => {
				await savePage();
				const response = await app({ neverStarts: true }).get('/notebooks/other.py', {
					method: 'POST',
					headers: navigate,
				});
				expect(response.headers.get('content-type')).toContain('application/json');
			});

			it('withholds the document from a caller without access', async () => {
				await savePage();
				const response = await app({ user: null }).get('/notebooks/other.py', {
					headers: navigate,
				});
				expect(response.status).toBe(401);
				expect(await response.text()).not.toContain('http-equiv="refresh"');
			});
		});

		it("keeps the JSON answer for the page's own requests", async () => {
			await savePage();
			const { get } = app({ neverStarts: true });
			const response = await get('/api/version');
			expect(response.status).toBe(503);
			expect(response.headers.get('content-type')).toContain('application/json');
		});

		it('asks again later instead of serving a page from an asset origin that changed', async () => {
			await savePage();
			// The saved page loads its frontend from cdn.example.
			const current = instrumented({ assetUrl: 'https://cdn.example' });
			expect((await current.get('/')).status).toBe(200);
			const moved = instrumented({ assetUrl: 'https://hub.example.com/_marimo/{version}' });
			const response = await moved.get('/');
			expect(response.status).toBe(503);
			expect(await response.text()).toContain('http-equiv="refresh"');
			expect(metricCalls(moved.deps)).toEqual([['editor_page.served', 1, { outcome: 'miss' }]]);
		});

		it('counts hits and misses', async () => {
			const first = instrumented();
			await first.get('/');
			expect(metricCalls(first.deps)).toEqual([['editor_page.served', 1, { outcome: 'miss' }]]);
			await savePage();
			const second = instrumented();
			await second.get('/');
			expect(metricCalls(second.deps)).toEqual([['editor_page.served', 1, { outcome: 'hit' }]]);
		});

		it('asks again later instead of serving a page whose route would need escaping', async () => {
			await savePage();
			const { get, deps } = instrumented({ appBaseUrl: 'https://example.com/a&b' });
			const response = await get('/');
			expect(response.status).toBe(503);
			expect(await response.text()).toContain('http-equiv="refresh"');
			expect(metricCalls(deps)).toEqual([['editor_page.served', 1, { outcome: 'miss' }]]);
		});

		it.each(['HEAD', 'POST', 'PUT', 'DELETE'])(
			'holds a %s to the editor URL instead of answering with the page',
			async (method) => {
				await savePage();
				const { get } = app({ neverStarts: true });
				const response = await get('/', { method });
				expect(response.status).toBe(503);
				expect(await response.text()).not.toContain('editor-page');
			},
		);

		it.each(['/index.html', '/assets/index.js', '/api/version', '/health', '//'])(
			'never serves the page at %s',
			async (path) => {
				await savePage();
				const { get } = app({ neverStarts: true });
				const response = await get(path);
				expect(await response.text()).not.toContain('editor-page');
			},
		);

		it('keeps waiting through a storage fault while watching the session', async () => {
			await savePage();
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response('ok')),
			);
			const { get, deps, sleeps } = app();
			const getSession = deps.services.sessions.getSession.bind(deps.services.sessions);
			let failures = 2;
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				if (sleeps.length === 1)
					vi.spyOn(deps.services.sessions, 'getSession').mockImplementation(async (...args) => {
						if (failures-- > 0) throw new Error('storage unavailable');
						return getSession(...args);
					});
				if (sleeps.length === 4) await setRunning();
			};
			const response = await get('/health');
			expect(response.status).toBe(200);
			expect(sleeps).toHaveLength(4);
		});

		it.each(['timeout', 'abort'] as const)(
			'releases a request on %s during a stalled poll',
			async (end) => {
				const { get, deps } = app();
				const controller = new AbortController();
				const polling = Promise.withResolvers<void>();
				deps.sleep = async () => {
					vi.spyOn(deps.services.sessions, 'getSession').mockImplementationOnce(() => {
						polling.resolve();
						return new Promise(() => {});
					});
				};
				vi.useFakeTimers();
				try {
					const held = get('/health', { signal: controller.signal });
					await polling.promise;
					if (end === 'abort') controller.abort();
					else await vi.advanceTimersByTimeAsync(20_000);
					expect((await held).status).toBe(503);

					await vi.advanceTimersByTimeAsync(20_000);
					deps.sleep = async () => {
						await setRunning();
					};
					vi.stubGlobal('fetch', async () => new Response('live'));
					expect((await get('/health')).status).toBe(200);
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it('answers 404 when the session is deleted while a request waits', async () => {
			await savePage();
			const { get, deps } = app();
			deps.sleep = async () => {
				await bucket.delete(paths.session(pid, sessionId));
			};
			expect((await get('/health')).status).toBe(404);
		});

		it('answers 404 when the notebook is deleted while a request waits', async () => {
			await savePage();
			const { get, deps } = app();
			deps.sleep = async () => {
				await services.notebooks.deleteNotebook(pid, nid, ACTOR);
				await setRunning();
			};
			expect((await get('/health')).status).toBe(404);
		});

		it('starts a new watch after one ends without the sandbox', async () => {
			await savePage();
			const now = vi.spyOn(Date, 'now');
			let clock = 1_000_000;
			now.mockImplementation(() => clock);
			const { get, deps, sleeps } = app();
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				clock += ms;
			};
			expect((await get('/health')).status).toBe(503);
			const first = sleeps.length;
			expect(first).toBeGreaterThan(1);
			vi.stubGlobal(
				'fetch',
				vi.fn(async () => new Response('ok')),
			);
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				await setRunning();
			};
			const response = await get('/health');
			now.mockRestore();
			expect(response.status).toBe(200);
			expect(sleeps).toHaveLength(first + 1);
		});

		it.each([
			['suspended', 403],
			['unverifiable', 503],
		] as const)('withholds the page from a %s user', async (state, status) => {
			await savePage({ version: '1', cells: [] });
			const { get, deps } = app();
			const suspended = vi.spyOn(deps.services.identities, 'isSuspended');
			if (state === 'suspended') suspended.mockResolvedValue(true);
			else suspended.mockRejectedValue(new UnavailableError('down'));
			const response = await get('/');
			expect(response.status).toBe(status);
			expect(await response.text()).not.toContain('editor-page');
		});

		it('withholds the page once the session authorization has expired', async () => {
			await savePage();
			const session = await services.sessions.createSession({
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
				authorization_expires_at: '2000-01-01T00:00:00.000Z',
			});
			token = await signProxyToken(pid, session.session_id, SECRET);
			const response = await app().get('/');
			expect(response.status).toBe(410);
		});

		it.each(['session', 'credential', 'entitlements'] as const)(
			'withholds the saved page on %s expiry during the read',
			async (kind) => {
				await savePage();
				const { deps, get } = app();
				const now = Date.now();
				const expiresAt = new Date(now + 1000).toISOString();
				if (kind === 'session') {
					await services.sessions.tightenAuthorizationDeadline(pid, sessionId, expiresAt);
				} else {
					const user = (await deps.authenticator.authenticate(
						new Request('https://hub.example.com'),
					))!;
					vi.spyOn(deps.authenticator, 'authenticate').mockResolvedValue({
						...user,
						...(kind === 'credential'
							? { credential: { ...user.credential, expiresAt } }
							: { entitlementsExpiresAt: expiresAt }),
					});
				}
				const page = await services.notebooks.getEditorPage(pid, nid);
				const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
				try {
					vi.spyOn(deps.services.notebooks, 'getEditorPage').mockImplementation(async () => {
						clock.mockReturnValue(now + 1000);
						return page;
					});
					const response = await get('/');
					expect(response.status).toBe(503);
					expect(await response.text()).not.toContain('data-marimohub="editor-page"');
				} finally {
					clock.mockRestore();
				}
			},
		);

		it('withholds the page for a token signed for another project', async () => {
			await savePage();
			const other = await services.projects.createProject(
				{ name: 'Other', description: '' },
				ACTOR,
			);
			token = await signProxyToken(other.id, sessionId, SECRET);
			expect((await app().get('/')).status).toBe(404);
		});

		it('re-checks access on every page request', async () => {
			await savePage();
			const { get, deps } = app();
			expect((await get('/')).status).toBe(200);
			deps.authenticator = authAs(null);
			expect((await get('/')).status).toBe(401);
		});

		it('does not serve the saved page to a temporary editor', async () => {
			// Its sandbox starts from the revision chosen at admission, which the persistent
			// editor can leave behind the page with a save.
			await savePage();
			const session = await services.sessions.createSession({
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
				ephemeral: true,
			});
			token = await signProxyToken(pid, session.session_id, SECRET);
			const response = await app().get('/');
			expect(response.status).toBe(410);
			expect(await response.text()).not.toContain('editor-page');
		});

		it('serves the newest saved outputs, not a cached page', async () => {
			await savePage({
				version: '1',
				cells: [{ id: 'first', code_hash: null, outputs: [], console: [] }],
			});
			const { get } = app();
			expect(await (await get('/')).text()).toContain('"first"');
			await savePage({
				version: '1',
				cells: [{ id: 'second', code_hash: null, outputs: [], console: [] }],
			});
			const html = await (await get('/')).text();
			expect(html).toContain('"second"');
			expect(html).not.toContain('"first"');
		});
	});

	describe('before the start request has created the session record', () => {
		let pending: SessionId;
		let cookie: string;

		// The start request announces this session and signs a grant, but has not written it.
		beforeEach(async () => {
			pending = SessionIdFactory.create();
			token = await signProxyToken(pid, pending, SECRET);
			cookie = await grantCookie();
		});

		async function grantCookie(
			overrides: Partial<Parameters<typeof signEditorPageGrant>[1]> = {},
			secret = SECRET,
			now?: () => number,
		) {
			const grant = { projectId: pid, notebookId: nid, sessionId: pending, userId: ACTOR };
			return `theme=dark; mhub_editor_page=${await signEditorPageGrant(secret, { ...grant, ...overrides }, now)}`;
		}

		const createRecord = () =>
			services.sessions.createSession({
				session_id: pending,
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
				kernel_auth_token: TEST_KERNEL_AUTH_TOKEN,
			});

		it('serves the saved page to the caller that the start request authorized', async () => {
			await savePage({ version: '1', cells: [] });
			const response = await app().get('/', { headers: { cookie } });
			expect(response.status).toBe(200);
			const html = await response.text();
			expect(html).toContain('data-marimohub="editor-page"');
			expect(html).toContain(`<base href="/proxy/${token}/" />`);
		});

		it('answers with the reloading document when the notebook has no saved page', async () => {
			const response = await app().get('/', { headers: { cookie } });
			expect(response.status).toBe(503);
			expect(await response.text()).toContain('http-equiv="refresh"');
		});

		it('requires proxy access from the credential presenting the grant', async () => {
			const { deps, get } = app();
			vi.spyOn(deps.authenticator, 'authenticate').mockResolvedValue({
				id: ACTOR,
				email: 'editor@example.com',
				credential: {
					kind: 'personal-access-token',
					grant: { actions: ['session.start'], projects: [pid] },
				},
			});
			expect((await get('/', { headers: { cookie } })).status).toBe(403);
		});

		it('applies notebook labels even before admission creates the session', async () => {
			await services.notebooks.setSecurityLabels(
				pid,
				nid,
				{ classification: 'SECRET', compartments: [] },
				ACTOR,
			);
			expect((await app().get('/', { headers: { cookie } })).status).toBe(404);
		});

		it('treats the session as unknown without a grant', async () => {
			await savePage();
			const response = await app().get('/');
			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain('editor-page');
		});

		it.each([
			['another user', () => grantCookie({ userId: uid('user_other') })],
			['another session', () => grantCookie({ sessionId: SessionIdFactory.create() })],
			['another project', () => grantCookie({ projectId: ProjectIdFactory.create() })],
			['another signing secret', () => grantCookie({}, `${SECRET}x`)],
			['a time that has passed', () => grantCookie({}, SECRET, () => Date.now() - 61_000)],
			['no signature', async () => 'mhub_editor_page=a.b.c'],
		])('rejects a grant for %s', async (_name, forged) => {
			await savePage();
			const response = await app().get('/', { headers: { cookie: await forged() } });
			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain('editor-page');
		});

		it('serves the page of the notebook that the grant names, not one the caller picks', async () => {
			await savePage({
				version: '1',
				cells: [{ id: 'from the granted notebook', code_hash: null, outputs: [], console: [] }],
			});
			const other = await services.notebooks.createNotebook(
				pid,
				{ title: 'Other', description: '', code: 'other' },
				ACTOR,
			);
			const html = await (
				await app().get('/', { headers: { cookie: await grantCookie({ notebookId: other.id }) } })
			).text();
			expect(html).not.toContain('from the granted notebook');
		});

		it.each([
			['unauthenticated', 401],
			['suspended', 403],
		] as const)('still requires a signed-in, active user: %s', async (state, status) => {
			await savePage();
			const env = app(state === 'unauthenticated' ? { user: null } : {});
			if (state === 'suspended')
				vi.spyOn(env.deps.services.identities, 'isSuspended').mockResolvedValue(true);
			expect((await env.get('/', { headers: { cookie } })).status).toBe(status);
		});

		it('ignores the grant without the feature and for running-only callers', async () => {
			await savePage();
			expect(
				(await app({ instantNotebookPreview: false }).get('/', { headers: { cookie } })).status,
			).toBe(404);
			const request = new Request(`https://hub.example.com/proxy/${token}/ws`, {
				headers: { cookie },
			});
			expect(await authorizeProxyRequest(request, app().deps)).toMatchObject({
				kind: 'reject',
				status: 404,
			});
			const disabled = app({ instantNotebookPreview: false });
			expect(await authorizeProxyRequest(request, disabled.deps, true, true)).toMatchObject({
				kind: 'reject',
				status: 404,
			});
		});

		it("holds the page's requests until the record exists and the sandbox runs", async () => {
			await savePage();
			const fetch = vi.fn(
				async (_url: string | URL | Request, _init?: RequestInit) => new Response('ok'),
			);
			vi.stubGlobal('fetch', fetch);
			const { get, deps, sleeps } = app();
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				if (sleeps.length === 2) await createRecord();
				if (sleeps.length === 4)
					await services.sessions.setRunning(pid, pending, `/proxy/${token}/`, false, ORIGIN);
			};
			const response = await get('/health', { headers: { cookie } });
			expect(response.status).toBe(200);
			expect(sleeps).toHaveLength(4);
			expect(String(fetch.mock.calls[0][0])).toBe(`${ORIGIN}/proxy/${token}/health`);
			// The grant is the hub's own cookie and never reaches the sandbox.
			const forwarded = new Headers(fetch.mock.calls[0][1]?.headers);
			expect(forwarded.get('cookie')).toBeNull();
		});

		it('stops holding when the grant expires and no record appeared', async () => {
			await savePage();
			const now = vi.spyOn(Date, 'now');
			let clock = Date.now();
			now.mockImplementation(() => clock);
			const { get, deps, sleeps } = app();
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				if (sleeps.length === 3) clock += 61_000;
			};
			const response = await get('/health', { headers: { cookie } });
			now.mockRestore();
			expect(response.status).toBe(404);
			expect(sleeps).toHaveLength(3);
		});

		it('uses the session record, not the grant, once the record exists', async () => {
			await savePage();
			await createRecord();
			// A grant for another notebook no longer decides anything.
			const other = await grantCookie({ notebookId: NotebookIdFactory.create() });
			const response = await app().get('/', { headers: { cookie: other } });
			expect(response.status).toBe(200);
			expect(await response.text()).toContain('data-marimohub="editor-page"');
			// And a caller without access is refused whatever cookie it sends.
			const stranger = await app({ user: uid('user_stranger') }).get('/', { headers: { cookie } });
			expect([403, 404]).toContain(stranger.status);
		});
	});

	describe('WebSocket upgrades', () => {
		const upgrade = () =>
			new Request(`https://hub.example.com/proxy/${token}/ws?session_id=s_1`, {
				headers: { upgrade: 'websocket' },
			});

		it('holds the handshake of a starting session until the sandbox runs', async () => {
			const { deps, sleeps } = app();
			deps.sleep = async (ms) => {
				sleeps.push(ms);
				if (sleeps.length === 3) await setRunning();
			};
			expect(await authorizeProxyUpgrade(upgrade(), deps)).toMatchObject({
				kind: 'forward',
				targetUrl: `${ORIGIN}/proxy/${token}/ws?session_id=s_1`,
			});
			expect(sleeps).toHaveLength(3);
		});

		it('asks the page to retry when the sandbox is still starting at the limit', async () => {
			const now = vi.spyOn(Date, 'now');
			let clock = 1_000_000;
			now.mockImplementation(() => clock);
			const { deps } = app();
			deps.sleep = async (ms) => {
				clock += ms;
			};
			const decision = await authorizeProxyUpgrade(upgrade(), deps);
			now.mockRestore();
			// A 5xx is retried; a 4xx would stop marimo's stream for good.
			expect(decision).toMatchObject({ kind: 'reject', status: 503 });
		});

		it('refuses at once when the session failed while the handshake waited', async () => {
			const { deps } = app();
			deps.sleep = async () => {
				await services.sessions.markFailed(pid, sessionId, { code: 'UNAVAILABLE', message: 'x' });
			};
			expect(await authorizeProxyUpgrade(upgrade(), deps)).toMatchObject({
				kind: 'reject',
				status: 410,
			});
		});

		it('still requires access before it waits', async () => {
			const { deps, sleeps } = app({ user: uid('user_stranger') });
			const decision = await authorizeProxyUpgrade(upgrade(), deps);
			expect(decision.kind).toBe('reject');
			expect(sleeps).toEqual([]);
		});

		it('does not wait without the feature', async () => {
			const { deps, sleeps } = app({ instantNotebookPreview: false });
			expect(await authorizeProxyUpgrade(upgrade(), deps)).toMatchObject({
				kind: 'reject',
				status: 410,
			});
			expect(sleeps).toEqual([]);
		});

		it('forwards a running session without waiting', async () => {
			await setRunning();
			const { deps, sleeps } = app();
			expect((await authorizeProxyUpgrade(upgrade(), deps)).kind).toBe('forward');
			expect(sleeps).toEqual([]);
		});
	});

	it('gives each held request its own limit, however late it joins the poll loop', async () => {
		await savePage();
		const now = vi.spyOn(Date, 'now');
		let clock = 1_000_000;
		now.mockImplementation(() => clock);
		const { get, deps } = app();
		let late: Promise<Response> | undefined;
		let lateAt = 0;
		deps.sleep = async (ms) => {
			clock += ms;
			// A second request arrives 15 seconds into the first one's wait.
			if (!late && clock - 1_000_000 >= 15_000) {
				lateAt = clock;
				late = Promise.resolve(get('/api/status'));
			}
		};
		const firstAt = clock;
		const first = await get('/health');
		const firstHeld = clock - firstAt;
		const second = await late!;
		now.mockRestore();
		expect(first.status).toBe(503);
		expect(second.status).toBe(503);
		expect(firstHeld).toBeGreaterThanOrEqual(20_000);
		// marimo counts each refusal against ten attempts, so a short hold would waste one.
		expect(clock - lateAt).toBeGreaterThanOrEqual(20_000);
	});

	it('keeps WebSocket and other callers on the running-only decision', async () => {
		await savePage();
		const { deps } = app();
		const request = new Request(`https://hub.example.com/proxy/${token}/ws`);
		expect(await authorizeProxyRequest(request, deps)).toMatchObject({
			kind: 'reject',
			status: 410,
		});
	});

	it.each(['app', 'preview'] as const)(
		'does not serve an editor page to %s sessions',
		async (kind) => {
			await savePage();
			const session = await services.sessions.createSession({
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
				...(kind === 'app'
					? { mode: 'app' as const }
					: {
							origin: {
								type: 'preview' as const,
								notebook_id: nid,
								preview_id: 'prv_test' as never,
								revision_id: 'rev' as never,
								commit: 'a'.repeat(40),
							},
						}),
			});
			token = await signProxyToken(pid, session.session_id, SECRET);
			const response = await app().get('/');
			expect(response.status).not.toBe(200);
		},
	);
});
