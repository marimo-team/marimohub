import { useInfiniteQuery } from '@tanstack/react-query';
import { CalendarClock, Copy, MoreHorizontal, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useTriggerJobRun } from '@/api/jobRunMutations';
import { notebooksQueryOptions, useDeleteJob, useUpdateJob } from '@/api/hooks';
import { useInvalidate } from '@/api/mutation';
import { jobPermissions } from '@/lib/jobPermissions';
import { lostJobAccess } from '@/api/jobQueries';
import { projectJobsKey, useProjectJobs } from '@/api/projectJobs';
import type { DataTableColumn } from '@/components/ui';
import {
	ConfirmDialog,
	DataTable,
	DropdownMenu,
	EmptyState,
	IconButton,
	SearchField,
} from '@/components/ui';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import type { Job, ProjectRole } from '@/types';
import { ProjectJobForm } from './ProjectJobForm';
import { JobLinks, ProjectJobList, RefreshList, useJobSearch } from './ProjectJobList';

function scheduleLabel(cron: string) {
	const [minute, hour, day, month, weekday] = cron.trim().split(/\s+/);
	if (month !== '*') return cron;
	if (hour === '*' && day === '*' && weekday === '*') {
		if (minute === '*') return 'Every minute';
		if (/^\*\/\d+$/.test(minute) && 60 % Number(minute.slice(2)) === 0)
			return `Every ${minute.slice(2)} minutes`;
		if (minute === '0') return 'Hourly';
		if (/^\d+$/.test(minute)) return `Hourly at :${minute.padStart(2, '0')}`;
	}
	if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return cron;
	const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
	if (weekday === '*' && /^\d+$/.test(day)) return `Monthly on day ${day} at ${time}`;
	if (day !== '*') return cron;
	if (weekday === '*') return `Daily at ${time}`;
	if (/^(1-5|mon-fri)$/i.test(weekday)) return `Weekdays at ${time}`;
	const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
	const names = weekday
		.split(',')
		.map((d) => days[Number(d)] ?? days.find((name) => name.toLowerCase() === d.toLowerCase()));
	return names.every(Boolean) ? `${names.join(', ')} at ${time}` : cron;
}

function nextTime(job: Job) {
	if (!job.schedule) return 'Manual only';
	if (!job.enabled) return 'Paused';
	if (!job.next_scheduled_at) return 'Unavailable';
	try {
		return new Intl.DateTimeFormat(undefined, {
			timeZone: job.schedule.timezone,
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
			hourCycle: 'h23',
		}).format(new Date(job.next_scheduled_at));
	} catch {
		return 'Unavailable';
	}
}

function Schedule({ job }: { job: Job }) {
	return job.schedule ? (
		<div title={job.schedule.cron} className="text-xs">
			<p className="wrap-anywhere">{scheduleLabel(job.schedule.cron)}</p>
			<p className="wrap-anywhere text-muted-foreground">{job.schedule.timezone}</p>
		</div>
	) : (
		<>—</>
	);
}

const MAX_JOB_NAME_LENGTH = 120;

function duplicateDraft(job: Job): Job {
	const name = `${job.name || job.id} (copy)`;
	return name.length <= MAX_JOB_NAME_LENGTH ? { ...job, name } : job;
}

type Draft = { type: 'edit' | 'duplicate'; job: Job };
type OpenDraft = (draft: Draft) => void;

type CatalogStatus = Pick<ReturnType<typeof useProjectJobs>, 'isRefetchError' | 'isRefetching'>;

function JobActions({
	job,
	status,
	openDraft,
}: {
	job: Job;
	status: CatalogStatus;
	openDraft: OpenDraft;
}) {
	const stale = status.isRefetchError;
	const { project_id: pid, notebook_id: nid } = job;
	const deletion = useDialogTarget<Job>();
	const invalidate = useInvalidate();
	const trigger = useTriggerJobRun(pid, nid, job.id);
	const update = useUpdateJob(pid, nid);
	const remove = useDeleteJob(pid, nid);
	const pending = trigger.isPending || update.isPending || remove.isPending;
	const { manage, trigger: canTrigger } = jobPermissions(job, 'catalog');
	const refresh = () => invalidate(projectJobsKey(pid));

	const label = job.name || job.id;
	const revision = { jobId: job.id, updatedAt: job.updated_at };

	// Per-call mutation callbacks are dropped when a tab change unmounts the row.
	async function perform(request: Promise<unknown> | undefined, message: string) {
		if (!request) return;
		try {
			await request;
			toast.success(message);
		} catch {
			refresh();
		}
		deletion.close();
	}

	const target = deletion.target;
	if (target && (stale || !manage || target.updated_at !== job.updated_at)) deletion.close();
	return (
		<div className="flex items-center justify-end gap-1">
			{!stale && canTrigger && (
				<IconButton
					label={`Run ${label}`}
					tooltip={pending ? undefined : 'Run now'}
					isDisabled={pending}
					onPress={() => void perform(trigger.submit(), 'Run queued')}
					className="max-md:size-10"
				>
					<Play className="size-4" />
				</IconButton>
			)}
			{!stale && manage && (
				<DropdownMenu
					label={`Actions for ${label}`}
					icon={<MoreHorizontal className="size-4" />}
					triggerClassName="max-md:size-10"
					isDisabled={pending}
					groups={[
						[
							{ id: 'edit', label: 'Edit', icon: Pencil },
							{
								id: 'toggle',
								label: job.enabled ? 'Pause schedule' : 'Resume schedule',
								icon: job.enabled ? Pause : Play,
								can: !!job.schedule,
							},
							{ id: 'duplicate', label: 'Duplicate', icon: Copy },
						],
						[{ id: 'delete', label: 'Delete job', icon: Trash2, danger: true }],
					]}
					onAction={(type) => {
						if (type === 'toggle') {
							void perform(
								update.mutateAsync({ ...revision, enabled: !job.enabled }),
								job.enabled ? 'Schedule paused' : 'Schedule resumed',
							);
						} else if (type === 'delete') {
							deletion.open(job);
						} else if (type === 'edit' || type === 'duplicate') {
							openDraft({ type, job });
						}
					}}
				/>
			)}
			{manage && target && (
				<ConfirmDialog
					isOpen
					title="Delete job?"
					description={`Deleting “${target.name || target.id}” also deletes its run history. This cannot be undone.`}
					confirmLabel="Delete job"
					confirmDisabled={status.isRefetching}
					isPending={pending}
					onClose={deletion.close}
					onConfirm={() =>
						void perform(
							remove.mutateAsync({ jobId: target.id, updatedAt: target.updated_at }),
							'Job deleted',
						)
					}
				/>
			)}
		</div>
	);
}

