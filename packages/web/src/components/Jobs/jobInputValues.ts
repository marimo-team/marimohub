import { z } from 'zod';
import {
	JobParameterSchema,
	JobParametersSchema,
	normalizeJobParameters,
} from '@marimo-hub/core/job-parameters';
import { formatJobParameters, parseJobParameters } from '@/lib/jobs';
import type { Job } from '@/types';

export type InputSchema = NonNullable<Job['parameter_schema']>;
export type InputField = InputSchema['fields'][string];
export type InputValues = NonNullable<Job['parameters']>;

export type ParameterDraft =
	| { schema: InputSchema; parameters: InputValues }
	| { schema?: undefined; parameters: string };

export function parameterDraft(
	schema: InputSchema | undefined,
	parameters: InputValues | string = {},
): ParameterDraft {
	// Keep an in-progress text edit intact if a refresh introduces a schema.
	return schema && typeof parameters !== 'string'
		? { schema, parameters }
		: { parameters: parameterText(parameters) };
}

const draft = z.object({ schema: JobParameterSchema.optional(), values: JobParametersSchema });

export function parameterText(parameters: InputValues | string): string {
	return typeof parameters === 'string' ? parameters : formatJobParameters(parameters);
}

export function parseJobInputs(
	schema: InputSchema | undefined,
	values: InputValues | string,
): InputValues {
	const parsed = draft.safeParse({
		schema,
		values: typeof values === 'string' ? parseJobParameters(values) : values,
	});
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
