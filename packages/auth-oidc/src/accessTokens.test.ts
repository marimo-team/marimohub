import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JWTPayload, JWK } from 'jose';
import { expandTokenGrantPreset } from '@marimo-hub/core/token-grants';
import { configureLogLevel } from '@marimo-hub/core/logs';
import { groupsExceedingBytes, groupsExceedingCount } from '@marimo-hub/core/testing/auth-groups';
import { createOidcAccessTokenAuthenticator } from './accessTokens';
import type { OidcAccessTokenConfig } from './accessTokens';
import { createOidcAuth } from './index';

const issuer = 'https://issuer.example.com';
const audience = 'https://hub.example.com/mcp';
const jwksUrl = `${issuer}/jwks`;
const config: OidcAccessTokenConfig = {
	issuer,
	audience,
	clientId: 'browser',
	allowedEmailDomains: ['example.com'],
};
let signingKey: CryptoKey;
let nextKey: CryptoKey;
let publicKeys: JWK[];
let initialKey: JWK;
let rotatedKey: JWK;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
const now = () => Math.floor(Date.now() / 1000);

function logEvents() {
	return vi
		.mocked(console.log)
		.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function outageLogs() {
	return logEvents().filter(({ event }) => event === 'oidc_access_token_keys_unavailable');
}

function claims(overrides: JWTPayload = {}): JWTPayload {
	return {
		iss: issuer,
		aud: audience,
		sub: 'user-one',
		email: 'user@example.com',
		email_verified: true,
		client_id: 'mcp-client',
		iat: now(),
		exp: now() + 300,
		scope: 'mcp:tools marimohub:read',
		...overrides,
	};
}
function sign(payload: JWTPayload = claims(), key = signingKey, kid = 'first') {
	return new SignJWT(payload).setProtectedHeader({ alg: 'ES256', kid, typ: 'at+jwt' }).sign(key);
}
const request = (token: string) =>
	new Request(audience, { headers: { Authorization: `Bearer ${token}` } });

beforeAll(async () => {
	const first = await generateKeyPair('ES256');
	const second = await generateKeyPair('ES256');
	signingKey = first.privateKey;
	nextKey = second.privateKey;
	initialKey = { ...(await exportJWK(first.publicKey)), kid: 'first', alg: 'ES256' };
	rotatedKey = { ...(await exportJWK(second.publicKey)), kid: 'second', alg: 'ES256' };
});
beforeEach(() => {
	configureLogLevel('debug');
	publicKeys = [initialKey];
	fetchMock = vi.fn<typeof fetch>(async (input) => {
		const url = String(input);
		if (url === `${issuer}/.well-known/openid-configuration`) {
			return Response.json({ issuer, jwks_uri: jwksUrl });
		}
		if (url === jwksUrl) return Response.json({ keys: publicKeys });
		throw new Error('Unexpected URL');
	});
	vi.stubGlobal('fetch', fetchMock);
	vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
	configureLogLevel();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('external OIDC access tokens', () => {
	it('discovers keys, caches them, and authenticates a bounded principal', async () => {
		const auth = createOidcAccessTokenAuthenticator(config);
		const token = await sign(claims({ name: 'User One', picture: 'https://example.com/photo' }));
		const user = await auth.authenticate(request(token));
		expect(user).toMatchObject({
			id: 'user-one',
			email: 'user@example.com',
			name: 'User One',
			pictureUrl: 'https://example.com/photo',
			credential: {
				kind: 'external-access-token',
				expiresAt: expect.any(String),
				grant: { actions: expandTokenGrantPreset('read'), projects: '*' },
				oauth: {
					clientId: 'mcp-client',
					resource: audience,
					scopes: ['mcp:tools', 'marimohub:read'],
				},
			},
		});
		expect(await auth.authenticate(request(token))).toEqual(user);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('uses an explicit JWKS URL without discovery', async () => {
		const auth = createOidcAccessTokenAuthenticator({ ...config, jwksUrl });
		expect(await auth.authenticate(request(await sign()))).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(String(fetchMock.mock.calls[0][0])).toBe(jwksUrl);
	});

	it('uses the same subject as the browser session', async () => {
		const sessionSecret = 'x'.repeat(48);
		const browser = createOidcAuth({
			...config,
			sessionSecret,
			clientSecret: 'secret',
			redirectUri: 'https://hub.example.com/api/auth/callback',
		});
		const cookie = await new SignJWT({ sub: 'user-one', email: 'user@example.com' })
			.setProtectedHeader({ alg: 'HS256', typ: 'mh-session+jwt' })
			.setIssuer(`${issuer}/`)
			.setAudience(config.clientId)
			.setIssuedAt()
			.setExpirationTime('5m')
			.sign(new TextEncoder().encode(sessionSecret));
		const session = await browser.authenticator.authenticate(
			new Request(audience, { headers: { Cookie: `mh_session=${cookie}` } }),
		);
		const external = await createOidcAccessTokenAuthenticator(config).authenticate(
			request(await sign()),
		);
		expect(session?.id).toBe('user-one');
		expect(external?.id).toBe(session?.id);
	});

	it.each(['sub', 'email', 'client_id', 'iat', 'exp', 'scope'])(
		'rejects missing %s',
		async (claim) => {
			const payload = claims();
			delete payload[claim];
			expect(
				await createOidcAccessTokenAuthenticator(config).authenticate(request(await sign(payload))),
			).toBeNull();
		},
	);

	it.each([
		['issuer', { iss: 'https://other.example.com' }],
		['audience', { aud: 'https://gateway.example.com' }],
		['ID-token audience', { aud: 'browser' }],
		['mixed client audience', { aud: [audience, 'browser'] }],
		['empty subject', { sub: '' }],
		['invalid email', { email: 'invalid' }],
		['invalid client', { client_id: 42 }],
		['unverified email', { email_verified: false }],
		['absent verification', { email_verified: undefined }],
		['foreign domain', { email: 'user@foreign.com' }],
		['proof binding', { cnf: { jkt: 'key' } }],
		['empty scope array', { scope: [] }],
		['scope array with whitespace', { scope: ['mcp:tools marimohub:read'] }],
		['scope array with a non-string', { scope: ['marimohub:read', 1] }],
		['scope tab', { scope: 'mcp:tools\tmarimohub:read' }],
		['no grant scope', { scope: 'mcp:tools openid' }],
	] as const)('rejects %s', async (_name, overrides) => {
		const token = await sign(claims(overrides as JWTPayload));
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).toBeNull();
	});

	it.each(['expired', 'future', 'not-yet-valid', 'too-long', 'reversed', 'fractional'])(
		'rejects %s token times',
		async (mode) => {
			const times: Record<string, JWTPayload> = {
				expired: { iat: now() - 600, exp: now() - 1 },
				future: { iat: now() + 10 },
				'not-yet-valid': { nbf: now() + 10 },
				'too-long': { exp: now() + 3601 },
				reversed: { iat: now(), exp: now() },
				fractional: { iat: now() - 0.5 },
			};
			expect(
				await createOidcAccessTokenAuthenticator(config).authenticate(
					request(await sign(claims(times[mode]))),
				),
			).toBeNull();
		},
	);

	it('rejects gateway discovery when the signature or key service cannot be trusted', async () => {
		const auth = createOidcAccessTokenAuthenticator({ ...config, jwksUrl });
		const payload = claims({ client_id: 'gateway', scope: 'mcp:discover', email: undefined });
		const discover = (token: string) =>
			auth.authenticateDiscovery(request(token), audience, ['gateway']);
		const signed = await sign(payload);
		fetchMock.mockRejectedValueOnce(new Error('JWKS unavailable'));
		expect(await discover(signed)).toBe(false);
		expect(await discover(await sign(payload, nextKey))).toBe(false);
		expect(await discover(signed)).toBe(true);
	});
	it('enforces the configured lifetime and not-before boundary for gateway discovery', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			jwksUrl,
			maxLifetimeSeconds: 300,
		});
		const issued = now();
		const payload = claims({
			client_id: 'gateway',
			scope: 'mcp:discover',
			iat: issued,
			exp: issued + 300,
		});
		const discover = async (overrides: JWTPayload = {}) =>
			auth.authenticateDiscovery(request(await sign({ ...payload, ...overrides })), audience, [
				'gateway',
			]);
		expect(await discover()).toBe(true);
		expect(await discover({ exp: issued + 301 })).toBe(false);
		expect(await discover({ nbf: issued + 1 })).toBe(false);
		vi.setSystemTime((issued + 300) * 1000);
		expect(await discover()).toBe(false);
	});
	it('rejects signatures from untrusted keys and symmetric tokens', async () => {
		const auth = createOidcAccessTokenAuthenticator(config);
		expect(await auth.authenticate(request(await sign(claims(), nextKey)))).toBeNull();
		const token = await new SignJWT(claims())
			.setProtectedHeader({ alg: 'HS256' })
			.sign(new TextEncoder().encode('s'.repeat(32)));
		expect(await auth.authenticate(request(token))).toBeNull();
	});

	it.each(['', 'opaque', 'a.b.c', 'a'.repeat(32769)])(
		'rejects malformed tokens without exposing credentials',
		async (token) => {
			expect(
				await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
			).toBeNull();
			for (const entry of logEvents()) {
				expect(entry).toMatchObject({ event: 'oidc_access_token_rejected' });
				expect(entry).not.toHaveProperty('token');
			}
		},
	);

	it('ignores token-supplied key URLs', async () => {
		const token = await new SignJWT(claims())
			.setProtectedHeader({ alg: 'ES256', kid: 'first', jku: 'https://attacker.example/jwks' })
			.sign(signingKey);
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).not.toBeNull();
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
			`${issuer}/.well-known/openid-configuration`,
			jwksUrl,
		]);
	});

	it('refreshes signing keys after rotation', async () => {
		vi.useFakeTimers();
		const auth = createOidcAccessTokenAuthenticator(config);
		expect(await auth.authenticate(request(await sign()))).not.toBeNull();
		publicKeys = [rotatedKey];
		vi.setSystemTime(Date.now() + 31000);
		expect(
			await auth.authenticate(request(await sign(claims(), nextKey, 'second'))),
		).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it.each(['discovery', 'jwks'])('logs each %s outage once and retries', async (stage) => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			...(stage === 'jwks' ? { jwksUrl } : {}),
		});
		const token = await sign();
		fetchMock
			.mockRejectedValueOnce(new Error('unavailable'))
			.mockRejectedValueOnce(new Error('unavailable'));
		expect(await auth.authenticate(request(token))).toBeNull();
		expect(await auth.authenticate(request(token))).toBeNull();
		expect(outageLogs()).toEqual([
			{
				ts: expect.any(String),
				level: 'error',
				issuer,
				event: 'oidc_access_token_keys_unavailable',
			},
		]);
		expect(await auth.authenticate(request(token))).not.toBeNull();
		expect(await auth.authenticate(request(await sign(claims({ aud: 'foreign' }))))).toBeNull();
		expect(outageLogs()).toHaveLength(1);
		expect(console.log).toHaveBeenCalledWith(
			expect.stringContaining('"reason":"invalid_audience"'),
		);
	});

	it('denies authentication while JWKS is unavailable', async () => {
		fetchMock.mockResolvedValue(new Response('unavailable', { status: 503 }));
		const auth = createOidcAccessTokenAuthenticator({ ...config, jwksUrl });
		expect(await auth.authenticate(request(await sign()))).toBeNull();
	});

	it.each([
		{ issuer: 'https://wrong.example.com', jwks_uri: jwksUrl },
		{ issuer, jwks_uri: 'http://issuer.example.com/jwks' },
		{ issuer, jwks_uri: 'https://user:password@issuer.example.com/jwks' },
		{ issuer },
	])('rejects unsafe discovery metadata: %j', async (metadata) => {
		fetchMock.mockResolvedValueOnce(Response.json(metadata));
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(await sign())),
		).toBeNull();
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it.each(['required', 'trusted-issuer'] as const)(
		'accepts string email verification in a signed access token under %s',
		async (emailVerification) => {
			const auth = createOidcAccessTokenAuthenticator({ ...config, emailVerification });
			const token = await sign(claims({ email_verified: 'true' }));
			expect(await auth.authenticate(request(token))).toMatchObject({
				id: 'user-one',
				email: 'user@example.com',
			});
		},
	);

	it('allows missing email verification only with the trusted-issuer policy', async () => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			emailVerification: 'trusted-issuer',
		});
		expect(
			await auth.authenticate(request(await sign(claims({ email_verified: undefined })))),
		).not.toBeNull();
		for (const email_verified of [false, 'false', 'TRUE', ' true ', 1, null]) {
			expect(await auth.authenticate(request(await sign(claims({ email_verified }))))).toBeNull();
		}
	});

	it('maps groups, requires membership, and bounds entitlements by token expiry', async () => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			maxLifetimeSeconds: 300,
			groups: { claim: '/org/groups', allowed: ['staff'], defaultRoles: { editor: ['staff'] } },
		});
		for (const groups of ['staff', ['staff']]) {
			const payload = claims({ org: { groups } });
			expect(await auth.authenticate(request(await sign(payload)))).toMatchObject({
				entitlements: ['default-role:editor'],
				entitlementsExpiresAt: new Date(payload.exp! * 1000).toISOString(),
			});
			expect(
				await auth.authenticate(request(await sign({ ...payload, exp: now() + 301 }))),
			).toBeNull();
		}
		for (const groups of [
			undefined,
			['guest'],
			42,
			null,
			'',
			'g'.repeat(257),
			'staff\u0000',
			['staff', ''],
			'staff,admin',
			'staff admin',
		]) {
			expect(await auth.authenticate(request(await sign(claims({ org: { groups } }))))).toBeNull();
		}
	});

	it('authenticates an IdentityServer-style token with an array scope mapped to a preset', async () => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			scopeGrants: new Map([['marimohub-prod', 'edit']]),
		});
		const token = await sign(claims({ scope: ['marimohub-prod', 'openid'] }));
		expect(await auth.authenticate(request(token))).toMatchObject({
			id: 'user-one',
			credential: {
				kind: 'external-access-token',
				grant: { actions: expandTokenGrantPreset('edit'), projects: '*' },
				oauth: { scopes: ['marimohub-prod', 'openid'] },
			},
		});
		const unmapped = await sign(claims({ scope: ['other-api', 'openid'] }));
		expect(await auth.authenticate(request(unmapped))).toBeNull();
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).toBeNull();
	});

	it.each([
		'marimohub:read',
		'marimohub:custom',
		'mcp:tools',
		'openid',
		'offline_access',
		'hub prod',
		'',
	])('rejects an invalid or reserved scope grant: %j', (scope) => {
		expect(() =>
			createOidcAccessTokenAuthenticator({ ...config, scopeGrants: new Map([[scope, 'full']]) }),
		).toThrow(/scope grant/);
	});

	it('does not carry group entitlements from another request', async () => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			groups: { claim: '/groups', superAdmin: ['admin'] },
		});
		expect(
			await auth.authenticate(request(await sign(claims({ groups: ['admin'] })))),
		).toMatchObject({ entitlements: ['super-admin'] });
		expect(await auth.authenticate(request(await sign()))).toMatchObject({ entitlements: [] });
	});

	it('authenticates only admitted array-nested groups from a signed access token', async () => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			groups: { claim: '/identities/0/groups', allowed: ['staff'], superAdmin: ['admin'] },
		});
		expect(
			await auth.authenticate(
				request(await sign(claims({ identities: [{ groups: ['staff', 'admin'] }] }))),
			),
		).toMatchObject({ id: 'user-one', entitlements: ['super-admin'] });
		for (const identities of [[], [{ groups: ['guest'] }], [{ groups: 42 }]]) {
			expect(await auth.authenticate(request(await sign(claims({ identities }))))).toBeNull();
		}
	});

	it.each(['read', 'run', 'edit', 'full'] as const)(
		'maps the %s scope to the existing preset',
		async (preset) => {
			const token = await sign(claims({ scope: `openid marimohub:read marimohub:${preset}` }));
			expect(
				await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
			).toMatchObject({
				credential: { grant: { actions: expandTokenGrantPreset(preset), projects: '*' } },
			});
		},
	);
});

