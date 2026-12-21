import { createIntegrationId, s3 } from '@marimo-hub/core';
import { createNodeDataQueryExecutorFactory } from '@marimo-hub/duckdb-wasm-runtime/node';
import { expect, onTestFinished } from 'vitest';
import { createDuckDBHttpSessionFactory } from './duckdbHttpBroker';
import type { DuckDBHttpBrokerOptions } from './duckdbHttpBroker';

export async function createS3Query(
	config: ReturnType<typeof s3.configSchema.parse>,
	broker: DuckDBHttpBrokerOptions,
) {
	const integration = {
		id: createIntegrationId(),
		name: 'warehouse',
		kind: 's3',
		version: 1,
	} as const;
	const plan = s3.query!.plan({ config, integration });
	expect(plan.httpAccess).toMatchObject({
		kind: 's3-object-store',
		credentials: { method: config.auth.method },
	});
	const signal = new AbortController().signal;
	const executor = await createNodeDataQueryExecutorFactory({
		memoryLimitMb: 128,
		httpSessionFactory: createDuckDBHttpSessionFactory(broker),
	}).create(signal);
	onTestFinished(() => executor.terminate());
	return (sql: string, maxRows = 10) =>
		executor.execute(
			{
				sql,
				connection: { files: [], vars: {}, integration, plan },
				accessMode: 'read-only',
				limits: { maxRows, maxBytes: 1024, deadlineMs: 20_000 },
			},
			signal,
		);
}
