import { BoundedLruMap } from '../../cache';
import { PromiseMemo } from '../../async';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import type { ProjectAlertDispatcher } from '../../ports/projectAlerts';
import type { SandboxProvider } from '../../ports/sandbox';
import { InFlightWork, forEachWithConcurrency, mapWithConcurrency } from '../../concurrency';
import { Millis } from '../../duration';
import { NotFoundError, UnavailableError, ValidationError } from '../../errors';
import { createRunId, SandboxId, SYSTEM_ACTOR } from '../../ids';
import type { ProjectId, RunId, VersionId } from '../../ids';
import { logEvent } from '../../logs';
import { logOperationalError } from '../../operationalLog';
import { notificationRouter } from '../../notifications';
import type { JobDefinition, JobOccurrence, JobRun, SnapshotJobEntry } from '../../schema';
import type { CatalogService } from '../catalog/CatalogService';
import type { EventService } from '../catalog/EventService';
import { retentionBatch } from '../catalog/retentionCursor';
import type { NotebookService } from '../content/NotebookService';
import type { ProjectService } from '../content/ProjectService';
import { occurrenceKey, parseStoredCron, previousOccurrence } from './cron';
import { indexedJobs } from './JobsService';
import type { IndexedJob, JobsService } from './JobsService';
import type { JobRunService } from './JobRunService';
import { isSandboxHoldingRunStatus, isTerminalRunStatus, timeoutError } from './runState';

const projectReads = PromiseMemo.namespace<Awaited<ReturnType<ProjectService['getProject']>>>();
const notebookReads =
	PromiseMemo.namespace<Awaited<ReturnType<NotebookService['getNotebookMeta']>>>();
const jobReads = PromiseMemo.namespace<JobDefinition>();

const IDLE_RECOVERY_BATCH = 25;

export interface JobSchedulerConfig {
	/** How stale an occurrence may be and still fire (once). */
	catchupWindowMs: number;
	/** Deployment-wide cap on runs holding a sandbox. */
	maxConcurrentRuns: number;
	/** Per-project slice of the above. */
	maxConcurrentRunsPerProject: number;
	/** Run deadline when the job sets none. */
	defaultTimeoutMs: Millis;
	/** Ceiling on a job's own `timeout_seconds`. */
	maxTimeoutMs: Millis;
	/** Extra time past `deadline_at` before the watchdog reclaims a run. */
	watchdogGraceMs?: number;
}

export interface JobSchedulerDeps {
	catalog: CatalogService;
	jobs: JobsService;
	runs: JobRunService;
	runner: { execute(run: JobRun, onDestroyed?: (id: SandboxId) => void): Promise<JobRun> };
	compute: SandboxProvider;
	notebooks: NotebookService;
	projects: ProjectService;
	/** Audit sink for `job.run.finish`; absent = no audit events. */
	events?: EventService;
	/** Delivers `job.run.*` project alerts; absent = no notifications. */
	projectAlerts?: ProjectAlertDispatcher;
	/** Public URL for the links inside notifications. */
	appBaseUrl?: string;
	config: JobSchedulerConfig;
	metrics?: Metrics;
	now?: () => number;
}

export interface TickResult {
	/** Scheduled occurrences claimed and enqueued by this tick. */
	fired: number;
	/** Occurrences whose run record a prior crash never wrote, rewritten. */
	repaired: number;
	/** Fires declined by a job's `forbid` concurrency policy. */
	skipped: number;
	/** Queued runs handed to the runner. */
	dispatched: number;
	/** Active runs past their deadline, reclaimed. */
	timedOut: number;
	/** Active-run markers dropped as stale. */
	markersPruned: number;
	/** Per-job failures that did not stop the tick. */
	errors: number;
}

const DEFAULT_WATCHDOG_GRACE_MS = Millis.minutes(2);

/** How long a marker may outlive its record before it is considered dangling. */
const DANGLING_GRACE_MS = Millis.minutes(10);

interface LocalExecution {
	finalizedExternally: boolean;
}

function jobKey(projectId: ProjectId, notebookId: JobRun['notebook_id'], jobId: JobRun['job_id']) {
	return `${projectId}/${notebookId}/${jobId}`;
}

