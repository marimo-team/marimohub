import { z } from 'zod';
import { ForbiddenError, NotFoundError, UnavailableError, ValidationError } from '../../../errors';
import { withDeadline } from '../../../async';
import type { BrowsePageRequest, IntegrationProbe, TestResult } from '../../../ports/integrations';
import { basicAuthHeader } from '../sdk';
import type { BrowseCapability } from '../sdk';
import { warehouseId, previewDatabricks, selectRows } from './databricksPreview';
import type { DatabricksConfig } from './databricks';

const named = z.object({ name: z.string().min(1) });
const pageSchema = z.object({
	catalogs: z.array(named).optional(),
	schemas: z.array(named).optional(),
	tables: z.array(named).optional(),
	next_page_token: z.string().optional(),
});
const notebookFallback =
	'Databricks previews require a managed or external base table. Open this object in a notebook instead.';
const tableSchema = z.object({
	columns: z.array(
		z.object({
			name: z.string(),
			type_text: z.string(),
			nullable: z.boolean(),
			comment: z.string().optional(),
			partition_index: z.number().int().nonnegative().optional(),
		}),
	),
});
const previewTarget = z.object({
	table_type: z.enum(['MANAGED', 'EXTERNAL']),
	full_name: z.string(),
});
const tokenSchema = z.object({ access_token: z.string().min(1) });

type MetadataGet = (path: string, params?: Record<string, string>) => Promise<unknown>;

async function getTable(get: MetadataGet, namespace: string[], table: string) {
	const fullName = [...namespace, table].join('.');
	const metadata = await get(`tables/${encodeURIComponent(fullName)}`);
	// A view can execute arbitrary SQL even when its output is limited.
	const target = previewTarget.safeParse(metadata);
	return { metadata, canPreview: target.success && target.data.full_name === fullName };
}

async function withMetadata<T>(
	config: DatabricksConfig,
	probe: IntegrationProbe,
	signal: AbortSignal | undefined,
	run: (get: MetadataGet, token: string, signal: AbortSignal) => Promise<T>,
	timeoutMs = 30_000,
): Promise<T> {
	return withDeadline(
		async (bounded) => {
			bounded.throwIfAborted();
			let token: string;
			if (config.auth.method === 'personal_access_token') {
				token = config.auth.token;
			} else {
				const response = await probe.fetch(`https://${config.host}/oidc/v1/token`, {
					method: 'POST',
					signal: bounded,
					headers: {
						Authorization: basicAuthHeader(config.auth.client_id, config.auth.client_secret),
						'Content-Type': 'application/x-www-form-urlencoded',
					},
					body: new URLSearchParams({
						grant_type: 'client_credentials',
						scope: 'all-apis',
					}).toString(),
				});
				if (response.status === 401 || response.status === 403)
					throw new ForbiddenError('Databricks authentication failed.');
				if (!response.ok) throw new UnavailableError('Databricks authentication failed.');
				token = parseResponse(tokenSchema, await response.json()).access_token;
			}
			if (!/^[!-~]+$/.test(token)) throw new ValidationError('Invalid Databricks token.');
			bounded.throwIfAborted();
			const get: MetadataGet = async (path, params) => {
				bounded.throwIfAborted();
				const url = new URL(`https://${config.host}/api/2.1/unity-catalog/${path}`);
				url.search = new URLSearchParams(params).toString();
				const response = await probe.fetch(url.toString(), {
					headers: { Authorization: `Bearer ${token}` },
					signal: bounded,
				});
				if (response.status === 401 || response.status === 403)
					throw new ForbiddenError(
						'Databricks metadata access was denied. Check the integration credentials and catalog permissions.',
					);
				if (response.status === 404)
					throw new NotFoundError('The Databricks catalog resource was not found.');
				if (!response.ok) throw new UnavailableError('Databricks metadata is unavailable.');
				return response.json();
			};
			return run(get, token, bounded);
		},
		{
			signal,
			timeoutMs,
			timeoutError: () => new UnavailableError('The Databricks request timed out.'),
			abortError: () => new UnavailableError('The Databricks request was canceled.'),
		},
	);
}

function parseResponse<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
	const parsed = schema.safeParse(body);
	if (!parsed.success) throw new UnavailableError('Databricks returned invalid metadata.');
	return parsed.data;
}

async function list(
	get: MetadataGet,
	resource: 'catalogs' | 'schemas' | 'tables',
	request: BrowsePageRequest,
	params: Record<string, string> = {},
) {
	if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 1000) {
		throw new ValidationError('Invalid catalog page limit.');
	}
	const limit = resource === 'tables' ? Math.min(request.limit, 50) : request.limit;
	const page = parseResponse(
		pageSchema,
		await get(resource, {
			...params,
			max_results: String(limit),
			...(request.cursor ? { page_token: request.cursor } : {}),
		}),
	);
	const cursor = page.next_page_token || null;
	if (cursor && cursor === request.cursor)
		throw new UnavailableError('Databricks returned a non-advancing page token.');
	const items = page[resource] ?? [];
	if (items.length > limit)
		throw new UnavailableError('Databricks exceeded the catalog page limit.');
	return { items: items.map((item) => item.name), next_cursor: cursor };
}

