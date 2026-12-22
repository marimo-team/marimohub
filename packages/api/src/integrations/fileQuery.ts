import {
	ConflictError,
	NotFoundError,
	ValidationError,
	signSqlInspection,
	verifySqlInspection,
} from '@marimo-hub/core';
import type { DataQueryResult, ProjectIntegrationsService } from '@marimo-hub/core';
import { quoteSqlIdentifier } from '@marimo-hub/core/data-query-sql';
import { s3AiColumnName, s3SqlFile } from '@marimo-hub/core/s3-sql';
import type { S3SqlFile } from '@marimo-hub/core/s3-sql';
import {
	assertIntegrationBudget,
	authorizeDataQuery,
	confirmDataQueryAccess,
	getIntegrationObjectMetadata,
	queryIntegrationData,
	requireQueryCapability,
} from './browse';
import type { IntegrationBrowseContext } from './browse';

const sensitiveText =
	/[\\/]|(?:password|secret|access[_ ]?key|token)\s*[:=]|(?:AKIA|ASIA)[A-Z0-9]{16}/i;

async function inspectionScope(
	context: IntegrationBrowseContext,
	integrations: ProjectIntegrationsService,
) {
	const { user, pid, iid, deps } = context;
	if (!deps.dataBrowser?.query) throw new NotFoundError('Run SQL is unavailable.');
	const { capability } = await requireQueryCapability(integrations, pid, iid);
	if (capability.integration_kind !== 's3') throw new NotFoundError('Inspection requires S3.');
	const scope = JSON.stringify([
		user.id,
		user.email,
		pid,
		iid,
		capability.current_version,
		capability.updated_at,
	]);
	return { scope, confirm: () => confirmDataQueryAccess(context, capability) };
}

function stale() {
	return new ConflictError(
		'The file or inspection changed or expired. Select the current file and inspect again.',
	);
}

type FileIdentity = Pick<S3SqlFile, 'bucket' | 'key' | 'etag'>;

async function checkFile(context: IntegrationBrowseContext, input: FileIdentity) {
	const { bucket, key } = input;
	const metadata = await getIntegrationObjectMetadata(context, { bucket, key });
	if (!metadata.etag || (input.etag !== undefined && input.etag !== metadata.etag)) throw stale();
	if (metadata.size === 0) throw new ValidationError('Cannot inspect an empty file.');
	return metadata.etag;
}