export function jobRunFinishEvent(run: JobRun) {
	const started = run.started_at ? Date.parse(run.started_at) : Number.NaN;
	const finished = run.finished_at ? Date.parse(run.finished_at) : Number.NaN;
	return {
		event: 'job.run.finish',
		actor: run.triggered_by ?? SYSTEM_ACTOR,
		project_id: run.project_id,
		notebook_id: run.notebook_id,
		job_id: run.job_id,
		run_id: run.run_id,
		status: run.status,
		trigger: run.trigger,
		attempt: run.attempt,
		...(run.exit_code !== undefined ? { exit_code: run.exit_code } : {}),
		...(run.error ? { error_code: run.error.code } : {}),
		...(Number.isFinite(started) && Number.isFinite(finished)
			? { duration_seconds: Math.max(0, Math.round((finished - started) / 1000)) }
			: {}),
	};
}

export function appendJobRunFinishEvent(events: EventService, run: JobRun): Promise<void> {
	return events.append(jobRunFinishEvent(run), {
		id: run.run_id.slice(4),
		timestamp: run.finished_at ?? run.queued_at,
		onlyIfAbsent: true,
	});
}

/**
 * Which queued runs may start now: oldest-eligible first, bounded by the global
 * and per-project caps with `running` already counted against them. Pure, so
 * the cap arithmetic is testable apart from the tick.
 */
export function admit(
	queued: readonly JobRun[],
	running: readonly JobRun[],
	caps: Pick<JobSchedulerConfig, 'maxConcurrentRuns' | 'maxConcurrentRunsPerProject'>,
): JobRun[] {
	const ordered = [...queued].sort(
		(a, b) =>
			(a.eligible_at ?? a.queued_at).localeCompare(b.eligible_at ?? b.queued_at) ||
			a.run_id.localeCompare(b.run_id),
	);
	const perProject = new Map<ProjectId, number>();
	for (const run of running) {
		perProject.set(run.project_id, (perProject.get(run.project_id) ?? 0) + 1);
	}
	const admitted: JobRun[] = [];
	let total = running.length;
	for (const run of ordered) {
		if (total >= caps.maxConcurrentRuns) break;
		const projectActive = perProject.get(run.project_id) ?? 0;
		if (projectActive >= caps.maxConcurrentRunsPerProject) continue;
		total++;
		perProject.set(run.project_id, projectActive + 1);
		admitted.push(run);
	}
	return admitted;
}

/**
 * The scheduler tick: fire due occurrences (claiming each exactly once across
 * replicas), dispatch queued runs under the concurrency caps, enforce run
 * deadlines, and enqueue retries. Runs only on the lease-holding maintenance
 * replica, so admission is single-threaded and needs no rank-after-create
 * dance. Executions are tracked in-process; a run that outlives the process is
 * recovered by the watchdog on a later tick.
 */
export class JobScheduler {
	private readonly inFlight = new InFlightWork();
	private readonly executing = new Map<RunId, LocalExecution>();
	// Audit or alert retries keep their markers but no longer consume sandbox capacity.
	private readonly destroyed = new BoundedLruMap<RunId, SandboxId>(10_000);
	private readonly completedOccurrences = new BoundedLruMap<string, number>(10_000);
	private idleRecoveryPosition = 0;
	private nextIdleRecoveryAt: number | undefined;
	private readonly metrics: Metrics;
	private readonly now: () => number;

	constructor(private readonly deps: JobSchedulerDeps) {
		this.metrics = deps.metrics ?? noopMetrics;
		this.now = deps.now ?? (() => Date.now());
	}

	get inFlightCount(): number {
		return this.executing.size;
	}

	/** Await every execution this process started (for a graceful shutdown). */
	drain(): Promise<void> {
		return this.inFlight.drain();
	}

