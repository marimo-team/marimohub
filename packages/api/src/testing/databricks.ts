import type { IntegrationProbe } from '@marimo-hub/core';

export function databricksFixture(http_path = '/sql/1.0/warehouses/abc1234def567890') {
	return {
		kind: 'databricks',
		name: 'warehouse',
		config: {
			host: 'dbc-test.example.test',
			http_path,
			auth: { method: 'personal_access_token', token: 'test-token' },
		},
	};
}

export const fetchDatabricks: IntegrationProbe['fetch'] = async (url, init) => {
	const path = new URL(url).pathname;
	const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
	if (path === '/api/2.1/unity-catalog/catalogs') return json({ catalogs: [{ name: 'main' }] });
	if (path === '/api/2.1/unity-catalog/tables/main.sales.orders')
		return json({
			table_type: 'EXTERNAL',
			full_name: 'main.sales.orders',
			columns: [{ name: 'id', type_text: 'BIGINT', nullable: false }],
		});
	if (path === '/api/2.0/sql/statements' && init?.method === 'POST')
		return json({
			statement_id: 'statement-1',
			status: { state: 'SUCCEEDED' },
			manifest: { schema: { columns: [{ name: 'id' }] } },
			result: { data_array: [['42']] },
		});
	throw new Error(`Unexpected Databricks request: ${path}`);
};
