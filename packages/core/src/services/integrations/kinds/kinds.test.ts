import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { ValidationError } from '../../../errors';
import { createIntegrationId, createProjectId, createSessionId, UserId } from '../../../ids';
import type { SessionId } from '../../../ids';
import type {
	IntegrationProbe,
	ProbeConnectRequest,
	ProbeRequestInit,
} from '../../../ports/integrations';
import { bundleIntegrations as bundleWorkloadIntegrations, INTEGRATIONS_DIR } from '../bundle';
import { parseAuthoringWithPlaceholders, SECRET_MARK } from '../secretFields';
import { envSegment } from '../sdk';
import type { IntegrationDefinition, RenderInput } from '../sdk';
import { athena } from './awsQueryEngines';
import { googleSheets } from './googleSheets';
import { bigquery } from './bigquery';
import { customEnv } from './customEnv';
import { isIpAddressHost, isValidS3Bucket } from './common';
import { databricks } from './databricks';
import {
	icebergBigQuery,
	icebergDynamoDb,
	icebergGlue,
	icebergHive,
	icebergSql,
} from './icebergCatalogs';
import { duckdbHttpAccess, icebergRest } from './icebergRest';
import { defaultRegistry } from './index';
import { SAMPLE_CONFIGS } from './sampleConfigs';
import { huggingFace, wandb } from './mlPlatforms';
import { mongodb } from './mongodb';
import { motherduck } from './motherduck';
import { mysql } from './mysql';
import { azureBlob, gcs, s3 } from './objectStores';
import { postgres } from './postgres';
import { pyspark } from './pyspark';
import { snowflake } from './snowflake';
import { sqlserver } from './sqlserver';
import { trino } from './trino';

function bundleIntegrations(
	rendered: Parameters<typeof bundleWorkloadIntegrations>[0],
	sessionId: SessionId,
) {
	return bundleWorkloadIntegrations(rendered, { kind: 'session', id: sessionId });
}

const REGISTRY_CREDENTIALS = { username: 'aws', password: 'registry-token' };

/** Fixed session context for deterministic render comparisons. */
function input<C>(config: unknown, def: { configSchema: { parse(v: unknown): C } }, name = 'prod') {
	return {
		packageRegistryCredentials: REGISTRY_CREDENTIALS,
		config: def.configSchema.parse(config),
		instanceName: name,
		projectId: createProjectId(),
		principal: { userId: UserId.parse('user-1'), email: 'ada@example.com' },
		workload: { kind: 'session', id: createSessionId() },
	} satisfies RenderInput<C>;
}

function renderedCatalog(
	output: ReturnType<typeof icebergRest.render>,
	name: string,
): Record<string, unknown> {
	const file = output.yamlFiles?.[0];
	if (!file) throw new Error('Expected a rendered PyIceberg YAML fragment');
	return (file.value as { catalog: Record<string, Record<string, unknown>> }).catalog[name];
}

function renderDefinition(def: IntegrationDefinition, config: unknown, name = 'prod') {
	return def.render(input(config, def, name));
}

/** The kind's fixture with the fields a single test cares about replaced. */
function fixtureFor(def: IntegrationDefinition, overrides: object = {}): object {
	return { ...(FIXTURES[def.kind] as object), ...overrides };
}

function renderFixture(def: IntegrationDefinition, overrides: object = {}, name = 'prod') {
	return renderDefinition(def, fixtureFor(def, overrides), name);
}

function icebergPreviewPrograms(
	config: unknown,
	overrides: Partial<{
		integrationName: string;
		namespace: string[];
		table: string;
		limit: number;
	}> = {},
) {
	return icebergRest.preview?.programs({
		config: icebergRest.configSchema.parse(config),
		integration: {
			id: createIntegrationId(),
			name: overrides.integrationName ?? 'lake',
			kind: 'iceberg_rest',
			version: 1,
		},
		projectId: createProjectId(),
		principal: { userId: UserId.parse('user-1'), email: 'ada@example.com' },
		sessionId: createSessionId(),
		namespace: overrides.namespace ?? ['sales'],
		table: overrides.table ?? 'orders',
		limit: overrides.limit ?? 20,
	});
}

/** Plaintext values sitting at a kind's schema-marked secret paths. */
function secretValuesOf(config: unknown, paths: string[][]): string[] {
	const marked = new Set(paths.map((path) => path.join('.')));
	const values: string[] = [];
	const walk = (value: unknown, path: string[]): void => {
		if (typeof value === 'string') {
			if (marked.has(path.join('.'))) values.push(value);
		} else if (Array.isArray(value)) {
			for (const item of value) walk(item, [...path, '*']);
		} else if (typeof value === 'object' && value !== null) {
			for (const [key, child] of Object.entries(value)) walk(child, [...path, key]);
		}
	};
	walk(config, []);
	return values;
}

function captureValidationError(run: () => unknown): ValidationError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ValidationError);
		return error as ValidationError;
	}
	throw new Error('Expected a ValidationError');
}

const FIXTURES = SAMPLE_CONFIGS;

