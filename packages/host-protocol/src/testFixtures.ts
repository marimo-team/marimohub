import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { HostEventSchema } from './events';

const vendor = new URL('../../../internal/host-protocol/vendor/', import.meta.url);

export function readFixture(path: string) {
	return readFileSync(new URL(path, vendor), 'utf8');
}

// Zod resolves local JSON Schema references under $defs.
const spec = JSON.parse(
	readFixture('openapi.json').replaceAll('#/components/schemas/', '#/$defs/'),
) as {
	components: { schemas: Record<string, z.core.JSONSchema.JSONSchema> };
};

export function streamEventSchema(name: 'NotebookStreamEvent' | 'CatalogStreamEvent') {
	return z.fromJSONSchema({ $ref: `#/$defs/${name}`, $defs: spec.components.schemas });
}

export function parseEvents(text: string) {
	return text
		.split('\n\n')
		.filter((block) => block.startsWith('event:') || block.startsWith('id:'))
		.map((block) => {
			const fields = Object.fromEntries(
				block.split('\n').map((line) => {
					const [name, ...rest] = line.split(': ');
					return [name, rest.join(': ')];
				}),
			);
			return HostEventSchema.parse({
				event: fields.event,
				id: fields.id,
				data: JSON.parse(fields.data),
			});
		});
}
