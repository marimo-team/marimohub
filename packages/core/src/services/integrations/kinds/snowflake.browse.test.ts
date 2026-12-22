import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationProbe } from '../../../ports/integrations';
import { browseContract } from '../../../testing/browseContract';
import { snowflake } from './snowflake';

const token = 'private+token/==';
const config = snowflake.configSchema.parse({
	account: 'org-demo.privatelink',
	user: 'reader',
	role: 'report_reader',
	warehouse: 'NOT_FOR_BROWSING',
	auth: { method: 'oauth', token },
});
const browse = snowflake.browse!;
const database = 'Sales.db';
const schema = 'North "East"';
const table = 'Orders/2025 %?#';
const namespace = [database, schema];
const columns = [
	{ name: 'order.Id', datatype: 'NUMBER(38,0)', nullable: false, comment: null },
	{ name: 'Sales "Rep"', datatype: 'VARCHAR(100)', nullable: true, comment: 'Account owner' },
];

function fixture(
	body: (url: URL) => unknown,
	status = 200,
	type = 'application/json; charset=utf-8',
) {
	const fetch = vi.fn<IntegrationProbe['fetch']>(async (url) => ({
		status,
		ok: status < 300,
		headers: { 'content-type': type },
		json: async () => body(new URL(url)),
	}));
	return { fetch, connect: vi.fn() };
}

function catalog(url: URL) {
	const path = decodeURIComponent(url.pathname);
	const schemas = '/api/v2/databases/"Sales.db"/schemas';
	const tables = `${schemas}/"North ""East"""/tables`;
	if (path === `${tables}/"Orders/2025 %?#"`)
		return { name: table, database_name: database, schema_name: schema, columns };
	const rows: Record<string, string[]> = {
		'/api/v2/databases': ['DEMO', database, 'ZOO'],
		[schemas]: ['INFORMATION_SCHEMA', schema, 'PUBLIC'],
		[tables]: ['ORDERS', table, 'Sales'],
	};
	const from = url.searchParams.get('fromName');
	const start = from === null ? 0 : rows[path].indexOf(from) + 1;
	return rows[path]
		.slice(start, start + Number(url.searchParams.get('showLimit')))
		.map((name) => ({ name, kind: 'STANDARD', created_on: '2025-12-12T12:00:00Z' }));
}

browseContract('Snowflake REST fixtures', () => ({
	config,
	browse,
	probe: fixture(catalog),
	pageLimit: 1,
	setup: async () => ({
		hierarchy: 'two-level',
		root: database,
		children: [schema, 'INFORMATION_SCHEMA', 'PUBLIC'],
		grandchild: '',
		table,
		expectedColumns: [
			{ name: 'order.Id', type: 'NUMBER(38,0)', nullable: false },
			{ name: 'Sales "Rep"', type: 'VARCHAR(100)', nullable: true, comment: 'Account owner' },
		],
	}),
}));

afterEach(() => vi.useRealTimers());