	async tick(): Promise<TickResult> {
		const result: TickResult = {
			fired: 0,
			repaired: 0,
			skipped: 0,
			dispatched: 0,
			timedOut: 0,
			markersPruned: 0,
			errors: 0,
		};
		const now = this.now();
		const snapshot = await this.deps.catalog.getCurrentSnapshot();
		const fireReads = new PromiseMemo();
		this.nextIdleRecoveryAt ??= now + this.deps.config.catchupWindowMs;
		const idle: IndexedJob[] | undefined = now >= this.nextIdleRecoveryAt ? [] : undefined;
		const due: (IndexedJob & { occurrence: number; occurrenceId: string })[] = [];
		for (const job of indexedJobs(snapshot)) {
			const { entry, projectId, notebookId } = job;
			let occurrence: number | null;
			try {
				occurrence = this.dueOccurrence(
					{ ...entry, project_id: projectId, notebook_id: notebookId },
					now,
				);
			} catch (error) {
				result.errors++;
				logOperationalError(
					'job_schedule_invalid',
					{
						operation: 'job.scheduler.parse',
						project_id: projectId,
						notebook_id: notebookId,
						job_id: entry.id,
					},
					error,
				);
				continue;
			}
			if (occurrence === null) {
				idle?.push(job);
				continue;
			}
			const occurrenceId = `${jobKey(projectId, notebookId, entry.id)}/${occurrence}`;
			if (!this.completedOccurrences.has(occurrenceId))
				due.push({ ...job, occurrence, occurrenceId });
		}
		const operations = await mapWithConcurrency(due, 4, ({ projectId, notebookId, entry }) =>
			this.deps.runs.lastJobOperation(projectId, notebookId, entry.id).catch((): undefined => {}),
		);
		const beforeFire = await this.deps.runs.listActiveSnapshot();
		const activeJobs = new Set(
			beforeFire.entries.flatMap(({ marker, run }) =>
				run && !isTerminalRunStatus(run.status)
					? [jobKey(marker.project_id, marker.notebook_id, marker.job_id)]
					: [],
			),
		);
		await forEachWithConcurrency(beforeFire.complete ? due : [], 4, async (indexed, i) => {
			const { projectId, notebookId, entry, occurrence, occurrenceId } = indexed;
			try {
				const fired = await this.fire(
					projectId,
					notebookId,
					entry,
					now,
					activeJobs.has(jobKey(projectId, notebookId, entry.id)),
					operations[i],
					fireReads,
					result,
				);
				if (fired !== 'none') this.completedOccurrences.set(occurrenceId, occurrence);
				if (fired === 'fired') result.fired++;
				else if (fired === 'repaired') result.repaired++;
				else if (fired === 'skipped') result.skipped++;
			} catch (err) {
				result.errors++;
				logOperationalError(
					'job_fire_failed',
					{
						operation: 'job.scheduler.fire',
						project_id: projectId,
						notebook_id: notebookId,
						job_id: entry.id,
					},
					err,
				);
			}
		});

		if (idle && idle.length > 0)
			result.errors += await this.recoverIdleIndexes(idle, now, fireReads);

		const active = await this.deps.runs.listActiveSnapshot();
		if (!beforeFire.complete || !active.complete) {
			result.errors++;
			logEvent({ level: 'error', event: 'job_run_ownership_incomplete' });
		}

		const queued: JobRun[] = [];
		const running: JobRun[] = [];
		const admissionReads = new PromiseMemo();
		let ownershipComplete = active.complete;
		for (const { marker, run } of active.entries) {
			if (!run) {
				try {
					if (
						now - Date.parse(marker.created_at) > DANGLING_GRACE_MS &&
						!(await this.deps.runs.runExists(
							marker.project_id,
							marker.notebook_id,
							marker.job_id,
							marker.run_id,
						))
					) {
						await this.deps.runs.pruneDanglingMarker(marker);
						result.markersPruned++;
					}
				} catch (err) {
					ownershipComplete = false;
					result.errors++;
					logOperationalError(
						'job_run_marker_prune_failed',
						{ operation: 'job.scheduler.marker.prune', run_id: marker.run_id },
						err,
					);
				}
				continue;
			}
			if (isTerminalRunStatus(run.status)) {
				try {
					await this.finalize(run);
					result.markersPruned++;
				} catch (err) {
					result.errors++;
					if (run.sandbox_id && this.destroyed.get(run.run_id) !== run.sandbox_id)
						running.push(run);
					logOperationalError(
						'job_finalization_failed',
						{ operation: 'job.scheduler.finalize', run_id: run.run_id },
						err,
					);
				}
				continue;
			}
			if (run.status === 'queued') {
				if (this.executing.has(run.run_id)) {
					running.push(run);
					continue;
				}
				try {
					if (await this.cancelRunIfDeleted(run, admissionReads)) continue;
				} catch (err) {
					result.errors++;
					logOperationalError(
						'job_admission_failed',
						{ operation: 'job.scheduler.admit', run_id: run.run_id },
						err,
					);
					continue;
				}
				if (!run.eligible_at || Date.parse(run.eligible_at) <= now) queued.push(run);
				continue;
			}
			if (run.stop_request && Date.parse(run.stop_request.deadline_at) <= now) {
				try {
					const { run: stopped } = await this.deps.runs.cancel(run, run.stop_request.requested_by);
					await this.finalize(stopped);
				} catch (error) {
					result.errors++;
					if (!run.sandbox_id || this.destroyed.get(run.run_id) !== run.sandbox_id)
						running.push(run);
					logOperationalError(
						'job_stop_cleanup_failed',
						{ operation: 'job.scheduler.stop', run_id: run.run_id },
						error,
					);
				}
				continue;
			}
			try {
				const timeout = await this.watchdog(run, now);
				if (timeout) result.timedOut++;
				if (timeout === 'reclaimed') continue;
				if (timeout === 'pending') result.errors++;
			} catch (error) {
				result.errors++;
				logOperationalError(
					'job_watchdog_failed',
					{ operation: 'job.scheduler.watchdog', run_id: run.run_id },
					error,
				);
			}
			if (!run.sandbox_id || this.destroyed.get(run.run_id) !== run.sandbox_id) running.push(run);
		}

		// Unknown owners can hold sandboxes outside the visible concurrency count.
		const admitted = ownershipComplete ? admit(queued, running, this.deps.config) : [];
		for (const run of admitted) this.dispatch(run);
		result.dispatched = admitted.length;
		this.metrics.gauge?.('jobs.runs.active', running.length + admitted.length);
		return result;
	}

