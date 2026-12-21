import { createIntegrationId, s3 } from '@marimo-hub/core';
import { createNodeDataQueryExecutorFactory } from '@marimo-hub/duckdb-wasm-runtime/node';
import type { IcebergHttpBrokerTransport } from '@marimo-hub/duckdb-wasm-runtime/node';
import { expect, it, vi } from 'vitest';
import { createDuckDBHttpSessionFactory } from './duckdbHttpBroker';
import { rangedObjectResponse } from './rangedObject.testUtils';

const records = ['{"item":{"name":"one"}}', '{"item":{"name":"two"}}'];
const objects = new Map([
	['events.json', `[${records.join(',')}]`],
	['events.jsonl', records.join('\n')],
	['events.ndjson', records.join('\n')],
	['oversized.json', '[{}]'],
	['broken.jsonl', `${records[0]}\n{"item":}`],
	['large.json', JSON.stringify([{ item: { name: 'x'.repeat(100_000) } }])],
]);

it('reads exact JSON keys through the packaged S3 worker and enforces query limits', async () => {
	const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
		const key = new URL(request.url).pathname.slice('/warehouse/events/'.length);
		if (key === 'oversized.json' && request.method === 'GET') {
			return { status: 200, headers: {}, body: new Uint8Array(request.maxResponseBytes + 1) };
		}
		const body = objects.get(key);
		if (!body) throw new Error('Unexpected key');
		return rangedObjectResponse(request, new TextEncoder().encode(body), '"fixture"');
	});
	const config = s3.configSchema.parse({
		endpoint_url: 'https://objects.example.test',
		path_style: true,
		auth: { method: 'anonymous' },
		broker_read_locations: [{ bucket: 'warehouse', prefix: 'events' }],
	});
	const integration = {
		id: createIntegrationId(),
		name: 'events',
		kind: 's3',
		version: 1,
	} as const;
	const plan = s3.query!.plan({ config, integration });
	const signal = new AbortController().signal;
	const executor = await createNodeDataQueryExecutorFactory({
		memoryLimitMb: 128,
		httpSessionFactory: createDuckDBHttpSessionFactory({ transport }),
	}).create(signal);
	const query = (path: string) =>
		executor.execute(
			{
				sql: `SELECT item.name AS name FROM read_json_auto('s3://warehouse/${path}') ORDER BY name`,
				connection: { files: [], vars: {}, integration, plan },
				accessMode: 'read-only',
				limits: { maxRows: 10, maxBytes: 1024, deadlineMs: 20_000 },
			},
			signal,
		);
	try {
		for (const key of ['events.json', 'events.jsonl', 'events.ndjson']) {
			transport.mockClear();
			await expect(query(`events/${key}`)).resolves.toEqual({
				columns: ['name'],
				rows: [['one'], ['two']],
				truncated: false,
			});
			expect(transport).toHaveBeenCalled();
			for (const [request] of transport.mock.calls) {
				expect(request.url).toBe(`https://objects.example.test/warehouse/events/${key}`);
			}
		}
		await expect(query('events/large.json')).resolves.toMatchObject({ rows: [], truncated: true });
		await expect(query('events/broken.jsonl')).rejects.toThrow();
		transport.mockClear();
		await expect(query('events/oversized.json')).rejects.toThrow();
		expect(transport.mock.calls.some(([request]) => request.method === 'GET')).toBe(true);
		transport.mockClear();
		await expect(query('events-other/events.json')).rejects.toThrow();
		expect(transport).not.toHaveBeenCalled();
	} finally {
		executor.terminate();
	}
}, 30_000);
