import { useState } from 'react';
import { canInspectRun } from '@/lib/jobPermissions';
import { canReadProjectSource } from '@/lib/roles';
import { useNotebookVersionsQuery, useUserQuery } from '@/api/hooks';
import { notebookPath } from '@/api/request';
import { Skeleton } from '@/components/ui';
import { useNow } from '@/hooks/useNow';
import { hasLiveDuration, isTerminalRun, runDurationMs, RUN_STATUS_LABELS } from '@/lib/jobs';
import { formatAbsolute } from '@/lib/time';
import { cn } from '@/lib/utils';
import { sameJob, useAttempt } from './useAttempt';
import type { JobRun, ProjectRole } from '@/types';
import type { RunHistory } from '@/api/jobRuns';
import { LoadMoreRuns } from './RunTable';

function VersionLink({ run }: { run: JobRun }) {
	const versions = useNotebookVersionsQuery(run.project_id, run.notebook_id);
	const id = run.source_version_id!;
	if (versions.isPending) return id;
	if (versions.isError || !versions.data.some((v) => v.version_id === id))
		return <>{id} (unavailable)</>;
	return (
		<a
			className="underline underline-offset-2"
			target="_blank"
			rel="noopener noreferrer"
			href={`${notebookPath(run.project_id, run.notebook_id)}/versions/${encodeURIComponent(id)}`}
			title="Open saved version (JSON)"
		>
			{id}
		</a>
	);
}