	private dueOccurrence(
		job: Pick<JobDefinition, 'project_id' | 'notebook_id' | 'id' | 'enabled' | 'schedule'>,
		now: number,
	): number | null {
		if (!job.enabled || !job.schedule) return null;
		try {
			return previousOccurrence(
				parseStoredCron(job.schedule.cron),
				job.schedule.timezone,
				now,
				this.deps.config.catchupWindowMs,
			);
		} catch (err) {
			if (!(err instanceof ValidationError)) throw err;
			logOperationalError(
				'job_schedule_invalid',
				{
					operation: 'job.scheduler.parse',
					project_id: job.project_id,
					notebook_id: job.notebook_id,
					job_id: job.id,
				},
				err,
			);
			return null;
		}
	}

	/** A head that stays newer than its entry lost its index publication. */
	private lostPublication(job: JobDefinition, entry: SnapshotJobEntry, now: number): boolean {
		return (
			entry.updated_at !== undefined &&
			job.updated_at > entry.updated_at &&
			now - Date.parse(job.updated_at) >= 2 * this.deps.config.catchupWindowMs
		);
	}

	/**
	 * The due gate reads only the index, so a disabled or not-yet-due entry would never reach
	 * `fire`'s repair. A rotating window, at most once per catch-up window, bounds the head reads
	 * and keeps idle ticks free of per-job reads.
	 */
	private async recoverIdleIndexes(
		idle: readonly IndexedJob[],
		now: number,
		cache: PromiseMemo,
	): Promise<number> {
		if (this.nextIdleRecoveryAt !== undefined && now < this.nextIdleRecoveryAt) return 0;
		this.nextIdleRecoveryAt = now + this.deps.config.catchupWindowMs;
		const start = this.idleRecoveryPosition % idle.length;
		const count = Math.min(idle.length, IDLE_RECOVERY_BATCH);
		const batch = Array.from({ length: count }, (_, i) => idle[(start + i) % idle.length]);
		this.idleRecoveryPosition = start + batch.length;
		let errors = 0;
		await forEachWithConcurrency(batch, 4, async ({ projectId, notebookId, entry }) => {
			try {
				const job = await this.loadJob(projectId, notebookId, entry.id, cache);
				if (job && this.lostPublication(job, entry, now)) await this.deps.jobs.republishIndex(job);
			} catch (err) {
				errors++;
				logOperationalError(
					'job_index_recovery_failed',
					{
						operation: 'job.scheduler.index_recovery',
						project_id: projectId,
						notebook_id: notebookId,
						job_id: entry.id,
					},
					err,
				);
			}
		});
		return errors;
	}

