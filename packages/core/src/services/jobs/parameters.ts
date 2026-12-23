import { z } from 'zod';
import { ValidationError } from '../../errors';

export const MAX_JOB_PARAMETERS = 32;
export const MAX_JOB_PARAMETER_VALUE_LENGTH = 4096;
export const JOB_PARAMETER_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const JOB_PARAMETERS_JSON_SCHEMA = {
	maxProperties: MAX_JOB_PARAMETERS,
	propertyNames: { type: 'string', pattern: JOB_PARAMETER_KEY_PATTERN.source },
} as const;

function parameterRecord<T extends z.ZodType>(value: T) {
	return z
		.preprocess(
			(input, ctx) => {
				// Zod records silently drop this key before applying the flag-name pattern.
				if (input !== null && typeof input === 'object' && Object.hasOwn(input, '__proto__')) {
					ctx.addIssue({ code: 'custom', message: 'Invalid parameter key' });
					return z.NEVER;
				}
				return input;
			},
			z.record(z.string().regex(JOB_PARAMETER_KEY_PATTERN), value),
		)
		.refine((parameters) => Object.keys(parameters).length <= MAX_JOB_PARAMETERS, {
			error: `At most ${MAX_JOB_PARAMETERS} parameters are allowed`,
		})
		.meta(JOB_PARAMETERS_JSON_SCHEMA);
}

export const JobParametersSchema = parameterRecord(z.string().max(MAX_JOB_PARAMETER_VALUE_LENGTH));

export type JobParameters = z.infer<typeof JobParametersSchema>;

const common = {
	label: z.string().min(1).max(120).optional(),
	help: z.string().min(1).max(500).optional(),
	required: z.boolean().optional(),
};
const field = z.discriminatedUnion('type', [
	z.strictObject({ ...common, type: z.literal('string') }),
	z.strictObject({ ...common, type: z.literal('boolean') }),
	z.strictObject({
		...common,
		type: z.literal('choice'),
		choices: z
			.array(
				z
					.string()
					.min(1)
					.max(128)
					.regex(/^[^\r\n]+$/, 'Use a single line for each choice'),
			)
			.min(1)
			.max(50)
			.refine((values) => new Set(values).size === values.length, 'Choices must be unique')
			.meta({ uniqueItems: true }),
	}),
	z
		.strictObject({
			...common,
			type: z.literal('number'),
			min: z.number().optional(),
			max: z.number().optional(),
		})
		.refine(
			({ min, max }) => min === undefined || max === undefined || min <= max,
			'Minimum cannot exceed maximum',
		),
]);

export const JobParameterSchema = z.strictObject({
	fields: parameterRecord(field),
	unknown_keys: z.enum(['allow', 'reject']).optional(),
});
export type JobParameterDefinition = z.infer<typeof JobParameterSchema>;

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function normalizeNumber(key: string, value: string, rule: { min?: number; max?: number }): string {
	const number = Number(value);
	if (!decimal.test(value) || !Number.isFinite(number))
		throw new ValidationError(`Parameter "${key}" must be a finite decimal number`);
	if (number === 0 && /[1-9]/.test(value.split(/[eE]/, 1)[0]))
		throw new ValidationError(`Parameter "${key}" is too small to represent as a nonzero number`);
	if (rule.min !== undefined && number < rule.min)
		throw new ValidationError(`Parameter "${key}" must be at least ${rule.min}`);
	if (rule.max !== undefined && number > rule.max)
		throw new ValidationError(`Parameter "${key}" must be at most ${rule.max}`);
	return String(number);
}

export function normalizeJobParameters(
	schema: JobParameterDefinition | undefined,
	parameters: JobParameters | undefined,
): JobParameters | undefined {
	if (!schema) return parameters;
	const result = { ...parameters };
	for (const [key, rule] of Object.entries(schema.fields)) {
		const value = Object.hasOwn(result, key) ? result[key] : undefined;
		if (rule.required && (value === undefined || value === ''))
			throw new ValidationError(`Parameter "${key}" is required`);
		if (value === undefined) continue;
		if (typeof value !== 'string') throw new ValidationError(`Parameter "${key}" must be a string`);
		switch (rule.type) {
			case 'string':
				break;
			case 'choice':
				if (!rule.choices.includes(value))
					throw new ValidationError(`Parameter "${key}" must be one of the listed choices`);
				break;
			case 'boolean':
				if (value !== 'true' && value !== 'false')
					throw new ValidationError(`Parameter "${key}" must be true or false`);
				break;
			case 'number':
				result[key] = normalizeNumber(key, value, rule);
				break;
		}
	}
	if (schema.unknown_keys === 'reject') {
		for (const key of Object.keys(result)) {
			if (!Object.hasOwn(schema.fields, key))
				throw new ValidationError(`Unknown parameter "${key}"`);
		}
	}
	return parameters === undefined ? undefined : result;
}
