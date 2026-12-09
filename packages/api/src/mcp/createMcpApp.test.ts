import { z } from 'zod';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it, vi } from 'vitest';
import { fakeComputeFrom, makeFakeSandbox, MemoryBucket } from '@marimo-hub/core/testing';
import {
	bearerToken,
	expandTokenGrantPreset,
	NotebookId,
	OAuthAuthorizationId,
	paths,
	ProjectId,
	SessionId,
	UserId,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal, TokenGrant } from '@marimo-hub/core';
import type { SearchIndexer, SearchService } from '@marimo-hub/core/search';
import { createApi } from '../createApi';
import { makeTestDeps } from '../testing';
import { connectMcpClient, postMcp, readMcpResult } from '../testing/mcp';
import { createOAuthProvider } from './oauthProvider';

const USER: AuthenticatedPrincipal = {
	id: UserId.parse('oauth-user'),
	email: 'oauth@example.com',
	name: 'OAuth User',
	credential: { kind: 'development' },
};

async function challenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
}

async function registerClient(
	app: ReturnType<typeof createApi>,
	redirectUri = 'https://client.example/callback',
): Promise<string> {
	const response = await app.request('/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: 'none',
		}),
	});
	expect(response.status).toBe(201);
	return ((await response.json()) as { client_id: string }).client_id;
}

