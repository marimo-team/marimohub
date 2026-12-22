import { z } from 'zod';
import { withDeadline } from '../../../async';
import { UnavailableError } from '../../../errors';
import type { IntegrationProbe, TablePreview } from '../../../ports/integrations';
import { validateTableData } from '../data-preview/previewResult';
import type { DatabricksConfig } from './databricks';

const MAX_BYTES = 16_384;

export function warehouseId(config: DatabricksConfig) {
	return /^\/sql\/1\.0\/warehouses\/([A-Za-z0-9_-]+)$/.exec(config.http_path)?.[1];
}

export function selectRows(namespace: string[], table: string, limit: number) {
	return `SELECT * FROM ${[...namespace, table].map((part) => `\`${part.replaceAll('`', '``')}\``).join('.')} LIMIT ${limit}`;
}

const statement = z.object({
	statement_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
	status: z.object({
		state: z.string(),
		error: z.object({ error_code: z.string().optional() }).optional(),
	}),
});
const inline = z.object({
	manifest: z.object({
		format: z.literal('JSON_ARRAY').optional(),
		schema: z.object({ columns: z.array(z.object({ name: z.string() })).min(1) }),
		truncated: z.boolean().optional(),
		total_row_count: z.number().optional(),
	}),
	result: z
		.object({
			row_offset: z.literal(0).optional(),
			chunk_index: z.literal(0).optional(),
			data_array: z.array(z.array(z.string().nullable())).optional(),
			row_count: z.number().optional(),
			next_chunk_index: z.never().optional(),
		})
		.optional(),
});

function parseRows(body: unknown, limit: number): TablePreview {
	const invalid = () => new UnavailableError('Invalid Databricks preview result.');
	const parsed = inline.safeParse(body);
	if (!parsed.success) throw invalid();
	const { manifest, result } = parsed.data;
	const count = manifest.total_row_count ?? result?.row_count;
	const data = validateTableData(
		manifest.schema.columns.map((column) => column.name),
		result?.data_array ?? (count === 0 ? [] : undefined),
		{ maxRows: limit, invalid },
	);
	if (
		[manifest.total_row_count, result?.row_count].some(
			(n) => n !== undefined && n !== data.rows.length,
		)
	)
		throw invalid();
	// Databricks measures byte_limit before JSON encoding.
	if (manifest.truncated || new TextEncoder().encode(JSON.stringify(data)).length > MAX_BYTES)
		throw new UnavailableError(
			'Databricks preview exceeded the byte limit. Use a notebook to select fewer columns.',
		);
	return data;
}

export async function previewDatabricks(
	probe: IntegrationProbe,
	target: {
		host: string;
		token: string;
		signal: AbortSignal;
		warehouseId: string;
		namespace: string[];
		table: string;
		limit: number;
	},
) {
	const { host, token, signal, warehouseId, namespace, table, limit } = target;
	const url = `https://${host}/api/2.0/sql/statements`;
	const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
	const response = await probe.fetch(url, {
		method: 'POST',
		headers,
		signal,
		body: JSON.stringify({
			warehouse_id: warehouseId,
			statement: selectRows(namespace, table, limit),
			format: 'JSON_ARRAY',
			disposition: 'INLINE',
			row_limit: limit,
			byte_limit: MAX_BYTES,
			// Server-side cancellation also covers disconnects before we have a statement ID.
			wait_timeout: '15s',
			on_wait_timeout: 'CANCEL',
		}),
	});
	const denied = () =>
		new UnavailableError('Databricks execution denied. Check warehouse and table permissions.');
	if (response.status === 401 || response.status === 403) throw denied();
	if (!response.ok)
		throw new UnavailableError('Databricks warehouse unavailable. Try the notebook instead.');
	const body = await response.json();
	const parsed = statement.safeParse(body);
	if (!parsed.success) throw new UnavailableError('Invalid Databricks statement response.');
	const { statement_id, status } = parsed.data;
	switch (status.state) {
		case 'SUCCEEDED':
			return parseRows(body, limit);
		case 'PENDING':
		case 'RUNNING': {
			const cancellation = await withDeadline(
				(cancelSignal) =>
					probe.fetch(`${url}/${statement_id}/cancel`, {
						method: 'POST',
						headers,
						signal: cancelSignal,
					}),
				{ timeoutMs: 2000, timeoutError: () => new UnavailableError('Cancellation timed out.') },
			).catch(() => null);
			if (!cancellation?.ok)
				throw new UnavailableError(
					'Databricks preview timed out. Check the warehouse query history because cancellation could not be confirmed.',
				);
			break;
		}
		case 'CANCELED':
			break;
		default:
			if (status.error?.error_code === 'PERMISSION_DENIED') throw denied();
			throw new UnavailableError(
				'Databricks preview failed. Check the warehouse or use a notebook.',
			);
	}
	throw new UnavailableError(
		'Databricks preview timed out or was canceled. The warehouse may still be starting.',
	);
}
