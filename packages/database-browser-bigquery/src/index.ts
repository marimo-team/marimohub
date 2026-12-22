import { z } from 'zod';
import { ResourceExhaustedError, UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import type {
	BigQueryConnectionCapability,
	DatabaseBrowser,
	DatabaseSource,
	DatabaseTestOptions,
} from '@marimo-hub/core/ports/database-browser';
import type {
	BrowseNamespacesRequest,
	BrowsePageRequest,
	TablePreviewRequest,
	TestResult,
} from '@marimo-hub/core/ports/integrations';
import { GoogleReadClient } from './client';
import type { Get, Operation, GoogleBrowserOptions } from './client';
import { dataSchema, decodeRow, parseResponse, tableColumns, tableSchema } from './schema';

const datasetPage = z.object({
	datasets: z.array(z.object({ datasetReference: z.object({ datasetId: z.string() }) })).optional(),
	nextPageToken: z.string().optional(),
});
const tablePage = z.object({
	tables: z.array(z.object({ tableReference: z.object({ tableId: z.string() }) })).optional(),
	nextPageToken: z.string().optional(),
});
export type BigQueryBrowserOptions = GoogleBrowserOptions;

function bigQueryError(status: number) {
	if (status === 401 || status === 403)
		return new UnavailableError(
			'BigQuery access was denied. Check the service-account permissions for this resource.',
		);
	if (status === 404) return new UnavailableError('The BigQuery resource was not found.');
	return new UnavailableError('BigQuery is unavailable.');
}

export class BigQueryDatabaseBrowser implements DatabaseBrowser {
	readonly provider = 'bigquery' as const;
	readonly preview: boolean;
	private readonly client: GoogleReadClient;

	constructor(options: BigQueryBrowserOptions) {
		this.client = new GoogleReadClient('BigQuery', options, bigQueryError);
		this.preview = options.mode === 'full';
	}

	async testConnection(
		source: DatabaseSource,
		options: DatabaseTestOptions = {},
	): Promise<TestResult> {
		const started = performance.now();
		try {
			await this.run(source, 'test', options.signal, async (get, connection) => {
				if (connection.dataset) {
					parseResponse(
						z.object({ datasetReference: z.object({ datasetId: z.string() }) }),
						await get(`datasets/${segment(connection.dataset)}`),
					);
				} else {
					parseResponse(datasetPage, await get('datasets', { maxResults: '1' }));
				}
			});
			return {
				ok: true,
				latency_ms: Math.round(performance.now() - started),
				details: 'BigQuery metadata access verified. Row access was not tested.',
			};
		} catch (error) {
			return {
				ok: false,
				latency_ms: Math.round(performance.now() - started),
				details:
					error instanceof ValidationError || error instanceof UnavailableError
						? error.message
						: 'BigQuery metadata access could not be verified.',
			};
		}
	}

	async listNamespaces(source: DatabaseSource, request: BrowseNamespacesRequest) {
		assertSource(source);
		if (request.parent?.length) return { items: [], next_cursor: null };
		return this.run(source, 'metadata', request.signal, async (get) => {
			const page = parseResponse(datasetPage, await get('datasets', pageParams(request)));
			const items = (page.datasets ?? []).map((item) => [item.datasetReference.datasetId]);
			return { items, next_cursor: nextCursor(page.nextPageToken, items.length, request) };
		});
	}

	async listTables(source: DatabaseSource, namespace: string[], request: BrowsePageRequest) {
		return this.run(source, 'metadata', request.signal, async (get) => {
			const page = parseResponse(
				tablePage,
				await get(`${datasetPath(namespace)}/tables`, pageParams(request)),
			);
			const items = (page.tables ?? []).map((item) => item.tableReference.tableId);
			return { items, next_cursor: nextCursor(page.nextPageToken, items.length, request) };
		});
	}

	async getTableSchema(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'signal'>,
	) {
		return this.run(source, 'metadata', request?.signal, async (get) => {
			const metadata = parseResponse(
				tableSchema,
				await get(`${datasetPath(namespace)}/tables/${segment(table)}`),
			);
			const partition = metadata.rangePartitioning?.field ?? metadata.timePartitioning?.field;
			return {
				columns: tableColumns(metadata.schema.fields),
				...(partition
					? { partitioning: [partition] }
					: metadata.timePartitioning
						? { partitioning: ['_PARTITIONTIME'] }
						: {}),
			};
		});
	}

	async previewRows(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
	) {
		if (!this.preview) throw new ValidationError('Row preview requires full data-browser mode.');
		if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 1000)
			throw new ValidationError('Invalid preview row limit.');
		return this.run(source, 'preview', request.signal, async (get) => {
			const path = `${datasetPath(namespace)}/tables/${segment(table)}`;
			const response = await get(path);
			if (parseResponse(z.object({ type: z.string() }), response).type !== 'TABLE')
				throw new ValidationError(
					'Hub previews support BigQuery base tables. Open this view or external table in a notebook to query it.',
				);
			const metadata = parseResponse(tableSchema, response);
			const data = parseResponse(
				dataSchema,
				await get(`${path}/data`, { maxResults: String(request.limit) }),
			);
			const result = {
				columns: metadata.schema.fields.map((field) => field.name),
				rows: (data.rows ?? [])
					.slice(0, request.limit)
					.map((row) => decodeRow(metadata.schema.fields, row)),
			};
			return this.client.checkSize(
				result,
				'The BigQuery sample exceeds the preview byte limit. Select fewer rows or open it in a notebook.',
			);
		});
	}

	private async run<T>(
		source: DatabaseSource,
		operation: Operation,
		signal: AbortSignal | undefined,
		run: (get: Get, source: BigQueryConnectionCapability) => Promise<T>,
	): Promise<T> {
		assertSource(source);
		try {
			return await this.client.run(source.credentials_json, operation, signal, (get) =>
				run((path, params) => get(`${segment(source.project_id)}/${path}`, params), source),
			);
		} catch (error) {
			if (
				error instanceof ValidationError ||
				error instanceof UnavailableError ||
				error instanceof ResourceExhaustedError
			)
				throw error;
			throw new UnavailableError('The BigQuery request failed.');
		}
	}
}

function assertSource(source: DatabaseSource): asserts source is BigQueryConnectionCapability {
	if (source.provider !== 'bigquery')
		throw new ValidationError('The database provider does not match BigQuery.');
}

function segment(value: string): string {
	if (!value || value === '.' || value === '..')
		throw new ValidationError('Invalid BigQuery resource name.');
	return encodeURIComponent(value);
}

function datasetPath(namespace: string[]) {
	if (namespace.length !== 1)
		throw new ValidationError('BigQuery tables need one dataset namespace.');
	return `datasets/${segment(namespace[0])}`;
}

function pageParams(request: BrowsePageRequest) {
	if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 1000)
		throw new ValidationError('Invalid catalog page limit.');
	return {
		maxResults: String(request.limit),
		...(request.cursor ? { pageToken: request.cursor } : {}),
	};
}

function nextCursor(token: string | undefined, count: number, request: BrowsePageRequest) {
	if (token && token === request.cursor)
		throw new UnavailableError('BigQuery returned a non-advancing page token.');
	if (count > request.limit)
		throw new UnavailableError('BigQuery exceeded the catalog page limit.');
	return token || null;
}

export { GoogleSheetsBrowser } from './sheets';
