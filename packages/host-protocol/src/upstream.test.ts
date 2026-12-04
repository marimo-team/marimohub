import { parseEvents, readFixture } from './testFixtures';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { mapRuntimeEvent, mapRuntimeProblem, NOTEBOOK_KINDS, RUNTIME_ROUTES } from './protocol';

function fixture(path: string) {
	return JSON.parse(readFixture(path));
}

describe('pinned upstream contract', () => {
	it('matches the upstream route and operation identifiers', () => {
		const spec = z
			.object({
				paths: z.record(
					z.string(),
					z.record(z.string(), z.looseObject({ operationId: z.string().optional() })),
				),
			})
			.parse(fixture('openapi.json'));
		for (const route of RUNTIME_ROUTES) {
			const path = `/notebooks/{notebook_id}${route.path.replace(':run', '{run_id}').replace(':input', '{input_id}')}`;
			expect(spec.paths[path][route.method.toLowerCase()].operationId).toBe(route.operation);
		}
	});

	it('maps current edit and precondition responses without changing cell versions', () => {
		const edit = z
			.looseObject({ document: z.record(z.string(), z.unknown()) })
			.parse(fixture('fixtures/edit-response.json'));
		expect(
			mapRuntimeEvent({ event: 'edit', data: { edit } }, 'hub:notebook', 'session').data.edit,
		).toEqual({ ...edit, document: { ...edit.document, notebook_id: 'hub:notebook' } });
		const problem = z
			.looseObject({
				document: z.record(z.string(), z.unknown()),
				cell: z.record(z.string(), z.unknown()),
			})
			.parse(fixture('fixtures/problems/precondition-failed.json'));
		expect(mapRuntimeProblem(problem, 'hub:notebook')).toEqual({
			...problem,
			cell: { ...problem.cell, notebook_id: 'hub:notebook' },
			document: { ...problem.document, notebook_id: 'hub:notebook' },
		});
	});

	it('accepts every stable notebook snapshot kind and preserves output payloads', () => {
		for (const { event, data } of parseEvents(readFixture('fixtures/notebook-events.sse'))) {
			if (event === 'ready') continue;
			expect(NOTEBOOK_KINDS).toContain(event);
			const mapped = mapRuntimeEvent({ event, data }, 'hub:notebook', 'session');
			if (event === 'output') expect(mapped.data).toEqual(data);
		}
	});
});
