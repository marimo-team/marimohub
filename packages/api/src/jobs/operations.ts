import { cachedRead } from '@marimo-hub/core/async';
import { isTerminalRunStatus, MAX_ACTIVE_CONSUMER_RUNS_PER_JOB } from '@marimo-hub/core/jobs';
import {
	BUCKET_SCAN_CONCURRENCY,
	mapWithConcurrency,
	RunIdSchema,
	BadRequestError,
	ForbiddenError,
	JobId,
	DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
	Millis,
	NotFoundError,
	ResourceExhaustedError,
	UnavailableError,
	toPublicJobDefinition,
	withAbortSignal,
} from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	JobDefinition,
	JobRun,
	NotebookId,
	ProjectId,
	RunId,
} from '@marimo-hub/core';
import type { MiddlewareHandler } from 'hono';
import type { z } from 'zod';
import type { ApiDeps, HonoEnv, JobsConfig } from '../context';
import { withRequestMemo } from '../requestMemo';
import { idempotentOperation } from '../idempotency';
import { appendAudit } from '../log';
import { decodeCursor, DEFAULT_PAGE_SIZE, encodeCursor, MAX_PAGE_SIZE } from '../pagination';
import {
	authorizationService,
	assertProjectRole,
	delegatedPrincipalFailure,
	loadAuthorizedNotebookMeta,
	loadSessionProject,
} from '../shared';
import { isAccessDenied, permits, jobProjection, resolveJobPermissions } from './permissions';
import type { CreateJobBody, TriggerRunBody, UpdateJobBody } from './schemas';

export function requireJobs(deps: ApiDeps): JobsConfig {
	if (!deps.jobs) throw new NotFoundError('Notebook jobs are not enabled on this deployment');
	return deps.jobs;
}

export const jobsMiddleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
	c.header('Cache-Control', 'private, no-store');
	requireJobs(c.get('deps'));
	await next();
};

function jobLimits(deps: ApiDeps) {
	const config = requireJobs(deps);
	return {
		maxPerNotebook: config.maxPerNotebook,
		maxTimeoutSeconds: Millis.toSeconds(config.maxTimeoutMs),
	};
}

export async function authorizeJobNotebook(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
	nid: NotebookId,
	action: JobNotebookAction,
) {
	requireJobs(deps);
	const project =
		action === 'notebook.write'
			? await assertProjectRole(deps.services.projects, pid, user, action, deps)
			: await loadSessionProject(deps.services.projects, pid, user, deps);
	const notebook = await loadAuthorizedNotebookMeta(
		deps,
		project,
		nid,
		user,
		action === 'project.read' ? authorizationService(deps).appReadAction(user, project) : action,
	);
	return { project, notebook, user };
}

export type JobNotebookAction = 'project.read' | 'notebook.write';
export type JobAction = JobNotebookAction | 'job.trigger';

export async function resolveJobAccess<T>(
	action: JobAction,
	resolve: (action: JobNotebookAction) => Promise<T>,
): Promise<{ target: T; action: JobNotebookAction }> {
	if (action !== 'job.trigger') return { target: await resolve(action), action };
	// Write-only credentials must keep working without a separate read grant.
	try {
		return { target: await resolve('notebook.write'), action: 'notebook.write' };
	} catch (error) {
		if (!isAccessDenied(error)) throw error;
		return { target: await resolve('project.read'), action: 'project.read' };
	}
}

export async function loadAuthorizedJob(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
	nid: NotebookId,
	jid: JobId,
	action: JobNotebookAction = 'project.read',
	signal?: AbortSignal,
) {
	const target = await authorizeJobNotebook(deps, user, pid, nid, action);
	signal?.throwIfAborted();
	return { ...target, job: await deps.services.jobs.getJob(pid, nid, jid) };
}

export type AuthorizedNotebook = Awaited<ReturnType<typeof authorizeJobNotebook>>;

export async function listNotebookJobs(
	deps: ApiDeps,
	pid: ProjectId,
	nid: NotebookId,
	query: { limit?: number; cursor?: string },
) {
	const cursor = decodeCursor(query.cursor);
	let after: { createdAt: string; jobId: JobId } | undefined;
	if (cursor) {
		if (!Number.isFinite(Date.parse(cursor[0])) || !JobId.is(cursor[1])) {
			throw new BadRequestError('Invalid pagination cursor');
		}
		after = { createdAt: cursor[0], jobId: JobId.parse(cursor[1]) };
	}
	const limit = Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
	const page = await deps.services.jobs.listJobsPage(pid, nid, limit, after);
	return {
		items: page.items.map(toPublicJobDefinition),
		next_cursor: page.next ? encodeCursor(page.next.createdAt, page.next.jobId) : null,
	};
}

