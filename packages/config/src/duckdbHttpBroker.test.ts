import { readFile } from 'node:fs/promises';
import { s3Selection } from '@marimo-hub/core/s3-sql';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createIntegrationId, icebergRest, s3 } from '@marimo-hub/core';
import type { DuckDBHttpAccess } from '@marimo-hub/core';
import { createNodeDuckDBWasmRuntimeFactory } from '@marimo-hub/duckdb-wasm-runtime/node';
import type {
	IcebergHttpBrokerResponse,
	IcebergHttpBrokerTransport,
	IcebergHttpBrokerTransportRequest,
} from '@marimo-hub/duckdb-wasm-runtime/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDuckDBHttpSessionFactory,
	createGuardedBinaryTransport,
	createGuardedOAuthTokenExchange,
	signS3Request,
} from './duckdbHttpBroker';
import type { OAuthTokenExchange, OAuthTokenExchangeRequest } from './duckdbHttpBroker';
import {
	VENDED_ICEBERG_LOAD_TABLE_BASE64,
	VENDED_ICEBERG_OBJECTS_BASE64,
} from './duckdbHttpBroker.fixture';
import { rangedObjectResponse } from './rangedObject.testUtils';
import { createS3Query } from './s3Query.testUtils';

const NOW = Date.parse('2026-08-13T12:00:00Z');
const OAUTH_TRANSPORT_ERROR =
	'OAuth2 token endpoint was not reachable. Make sure that DNS, TLS, and the integration egress policy are correct.';
const OAUTH_SESSION_ERROR =
	'OAuth2 token request did not finish before the DuckDB session ended. Retry the query.';
const OAUTH_CANCELLED_ERROR =
	'OAuth2 token request stopped because the DuckDB request ended or reached its deadline. Retry the query.';
const OAUTH_RESPONSE_ERROR =
	'OAuth2 token endpoint returned an invalid response. Make sure that access_token is non-empty. If token_type is present, it must be bearer. The expiry must be between 1 and 86400 seconds.';
const ROUTE_OVERLAP_ERROR =
	'Catalog and S3 routes overlap. Change the catalog path, S3 endpoint, bucket, or guarded read prefix.';
const INVALID_S3_ENDPOINT_ERROR =
	'S3 endpoint is invalid. Use an HTTP or HTTPS origin without credentials, a path, query parameters, or a fragment.';
const INVALID_CATALOG_ENDPOINT_ERROR =
	'Catalog endpoint is invalid. Use an HTTP or HTTPS URL without embedded credentials or query parameters.';
const INVALID_S3_LOCATION_ERROR =
	'S3 read location is invalid. Use a valid bucket and a non-empty prefix without path traversal.';
const INVALID_VHOST_LOCATION_ERROR =
	'Virtual-hosted S3 requires a DNS bucket and endpoint. Use path-style addressing for IP endpoints or non-DNS buckets.';

const ACCESS = {
	kind: 'iceberg-rest',
	catalog: {
		url: 'https://catalog.example.test/iceberg',
		authorization: 'Bearer catalog-secret',
	},
	storage: {
		kind: 's3',
		endpoint: 'https://objects.example.test',
		region: 'us-east-1',
		urlStyle: 'path',
		credentials: {
			method: 'static',
			accessKeyId: 'AKIDEXAMPLE',
			secretAccessKey: 'secret-example',
			sessionToken: 'session-example',
		},
		locations: [{ bucket: 'warehouse', prefix: 'tables' }],
	},
} as const satisfies DuckDBHttpAccess;

const AMBIENT_ACCESS = {
	...ACCESS,
	storage: {
		...ACCESS.storage,
		endpoint: 'https://s3.us-east-1.amazonaws.com',
		credentials: { method: 'ambient' as const },
	},
};

const R2_ACCESS = {
	kind: 'iceberg-rest',
	catalog: {
		url: 'https://catalog.cloudflarestorage.com/account-id/warehouse',
		authorization: 'Bearer catalog-secret',
	},
	storage: {
		kind: 'r2-catalog',
		endpoint: 'https://account-id.r2.cloudflarestorage.com',
		bucket: 'warehouse',
	},
} as const satisfies DuckDBHttpAccess;

const VENDED_ACCESS = {
	kind: 'iceberg-rest',
	catalog: {
		url: 'https://catalog.example.test/iceberg',
		authorization: 'Bearer catalog-secret',
	},
	storage: {
		kind: 'vended-s3',
		endpoint: 'https://objects.example.test',
		region: 'us-east-1',
		urlStyle: 'path',
		allowedLocations: [{ bucket: 'warehouse', prefix: 'production' }],
	},
} as const satisfies DuckDBHttpAccess;

const S3_ACCESS = {
	kind: 's3-object-store',
	endpoint: 'https://objects.example.test',
	region: 'us-east-1',
	urlStyle: 'path',
	credentials: {
		method: 'static',
		accessKeyId: 'AKIDEXAMPLE',
		secretAccessKey: 'secret-example',
		sessionToken: 'session-example',
	},
	locations: [{ bucket: 'warehouse', prefix: 'analytics/events' }],
} as const satisfies DuckDBHttpAccess;

const OAUTH_ACCESS = {
	...ACCESS,
	catalog: {
		url: 'https://catalog.example.test/iceberg',
		oauth2: {
			tokenEndpoint: 'https://identity.example.test/oauth/token',
			clientId: 'client-id',
			clientSecret: 'client-secret',
			scope: 'PRINCIPAL_ROLE:ALL table.read',
			refreshMarginSeconds: 20,
		},
	},
} as const satisfies DuckDBHttpAccess;