	private async fire(
		projectId: ProjectId,
		notebookId: JobRun['notebook_id'],
		entry: SnapshotJobEntry,
		now: number,
		activeAtScan: boolean,
		observedOperation: string | null | undefined,
		cache: PromiseMemo,
		result: TickResult,
	): Promise<'fired' | 'repaired' | 'skipped' | 'existing' | 'none'> {
		const jobId = entry.id;
		const jobRef = { project_id: projectId, notebook_id: notebookId, id: jobId };
		return this.deps.runs.withJobMutation(jobRef, async (previousOperation) => {
			if (await this.deps.jobs.isDeleting(jobRef)) return 'none';
			const job = await this.loadJob(projectId, notebookId, jobId, cache);
			if (!job) return 'none';
			// Heads precede snapshot publication and can roll back if publication fails.
			const published =
				entry.updated_at === undefined
					? job.enabled === entry.enabled &&
						job.schedule?.cron === entry.schedule?.cron &&
						job.schedule?.timezone === entry.schedule?.timezone
					: job.updated_at === entry.updated_at;
			if (!published) {
				if (this.lostPublication(job, entry, now)) await this.deps.jobs.republishIndex(job);
				return 'none';
			}
			const occurrence = this.dueOccurrence(job, now);
			if (occurrence === null) return 'none';
			let hasActive = activeAtScan;
			// A manual submission or retry can win the job claim after the shared scan.
			if (
				job.concurrency_policy === 'forbid' &&
				(previousOperation === undefined || previousOperation !== observedOperation)
			) {
				const current = await this.deps.runs.listActiveSnapshot(projectId);
				if (!current.complete) return 'none';
				hasActive = current.entries.some(
					({ marker, run }) =>
						marker.notebook_id === notebookId &&
						marker.job_id === jobId &&
						run &&
						!isTerminalRunStatus(run.status),
				);
			}
			// A prior tick can commit an occurrence and crash before writing its run.
			// Repair only existing claims, never backfill the gap between ticks.
			const previous = this.dueOccurrence(job, occurrence - 1);
			const floor = now - this.deps.config.catchupWindowMs;
			if (
				previous !== null &&
				previous >= floor &&
				!this.completedOccurrences.has(`${jobKey(projectId, notebookId, jobId)}/${previous}`)
			) {
				for await (const { instant, claim } of this.deps.runs.incompleteOccurrences(
					job,
					floor,
					occurrence,
				)) {
					const status = await this.recordScheduled(job, instant, claim);
					if (status === 'none') return 'none';
					if (status === 'fired') hasActive = true;
					result.repaired++;
				}
			}
			const outcome = job.concurrency_policy === 'forbid' && hasActive ? 'skip' : 'run';
			const runId = createRunId();
			const claim = await this.deps.runs.claimOccurrence(
				jobRef,
				occurrenceKey(occurrence),
				runId,
				new Date(now).toISOString(),
				outcome,
			);
			const decision = claim.claimed ? ({ run_id: runId, outcome } as const) : claim.existing;
			if (!decision) return 'none';
			if (
				!claim.claimed &&
				(await this.deps.runs.runExists(projectId, notebookId, jobId, decision.run_id))
			)
				return 'existing';
			const status = await this.recordScheduled(job, occurrence, decision);
			return !claim.claimed && status !== 'none' ? 'repaired' : status;
		});
	}

