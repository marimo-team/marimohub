import { createRemoteJWKSet, errors, jwksCache, jwtVerify } from 'jose';
import type { JWKSCacheInput, JWTVerifyGetKey } from 'jose';
import { bearerToken } from '@marimo-hub/core/bearer-token';
import { logEvent } from '@marimo-hub/core/logs';
import { isReservedAccessTokenScope } from '@marimo-hub/core/token-grants';
import type { TokenGrantPreset } from '@marimo-hub/core/token-grants';
import type { Authenticator } from '@marimo-hub/core/ports/auth';
import { createAdmissionPolicy } from './admission';
import type { OidcAdmissionConfig } from './admission';
import { createOidcDiscovery, oidcIssuerUrl } from './discovery';
import { isAccessTokenScope, principalFromVerifiedAccessToken } from './accessTokenClaims';
import type { AccessTokenRejection } from './accessTokenClaims';

const SIGNING_ALGORITHMS = [
	'RS256',
	'RS384',
	'RS512',
	'PS256',
	'PS384',
	'PS512',
	'ES256',
	'ES384',
	'ES512',
	'EdDSA',
];
const REQUIRED_CLAIMS = ['sub', 'email', 'client_id', 'iat', 'exp', 'scope'];

export interface OidcAccessTokenConfig extends OidcAdmissionConfig {
	issuer: string;
	audience: string;
	clientId: string;
	jwksUrl?: string;
	maxLifetimeSeconds?: number;
	/** Issuer-specific scopes that grant a preset in addition to the built-in `marimohub:*` scopes. */
	scopeGrants?: ReadonlyMap<string, TokenGrantPreset>;
}

function jwksUrl(value: string): URL {
	const url = new URL(value);
	if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
		throw new Error('OIDC access-token URLs must use HTTPS without credentials or fragments');
	}
	return url;
}

function reject(reason: AccessTokenRejection): null {
	logEvent({ level: 'debug', event: 'oidc_access_token_rejected', reason });
	return null;
}

export function createOidcAccessTokenAuthenticator(config: OidcAccessTokenConfig): Authenticator {
	const issuer = oidcIssuerUrl(config.issuer);
	if (!config.audience.trim() || config.audience === config.clientId) {
		throw new Error('OIDC access-token audience must differ from the browser client ID');
	}
	const maxLifetimeSeconds = config.maxLifetimeSeconds ?? 3600;
	if (
		!Number.isInteger(maxLifetimeSeconds) ||
		maxLifetimeSeconds < 1 ||
		maxLifetimeSeconds > 3600
	) {
		throw new Error('OIDC access-token lifetime must be between 1 and 3600 seconds');
	}
	for (const scope of config.scopeGrants?.keys() ?? []) {
		if (!isAccessTokenScope(scope) || isReservedAccessTokenScope(scope)) {
			throw new Error(`OIDC access-token scope grant ${JSON.stringify(scope)} is invalid`);
		}
	}
	const policy = {
		...(config.scopeGrants?.size ? { scopeGrants: config.scopeGrants } : {}),
		browserClientId: config.clientId,
		maxLifetimeSeconds,
		admission: createAdmissionPolicy(config),
	};
	const cache: JWKSCacheInput = {};
	const remoteKeys = (url: string) => createRemoteJWKSet(jwksUrl(url), { [jwksCache]: cache });
	const explicitKeys = config.jwksUrl === undefined ? undefined : remoteKeys(config.jwksUrl);
	const discoverKeys = createOidcDiscovery(issuer, (metadata) => {
		if (metadata.issuer !== config.issuer || typeof metadata.jwks_uri !== 'string') {
			throw new Error('Invalid OIDC access-token discovery');
		}
		return remoteKeys(metadata.jwks_uri);
	});

	let reportedRefresh: number | undefined;
	const resolveKey: JWTVerifyGetKey = async (...args) => {
		try {
			const keys = explicitKeys ?? (await discoverKeys());
			return await keys(...args);
		} catch (error) {
			// jose advances uat only on a successful refresh, including one without a matching key.
			const lastRefresh = cache.uat ?? -1;
			if (
				!(
					error instanceof errors.JWKSNoMatchingKey ||
					error instanceof errors.JWKSMultipleMatchingKeys
				) &&
				reportedRefresh !== lastRefresh
			) {
				reportedRefresh = lastRefresh;
				logEvent({
					level: 'error',
					event: 'oidc_access_token_keys_unavailable',
					issuer: config.issuer,
				});
			}
			throw error;
		}
	};
	return {
		async authenticate(request, audience = config.audience) {
			const token = bearerToken(request);
			if (token?.split('.').length !== 3) return reject('invalid_token');
			let verified: Awaited<ReturnType<typeof jwtVerify>>;
			try {
				verified = await jwtVerify(token, resolveKey, {
					issuer: config.issuer,
					audience,
					algorithms: SIGNING_ALGORITHMS,
					requiredClaims: REQUIRED_CLAIMS,
				});
			} catch (error) {
				if (error instanceof errors.JWTClaimValidationFailed && error.claim === 'aud')
					return reject('invalid_audience');
				return reject('verification_failed');
			}
			const result = principalFromVerifiedAccessToken(
				verified.payload,
				verified.protectedHeader.typ,
				{ ...policy, audience },
				Math.floor(Date.now() / 1000),
			);
			if (!('error' in result)) return result.principal;
			if (result.error === 'membership_groups_exceeded') {
				logEvent({
					level: 'error',
					event: 'oidc_membership_groups_exceeded',
					credential: 'external-access-token',
					retained: result.retained,
				});
			}
			return reject(result.error);
		},
	};
}
