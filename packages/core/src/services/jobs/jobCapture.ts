import { z } from 'zod';
import { MAX_JOB_CAPTURE_BYTES, MAX_JOB_FRAME_BYTES } from './liveCapture';
import { JobCaptureFileSchema, JobCaptureUploadSchema } from '../../schema';
import type { JobRun } from '../../schema';

export type CaptureKind = CaptureSummary['kind'];

const summarySchema = z.strictObject({
	type: z.literal('summary'),
	format: JobCaptureFileSchema.shape.format,
	kind: JobCaptureUploadSchema.shape.kind,
	project_id: z.string(),
	notebook_id: z.string(),
	job_id: z.string(),
	run_id: z.string(),
	attempt: z.int().positive(),
	source_version_id: z.string().nullable(),
	host_notebook_id: z.string().min(1),
	host_run_id: z.string().min(1).nullable(),
	status: JobCaptureFileSchema.shape.status,
	reason: z
		.string()
		.regex(/^[a-zA-Z0-9_.-]{1,128}$/)
		.nullable(),
	count: z.int().nonnegative(),
	connections: z.int().nonnegative(),
});

const eventSchema = z.strictObject({
	type: z.literal('event'),
	seq: z.int().positive(),
	observed_at_ms: z.int().nonnegative(),
	connection: z.int().positive(),
	phase: z.enum(['snapshot', 'replay', 'live']),
	event: z.string().min(1),
	id: z.string().nullable(),
	data: z.string(),
});

export type CaptureSummary = z.infer<typeof summarySchema>;
export type CaptureEvent = z.infer<typeof eventSchema>;

const encoder = new TextEncoder();

function exceedsFrameLimit({ data, event, id }: CaptureEvent) {
	// Each UTF-16 code unit contributes at most three UTF-8 bytes.
	const units = data.length + event.length + (id?.length ?? 0);
	if (units * 3 <= MAX_JOB_FRAME_BYTES) return false;
	return (
		units > MAX_JOB_FRAME_BYTES ||
		encoder.encode(data).length + encoder.encode(event).length + encoder.encode(id ?? '').length >
			MAX_JOB_FRAME_BYTES
	);
}

const completedRun = z.object({
	run: z.object({ id: z.string(), state: z.object({ status: z.literal('completed') }) }),
});

export function inspectCapture(run: JobRun, kind: CaptureKind, bytes: Uint8Array) {
	if (bytes.length > MAX_JOB_CAPTURE_BYTES || bytes.at(-1) !== 10) return;
	const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	const end = text.length - 1;
	const start = text.lastIndexOf('\n', end - 1) + 1;
	const summary = summarySchema.parse(JSON.parse(text.slice(start, end)));
	if (
		summary.kind !== kind ||
		summary.project_id !== run.project_id ||
		summary.notebook_id !== run.notebook_id ||
		summary.job_id !== run.job_id ||
		summary.run_id !== run.run_id ||
		summary.attempt !== run.attempt ||
		summary.source_version_id !== (run.source_version_id ?? null)
	)
		return;

	let count = 0;
	let connection = 0;
	const completeTrace = kind === 'events' && summary.status === 'complete';
	if (completeTrace && (summary.connections !== 1 || !summary.host_run_id)) return;
	let ready = false;
	let finished = false;
	let lastEvent: string | undefined;
	for (let offset = 0; offset < start; ) {
		const newline = text.indexOf('\n', offset);
		const event = eventSchema.parse(JSON.parse(text.slice(offset, newline)));
		count++;
		if (
			event.seq !== count ||
			event.connection < connection ||
			event.connection > summary.connections ||
			exceedsFrameLimit(event)
		)
			return;
		if (completeTrace) {
			if (event.event === 'reset' || event.phase !== (ready ? 'live' : 'snapshot')) return;
			if (event.event === 'ready') {
				if (ready) return;
				ready = true;
			}
			// Other payloads can contain non-finite JSON tokens and stay opaque.
			if (ready && event.event === 'run') {
				const result = completedRun.safeParse(JSON.parse(event.data));
				if (result.data?.run.id === summary.host_run_id) finished = true;
			}
		}
		connection = event.connection;
		lastEvent = event.event;
		offset = newline + 1;
	}
	if (count !== summary.count || (completeTrace && !finished)) return;
	if (kind === 'snapshot' && summary.status === 'complete' && lastEvent !== 'ready') return;
	return { format: summary.format, status: summary.status, bytes: bytes.length };
}
