import { isRecord } from '@marimo-hub/core/validation';
import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { BadRequestError, UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import {
	isDataQueryResult,
	isTablePreview,
	DataQueryUserError,
} from '@marimo-hub/core/data-query-contracts';
import { noopMetrics } from '@marimo-hub/core/ports/metrics';
import type {
	BrowseNamespacesRequest,
	BrowsePage,
	BrowsePageRequest,
	TablePreview,
	TablePreviewRequest,
	TableSchema,
} from '@marimo-hub/core/ports/integrations';
import type {
	DatabaseBrowser,
	DatabaseSource,
	DatabaseTestOptions,
	PostgresConnectionCapability,
} from '@marimo-hub/core/ports/database-browser';
import type {
	DataQueryExecution,
	DataQueryExecutorFactory,
} from '@marimo-hub/core/data-query-contracts';
import type { Metrics } from '@marimo-hub/core/ports/metrics';
import type {
	PinnedAddress,
	PostgresFailureCode,
	PostgresOperation,
	PostgresWorkerFailure,
	PostgresWorkerRequest,
	PostgresWorkerResponse,
} from './protocol';
import { postgresQuery, PostgresStatementTypeError } from './query';

export type PostgresHostResolver = (
	hostname: string,
	signal?: AbortSignal,
) => Promise<PinnedAddress[]>;

export interface PostgresRuntimeOptions {
	resolveHost: PostgresHostResolver;
	mode: 'metadata' | 'full';
	metadataTimeoutMs: number;
	previewTimeoutMs: number;
	previewMaxBytes: number;
	metrics?: Metrics;
}

const WORKER_LIMITS = Object.freeze({
	maxOldGenerationSizeMb: 64,
	maxYoungGenerationSizeMb: 16,
	stackSizeMb: 4,
});

/** Deadlines and caps for a runtime wired without the data browser's env overrides. */
export const DEFAULT_POSTGRES_RUNTIME_LIMITS = Object.freeze({
	resolveTimeoutMs: 10_000,
	metadataTimeoutMs: 10_000,
	previewTimeoutMs: 30_000,
	previewMaxBytes: 8 * 1024 * 1024,
});

const FAILURE_MESSAGES: Record<Exclude<PostgresFailureCode, 'query_rejected'>, string> = {
	target_denied: 'The PostgreSQL target is not permitted.',
	authentication: 'PostgreSQL authentication failed.',
	tls: 'The PostgreSQL TLS connection failed.',
	connection: 'The PostgreSQL connection failed.',
	timeout: 'The PostgreSQL request timed out.',
	malformed_result: 'PostgreSQL returned an invalid result.',
	worker_failure: 'The PostgreSQL worker failed.',
};
const CANCELLED_MESSAGE = 'The PostgreSQL request was cancelled.';
/** Messages safe to echo from a failed connection test; anything else may carry details. */
const SAFE_TEST_MESSAGES = new Set([...Object.values(FAILURE_MESSAGES), CANCELLED_MESSAGE]);

export class PostgresDatabaseBrowser implements DatabaseBrowser {
	readonly provider = 'postgres' as const;
	readonly preview: boolean;
	private readonly metrics: Metrics;

	constructor(private readonly options: PostgresRuntimeOptions) {
		this.preview = options.mode === 'full';
		this.metrics = options.metrics ?? noopMetrics;
	}

	async listNamespaces(
		source: DatabaseSource,
		request: BrowseNamespacesRequest,
	): Promise<BrowsePage<string[]>> {
		assertPostgresSource(source);
		if (request.parent !== undefined && request.parent.length > 0) {
			return { items: [], next_cursor: null };
		}
		return this.run(
			(value) =>
				readPage(
					value,
					(item): item is string[] =>
						Array.isArray(item) && item.every((part: unknown) => typeof part === 'string'),
				),
			source,
			{ type: 'namespaces', after: decodeNameCursor(request.cursor), limit: request.limit },
			'metadata',
			request.signal,
		);
	}

	async testConnection(source: DatabaseSource, options: DatabaseTestOptions = {}) {
		const started = performance.now();
		try {
			await this.run(
				(value) => {
					if (!isRecord(value) || value.connected !== true) throw mappedFailure('malformed_result');
				},
				source,
				{ type: 'test' },
				'test',
				options.signal,
			);
			return {
				ok: true,
				latency_ms: Math.round(performance.now() - started),
				details: 'PostgreSQL connection succeeded.',
			};
		} catch (error) {
			return {
				ok: false,
				latency_ms: Math.round(performance.now() - started),
				details: postgresTestFailure(error),
			};
		}
	}

	async listTables(
		source: DatabaseSource,
		namespace: string[],
		request: BrowsePageRequest,
	): Promise<BrowsePage<string>> {
		return this.run(
			(value) => readPage(value, (item) => typeof item === 'string'),
			source,
			{
				type: 'tables',
				schema: oneNamespace(namespace),
				after: decodeNameCursor(request.cursor),
				limit: request.limit,
			},
			'metadata',
			request.signal,
		);
	}

	getTableSchema(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'signal'>,
	): Promise<TableSchema> {
		return this.run(
			readSchema,
			source,
			{ type: 'schema', schema: oneNamespace(namespace), table },
			'metadata',
			request?.signal,
		);
	}

	previewRows(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
	): Promise<TablePreview> {
		if (!this.preview) throw new ValidationError('Row preview requires full data-browser mode.');
		return this.run(
			(value) => {
				if (!isTablePreview(value)) throw mappedFailure('malformed_result');
				return value;
			},
			source,
			{
				type: 'preview',
				schema: oneNamespace(namespace),
				table,
				limit: request.limit,
				maxBytes: this.options.previewMaxBytes,
			},
			'preview',
			request.signal,
		);
	}

	private async run<T>(
		parse: (value: unknown) => T,
		source: DatabaseSource,
		operation: PostgresOperation,
		kind: 'test' | 'metadata' | 'preview',
		signal?: AbortSignal,
	): Promise<T> {
		assertPostgresSource(source);
		const started = performance.now();
		const deadline = started + this.timeoutMs(kind);
		let outcome = 'success';
		try {
			const pinned = await resolvePinned(this.options.resolveHost, source.host, deadline, signal);
			const timeoutMs = remainingTimeoutMs(deadline);
			return await runWorker(parse, { connection: source, pinned, operation }, timeoutMs, signal);
		} catch (error) {
			outcome = failureOutcome(error);
			throw error;
		} finally {
			this.metrics.increment('postgres_runtime.operation', 1, { operation: kind, outcome });
			this.metrics.histogram?.('postgres_runtime.duration_ms', performance.now() - started, {
				operation: kind,
				outcome,
			});
		}
	}

	private timeoutMs(kind: 'test' | 'metadata' | 'preview'): number {
		return kind === 'preview' ? this.options.previewTimeoutMs : this.options.metadataTimeoutMs;
	}
}

export function createPostgresDataQueryExecutorFactory(options: {
	resolveHost: PostgresHostResolver;
	metrics?: Metrics;
}): DataQueryExecutorFactory {
	return {
		async create(signal) {
			if (signal.aborted) throw aborted();
			let stopActive: (() => void) | undefined;
			return {
				runtime: 'worker',
				async execute(request: DataQueryExecution, executionSignal: AbortSignal) {
					const plan = request.connection.plan;
					if (plan?.engine !== 'postgres') {
						throw new ValidationError('The PostgreSQL runtime received an invalid query plan.');
					}
					try {
						postgresQuery(request.sql, request.limits.maxRows);
					} catch (error) {
						if (error instanceof PostgresStatementTypeError) {
							throw new DataQueryUserError(
								'PostgreSQL Run SQL accepts only SELECT or WITH statements.',
							);
						}
						throw error;
					}
					const started = performance.now();
					const deadline = started + request.limits.deadlineMs;
					let outcome = 'success';
					try {
						const pinned = await resolvePinned(
							options.resolveHost,
							plan.connection.host,
							deadline,
							executionSignal,
						);
						const timeoutMs = remainingTimeoutMs(deadline);
						const result = await runWorker(
							(value) => {
								if (!isDataQueryResult(value)) throw mappedFailure('malformed_result');
								return value;
							},
							{
								connection: plan.connection,
								pinned,
								operation: {
									type: 'query',
									sql: request.sql,
									maxRows: request.limits.maxRows,
									maxBytes: request.limits.maxBytes,
									deadlineMs: timeoutMs,
								},
							},
							timeoutMs,
							executionSignal,
							(worker) => {
								stopActive = () => stopWorker(worker);
							},
						);
						return result;
					} catch (error) {
						outcome = failureOutcome(error);
						throw error;
					} finally {
						stopActive = undefined;
						const metrics = options.metrics ?? noopMetrics;
						metrics.increment('postgres_runtime.operation', 1, {
							operation: 'query',
							outcome,
						});
						metrics.histogram?.('postgres_runtime.duration_ms', performance.now() - started, {
							operation: 'query',
							outcome,
						});
					}
				},
				terminate() {
					stopActive?.();
				},
			};
		},
	};
}

function readPage<T>(value: unknown, isItem: (item: unknown) => item is T): BrowsePage<T> {
	if (
		!isRecord(value) ||
		(value.next_cursor !== null && typeof value.next_cursor !== 'string') ||
		!Array.isArray(value.items) ||
		!value.items.every(isItem)
	)
		throw mappedFailure('malformed_result');
	return { items: value.items, next_cursor: value.next_cursor };
}

function readSchema(value: unknown): TableSchema {
	if (!isRecord(value) || !Array.isArray(value.columns)) throw mappedFailure('malformed_result');
	return {
		columns: value.columns.map((column: unknown) => {
			if (
				!isRecord(column) ||
				typeof column.name !== 'string' ||
				typeof column.type !== 'string' ||
				typeof column.nullable !== 'boolean' ||
				(column.comment !== undefined && typeof column.comment !== 'string')
			)
				throw mappedFailure('malformed_result');
			return {
				name: column.name,
				type: column.type,
				nullable: column.nullable,
				...(column.comment !== undefined ? { comment: column.comment } : {}),
			};
		}),
	};
}

async function runWorker<T>(
	parse: (value: unknown) => T,
	input: Omit<PostgresWorkerRequest, 'id'>,
	timeoutMs: number,
	signal?: AbortSignal,
	onWorker?: (worker: Worker) => void,
): Promise<T> {
	if (signal?.aborted) throw aborted();
	const worker = new Worker(resolveWorkerUrl(), { resourceLimits: WORKER_LIMITS, env: {} });
	onWorker?.(worker);
	return new Promise<T>((resolve, reject) => {
		let settled = false;
		const finish = (error?: Error, value?: T) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			if (error?.name === 'AbortError' || error?.message.includes('timed out')) stopWorker(worker);
			else void worker.terminate();
			if (error) reject(error);
			else resolve(value!);
		};
		const onAbort = () => finish(aborted());
		const timer = setTimeout(
			() => finish(new UnavailableError('The PostgreSQL request timed out.')),
			timeoutMs,
		);
		signal?.addEventListener('abort', onAbort, { once: true });
		worker.once('error', () => finish(mappedFailure('worker_failure')));
		worker.once('exit', (code) => {
			if (!settled && code !== 0) finish(mappedFailure('worker_failure'));
		});
		worker.on('message', (message: PostgresWorkerResponse) => {
			if (message.id !== 1) return;
			if (!message.ok) finish(mappedFailure(message));
			else {
				try {
					finish(undefined, parse(message.value));
				} catch {
					finish(mappedFailure('malformed_result'));
				}
			}
		});
		worker.postMessage({ ...input, id: 1 } satisfies PostgresWorkerRequest);
	});
}

