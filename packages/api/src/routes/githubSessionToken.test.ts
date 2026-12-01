import { mockRuntimeCapture } from '../testing/runtimeCapture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	ConflictError,
	createServices,
	ForbiddenError,
	mintGithubSessionToken,
	paths,
} from '@marimo-hub/core';
import type {
	GithubSessionTokenClaims,
	NotebookId,
	ProjectId,
	Session,
	SessionId,
	SourceControlAccountService,
} from '@marimo-hub/core';
import { ACTOR, fakeComputeFrom, makeFakeSandbox, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import type { ApiDeps } from '../context';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

beforeEach(mockRuntimeCapture);

const KEY = 'test-session-secret';
const STRANGER = uid('user_stranger');

function fakeAccounts(connected = true) {
	const reference = { connectionId: 'c1', generation: 'g1', accountId: '123' };
	return {
		status: vi.fn(async () =>
			connected ? { login: 'alice', account_id: '123', connected: true } : null,
		),
		reference: vi.fn(async () => {
			if (!connected) throw new ForbiddenError('Connect your GitHub account before publishing');
			return reference;
		}),
		accessGrant: vi.fn(async () => ({
			token: 'user-github-token',
			expiresAt: Date.UTC(2030, 0, 1),
		})),
	};
}

describe('GitHub session tokens', () => {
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
			accounts?: ReturnType<typeof fakeAccounts>;
			sharing?: 'shared' | 'exclusive';
			enabled?: boolean;
			mode?: 'edit' | 'app';
			userId?: ReturnType<typeof uid>;
		} = {},
	) => {
		const accounts = options.accounts ?? fakeAccounts();
		const userId = options.userId ?? ACTOR;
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
				githubAccounts: accounts as unknown as SourceControlAccountService,
				...((options.enabled ?? true) ? { githubSessionTokens: { keyMaterial: KEY } } : {}),
			} as Partial<ApiDeps>,
		});
		const session = await expectOk<Session>(
			await api.request('POST', sessionsPath(), options.mode ? { mode: options.mode } : undefined),
		);
		const env = calls.setEnvVars.find((vars) => vars.MARIMOHUB_GITHUB_TOKEN_URL);
		const fetchToken = (authorization = env?.MARIMOHUB_GITHUB_TOKEN_AUTH ?? '') =>
			api.app.request('/api/github/v1/token', { headers: { Authorization: authorization } });
		const signToken = (overrides: Partial<GithubSessionTokenClaims> = {}) =>
			mintGithubSessionToken(KEY, {
				projectId: pid,
				sessionId: session.session_id,
				userId,
				subject: { email: `${userId}@example.com`, credential: { kind: 'development' } },
				...overrides,
			});
		return { ...api, accounts, calls, env, session, fetchToken, signToken };
	};

	it('injects the endpoint and a session credential, never the GitHub token itself', async () => {
		const { env, calls, accounts } = await start();
		expect(new URL(env!.MARIMOHUB_GITHUB_TOKEN_URL).href).toBe(
			'https://hub.example.com/api/github/v1/token',
		);
		expect(env!.MARIMOHUB_GITHUB_TOKEN_AUTH).toBeTruthy();
		const names = calls.setEnvVars.flatMap(Object.keys);
		expect(names).not.toContain('GH_TOKEN');
		expect(names).not.toContain('GITHUB_TOKEN');
		expect(JSON.stringify(calls.setEnvVars)).not.toContain('user-github-token');
		expect(accounts.accessGrant).not.toHaveBeenCalled();
	});

	it.each([
		{ name: 'disabled', options: { enabled: false } },
		{ name: 'not connected', options: { accounts: fakeAccounts(false) } },
		{ name: 'shared editor sandbox', options: { sharing: 'shared' as const } },
		{ name: 'app session', options: { mode: 'app' as const } },
	])('starts without GitHub variables when $name', async ({ options }) => {
		const { env, session } = await start(options);
		expect(session.status).toBe('running');
		expect(env).toBeUndefined();
	});

	it("serves the owner's token with no-store", async () => {
		const { fetchToken, accounts } = await start();
		const res = await fetchToken();
		expect(res.status).toBe(200);
		expect(res.headers.get('Cache-Control')).toBe('no-store');
		expect(await res.json()).toEqual({
			token: 'user-github-token',
			expires_at: '2030-01-01T00:00:00.000Z',
		});
		expect(accounts.accessGrant).toHaveBeenCalledWith(ACTOR, expect.anything());
	});

	it('accepts a Bearer-prefixed credential', async () => {
		const { fetchToken, env } = await start();
		expect((await fetchToken(`Bearer ${env!.MARIMOHUB_GITHUB_TOKEN_AUTH}`)).status).toBe(200);
	});

	it('rejects a missing, forged, or foreign-key credential', async () => {
		const { fetchToken, session } = await start();
		await expectError(await fetchToken(''), 401, 'UNAUTHORIZED');
		await expectError(await fetchToken('a.b.c'), 401, 'UNAUTHORIZED');
		const foreign = await mintGithubSessionToken('other-key', {
			projectId: pid,
			sessionId: session.session_id,
			userId: ACTOR,
			subject: { email: 'a@example.com', credential: { kind: 'development' } },
		});
		await expectError(await fetchToken(foreign), 401, 'UNAUTHORIZED');
	});

	it('rejects a credential bound to a different user', async () => {
		const { fetchToken, signToken, accounts } = await start();
		await expectError(await fetchToken(await signToken({ userId: STRANGER })), 403, 'FORBIDDEN');
		expect(accounts.accessGrant).not.toHaveBeenCalled();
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

	it('asks the user to connect GitHub when the account is gone', async () => {
		const { fetchToken, accounts } = await start();
		accounts.reference.mockRejectedValueOnce(new ForbiddenError('Reconnect your GitHub account'));
		const res = await fetchToken();
		expect(res.status).toBe(403);
		expect(JSON.stringify(await res.json())).toContain('Connect or reconnect your GitHub account');
	});

	it('returns a retryable 503 while the GitHub token is refreshing', async () => {
		const { fetchToken, accounts } = await start();
		accounts.accessGrant.mockRejectedValueOnce(
			new ConflictError('GitHub credentials are refreshing; retry shortly'),
		);
		const res = await fetchToken();
		expect(res.status).toBe(503);
		expect(res.headers.get('Retry-After')).toBeTruthy();
		expect(JSON.stringify(await res.json())).not.toContain('ghu_');
	});

	it('returns 404 when disabled', async () => {
		const { app } = createTestApi({ bucket });
		await expectError(await app.request('/api/github/v1/token'), 404, 'NOT_FOUND');
	});
});
