import { mcpResourceUrl } from '@marimo-hub/core';
import { withRequestMemo } from '../requestMemo';
import { MCP_DISCOVERY_SCOPE, EXTERNAL_TOKEN_SCOPE_PRESETS } from '@marimo-hub/core/token-grants';
import { initializeForSubject } from '../shared';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { isRecord } from '@marimo-hub/core/validation';
import { cors } from 'hono/cors';
import { mcpAuthRouter, StreamableHTTPTransport } from '@hono/mcp';
import type { HonoEnv, ResolvedApiDeps } from '../context';
import { authenticateMcpRequest } from './auth';
import { createOAuthProvider } from './oauthProvider';
import { createMcpServer } from './server';
import { registerConversationTools } from './conversations';
import { chatAvailable } from '../chat/access';
import { MCP_SCOPES } from './constants';

function rateLimited(c: { json(body: unknown, status: 429): Response }): Response {
	return c.json({ error: 'too_many_requests', error_description: 'Try again later' }, 429);
}

const discoveryMethods = new Set(['initialize', 'notifications/initialized', 'tools/list']);

async function readDiscoveryRequest(
	c: Context<HonoEnv>,
): Promise<Response | Record<string, unknown>> {
	if (c.req.method === 'POST') {
		let body: unknown;
		try {
			body = await c.req.json();
		} catch {
			return c.json({ error: 'invalid_request' }, 400);
		}
		if (isRecord(body) && typeof body.method === 'string' && discoveryMethods.has(body.method))
			return body;
	}
	return c.json(
		{
			error: 'insufficient_scope',
			error_description: 'Discovery credentials can only initialize and list tools',
		},
		403,
	);
}

