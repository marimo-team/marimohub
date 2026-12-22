import { z } from 'zod';
import { deadlineSignal } from '../../../async';
import { ResourceExhaustedError } from '../../../errors';
import type { IntegrationProbe, TestResult } from '../../../ports/integrations';
import { defineIntegration, HOSTNAME_REGEX } from '../sdk';
import type { TestConnectionOptions } from '../sdk';
import { zSecret } from '../secretFields';
import { connectionUrl, renderConnection, renderFile } from './common';

const authSchema = z.discriminatedUnion('method', [
	z.strictObject({ method: z.literal('password'), password: zSecret() }),
	z.strictObject({
		method: z.literal('key_pair'),
		private_key: zSecret().describe('PKCS#8 private key PEM, written into the session'),
		private_key_passphrase: zSecret().optional(),
	}),
	z.strictObject({ method: z.literal('oauth'), token: zSecret() }),
]);

const snowflakeConfig = z.strictObject({
	account: z
		.string()
		.regex(HOSTNAME_REGEX, 'Account identifier only — no scheme, path, or credentials')
		.describe('Account identifier, e.g. myorg-account1'),
	user: z.string().min(1),
	auth: authSchema,
	warehouse: z.string().min(1).optional().describe('Warehouse the session runs on'),
	database: z.string().min(1).optional().describe('Session default database'),
	schema: z.string().min(1).optional().describe('Session default schema'),
	role: z.string().min(1).optional().describe('Role the session assumes'),
});

export const snowflake = defineIntegration({
	kind: 'snowflake',
	title: 'Snowflake',
	description: 'Snowflake warehouse connection for SQL cells and SQLAlchemy.',
	category: 'database',
	brand: { icon: 'snowflake', color: '#29B5E8' },
	schemaVersion: 1,
	configSchema: snowflakeConfig,
	requirements: ['snowflake-connector-python>=3.12', 'snowflake-sqlalchemy>=1.7'],
	uiHints: {
		account: { group: 'Connection', order: 1 },
		user: { group: 'Connection', order: 2 },
		auth: { group: 'Authentication', order: 10 },
		'auth.password': { widget: 'password' },
		'auth.private_key': { widget: 'textarea' },
		'auth.private_key_passphrase': { widget: 'password' },
		'auth.token': { widget: 'password' },
		warehouse: { group: 'Defaults', order: 20 },
		database: { group: 'Defaults', order: 21 },
		schema: { group: 'Defaults', order: 22 },
		role: { group: 'Defaults', order: 23 },
	},

	testConnection: testSnowflakeMetadata,

	render({ config, instanceName }) {
		const files: { path: string; content: string }[] = [];
		const privateKeyPath =
			config.auth.method === 'key_pair'
				? renderFile(files, `snowflake/${instanceName}-key.pem`, config.auth.private_key)
				: undefined;
		// Only a password fits in a URL. Key-pair and OAuth connections are opened
		// from the env vars and descriptor instead, so no URL is rendered for them
		// rather than one that silently omits the credential.
		const url =
			config.auth.method === 'password'
				? connectionUrl({
						scheme: 'snowflake',
						host: config.account,
						username: config.user,
						password: config.auth.password,
						segments: [config.database, config.schema],
						query: { warehouse: config.warehouse, role: config.role },
					})
				: undefined;
		return renderConnection({
			tool: 'SNOWFLAKE',
			dir: 'snowflake',
			instanceName,
			fields: {
				URL: url,
				ACCOUNT: config.account,
				USER: config.user,
				PASSWORD: config.auth.method === 'password' ? config.auth.password : undefined,
				TOKEN: config.auth.method === 'oauth' ? config.auth.token : undefined,
				PRIVATE_KEY_PATH: privateKeyPath,
				PRIVATE_KEY_PASSPHRASE:
					config.auth.method === 'key_pair' ? config.auth.private_key_passphrase : undefined,
				WAREHOUSE: config.warehouse,
				DATABASE: config.database,
				SCHEMA: config.schema,
				ROLE: config.role,
			},
			secretFields: ['URL', 'PASSWORD', 'TOKEN', 'PRIVATE_KEY_PASSPHRASE'],
			descriptor: { authenticator: config.auth.method },
			files,
			manifestExtra: { account: config.account, auth_method: config.auth.method },
		});
	},
});