function stopWorker(worker: Worker): void {
	try {
		worker.postMessage({ type: 'terminate' });
	} catch {}
	setTimeout(() => void worker.terminate(), 500).unref();
}

function oneNamespace(namespace: string[]): string {
	if (namespace.length !== 1 || namespace[0] === '') {
		throw new ValidationError('PostgreSQL relations require one schema namespace.');
	}
	return namespace[0];
}

async function resolvePinned(
	resolveHost: PostgresHostResolver,
	host: string,
	deadline: number,
	signal?: AbortSignal,
): Promise<PinnedAddress[]> {
	if (signal?.aborted) throw aborted();
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	try {
		const resolution = resolveHost(host, controller.signal);
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort();
				reject(new ResolutionDeadlineError());
			}, remainingTimeoutMs(deadline));
		});
		const cancellation = new Promise<never>((_, reject) => {
			onAbort = () => {
				controller.abort();
				reject(new ResolutionAbortError());
			};
			signal?.addEventListener('abort', onAbort, { once: true });
		});
		const pinned = await Promise.race([resolution, timeout, cancellation]);
		if (
			pinned.length === 0 ||
			pinned.some(
				(address) =>
					typeof address.address !== 'string' ||
					(address.family !== 4 && address.family !== 6) ||
					isIP(address.address) !== address.family,
			)
		) {
			throw new Error('Invalid pinned address.');
		}
		return pinned;
	} catch (error) {
		if (error instanceof ResolutionDeadlineError) {
			throw new UnavailableError('The PostgreSQL request timed out.');
		}
		if (error instanceof ResolutionAbortError || signal?.aborted) throw aborted();
		throw new UnavailableError('The PostgreSQL target is not permitted.');
	} finally {
		if (timer) clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
		controller.abort();
	}
}