function NoJobs({ pid }: { pid: string }) {
	const notebooks = useInfiniteQuery(notebooksQueryOptions(pid, {}));
	const none = notebooks.isSuccess && notebooks.data.length === 0 && !notebooks.hasNextPage;
	return (
		<EmptyState
			icon={<CalendarClock />}
			message={none ? 'No notebooks yet' : 'No jobs yet'}
			description={
				none ? 'Create a notebook before adding a job.' : 'Jobs you can access will appear here.'
			}
		/>
	);
}

export function ProjectJobCatalog({ pid, role }: { pid: string; role: ProjectRole | null }) {
	const [params, setParams] = useSearchParams();
	const { field, q, pending } = useJobSearch('Search jobs', params.get('q') ?? '', (value) => {
		setParams(value ? { tab: 'jobs', q: value } : { tab: 'jobs' }, { replace: true });
	});
	const query = useProjectJobs(pid, { q: q || undefined }, role);
	const { target: draft, open, close } = useDialogTarget<Draft>();
	// Only a complete, unfiltered catalog can establish that a missing job is gone.
	if (draft) {
		const current = query.items.find(
			(job) => job.id === draft.job.id && job.notebook_id === draft.job.notebook_id,
		);
		const unavailable = current
			? !jobPermissions(current, 'catalog').manage
			: query.isSuccess && !query.hasNextPage && !q;
		if (unavailable || lostJobAccess(query.error)) close();
	}
	return (
		<>
			<div className="mb-4 flex items-center justify-between gap-3">
				<SearchField {...field} className="w-full max-w-sm" />
				{!pending && <RefreshList query={query} />}
			</div>
			<ProjectJobList
				searchPending={pending}
				query={query}
				noun="jobs"
				empty={q ? <EmptyState message="No matching jobs" /> : <NoJobs pid={pid} />}
			>
				{query.items.length > 0 && (
					<>
						<DataTable
							label="Project jobs"
							items={query.items}
							getRowKey={(job) => `${job.notebook_id}/${job.id}`}
							columns={jobColumns(pid, query, open)}
						/>
						<p className="mt-3 text-xs text-muted-foreground">
							Times use each schedule’s time zone. Runs may start later if capacity is limited.
						</p>
					</>
				)}
			</ProjectJobList>
			{draft && (
				<ProjectJobForm
					projectId={pid}
					refreshing={query.isRefetching}
					retryRefresh={query.isRefetchError ? () => void query.refetch() : undefined}
					notebookId={draft.job.notebook_id}
					notebookTitle={draft.job.notebook_title || draft.job.notebook_id}
					job={draft.type === 'edit' ? draft.job : undefined}
					initialJob={draft.type === 'duplicate' ? duplicateDraft(draft.job) : undefined}
					onClose={close}
				/>
			)}
		</>
	);
}

function jobColumns(
	pid: string,
	status: CatalogStatus,
	openDraft: OpenDraft,
): DataTableColumn<Job>[] {
	return [
		{
			id: 'job',
			header: 'Job / notebook',
			cell: (job) => (
				<>
					<JobLinks pid={pid} item={job} />
					<div className="mt-2 text-xs md:hidden">
						{job.schedule && <Schedule job={job} />}
						<p className="mt-1 font-medium">
							{job.enabled && job.schedule && 'Next · '}
							{nextTime(job)}
						</p>
					</div>
				</>
			),
		},
		{
			id: 'schedule',
			header: 'Schedule / time zone',
			className: 'max-md:hidden w-[28%]',
			cell: (job) => <Schedule job={job} />,
		},
		{
			id: 'next',
			header: 'Next scheduled',
			className: 'max-md:hidden w-[22%] text-xs tabular-nums',
			cell: nextTime,
		},
		{
			id: 'actions',
			header: <span className="sr-only">Actions</span>,
			className: 'w-28',
			cell: (job) => <JobActions job={job} status={status} openDraft={openDraft} />,
		},
	];
}
