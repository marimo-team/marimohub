import { fileURLToPath } from 'node:url';
import * as duckdb from '@duckdb/duckdb-wasm/blocking';
import type { DataType, Decimal, Field, Schema } from 'apache-arrow';
import { Type } from 'apache-arrow/enum';
import type { DataQueryExecution, DataQueryResult } from '@marimo-hub/core/data-query-contracts';
import type { DuckDBPreviewProgram } from '@marimo-hub/core/data-preview-programs';
import type { TablePreview } from '@marimo-hub/core/ports/integrations';
// The worker loads TS via Node type-stripping, so only self-contained core
// subpaths are importable here — never the root index.
import { DataQueryUserError } from '@marimo-hub/core/data-query-contracts';
import { singleDataQueryStatement } from '@marimo-hub/core/data-query-sql';
import { createFailClosedNodeRuntime } from './networkPolicy.ts';

const MAX_RESULT_BYTES = 2 * 1024 * 1024;

type Database = Awaited<ReturnType<typeof duckdb.createDuckDB>>;

export class BlockingDuckDBEngine {
	private db: Database | undefined;
	private queryTail: Promise<void> = Promise.resolve();
	private readonly createDatabase: () => Promise<Database>;

	constructor(createDatabase: () => Promise<Database> = defaultDatabase) {
		this.createDatabase = createDatabase;
	}

	async initialize(memoryLimitMb: number, httpEnabled = false): Promise<void> {
		if (this.db) return;
		let db: Database | undefined;
		try {
			db = await this.createDatabase();
			await db.instantiate();
			db.open({ path: ':memory:' });
			const connection = db.connect();
			try {
				runStatement(connection, {
					text: 'SET memory_limit = ?',
					params: [`${memoryLimitMb}MB`],
				});
				connection.query('SET allow_community_extensions=false');
				connection.query('SET autoinstall_known_extensions=false');
				connection.query('SET autoload_known_extensions=false');
				if (httpEnabled) {
					for (const extension of ['httpfs', 'parquet', 'avro', 'iceberg']) {
						connection.query(`LOAD ${extension}`);
					}
				} else {
					connection.query('SET enable_external_access=false');
				}
				connection.query('SET lock_configuration=true');
				connection.query('SELECT 1');
			} finally {
				connection.close();
			}
			this.db = db;
		} catch (error) {
			try {
				db?.reset();
			} catch {}
			throw error;
		}
	}

	ping(): void {
		const connection = this.requireDatabase().connect();
		try {
			connection.query('SELECT 1');
		} finally {
			connection.close();
		}
	}

	execute(program: DuckDBPreviewProgram): TablePreview {
		const connection = this.requireDatabase().connect();
		let primaryError: unknown;
		let cleanupError: unknown;
		let transactionOpen = false;
		let preview: TablePreview | undefined;
		try {
			for (const statement of program.setup) runStatement(connection, statement);
			connection.query('BEGIN TRANSACTION READ ONLY');
			transactionOpen = true;
			const result = runStatement(connection, program.query);
			preview = normalizeResult(result);
		} catch (error) {
			primaryError = error;
		} finally {
			cleanupError = closeReadOnlyConnection(connection, transactionOpen, program.cleanup ?? []);
		}
		if (primaryError !== undefined) throw asError(primaryError);
		if (cleanupError !== undefined) throw asError(cleanupError);
		if (!preview) throw new Error('DuckDB-Wasm did not return a preview result.');
		return preview;
	}

	async executeQuery(request: DataQueryExecution): Promise<DataQueryResult> {
		const pending = this.queryTail.then(() => this.executeQueryExclusive(request));
		this.queryTail = pending.then(
			() => {},
			() => {},
		);
		return pending;
	}