export function createNotebookJob(
	deps: ApiDeps,
	target: AuthorizedNotebook,
	body: z.infer<typeof CreateJobBody>,
) {
	return deps.services.jobs.createJob(
		target.project.id,
		target.notebook.id,
		body,
		target.user.id,
		jobLimits(deps),
	);
}

export function updateNotebookJob(
	deps: ApiDeps,
	target: AuthorizedNotebook,
	job: JobDefinition,
	body: z.infer<typeof UpdateJobBody>,
	expectedUpdatedAt?: string,
	signal?: AbortSignal,
) {
	return deps.services.jobRuns.withJobMutation(job, async () => {
		if (await deps.services.jobs.isDeleting(job))
			throw new NotFoundError(`Job ${job.id} not found`);
		signal?.throwIfAborted();
		return deps.services.jobs.updateJob(
			target.project.id,
			target.notebook.id,
			job.id,
			body,
			target.user.id,
			expectedUpdatedAt,
			jobLimits(deps),
		);
	});
}

type JobRunReplay =
	| { scope: string; key?: string }
	| ((enqueue: () => Promise<JobRun>) => Promise<JobRun>);

export async function triggerJobRun(
	deps: ApiDeps,
	target: AuthorizedNotebook,
	job: JobDefinition,
	body: z.infer<typeof TriggerRunBody> | undefined,
	request: { requestId?: string; method: string; path: string },
	signal?: AbortSignal,
	replay?: JobRunReplay,
) {
	const { project, notebook, user } = target;
	return deps.services.jobRuns.withJobMutation(job, async () => {
		if (await deps.services.jobs.isDeleting(job))
			throw new NotFoundError(`Job ${job.id} not found`);
		signal?.throwIfAborted();
		const current = await deps.services.jobs.getJob(project.id, notebook.id, job.id);
		const permissions = await resolveJobPermissions(deps, target);
		const { editor, canTrigger } = permissions.capabilities(current);
		if (!canTrigger) throw new ForbiddenError('This job does not permit execution by this caller');
		const enqueue = async () => {
			const config = requireJobs(deps);
			const queueLimit = config.maxQueuedRunsPerJob ?? DEFAULT_MAX_QUEUED_RUNS_PER_JOB;
			const snapshot = await deps.services.jobRuns.listActiveSnapshot(project.id);
			if (!snapshot.complete) throw new UnavailableError('Cannot verify the project run queue');
			const active = snapshot.entries.flatMap(({ marker, run }) =>
				marker.notebook_id === notebook.id && marker.job_id === job.id && run ? [run] : [],
			);
			if (
				!editor &&
				active.filter((run) => run.triggered_by === user.id && !isTerminalRunStatus(run.status))
					.length >= MAX_ACTIVE_CONSUMER_RUNS_PER_JOB
			) {
				throw new ResourceExhaustedError(
					`You already have ${MAX_ACTIVE_CONSUMER_RUNS_PER_JOB} runs of this job in progress; wait for one to finish.`,
				);
			}
			if (active.filter((run) => run.status === 'queued').length >= queueLimit) {
				throw new ResourceExhaustedError(
					`Too many queued runs for this job (${queueLimit}); wait for the queue to drain.`,
				);
			}
			const requestedMs =
				current.timeout_seconds !== undefined
					? current.timeout_seconds * 1000
					: config.defaultTimeoutMs;
			signal?.throwIfAborted();
			const run = await deps.services.jobRuns.enqueue({
				job: current,
				trigger: 'manual',
				triggeredBy: user.id,
				parameters: body?.parameters,
				tags: body?.tags,
				metadata: body?.metadata,
				sourceVersionId:
					(await deps.services.notebooks.getNotebookSource(project.id, notebook.id))
						.current_version_id ?? undefined,
				timeoutSeconds: Math.floor(Math.min(requestedMs, config.maxTimeoutMs) / 1000),
			});
			await appendAudit(deps, { ...request, userId: user.id }, 'job.run.trigger', () =>
				deps.services.events.append({
					event: 'job.run.trigger',
					actor: user.id,
					project_id: project.id,
					notebook_id: notebook.id,
					job_id: job.id,
					run_id: run.run_id,
				}),
			);
			return run;
		};
		// Keep lookup, enqueue, and recording under the same distributed job claim.
		if (typeof replay === 'function') return replay(enqueue);
		if (!replay?.key) return enqueue();
		let created: JobRun | undefined;
		const runId = await idempotentOperation(
			deps,
			replay.scope,
			replay.key,
			RunIdSchema.parse,
			async () => {
				created = await enqueue();
				return created.run_id;
			},
		);
		return created ?? withAbortSignal(loadJobRun(deps, job, runId), signal);
	});
}