describe('kind renders (golden)', () => {
	it('postgres: URL-encodes credentials and points the descriptor at env vars', () => {
		const out = postgres.render(input(FIXTURES.postgres, postgres));
		expect(out.env).toEqual({
			MARIMOHUB_PG_PROD_URL:
				'postgresql://svc%20user:p%40ss%3Aword@db.internal:5432/analytics' +
				'?sslmode=verify-full&sslrootcert=%2Fetc%2Fssl%2Fcerts%2Fca-certificates.crt',
			MARIMOHUB_PG_PROD_HOST: 'db.internal',
			MARIMOHUB_PG_PROD_PORT: '5432',
			MARIMOHUB_PG_PROD_DATABASE: 'analytics',
			MARIMOHUB_PG_PROD_USER: 'svc user',
			MARIMOHUB_PG_PROD_PASSWORD: 'p@ss:word',
		});
		const descriptor = JSON.parse(out.files?.[0]?.content ?? '') as Record<string, unknown>;
		expect(out.files?.[0]?.path).toBe('postgres/prod.json');
		expect(descriptor.password_env).toBe('MARIMOHUB_PG_PROD_PASSWORD');
		expect(JSON.stringify(descriptor)).not.toContain('p@ss');
	});

	it.each(['2001:db8::1', '::ffff:192.0.2.128'])(
		'postgres: brackets the IPv6 literal %s in the rendered URL but not in the env/descriptor',
		(host) => {
			const config = postgres.configSchema.parse({ ...(FIXTURES.postgres as object), host });
			const out = postgres.render(input(config, postgres));
			expect(out.env?.MARIMOHUB_PG_PROD_URL).toContain(`@[${host}]:5432/`);
			// libpq's PGHOST-style fields take the bare address.
			expect(out.env?.MARIMOHUB_PG_PROD_HOST).toBe(host);
			// A bracketed authority is what makes the DSN a parseable URL at all.
			expect(new URL(out.env?.MARIMOHUB_PG_PROD_URL ?? '').hostname).toMatch(/^\[.+]$/);
			const descriptor = JSON.parse(
				out.files?.find(({ path }) => path === 'postgres/prod.json')?.content ?? '',
			) as { host: string };
			expect(descriptor.host).toBe(host);
		},
	);

	// A hand-rolled hex-group alternation rejects every IPv4-embedded form, which
	// is how a dual-stack server's address is usually written.
	it('postgres: accepts every IPv6 literal form, including an IPv4-embedded tail', () => {
		const pgHost = (host: string) =>
			postgres.configSchema.safeParse({ ...(FIXTURES.postgres as object), host }).success;
		for (const host of [
			'::ffff:192.0.2.128',
			'::ffff:0:192.0.2.128',
			'64:ff9b::192.0.2.33',
			'2001:db8:0:0:0:0:192.0.2.128',
			'1:2:3:4:5:6:7:8',
			'2001:db8::',
			'::',
		]) {
			expect(pgHost(host), host).toBe(true);
		}
		// Structurally impossible addresses: two `::`, too many groups, a stray
		// colon, a misplaced or malformed dotted quad, a zone id.
		for (const host of [
			'1::2::3',
			'1:2:3:4:5:6:7:8:9',
			'1:2:3:4:5:6:7',
			':1',
			'1:::2',
			'192.0.2.1::1',
			'::ffff:192.0.2.128.5',
			'::ffff:999.0.2.1',
			'::ffff:192.0.2',
			'::12345',
			'fe80::1%eth0',
		]) {
			expect(pgHost(host), host).toBe(false);
		}
	});

	// Without an explicit `sslrootcert` a verifying sslmode resolves against
	// `~/.postgresql/root.crt`, which the sandbox image does not ship, so such a
	// default cannot reach ANY server — publicly trusted or not.
	it('postgres: the default names a trust source, so it can verify a publicly trusted server', () => {
		const parse = (ssl: unknown) =>
			postgres.configSchema.parse({ ...(FIXTURES.postgres as object), ssl });
		const params = (config: unknown) =>
			new URL(postgres.render(input(config, postgres)).env?.MARIMOHUB_PG_PROD_URL ?? '')
				.searchParams;

		const byDefault = params(parse(undefined));
		expect(byDefault.get('sslmode')).toBe('verify-full');
		expect(byDefault.get('sslrootcert')).toBe('/etc/ssl/certs/ca-certificates.crt');
		expect(params(parse({ mode: 'verify-ca' })).get('sslrootcert')).toBe(
			'/etc/ssl/certs/ca-certificates.crt',
		);

		// Non-verifying modes ignore sslrootcert; leaving it off keeps their DSN
		// byte-identical to what a v1 boolean config rendered.
		for (const mode of ['disable', 'prefer', 'require'] as const) {
			expect(params(parse({ mode })).get('sslmode'), mode).toBe(mode);
			expect(params(parse({ mode })).get('sslrootcert'), mode).toBeNull();
		}

		const defaultDescriptor = JSON.parse(
			postgres
				.render(input(parse(undefined), postgres))
				.files?.find(({ path }) => path === 'postgres/prod.json')?.content ?? '',
		) as { ssl: Record<string, unknown> };
		// The DSN and the JSON descriptor are read by the same notebook code.
		expect(defaultDescriptor.ssl).toEqual({
			mode: 'verify-full',
			ca_path: '/etc/ssl/certs/ca-certificates.crt',
		});
		// The image's bundle is referenced, never copied into the sandbox.
		expect(
			postgres.render(input(parse(undefined), postgres)).files?.map(({ path }) => path),
		).toEqual(['postgres/prod.json']);
	});

	it('postgres: a custom CA overrides the system trust store and lands outside the workspace', () => {
		const config = postgres.configSchema.parse({
			...(FIXTURES.postgres as object),
			ssl: { mode: 'verify-full', ca_bundle: 'CA' },
		});
		const withCa = postgres.render(input(config, postgres));
		const caPath = `${INTEGRATIONS_DIR}/postgres/prod-ca.pem`;
		expect(new URL(withCa.env?.MARIMOHUB_PG_PROD_URL ?? '').searchParams.get('sslrootcert')).toBe(
			caPath,
		);
		expect(withCa.files?.find(({ path }) => path === 'postgres/prod-ca.pem')?.content).toBe('CA');
		const descriptor = JSON.parse(
			withCa.files?.find(({ path }) => path === 'postgres/prod.json')?.content ?? '',
		) as { ssl: Record<string, unknown> };
		expect(descriptor.ssl).toEqual({ mode: 'verify-full', ca_path: caPath });
	});

	// The default names Debian's bundle because the images built here are Debian,
	// but an operator may run any base image and the `local` backend runs on the
	// developer's own machine — neither is guaranteed to keep a bundle there.
	it('postgres: the trust store path is overridable without pasting a CA bundle', () => {
		const config = postgres.configSchema.parse({
			...(FIXTURES.postgres as object),
			ssl: { mode: 'verify-full', ca_path: '/etc/pki/tls/certs/ca-bundle.crt' },
		});
		const out = postgres.render(input(config, postgres));
		expect(new URL(out.env?.MARIMOHUB_PG_PROD_URL ?? '').searchParams.get('sslrootcert')).toBe(
			'/etc/pki/tls/certs/ca-bundle.crt',
		);
		const descriptor = JSON.parse(
			out.files?.find(({ path }) => path === 'postgres/prod.json')?.content ?? '',
		) as { ssl: Record<string, unknown> };
		expect(descriptor.ssl).toEqual({
			mode: 'verify-full',
			ca_path: '/etc/pki/tls/certs/ca-bundle.crt',
		});
		// Naming a path copies nothing into the session.
		expect(out.files?.map(({ path }) => path)).toEqual(['postgres/prod.json']);
	});

	it('postgres: rejects an ambiguous or unusable trust source', () => {
		const parse = (ssl: unknown) =>
			postgres.configSchema.parse({ ...(FIXTURES.postgres as object), ssl });
		expect(() =>
			postgres.validate?.(parse({ mode: 'verify-full', ca_bundle: 'CA', ca_path: '/ca.pem' })),
		).toThrow(/only one/i);
		for (const ca_path of ['ca.pem', 'relative/ca.pem', '/etc/../ca.pem']) {
			expect(() => postgres.validate?.(parse({ mode: 'verify-ca', ca_path })), ca_path).toThrow(
				ValidationError,
			);
		}
		expect(() =>
			postgres.validate?.(parse({ mode: 'verify-full', ca_path: '/etc/ssl/cert.pem' })),
		).not.toThrow();
		expect(() => postgres.validate?.(parse(undefined))).not.toThrow();
	});

	it('postgres: the v1 boolean ssl flag migrates to its exact libpq mode', () => {
		const migrate = (ssl: unknown) =>
			postgres.migrate?.({ ...(FIXTURES.postgres as object), ssl }, 1) as { ssl: unknown };
		expect(migrate(true).ssl).toEqual({ mode: 'require' });
		// v1 `false` emitted no sslmode at all, i.e. libpq's `prefer`.
		expect(migrate(false).ssl).toEqual({ mode: 'prefer' });
		expect(migrate(undefined).ssl).toEqual({ mode: 'require' });
		expect(() => postgres.configSchema.parse(migrate(true))).not.toThrow();

		// The verify-full default is for NEW integrations only: a migrated config
		// picks up neither the stricter mode nor the system trust store, so an
		// existing connection keeps working exactly as it did.
		for (const stored of [true, false, undefined]) {
			const config = postgres.configSchema.parse(migrate(stored));
			const url = new URL(
				postgres.render(input(config, postgres)).env?.MARIMOHUB_PG_PROD_URL ?? '',
			);
			expect(url.searchParams.get('sslmode'), String(stored)).toBe(
				stored === false ? 'prefer' : 'require',
			);
			expect(url.searchParams.get('sslrootcert'), String(stored)).toBeNull();
		}
	});

	it('trino: basic auth rides the URL; auth "none" passes the principal email through', () => {
		const basic = trino.render(input(FIXTURES.trino, trino));
		expect(basic.env?.MARIMOHUB_TRINO_PROD_URL).toBe(
			'trino://svc:pw@trino.internal:443/hive?http_scheme=https',
		);
		expect(basic.env?.MARIMOHUB_TRINO_PROD_AUTH_USER).toBe('svc');
		expect(basic.env?.MARIMOHUB_TRINO_PROD_PASSWORD).toBe('pw');

		const passthrough = trino.render(
			input({ host: 'trino.internal', auth: { method: 'none' } }, trino),
		);
		expect(passthrough.env?.MARIMOHUB_TRINO_PROD_USER).toBe('ada@example.com');
		expect(passthrough.env?.MARIMOHUB_TRINO_PROD_PASSWORD).toBeUndefined();
	});

	it('trino: renders documented auth, TLS, session, and client options', () => {
		const config = trino.configSchema.parse({
			host: 'trino.internal',
			port: 8443,
			user: 'query-user',
			auth: { method: 'jwt', token: 'jwt-token' },
			tls: { verification: 'custom_ca', ca_bundle: 'CA' },
			default_catalog: 'iceberg',
			default_schema: 'analytics',
			source: 'marimohub',
			session_properties: { query_max_run_time: '1h' },
			roles: { iceberg: 'analyst' },
			client_tags: [{ value: 'notebook' }],
			http_headers: [{ name: 'X-Trace', value: 'trace-secret' }],
			extra_credentials: [{ name: 'lake.password', value: 'extra-secret' }],
			timezone: 'America/New_York',
			encoding: [{ value: 'json+zstd' }, { value: 'json' }],
			max_attempts: 5,
			request_timeout_seconds: 30,
			heartbeat_interval_seconds: 10,
			isolation_level: 'REPEATABLE_READ',
			legacy_primitive_types: true,
			legacy_prepared_statements: false,
		});
		const out = trino.render(input(config, trino));
		const url = new URL(out.env?.MARIMOHUB_TRINO_PROD_URL ?? '');
		expect(url.searchParams.get('access_token')).toBe('jwt-token');
		expect(JSON.parse(url.searchParams.get('session_properties') ?? '{}')).toEqual({
			query_max_run_time: '1h',
		});
		expect(JSON.parse(url.searchParams.get('roles') ?? '{}')).toEqual({ iceberg: 'analyst' });
		expect(JSON.parse(url.searchParams.get('verify') ?? 'null')).toBe(
			`${INTEGRATIONS_DIR}/trino/prod-ca.pem`,
		);
		expect(out.env).toMatchObject({
			MARIMOHUB_TRINO_PROD_TOKEN: 'jwt-token',
			MARIMOHUB_TRINO_PROD_HTTP_HEADER_0: 'trace-secret',
			MARIMOHUB_TRINO_PROD_EXTRA_CREDENTIAL_0: 'extra-secret',
		});
		const descriptor = JSON.parse(
			out.files?.find(({ path }) => path === 'trino/prod.json')?.content ?? '',
		) as Record<string, unknown>;
		expect(descriptor).toMatchObject({
			http_scheme: 'https',
			user: 'query-user',
			timezone: 'America/New_York',
			encoding: ['json+zstd', 'json'],
			max_attempts: 5,
			request_timeout: 30,
			heartbeat_interval: 10,
			isolation_level: 'REPEATABLE_READ',
		});
		expect(JSON.stringify(descriptor)).not.toContain('jwt-token');
		expect(out.files?.map(({ path }) => path)).toContain('trino/prod-ca.pem');
	});

	it('trino: certificate auth material stays outside the workspace', () => {
		const config = trino.configSchema.parse({
			host: 'trino.internal',
			auth: {
				method: 'certificate',
				client_certificate: 'CERT',
				client_key: 'KEY',
			},
		});
		const out = trino.render(input(config, trino));
		expect(out.files?.map(({ path }) => path)).toEqual([
			'trino/prod-client.crt',
			'trino/prod-client.key',
			'trino/prod.json',
		]);
		const url = new URL(out.env?.MARIMOHUB_TRINO_PROD_URL ?? '');
		expect(url.searchParams.get('cert')).toBe(`${INTEGRATIONS_DIR}/trino/prod-client.crt`);
		expect(url.searchParams.get('key')).toBe(`${INTEGRATIONS_DIR}/trino/prod-client.key`);
	});

	it('trino: renders Kerberos and validates GSSAPI client options', () => {
		const kerberos = trino.render(
			input(
				{
					host: 'trino.internal',
					auth: {
						method: 'kerberos',
						krb5_config: '[libdefaults]\n default_realm = EXAMPLE.COM',
						service_name: 'trino',
						hostname_override: 'trino.example.com',
						principal: 'ada@EXAMPLE.COM',
						force_preemptive: true,
						delegate: true,
					},
					tls: { verification: 'custom_ca', ca_bundle: 'CA' },
				},
				trino,
			),
		);
		const descriptor = JSON.parse(
			kerberos.files?.find(({ path }) => path === 'trino/prod.json')?.content ?? '',
		) as { auth: Record<string, unknown> };
		expect(descriptor.auth).toMatchObject({
			method: 'kerberos',
			config: `${INTEGRATIONS_DIR}/trino/prod-krb5.conf`,
			service_name: 'trino',
			hostname_override: 'trino.example.com',
			mutual_authentication: 'required',
			force_preemptive: true,
			principal: 'ada@EXAMPLE.COM',
			delegate: true,
			ca_bundle: `${INTEGRATIONS_DIR}/trino/prod-ca.pem`,
		});
		expect(kerberos.files?.map(({ path }) => path)).toContain('trino/prod-krb5.conf');

		const gssapi = trino.configSchema.parse({
			host: 'trino.internal',
			auth: { method: 'gssapi', service_name: 'trino' },
		});
		expect(() => trino.validate?.(gssapi)).toThrow(/hostname_override/);
	});

	it('trino rejects insecure auth and duplicate or reserved extensibility fields', () => {
		const parse = (patch: Record<string, unknown>) =>
			trino.configSchema.parse({
				host: 'trino.internal',
				auth: { method: 'none' },
				...patch,
			});
		expect(() =>
			trino.validate?.(
				parse({
					http_scheme: 'http',
					auth: { method: 'jwt', token: 'token' },
				}),
			),
		).toThrow(/HTTPS/);
		expect(() => parse({ client_tags: [{ value: 'batch' }, { value: 'batch' }] })).toThrow(
			/Duplicate client tag/,
		);
		expect(() =>
			trino.validate?.(
				parse({
					http_headers: [
						{ name: 'X-Trace', value: 'one' },
						{ name: 'x-trace', value: 'two' },
					],
				}),
			),
		).toThrow(/Duplicate/);
		expect(() =>
			trino.validate?.(parse({ http_headers: [{ name: 'Authorization', value: 'plain-secret' }] })),
		).toThrow(/reserved or managed/);
		expect(() =>
			trino.validate?.(parse({ http_headers: [{ name: 'X-Trino-User', value: 'other' }] })),
		).toThrow(/reserved or managed/);
		expect(() =>
			trino.validate?.(parse({ encoding: [{ value: 'json' }, { value: 'json' }] })),
		).toThrow(/Duplicate spooling encoding/);
	});

	it('trino publishes client-tag value uniqueness', () => {
		const properties = defaultRegistry().describe('trino').json_schema.properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(properties.client_tags['x-unique-by']).toBe('value');
	});

	it('trino rejects invalid header names and line breaks before rendering', () => {
		expect(
			trino.configSchema.safeParse({
				...(FIXTURES.trino as object),
				http_headers: [{ name: 'Bad Header', value: 'value' }],
			}).success,
		).toBe(false);
		const config = trino.configSchema.parse({
			...(FIXTURES.trino as object),
			http_headers: [{ name: 'X-Trace', value: 'safe\r\nInjected: true' }],
		});
		expect(() => trino.render(input(config, trino))).toThrow(/line break/);
	});

	it('pyspark: renders a Spark Connect URL and SparkSession config', () => {
		const config = pyspark.configSchema.parse({
			host: 'spark.internal',
			port: 15003,
			auth: { method: 'token', token: 'spark-token' },
			user_id: 'ada',
			user_agent: 'marimohub',
			app_name: 'analytics',
			metadata: [{ name: 'x-project', value: 'project-value' }],
			spark_config: { 'spark.sql.session.timeZone': 'UTC' },
			secret_spark_config: [{ name: 'spark.hadoop.fs.s3a.secret.key', value: 's3-secret' }],
		});
		const out = pyspark.render(input(config, pyspark));
		const remote = out.env?.MARIMOHUB_PYSPARK_PROD_REMOTE ?? '';
		expect(remote).toContain('sc://spark.internal:15003/;use_ssl=true');
		expect(remote).toContain('token=spark-token');
		expect(remote).toContain('user_id=ada');
		expect(remote).toContain('x-project=project-value');
		expect(out.env?.MARIMOHUB_PYSPARK_PROD_TOKEN).toBe('spark-token');
		const descriptor = JSON.parse(out.files?.[0]?.content ?? '') as Record<string, unknown>;
		expect(descriptor).toMatchObject({
			remote_env: 'MARIMOHUB_PYSPARK_PROD_REMOTE',
			app_name: 'analytics',
			spark_config: {
				'spark.sql.session.timeZone': 'UTC',
				'spark.hadoop.fs.s3a.secret.key': 's3-secret',
			},
		});
	});

	it('pyspark rejects insecure tokens, reserved metadata, and plaintext credential config', () => {
		const parse = (patch: Record<string, unknown>) =>
			pyspark.configSchema.parse({
				host: 'spark.internal',
				...patch,
			});
		expect(() =>
			pyspark.validate?.(parse({ use_ssl: false, auth: { method: 'token', token: 'secret' } })),
		).toThrow(/requires TLS/);
		expect(() =>
			pyspark.validate?.(parse({ metadata: [{ name: 'token', value: 'secret' }] })),
		).toThrow(/typed field/);
		expect(() =>
			pyspark.validate?.(
				parse({ spark_config: { 'spark.hadoop.fs.s3a.secret.key': 'plain-secret' } }),
			),
		).toThrow(/secret Spark config/);
		// Spark property names use `_` as a word separator as freely as `.`/`-`.
		for (const key of [
			'api_key',
			'spark.myservice.access_key',
			'spark.myservice.private_key',
			'spark.myservice.account_key',
		]) {
			expect(
				() => pyspark.validate?.(parse({ spark_config: { [key]: 'plain-secret' } })),
				key,
			).toThrow(/secret Spark config/);
		}
		expect(() =>
			pyspark.validate?.(parse({ spark_config: { 'spark.sql.shuffle.partitions': '8' } })),
		).not.toThrow();
	});

	it('iceberg_rest: emits a PyIceberg catalog block for load_catalog(name)', () => {
		const out = icebergRest.render(input(FIXTURES.iceberg_rest, icebergRest, 'lake-house'));
		expect(out.env).toEqual({ PYICEBERG_HOME: INTEGRATIONS_DIR });
		const catalog = renderedCatalog(out, 'lake-house');
		expect(catalog).toMatchObject({
			type: 'rest',
			uri: 'https://catalog.internal/api/catalog',
			warehouse: 'wh',
			auth: {
				type: 'oauth2',
				oauth2: {
					client_id: 'cid',
					client_secret: 'csec',
					token_url: 'https://idp.internal/token',
					scope: 'catalog',
				},
			},
			's3.region': 'us-east-1',
			'header.X-Iceberg-Access-Delegation': 'vended-credentials',
			'snapshot-loading-mode': 'all',
			'rest-metrics-reporting-enabled': 'true',
			'scan-planning-mode': 'client',
		});
		const descriptor = JSON.parse(out.files?.[0]?.content ?? '') as Record<string, unknown>;
		expect(descriptor.catalog_name).toBe('lake-house');
		expect(JSON.stringify(descriptor)).not.toContain('csec');
	});

	it('iceberg_rest binds SQL values and formats identifiers', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			warehouse: "lake'house",
			auth: { method: 'bearer_token', token: "tok'en" },
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				region: 'us-east-1',
				credentials: {
					method: 'static',
					access_key_id: 'access-key',
					secret_access_key: 'secret-key',
				},
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
			access_delegation: 'none',
		});
		const programs = icebergPreviewPrograms(config, { namespace: ['sales"archive'] });

		expect(programs?.duckdbWasm).toMatchObject({ requires: ['iceberg-http'] });
		expect(programs?.duckdbWasm?.setup[2]?.text).toContain("URL_STYLE 'path'");
		const attach = programs?.duckdbWasm?.setup.at(-1);
		expect(attach?.text).toContain("ATTACH 'lake''house'");
		expect(attach?.text).toContain('ENDPOINT ?');
		expect(attach?.text).not.toContain('WAREHOUSE');
		expect(attach?.text).toContain('TOKEN ?');
		expect(attach?.text).not.toContain("tok'en");
		expect(attach?.params).toEqual([
			'https://catalog.example.com/api',
			'marimohub-parent-broker',
			'none',
		]);
		expect(programs?.duckdbWasm?.httpAccess).toMatchObject({
			catalog: { authorization: "Bearer tok'en" },
			storage: {
				urlStyle: 'path',
				credentials: { method: 'static', accessKeyId: 'access-key', secretAccessKey: 'secret-key' },
			},
		});
		expect(programs?.duckdbWasm?.query).toEqual({
			text: expect.stringContaining('"sales""archive"."orders" LIMIT ?'),
			params: [20],
		});
		expect(programs?.python?.maxRows).toBe(20);
		expect(programs?.python?.input).toMatchObject({
			integration_name: 'lake',
			namespace: ['sales"archive'],
			table: 'orders',
			limit: 20,
		});
	});

	it('iceberg_rest keeps OAuth2 client credentials in the parent broker capability', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			warehouse: 'lake',
			auth: {
				method: 'oauth2_client_credentials',
				token_endpoint: 'https://identity.example.com/oauth/token',
				client_id: 'client-id',
				client_secret: 'client-secret',
				scope: 'PRINCIPAL_ROLE:ALL table.read',
				refresh_margin_seconds: 30,
				expires_in_seconds: 300,
			},
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				credentials: {
					method: 'static',
					access_key_id: 'access-key',
					secret_access_key: 'storage-secret',
				},
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
			access_delegation: 'none',
		});
		const programs = icebergPreviewPrograms(config);
		const plan = icebergRest.query?.plan({
			config,
			integration: {
				id: createIntegrationId(),
				name: 'lake',
				kind: 'iceberg_rest',
				version: 1,
			},
		});
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		expect(programs?.duckdbWasm?.setup.at(-1)?.params).toEqual([
			'https://catalog.example.com/api',
			'marimohub-parent-broker',
			'none',
		]);
		expect(programs?.duckdbWasm?.httpAccess).toMatchObject({
			kind: 'iceberg-rest',
			catalog: {
				url: 'https://catalog.example.com/api',
				oauth2: {
					tokenEndpoint: 'https://identity.example.com/oauth/token',
					clientId: 'client-id',
					clientSecret: 'client-secret',
					scope: 'PRINCIPAL_ROLE:ALL table.read',
					refreshMarginSeconds: 30,
					fallbackExpiresInSeconds: 300,
				},
			},
		});
		expect(JSON.stringify(programs?.duckdbWasm?.setup)).not.toContain('client-id');
		expect(JSON.stringify(programs?.duckdbWasm?.setup)).not.toContain('client-secret');
		expect(plan?.httpAccess).toEqual(programs?.duckdbWasm?.httpAccess);
	});

	it.each([
		['Polaris', { method: 'bearer_token', token: 'catalog-token' } as const],
		['Lakekeeper', { method: 'none' } as const],
	])('iceberg_rest plans bounded vended S3 for %s-style catalogs', (_provider, auth) => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/iceberg',
			warehouse: 'production',
			auth,
			storage: {
				scheme: 'catalog',
				vended_s3: {
					endpoint: 'https://s3.us-east-1.amazonaws.com',
					region: 'us-east-1',
					allowed_locations: [{ bucket: 'warehouse', prefix: '/production/' }],
				},
			},
			access_delegation: 'vended_credentials',
		});
		const checks = icebergRest.query?.readiness?.(config) ?? [];
		const programs = icebergPreviewPrograms(config);
		const access = programs?.duckdbWasm?.httpAccess;

		expect(checks.every((check) => check.ready)).toBe(true);
		for (const id of [
			's3-endpoint',
			's3-endpoint-origin',
			's3-basic-options',
			's3-credentials',
			's3-read-locations',
		]) {
			expect(checks.map((check) => check.id)).not.toContain(id);
		}
		expect(programs?.duckdbWasm?.requires).toEqual(['iceberg-http', 'vended-s3-routes']);
		expect(programs?.duckdbWasm?.setup[2]).toMatchObject({
			text: expect.stringContaining("KEY_ID 'marimohub-parent-broker'"),
			params: ['us-east-1', 's3.us-east-1.amazonaws.com', true],
		});
		expect(access?.kind).toBe('iceberg-rest');
		expect(access?.kind === 'iceberg-rest' ? access.storage : undefined).toEqual({
			kind: 'vended-s3',
			endpoint: 'https://s3.us-east-1.amazonaws.com',
			region: 'us-east-1',
			urlStyle: 'path',
			allowedLocations: [{ bucket: 'warehouse', prefix: 'production' }],
		});
	});

	it('iceberg_rest keeps the insecure OAuth transport override for bounded vended S3', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/iceberg',
			allow_insecure_transport: true,
			auth: {
				method: 'oauth2_client_credentials',
				token_endpoint: 'http://identity.example.com/oauth/token',
				client_id: 'client-id',
				client_secret: 'client-secret',
			},
			storage: {
				scheme: 'catalog',
				vended_s3: {
					endpoint: 'https://objects.example.com',
					allowed_locations: [{ bucket: 'warehouse', prefix: 'production' }],
				},
			},
			access_delegation: 'vended_credentials',
		});
		const programs = icebergPreviewPrograms(config);

		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		expect(programs?.duckdbWasm?.httpAccess).toMatchObject({
			kind: 'iceberg-rest',
			allowInsecureTransport: true,
			catalog: {
				oauth2: { tokenEndpoint: 'http://identity.example.com/oauth/token' },
			},
			storage: { kind: 'vended-s3' },
		});
	});

	it('iceberg_rest accepts overlapping and bucket-root vended S3 bounds', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/iceberg',
			auth: { method: 'none' },
			storage: {
				scheme: 'catalog',
				vended_s3: {
					endpoint: 'https://objects.example.com',
					allowed_locations: [
						{ bucket: 'warehouse', prefix: '' },
						{ bucket: 'warehouse', prefix: '/production/' },
						{ bucket: 'warehouse', prefix: 'production/tables' },
					],
				},
			},
		});

		expect(config.storage).toMatchObject({
			vended_s3: {
				allowed_locations: [
					{ bucket: 'warehouse', prefix: '' },
					{ bucket: 'warehouse', prefix: 'production' },
					{ bucket: 'warehouse', prefix: 'production/tables' },
				],
			},
		});
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
	});

	it.each([
		{},
		{ endpoint: '', allowed_locations: [] },
		{ endpoint: '', region: 'us-east-1', force_virtual_addressing: false, allowed_locations: [] },
	])('iceberg_rest ignores an empty vended S3 form block: %j', (vendedS3) => {
		for (const uri of [
			'https://catalog.cloudflarestorage.com/account-id/warehouse',
			'https://catalog.example.com/iceberg',
		]) {
			const base = { uri, auth: { method: 'bearer_token', token: 'catalog-token' } };
			const withoutBlock = icebergRest.configSchema.parse({
				...base,
				storage: { scheme: 'catalog' },
			});
			const config = icebergRest.configSchema.parse({
				...base,
				storage: { scheme: 'catalog', vended_s3: vendedS3 },
			});

			expect(config).toStrictEqual(withoutBlock);
			expect(() => icebergRest.validate?.(config)).not.toThrow();
			expect(icebergRest.query?.readiness?.(config)).toEqual(
				icebergRest.query?.readiness?.(withoutBlock),
			);
		}
	});

	it('iceberg_rest accepts an empty vended S3 block with a retained secret', () => {
		const registry = defaultRegistry();
		const parsed = parseAuthoringWithPlaceholders({
			schema: icebergRest.configSchema,
			paths: registry.secretPathsOf('iceberg_rest'),
			authoring: {
				uri: 'https://catalog.cloudflarestorage.com/account-id/warehouse',
				auth: { method: 'bearer_token', token: { $secret: { kind: 'managed', set: true } } },
				storage: {
					scheme: 'catalog',
					vended_s3: {
						endpoint: '',
						region: 'us-east-1',
						force_virtual_addressing: false,
						allowed_locations: [],
					},
				},
			},
		});
		const config = icebergRest.configSchema.parse(parsed);
		expect(config.storage).toStrictEqual({ scheme: 'catalog' });
		expect(() => icebergRest.validate?.(config)).not.toThrow();
		expect(icebergRest.query?.readiness?.(config).every((check) => check.ready)).toBe(true);
	});

	it.each([
		['an unknown field', { endpoint: '', allowed_locations: [], unexpected: true }],
		['a non-default region', { endpoint: '', region: 'eu-west-1', allowed_locations: [] }],
		['missing storage bounds', { endpoint: 'https://objects.example.com', allowed_locations: [] }],
		[
			'an endpoint path',
			{
				endpoint: 'https://objects.example.com/storage',
				allowed_locations: [{ bucket: 'warehouse', prefix: '' }],
			},
		],
		[
			'an insecure endpoint',
			{
				endpoint: 'http://objects.example.com',
				allowed_locations: [{ bucket: 'warehouse', prefix: '' }],
			},
		],
		[
			'an IPv4 virtual-host endpoint',
			{
				endpoint: 'https://192.0.2.10',
				force_virtual_addressing: true,
				allowed_locations: [{ bucket: 'warehouse', prefix: '' }],
			},
		],
		[
			'an IPv6 virtual-host endpoint',
			{
				endpoint: 'https://[2001:db8::1]',
				force_virtual_addressing: true,
				allowed_locations: [{ bucket: 'warehouse', prefix: '' }],
			},
		],
		[
			'a malformed bucket',
			{
				endpoint: 'https://objects.example.com',
				allowed_locations: [{ bucket: 'Warehouse_name', prefix: '' }],
			},
		],
		[
			'an encoded separator',
			{
				endpoint: 'https://objects.example.com',
				allowed_locations: [{ bucket: 'warehouse', prefix: 'safe%2Fprivate' }],
			},
		],
		[
			'a backslash',
			{
				endpoint: 'https://objects.example.com',
				allowed_locations: [{ bucket: 'warehouse', prefix: 'safe\\private' }],
			},
		],
		[
			'a dot segment',
			{
				endpoint: 'https://objects.example.com',
				allowed_locations: [{ bucket: 'warehouse', prefix: 'safe/../private' }],
			},
		],
		[
			'an encoded dot segment',
			{
				endpoint: 'https://objects.example.com',
				allowed_locations: [{ bucket: 'warehouse', prefix: 'safe/%2e%2e/private' }],
			},
		],
	])('iceberg_rest rejects vended S3 configuration with %s', (_case, vendedS3) => {
		expect(
			icebergRest.configSchema.safeParse({
				uri: 'https://catalog.example.com/iceberg',
				auth: { method: 'none' },
				storage: { scheme: 'catalog', vended_s3: vendedS3 },
			}).success,
		).toBe(false);
	});

	it('iceberg_rest accepts path-style vended S3 with an IP endpoint', () => {
		expect(
			icebergRest.configSchema.safeParse({
				uri: 'https://catalog.example.com/iceberg',
				auth: { method: 'none' },
				storage: {
					scheme: 'catalog',
					vended_s3: {
						endpoint: 'https://192.0.2.10',
						allowed_locations: [{ bucket: 'warehouse', prefix: '' }],
					},
				},
			}).success,
		).toBe(true);
	});

	it.each(['none', 'remote_signing', 'both'] as const)(
		'iceberg_rest blocks bounded vended S3 with %s delegation',
		(accessDelegation) => {
			const config = icebergRest.configSchema.parse({
				uri: 'https://catalog.example.com/iceberg',
				auth: { method: 'none' },
				storage: {
					scheme: 'catalog',
					vended_s3: {
						endpoint: 'https://objects.example.com',
						allowed_locations: [{ bucket: 'warehouse', prefix: 'production' }],
					},
				},
				access_delegation: accessDelegation,
			});

			expect(icebergRest.query?.readiness?.(config)).toContainEqual(
				expect.objectContaining({ id: 'no-access-delegation', ready: false }),
			);
			expect(icebergRest.preview?.available(config)).toEqual({
				ok: true,
				programs: { python: true },
			});
		},
	);

	it('iceberg_rest reports a missing vended S3 boundary before generic S3 readiness', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/iceberg',
			auth: { method: 'none' },
			storage: { scheme: 'catalog' },
		});
		const checks = icebergRest.query?.readiness?.(config) ?? [];

		expect(checks.find((check) => !check.ready)).toMatchObject({
			id: 'vended-s3-boundary',
			field: 'storage.vended_s3.allowed_locations',
		});
		expect(checks.map((check) => check.id)).not.toContain('s3-credentials');
	});

	it('iceberg_rest supports R2 Data Catalog with a bearer token and vended credentials', () => {
		const uri = 'https://catalog.cloudflarestorage.com/account-id/warehouse';
		const config = icebergRest.configSchema.parse({
			uri,
			auth: { method: 'bearer_token', token: 'catalog-token' },
			storage: { scheme: 'catalog' },
		});
		const checks = icebergRest.query?.readiness?.(config) ?? [];
		const programs = icebergPreviewPrograms(config);
		const integration = {
			id: createIntegrationId(),
			name: 'lake',
			kind: 'iceberg_rest',
			version: 1,
		} as const;
		const plan = icebergRest.query?.plan({ config, integration });

		expect(checks.every((check) => check.ready)).toBe(true);
		const ids = checks.map((check) => check.id);
		for (const id of [
			's3-endpoint',
			's3-endpoint-origin',
			's3-virtual-host-endpoint',
			's3-basic-options',
			's3-credentials',
			's3-read-locations',
			's3-virtual-host-buckets',
		]) {
			expect(ids).not.toContain(id);
		}
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		expect(programs?.duckdbWasm?.setup).toHaveLength(3);
		expect(programs?.duckdbWasm?.setup[2]).toEqual({
			text: expect.stringContaining("ATTACH 'account-id_warehouse'"),
			params: [uri, 'marimohub-parent-broker', 'vended_credentials'],
		});
		expect(programs?.duckdbWasm?.cleanup).toEqual([{ text: expect.stringMatching(/^DETACH /) }]);
		expect(programs?.duckdbWasm?.httpAccess).toEqual({
			kind: 'iceberg-rest',
			catalog: { url: uri, authorization: 'Bearer catalog-token' },
			storage: {
				kind: 'r2-catalog',
				endpoint: 'https://account-id.r2.cloudflarestorage.com',
				bucket: 'warehouse',
			},
		});
		expect(plan).toMatchObject({
			setup: [
				{ text: 'LOAD iceberg' },
				{ text: 'LOAD httpfs' },
				{ params: [uri, 'marimohub-parent-broker', 'vended_credentials'] },
			],
			cleanup: [{ text: 'DETACH "lake"' }],
			httpAccess: programs?.duckdbWasm?.httpAccess,
		});
	});

	it('iceberg_rest supports the bucket-scoped R2 catalog URL form', () => {
		const uri = 'https://account-id.r2.cloudflarestorage.com/iceberg/warehouse';
		const config = icebergRest.configSchema.parse({
			uri,
			auth: { method: 'bearer_token', token: 'catalog-token' },
			storage: { scheme: 'catalog' },
		});
		const programs = icebergPreviewPrograms(config);

		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		expect(programs?.duckdbWasm?.setup.at(-1)).toEqual({
			text: expect.stringContaining("ATTACH 'warehouse'"),
			params: [uri, 'marimohub-parent-broker', 'vended_credentials'],
		});
		const access = programs?.duckdbWasm?.httpAccess;
		expect(access?.kind).toBe('iceberg-rest');
		expect(access?.kind === 'iceberg-rest' ? access.storage : undefined).toEqual({
			kind: 'r2-catalog',
			endpoint: 'https://account-id.r2.cloudflarestorage.com',
			bucket: 'warehouse',
		});
	});

	it('iceberg_rest rejects overlapping account-scoped R2 catalog and storage routes', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://account-id.r2.cloudflarestorage.com/iceberg/iceberg',
			auth: { method: 'bearer_token', token: 'catalog-token' },
			storage: { scheme: 'catalog' },
		});
		const checks = icebergRest.query?.readiness?.(config) ?? [];
		const failed = checks.find((check) => check.id === 'r2-route-separation');

		expect(failed).toMatchObject({
			ready: false,
			field: 'uri',
			label: 'Use the catalog.cloudflarestorage.com R2 catalog URI',
		});
		expect(icebergRest.query?.available(config)).toEqual({ ok: false, reason: failed?.reason });
		expect(icebergRest.preview?.available(config)).toEqual({
			ok: true,
			programs: { python: true },
		});
		expect(() =>
			icebergRest.query?.plan({
				config,
				integration: {
					id: createIntegrationId(),
					name: 'lake',
					kind: 'iceberg_rest',
					version: 1,
				},
			}),
		).toThrow(ValidationError);
	});

	it('iceberg_rest supports an iceberg bucket through the separate catalog host', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.cloudflarestorage.com/account-id/iceberg',
			auth: { method: 'bearer_token', token: 'catalog-token' },
			storage: { scheme: 'catalog' },
		});
		const programs = icebergPreviewPrograms(config);

		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		const access = programs?.duckdbWasm?.httpAccess;
		expect(access?.kind).toBe('iceberg-rest');
		expect(access?.kind === 'iceberg-rest' ? access.storage : undefined).toEqual({
			kind: 'r2-catalog',
			endpoint: 'https://account-id.r2.cloudflarestorage.com',
			bucket: 'iceberg',
		});
	});

	it.each([
		['a non-R2 catalog', 'https://catalog.example.com/account-id/warehouse'],
		['an insecure catalog', 'http://catalog.cloudflarestorage.com/account-id/warehouse'],
		['a catalog with a port', 'https://catalog.cloudflarestorage.com:8443/account-id/warehouse'],
		['a catalog with a query', 'https://catalog.cloudflarestorage.com/account-id/warehouse?x=1'],
		['a catalog with a fragment', 'https://catalog.cloudflarestorage.com/account-id/warehouse#x'],
		['a missing bucket', 'https://catalog.cloudflarestorage.com/account-id'],
		['an extra path segment', 'https://catalog.cloudflarestorage.com/account-id/warehouse/extra'],
		['a doubled path separator', 'https://catalog.cloudflarestorage.com/account-id//warehouse'],
		[
			'an encoded account separator',
			'https://catalog.cloudflarestorage.com/account%2Fid/warehouse',
		],
		[
			'an encoded bucket separator',
			'https://catalog.cloudflarestorage.com/account-id/ware%5Chouse',
		],
		['an uppercase bucket', 'https://catalog.cloudflarestorage.com/account-id/Warehouse'],
		[
			'a bucket containing a space',
			'https://catalog.cloudflarestorage.com/account-id/ware%20house',
		],
		[
			'a bucket containing a question mark',
			'https://catalog.cloudflarestorage.com/account-id/ware%3Fhouse',
		],
		[
			'a bucket with a leading hyphen',
			'https://catalog.cloudflarestorage.com/account-id/-warehouse',
		],
		[
			'a bucket with a trailing hyphen',
			'https://catalog.cloudflarestorage.com/account-id/warehouse-',
		],
		[
			'a bucket shorter than three characters',
			'https://catalog.cloudflarestorage.com/account-id/ab',
		],
		[
			'a bucket longer than 63 characters',
			`https://catalog.cloudflarestorage.com/account-id/${'a'.repeat(64)}`,
		],
		[
			'an account hostname with a leading hyphen',
			'https://-account.r2.cloudflarestorage.com/iceberg/warehouse',
		],
		[
			'an account hostname with a trailing hyphen',
			'https://account-.r2.cloudflarestorage.com/iceberg/warehouse',
		],
		['a lookalike host', 'https://catalog.cloudflarestorage.com.example.test/account-id/warehouse'],
	])('iceberg_rest does not recognize %s as an R2 Data Catalog URL', (_case, uri) => {
		const config = icebergRest.configSchema.parse({
			uri,
			auth: { method: 'bearer_token', token: 'catalog-token' },
			storage: { scheme: 'catalog' },
		});
		const checks = icebergRest.query?.readiness?.(config) ?? [];

		expect(checks).toContainEqual(
			expect.objectContaining({ id: 's3-storage', ready: false, field: 'storage' }),
		);
		expect(icebergRest.query?.available(config).ok).toBe(false);
	});

	it('iceberg_rest rejects embedded catalog credentials at the schema boundary', () => {
		expect(() =>
			icebergRest.configSchema.parse({
				uri: 'https://user@catalog.cloudflarestorage.com/account-id/warehouse',
				auth: { method: 'bearer_token', token: 'catalog-token' },
				storage: { scheme: 'catalog' },
			}),
		).toThrow(/without embedded credentials/);
	});

	it.each([
		[
			'no catalog bearer token',
			{ method: 'none' } as const,
			'vended_credentials' as const,
			'catalog-auth',
		],
		[
			'no vended credentials',
			{ method: 'bearer_token', token: 'catalog-token' } as const,
			'none' as const,
			'no-access-delegation',
		],
		[
			'remote signing',
			{ method: 'bearer_token', token: 'catalog-token' } as const,
			'remote_signing' as const,
			'no-access-delegation',
		],
	])(
		'iceberg_rest rejects R2 Data Catalog configuration with %s',
		(_case, auth, accessDelegation, id) => {
			const config = icebergRest.configSchema.parse({
				uri: 'https://catalog.cloudflarestorage.com/account-id/warehouse',
				auth,
				storage: { scheme: 'catalog' },
				access_delegation: accessDelegation,
			});
			const checks = icebergRest.query?.readiness?.(config) ?? [];
			const failed = checks.find((check) => check.id === id);

			expect(failed?.ready).toBe(false);
			expect(icebergRest.query?.available(config)).toEqual({ ok: false, reason: failed?.reason });
			expect(() =>
				icebergRest.query?.plan({
					config,
					integration: {
						id: createIntegrationId(),
						name: 'lake',
						kind: 'iceberg_rest',
						version: 1,
					},
				}),
			).toThrow(ValidationError);
		},
	);

	it('iceberg_rest plans virtual-hosted S3 through DuckDB and the guarded broker', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				force_virtual_addressing: true,
				anonymous: true,
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
			access_delegation: 'none',
		});
		const programs = icebergPreviewPrograms(config);

		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		expect(programs?.duckdbWasm?.setup[2]?.text).toContain("URL_STYLE 'vhost'");
		const access = programs?.duckdbWasm?.httpAccess;
		const storage = access?.kind === 'iceberg-rest' ? access.storage : undefined;
		expect(storage?.kind).toBe('s3');
		expect(storage?.kind === 's3' ? storage.urlStyle : undefined).toBe('vhost');
	});

	it('iceberg_rest does not classify out-of-range dotted bucket names as IPv4', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				force_virtual_addressing: true,
				anonymous: true,
				broker_read_locations: [{ bucket: '999.999.999.999', prefix: 'tables' }],
			},
			access_delegation: 'none',
		});

		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
	});

	it.each(['warehouse_name', '192.168.0.1'])(
		'iceberg_rest rejects invalid virtual-hosted bucket name %s',
		(bucket) => {
			const config = icebergRest.configSchema.parse({
				uri: 'https://catalog.example.com/api',
				auth: { method: 'none' },
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					force_virtual_addressing: true,
					anonymous: true,
					broker_read_locations: [{ bucket, prefix: 'tables' }],
				},
				access_delegation: 'none',
			});

			expect(icebergRest.query?.available(config)).toEqual({
				ok: false,
				reason: 'virtual-hosted S3 addressing requires DNS-compatible bucket names',
			});
		},
	);

	it('iceberg_rest derives query availability from its complete readiness result', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				anonymous: true,
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		});
		const readyChecks = icebergRest.query?.readiness?.(config) ?? [];
		expect(readyChecks.length).toBeGreaterThan(0);
		expect(readyChecks.every((check) => check.ready)).toBe(true);
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });

		const blocked = {
			...config,
			headers: { 'X-Custom': 'value' },
			extra_properties: { 'rest.custom-option': 'true' },
		};
		const blockedChecks = icebergRest.query?.readiness?.(blocked) ?? [];
		expect(blockedChecks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ label: 'Remove custom headers', field: 'headers', ready: false }),
				expect.objectContaining({
					label: 'Remove extra properties',
					field: 'extra_properties',
					ready: false,
				}),
			]),
		);
		expect(icebergRest.query?.available(blocked)).toEqual({
			ok: false,
			reason: blockedChecks.find((check) => !check.ready)?.reason,
		});
	});

	it('iceberg_rest keeps every remote value bound when optional warehouse is absent', () => {
		const uri = "https://catalog.example.com/a'b";
		const programs = icebergPreviewPrograms(
			{
				uri,
				auth: { method: 'none' },
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
				},
			},
			{
				integrationName: "catalog'name",
				namespace: ['select', 'two.parts'],
				table: 'order"items',
				limit: 1,
			},
		);

		const attach = programs?.duckdbWasm?.setup.at(-1);
		expect(attach).toEqual({
			text: expect.stringContaining("ATTACH 'catalog''name'"),
			params: [uri, 'marimohub-parent-broker', 'none'],
		});
		expect(attach?.text).not.toContain(uri);
		expect(attach?.text).not.toContain('WAREHOUSE');
		expect(programs?.duckdbWasm?.query).toEqual({
			text: expect.stringContaining('"select"."two.parts"."order""items" LIMIT ?'),
			params: [1],
		});
	});

	it.each([
		{ bucket: 'warehouse/private', prefix: 'tables' },
		{ bucket: 'warehouse\\private', prefix: 'tables' },
		{ bucket: '-warehouse', prefix: 'tables' },
		{ bucket: 'warehouse-', prefix: 'tables' },
		{ bucket: 'warehouse?', prefix: 'tables' },
		{ bucket: 'warehouse', prefix: 'allowed\\private' },
		{ bucket: 'warehouse', prefix: 'allowed%2Fprivate' },
		{ bucket: 'warehouse', prefix: 'allowed\u0000private' },
		{ bucket: 'warehouse', prefix: 'allowed\ud800private' },
		{ bucket: 'warehouse', prefix: 'allowed\udfffprivate' },
		{ bucket: '.', prefix: 'tables' },
		{ bucket: 'warehouse', prefix: '/' },
		{ bucket: 'warehouse', prefix: 'allowed/../private' },
	])('iceberg_rest rejects invalid broker read location $bucket/$prefix', (location) => {
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [location],
				},
			}).success,
		).toBe(false);
	});

	it('iceberg_rest accepts valid astral Unicode in a broker read prefix', () => {
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables/\ud83d\ude80' }],
				},
			}).success,
		).toBe(true);
	});

	it('iceberg_rest explains malformed Unicode in a broker read prefix', () => {
		const result = icebergRest.configSchema.safeParse({
			...(FIXTURES.iceberg_rest as object),
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				anonymous: true,
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables/\ud800' }],
			},
		});

		expect(result.error?.issues).toContainEqual(
			expect.objectContaining({
				path: ['storage', 'broker_read_locations', 0, 'prefix'],
				message: 'S3 broker read location prefixes must contain valid Unicode text.',
			}),
		);
	});

	it('iceberg_rest rejects duplicate normalized broker read locations', () => {
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [
						{ bucket: 'warehouse', prefix: '/tables/' },
						{ bucket: 'warehouse', prefix: 'tables' },
					],
				},
			}).success,
		).toBe(false);
	});

	it('iceberg_rest blocks static S3 credentials over HTTP unless explicitly allowed', () => {
		const base = {
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' as const },
			access_delegation: 'none' as const,
			storage: {
				scheme: 's3' as const,
				endpoint: 'http://objects.example.com',
				credentials: {
					method: 'static' as const,
					access_key_id: 'access-key',
					secret_access_key: 'secret-key',
				},
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		};
		const insecure = icebergRest.configSchema.parse(base);

		expect(() => icebergRest.validate?.(insecure)).toThrow(/requires an https:\/\/ endpoint/);
		expect(icebergRest.query?.readiness?.(insecure)).toContainEqual(
			expect.objectContaining({ id: 's3-secure-transport', ready: false }),
		);
		expect(icebergRest.query?.available(insecure).ok).toBe(false);

		const allowed = icebergRest.configSchema.parse({
			...base,
			allow_insecure_transport: true,
		});
		expect(() => icebergRest.validate?.(allowed)).not.toThrow();
		expect(icebergRest.query?.available(allowed)).toEqual({ ok: true });
		expect(icebergPreviewPrograms(allowed)?.duckdbWasm?.httpAccess).toMatchObject({
			allowInsecureTransport: true,
		});
	});

	it('iceberg_rest keeps ambient S3 credentials as a parent-broker reference', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				credentials: { method: 'ambient' },
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		});
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
		const plan = icebergRest.query?.plan({
			config,
			integration: {
				id: createIntegrationId(),
				name: 'lake',
				kind: 'iceberg_rest',
				version: 1,
			},
		});
		expect(plan).toMatchObject({ httpAccess: { storage: { credentials: { method: 'ambient' } } } });
		expect(icebergPreviewPrograms(config)?.duckdbWasm).toBeUndefined();
		expect(icebergPreviewPrograms(config)?.python).toBeDefined();
	});

	it('iceberg_rest never maps an S3 credentials profile to ambient DuckDB access', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				credentials: { method: 'profile', profile_name: 'development' },
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		});
		// Readiness rejects profiles before planning; the access mapping must not fall back to ambient.
		expect(() => duckdbHttpAccess(config)).toThrow(ValidationError);
	});

	it.each([
		['ambient', { method: 'ambient' as const }],
		['profile', { method: 'profile' as const, profile_name: 'development' }],
	])(
		'iceberg_rest blocks %s S3 credentials over HTTP unless explicitly allowed',
		(_method, credentials) => {
			const base = {
				uri: 'https://catalog.example.com/api',
				auth: { method: 'none' as const },
				access_delegation: 'none' as const,
				storage: {
					scheme: 's3' as const,
					endpoint: 'http://objects.example.com',
					credentials,
					broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
				},
			};
			const insecure = icebergRest.configSchema.parse(base);

			expect(() => icebergRest.validate?.(insecure)).toThrow(/requires an https:\/\/ endpoint/);
			expect(icebergRest.query?.readiness?.(insecure)).toContainEqual(
				expect.objectContaining({ id: 's3-secure-transport', ready: false }),
			);

			const allowed = icebergRest.configSchema.parse({
				...base,
				allow_insecure_transport: true,
			});
			expect(() => icebergRest.validate?.(allowed)).not.toThrow();
			expect(icebergRest.query?.readiness?.(allowed)).toContainEqual(
				expect.objectContaining({ id: 's3-secure-transport', ready: true }),
			);
			expect(icebergRest.query?.available(allowed).ok).toBe(_method === 'ambient');

			const secure = icebergRest.configSchema.parse({
				...base,
				storage: { ...base.storage, endpoint: 'https://objects.example.com' },
			});
			expect(() => icebergRest.validate?.(secure)).not.toThrow();
		},
	);

	it.each([
		{ method: 'ambient' as const },
		{ method: 'profile' as const, profile_name: 'development' },
		{
			method: 'static' as const,
			access_key_id: 'unused-access-key',
			secret_access_key: 'unused-secret-key',
		},
	])('iceberg_rest permits anonymous S3 over HTTP with $method credentials', (credentials) => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com/api',
			auth: { method: 'none' },
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'http://objects.example.com',
				credentials,
				anonymous: true,
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		});

		expect(() => icebergRest.validate?.(config)).not.toThrow();
		expect(icebergRest.query?.available(config)).toEqual({ ok: true });
	});

	it.each([icebergSql, icebergHive, icebergGlue, icebergDynamoDb, icebergBigQuery])(
		'$kind rejects REST-only broker read locations',
		(definition) => {
			expect(
				definition.configSchema.safeParse({
					...fixtureFor(definition),
					storage: {
						scheme: 's3',
						broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
					},
				}).success,
			).toBe(false);
		},
	);

	it('iceberg_rest routes query-bearing catalog URLs to the sandbox', () => {
		const config = icebergRest.configSchema.parse({
			...(FIXTURES.iceberg_rest as object),
			uri: 'https://catalog.example.com/api?tenant=allowed',
			auth: { method: 'none' },
			extra_properties: {},
			access_delegation: 'none',
			storage: {
				scheme: 's3',
				endpoint: 'https://objects.example.com',
				anonymous: true,
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
			},
		});

		expect(icebergRest.preview?.available(config)).toEqual({
			ok: true,
			programs: { python: true },
		});
		expect(icebergRest.query?.available(config)).toEqual({
			ok: false,
			reason: 'catalog URLs with query parameters are not supported by DuckDB-Wasm preview',
		});
	});

	it.each(['%2F', '%5C'])(
		'iceberg_rest routes catalog URLs containing %s to the sandbox',
		(separator) => {
			const config = icebergRest.configSchema.parse({
				...(FIXTURES.iceberg_rest as object),
				uri: `https://catalog.example.com/iceberg${separator}tenant`,
				auth: { method: 'none' },
				extra_properties: {},
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
				},
			});

			expect(icebergRest.preview?.available(config)).toEqual({
				ok: true,
				programs: { python: true },
			});
			expect(icebergRest.query?.available(config)).toEqual({
				ok: false,
				reason:
					'catalog URLs with encoded path separators are not supported by DuckDB-Wasm preview',
			});
		},
	);

	it.each([
		['basic auth', { auth: { method: 'basic', username: 'user', password: 'password' } }],
		['SigV4 auth', { auth: { method: 'sigv4', region: 'us-east-1' } }],
		['Google auth', { auth: { method: 'google' } }],
		['Entra auth', { auth: { method: 'entra' } }],
		['custom TLS', { tls: { ca_bundle: 'CA' } }],
		['custom headers', { headers: { 'X-Trace': 'trace' } }],
		['extra properties', { extra_properties: { 'rest.custom-option': 'true' } }],
		['explicit storage', { storage: { scheme: 's3', region: 'us-east-1' } }],
		[
			'advanced S3 client options',
			{
				access_delegation: 'none',
				storage: {
					scheme: 's3',
					endpoint: 'https://objects.example.com',
					anonymous: true,
					broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
					role_arn: 'arn:aws:iam::123456789012:role/reader',
				},
			},
		],
		['runtime worker count', { runtime: { max_workers: 2 } }],
		['runtime snapshot compatibility', { runtime: { legacy_current_snapshot_id: false } }],
		['runtime timestamp downcast', { runtime: { downcast_ns_timestamp_to_us_on_write: false } }],
		['runtime Arrow types', { runtime: { pyarrow_use_large_types_on_read: false } }],
		['snapshot loading mode', { rest: { snapshot_loading_mode: 'refs' } }],
		['metrics reporting', { rest: { metrics_reporting_enabled: false } }],
		['REST page size', { rest: { page_size: 10 } }],
		['view endpoints', { rest: { view_endpoints_supported: true } }],
		['server scan planning', { rest: { scan_planning_mode: 'server' } }],
		['namespace separator', { rest: { namespace_separator: '.' } }],
		['table cache expiration', { rest: { table_cache_expire_after_write_ms: 0 } }],
		['table cache size', { rest: { table_cache_max_entries: 1 } }],
	] as const)('iceberg_rest routes %s previews only to the sandbox', (_name, patch) => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.example.com',
			auth: { method: 'none' },
			...patch,
		});

		expect(icebergRest.preview?.available(config)).toEqual({
			ok: true,
			programs: { python: true },
		});
		expect(icebergPreviewPrograms(config)).toEqual({
			python: expect.objectContaining({ maxRows: 20 }),
		});
	});

	it('iceberg_rest omits the DuckDB program for unsupported options', () => {
		const config = icebergRest.configSchema.parse(FIXTURES.iceberg_rest);
		expect(icebergRest.preview?.available(config)).toEqual({
			ok: true,
			programs: { python: true },
		});
	});

	it('iceberg_rest: rejects empty extra-property keys', () => {
		const config = icebergRest.configSchema.parse({
			...FIXTURES.iceberg_rest,
			extra_properties: { '': 'x' },
		});
		expect(() => icebergRest.validate?.(config)).toThrow(ValidationError);
	});

	it('iceberg_rest: the extra-properties escape hatch cannot smuggle credentials', () => {
		const base = FIXTURES.iceberg_rest;
		const withExtra = (extra_properties: Record<string, string>) =>
			icebergRest.configSchema.parse({ ...base, extra_properties });
		// Extra properties are stored/displayed as plain text, so credential-shaped
		// keys must go through the typed (zSecret) auth fields instead.
		expect(() => icebergRest.validate?.(withExtra({ token: 'x' }))).toThrow(/typed fields/);
		expect(() => icebergRest.validate?.(withExtra({ 's3.secret-access-key': 'x' }))).toThrow(
			/credential-bearing/,
		);
		expect(() => icebergRest.validate?.(withExtra({ 's3.access-key-id': 'x' }))).toThrow(
			/credential-bearing/,
		);
		expect(() => icebergRest.validate?.(withExtra({ uri: 'http://evil' }))).toThrow(/typed fields/);
		expect(() => icebergRest.validate?.(withExtra({ 'rest.sigv4-enabled': 'true' }))).not.toThrow();
		expect(() => icebergRest.validate?.(withExtra({ 'rest.custom-option': 'true' }))).not.toThrow();
	});

	it('iceberg_rest rejects additional credential-shaped property aliases', () => {
		const base = FIXTURES.iceberg_rest;
		const withExtra = (extra_properties: Record<string, string>) =>
			icebergRest.configSchema.parse({ ...base, extra_properties });
		for (const key of ['header.authorization', 'tls.private-key', 'oauth.client-auth']) {
			expect(() => icebergRest.validate?.(withExtra({ [key]: 'secret' })), key).toThrow(
				/credential-bearing/,
			);
		}
	});

	it('iceberg_rest rejects header injection and credential-shaped custom headers', () => {
		const injected = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'none' },
			headers: { 'X-Trace': 'safe\r\nAuthorization: Bearer injected' },
		});
		expect(() => icebergRest.render(input(injected, icebergRest))).toThrow(ValidationError);

		const credential = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'none' },
			headers: { Authorization: 'Bearer plain-text-secret' },
		});
		expect(() => icebergRest.validate?.(credential)).toThrow(ValidationError);
	});

	it('iceberg_rest rejects credentials and TLS material over cleartext http', () => {
		const parse = (patch: Record<string, unknown>) =>
			icebergRest.configSchema.parse({
				uri: 'http://catalog.internal',
				auth: { method: 'none' },
				...patch,
			});
		expect(() =>
			icebergRest.validate?.(parse({ auth: { method: 'bearer_token', token: 'tok' } })),
		).toThrow(/requires an https:\/\/ URI/);
		expect(() =>
			icebergRest.validate?.(parse({ auth: { method: 'basic', username: 'u', password: 'p' } })),
		).toThrow(/requires an https:\/\/ URI/);
		expect(() => icebergRest.validate?.(parse({ tls: { ca_bundle: 'CA' } }))).toThrow(
			/no effect on an http:\/\/ catalog URI/,
		);
		expect(() =>
			icebergRest.validate?.(
				icebergRest.configSchema.parse({
					uri: 'https://catalog.internal',
					auth: {
						method: 'oauth2_client_credentials',
						token_endpoint: 'http://idp.internal/token',
						client_id: 'cid',
						client_secret: 'csec',
					},
				}),
			),
		).toThrow(/token endpoint must be https/);

		// Unauthenticated http stays legal, and the opt-in escape hatch unblocks
		// the rest for local development.
		expect(() => icebergRest.validate?.(parse({}))).not.toThrow();
		expect(() =>
			icebergRest.validate?.(
				parse({
					allow_insecure_transport: true,
					auth: { method: 'bearer_token', token: 'tok' },
				}),
			),
		).not.toThrow();
		expect(() =>
			icebergRest.validate?.(icebergRest.configSchema.parse(FIXTURES.iceberg_rest)),
		).not.toThrow();
	});

	it('iceberg_rest migrates the v1 delegation and obsolete S3 path-style fields', () => {
		const v2 = icebergRest.migrate?.(
			{
				...FIXTURES.iceberg_rest,
				vended_credentials: false,
				storage: {
					scheme: 's3',
					region: 'us-east-1',
					path_style_access: true,
				},
			},
			1,
		) as Record<string, unknown>;
		const migrated = icebergRest.migrate?.(v2, 2) as Record<string, unknown>;
		expect(migrated.access_delegation).toBe('none');
		expect(migrated).not.toHaveProperty('vended_credentials');
		expect(migrated.storage).not.toHaveProperty('path_style_access');
		expect(() => icebergRest.configSchema.parse(migrated)).not.toThrow();
	});

	it.each([
		['ambient', { method: 'ambient' as const }],
		['profile', { method: 'profile' as const, profile_name: 'legacy' }],
		[
			'static',
			{
				method: 'static' as const,
				access_key_id: 'access-key',
				secret_access_key: 'secret-key',
			},
		],
	])(
		'iceberg_rest preserves legacy authenticated HTTP S3 storage for %s auth',
		(_case, credentials) => {
			const migrated = icebergRest.migrate?.(
				{
					...FIXTURES.iceberg_rest,
					access_delegation: 'none',
					storage: {
						scheme: 's3',
						endpoint: 'http://objects.example.com',
						credentials,
						broker_read_locations: [{ bucket: 'warehouse', prefix: 'tables' }],
					},
				},
				2,
			) as Record<string, unknown>;
			const config = icebergRest.configSchema.parse(migrated);

			expect(config.allow_insecure_transport).toBe(true);
			expect(() => icebergRest.validate?.(config)).not.toThrow();
		},
	);

	it.each([
		['HTTPS storage', 'https://objects.example.com', false],
		['anonymous HTTP storage', 'http://objects.example.com', true],
	] as const)(
		'iceberg_rest does not add an insecure override for legacy %s',
		(_case, endpoint, anonymous) => {
			const migrated = icebergRest.migrate?.(
				{
					...FIXTURES.iceberg_rest,
					storage: { scheme: 's3', endpoint, anonymous },
				},
				2,
			) as Record<string, unknown>;

			expect(migrated.allow_insecure_transport).not.toBe(true);
		},
	);

	it.each([
		['bearer_token', { method: 'bearer_token', token: 'token' }, { token: 'token' }],
		[
			'basic',
			{ method: 'basic', username: 'user', password: 'password' },
			{ auth: { type: 'basic', basic: { username: 'user', password: 'password' } } },
		],
		[
			'sigv4',
			{ method: 'sigv4', region: 'us-east-1', signing_name: 'glue' },
			{
				'rest.sigv4-enabled': 'true',
				'rest.signing-region': 'us-east-1',
				'rest.signing-name': 'glue',
			},
		],
		[
			'google',
			{ method: 'google', scopes: 'scope-a, scope-b' },
			{ auth: { type: 'google', google: { scopes: ['scope-a', 'scope-b'] } } },
		],
		[
			'entra',
			{
				method: 'entra',
				scopes: 'https://storage.azure.com/.default',
				managed_identity_client_id: 'managed-client',
			},
			{
				auth: {
					type: 'entra',
					entra: {
						scopes: ['https://storage.azure.com/.default'],
						managed_identity_client_id: 'managed-client',
					},
				},
			},
		],
	] as const)('iceberg_rest renders %s catalog authentication', (_method, auth, expected) => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth,
		});
		expect(renderedCatalog(icebergRest.render(input(config, icebergRest)), 'prod')).toMatchObject(
			expected,
		);
	});

	it('iceberg_rest writes mTLS material outside the workspace and points PyIceberg at it', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'none' },
			tls: {
				ca_bundle: 'CA',
				client_certificate: 'CERT',
				client_key: 'KEY',
			},
		});
		const out = icebergRest.render(input(config, icebergRest));
		expect(renderedCatalog(out, 'prod').ssl).toEqual({
			cabundle: `${INTEGRATIONS_DIR}/iceberg/prod-ca.pem`,
			client: {
				cert: `${INTEGRATIONS_DIR}/iceberg/prod-client.crt`,
				key: `${INTEGRATIONS_DIR}/iceberg/prod-client.key`,
			},
		});
		expect(out.files?.map(({ path }) => path)).toEqual([
			'iceberg/prod-ca.pem',
			'iceberg/prod-client.crt',
			'iceberg/prod-client.key',
			'iceberg/prod.json',
		]);
	});

	it('iceberg_rest writes Google service-account credentials outside the workspace', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: {
				method: 'google',
				scopes: 'scope-a',
				credentials_json: '{"type":"service_account"}',
			},
		});
		const out = icebergRest.render(input(config, icebergRest));
		expect(renderedCatalog(out, 'prod').auth).toEqual({
			type: 'google',
			google: {
				scopes: ['scope-a'],
				credentials_path: `${INTEGRATIONS_DIR}/iceberg/prod-google-service-account.json`,
			},
		});
		expect(
			out.files?.find(({ path }) => path.endsWith('google-service-account.json'))?.content,
		).toBe('{"type":"service_account"}');
	});

	it('all production PyIceberg catalog types emit exact catalog properties', () => {
		const cases = [
			[icebergSql, FIXTURES.iceberg_sql, 'sql', { init_catalog_tables: 'true' }],
			[icebergHive, FIXTURES.iceberg_hive, 'hive', { 'hive.kerberos-service-name': 'hive' }],
			[icebergGlue, FIXTURES.iceberg_glue, 'glue', { 'glue.region': 'us-east-1' }],
			[icebergDynamoDb, FIXTURES.iceberg_dynamodb, 'dynamodb', { 'table-name': 'iceberg-catalog' }],
			[
				icebergBigQuery,
				FIXTURES.iceberg_bigquery,
				'bigquery',
				{ 'gcp.bigquery.project-id': 'analytics-prod' },
			],
		] as const;
		for (const [def, fixture, type, expected] of cases) {
			const out = renderDefinition(def, fixture, type);
			const properties = renderedCatalog(out, type);
			expect(properties.type).toBe(type);
			expect(properties).toMatchObject(expected);
		}
	});

	it.each([
		['iceberg_glue', icebergGlue],
		['iceberg_dynamodb', icebergDynamoDb],
	] as const)(
		'%s renders shared client AWS credentials for the catalog and S3 FileIO',
		(_kind, def) => {
			const fixture = FIXTURES[def.kind];
			const config = def.configSchema.parse({
				...fixture,
				unified_credentials: {
					method: 'role',
					region: 'us-west-2',
					role_arn: 'arn:aws:iam::123456789012:role/iceberg',
					role_session_name: 'notebook',
				},
			});
			const catalog = renderedCatalog(renderDefinition(def, config), 'prod');
			expect(catalog).toMatchObject({
				'client.region': 'us-west-2',
				'client.role-arn': 'arn:aws:iam::123456789012:role/iceberg',
				'client.role-session-name': 'notebook',
			});
		},
	);

	it.each([
		['iceberg_glue', icebergGlue, 'glue'],
		['iceberg_dynamodb', icebergDynamoDb, 'dynamodb'],
	] as const)(
		'%s renders catalog-specific and shared AWS credentials independently',
		(_kind, def, prefix) => {
			const serviceCredentials = {
				method: 'static',
				access_key_id: 'SERVICE_KEY',
				secret_access_key: 'service-secret',
			};
			const clientCredentials = {
				method: 'static',
				access_key_id: 'CLIENT_KEY',
				secret_access_key: 'client-secret',
			};
			const cases = [
				[{ method: 'ambient' }, { method: 'none' }, {}],
				[
					serviceCredentials,
					{ method: 'none' },
					{
						[`${prefix}.access-key-id`]: 'SERVICE_KEY',
						[`${prefix}.secret-access-key`]: 'service-secret',
					},
				],
				[
					{ method: 'ambient' },
					clientCredentials,
					{
						'client.access-key-id': 'CLIENT_KEY',
						'client.secret-access-key': 'client-secret',
					},
				],
				[
					serviceCredentials,
					clientCredentials,
					{
						[`${prefix}.access-key-id`]: 'SERVICE_KEY',
						[`${prefix}.secret-access-key`]: 'service-secret',
						'client.access-key-id': 'CLIENT_KEY',
						'client.secret-access-key': 'client-secret',
					},
				],
			] as const;
			for (const [credentials, unifiedCredentials, expected] of cases) {
				const config = def.configSchema.parse({
					credentials,
					unified_credentials: unifiedCredentials,
				});
				const catalog = renderedCatalog(renderDefinition(def, config), 'prod');
				for (const key of [
					`${prefix}.access-key-id`,
					`${prefix}.secret-access-key`,
					'client.access-key-id',
					'client.secret-access-key',
				]) {
					expect(catalog[key], key).toBe(expected[key as keyof typeof expected]);
				}
			}
		},
	);

	it('renders catalog and process-wide PyIceberg runtime settings at the correct levels', () => {
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'none' },
			runtime: {
				max_workers: 8,
				legacy_current_snapshot_id: true,
				downcast_ns_timestamp_to_us_on_write: true,
				pyarrow_use_large_types_on_read: false,
			},
		});
		const fragment = icebergRest.render(input(config, icebergRest)).yamlFiles?.[0]?.value;
		expect(fragment).toMatchObject({
			'max-workers': '8',
			'legacy-current-snapshot-id': 'true',
			'downcast-ns-timestamp-to-us-on-write': 'true',
			catalog: {
				prod: {
					'pyarrow.use-large-types-on-read': 'false',
				},
			},
		});
	});

	it('iceberg_bigquery rejects disabling its required legacy snapshot compatibility', () => {
		const config = icebergBigQuery.configSchema.parse({
			...FIXTURES.iceberg_bigquery,
			runtime: { legacy_current_snapshot_id: false },
		});
		expect(() => icebergBigQuery.validate?.(config)).toThrow(/BigQuery requires/);
	});

	it.each([
		[
			's3',
			{
				scheme: 's3',
				region: 'us-west-2',
				endpoint: 'https://s3.internal',
				credentials: {
					method: 'static',
					access_key_id: 'access',
					secret_access_key: 'secret',
					session_token: 'session',
				},
				role_arn: 'arn:aws:iam::123456789012:role/iceberg',
				role_session_name: 'notebook',
				resolve_region: true,
				force_virtual_addressing: true,
			},
			{
				's3.access-key-id': 'access',
				's3.secret-access-key': 'secret',
				's3.session-token': 'session',
				's3.role-arn': 'arn:aws:iam::123456789012:role/iceberg',
				's3.force-virtual-addressing': 'true',
			},
		],
		[
			'gcs',
			{
				scheme: 'gcs',
				project_id: 'analytics',
				auth: { method: 'oauth_token', token: 'gcs-token', token_expires_at_ms: 2_000_000_000_000 },
				requester_pays: true,
				service_host: 'https://storage.internal',
			},
			{
				'gcs.project-id': 'analytics',
				'gcs.oauth2.token': 'gcs-token',
				'gcs.requester-pays': 'true',
			},
		],
		[
			'adls',
			{
				scheme: 'adls',
				account_name: 'lake',
				auth: {
					method: 'service_principal',
					tenant_id: 'tenant',
					client_id: 'client',
					client_secret: 'secret',
				},
			},
			{
				'adls.account-name': 'lake',
				'adls.tenant-id': 'tenant',
				'adls.client-id': 'client',
				'adls.client-secret': 'secret',
			},
		],
		[
			'hdfs',
			{ scheme: 'hdfs', host: 'namenode.internal', port: 9000, user: 'iceberg' },
			{ 'hdfs.host': 'namenode.internal', 'hdfs.port': '9000', 'hdfs.user': 'iceberg' },
		],
		[
			'hugging_face',
			{ scheme: 'hugging_face', endpoint: 'https://huggingface.co', token: 'hf_secret' },
			{ 'hf.endpoint': 'https://huggingface.co', 'hf.token': 'hf_secret' },
		],
	] as const)(
		'iceberg_rest renders documented %s FileIO properties',
		(_name, storage, expected) => {
			const config = icebergRest.configSchema.parse({
				uri: 'https://catalog.internal',
				auth: { method: 'none' },
				storage,
			});
			const out = icebergRest.render(input(config, icebergRest));
			const properties = renderedCatalog(out, 'prod');
			expect(properties).toMatchObject(expected);
		},
	);

	it('custom_env: merges plain + secret vars; validate blocks reserved and duplicate names', () => {
		const out = customEnv.render(input(FIXTURES.custom_env, customEnv));
		expect(out.env).toEqual({ MY_FLAG: 'on', MY_TOKEN: 'tok' });

		const reserved = customEnv.configSchema.parse({ vars: { LD_PRELOAD: 'x' } });
		expect(() => customEnv.validate?.(reserved)).toThrow(ValidationError);
		const duplicate = customEnv.configSchema.parse({
			vars: { SAME: 'a' },
			secrets: [{ name: 'SAME', value: 'b' }],
		});
		expect(() => customEnv.validate?.(duplicate)).toThrow(/defined twice/);
		expect(() =>
			customEnv.configSchema.parse({
				secret_bundles: [
					{ name: 'APP_CONFIG', value: '{}' },
					{ name: 'APP_CONFIG', value: '{}' },
				],
			}),
		).toThrow(/Duplicate JSON secret bundle name/);
	});

	it.each([
		['MARIMO', 'HUB_INTEGRATIONS_DIR'],
		['MARIMO_', 'SKIP_UPDATE_CHECK'],
		['MARIMO_', 'VERSION'],
		['_MARIMO_', 'APP_OVERLOAD_AUTO_DOWNLOAD'],
		['_MARIMO_', 'DISABLE_AUTH_ON_VIRTUAL_FILES'],
		['XDG_', 'CONFIG_HOME'],
		['XDG_', 'CACHE_HOME'],
	])('custom_env: rejects %s%s through every variable source', (prefix, key) => {
		const name = `${prefix}${key}`;
		const error = `Environment variable name "${name}" is reserved.`;
		const bundle = (key: string, prefix?: string) => ({
			name: 'SETTINGS',
			prefix,
			value: JSON.stringify({ [key]: 'private-value' }),
		});
		for (const raw of [
			{ vars: { [name]: 'private-value' } },
			{ secrets: [{ name, value: 'private-value' }] },
			{ secret_bundles: [bundle(name)] },
			{ secret_bundles: [bundle(key, prefix)] },
		]) {
			const config = customEnv.configSchema.parse(raw);
			if (!('secret_bundles' in raw)) {
				expect(() => customEnv.validate?.(config)).toThrow(error);
			}
			expect(() => renderDefinition(customEnv, config)).toThrow(error);
		}
	});

	it.each(['plain', 'secret', 'bundle'])(
		'custom_env: rejects a marimo bundle variable that duplicates a %s variable',
		(source) => {
			const name = 'MARIMO_SQL_DEFAULT_LIMIT';
			const config = {
				vars: source === 'plain' ? { [name]: '0' } : {},
				secrets: source === 'secret' ? [{ name, value: '0' }] : [],
				secret_bundles: [
					...(source === 'bundle'
						? [{ name: 'FIRST', value: JSON.stringify({ [name]: '0' }) }]
						: []),
					{
						name: 'SETTINGS',
						prefix: 'MARIMO_SQL_',
						value: '{"DEFAULT_LIMIT":"1"}',
					},
				],
			};
			expect(() => renderDefinition(customEnv, config)).toThrow(
				`Environment variable "${name}" is defined more than once.`,
			);
		},
	);

	it('custom_env: names invalid plain variables without exposing their values', () => {
		const config = customEnv.configSchema.parse({
			vars: { VALID_NAME: 'valid', INVALID_VALUE: 'private\nvalue' },
		});
		expect(() => customEnv.validate?.(config)).toThrow(
			'Environment variable "INVALID_VALUE" contains a control character.',
		);
	});

	it('custom_env: validates names and collisions after secret JSON bundles resolve', () => {
		const validateAndRender = (raw: unknown) => {
			const config = customEnv.configSchema.parse(raw);
			customEnv.validate?.(config);
			return customEnv.render(input(config, customEnv));
		};
		const out = validateAndRender({
			vars: { PLAIN: 'yes' },
			secret_bundles: [
				{
					name: 'APP_CONFIG',
					prefix: 'APP_',
					value: '{"TOKEN":"secret","RETRIES":3,"ENABLED":true}',
				},
			],
		});
		expect(out.env).toEqual({
			PLAIN: 'yes',
			APP_TOKEN: 'secret',
			APP_RETRIES: '3',
			APP_ENABLED: 'true',
		});
		expect(() =>
			validateAndRender({
				vars: { APP_TOKEN: 'plain' },
				secret_bundles: [{ name: 'APP_CONFIG', prefix: 'APP_', value: '{"TOKEN":"secret"}' }],
			}),
		).toThrow(/defined more than once/);
		expect(() =>
			validateAndRender({
				secret_bundles: [{ name: 'BAD_KEYS', value: '{"bad-name":"x"}' }],
			}),
		).toThrow(ValidationError);
	});

	it('every kind renders deterministically (same input → identical output)', () => {
		for (const def of defaultRegistry().list()) {
			const fixture = FIXTURES[def.kind];
			const renderInput = input(fixture, def);
			expect(JSON.stringify(def.render(renderInput)), def.kind).toBe(
				JSON.stringify(def.render(renderInput)),
			);
		}
	});

	it('data-source kinds declare their pip requirements; custom_env needs none', () => {
		const byKind = Object.fromEntries(
			defaultRegistry()
				.describeAll()
				.map((d) => [d.kind, d.requirements]),
		);
		expect(byKind.postgres.length).toBeGreaterThan(0);
		expect(byKind.trino.length).toBeGreaterThan(0);
		expect(byKind.pyspark.length).toBeGreaterThan(0);
		expect(byKind.iceberg_rest.length).toBeGreaterThan(0);
		expect(byKind.custom_env).toEqual([]);
	});

	it('s3 maps configured and ambient sources without changing credential values', () => {
		const configured = s3.objectBrowse!.source(s3.configSchema.parse(FIXTURES.s3));
		expect(configured).toEqual({
			provider: 's3',
			allow_write: false,
			configured_bucket: 'lake',
			region: 'us-east-1',
			endpoint: 'https://minio.internal:9000',
			path_style: true,
			auth: {
				method: 'static',
				access_key_id: 'AKIAEXAMPLE',
				secret_access_key: 's3-secret',
				session_token: undefined,
			},
		});
		const ambient = s3.objectBrowse!.source(s3.configSchema.parse({ auth: { method: 'ambient' } }));
		expect(ambient).toEqual({
			provider: 's3',
			allow_write: false,
			configured_bucket: undefined,
			region: undefined,
			endpoint: undefined,
			path_style: false,
			auth: { method: 'ambient' },
		});
		const anonymous = s3.objectBrowse!.source(
			s3.configSchema.parse({ auth: { method: 'anonymous' } }),
		);
		expect(anonymous.auth).toEqual({ method: 'anonymous' });
	});

	it('s3 creates a parent-signed Run SQL plan for guarded path-style locations', () => {
		const config = s3.configSchema.parse({
			...(FIXTURES.s3 as object),
			broker_read_locations: [
				{ bucket: 'warehouse_name', prefix: '/analytics/events/' },
				{ bucket: 'archive', prefix: 'snapshots' },
			],
		});
		const checks = s3.query?.readiness?.(config) ?? [];
		const integration = {
			id: createIntegrationId(),
			name: 'lake',
			kind: 's3',
			version: 1,
		} as const;
		const plan = s3.query?.plan({ config, integration });

		expect(checks.every((check) => check.ready)).toBe(true);
		expect(s3.query?.available(config)).toEqual({ ok: true });
		expect(plan?.setup).toEqual([
			{ text: 'LOAD httpfs' },
			{ text: 'LOAD parquet' },
			{
				text: expect.stringContaining("URL_STYLE 'path'"),
				params: ['us-east-1', 'minio.internal:9000', true],
			},
		]);
		expect(plan?.httpAccess).toEqual({
			kind: 's3-object-store',
			endpoint: 'https://minio.internal:9000',
			region: 'us-east-1',
			urlStyle: 'path',
			credentials: {
				method: 'static',
				accessKeyId: 'AKIAEXAMPLE',
				secretAccessKey: 's3-secret',
			},
			locations: [
				{ bucket: 'warehouse_name', prefix: 'analytics/events' },
				{ bucket: 'archive', prefix: 'snapshots' },
			],
		});
		expect(JSON.stringify(plan?.setup)).not.toContain('AKIAEXAMPLE');
		expect(JSON.stringify(plan?.setup)).not.toContain('s3-secret');
		expect(plan?.cleanup).toEqual([{ text: expect.stringMatching(/^DROP SECRET /) }]);
	});

	it('s3 does not infer a guarded Run SQL location from the default bucket', () => {
		const config = s3.configSchema.parse(FIXTURES.s3);
		const checks = s3.query?.readiness?.(config) ?? [];

		expect(checks).toContainEqual(
			expect.objectContaining({
				id: 's3-read-locations',
				field: 'broker_read_locations',
				ready: false,
			}),
		);
		expect(s3.query?.available(config)).toEqual({
			ok: false,
			reason:
				'No S3 read locations are configured. Add the bucket and prefix that SQL can read under Broker read locations (broker_read_locations). Setting the default bucket alone does not grant SQL access.',
		});
	});

	it('s3 creates an unsigned Run SQL capability for anonymous access', () => {
		const config = s3.configSchema.parse({
			endpoint_url: 'https://objects.example.com',
			path_style: true,
			auth: { method: 'anonymous' },
			broker_read_locations: [{ bucket: 'public-data', prefix: 'releases' }],
		});
		const plan = s3.query?.plan({
			config,
			integration: {
				id: createIntegrationId(),
				name: 'public',
				kind: 's3',
				version: 1,
			},
		});

		expect(s3.query?.available(config)).toEqual({ ok: true });
		expect(plan?.httpAccess).toMatchObject({
			kind: 's3-object-store',
			credentials: { method: 'anonymous' },
		});
		expect(JSON.stringify(plan?.setup)).not.toContain('anonymous');
	});

	it('s3 keeps a static session token in the parent-only capability', () => {
		const config = s3.configSchema.parse({
			endpoint_url: 'https://objects.example.com',
			path_style: true,
			auth: {
				method: 'static',
				access_key_id: 'access-key',
				secret_access_key: 'secret-key',
				session_token: 'session-token',
			},
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'data' }],
		});
		const plan = s3.query?.plan({
			config,
			integration: {
				id: createIntegrationId(),
				name: 'temporary',
				kind: 's3',
				version: 1,
			},
		});

		expect(plan?.httpAccess).toMatchObject({
			credentials: {
				method: 'static',
				accessKeyId: 'access-key',
				secretAccessKey: 'secret-key',
				sessionToken: 'session-token',
			},
		});
		expect(JSON.stringify(plan?.setup)).not.toContain('access-key');
		expect(JSON.stringify(plan?.setup)).not.toContain('secret-key');
		expect(JSON.stringify(plan?.setup)).not.toContain('session-token');
	});

	it('s3 blocks static credentials over HTTP unless explicitly allowed', () => {
		const base = {
			...(FIXTURES.s3 as object),
			endpoint_url: 'http://objects.example.com',
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'data' }],
		};
		const insecure = s3.configSchema.parse(base);

		expect(() => s3.validate?.(insecure)).toThrow(/requires an https:\/\/ endpoint/);
		expect(s3.query?.readiness?.(insecure)).toContainEqual(
			expect.objectContaining({ id: 's3-secure-transport', ready: false }),
		);
		expect(s3.query?.available(insecure).ok).toBe(false);

		const allowed = s3.configSchema.parse({ ...base, allow_insecure_transport: true });
		expect(() => s3.validate?.(allowed)).not.toThrow();
		expect(s3.query?.available(allowed)).toEqual({ ok: true });
		expect(
			s3.query?.plan({
				config: allowed,
				integration: {
					id: createIntegrationId(),
					name: 'local',
					kind: 's3',
					version: 1,
				},
			})?.httpAccess,
		).toMatchObject({ allowInsecureTransport: true });

		const anonymous = s3.configSchema.parse({
			...base,
			auth: { method: 'anonymous' },
		});
		expect(() => s3.validate?.(anonymous)).not.toThrow();
		expect(s3.query?.available(anonymous)).toEqual({ ok: true });
	});

	it('s3 blocks ambient credentials over HTTP unless explicitly allowed', () => {
		const base = {
			endpoint_url: 'http://objects.example.com',
			path_style: true,
			auth: { method: 'ambient' as const },
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'data' }],
		};
		const insecure = s3.configSchema.parse(base);

		expect(() => s3.validate?.(insecure)).toThrow(/requires an https:\/\/ endpoint/);
		expect(s3.query?.readiness?.(insecure)).toContainEqual(
			expect.objectContaining({ id: 's3-secure-transport', ready: false }),
		);

		const allowed = s3.configSchema.parse({ ...base, allow_insecure_transport: true });
		expect(() => s3.validate?.(allowed)).not.toThrow();
		expect(s3.query?.readiness?.(allowed)).toContainEqual(
			expect.objectContaining({ id: 's3-secure-transport', ready: true }),
		);
	});

	it.each([
		['ambient', { method: 'ambient' as const }],
		[
			'static',
			{
				method: 'static' as const,
				access_key_id: 'access-key',
				secret_access_key: 'secret-key',
			},
		],
	])('s3 preserves a legacy authenticated HTTP endpoint for %s auth', (_case, auth) => {
		const migrated = s3.migrate?.(
			{
				...FIXTURES.s3,
				endpoint_url: 'http://objects.example.com',
				auth,
			},
			1,
		) as Record<string, unknown>;
		const config = s3.configSchema.parse(migrated);

		expect(config.allow_insecure_transport).toBe(true);
		expect(() => s3.validate?.(config)).not.toThrow();
	});

	it.each([
		['HTTPS authentication', 'https://objects.example.com', { method: 'ambient' as const }],
		['anonymous HTTP', 'http://objects.example.com', { method: 'anonymous' as const }],
	] as const)('s3 does not add an insecure override for legacy %s', (_case, endpoint_url, auth) => {
		const migrated = s3.migrate?.({ ...FIXTURES.s3, endpoint_url, auth }, 1) as Record<
			string,
			unknown
		>;

		expect(migrated.allow_insecure_transport).not.toBe(true);
	});

	it.each([
		['an absent endpoint', { endpoint_url: undefined }, 's3-endpoint'],
		['an endpoint path', { endpoint_url: 'https://objects.example.com/api' }, 's3-endpoint-origin'],
		[
			'an endpoint query',
			{ endpoint_url: 'https://objects.example.com?tenant=one' },
			's3-endpoint-origin',
		],
		[
			'an endpoint fragment',
			{ endpoint_url: 'https://objects.example.com/#section' },
			's3-endpoint-origin',
		],
		[
			'an IP virtual host',
			{ endpoint_url: 'https://192.0.2.10', path_style: false },
			's3-virtual-host-endpoint',
		],
		[
			'a non-DNS virtual bucket',
			{ path_style: false, broker_read_locations: [{ bucket: 'warehouse_name', prefix: 'data' }] },
			's3-virtual-host-buckets',
		],
		[
			'an adjacent-dot virtual bucket',
			{ path_style: false, broker_read_locations: [{ bucket: 'warehouse..data', prefix: 'data' }] },
			's3-virtual-host-buckets',
		],
	] as const)('s3 blocks Run SQL for %s', (_case, overrides, failedId) => {
		const config = s3.configSchema.parse({
			...(FIXTURES.s3 as object),
			broker_read_locations: [{ bucket: 'warehouse', prefix: 'data' }],
			...overrides,
		});
		const checks = s3.query?.readiness?.(config) ?? [];
		const failed = checks.find((check) => check.id === failedId);

		expect(failed?.ready).toBe(false);
		expect(s3.query?.available(config)).toEqual({ ok: false, reason: failed?.reason });
		expect(() =>
			s3.query?.plan({
				config,
				integration: {
					id: createIntegrationId(),
					name: 'lake',
					kind: 's3',
					version: 1,
				},
			}),
		).toThrow(ValidationError);
	});

	it.each([
		{ bucket: '../private', prefix: 'data' },
		{ bucket: '-warehouse', prefix: 'data' },
		{ bucket: 'warehouse-', prefix: 'data' },
		{ bucket: 'warehouse?', prefix: 'data' },
		{ bucket: 'warehouse/name', prefix: 'data' },
		{ bucket: 'warehouse', prefix: '/' },
		{ bucket: 'warehouse', prefix: 'data/../private' },
		{ bucket: 'warehouse', prefix: 'data\\private' },
		{ bucket: 'warehouse', prefix: 'data%2Fprivate' },
		{ bucket: 'warehouse', prefix: 'data\u0000private' },
		{ bucket: 'warehouse', prefix: 'data\ud800private' },
		{ bucket: 'warehouse', prefix: 'data\udfffprivate' },
	])('s3 rejects an unsafe broker location $bucket/$prefix', (location) => {
		expect(
			s3.configSchema.safeParse({
				...(FIXTURES.s3 as object),
				broker_read_locations: [location],
			}).success,
		).toBe(false);
	});

	it('s3 accepts valid astral Unicode in a broker read prefix', () => {
		expect(
			s3.configSchema.safeParse({
				...(FIXTURES.s3 as object),
				broker_read_locations: [{ bucket: 'warehouse', prefix: 'data/\ud83d\ude80' }],
			}).success,
		).toBe(true);
	});

	it('s3 rejects duplicate normalized broker read locations', () => {
		expect(
			s3.configSchema.safeParse({
				...(FIXTURES.s3 as object),
				broker_read_locations: [
					{ bucket: 'warehouse', prefix: '/data/' },
					{ bucket: 'warehouse', prefix: 'data' },
				],
			}).success,
		).toBe(false);
	});

	it.each([
		['records.json', 'pl.read_json('],
		['records.JSON', 'pl.read_json('],
		['records.jsonl', 'pl.read_ndjson('],
		['records.ndjson', 'pl.read_ndjson('],
	] as const)('s3 renders the correct Polars reader for %s', (key, reader) => {
		const snippet = s3.objectBrowse!.snippet('warehouse', 'lake', key);
		expect(snippet).toContain(reader);
		expect(snippet).toContain('s3://lake/');
	});

	it('maps GCS and Azure Blob browsing sources and URI schemes', () => {
		expect(gcs.objectBrowse?.source(gcs.configSchema.parse(FIXTURES.gcs))).toEqual({
			provider: 'gcs',
			allow_write: false,
			configured_bucket: 'lake',
			project_id: 'analytics-prod',
			auth: {
				method: 'service_account',
				credentials_json: '{"type":"service_account"}',
			},
		});
		expect(
			azureBlob.objectBrowse?.source(azureBlob.configSchema.parse(FIXTURES.azure_blob)),
		).toEqual({
			provider: 'azure_blob',
			allow_write: false,
			configured_bucket: 'raw',
			account_name: 'lakeaccount',
			endpoint_suffix: 'core.windows.net',
			auth: { method: 'account_key', account_key: 'azure-key' },
		});
		expect(gcs.objectBrowse?.snippet('warehouse', 'lake', 'records.csv')).toContain(
			'gs://lake/records.csv',
		);
		expect(azureBlob.objectBrowse?.snippet('warehouse', 'raw', 'records.parquet')).toContain(
			'az://raw/records.parquet',
		);
		expect(gcs.objectBrowse?.snippet('warehouse', 'lake', 'folder/a ?#%.csv')).toContain(
			'gs://lake/folder/a%20%3F%23%25.csv',
		);
		expect(azureBlob.objectBrowse?.snippet('warehouse', 'raw', 'folder/a ?#%.json')).toContain(
			'az://raw/folder/a%20%3F%23%25.json',
		);
		expect(s3.objectBrowse?.snippet('warehouse', 'lake', 'folder/a ?#%.jsonl')).toContain(
			's3://lake/folder/a%20%3F%23%25.jsonl',
		);
	});

	it('resolves requirements from the selected driver, storage, and authentication branches', () => {
		expect(mysql.requirements).toContain('pymysql[rsa]>=1.1');
		const odbc = sqlserver.configSchema.parse(FIXTURES.sqlserver);
		const pymssql = sqlserver.configSchema.parse({
			...(FIXTURES.sqlserver as object),
			driver: { name: 'pymssql' },
		});
		expect(sqlserver.resolveRequirements?.(odbc)).toEqual(['sqlalchemy>=2', 'pyodbc>=5.1']);
		expect(sqlserver.resolveRequirements?.(pymssql)).toEqual(['sqlalchemy>=2', 'pymssql>=2.3']);

		const rest = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'sigv4', region: 'us-east-1' },
			storage: { scheme: 's3' },
		});
		expect(icebergRest.resolveRequirements?.(rest)).toEqual([
			'pyiceberg[pyarrow,rest-sigv4,s3fs]>=0.11',
		]);

		const sqlPostgres = icebergSql.configSchema.parse({
			uri: 'postgresql+psycopg2://catalog:secret@db.internal/iceberg',
		});
		const sqlSqlite = icebergSql.configSchema.parse({ uri: 'sqlite:////tmp/iceberg.db' });
		expect(icebergSql.resolveRequirements?.(sqlPostgres)).toEqual([
			'pyiceberg[pyarrow,sql-postgres]>=0.11',
		]);
		expect(icebergSql.resolveRequirements?.(sqlSqlite)).toEqual([
			'pyiceberg[pyarrow,sql-sqlite]>=0.11',
		]);

		const hive = icebergHive.configSchema.parse({ uri: 'thrift://hive.internal:9083' });
		const hiveKerberos = icebergHive.configSchema.parse({
			uri: 'thrift://hive.internal:9083',
			kerberos: { enabled: true },
		});
		expect(icebergHive.resolveRequirements?.(hive)).toEqual(['pyiceberg[hive,pyarrow]>=0.11']);
		expect(icebergHive.resolveRequirements?.(hiveKerberos)).toEqual([
			'pyiceberg[hive,hive-kerberos,pyarrow]>=0.11',
		]);
	});

	it('rejects hosts, URIs, and identifiers that could smuggle URL structure', () => {
		const pgHost = (host: string) =>
			postgres.configSchema.safeParse({ ...(FIXTURES.postgres as object), host }).success;
		expect(pgHost('db.internal')).toBe(true);
		expect(pgHost('10.0.0.5')).toBe(true);
		expect(pgHost('2001:db8::1')).toBe(true);
		expect(pgHost('::1')).toBe(true);
		expect(pgHost('[::1]')).toBe(false);
		expect(pgHost('nothex::1')).toBe(false);
		expect(pgHost('::1/path')).toBe(false);
		expect(pgHost('db.internal/path')).toBe(false);
		expect(pgHost('db.internal:5432')).toBe(false);
		expect(pgHost('user@db.internal')).toBe(false);
		expect(pgHost('db internal')).toBe(false);

		// The exact IPv6 grammar is not expressible in JSON Schema, so the pattern
		// the web form validates against is a deliberate superset. It still carries
		// the whole security contract: no character of URL structure gets through.
		const schemas = Object.fromEntries(
			defaultRegistry()
				.describeAll()
				.map(({ kind, json_schema }) => [kind, json_schema]),
		) as Record<string, { properties: { host: { pattern: string } } }>;
		const pattern = new RegExp(schemas.postgres?.properties.host.pattern ?? '');
		for (const bad of ['[::1]', 'db.internal/x', 'a@b', 'a b', 'a?b', 'a#b', 'a%2fb', 'a\\b']) {
			expect(pattern.test(bad), bad).toBe(false);
		}
		expect(pattern.test('::ffff:192.0.2.128')).toBe(true);

		const trinoField = (field: Record<string, unknown>) =>
			trino.configSchema.safeParse({ ...(FIXTURES.trino as object), ...field }).success;
		expect(trinoField({ host: 'trino.internal' })).toBe(true);
		expect(trinoField({ host: 'trino.internal/x' })).toBe(false);
		expect(trinoField({ default_catalog: 'hive' })).toBe(true);
		expect(trinoField({ default_catalog: 'hive/../x' })).toBe(false);
		expect(trinoField({ default_schema: 'a b' })).toBe(false);

		const icebergUri = (uri: string) =>
			icebergRest.configSchema.safeParse({ ...(FIXTURES.iceberg_rest as object), uri }).success;
		expect(icebergUri('https://catalog.internal/api')).toBe(true);
		expect(icebergUri('catalog.internal')).toBe(false);
		expect(icebergUri('gopher://catalog.internal')).toBe(false);
	});

	it('iceberg_rest rejects embedded credentials in catalog and token endpoint URLs', () => {
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				uri: 'https://user:password@catalog.internal/api',
			}).success,
		).toBe(false);
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				auth: {
					method: 'oauth2_client_credentials',
					token_endpoint: 'https://client:secret@idp.internal/token',
					client_id: 'cid',
					client_secret: 'csec',
				},
			}).success,
		).toBe(false);
	});

	it('URL fields allow @ in paths but not in the authority', () => {
		expect(
			icebergRest.configSchema.safeParse({
				...(FIXTURES.iceberg_rest as object),
				uri: 'https://catalog.internal/users/alice@example.com',
			}).success,
		).toBe(true);
		expect(
			wandb.configSchema.safeParse({
				...(FIXTURES.wandb as object),
				base_url: 'https://api.example.com/users/alice@example.com',
			}).success,
		).toBe(true);
		expect(
			athena.configSchema.safeParse(
				fixtureFor(athena, { s3_staging_dir: 's3://staging/users/alice@example.com' }),
			).success,
		).toBe(true);
	});
});

