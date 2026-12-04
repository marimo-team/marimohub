import { SourceControlRateLimitError } from '@marimo-hub/core/ports/source-control-account';
import { makeTestGitHubAccount } from '../testing/githubAccount';
import { mockRuntimeCapture } from '../testing/runtimeCapture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createServices,
	mintGitHubTokenCredential,
	paths,
	UnavailableError,
} from '@marimo-hub/core';
import type {
	GitHubTokenCredentialClaims,
	NotebookId,
	ProjectId,
	Session,
	SessionId,
} from '@marimo-hub/core';
import { ACTOR, fakeComputeFrom, makeFakeSandbox, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import type { ApiDeps } from '../context';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

beforeEach(mockRuntimeCapture);

const KEY = 'test-session-secret';
const STRANGER = uid('user_stranger');

describe('GitHub token endpoint', () => {
	let bucket: MemoryBucket;
	let pid: ProjectId;
	let nid: NotebookId;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		const services = createServices(bucket);
		pid = (await services.projects.createProject({ name: 'P', description: 'd' }, ACTOR))
			.id as ProjectId;
		nid = (
			await services.notebooks.createNotebook(
				pid,
				{ title: 'NB', description: 'd', code: 'import marimo as mo' },
				ACTOR,
			)
		).id as NotebookId;
	});
	afterEach(() => vi.restoreAllMocks());

	const sessionsPath = () => `/projects/${pid}/notebooks/${nid}/sessions`;

	const start = async (
		options: {
			connected?: boolean;
			editIntent?: 'temporary';
			sharing?: 'shared' | 'exclusive';
			enabled?: boolean;
			mode?: 'edit' | 'app';
			userId?: ReturnType<typeof uid>;
		} = {},
	) => {
		const { accounts, provider } = makeTestGitHubAccount(bucket);
		const userId = options.userId ?? ACTOR;
		const connect = async () => {
			const state = new URL(await accounts.begin(userId, 'browser')).searchParams.get('state')!;
			await accounts.complete(userId, 'browser', state, 'code');
		};
		if (options.connected ?? true) await connect();
		const { instance, calls } = makeFakeSandbox();
		const api = createTestApi({
			bucket,
			userId,
			compute: fakeComputeFrom(instance),
			deps: {
				sandbox: {
					bucket: { name: 'test', endpoint: '' },
					hostname: 'localhost',
					workdir: '/workspace',
					persistWorkspace: 'source',
					appBaseUrl: 'https://hub.example.com',
				},
				policy: { editorSandboxSharing: options.sharing ?? 'exclusive' },
				githubPublishActor: 'user',
				githubAccounts: accounts,
				...((options.enabled ?? true) ? { githubTokenEndpoint: { keyMaterial: KEY } } : {}),
			} as Partial<ApiDeps>,
		});
		const session = await expectOk<Session>(
			await api.request('POST', sessionsPath(), {
				mode: options.mode,
				edit_intent: options.editIntent,
			}),
		);
		const env = calls.setEnvVars.find((vars) => vars.MARIMOHUB_GITHUB_TOKEN_URL);
		const fetchToken = (authorization = env?.MARIMOHUB_GITHUB_TOKEN_CREDENTIAL ?? '') =>
			api.app.request('/api/github/v1/token', { headers: { Authorization: authorization } });
		const signToken = (overrides: Partial<GitHubTokenCredentialClaims> = {}) =>
			mintGitHubTokenCredential(KEY, {
				projectId: pid,
				sessionId: session.session_id,
				userId,
				subject: { email: `${userId}@example.com`, credential: { kind: 'development' } },
				...overrides,
			});
		return { ...api, accounts, provider, connect, calls, env, session, fetchToken, signToken };
	};

	it('injects the endpoint and a session credential, never the GitHub token itself', async () => {
		const { env, calls, provider } = await start();
		expect(new URL(env!.MARIMOHUB_GITHUB_TOKEN_URL).href).toBe(
			'https://hub.example.com/api/github/v1/token',
		);
		expect(env!.MARIMOHUB_GITHUB_TOKEN_CREDENTIAL).toBeTruthy();
		const names = calls.setEnvVars.flatMap(Object.keys);
		expect(names).not.toContain('GH_TOKEN');
		expect(names).not.toContain('GITHUB_TOKEN');
		expect(JSON.stringify(calls.setEnvVars)).not.toContain('secret-access');
		expect(provider.refresh).not.toHaveBeenCalled();
	});

	it.each([
		{ name: 'disabled', options: { enabled: false } },
		{ name: 'temporary editor', options: { editIntent: 'temporary' as const } },
		{ name: 'shared editor sandbox', options: { sharing: 'shared' as const } },
		{ name: 'app session', options: { mode: 'app' as const } },
	])('starts without GitHub variables when $name', async ({ options }) => {
		const { env, session } = await start(options);
		expect(session.status).toBe('running');
		expect(env).toBeUndefined();
	});

	it("serves the owner's token with no-store", async () => {
		const { fetchToken, provider } = await start();
		const res = await fetchToken();
		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({
			success: true,
			data: { token: 'secret-access', expires_at: expect.any(String) },
		});
		expect(provider.identity).toHaveBeenLastCalledWith('secret-access');
	});

	it('accepts a Bearer-prefixed credential', async () => {
		const { fetchToken, env } = await start();
		expect((await fetchToken(`Bearer ${env!.MARIMOHUB_GITHUB_TOKEN_CREDENTIAL}`)).status).toBe(200);
	});

	it('rejects a missing, forged, or foreign-key credential', async () => {
		const { fetchToken, session } = await start();
		await expectError(await fetchToken(''), 401, 'UNAUTHORIZED');
		await expectError(await fetchToken('a.b.c'), 401, 'UNAUTHORIZED');
		const foreign = await mintGitHubTokenCredential('other-key', {
			projectId: pid,
			sessionId: session.session_id,
			userId: ACTOR,
			subject: { email: 'a@example.com', credential: { kind: 'development' } },
		});
		await expectError(await fetchToken(foreign), 401, 'UNAUTHORIZED');
	});

	it('rejects a credential bound to a different user', async () => {
		const { fetchToken, signToken, provider } = await start();
		vi.mocked(provider.identity).mockClear();
		await expectError(await fetchToken(await signToken({ userId: STRANGER })), 403, 'FORBIDDEN');
		expect(provider.identity).not.toHaveBeenCalled();
	});

	it('rejects a reclaimed sandbox', async () => {
		const { fetchToken, session } = await start();
		await createServices(bucket).sessions.markSandboxReclaimed(
			pid,
			session.session_id as SessionId,
			new Date().toISOString(),
		);
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
	});

	it('stops serving a removed member', async () => {
		const services = createServices(bucket);
		await services.projects.addMember(pid, { user_id: STRANGER }, 'editor', ACTOR);
		const { fetchToken } = await start({ userId: STRANGER });
		expect((await fetchToken()).status).toBe(200);
		await services.projects.removeMember(pid, STRANGER, ACTOR);
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
	});

	it('rejects a suspended owner', async () => {
		const { fetchToken, deps } = await start();
		await deps.services.identities.setSuspension(ACTOR, true);
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
	});

	it('rejects a session that became shared', async () => {
		const { fetchToken, session } = await start();
		const key = paths.session(pid, session.session_id as SessionId);
		const stored = JSON.parse(await (await bucket.get(key))!.text()) as Record<string, unknown>;
		await bucket.put(key, JSON.stringify({ ...stored, editor_sandbox_sharing: 'shared' }));
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
	});

	it('lets the owner connect and disconnect without restarting the session', async () => {
		const beforeStart = Date.now();
		const { fetchToken, connect, accounts, deps, session, request } = await start({
			connected: false,
		});
		expect(await expectOk(await request('GET', '/me/github'))).toMatchObject({
			user_token_delivery: 'endpoint',
			account: null,
		});
		const stored = await deps.services.sessions.getSession(pid, session.session_id as SessionId);
		const deadline = Date.parse(stored.authorization_expires_at!);
		expect(deadline).toBeGreaterThanOrEqual(beforeStart + 7 * 86_400_000 - 1000);
		expect(deadline).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
		await connect();
		expect((await fetchToken()).status).toBe(200);
		await accounts.disconnect(ACTOR);
		await expectError(await fetchToken(), 403, 'FORBIDDEN');
	});

	it('returns the upstream retry interval when GitHub identity lookup is rate limited', async () => {
		const { fetchToken, provider } = await start();
		vi.mocked(provider.identity).mockRejectedValueOnce(
			new UnavailableError('rate limited', { retryAfterSeconds: 60 }),
		);
		const res = await fetchToken();
		expect(res.headers.get('Retry-After')).toBe('60');
		await expectError(res, 503, 'SERVICE_UNAVAILABLE');
	});

	it('can refresh after a confirmed rate limit without reconnecting', async () => {
		const { fetchToken, provider } = await start();
		const due = Date.now() + 3_600_000;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(due);
		vi.mocked(provider.refresh)
			.mockRejectedValueOnce(new SourceControlRateLimitError(30))
			.mockResolvedValueOnce({
				accessToken: 'rotated',
				refreshToken: 'rotated-refresh',
				expiresAt: due + 3_600_000,
				refreshExpiresAt: due + 86_400_000,
			});
		const limited = await fetchToken();
		expect(limited.headers.get('Retry-After')).toBe('30');
		await expectError(limited, 503, 'SERVICE_UNAVAILABLE');
		clock.mockReturnValue(due + 30_000);
		expect(await expectOk(await fetchToken())).toMatchObject({ token: 'rotated' });
		expect(vi.mocked(provider.refresh).mock.calls).toEqual([
			['secret-refresh'],
			['secret-refresh'],
		]);
	});

	it('distinguishes an active refresh from an unconfirmed or interrupted refresh', async () => {
		const { fetchToken, provider } = await start();
		const due = Date.now() + 3_600_000;
		const clock = vi.spyOn(Date, 'now').mockReturnValue(due);
		vi.mocked(provider.refresh).mockRejectedValue(
			new UnavailableError('upstream outcome unknown', { retryAfterSeconds: 30 }),
		);
		const reconnect = async () => {
			const res = await fetchToken();
			expect(res.status).toBe(403);
			expect(res.headers.has('Retry-After')).toBe(false);
			expect(JSON.stringify(await res.json())).toContain(
				'Connect or reconnect your GitHub account',
			);
		};
		await reconnect();
		const active = await fetchToken();
		expect(active.status).toBe(503);
		expect(active.headers.get('Retry-After')).toBeTruthy();
		clock.mockReturnValue(due + 60_000);
		await reconnect();
		expect(provider.refresh).toHaveBeenCalledOnce();
	});

	it('returns 404 when disabled', async () => {
		const { app } = createTestApi({ bucket });
		await expectError(await app.request('/api/github/v1/token'), 404, 'NOT_FOUND');
	});
});
