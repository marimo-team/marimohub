import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationProbe } from '../../../ports/integrations';
import { browseContract } from '../../../testing/browseContract';
import { databricks } from './databricks';

const config = databricks.configSchema.parse({
	host: 'workspace.example.test',
	http_path: '/sql/1.0/warehouses/test',
	auth: { method: 'personal_access_token', token: 'test-personal-token' },
});
const browse = databricks.browse!;
const columns = [{ name: 'id', type_text: 'BIGINT', nullable: false }];

function probeWith(body: (url: URL) => unknown = () => ({}), status = 200) {
	const fetch = vi.fn<IntegrationProbe['fetch']>(async (url) => ({
		ok: status < 300,
		status,
		json: async () => body(new URL(url)),
	}));
	return { probe: { fetch, connect: vi.fn() } satisfies IntegrationProbe, fetch };
}

afterEach(() => vi.useRealTimers());

browseContract('Databricks fixtures', () => ({
	config,
	browse,
	probe: probeWith((url) => {
		if (url.pathname.endsWith('/catalogs')) return { catalogs: [{ name: 'main' }] };
		if (url.pathname.endsWith('/schemas'))
			return { schemas: [{ name: 'sales' }, { name: 'other' }] };
		if (url.pathname.endsWith('/tables')) return { tables: [{ name: 'orders' }] };
		return { columns, table_type: 'MANAGED', full_name: 'main.sales.orders' };
	}).probe,
	pageLimit: 10,
	setup: async () => ({
		hierarchy: 'two-level',
		root: 'main',
		children: ['sales', 'other'],
		grandchild: '',
		table: 'orders',
		expectedColumns: [{ name: 'id', type: 'BIGINT', nullable: false }],
	}),
}));