	private async loadJob(
		projectId: ProjectId,
		notebookId: JobRun['notebook_id'],
		jobId: JobRun['job_id'],
		cache = new PromiseMemo(),
	): Promise<JobDefinition | null> {
		try {
			const project = await projectReads(cache).read([projectId], () =>
				this.deps.projects.getProject(projectId),
			);
			if (project.status === 'deleted') return null;
			const notebook = await notebookReads(cache).read([projectId, notebookId], () =>
				this.deps.notebooks.getNotebookMeta(projectId, notebookId),
			);
			if (notebook.status === 'deleted') return null;
			return await jobReads(cache).read([projectId, notebookId, jobId], () =>
				this.deps.jobs.getJob(projectId, notebookId, jobId),
			);
		} catch (err) {
			// The index outlived the definition (delete crashed before the index
			// write); nothing to fire.
			if (err instanceof NotFoundError) return null;
			throw err;
		}
	}

	private async recordScheduled(
		job: JobDefinition,
		instant: number,
		{ run_id: runId, outcome }: Pick<JobOccurrence, 'run_id' | 'outcome'>,
	): Promise<'skipped' | 'fired' | 'none'> {
		const input = {
			job,
			runId,
			scheduledFor: new Date(instant).toISOString(),
			sourceVersionId: await this.sourceVersionId(job),
			timeoutSeconds: this.timeoutSeconds(job),
		};
		if (outcome === 'skip') {
			const skipped = await this.deps.runs.writeSkipped({
				...input,
				reason: {
					code: 'CONCURRENCY_FORBIDDEN',
					message: 'Skipped: the previous run of this job was still active',
				},
			});
			await this.finalizeLocked(skipped);
			return 'skipped';
		}
		const run = await this.deps.runs.enqueue({
			...input,
			trigger: 'schedule',
			parameters: job.parameters,
		});
		if (await this.cancelRunIfDeleted(run)) return 'none';
		this.metrics.increment('jobs.fired');
		return 'fired';
	}

	private async cancelRunIfDeleted(run: JobRun, cache?: PromiseMemo): Promise<boolean> {
		const job = await this.loadJob(run.project_id, run.notebook_id, run.job_id, cache);
		if (job && !(await this.deps.jobs.isDeleting(job))) return false;
		await this.deps.runs.cancel(run, SYSTEM_ACTOR);
		return true;
	}

	private async sourceVersionId(job: JobDefinition): Promise<VersionId | undefined> {
		try {
			const source = await this.deps.notebooks.getNotebookSource(job.project_id, job.notebook_id);
			if (source.current_version_id) return source.current_version_id;
		} catch {
			// Provenance is best-effort; the run still executes against the live copy.
		}
	}

	/** The run deadline for a job, in seconds, under the deployment ceiling. */
	timeoutSeconds(job: Pick<JobDefinition, 'timeout_seconds'>): number {
		const { defaultTimeoutMs, maxTimeoutMs } = this.deps.config;
		const requested =
			job.timeout_seconds !== undefined ? job.timeout_seconds * 1000 : defaultTimeoutMs;
		return Math.floor(Math.min(requested, maxTimeoutMs) / 1000);
	}

	/**
	 * Reclaim an active run past its deadline (plus grace): destroy the sandbox
	 * first — the authoritative bound, since exec RPC limits vary by adapter — then
	 * CAS `timed_out`. Also covers a scheduler process that died mid-execution.
	 */
	private async watchdog(run: JobRun, now: number): Promise<'reclaimed' | 'pending' | undefined> {
		if (!isSandboxHoldingRunStatus(run.status)) return;
		const grace = this.deps.config.watchdogGraceMs ?? DEFAULT_WATCHDOG_GRACE_MS;
		const deadline = run.deadline_at
			? Date.parse(run.deadline_at)
			: Date.parse(run.queued_at) + this.deps.config.maxTimeoutMs;
		if (now < deadline + grace) return;
		let cleanupFailed = false;
		if (run.sandbox_id) {
			try {
				await this.deps.compute.create(SandboxId.parse(run.sandbox_id)).destroy();
			} catch (err) {
				cleanupFailed = true;
				logOperationalError(
					'job_watchdog_destroy_failed',
					{ operation: 'job.scheduler.watchdog', run_id: run.run_id, sandbox_id: run.sandbox_id },
					err,
				);
			}
		}
		const { run: reclaimed, transitioned } = await this.deps.runs.transition(
			run,
			'timeout',
			() => ({
				finished_at: new Date(now).toISOString(),
				error: timeoutError(run.timeout_seconds),
			}),
		);
		if (transitioned) {
			const local = this.executing.get(run.run_id);
			if (local) {
				local.finalizedExternally = true;
				this.executing.delete(run.run_id);
			}
			this.metrics.increment('jobs.runs.watchdog_timeout');
			logEvent({
				level: 'warn',
				event: 'job_run_watchdog_timeout',
				project_id: run.project_id,
				notebook_id: run.notebook_id,
				job_id: run.job_id,
				run_id: run.run_id,
				sandbox_id: run.sandbox_id ?? null,
			});
			if (cleanupFailed) return 'pending';
			if (run.sandbox_id) this.destroyed.set(run.run_id, run.sandbox_id);
			await this.finalize(reclaimed);
			return 'reclaimed';
		}
	}

