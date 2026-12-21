import { describe, expect, it, vi } from 'vitest';
import type { AmbientS3Access } from './ambientS3';
import type { DuckDBHttpAccess } from '@marimo-hub/core';
import type { IcebergHttpBrokerTransport } from '@marimo-hub/duckdb-wasm-runtime/node';
import { createDuckDBHttpSessionFactory } from './duckdbHttpBroker';

const NOW = Date.parse('2026-08-13T12:00:00Z');
const URL = 'https://s3.us-east-1.amazonaws.com/warehouse/tables/file.parquet';
const ACCESS = {
	kind: 'iceberg-rest',
	catalog: { url: 'https://catalog.example.test/iceberg', authorization: 'Bearer catalog-secret' },
	storage: {
		kind: 's3',
		endpoint: 'https://s3.us-east-1.amazonaws.com',
		region: 'us-east-1',
		urlStyle: 'path',
		credentials: { method: 'ambient' },
		locations: [{ bucket: 'warehouse', prefix: 'tables' }],
	},
} as const satisfies DuckDBHttpAccess;
const KEYS = {
	accessKeyId: 'AMBIENT',
	secretAccessKey: 'private-secret',
	sessionToken: 'private-token',
};
const CREDENTIAL_ERROR =
	'S3 credentials are unavailable or expired. Check the server AWS credential configuration.';
const RESPONSE = { status: 200, headers: {}, body: new Uint8Array() };

