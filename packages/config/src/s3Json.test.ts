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
	['events.ndjson', `${records.join('\r\n')}\r\n`],
	['sparse.json', '[{"item":{"name":"雪"}},{"item":null},{"item":{"other":1}}]'],
	['broken.json', '[{"item":{"name":"one"}}'],
	['broken.jsonl', `${records[0]}\n{"item":}`],
	['broken.ndjson', `${records[0]}\ninvalid\n${records[1]}`],
	['oversized.json', '[{}]'],
	['large.json', JSON.stringify([{ item: { name: 'x'.repeat(100_000) } }])],
]);

it('reads exact JSON keys through the packaged S3 worker and enforces query limits', async () => {
	const transport = vi.fn<IcebergHttpBrokerTransport>(async (request) => {
		const key = new URL(request.url).pathname.slice('/warehouse/events/'.length);
		if (key === 'oversized.json' && request.method === 'GET') {
			return { status: 200, headers: {}, body: new Uint8Array(request.maxResponseBytes + 1) };
		}
		if (key === 'missing.json') return { status: 404, headers: {}, body: new Uint8Array() };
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
	const query = (path: string, maxRows = 10) =>
		executor.execute(
			{
				sql: `SELECT item.name AS name FROM read_json_auto('s3://warehouse/${path}') ORDER BY name`,
				connection: { files: [], vars: {}, integration, plan },
				accessMode: 'read-only',
				limits: { maxRows, maxBytes: 1024, deadlineMs: 20_000 },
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
		await expect(query('events/sparse.json')).resolves.toMatchObject({
			rows: [['雪'], [null], [null]],
			truncated: false,
		});
		for (const key of ['broken.json', 'broken.jsonl', 'broken.ndjson']) {
			transport.mockClear();
			await expect(query(`events/${key}`)).rejects.toThrow('Malformed JSON');
			expect(transport).toHaveBeenCalled();
		}
		await expect(query('events/missing.json')).rejects.toThrow('404');
		transport.mockClear();
		await expect(query('events/oversized.json')).rejects.toThrow();
		expect(transport.mock.calls.some(([request]) => request.method === 'GET')).toBe(true);
		transport.mockClear();
		for (const path of [
			'events-other/events.json',
			'events/*.jsonl',
			'events/../private/data.ndjson',
		]) {
			await expect(query(path)).rejects.toThrow();
			expect(transport).not.toHaveBeenCalled();
		}
		await expect(query('events/events.jsonl', 1)).resolves.toMatchObject({
			rows: [['one']],
			truncated: true,
		});
	} finally {
		executor.terminate();
	}
}, 30_000);