const redacted = Symbol('redacted');
type Value = string | number | boolean | typeof redacted | undefined;
type Field = {
	label: string;
	value: (run: JobRun) => Value;
	format?: 'date' | 'version' | 'metadata';
};
function preciseDuration(ms: number | null) {
	if (ms === null || !Number.isFinite(ms) || ms < 0) return 'Unknown';
	const minutes = Math.floor(ms / 60000);
	const remainder = (ms % 60000) / 1000;
	return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function fields(
	run: JobRun,
	other: JobRun | undefined,
	now: number,
	role: ProjectRole | null,
	userId?: string,
) {
	const shared = (r: JobRun) => !canInspectRun(r, role, userId);
	const timeline: Field[] = [
		{ label: 'Queued', value: (r) => r.queued_at, format: 'date' },
		{ label: 'Retry eligible', value: (r) => r.eligible_at, format: 'date' },
		{ label: 'Started', value: (r) => r.started_at, format: 'date' },
		{ label: 'Finished', value: (r) => r.finished_at, format: 'date' },
		{ label: 'Deadline', value: (r) => r.deadline_at, format: 'date' },
		{
			label: 'Queue to start',
			value: (r) =>
				r.started_at
					? preciseDuration(Date.parse(r.started_at) - Date.parse(r.queued_at))
					: 'Unknown',
		},
		{
			label: 'Elapsed including provisioning',
			value: (r) => preciseDuration(runDurationMs(r, now)),
		},
		{ label: 'Timeout', value: (r) => preciseDuration(r.timeout_seconds * 1000) },
	];
	if (other)
		timeline.unshift(
			{ label: 'Status', value: (r) => RUN_STATUS_LABELS[r.status] },
			{ label: 'Attempt', value: (r) => r.attempt },
			{ label: 'Retry of', value: (r) => r.retry_of },
			{ label: 'Trigger', value: (r) => r.trigger },
		);
	const environment: Field[] = [
		{ label: 'Source version', value: (r) => r.source_version_id, format: 'version' },
		{ label: 'Profile', value: (r) => r.compute_profile ?? (shared(r) ? redacted : undefined) },
		{ label: 'Image', value: (r) => r.image ?? (shared(r) ? redacted : undefined) },
	];
	const entries = (key: 'parameters' | 'tags' | 'metadata'): Field[] => {
		const keys = new Set([...Object.keys(run[key] ?? {}), ...Object.keys(other?.[key] ?? {})]);
		const hidden = (r: JobRun) =>
			key === 'parameters' && shared(r) && !isTerminalRun(r) && !r.parameters;
		if (keys.size === 0)
			return [{ label: 'Entries', value: (r) => (hidden(r) ? redacted : undefined) }];
		return [...keys].map((label) => ({
			label,
			format: key === 'metadata' ? 'metadata' : undefined,
			value: (r) =>
				hidden(r) ? redacted : Object.hasOwn(r[key] ?? {}, label) ? r[key]?.[label] : undefined,
		}));
	};
	const parameters = entries('parameters');
	const ordered = other
		? { Parameters: parameters, Environment: environment, Timeline: timeline }
		: {
				Timeline: timeline.filter((field) => field.value(run) !== undefined),
				Environment: environment,
				Parameters: parameters,
			};
	return { ...ordered, Tags: entries('tags'), Metadata: entries('metadata') };
}

function FieldValue({
	field,
	run,
	value,
	role,
}: {
	field: Field;
	run: JobRun;
	value: Value;
	role: ProjectRole | null;
}) {
	if (value === redacted || value === undefined)
		return (
			<span className="italic text-muted-foreground">
				{value === redacted ? 'Redacted' : 'Missing'}
			</span>
		);
	if (field.format === 'version' && canReadProjectSource(role)) return <VersionLink run={run} />;
	if (field.format === 'date') return formatAbsolute(String(value));
	if (field.format === 'metadata') return JSON.stringify(value);
	return value === '' ? '""' : String(value);
}

interface Props {
	run: JobRun;
	role: ProjectRole | null;
}
export function RunFields({ run, other, role }: Props & { other?: JobRun }) {
	const { data: user } = useUserQuery();
	const ticking = hasLiveDuration(run) || (other && hasLiveDuration(other));
	const now = useNow(ticking ? 1000 : null);
	const groups = fields(run, other, now, role, user?.id);
	return (
		<div className="space-y-4 text-xs [overflow-wrap:anywhere]">
			{Object.entries(groups).map(([title, rows]) => (
				<section key={title}>
					<h4 className="mb-1.5 font-semibold">{title}</h4>
					{other ? (
						<table className="w-full table-fixed text-left">
							<thead className="bg-muted/60 text-muted-foreground">
								<tr>
									{['Field', 'Selected run', 'Comparison'].map((name) => (
										<th key={name} className="p-2 font-medium">
											{name}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{rows.map((field) => {
									const left = field.value(run),
										right = field.value(other);
									const changed = left !== right && left !== redacted && right !== redacted;
									return (
										<tr
											key={field.label}
											className={cn('border-b align-top', changed && 'bg-primary/5')}
										>
											<th className="p-2 font-normal text-muted-foreground">
												{field.label}{' '}
												{changed && (
													<span className="block text-[11px] font-medium text-primary">
														Changed
													</span>
												)}
											</th>
											{[run, other].map((item, i) => (
												<td key={item.run_id} className="whitespace-pre-wrap p-2 tabular-nums">
													<FieldValue
														field={field}
														run={item}
														value={i === 0 ? left : right}
														role={role}
													/>
												</td>
											))}
										</tr>
									);
								})}
							</tbody>
						</table>
					) : (
						<dl className="grid gap-x-4 gap-y-2 rounded-lg border bg-muted/20 p-3 grid-cols-2 xl:grid-cols-4">
							{rows.map((field) => (
								<div key={field.label}>
									<dt className="text-muted-foreground">{field.label}</dt>
									<dd className="mt-0.5 whitespace-pre-wrap tabular-nums">
										<FieldValue field={field} run={run} value={field.value(run)} role={role} />
									</dd>
								</div>
							))}
						</dl>
					)}
					{title === 'Environment' && (
						<p className="mt-1.5 text-muted-foreground">
							A saved version may omit local workspace files. Running again can produce different
							results.
						</p>
					)}
				</section>
			))}
		</div>
	);
}

export function RunComparison({ run, history, role }: Props & { history: RunHistory }) {
	const candidates = history.data?.filter((r) => sameJob(r, run) && r.run_id !== run.run_id) ?? [];
	const suggested = candidates.find(
		(r) => r.status === 'succeeded' && Date.parse(r.queued_at) <= Date.parse(run.queued_at),
	);
	const [chosen, setChosen] = useState<string>();
	const id = chosen ?? suggested?.run_id ?? '';
	const candidate = candidates.find((r) => r.run_id === id);
	const { run: other, loading } = useAttempt(run, candidate?.run_id);
	return (
		<div className="space-y-3 text-xs">
			<div className="flex flex-wrap items-end gap-2">
				<label className="min-w-0 flex-1 basis-56 font-medium">
					Compare with
					<select
						className="mt-1 block w-full truncate rounded-md border bg-background p-2"
						value={id}
						onChange={(e) => setChosen(e.target.value)}
					>
						<option value="">Choose another attempt</option>
						{candidates.map((r) => (
							<option key={r.run_id} value={r.run_id}>
								{r === suggested ? 'Recent success' : RUN_STATUS_LABELS[r.status]} ·{' '}
								{formatAbsolute(r.queued_at)} · Attempt {r.attempt} · {r.run_id}
							</option>
						))}
					</select>
				</label>
				<LoadMoreRuns history={history} label="Load older attempts" />
			</div>
			{history.isError && <p role="alert">Could not load more attempts.</p>}
			{!id ? (
				<p className="text-muted-foreground">
					{candidates.length > 0
						? 'No comparison selected.'
						: 'No other attempts in loaded history.'}
				</p>
			) : loading ? (
				<Skeleton className="h-16" />
			) : other ? (
				<RunFields run={run} other={other} role={role} />
			) : (
				<p role="alert">Comparison unavailable.</p>
			)}
		</div>
	);
}