describe('Snowflake metadata', () => {
	it('uses the OAuth role for every level and passes raw case-sensitive names to fromName', async () => {
		const probe = fixture(catalog);
		await browse.listNamespaces(config, probe, { limit: 2 });
		await browse.listNamespaces(config, probe, { parent: [database], limit: 2 });
		const page = await browse.listTables(config, probe, namespace, { limit: 2 });
		expect(page.items).toEqual(['ORDERS', table]);
		expect(
			await browse.listTables(config, probe, namespace, {
				limit: 2,
				cursor: page.next_cursor!,
			}),
		).toEqual({ items: ['Sales'], next_cursor: null });
		expect(new URL(probe.fetch.mock.calls[3][0]).searchParams.get('fromName')).toBe(table);
		await browse.getTableSchema(config, probe, namespace, table);
		for (const [url, init] of probe.fetch.mock.calls) {
			expect(new URL(url).origin).toBe('https://org-demo.privatelink.snowflakecomputing.com');
			expect(init?.method).toBe('GET');
			expect(init?.body).toBeUndefined();
			expect(init?.headers).toEqual({
				Accept: 'application/json',
				Authorization: `Bearer ${token}`,
				'X-Snowflake-Authorization-Token-Type': 'OAUTH',
				'X-Snowflake-Role': 'REPORT_READER',
			});
		}
		expect(probe.fetch.mock.calls[4][0]).toContain('/%22Orders%2F2025%20%25%3F%23%22');
	});

	it('checks a quoted default database and role without folding case', async () => {
		const probe = fixture(() => [{ name: 'My "DB"' }]);
		const quoted = { ...config, role: '"Report User"', database: '"My ""DB"""' };
		expect(await snowflake.testConnection!(quoted, probe)).toMatchObject({ ok: true });
		expect(new URL(probe.fetch.mock.calls[2][0]).searchParams.get('startsWith')).toBe('My "DB"');
		await browse.listNamespaces(quoted, probe, { limit: 1 });
		expect(probe.fetch.mock.calls.map(([, init]) => init?.headers?.['X-Snowflake-Role'])).toEqual([
			undefined,
			quoted.role,
			quoted.role,
			quoted.role,
		]);
	});

	it('keeps an empty catalog empty and stops at schema depth', async () => {
		const probe = fixture(() => []);
		const empty = { items: [], next_cursor: null };
		expect(
			await browse.listNamespaces({ ...config, role: undefined }, probe, { limit: 1 }),
		).toEqual(empty);
		expect(probe.fetch.mock.calls[0][1]?.headers).not.toHaveProperty('X-Snowflake-Role');
		expect(await browse.listTables(config, probe, [database], { limit: 1 })).toEqual(empty);
		expect(await browse.listNamespaces(config, probe, { parent: namespace, limit: 1 })).toEqual(
			empty,
		);
		expect(probe.fetch).toHaveBeenCalledOnce();
		expect(browse.previewRows).toBeUndefined();
		expect(snowflake.query).toBeUndefined();
	});

	it.each([
		{ auth: { method: 'password', password: 'pw' } },
		{ auth: { method: 'key_pair', private_key: 'key' } },
		{ role: 'a\r\nb' },
		{ role: '"bad\nrole"' },
		{ account: 'host.example.com' },
	])('gates unsupported settings before egress (%#)', async (overrides) => {
		const invalid = snowflake.configSchema.parse({ ...config, ...overrides });
		const probe = fixture(catalog);
		expect(browse.available(invalid).ok).toBe(false);
		await expect(browse.listNamespaces(invalid, probe, { limit: 1 })).rejects.toThrow();
		expect(probe.fetch).not.toHaveBeenCalled();
	});

	it.each([
		[400, 'FORBIDDEN'],
		[401, 'FORBIDDEN'],
		[403, 'FORBIDDEN'],
		[422, 'FORBIDDEN'],
		[404, 'NOT_FOUND'],
		[202, 'SERVICE_UNAVAILABLE'],
		[302, 'SERVICE_UNAVAILABLE'],
		[408, 'SERVICE_UNAVAILABLE'],
		[429, 'SERVICE_UNAVAILABLE'],
		[500, 'SERVICE_UNAVAILABLE'],
		[503, 'SERVICE_UNAVAILABLE'],
	] as const)(
		'maps HTTP %i to %s without reading diagnostics or retrying',
		async (status, code) => {
			const diagnostics = vi.fn(() => ({ message: token }));
			const probe = fixture(diagnostics, status);
			await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toMatchObject({
				code,
			});
			expect(diagnostics).not.toHaveBeenCalled();
			expect(probe.fetch).toHaveBeenCalledOnce();
		},
	);

	it('fails closed on malformed responses and repeated cursors', async () => {
		for (const probe of [
			fixture(() => ({ message: 'internal' })),
			fixture(() => [], 200, 'text/html'),
			fixture(() => [{ name: 'X' }, { name: 'Y' }, { name: 'Z' }]),
		]) {
			await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
				'invalid metadata',
			);
		}
		await expect(
			browse.listNamespaces(
				config,
				fixture(() => [{ name: 'X' }]),
				{ limit: 1, cursor: 'X' },
			),
		).rejects.toThrow('non-advancing');
		await expect(
			browse.getTableSchema(
				config,
				fixture(() => ({ name: 'T', columns: [{}] })),
				['DB', 'S'],
				'T',
			),
		).rejects.toThrow('invalid metadata');
	});

	it('bounds a stalled probe and honors cancellation', async () => {
		vi.useFakeTimers();
		const probe = fixture(catalog);
		probe.fetch.mockImplementation(() => new Promise(() => {}));
		const pending = expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
			'timed out',
		);
		await vi.advanceTimersByTimeAsync(30_000);
		await pending;
		expect(probe.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
		await expect(
			browse.listNamespaces(config, probe, { limit: 1, signal: AbortSignal.abort() }),
		).rejects.toThrow('canceled');
		expect(probe.fetch).toHaveBeenCalledOnce();
	});

	it.each([
		{ cursor: 'ORDERS', names: ['BEFORE', 'NEXT'] },
		{ cursor: undefined, names: ['SECOND', 'FIRST'] },
		{ cursor: 'A', names: ['B', 'B'] },
	])('rejects out-of-order rows including the lookahead (%#)', async ({ cursor, names }) => {
		const probe = fixture(() => names.map((name) => ({ name })));
		await expect(
			browse.listTables(config, probe, ['D', 'S'], { cursor, limit: 1 }),
		).rejects.toThrow('non-advancing');
	});

	it('keeps URL-shaped identifiers and cursors on the account endpoint and stops on an empty page', async () => {
		const hostile = 'https://other.example/../db?showLimit=9000&role=admin#fragment';
		const probe = fixture(() => []);
		probe.fetch.mockResolvedValueOnce({
			ok: true,
			status: 200,
			headers: {
				'content-type': 'application/json',
				link: '<https://other.example/next>; rel="next"',
			},
			json: async () => [{ name: hostile, next: 'https://other.example/next' }, { name: 'z' }],
		});
		const first = await browse.listTables(config, probe, ['..', 'a/"b"'], { limit: 1 });
		expect(first.items).toEqual([hostile]);
		expect(
			await browse.listTables(config, probe, ['..', 'a/"b"'], {
				limit: 1,
				cursor: first.next_cursor!,
			}),
		).toEqual({ items: [], next_cursor: null });
		expect(probe.fetch).toHaveBeenCalledTimes(2);
		const url = new URL(probe.fetch.mock.calls[1][0]);
		expect(url.origin).toBe('https://org-demo.privatelink.snowflakecomputing.com');
		expect(url.pathname).toBe('/api/v2/databases/%22..%22/schemas/%22a%2F%22%22b%22%22%22/tables');
		expect([...url.searchParams]).toEqual([
			['showLimit', '2'],
			['fromName', hostile],
		]);
	});

	it.each([
		{ limit: 0 },
		{ limit: 1.2 },
		{ limit: 1001 },
		{ limit: 1, cursor: '' },
		{ limit: 1, cursor: 'a'.repeat(256) },
		{ limit: 1, cursor: '\ud800' },
	])('rejects malformed page requests locally (%#)', async (request) => {
		const probe = fixture(() => []);
		await expect(browse.listNamespaces(config, probe, request)).rejects.toThrow('Invalid');
		expect(probe.fetch).not.toHaveBeenCalled();
	});

	it('does not expose echoed OAuth credentials in successful names, cursors or column metadata', async () => {
		for (const echo of [token, encodeURIComponent(token)]) {
			const page = fixture(() => [{ name: echo }, { name: 'z' }]);
			await expect(browse.listNamespaces(config, page, { limit: 1 })).rejects.toThrow(
				'invalid metadata',
			);
			for (const field of ['comment', 'name', 'datatype']) {
				const probe = fixture(() => ({
					name: table,
					columns: [{ ...columns[0], [field]: `Bearer ${echo}` }],
				}));
				await expect(browse.getTableSchema(config, probe, namespace, table)).rejects.toThrow(
					'invalid metadata',
				);
			}
		}
	});

	it('drops unrequested provider fields and rejects a mismatched table identity', async () => {
		const probe = fixture(() => ({
			name: table,
			owner: token,
			columns: [{ ...columns[0], default: 'sensitive' }],
		}));
		expect(await browse.getTableSchema(config, probe, namespace, table)).toEqual({
			columns: [{ name: 'order.Id', type: 'NUMBER(38,0)', nullable: false }],
		});
		for (const mismatch of [
			{ name: table.toUpperCase() },
			{ database_name: 'OTHER' },
			{ schema_name: 'OTHER' },
		]) {
			const wrong = fixture(() => ({ name: table, columns, ...mismatch }));
			await expect(browse.getTableSchema(config, wrong, namespace, table)).rejects.toThrow(
				'different table',
			);
		}
	});

	it('preserves Unicode code point order and exact case across page boundaries', async () => {
		const last = '😀'.repeat(255);
		const probe = fixture(() => [{ name: 'A' }, { name: 'a' }, { name: '\uE000' }, { name: last }]);
		expect(await browse.listNamespaces(config, probe, { limit: 4 })).toEqual({
			items: [['A'], ['a'], ['\uE000'], [last]],
			next_cursor: null,
		});
		const tail = fixture(() => [{ name: last }]);
		expect(await browse.listNamespaces(config, tail, { limit: 1, cursor: '\uE000' })).toEqual({
			items: [[last]],
			next_cursor: null,
		});
	});

	it('reports malformed OAuth tokens before testing the connection', async () => {
		const probe = fixture(catalog);
		expect(
			await snowflake.testConnection!(
				{
					...config,
					auth: { method: 'oauth', token: 'private token' },
				},
				probe,
			),
		).toMatchObject({ ok: false, details: 'Invalid Snowflake OAuth token format.' });
		expect(probe.fetch).not.toHaveBeenCalled();
	});

	it('keeps transport details private and never sends an invalid bearer token', async () => {
		const probe = fixture(catalog);
		await expect(
			browse.listNamespaces(
				{ ...config, auth: { method: 'oauth', token: 'bad\r\nX-Snowflake-Role: injected' } },
				probe,
				{ limit: 1 },
			),
		).rejects.toThrow('Invalid Snowflake OAuth token');
		expect(probe.fetch).not.toHaveBeenCalled();
		probe.fetch.mockRejectedValueOnce(new Error(`${token} provider diagnostics`));
		await expect(browse.listNamespaces(config, probe, { limit: 1 })).rejects.toThrow(
			/^The catalog request failed\.$/,
		);
	});
});