export async function testDatabricksMetadata(
	config: DatabricksConfig,
	probe: IntegrationProbe,
	options?: { signal?: AbortSignal },
): Promise<TestResult> {
	const started = performance.now();
	try {
		if (config.schema && !config.catalog) {
			throw new ValidationError('Configure a catalog to verify the default Databricks schema.');
		}
		await withMetadata(
			config,
			probe,
			options?.signal,
			async (get) => {
				if (config.catalog) {
					parseResponse(named, await get(`catalogs/${encodeURIComponent(config.catalog)}`));
					if (config.schema)
						parseResponse(
							named,
							await get(`schemas/${encodeURIComponent(`${config.catalog}.${config.schema}`)}`),
						);
				} else {
					await list(get, 'catalogs', { limit: 1 });
				}
			},
			10_000,
		);
		return {
			ok: true,
			latency_ms: Math.round(performance.now() - started),
			details: 'Databricks metadata access verified. SQL warehouse execution was not tested.',
		};
	} catch (error) {
		return {
			ok: false,
			latency_ms: Math.round(performance.now() - started),
			details:
				error instanceof UnavailableError ||
				error instanceof ValidationError ||
				error instanceof ForbiddenError ||
				error instanceof NotFoundError
					? error.message
					: 'Databricks metadata access could not be verified.',
		};
	}
}

export const databricksBrowse: BrowseCapability<DatabricksConfig> = {
	available: (config) => ({ ok: true, preview: !!warehouseId(config) }),
	async previewRows(config, probe, namespace, table, request) {
		const id = warehouseId(config);
		if (!id)
			throw new ValidationError(
				'Databricks preview requires a SQL warehouse path. Use a notebook instead.',
			);
		if (request.allow_warehouse_cost !== true)
			throw new ValidationError(
				'Databricks preview may start a stopped SQL warehouse and incur charges. Obtain explicit approval before setting allow_warehouse_cost to true.',
			);
		if (
			namespace.length !== 2 ||
			[...namespace, table].some(
				(part) => !part || part.includes('\0') || part.includes('.') || part.includes('/'),
			)
		)
			throw new ValidationError('Databricks preview requires a catalog, schema and table.');
		if (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100)
			throw new ValidationError('Invalid Databricks preview row limit.');
		const started = performance.now();
		return withMetadata(config, probe, request.signal, async (get, token, signal) => {
			const { canPreview } = await getTable(get, namespace, table);
			signal.throwIfAborted();
			if (!canPreview) throw new ValidationError(notebookFallback);
			// Leave room for the warehouse timeout and cancellation before the local deadline.
			if (performance.now() - started >= 10_000)
				throw new UnavailableError(
					'Databricks metadata took too long. No warehouse query was sent.',
				);
			return previewDatabricks(probe, {
				host: config.host,
				token,
				signal,
				warehouseId: id,
				namespace,
				table,
				limit: request.limit,
			});
		});
	},
	async listNamespaces(config, probe, request) {
		const parent = request.parent ?? [];
		if (parent.length > 1) return { items: [], next_cursor: null };
		return withMetadata(config, probe, request.signal, async (get) => {
			const page = await list(
				get,
				parent.length > 0 ? 'schemas' : 'catalogs',
				request,
				parent.length > 0 ? { catalog_name: parent[0] } : {},
			);
			return { ...page, items: page.items.map((name) => [...parent, name]) };
		});
	},
	async listTables(config, probe, namespace, request) {
		if (namespace.length !== 2) return { items: [], next_cursor: null };
		return withMetadata(config, probe, request.signal, (get) =>
			list(get, 'tables', request, {
				catalog_name: namespace[0],
				schema_name: namespace[1],
				omit_columns: 'true',
				omit_properties: 'true',
			}),
		);
	},
	async getTableSchema(config, probe, namespace, table, request) {
		if (namespace.length !== 2)
			throw new ValidationError('Databricks tables need a catalog and schema.');
		return withMetadata(config, probe, request?.signal, async (get) => {
			const { metadata, canPreview } = await getTable(get, namespace, table);
			const data = parseResponse(tableSchema, metadata);
			const partitioning = data.columns
				.filter((column) => column.partition_index !== undefined)
				.sort((a, b) => a.partition_index! - b.partition_index!)
				.map((column) => column.name);
			return {
				...(!canPreview && { preview_unavailable_reason: notebookFallback }),
				columns: data.columns.map((column) => ({
					name: column.name,
					type: column.type_text,
					nullable: column.nullable,
					...(column.comment ? { comment: column.comment } : {}),
				})),
				...(partitioning.length > 0 ? { partitioning } : {}),
			};
		});
	},
	snippet(instanceName, namespace, table) {
		const sql = selectRows(namespace, table, 100);
		return [
			'# Run load_rows() in a new cell. Each call can start compute and incur charges.',
			'def load_rows():',
			'    import json',
			'    import os',
			'    from pathlib import Path',
			'    from databricks import sql',
			'',
			'    root = Path(os.environ["MARIMOHUB_INTEGRATIONS_DIR"])',
			`    path = root / "databricks" / ${JSON.stringify(`${instanceName}.json`)}`,
			'    config = json.loads(path.read_text())',
			'    connection_options = {',
			'        "server_hostname": config["host"],',
			'        "http_path": config["http_path"],',
			'    }',
			'    if config["auth_method"] == "personal_access_token":',
			'        connection_options["access_token"] = os.environ[config["token_env"]]',
			'    else:',
			'        from databricks.sdk.core import Config, oauth_service_principal',
			'        oauth_config = Config(',
			'            host="https://" + config["host"],',
			'            client_id=config["client_id"],',
			'            client_secret=os.environ[config["client_secret_env"]],',
			'        )',
			'        connection_options["credentials_provider"] = lambda: oauth_service_principal(oauth_config)',
			'    with sql.connect(**connection_options) as connection:',
			'        with connection.cursor() as cursor:',
			`            cursor.execute(${JSON.stringify(sql)})`,
			'            return cursor.fetchall()',
		].join('\n');
	},
};