const databaseList = z.array(z.object({ name: z.string().min(1) })).max(1);
const unquotedIdentifier = /^[a-zA-Z_][a-zA-Z0-9_$]{0,254}$/;

async function testSnowflakeMetadata(
	{ account, auth, role, database }: z.infer<typeof snowflakeConfig>,
	probe: IntegrationProbe,
	options?: TestConnectionOptions,
): Promise<TestResult> {
	if (auth.method !== 'oauth') {
		return {
			ok: false,
			details:
				'Only OAuth can be tested here. Password and key-pair connections remain available in notebooks.',
		};
	}
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.privatelink)?$/i.test(account)) {
		return {
			ok: false,
			details:
				'Use an organization-account identifier, optionally followed by .privatelink, for connection tests.',
		};
	}
	if (
		(role && !unquotedIdentifier.test(role)) ||
		(database && !unquotedIdentifier.test(database))
	) {
		return {
			ok: false,
			details: 'Connection tests require unquoted Snowflake role and database identifiers.',
		};
	}
	if (!/^[!-~]+$/.test(auth.token)) {
		return { ok: false, details: 'Invalid Snowflake OAuth token format.' };
	}

	const started = performance.now();
	const signal = deadlineSignal(10_000, options?.signal);
	const checks: { scope: string; success: string; role?: string; database?: string }[] = [
		{
			scope: 'OAuth account authentication',
			success: 'Snowflake OAuth account authentication verified.',
		},
	];
	if (role)
		checks.push({ scope: 'Configured role access', success: 'Configured role accepted.', role });
	if (database)
		checks.push({
			scope: 'Database visibility',
			success: 'Configured database visible.',
			role,
			database: database.toUpperCase(),
		});

	const details: string[] = [];
	const result = (ok: boolean, failure?: string): TestResult => ({
		ok,
		latency_ms: Math.round(performance.now() - started),
		details: [...details, failure, 'Notebook user, schema and warehouse execution were not tested.']
			.filter(Boolean)
			.join(' '),
	});

	for (const [index, check] of checks.entries()) {
		const url = new URL(`https://${account}.snowflakecomputing.com/api/v2/databases`);
		url.searchParams.set('showLimit', '1');
		if (check.database) url.searchParams.set('startsWith', check.database);
		const failure = `${check.scope} could not be verified`;
		try {
			signal.throwIfAborted();
			if (index > 0) options?.chargeAdditionalRequest?.();
			const response = await probe.fetch(url.href, {
				method: 'GET',
				signal,
				headers: {
					Authorization: `Bearer ${auth.token}`,
					'X-Snowflake-Authorization-Token-Type': 'OAUTH',
					Accept: 'application/json',
					...(check.role && { 'X-Snowflake-Role': check.role.toUpperCase() }),
				},
			});
			// A 202 acknowledges receipt without proving metadata access.
			if (response.status !== 200 || !response.ok) {
				return result(false, `${failure} (HTTP ${response.status}).`);
			}
			const mediaType = response.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
			if (mediaType !== 'application/json') return result(false, `${failure}.`);
			const [match] = databaseList.parse(await response.json());
			signal.throwIfAborted();
			if (check.database && match?.name !== check.database) {
				return result(false, 'Configured database was not visible.');
			}
			details.push(check.success);
		} catch (error) {
			if (error instanceof ResourceExhaustedError) {
				throw new ResourceExhaustedError('Too many integration requests. Try again later.');
			}
			return result(false, `${failure}.`);
		}
	}
	if (!role) details.push('No specific role was checked.');
	if (!database) details.push('No specific database was checked.');
	return result(true);
}
