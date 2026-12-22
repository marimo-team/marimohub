import { z } from 'zod';
import { deadlineSignal, withDeadline } from '../../../async';
import {
	ForbiddenError,
	NotFoundError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
} from '../../../errors';
import type { BrowsePageRequest, IntegrationProbe, TestResult } from '../../../ports/integrations';
import type { BrowseCapability, TestConnectionOptions } from '../sdk';
import type { SnowflakeConfig } from './snowflake';

const identifierName = z
	.string()
	.regex(/^[^\p{Surrogate}]{1,255}$/u)
	.refine((value) => !value.includes('\u001f') && !value.includes('\0'));
const listing = z.array(z.object({ name: identifierName }));
const tableMetadata = z.object({
	name: identifierName,
	database_name: identifierName.optional(),
	schema_name: identifierName.optional(),
	columns: z.array(
		z.object({
			name: identifierName,
			datatype: z.string().min(1),
			nullable: z.boolean(),
			comment: z.string().nullish(),
		}),
	),
});

const invalidMetadata = 'Snowflake returned invalid metadata.';
const unquotedIdentifier = /^[a-zA-Z_][a-zA-Z0-9_$]{0,254}$/;

function configuredName(value: string) {
	if (unquotedIdentifier.test(value)) return value.toUpperCase();
	if (!/^"(?:[^"]|"")+"$/.test(value)) return;
	return identifierName.safeParse(value.slice(1, -1).replaceAll('""', '"')).data;
}

const available: BrowseCapability<SnowflakeConfig>['available'] = ({
	account,
	auth,
	role,
	database,
}) => {
	if (auth.method !== 'oauth')
		return {
			ok: false,
			reason:
				'Only OAuth supports Snowflake metadata access. Password and key-pair connections remain available in notebooks',
		};
	if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.privatelink)?$/i.test(account))
		return {
			ok: false,
			reason: 'Use an organization-account identifier, optionally followed by .privatelink',
		};
	if (
		(role && (!/^[ -~]+$/.test(role) || !configuredName(role))) ||
		(database && !configuredName(database))
	)
		return {
			ok: false,
			reason:
				'Use valid Snowflake identifiers for the role and database, with only printable ASCII in the role header',
		};
	return { ok: true };
};

function metadataAccess(config: SnowflakeConfig) {
	const verdict = available(config);
	if (!verdict.ok) return { error: `${verdict.reason}.` };
	const { auth } = config;
	if (auth.method !== 'oauth' || !/^[!-~]+$/.test(auth.token))
		return { error: 'Invalid Snowflake OAuth token format.' };
	return { token: auth.token };
}

async function metadataRequest<S extends z.ZodType>(
	token: string,
	probe: IntegrationProbe,
	url: URL,
	signal: AbortSignal,
	role: string | undefined,
	schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; status: number }> {
	const response = await probe.fetch(url.href, {
		method: 'GET',
		signal,
		headers: {
			Authorization: `Bearer ${token}`,
			'X-Snowflake-Authorization-Token-Type': 'OAUTH',
			Accept: 'application/json',
			...(role && { 'X-Snowflake-Role': role.startsWith('"') ? role : role.toUpperCase() }),
		},
	});
	// A 202 acknowledges receipt without proving metadata access.
	if (response.status !== 200 || !response.ok) return { ok: false, status: response.status };
	const mediaType = response.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
	const result = mediaType === 'application/json' && schema.safeParse(await response.json());
	if (!result || !result.success) throw new UnavailableError(invalidMetadata);
	return { ok: true, data: result.data };
}

