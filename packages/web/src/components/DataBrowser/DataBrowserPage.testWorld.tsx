import { asRecord } from '@marimo-hub/core/validation';
import { afterEach, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { Route, Routes } from 'react-router-dom';
import DataBrowserPage from './DataBrowserPage';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import { ThemeProvider } from '@/context/ThemeContext';
import { installMatchMedia, renderWithClient } from '@/test/render';
import { TestWorldControls } from './DataBrowserPage.testWorldControls';

export const PID = 'p_1';
export const IID = 'intg_lake';

export function notebookPost(fetchImpl: ReturnType<typeof setup>) {
	return fetchImpl.mock.calls.find(
		([url, init]) => String(url).endsWith('/notebooks') && init?.method === 'POST',
	);
}

export async function createdNotebook(fetchImpl: ReturnType<typeof setup>) {
	await waitFor(() =>
		expect(screen.getByTestId('location')).toHaveTextContent(`/projects/${PID}/notebooks/nb_1`),
	);
	const post = notebookPost(fetchImpl);
	const body = asRecord(JSON.parse(String(post?.[1]?.body)));
	if (typeof body?.title !== 'string' || typeof body.code !== 'string') {
		throw new TypeError('Expected a notebook title and seed code');
	}
	return { title: body.title, code: body.code };
}

export async function waitForSqlEditor() {
	await waitFor(() => expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled(), {
		timeout: 5000,
	});
	return document.querySelector<HTMLElement>('.cm-content');
}

export const icebergKind: IntegrationKind = {
	kind: 'iceberg_rest',
	title: 'Iceberg REST Catalog',
	description: 'REST catalog',
	category: 'catalog',
	brand: { color: '#1E90FF' },
	schema_version: 2,
	json_schema: { type: 'object', properties: {} },
	ui_hints: {},
	supports_test: true,
	supports_browse: true,
	browse_surfaces: ['tables'],
	requirements: [],
	secret_sources: { inline: false, references: [] },
};

export const lakeEntry: IntegrationEntry = {
	id: IID,
	kind: 'iceberg_rest',
	name: 'lake',
	enabled: true,
	current_version: 1,
	created_by: 'u',
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-01T00:00:00Z',
	scope: 'project',
};

export const objectKind: IntegrationKind = {
	...icebergKind,
	kind: 's3',
	title: 'S3',
	supports_browse: true,
	browse_surfaces: ['objects'],
};

export const azureObjectKind: IntegrationKind = {
	...objectKind,
	kind: 'azure_blob',
	title: 'Azure Blob',
};

export const pysparkKind: IntegrationKind = {
	...icebergKind,
	kind: 'pyspark',
	title: 'PySpark (Spark Connect)',
	description: 'Remote PySpark DataFrame sessions over Spark Connect.',
	category: 'engine',
	brand: { icon: 'apachespark', color: '#E25A1C' },
	supports_test: false,
	supports_browse: false,
	browse_surfaces: [],
	requirements: ['pyspark[connect]>=4.2'],
};

export const sparkEntry: IntegrationEntry = {
	...lakeEntry,
	id: 'intg_spark',
	kind: 'pyspark',
	name: 'analytics-prod',
};

const SNIPPET = 'from pyiceberg.catalog import load_catalog\n\ncatalog = load_catalog("lake")';

export const ordersUrl = `/projects/${PID}/data/${IID}?ns=main%1Fsales&table=orders`;
export const databricks = {
	kind: {
		...objectKind,
		kind: 'databricks',
		title: 'Databricks SQL',
		browse_surfaces: ['tables' as const],
	},
	entry: { ...lakeEntry, kind: 'databricks' },
	capability: { metadata: true, preview: true },
};

function ok(data: unknown) {
	return Response.json({ success: true, data });
}

function failed(message: string) {
	return Response.json(
		{ success: false, error: { code: 'SERVICE_UNAVAILABLE', message } },
		{ status: 503 },
	);
}

export type ObjectFailure =
	| 'capability'
	| 'buckets'
	| 'objects'
	| 'search'
	| 'detail'
	| 'versions'
	| 'preview';

function makeFetch({
	available = true,
	pagedTables = false,
	tables = ['orders'],
	capability = { metadata: true, preview: false },
	querySurface,
	queryFailure,
	queryResponse,
	inspectFile,
	generateFailure,
	generateFileSql,
	querySchemaFailure,
	objectsAvailable = true,
	queryEnabled = querySurface !== undefined,
	aiQueryEnabled = false,
	role = 'editor',
	namespacesDown = false,
	catalogResponse,
	tableSearchResponse,
	profileResponse,
	previewResponse,
	codeSearch = false,
	integrationsGate,
	kindsResponse,
	connectionResponse,
	notebookRequirements,
	kind = icebergKind,
	entry = lakeEntry,
	entries = [entry],
	objectSearch = 'bounded-key-name',
	objectProvider = 's3',
	objectRootKind = 'bucket',
	objectUriScheme = 's3',
	objectBuckets = [{ name: 'lake', configured: true }],
	objectBucketsSecond = [],
	objectBucketNextCursor = null,
	objectBucketNextFailure,
	objectEntries = [
		{ kind: 'prefix', name: 'daily/', key: 'daily/' },
		{ kind: 'object', name: 'events.jsonl', key: 'events.jsonl', size: 12 },
	],
	objectEntriesSecond = [],
	objectNextCursor = null,
	objectDetail = {},
	objectVersions = [],
	notebookFailure,
	notebookGate,
	objectPreview = {
		kind: 'text',
		format: 'text',
		text: 'hello object',
		truncated: false,
		bytes_read: 12,
		total_bytes: 12,
		warnings: [],
	},
	objectFailures = {},
}: {
	available?: boolean;
	pagedTables?: boolean;
	tables?: string[];
	capability?: { metadata: boolean; preview: boolean; reason?: string; personalSignIn?: boolean };
	querySurface?: { available: boolean; reason?: string };
	queryEnabled?: boolean;
	queryFailure?: string;
	queryResponse?: (signal?: AbortSignal | null) => Promise<Response>;
	inspectFile?: () => Promise<Response>;
	generateFailure?: string;
	generateFileSql?: () => Promise<Response>;
	querySchemaFailure?: string;
	objectsAvailable?: boolean;
	aiQueryEnabled?: boolean;
	role?: 'viewer' | 'editor' | 'manager' | 'admin' | (() => 'viewer' | 'editor' | 'manager');
	namespacesDown?: boolean;
	integrationsGate?: () => Promise<void> | undefined;
	kindsResponse?: () => Response | undefined;
	connectionResponse?: () => Response | undefined;
	catalogResponse?: (url: URL) => Response | Promise<Response> | undefined;
	profileResponse?: () => Response | Promise<Response>;
	previewResponse?: () => Response;
	codeSearch?: boolean;
	tableSearchResponse?: (url: URL, signal?: AbortSignal | null) => Response | Promise<Response>;
	notebookRequirements?: (url: URL) => string[] | undefined | Promise<string[]>;
	kind?: IntegrationKind;
	entry?: IntegrationEntry;
	entries?: IntegrationEntry[];
	objectSearch?: 'none' | 'bounded-key-name' | 'unknown';
	objectProvider?: 's3' | 'gcs' | 'azure_blob' | 'unknown';
	objectRootKind?: 'bucket' | 'container' | 'unknown';
	objectUriScheme?: 's3' | 'gs' | 'az' | 'unknown';
	objectBuckets?: { name: string; configured: boolean }[];
	objectBucketsSecond?: { name: string; configured: boolean }[];
	objectBucketNextCursor?: string | null;
	objectBucketNextFailure?: string;
	objectEntries?: unknown[];
	objectEntriesSecond?: unknown[];
	objectNextCursor?: string | null;
	objectDetail?: Record<string, unknown>;
	objectVersions?: unknown[];
	notebookFailure?: string;
	notebookGate?: Promise<void>;
	objectPreview?: unknown;
	objectFailures?: Partial<Record<ObjectFailure, string>>;
} = {}) {
	let nextBucketFailure = objectBucketNextFailure;
	const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? 'GET';
		if (method === 'POST' && url.includes(`/api/v1/projects/${PID}/notebooks`)) {
			await notebookGate;
			if (notebookFailure) return failed(notebookFailure);
			const body = asRecord(JSON.parse(String(init?.body)));
			return ok({ id: 'nb_1', project_id: PID, title: body?.title });
		}
		if (method === 'POST' && url.endsWith('/browse/query/inspect')) {
			if (inspectFile) return inspectFile();
			return ok({
				columns: [
					{ name: 'Order "Total"', type: 'DOUBLE' },
					{ name: 'select', type: 'BIGINT' },
				],
				etag: '"etag"',
				expires_at: Date.now() + 300000,
				inspection: aiQueryEnabled ? 'inspected' : undefined,
			});
		}
		if (method === 'POST' && url.endsWith('/browse/query/generate')) {
			if (generateFileSql) return generateFileSql();
			if (generateFailure) return failed(generateFailure);
			return ok({ sql: 'SELECT 7' });
		}
		if (method === 'POST' && url.endsWith('/browse/query')) {
			if (queryResponse) return queryResponse(init?.signal);
			if (queryFailure) return failed(queryFailure);
		}
		if (method === 'POST' && url.endsWith('/browse/objects/preview')) {
			if (objectFailures.preview) return failed(objectFailures.preview);
			return ok(objectPreview);
		}
		if (method === 'POST' && url.endsWith('/browse/profile'))
			return profileResponse?.() ?? failed('Unexpected profile');
		if (method === 'POST' && url.endsWith('/browse/preview')) {
			return previewResponse?.() ?? ok({ columns: ['id', 'status'], rows: [[1, 'paid']] });
		}
		if (method !== 'GET') throw new Error(`unexpected ${method} ${url}`);
		const target = new URL(url, 'http://test');
		if (url.includes('/api/v1/capabilities')) {
			return ok({
				search: { available: codeSearch, kinds: codeSearch ? ['code'] : [], semantic: false },
				data_browser: {
					available,
					preview: capability.preview,
					query: queryEnabled,
					ai_query: aiQueryEnabled,
				},
			});
		}
		if (url.includes('/api/v1/integrations/kinds')) {
			return kindsResponse?.() ?? ok([kind]);
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/objects/buckets`)) {
			if (objectFailures.buckets) return failed(objectFailures.buckets);
			if (target.searchParams.has('cursor') && nextBucketFailure) {
				const message = nextBucketFailure;
				nextBucketFailure = undefined;
				return failed(message);
			}
			return target.searchParams.has('cursor')
				? ok({ items: objectBucketsSecond, next_cursor: null })
				: ok({ items: objectBuckets, next_cursor: objectBucketNextCursor });
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/objects/head`)) {
			if (objectFailures.detail) return failed(objectFailures.detail);
			return ok({
				bucket: 'lake',
				key: target.searchParams.get('key'),
				size: 12,
				etag: '"etag"',
				content_type: 'text/plain',
				checksums: [],
				metadata: {},
				tags_available: false,
				snippet: 'import polars as pl',
				...objectDetail,
			});
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/objects/versions`)) {
			if (objectFailures.versions) return failed(objectFailures.versions);
			return ok({ items: objectVersions, next_cursor: null });
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/objects/search`)) {
			if (objectFailures.search) return failed(objectFailures.search);
			const continuing = target.searchParams.has('cursor');
			return ok({
				items: [
					{
						kind: 'object',
						name: continuing ? 'needle-second.jsonl' : 'needle.jsonl',
						key: continuing ? 'needle-second.jsonl' : 'needle.jsonl',
						size: 12,
					},
				],
				next_cursor: continuing ? null : 'continue',
				scanned: 5000,
				complete: continuing,
			});
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/objects`)) {
			if (objectFailures.objects) return failed(objectFailures.objects);
			return target.searchParams.has('cursor')
				? ok({ items: objectEntriesSecond, next_cursor: null })
				: ok({ items: objectEntries, next_cursor: objectNextCursor });
		}
		if (target.pathname.endsWith('/browse/namespaces')) {
			const override = catalogResponse?.(target);
			if (override) return override;
			if (namespacesDown) {
				return Response.json(
					{
						success: false,
						error: {
							code: 'SERVICE_UNAVAILABLE',
							message: 'The catalog answered HTTP 503.',
							request_id: 'browse-req-123',
						},
					},
					{ status: 503 },
				);
			}
			const parent = target.searchParams.get('parent');
			return parent === null
				? ok({ items: [['sales']], next_cursor: null })
				: ok({ items: [], next_cursor: null });
		}
		if (target.pathname.endsWith('/browse/notebooks'))
			return catalogResponse?.(target) ?? failed('Unexpected notebook search');
		if (target.pathname.endsWith('/browse/tables/search')) {
			return tableSearchResponse?.(target, init?.signal) ?? failed('Unexpected search');
		}
		if (target.pathname.endsWith('/browse/tables')) {
			const override = catalogResponse?.(target);
			if (override) return override;
			if (!pagedTables) return ok({ items: tables, next_cursor: null });
			return target.searchParams.get('cursor') === 'p2'
				? ok({ items: ['refunds'], next_cursor: null })
				: ok({ items: ['orders'], next_cursor: 'p2' });
		}
		if (url.includes('/api/v1/me')) {
			return ok({ id: 'user_1', email: 'u@example.test', name: 'U', role: 'member' });
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/query/schema`)) {
			const override = catalogResponse?.(target);
			if (override) return override;
			if (querySchemaFailure) return failed(querySchemaFailure);
			const tables = kind.browse_surfaces.includes('tables')
				? [
						{
							namespace: ['sales'],
							name: 'orders',
							columns: [{ name: 'id', type: 'long', nullable: false }],
						},
					]
				: [];
			return ok({
				tables,
				truncated: { tables: false, columns: false, bytes: false },
				counts: {
					tables: tables.length,
					discovered_tables: tables.length,
					columns: tables.length,
					discovery_complete: true,
				},
			});
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations/${IID}/browse/schema`)) {
			const override = catalogResponse?.(target);
			if (override) return override;
			return ok({
				columns: [
					{ name: 'id', type: 'long', nullable: false },
					{ name: 'ts', type: 'timestamptz', nullable: true, comment: 'event time' },
				],
				partitioning: ['day(ts)'],
				snippet: SNIPPET,
				location: 's3://warehouse/sales/orders',
				format_version: 2,
				current_snapshot: {
					committed_at: '2026-08-01T00:00:00Z',
					total_records: 123456,
					total_data_size_bytes: 789000,
				},
			});
		}
		if (
			entries.some((item) => url.includes(`/api/v1/projects/${PID}/integrations/${item.id}/browse`))
		) {
			const override = connectionResponse?.();
			if (override) return override;
			if (objectFailures.capability) return failed(objectFailures.capability);
			const surface = kind.browse_surfaces.includes('objects')
				? {
						objects: {
							provider: objectProvider,
							root_kind: objectRootKind,
							uri_scheme: objectUriScheme,
							available: objectsAvailable,
							preview: true,
							download: true,
							search: objectSearch,
							versions: true,
							preview_formats: ['text'],
						},
					}
				: {
						tables: {
							available: capability.metadata,
							preview: capability.preview,
							...(capability.reason ? { reason: capability.reason } : {}),
						},
					};
			return ok({
				surfaces: {
					...surface,
					notebook_requirements: await notebookRequirements?.(target),
					...(capability.personalSignIn && { personal_sign_in: true }),
					...(querySurface && { query: querySurface }),
				},
			});
		}
		if (url.includes(`/api/v1/projects/${PID}/integrations`)) {
			if (integrationsGate) await integrationsGate();
			return ok({ items: entries, next_cursor: null });
		}
		if (url.includes(`/api/v1/projects/${PID}`)) {
			return ok({
				id: PID,
				name: 'Demo',
				description: 'd',
				your_role: typeof role === 'function' ? role() : role,
			});
		}
		throw new Error(`unexpected fetch: ${method} ${url}`);
	});
	vi.stubGlobal('fetch', impl);
	return impl;
}

export function setup(
	route: string | string[],
	fetchOpts?: Parameters<typeof makeFetch>[0],
	client?: QueryClient,
) {
	installMatchMedia();
	const fetchImpl = makeFetch(fetchOpts);
	renderWithClient(
		<ThemeProvider>
			<Routes>
				<Route path="/projects/:pid/data" element={<DataBrowserPage />} />
				<Route path="/projects/:pid/data/:iid" element={<DataBrowserPage />} />
			</Routes>
			<TestWorldControls deepLink={`/projects/${PID}/data/${IID}?ns=sales&table=orders`} />
		</ThemeProvider>,
		{ route, client },
	);
	return fetchImpl;
}

afterEach(() => {
	vi.unstubAllGlobals();
});
