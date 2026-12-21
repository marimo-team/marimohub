import { describe, expect, it } from 'vitest';
import { ambientS3FromEnv, ambientS3QueryGate } from './ambientS3';

const input = {
	kind: 'iceberg_rest',
	config: {
		storage: {
			scheme: 's3',
			endpoint: 'https://s3.us-east-1.amazonaws.com',
			credentials: { method: 'ambient' },
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables/' }],
		},
	},
};

describe('ambient S3 SQL policy', () => {
	it('creates a standalone provider only with the standalone opt-in', () => {
		expect(ambientS3FromEnv({}, 's3')).toBeUndefined();
		expect(
			ambientS3FromEnv({ MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true' }, 's3'),
		).toBeUndefined();
		const env = {
			MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true',
			MARIMOHUB_STORAGE_S3_BUCKET: 'hub',
		};
		expect(ambientS3FromEnv(env, 's3')).toEqual({
			credentials: expect.any(Function),
			blockedBucket: 'hub',
		});
		expect(ambientS3FromEnv(env, 'iceberg_rest')).toBeUndefined();
	});

	it('rejects an invalid standalone switch in both readiness and provider configuration', () => {
		const env = { MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'yes' };
		expect(() => ambientS3QueryGate(env)).toThrow('expected true or false');
		expect(() => ambientS3FromEnv(env, 's3')).toThrow('expected true or false');
	});

	it('requires a separate SQL opt-in', () => {
		expect(ambientS3FromEnv({}, 'iceberg_rest')).toBeUndefined();
		expect(
			ambientS3QueryGate({ MARIMOHUB_OBJECT_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true' })(
				input,
			),
		).toMatchObject({
			ready: false,
			reason: expect.stringContaining('MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS'),
		});
	});

	it('allows opted-in ambient access except to the control-plane bucket', () => {
		const env = { MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true' };
		expect(ambientS3QueryGate(env)(input)).toBeUndefined();
		expect(ambientS3FromEnv(env, 'iceberg_rest')?.credentials).toBeTypeOf('function');
		expect(
			ambientS3QueryGate({ ...env, MARIMOHUB_STORAGE_S3_BUCKET: 'warehouse' })(input),
		).toMatchObject({ ready: false, reason: expect.stringContaining('Control-plane') });
	});

	it.each(['https://hub.s3.us-east-1.amazonaws.com', 'https://storage.example.com'])(
		'reports an unsafe ambient endpoint in readiness: %s',
		(endpoint) => {
			expect(
				ambientS3QueryGate({
					MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true',
					MARIMOHUB_STORAGE_S3_BUCKET: 'hub',
				})({
					...input,
					config: {
						storage: {
							...input.config.storage,
							endpoint,
							broker_read_locations: [{ bucket: 'projects', prefix: 'other-project' }],
						},
					},
				}),
			).toMatchObject({ ready: false, reason: expect.stringContaining('AWS S3 service endpoint') });
		},
	);

	it('checks the effective signing region and addressing style for standalone S3', () => {
		const gate = ambientS3QueryGate({ MARIMOHUB_S3_SQL_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true' });
		const config = {
			auth: { method: 'ambient' },
			endpoint_url: 'https://s3.eu-west-1.amazonaws.com',
			broker_read_locations: [{ bucket: 'data.example', prefix: 'events' }],
		};
		const check = (overrides: Record<string, unknown>) =>
			gate({ kind: 's3', config: { ...config, ...overrides } });
		for (const region of [undefined, 'eu-west-2']) {
			expect(check({ region })).toMatchObject({
				field: 'region',
				reason: expect.stringContaining('eu-west-1'),
			});
		}
		expect(check({ region: 'eu-west-1' })).toMatchObject({ field: 'path_style' });
		expect(check({ region: 'eu-west-1', path_style: true })).toBeUndefined();
	});

	it('points Iceberg users to the equivalent storage fields', () => {
		const gate = ambientS3QueryGate({
			MARIMOHUB_DATA_BROWSER_ALLOW_SERVER_AMBIENT_CREDENTIALS: 'true',
		});
		const storage = {
			...input.config.storage,
			endpoint: 'https://s3.dualstack.eu-west-1.amazonaws.com',
			broker_read_locations: [{ bucket: 'data.example', prefix: 'events' }],
		};
		const check = (overrides: Record<string, unknown>) =>
			gate({ kind: 'iceberg_rest', config: { storage: { ...storage, ...overrides } } });
		expect(check({})).toMatchObject({ field: 'storage.region' });
		expect(check({ region: 'eu-west-1', force_virtual_addressing: true })).toMatchObject({
			field: 'storage.force_virtual_addressing',
		});
		expect(check({ region: 'eu-west-1' })).toBeUndefined();
	});

	it('does not gate static, anonymous, or catalog-vended credentials', () => {
		for (const storage of [
			{ ...input.config.storage, credentials: { method: 'static' } },
			{ ...input.config.storage, anonymous: true },
			{ scheme: 'catalog' },
		]) {
			expect(ambientS3QueryGate({})({ ...input, config: { storage } })).toBeUndefined();
		}
	});
});
