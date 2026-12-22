import type {
	BrowseNamespacesRequest,
	BrowsePage,
	BrowsePageRequest,
	TablePreview,
	TablePreviewRequest,
	TableSchema,
	TestResult,
} from './integrations';

export type PostgresTlsCapability =
	| { mode: 'disable' | 'prefer' | 'require' }
	| {
			mode: 'verify-ca' | 'verify-full';
			ca: { kind: 'system' } | { kind: 'bundle'; pem: string };
	  };

export interface PostgresConnectionCapability {
	provider: 'postgres';
	host: string;
	port: number;
	database: string;
	username: string;
	password: string;
	tls: PostgresTlsCapability;
}

export interface BigQueryConnectionCapability {
	provider: 'bigquery';
	project_id: string;
	dataset?: string;
	credentials_json: string;
}

export const SPREADSHEET_ID = /^[a-zA-Z0-9_-]{1,256}$/;
export const SHEETS_PREVIEW_ROWS = 100;

export function sheetPreviewRange(title: string, rows = SHEETS_PREVIEW_ROWS) {
	return `'${title.replaceAll("'", "''")}'!A1:Z${rows + 1}`;
}

export interface GoogleSheetsConnectionCapability {
	provider: 'google_sheets';
	spreadsheet_id: string;
	credentials_json: string;
}

export type DatabaseSource =
	| PostgresConnectionCapability
	| BigQueryConnectionCapability
	| GoogleSheetsConnectionCapability;

export interface DatabaseTestOptions {
	/** Cancels the probe when the caller goes away (e.g. the HTTP request aborts). */
	signal?: AbortSignal;
}

export interface DatabaseConnectionTester {
	readonly provider: DatabaseSource['provider'];
	testConnection(source: DatabaseSource, options?: DatabaseTestOptions): Promise<TestResult>;
}

export type DatabaseConnectionTesterRegistry = Partial<
	Record<DatabaseSource['provider'], DatabaseConnectionTester>
>;

export interface DatabaseBrowser extends DatabaseConnectionTester {
	readonly preview: boolean;
	listNamespaces(
		source: DatabaseSource,
		request: BrowseNamespacesRequest,
	): Promise<BrowsePage<string[]>>;
	listTables(
		source: DatabaseSource,
		namespace: string[],
		request: BrowsePageRequest,
	): Promise<BrowsePage<string>>;
	getTableSchema(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'signal'>,
	): Promise<TableSchema>;
	previewRows(
		source: DatabaseSource,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
	): Promise<TablePreview>;
}

export type DatabaseBrowserRegistry = Partial<Record<DatabaseSource['provider'], DatabaseBrowser>>;
