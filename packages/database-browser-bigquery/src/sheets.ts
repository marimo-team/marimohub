import { z } from 'zod';
import {
	SPREADSHEET_ID,
	SHEETS_PREVIEW_ROWS,
	sheetPreviewRange,
} from '@marimo-hub/core/ports/database-browser';
import {
	ForbiddenError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
} from '@marimo-hub/core/errors';
import type {
	DatabaseBrowser,
	DatabaseSource,
	DatabaseTestOptions,
} from '@marimo-hub/core/ports/database-browser';
import type {
	BrowseNamespacesRequest,
	BrowsePageRequest,
	TablePreviewRequest,
} from '@marimo-hub/core/ports/integrations';
import { GoogleReadClient } from './client';
import type { GoogleBrowserOptions, Operation } from './client';

const tabTitle = z.string().min(1).max(100);
const spreadsheet = z.object({ spreadsheetId: z.string() });
const metadata = z.object({
	sheets: z.array(z.object({ properties: z.object({ title: tabTitle, sheetType: z.string() }) })),
});
const staleTab = 'This tab may have moved or been renamed. Refresh the tab list and try again.';

function checkNamespace(namespace: string[]) {
	if (namespace.length !== 1 || namespace[0] !== 'tabs')
		throw new ValidationError('Expected the spreadsheet tabs namespace.');
}

function sheetsError(status: number, operation: Operation) {
	if (status === 401)
		return new ForbiddenError(
			'Google Sheets rejected the credential. Check the service account key and refresh.',
		);
	if (status === 403 || status === 404)
		return new ForbiddenError(
			'Check the spreadsheet ID and share the spreadsheet with the service account as a Viewer.',
		);
	if (status === 429)
		return new ResourceExhaustedError('Google Sheets quota exceeded. Try again later.');
	if (status === 400 && operation === 'preview') return new ValidationError(staleTab);
	return new UnavailableError('Google Sheets request failed.');
}

export class GoogleSheetsBrowser implements DatabaseBrowser {
	readonly provider = 'google_sheets';
	readonly preview: boolean;
	private readonly client: GoogleReadClient;

	constructor(options: GoogleBrowserOptions) {
		this.client = new GoogleReadClient('Google Sheets', options, sheetsError);
		this.preview = options.mode === 'full';
	}

	async testConnection(source: DatabaseSource, options: DatabaseTestOptions = {}) {
		const started = performance.now();
		try {
			const result = await this.get(source, 'test', options.signal, { fields: 'spreadsheetId' });
			if (
				source.provider !== this.provider ||
				spreadsheet.safeParse(result).data?.spreadsheetId !== source.spreadsheet_id
			)
				throw new UnavailableError('Could not verify the configured spreadsheet.');
			return {
				ok: true,
				latency_ms: Math.round(performance.now() - started),
				details: 'Spreadsheet access verified. No cells were read.',
			};
		} catch (error) {
			return {
				ok: false,
				latency_ms: Math.round(performance.now() - started),
				details:
					error instanceof ForbiddenError ||
					error instanceof ValidationError ||
					error instanceof UnavailableError ||
					error instanceof ResourceExhaustedError
						? error.message
						: 'Could not verify spreadsheet access.',
			};
		}
	}

	async listNamespaces(_source: DatabaseSource, request: BrowseNamespacesRequest) {
		return {
			cacheable: false as const,
			items: request.parent?.length ? [] : [['tabs']],
			next_cursor: null,
		};
	}

	private async tabs(source: DatabaseSource, signal?: AbortSignal) {
		const result = metadata.safeParse(
			await this.get(source, 'metadata', signal, { fields: 'sheets(properties(title,sheetType))' }),
		);
		if (!result.success) throw new UnavailableError('Google Sheets returned invalid tab metadata.');
		return result.data.sheets
			.filter(({ properties }) => properties.sheetType === 'GRID')
			.map(({ properties }) => properties.title);
	}

	async listTables(source: DatabaseSource, namespace: string[], request: BrowsePageRequest) {
		checkNamespace(namespace);
		const offset = Number(request.cursor ?? 0);
		if (
			!Number.isSafeInteger(offset) ||
			offset < 0 ||
			!Number.isSafeInteger(request.limit) ||
			request.limit < 1 ||
			request.limit > 1000
		)
			throw new ValidationError('Invalid tab page.');
		const tabs = await this.tabs(source, request.signal);
		const end = offset + request.limit;
		return {
			cacheable: false as const,
			items: tabs.slice(offset, end),
			next_cursor: end < tabs.length ? String(end) : null,
		};
	}

	async getTableSchema(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'signal'>,
	) {
		checkNamespace(namespace);
		if (!(await this.tabs(source, request?.signal)).includes(table))
			throw new ValidationError(staleTab);
		// Headers are cell data. Metadata-only deployments must never fetch them.
		return { cacheable: false as const, columns: [] };
	}

	async previewRows(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
	) {
		checkNamespace(namespace);
		if (!this.preview) throw new ValidationError('Sheet preview requires full data-browser mode.');
		const { limit } = request;
		if (
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > SHEETS_PREVIEW_ROWS ||
			!tabTitle.safeParse(table).success
		)
			throw new ValidationError('Invalid tab or preview row limit.');
		const response = await this.get(source, 'preview', request.signal, {
			ranges: sheetPreviewRange(table, limit),
			valueRenderOption: 'FORMATTED_VALUE',
			majorDimension: 'ROWS',
		});
		const data = z
			.object({
				valueRanges: z.tuple([
					z.object({
						values: z
							.array(z.array(z.string()).max(26))
							.max(limit + 1)
							.optional(),
					}),
				]),
			})
			.safeParse(response);
		if (!data.success)
			throw new UnavailableError('Invalid or oversized Google Sheets preview. Try fewer rows.');
		// Sheets omits trailing empty cells independently in every row.
		const values = data.data.valueRanges[0].values ?? [];
		const width = Math.max(0, ...values.map((row) => row.length));
		const [columns = [], ...rows] = values.map((row) =>
			Array.from({ length: width }, (_, i) => row[i] ?? ''),
		);
		return this.client.checkSize(
			{ columns, rows },
			'Google Sheets preview exceeds the byte limit. Try fewer rows.',
		);
	}

	private async get(
		source: DatabaseSource,
		operation: Operation,
		signal: AbortSignal | undefined,
		params: Record<string, string>,
	) {
		if (source.provider !== this.provider || !SPREADSHEET_ID.test(source.spreadsheet_id))
			throw new ValidationError('Invalid Google Sheets connection.');
		const path =
			operation === 'preview' ? `${source.spreadsheet_id}/values:batchGet` : source.spreadsheet_id;
		return this.client.run(source.credentials_json, operation, signal, (get) => get(path, params));
	}
}
