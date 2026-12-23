import { z } from 'zod';
import {
	JobParameterSchema,
	JobParametersSchema,
	normalizeJobParameters,
} from '@marimo-hub/core/job-parameters';
import type { Job } from '@/types';

export type InputSchema = NonNullable<Job['parameter_schema']>;
export type InputField = InputSchema['fields'][string];
export type InputValues = NonNullable<Job['parameters']>;

const draft = z.object({ schema: JobParameterSchema, values: JobParametersSchema });

export function parseJobInputs(schema: InputSchema, values: InputValues): InputValues {
	const parsed = draft.safeParse({ schema, values });
	if (!parsed.success) {
		const { path, message } = parsed.error.issues[0];
		throw new Error([...path.slice(1), message].join(' — '));
	}
	return normalizeJobParameters(parsed.data.schema, parsed.data.values) ?? {};
}

export function withEntry<T>(
	record: Record<string, T>,
	key: string,
	value: T | undefined,
): Record<string, T> {
	const next = { ...record };
	if (value === undefined) delete next[key];
	else next[key] = value;
	return next;
}
