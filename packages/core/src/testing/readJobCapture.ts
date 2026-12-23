import { z } from 'zod';
import type { CaptureEvent, CaptureSummary } from '../services/jobs/jobCapture';

const outputSchema = z.object({
	output: z.object({ id: z.string(), media: z.object({ data: z.string() }).nullable() }),
});
const executionSchema = z.object({
	execution: z.object({
		id: z.string(),
		run_id: z.string().nullable(),
		cell_id: z.string(),
		state: z.object({ status: z.string(), outcome: z.object({ kind: z.string() }).nullish() }),
	}),
});
const runSchema = z.object({
	run: z.object({ id: z.string(), state: z.object({ status: z.string() }) }),
});
const removedSchema = z.object({ id: z.string() });

export function reconstruct(text: string) {
	const lines = text.trimEnd().split('\n');
	const summary: CaptureSummary = JSON.parse(lines.pop()!);
	const failedCells = new Set<string>();
	const outputs = new Map<string, string>();
	const executions = new Map<string, string>();
	let ready = false;
	let finished = false;
	let gap = summary.connections !== 1;
	for (const [index, line] of lines.entries()) {
		const frame: CaptureEvent = JSON.parse(line);
		if (
			frame.seq !== index + 1 ||
			frame.connection !== 1 ||
			frame.phase !== (ready ? 'live' : 'snapshot')
		)
			gap = true;
		try {
			switch (frame.event) {
				case 'reset':
					gap = true;
					ready = false;
					failedCells.clear();
					outputs.clear();
					executions.clear();
					finished = false;
					break;
				case 'ready':
					if (ready) gap = true;
					ready = true;
					break;
				case 'execution': {
					const { execution } = executionSchema.parse(JSON.parse(frame.data));
					if (!execution.run_id || execution.run_id !== summary.host_run_id) break;
					// The host queues the batch before starting any cell.
					if (execution.state.status === 'running' || execution.state.status === 'completed')
						executions.set(execution.id, execution.cell_id);
					if (execution.state.outcome?.kind === 'failed') failedCells.add(execution.cell_id);
					break;
				}
				case 'output': {
					const { output } = outputSchema.parse(JSON.parse(frame.data));
					const data = output.media?.data;
					outputs.set(
						output.id,
						data === undefined || data.startsWith('./@file/') ? 'unavailable' : data,
					);
					break;
				}
				case 'output.removed':
					outputs.delete(removedSchema.parse(JSON.parse(frame.data)).id);
					break;
				case 'run': {
					const { run } = runSchema.parse(JSON.parse(frame.data));
					if (ready && run.id === summary.host_run_id && run.state.status === 'completed')
						finished = true;
					break;
				}
			}
		} catch {
			gap = true;
		}
	}
	return {
		failedCells,
		outputs,
		order: [...executions.values()],
		completeHistory:
			text.endsWith('\n') &&
			summary.type === 'summary' &&
			summary.format === 'marimohub.job-events.v1' &&
			summary.kind === 'events' &&
			summary.status === 'complete' &&
			summary.count === lines.length &&
			!gap &&
			ready &&
			finished,
	};
}