/** Kinds whose sandbox contract is rendered by `renderConnection`. */
const CONNECTION_KINDS = [
	'mysql',
	'sqlserver',
	'mongodb',
	'clickhouse',
	'snowflake',
	'bigquery',
	'google_sheets',
	'redshift',
	'motherduck',
	'databricks',
	'athena',
	's3',
	'gcs',
	'azure_blob',
	'wandb',
	'huggingface',
];

describe('connection kinds (golden)', () => {
	const descriptorOf = (output: { files?: { path: string; content: string }[] }, name = 'prod') =>
		JSON.parse(
			output.files?.find(({ path }) => path.endsWith(`/${name}.json`))?.content ?? '{}',
		) as Record<string, unknown>;

	it('mysql: verifies the chain and hostname against the image CA bundle by default', () => {
		const out = renderFixture(mysql);
		const url = new URL(out.env?.MARIMOHUB_MYSQL_PROD_URL ?? '');
		expect(url.protocol).toBe('mysql+pymysql:');
		expect(url.username).toBe('svc%20user');
		expect(url.searchParams.get('ssl_ca')).toBe('/etc/ssl/certs/ca-certificates.crt');
		expect(descriptorOf(out).ssl).toEqual({
			mode: 'verify_identity',
			ca_path: '/etc/ssl/certs/ca-certificates.crt',
		});
		// The image's bundle is referenced, never copied into the sandbox.
		expect(out.files?.map(({ path }) => path)).toEqual(['mysql/prod.json']);
	});

	it('mysql: a pasted CA lands outside the workspace and ssl_ca points at it', () => {
		const out = renderFixture(mysql, { ssl: { mode: 'verify_identity', ca_bundle: 'CA' } });
		const caPath = `${INTEGRATIONS_DIR}/mysql/prod-ca.pem`;
		expect(new URL(out.env?.MARIMOHUB_MYSQL_PROD_URL ?? '').searchParams.get('ssl_ca')).toBe(
			caPath,
		);
		expect(out.files?.find(({ path }) => path === 'mysql/prod-ca.pem')?.content).toBe('CA');
	});

	it('mysql: a disabled connection renders no TLS argument at all', () => {
		const out = renderFixture(mysql, { ssl: { mode: 'disabled' } });
		expect(out.env?.MARIMOHUB_MYSQL_PROD_URL).not.toContain('ssl_ca');
	});

	it.each([
		[{ mode: 'verify_identity', ca_bundle: 'CA', ca_path: '/etc/ssl/certs/ca.crt' }, /only one of/],
		[{ mode: 'verify_identity', ca_path: 'certs/ca.crt' }, /absolute path/],
		[{ mode: 'verify_identity', ca_path: '/etc/../ca.crt' }, /absolute path/],
	])('mysql: rejects the CA settings %j', (ssl, message) => {
		const config = mysql.configSchema.parse(fixtureFor(mysql, { ssl }));
		expect(() => mysql.validate?.(config)).toThrow(message);
	});

	it('s3: claims the ambient AWS variables and the addressing style boto3 has no variable for', () => {
		const out = renderFixture(s3);
		expect(out.env).toMatchObject({
			AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
			AWS_SECRET_ACCESS_KEY: 's3-secret',
			AWS_REGION: 'us-east-1',
			AWS_DEFAULT_REGION: 'us-east-1',
			// Scoped to S3 so unrelated AWS calls still reach their own endpoints.
			AWS_ENDPOINT_URL_S3: 'https://minio.internal:9000',
			AWS_CONFIG_FILE: `${INTEGRATIONS_DIR}/s3/prod-aws.conf`,
			MARIMOHUB_S3_PROD_BUCKET: 'lake',
		});
		expect(out.env?.AWS_ENDPOINT_URL).toBeUndefined();
		expect(out.files?.find(({ path }) => path === 's3/prod-aws.conf')?.content).toContain(
			'addressing_style = path',
		);
		expect(descriptorOf(out).ambient_env).toContain('AWS_ACCESS_KEY_ID');
	});

	it('s3: an instance that claims nothing ambient stays under its own prefix', () => {
		const out = renderFixture(s3, { ambient_env: false });
		expect(Object.keys(out.env ?? {}).every((name) => name.startsWith('MARIMOHUB_S3_PROD_'))).toBe(
			true,
		);
		expect(out.files?.some(({ path }) => path.endsWith('-aws.conf'))).toBe(false);
	});

	it.each([true, false])('s3: multiple buckets work with ambient_env=%s', (ambientEnv) => {
		const rendered = ['notebooks', 'metrics'].map((name) => ({
			id: createIntegrationId(),
			name,
			kind: 's3',
			version: 1,
			output: renderFixture(s3, { bucket: name, ambient_env: ambientEnv }, name),
		}));
		const bundle = bundleIntegrations(rendered, createSessionId());
		expect(bundle.vars.MARIMOHUB_S3_NOTEBOOKS_BUCKET).toBe('notebooks');
		expect(bundle.vars.MARIMOHUB_S3_METRICS_BUCKET).toBe('metrics');
		if (ambientEnv) {
			expect(bundle.files.find((file) => file.path === bundle.vars.AWS_CONFIG_FILE)?.content).toBe(
				'[default]\ns3 =\n    addressing_style = path\n',
			);
		} else {
			expect(bundle.vars.AWS_CONFIG_FILE).toBeUndefined();
		}
	});

	it('s3: reports conflicting credentials without exposing values and explains the workaround', () => {
		const instances = (ambientEnv: boolean) =>
			['notebooks', 'metrics'].map((name) => ({
				id: createIntegrationId(),
				name,
				kind: 's3',
				version: 1,
				sharedEnvironment: { title: 'S3', ambientEnvToggle: true },
				output: renderFixture(
					s3,
					{
						ambient_env: name === 'notebooks' || ambientEnv,
						auth: {
							method: 'static',
							access_key_id: 'shared-key',
							secret_access_key: `${name}-secret`,
						},
					},
					name,
				),
			}));
		expect(() => bundleIntegrations(instances(true), createSessionId())).toThrow(
			new ValidationError(
				'Integrations "notebooks" and "metrics" set the same environment variable "AWS_SECRET_ACCESS_KEY" to different values. ' +
					'For S3 connections: Disable "Ambient env" in advanced settings on all but one connection. Namespaced settings remain available.',
			),
		);
		const bundle = bundleIntegrations(instances(false), createSessionId());
		expect(bundle.vars.AWS_SECRET_ACCESS_KEY).toBe('notebooks-secret');
		expect(bundle.vars.MARIMOHUB_S3_METRICS_SECRET_ACCESS_KEY).toBe('metrics-secret');
	});

	it('snowflake: a password rides in the URL, a key pair rides in a file', () => {
		expect(renderFixture(snowflake).env?.MARIMOHUB_SNOWFLAKE_PROD_URL).toBe(
			'snowflake://svc:sf-pw@myorg-account1/analytics/public?warehouse=compute_wh',
		);

		const keyPair = renderFixture(snowflake, {
			auth: { method: 'key_pair', private_key: 'PEM', private_key_passphrase: 'phrase' },
		});
		expect(keyPair.env?.MARIMOHUB_SNOWFLAKE_PROD_URL).toBeUndefined();
		expect(keyPair.env?.MARIMOHUB_SNOWFLAKE_PROD_PRIVATE_KEY_PATH).toBe(
			`${INTEGRATIONS_DIR}/snowflake/prod-key.pem`,
		);
		expect(keyPair.files?.find(({ path }) => path === 'snowflake/prod-key.pem')?.content).toBe(
			'PEM',
		);
	});

	it('google_sheets requires an ID and an explicit secret, and only mounts the key in a file', () => {
		const config = FIXTURES.google_sheets;
		for (const spreadsheet_id of [
			'',
			'../other',
			'https://docs.google.com/spreadsheets/d/id/edit',
			'id?fields=*',
		]) {
			expect(googleSheets.configSchema.safeParse({ ...config, spreadsheet_id }).success).toBe(
				false,
			);
		}
		expect(googleSheets.configSchema.safeParse({ spreadsheet_id: 'id' }).success).toBe(false);
		const out = renderFixture(googleSheets);
		expect(out.env).toMatchObject({
			MARIMOHUB_GOOGLE_SHEETS_PROD_SPREADSHEET_ID: 'example-sheet-ID',
			MARIMOHUB_GOOGLE_SHEETS_PROD_CREDENTIALS_PATH: `${INTEGRATIONS_DIR}/google_sheets/credentials/prod-sa.json`,
		});
		expect(JSON.stringify(out.env)).not.toContain('example-key');
		expect(
			out.files?.find((file) => file.path === 'google_sheets/credentials/prod-sa.json')?.content,
		).toContain('example-key');
		const snippet = googleSheets.databaseBrowse?.snippet('prod', ['tabs'], "John's tab");
		expect(snippet).toContain("'John''s tab'!A1:Z101");
		expect(snippet).toContain('spreadsheets.readonly');
		expect(snippet).toContain('FORMATTED_VALUE');
		expect(snippet).not.toContain('example-key');
	});

	it('google_sheets: keeps credentials separate from similarly named descriptors', () => {
		const instances = ['sales', 'sales-sa'].map((name) => ({
			id: createIntegrationId(),
			name,
			kind: 'google_sheets',
			version: 1,
			output: renderFixture(googleSheets, { credentials_json: `${name}-key` }, name),
		}));
		const { files, vars } = bundleIntegrations(instances, createSessionId());
		for (const { name } of instances) {
			const path = vars[`MARIMOHUB_GOOGLE_SHEETS_${envSegment(name)}_CREDENTIALS_PATH`];
			expect(files.find((file) => file.path === path)?.content).toBe(`${name}-key`);
			const descriptor = files.find(
				(file) => file.path === `${INTEGRATIONS_DIR}/google_sheets/${name}.json`,
			);
			expect(JSON.parse(descriptor!.content)).toMatchObject({ credentials_path: path });
		}
	});

	it('bigquery: the service-account key is referenced by path, never inlined', () => {
		const out = renderFixture(bigquery);
		const path = `${INTEGRATIONS_DIR}/bigquery/prod-sa.json`;
		expect(out.env?.MARIMOHUB_BIGQUERY_PROD_URL).toBe(
			`bigquery://analytics-prod/events?credentials_path=${encodeURIComponent(path)}&location=US`,
		);
		expect(out.files?.find((file) => file.path === 'bigquery/prod-sa.json')?.content).toContain(
			'bq-key',
		);
		// Left to a GCS integration by default, so the two can coexist.
		expect(out.env?.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
		const claimed = renderFixture(bigquery, { ambient_env: true });
		expect(claimed.env?.GOOGLE_APPLICATION_CREDENTIALS).toBe(path);
	});

	it('bigquery and gcs can both hold a key without fighting over the Google variables', () => {
		const rendered = [bigquery, gcs].map((def, index) => ({
			id: `intg-000000000000000${index}` as never,
			name: def.kind,
			kind: def.kind,
			version: 1,
			output: renderFixture(def, {}, def.kind),
		}));
		const bundle = bundleIntegrations(rendered, createSessionId());
		expect(bundle.vars.GOOGLE_APPLICATION_CREDENTIALS).toBe(`${INTEGRATIONS_DIR}/gcs/gcs-sa.json`);
	});

	// The dialect reads both from the query string; a schema in the path is not a
	// default schema, it is dropped.
	it('databricks: catalog and schema ride in the query, not the path', () => {
		expect(renderFixture(databricks, { schema: 'sales' }).env?.MARIMOHUB_DATABRICKS_PROD_URL).toBe(
			'databricks://token:dapi-token@dbc-1234abcd-5678.cloud.databricks.com:443' +
				'?http_path=%2Fsql%2F1.0%2Fwarehouses%2Fabc123&catalog=main&schema=sales',
		);
	});

	it('databricks: token auth renders a URL, an OAuth service principal does not', () => {
		expect(renderFixture(databricks).env?.MARIMOHUB_DATABRICKS_PROD_URL).toBe(
			'databricks://token:dapi-token@dbc-1234abcd-5678.cloud.databricks.com:443' +
				'?http_path=%2Fsql%2F1.0%2Fwarehouses%2Fabc123&catalog=main',
		);

		const oauth = renderFixture(databricks, {
			auth: { method: 'oauth_m2m', client_id: 'cid', client_secret: 'csec' },
		});
		expect(oauth.env?.MARIMOHUB_DATABRICKS_PROD_URL).toBeUndefined();
		expect(oauth.env?.MARIMOHUB_DATABRICKS_PROD_CLIENT_SECRET).toBe('csec');
	});

	it('athena: ambient credentials keep the empty userinfo PyAthena needs', () => {
		const ambient = renderFixture(athena, { auth: { method: 'ambient' } });
		expect(ambient.env?.MARIMOHUB_ATHENA_PROD_URL).toBe(
			'awsathena+rest://:@athena.us-east-1.amazonaws.com:443/default' +
				'?s3_staging_dir=s3%3A%2F%2Fstaging%2Fathena%2F&work_group=primary&catalog_name=AwsDataCatalog',
		);
		expect(renderFixture(athena).env?.MARIMOHUB_ATHENA_PROD_URL).toContain(
			'awsathena+rest://AKIAATHENA:athena-secret@athena.us-east-1.amazonaws.com:443/',
		);
	});

	// China is a separate partition with its own DNS suffix; GovCloud is not.
	it.each([
		['cn-north-1', 'athena.cn-north-1.amazonaws.com.cn'],
		['us-gov-west-1', 'athena.us-gov-west-1.amazonaws.com'],
	])('athena: %s resolves to %s', (region, host) => {
		expect(renderFixture(athena, { region }).env?.MARIMOHUB_ATHENA_PROD_URL).toContain(
			`@${host}:443/`,
		);
	});

	// Stored and shown in plaintext, and kept in the version history — nothing
	// would ever decrypt a credential smuggled in here.
	it('athena: rejects a staging URI carrying credentials', () => {
		expect(
			athena.configSchema.safeParse(
				fixtureFor(athena, { s3_staging_dir: 's3://AKIA:secret@bucket/prefix' }),
			).success,
		).toBe(false);
	});

	it('mongodb: an SRV connection resolves its members from DNS, so it carries no port', () => {
		const out = renderFixture(mongodb);
		expect(out.env?.MARIMOHUB_MONGODB_PROD_URL).toBe(
			'mongodb+srv://svc:mongo-pw@cluster0.abcde.mongodb.net/analytics?authSource=admin&tls=true',
		);
		expect(out.env?.MARIMOHUB_MONGODB_PROD_PORT).toBeUndefined();

		const direct = renderFixture(mongodb, { scheme: 'mongodb' });
		expect(direct.env?.MARIMOHUB_MONGODB_PROD_URL).toContain('mongodb.net:27017/');
	});

	it('motherduck: the token rides in the md: string because DuckDB wants a lower-case name', () => {
		const out = renderFixture(motherduck);
		expect(out.env?.MARIMOHUB_MOTHERDUCK_PROD_URL).toBe('md:analytics?motherduck_token=md-token');
		expect(descriptorOf(out).url_env).toBe('MARIMOHUB_MOTHERDUCK_PROD_URL');
	});

	// `https:///api` parses to the host `api`, so an empty authority would send
	// credentials somewhere the operator never named. The out-of-range port and
	// the stray percent escape are where `new URL` throws — without them a save
	// succeeds and the connection test dies building its own URL.
	it.each([
		'https:///api',
		'https://user:pw@host',
		'https://',
		'https://ho st',
		'https://host:65536',
		'https://host:0',
		'https://%zz',
	])('endpoint fields reject %s', (endpoint) => {
		expect(huggingFace.configSchema.safeParse({ token: 't', endpoint }).success).toBe(false);
		expect(s3.configSchema.safeParse({ endpoint_url: endpoint }).success).toBe(false);
	});

	it.each(['https://host:65535', 'https://[::1]:8443/p', 'http://minio.internal:9000'])(
		'endpoint fields accept %s',
		(endpoint) => {
			expect(s3.configSchema.safeParse({ endpoint_url: endpoint }).success).toBe(true);
		},
	);

	it.each([
		['https://hub.internal', 'https://hub.internal/api/whoami-v2'],
		['https://hub.internal/', 'https://hub.internal/api/whoami-v2'],
		['https://hub.internal/prefix/', 'https://hub.internal/prefix/api/whoami-v2'],
	])('huggingface: probes %s at %s', async (endpoint, expected) => {
		const calls: string[] = [];
		const probe: IntegrationProbe = {
			connect: () => Promise.reject(new Error('unused')),
			fetch: (url) => {
				calls.push(url);
				return Promise.resolve({ ok: true, status: 200, json: async () => ({ name: 'ada' }) });
			},
		};
		const config = huggingFace.configSchema.parse({ token: 'hf-token', endpoint });
		await huggingFace.testConnection?.(config, probe);
		expect(calls[0]).toBe(expected);
	});

	it('sqlserver: the default driver the form shows is the one a save renders', () => {
		const shown = sqlserver.configSchema.shape.driver.def.defaultValue;
		expect(shown).toEqual({
			name: 'pyodbc',
			odbc_driver: 'ODBC Driver 18 for SQL Server',
			encrypt: true,
			trust_server_certificate: false,
		});
		const url = renderFixture(sqlserver).env?.MARIMOHUB_MSSQL_PROD_URL ?? '';
		expect(url).toContain('Encrypt=yes');
		expect(url).toContain('TrustServerCertificate=no');
	});

	it.each([
		['my..bucket', false],
		['192.168.1.1', false],
		['ab', false],
		['UPPER', false],
		['my-bucket', true],
		['my.bucket.name', true],
	])('object stores reject the invalid bucket name %s', (bucket, valid) => {
		expect(s3.configSchema.safeParse({ bucket }).success).toBe(valid);
		expect(gcs.configSchema.safeParse({ bucket }).success).toBe(valid);
	});

	it.each([
		['192.168.1.1', false, true],
		['999.999.999.999', true, false],
		['warehouse', true, false],
		['warehouse_name', false, false],
	] as const)('applies the shared S3 DNS policy to %s', (value, validBucket, ipHost) => {
		expect(isValidS3Bucket(value)).toBe(validBucket);
		expect(isIpAddressHost(value)).toBe(ipHost);
	});

	// Validated apart because the provider rules genuinely differ; a shared
	// subset would reject buckets that exist.
	it('gcs takes the names its own rules allow, and refuses the reserved ones', () => {
		const dotted = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(30)].join('.');
		expect(dotted).toHaveLength(222);
		for (const [bucket, valid] of [
			['my_bucket', true],
			[dotted, true],
			[`${dotted}e`, false],
			// Each dot-separated part is still capped at 63.
			['x'.repeat(64), false],
			['goog-bucket', false],
			['my-google-bucket', false],
		] as const) {
			expect(gcs.configSchema.safeParse({ bucket }).success, bucket.slice(0, 20)).toBe(valid);
		}
		// S3 has neither the underscore nor the 222-character dotted form.
		expect(s3.configSchema.safeParse({ bucket: 'my_bucket' }).success).toBe(false);
		expect(s3.configSchema.safeParse({ bucket: dotted }).success).toBe(false);
	});

	it('wandb and huggingface keep their caches out of the notebook workspace', () => {
		expect(renderFixture(wandb).env).toEqual({
			WANDB_API_KEY: 'wandb-key',
			WANDB_BASE_URL: 'https://api.wandb.ai',
			WANDB_ENTITY: 'marimo',
			WANDB_PROJECT: 'hub',
			WANDB_MODE: 'online',
			WANDB_DIR: '/tmp/marimohub-wandb',
		});
		expect(renderFixture(huggingFace).env).toEqual({
			HF_TOKEN: 'hf-token',
			HF_ENDPOINT: 'https://huggingface.co',
			HF_HOME: '/tmp/marimohub-huggingface',
		});
	});

	// The descriptor exists so notebook code can introspect a connection. That is
	// only safe while it names each secret's variable instead of quoting its value.
	// The Iceberg and PySpark kinds are excluded on purpose: their rendered files
	// are the tool's own configuration document, which the tool expects to hold
	// credentials.
	it('every connection descriptor names its secrets rather than carrying them', () => {
		const registry = defaultRegistry();
		for (const kind of CONNECTION_KINDS) {
			const def = registry.get(kind);
			const descriptor = descriptorOf(renderFixture(def));
			const secrets = secretValuesOf(
				def.configSchema.parse(FIXTURES[kind]),
				registry.secretPathsOf(kind),
			);
			expect(secrets.length, `${kind} fixture must configure a secret`).toBeGreaterThan(0);
			for (const value of secrets) {
				expect(JSON.stringify(descriptor), `${def.kind} descriptor`).not.toContain(value);
			}
		}
	});
});

