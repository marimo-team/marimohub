import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '@marimo-hub/api';
import { postMcp } from '@marimo-hub/api/testing';
import { generateServiceAccountToken, UserId } from '@marimo-hub/core';
import { groupsExceedingBytes, groupsExceedingCount } from '@marimo-hub/core/testing/auth-groups';
import { createFromEnv } from './index';

const issuer = 'https://issuer.example.com';
const audience = 'https://hub.example.com/hub/mcp';
const sessionSecret = 's'.repeat(48);
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const env = {
	MARIMOHUB_STORAGE_BACKEND: 'memory',
	MARIMOHUB_ALLOW_EPHEMERAL_STORAGE: 'true',
	MARIMOHUB_COMPUTE_BACKEND: 'none',
	MARIMOHUB_AUTH_BACKEND: 'oidc',
	MARIMOHUB_AUTH_OIDC_ISSUER: issuer,
	MARIMOHUB_AUTH_OIDC_CLIENT_ID: 'browser',
	MARIMOHUB_AUTH_OIDC_CLIENT_SECRET: 'secret',
	MARIMOHUB_AUTH_OIDC_REDIRECT_URI: 'https://hub.example.com/api/auth/callback',
	MARIMOHUB_AUTH_SESSION_SECRET: sessionSecret,
	MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS: 'example.com',
	MARIMOHUB_AUTH_OIDC_ACCESS_TOKENS: 'on',
	MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_AUDIENCE: audience,
	MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_JWKS_URL: `${issuer}/jwks`,
	MARIMOHUB_AUTH_OIDC_GROUPS_CLAIM: '/groups',
	MARIMOHUB_AUTH_OIDC_ALLOWED_GROUPS: 'staff',
	MARIMOHUB_AUTH_OIDC_GROUP_SESSION_TTL_SECONDS: '300',
	MARIMOHUB_MCP: 'on',
	MARIMOHUB_APP_BASE_URL: 'https://hub.example.com/hub/',
};
const gateway = {
	sub: 'gateway',
	client_id: 'gateway',
	scope: 'mcp:discover',
	email: undefined,
	email_verified: undefined,
	groups: undefined,
};
const mappedEnv = {
	...env,
	MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_SCOPE_GRANTS: 'hub-read=read,hub-edit=edit,hub-full=full',
	MARIMOHUB_DEFAULT_ROLE: 'none',
};
const discoveryEnv = { ...env, MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS: 'first, gateway' };
function gatewayHeaders(overrides: Record<string, unknown> = {}) {
	return { Authorization: `Bearer ${accessToken({ ...gateway, ...overrides })}` };
}
function mappedTokenFixture() {
	const deps = createFromEnv(mappedEnv);
	const app = createApi(deps);
	const request = (path: string, claims: Record<string, unknown>, init: RequestInit = {}) => {
		const headers = new Headers(init.headers);
		headers.set('Authorization', `Bearer ${accessToken(claims)}`);
		return app.request(path, { ...init, headers });
	};
	return { deps, request };
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function accessToken(overrides: Record<string, unknown> = {}) {
	const now = Math.floor(Date.now() / 1000);
	const data = `${encode({ alg: 'ES256', kid: 'key', typ: 'at+jwt' })}.${encode({
		iss: issuer,
		aud: audience,
		sub: 'user-one',
		email: 'user@example.com',
		email_verified: true,
		client_id: 'external-client',
		scope: 'mcp:tools marimohub:read',
		groups: ['staff'],
		iat: now,
		exp: now + 300,
		...overrides,
	})}`;
	return `${data}.${sign('sha256', Buffer.from(data), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
function sessionCookie() {
	const data = `${encode({ alg: 'HS256', typ: 'mh-session+jwt' })}.${encode({
		iss: `${issuer}/`,
		aud: 'browser',
		sub: 'user-one',
		email: 'user@example.com',
		exp: Math.floor(Date.now() / 1000) + 300,
	})}`;
	return `mh_session=${data}.${createHmac('sha256', sessionSecret).update(data).digest('base64url')}`;
}
beforeEach(() => {
	vi.stubGlobal(
		'fetch',
		vi.fn<typeof fetch>(async (input) => {
			expect(String(input)).toBe(`${issuer}/jwks`);
			return Response.json({
				keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'ES256', kid: 'key' }],
			});
		}),
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('signed external tokens through the composition root', () => {
	it('serves the deployed MCP catalog to a gateway without initializing the hub', async () => {
		const deps = createFromEnv(discoveryEnv);
		const app = createApi(deps);

		const headers = gatewayHeaders();
		const rpc = (body: unknown) =>
			app.request('/mcp', {
				method: 'POST',
				headers: {
					...headers,
					'Content-Type': 'application/json',
					Accept: 'application/json, text/event-stream',
				},
				body: JSON.stringify(body),
			});
		const meta = await app.request('/.well-known/oauth-protected-resource/mcp');
		expect(await meta.json()).toMatchObject({
			scopes_supported: expect.arrayContaining(['mcp:discover']),
		});
		const init = await postMcp(
			app,
			{
				method: 'initialize',
				params: {
					protocolVersion: '2025-03-26',
					capabilities: {},
					clientInfo: { name: 'gateway', version: '1' },
				},
			},
			headers,
		);
		expect(await init.text()).toContain('"serverInfo"');
		expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
		const list = { method: 'tools/list' };
		const result = await postMcp(app, list, headers);
		expect(result.status).toBe(200);
		const catalog = await result.text();
		expect(catalog).toContain('"list_catalog"');
		const call = {
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: { name: 'list_catalog', arguments: {} },
		};
		expect((await rpc(call)).status).toBe(403);
		expect((await rpc([{ jsonrpc: '2.0', id: 1, ...list }, call])).status).toBe(403);
		expect((await app.request('/api/v1/projects', { headers })).status).toBe(401);
		expect((await deps.bucket.list({})).objects).toEqual([]);
		const userList = await postMcp(app, list, { Authorization: `Bearer ${accessToken()}` });
		expect(await userList.text()).toBe(catalog);
	});

	it.each([
		{ method: 'GET', status: 403 },
		{ method: 'DELETE', status: 403 },
		{ method: 'POST', body: '{', status: 400 },
		{ method: 'POST', body: 'null', status: 403 },
		{ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 42 }), status: 403 },
		{
			method: 'POST',
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/list' }),
			status: 403,
		},
		{
			method: 'POST',
			body: JSON.stringify({
				jsonrpc: '2.0',
				method: 'tools/call',
				params: { name: 'list_catalog', arguments: {} },
			}),
			status: 403,
		},
	])('denies discovery request $method $body with $status', async ({ method, body, status }) => {
		const deps = createFromEnv(discoveryEnv);
		const app = createApi(deps);
		const response = await app.request('/mcp', {
			method,
			body,
			headers: {
				...gatewayHeaders(),
				Cookie: sessionCookie(),
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
			},
		});
		expect(response.status).toBe(status);
		expect((await deps.bucket.list()).objects).toEqual([]);
	});

	it('accepts a single audience and scope in array form for the second allowlisted client', async () => {
		const app = createApi(createFromEnv(discoveryEnv));
		const headers = gatewayHeaders({ aud: [audience], scope: ['mcp:discover'] });
		expect((await postMcp(app, { method: 'tools/list' }, headers)).status).toBe(200);
	});

	it.each([
		{ client_id: 'other' },
		{ client_id: 'Gateway' },
		{ client_id: undefined },
		{ sub: undefined },
		{ scope: 'MCP:DISCOVER' },
		{ scope: ['mcp:discover', 'hub-full'] },
		{ scope: [] },
		{ aud: 'https://hub.example.com/mcp' },
		{ scope: 'mcp:discover mcp:tools marimohub:full' },
		{ aud: [audience, 'other-api'] },
		{ aud: 'other-api' },
		{ iss: 'other' },
		{ exp: 1 },
		{ cnf: {} },
	])('rejects invalid gateway credentials %j on both surfaces', async (override) => {
		const app = createApi(
			createFromEnv({ ...mappedEnv, MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS: 'gateway' }),
		);
		const headers = {
			Authorization: `Bearer ${accessToken({ client_id: 'gateway', scope: 'mcp:discover', ...override })}`,
			Cookie: sessionCookie(),
		};
		expect((await postMcp(app, { method: 'tools/list' }, headers)).status).toBe(401);
		expect((await app.request('/api/v1/me', { headers })).status).toBe(401);
	});

	it('requires an explicit discovery client allowlist', async () => {
		const app = createApi(createFromEnv(env));
		const headers = { Authorization: `Bearer ${accessToken({ scope: 'mcp:discover' })}` };
		expect((await postMcp(app, { method: 'tools/list' }, headers)).status).toBe(401);
	});

	it('keeps service accounts, signed OIDC tokens, PATs, and browser sessions isolated', async () => {
		const machine = await generateServiceAccountToken('deploy', 'key');
		const deps = createFromEnv({
			...env,
			MARIMOHUB_SERVICE_ACCOUNTS: JSON.stringify([
				{ id: 'deploy', actions: ['org-integration.manage'], credentials: [machine.credential] },
			]),
		});
		const app = createApi(deps);
		const cookie = sessionCookie();
		const me = (authorization?: string) =>
			app.request('/api/v1/me', {
				headers: {
					Cookie: cookie,
					...(authorization === undefined ? {} : { Authorization: authorization }),
				},
			});
		expect(await (await me(`Bearer ${machine.token}`)).json()).toMatchObject({
			success: true,
			data: { id: 'service-account:deploy', groups: [] },
		});
		for (const authorization of [
			'Bearer mhub_sa_bad',
			`Bearer ${machine.token}x`,
			`Bearer ${machine.token}, Bearer external`,
		]) {
			expect((await me(authorization)).status).toBe(401);
		}
		expect(fetch).not.toHaveBeenCalled();
		expect(await (await me(`Bearer ${accessToken()}`)).json()).toMatchObject({
			success: true,
			data: { id: 'user-one' },
		});
		expect(await (await me()).json()).toMatchObject({ success: true, data: { id: 'user-one' } });
		const pat = await deps.services.tokens.create(
			{ name: 'test', grant: { actions: ['project.read'], projects: '*' } },
			UserId.parse('user-one'),
		);
		expect(await (await me(`Bearer ${pat.token}`)).json()).toMatchObject({
			success: true,
			data: { id: 'user-one' },
		});
		expect((await me(`Bearer ${accessToken({ sub: 'service-account:deploy' })}`)).status).toBe(401);
	});

	it('authenticates API and MCP without issuing or verifying a Hub token', async () => {
		const deps = createFromEnv(env);
		const create = vi.spyOn(deps.services.tokens, 'create');
		const verify = vi.spyOn(deps.services.tokens, 'verify');
		const app = createApi(deps);
		const headers = { Authorization: `Bearer ${accessToken()}` };
		const response = await app.request('/api/v1/me', { headers });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ success: true, data: { id: 'user-one' } });
		const mcp = await postMcp(app, { method: 'tools/list' }, headers);
		expect(mcp.status).toBe(200);
		expect(create).not.toHaveBeenCalled();
		expect(verify).not.toHaveBeenCalled();
	});

	it.each([
		{ aud: 'hub-api', api: 200, mcp: 401 },
		{ aud: audience, api: 401, mcp: 200 },
		{ aud: [audience, 'hub-api'], api: 200, mcp: 200 },
		{ aud: ['other', 'hub-api'], api: 200, mcp: 401 },
		{ aud: ['hub-api', 'browser', audience], api: 401, mcp: 401 },
		{ aud: 'https://hub.example.com/mcp', api: 401, mcp: 401 },
		{ aud: [], api: 401, mcp: 401 },
		{ aud: [audience, 42, 'hub-api'], api: 401, mcp: 401 },
	])('checks the endpoint audience for $aud', async ({ aud, api, mcp }) => {
		const app = createApi(
			createFromEnv({ ...env, MARIMOHUB_AUTH_OIDC_ACCESS_TOKEN_AUDIENCE: 'hub-api' }),
		);
		const headers = { Authorization: `Bearer ${accessToken({ aud })}`, Cookie: sessionCookie() };
		expect((await app.request('/api/v1/me', { headers })).status).toBe(api);
		const response = await postMcp(app, { method: 'tools/list' }, headers);
		expect(response.status).toBe(mcp);
	});

	it.each([
		{},
		{
			MARIMOHUB_AUTH_SESSION_TTL_SECONDS: '300',
			MARIMOHUB_AUTH_OIDC_GROUP_SESSION_TTL_SECONDS: '3600',
		},
	])('applies the effective group lifetime without cookie fallback: %j', async (override) => {
		const app = createApi(createFromEnv({ ...env, ...override }));
		const cookie = sessionCookie();
		expect((await app.request('/api/v1/me', { headers: { Cookie: cookie } })).status).toBe(200);
		for (const token of [
			accessToken({ exp: Math.floor(Date.now() / 1000) + 301 }),
			accessToken({ groups: ['guest'] }),
			'malformed',
		]) {
			expect(
				(
					await app.request('/api/v1/me', {
						headers: { Cookie: cookie, Authorization: `Bearer ${token}` },
					})
				).status,
			).toBe(401);
		}
	});

	it('authenticates an array-scope token through a configured scope grant', async () => {
		const { request } = mappedTokenFixture();
		expect((await request('/api/v1/me', { scope: ['hub-read', 'openid'] })).status).toBe(200);
		expect((await request('/api/v1/me', { scope: ['other-api', 'openid'] })).status).toBe(401);
	});

	it.each(['string', 'array'] as const)(
		'enforces mapped grants and project permissions for %s scope claims',
		async (format) => {
			const { deps, request: signedRequest } = mappedTokenFixture();
			const user = UserId.parse('user-one');
			await deps.services.catalog.initialize(user);
			const own = await deps.services.projects.createProject(
				{ name: 'Own', description: '' },
				user,
			);
			const foreign = await deps.services.projects.createProject(
				{ name: 'Foreign', description: '' },
				UserId.parse('other-user'),
			);
			const request = (scopes: string[], path: string, method = 'GET', body?: unknown) =>
				signedRequest(
					`/api/v1${path}`,
					{ scope: format === 'array' ? scopes : scopes.join(' ') },
					{
						method,
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(body),
					},
				);
			const notebook = { title: 'Notebook', description: '', code: 'import marimo' };
			expect((await request(['hub-read'], `/projects/${own.id}`)).status).toBe(200);
			expect(
				(await request(['hub-read'], `/projects/${own.id}/notebooks`, 'POST', notebook)).status,
			).toBe(403);
			expect(
				(await request(['hub-read', 'hub-edit'], `/projects/${own.id}/notebooks`, 'POST', notebook))
					.status,
			).toBe(201);
			expect((await request(['hub-full'], `/projects/${own.id}`)).status).toBe(200);
			expect((await request(['hub-full'], `/projects/${foreign.id}`)).status).toBe(404);
			expect(
				(await request(['hub-full'], `/projects/${foreign.id}/notebooks`, 'POST', notebook)).status,
			).toBe(403);
			for (const path of ['/me/tokens', '/admin/users']) {
				expect((await request(['hub-full'], path)).status).toBe(403);
			}
		},
	);

	it('requires mcp:tools even when a mapped scope grants full access', async () => {
		const app = createApi(createFromEnv(mappedEnv));
		for (const [scope, status] of [
			[['hub-full'], 401],
			[['hub-full', 'mcp:tools'], 200],
			[['mcp:tools'], 401],
		] as const) {
			const response = await postMcp(
				app,
				{ method: 'tools/list' },
				{
					Authorization: `Bearer ${accessToken({ scope })}`,
				},
			);
			expect(response.status).toBe(status);
		}
	});

	it.each([
		{ aud: 'https://other.example.com' },
		{ iss: 'https://other-issuer.example.com' },
		{ exp: 1 },
		{ groups: ['guest'] },
		{ email_verified: false },
		{ scope: ['hub-full', 1] },
		{ scope: ['hub-full mcp:tools'] },
		{ scope: ['HUB-FULL'] },
		{ scope: ['openid'] },
	])('rejects invalid mapped tokens despite a valid browser cookie: %j', async (override) => {
		const { request } = mappedTokenFixture();
		const response = await request(
			'/api/v1/me',
			{ scope: ['hub-full'], ...override },
			{ headers: { Cookie: sessionCookie() } },
		);
		expect(response.status).toBe(401);
	});

	it('rejects a combined Authorization header even with a valid browser session', async () => {
		const app = createApi(createFromEnv(env));
		const cookie = sessionCookie();
		expect((await app.request('/api/v1/me', { headers: { Cookie: cookie } })).status).toBe(200);
		for (const token of ['malformed', accessToken()]) {
			const headers = new Headers({ Cookie: cookie, Authorization: 'Basic dXNlcjpwdw==' });
			headers.append('Authorization', `Bearer ${token}`);
			expect((await app.request('/api/v1/me', { headers })).status).toBe(401);
		}
		expect(fetch).not.toHaveBeenCalled();
	});
});

it.each([
	{
		selection: { MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUP_PREFIXES: 'team-' },
		expected: ['team-a', 'team-b'],
	},
	{
		selection: { MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUPS: '*' },
		expected: ['private', 'team-a', 'team-b'],
	},
])(
	'bounds membership-only tokens with $selection without persisting or passing groups to PATs',
	async ({ selection, expected }) => {
		const deps = createFromEnv({
			...env,
			MARIMOHUB_AUTH_OIDC_ALLOWED_GROUPS: undefined,
			MARIMOHUB_AUTH_SESSION_TTL_SECONDS: '2592000',
			MARIMOHUB_AUTH_OIDC_GROUP_SESSION_TTL_SECONDS: '2592000',
			...selection,
		});
		const app = createApi(deps);
		const now = Math.floor(Date.now() / 1000);
		const me = async (token: string) =>
			app.request('/api/v1/me', { headers: { Authorization: `Bearer ${token}` } });
		const response = await me(
			accessToken({ iat: now, exp: now + 3600, groups: ['team-b', 'private', 'team-a', 'team-a'] }),
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ data: { groups: expected } });
		expect(await deps.services.identities.get(UserId.parse('user-one'))).not.toHaveProperty(
			'groups',
		);
		expect((await me(accessToken({ iat: now, exp: now + 3601 }))).status).toBe(401);
		const pat = await deps.services.tokens.create(
			{ name: 'group-isolation', grant: { actions: ['project.read'], projects: '*' } },
			UserId.parse('user-one'),
		);
		expect(await (await me(pat.token)).json()).toMatchObject({ data: { groups: [] } });
	},
);

it('denies invalid membership tokens despite a valid cookie and does not reuse earlier groups', async () => {
	const deps = createFromEnv({
		...env,
		MARIMOHUB_AUTH_OIDC_ALLOWED_GROUPS: undefined,
		MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUP_PREFIXES: 'team-',
	});
	const app = createApi(deps);
	const cookie = sessionCookie();
	const me = (groups: unknown) =>
		app.request('/api/v1/me', {
			headers: {
				Cookie: cookie,
				Authorization: `Bearer ${accessToken({ groups })}`,
			},
		});
	expect((await app.request('/api/v1/me', { headers: { Cookie: cookie } })).status).toBe(200);
	expect(await (await me(['team-previous'])).json()).toMatchObject({
		data: { groups: ['team-previous'] },
	});
	expect(await (await me('team-current')).json()).toMatchObject({
		data: { groups: ['team-current'] },
	});
	for (const groups of [
		null,
		42,
		'',
		'team-\u0000',
		'x'.repeat(257),
		groupsExceedingCount('team-'),
		groupsExceedingBytes('team-'),
	]) {
		const response = await me(groups);
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ success: false });
	}
	for (const groups of [[], undefined, ['other']]) {
		expect(await (await me(groups)).json()).toMatchObject({ data: { groups: [] } });
	}
	expect(await deps.services.identities.get(UserId.parse('user-one'))).not.toHaveProperty('groups');
});