	private async executeQueryExclusive(request: DataQueryExecution): Promise<DataQueryResult> {
		const plan = request.connection.plan;
		const statement = singleDataQueryStatement(request.sql, {
			backslashEscapes: request.connection.integration.kind === 'clickhouse',
		});
		const maxRows = request.limits.maxRows;
		if (!Number.isSafeInteger(maxRows) || maxRows < 1) throw new Error('Invalid query row limit.');
		const db = this.requireDatabase();
		const registeredFiles: string[] = [];
		const previousEnvironment = new Map<string, { present: boolean; value?: string }>();
		let primaryError: unknown;
		let cleanupError: unknown;
		let transactionOpen = false;
		let queryResult: DataQueryResult | undefined;
		try {
			for (const file of request.connection.files) {
				registeredFiles.push(file.path);
				db.registerFileText(file.path, file.content);
			}
			for (const [name, value] of Object.entries(request.connection.vars)) {
				previousEnvironment.set(name, {
					present: Object.hasOwn(process.env, name),
					value: process.env[name],
				});
				process.env[name] = value;
			}
			const connection = db.connect();
			let userStatementStarted = false;
			try {
				for (const setup of plan?.setup ?? []) runStatement(connection, setup);
				connection.query('BEGIN TRANSACTION READ ONLY');
				transactionOpen = true;
				userStatementStarted = true;
				const result = await connection.send<Record<string, DataType>>(
					`SELECT * FROM (${statement}\n) AS "__marimohub_query" LIMIT ${maxRows + 1}`,
					true,
				);
				result.open();
				queryResult = normalizeQueryResultStream(result, maxRows, request.limits.maxBytes);
			} catch (error) {
				// Setup statements are server-generated and may quote secrets; only
				// failures of the user's own statement are classified as user errors.
				primaryError = userStatementStarted ? classifyUserStatementError(error) : error;
			} finally {
				cleanupError = closeReadOnlyConnection(connection, transactionOpen, plan?.cleanup ?? []);
			}
		} catch (error) {
			primaryError ??= error;
		} finally {
			const materializationCleanupErrors: unknown[] = [];
			for (const [name, previous] of previousEnvironment) {
				try {
					if (previous.present) process.env[name] = previous.value;
					else delete process.env[name];
				} catch (error) {
					materializationCleanupErrors.push(error);
				}
			}
			for (const path of registeredFiles.reverse()) {
				try {
					db.dropFile(path);
				} catch (error) {
					materializationCleanupErrors.push(error);
				}
			}
			if (materializationCleanupErrors.length > 0) {
				const errors = [
					...(cleanupError === undefined ? [] : [cleanupError]),
					...materializationCleanupErrors,
				];
				cleanupError =
					errors.length === 1
						? errors[0]
						: new AggregateError(errors, 'DuckDB-Wasm query cleanup failed.');
			}
		}
		if (primaryError !== undefined) throw asError(primaryError);
		if (cleanupError !== undefined) throw asError(cleanupError);
		if (!queryResult) throw new Error('DuckDB-Wasm did not return a query result.');
		return queryResult;
	}

	close(): void {
		const db = this.db;
		this.db = undefined;
		db?.reset();
	}

	private requireDatabase(): Database {
		if (!this.db) throw new Error('DuckDB-Wasm is not initialized.');
		return this.db;
	}
}

async function defaultDatabase(): Promise<Database> {
	const mainModule = modulePath();
	return duckdb.createDuckDB(
		{
			eh: { mainModule, mainWorker: '' },
			mvp: { mainModule, mainWorker: '' },
		},
		new duckdb.VoidLogger(),
		createFailClosedNodeRuntime(),
	);
}

type Connection = ReturnType<Database['connect']>;

function closeReadOnlyConnection(
	connection: Connection,
	transactionOpen: boolean,
	cleanup: NonNullable<DuckDBPreviewProgram['cleanup']>,
): unknown {
	let cleanupError: unknown;
	try {
		if (transactionOpen) connection.query('ROLLBACK');
		for (const statement of [...cleanup].reverse()) runStatement(connection, statement);
	} catch (error) {
		if (transactionOpen) {
			try {
				connection.query('ROLLBACK');
			} catch {}
		}
		cleanupError = error;
	}
	try {
		connection.close();
	} catch (error) {
		cleanupError ??= error;
	}
	return cleanupError;
}

interface PreviewTable {
	schema: Schema<Record<string, DataType>>;
	numRows: number;
	getChildAt(index: number): { get(index: number): unknown } | null;
}

function runStatement(
	connection: Connection,
	statement: DuckDBPreviewProgram['query'],
): PreviewTable {
	if (!statement.params || statement.params.length === 0) return connection.query(statement.text);
	const prepared = connection.prepare(statement.text);
	try {
		return prepared.query(...statement.params);
	} finally {
		prepared.close();
	}
}

