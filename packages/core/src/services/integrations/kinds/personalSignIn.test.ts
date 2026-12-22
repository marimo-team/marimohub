import { describe, expect, it, vi } from 'vitest';
import {
	createIntegrationId,
	createProjectId,
	createRunId,
	createSessionId,
	UserId,
} from '../../../ids';
import type { IntegrationDefinition } from '../sdk';
import { INTEGRATIONS_DIR } from '../bundle';
import { duckdbHttpAccess, icebergRest } from './icebergRest';
import { pyspark } from './pyspark';

const context = {
	instanceName: 'analytics',
	projectId: createProjectId(),
	workload: { kind: 'session' as const, id: createSessionId() },
	principal: { userId: UserId.parse('user-1'), email: 'alice@example.org' },
};
const auth = {
	method: 'oauth2_device_code',
	client_id: 'notebooks',
	device_authorization_endpoint: 'https://issuer.example/device',
	token_endpoint: 'https://issuer.example/token',
	scope: 'read',
};
const profile = {
	clientId: auth.client_id,
	deviceEndpoint: auth.device_authorization_endpoint,
	tokenEndpoint: auth.token_endpoint,
	resourceOrigin: 'https://data.example',
	scope: 'read',
	verificationOrigins: ['https://login.example'],
};
const catalog = { uri: 'https://data.example/catalog', auth, storage: { scheme: 'catalog' } };
const spark = { host: 'data.example', port: 443, auth };

describe('personal notebook sign-in', () => {
	it.each([
		[icebergRest, catalog],
		[pyspark, spark],
	] as const)('requires an admitted workload and a matching provider profile', (kind, raw) => {
		const config = kind.configSchema.parse(raw);
		const integration = kind as IntegrationDefinition;
		integration.validate?.(config);
		const input = { ...context, config };
		expect(integration.personalOAuthStatus?.(config)).toBe('unapproved');
		expect(integration.personalOAuthStatus?.(config, [{ ...profile, scope: 'write' }])).toBe(
			'unapproved',
		);
		expect(integration.personalOAuthStatus?.(config, [profile])).toBe('approved');
		expect(integration.personalOAuthStatus?.(config, '*')).toBe('approved');
		const omitted = integration.render(input);
		expect(omitted.files).toBeUndefined();
		expect(omitted.warnings?.[0]).toContain('exclusive');
		expect(
			integration.render({ ...input, personalOAuth: [{ ...profile, scope: 'write' }] }).files,
		).toBeUndefined();
		const anyProvider = { ...input, personalOAuth: '*' as const };
		const wildcardFile = integration.render(anyProvider).files?.[0];
		expect(JSON.parse(wildcardFile!.content)).toMatchObject({ auth, verification_origins: '*' });
		expect(
			integration.render({ ...anyProvider, workload: { kind: 'job-run', id: createRunId() } })
				.files,
		).toBeUndefined();
		expect(
			kind.configSchema.safeParse({ ...raw, auth: { ...auth, scope: 'read offline_access' } })
				.success,
		).toBe(false);
		const admitted = { ...input, personalOAuth: [profile] };
		expect(
			integration.render({
				...admitted,
				workload: { kind: 'job-run', id: createRunId() },
			}).files,
		).toBeUndefined();
		const output = integration.render(admitted);
		expect(output.discoveryEnv).toBeUndefined();
		expect(output.yamlFiles).toBeUndefined();
		const path = `personal-oauth/${kind.kind}/analytics.json`;
		expect(output.env).toEqual({
			[`MARIMOHUB_${kind.kind.toUpperCase()}_ANALYTICS_PERSONAL_OAUTH`]: `${INTEGRATIONS_DIR}/${path}`,
		});
		expect(output.files?.map((file) => file.path)).toEqual([path]);
		expect(JSON.parse(output.files![0].content)).toMatchObject({
			kind: kind.kind,
			name: 'analytics',
			session_id: context.workload.id,
			auth,
			verification_origins: profile.verificationOrigins,
			connection:
				kind.kind === 'pyspark'
					? { remote: expect.stringContaining('sc://data.example:443/;use_ssl=true') }
					: { uri: catalog.uri },
		});
	});

	it.each([
		{ uri: 'http://data.example' },
		{ allow_insecure_transport: true },
		{ storage: { scheme: 's3', region: 'us-east-1' } },
		{ access_delegation: 'none' },
		{ access_delegation: 'remote_signing' },
		{ access_delegation: 'both' },
		{ extra_properties: { 'auth.type': 'noop' } },
	])('rejects alternative catalog credentials and transport overrides', (overrides) => {
		const config = icebergRest.configSchema.parse({ ...catalog, ...overrides });
		expect(() => icebergRest.validate?.(config)).toThrow('Personal Iceberg');
	});

	it.each([
		{ user_id: 'bob' },
		{ use_ssl: false },
		{ metadata: [{ name: 'authorization', value: 'Basic other' }] },
		{ spark_config: { 'spark.some.setting': 'x' } },
	])('rejects Spark identity and transport overrides', (overrides) => {
		const config = pyspark.configSchema.parse({ ...spark, ...overrides });
		expect(() => pyspark.validate?.(config)).toThrow('Personal Spark');
	});

	it.each([
		'http://issuer.example/auth',
		'https://issuer.example/auth?x=y',
		'https://user@issuer.example',
	])('requires a clean HTTPS device endpoint', (endpoint) => {
		expect(
			icebergRest.configSchema.safeParse({
				...catalog,
				auth: { ...auth, device_authorization_endpoint: endpoint },
			}).success,
		).toBe(false);
	});

	it('rejects noninteractive catalog requests before opening a connection', async () => {
		const config = icebergRest.configSchema.parse(catalog);
		const probe = { fetch: vi.fn(), connect: vi.fn() };
		const integration = {
			id: createIntegrationId(),
			version: 1,
			kind: 'iceberg_rest',
			name: 'analytics',
		};
		const verdict = { ok: false, reason: expect.stringContaining('exclusive') };
		expect(icebergRest.query?.available(config)).toEqual(verdict);
		expect(icebergRest.browse?.available(config)).toEqual(verdict);
		expect(icebergRest.preview?.available(config)).toEqual(verdict);
		await expect(icebergRest.testConnection!(config, probe)).resolves.toMatchObject({ ok: false });
		await expect(icebergRest.browse!.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
			'exclusive',
		);
		expect(() => icebergRest.query?.plan({ config, integration })).toThrow('exclusive');
		expect(() => duckdbHttpAccess(config)).toThrow('exclusive');
		expect(() =>
			icebergRest.preview?.programs({
				...context,
				config,
				integration,
				sessionId: context.workload.id,
				namespace: ['n'],
				table: 't',
				limit: 1,
			}),
		).toThrow('exclusive');
		expect(probe.fetch).not.toHaveBeenCalled();
		expect(probe.connect).not.toHaveBeenCalled();
	});
});
