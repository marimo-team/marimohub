import {
	BUCKET_SCAN_CONCURRENCY,
	mapWithConcurrency,
	NotFoundError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
	withDeadline,
} from '@marimo-hub/core';
import type { TablePreview } from '@marimo-hub/core';
import type { SearchResponse } from '@marimo-hub/core/search';
import { z } from 'zod';
import { assertProjectActionOn, authorizeNotebookMeta } from '../shared';
import { searchWorkspace } from '../search/operations';
import * as browse from './browse';
import type { IntegrationBrowseContext } from './browse';
import { boundedData, DATA_MAX_BYTES, dataBytes } from './bounds';

export const TableSearchQuery = z.string().min(1).max(256);
export const TABLE_SEARCH_LIMIT = { default: 20, max: 50 } as const;
export const TableSearchResult = z.object({
	items: z.array(
		z.object({ integration_id: z.string(), namespace: browse.NamespaceParts, table: z.string() }),
	),
	coverage: z.object({
		partial: z.boolean(),
		reason: z.enum(['limit', 'bytes', 'budget', 'cycle', 'timeout']).nullable(),
	}),
});

type TableSearchResult = z.infer<typeof TableSearchResult>;

export async function searchIntegrationTables(
	target: IntegrationBrowseContext,
	input: { q: string; namespace?: string[]; limit: number },
) {
	browse.requireDataBrowser(target.deps);
	const items: TableSearchResult['items'] = [];
	const query = input.q.toLowerCase();
	let calls = 0;
	let scanned = 0;
	let reason: TableSearchResult['coverage']['reason'] = null;
	const output = () => ({
		items,
		coverage: { partial: reason !== null, reason },
	});
	let stateToken: string | undefined;
	const timeout = new UnavailableError('Table search timed out');
	try {
		await withDeadline(
			async (signal) => {
				stateToken = await browse.authorizeCatalogBrowse({ ...target, signal });
				const active = {
					...target,
					signal,
					authorizedCatalog: { stateToken, budget: 'tableSearch' as const },
				};
				type Work = { kind: 'namespaces' | 'tables'; namespace?: string[]; cursor?: string };
				const queue: Work[] = input.namespace
					? [{ kind: 'tables', namespace: input.namespace }]
					: [{ kind: 'namespaces' }];
				const seen = new Set<string>();
				const namespaces = new Set<string>();
				const tables = new Set<string>();
				while (queue.length > 0) {
					signal.throwIfAborted();
					if (calls >= 32 || scanned >= 1000) {
						reason = 'budget';
						break;
					}
					const work = queue.shift()!;
					const workKey = JSON.stringify(work);
					if (seen.has(workKey)) {
						reason = 'cycle';
						break;
					}
					seen.add(workKey);
					calls++;
					if (work.kind === 'namespaces') {
						const page = await browse.listIntegrationNamespaces(active, {
							parent: work.namespace,
							cursor: work.cursor,
							limit: 20,
						});
						signal.throwIfAborted();
						const children: Work[] = [];
						for (const namespace of page.items) {
							if (scanned >= 1000) {
								reason = 'budget';
								break;
							}
							scanned++;
							const key = JSON.stringify(namespace);
							if (namespaces.has(key)) continue;
							namespaces.add(key);
							children.push({ kind: 'tables', namespace }, { kind: 'namespaces', namespace });
						}
						// Reach tables in nested catalogs before siblings consume the call budget.
						queue.unshift(...children);
						if (page.next_cursor) queue.push({ ...work, cursor: page.next_cursor });
					} else {
						const namespace = work.namespace!;
						const page = await browse.listIntegrationTables(active, {
							namespace,
							cursor: work.cursor,
							limit: 100,
						});
						signal.throwIfAborted();
						for (const table of page.items) {
							if (scanned >= 1000) {
								reason = 'budget';
								break;
							}
							scanned++;
							const key = JSON.stringify([namespace, table]);
							if (tables.has(key)) continue;
							tables.add(key);
							if (!table.toLowerCase().includes(query)) continue;
							if (items.length === input.limit) {
								reason = 'limit';
								break;
							}
							items.push({ integration_id: target.iid, namespace, table });
							if (dataBytes(output()) > DATA_MAX_BYTES - 256) {
								items.pop();
								reason = 'bytes';
								break;
							}
						}
						if (page.next_cursor) queue.push({ ...work, cursor: page.next_cursor });
					}
					if (reason) break;
				}
			},
			{
				timeoutMs: 6500,
				signal: target.signal,
				timeoutError: () => timeout,
			},
		);
	} catch (error) {
		target.signal?.throwIfAborted();
		if (error instanceof ResourceExhaustedError) reason = 'budget';
		else if (error === timeout) reason = 'timeout';
		else throw error;
	}
	// Recheck outside the traversal deadline so a timeout cannot release revoked data.
	const finalToken = stateToken;
	if (finalToken !== undefined) {
		await withDeadline((signal) => browse.confirmCatalogAccess({ ...target, signal }, finalToken), {
			timeoutMs: 1000,
			signal: target.signal,
			timeoutError: () => new UnavailableError('Could not confirm table search access.'),
		});
	}
	return boundedData(output());
}

