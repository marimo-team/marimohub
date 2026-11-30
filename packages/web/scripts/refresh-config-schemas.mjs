import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';

const sources = {
	'opencode.json': 'https://opencode.ai/config.json',
	'claude-settings.json': 'https://json.schemastore.org/claude-code-settings.json',
};
const annotations = new Set([
	'title',
	'description',
	'markdownDescription',
	'$comment',
	'examples',
	'default',
]);
const schemaMaps = new Set([
	'properties',
	'patternProperties',
	'$defs',
	'definitions',
	'dependentSchemas',
]);
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const schemaValues = new Set([
	'items',
	'additionalItems',
	'contains',
	'additionalProperties',
	'unevaluatedProperties',
	'unevaluatedItems',
	'propertyNames',
	'not',
	'if',
	'then',
	'else',
	'contentSchema',
]);

export function compactSchema(schema) {
	if (typeof schema === 'boolean') return schema;
	if (!schema || typeof schema !== 'object' || Array.isArray(schema))
		throw new Error('Expected a JSON Schema object or boolean');
	return Object.fromEntries(
		Object.entries(schema).flatMap(([key, value]) => {
			if (annotations.has(key)) return [];
			// Model catalogs go stale quickly; keep model IDs as free-form strings.
			if (key === '$ref' && value === 'https://models.dev/model-schema.json#/$defs/Model')
				return [['type', 'string']];
			let compacted = value;
			// Only descend through schema keywords: property names and enum/const data are literal.
			if (schemaMaps.has(key))
				compacted = Object.fromEntries(
					Object.entries(value).map(([name, child]) => [name, compactSchema(child)]),
				);
			else if (schemaLists.has(key) || (key === 'items' && Array.isArray(value)))
				compacted = value.map(compactSchema);
			else if (schemaValues.has(key)) compacted = compactSchema(value);
			else if (key === 'dependencies')
				compacted = Object.fromEntries(
					Object.entries(value).map(([name, child]) => [
						name,
						Array.isArray(child) ? child : compactSchema(child),
					]),
				);
			return [[key, compacted]];
		}),
	);
}

export async function refreshSchemas({
	fetchSchema = fetch,
	directory = new URL('../src/components/form/schema-form/schemas/', import.meta.url),
} = {}) {
	const schemas = Object.fromEntries(
		await Promise.all(
			Object.entries(sources).map(async ([name, url]) => {
				const response = await fetchSchema(url, { signal: AbortSignal.timeout(30_000) });
				if (!response.ok) throw new Error(`Cannot fetch ${url}: HTTP ${response.status}`);
				const schema = compactSchema(await response.json());
				if (typeof schema !== 'object' || schema.$id !== url)
					throw new Error(`Unexpected schema ID from ${url}`);
				return [name, schema];
			}),
		),
	);

	// Compile every schema before replacing snapshots; missing references must stop the refresh.
	const options = { strict: false, allErrors: true, validateFormats: false };
	new Ajv2020(options).compile(schemas['opencode.json']);
	new Ajv(options).compile(schemas['claude-settings.json']);

	for (const [name, schema] of Object.entries(schemas))
		await writeFile(new URL(name, directory), `${JSON.stringify(schema, null, '\t')}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	await refreshSchemas();
}