class ResolutionDeadlineError extends Error {
	override readonly name = 'ResolutionDeadlineError';
}
class ResolutionAbortError extends Error {
	override readonly name = 'ResolutionAbortError';
}

function decodeNameCursor(cursor: string | undefined): string | undefined {
	if (cursor === undefined) return undefined;
	if (!cursor.startsWith('name:')) throw new BadRequestError('Invalid browse cursor.');
	try {
		const decoded = decodeURIComponent(cursor.slice(5));
		if (decoded === '') throw new Error('Empty cursor.');
		return decoded;
	} catch {
		throw new BadRequestError('Invalid browse cursor.');
	}
}

function mappedFailure(failure: PostgresWorkerFailure | PostgresFailureCode): Error {
	const details = typeof failure === 'string' ? { code: failure } : failure;
	const { code } = details;
	if (code === 'query_rejected') {
		if (details.reason === 'statement_type') {
			return new DataQueryUserError('PostgreSQL Run SQL accepts only SELECT or WITH statements.');
		}
		const location =
			details.sqlState === undefined
				? ''
				: ` (SQLSTATE ${details.sqlState}${details.position === undefined ? '' : ` at character ${details.position}`})`;
		return new DataQueryUserError(`PostgreSQL rejected this read-only query${location}.`);
	}
	return new UnavailableError(FAILURE_MESSAGES[code]);
}