describe('ambient S3 broker boundaries', () => {
	it.each([
		'https://hub.s3.us-east-1.amazonaws.com',
		'https://hub.s3.amazonaws.com',
		'https://hub.s3.dualstack.us-east-1.amazonaws.com',
		'https://hub.s3-us-east-1.amazonaws.com',
		'https://hub.s3-accelerate.amazonaws.com',
		'https://access-123456789012.s3-accesspoint.us-east-1.amazonaws.com',
		'https://s3.us-east-1.amazonaws.com.attacker.example',
		'https://custom-storage.example',
		'https://s3.us-east-1.amazonaws.com:8443',
	])('rejects an untrusted or bucket-qualified ambient endpoint: %s', (endpoint) => {
		const credentials = vi.fn(async () => KEYS);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
		const factory = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials, blockedBucket: 'hub' },
		});
		for (const urlStyle of ['path', 'vhost'] as const) {
			expect(() =>
				factory(
					{
						...ACCESS,
						storage: {
							...ACCESS.storage,
							endpoint,
							urlStyle,
							locations: [{ bucket: 'projects', prefix: 'other-project' }],
						},
					},
					{ expiresAtMs: NOW + 60_000 },
				),
			).toThrow('AWS S3 service endpoint');
		}
		expect(credentials).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
	});

	it.each([
		'hub-access-s3alias',
		'hub-access--ol-s3',
		'hub--use1-az1--x-s3',
		'hub--table-s3',
		'hub.mrap',
	])('rejects bucket aliases and alternate bucket types: %s', (bucket) => {
		const credentials = vi.fn(async () => KEYS);
		const factory = createDuckDBHttpSessionFactory({
			now: () => NOW,
			ambientS3: { credentials, blockedBucket: 'hub' },
		});
		for (const urlStyle of ['path', 'vhost'] as const) {
			expect(() =>
				factory(
					{
						...ACCESS,
						storage: { ...ACCESS.storage, urlStyle, locations: [{ bucket, prefix: 'projects' }] },
					},
					{ expiresAtMs: NOW + 60_000 },
				),
			).toThrow('bucket names');
		}
		expect(credentials).not.toHaveBeenCalled();
	});

	it.each([
		['https://s3.amazonaws.com', 'us-east-1'],
		['https://s3.us-east-1.amazonaws.com', 'us-east-1'],
		['https://s3.dualstack.eu-west-1.amazonaws.com', 'eu-west-1'],
		['https://s3-fips.us-gov-west-1.amazonaws.com', 'us-gov-west-1'],
		['https://s3-fips.dualstack.us-east-1.amazonaws.com', 'us-east-1'],
		['https://s3.cn-north-1.amazonaws.com.cn', 'cn-north-1'],
	])(
		'signs reads for the configured bucket on a service endpoint: %s',
		async (endpoint, region) => {
			for (const urlStyle of ['path', 'vhost'] as const) {
				const credentials = vi.fn(async () => KEYS);
				const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
				const session = createDuckDBHttpSessionFactory({
					transport,
					now: () => NOW,
					ambientS3: { credentials, blockedBucket: 'hub' },
				})(
					{ ...ACCESS, storage: { ...ACCESS.storage, endpoint, region, urlStyle } },
					{ expiresAtMs: NOW + 60_000 },
				);
				const url =
					urlStyle === 'path'
						? `${endpoint}/warehouse/tables/file.parquet`
						: `${endpoint.replace('https://', 'https://warehouse.')}/tables/file.parquet`;
				await expect(session.fetch({ url, method: 'GET' })).resolves.toMatchObject({ status: 200 });
				expect(transport.mock.calls[0][0].headers?.authorization).toContain(
					`Credential=AMBIENT/20260813/${region}/s3/aws4_request`,
				);
				session.close();
			}
		},
	);

	it.each([
		'https://attacker.example.test/warehouse/tables/file.parquet',
		'https://s3.us-east-1.amazonaws.com/warehouse/tables-other/file.parquet',
		'https://s3.us-east-1.amazonaws.com/other-bucket/tables/file.parquet',
		'http://s3.us-east-1.amazonaws.com/warehouse/tables/file.parquet',
	])('rejects a redirect outside the authorized storage scope: %s', async (location) => {
		const credentials = vi.fn(async () => KEYS);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			...RESPONSE,
			status: 302,
			headers: { location },
		}));
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials },
		})(ACCESS, { expiresAtMs: NOW + 60_000 });
		await expect(session.fetch({ url: URL, method: 'GET' })).rejects.toMatchObject({
			code: 'target_denied',
		});
		expect(credentials).toHaveBeenCalledOnce();
		expect(transport).toHaveBeenCalledOnce();
		session.close();
	});

	it('replaces forged worker credentials and keeps ambient credentials out of catalog requests', async () => {
		const credentials = vi.fn(async () => KEYS);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials },
		})(ACCESS, { expiresAtMs: NOW + 60_000 });
		await session.fetch({
			url: URL,
			method: 'HEAD',
			headers: {
				authorization: 'forged',
				'x-amz-security-token': 'forged',
				'x-amz-date': 'forged',
				'x-amz-content-sha256': 'forged',
			},
		});
		expect(transport.mock.calls[0][0].headers).toMatchObject({
			authorization: expect.stringContaining('Credential=AMBIENT/'),
			'x-amz-security-token': KEYS.sessionToken,
		});
		expect(JSON.stringify(transport.mock.calls[0][0].headers)).not.toContain('forged');
		await session.fetch({ url: 'https://catalog.example.test/iceberg/v1/config', method: 'GET' });
		expect(transport.mock.calls[1][0].headers).toEqual({ authorization: 'Bearer catalog-secret' });
		expect(credentials).toHaveBeenCalledOnce();
		session.close();
	});

	it('recovers from a credential-provider failure without exposing its error', async () => {
		const credentials = vi
			.fn()
			.mockRejectedValueOnce(new Error(`provider failed: ${KEYS.secretAccessKey}`))
			.mockResolvedValueOnce(KEYS);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
		const session = createDuckDBHttpSessionFactory({
			transport,
			now: () => NOW,
			ambientS3: { credentials },
		})(ACCESS, { expiresAtMs: NOW + 60_000 });
		await expect(session.fetch({ url: URL, method: 'GET' })).rejects.toMatchObject({
			message: CREDENTIAL_ERROR,
		});
		expect(transport).not.toHaveBeenCalled();
		await expect(session.fetch({ url: URL, method: 'GET' })).resolves.toMatchObject({
			status: 200,
		});
		expect(transport).toHaveBeenCalledOnce();
		session.close();
	});

	it.each(['abort', 'deadline'] as const)(
		'does not send late credentials after %s',
		async (stop) => {
			let clock = NOW;
			let resolve!: (value: typeof KEYS) => void;
			const credentials = vi.fn(
				() =>
					new Promise<typeof KEYS>((done) => {
						resolve = done;
					}),
			);
			const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
			const controller = new AbortController();
			const session = createDuckDBHttpSessionFactory({
				transport,
				now: () => clock,
				ambientS3: { credentials },
			})(ACCESS, { expiresAtMs: NOW + 60_000 });
			const result = session.fetch({ url: URL, method: 'GET' }, controller.signal);
			const rejected = expect(result).rejects.toThrow();
			await vi.waitFor(() => expect(credentials).toHaveBeenCalledOnce());
			if (stop === 'abort') controller.abort();
			else clock = NOW + 60_000;
			resolve(KEYS);
			await rejected;
			expect(transport).not.toHaveBeenCalled();
			session.close();
		},
	);

	it('rejects insecure ambient storage before credential lookup', () => {
		const credentials = vi.fn(async () => KEYS);
		const factory = createDuckDBHttpSessionFactory({ now: () => NOW, ambientS3: { credentials } });
		expect(() =>
			factory(
				{
					...ACCESS,
					storage: { ...ACCESS.storage, endpoint: 'http://s3.us-east-1.amazonaws.com' },
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow(/HTTPS/);
		expect(credentials).not.toHaveBeenCalled();
	});

	it('does not let the insecure-transport override bypass ambient endpoint restrictions', () => {
		const credentials = vi.fn(async () => KEYS);
		const factory = createDuckDBHttpSessionFactory({ now: () => NOW, ambientS3: { credentials } });
		expect(() =>
			factory(
				{
					...ACCESS,
					allowInsecureTransport: true,
					storage: { ...ACCESS.storage, endpoint: 'http://s3.us-east-1.amazonaws.com' },
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow('HTTPS AWS S3 service endpoint');
		expect(credentials).not.toHaveBeenCalled();
	});

	it('blocks control-plane storage even when it follows an allowed location', () => {
		const credentials = vi.fn(async () => KEYS);
		const factory = createDuckDBHttpSessionFactory({
			now: () => NOW,
			ambientS3: { credentials, blockedBucket: 'hub' },
		});
		expect(() =>
			factory(
				{
					...ACCESS,
					storage: {
						...ACCESS.storage,
						urlStyle: 'vhost',
						locations: [...ACCESS.storage.locations, { bucket: 'hub', prefix: 'private/' }],
					},
				},
				{ expiresAtMs: NOW + 60_000 },
			),
		).toThrow('Control-plane storage');
		expect(credentials).not.toHaveBeenCalled();
	});
});

const standalone = { ...ACCESS.storage, kind: 's3-object-store' } as const;
const other = { ...standalone, locations: [{ bucket: 'warehouse', prefix: 'other' }] } as const;
const lease = { expiresAtMs: NOW + 60_000 };

function standaloneFactory(
	credentials: AmbientS3Access['credentials'],
	transport: IcebergHttpBrokerTransport,
	now = () => NOW,
) {
	return createDuckDBHttpSessionFactory({ now, transport, standaloneAmbientS3: { credentials } });
}

describe('standalone ambient S3 SQL', () => {
	it('does not borrow another integration kind’s opt-in or allow custom endpoints', () => {
		const credentials = vi.fn(async () => KEYS);
		const options = { now: () => NOW, standaloneAmbientS3: { credentials, blockedBucket: 'hub' } };
		const factory = createDuckDBHttpSessionFactory(options);
		expect(() => factory(ACCESS, lease)).toThrow(
			'MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS',
		);
		expect(() =>
			createDuckDBHttpSessionFactory({ now: () => NOW, ambientS3: { credentials } })(
				standalone,
				lease,
			),
		).toThrow('MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS');
		for (const endpoint of [
			'https://warehouse.s3.amazonaws.com',
			'https://custom.example.com',
			'http://s3.amazonaws.com',
		]) {
			expect(() =>
				factory({ ...standalone, endpoint, allowInsecureTransport: true }, lease),
			).toThrow('HTTPS AWS S3 service endpoint');
		}
		expect(() =>
			factory({ ...standalone, locations: [{ bucket: 'hub', prefix: 'tables' }] }, lease),
		).toThrow('Control-plane');
		expect(credentials).not.toHaveBeenCalled();
	});

	it('checks the signing region and dotted bucket addressing before resolving credentials', () => {
		const credentials = vi.fn(async () => KEYS);
		const factory = standaloneFactory(credentials, vi.fn());
		const access = {
			...standalone,
			endpoint: 'https://s3.eu-west-1.amazonaws.com',
			locations: [{ bucket: 'data.example', prefix: 'tables' }],
		};
		expect(() => factory(access, lease)).toThrow('eu-west-1');
		const regional = { ...access, region: 'eu-west-1' };
		expect(() => factory({ ...regional, urlStyle: 'vhost' }, lease)).toThrow('path_style');
		factory(regional, lease).close();
		expect(credentials).not.toHaveBeenCalled();
	});

	it('never signs a redirect into another integration’s allowed prefix', async () => {
		const credentials = vi.fn(async () => KEYS);
		const location = URL.replace('/tables/', '/other/');
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			...RESPONSE,
			status: 307,
			headers: { location },
		}));
		const factory = standaloneFactory(credentials, transport);
		const first = factory(standalone, lease);
		const second = factory(other, lease);
		await expect(first.fetch({ url: URL, method: 'GET' })).rejects.toMatchObject({
			code: 'target_denied',
		});
		expect(credentials).toHaveBeenCalledOnce();
		expect(transport).toHaveBeenCalledOnce();
		first.close();
		second.close();
	});

	it('keeps static and anonymous sessions independent of a failed ambient refresh', async () => {
		const credentials = vi
			.fn()
			.mockResolvedValueOnce(KEYS)
			.mockRejectedValue(new Error(KEYS.sessionToken));
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
		const factory = standaloneFactory(credentials, transport);
		const ambient = factory(standalone, lease);
		await ambient.fetch({ url: URL, method: 'HEAD' });
		await expect(ambient.fetch({ url: URL, method: 'GET' })).rejects.toMatchObject({
			message: CREDENTIAL_ERROR,
		});
		expect(transport).toHaveBeenCalledOnce();
		ambient.close();
		for (const auth of [
			{ method: 'static', accessKeyId: 'STATIC', secretAccessKey: 'static-secret' },
			{ method: 'anonymous' },
		] as const) {
			const session = factory({ ...standalone, credentials: auth }, lease);
			await session.fetch({
				url: URL,
				method: 'GET',
				headers: { authorization: 'dummy', 'x-amz-security-token': 'dummy' },
			});
			session.close();
		}
		expect(credentials).toHaveBeenCalledTimes(2);
		expect(transport.mock.calls[1][0].headers?.authorization).toContain('Credential=STATIC/');
		expect(transport.mock.calls[1][0].headers).not.toHaveProperty('x-amz-security-token');
		expect(transport.mock.calls[2][0].headers).toEqual({});
	});

	it('authorizes each session before resolving credentials and rotates the signing identity', async () => {
		const credentials = vi
			.fn()
			.mockResolvedValueOnce({ ...KEYS, expiration: new Date(NOW + 1000) })
			.mockResolvedValue({ ...KEYS, accessKeyId: 'NEXT', sessionToken: 'next-token' });
		let clock = NOW;
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => RESPONSE);
		const factory = standaloneFactory(credentials, transport, () => clock);
		const first = factory(standalone, lease);
		const second = factory(other, lease);
		await expect(second.fetch({ url: URL, method: 'GET' })).rejects.toMatchObject({
			code: 'target_denied',
		});
		await expect(
			first.fetch({ url: URL.replace('/tables/', '/tables-other/'), method: 'GET' }),
		).rejects.toMatchObject({ code: 'target_denied' });
		await expect(first.fetch({ url: URL, method: 'PUT' as 'GET' })).rejects.toThrow();
		expect(credentials).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
		await first.fetch({ url: URL, method: 'HEAD' });
		clock += 2000;
		await first.fetch({ url: URL, method: 'GET' });
		expect(transport.mock.calls.map(([req]) => req.headers)).toMatchObject([
			{
				authorization: expect.stringContaining('Credential=AMBIENT/'),
				'x-amz-security-token': KEYS.sessionToken,
			},
			{
				authorization: expect.stringContaining('Credential=NEXT/'),
				'x-amz-security-token': 'next-token',
			},
		]);
		first.close();
		second.close();
	});

	it('redacts provider failures, expired credentials and S3 error documents', async () => {
		const credentials = vi
			.fn()
			.mockRejectedValueOnce(new Error(KEYS.secretAccessKey))
			.mockResolvedValueOnce({ ...KEYS, expiration: new Date(NOW) })
			.mockResolvedValue(KEYS);
		const transport = vi.fn<IcebergHttpBrokerTransport>(async () => ({
			...RESPONSE,
			status: 403,
			body: new TextEncoder().encode(KEYS.sessionToken),
		}));
		const session = standaloneFactory(credentials, transport)(standalone, lease);
		const read = () => session.fetch({ url: URL, method: 'GET' });
		for (let i = 0; i < 2; i++) {
			await expect(read()).rejects.toMatchObject({
				message: CREDENTIAL_ERROR,
			});
		}
		expect(transport).not.toHaveBeenCalled();
		await expect(read()).rejects.toMatchObject({
			message: 'S3 read failed. Check the object path and server AWS permissions.',
		});
		session.close();
	});
});