export async function testSnowflakeMetadata(
	config: SnowflakeConfig,
	probe: IntegrationProbe,
	options?: TestConnectionOptions,
): Promise<TestResult> {
	const access = metadataAccess(config);
	if (access.error !== undefined) return { ok: false, details: access.error };
	const { role, database } = config;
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
			database: configuredName(database),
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
		const url = catalogUrl(config);
		url.searchParams.set('showLimit', '1');
		if (check.database) url.searchParams.set('startsWith', check.database);
		const failure = `${check.scope} could not be verified`;
		try {
			signal.throwIfAborted();
			if (index > 0) options?.chargeAdditionalRequest?.();
			const response = await metadataRequest(
				access.token,
				probe,
				url,
				signal,
				check.role,
				listing.max(1),
			);
			if (!response.ok) {
				return result(false, `${failure} (HTTP ${response.status}).`);
			}
			const [match] = response.data;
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

function quoteIdentifier(value: string) {
	if (!identifierName.safeParse(value).success)
		throw new ValidationError('Invalid Snowflake identifier.');
	return `"${value.replaceAll('"', '""')}"`;
}

function pathIdentifier(value: string) {
	const identifier =
		unquotedIdentifier.test(value) && value === value.toUpperCase()
			? value
			: quoteIdentifier(value);
	return encodeURIComponent(identifier);
}

function catalogUrl(config: SnowflakeConfig, [database, schema, table]: string[] = []) {
	const url = new URL(`https://${config.account}.snowflakecomputing.com/api/v2/databases`);
	if (database !== undefined) url.pathname += `/${pathIdentifier(database)}/schemas`;
	if (schema !== undefined) url.pathname += `/${pathIdentifier(schema)}/tables`;
	if (table !== undefined) url.pathname += `/${pathIdentifier(table)}`;
	return url;
}

function readMetadata<S extends z.ZodType>(
	config: SnowflakeConfig,
	probe: IntegrationProbe,
	url: URL,
	schema: S,
	signal?: AbortSignal,
) {
	const access = metadataAccess(config);
	if (access.error !== undefined) throw new ValidationError(access.error);
	return withDeadline(
		async (bounded) => {
			const response = await metadataRequest(
				access.token,
				probe,
				url,
				bounded,
				config.role,
				schema,
			);
			if (!response.ok) {
				// Snowflake can reject the role with 400 or 422. Fail closed without reading diagnostics.
				if ([400, 401, 403, 422].includes(response.status))
					throw new ForbiddenError(
						'Snowflake metadata access was denied. Check the OAuth token and role.',
					);
				if (response.status === 404)
					throw new NotFoundError('Snowflake catalog resource not found.');
				throw new UnavailableError('Snowflake metadata is unavailable.');
			}
			return response.data;
		},
		{
			signal,
			timeoutMs: 30_000,
			timeoutError: () => new UnavailableError('Snowflake metadata request timed out.'),
			abortError: () => new UnavailableError('Snowflake metadata request was canceled.'),
		},
	);
}

function rejectTokenEcho({ auth }: SnowflakeConfig, values: string[]) {
	if (auth.method !== 'oauth') return;
	const encoded = encodeURIComponent(auth.token);
	if (values.some((value) => value.includes(auth.token) || value.includes(encoded))) {
		throw new UnavailableError(invalidMetadata);
	}
}

// Snowflake sorts names lexicographically. UTF-16 string comparison reverses
// the order of supplementary characters and some BMP characters.
function follows(previous: string, current: string) {
	for (let i = 0; i < Math.min(previous.length, current.length); i++) {
		const left = previous.codePointAt(i)!;
		const right = current.codePointAt(i)!;
		if (left !== right) return left < right;
	}
	return previous.length < current.length;
}

async function list(
	config: SnowflakeConfig,
	probe: IntegrationProbe,
	parts: string[],
	request: BrowsePageRequest,
) {
	const { limit, cursor, signal } = request;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
		throw new ValidationError('Invalid catalog page limit.');
	const url = catalogUrl(config, parts);
	// Snowflake resumes after the exact name. One extra row distinguishes a full last page.
	url.searchParams.set('showLimit', String(limit + 1));
	if (cursor !== undefined) {
		if (!identifierName.safeParse(cursor).success)
			throw new ValidationError('Invalid browse cursor.');
		url.searchParams.set('fromName', cursor);
	}
	const rows = await readMetadata(config, probe, url, listing.max(limit + 1), signal);
	const names = rows.map((row) => row.name);
	rejectTokenEcho(config, names);
	let previous = cursor;
	for (const name of names) {
		if (previous !== undefined && !follows(previous, name))
			throw new UnavailableError('Snowflake returned a non-advancing metadata page.');
		previous = name;
	}
	return {
		items: names.slice(0, limit),
		next_cursor: names.length > limit ? names[limit - 1] : null,
	};
}

export const snowflakeBrowse: BrowseCapability<SnowflakeConfig> = {
	available,
	async listNamespaces(config, probe, request) {
		const parent = request.parent ?? [];
		if (parent.length > 1) return { items: [], next_cursor: null };
		const page = await list(config, probe, parent, request);
		return { ...page, items: page.items.map((item) => [...parent, item]) };
	},
	async listTables(config, probe, namespace, request) {
		if (namespace.length !== 2) return { items: [], next_cursor: null };
		return list(config, probe, namespace, request);
	},
	async getTableSchema(config, probe, namespace, table, request) {
		if (namespace.length !== 2)
			throw new ValidationError('Snowflake tables need a database and schema.');
		const metadata = await readMetadata(
			config,
			probe,
			catalogUrl(config, [...namespace, table]),
			tableMetadata,
			request?.signal,
		);
		if (
			metadata.name !== table ||
			(metadata.database_name !== undefined && metadata.database_name !== namespace[0]) ||
			(metadata.schema_name !== undefined && metadata.schema_name !== namespace[1])
		)
			throw new UnavailableError('Snowflake returned a different table.');
		rejectTokenEcho(config, [
			...namespace,
			table,
			...metadata.columns.flatMap(({ name, datatype, comment }) => [name, datatype, comment ?? '']),
		]);
		return {
			columns: metadata.columns.map(({ name, datatype, nullable, comment }) => ({
				name,
				type: datatype,
				nullable,
				...(comment ? { comment } : {}),
			})),
		};
	},
	snippet(instanceName, namespace, table) {
		const identifier = [...namespace, table].map(quoteIdentifier).join('.');
		return [
			'# This query can resume a Snowflake warehouse and consume credits.',
			'# Install snowflake-connector-python, then uncomment the last line to fetch up to 100 rows.',
			'def load_table():',
			'    import json',
			'    import os',
			'    from pathlib import Path',
			'    import snowflake.connector',
			'',
			'    root = os.environ.get("MARIMOHUB_INTEGRATIONS_DIR")',
			`    path = Path(root or ".") / "snowflake" / ${JSON.stringify(`${instanceName}.json`)}`,
			'    if not root or not path.is_file():',
			'        raise RuntimeError("Enable this integration and restart the sandbox.")',
			'    config = json.loads(path.read_text())',
			'    if config.get("authenticator") != "oauth":',
			'        raise ValueError("Unsupported authentication method. This table requires OAuth.")',
			'    keys = ("account", "user", "warehouse", "role")',
			'    options = {key: config[key] for key in keys if key in config}',
			'    token = os.environ[config["token_env"]]',
			`    table = ${JSON.stringify(identifier)}`,
			'    with snowflake.connector.connect(',
			'        **options, authenticator="oauth", token=token',
			'    ) as connection:',
			'        with connection.cursor() as cursor:',
			'            cursor.execute("SELECT * FROM IDENTIFIER(%s) LIMIT 100", (table,))',
			'            return cursor.fetchall()',
			'',
			'# rows = load_table()',
		].join('\n');
	},
};