export async function loadJobRun(deps: ApiDeps, job: JobDefinition, rid: RunId) {
	const run = await deps.services.jobRuns.getRun(job.project_id, job.notebook_id, job.id, rid);
	if (run.job_id !== job.id) throw new NotFoundError(`Run ${rid} not found`);
	return run;
}

type RunIds = [pid: ProjectId, nid: NotebookId, jid: JobId, rid: RunId];

async function loadRunOutput(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	action: JobNotebookAction,
	[pid, nid, jid, rid]: RunIds,
) {
	const target = await loadAuthorizedJob(deps, user, pid, nid, jid, action);
	const run = await loadJobRun(deps, target.job, rid);
	const permissions = await resolveJobPermissions(deps, target);
	return { target, run, permissions, capabilities: permissions.capabilities(target.job, run) };
}

export async function loadRunLogs(deps: ApiDeps, user: AuthenticatedPrincipal, ...ids: RunIds) {
	const { run, capabilities } = await loadRunOutput(deps, user, 'notebook.write', ids);
	if (!capabilities.canReadLogs) throw new ForbiddenError('Run logs require edit access');
	return { run, logs: await deps.services.jobRuns.readLogs(run) };
}

export async function loadReadableRun(deps: ApiDeps, user: AuthenticatedPrincipal, ...ids: RunIds) {
	const access = await loadRunOutput(deps, user, 'project.read', ids);
	if (!access.capabilities.canReadHtml) throw new NotFoundError('Run output not found');
	return access;
}

export async function loadRunView(deps: ApiDeps, user: AuthenticatedPrincipal, ...ids: RunIds) {
	const { run, permissions, capabilities } = await loadReadableRun(deps, user, ...ids);
	return { user, run, unfiltered: await permissions.canReadUnfiltered(capabilities) };
}

export type RunViewAccess = Awaited<ReturnType<typeof loadRunView>>;

export async function recheckRunView(deps: ApiDeps, user: AuthenticatedPrincipal, ...ids: RunIds) {
	if (await delegatedPrincipalFailure(deps, user)) throw new NotFoundError('Run not found');
	return loadRunView(withRequestMemo(deps), user, ...ids);
}

export async function projectJobAccess(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
) {
	requireJobs(deps);
	const project = await loadSessionProject(deps.services.projects, pid, user, deps);
	const action = authorizationService(deps).appReadAction(user, project);
	const now = Date.now();
	const projections = new Map<NotebookId, ReturnType<typeof jobProjection>>();
	const load = (nid: NotebookId) => loadAuthorizedNotebookMeta(deps, project, nid, user, action);
	return {
		canRead: (nid: NotebookId) => permits(() => load(nid)),
		projection: (nid: NotebookId) =>
			cachedRead(projections, nid, async () => {
				// Labels and move status can change after discovery.
				const notebook = await load(nid);
				return jobProjection(deps, { project, notebook, user }, now);
			}),
	};
}

export async function mapVisibleJobs<T, R>(
	items: readonly T[],
	project: (item: T) => Promise<R | null>,
) {
	const results = await mapWithConcurrency(items, BUCKET_SCAN_CONCURRENCY, async (item) => {
		try {
			return await project(item);
		} catch (error) {
			if (isAccessDenied(error)) return null;
			throw error;
		}
	});
	return results.filter((item) => item !== null);
}

export async function requestJobRunStop(
	deps: ApiDeps,
	target: Awaited<ReturnType<typeof loadAuthorizedJob>>,
	run: JobRun,
	graceSeconds?: number,
) {
	const permissions = await resolveJobPermissions(deps, target);
	if (!permissions.capabilities(target.job, run).canStop)
		throw new ForbiddenError('Caller cannot stop this run');
	return deps.services.jobRuns.requestStop(run, target.user.id, graceSeconds);
}
