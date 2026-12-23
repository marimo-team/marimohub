import { z } from 'zod';
import { displayConfig, displayMedia } from './renderedOutput';
import type { RunFollowEvent, RunFollowMode } from './runFollow';

const removed = z.object({ id: z.string().min(1) });
const output = removed.extend({
	media: displayMedia.nullable(),
});

// The marimo frontend joins outputs to cells by execution id and document order.
// Revisions must agree within a snapshot without fingerprinting private code.
const revision = { notebook_id: z.string(), version: z.number() };
const etag = '0000000000000000';
const renderedCell = z.object({
	cell: removed.extend({ ...revision, config: displayConfig }).transform((cell) => ({
		...cell,
		name: '_',
		code: '',
		code_fingerprint: 'output',
		etag,
	})),
});
const renderedDocument = z.object({
	document: z
		.object({
			...revision,
			order: z.array(z.string()),
		})
		.transform((document) => ({
			...document,
			app_config: {},
			etag,
			order_etag: etag,
			app_config_etag: etag,
			saved_etag: etag,
		})),
});
const outcome = z
	.object({ kind: z.enum(['succeeded', 'cancelled', 'failed', 'skipped']) })
	.transform(({ kind }) => {
		if (kind === 'failed')
			return {
				kind,
				error: {
					kind: 'internal',
					message: 'Cell failed',
					name: null,
					range: null,
					related: [],
					severity: 'error',
					source: null,
					traceback: null,
				},
			};
		if (kind === 'skipped') return { kind, reason: 'skipped', message: 'Cell skipped' };
		return { kind };
	});
const renderedExecution = z.object({
	execution: removed
		.extend({
			cell_id: z.string().nullable(),
			run_id: z.string(),
			runtime_id: z.string(),
			created_at: z.iso.datetime(),
			state: z
				.discriminatedUnion('status', [
					z.object({ status: z.literal('queued') }),
					z.object({ status: z.literal('running'), started_at: z.iso.datetime() }),
					z.object({
						status: z.literal('completed'),
						started_at: z.iso.datetime().nullable(),
						completed_at: z.iso.datetime().nullable(),
						outcome,
					}),
				])
				.transform((state) =>
					state.status === 'completed' ? { ...state, depends_on: {} } : state,
				),
		})
		.transform((execution) => ({ ...execution, caused_by_id: null, code_fingerprint: 'output' })),
});

const dashboardEvents = new Map<string, z.ZodType>([
	['output', z.object({ output })],
	['output.removed', removed],
]);
const renderedEvents = new Map<string, z.ZodType>([
	['output.removed', removed],
	['output', z.object({ output: output.extend({ execution_id: z.string() }) })],
	['cell', renderedCell],
	['cell.removed', removed],
	['document', renderedDocument],
	['execution', renderedExecution],
	['execution.removed', removed],
]);

// The sandbox is untrusted even when the host honors the requested event kinds.
export function renderedEventData(
	{ event, data }: RunFollowEvent,
	mode: Exclude<RunFollowMode, 'view'>,
): string | undefined {
	if (event === 'ready' || event === 'reset') return '{}';
	const schema = (mode === 'outputs' ? dashboardEvents : renderedEvents).get(event);
	if (schema) return JSON.stringify(schema.parse(JSON.parse(data)));
}