function failureOutcome(error: unknown): string {
	if (error instanceof ValidationError) return 'rejected';
	if (error instanceof Error && error.name === 'AbortError') return 'cancelled';
	return 'failed';
}

function postgresTestFailure(error: unknown): string {
	return error instanceof Error && SAFE_TEST_MESSAGES.has(error.message)
		? error.message
		: 'The PostgreSQL connection test failed.';
}

function aborted(): Error {
	const error = new UnavailableError(CANCELLED_MESSAGE);
	error.name = 'AbortError';
	return error;
}

function remainingTimeoutMs(deadline: number): number {
	const remaining = Math.floor(deadline - performance.now());
	if (remaining < 1) throw new UnavailableError('The PostgreSQL request timed out.');
	return remaining;
}

function resolveWorkerUrl(): URL {
	if (import.meta.url.endsWith('.ts')) return new URL('./worker.ts', import.meta.url);
	for (const candidate of ['./postgresWorker.mjs', './worker.mjs']) {
		const url = new URL(candidate, import.meta.url);
		if (existsSync(fileURLToPath(url))) return url;
	}
	throw new Error('PostgreSQL worker file not found next to the runtime module.');
}

function assertPostgresSource(
	source: DatabaseSource,
): asserts source is PostgresConnectionCapability {
	if (source.provider !== 'postgres')
		throw new ValidationError('The database provider does not match PostgreSQL.');
}
