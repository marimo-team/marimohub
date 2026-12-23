import { JOB_PARAMETER_KEY_PATTERN } from '@marimo-hub/core/job-parameters';
import type { JobRun, JobRunStatus } from '@/types';

export function parseJobParameters(text: string): Record<string, string> {
	const parameters: Record<string, string> = {};
	for (const raw of text.split('\n')) {
		const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
		if (!line.trim()) continue;
		const separator = line.indexOf('=');
		const key = line.slice(0, separator);
		if (separator === -1 || !JOB_PARAMETER_KEY_PATTERN.test(key))
			throw new Error(`"${line}" is not key=value (keys: letters, digits, _ or -)`);
		if (Object.hasOwn(parameters, key)) throw new Error(`Duplicate parameter "${key}"`);
		let value = line.slice(separator + 1);
		if (value.startsWith('"')) {
			try {
				const parsed: unknown = JSON.parse(value);
				if (typeof parsed !== 'string') throw new Error('Parameter value must be a string');
				value = parsed;
			} catch {
				throw new Error(`The value for "${key}" is not a valid JSON string`);
			}
		}
		parameters[key] = value;
	}
	return parameters;
}

export function formatJobParameters(parameters: Record<string, string> | undefined): string {
	return Object.entries(parameters ?? {})
		.map(([key, value]) => {
			const needsQuotes =
				value.startsWith('"') ||
				value.trim() !== value ||
				value.includes('\n') ||
				value.includes('\r');
			return `${key}=${needsQuotes ? JSON.stringify(value) : value}`;
		})
		.join('\n');
}

export const TERMINAL_RUN_STATUSES: readonly JobRunStatus[] = [
	'succeeded',
	'failed',
	'timed_out',
	'cancelled',
	'skipped',
];

export function isTerminalRun(run: Pick<JobRun, 'status'>): boolean {
	return TERMINAL_RUN_STATUSES.includes(run.status);
}

export const RUN_STATUS_LABELS: Record<JobRunStatus, string> = {
	queued: 'Queued',
	provisioning: 'Starting',
	running: 'Running',
	succeeded: 'Succeeded',
	failed: 'Failed',
	timed_out: 'Timed out',
	cancelled: 'Cancelled',
	skipped: 'Skipped',
	unknown: 'Unknown',
};

export function runStatusClasses(status: JobRunStatus): string {
	switch (status) {
		case 'succeeded':
			return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400';
		case 'failed':
		case 'timed_out':
			return 'border-destructive/30 bg-destructive/10 text-destructive';
		case 'provisioning':
		case 'running':
			return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400';
		case 'queued':
		case 'cancelled':
		case 'skipped':
		case 'unknown':
			return 'border-border bg-muted text-muted-foreground';
	}
}

export function describeSchedule(job: { schedule?: { cron: string; timezone: string } }): string {
	if (!job.schedule) return 'Manual only';
	return `${job.schedule.cron} · ${job.schedule.timezone}`;
}

export function isActiveRun(run: Pick<JobRun, 'status'>) {
	return run.status === 'queued' || hasLiveDuration(run);
}

export function hasLiveDuration(run: { status?: JobRunStatus }) {
	return run.status === 'running' || run.status === 'provisioning';
}

export function runDurationMs(
	run: Pick<JobRun, 'started_at' | 'finished_at'> & { status?: JobRunStatus },
	now: number,
): number | null {
	if (!run.started_at || (!run.finished_at && run.status !== undefined && !hasLiveDuration(run)))
		return null;
	const end = run.finished_at ? Date.parse(run.finished_at) : now;
	const start = Date.parse(run.started_at);
	if (run.finished_at && end < start) return null;
	return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}