describe('Databricks metadata', () => {
	it('checks metadata with a PAT and accepts an empty catalog', async () => {
		const { probe, fetch } = probeWith(() => ({ catalogs: [] }));
		expect(await databricks.testConnection!(config, probe)).toMatchObject({
			ok: true,
			details: expect.stringContaining('metadata access verified'),
		});
		expect(fetch).toHaveBeenCalledWith(
			'https://workspace.example.test/api/2.1/unity-catalog/catalogs?max_results=1',
			expect.objectContaining({
				headers: { Authorization: 'Bearer test-personal-token' },
			}),
		);
	});

	it('exchanges M2M credentials and checks both configured defaults', async () => {
		const { probe, fetch } = probeWith((url) =>
			url.pathname === '/oidc/v1/token'
				? { access_token: 'minted-secret' }
				: { name: 'configured' },
		);
		const oauth = {
			...config,
			catalog: 'main',
			schema: 'sales',
			auth: { method: 'oauth_m2m' as const, client_id: 'client', client_secret: 'secret' },
		};
		expect(await databricks.testConnection!(oauth, probe)).toMatchObject({ ok: true });
		expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
			'/oidc/v1/token',
			'/api/2.1/unity-catalog/catalogs/main',
			'/api/2.1/unity-catalog/schemas/main.sales',
		]);
		expect(fetch.mock.calls[0][1]).toMatchObject({
			method: 'POST',
			body: 'grant_type=client_credentials&scope=all-apis',
		});
		expect(fetch.mock.calls[1][1]?.headers?.Authorization).toBe('Bearer minted-secret');
	});

	it('keeps empty pages with continuation tokens and passes cursors upstream', async () => {
		const { probe, fetch } = probeWith((url) =>
			url.searchParams.has('page_token')
				? { tables: [{ name: 'later' }] }
				: { tables: [], next_page_token: 'second' },
		);
		expect(await browse.listTables(config, probe, ['main', 'sales'], { limit: 1 })).toEqual({
			items: [],
			next_cursor: 'second',
		});
		expect(
			await browse.listTables(config, probe, ['main', 'sales'], { limit: 1, cursor: 'second' }),
		).toEqual({ items: ['later'], next_cursor: null });
		expect(new URL(fetch.mock.calls[1][0]).searchParams.get('page_token')).toBe('second');
	});

	it.each([1, 50, 100, 1000])(
		'caps table requests at the provider limit and omits unused metadata for limit %s',
		async (limit) => {
			const names = Array.from({ length: Math.min(limit, 50) }, (_, index) => `table_${index}`);
			const { probe, fetch } = probeWith((url) => {
				expect(url.searchParams.get('max_results')).toBe(String(Math.min(limit, 50)));
				expect(url.searchParams.get('omit_columns')).toBe('true');
				expect(url.searchParams.get('omit_properties')).toBe('true');
				return url.searchParams.has('page_token')
					? { tables: [{ name: 'last' }] }
					: { tables: names.map((name) => ({ name })), next_page_token: 'next+/=' };
			});
			const first = await browse.listTables(config, probe, ['main', 'sales'], { limit });
			expect(first).toEqual({ items: names, next_cursor: 'next+/=' });
			expect(
				await browse.listTables(config, probe, ['main', 'sales'], {
					limit,
					cursor: first.next_cursor!,
				}),
			).toEqual({ items: ['last'], next_cursor: null });
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(new URL(fetch.mock.calls[1][0]).searchParams.get('page_token')).toBe('next+/=');
		},
	);

	it.each([{ parent: [] }, { parent: ['main'] }])(
		'retains the namespace page size for $parent',
		async ({ parent }) => {
			const { probe, fetch } = probeWith(() => ({}));
			await browse.listNamespaces(config, probe, { parent, limit: 100 });
			const url = new URL(fetch.mock.calls[0][0]);
			expect(url.searchParams.get('max_results')).toBe('100');
			expect(url.searchParams.has('omit_columns')).toBe(false);
			expect(url.searchParams.has('omit_properties')).toBe(false);
		},
	);

	it('rejects a repeated page token', async () => {
		const { probe } = probeWith(() => ({ tables: [], next_page_token: 'same' }));
		await expect(
			browse.listTables(config, probe, ['main', 'sales'], { limit: 1, cursor: 'same' }),
		).rejects.toThrow('non-advancing');
	});

	it('maps columns and partition ordering, and encodes identifiers', async () => {
		const { probe, fetch } = probeWith(() => ({
			columns: [
				{ name: 'day', type_text: 'DATE', nullable: true, partition_index: 1 },
				{
					name: 'region',
					type_text: 'STRING',
					nullable: false,
					partition_index: 0,
					comment: 'Region',
				},
			],
		}));
		expect(await browse.getTableSchema(config, probe, ['main', 'sales'], 'Odd / table')).toEqual({
			preview_unavailable_reason: expect.stringMatching(/notebook/),
			columns: [
				{ name: 'day', type: 'DATE', nullable: true },
				{ name: 'region', type: 'STRING', nullable: false, comment: 'Region' },
			],
			partitioning: ['region', 'day'],
		});
		expect(fetch.mock.calls[0][0]).toContain('main.sales.Odd%20%2F%20table');
	});

	it.each([401, 403, 404, 500])('sanitizes HTTP %s errors', async (status) => {
		const { probe } = probeWith(() => ({ message: 'test-personal-token minted-secret' }), status);
		const result = await databricks.testConnection!(config, probe);
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toMatch(/test-personal-token|minted-secret/);
		await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(/Databricks/);
	});

	it('rejects malformed OAuth responses without leaking response values', async () => {
		const { probe } = probeWith(() => ({ access_token: 'bad\r\nsecret' }));
		const result = await databricks.testConnection!(
			{ ...config, auth: { method: 'oauth_m2m', client_id: 'client', client_secret: 'secret' } },
			probe,
		);
		expect(result.ok).toBe(false);
		expect(result.details).not.toContain('bad');
	});

	it('cancels an in-flight metadata request', async () => {
		const controller = new AbortController();
		const probe: IntegrationProbe = {
			connect: vi.fn(),
			fetch: vi.fn(() => new Promise<never>(() => {})),
		};
		const pending = browse.listNamespaces(config, probe, { limit: 1, signal: controller.signal });
		const assertion = expect(pending).rejects.toThrow('canceled');
		controller.abort();
		await assertion;
	});

	it('bounds the whole metadata operation by one deadline', async () => {
		vi.useFakeTimers();
		const probe: IntegrationProbe = {
			connect: vi.fn(),
			fetch: vi.fn(() => new Promise<never>(() => {})),
		};
		const assertion = expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
			'timed out',
		);
		await vi.advanceTimersByTimeAsync(30_000);
		await assertion;
	});

	it('generates notebook code for both auth methods without plaintext secrets', () => {
		const snippet = browse.snippet('warehouse', ['main', 'sales'], 'odd`table');
		expect(snippet).toContain('warehouse.json');
		expect(snippet).toContain('token_env');
		expect(snippet).toContain('oauth_service_principal');
		expect(snippet).toContain('odd``table');
		expect(snippet).not.toContain(
			config.auth.method === 'personal_access_token' ? config.auth.token : 'unused',
		);
	});
});

