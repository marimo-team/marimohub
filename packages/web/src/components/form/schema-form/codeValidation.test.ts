import { describe, expect, it } from 'vitest';
import { configurationError, parseConfiguration, validateCodeFields } from './codeValidation';
import { schemaWarnings } from './schemaWarnings';

describe('configuration validation', () => {
	it('accepts empty optional fields and rejects non-object JSON', () => {
		expect(configurationError('', 'json')).toBeUndefined();
		for (const value of ['[]', 'null', '42', '"text"', '{"model":}'])
			expect(configurationError(value, 'json')).toBeDefined();
		expect(configurationError('{"model":"test"}', 'json')).toBeUndefined();
	});
	it('parses TOML and rejects duplicate keys without quoting input', () => {
		expect(parseConfiguration('[server]\nport = 8080', 'toml')).toEqual({ server: { port: 8080 } });
		const error = configurationError('token = "sensitive"\ntoken = "other"', 'toml');
		expect(error).toContain('Invalid TOML');
		expect(error).not.toContain('sensitive');
	});
	it('warns about unknown vendor settings without mutating them', () => {
		for (const schema of ['opencode', 'claude-settings'] as const) {
			const value = { future_setting: true };
			expect(schemaWarnings(schema, value).join(' ')).toContain('future_setting');
			expect(value).toEqual({ future_setting: true });
			expect(configurationError(JSON.stringify(value), 'json')).toBeUndefined();
			expect(schemaWarnings(schema, {})).toEqual([]);
		}
	});
	it('checks known field types and nested unknown fields', () => {
		expect(schemaWarnings('claude-settings', { model: 42 }).length).toBeGreaterThan(0);
		expect(
			schemaWarnings('claude-settings', { permissions: { future_setting: true } }).join(' '),
		).toContain('future_setting');
	});
	it('validates nested editor fields while ignoring stored secrets', () => {
		expect(
			validateCodeFields(
				{
					type: 'object',
					properties: {
						config: { type: 'string' },
						secret: { 'x-marimohub-secret': true },
					},
				},
				{ config: '{', secret: { $secret: { kind: 'managed', set: true } } },
				{
					config: { code_language: 'json' },
					secret: { code_language: 'json' },
				},
			),
		).toEqual({ config: expect.stringContaining('Invalid JSON') });
	});
});

describe('configuration boundaries', () => {
	it.each([' ', 'true', '{"x":1,}', "{'x':1}", '{"x":NaN}', '{"x":undefined}', '// comment\n{}'])(
		'rejects malformed or non-object JSON: %s',
		(value) => {
			expect(configurationError(value, 'json')).toBeDefined();
		},
	);
	it('never includes malformed JSON content in diagnostics', () => {
		expect(configurationError('{"token":"private-token",}', 'json')).not.toContain('private-token');
	});
	it('bounds schema warning output without dropping values', () => {
		const value = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`future_${i}`, i]));
		const before = JSON.stringify(value);
		expect(schemaWarnings('claude-settings', value)).toHaveLength(10);
		expect(JSON.stringify(value)).toBe(before);
	});
	it('follows the active union branch and wildcard array hints', () => {
		expect(
			validateCodeFields(
				{
					oneOf: [
						{ type: 'object', properties: { mode: { const: 'off' } } },
						{
							type: 'object',
							properties: {
								mode: { const: 'on' },
								files: {
									type: 'array',
									items: { type: 'object', properties: { content: { type: 'string' } } },
								},
							},
						},
					],
				},
				{ mode: 'on', files: [{ content: '{}' }, { content: '{' }] },
				{
					'files.*.content': { code_language: 'json' },
				},
			),
		).toEqual({ 'files[1].content': expect.stringContaining('Invalid JSON') });
	});
	it('ignores absent optional objects', () => {
		expect(
			validateCodeFields(
				{
					type: 'object',
					properties: { settings: { type: 'object', properties: { content: { type: 'string' } } } },
				},
				{},
				{ 'settings.content': { code_language: 'json' } },
			),
		).toEqual({});
	});
});