describe('external token verification failures', () => {
	it.each([undefined, 'Basic abc', 'Bearer', 'BEARER\tinvalid', 'Bearer a.b.c', 'Bearer a..c'])(
		'does not fetch keys for an absent or malformed JWT: %j',
		async (authorization) => {
			const req = new Request(audience, {
				headers: authorization === undefined ? {} : { Authorization: authorization },
			});
			expect(await createOidcAccessTokenAuthenticator(config).authenticate(req)).toBeNull();
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	it('rejects an unsupported algorithm before contacting the issuer', async () => {
		const token = await new SignJWT(claims())
			.setProtectedHeader({ alg: 'HS256' })
			.sign(new TextEncoder().encode('s'.repeat(32)));
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('does not accept an embedded attacker key', async () => {
		const token = await new SignJWT(claims())
			.setProtectedHeader({ alg: 'ES256', kid: 'first', jwk: rotatedKey })
			.sign(nextKey);
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).toBeNull();
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
			`${issuer}/.well-known/openid-configuration`,
			jwksUrl,
		]);
	});

	it('shares discovery and JWKS requests across concurrent verifications', async () => {
		const started = Promise.withResolvers<void>();
		const discovery = Promise.withResolvers<Response>();
		fetchMock.mockImplementationOnce(() => {
			started.resolve();
			return discovery.promise;
		});
		const auth = createOidcAccessTokenAuthenticator(config);
		const token = await sign();
		const requests = Array.from({ length: 5 }, () => auth.authenticate(request(token)));
		await started.promise;
		expect(fetchMock).toHaveBeenCalledOnce();
		discovery.resolve(Response.json({ issuer, jwks_uri: jwksUrl }));
		const users = await Promise.all(requests);
		expect(users.every((user) => user?.id === 'user-one')).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('clears a failed shared discovery so a subsequent request can retry', async () => {
		const started = Promise.withResolvers<void>();
		const discovery = Promise.withResolvers<Response>();
		fetchMock.mockImplementationOnce(() => {
			started.resolve();
			return discovery.promise;
		});
		const auth = createOidcAccessTokenAuthenticator(config);
		const token = await sign();
		const requests = [auth.authenticate(request(token)), auth.authenticate(request(token))];
		await started.promise;
		discovery.reject(new Error('issuer unavailable'));
		expect(await Promise.all(requests)).toEqual([null, null]);
		expect(await auth.authenticate(request(token))).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it.each(['discovery', 'jwks'] as const)(
		'fails closed and recovers after a %s timeout',
		async (stage) => {
			const controller = new AbortController();
			const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
			const started = Promise.withResolvers<AbortSignal | null | undefined>();
			fetchMock.mockImplementationOnce((_input, init) => {
				started.resolve(init?.signal);
				return new Promise((_resolve, reject) => {
					init?.signal?.addEventListener(
						'abort',
						() => reject(new DOMException('Timed out', 'TimeoutError')),
						{ once: true },
					);
				});
			});
			const auth = createOidcAccessTokenAuthenticator({
				...config,
				...(stage === 'jwks' ? { jwksUrl } : {}),
			});
			const token = await sign();
			const pending = auth.authenticate(request(token));
			expect(await started.promise).toBe(controller.signal);
			expect(timeout).toHaveBeenCalledWith(5000);
			controller.abort();
			expect(await pending).toBeNull();
			timeout.mockRestore();
			expect(await auth.authenticate(request(token))).not.toBeNull();
		},
	);

	it.each(['invalid-json', 'missing-uri', 'unsafe-uri', 'wrong-issuer', 'redirect'])(
		'retries after rejecting %s discovery metadata',
		async (failure) => {
			const responses: Record<string, Response> = {
				'invalid-json': new Response('{', { headers: { 'Content-Type': 'application/json' } }),
				'missing-uri': Response.json({ issuer }),
				'unsafe-uri': Response.json({ issuer, jwks_uri: 'http://issuer.example.com/keys' }),
				'wrong-issuer': Response.json({ issuer: 'https://other.example.com', jwks_uri: jwksUrl }),
				redirect: new Response(null, {
					status: 302,
					headers: { Location: 'https://attacker.example/keys' },
				}),
			};
			fetchMock.mockResolvedValueOnce(responses[failure]);
			const auth = createOidcAccessTokenAuthenticator(config);
			const token = await sign();
			expect(await auth.authenticate(request(token))).toBeNull();
			expect(fetchMock).toHaveBeenCalledOnce();
			expect(await auth.authenticate(request(token))).not.toBeNull();
			expect(fetchMock).toHaveBeenCalledTimes(3);
		},
	);

	it.each(['invalid-json', 'invalid-keys', 'http-error', 'redirect'])(
		'recovers from a %s JWKS response',
		async (failure) => {
			const responses: Record<string, Response> = {
				'invalid-json': new Response('{', { headers: { 'Content-Type': 'application/json' } }),
				'invalid-keys': Response.json({ keys: 'not-an-array' }),
				'http-error': new Response('unavailable', { status: 503 }),
				redirect: new Response(null, {
					status: 302,
					headers: { Location: 'http://attacker.example/keys' },
				}),
			};
			fetchMock.mockResolvedValueOnce(responses[failure]);
			const auth = createOidcAccessTokenAuthenticator({ ...config, jwksUrl });
			const token = await sign();
			expect(await auth.authenticate(request(token))).toBeNull();
			expect(await auth.authenticate(request(token))).not.toBeNull();
			expect(fetchMock).toHaveBeenCalledTimes(2);
		},
	);

	it('logs a JWKS outage once across cache hits and rearms after a refresh', async () => {
		vi.useFakeTimers();
		const auth = createOidcAccessTokenAuthenticator({ ...config, jwksUrl });
		const known = request(await sign());
		const rotated = request(await sign(claims(), nextKey, 'second'));
		expect(await auth.authenticate(known)).not.toBeNull();
		vi.setSystemTime(Date.now() + 31000);
		for (let attempt = 0; attempt < 2; attempt++) {
			fetchMock.mockRejectedValueOnce(new Error('JWKS unavailable'));
			expect(await auth.authenticate(rotated)).toBeNull();
			expect(await auth.authenticate(known)).not.toBeNull();
		}
		expect(outageLogs()).toHaveLength(1);
		// A successful refresh can still leave the requested key unknown.
		expect(await auth.authenticate(rotated)).toBeNull();
		vi.setSystemTime(Date.now() + 31000);
		fetchMock.mockRejectedValueOnce(new Error('JWKS unavailable'));
		expect(await auth.authenticate(rotated)).toBeNull();
		expect(outageLogs()).toHaveLength(2);
	});

	it('denies unknown keys during cooldown without refetching on every token', async () => {
		vi.useFakeTimers();
		const auth = createOidcAccessTokenAuthenticator(config);
		const known = await sign();
		const unknown = await sign(claims(), nextKey, 'unknown');
		expect(await auth.authenticate(request(known))).not.toBeNull();
		for (let index = 0; index < 3; index++)
			expect(await auth.authenticate(request(unknown))).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		vi.setSystemTime(Date.now() + 31000);
		fetchMock.mockRejectedValueOnce(new Error('JWKS unavailable'));
		expect(await auth.authenticate(request(unknown))).toBeNull();
		expect(await auth.authenticate(request(known))).not.toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it('does not log token contents, claims, or upstream exception details', async () => {
		const sensitive = 'private-sentinel';
		const token = await sign(claims({ email: `${sensitive}@example.com` }));
		fetchMock.mockRejectedValueOnce(new Error(`Failed ${sensitive}: ${token}`));
		expect(
			await createOidcAccessTokenAuthenticator(config).authenticate(request(token)),
		).toBeNull();
		const lines = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
		expect(lines.join(' ')).not.toContain(sensitive);
		expect(lines.join(' ')).not.toContain(token);
		expect(lines.map((line) => JSON.parse(line))).toMatchObject([
			{ event: 'oidc_access_token_keys_unavailable', level: 'error' },
			{ event: 'oidc_access_token_rejected', reason: 'verification_failed' },
		]);
	});

	it.each([
		{ issuer: 'not a URL' },
		{ issuer: 'https://issuer.example.com?query=1' },
		{ issuer: 'https://issuer.example.com#fragment' },
		{ audience: '   ' },
		{ jwksUrl: '' },
		{ jwksUrl: 'https://issuer.example.com/keys#fragment' },
		{ maxLifetimeSeconds: 0 },
		{ maxLifetimeSeconds: 3601 },
		{ maxLifetimeSeconds: Number.NaN },
		{ maxLifetimeSeconds: 300.5 },
	])('rejects invalid direct adapter configuration: %j', (override) => {
		expect(() => createOidcAccessTokenAuthenticator({ ...config, ...override })).toThrow();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

it.each([
	{ membership: { prefixes: ['team-'] }, expected: ['team-a', 'team-z'] },
	{ membership: { exact: ['*'] }, expected: ['private', 'team-a', 'team-z'] },
])(
	'verifies signed groups with $membership and rejects invalid tokens',
	async ({ membership, expected }) => {
		const auth = createOidcAccessTokenAuthenticator({
			...config,
			groups: { claim: '/groups', membership },
		});
		const payload = claims({ groups: ['team-z', 'team-a', 'private', 'team-a'] });
		expect(await auth.authenticate(request(await sign(payload)))).toMatchObject({
			groups: expected,
			entitlementsExpiresAt: new Date(payload.exp! * 1000).toISOString(),
		});
		for (const groups of [
			groupsExceedingCount('team-'),
			groupsExceedingBytes('team-'),
			['team-a', null],
		]) {
			expect(await auth.authenticate(request(await sign(claims({ groups }))))).toBeNull();
		}
	},
);

it.each([
	{ name: 'count', groups: groupsExceedingCount('team-') },
	{ name: 'bytes', groups: groupsExceedingBytes('team-') },
])('logs membership $name overflow as an error without group values', async ({ groups }) => {
	const auth = createOidcAccessTokenAuthenticator({
		...config,
		groups: { claim: '/groups', membership: { prefixes: ['team-'] } },
	});
	expect(await auth.authenticate(request(await sign(claims({ groups }))))).toBeNull();
	const events = logEvents();
	expect(events).toContainEqual(
		expect.objectContaining({
			level: 'error',
			event: 'oidc_membership_groups_exceeded',
			credential: 'external-access-token',
			retained: groups.length,
		}),
	);
	expect(events).toContainEqual(
		expect.objectContaining({
			event: 'oidc_access_token_rejected',
			reason: 'membership_groups_exceeded',
		}),
	);
	expect(JSON.stringify(events)).not.toContain('team-');
});
