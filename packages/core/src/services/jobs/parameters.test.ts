import { describe, expect, it } from 'vitest';
import {
	JobParametersSchema,
	JobParameterSchema,
	normalizeJobParameters,
	MAX_JOB_PARAMETERS,
} from './parameters';
import type { JobParameterDefinition } from './parameters';

const schema: JobParameterDefinition = {
	fields: {
		count: { type: 'number', min: 0, max: 10, required: true },
		publish: { type: 'boolean' },
		region: { type: 'choice', choices: ['West', 'East'] },
		note: { type: 'string' },
	},
};

describe('job parameters', () => {
	it('keeps empty strings, false and zero distinct from absent fields', () => {
		const parameters = { count: '-0.0', publish: 'false', note: '', constructor: 'extra' };
		expect(normalizeJobParameters(schema, parameters)).toEqual({ ...parameters, count: '0' });
		expect(normalizeJobParameters(undefined, parameters)).toEqual(parameters);
		expect(normalizeJobParameters(schema, { count: '1e1' })).toEqual({ count: '10' });
		expect(
			normalizeJobParameters({ fields: { constructor: { type: 'string' as const } } }, undefined),
		).toBeUndefined();
	});

	it('accepts representable small decimals and real zero with an exponent', () => {
		for (const [value, expected] of [
			['5e-324', '5e-324'],
			['-0.00e999', '0'],
			['+.5e+1', '5'],
		]) {
			expect(normalizeJobParameters(schema, { count: value })).toEqual({ count: expected });
		}
	});
	it('validates keys before record parsing can discard them', () => {
		const fields = { ['__proto__']: { type: 'string' } };
		expect(JobParameterSchema.safeParse({ fields }).success).toBe(false);
		expect(JobParametersSchema.safeParse({ ['__proto__']: 'ignored' }).success).toBe(false);
	});
	it('accepts the exact field limit and keeps flag-safe object method names', () => {
		const fields = Object.fromEntries(
			Array.from({ length: MAX_JOB_PARAMETERS }, (_, i) => [
				i === 0 ? 'constructor' : `k${i}`,
				{ type: 'boolean', required: true },
			]),
		);
		const values = Object.fromEntries(Object.keys(fields).map((key) => [key, 'false']));
		const definition = JobParameterSchema.parse({ fields, unknown_keys: 'reject' });
		expect(normalizeJobParameters(definition, JobParametersSchema.parse(values))).toEqual(values);
	});

	it.each<Record<string, string>>([
		{},
		{ count: '' },
		{ count: '-1' },
		{ count: '11' },
		{ count: '1e400' },
		{ count: '1e-9999' },
		{ count: '-1e-400' },
		{ count: '0x1' },
		{ count: ' ' },
		{ count: '1', region: 'west' },
		{ count: '1', publish: '0' },
		{ count: '1', publish: '' },
	])('rejects invalid values %j', (parameters) => {
		expect(() => normalizeJobParameters(schema, parameters)).toThrow();
	});
	it('only rejects extra keys on request', () => {
		expect(() =>
			normalizeJobParameters(
				{ ...schema, unknown_keys: 'reject' },
				{ count: '1', constructor: 'extra' },
			),
		).toThrow('Unknown parameter');
	});
	it.each([
		{ 'bad key': { type: 'string' } },
		{ secret: { type: 'secret' } },
		{ a: { type: 'string', default: 'x' } },
		{ a: { type: 'number', min: 1, max: 0 } },
		{ a: { type: 'choice', choices: ['x', 'x'] } },
		{ a: { type: 'choice', choices: [] } },
		{ a: { type: 'choice', choices: ['west\neast'] } },
		{ a: { type: 'choice', choices: Array.from({ length: 51 }, (_, i) => String(i)) } },
		{ a: { type: 'boolean', help: 'x'.repeat(501) } },
		Object.fromEntries(
			Array.from({ length: MAX_JOB_PARAMETERS + 1 }, (_, i) => [`k${i}`, { type: 'string' }]),
		),
	])('bounds and validates definitions %#', (fields) => {
		expect(JobParameterSchema.safeParse({ fields }).success).toBe(false);
	});
});