// These names are marimo's, not ours: each plugin under
// `marimo/_data/data_source_discovery/plugins` offers a connection only when
// every one of its required variables is set, so pinning them here is what keeps
// a rename — on either side — from silently turning discovery off.
const DISCOVERY_CONTRACT = [
	{ kind: 'postgres', required: ['PGHOST', 'PGUSER', 'PGDATABASE'], overrides: {} },
	{
		kind: 'mysql',
		required: ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE', 'MYSQL_PASSWORD'],
		overrides: { ssl: { mode: 'disabled' } },
	},
	{ kind: 'trino', required: ['TRINO_HOST', 'TRINO_USER', 'TRINO_CATALOG'], overrides: {} },
	{ kind: 'pyspark', required: ['SPARK_REMOTE'], overrides: {} },
	{ kind: 's3', required: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], overrides: {} },
];

describe('marimo data-source discovery', () => {
	it.each(DISCOVERY_CONTRACT)(
		'$kind sets every variable the discovery plugin requires',
		({ kind, required, overrides }) => {
			const def = defaultRegistry().get(kind);
			const config = def.configSchema.parse(fixtureFor(def, { ambient_env: true, ...overrides }));
			expect(() => def.validate?.(config)).not.toThrow();
			const output = renderDefinition(def, config);
			const env = kind === 's3' ? (output.env ?? {}) : (output.discoveryEnv ?? {});
			for (const name of required) {
				expect(env[name], `${kind} must set ${name}`).toBeTruthy();
			}
		},
	);

	it.each(DISCOVERY_CONTRACT.filter(({ kind }) => kind !== 's3'))(
		'$kind enables discovery by default',
		({ kind, required, overrides }) => {
			const def = defaultRegistry().get(kind);
			const config = def.configSchema.parse(fixtureFor(def, overrides));
			const output = renderDefinition(def, config);
			for (const name of required) expect(output.discoveryEnv?.[name], name).toBeTruthy();
		},
	);

	it.each(DISCOVERY_CONTRACT.filter(({ kind }) => kind !== 's3'))(
		'$kind claims nothing outside its own prefix until asked',
		({ kind, required }) => {
			const env =
				renderFixture(defaultRegistry().get(kind), { ambient_env: false }).discoveryEnv ?? {};
			for (const name of required) expect(env[name], name).toBeUndefined();
		},
	);

	// libpq reads PGSSLMODE for any parameter the caller left unset, and the
	// connection marimo builds sets none — so these are what stop a discovered
	// connection from being a weaker one to the same server.
	it('postgres: the discovered connection verifies exactly like the rendered URL', () => {
		const env = renderFixture(postgres, { ambient_env: true }).discoveryEnv ?? {};
		expect(env.PGSSLMODE).toBe('verify-full');
		expect(env.PGSSLROOTCERT).toBe('/etc/ssl/certs/ca-certificates.crt');

		const custom = renderFixture(postgres, {
			ambient_env: true,
			ssl: { mode: 'verify-ca', ca_bundle: 'CA' },
		}).discoveryEnv;
		expect(custom?.PGSSLMODE).toBe('verify-ca');
		expect(custom?.PGSSLROOTCERT).toBe(`${INTEGRATIONS_DIR}/postgres/prod-ca.pem`);
	});

	it('mysql: falls back to its notebook snippet when discovery cannot preserve TLS', () => {
		const config = mysql.configSchema.parse(fixtureFor(mysql, { ambient_env: true }));
		expect(() => mysql.validate?.(config)).not.toThrow();
		const output = renderDefinition(mysql, config);
		expect(output.discoveryEnv).toBeUndefined();
		expect(output.warnings).toEqual([expect.stringMatching(/cannot carry its MySQL TLS settings/)]);
	});

	it('trino: exports the password so the discovered connection authenticates over HTTPS', () => {
		const env = renderFixture(trino, { ambient_env: true }).discoveryEnv ?? {};
		expect(env.TRINO_CATALOG).toBe('hive');
		expect(env.TRINO_PASSWORD).toBe('pw');
	});

	it('keeps discovery enabled when marimo omits optional connection settings', () => {
		const trinoOutput = renderFixture(trino, {
			ambient_env: true,
			legacy_prepared_statements: false,
		});
		expect(trinoOutput.discoveryEnv?.TRINO_HOST).toBe('trino.internal');
		expect(trinoOutput.warnings).toEqual([]);
		expect(
			new URL(trinoOutput.env?.MARIMOHUB_TRINO_PROD_URL ?? '').searchParams.get(
				'legacy_prepared_statements',
			),
		).toBe('false');

		const pysparkOutput = renderFixture(pyspark, { ambient_env: true, app_name: 'analytics' });
		expect(pysparkOutput.discoveryEnv?.SPARK_REMOTE).toContain('spark.internal');
		expect(pysparkOutput.warnings).toEqual([]);
		const descriptor = JSON.parse(pysparkOutput.files?.[0]?.content ?? '') as Record<
			string,
			unknown
		>;
		expect(descriptor.app_name).toBe('analytics');
	});

	it.each([
		[{ default_catalog: undefined }, /requires a default catalog/],
		[{ auth: { method: 'jwt', token: 'jwt-token' } }, /Basic authentication over HTTPS/],
		[{ auth: { method: 'none' } }, /Basic authentication over HTTPS/],
		// Nothing carries a private CA or a disabled check into the discovered
		// connection, so it would verify differently than the configured one.
		[{ tls: { verification: 'custom_ca', ca_bundle: 'CA' } }, /custom Trino TLS/],
		[{ tls: { verification: 'disabled' } }, /custom Trino TLS/],
		// marimo authenticates as TRINO_USER, so a separate query user cannot be
		// expressed — the discovered connection would use the wrong credential.
		[{ user: 'analyst' }, /same Trino query user/],
		[{ source: 'marimohub' }, /configured Trino source/],
		[{ session_properties: { join_distribution_type: 'BROADCAST' } }, /session properties/],
		[{ roles: { hive: 'analyst' } }, /configured Trino roles/],
		[{ client_tags: [{ value: 'interactive' }] }, /client tags/],
		[{ http_headers: [{ name: 'X-Trace', value: 'trace' }] }, /HTTP headers/],
		[{ extra_credentials: [{ name: 'tenant', value: 'acme' }] }, /extra credentials/],
		[{ timezone: 'America/New_York' }, /configured Trino timezone/],
		[{ encoding: [{ value: 'json+zstd' }] }, /configured Trino encoding/],
		[{ max_attempts: 5 }, /maximum attempts/],
		[{ request_timeout_seconds: 30 }, /request timeout/],
		[{ heartbeat_interval_seconds: 10 }, /heartbeat interval/],
		[{ isolation_level: 'READ_COMMITTED' }, /isolation level/],
		[{ legacy_primitive_types: true }, /legacy primitive types/],
	])('trino: falls back when discovery cannot express the config (%j)', (overrides, message) => {
		const config = trino.configSchema.parse(fixtureFor(trino, { ambient_env: true, ...overrides }));
		expect(() => trino.validate?.(config)).not.toThrow();
		const output = renderDefinition(trino, config);
		expect(output.discoveryEnv).toBeUndefined();
		expect(output.warnings?.join(' ')).toMatch(message);
	});

	it.each([
		[{ spark_config: { 'spark.sql.session.timeZone': 'UTC' } }, /Spark session properties/],
		[
			{
				secret_spark_config: [{ name: 'spark.hadoop.fs.s3a.secret.key', value: 's3-secret' }],
			},
			/secret Spark session properties/,
		],
	])('pyspark: falls back when discovery cannot express the config (%j)', (overrides, message) => {
		const config = pyspark.configSchema.parse(
			fixtureFor(pyspark, { ambient_env: true, ...overrides }),
		);
		expect(() => pyspark.validate?.(config)).not.toThrow();
		const output = renderDefinition(pyspark, config);
		expect(output.discoveryEnv).toBeUndefined();
		expect(output.env?.MARIMOHUB_PYSPARK_PROD_CONFIG).toBe(`${INTEGRATIONS_DIR}/pyspark/prod.json`);
		expect(output.files?.some(({ path }) => path === 'pyspark/prod.json')).toBe(true);
		expect(output.warnings?.join(' ')).toMatch(message);
	});

	it('two instances claiming the same variables discover one and warn about the fallback', () => {
		const rendered = ['prod', 'staging'].map((name, index) => ({
			id: `intg-00000000000000${index}0` as never,
			name,
			kind: 'postgres',
			version: 1,
			output: renderFixture(postgres, { ambient_env: true, host: `${name}.internal` }, name),
		}));
		const bundle = bundleIntegrations(rendered, createSessionId());
		expect(bundle.vars.PGHOST).toBe('prod.internal');
		expect(bundle.warnings).toEqual([
			expect.stringMatching(/"staging".*not automatic data-source discovery.*"prod"/),
		]);
	});
});