describe('createDuckDBHttpSessionFactory', () => {
	it('opens bearer, OAuth2, and S3 object-query sessions', () => {
		const factory = createDuckDBHttpSessionFactory({
			transport: vi.fn(),
			now: () => NOW,
		});
		const sessionOptions = { expiresAtMs: NOW + 60_000 };

		const bearer = factory(ACCESS, sessionOptions);
		bearer.close();
		const oauth = factory(OAUTH_ACCESS, sessionOptions);
		const objectQuery = factory(S3_ACCESS, sessionOptions);
		oauth.close();
		objectQuery.close();
	});

	it('lazily exchanges, reuses, and refreshes a parent-owned OAuth token', async () => {
		let clock = NOW;
		let nextToken = 1;
		const increment = vi.fn();
		const exchange = vi.fn<OAuthTokenExchange>(async () => ({
			accessToken: `token-${nextToken++}`,
			expiresInSeconds: 100,
		}));
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array() };
		});
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			metrics: { increment, gauge: vi.fn() },
			now: () => clock,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 300_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
			headers: { authorization: 'Bearer marimohub-parent-broker' },
		};

		expect(exchange).not.toHaveBeenCalled();
		await session.fetch(request);
		await session.fetch(request);
		expect(exchange).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				tokenEndpoint: 'https://identity.example.test/oauth/token',
				clientId: 'client-id',
				clientSecret: 'client-secret',
				scope: 'PRINCIPAL_ROLE:ALL table.read',
			}),
			expect.any(AbortSignal),
		);
		expect(calls.slice(0, 2).map((call) => call.headers?.authorization)).toEqual([
			'Bearer token-1',
			'Bearer token-1',
		]);

		clock += 81_000;
		await session.fetch(request);
		expect(exchange).toHaveBeenCalledTimes(2);
		expect(calls[2].headers?.authorization).toBe('Bearer token-2');
		expect(JSON.stringify(calls)).not.toContain('client-id');
		expect(JSON.stringify(calls)).not.toContain('client-secret');
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_refresh', 1, {
			outcome: 'success',
		});
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_token', 1, {
			source: 'cache',
		});
	});

	it('single-flights concurrent OAuth refresh and falls back to an unexpired token', async () => {
		let clock = NOW;
		let refreshResolve!: (value: { accessToken: string; expiresInSeconds: number }) => void;
		const exchange = vi
			.fn<OAuthTokenExchange>()
			.mockResolvedValueOnce({ accessToken: 'token-1', expiresInSeconds: 100 })
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						refreshResolve = resolve;
					}),
			)
			.mockRejectedValueOnce(new Error('identity unavailable'));
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => clock,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 300_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
		};

		await session.fetch(request);
		clock += 81_000;
		const first = session.fetch(request);
		const second = session.fetch(request);
		await vi.waitFor(() => expect(exchange).toHaveBeenCalledTimes(2));
		refreshResolve({ accessToken: 'token-2', expiresInSeconds: 100 });
		await expect(Promise.all([first, second])).resolves.toHaveLength(2);
		expect(exchange).toHaveBeenCalledTimes(2);

		clock += 81_000;
		await expect(session.fetch(request)).resolves.toMatchObject({ status: 200 });
		expect(exchange).toHaveBeenCalledTimes(3);
		const lastCall = transport.mock.calls.at(-1)?.[0];
		expect(lastCall?.headers?.authorization).toBe('Bearer token-2');

		await expect(session.fetch(request)).resolves.toMatchObject({ status: 200 });
		expect(exchange).toHaveBeenCalledTimes(3);
		expect(transport.mock.calls.at(-1)?.[0].headers?.authorization).toBe('Bearer token-2');
	});

	it('keeps a shared OAuth refresh running when one catalog request is canceled', async () => {
		let resolveExchange!: (value: { accessToken: string; expiresInSeconds: number }) => void;
		let exchangeSignal: AbortSignal | undefined;
		const exchange = vi.fn<OAuthTokenExchange>(
			(_request, signal) =>
				new Promise((resolve, reject) => {
					resolveExchange = resolve;
					exchangeSignal = signal;
					signal?.addEventListener('abort', () => reject(new Error('exchange aborted')), {
						once: true,
					});
				}),
		);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => NOW,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 60_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
		};
		const firstController = new AbortController();
		const first = session.fetch(request, firstController.signal);
		await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce());
		const second = session.fetch(request);
		const firstResult = expect(first).rejects.toMatchObject({ name: 'AbortError' });

		firstController.abort();

		await firstResult;
		expect(exchangeSignal?.aborted).toBe(false);
		resolveExchange({ accessToken: 'shared-token', expiresInSeconds: 100 });
		await expect(second).resolves.toMatchObject({ status: 200 });
		expect(exchange).toHaveBeenCalledOnce();
		expect(transport).toHaveBeenCalledOnce();
		expect(transport.mock.calls[0]?.[0].headers?.authorization).toBe('Bearer shared-token');
	});

	it('retries after an initial OAuth outage without sending an unauthenticated catalog request', async () => {
		let clock = NOW;
		const exchange = vi
			.fn<OAuthTokenExchange>()
			.mockRejectedValueOnce(new Error('identity unavailable'))
			.mockResolvedValueOnce({ accessToken: 'recovered-token', expiresInSeconds: 100 });
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => clock,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 60_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
		};

		await expect(session.fetch(request)).rejects.toThrow(OAUTH_TRANSPORT_ERROR);
		expect(transport).not.toHaveBeenCalled();
		await expect(session.fetch(request)).rejects.toThrow(OAUTH_TRANSPORT_ERROR);
		expect(exchange).toHaveBeenCalledOnce();
		clock += 1_001;
		await expect(session.fetch(request)).resolves.toMatchObject({ status: 200 });
		expect(exchange).toHaveBeenCalledTimes(2);
		expect(transport).toHaveBeenCalledOnce();
		expect(transport.mock.calls[0]?.[0].headers?.authorization).toBe('Bearer recovered-token');
	});

	it('preserves a credential error during the OAuth refresh backoff', async () => {
		let tokenRequests = 0;
		const tokenServer = createServer((_request, response) => {
			tokenRequests += 1;
			response.writeHead(401, { 'content-type': 'application/json' });
			response.end('{"error":"invalid_client"}');
		});
		await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
		const address = tokenServer.address();
		if (address === null || typeof address === 'string') {
			throw new Error('Expected an OAuth test-server port.');
		}
		const expected =
			'OAuth2 token endpoint returned HTTP 401 for the credentials. Make sure that the client ID, client secret, and scope are correct.';
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		const session = createDuckDBHttpSessionFactory({
			transport,
			allowPrivate: true,
			now: () => NOW,
		})(
			{
				...OAUTH_ACCESS,
				allowInsecureTransport: true,
				catalog: {
					...OAUTH_ACCESS.catalog,
					oauth2: {
						...OAUTH_ACCESS.catalog.oauth2,
						tokenEndpoint: `http://127.0.0.1:${address.port}/oauth/token`,
					},
				},
			},
			{ expiresAtMs: NOW + 60_000 },
		);
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
		};

		try {
			await expect(session.fetch(request)).rejects.toThrow(expected);
			await expect(session.fetch(request)).rejects.toThrow(expected);
			expect(tokenRequests).toBe(1);
			expect(transport).not.toHaveBeenCalled();
		} finally {
			session.close();
			await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
		}
	});

	it('bounds OAuth exchange work to the broker session deadline', async () => {
		let exchangeSignal: AbortSignal | undefined;
		const exchange = vi.fn<OAuthTokenExchange>(
			(_request, signal) =>
				new Promise((_resolve, reject) => {
					exchangeSignal = signal;
					signal?.addEventListener('abort', () => reject(new Error('deadline reached')), {
						once: true,
					});
				}),
		);
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => NOW,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 20 });

		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/config',
				method: 'GET',
			}),
		).rejects.toThrow(OAUTH_SESSION_ERROR);
		expect(exchangeSignal?.aborted).toBe(true);
		expect(transport).not.toHaveBeenCalled();
	});

	it('discards a token returned after the broker session deadline', async () => {
		let clock = NOW;
		const exchange = vi.fn<OAuthTokenExchange>(async () => {
			clock += 1_000;
			return { accessToken: 'late-token', expiresInSeconds: 100 };
		});
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => clock,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 500 });

		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/config',
				method: 'GET',
			}),
		).rejects.toThrow(OAUTH_SESSION_ERROR);
		expect(exchange).toHaveBeenCalledOnce();
		expect(transport).not.toHaveBeenCalled();
	});

	it('does not fall back to an expired OAuth token after refresh fails', async () => {
		let clock = NOW;
		const exchange = vi
			.fn<OAuthTokenExchange>()
			.mockResolvedValueOnce({ accessToken: 'expired-token', expiresInSeconds: 100 })
			.mockRejectedValueOnce(new Error('identity unavailable'));
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => clock,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 300_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET' as const,
		};

		await session.fetch(request);
		clock += 101_000;
		await expect(session.fetch(request)).rejects.toThrow(OAUTH_TRANSPORT_ERROR);
		expect(transport).toHaveBeenCalledOnce();
	});

	it('aborts an in-flight OAuth exchange when the broker session closes', async () => {
		let exchangeSignal: AbortSignal | undefined;
		const exchange = vi.fn<OAuthTokenExchange>(
			(_request, signal) =>
				new Promise((_resolve, reject) => {
					exchangeSignal = signal;
					signal?.addEventListener('abort', () => reject(new Error('exchange aborted')), {
						once: true,
					});
				}),
		);
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => NOW,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 60_000 });
		const pending = session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET',
		});
		await vi.waitFor(() => expect(exchange).toHaveBeenCalledOnce());

		session.close();

		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		expect(exchangeSignal?.aborted).toBe(true);
		expect(transport).not.toHaveBeenCalled();
	});

	it('does not expose the OAuth token endpoint as a worker route', async () => {
		const exchange = vi.fn<OAuthTokenExchange>(async () => ({
			accessToken: 'catalog-token',
			expiresInSeconds: 100,
		}));
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			oauthTokenExchange: exchange,
			now: () => NOW,
		})(OAUTH_ACCESS, { expiresAtMs: NOW + 60_000 });

		await expect(
			session.fetch({
				url: OAUTH_ACCESS.catalog.oauth2.tokenEndpoint,
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(exchange).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
	});

	it.each([
		'https://client:secret@identity.example.test/oauth/token',
		'https://identity.example.test/oauth/token#fragment',
		'ftp://identity.example.test/oauth/token',
	])('rejects an unsafe OAuth token endpoint before opening the session', (tokenEndpoint) => {
		const create = createDuckDBHttpSessionFactory({
			transport: vi.fn(),
			oauthTokenExchange: vi.fn(),
		});

		expect(() =>
			create(
				{
					...OAUTH_ACCESS,
					catalog: {
						...OAUTH_ACCESS.catalog,
						oauth2: { ...OAUTH_ACCESS.catalog.oauth2, tokenEndpoint },
					},
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(
			'OAuth2 token endpoint is invalid. Use an HTTP or HTTPS URL without embedded credentials or a fragment.',
		);
	});

	it('rejects plaintext OAuth and catalog credentials without an explicit override', () => {
		const create = createDuckDBHttpSessionFactory({
			transport: vi.fn(),
			oauthTokenExchange: vi.fn(),
		});

		expect(() =>
			create(
				{
					...OAUTH_ACCESS,
					catalog: {
						...OAUTH_ACCESS.catalog,
						oauth2: {
							...OAUTH_ACCESS.catalog.oauth2,
							tokenEndpoint: 'http://identity.example.test/oauth/token',
						},
					},
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(
			'OAuth2 token endpoint uses HTTP. Use HTTPS, or enable allow_insecure_transport for local development.',
		);
		expect(() =>
			create(
				{
					...ACCESS,
					catalog: { ...ACCESS.catalog, url: 'http://catalog.example.test/iceberg' },
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(
			'Catalog credentials require HTTPS. Use HTTPS, or enable allow_insecure_transport for local development.',
		);
	});

	it('rejects plaintext static S3 credentials and permits explicit or anonymous HTTP', () => {
		const create = createDuckDBHttpSessionFactory({ transport: vi.fn(), now: () => NOW });
		const insecure = { ...S3_ACCESS, endpoint: 'http://objects.example.test' };

		expect(() => create(insecure, { expiresAtMs: NOW + 60_000 })).toThrow(
			'S3 credentials require HTTPS. Use HTTPS, or enable allow_insecure_transport for local development.',
		);
		const optedIn = create(
			{ ...insecure, allowInsecureTransport: true },
			{ expiresAtMs: NOW + 60_000 },
		);
		const anonymous = create(
			{ ...insecure, credentials: { method: 'anonymous' } },
			{ expiresAtMs: NOW + 60_000 },
		);

		optedIn.close();
		anonymous.close();
	});

	it('injects route-specific credentials and denies sibling paths', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array([1, 2, 3]) };
		});
		const expiresAtMs = NOW + 120_000;
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(ACCESS, {
			expiresAtMs,
		});

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'HEAD',
			headers: { authorization: 'Bearer marimohub-parent-broker' },
		});
		await session.fetch({
			url: 'https://objects.example.test/warehouse/tables/data/file.parquet',
			method: 'GET',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=marimohub-parent-broker',
				range: 'bytes=0-127',
				'x-amz-content-sha256': 'dummy-hash',
				'x-amz-date': '20260814T120000Z',
			},
		});

		expect(calls[0].headers).toEqual({ authorization: 'Bearer catalog-secret' });
		expect(calls[0].deadlineMs).toBe(expiresAtMs);
		expect(calls[1].headers).toMatchObject({
			range: 'bytes=0-127',
			'x-amz-content-sha256': expect.stringMatching(/^[a-f0-9]{64}$/),
			'x-amz-date': '20260813T120000Z',
			'x-amz-security-token': 'session-example',
			authorization: expect.stringMatching(
				/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260813\/us-east-1\/s3\/aws4_request, /,
			),
		});
		expect(JSON.stringify(calls)).not.toContain('secret-example');
		expect(JSON.stringify(calls[0])).not.toContain('AKIDEXAMPLE');
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/private/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });

		session.close();
		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/config',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'capability_unknown' });
	});

	it('resolves ambient credentials for each authorized read without exposing provider errors', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const credentials = vi
			.fn()
			.mockResolvedValueOnce({
				accessKeyId: 'FIRST',
				secretAccessKey: 'secret',
				sessionToken: 'token-one',
			})
			.mockResolvedValueOnce({
				accessKeyId: 'SECOND',
				secretAccessKey: 'secret',
				sessionToken: 'token-two',
			})
			.mockRejectedValueOnce(new Error('private-provider-secret'));
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials },
		})(AMBIENT_ACCESS, { expiresAtMs: NOW + 60_000 });
		const request = {
			url: 'https://s3.us-east-1.amazonaws.com/warehouse/tables/file.parquet',
			method: 'GET' as const,
		};
		await expect(
			session.fetch({
				...request,
				url: 'https://s3.us-east-1.amazonaws.com/warehouse/private/file.parquet',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(credentials).not.toHaveBeenCalled();
		await session.fetch(request);
		await session.fetch(request);
		expect(transport.mock.calls[0][0].headers).toMatchObject({
			authorization: expect.stringContaining('Credential=FIRST/'),
			'x-amz-security-token': 'token-one',
		});
		expect(transport.mock.calls[1][0].headers).toMatchObject({
			authorization: expect.stringContaining('Credential=SECOND/'),
			'x-amz-security-token': 'token-two',
		});
		await expect(session.fetch(request)).rejects.toThrow(
			'S3 credentials are unavailable or expired',
		);
		expect(transport).toHaveBeenCalledTimes(2);
		session.close();
	});

	it('denies ambient access without operator opt-in and to the control-plane bucket', () => {
		const credentials = vi.fn();
		expect(() =>
			createDuckDBHttpSessionFactory({ now: () => NOW })(AMBIENT_ACCESS, {
				expiresAtMs: NOW + 60_000,
			}),
		).toThrow('MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS');
		expect(() =>
			createDuckDBHttpSessionFactory({
				now: () => NOW,
				ambientS3: { credentials, blockedBucket: 'warehouse' },
			})(AMBIENT_ACCESS, { expiresAtMs: NOW + 60_000 }),
		).toThrow('Control-plane storage');
		expect(credentials).not.toHaveBeenCalled();
	});

	it('does not send a request when a session closes during ambient credential lookup', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		let resolveCredentials!: (value: { accessKeyId: string; secretAccessKey: string }) => void;
		const credentials = vi.fn(
			() =>
				new Promise<{ accessKeyId: string; secretAccessKey: string }>((resolve) => {
					resolveCredentials = resolve;
				}),
		);
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials },
		})(AMBIENT_ACCESS, { expiresAtMs: NOW + 60_000 });
		const result = session.fetch({
			url: 'https://s3.us-east-1.amazonaws.com/warehouse/tables/file.parquet',
			method: 'GET',
		});
		const rejected = expect(result).rejects.toThrow();
		await vi.waitFor(() => expect(credentials).toHaveBeenCalledOnce());
		session.close();
		await rejected;
		resolveCredentials({ accessKeyId: 'late', secretAccessKey: 'secret' });
		await Promise.resolve();
		expect(transport).not.toHaveBeenCalled();
	});

	it.each([
		['expired', { expiration: new Date(NOW - 1) }],
		['expires now', { expiration: new Date(NOW) }],
		['invalid expiration', { expiration: new Date(Number.NaN) }],
		['empty access key', { accessKeyId: '' }],
		['empty secret key', { secretAccessKey: '' }],
	])('rejects %s ambient credentials before sending an S3 request', async (_case, overrides) => {
		const transport = vi.fn<IcebergHttpBrokerTransport>();
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: {
				credentials: async () => ({
					accessKeyId: 'expired',
					secretAccessKey: 'secret',
					...overrides,
				}),
			},
		})(AMBIENT_ACCESS, { expiresAtMs: NOW + 60_000 });
		await expect(
			session.fetch({
				url: 'https://s3.us-east-1.amazonaws.com/warehouse/tables/file.parquet',
				method: 'GET',
			}),
		).rejects.toThrow('S3 credentials are unavailable or expired');
		expect(transport).not.toHaveBeenCalled();
		session.close();
	});

	it('signs standalone S3 routes without granting a catalog or sibling prefix', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			calls.push(request);
			return { status: 206, headers: {}, body: new Uint8Array([1]) };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(S3_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://objects.example.test/warehouse/analytics/events/2026/file.parquet',
			method: 'GET',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=marimohub-parent-broker',
				range: 'bytes=0-127',
				'x-amz-date': 'forged',
			},
		});

		expect(calls[0].headers).toMatchObject({
			range: 'bytes=0-127',
			authorization: expect.stringContaining('Credential=AKIDEXAMPLE/'),
			'x-amz-date': '20260813T120000Z',
			'x-amz-security-token': 'session-example',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/analytics/events-old/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/private/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/config',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(calls).toHaveLength(1);
	});

	it('removes worker signing headers from anonymous standalone S3 requests', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array() };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(
			{ ...S3_ACCESS, credentials: { method: 'anonymous' } },
			{ expiresAtMs: NOW + 60_000 },
		);

		await session.fetch({
			url: 'https://objects.example.test/warehouse/analytics/events/file.csv',
			method: 'GET',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=marimohub-parent-broker',
				range: 'bytes=0-127',
				'x-amz-content-sha256': 'dummy',
				'x-amz-date': 'dummy',
			},
		});

		expect(calls[0].headers).toEqual({ range: 'bytes=0-127' });
	});

	it.each([
		[
			'https://objects.example.test/warehouse/analytics/events%2Fprivate/file.parquet',
			'invalid_request',
		],
		[
			'https://objects.example.test/warehouse/analytics/events%5Cprivate/file.parquet',
			'invalid_request',
		],
		[
			'https://objects.example.test/warehouse/analytics/events/../private/file.parquet',
			'target_denied',
		],
		[
			'https://objects.example.test/warehouse?list-type=2&prefix=analytics%2Fevents',
			'target_denied',
		],
	] as const)(
		'denies an S3 path or listing request outside the normalized prefix: %s',
		async (url, code) => {
			const transport = vi.fn<IcebergHttpBrokerTransport>();
			const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(S3_ACCESS, {
				expiresAtMs: NOW + 60_000,
			});

			await expect(session.fetch({ url, method: 'GET' })).rejects.toMatchObject({
				code,
			});
			expect(transport).not.toHaveBeenCalled();
		},
	);

	it.each([
		['static', "nested/L'été 東京.csv", ','],
		['ambient', 'region=west/report.csv', ','],
		['static', 'region=west/report.tsv', '\t'],
		['anonymous', 'report.csv', ','],
	] as const)(
		'runs an S3 query through the packaged worker with %s broker credentials for %s',
		async (method, key, delimiter) => {
			const bytes = new TextEncoder().encode(
				'region,revenue\nnorth,12500.50\nsouth,9800.00\n'.replaceAll(',', delimiter),
			);

			const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) =>
				rangedObjectResponse(request, bytes, '"fixture-1"'),
			);
			const config = s3.configSchema.parse({
				endpoint_url: 'https://s3.us-east-1.amazonaws.com',
				region: 'us-east-1',
				path_style: true,
				auth:
					method === 'static'
						? { method, access_key_id: 'STATIC', secret_access_key: 'static-secret' }
						: { method },
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'analytics' }],
			});
			const credentials = vi.fn(async () => ({
				accessKeyId: 'AMBIENT',
				secretAccessKey: 'ambient-secret',
			}));
			const execute = await createS3Query(config, {
				transport,
				now: () => NOW,
				standaloneAmbientS3: { credentials },
			});
			const delimiterOption = delimiter === '\t' ? ", delim = '\\t'" : '';
			const sql = `SELECT * FROM read_csv_auto('s3://warehouse/analytics/${key.replaceAll("'", "''")}'${delimiterOption}, hive_partitioning = false) LIMIT 100;`;
			await expect(execute(sql)).resolves.toEqual({
				columns: ['region', 'revenue'],
				rows: [
					['north', 12500.5],
					['south', 9800],
				],
				truncated: false,
			});

			expect(transport).toHaveBeenCalled();
			expect(credentials).toHaveBeenCalledTimes(
				method === 'ambient' ? transport.mock.calls.length : 0,
			);
			for (const [call] of transport.mock.calls) {
				expect(decodeURIComponent(new URL(call.url).pathname)).toBe(`/warehouse/analytics/${key}`);
				if (method === 'anonymous') {
					expect(call.headers).not.toHaveProperty('authorization');
					expect(call.headers).not.toHaveProperty('x-amz-date');
					expect(call.headers).not.toHaveProperty('x-amz-content-sha256');
				} else {
					expect(call.headers?.authorization).toContain(`Credential=${method.toUpperCase()}/`);
				}
			}
			expect(JSON.stringify(transport.mock.calls)).not.toMatch(/(?:static|ambient)-secret/);
		},
		30_000,
	);

	function reader(...keys: string[]) {
		const selection = s3Selection('warehouse', keys);
		if ('error' in selection) throw new Error(selection.error);
		return selection.file.reader;
	}

	function fixtureQuery(transport: IcebergHttpBrokerTransport) {
		const config = s3.configSchema.parse({
			endpoint_url: 'https://objects.example.test',
			path_style: true,
			auth: { method: 'anonymous' },
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'data' }],
		});
		return createS3Query(config, { transport, now: () => NOW });
	}

	it('inspects and combines exact Parquet paths with the packaged worker', async () => {
		const bytes = new Uint8Array(
			await readFile(new URL('./fixtures/ducklake-orders.parquet', import.meta.url)),
		);
		const execute = await fixtureQuery(async (request) =>
			rangedObjectResponse(request, bytes, '"fixture"'),
		);
		const schema = await execute(`DESCRIBE SELECT * FROM ${reader('data/a.parquet')}`);
		expect(schema.rows.map((row) => row[0])).toEqual(['id', 'customer', 'total']);
		await expect(
			execute(
				`SELECT customer FROM ${reader('data/a.parquet', 'data/b.parquet')} ORDER BY customer`,
			),
		).resolves.toMatchObject({
			rows: [['Ada'], ['Ada'], ['Lin'], ['Lin']],
		});
	}, 30_000);

	it('describes and combines exact S3 files without partition or filename collisions', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			const text = request.url.endsWith('/a.csv')
				? 'region,filename,amount\nnorth,first,8\n'
				: 'region,filename,cost\nsouth,second,4\n';
			return rangedObjectResponse(request, new TextEncoder().encode(text), '"fixture"');
		});
		const execute = await fixtureQuery(transport);
		const first = 'data/region=west/a.csv';
		const second = 'data/region=east/b.csv';
		const schema = await execute(`DESCRIBE SELECT * FROM ${reader(first)}`);
		expect(schema.columns.slice(0, 2)).toEqual(['column_name', 'column_type']);
		expect(schema.rows.map((row) => row.slice(0, 2))).toEqual([
			['region', 'VARCHAR'],
			['filename', 'VARCHAR'],
			['amount', 'BIGINT'],
		]);
		expect(transport.mock.calls.every(([r]) => r.url.endsWith('/a.csv'))).toBe(true);
		await expect(
			execute(`SELECT * FROM ${reader(first, second)} ORDER BY region`),
		).resolves.toMatchObject({
			columns: ['region', 'filename', 'amount', 'cost'],
			rows: [
				['north', 'first', '8', null],
				['south', 'second', null, '4'],
			],
		});
		await expect(execute(`SELECT * FROM ${reader(first, 'private/b.csv')}`)).rejects.toThrow(
			/broker_read_locations/,
		);
		expect(transport.mock.calls.every(([r]) => !r.url.includes('private'))).toBe(true);
	}, 30000);

	it('rejects denied inspection and fails the whole list when the second object disappears', async () => {
		const bytes = new TextEncoder().encode('name,value\nAda,1\n');
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			if (request.url.endsWith('/missing.csv'))
				return { status: 404, headers: {}, body: new Uint8Array() };
			return rangedObjectResponse(request, bytes, '"fixture"');
		});
		const execute = await fixtureQuery(transport);
		await expect(execute(`DESCRIBE SELECT * FROM ${reader('data-old/a.csv')}`)).rejects.toThrow(
			/broker_read_locations/,
		);
		expect(transport).not.toHaveBeenCalled();
		await expect(
			execute(`SELECT * FROM ${reader('data/a.csv', 'data/missing.csv')}`),
		).rejects.toThrow(/HTTP 404/);
		expect(transport.mock.calls.some(([r]) => r.url.endsWith('/a.csv'))).toBe(true);
	}, 30_000);

	it.each([
		['public-data/releases-old/data.csv', 'denied', 'broker_read_locations'],
		['other-data/releases/data.csv', 'denied', 'broker_read_locations'],
		['public-data/releases/forbidden.csv', 403, 'S3 could not serve this file (HTTP 403)'],
		['public-data/releases/missing.csv', 404, 'S3 could not serve this file (HTTP 404)'],
		['public-data/releases/throttled.csv', 429, 'S3 returned HTTP 429'],
		['public-data/releases/unavailable.csv', 503, 'S3 returned HTTP 503'],
		['public-data/releases/offline.csv', 'offline', 'could not reach S3'],
	] as const)(
		'checks anonymous S3 worker reads for %s',
		async (path, outcome, message) => {
			const bytes = new TextEncoder().encode('value\n42\n');
			const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
				if (outcome === 'offline') throw new Error('private transport detail');
				if (typeof outcome === 'number')
					return { status: outcome, headers: {}, body: new Uint8Array() };
				return rangedObjectResponse(request, bytes, '"anonymous-fixture"');
			});
			const config = s3.configSchema.parse({
				endpoint_url: 'https://objects.example.test',
				path_style: true,
				auth: { method: 'anonymous' },
				broker_read_locations: [{ bucket: 'public-data', prefix: 'releases' }],
			});
			const execute = await createS3Query(config, { transport, now: () => NOW });
			const userError = outcome === 'denied' || outcome === 403 || outcome === 404;
			await expect(
				execute(`SELECT value FROM read_csv_auto('s3://${path}')`),
			).rejects.toMatchObject({
				name: userError ? 'DataQueryUserError' : 'Error',
				message: expect.stringContaining(message),
			});
			if (outcome === 'denied') expect(transport).not.toHaveBeenCalled();
			else expect(transport).toHaveBeenCalled();
		},
		30_000,
	);

	it('authorizes virtual-hosted buckets without broadening their prefix routes', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn(async (request: IcebergHttpBrokerTransportRequest) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array([1]) };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(
			{
				...ACCESS,
				storage: {
					...ACCESS.storage,
					urlStyle: 'vhost',
					locations: [...ACCESS.storage.locations, { bucket: '999.999.999.999', prefix: 'tables' }],
				},
			},
			{ expiresAtMs: NOW + 60_000 },
		);

		await session.fetch({
			url: 'https://warehouse.objects.example.test/tables/data/file.parquet',
			method: 'GET',
		});
		await session.fetch({
			url: 'https://999.999.999.999.objects.example.test/tables/data/file.parquet',
			method: 'GET',
		});

		expect(calls).toHaveLength(2);
		expect(calls[0].headers).toMatchObject({
			authorization: expect.stringContaining('Credential=AKIDEXAMPLE/'),
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/tables/data/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://other.objects.example.test/tables/data/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://warehouse.objects.example.test/private/file.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
	});

	it('confines catalog-vended R2 signatures to the catalog bucket', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn(async (request: IcebergHttpBrokerTransportRequest) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array([1]) };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(R2_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://catalog.cloudflarestorage.com/account-id/warehouse/v1/config',
			method: 'GET',
			headers: { authorization: 'Bearer marimohub-parent-broker' },
		});
		await session.fetch({
			url: 'https://account-id.r2.cloudflarestorage.com/warehouse/data/file.parquet',
			method: 'GET',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=vended',
				'x-amz-content-sha256': 'payload-hash',
				'x-amz-date': '20260814T120000Z',
				'x-amz-security-token': 'session-token',
			},
		});
		await session.fetch({
			url: 'https://warehouse.account-id.r2.cloudflarestorage.com/data/file.parquet',
			method: 'HEAD',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=vended-vhost',
				'x-amz-date': '20260814T120001Z',
			},
		});

		expect(calls[0].headers).toEqual({
			authorization: 'Bearer catalog-secret',
			'x-iceberg-access-delegation': 'vended-credentials',
		});
		expect(calls[1].headers).toEqual({
			authorization: 'AWS4-HMAC-SHA256 Credential=vended',
			'x-amz-content-sha256': 'payload-hash',
			'x-amz-date': '20260814T120000Z',
			'x-amz-security-token': 'session-token',
		});
		expect(calls[2]).toMatchObject({
			url: 'https://warehouse.account-id.r2.cloudflarestorage.com/data/file.parquet',
			method: 'HEAD',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=vended-vhost',
				'x-amz-date': '20260814T120001Z',
			},
		});
		await expect(
			session.fetch({
				url: 'https://account-id.r2.cloudflarestorage.com/private/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://private.account-id.r2.cloudflarestorage.com/data.parquet',
				method: 'GET',
				headers: { authorization: 'AWS4-HMAC-SHA256 Credential=vended' },
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://catalog.cloudflarestorage.com/account-id/warehouse/v1/config',
				method: 'GET',
				headers: { 'x-amz-date': '20260814T120000Z' },
			}),
		).rejects.toMatchObject({ code: 'header_denied' });
		expect(calls).toHaveLength(3);
	});

	it('installs bounded path-style and virtual-hosted routes before returning LoadTable', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const increment = vi.fn();
		const transport = vi.fn<IcebergHttpBrokerTransport>(
			async (request): Promise<IcebergHttpBrokerResponse> => {
				calls.push(request);
				if (new URL(request.url).pathname.includes('/namespaces/')) {
					return {
						status: 200,
						headers: {
							'content-type': 'application/json; charset=utf-8',
						},
						body: new TextEncoder().encode(
							JSON.stringify({
								metadata: {},
								'storage-credentials': [
									{
										prefix: 's3://warehouse/production/table',
										config: {
											's3.access-key-id': 'vended-access-key',
											's3.secret-access-key': 'vended-secret-key',
											's3.session-token': 'vended-session-token',
										},
									},
								],
							}),
						),
					};
				}
				return {
					status: 200,
					headers: {},
					body: new Uint8Array([1]),
				};
			},
		);
		const session = createDuckDBHttpSessionFactory({
			transport,
			metrics: { increment, gauge: vi.fn() },
			now: () => NOW,
		})(VENDED_ACCESS, { expiresAtMs: NOW + 60_000 });

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
			method: 'GET',
			headers: { authorization: 'Bearer marimohub-parent-broker' },
		});
		const signingHeaders = {
			authorization:
				'AWS4-HMAC-SHA256 Credential=vended-access-key/20260814/us-east-1/s3/aws4_request',
			'x-amz-content-sha256': 'payload-hash',
			'x-amz-date': '20260814T120000Z',
			'x-amz-security-token': 'vended-session-token',
		};
		await session.fetch({
			url: 'https://objects.example.test/warehouse/production/table/metadata.json',
			method: 'GET',
			headers: signingHeaders,
		});
		await session.fetch({
			url: 'https://warehouse.objects.example.test/production/table/data.parquet',
			method: 'HEAD',
			headers: signingHeaders,
		});

		expect(calls[0].headers).toEqual({
			authorization: 'Bearer catalog-secret',
			'x-iceberg-access-delegation': 'vended-credentials',
		});
		expect(calls[1].headers).toEqual(signingHeaders);
		expect(calls[2].headers).toEqual(signingHeaders);
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.dynamic_route', 1, {
			outcome: 'installed',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/sibling/data.parquet',
				method: 'GET',
				headers: signingHeaders,
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://objects.example.test/sibling/production/table/data.parquet',
				method: 'GET',
				headers: signingHeaders,
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
	});

	it.each([
		['a sibling prefix', 's3://warehouse/staging/table'],
		['a sibling bucket', 's3://sensitive-bucket/production/table'],
	])('rejects a credential prefix outside the configured bound: %s', async (_case, prefix) => {
		const increment = vi.fn();
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: new TextEncoder().encode(
				JSON.stringify({
					metadata: {},
					'storage-credentials': [{ prefix, config: { 's3.access-key-id': 'secret' } }],
				}),
			),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			metrics: { increment, gauge: vi.fn() },
			now: () => NOW,
		})(VENDED_ACCESS, { expiresAtMs: NOW + 60_000 });

		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.dynamic_route', 1, {
			outcome: 'outside_bound',
		});
	});

	it.each([
		['malformed JSON', 'application/json', new TextEncoder().encode('{')],
		[
			'a non-JSON body',
			'text/plain',
			new TextEncoder().encode(
				JSON.stringify({
					'storage-credentials': [{ prefix: 's3://warehouse/production/table', config: {} }],
				}),
			),
		],
		[
			'an oversized credential list',
			'application/json',
			new TextEncoder().encode(
				JSON.stringify({
					'storage-credentials': Array.from({ length: 33 }, () => ({
						prefix: 's3://warehouse/production/table',
						config: {},
					})),
				}),
			),
		],
	])('does not install a route from %s', async (_case, contentType, body) => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: { 'content-type': contentType },
			body,
		}));
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(VENDED_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
			method: 'GET',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/table/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(transport).toHaveBeenCalledOnce();
	});

	it.each([
		's3://warehouse/production%2Fprivate',
		's3://warehouse/production\\private',
		's3://warehouse/production/../private',
		's3://warehouse/production/%2e%2e/private',
		's3://Warehouse/production/table',
		's3://user@warehouse/production/table',
		's3://warehouse/production/table?endpoint=evil',
	])('does not install a route from malformed S3 prefix %s', async (prefix) => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: new TextEncoder().encode(
				JSON.stringify({
					metadata: {},
					'storage-credentials': [{ prefix, config: {} }],
				}),
			),
		}));
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(VENDED_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
			method: 'GET',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/table/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
	});

	it('permits a bucket-root credential only inside a bucket-root administrator bound', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => ({
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: new TextEncoder().encode(
				JSON.stringify(
					new URL(request.url).pathname.includes('/namespaces/')
						? {
								metadata: {},
								'storage-credentials': [{ prefix: 's3://warehouse/', config: {} }],
							}
						: {},
				),
			),
		}));
		const rootAccess = {
			...VENDED_ACCESS,
			storage: {
				...VENDED_ACCESS.storage,
				allowedLocations: [{ bucket: 'warehouse', prefix: '' }],
			},
		} as const satisfies DuckDBHttpAccess;
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(rootAccess, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
			method: 'GET',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/any/path/data.parquet',
				method: 'GET',
			}),
		).resolves.toMatchObject({ status: 200 });
	});

	it('rejects a dynamic storage route that overlaps the catalog route', async () => {
		const increment = vi.fn();
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: new TextEncoder().encode(
				JSON.stringify({
					metadata: {},
					'storage-credentials': [{ prefix: 's3://iceberg/production', config: {} }],
				}),
			),
		}));
		const overlapping = {
			...VENDED_ACCESS,
			storage: {
				...VENDED_ACCESS.storage,
				endpoint: 'https://catalog.example.test',
				allowedLocations: [{ bucket: 'iceberg', prefix: 'production' }],
			},
		} as const satisfies DuckDBHttpAccess;
		const session = createDuckDBHttpSessionFactory({
			transport,
			metrics: { increment, gauge: vi.fn() },
			now: () => NOW,
		})(overlapping, { expiresAtMs: NOW + 60_000 });

		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'invalid_capability' });
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.dynamic_route', 1, {
			outcome: 'route_conflict',
		});
	});

	it('treats repeated credentials endpoint routes as idempotent duplicates', async () => {
		const increment = vi.fn();
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 200,
			headers: { 'content-type': 'application/json' },
			body: new TextEncoder().encode(
				JSON.stringify({
					'storage-credentials': [{ prefix: 's3://warehouse/production/table', config: {} }],
				}),
			),
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			metrics: { increment, gauge: vi.fn() },
			now: () => NOW,
		})(VENDED_ACCESS, { expiresAtMs: NOW + 60_000 });
		const request = {
			url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events/credentials',
			method: 'GET' as const,
		};

		await session.fetch(request);
		await session.fetch(request);

		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.dynamic_route', 1, {
			outcome: 'duplicate',
		});
	});

	it('rejects non-S3 credentials and does not inspect the config response', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			const path = new URL(request.url).pathname;
			return {
				status: 200,
				headers: { 'content-type': 'application/json' },
				body: new TextEncoder().encode(
					JSON.stringify(
						path.endsWith('/v1/config')
							? {
									'storage-credentials': [
										{ prefix: 's3://warehouse/production/table', config: {} },
									],
								}
							: {
									metadata: {},
									'storage-credentials': [
										{ prefix: 'gs://warehouse/production/table', config: {} },
									],
								},
					),
				),
			};
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(VENDED_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await session.fetch({
			url: 'https://catalog.example.test/iceberg/v1/config',
			method: 'GET',
		});
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/table/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
	});

	it('installs independent routes from concurrent credential responses and removes them on close', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
			const url = new URL(request.url);
			const table = url.pathname.endsWith('/events') ? 'events' : 'users';
			return {
				status: 200,
				headers: { 'content-type': 'application/json' },
				body: new TextEncoder().encode(
					JSON.stringify({
						metadata: {},
						'storage-credentials': [{ prefix: `s3://warehouse/production/${table}`, config: {} }],
					}),
				),
			};
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(VENDED_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await Promise.all(
			['events', 'users'].map((table) =>
				session.fetch({
					url: `https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/${table}`,
					method: 'GET',
				}),
			),
		);
		await session.fetch({
			url: 'https://objects.example.test/warehouse/production/events/data.parquet',
			method: 'GET',
		});
		await session.fetch({
			url: 'https://objects.example.test/warehouse/production/users/data.parquet',
			method: 'GET',
		});
		session.close();
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/events/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'capability_unknown' });
	});

	it('does not install a route from a catalog redirect to another origin', async () => {
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			status: 302,
			headers: {
				location: 'https://other-catalog.example.test/v1/namespaces/demo/tables/events',
				'content-type': 'application/json',
			},
			body: new TextEncoder().encode(
				JSON.stringify({
					'storage-credentials': [{ prefix: 's3://warehouse/production/table', config: {} }],
				}),
			),
		}));
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(VENDED_ACCESS, {
			expiresAtMs: NOW + 60_000,
		});

		await expect(
			session.fetch({
				url: 'https://catalog.example.test/iceberg/v1/production/namespaces/demo/tables/events',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(
			session.fetch({
				url: 'https://objects.example.test/warehouse/production/table/data.parquet',
				method: 'GET',
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
		expect(transport).toHaveBeenCalledOnce();
	});

	it('injects delegation into an actual DuckDB-Wasm catalog request', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(
			async (request): Promise<IcebergHttpBrokerResponse> => {
				calls.push(request);
				const url = new URL(request.url);
				if (url.pathname.endsWith('/v1/config')) {
					return {
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: new TextEncoder().encode(JSON.stringify({ defaults: {}, overrides: {} })),
					};
				}
				return {
					status: 404,
					headers: {},
					body: new Uint8Array(),
				};
			},
		);
		const runtime = await createNodeDuckDBWasmRuntimeFactory(
			'worker',
			createDuckDBHttpSessionFactory({ transport }),
		)();

		try {
			await runtime.initialize({ memoryLimitMb: 128 });
			await expect(
				runtime.execute({
					setup: [
						{ text: 'LOAD iceberg' },
						{ text: 'LOAD httpfs' },
						{
							text:
								`ATTACH 'account-id_warehouse' AS "r2_e2e" (` +
								'TYPE iceberg, ENDPOINT ?, TOKEN ?, ACCESS_DELEGATION_MODE ?, READ_ONLY)',
							params: [R2_ACCESS.catalog.url, 'marimohub-parent-broker', 'vended_credentials'],
						},
					],
					query: { text: 'SELECT 1 AS value' },
					cleanup: [{ text: 'DETACH "r2_e2e"' }],
					requires: ['iceberg-http'],
					httpAccess: R2_ACCESS,
				}),
			).resolves.toEqual({ columns: ['value'], rows: [[1]] });
		} finally {
			await runtime.close();
		}

		const configRequest = calls.find((request) =>
			new URL(request.url).pathname.endsWith('/v1/config'),
		);
		expect(configRequest?.headers).toMatchObject({
			authorization: 'Bearer catalog-secret',
			'x-iceberg-access-delegation': 'vended-credentials',
		});
	}, 30_000);

	it('uses LoadTable credentials for packaged Iceberg storage requests', async () => {
		const loadTable = JSON.parse(
			Buffer.from(VENDED_ICEBERG_LOAD_TABLE_BASE64, 'base64').toString('utf8'),
		) as Record<string, unknown>;
		const vendedConfig = {
			's3.access-key-id': 'VendedAccessKey',
			's3.secret-access-key': 'fixture-secret-not-for-assertion',
			's3.session-token': 'vended-session-token',
			's3.region': 'us-east-1',
			's3.endpoint': 'https://objects.example.test',
			's3.path-style-access': 'true',
		};
		loadTable['storage-credentials'] = [
			{ prefix: 's3://warehouse/demo/events/metadata', config: vendedConfig },
			{ prefix: 's3://warehouse/demo/events/data', config: vendedConfig },
		];
		const objects = Object.fromEntries(
			Object.entries(VENDED_ICEBERG_OBJECTS_BASE64).map(([path, base64]) => [
				path,
				new Uint8Array(Buffer.from(base64, 'base64')),
			]),
		);
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn<IcebergHttpBrokerTransport>(
			async (request): Promise<IcebergHttpBrokerResponse> => {
				calls.push(request);
				const url = new URL(request.url);
				if (url.pathname.endsWith('/v1/config')) {
					return {
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: new TextEncoder().encode(JSON.stringify({ defaults: {}, overrides: {} })),
					};
				}
				if (url.pathname.endsWith('/namespaces/demo')) {
					return {
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: new TextEncoder().encode(JSON.stringify({ properties: {} })),
					};
				}
				if (url.pathname.endsWith('/namespaces/demo/tables/events')) {
					return {
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: new TextEncoder().encode(JSON.stringify(loadTable)),
					};
				}
				const body = objects[url.pathname];
				if (body) {
					return {
						status: 200,
						headers: {
							'accept-ranges': 'bytes',
							'content-length': String(body.byteLength),
							'content-type': 'application/octet-stream',
						},
						body: request.method === 'HEAD' ? new Uint8Array() : body,
					};
				}
				return { status: 404, headers: {}, body: new Uint8Array() };
			},
		);
		const access = {
			...VENDED_ACCESS,
			storage: {
				...VENDED_ACCESS.storage,
				allowedLocations: [{ bucket: 'warehouse', prefix: 'demo/events' }],
			},
		} as const satisfies DuckDBHttpAccess;
		const runtime = await createNodeDuckDBWasmRuntimeFactory(
			'worker',
			createDuckDBHttpSessionFactory({ transport }),
		)();

		try {
			await runtime.initialize({ memoryLimitMb: 128 });
			const result = await runtime.execute({
				setup: [
					{ text: 'LOAD iceberg' },
					{ text: 'LOAD httpfs' },
					{
						text:
							"CREATE TEMPORARY SECRET vended_e2e_s3 (TYPE S3, KEY_ID 'marimohub-parent-broker', " +
							"SECRET 'marimohub-parent-broker', REGION ?, ENDPOINT ?, URL_STYLE 'path', USE_SSL true)",
						params: ['us-east-1', 'objects.example.test'],
					},
					{
						text:
							`ATTACH 'warehouse' AS "vended_e2e" (` +
							'TYPE iceberg, ENDPOINT ?, TOKEN ?, ACCESS_DELEGATION_MODE ?, READ_ONLY)',
						params: [VENDED_ACCESS.catalog.url, 'marimohub-parent-broker', 'vended_credentials'],
					},
				],
				query: { text: 'SELECT id, name FROM vended_e2e.demo.events ORDER BY id' },
				cleanup: [{ text: 'DROP SECRET vended_e2e_s3' }, { text: 'DETACH "vended_e2e"' }],
				requires: ['iceberg-http', 'vended-s3-routes'],
				httpAccess: access,
			});
			expect(result).toEqual({
				columns: ['id', 'name'],
				rows: [
					['1', 'signup'],
					['2', 'page_view'],
					['3', 'purchase'],
				],
			});
		} finally {
			await runtime.close();
		}

		const storageCalls = calls.filter((request) =>
			new URL(request.url).hostname.endsWith('objects.example.test'),
		);
		expect(storageCalls.length).toBeGreaterThan(0);
		expect(storageCalls).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					url: expect.stringMatching(/\/metadata\/.*\.avro$/),
					headers: expect.objectContaining({
						authorization: expect.stringContaining('Credential=VendedAccessKey/'),
						'x-amz-security-token': 'vended-session-token',
					}),
				}),
				expect.objectContaining({
					url: expect.stringMatching(/\/data\/.*\.parquet$/),
					headers: expect.objectContaining({
						authorization: expect.stringContaining('Credential=VendedAccessKey/'),
						'x-amz-security-token': 'vended-session-token',
					}),
				}),
			]),
		);
		expect(JSON.stringify(calls)).not.toContain('fixture-secret-not-for-assertion');
	}, 30_000);

	it.each(['oauth_warehouse', "lake'house & archive", undefined])(
		'uses the configured warehouse %s and parent-exchanged token in DuckDB-Wasm',
		async (warehouse) => {
			const calls: IcebergHttpBrokerTransportRequest[] = [];
			const exchange = vi.fn<OAuthTokenExchange>(async () => ({
				accessToken: 'short-lived-token',
				expiresInSeconds: 300,
			}));
			const transport = vi.fn<IcebergHttpBrokerTransport>(
				async (request): Promise<IcebergHttpBrokerResponse> => {
					calls.push(request);
					const url = new URL(request.url);
					if (url.pathname.endsWith('/v1/config')) {
						return {
							status: 200,
							headers: { 'content-type': 'application/json' },
							body: new TextEncoder().encode(JSON.stringify({ defaults: {}, overrides: {} })),
						};
					}
					return {
						status: 404,
						headers: {},
						body: new Uint8Array(),
					};
				},
			);
			const runtime = await createNodeDuckDBWasmRuntimeFactory(
				'worker',
				createDuckDBHttpSessionFactory({ transport, oauthTokenExchange: exchange }),
			)();

			const config = icebergRest.configSchema.parse({
				uri: OAUTH_ACCESS.catalog.url,
				warehouse,
				auth: {
					method: 'oauth2_client_credentials',
					token_endpoint: OAUTH_ACCESS.catalog.oauth2.tokenEndpoint,
					client_id: OAUTH_ACCESS.catalog.oauth2.clientId,
					client_secret: OAUTH_ACCESS.catalog.oauth2.clientSecret,
					scope: OAUTH_ACCESS.catalog.oauth2.scope,
				},
				storage: {
					scheme: 's3',
					endpoint: ACCESS.storage.endpoint,
					region: ACCESS.storage.region,
					credentials: {
						method: 'static',
						access_key_id: ACCESS.storage.credentials.accessKeyId,
						secret_access_key: ACCESS.storage.credentials.secretAccessKey,
					},
					broker_read_locations: ACCESS.storage.locations,
				},
				access_delegation: 'none',
			});
			const plan = icebergRest.query!.plan({
				config,
				integration: {
					id: createIntegrationId(),
					name: 'oauth_e2e',
					kind: 'iceberg_rest',
					version: 1,
				},
			});
			if (plan.engine === 'postgres') throw new Error('Expected a DuckDB plan');

			try {
				await runtime.initialize({ memoryLimitMb: 128 });
				await expect(
					runtime.execute({
						...plan,
						query: { text: 'SELECT 1 AS value' },
						requires: ['iceberg-http'],
					}),
				).resolves.toEqual({ columns: ['value'], rows: [[1]] });
			} finally {
				await runtime.close();
			}

			expect(exchange).toHaveBeenCalledOnce();
			const configRequest = calls.find((request) =>
				new URL(request.url).pathname.endsWith('/v1/config'),
			);
			expect(configRequest?.headers?.authorization).toBe('Bearer short-lived-token');
			expect(new URL(configRequest!.url).searchParams.get('warehouse')).toBe(
				warehouse ?? 'oauth_e2e',
			);
			expect(JSON.stringify(calls)).not.toContain('client-secret');
		},
		30_000,
	);

	it('keeps non-DNS R2 bucket names on the path-style route', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn(async (request: IcebergHttpBrokerTransportRequest) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array([1]) };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(
			{
				...R2_ACCESS,
				storage: { ...R2_ACCESS.storage, bucket: 'warehouse_name' },
			},
			{ expiresAtMs: NOW + 60_000 },
		);

		await session.fetch({
			url: 'https://account-id.r2.cloudflarestorage.com/warehouse_name/data.parquet',
			method: 'GET',
			headers: { authorization: 'AWS4-HMAC-SHA256 Credential=vended' },
		});

		expect(calls).toHaveLength(1);
		await expect(
			session.fetch({
				url: 'https://warehouse_name.account-id.r2.cloudflarestorage.com/data.parquet',
				method: 'GET',
				headers: { authorization: 'AWS4-HMAC-SHA256 Credential=vended' },
			}),
		).rejects.toMatchObject({ code: 'target_denied' });
	});

	it('routes iceberg bucket objects through storage when the catalog uses a separate host', async () => {
		const calls: IcebergHttpBrokerTransportRequest[] = [];
		const transport = vi.fn(async (request: IcebergHttpBrokerTransportRequest) => {
			calls.push(request);
			return { status: 200, headers: {}, body: new Uint8Array([1]) };
		});
		const session = createDuckDBHttpSessionFactory({ transport, now: () => NOW })(
			{
				...R2_ACCESS,
				catalog: {
					...R2_ACCESS.catalog,
					url: 'https://catalog.cloudflarestorage.com/account-id/iceberg',
				},
				storage: { ...R2_ACCESS.storage, bucket: 'iceberg' },
			},
			{ expiresAtMs: NOW + 60_000 },
		);

		await session.fetch({
			url: 'https://account-id.r2.cloudflarestorage.com/iceberg/iceberg/data.parquet',
			method: 'GET',
			headers: {
				authorization: 'AWS4-HMAC-SHA256 Credential=vended',
				'x-amz-date': '20260814T120000Z',
			},
		});

		expect(calls[0].headers).toEqual({
			authorization: 'AWS4-HMAC-SHA256 Credential=vended',
			'x-amz-date': '20260814T120000Z',
		});
	});

	it('rejects overlapping account-scoped R2 catalog and storage routes', () => {
		const create = createDuckDBHttpSessionFactory({
			transport: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
		});

		expect(() =>
			create(
				{
					...R2_ACCESS,
					catalog: {
						...R2_ACCESS.catalog,
						url: 'https://account-id.r2.cloudflarestorage.com/iceberg/iceberg',
					},
					storage: { ...R2_ACCESS.storage, bucket: 'iceberg' },
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(ROUTE_OVERLAP_ERROR);
	});

	it.each([
		{
			name: 'storage route shadows the catalog',
			catalogUrl: 'https://shared.example.test/bucket',
			endpoint: 'https://shared.example.test',
			urlStyle: 'path' as const,
			bucket: 'bucket',
			prefix: 'v1',
		},
		{
			name: 'catalog route shadows path-style storage',
			catalogUrl: 'https://shared.example.test/bucket/data/catalog',
			endpoint: 'https://shared.example.test',
			urlStyle: 'path' as const,
			bucket: 'bucket',
			prefix: 'data',
		},
		{
			name: 'catalog route shadows virtual-hosted storage',
			catalogUrl: 'https://warehouse.objects.example.test/data/catalog',
			endpoint: 'https://objects.example.test',
			urlStyle: 'vhost' as const,
			bucket: 'warehouse',
			prefix: 'data',
		},
	])('rejects generic credential-route overlap: $name', (fixture) => {
		const create = createDuckDBHttpSessionFactory({ transport: vi.fn() });

		expect(() =>
			create(
				{
					...ACCESS,
					catalog: { ...ACCESS.catalog, url: fixture.catalogUrl },
					storage: {
						...ACCESS.storage,
						endpoint: fixture.endpoint,
						urlStyle: fixture.urlStyle,
						locations: [{ bucket: fixture.bucket, prefix: fixture.prefix }],
					},
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(ROUTE_OVERLAP_ERROR);
	});

	it('allows same-origin catalog and storage routes with disjoint prefixes', () => {
		const create = createDuckDBHttpSessionFactory({ transport: vi.fn(), now: () => NOW });

		const session = create(
			{
				...ACCESS,
				catalog: { ...ACCESS.catalog, url: 'https://shared.example.test/catalog' },
				storage: {
					...ACCESS.storage,
					endpoint: 'https://shared.example.test',
					locations: [{ bucket: 'warehouse', prefix: 'data' }],
				},
			},
			{ expiresAtMs: NOW + 60_000 },
		);

		session.close();
	});

	it('rejects endpoints that DuckDB cannot route through an S3 secret', () => {
		const create = createDuckDBHttpSessionFactory({
			transport: async () => ({ status: 200, headers: {}, body: new Uint8Array() }),
		});
		expect(() =>
			create(
				{
					...ACCESS,
					storage: { ...ACCESS.storage, endpoint: 'https://objects.example.test/base' },
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_S3_ENDPOINT_ERROR);
		expect(() =>
			create(
				{
					...ACCESS,
					storage: {
						...ACCESS.storage,
						locations: [{ bucket: 'warehouse', prefix: 'allowed/../private' }],
					},
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_S3_LOCATION_ERROR);
		expect(() =>
			create(
				{
					...ACCESS,
					storage: {
						...ACCESS.storage,
						urlStyle: 'vhost',
						locations: [{ bucket: 'warehouse_name', prefix: 'tables' }],
					},
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_VHOST_LOCATION_ERROR);
		expect(() =>
			create(
				{
					...ACCESS,
					storage: {
						...ACCESS.storage,
						urlStyle: 'vhost',
						locations: [{ bucket: '192.168.0.1', prefix: 'tables' }],
					},
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_VHOST_LOCATION_ERROR);
		expect(() =>
			create(
				{
					...ACCESS,
					catalog: { ...ACCESS.catalog, url: `${ACCESS.catalog.url}?tenant=analytics` },
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_CATALOG_ENDPOINT_ERROR);
		expect(() =>
			create(
				{
					...R2_ACCESS,
					storage: { ...R2_ACCESS.storage, endpoint: `${R2_ACCESS.storage.endpoint}/base` },
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_S3_ENDPOINT_ERROR);
		expect(() =>
			create(
				{
					...R2_ACCESS,
					storage: { ...R2_ACCESS.storage, bucket: '../private' },
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_S3_LOCATION_ERROR);
		expect(() =>
			create(
				{
					...ACCESS,
					storage: {
						...ACCESS.storage,
						locations: [{ bucket: 'warehouse', prefix: '' }],
					},
				},
				{ expiresAtMs: Date.now() + 60_000 },
			),
		).toThrow(INVALID_S3_LOCATION_ERROR);
	});
});

describe('createGuardedOAuthTokenExchange', () => {
	let server: Server | undefined;
	const localTokenRequest = (
		tokenEndpoint: string,
		overrides: Partial<OAuthTokenExchangeRequest> = {},
	): OAuthTokenExchangeRequest => ({
		tokenEndpoint,
		clientId: 'client',
		clientSecret: 'secret',
		scope: 'catalog',
		allowInsecureTransport: true,
		...overrides,
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
	});

	async function serve(response: { status?: number; body: string; delayMs?: number }) {
		let received:
			| { method?: string; authorization?: string; contentType?: string; body: string }
			| undefined;
		server = createServer((request, responseStream) => {
			const chunks: Buffer[] = [];
			request.on('data', (chunk: Buffer) => chunks.push(chunk));
			request.on('end', () => {
				received = {
					method: request.method,
					authorization: request.headers.authorization,
					contentType: request.headers['content-type'],
					body: Buffer.concat(chunks).toString('utf8'),
				};
				const send = () => {
					if (responseStream.destroyed) return;
					responseStream.writeHead(response.status ?? 200, {
						'content-type': 'application/json',
					});
					responseStream.end(response.body);
				};
				if (response.delayMs) setTimeout(send, response.delayMs);
				else send();
			});
		});
		await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (address === null || typeof address === 'string') throw new Error('Expected a server port.');
		return {
			url: `http://localhost:${address.port}/oauth/token`,
			received: () => received,
		};
	}

	it('sends the Basic client grant and parses a bounded Bearer token', async () => {
		const fixture = await serve({
			body: JSON.stringify({ access_token: 'access-token', token_type: 'bEaReR', expires_in: 300 }),
		});
		const increment = vi.fn();
		const exchange = createGuardedOAuthTokenExchange({
			allowPrivate: true,
			metrics: { increment, gauge: vi.fn() },
		});

		await expect(
			exchange(
				localTokenRequest(fixture.url, {
					clientId: 'client id',
					clientSecret: 's:ecret',
					scope: 'PRINCIPAL_ROLE:ALL table.read',
				}),
			),
		).resolves.toEqual({ accessToken: 'access-token', expiresInSeconds: 300 });
		expect(fixture.received()).toEqual({
			method: 'POST',
			authorization: `Basic ${Buffer.from('client id:s:ecret').toString('base64')}`,
			contentType: 'application/x-www-form-urlencoded',
			body: 'grant_type=client_credentials&scope=PRINCIPAL_ROLE%3AALL+table.read',
		});
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_exchange', 1, {
			outcome: 'success',
		});
	});

	it('uses the fallback expiry only when the response omits expires_in', async () => {
		const fixture = await serve({ body: JSON.stringify({ access_token: 'access-token' }) });
		const exchange = createGuardedOAuthTokenExchange({ allowPrivate: true });

		await expect(
			exchange(localTokenRequest(fixture.url, { scope: '', fallbackExpiresInSeconds: 60 })),
		).resolves.toEqual({ accessToken: 'access-token', expiresInSeconds: 60 });
	});

	it('rejects plaintext token transport before sending client credentials', async () => {
		const fixture = await serve({
			body: JSON.stringify({ access_token: 'access-token', expires_in: 60 }),
		});
		const exchange = createGuardedOAuthTokenExchange({ allowPrivate: true });

		await expect(
			exchange({
				...localTokenRequest(fixture.url),
				allowInsecureTransport: false,
			}),
		).rejects.toThrow(
			'OAuth2 token endpoint uses HTTP. Use HTTPS, or enable allow_insecure_transport for local development.',
		);
		expect(fixture.received()).toBeUndefined();
	});

	it('accepts a positive fractional expiry', async () => {
		const fixture = await serve({
			body: JSON.stringify({ access_token: 'access-token', expires_in: 60.5 }),
		});
		const exchange = createGuardedOAuthTokenExchange({ allowPrivate: true });

		await expect(exchange(localTokenRequest(fixture.url, { scope: '' }))).resolves.toEqual({
			accessToken: 'access-token',
			expiresInSeconds: 60.5,
		});
	});

	it.each([
		['a missing token', { expires_in: 60 }],
		['an empty token', { access_token: '', expires_in: 60 }],
		['a missing expiry', { access_token: 'token' }],
		['an unsupported token type', { access_token: 'token', token_type: 'MAC', expires_in: 60 }],
		['a non-string token type', { access_token: 'token', token_type: null, expires_in: 60 }],
		['a zero expiry', { access_token: 'token', expires_in: 0 }],
		['a negative expiry', { access_token: 'token', expires_in: -1 }],
		['a string expiry', { access_token: 'token', expires_in: '60' }],
		['an excessive expiry', { access_token: 'token', expires_in: 86_401 }],
	] as const)('rejects %s without exposing the response or client secret', async (_case, body) => {
		const fixture = await serve({ body: JSON.stringify(body) });
		const increment = vi.fn();
		const exchange = createGuardedOAuthTokenExchange({
			allowPrivate: true,
			metrics: { increment, gauge: vi.fn() },
		});
		let error: unknown;

		try {
			await exchange(localTokenRequest(fixture.url, { clientSecret: 'do-not-echo' }));
		} catch (cause) {
			error = cause;
		}

		expect(error).toMatchObject({ code: 'credential_failed', message: OAUTH_RESPONSE_ERROR });
		expect(String(error)).not.toContain('do-not-echo');
		expect(String(error)).not.toContain(JSON.stringify(body));
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_exchange', 1, {
			outcome: 'failure',
			reason: 'response',
		});
	});

	it.each([
		[
			'bad credentials',
			401,
			'{"error":"invalid_client","secret":"response-secret"}',
			'status',
			'OAuth2 token endpoint returned HTTP 401 for the credentials. Make sure that the client ID, client secret, and scope are correct.',
		],
		[
			'throttling',
			429,
			'{"error":"slow_down","secret":"response-secret"}',
			'status',
			'OAuth2 token endpoint returned HTTP 429. The identity service limited requests. Retry the query later.',
		],
		[
			'an identity-service outage',
			503,
			'{"error":"unavailable","secret":"response-secret"}',
			'status',
			'OAuth2 token endpoint returned HTTP 503. The identity service is unavailable. Retry the query later.',
		],
		['invalid JSON', 200, '{"access_token":', 'response', OAUTH_RESPONSE_ERROR],
	] as const)(
		'rejects %s with a fixed error and metric reason',
		async (_case, status, body, reason, expectedMessage) => {
			const fixture = await serve({ status, body });
			const increment = vi.fn();
			const exchange = createGuardedOAuthTokenExchange({
				allowPrivate: true,
				metrics: { increment, gauge: vi.fn() },
			});
			let error: unknown;

			try {
				await exchange(localTokenRequest(fixture.url, { clientSecret: 'client-secret' }));
			} catch (cause) {
				error = cause;
			}
			expect(error).toMatchObject({ code: 'credential_failed', message: expectedMessage });
			expect(String(error)).not.toContain('client-secret');
			expect(String(error)).not.toContain('response-secret');
			expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_exchange', 1, {
				outcome: 'failure',
				reason,
			});
		},
	);

	it('bounds the token exchange with its own timeout', async () => {
		const fixture = await serve({
			body: JSON.stringify({ access_token: 'late-token', expires_in: 60 }),
			delayMs: 100,
		});
		const increment = vi.fn();
		const exchange = createGuardedOAuthTokenExchange({
			allowPrivate: true,
			timeoutMs: 5,
			metrics: { increment, gauge: vi.fn() },
		});

		await expect(
			exchange(localTokenRequest(fixture.url, { clientSecret: 'client-secret' })),
		).rejects.toMatchObject({ code: 'credential_failed', message: OAUTH_TRANSPORT_ERROR });
		expect(increment).toHaveBeenCalledWith('duckdb_http_broker.oauth_exchange', 1, {
			outcome: 'failure',
			reason: 'transport',
		});
	});

	it('rejects redirects, oversized JSON, cancellation, and private targets', async () => {
		const redirect = await serve({ status: 302, body: '{}' });
		const allowed = createGuardedOAuthTokenExchange({ allowPrivate: true });
		const request = localTokenRequest(redirect.url);
		await expect(allowed(request)).rejects.toThrow(
			'OAuth2 token endpoint returned HTTP 302. Make sure that the endpoint and OAuth2 configuration are correct.',
		);

		await new Promise<void>((resolve) => server?.close(() => resolve()));
		server = undefined;
		const oversized = await serve({
			body: JSON.stringify({ access_token: 'x'.repeat(70 * 1024), expires_in: 60 }),
		});
		await expect(allowed({ ...request, tokenEndpoint: oversized.url })).rejects.toThrow(
			OAUTH_RESPONSE_ERROR,
		);

		const aborted = new AbortController();
		aborted.abort();
		await expect(
			allowed({ ...request, tokenEndpoint: oversized.url }, aborted.signal),
		).rejects.toThrow(OAUTH_CANCELLED_ERROR);
		await expect(
			createGuardedOAuthTokenExchange({ allowPrivate: false })({
				...request,
				tokenEndpoint: oversized.url,
			}),
		).rejects.toThrow(OAUTH_TRANSPORT_ERROR);
	});
});

describe('signS3Request', () => {
	it('matches the AWS S3 GET Bucket lifecycle signing example', () => {
		const signed = signS3Request(
			{
				url: 'https://examplebucket.s3.amazonaws.com/?lifecycle',
				method: 'GET',
			},
			{
				accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
				secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
				region: 'us-east-1',
				now: Date.parse('2013-05-24T00:00:00Z'),
			},
		);

		expect(signed).toEqual({
			authorization:
				'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543',
			'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
			'x-amz-date': '20130524T000000Z',
		});
	});

	it('binds the method, path, query, and session token', () => {
		const options = {
			accessKeyId: 'AKIDEXAMPLE',
			secretAccessKey: 'secret-example',
			sessionToken: 'session-example',
			region: 'us-east-1',
			now: NOW,
		};
		const first = signS3Request(
			{
				url: 'https://objects.example.test/warehouse/a%20b.parquet?versionId=two',
				method: 'GET',
			},
			options,
		);
		const changedMethod = signS3Request(
			{ url: 'https://objects.example.test/warehouse/a%20b.parquet?versionId=two', method: 'HEAD' },
			options,
		);
		const changedPath = signS3Request(
			{ url: 'https://objects.example.test/warehouse/c.parquet?versionId=two', method: 'GET' },
			options,
		);
		const changedQuery = signS3Request(
			{
				url: 'https://objects.example.test/warehouse/a%20b.parquet?versionId=three',
				method: 'GET',
			},
			options,
		);

		expect(first.authorization).toContain(
			'SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token',
		);
		expect(
			new Set([
				first.authorization,
				changedMethod.authorization,
				changedPath.authorization,
				changedQuery.authorization,
			]),
		).toHaveLength(4);
		expect(first['x-amz-date']).toBe('20260813T120000Z');
	});
});

describe('createGuardedBinaryTransport', () => {
	let server: Server | undefined;

	afterEach(async () => {
		await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
		server = undefined;
	});

	async function serve(body: Uint8Array): Promise<string> {
		server = createServer((_request, response) => {
			response.writeHead(206, {
				'content-type': 'application/octet-stream',
				'content-length': String(body.byteLength),
			});
			response.end(body);
		});
		await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (address === null || typeof address === 'string') throw new Error('no port');
		return `http://localhost:${address.port}/object`;
	}

	it('resolves, validates, pins, and preserves binary responses', async () => {
		const url = await serve(new Uint8Array([0, 255, 1, 254]));
		const transport = createGuardedBinaryTransport({ allowPrivate: true });

		await expect(
			transport({
				url,
				method: 'GET',
				headers: {},
				maxResponseBytes: 4,
				deadlineMs: Date.now() + 10_000,
			}),
		).resolves.toMatchObject({ status: 206, body: new Uint8Array([0, 255, 1, 254]) });
	});

	it('blocks private targets by default and stops at the byte limit', async () => {
		const url = await serve(new Uint8Array([1, 2, 3, 4]));
		await expect(
			createGuardedBinaryTransport({ allowPrivate: false })({
				url,
				method: 'GET',
				headers: {},
				maxResponseBytes: 4,
				deadlineMs: Date.now() + 10_000,
			}),
		).rejects.toThrow(/private or reserved/);
		await expect(
			createGuardedBinaryTransport({ allowPrivate: true })({
				url,
				method: 'GET',
				headers: {},
				maxResponseBytes: 3,
				deadlineMs: Date.now() + 10_000,
			}),
		).rejects.toMatchObject({ code: 'response_budget_exceeded' });
	});

	it('does not apply the response body limit to HEAD content-length metadata', async () => {
		const url = await serve(new Uint8Array([1, 2, 3, 4]));

		await expect(
			createGuardedBinaryTransport({ allowPrivate: true })({
				url,
				method: 'HEAD',
				headers: {},
				maxResponseBytes: 3,
				deadlineMs: Date.now() + 10_000,
			}),
		).resolves.toMatchObject({ status: 206, body: new Uint8Array() });
	});

	it('resolves and pins every request instead of reusing an origin socket', async () => {
		const url = new URL(await serve(new Uint8Array([1])));
		url.hostname = 'broker.example.test';
		let connections = 0;
		server?.on('connection', () => {
			connections += 1;
		});
		const resolveHost = vi.fn(async () => [{ address: '127.0.0.1', family: 4 as const }]);
		const transport = createGuardedBinaryTransport({ allowPrivate: true, resolveHost });
		const request = {
			url: url.toString(),
			method: 'GET' as const,
			headers: {},
			maxResponseBytes: 1,
			deadlineMs: Date.now() + 10_000,
		};

		await transport(request);
		await transport(request);

		expect(resolveHost).toHaveBeenCalledTimes(2);
		expect(connections).toBe(2);
	});

	it('shares one deadline across DNS and the HTTP response', async () => {
		server = createServer((_request, response) => {
			setTimeout(() => response.end('ok'), 60);
		});
		await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
		const address = server.address();
		if (address === null || typeof address === 'string') throw new Error('no port');
		const resolveHost = vi.fn(async () => {
			await new Promise((resolve) => setTimeout(resolve, 60));
			return [{ address: '127.0.0.1', family: 4 as const }];
		});
		const transport = createGuardedBinaryTransport({
			allowPrivate: true,
			resolveHost,
			timeoutMs: 100,
		});

		await expect(
			transport({
				url: `http://broker.example.test:${address.port}/object`,
				method: 'GET',
				headers: {},
				maxResponseBytes: 2,
				deadlineMs: Date.now() + 100,
			}),
		).rejects.toThrow(/abort|timed out/i);
		expect(resolveHost).toHaveBeenCalledOnce();
	});
});
