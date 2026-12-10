import { MCP_DISCOVERY_SCOPE, externalTokenGrant } from '@marimo-hub/core/token-grants';
import type { TokenGrantPreset } from '@marimo-hub/core/token-grants';
import type { AuthenticatedPrincipal } from '@marimo-hub/core/ports/auth';
import { admitOidcIdentity } from './admission';
import type { OidcAdmissionPolicy } from './admission';
import { validSubject } from './claims';

const TOKEN_TYPES = new Set(['jwt', 'at+jwt', 'application/at+jwt']);
const MAX_SCOPE_LENGTH = 8192;
const SCOPE_TOKEN = /^[\u0021\u0023-\u005b\u005d-\u007e]+$/;
const SCOPE_LIST = /^[\u0021\u0023-\u005b\u005d-\u007e]+(?: [\u0021\u0023-\u005b\u005d-\u007e]+)*$/;

export interface AccessTokenPolicy {
	audience: string;
	browserClientId: string;
	maxLifetimeSeconds: number;
	admission: OidcAdmissionPolicy;
	scopeGrants?: ReadonlyMap<string, TokenGrantPreset>;
}
export type AccessTokenRejection =
	| 'invalid_token'
	| 'invalid_audience'
	| 'verification_failed'
	| 'invalid_claims'
	| 'admission_denied'
	| 'membership_groups_exceeded'
	| 'missing_grant_scope';
type PrincipalResult =
	| { principal: AuthenticatedPrincipal }
	| { error: Exclude<AccessTokenRejection, 'membership_groups_exceeded'> }
	| { error: 'membership_groups_exceeded'; retained: number };

function tokenExpiry(
	issuedAt: unknown,
	expiresAt: unknown,
	now: number,
	maxLifetime: number,
): string | null {
	if (
		typeof issuedAt !== 'number' ||
		!Number.isSafeInteger(issuedAt) ||
		typeof expiresAt !== 'number' ||
		!Number.isSafeInteger(expiresAt) ||
		issuedAt > now ||
		expiresAt <= now ||
		expiresAt <= issuedAt ||
		expiresAt - issuedAt > maxLifetime
	)
		return null;
	return new Date(expiresAt * 1000).toISOString();
}

export function isAccessTokenScope(value: string): boolean {
	return SCOPE_TOKEN.test(value);
}

/**
 * RFC 9068 requires a space-delimited string. IdentityServer and Duende send a JSON array,
 * which is held to the same per-scope syntax and joined length bound.
 */
export function parseAccessTokenScopes(value: unknown): string[] | null {
	if (Array.isArray(value)) {
		if (
			value.length === 0 ||
			!value.every((scope) => typeof scope === 'string' && SCOPE_TOKEN.test(scope))
		)
			return null;
		return parseAccessTokenScopes(value.join(' '));
	}
	if (typeof value !== 'string' || value.length > MAX_SCOPE_LENGTH || !SCOPE_LIST.test(value))
		return null;
	return [...new Set(value.split(' '))];
}

export function verifiedAccessTokenClaims(
	payload: Record<string, unknown>,
	typ: unknown,
	policy: Pick<AccessTokenPolicy, 'browserClientId' | 'maxLifetimeSeconds'>,
	now: number,
) {
	if (
		payload.cnf !== undefined ||
		(typ !== undefined && (typeof typ !== 'string' || !TOKEN_TYPES.has(typ.toLowerCase()))) ||
		!validSubject(payload.sub) ||
		!validSubject(payload.client_id)
	) {
		return null;
	}
	// ID tokens target OAuth clients; access tokens target the Hub resource.
	const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (
		audiences.includes(policy.browserClientId) ||
		!audiences.every((value) => typeof value === 'string' && value.length > 0)
	)
		return null;
	const expiresAt = tokenExpiry(payload.iat, payload.exp, now, policy.maxLifetimeSeconds);
	const scopes = parseAccessTokenScopes(payload.scope);
	if (!expiresAt || !scopes) return null;
	return { payload, scopes, expiresAt, clientId: payload.client_id, audiences };
}

export function principalFromVerifiedAccessToken(
	claims: NonNullable<ReturnType<typeof verifiedAccessTokenClaims>>,
	policy: AccessTokenPolicy,
): PrincipalResult {
	const { payload, scopes, expiresAt, clientId } = claims;
	if (scopes.includes(MCP_DISCOVERY_SCOPE)) return { error: 'invalid_claims' };
	const admission = admitOidcIdentity(payload, policy.admission);
	if ('error' in admission) {
		if (admission.error === 'too_many_groups')
			return { error: 'membership_groups_exceeded', retained: admission.retained };
		return { error: admission.error === 'auth_failed' ? 'invalid_claims' : 'admission_denied' };
	}
	const grant = externalTokenGrant(scopes, policy.scopeGrants);
	if (!grant) return { error: 'missing_grant_scope' };
	return {
		principal: {
			...admission.user,
			...(policy.admission.groups ? { entitlementsExpiresAt: expiresAt } : {}),
			credential: {
				kind: 'external-access-token',
				expiresAt,
				grant,
				oauth: { clientId, resource: policy.audience, scopes },
			},
		},
	};
}
