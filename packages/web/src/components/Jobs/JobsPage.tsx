import { useRef } from 'react';
import { ApiRequestError } from '@/api/client';
import { useScopedGeneration } from '@/hooks/useGeneration';
import { asRecord } from '@marimo-hub/core/validation';
import { canEditProject } from '@/lib/roles';
import { useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, CalendarClock, ChevronDown, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import {
	useCapabilitiesQuery,
	useDeleteJob,
	useJobRunsQuery,
	useJobsQuery,
	useNotebookQuery,
	useProjectQuery,
	useTriggerJobRun,
	useUpdateJob,
} from '@/api/hooks';
import {
	Tooltip,
	Protect,
	Button,
	ConfirmDialog,
	EmptyState,
	IconLink,
	Page,
	Skeleton,
} from '@/components/ui';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { useDisclosure } from '@/hooks/useDisclosure';
import { toastError } from '@/lib/errors';
import { describeSchedule, isTerminalRun } from '@/lib/jobs';
import { formatElapsed } from '@/lib/time';
import { cn } from '@/lib/utils';
import { RunInputsDialog } from './RunInputsDialog';
import type { RunInputs } from '@/api/hooks';
import type { Job, JobRun, ProjectDetail } from '@/types';
import { JobFormDialog } from './JobFormDialog';
import { isTransientJobError, useAttempt } from './useAttempt';
import { RunDetail } from './RunDetail';
import { LoadMoreRuns, RunTable } from './RunTable';

function useJobsPageModel(project: ProjectDetail, notebookId: string) {
	const projectId = project.id;
	const location = useLocation();
	const dashboard = `/projects/${encodeURIComponent(projectId)}/jobs`;
	const state = asRecord(location.state);
	const from = state?.from;
	const backToProject =
		typeof from === 'string' && from.startsWith(`${dashboard}?`) ? from : dashboard;
	const selection = useScopedGeneration(location.key);
	const [searchParams, setSearchParams] = useSearchParams();

	const notebookQuery = useNotebookQuery(projectId, notebookId);
	const notebook = notebookQuery.data;
	const locationTitle = state?.title;
	const title =
		notebook?.meta.title ??
		(typeof locationTitle === 'string' ? locationTitle : undefined) ??
		notebookId;
	const canEdit = canEditProject(project.your_role);
	const { data: capabilities, isError: capabilitiesError } = useCapabilitiesQuery();
	// A failed capability probe should not hide a working Jobs API.
	const jobsAvailable = capabilities
		? (capabilities.jobs?.available ?? false)
		: capabilitiesError
			? true
			: undefined;

	const jobs = useJobsQuery(projectId, notebookId, jobsAvailable === true);
	const requestedJobId = searchParams.get('job');
	const selectedJob =
		!jobsAvailable || (jobs.isError && !isTransientJobError(jobs.error))
			? undefined
			: requestedJobId === null
				? jobs.data?.[0]
				: jobs.data?.find((job) => job.id === requestedJobId);
	const selectedJobId = selectedJob?.id ?? null;
	const runs = useJobRunsQuery(projectId, notebookId, selectedJobId, project.your_role);
	const selectedRunId = searchParams.get('run');
	const {
		run: selectedRun,
		forReview,
		loading: loadingRun,
		retry: retryRun,
	} = useAttempt(
		{ project_id: projectId, notebook_id: notebookId, job_id: selectedJobId },
		runs.accessDenied ? null : selectedRunId,
	);
	const canManage = jobs.isSuccess && canEdit && selectedJob?.actions?.manage === true;
	const triggerAllowed =
		selectedJob?.actions?.trigger === true && (canEdit || !selectedJob.actions.manage);
	const canTrigger = jobs.isSuccess && triggerAllowed;
	const rerunAllowed = forReview?.actions?.trigger === true && isTerminalRun(forReview);
	const canRunAgain = canTrigger && !!selectedRun && rerunAllowed;
	const select = (jobId: string | null, runId?: string) => {
		const params = new URLSearchParams(searchParams);
		if (jobId) params.set('job', jobId);
		else params.delete('job');
		if (runId) params.set('run', runId);
		else params.delete('run');
		setSearchParams(params, { replace: true, state });
	};
	const selectRun = (run: JobRun) => select(selectedJobId, run.run_id);

	const createDialog = useDisclosure();
	const editDialog = useDialogTarget<Job>();
	const deleteDialog = useDialogTarget<Job>();
	const review = useDialogTarget<{ jobId: string; runId?: string }>();
	const reviewingRun = review.target?.runId;
	const retryReview =
		jobs.isError || notebookQuery.isError || (reviewingRun && retryRun)
			? () => {
					if (jobs.isError) void jobs.refetch();
					if (notebookQuery.isError) void notebookQuery.refetch();
					if (reviewingRun) retryRun?.();
				}
			: undefined;
	if (
		review.target &&
		(!triggerAllowed ||
			review.target.jobId !== selectedJob?.id ||
			(reviewingRun && (!rerunAllowed || forReview?.run_id !== reviewingRun)) ||
			(notebookQuery.isError && !isTransientJobError(notebookQuery.error)))
	)
		review.close();
	const update = useUpdateJob(projectId, notebookId);
	const remove = useDeleteJob(projectId, notebookId);
	const trigger = useTriggerJobRun(projectId, notebookId, { suppressErrorToast: true });
	const submitting = useRef(false);
	const uncertain = useRef<{ signature: string; key: string } | null>(null);
	const openReview = (run?: JobRun) => {
		if (!selectedJob) return;
		uncertain.current = null;
		void jobs.refetch();
		void notebookQuery.refetch();
		review.open({ jobId: selectedJob.id, runId: run?.run_id });
	};
	const runNow = async (inputs?: RunInputs) => {
		if (submitting.current || !canTrigger || !selectedJob || (inputs && retryReview)) return;
		const jobId = selectedJob.id;
		const generation = selection.current();
		const signature = JSON.stringify([jobId, inputs]);
		const key =
			uncertain.current?.signature === signature ? uncertain.current.key : crypto.randomUUID();
		submitting.current = true;
		try {
			const run = await trigger.mutateAsync({ jobId, inputs, key }).finally(() => {
				submitting.current = false;
			});
			uncertain.current = null;
			toast.success('Run queued');
			if (selection.isCurrent(generation)) {
				review.close();
				select(jobId, run.run_id);
			}
		} catch (err) {
			const rejected =
				err instanceof ApiRequestError &&
				err.code !== 'PARSE_ERROR' &&
				err.status !== undefined &&
				err.status >= 400 &&
				err.status < 500 &&
				err.status !== 408;
			uncertain.current = rejected ? null : { signature, key };
			if (inputs) throw err;
			toastError(err);
		}
	};
	const toggleEnabled = async (job: Job) => {
		try {
			await update.mutateAsync({ jobId: job.id, updatedAt: job.updated_at, enabled: !job.enabled });
		} catch (err) {
			toastError(err);
		}
	};
	const confirmDelete = async () => {
		const job = deleteDialog.target;
		const generation = selection.current();
		if (!job) return;
		try {
			await remove.mutateAsync({ jobId: job.id, updatedAt: job.updated_at });
			deleteDialog.close();
			if (selectedJobId === job.id && selection.isCurrent(generation)) select(null);
			toast.success('Job deleted');
		} catch (err) {
			toastError(err);
		}
	};
	return {
		backToProject,
		canManage,
		canTrigger,
		canRunAgain,
		selectRun,
		review,
		retryReview,
		previous: reviewingRun ? forReview : undefined,
		openReview,
		version: notebookQuery.isError ? undefined : notebook?.source.current_version_id,
		staleJob: requestedJobId !== null && jobs.isSuccess && !selectedJob,
		runRequested: selectedRunId !== null,
		loadingRun,
		retryRun,
		refreshing: jobs.isFetching || notebookQuery.isFetching,
		jobsAvailable,
		projectName: project.name,
		projectId,
		notebookId,
		title,
		canEdit,
		jobs,
		selectedJob,
		runs,
		selectedRun,
		select,
		createDialog,
		editDialog,
		deleteDialog,
		runNow,
		toggleEnabled,
		confirmDelete,
		triggerPending: trigger.isPending,
		removePending: remove.isPending,
	};
}

export function JobsPage() {
	const { pid, nid } = useParams<{ pid: string; nid: string }>();
	const { data: project } = useProjectQuery(pid!);
	return (
		<NotebookJobs key={`${pid}/${nid}/${project.your_role}`} project={project} notebookId={nid!} />
	);
}

function NotebookJobs({ project, notebookId }: { project: ProjectDetail; notebookId: string }) {
	const m = useJobsPageModel(project, notebookId);
	const { selectedJob, selectedRun } = m;

	return (
		<Page
			title="Jobs"
			subtitle={m.title}
			context={m.projectName}
			documentTitle={`${m.title} · Jobs`}
			width="wide"
			mobileActions="inline"
			scroll="panels"
			leading={
				<IconLink
					to={m.backToProject}
					replace
					label="Back to project jobs"
					variant="bordered"
					className="max-md:size-11"
				>
					<ArrowLeft className="size-4" />
				</IconLink>
			}
			actions={
				m.canEdit &&
				m.jobsAvailable !== false && (
					<Button variant="primary" onPress={m.createDialog.open}>
						<Plus className="size-4" />
						New job
					</Button>
				)
			}
		>
			{m.jobsAvailable === false ? (
				<EmptyState
					icon={<CalendarClock className="size-6" />}
					message="Notebook jobs are off on this deployment"
					description="An operator can turn them on with MARIMOHUB_JOBS=on."
				/>
			) : (
				<div className="flex min-h-0 flex-1 max-md:flex-col">
					<aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-r max-md:w-full max-md:max-h-56 max-md:border-r-0 max-md:border-b">
						{m.jobs.isPending ? (
							<div className="flex flex-col gap-2 p-3">
								<Skeleton className="h-10 w-full" />
								<Skeleton className="h-10 w-full" />
							</div>
						) : m.jobs.isError ? (
							<p className="p-3 text-xs text-destructive">Failed to load jobs.</p>
						) : m.jobs.data.length === 0 ? (
							<EmptyState
								icon={<CalendarClock className="size-6" />}
								message="No jobs yet"
								description={
									m.canEdit
										? 'Create a job to run this notebook on a schedule or on demand.'
										: 'Editors can schedule this notebook to run headlessly.'
								}
							/>
						) : (
							<ul className="flex flex-col p-2">
								{m.jobs.data.map((job) => (
									<li key={job.id}>
										<button
											type="button"
											data-testid="job-row"
											aria-pressed={job.id === selectedJob?.id}
											onClick={() => m.select(job.id)}
											className={cn(
												'flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-muted/60',
												'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
												job.id === selectedJob?.id && 'bg-muted',
											)}
										>
											<span className="flex w-full items-center gap-2 text-sm">
												<span className="truncate font-medium">{job.name || job.id}</span>
												{!job.enabled && (
													<span className="rounded bg-muted px-1 py-px text-[10px] font-semibold text-muted-foreground">
														Disabled
													</span>
												)}
											</span>
											<span className="w-full truncate text-xs text-muted-foreground">
												{describeSchedule(job)}
											</span>
										</button>
									</li>
								))}
							</ul>
						)}
					</aside>

					<section
						aria-label="Job details"
						className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4 max-md:px-0"
					>
						{selectedJob ? (
							<>
								<div className="flex flex-wrap items-start gap-3">
									<div className="flex min-w-0 flex-1 flex-col gap-1 max-lg:basis-full">
										<h2 className="truncate text-base font-semibold">
											{selectedJob.name || selectedJob.id}
										</h2>
										<p className="text-xs text-muted-foreground">
											{describeSchedule(selectedJob)}
											{selectedJob.timeout_seconds !== undefined &&
												` · timeout ${formatElapsed(selectedJob.timeout_seconds * 1000)}`}
											{selectedJob.retry &&
												selectedJob.retry.max_retries > 0 &&
												` · ${selectedJob.retry.max_retries} retries`}
										</p>
									</div>

									<div className="flex flex-wrap items-center gap-1.5">
										<Protect can={m.canTrigger}>
											<div className="flex">
												<Button
													variant="primary"
													className="rounded-r-none"
													size="sm"
													isDisabled={m.triggerPending}
													onPress={() => void m.runNow()}
												>
													<Play className="size-3.5" />
													Run now
												</Button>
												<Tooltip content="Run with inputs">
													<Button
														variant="primary"
														size="sm"
														className="rounded-l-none border-l-primary-foreground/40 px-2 max-md:w-11"
														aria-label="Run with inputs"
														isDisabled={m.triggerPending}
														onPress={() => m.openReview()}
													>
														<ChevronDown className="size-4" />
													</Button>
												</Tooltip>
											</div>
										</Protect>
										<Protect can={m.canManage}>
											<Button
												variant="default"
												size="sm"
												onPress={() => void m.toggleEnabled(selectedJob)}
											>
												{selectedJob.enabled ? 'Disable' : 'Enable'}
											</Button>
											<Button
												variant="default"
												size="sm"
												onPress={() => m.editDialog.open(selectedJob)}
											>
												<Pencil className="size-3.5" />
												Edit
											</Button>
											<Button
												variant="ghost"
												size="sm"
												onPress={() => m.deleteDialog.open(selectedJob)}
											>
												<Trash2 className="size-3.5" />
												Delete
											</Button>
										</Protect>
									</div>
								</div>

								{selectedRun ? (
									<RunDetail
										key={selectedRun.run_id}
										job={selectedJob}
										run={selectedRun}
										role={project.your_role}
										onAgain={m.canRunAgain ? () => m.openReview(selectedRun) : undefined}
										pending={m.triggerPending}
										history={m.runs}
										onSelect={m.selectRun}
									/>
								) : (
									m.runRequested &&
									!m.runs.accessDenied &&
									(m.loadingRun ? (
										<Skeleton className="h-32" />
									) : (
										<p role="alert" className="text-sm text-muted-foreground">
											{m.retryRun ? (
												<>
													Could not load this run.{' '}
													<Button size="sm" onPress={m.retryRun}>
														Retry loading run
													</Button>
												</>
											) : (
												'This run is unavailable or you no longer have access.'
											)}
										</p>
									))
								)}
								{m.review.isOpen && (
									<RunInputsDialog
										job={selectedJob}
										previous={m.previous}
										retryRefresh={m.retryReview}
										version={m.version}
										refreshing={m.refreshing}
										onClose={m.review.close}
										onRun={m.runNow}
										pending={m.triggerPending}
									/>
								)}
								<section aria-label="Run history" className="flex flex-col gap-2">
									<h2 className="text-xs font-medium text-muted-foreground">Runs</h2>
									{m.runs.isPending ? (
										<Skeleton className="h-16 w-full" />
									) : m.runs.data ? (
										<RunTable
											runs={m.runs.data}
											selectedRunId={selectedRun?.run_id ?? null}
											onSelect={m.selectRun}
										/>
									) : null}
									{m.runs.isError && (
										<p role="alert" className="text-xs text-destructive">
											Failed to load runs.
										</p>
									)}
									<LoadMoreRuns history={m.runs} label="Load more runs" />
								</section>
							</>
						) : m.staleJob ? (
							<p role="alert" className="text-sm text-muted-foreground">
								This job is unavailable or you no longer have access.
							</p>
						) : (
							!m.jobs.isPending && (
								<p className="text-sm text-muted-foreground">Select a job to see its runs.</p>
							)
						)}
					</section>
				</div>
			)}

			<JobFormDialog
				isOpen={m.canEdit && m.createDialog.isOpen}
				onClose={m.createDialog.close}
				projectId={m.projectId}
				notebookId={m.notebookId}
				notebookTitle={m.title}
				onSaved={(job) => m.select(job.id)}
			/>
			{m.canManage && m.editDialog.target && (
				<JobFormDialog
					isOpen
					onClose={m.editDialog.close}
					projectId={m.projectId}
					notebookId={m.notebookId}
					notebookTitle={m.title}
					job={m.editDialog.target}
				/>
			)}
			<ConfirmDialog
				isOpen={m.canManage && m.deleteDialog.isOpen}
				onClose={m.deleteDialog.close}
				title="Delete job"
				description={`Delete "${m.deleteDialog.target?.name ?? ''}" and its run history? Active runs are cancelled.`}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				isPending={m.removePending}
				onConfirm={() => void m.confirmDelete()}
			/>
		</Page>
	);
}