export function createMcpApp(deps: ResolvedApiDeps): Hono<HonoEnv> {
	const app = new Hono<HonoEnv>();
	if (!deps.mcp) return app;
	const { publicBaseUrl } = deps.mcp;
	const resource = mcpResourceUrl(publicBaseUrl);
	const baseUrl = new URL(publicBaseUrl);
	const provider = createOAuthProvider(deps);
	const protectedResourceMetadata = {
		resource,
		authorization_servers: [deps.mcp.externalAuthorizationServer ?? publicBaseUrl],
		bearer_methods_supported: ['header'],
		resource_name: 'marimohub',
		scopes_supported: deps.mcp.externalAuthorizationServer
			? [
					...MCP_SCOPES,
					...Object.keys(EXTERNAL_TOKEN_SCOPE_PRESETS),
					...(deps.mcp.authenticateDiscovery ? [MCP_DISCOVERY_SCOPE] : []),
				]
			: MCP_SCOPES,
	};

	for (const path of [
		'/authorize',
		'/token',
		'/register',
		'/revoke',
		'/.well-known/oauth-authorization-server',
		'/.well-known/oauth-protected-resource',
		'/.well-known/oauth-protected-resource/*',
	])
		app.use(path, cors());

	app.use('/register', async (c, next) => {
		if (c.req.method !== 'OPTIONS' && !(await deps.services.oauthRateLimits.consume('register'))) {
			return rateLimited(c);
		}
		await next();
	});
	app.use('/authorize', async (c, next) => {
		if (c.req.method !== 'OPTIONS' && !(await deps.services.oauthRateLimits.consume('authorize'))) {
			return rateLimited(c);
		}
		await next();
	});
	app.use('/token', async (c, next) => {
		if (c.req.method !== 'OPTIONS' && !(await deps.services.oauthRateLimits.consume('token'))) {
			return rateLimited(c);
		}
		await next();
	});
	app.use('/revoke', async (c, next) => {
		if (c.req.method !== 'OPTIONS' && !(await deps.services.oauthRateLimits.consume('revoke'))) {
			return rateLimited(c);
		}
		await next();
	});
	app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata));
	app.get('/.well-known/oauth-protected-resource/mcp', (c) => c.json(protectedResourceMetadata));
	const resourcePath = new URL(resource).pathname;
	if (resourcePath !== '/mcp') {
		app.get(`/.well-known/oauth-protected-resource${resourcePath}`, (c) =>
			c.json(protectedResourceMetadata),
		);
	}
	app.get('/.well-known/oauth-authorization-server', (c) =>
		c.json({
			issuer: publicBaseUrl,
			authorization_endpoint: `${publicBaseUrl}/authorize`,
			token_endpoint: `${publicBaseUrl}/token`,
			registration_endpoint: `${publicBaseUrl}/register`,
			revocation_endpoint: `${publicBaseUrl}/revoke`,
			response_types_supported: ['code'],
			code_challenge_methods_supported: ['S256'],
			token_endpoint_auth_methods_supported: ['none'],
			grant_types_supported: ['authorization_code'],
			revocation_endpoint_auth_methods_supported: ['none'],
			scopes_supported: MCP_SCOPES,
		}),
	);
	app.post('/revoke', async (c) => {
		c.header('Cache-Control', 'no-store');
		const body = await c.req.parseBody();
		const token = body.token;
		const clientId = body.client_id;
		if (typeof token !== 'string' || typeof clientId !== 'string') {
			return c.json(
				{ error: 'invalid_request', error_description: 'token and client_id are required' },
				400,
			);
		}
		const client = await provider.clientsStore.getClient(clientId);
		if (!client) return c.json({ error: 'invalid_client' }, 400);
		await provider.revokeToken?.(client, {
			token,
			...(typeof body.token_type_hint === 'string'
				? { token_type_hint: body.token_type_hint }
				: {}),
		});
		return c.json({});
	});
	const oauth = mcpAuthRouter({
		provider,
		issuerUrl: publicBaseUrl,
		baseUrl,
		resourceServerUrl: new URL(resource),
		resourceName: 'marimohub',
		scopesSupported: MCP_SCOPES,
		clientRegistrationOptions: { clientIdGeneration: false, rateLimit: false },
		authorizationOptions: { rateLimit: false },
		tokenOptions: { rateLimit: false },
		revocationOptions: { rateLimit: false },
	});
	// Keep the SDK's wildcard CORS middleware inside the OAuth endpoints.
	for (const path of ['/authorize', '/token', '/register']) {
		app.all(path, (c) => oauth.fetch(c.req.raw));
	}
	app.use(
		'/mcp',
		cors({
			origin: '*',
			allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
			exposeHeaders: ['WWW-Authenticate'],
		}),
	);
	app.all('/mcp', async (c) => {
		const scoped = withRequestMemo(deps);
		const authenticated = await authenticateMcpRequest(c, deps, resource);
		if (authenticated instanceof Response) return authenticated;
		let discoveryBody;
		if (authenticated === 'discovery') {
			discoveryBody = await readDiscoveryRequest(c);
			if (discoveryBody instanceof Response) return discoveryBody;
		} else {
			await initializeForSubject(scoped, authenticated);
		}
		const getPrincipal = () => {
			if (authenticated === 'discovery') throw new Error('Tool execution requires a user');
			return authenticated;
		};
		const disconnected = new AbortController();
		const request = {
			requestId: c.get('requestId'),
			method: c.req.method,
			path: c.req.path,
			hostname: new URL(c.req.url).hostname,
			appBaseUrl: publicBaseUrl,
			signal: AbortSignal.any([c.req.raw.signal, disconnected.signal]),
		};
		const server = createMcpServer(scoped, getPrincipal, request);
		// Registered here, not in createMcpServer: chat itself drives that server
		// in-process, and its tool must not be offered back to the model.
		if (chatAvailable(deps)) registerConversationTools(server, scoped, getPrincipal, request);
		const transport = new StreamableHTTPTransport({ sessionIdGenerator: undefined });
		await server.connect(transport);
		const response = await transport.handleRequest(c, discoveryBody);
		if (!response?.body) return response;
		const reader = response.body.getReader();
		// The stateless transport does not forward SSE reader cancellation to tool handlers.
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				try {
					const chunk = await reader.read();
					if (chunk.done) controller.close();
					else controller.enqueue(chunk.value);
				} catch (error) {
					disconnected.abort();
					controller.error(error);
				}
			},
			async cancel(reason) {
				disconnected.abort();
				await reader.cancel(reason);
			},
		});
		return new Response(body, response);
	});

	return app;
}
