import { useId, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { RotateCcw } from 'lucide-react';
import { RunComparison, RunFields } from './RunFields';
import { sameJob, useAttempt } from './useAttempt';
import type { JobAccess } from './JobAccessAlert';
import { StopRun } from './StopRun';
import type { Job, JobRun, ProjectRole } from '@/types';
import type { RunHistory } from '@/api/jobRuns';
import { useJobRunFollowQuery, useJobRunArtifactQuery } from '@/api/jobRuns';
import { useUserQuery, useUsersQuery } from '@/api/hooks';
import { Button, Skeleton, UserLabel } from '@/components/ui';
import { isApiErrorCode } from '@/api/request';
import { canEditProject } from '@/lib/roles';
import { useNow } from '@/hooks/useNow';
import { hasLiveDuration, isTerminalRun, runDurationMs } from '@/lib/jobs';
import { formatAbsolute, formatElapsed, formatRelative } from '@/lib/time';
import { cn } from '@/lib/utils';
import { RunStatusChip } from './RunStatusChip';

interface RunDetailProps {
	job: Job;
	run: JobRun;
	role: ProjectRole | null;
	pending: boolean;
	access: JobAccess;
	onAgain?: () => void;
	history: RunHistory;
	onSelect: (run: JobRun) => void;
}

type RunTab = 'Overview' | 'Output' | 'Logs' | 'Compare';

function RetryLinks({
	run,
	job,
	history,
	onSelect,
}: Pick<RunDetailProps, 'run' | 'job' | 'history' | 'onSelect'>) {
	const { run: previous } = useAttempt(run, run.retry_of);
	const nextId = history.data?.find((r) => sameJob(r, run) && r.retry_of === run.run_id)?.run_id;
	const { run: next } = useAttempt(run, nextId);
	const failed = run.status === 'failed' || run.status === 'timed_out';
	const retries = job.retry?.max_retries ?? 0;
	return (
		<>
			{previous && (
				<Button size="sm" onPress={() => onSelect(previous)}>
					Previous attempt {previous.attempt}
				</Button>
			)}
			{next ? (
				<Button size="sm" onPress={() => onSelect(next)}>
					{next.status === 'queued' ? 'Retry scheduled' : 'Next attempt'} · {next.attempt}
				</Button>
			) : (
				failed && (
					<span>
						{!retries
							? 'Retries off in current settings'
							: run.attempt > retries
								? 'Retries exhausted under current settings'
								: 'No retry in loaded history'}
					</span>
				)
			)}
			{run.status === 'skipped' && run.error?.code === 'CONCURRENCY_FORBIDDEN' && (
				<span>Skipped due to overlap</span>
			)}
		</>
	);
}

function focusAttempt(node: HTMLElement | null) {
	if (!node) return;
	node.focus({ preventScroll: true });
	if (node.getBoundingClientRect().top < 0) node.scrollIntoView?.({ block: 'start' });
}

export function RunDetail({
	job,
	run,
	role,
	pending,
	access,
	onAgain,
	history,
	onSelect,
}: RunDetailProps) {
	const canEdit = canEditProject(role);
	const { data: user } = useUserQuery();
	const canInspect = canEdit || (user && user.id === run.triggered_by);
	const name = job.name || job.id;
	const terminal = isTerminalRun(run);
	const active = run.status === 'queued' || hasLiveDuration(run);
	const followable =
		canInspect && run.status === 'running' && run.live === true && run.actions?.follow === true;
	const tabs: RunTab[] = ['Overview'];
	if ((terminal && canInspect && run.actions?.inspect_output === true) || followable)
		tabs.push('Output');
	if (terminal && canEdit && run.actions?.read_logs === true) tabs.push('Logs');
	tabs.push('Compare');
	const [selectedTab, setTab] = useState<RunTab>('Overview');
	const tab = tabs.includes(selectedTab) ? selectedTab : 'Overview';
	const tabSetId = useId();
	const now = useNow(active ? 1000 : null);
	const duration = runDurationMs(run, now);
	const { data: users } = useUsersQuery([
		run.triggered_by,
		run.cancelled_by,
		run.stop_request?.requested_by,
	]);
	const moveRunTab = (event: KeyboardEvent<HTMLButtonElement>, current: RunTab) => {
		const index = tabs.indexOf(current);
		const nextIndex =
			event.key === 'ArrowRight'
				? (index + 1) % tabs.length
				: event.key === 'ArrowLeft'
					? (index - 1 + tabs.length) % tabs.length
					: event.key === 'Home'
						? 0
						: event.key === 'End'
							? tabs.length - 1
							: undefined;
		if (nextIndex === undefined) return;
		event.preventDefault();
		const next = tabs[nextIndex];
		setTab(next);
		document.getElementById(`${tabSetId}-${next}-tab`)?.focus();
	};

	return (
		<section
			ref={focusAttempt}
			tabIndex={-1}
			className="flex shrink-0 flex-col gap-3 rounded-xl border bg-card p-4 max-md:p-3 [overflow-wrap:anywhere]"
			aria-label={`Run ${run.run_id}`}
		>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
				<RunStatusChip run={run} />
				<span className="font-medium text-foreground">Attempt {run.attempt}</span>
				<code className="text-[11px] max-md:order-last max-md:basis-full">{run.run_id}</code>
				<div className="ml-auto flex flex-wrap items-center gap-1">
					{active && run.actions?.stop === true && (canEdit || !run.actions.manage) && (
						<StopRun run={run} access={access} />
					)}
					{onAgain && (
						<Button size="sm" isDisabled={pending} onPress={onAgain}>
							<RotateCcw className="size-3.5" />
							Run again
						</Button>
					)}
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
				<span>
					{run.trigger === 'schedule' ? (
						<>Scheduled for {formatAbsolute(run.scheduled_for)}</>
					) : run.trigger === 'manual' ? (
						<>
							Run manually
							{run.triggered_by && (
								<>
									{' by '}
									<UserLabel
										user={users?.[run.triggered_by]}
										fallbackId={run.triggered_by}
										className="max-w-[10rem]"
									/>
								</>
							)}
						</>
					) : (
						<>Run trigger not recognized</>
					)}
				</span>

				<span>Queued {formatRelative(run.queued_at)}</span>
				{run.started_at && <span>Started {formatAbsolute(run.started_at)}</span>}
				{duration !== null && <span>Duration {formatElapsed(duration)}</span>}
				{run.exit_code !== undefined && <span>Exit {run.exit_code}</span>}
				{run.status === 'cancelled' && run.cancelled_by && (
					<span>
						Cancelled by{' '}
						<UserLabel user={users?.[run.cancelled_by]} fallbackId={run.cancelled_by} />
					</span>
				)}
				<RetryLinks job={job} run={run} history={history} onSelect={onSelect} />
			</div>
			{run.stop_request && (
				<output className="rounded-md bg-muted p-3 text-xs">
					Stop requested by{' '}
					<UserLabel
						user={users?.[run.stop_request.requested_by]}
						fallbackId={run.stop_request.requested_by}
					/>{' '}
					at {formatAbsolute(run.stop_request.requested_at)} · Stop deadline{' '}
					{formatAbsolute(run.stop_request.deadline_at)}
					{run.stop_request.acknowledged_at && (
						<> · Acknowledged {formatAbsolute(run.stop_request.acknowledged_at)}</>
					)}
				</output>
			)}
			{canInspect && run.diagnostic_summary && (
				<p className="whitespace-pre-wrap wrap-anywhere text-sm">
					<span className="block font-medium">Message from the job</span>
					{run.diagnostic_summary}
				</p>
			)}
			{run.error && (
				<p className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
					<span className="font-medium">{run.error.code}</span> — {run.error.message}
				</p>
			)}

			<div role="tablist" aria-label="Run details" className="flex gap-1 border-b">
				{tabs.map((key) => (
					<button
						key={key}
						type="button"
						role="tab"
						id={`${tabSetId}-${key}-tab`}
						aria-controls={`${tabSetId}-panel`}
						aria-selected={tab === key}
						tabIndex={tab === key ? 0 : -1}
						onClick={() => setTab(key)}
						onKeyDown={(event) => moveRunTab(event, key)}
						className={cn(
							'-mb-px border-b-2 px-3 py-2 max-md:px-1.5 max-md:min-h-11 text-xs font-medium transition-colors',
							tab === key
								? 'border-primary text-foreground'
								: 'border-transparent text-muted-foreground hover:text-foreground',
						)}
					>
						{key}
					</button>
				))}
			</div>
			<div
				role="tabpanel"
				id={`${tabSetId}-panel`}
				aria-labelledby={`${tabSetId}-${tab}-tab`}
				className="flex min-h-0 flex-1 flex-col"
			>
				{tab === 'Overview' ? (
					<>
						{run.status === 'unknown' && (
							<p className="text-xs">
								This run has a status this version of marimohub does not recognize.
							</p>
						)}
						{active && (
							<p className="mb-3 text-xs text-muted-foreground">
								{run.status === 'queued'
									? run.eligible_at && Date.parse(run.eligible_at) > now
										? 'Waiting for retry backoff to end.'
										: 'Waiting for the scheduler to pick this run up.'
									: run.status === 'provisioning'
										? 'Preparing the sandbox.'
										: 'The notebook is running in its own sandbox.'}
							</p>
						)}
						<RunFields run={run} role={role} />
					</>
				) : tab === 'Compare' ? (
					<RunComparison run={run} history={history} role={role} />
				) : tab === 'Output' && !terminal ? (
					<LiveOutput run={run} name={name} />
				) : (
					<StoredArtifact
						key={tab}
						run={run}
						name={name}
						artifact={tab === 'Output' ? 'html' : 'logs'}
					/>
				)}
			</div>
		</section>
	);
}

function LiveOutput({ run, name }: { run: JobRun; name: string }) {
	const follow = useJobRunFollowQuery(run);
	if (isApiErrorCode(follow.error, 'FORBIDDEN') || isApiErrorCode(follow.error, 'NOT_FOUND'))
		return <p className="text-xs text-muted-foreground">Live output is unavailable.</p>;
	if (!follow.isFetchedAfterMount || !follow.data || follow.isError)
		return (
			<p className="text-xs text-muted-foreground">
				A live view appears when the notebook server answers.
			</p>
		);
	return (
		<RunFrame key={follow.data.expires_at} html={follow.data.html} title={`${name} live run`} />
	);
}

/** Notebook-authored HTML, kept off the app origin by a sandbox without `allow-same-origin`. */
function RunFrame({ html, title }: { html: string; title: string }) {
	return (
		<div className="min-h-[24rem] flex-1 overflow-hidden rounded-md border">
			<iframe
				className="size-full min-h-[24rem] border-0"
				srcDoc={html}
				sandbox="allow-scripts"
				title={title}
			/>
		</div>
	);
}

function StoredArtifact({
	run,
	name,
	artifact,
}: {
	run: JobRun;
	name: string;
	artifact: 'html' | 'logs';
}) {
	const query = useJobRunArtifactQuery(run, artifact);
	if (query.isPending) return <Skeleton className="h-40 w-full" />;
	if (query.isError)
		return (
			<div className="flex items-center gap-2 text-xs text-destructive">
				<span>Failed to load run {artifact === 'html' ? 'output' : 'logs'}.</span>
				<Button size="sm" onPress={() => void query.refetch()}>
					Retry
				</Button>
			</div>
		);
	if (artifact === 'html')
		return query.data ? (
			<RunFrame html={query.data} title={`${name} output`} />
		) : (
			<p className="text-xs text-muted-foreground">This run produced no output.</p>
		);
	return query.data?.trim() ? (
		<pre className="max-h-[32rem] overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
			{query.data}
		</pre>
	) : (
		<p className="rounded-md border bg-muted/20 px-3 py-6 text-center text-xs text-muted-foreground italic">
			No logs were captured for this run.
		</p>
	);
}