describe('Databricks failure boundaries', () => {
	const oauth = {
		...config,
		auth: { method: 'oauth_m2m' as const, client_id: 'client', client_secret: 'sensitive-secret' },
	};

	it.each([401, 403])(
		'stops before metadata when M2M authentication returns HTTP %s',
		async (status) => {
			const { probe, fetch } = probeWith(() => ({ message: 'sensitive-secret' }), status);
			await expect(browse.listNamespaces(oauth, probe, { limit: 1 })).rejects.toThrow(
				'Databricks authentication failed.',
			);
			expect(fetch).toHaveBeenCalledOnce();
			expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/oidc/v1/token');
		},
	);

	it.each([{}, { access_token: '' }, { access_token: 123 }])(
		'rejects invalid M2M token payloads: %j',
		async (body) => {
			const { probe, fetch } = probeWith(() => body);
			await expect(browse.listNamespaces(oauth, probe, { limit: 1 })).rejects.toThrow(
				'invalid metadata',
			);
			expect(fetch).toHaveBeenCalledOnce();
		},
	);

	it('fails when the configured schema is inaccessible even if its catalog is accessible', async () => {
		const { probe, fetch } = probeWith();
		fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ name: 'main' }) });
		fetch.mockResolvedValueOnce({
			ok: false,
			status: 403,
			json: async () => ({ message: 'test-personal-token' }),
		});
		expect(
			await databricks.testConnection!({ ...config, catalog: 'main', schema: 'private' }, probe),
		).toMatchObject({
			ok: false,
			details: expect.stringContaining('metadata access was denied'),
		});
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it.each([config, oauth])(
		'rejects a schema default without a catalog before authentication with $auth.method',
		async (config) => {
			const { probe, fetch } = probeWith();
			expect(await databricks.testConnection!({ ...config, schema: 'sales' }, probe)).toMatchObject(
				{
					ok: false,
					details: 'Configure a catalog to verify the default Databricks schema.',
				},
			);
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ config, expected: ['databricks-sql-connector>=3.4', 'databricks-sqlalchemy>=1.0'] },
		{
			config: oauth,
			expected: [
				'databricks-sql-connector>=3.4',
				'databricks-sqlalchemy>=1.0',
				'databricks-sdk>=0.18',
			],
		},
	])('resolves notebook requirements for $config.auth.method', ({ config, expected }) => {
		expect(databricks.resolveRequirements!(config)).toEqual(expected);
	});

	it.each([
		{ catalogs: [{ name: '' }] },
		{ catalogs: 'secret-response' },
		{ next_page_token: 123 },
	])('rejects malformed catalog pages: %j', async (body) => {
		const { probe } = probeWith(() => body);
		await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
			'invalid metadata',
		);
	});

	it('rejects oversized catalog pages', async () => {
		const { probe } = probeWith(() => ({ catalogs: [{ name: 'first' }, { name: 'second' }] }));
		await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow('page limit');
	});

	it.each([0, -1, 1.5, 1001])('rejects invalid metadata page size %s', async (limit) => {
		const { probe, fetch } = probeWith();
		await expect(browse.listNamespaces(config, probe, { limit })).rejects.toThrow('page limit');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('encodes schema listing parameters and opaque cursors independently', async () => {
		const { probe, fetch } = probeWith(() => ({ schemas: [] }));
		const catalog = 'main & catalog/雪';
		const cursor = '+/=&max_results=999#fragment';
		expect(
			await browse.listNamespaces(config, probe, { parent: [catalog], limit: 1, cursor }),
		).toEqual({
			items: [],
			next_cursor: null,
		});
		const url = new URL(fetch.mock.calls[0][0]);
		expect(url.searchParams.get('catalog_name')).toBe(catalog);
		expect(url.searchParams.get('page_token')).toBe(cursor);
		expect(url.searchParams.get('max_results')).toBe('1');
		expect(url.hash).toBe('');
	});

	it('rejects malformed table columns without exposing provider values', async () => {
		const { probe } = probeWith(() => ({
			columns: [{ name: 'secret-column', type_text: 'STRING', nullable: 'yes' }],
		}));
		await expect(browse.getTableSchema(config, probe, ['main', 'sales'], 'orders')).rejects.toThrow(
			'Databricks returned invalid metadata.',
		);
	});

	it('does not authenticate an already canceled request', async () => {
		const { probe, fetch } = probeWith();
		const controller = new AbortController();
		controller.abort(new Error('sensitive abort reason'));
		await expect(
			browse.listNamespaces(oauth, probe, { limit: 1, signal: controller.signal }),
		).rejects.toThrow('canceled');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('uses the remaining deadline after M2M authentication', async () => {
		vi.useFakeTimers();
		const { probe, fetch } = probeWith();
		fetch.mockImplementationOnce(async () => {
			await new Promise((resolve) => setTimeout(resolve, 25_000));
			return { ok: true, status: 200, json: async () => ({ access_token: 'minted-token' }) };
		});
		fetch.mockImplementationOnce(() => new Promise(() => {}));
		const assertion = expect(browse.listNamespaces(oauth, probe, { limit: 1 })).rejects.toThrow(
			'timed out',
		);
		await vi.advanceTimersByTimeAsync(25_000);
		expect(fetch).toHaveBeenCalledTimes(2);
		const signal = fetch.mock.calls[1][1]?.signal;
		expect(signal?.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(5_000);
		await assertion;
		expect(signal?.aborted).toBe(true);
	});
});

describe('Databricks warehouse previews', () => {
	const warehouse = { ...config, http_path: '/sql/1.0/warehouses/abc1234def567890' };
	const request = { limit: 2, allow_warehouse_cost: true };
	const url = 'https://workspace.example.test/api/2.0/sql/statements';
	const statement_id = '01ef00a1-7230-1e4a-82fc-c77aa9d739bb';
	const success = {
		statement_id,
		status: { state: 'SUCCEEDED' },
		manifest: {
			format: 'JSON_ARRAY',
			schema: {
				columns: [
					{ name: 'id', type_name: 'LONG', position: 0 },
					{ name: 'note', type_name: 'STRING', position: 1 },
				],
			},
			total_row_count: 1,
			truncated: false,
		},
		result: {
			chunk_index: 0,
			row_count: 1,
			row_offset: 0,
			data_array: [['9223372036854775807', null]],
		},
	};
	const preview = (probe: IntegrationProbe, options = request) =>
		browse.previewRows!(warehouse, probe, ['main', 'sales'], 'odd`orders', options);

	it('requires a warehouse path, valid bounded input and per-request approval before any probe', async () => {
		const { probe, fetch } = probeWith();
		expect(browse.available(warehouse)).toEqual({ ok: true, preview: true });
		for (const http_path of [
			'/sql/protocolv1/o/123/cluster',
			'/sql/1.0/warehouses/../test',
			'/sql/1.0/warehouses/',
		]) {
			const cluster = { ...warehouse, http_path };
			expect(browse.available(cluster)).toEqual({ ok: true, preview: false });
			await expect(
				browse.previewRows!(cluster, probe, ['main', 'sales'], 'orders', request),
			).rejects.toThrow(/notebook/);
		}
		await expect(preview(probe, { ...request, allow_warehouse_cost: false })).rejects.toThrow(
			/charges/,
		);
		for (const limit of [101, 0, 1.1])
			await expect(preview(probe, { ...request, limit })).rejects.toThrow(/limit/);
		await expect(
			browse.previewRows!(warehouse, probe, ['sales'], 'orders', request),
		).rejects.toThrow(/catalog/);
		expect(fetch).not.toHaveBeenCalled();
	});

	function warehouseProbe(body: (url: URL) => unknown = () => ({}), status = 200) {
		const { fetch } = probeWith(body, status);
		const metadata = vi.fn<IntegrationProbe['fetch']>(async () => ({
			ok: true,
			status: 200,
			json: async () => ({ table_type: 'MANAGED', full_name: 'main.sales.odd`orders' }),
		}));
		const probe: IntegrationProbe = {
			connect: vi.fn(),
			fetch: (url, init) =>
				url.endsWith('/tables/main.sales.odd%60orders') ? metadata(url, init) : fetch(url, init),
		};
		return { fetch, metadata, probe };
	}

	it.each(['VIEW', 'MATERIALIZED_VIEW', 'STREAMING_TABLE', 'FOREIGN', 'UNKNOWN', undefined, null])(
		'rejects %s without submitting SQL',
		async (table_type) => {
			const { probe, fetch } = probeWith(() => ({
				table_type,
				full_name: 'main.sales.odd`orders',
				columns,
			}));
			expect(
				await browse.getTableSchema(warehouse, probe, ['main', 'sales'], 'odd`orders'),
			).toMatchObject({ preview_unavailable_reason: expect.stringMatching(/notebook/) });
			await expect(preview(probe)).rejects.toThrow(/notebook/);
			expect(fetch.mock.calls.every(([path]) => path.includes('/unity-catalog/tables/'))).toBe(
				true,
			);
		},
	);

	it.each(['MANAGED', 'EXTERNAL'])(
		'offers previews for a matching %s table',
		async (table_type) => {
			const { probe } = probeWith(() => ({ table_type, full_name: 'main.sales.orders', columns }));
			expect(
				await browse.getTableSchema(warehouse, probe, ['main', 'sales'], 'orders'),
			).not.toHaveProperty('preview_unavailable_reason');
		},
	);

	it('does not execute against a mismatched table or an ambiguous namespace', async () => {
		const { probe, fetch } = probeWith(() => ({
			table_type: 'MANAGED',
			full_name: 'other.sales.orders',
			columns,
		}));
		expect(
			await browse.getTableSchema(warehouse, probe, ['main', 'sales'], 'odd`orders'),
		).toMatchObject({ preview_unavailable_reason: expect.stringMatching(/notebook/) });
		await expect(preview(probe)).rejects.toThrow(/notebook/);
		await expect(
			browse.previewRows!(warehouse, probe, ['main.sales', 'other'], 'orders', request),
		).rejects.toThrow(/catalog/);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('rejects expired or malformed credentials without retrying or echoing tokens', async () => {
		const { probe, fetch } = probeWith(() => ({ message: 'test-personal-token' }), 401);
		await expect(preview(probe)).rejects.toThrow(
			'Databricks metadata access was denied. Check the integration credentials and catalog permissions.',
		);
		expect(fetch).toHaveBeenCalledOnce();
		for (const token of ['bad\r\nsecret', 'bad token', 'bad\0secret']) {
			await expect(
				browse.previewRows!(
					{ ...warehouse, auth: { method: 'personal_access_token', token } },
					probe,
					['main', 'sales'],
					'orders',
					request,
				),
			).rejects.toThrow('Invalid Databricks token.');
		}
		expect(fetch).toHaveBeenCalledOnce();
	});

	it('does not start compute after the metadata check consumes the time budget', async () => {
		vi.useFakeTimers();
		const { probe, metadata, fetch } = warehouseProbe();
		metadata.mockImplementationOnce(async () => {
			await new Promise((resolve) => setTimeout(resolve, 25_000));
			return {
				ok: true,
				status: 200,
				json: async () => ({ table_type: 'MANAGED', full_name: 'main.sales.odd`orders' }),
			};
		});
		const pending = expect(preview(probe)).rejects.toThrow(/No warehouse query/);
		await vi.advanceTimersByTimeAsync(25_000);
		await pending;
		expect(fetch).not.toHaveBeenCalled();
	});

	it('allows exactly 100 rows and exactly 16 KiB of serialized data', async () => {
		const rows = Array.from({ length: 100 }, () => ['1', '']);
		const bytes = new TextEncoder().encode(
			JSON.stringify({ columns: ['id', 'note'], rows }),
		).length;
		rows[0][1] = 'a'.repeat(16384 - bytes);
		const { probe } = warehouseProbe(() => ({
			...success,
			manifest: { ...success.manifest, total_row_count: 100 },
			result: { row_count: 100, data_array: rows },
		}));
		const max = { ...request, limit: 100 };
		expect((await preview(probe, max)).rows).toHaveLength(100);
		rows[0][1] += 'x';
		await expect(preview(probe, max)).rejects.toThrow(/byte limit/);
	});

	it('bounds cancellation independently when a cancel endpoint stalls', async () => {
		vi.useFakeTimers();
		const { probe, fetch } = warehouseProbe();
		fetch
			.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ statement_id, status: { state: 'RUNNING' } }),
			})
			.mockImplementationOnce(() => new Promise<never>(() => {}));
		const pending = expect(preview(probe)).rejects.toThrow(/query history/);
		await vi.advanceTimersByTimeAsync(2000);
		await pending;
		expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
	});

	it('posts a quoted, bounded inline statement with server cancellation and preserves strings and nulls', async () => {
		const { probe, fetch } = warehouseProbe(() => success);
		expect(await preview(probe)).toEqual({
			columns: ['id', 'note'],
			rows: success.result.data_array,
		});
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			url,
			expect.objectContaining({
				method: 'POST',
				headers: expect.objectContaining({ Authorization: 'Bearer test-personal-token' }),
			}),
		);
		expect(JSON.parse(fetch.mock.calls[0][1]!.body!)).toEqual({
			warehouse_id: 'abc1234def567890',
			statement: 'SELECT * FROM `main`.`sales`.`odd``orders` LIMIT 2',
			format: 'JSON_ARRAY',
			disposition: 'INLINE',
			row_limit: 2,
			byte_limit: 16384,
			wait_timeout: '15s',
			on_wait_timeout: 'CANCEL',
		});
	});

	it('uses OAuth M2M and accepts an empty result', async () => {
		const { probe, fetch, metadata } = warehouseProbe((path) =>
			path.pathname === '/oidc/v1/token'
				? { access_token: 'minted' }
				: {
						...success,
						manifest: { ...success.manifest, total_row_count: 0 },
						result: { row_count: 0 },
					},
		);
		expect(
			await browse.previewRows!(
				{
					...warehouse,
					auth: { method: 'oauth_m2m', client_id: 'client', client_secret: 'secret' },
				},
				probe,
				['main', 'sales'],
				'odd`orders',
				request,
			),
		).toEqual({ columns: ['id', 'note'], rows: [] });
		expect(metadata.mock.calls[0][1]?.headers?.Authorization).toBe('Bearer minted');
		expect(fetch.mock.calls[1][1]?.headers?.Authorization).toBe('Bearer minted');
	});

	it.each([401, 403, 200])('sanitizes execution denial (%i)', async (status) => {
		const { probe, fetch } = warehouseProbe(
			() => ({
				statement_id,
				status: {
					state: 'FAILED',
					error: { error_code: 'PERMISSION_DENIED', message: 'private SQL' },
				},
			}),
			status,
		);
		await expect(preview(probe)).rejects.toThrow(
			'Databricks execution denied. Check warehouse and table permissions.',
		);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it('does not retry or explicitly start a stopped warehouse after a server timeout', async () => {
		const { probe, fetch } = warehouseProbe(() => ({
			statement_id,
			status: { state: 'CANCELED' },
		}));
		await expect(preview(probe)).rejects.toThrow(/warehouse may still be starting/);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each(['PENDING', 'RUNNING'])('cancels a still-active %s statement upstream', async (state) => {
		const { probe, fetch } = warehouseProbe(() => ({ statement_id, status: { state } }));
		await expect(preview(probe)).rejects.toThrow(/timed out/);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenLastCalledWith(
			`${url}/${statement_id}/cancel`,
			expect.objectContaining({ method: 'POST', signal: expect.any(AbortSignal) }),
		);
	});

	it('warns when cancellation fails without retrying the statement', async () => {
		const { probe, fetch } = warehouseProbe(() => ({}), 503);
		fetch.mockResolvedValueOnce({
			ok: true,
			status: 200,
			json: async () => ({ statement_id, status: { state: 'RUNNING' } }),
		});
		await expect(preview(probe)).rejects.toThrow(/query history/);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('aborts the active probe when the caller disconnects', async () => {
		const { probe, fetch } = warehouseProbe();
		const controller = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		fetch.mockImplementation((_url, init) => {
			started.resolve(init!.signal!);
			return new Promise<never>(() => {});
		});
		const pending = browse.previewRows!(warehouse, probe, ['main', 'sales'], 'odd`orders', {
			...request,
			signal: controller.signal,
		});
		const signal = await started.promise;
		controller.abort();
		await expect(pending).rejects.toThrow(/canceled/);
		expect(signal.aborted).toBe(true);
	});

	it('aborts a stalled transport with server cancellation already requested', async () => {
		vi.useFakeTimers();
		const { probe, fetch } = warehouseProbe();
		fetch.mockImplementation(() => new Promise<never>(() => {}));
		const pending = expect(preview(probe)).rejects.toThrow(/timed out/);
		await vi.advanceTimersByTimeAsync(30000);
		await pending;
		expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(JSON.parse(fetch.mock.calls[0][1]!.body!)).toMatchObject({ on_wait_timeout: 'CANCEL' });
	});

	it.each([
		{ ...success, manifest: { ...success.manifest, format: 'CSV' } },
		{ ...success, result: { ...success.result, row_offset: 3 } },
		{ ...success, result: { ...success.result, chunk_index: 2 } },
		{ ...success, result: { row_count: 0, data_array: [] } },
		{ ...success, manifest: { ...success.manifest, truncated: true } },
		{ ...success, result: { data_array: [['1', '€'.repeat(6000)]] } },
		{ ...success, result: { data_array: [['1']] } },
		{
			...success,
			manifest: { ...success.manifest, total_row_count: 3 },
			result: { data_array: Array(3).fill(['1', null]) },
		},
		{ ...success, result: { ...success.result, next_chunk_index: 1 } },
	])(
		'rejects truncated, oversized or malformed results without fetching chunks ($#)',
		async (body) => {
			const { probe, fetch } = warehouseProbe(() => body);
			await expect(preview(probe)).rejects.toThrow(/preview/);
			expect(fetch).toHaveBeenCalledOnce();
		},
	);
});
