import type { JobRunService } from '../services/jobs/JobRunService';
import type { Bucket } from '../ports/bucket';
import type { CaptureEvent, CaptureKind } from '../services/jobs/jobCapture';
import type { JobRun } from '../schema';

export const SOURCE_MARKER = 'PRIVATE_CELL_SOURCE_9203';

export function captureFixture(
	run: JobRun,
	kind: CaptureKind,
	overrides: Record<string, unknown> = {},
) {
	const hostRun = overrides.host_run_id === null ? null : `host-${run.attempt}`;
	const lines: string[] = [];
	let connection = 1;
	let phase = 'snapshot';
	function emit(event: string, data: unknown) {
		lines.push(
			JSON.stringify({
				type: 'event',
				seq: lines.length + 1,
				observed_at_ms: 1700000000000 + lines.length,
				connection,
				phase,
				event,
				id: null,
				data: typeof data === 'string' ? data : JSON.stringify(data),
			}),
		);
	}
	function ready() {
		emit('ready', {});
		phase = 'live';
	}
	function output(id: string, data: string, mimetype = 'text/plain') {
		emit('output', {
			output: { id, execution_id: 'second', media: { mimetype, data } },
		});
	}
	function execution(id: string, cell: string, failed = false) {
		emit('execution', {
			execution: {
				id,
				cell_id: cell,
				run_id: hostRun,
				state: {
					status: 'completed',
					outcome: { kind: failed ? 'failed' : 'succeeded' },
				},
			},
		});
	}
	emit('cell', { cell: { id: 'a', code: `value = 42 # ${SOURCE_MARKER}` } });
	emit('cell', { cell: { id: 'b', code: 'print(value)' } });
	if (kind === 'events') ready();
	execution('first', 'a');
	if (kind === 'events') {
		output('temp', 'loading');
		emit('output.removed', { id: 'temp' });
		output('one', 'old');
		emit('analysis', '{"value":NaN}');
	}
	output('one', '42');
	output('two', './@file/gone.png', 'image/png');
	execution('second', 'b', true);
	emit('run', {
		run: { id: hostRun, state: { status: 'completed', outcome: { kind: 'failed' } } },
	});
	if (kind === 'snapshot') ready();
	if (overrides.status === 'truncated') lines.splice(-2);
	if (overrides.connections === 2) {
		connection++;
		phase = 'replay';
		execution('second', 'b', true);
		ready();
		emit('reset', {});
		phase = 'snapshot';
		output('after-reset', 'only');
		ready();
	}
	lines.push(
		JSON.stringify({
			type: 'summary',
			format: 'marimohub.job-events.v1',
			kind,
			project_id: run.project_id,
			notebook_id: run.notebook_id,
			job_id: run.job_id,
			run_id: run.run_id,
			attempt: run.attempt,
			source_version_id: run.source_version_id ?? null,
			host_notebook_id: 'host-notebook',
			host_run_id: hostRun,
			status: 'complete',
			reason: null,
			count: lines.length,
			connections: connection,
			...overrides,
		}),
	);
	return `${lines.join('\n')}\n`;
}

export async function startLiveRun(runs: JobRunService, queued: JobRun) {
	await runs.transition(queued, 'provision');
	const { run } = await runs.transition(queued, 'start', () => ({
		live: { workdir: '/workspace' },
	}));
	return run;
}

export async function stageJobEvents(runs: JobRunService, queued: JobRun) {
	const run = await startLiveRun(runs, queued);
	const raw = captureFixture(run, 'events');
	const events = await runs.putCapture(run, 'events', new TextEncoder().encode(raw));
	if (!events) throw new Error('Failed to stage job events fixture');
	return { raw, events };
}

export function delayedCaptureUpload(bucket: Bucket, target: string) {
	const put = bucket.put.bind(bucket);
	const dispatched = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const committed = Promise.withResolvers<void>();
	const acknowledge = Promise.withResolvers<void>();
	const intercept: Bucket['put'] = async (key, body, options) => {
		if (key !== target) return put(key, body, options);
		dispatched.resolve();
		await release.promise;
		const result = await put(key, body, options);
		committed.resolve();
		await acknowledge.promise;
		return result;
	};
	return {
		intercept,
		dispatched: dispatched.promise,
		commit: () => {
			release.resolve();
			return committed.promise;
		},
		acknowledge: acknowledge.resolve,
	};
}

export function editTrace(run: JobRun, edit: (frames: CaptureEvent[]) => CaptureEvent[]) {
	const lines = captureFixture(run, 'events').trimEnd().split('\n');
	const summary = JSON.parse(lines.pop()!);
	const frames = edit(lines.map((line) => JSON.parse(line)));
	return [
		...frames.map((frame, i) => JSON.stringify({ ...frame, seq: i + 1 })),
		JSON.stringify({ ...summary, count: frames.length }),
		'',
	].join('\n');
}