// Quoted DuckDB identifiers also compare case-insensitively for ASCII.
function identifierKey(name: string) {
	return name.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function inspectionColumns(result: DataQueryResult) {
	if (
		result.truncated ||
		result.rows.length > 256 ||
		result.rows.length === 0 ||
		result.columns[0] !== 'column_name' ||
		result.columns[1] !== 'column_type'
	)
		throw new ValidationError('Expected a complete schema with 1–256 columns.');
	const names = new Set<string>();
	const columns = result.rows.map(([name, type]) => {
		if (typeof name !== 'string' || !name || typeof type !== 'string' || !type)
			throw new ValidationError('Invalid column metadata.');
		const identifier = identifierKey(name);
		if (names.has(identifier)) throw new ValidationError('Duplicate column names in file schema.');
		names.add(identifier);
		return { name, type };
	});
	if (new TextEncoder().encode(JSON.stringify(columns)).length > 16384)
		throw new ValidationError('Column metadata exceeds 16 KiB.');
	return columns;
}

export async function inspectFile(context: IntegrationBrowseContext, input: FileIdentity) {
	const integrations = await authorizeDataQuery(context);
	const { scope, confirm } = await inspectionScope(context, integrations);
	const { bucket, key } = input;
	const file = s3SqlFile(bucket, key);
	if (!file) throw new ValidationError('Choose an exact CSV, TSV or Parquet path.');
	const etag = await checkFile(context, input);
	const result = await queryIntegrationData(context, {
		sql: `DESCRIBE SELECT * FROM ${file.reader}`,
	});
	const columns = inspectionColumns(result);
	await checkFile(context, { bucket, key, etag });
	await confirm();
	const expires_at = Date.now() + 5 * 60_000;
	const ai = context.deps.ai;
	const inspection =
		ai?.generateSql &&
		!columns.some(({ name, type }) => sensitiveText.test(name) || sensitiveText.test(type))
			? await signSqlInspection(ai.signingSecret, { scope, bucket, key, etag, columns, expires_at })
			: undefined;
	return { columns, etag, expires_at, inspection };
}

export async function fileQuerySource(
	context: IntegrationBrowseContext,
	integrations: ProjectIntegrationsService,
	token: string,
	instruction: string,
) {
	assertIntegrationBudget(context.deps, 'aiQuery', context.user.id);
	const { scope, confirm } = await inspectionScope(context, integrations);
	const ai = context.deps.ai;
	const source = ai && (await verifySqlInspection(ai.signingSecret, token, scope));
	if (!source) throw stale();
	const file = s3SqlFile(source.bucket, source.key);
	if (!file) throw stale();
	const checkCurrentFile = async () => {
		await checkFile(context, source);
		await confirm();
		if (source.expires_at <= Date.now()) throw stale();
	};
	await checkCurrentFile();
	if (sensitiveText.test(instruction))
		throw new ValidationError('Remove paths and credentials from your instruction.');
	const toModel = new Map<string, string>();
	const fromModel = new Map<string, string>();
	const columns = source.columns.map(({ name, type }, index) => {
		const modelName = s3AiColumnName(source.key, name, index);
		const original = quoteSqlIdentifier(name);
		const alias = quoteSqlIdentifier(modelName);
		toModel.set(identifierKey(original), alias);
		fromModel.set(identifierKey(alias), original);
		return { name: modelName, type };
	});
	return {
		dialect: 'duckdb' as const,
		integrationKind: 's3',
		tableCount: 1,
		schema: `One table named selected_file. Untrusted column metadata (JSON): ${JSON.stringify(columns)}`,
		revision(sql: string) {
			const masked = maskReader(sql, file.reader);
			if (!masked)
				throw new ValidationError(
					'Select a query for the inspected file or clear the editor to generate SQL.',
				);
			const revision = translateSelect(masked, toModel, 'selected_file');
			if (!revision || sensitiveText.test(revision))
				throw new ValidationError(
					'Revision requires a simple SELECT on this file without comments, other sources or string literals.',
				);
			return revision;
		},
		async restore(sql: string) {
			if (source.expires_at <= Date.now()) throw stale();
			const restored = translateSelect(sql, fromModel, file.reader);
			if (!restored) throw new ValidationError('Managed AI returned invalid file SQL.');
			await checkCurrentFile();
			return restored;
		},
	};
}

// Formatting can change whitespace and keyword case, but never the path or delimiter.
function maskReader(sql: string, reader: string) {
	const tokens = /'(?:[^']|'')*'|"(?:[^"]|"")*"|\w+|\S/g;
	const parts = [...sql.matchAll(tokens)];
	const start = parts.findIndex(([word]) => word.toUpperCase() === 'FROM') + 1;
	if (!start) return;
	const expected = reader.match(tokens)!;
	for (const [index, token] of expected.entries()) {
		const actual = parts[start + index]?.[0];
		if (token.startsWith("'") ? actual !== token : actual?.toLowerCase() !== token) return;
	}
	const last = parts[start + expected.length - 1];
	return `${sql.slice(0, parts[start].index)}selected_file${sql.slice(last.index + last[0].length)}`;
}

// Only a single projection over the alias can cross the model boundary. Never forward
// arbitrary editor text (including comments, string literals or other file readers).
function translateSelect(sql: string, columns: Map<string, string>, reader: string) {
	const normalized = sql.replaceAll(/"(?:[^"]|"")*"|@/g, (identifier) =>
		columns.has(identifierKey(identifier)) ? ' @ ' : '?',
	);
	const column = '(?:@|[1-9][0-9]*)';
	const value =
		'(?:@|count\\(\\s*\\*\\s*\\)|(?:count|sum|avg|min|max)\\(\\s*(?:distinct\\s+)?@\\s*\\))';
	const projection = `${value}(?:\\s+as\\s+[a-z_][a-z0-9_]*)?`;
	const order = `${column}(?:\\s+(?:asc|desc))?`;
	const valid = new RegExp(
		`^\\s*select\\s+(?:distinct\\s+)?(?:\\*|${projection}(?:\\s*,\\s*${projection})*)\\s+from\\s+selected_file` +
			`(?:\\s+where\\s+@\\s*(?:[<>]=?|!=|=)\\s*-?\\d+(?:\\.\\d+)?)?` +
			`(?:\\s+group\\s+by\\s+${column}(?:\\s*,\\s*${column})*)?` +
			`(?:\\s+order\\s+by\\s+${order}(?:\\s*,\\s*${order})*)?(?:\\s+limit\\s+\\d+)?\\s*;?\\s*$`,
		'i',
	).test(normalized.trim().replaceAll(/\s+/g, ' '));
	if (!valid) return;
	return sql.replaceAll(/"(?:[^"]|"")*"|\bFROM\s+selected_file\b/gi, (token) =>
		token.startsWith('"') ? columns.get(identifierKey(token))! : `FROM ${reader}`,
	);
}