	private dispatch(run: JobRun): void {
		const local: LocalExecution = { finalizedExternally: false };
		this.executing.set(run.run_id, local);
		const execution = this.deps.runner
			.execute(run, (id) => {
				this.destroyed.set(run.run_id, id);
			})
			.then((finished) => (local.finalizedExternally ? undefined : this.finalize(finished)))
			.catch((err: unknown) => {
				logOperationalError(
					'job_dispatch_failed',
					{ operation: 'job.scheduler.dispatch', run_id: run.run_id },
					err,
				);
			})
			.finally(() => {
				if (this.executing.get(run.run_id) === local) this.executing.delete(run.run_id);
			});
		void this.inFlight.track(execution);
	}

	private async finalize(finished: JobRun): Promise<void> {
		if (!isTerminalRunStatus(finished.status)) return;
		await this.deps.runs.withJobMutation(
			{
				project_id: finished.project_id,
				notebook_id: finished.notebook_id,
				id: finished.job_id,
			},
			async () => this.finalizeLocked(finished),
		);
	}

	private async finalizeLocked(finished: JobRun): Promise<void> {
		const marker = await this.deps.runs.getMarker(finished);
		if (!marker) return;
		// A failed destroy must keep the marker and capacity until cleanup succeeds.
		const sandboxId = finished.sandbox_id;
		if (sandboxId && sandboxId !== this.destroyed.get(finished.run_id)) {
			const id = SandboxId.parse(sandboxId);
			if (this.deps.compute.destroyExisting) {
				await this.deps.compute.destroyExisting(id, {
					reconnectReference: finished.reconnect_reference,
				});
			} else {
				await this.deps.compute.create(id).destroy();
			}
			this.destroyed.set(finished.run_id, id);
		}
		// A locator write that fails must retry on the next tick before any alert is sent.
		await this.deps.runs.publishProjectRun(finished);
		await this.afterRun(finished, marker.continuation_run_id);
		await this.deps.runs.deleteMarker(finished);
		this.destroyed.delete(finished.run_id);
	}

	/** Post-run policy: audit the outcome, schedule a retry, or notify on the final outcome. */
	private async afterRun(finished: JobRun, continuationRunId: RunId): Promise<void> {
		if (!isTerminalRunStatus(finished.status)) return;
		await this.audit(finished);
		if (finished.status === 'cancelled' || finished.stop_request) return;
		const job = await this.loadJob(finished.project_id, finished.notebook_id, finished.job_id);
		if (!job) return;
		const failed = finished.status === 'failed' || finished.status === 'timed_out';
		const retry = job.retry;
		if (failed && retry && finished.attempt <= retry.max_retries) {
			if (await this.deps.jobs.isDeleting(job)) return;
			// The continuation may already have finished and released its own marker.
			if (
				await this.deps.runs.runExists(job.project_id, job.notebook_id, job.id, continuationRunId)
			)
				return;
			const current = await this.loadJob(job.project_id, job.notebook_id, job.id);
			if (!current) return;
			const retryRun = await this.deps.runs.enqueue({
				job: current,
				runId: continuationRunId,
				trigger: finished.trigger,
				triggeredBy: finished.triggered_by,
				scheduledFor: finished.scheduled_for,
				parameters: finished.parameters,
				tags: finished.tags,
				metadata: finished.initial_metadata,
				sourceVersionId: finished.source_version_id,
				timeoutSeconds: finished.timeout_seconds,
				attempt: finished.attempt + 1,
				retryOf: finished.run_id,
				eligibleAt: new Date(this.now() + retry.backoff_seconds * 1000).toISOString(),
			});
			if (await this.cancelRunIfDeleted(retryRun)) return;
			this.metrics.increment('jobs.runs.retried');
			return;
		}
		await this.notify(job, finished);
	}