describe('MCP OAuth app', () => {
	it('limits CORS and preflight handling to MCP and OAuth endpoints', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
			authenticator: { authenticate: async () => null },
		});
		const app = createApi(deps);
		for (const path of [
			'/api/host/v1/events',
			'/api/host/v1/notebooks/missing/events',
			'/api/v1/projects',
		]) {
			for (const method of ['GET', 'OPTIONS']) {
				const response = await app.request(path, {
					method,
					headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'GET' },
				});
				expect(response.status).toBe(401);
				expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false);
				await response.body?.cancel();
			}
		}
		for (const path of [
			'/mcp',
			'/authorize',
			'/token',
			'/register',
			'/revoke',
			'/.well-known/oauth-authorization-server',
			'/.well-known/oauth-protected-resource/mcp',
		]) {
			const response = await app.request(path, {
				method: 'OPTIONS',
				headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'POST' },
			});
			expect(response.status).toBe(204);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
		}
		const metadata = await app.request('/.well-known/oauth-authorization-server');
		expect(metadata.status).toBe(200);
		expect(metadata.headers.get('Access-Control-Allow-Origin')).toBe('*');
	});

	it('discovers OAuth and exchanges browser consent for a PAT', async () => {
		const { instance, calls } = makeFakeSandbox();
		const compute = fakeComputeFrom(instance);
		const kernelAuthorizations: (string | null)[] = [];
		compute.proxy = async (request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith('/api/sessions')) {
				kernelAuthorizations.push(request.headers.get('Authorization'));
				return Response.json({
					'kernel-one': { filename: '/workspace/renamed.py', path: '/workspace/renamed.py' },
				});
			}
			if (path.endsWith('/api/kernel/execute')) {
				kernelAuthorizations.push(request.headers.get('Authorization'));
				return new Response(
					'event: stdout\ndata: {"data":"2\\n"}\n\n' +
						'event: done\ndata: {"success":true,"output":{"mimetype":"text/plain","data":"2"}}\n\n',
					{ headers: { 'Content-Type': 'text/event-stream' } },
				);
			}
			return null;
		};
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
			compute,
		});
		deps.sandbox = { ...deps.sandbox, hostname: 'sandboxes.example.com', auth: 'on' };
		deps.authenticator = {
			authenticate: async (request) => {
				const token = bearerToken(request);
				return token ? deps.services.tokens.verify(token) : USER;
			},
		};
		const app = createApi(deps);
		const projectPage = (await (await app.request('/api/v1/projects')).json()) as {
			data: { items: { id: string }[] };
		};
		const projectId = projectPage.data.items[0].id;
		const notebookCreated = await app.request(`/api/v1/projects/${projectId}/notebooks`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				title: 'MCP notebook',
				description: '',
				code: 'import marimo as mo',
			}),
		});
		expect(notebookCreated.status).toBe(201);

		const unauthorized = await app.request('/mcp', { method: 'POST' });
		expect(unauthorized.status).toBe(401);
		expect(unauthorized.headers.get('www-authenticate')).toContain('Bearer realm="mcp"');
		expect(unauthorized.headers.get('www-authenticate')).toContain(
			'resource_metadata="https://hub.example.com/.well-known/oauth-protected-resource/mcp"',
		);

		const resource = await app.request('/.well-known/oauth-protected-resource/mcp');
		expect(resource.status).toBe(200);
		expect(await resource.json()).toMatchObject({
			resource: 'https://hub.example.com/mcp',
			authorization_servers: ['https://hub.example.com'],
			scopes_supported: ['mcp:tools'],
		});
		expect((await app.request('/.well-known/oauth-protected-resource')).status).toBe(200);
		const authorizationServer = await app.request('/.well-known/oauth-authorization-server');
		expect(authorizationServer.status).toBe(200);
		expect(await authorizationServer.json()).toMatchObject({
			issuer: 'https://hub.example.com',
			token_endpoint_auth_methods_supported: ['none'],
			grant_types_supported: ['authorization_code'],
			code_challenge_methods_supported: ['S256'],
			scopes_supported: ['mcp:tools'],
		});

		const registered = await app.request('/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				client_name: 'T'.repeat(200),
				redirect_uris: ['https://client.example/callback'],
				token_endpoint_auth_method: 'none',
			}),
		});
		expect(registered.status).toBe(201);
		const client = (await registered.json()) as { client_id: string; scope: string };
		expect(client.scope).toBe('mcp:tools');

		const verifier = 'v'.repeat(43);
		const authorizeUrl = new URL('https://hub.example.com/authorize');
		authorizeUrl.search = new URLSearchParams({
			client_id: client.client_id,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge(verifier),
			code_challenge_method: 'S256',
			state: 'test-state',
			resource: 'https://hub.example.com/mcp',
			scope: 'mcp:tools',
		}).toString();
		const authorization = await app.request(authorizeUrl, { redirect: 'manual' });
		expect(authorization.status).toBe(302);
		const consent = new URL(authorization.headers.get('location')!);
		expect(consent.pathname).toBe('/oauth/consent');
		const id = consent.searchParams.get('id')!;

		const preview = await app.request(`/api/v1/me/oauth-authorizations/${id}`);
		expect(preview.status).toBe(200);
		const approved = await app.request(`/api/v1/me/oauth-authorizations/${id}/approve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				grant: { actions: expandTokenGrantPreset('edit'), projects: '*' },
				expires_in_days: 7,
			}),
		});
		expect(approved.status).toBe(200);
		const approvalBody = (await approved.json()) as {
			data: { redirect_uri: string };
		};
		const code = new URL(approvalBody.data.redirect_uri).searchParams.get('code')!;

		const exchanged = await app.request('/token', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'authorization_code',
				client_id: client.client_id,
				code,
				code_verifier: verifier,
				redirect_uri: 'https://client.example/callback',
				resource: 'https://hub.example.com/mcp',
			}),
		});
		expect(exchanged.status).toBe(200);
		const tokens = (await exchanged.json()) as {
			access_token: string;
			token_type: string;
			scope: string;
		};
		expect(tokens.access_token).toMatch(/^mhub_pat_/);
		expect(tokens.token_type).toBe('bearer');
		expect(tokens.scope).toBe('mcp:tools');
		expect(await deps.services.tokens.verify(tokens.access_token)).toMatchObject({ id: USER.id });
		expect(await deps.services.tokens.list(USER.id)).toContainEqual(
			expect.objectContaining({ name: `MCP · ${'T'.repeat(94)}` }),
		);

		const auth = { Authorization: `Bearer ${tokens.access_token}` };
		const initialized = await postMcp(
			app,
			{
				method: 'initialize',
				params: {
					protocolVersion: '2025-06-18',
					capabilities: {},
					clientInfo: { name: 'test', version: '1' },
				},
			},
			auth,
		);
		expect(initialized.status).toBe(200);

		const tools = await postMcp(app, { id: 2, method: 'tools/list' }, auth);
		expect(tools.status).toBe(200);
		const toolList = await readMcpResult(tools, ListToolsResultSchema.parse);
		expect(toolList.tools.map((tool) => tool.name)).toEqual([
			'list_catalog',
			'create_notebook',
			'sync_notebook_source',
			'get_notebook',
			'update_notebook',
			'delete_notebook',
			'start_session',
			'stop_session',
			'execute_code',
			'execute_shell',
			'list_jobs',
			'create_job',
			'schedule_job',
			'run_job',
			'get_job_run',
		]);

		const catalog = await postMcp(
			app,
			{ id: 3, method: 'tools/call', params: { name: 'list_catalog', arguments: {} } },
			auth,
		);
		expect(catalog.status).toBe(200);
		expect(await readMcpResult(catalog)).toMatchObject({
			structuredContent: {
				projects: [{ name: 'My Project', notebooks: [{ title: 'MCP notebook' }] }],
			},
		});

		const launched = await postMcp(
			app,
			{
				id: 4,
				method: 'tools/call',
				params: {
					name: 'start_session',
					arguments: {
						project: 'My Project',
						notebook: 'MCP notebook',
						wait_seconds: 0,
					},
				},
			},
			auth,
		);
		expect(launched.status).toBe(200);
		const launchResult = await readMcpResult(
			launched,
			z.object({ structuredContent: z.object({ session_id: z.string(), status: z.string() }) })
				.parse,
		);
		expect(launchResult.structuredContent.status).toBe('running');
		expect(calls.exposePort).toContainEqual({
			port: 2718,
			options: expect.objectContaining({ hostname: 'sandboxes.example.com' }),
		});

		const executed = await postMcp(
			app,
			{
				id: 5,
				method: 'tools/call',
				params: {
					name: 'execute_code',
					arguments: {
						project: 'My Project',
						session_id: launchResult.structuredContent.session_id,
						code: '1+1',
					},
				},
			},
			auth,
		);
		expect(executed.status).toBe(200);
		expect(await readMcpResult(executed)).toMatchObject({
			structuredContent: {
				kernel_session_id: 'kernel-one',
				completed: true,
				success: true,
				stdout: '2\n',
				output: { mimetype: 'text/plain', data: '2' },
			},
		});
		const storedSession = await deps.services.sessions.getSession(
			ProjectId.parse(projectId),
			SessionId.parse(launchResult.structuredContent.session_id),
		);
		expect(kernelAuthorizations).toEqual([
			`Bearer ${storedSession.kernel_auth_token}`,
			`Bearer ${storedSession.kernel_auth_token}`,
		]);

		expect(calls.exec.join('\n')).not.toContain(storedSession.kernel_auth_token);

		const otherClientId = await registerClient(app, 'https://other.example/callback');
		const unrelatedRevocation = await app.request('/revoke', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: otherClientId,
				token: tokens.access_token,
			}),
		});
		expect(unrelatedRevocation.status).toBe(200);
		expect((await postMcp(app, { id: 5, method: 'tools/list' }, auth)).status).toBe(200);

		const revoked = await app.request('/revoke', {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				client_id: client.client_id,
				token: tokens.access_token,
				token_type_hint: 'access_token',
			}),
		});
		expect(revoked.status).toBe(200);
		expect((await postMcp(app, { method: 'tools/list' }, auth)).status).toBe(401);
	});

	it('keeps discovery URLs under a configured public path prefix', async () => {
		const app = createApi(
			makeTestDeps(new MemoryBucket(), {
				mcp: { publicBaseUrl: 'https://hub.example.com/marimohub' },
			}),
		);
		const authorizationServer = await app.request('/.well-known/oauth-authorization-server');
		expect(await authorizationServer.json()).toMatchObject({
			issuer: 'https://hub.example.com/marimohub',
			authorization_endpoint: 'https://hub.example.com/marimohub/authorize',
			token_endpoint: 'https://hub.example.com/marimohub/token',
			registration_endpoint: 'https://hub.example.com/marimohub/register',
			revocation_endpoint: 'https://hub.example.com/marimohub/revoke',
		});
		for (const path of [
			'/.well-known/oauth-protected-resource',
			'/.well-known/oauth-protected-resource/mcp',
		]) {
			expect(await (await app.request(path)).json()).toMatchObject({
				resource: 'https://hub.example.com/marimohub/mcp',
				authorization_servers: ['https://hub.example.com/marimohub'],
			});
		}
		const sdkResource = await app.request('/.well-known/oauth-protected-resource/marimohub/mcp');
		expect(sdkResource.status).toBe(200);
		expect(await sdkResource.json()).toMatchObject({
			resource: 'https://hub.example.com/marimohub/mcp',
		});
		const unauthorized = await app.request('/mcp', { method: 'POST' });
		expect(unauthorized.headers.get('www-authenticate')).toContain(
			'resource_metadata="https://hub.example.com/marimohub/.well-known/oauth-protected-resource/mcp"',
		);
	});

	it('validates client registration without storing partial records', async () => {
		const bucket = new MemoryBucket();
		const app = createApi(
			makeTestDeps(bucket, { mcp: { publicBaseUrl: 'https://hub.example.com' } }),
		);
		for (const body of [
			{ redirect_uris: [], token_endpoint_auth_method: 'none' },
			{
				client_name: 'x'.repeat(201),
				redirect_uris: ['https://client.example/callback'],
				token_endpoint_auth_method: 'none',
			},
			{
				redirect_uris: ['https://client.example/callback', 'http://client.example/callback'],
				token_endpoint_auth_method: 'none',
			},
			{
				redirect_uris: ['https://client.example/callback'],
				token_endpoint_auth_method: 'none',
				scope: 'deployment:admin',
			},
		]) {
			const response = await app.request('/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			expect(response.status).toBe(400);
		}

		expect((await bucket.list({ prefix: '_system/oauth-clients/' })).objects).toHaveLength(0);
		const normalized = await app.request('/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				redirect_uris: ['https://client.example/callback'],
				token_endpoint_auth_method: 'client_secret_basic',
			}),
		});
		expect(normalized.status).toBe(201);
		const normalizedBody = await normalized.json();
		expect(normalizedBody).toMatchObject({ token_endpoint_auth_method: 'none' });
		expect(normalizedBody).toMatchObject({ scope: 'mcp:tools' });
		expect(normalizedBody).not.toHaveProperty('client_secret');
	});

	it('logs successful dynamic registrations without client-supplied metadata', async () => {
		const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const app = createApi(
				makeTestDeps(new MemoryBucket(), {
					mcp: { publicBaseUrl: 'https://hub.example.com' },
				}),
			);
			const response = await app.request('/register', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					client_name: 'sensitive-client-name',
					redirect_uris: ['https://secret-client.example/callback'],
					token_endpoint_auth_method: 'none',
				}),
			});
			expect(response.status).toBe(201);

			const registration = logged.mock.calls
				.map(([line]) => String(line))
				.find((line) => line.includes('"event":"oauth_client_registered"'));
			expect(registration).toBeDefined();
			expect(JSON.parse(registration!)).toMatchObject({
				event: 'oauth_client_registered',
				client_id: expect.any(String),
				redirect_uri_count: 1,
			});
			expect(registration).not.toContain('sensitive-client-name');
			expect(registration).not.toContain('secret-client.example');
		} finally {
			logged.mockRestore();
		}
	});

	it('preserves an explicitly empty state through approval', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
		});
		deps.authenticator = { authenticate: async () => USER };
		const app = createApi(deps);
		const clientId = await registerClient(app);
		const authorize = new URL('https://hub.example.com/authorize');
		authorize.search = new URLSearchParams({
			client_id: clientId,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge('v'.repeat(43)),
			code_challenge_method: 'S256',
			state: '',
			resource: 'https://hub.example.com/mcp',
		}).toString();
		const authorization = await app.request(authorize, { redirect: 'manual' });
		const id = new URL(authorization.headers.get('location')!).searchParams.get('id')!;
		const approved = await app.request(`/api/v1/me/oauth-authorizations/${id}/approve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				grant: { actions: ['project.read'], projects: '*' },
				expires_in_days: 7,
			}),
		});
		const redirect = new URL(
			((await approved.json()) as { data: { redirect_uri: string } }).data.redirect_uri,
		);

		expect(redirect.searchParams.has('state')).toBe(true);
		expect(redirect.searchParams.get('state')).toBe('');
	});

	it('rejects invalid authorization requests before storing consent records', async () => {
		const bucket = new MemoryBucket();
		const app = createApi(
			makeTestDeps(bucket, { mcp: { publicBaseUrl: 'https://hub.example.com' } }),
		);
		const clientId = await registerClient(app);
		const valid = {
			client_id: clientId,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge('v'.repeat(43)),
			code_challenge_method: 'S256',
			resource: 'https://hub.example.com/mcp',
		};
		const invalidRequests = [
			{ ...valid, client_id: 'unknown-client' },
			{ ...valid, redirect_uri: 'https://attacker.example/callback' },
			{ ...valid, code_challenge: undefined },
			{ ...valid, code_challenge_method: 'plain' },
			{ ...valid, resource: undefined },
			{ ...valid, resource: 'https://hub.example.com/other' },
		];

		for (const params of invalidRequests) {
			const search = new URLSearchParams();
			for (const [key, value] of Object.entries(params)) {
				if (value !== undefined) search.set(key, value);
			}
			const response = await app.request(`/authorize?${search}`, { redirect: 'manual' });
			expect([302, 400]).toContain(response.status);
			if (response.status === 302) {
				const redirect = new URL(response.headers.get('location')!);
				expect(`${redirect.origin}${redirect.pathname}`).toBe('https://client.example/callback');
				expect(redirect.searchParams.get('error')).toBeTruthy();
			} else {
				expect(await response.json()).toMatchObject({ error: expect.any(String) });
			}
		}
		expect((await bucket.list({ prefix: '_system/oauth-authorizations/' })).objects).toHaveLength(
			0,
		);
	});

	it('caps OAuth consent tokens at 90 days', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
		});
		deps.authenticator = { authenticate: async () => USER };
		const app = createApi(deps);
		const clientId = await registerClient(app);
		const authorize = new URL('https://hub.example.com/authorize');
		authorize.search = new URLSearchParams({
			client_id: clientId,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge('v'.repeat(43)),
			code_challenge_method: 'S256',
			resource: 'https://hub.example.com/mcp',
		}).toString();
		const authorization = await app.request(authorize, { redirect: 'manual' });
		const id = new URL(authorization.headers.get('location')!).searchParams.get('id')!;

		const response = await app.request(`/api/v1/me/oauth-authorizations/${id}/approve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				grant: { actions: ['project.read'], projects: '*' },
				expires_in_days: 91,
			}),
		});

		expect(response.status).toBe(422);
		expect(
			await deps.services.oauthAuthorizations.preview(OAuthAuthorizationId.parse(id)),
		).toBeTruthy();
	});

	it('accepts only OAuth tokens bound to this MCP resource and scope', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
		});
		await deps.services.identities.upsert(USER);
		deps.authenticator = {
			authenticate: async (request) => {
				const token = bearerToken(request);
				return token ? deps.services.tokens.verify(token) : null;
			},
		};
		const app = createApi(deps);
		const grant: TokenGrant = { actions: ['project.read'], projects: '*' };
		const plain = await deps.services.tokens.create({ name: 'plain', grant }, USER.id);
		const wrongResource = await deps.services.tokens.create(
			{
				name: 'wrong-resource',
				grant,
				oauth: {
					clientId: 'client-one',
					resource: 'https://other.example/mcp',
					scopes: ['mcp:tools'],
				},
			},
			USER.id,
		);
		const wrongScope = await deps.services.tokens.create(
			{
				name: 'wrong-scope',
				grant,
				oauth: {
					clientId: 'client-one',
					resource: 'https://hub.example.com/mcp',
					scopes: ['other'],
				},
			},
			USER.id,
		);
		const valid = await deps.services.tokens.create(
			{
				name: 'valid',
				grant,
				oauth: {
					clientId: 'client-one',
					resource: 'https://hub.example.com/mcp',
					scopes: ['mcp:tools'],
				},
			},
			USER.id,
		);
		const request = (token: string) =>
			postMcp(app, { method: 'tools/list' }, { Authorization: `Bearer ${token}` });

		for (const token of [plain.token, wrongResource.token, wrongScope.token]) {
			expect((await request(token)).status).toBe(401);
		}
		expect((await request(valid.token)).status).toBe(200);

		const provider = createOAuthProvider(deps);
		await expect(provider.verifyAccessToken(plain.token)).rejects.toThrow(/invalid or expired/);
		await expect(provider.verifyAccessToken(wrongResource.token)).rejects.toThrow(
			/invalid or expired/,
		);
		await expect(provider.verifyAccessToken(wrongScope.token)).rejects.toThrow(
			/invalid or expired/,
		);
		const verified = await provider.verifyAccessToken(valid.token);
		expect(verified).toMatchObject({
			clientId: 'client-one',
			scopes: ['mcp:tools'],
		});
		expect(verified.resource?.href).toBe('https://hub.example.com/mcp');
	});

	it('does not consume a code on verifier or redirect mismatch, but rejects replay', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
		});
		deps.authenticator = {
			authenticate: async (request) => {
				const token = bearerToken(request);
				return token ? deps.services.tokens.verify(token) : USER;
			},
		};
		const app = createApi(deps);
		const clientId = await registerClient(app);
		const verifier = 'v'.repeat(43);
		const authorize = new URL('https://hub.example.com/authorize');
		authorize.search = new URLSearchParams({
			client_id: clientId,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge(verifier),
			code_challenge_method: 'S256',
			resource: 'https://hub.example.com/mcp',
		}).toString();
		const authorization = await app.request(authorize, { redirect: 'manual' });
		const id = new URL(authorization.headers.get('location')!).searchParams.get('id')!;
		const approved = await app.request(`/api/v1/me/oauth-authorizations/${id}/approve`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				grant: { actions: ['project.read'], projects: '*' },
				expires_in_days: 7,
			}),
		});
		const code = new URL(
			((await approved.json()) as { data: { redirect_uri: string } }).data.redirect_uri,
		).searchParams.get('code')!;
		const tokenRequest = {
			grant_type: 'authorization_code',
			client_id: clientId,
			code,
			code_verifier: verifier,
			redirect_uri: 'https://client.example/callback',
			resource: 'https://hub.example.com/mcp',
		};
		const exchange = (overrides: Record<string, string | undefined> = {}) => {
			const body = new URLSearchParams();
			for (const [key, value] of Object.entries({ ...tokenRequest, ...overrides })) {
				if (value !== undefined) body.set(key, value);
			}
			return app.request('/token', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body,
			});
		};

		expect((await exchange({ code_verifier: 'x'.repeat(43) })).status).toBe(400);
		expect((await exchange({ redirect_uri: undefined })).status).toBe(400);
		expect((await exchange({ resource: undefined })).status).toBe(400);
		expect((await exchange()).status).toBe(200);
		expect((await exchange()).status).toBe(400);
	});

	it('returns OAuth errors for malformed revocations and ignores unknown tokens', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			mcp: { publicBaseUrl: 'https://hub.example.com' },
		});
		const app = createApi(deps);
		const clientId = await registerClient(app);
		const revoke = (body: Record<string, string>) =>
			app.request('/revoke', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams(body),
			});

		const missingToken = await revoke({ client_id: clientId });
		expect(missingToken.status).toBe(400);
		expect(await missingToken.json()).toMatchObject({ error: 'invalid_request' });
		const unknownClient = await revoke({ client_id: 'unknown', token: 'mhub_pat_unknown' });
		expect(unknownClient.status).toBe(400);
		expect(await unknownClient.json()).toMatchObject({ error: 'invalid_client' });
		const unknownToken = await revoke({ client_id: clientId, token: 'mhub_pat_unknown' });
		expect(unknownToken.status).toBe(200);
		expect(unknownToken.headers.get('cache-control')).toBe('no-store');
	});

	it.each(['register', 'authorize', 'token', 'revoke'] as const)(
		'routes %s through its shared deployment budget',
		async (endpoint) => {
			const deps = makeTestDeps(new MemoryBucket(), {
				mcp: { publicBaseUrl: 'https://hub.example.com' },
			});
			const consume = vi.spyOn(deps.services.oauthRateLimits, 'consume').mockResolvedValue(false);
			const app = createApi(deps);

			const response = await app.request(`/${endpoint}`, { method: 'POST' });

			expect(response.status).toBe(429);
			expect(await response.json()).toEqual({
				error: 'too_many_requests',
				error_description: 'Try again later',
			});
			expect(consume).toHaveBeenCalledExactlyOnceWith(endpoint);
		},
	);

	it.each(['register', 'authorize', 'token', 'revoke'] as const)(
		'does not charge %s preflights against its shared deployment budget',
		async (endpoint) => {
			const deps = makeTestDeps(new MemoryBucket(), {
				mcp: { publicBaseUrl: 'https://hub.example.com' },
			});
			const consume = vi.spyOn(deps.services.oauthRateLimits, 'consume').mockResolvedValue(false);
			const app = createApi(deps);

			const response = await app.request(`/${endpoint}`, {
				method: 'OPTIONS',
				headers: {
					Origin: 'https://client.example',
					'Access-Control-Request-Method': 'POST',
				},
			});

			expect(response.status).toBe(204);
			expect(consume).not.toHaveBeenCalled();
		},
	);

	it('rate limits authorization requests before they create unbounded records', async () => {
		const bucket = new MemoryBucket();
		const deps = makeTestDeps(bucket, {
			mcp: { publicBaseUrl: 'https://limited.example.com' },
		});
		const app = createApi(deps);
		const registered = await app.request('/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				redirect_uris: ['https://client.example/callback'],
				token_endpoint_auth_method: 'none',
			}),
		});
		const client = (await registered.json()) as { client_id: string };
		const authorizeUrl = new URL('https://limited.example.com/authorize');
		authorizeUrl.search = new URLSearchParams({
			client_id: client.client_id,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge('r'.repeat(43)),
			code_challenge_method: 'S256',
			resource: 'https://limited.example.com/mcp',
		}).toString();

		const statuses: number[] = [];
		for (let index = 0; index < 105; index += 1) {
			statuses.push((await app.request(authorizeUrl, { redirect: 'manual' })).status);
		}
		expect(statuses).toContain(429);
		const authorizations = await bucket.list({ prefix: '_system/oauth-authorizations/' });
		expect(authorizations.objects.length).toBeLessThanOrEqual(100);

		const replica = createApi(
			makeTestDeps(bucket, { mcp: { publicBaseUrl: 'https://limited.example.com' } }),
		);
		expect((await replica.request(authorizeUrl, { redirect: 'manual' })).status).toBe(429);

		const independent = createApi(
			makeTestDeps(new MemoryBucket(), {
				mcp: { publicBaseUrl: 'https://limited.example.com' },
			}),
		);
		const independentClientId = await registerClient(independent);
		authorizeUrl.searchParams.set('client_id', independentClientId);
		expect((await independent.request(authorizeUrl, { redirect: 'manual' })).status).toBe(302);
	});

	it('fails closed when the shared authorization budget is unavailable', async () => {
		const bucket = new MemoryBucket();
		const app = createApi(
			makeTestDeps(bucket, { mcp: { publicBaseUrl: 'https://hub.example.com' } }),
		);
		const clientId = await registerClient(app);
		const originalGet = bucket.get.bind(bucket);
		vi.spyOn(bucket, 'get').mockImplementation((key) =>
			key === paths.oauthRateLimit('authorize')
				? Promise.reject(new Error('bucket unavailable'))
				: originalGet(key),
		);
		const authorizeUrl = new URL('https://hub.example.com/authorize');
		authorizeUrl.search = new URLSearchParams({
			client_id: clientId,
			response_type: 'code',
			redirect_uri: 'https://client.example/callback',
			code_challenge: await challenge('r'.repeat(43)),
			code_challenge_method: 'S256',
			resource: 'https://hub.example.com/mcp',
		}).toString();

		expect((await app.request(authorizeUrl, { redirect: 'manual' })).status).toBe(500);
	});

	it('returns 404s while MCP is disabled', async () => {
		const app = createApi(makeTestDeps(new MemoryBucket(), { mcp: undefined }));
		expect((await app.request('/mcp', { method: 'POST' })).status).toBe(404);
		expect((await app.request('/.well-known/oauth-protected-resource/mcp')).status).toBe(404);
	});

	it('registers search_workspace only when search is configured and returns absolute links', async () => {
		const disabled = await connectMcpClient(makeTestDeps(new MemoryBucket()), USER);
		expect((await disabled.listTools()).tools.map((tool) => tool.name)).not.toContain(
			'search_workspace',
		);
		const search = vi.fn<SearchService['search']>(async () => ({
			items: [
				{
					id: 'doc',
					kind: 'notebook',
					resource: { type: 'notebook', notebook_id: NotebookId.create() },
					title: 'Revenue',
					project_id: ProjectId.create(),
					project_name: 'Project',
					href: '/projects/p/notebooks/n',
					indexed_at: new Date(0).toISOString(),
					snippet: { text: 'Revenue', highlights: [] },
				},
			],
			partial: false,
			coverage: [],
		}));
		const client = await connectMcpClient(
			makeTestDeps(new MemoryBucket(), {
				search: { service: { search } as unknown as SearchService, indexer: {} as SearchIndexer },
			}),
			USER,
		);
		const tool = (await client.listTools()).tools.find(({ name }) => name === 'search_workspace');
		expect(tool?.inputSchema.properties).toMatchObject({
			q: { description: expect.any(String) },
			project_id: { description: expect.any(String) },
			kinds: { description: expect.any(String) },
			limit: { description: expect.any(String) },
			mode: { description: expect.any(String) },
		});
		expect(
			await client.callTool({ name: 'search_workspace', arguments: { q: 'revenue' } }),
		).toMatchObject({
			structuredContent: {
				items: [{ href: 'https://hub.example.com/projects/p/notebooks/n' }],
			},
		});
	});
});
