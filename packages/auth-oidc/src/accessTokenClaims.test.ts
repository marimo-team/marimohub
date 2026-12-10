import { describe, expect, it } from 'vitest';
import {
	principalFromVerifiedAccessToken,
	verifiedAccessTokenClaims,
	parseAccessTokenScopes,
} from './accessTokenClaims';
import type { AccessTokenPolicy } from './accessTokenClaims';
import { createAdmissionPolicy } from './admission';
import { MAX_AUTH_GROUPS } from '@marimo-hub/core/ports/auth';
import { expandTokenGrantPreset } from '@marimo-hub/core/token-grants';
import { groupsExceedingBytes, groupsExceedingCount } from '@marimo-hub/core/testing/auth-groups';

const now = 1700000000;
const policy = {
	audience: 'https://hub.example.com/mcp',
	browserClientId: 'browser',
	maxLifetimeSeconds: 3600,
	admission: createAdmissionPolicy({}),
};
const claims = {
	sub: 'user',
	email: 'user@example.com',
	email_verified: true,
	client_id: 'client',
	aud: policy.audience,
	iat: now,
	exp: now + 300,
	scope: 'marimohub:read',
};
function parse(
	overrides: Record<string, unknown> = {},
	typ: unknown = 'at+jwt',
	tokenPolicy: AccessTokenPolicy = policy,
) {
	const verified = verifiedAccessTokenClaims({ ...claims, ...overrides }, typ, tokenPolicy, now);
	return verified
		? principalFromVerifiedAccessToken(verified, tokenPolicy)
		: { error: 'invalid_claims' };
}

describe('access-token claim boundaries', () => {
	it('accepts the maximum lifetime and rejects one extra second', () => {
		expect(parse({ exp: now + 3600 })).toHaveProperty('principal');
		expect(parse({ exp: now + 3601 })).toEqual({ error: 'invalid_claims' });
	});

	it('accepts a token until its exact expiry', () => {
		expect(parse({ iat: now - 3599, exp: now + 1 })).toHaveProperty('principal');
		expect(parse({ iat: now - 300, exp: now })).toEqual({ error: 'invalid_claims' });
	});

	it.each([
		undefined,
		null,
		'1700000000',
		Number.NaN,
		Infinity,
		-Infinity,
		Number.MAX_SAFE_INTEGER + 1,
		now + 0.5,
	])('rejects invalid numeric dates: %j', (value) => {
		expect(parse({ iat: value })).toEqual({ error: 'invalid_claims' });
		expect(parse({ exp: value })).toEqual({ error: 'invalid_claims' });
	});

	it('rejects future issuance and reversed times', () => {
		expect(parse({ iat: now + 1 })).toEqual({ error: 'invalid_claims' });
		expect(parse({ exp: now, iat: now + 1 })).toEqual({ error: 'invalid_claims' });
	});

	it.each([undefined, 'JWT', 'jwt', 'at+JWT', 'application/AT+JWT'])(
		'accepts the supported token type %j',
		(typ) => {
			expect(parse({}, typ)).toHaveProperty('principal');
		},
	);

	it.each([null, 1, {}, '', 'id+jwt', 'mh-session+jwt', ' at+jwt'])(
		'rejects the token type %j',
		(typ) => {
			expect(parse({}, typ)).toEqual({ error: 'invalid_claims' });
		},
	);

	it.each([null, {}, { jkt: 'key' }, { 'x5t#S256': 'cert' }])(
		'rejects every present confirmation binding: %j',
		(cnf) => {
			expect(parse({ cnf })).toEqual({ error: 'invalid_claims' });
		},
	);

	it('rejects a browser audience even when the resource audience is present', () => {
		expect(parse({ aud: [policy.audience, 'browser'] })).toEqual({ error: 'invalid_claims' });
		expect(parse({ aud: [policy.audience, 'https://other.example.com'] })).toHaveProperty(
			'principal',
		);
	});

	it('deduplicates scopes and unions their action grants without accepting scope prefixes', () => {
		const result = parse({ scope: 'marimohub:read marimohub:run marimohub:read unrelated' });
		expect(result).toMatchObject({
			principal: {
				credential: {
					oauth: { scopes: ['marimohub:read', 'marimohub:run', 'unrelated'] },
					grant: {
						projects: '*',
						actions: [
							'app.read',
							'project.read',
							'integration.read',
							'job.trigger',
							'integration.use',
							'session.start',
							'session.attach',
							'session.stop',
							'session.surface',
							'session.proxy',
						],
					},
				},
			},
		});
		for (const scope of ['marimohub:read:extra', 'MARIMOHUB:FULL', 'mcp:tools']) {
			expect(parse({ scope })).toEqual({ error: 'missing_grant_scope' });
		}
	});

	it('treats an array scope claim like the equivalent string', () => {
		expect(parse({ scope: ['marimohub:read', 'openid', 'marimohub:read'] })).toEqual(
			parse({ scope: 'marimohub:read openid' }),
		);
		expect(parse({ scope: ['marimohub-prod'] })).toEqual({ error: 'missing_grant_scope' });
	});

	it('grants a configured scope exactly its preset and combines it with built-in scopes', () => {
		const mapped = {
			...policy,
			scopeGrants: new Map([
				['marimohub-prod', 'read'],
				['constructor', 'run'],
			] as const),
		};
		const grantFor = (scope: unknown) => {
			const result = parse({ scope }, 'at+jwt', mapped);
			return 'principal' in result ? result.principal.credential.grant : result;
		};
		expect(grantFor(['marimohub-prod', 'openid'])).toEqual({
			actions: expandTokenGrantPreset('read'),
			projects: '*',
		});
		expect(grantFor('constructor')).toEqual({
			actions: expandTokenGrantPreset('run'),
			projects: '*',
		});
		expect(grantFor('marimohub-prod marimohub:full')).toEqual({ actions: '*', projects: '*' });
		expect(grantFor('marimohub:run')).toEqual({
			actions: expandTokenGrantPreset('run'),
			projects: '*',
		});
		for (const scope of ['other-api', 'MARIMOHUB-PROD', 'toString', '__proto__', 'hasOwnProperty'])
			expect(grantFor(scope)).toEqual({ error: 'missing_grant_scope' });
	});

	it('does not add bearer powers to identity claims', () => {
		const result = parse({ entitlements: ['super-admin'], name: 'User' });
		expect(result).toHaveProperty('principal');
		if ('principal' in result) {
			expect(result.principal.entitlements).toBeUndefined();
			expect(result.principal.credential.kind).toBe('external-access-token');
		}
	});
});