	/** A failed append leaves the finalization marker in place for a later tick. */
	private async audit(run: JobRun): Promise<void> {
		if (!this.deps.events) return;
		try {
			await appendJobRunFinishEvent(this.deps.events, run);
		} catch (err) {
			this.metrics.increment('events.append_failed');
			logOperationalError(
				'audit_append_failed',
				{ operation: 'job.scheduler.audit', run_id: run.run_id },
				err,
			);
			throw err;
		}
	}

	private async notify(job: JobDefinition, run: JobRun): Promise<void> {
		const dispatcher = this.deps.projectAlerts;
		if (!dispatcher || !job.notifications) return;
		const failed = run.status === 'failed' || run.status === 'timed_out';
		const wanted = failed
			? job.notifications.on.includes('failure')
			: run.status === 'succeeded' && job.notifications.on.includes('success');
		if (!wanted) return;
		const kind = failed ? 'job.run.failed' : 'job.run.succeeded';
		try {
			const [project, notebook] = await Promise.all([
				this.deps.projects.getProject(run.project_id),
				this.deps.notebooks.getNotebook(run.project_id, run.notebook_id),
			]);
			const [notification] = notificationRouter.render({
				kind,
				project,
				notebookId: run.notebook_id,
				notebookTitle: notebook.meta.title,
				job,
				run,
				baseUrl: this.deps.appBaseUrl,
			});
			const outcome = await dispatcher.deliver(run.project_id, kind, notification);
			if (outcome === 'partial') {
				logEvent({
					level: 'warn',
					event: 'project_alert_delivery_partial',
					notification_kind: kind,
					project_id: run.project_id,
					run_id: run.run_id,
				});
				throw new UnavailableError('Some project alert destinations failed');
			}
		} catch (err) {
			logOperationalError(
				'project_alert_delivery_failed',
				{
					operation: 'job.scheduler.notify',
					notification_kind: kind,
					project_id: run.project_id,
					run_id: run.run_id,
				},
				err,
			);
			throw err;
		}
	}

	/**
	 * Retention, folded into the slow maintenance cycle: prune terminal runs,
	 * occurrence claims outside the catch-up window, and stale markers.
	 */
	async prune(retentionMs: number): Promise<{ runsPruned: number; markersPruned: number }> {
		const now = this.now();
		const snapshot = await this.deps.catalog.getCurrentSnapshot();
		let runsPruned = 0;
		const cursor = await this.deps.runs.readPruneCursor();
		function* jobs() {
			for (const job of indexedJobs(snapshot)) {
				yield { ...job, key: jobKey(job.projectId, job.notebookId, job.entry.id) };
			}
		}
		const deadline = Date.now() + Millis.minutes(5);
		let after = cursor.after;
		for (const { projectId, notebookId, entry, key } of retentionBatch(jobs(), cursor.after, 128)) {
			if (Date.now() >= deadline) break;
			try {
				runsPruned += await this.deps.runs.pruneJob(
					{ project_id: projectId, notebook_id: notebookId, id: entry.id },
					retentionMs,
					now,
					Math.max(retentionMs, this.deps.config.catchupWindowMs),
					100,
					deadline,
				);
			} catch (err) {
				logOperationalError(
					'job_prune_failed',
					{
						operation: 'job.scheduler.prune',
						project_id: projectId,
						notebook_id: notebookId,
						job_id: entry.id,
					},
					err,
				);
			}
			after = key;
		}
		await this.deps.runs.writePruneCursor(after, cursor);
		const markersPruned = await this.deps.runs.pruneStaleMarkers(now);
		return { runsPruned, markersPruned };
	}
}