describe('cross-kind bundle', () => {
	const synthetic = (
		name: string,
		output: { files?: { path: string; content: string }[]; env?: Record<string, string> },
	) => ({
		id: 'intg-0000000000000001' as never,
		name,
		kind: 'synthetic',
		version: 1,
		output,
	});

	it('one instance of every kind bundles without path or env collisions', () => {
		const sessionId = createSessionId();
		const rendered = defaultRegistry()
			.list()
			.map((def, i) => ({
				id: `intg-000000000000000${i}` as never,
				name: `inst-${def.kind.replaceAll('_', '-')}`,
				kind: def.kind,
				version: 1,
				output: def.render(input(FIXTURES[def.kind], def, `inst-${def.kind.replaceAll('_', '-')}`)),
			}));
		const bundle = bundleIntegrations(rendered, sessionId);
		expect(bundle.attachments).toHaveLength(defaultRegistry().list().length);
		expect(
			bundle.files
				.filter((f) => !f.relativeTo)
				.every((f) => f.path.startsWith(`${INTEGRATIONS_DIR}/`)),
		).toBe(true);
		expect(bundle.files.filter((f) => f.relativeTo === 'home')).toEqual([
			{ path: '.claude/CLAUDE.md', content: 'Use polars for data analysis.', relativeTo: 'home' },
		]);
		const pyiceberg = bundle.files.find((file) => file.path.endsWith('/.pyiceberg.yaml'));
		const config = parse(pyiceberg?.content ?? '') as {
			catalog: Record<string, { type: string }>;
		};
		expect(
			Object.values(config.catalog)
				.map(({ type }) => type)
				.sort(),
		).toEqual(['bigquery', 'dynamodb', 'glue', 'hive', 'rest', 'sql']);
	});

	it('two instances of the same kind coexist (name-parameterized paths/env)', () => {
		const rendered = ['prod', 'staging'].map((name, i) => ({
			id: `intg-00000000000000${i}0` as never,
			name,
			kind: 'postgres',
			version: 1,
			output: postgres.render(input(FIXTURES.postgres, postgres, name)),
		}));
		expect(() => bundleIntegrations(rendered, createSessionId())).not.toThrow();
	});

	it("manifest.json echoes each instance's declared requirements", () => {
		const rendered = [
			{
				id: 'intg-0000000000000001' as never,
				name: 'prod',
				kind: 'postgres',
				version: 2,
				requirements: postgres.requirements,
				output: postgres.render(input(FIXTURES.postgres, postgres)),
			},
		];
		const bundle = bundleIntegrations(rendered, createSessionId());
		const manifestFile = bundle.files.find((f) => f.path.endsWith('/manifest.json'));
		const manifest = JSON.parse(manifestFile?.content ?? '') as {
			integrations: { requirements?: string[] }[];
		};
		expect(manifest.integrations[0].requirements).toEqual(postgres.requirements);
	});

	it.each([
		'/absolute.json',
		'../escape.json',
		'a/../escape.json',
		'a/./file.json',
		'a//file.json',
		'a\\file.json',
		'a/secret\0.json',
		'a/secret\n.json',
		'a/secret\u007f.json',
	])('rejects an unsafe rendered path: %s', (path) => {
		expect(() =>
			bundleIntegrations(
				[synthetic('unsafe', { files: [{ path, content: 'x' }] })],
				createSessionId(),
			),
		).toThrow(/invalid file path/);
	});

	it('escapes control characters in unsafe rendered path errors', () => {
		const error = captureValidationError(() =>
			bundleIntegrations(
				[synthetic('unsafe', { files: [{ path: 'a/secret\n.json', content: 'x' }] })],
				createSessionId(),
			),
		);
		expect(String(error)).toContain('a/secret\\n.json');
		expect(String(error)).not.toContain('a/secret\n.json');
	});

	it('rejects manifest replacement and cross-integration file collisions', () => {
		expect(() =>
			bundleIntegrations(
				[synthetic('unsafe', { files: [{ path: 'manifest.json', content: '{}' }] })],
				createSessionId(),
			),
		).toThrow(/may not render/);

		expect(() =>
			bundleIntegrations(
				[
					synthetic('first', { files: [{ path: 'shared.json', content: 'a' }] }),
					synthetic('second', { files: [{ path: 'shared.json', content: 'b' }] }),
				],
				createSessionId(),
			),
		).toThrow(/both render/);
	});

	it('rejects conflicting shared YAML leaves', () => {
		const withYaml = (name: string, value: string) => ({
			...synthetic(name, {}),
			output: {
				yamlFiles: [{ path: 'shared.yaml', value: { config: { same: value } } }],
			},
		});
		expect(() =>
			bundleIntegrations([withYaml('first', 'a'), withYaml('second', 'b')], createSessionId()),
		).toThrow(/Integrations "first" and "second" disagree on "same"/);
	});

	it.each(['PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'lowercase', 'HAS-DASH'])(
		'rejects a forbidden or malformed environment name: %s',
		(name) => {
			expect(() =>
				bundleIntegrations([synthetic('unsafe', { env: { [name]: 'x' } })], createSessionId()),
			).toThrow(/forbidden or malformed env name/);
		},
	);

	it.each(['secret\0value', 'secret\nvalue', 'secret\tvalue', 'secret\u007fvalue'])(
		'rejects a rendered environment value containing a control character',
		(value) => {
			expect(() =>
				bundleIntegrations([synthetic('unsafe', { env: { SAFE_NAME: value } })], createSessionId()),
			).toThrow(/control character/);
		},
	);

	it('does not echo rendered environment or YAML values in validation errors', () => {
		const secret = 'do-not-log-this-secret';
		const messages = [
			[synthetic('unsafe', { env: { SAFE_NAME: `${secret}\n` } })],
			[
				synthetic('first', { env: { SHARED: secret } }),
				synthetic('second', { env: { SHARED: 'other' } }),
			],
		];
		for (const rendered of messages) {
			const error = captureValidationError(() => bundleIntegrations(rendered, createSessionId()));
			expect(String(error)).not.toContain(secret);
		}

		const error = captureValidationError(() =>
			bundleIntegrations(
				[
					{
						...synthetic('first', {}),
						output: { yamlFiles: [{ path: 'shared.yaml', value: { option: secret } }] },
					},
					{
						...synthetic('second', {}),
						output: { yamlFiles: [{ path: 'shared.yaml', value: { option: 'other' } }] },
					},
				],
				createSessionId(),
			),
		);
		expect(String(error)).not.toContain(secret);
	});

	it('rejects conflicting environment values but permits an identical shared value', () => {
		expect(() =>
			bundleIntegrations(
				[
					synthetic('first', { env: { SHARED: 'a' } }),
					synthetic('second', { env: { SHARED: 'b' } }),
				],
				createSessionId(),
			),
		).toThrow(/different values/);
		expect(() =>
			bundleIntegrations(
				[
					synthetic('first', { env: { SHARED: 'same' } }),
					synthetic('second', { env: { SHARED: 'same' } }),
				],
				createSessionId(),
			),
		).not.toThrow();
	});
});

// The schema dialect the web form renderer supports. Every registered kind's
// JSON Schema must stay inside it — fail at CI, not in front of a user.
describe('schema dialect', () => {
	type Node = Record<string, unknown>;

	function walk(node: Node, path: string, kind: string): void {
		if (node[SECRET_MARK] === true) {
			expect(node.type, `${kind}:${path} secret must be a string`).toBe('string');
			expect(node.minLength, `${kind}:${path} secret must be zSecret()`).toBe(1);
			expect(node.writeOnly, `${kind}:${path} secret must be write-only`).toBe(true);
			return;
		}
		const union = (node.oneOf ?? node.anyOf) as Node[] | undefined;
		if (union) {
			expect(node.discriminator, `${kind}:${path} union must declare its discriminator`).toEqual({
				propertyName: expect.any(String),
			});
			for (const branch of union) {
				expect(branch.type, `${kind}:${path} union branches must be objects`).toBe('object');
				const props = branch.properties as Record<string, Node>;
				const hasDiscriminator = Object.values(props).some((p) => typeof p.const === 'string');
				expect(hasDiscriminator, `${kind}:${path} union branch needs a const discriminator`).toBe(
					true,
				);
				walk(branch, path, kind);
			}
			return;
		}
		switch (node.type) {
			case 'object': {
				const props = (node.properties ?? {}) as Record<string, Node>;
				if (node.properties !== undefined) {
					expect(node.additionalProperties, `${kind}:${path} fixed object must be strict`).toBe(
						false,
					);
				}
				for (const [key, child] of Object.entries(props)) walk(child, `${path}.${key}`, kind);
				const additional = node.additionalProperties as Node | undefined;
				if (additional && typeof additional === 'object') {
					expect(additional.type, `${kind}:${path} record values must be strings`).toBe('string');
					expect(
						additional[SECRET_MARK],
						`${kind}:${path} record values must not be secret`,
					).toBeUndefined();
				}
				break;
			}
			case 'array': {
				// The form's only array widget is the object-list; scalar-item arrays
				// would render as empty, uneditable rows.
				const items = node.items as Node | undefined;
				expect(items?.type, `${kind}:${path} array items must be objects`).toBe('object');
				walk(items as Node, `${path}[*]`, kind);
				break;
			}
			case 'string':
			case 'number':
			case 'integer':
			case 'boolean':
				break;
			default:
				throw new Error(`${kind}:${path} uses unsupported schema node: ${JSON.stringify(node)}`);
		}
	}

	it('the walker itself rejects out-of-dialect nodes (guards the guard)', () => {
		expect(() => walk({ type: 'array', items: { type: 'string' } }, '$', 'synthetic')).toThrow();
		expect(() => walk({ type: 'tuple' }, '$', 'synthetic')).toThrow();
		expect(() => walk({ [SECRET_MARK]: true, type: 'number' }, '$', 'synthetic')).toThrow();
	});

	it('every registered kind stays inside the supported dialect', () => {
		for (const descriptor of defaultRegistry().describeAll()) {
			walk(descriptor.json_schema, '$', descriptor.kind);
		}
	});

	it('rejects unknown fields in every root config', () => {
		for (const def of defaultRegistry().list()) {
			expect(
				def.configSchema.safeParse({ ...(FIXTURES[def.kind] as object), unknown_field: true })
					.success,
				def.kind,
			).toBe(false);
		}
	});

	it('publishes only portable regular expressions', () => {
		const unsupported = /\(\?[=!<]|\\[1-9]/;
		const visit = (node: unknown, kind: string): void => {
			if (typeof node !== 'object' || node === null) return;
			const record = node as Record<string, unknown>;
			if (typeof record.pattern === 'string') {
				expect(unsupported.test(record.pattern), `${kind}: ${record.pattern}`).toBe(false);
			}
			for (const value of Object.values(record)) {
				if (Array.isArray(value)) value.forEach((item) => visit(item, kind));
				else visit(value, kind);
			}
		};
		for (const descriptor of defaultRegistry().describeAll()) {
			visit(descriptor.json_schema, descriptor.kind);
		}
	});

	it('describes every migration step for versioned kinds', () => {
		for (const def of defaultRegistry().list()) {
			if (def.schemaVersion === 1) continue;
			expect(def.migrate, `${def.kind} migration function`).toBeTypeOf('function');
			const steps = new Set((def.migrations ?? []).map(({ from, to }) => `${from}:${to}`));
			for (let from = 1; from < def.schemaVersion; from++) {
				expect(steps.has(`${from}:${from + 1}`), `${def.kind} v${from} → v${from + 1}`).toBe(true);
			}
		}
	});

	it('a path marked secret in one union branch is marked in every branch it appears in', () => {
		for (const descriptor of defaultRegistry().describeAll()) {
			const byPath = new Map<string, boolean>();
			const visit = (node: Node, path: string): void => {
				if (typeof node !== 'object' || node === null) return;
				const marked = node[SECRET_MARK] === true;
				if (node.type === 'string') {
					const prior = byPath.get(path);
					expect(
						prior === undefined || prior === marked,
						`${descriptor.kind}:${path} is secret in one union branch but not another`,
					).toBe(true);
					byPath.set(path, marked);
				}
				const props = node.properties as Record<string, Node> | undefined;
				if (props) for (const [k, c] of Object.entries(props)) visit(c, `${path}.${k}`);
				const union = (node.oneOf ?? node.anyOf) as Node[] | undefined;
				if (union) for (const b of union) visit(b, path);
				if (node.items) visit(node.items as Node, `${path}[*]`);
			};
			visit(descriptor.json_schema, '$');
		}
	});

	it('ui hint keys reference real config paths', () => {
		for (const descriptor of defaultRegistry().describeAll()) {
			const valid = new Set<string>();
			const collect = (node: Node, path: string): void => {
				if (typeof node !== 'object' || node === null) return;
				if (path) valid.add(path);
				const props = node.properties as Record<string, Node> | undefined;
				if (props) {
					for (const [k, c] of Object.entries(props)) collect(c, path ? `${path}.${k}` : k);
				}
				const union = (node.oneOf ?? node.anyOf) as Node[] | undefined;
				if (union) for (const b of union) collect(b, path);
				if (node.items) collect(node.items as Node, `${path}.*`);
			};
			collect(descriptor.json_schema, '');
			for (const hintPath of Object.keys(descriptor.ui_hints)) {
				expect(
					valid.has(hintPath),
					`${descriptor.kind}: ui hint "${hintPath}" matches no field`,
				).toBe(true);
			}
		}
	});
});

describe('testConnection goes through the injected probe only', () => {
	const snowflakeOAuth = fixtureFor(snowflake, {
		auth: { method: 'oauth', token: 'sf-oauth-token' },
	});

	function probeConfig(def: IntegrationDefinition) {
		return def.configSchema.parse(def.kind === 'snowflake' ? snowflakeOAuth : FIXTURES[def.kind]);
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function recordingProbe(respond: (url: string) => unknown) {
		const calls: { url: string; init?: ProbeRequestInit }[] = [];
		const connections: ProbeConnectRequest[] = [];
		const probe: IntegrationProbe = {
			connect: (request) => {
				connections.push(request);
				return Promise.resolve();
			},
			fetch: (url, init) => {
				calls.push({ url, init });
				return Promise.resolve({
					ok: true,
					status: 200,
					headers: { 'content-type': 'application/json' },
					json: async () => respond(url),
				});
			},
		};
		return { probe, calls, connections };
	}

	it('never touches ambient fetch (the SSRF boundary is the probe)', async () => {
		vi.stubGlobal('fetch', () => {
			throw new Error('ambient fetch used in testConnection');
		});
		const { probe } = recordingProbe((url) =>
			url.includes('.snowflakecomputing.com/')
				? [{ name: 'ANALYTICS' }]
				: { access_token: 'tok', name: 'catalog' },
		);
		for (const def of defaultRegistry().list()) {
			if (!def.testConnection) continue;
			const config = probeConfig(def);
			const result = await def.testConnection(config, probe, {
				packageRegistryCredentials: REGISTRY_CREDENTIALS,
			});
			expect(result.ok, def.kind).toBe(true);
		}
	});

	it.each([
		['trino', { nodeVersion: { version: 42 } }, 'reachable'],
		['clickhouse', { data: [{ version: {} }] }, 'reachable'],
		['wandb', { data: { viewer: { username: [] } } }, 'reachable'],
		['huggingface', { name: true }, 'authenticated'],
	] as const)(
		'uses the fallback description for a malformed %s probe response',
		async (kind, body, details) => {
			const def = defaultRegistry().get(kind);
			const { probe } = recordingProbe(() => body);
			const config = def.configSchema.parse(FIXTURES[kind]);
			expect(
				await def.testConnection?.(config, probe, {
					packageRegistryCredentials: REGISTRY_CREDENTIALS,
				}),
			).toMatchObject({ ok: true, details });
		},
	);

	it.each([
		{ auth: { method: 'password', password: 'sf-password' } },
		{ auth: { method: 'key_pair', private_key: 'sf-private-key' } },
		{ auth: { method: 'oauth', token: 'token\r\nInjected: header' } },
		{ account: 'org-account.snowflakecomputing.com' },
		{ role: 'reader\r\nX-Snowflake-Warehouse: compute' },
		{ database: '"MixedCase' },
	])(
		'snowflake: unsupported test settings stay local and render in notebooks (%#)',
		async (overrides) => {
			const config = snowflake.configSchema.parse({ ...snowflakeOAuth, ...overrides });
			const { probe, calls, connections } = recordingProbe(() => []);
			expect(await snowflake.testConnection!(config, probe)).toMatchObject({ ok: false });
			expect(calls).toEqual([]);
			expect(connections).toEqual([]);
			expect(snowflake.render(input(config, snowflake)).env?.MARIMOHUB_SNOWFLAKE_PROD_ACCOUNT).toBe(
				config.account,
			);
		},
	);

	it('trino: probes /v1/info with UTF-8-safe basic auth', async () => {
		const { probe, calls } = recordingProbe(() => ({ nodeVersion: { version: '444' } }));
		const config = trino.configSchema.parse({
			host: 'trino.internal',
			auth: { method: 'basic', username: 'césar', password: 'pässwörd' },
		});
		const result = await trino.testConnection?.(config, probe);
		expect(result).toMatchObject({ ok: true, details: 'Trino 444' });
		expect(calls[0].url).toBe('https://trino.internal:443/v1/info');
		const auth = calls[0].init?.headers?.Authorization ?? '';
		// Bare btoa would throw on these credentials (→ a 500 instead of a result).
		const decoded = new TextDecoder().decode(
			Uint8Array.from(atob(auth.replace('Basic ', '')), (c) => c.charCodeAt(0)),
		);
		expect(decoded).toBe('césar:pässwörd');
	});

	it('pyspark: probes only TCP/TLS reachability and reports the authentication limitation', async () => {
		const { probe, calls, connections } = recordingProbe(() => ({}));
		const config = pyspark.configSchema.parse(FIXTURES.pyspark);

		const result = await pyspark.testConnection?.(config, probe);

		expect(result).toMatchObject({
			ok: true,
			details: 'endpoint reachable over TLS; Spark authentication not verified',
		});
		expect(connections).toEqual([{ hostname: 'spark.internal', port: 15002, tls: true }]);
		expect(calls).toHaveLength(0);
	});

	it('pyspark: reports plaintext reachability without claiming TLS or authentication', async () => {
		const { probe, calls, connections } = recordingProbe(() => ({}));
		const config = pyspark.configSchema.parse({
			host: 'spark.internal',
			port: 15003,
			use_ssl: false,
			auth: { method: 'none' },
		});

		const result = await pyspark.testConnection?.(config, probe);

		expect(result).toMatchObject({
			ok: true,
			details: 'endpoint reachable; Spark authentication not verified',
			latency_ms: expect.any(Number),
		});
		expect(connections).toEqual([{ hostname: 'spark.internal', port: 15003, tls: false }]);
		expect(calls).toHaveLength(0);
	});

	it('pyspark: returns a failed test result when the socket probe rejects', async () => {
		const fetch = vi.fn<IntegrationProbe['fetch']>();
		const probe: IntegrationProbe = {
			connect: () => Promise.reject(new Error('connect ECONNREFUSED')),
			fetch,
		};
		const config = pyspark.configSchema.parse(FIXTURES.pyspark);

		const result = await pyspark.testConnection?.(config, probe);

		expect(result).toMatchObject({
			ok: false,
			details: 'connect ECONNREFUSED',
			latency_ms: expect.any(Number),
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('iceberg_rest: oauth2 token dance rides the probe, then hits /v1/config', async () => {
		const { probe, calls } = recordingProbe((url) =>
			url.includes('idp.internal') ? { access_token: 'tok' } : {},
		);
		const config = icebergRest.configSchema.parse(FIXTURES.iceberg_rest);
		const result = await icebergRest.testConnection?.(config, probe);
		expect(result?.ok).toBe(true);
		expect(calls.map((c) => c.url)).toEqual([
			'https://idp.internal/token',
			'https://catalog.internal/api/catalog/v1/config?warehouse=wh',
		]);
		expect(calls[0].init?.headers?.Authorization).toBe('Basic Y2lkOmNzZWM=');
		expect(calls[0].init?.body).toBe('grant_type=client_credentials&scope=catalog');
		expect(calls[1].init?.headers?.Authorization).toBe('Bearer tok');
	});

	it('iceberg_rest: the /v1/config probe survives a URI with a query and fragment', async () => {
		const { probe, calls } = recordingProbe(() => ({}));
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal/api/catalog?tenant=acme#frag',
			warehouse: 'wh',
			auth: { method: 'none' },
		});
		const result = await icebergRest.testConnection?.(config, probe);
		expect(result?.ok).toBe(true);
		expect(calls[0].url).toBe(
			'https://catalog.internal/api/catalog/v1/config?tenant=acme&warehouse=wh',
		);
	});

	it('iceberg_rest: custom TLS material is reported as sandbox-only, never probed', async () => {
		const { probe, calls } = recordingProbe(() => ({}));
		const config = icebergRest.configSchema.parse({
			uri: 'https://catalog.internal',
			auth: { method: 'none' },
			tls: { ca_bundle: 'CA' },
		});
		const result = await icebergRest.testConnection?.(config, probe);
		expect(result?.ok).toBe(false);
		expect(result?.details).toMatch(/inside the sandbox/);
		expect(calls).toHaveLength(0);
	});

	// A transport error can quote the request it failed on, so every probe has to
	// sanitize it. Driven off the registry rather than a hand-picked pair: a new
	// kind's probe is covered the moment it is registered.
	it('no probe echoes a configured secret when the transport fails', async () => {
		const registry = defaultRegistry();
		for (const def of registry.list()) {
			if (!def.testConnection) continue;
			const config = probeConfig(def);
			const secrets = secretValuesOf(config, registry.secretPathsOf(def.kind));
			expect(secrets.length, `${def.kind} fixture must configure a secret`).toBeGreaterThan(0);
			const probe: IntegrationProbe = {
				connect: () => Promise.reject(new Error(`transport failed with ${secrets.join(' ')}`)),
				fetch: () => Promise.reject(new Error(`transport failed with ${secrets.join(' ')}`)),
			};
			const result = await def.testConnection(config, probe, {
				packageRegistryCredentials: REGISTRY_CREDENTIALS,
			});
			// A kind that reported no detail at all would pass the check below for
			// the wrong reason.
			expect(result.details, def.kind).toBeTypeOf('string');
			for (const value of secrets) {
				expect(result.details, def.kind).not.toContain(value);
			}
		}
	});
});

describe('render purity', () => {
	it('kinds expose no async render (sync = cannot fetch/await hidden state)', () => {
		for (const def of defaultRegistry().list()) {
			const result = def.render(input(FIXTURES[def.kind], def));
			expect(result, def.kind).not.toBeInstanceOf(Promise);
		}
	});
});