describe('OAuth scope syntax', () => {
	it.each([
		undefined,
		null,
		[],
		'',
		' ',
		' marimohub:read',
		'marimohub:read ',
		'marimohub:read  mcp:tools',
		'marimohub:read\tmcp:tools',
		'read\n',
		'"read"',
		'read\\write',
		'réad',
		'read\u007f',
		'a'.repeat(8193),
	])('rejects invalid scopes: %j', (value) => {
		expect(parseAccessTokenScopes(value)).toBeNull();
	});
	it.each([
		[],
		[''],
		['marimohub:read', ''],
		['marimohub:read', 1],
		['marimohub:read', null],
		[['marimohub:read']],
		['marimohub:read mcp:tools'],
		[' marimohub:read'],
		['marimohub:read\t'],
		['"read"'],
		['réad'],
		['a'.repeat(8192), 'b'],
		Array.from({ length: 4097 }, (_, i) => String.fromCharCode(0x41 + (i % 26))),
	])('rejects invalid scope arrays: %j', (...value) => {
		expect(parseAccessTokenScopes(value)).toBeNull();
	});
	it('accepts a scope array like the equivalent string, within the same length bound', () => {
		expect(parseAccessTokenScopes(['marimohub-prod', 'openid', 'marimohub-prod'])).toEqual([
			'marimohub-prod',
			'openid',
		]);
		expect(parseAccessTokenScopes(['a'.repeat(8190), 'b'])).toEqual(['a'.repeat(8190), 'b']);
		expect(parseAccessTokenScopes(['a'.repeat(8191), 'b'])).toBeNull();
	});
	it('accepts scope punctuation and the maximum encoded length', () => {
		expect(
			parseAccessTokenScopes('! # $ % & ( ) * + , - . / : ; < = > ? @ [ ] ^ _ ` { | } ~'),
		).not.toBeNull();
		expect(parseAccessTokenScopes('a'.repeat(8192))).toEqual(['a'.repeat(8192)]);
	});
});

it('carries selected access-token groups until token expiry and denies overflow', () => {
	const membershipPolicy = {
		...policy,
		admission: createAdmissionPolicy({
			groups: { claim: '/groups', membership: { prefixes: ['team-'] } },
		}),
	};
	expect(
		parse({ groups: ['team-z', 'team-a', 'private'] }, 'at+jwt', membershipPolicy),
	).toMatchObject({
		principal: {
			groups: ['team-a', 'team-z'],
			entitlementsExpiresAt: new Date(claims.exp * 1000).toISOString(),
		},
	});
	expect(parse({ groups: groupsExceedingCount('team-') }, 'at+jwt', membershipPolicy)).toEqual({
		error: 'membership_groups_exceeded',
		retained: MAX_AUTH_GROUPS + 1,
	});
	const bytes = groupsExceedingBytes('team-');
	expect(parse({ groups: bytes }, 'at+jwt', membershipPolicy)).toEqual({
		error: 'membership_groups_exceeded',
		retained: bytes.length,
	});
});