function modulePath(): string {
	return import.meta.url.endsWith('.ts')
		? fileURLToPath(import.meta.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'))
		: fileURLToPath(new URL('./duckdb-eh.wasm', import.meta.url));
}

function asError(value: unknown): Error {
	return value instanceof Error ? value : new Error('DuckDB-Wasm execution failed.');
}

/**
 * DuckDB error classes that only echo the user's SQL and catalog identifiers.
 * IO/HTTP errors are deliberately excluded — they can quote signed URLs.
 */
const USER_SQL_ERROR_PREFIXES = [
	'Parser Error',
	'Syntax Error',
	'Catalog Error',
	'Binder Error',
	'Conversion Error',
	'Invalid Input Error',
	'Out of Range Error',
	'Constraint Error',
	'Not implemented Error',
];

function classifyUserStatementError(error: unknown): unknown {
	if (error instanceof DataQueryUserError) return error;
	if (
		error instanceof Error &&
		USER_SQL_ERROR_PREFIXES.some((prefix) => error.message.startsWith(prefix))
	) {
		return new DataQueryUserError(error.message);
	}
	return error;
}

function* tableRows(table: PreviewTable): Generator<unknown[]> {
	const fields = table.schema.fields.map((field, index) => ({
		type: field.type,
		column: table.getChildAt(index)!,
	}));
	for (let index = 0; index < table.numRows; index++) {
		yield fields.map(({ type, column }) => jsonValue(column.get(index), type));
	}
}

function normalizeResult(result: PreviewTable): TablePreview {
	const columns = result.schema.fields.map((field) => field.name);
	const rows = [...tableRows(result)];
	const preview = { columns, rows };
	if (new TextEncoder().encode(JSON.stringify(preview)).byteLength > MAX_RESULT_BYTES) {
		throw new Error('DuckDB-Wasm result exceeded the response limit.');
	}
	return preview;
}

function normalizeQueryResultStream(
	result: Awaited<ReturnType<ReturnType<Database['connect']>['send']>>,
	maxRows: number,
	maxBytes: number,
): DataQueryResult {
	const columns = result.schema.fields.map((field) => field.name);
	const rows: unknown[][] = [];
	let truncated = false;
	let stopped = false;
	let responseBytes = queryResponseBaseBytes(columns);
	if (responseBytes > maxBytes) {
		result.cancel();
		throw new DataQueryUserError(
			'The query result exceeded the response limit before any rows were read. Select fewer columns.',
		);
	}
	for (const batch of result) {
		for (const normalized of tableRows(batch)) {
			if (rows.length === maxRows) {
				truncated = true;
				stopped = true;
				break;
			}
			const rowBytes = new TextEncoder().encode(JSON.stringify(normalized)).byteLength;
			const separatorBytes = rows.length === 0 ? 0 : 1;
			if (responseBytes + separatorBytes + rowBytes > maxBytes) {
				truncated = true;
				stopped = true;
				break;
			}
			rows.push(normalized);
			responseBytes += separatorBytes + rowBytes;
		}
		if (stopped) break;
	}
	if (stopped) result.cancel();
	return { columns, rows, truncated };
}

function queryResponseBaseBytes(columns: string[]): number {
	const serialized = JSON.stringify({
		columns,
		rows: [],
		truncated: false,
		execution_ms: Number.MAX_SAFE_INTEGER,
	});
	return new TextEncoder().encode(serialized).byteLength;
}

function jsonValue(value: unknown, type?: DataType): unknown {
	if (type?.typeId === Type.Decimal && value instanceof Uint32Array) {
		const scale = (type as Decimal).scale;
		const integer = value.toString();
		if (scale === 0) return integer;
		if (scale < 0) return integer + '0'.repeat(-scale);
		const negative = integer.startsWith('-');
		const digits = (negative ? integer.slice(1) : integer).padStart(scale + 1, '0');
		return `${negative ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
	}
	if (typeof value === 'bigint') return value.toString();
	if (typeof value === 'number' && type?.typeId === Type.Date) {
		return new Date(value).toISOString();
	}
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (value instanceof Date) return value.toISOString();
	if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
	if (type?.typeId === Type.Struct && value && typeof value === 'object') {
		const row = value as Record<string, unknown>;
		return Object.fromEntries(
			type.children.map((field: Field<DataType>) => [
				field.name,
				jsonValue(row[field.name], field.type),
			]),
		);
	}
	const elementType =
		type?.typeId === Type.List || type?.typeId === Type.FixedSizeList
			? (type.children[0] as Field<DataType>).type
			: undefined;
	if (Array.isArray(value)) return value.map((item) => jsonValue(item, elementType));
	if (value && typeof value === 'object' && isIterable(value)) {
		return Array.from(value, (item) => jsonValue(item, elementType));
	}
	if (value && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, jsonValue(item)]),
		);
	}
	return value;
}

function isIterable(value: unknown): value is Iterable<unknown> {
	return (
		value !== null &&
		typeof value === 'object' &&
		Symbol.iterator in value &&
		typeof value[Symbol.iterator] === 'function'
	);
}
