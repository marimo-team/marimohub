import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { HostEventSchema } from './events';

const vendor = new URL('../../../internal/host-protocol/vendor/', import.meta.url);

export function readFixture(path: string) {
	return readFileSync(new URL(path, vendor), 'utf8');
}

// Zod resolves local JSON Schema references under $defs.
const spec = z
	.object({
		components: z.object({ schemas: z.record(z.string(), z.record(z.string(), z.unknown())) }),
	})
	.parse(JSON.parse(readFixture('openapi.json').replaceAll('#/components/schemas/', '#/$defs/')));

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
			const data: unknown = JSON.parse(fields.data);
			return HostEventSchema.parse({
				event: fields.event,
				id: fields.id,
				data,
			});
		});
}
