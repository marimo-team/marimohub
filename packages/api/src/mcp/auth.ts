import type { Context } from 'hono';
import { bearerToken } from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import type { ApiDeps, HonoEnv } from '../context';
import { refreshIdentity } from '../identity';
import { MCP_EXTERNAL_INITIAL_SCOPES, MCP_SCOPE } from './constants';

export interface BearerRequirements {
	resource?: string;
	scope?: string;
	allowExternal?: boolean;
	allowManualMcp?: boolean;
}

export async function authenticateBearer(
	deps: ApiDeps,
	request: Request,
	requirements: BearerRequirements = {},
): Promise<AuthenticatedPrincipal | null> {
	if (!bearerToken(request)) return null;
	const principal = await deps.authenticator.authenticate(
		request,
		requirements.allowExternal ? requirements.resource : undefined,
	);
	if (
		!principal ||
		(principal.credential.kind !== 'personal-access-token' &&
			!(requirements.allowExternal && principal.credential.kind === 'external-access-token'))
	)
		return null;
	const { oauth, mcpResource } = principal.credential;
	if (mcpResource !== undefined) {
		if (
			!requirements.allowManualMcp ||
			principal.credential.kind !== 'personal-access-token' ||
			!principal.credential.grant ||
			oauth !== undefined ||
			mcpResource !== requirements.resource ||
			requirements.scope !== MCP_SCOPE
		)
			return null;
	} else {
		if (requirements.resource !== undefined && oauth?.resource !== requirements.resource)
			return null;
		if (requirements.scope !== undefined && !oauth?.scopes.includes(requirements.scope))
			return null;
	}
	if (await deps.services.identities.isSuspended(principal.id)) return null;
	return principal;
}

export async function authenticateMcpRequest(
	c: Context<HonoEnv>,
	deps: ApiDeps,
	resource: string,
): Promise<AuthenticatedPrincipal | 'discovery' | Response> {
	const principal = await authenticateBearer(deps, c.req.raw, {
		resource,
		scope: MCP_SCOPE,
		allowExternal: Boolean(deps.mcp?.externalAuthorizationServer),
		allowManualMcp: deps.mcp?.manualTokens ?? false,
	});
	if (principal) {
		await refreshIdentity(c, deps, principal);
		return principal;
	}
	if (
		deps.mcp?.externalAuthorizationServer &&
		(await deps.mcp.authenticateDiscovery?.(c.req.raw, resource))
	)
		return 'discovery';
	const publicBaseUrl = deps.mcp?.publicBaseUrl ?? new URL(c.req.url).origin;
	const resourceMetadata = `${publicBaseUrl}/.well-known/oauth-protected-resource/mcp`;
	// Clients prefer the challenge scope over the complete supported-scope list.
	const scope = deps.mcp?.externalAuthorizationServer
		? `, scope="${MCP_EXTERNAL_INITIAL_SCOPES.join(' ')}"`
		: '';
	return c.json(
		{ error: 'invalid_token', error_description: 'A valid bearer token is required' },
		401,
		{
			'WWW-Authenticate': `Bearer realm="mcp", error="invalid_token", resource_metadata="${resourceMetadata}"${scope}`,
		},
	);
}