export async function findNotebooksUsingTable(
	target: IntegrationBrowseContext,
	input: { namespace: string[]; table: string; limit: number },
) {
	if (!target.deps.search) throw new NotFoundError('Search is not enabled');
	const stateToken = await browse.authorizeCatalogBrowse(target);
	await browse.getIntegrationTableSchema(
		{ ...target, authorizedCatalog: { stateToken, budget: 'browse' } },
		input,
	);
	target.signal?.throwIfAborted();
	const data = await searchWorkspace(
		target.deps,
		target.user,
		{ project_id: target.pid, q: input.table, kinds: ['code'], limit: input.limit },
		target.signal,
	);
	const result = boundedReferences(data);
	const metadata = await mapWithConcurrency(
		result.items,
		BUCKET_SCAN_CONCURRENCY,
		async (hit) => {
			if (hit.project_id !== target.pid || hit.resource.type !== 'notebook') return null;
			return target.deps.services.notebooks
				.getNotebookMeta(target.pid, hit.resource.notebook_id, { consistency: 'validated' })
				.catch(skipMissingNotebook);
		},
		{ signal: target.signal },
	);

	// Clearance can change while notebook metadata is loading.
	const { deps, project } = await browse.confirmCatalogAccess(target, stateToken);
	if (result.items.length > 0)
		await assertProjectActionOn(project, target.user, 'project.read', deps);
	const visible = await mapWithConcurrency(
		metadata,
		BUCKET_SCAN_CONCURRENCY,
		async (meta) => {
			if (!meta) return false;
			return authorizeNotebookMeta(deps, project, meta, target.user, 'project.read')
				.then(() => true)
				.catch(skipMissingNotebook);
		},
		{ signal: target.signal },
	);
	target.signal?.throwIfAborted();
	result.items = result.items.filter((_, i) => visible[i]);
	result.partial ||= result.items.length < data.items.length;
	return boundedData(result);
}

function skipMissingNotebook(error: unknown) {
	if (error instanceof NotFoundError) return null;
	throw error;
}

function boundedReferences(data: SearchResponse) {
	const result = {
		...data,
		items: [] as typeof data.items,
		integration_binding: 'unverified' as const,
	};
	let bytes = dataBytes(result);
	for (const hit of data.items) {
		bytes += dataBytes(hit) + (result.items.length > 0 ? 1 : 0);
		if (bytes > DATA_MAX_BYTES) break;
		result.items.push(hit);
	}
	return result;
}

const PROFILE_COLUMN_LIMIT = 50;
export const TableProfileBody = browse.TablePreviewBody.extend({
	columns: z.array(z.string()).min(1).max(PROFILE_COLUMN_LIMIT).optional(),
});

export const TableSampleBody = TableProfileBody.extend({
	include_profile: z
		.union([z.boolean(), z.literal('only')])
		.optional()
		.describe(
			'Use true for rows and statistics, false or omit for rows alone, or "only" for statistics without raw rows. CLI values are JSON.',
		),
}).strict();

export async function sampleIntegrationTable(
	target: IntegrationBrowseContext,
	input: z.infer<typeof TableSampleBody>,
) {
	if (input.columns && !input.include_profile)
		throw new ValidationError('Column selection requires a profile.');
	const sample = await browse.previewIntegrationTable(target, input);
	target.signal?.throwIfAborted();
	const rows = sample.rows.slice(0, input.limit);
	const preview = { columns: sample.columns, rows };
	if (!input.include_profile) return { ...preview, profile: undefined };
	// Sheets headers are cell values. Use the same positional names for selection and output.
	const columns =
		sample.kind === 'google_sheets'
			? sample.columns.map((_, i) => `column_${i + 1}`)
			: sample.columns;
	const profile = sampleProfile({ columns, rows }, input);
	if (input.include_profile === 'only') return boundedData({ profile });

	// A paid read can fit the provider limit even when its column statistics do not.
	while (profile.columns.length > 0 && dataBytes({ profile }) > DATA_MAX_BYTES) {
		profile.columns.pop();
		profile.truncated = true;
	}
	return { ...preview, profile };
}

function sampleProfile(sample: TablePreview, input: z.infer<typeof TableProfileBody>) {
	const { rows } = sample;
	if (input.columns?.some((name) => !sample.columns.includes(name)))
		throw new ValidationError('A requested column is absent from the table preview.');
	const indices = sample.columns
		.map((name, index) => ({ name, index }))
		.filter(({ name }) => !input.columns || input.columns.includes(name));
	const columns = indices.slice(0, PROFILE_COLUMN_LIMIT).map(({ name, index }) => {
		let nulls = 0;
		let unsupported = 0;
		const distinct = new Set<string>();
		for (const row of rows) {
			const value = row[index];
			if (value === null || value === undefined) nulls++;
			else if (
				typeof value === 'string' ||
				typeof value === 'boolean' ||
				(typeof value === 'number' && Number.isFinite(value))
			)
				distinct.add(JSON.stringify([typeof value, value]));
			else unsupported++;
		}
		return {
			name,
			null_count: nulls,
			non_null_count: rows.length - nulls,
			distinct_count: distinct.size,
			unsupported_count: unsupported,
		};
	});
	return {
		method: 'preview_sample' as const,
		rows_sampled: rows.length,
		sample_limit: input.limit,
		truncated: indices.length > columns.length || rows.length >= input.limit,
		sampling: 'Provider preview order; not a random sample or whole-table estimate.' as const,
		columns,
	};
}
