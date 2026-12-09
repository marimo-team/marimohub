import { z } from 'zod';
import type { operations } from '@marimo-hub/client';
import { createDocumentedApi } from '../createApi';

export type Operation = keyof operations;
type JsonEnvelope<R> = R extends { content: { 'application/json': infer E } } ? E : never;
type DataOf<E> = E extends { success: true; data: infer T }
	? T
	: E extends { success: true }
		? undefined
		: never;
export type ResponseData<K extends Operation, S extends number> = DataOf<
	JsonEnvelope<operations[K]['responses'][S & keyof operations[K]['responses']]>
>;

export type SuccessStatus<K extends Operation> = {
	[S in keyof operations[K]['responses'] & number]: [ResponseData<K, S>] extends [never]
		? never
		: S;
}[keyof operations[K]['responses'] & number];
export type DefaultOperation = {
	[K in Operation]: 200 extends SuccessStatus<K> ? K : never;
}[Operation];

function responseSchemas() {
	const schemas = new Map<string, z.ZodType>();
	for (const definition of createDocumentedApi().openAPIRegistry.definitions) {
		if (definition.type !== 'route' || !definition.route.operationId) continue;
		for (const [status, response] of Object.entries(definition.route.responses)) {
			if (!('content' in response)) continue;
			const schema = response.content?.['application/json']?.schema;
			if (schema instanceof z.ZodType)
				schemas.set(`${definition.route.operationId}/${status}`, schema);
		}
	}
	return schemas;
}

let schemas: ReturnType<typeof responseSchemas> | undefined;
export function validateResponse(operation: Operation, status: number, envelope: unknown): void {
	const key = `${operation}/${status}`;
	const schema = (schemas ??= responseSchemas()).get(key);
	if (!schema) throw new Error(`Missing JSON response schema for ${key}`);
	const result = schema.safeParse(envelope);
	if (!result.success) throw new Error(`Invalid response for ${key}: ${result.error.message}`);
}
