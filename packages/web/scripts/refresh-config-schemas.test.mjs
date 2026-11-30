import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { compactSchema, refreshSchemas } from './refresh-config-schemas.mjs';

it('removes annotations without changing property names or literal data', () => {
	const schema = {
		description: 'unused',
		properties: {
			description: { type: 'string', description: 'unused' },
			examples: { const: { description: 'literal', default: 3 } },
		},
		$defs: { value: { type: 'number', default: 1 } },
		allOf: [{ properties: { title: { enum: [{ title: 'literal' }] } } }],
		additionalProperties: false,
	};
	const before = structuredClone(schema);
	expect(compactSchema(schema)).toEqual({
		properties: {
			description: { type: 'string' },
			examples: { const: { description: 'literal', default: 3 } },
		},
		$defs: { value: { type: 'number' } },
		allOf: [{ properties: { title: { enum: [{ title: 'literal' }] } } }],
		additionalProperties: false,
	});
	expect(schema).toEqual(before);
	expect(compactSchema(compactSchema(schema))).toEqual(compactSchema(schema));
});

it('preserves dependency names, tuple items, and conditional validation', () => {
	expect(
		compactSchema({
			dependencies: {
				title: ['description'],
				config: { description: 'unused', required: ['model'] },
			},
			items: [{ title: 'unused', type: 'string' }],
			if: { description: 'unused', required: ['x'] },
			else: false,
		}),
	).toEqual({
		dependencies: { title: ['description'], config: { required: ['model'] } },
		items: [{ type: 'string' }],
		if: { required: ['x'] },
		else: false,
	});
});

it('replaces model catalog references without changing other references or literal data', () => {
	const reference = 'https://models.dev/model-schema.json#/$defs/Model';
	const schema = {
		properties: {
			model: { $ref: reference, pattern: '^provider/', deprecated: true },
			other: { $ref: '#/$defs/Other' },
			literal: { const: { $ref: reference } },
		},
	};
	const before = structuredClone(schema);
	expect(compactSchema(schema)).toEqual({
		properties: {
			model: { type: 'string', pattern: '^provider/', deprecated: true },
			other: { $ref: '#/$defs/Other' },
			literal: { const: { $ref: reference } },
		},
	});
	expect(schema).toEqual(before);
});

it.each(['http', 'json', 'id', 'reference', 'success'])(
	'handles %s during refresh',
	async (scenario) => {
		const path = await mkdtemp(join(tmpdir(), 'config-schemas-'));
		const directory = pathToFileURL(`${path}/`);
		await writeFile(join(path, 'opencode.json'), 'original');
		try {
			const fetchSchema = async (url) => {
				expect(url).not.toContain('models.dev');
				if (url.includes('schemastore') && scenario === 'http')
					return new Response('Unavailable', { status: 503 });
				if (url.includes('schemastore') && scenario === 'json') return new Response('not JSON');
				const schema = {
					$id: scenario === 'id' ? 'https://wrong.example/schema' : url,
					type: 'object',
					description: 'unused',
					...(scenario === 'reference' ? { $ref: 'https://missing.example/schema' } : {}),
				};
				return Response.json(schema);
			};
			if (scenario === 'success') {
				await refreshSchemas({ fetchSchema, directory });
				expect(await readdir(path)).toHaveLength(2);
				expect(JSON.parse(await readFile(join(path, 'opencode.json'), 'utf8'))).toEqual({
					$id: 'https://opencode.ai/config.json',
					type: 'object',
				});
			} else {
				await expect(refreshSchemas({ fetchSchema, directory })).rejects.toThrow();
				expect(await readdir(path)).toEqual(['opencode.json']);
				expect(await readFile(join(path, 'opencode.json'), 'utf8')).toBe('original');
			}
		} finally {
			await rm(path, { recursive: true, force: true });
		}
	},
);
