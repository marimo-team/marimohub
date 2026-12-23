import { copyMovePrefix, moveJson } from '../content/moveObjects';
import type { Bucket } from '../../ports/bucket';
import { deferOrAwait } from '../../ports/backgroundWork';
import type { BackgroundWork } from '../../ports/backgroundWork';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import {
	BadRequestError,
	ConflictError,
	NotFoundError,
	ResourceExhaustedError,
	ValidationError,
	assertVersionMatch,
} from '../../errors';
import { createJobId, JobId, SYSTEM_ACTOR } from '../../ids';
import type { NotebookId, ProjectId, SnapshotId, UserId } from '../../ids';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import {
	StoredObjectError,
	CURRENT_JOB_DEFINITION_VERSION,
	JobDefinitionSchema,
	parseStoredJobDefinition,
	readStoredJobDefinition,
} from '../../schema';
import type {
	JobDefinition,
	JobNotifications,
	JobParameters,
	JobRetryPolicy,
	JobSchedule,
	JobConcurrencyPolicy,
	Snapshot,
	SnapshotJobEntry,
} from '../../schema';
import { nextIsoTimestamp } from '../../utcDate';
import { mutateObject, mutateObjectWithOutcome, putIfAbsent } from '../catalog/cas';
import { listAllKeys } from '../catalog/storage';
import type { CatalogService } from '../catalog/CatalogService';
import { isValidTimeZone, nextOccurrence, parseCron } from './cron';

export interface CreateJobInput {
	name: string;
	enabled?: boolean;
	consumer_execution?: boolean;
	consumer_history?: 'private' | 'shared';
	schedule?: JobSchedule;
	parameters?: JobParameters;
	retry?: JobRetryPolicy;
	timeout_seconds?: number;
	concurrency_policy?: JobConcurrencyPolicy;
	notifications?: JobNotifications;
}

/** `null` clears an optional field; `undefined` leaves it untouched. */
export interface UpdateJobInput {
	name?: string;
	enabled?: boolean;
	consumer_execution?: boolean;
	consumer_history?: 'private' | 'shared';
	schedule?: JobSchedule | null;
	parameters?: JobParameters | null;
	retry?: JobRetryPolicy | null;
	timeout_seconds?: number | null;
	concurrency_policy?: JobConcurrencyPolicy;
	notifications?: JobNotifications | null;
}

export interface JobLimits {
	/** Definition cap per notebook; undefined = unlimited. */
	maxPerNotebook?: number;
	/** Ceiling on `timeout_seconds`; undefined = uncapped. */
	maxTimeoutSeconds?: number;
}

export interface ProjectJobCursor {
	snapshotId: SnapshotId;
	notebookIndex: number;
	jobIndex: number;
}

export interface IndexedJob {
	projectId: ProjectId;
	notebookId: NotebookId;
	entry: SnapshotJobEntry;
}

export function validateJobSchedule(schedule: JobSchedule) {
	const cron = parseCron(schedule.cron);
	if (!isValidTimeZone(schedule.timezone)) {
		throw new ValidationError(
			`Unknown time zone "${schedule.timezone}"; use an IANA name such as UTC or Europe/Berlin`,
		);
	}
	return cron;
}

function validateTimeout(timeoutSeconds: number | undefined, limits: JobLimits): void {
	if (
		timeoutSeconds !== undefined &&
		limits.maxTimeoutSeconds !== undefined &&
		timeoutSeconds > limits.maxTimeoutSeconds
	) {
		throw new ValidationError(
			`timeout_seconds may not exceed ${limits.maxTimeoutSeconds} (MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS)`,
		);
	}
}

export function jobIndexEntry(job: JobDefinition): SnapshotJobEntry {
	return {
		id: job.id,
		enabled: job.enabled,
		// Keep the key even when undefined: spreading over an old entry must clear its schedule.
		schedule: job.schedule,
		updated_at: job.updated_at,
	};
}

export function nextScheduledAt(job: Pick<JobDefinition, 'enabled' | 'schedule'>, now: number) {
	if (!job.enabled || !job.schedule) return;
	try {
		const next = nextOccurrence(validateJobSchedule(job.schedule), job.schedule.timezone, now);
		return next === null ? undefined : new Date(next).toISOString();
	} catch {
		return;
	}
}

export interface JobPage {
	items: JobDefinition[];
	next: { createdAt: string; jobId: JobId } | null;
}

/** Every job the snapshot indexes, skipping soft-deleted projects and notebooks. */
export function* indexedJobs(snapshot: Snapshot): Generator<IndexedJob> {
	for (const project of snapshot.projects) {
		if (project.status === 'deleted') continue;
		for (const notebook of project.notebooks) {
			if (notebook.status === 'deleted') continue;
			for (const entry of notebook.jobs ?? []) {
				yield { projectId: project.id, notebookId: notebook.id, entry };
			}
		}
	}
}

/**
 * Owner of every `job.json` head (ETag CAS) and of the snapshot's per-notebook
 * job index. Runs are owned by `JobRunService`.
 */
export class JobsService {
	async assertReadyForMove(projectId: ProjectId, notebookId: NotebookId): Promise<void> {
		const pending = await this.bucket.list({
			prefix: paths.jobDeletionClaimsForNotebook(projectId, notebookId),
			limit: 1,
		});
		if (pending.objects.length > 0)
			throw new ConflictError('Wait for notebook job deletion before moving');
	}

	async copyForMove(source: ProjectId, destination: ProjectId, nid: NotebookId): Promise<void> {
		await this.assertReadyForMove(source, nid);
		const from = paths.project(source).notebook(nid);
		const to = paths.project(destination).notebook(nid);
		await copyMovePrefix(this.bucket, from.jobsPrefix, to.jobsPrefix, {
			include: (key) => key.endsWith('/job.json'),
			transform: (_key, bytes) => moveJson(bytes, (job) => ({ ...job, project_id: destination })),
		});
		await copyMovePrefix(this.bucket, from.jobIndexPrefix, to.jobIndexPrefix);
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly catalog: CatalogService,
		private readonly backgroundWork?: BackgroundWork,
		private readonly metrics: Metrics = noopMetrics,
	) {}

	// Positions avoid disclosing inaccessible notebook and job IDs in sparse-page cursors.
	async scanProjectJobsPage(
		projectId: ProjectId,
		limit: number,
		{
			onlyNotebook,
			position,
			canRead,
		}: {
			onlyNotebook?: NotebookId;
			position?: ProjectJobCursor;
			canRead: (id: NotebookId) => Promise<boolean>;
		},
	) {
		let notebookIndex = position?.notebookIndex ?? 0;
		let jobIndex = position?.jobIndex ?? 0;
		const catalogEntry = position
			? await this.catalog.getPaginationSnapshotEntry(position.snapshotId)
			: await this.catalog.getCurrentSnapshotEntry();
		const project = catalogEntry.byProjectId.get(projectId);
		const notebooks = project && project.status !== 'deleted' ? project.notebooks : [];
		if (position && notebookIndex >= notebooks.length)
			throw new BadRequestError('Invalid pagination cursor');
		const items: IndexedJob[] = [];
		if (onlyNotebook && !(await canRead(onlyNotebook))) return { items, next: null };
		let remaining = limit;
		while (remaining > 0 && notebookIndex < notebooks.length) {
			const notebook = notebooks[notebookIndex];
			const jobs = notebook.jobs ?? [];
			// Denied notebooks cost one slot, even for forged offsets or revoked access.
			if (
				notebook.status !== 'deleted' &&
				!notebook.moving &&
				(jobs.length > 0 || jobIndex > 0) &&
				(onlyNotebook ? notebook.id === onlyNotebook : await canRead(notebook.id))
			) {
				if (jobIndex >= jobs.length) throw new BadRequestError('Invalid pagination cursor');
				const end = Math.min(jobs.length, jobIndex + remaining);
				remaining -= end - jobIndex;
				for (; jobIndex < end; jobIndex++)
					items.push({ projectId, notebookId: notebook.id, entry: jobs[jobIndex] });
				if (jobIndex < jobs.length) break;
			} else {
				remaining--;
			}
			notebookIndex++;
			jobIndex = 0;
		}
		return {
			items,
			next:
				notebookIndex < notebooks.length
					? { snapshotId: catalogEntry.snapshot.snapshot_id, notebookIndex, jobIndex }
					: null,
		};
	}

	private async readListedJob(projectId: ProjectId, notebookId: NotebookId, jobId: JobId) {
		try {
			return await this.getJob(projectId, notebookId, jobId);
		} catch (error) {
			if (error instanceof NotFoundError) return;
			if (!(error instanceof StoredObjectError)) throw error;
			logOperationalError(
				'stored_object_skipped',
				{ operation: 'job.list', object: error.object },
				error,
			);
		}
	}

	async getIndexedJob({ projectId, notebookId, entry }: IndexedJob) {
		const job = await this.readListedJob(projectId, notebookId, entry.id);
		if (!job) return;
		// Legacy entries lack revisions, so compare their schedule fields too.
		if (
			(entry.updated_at !== undefined && job.updated_at !== entry.updated_at) ||
			job.enabled !== entry.enabled ||
			job.schedule?.cron !== entry.schedule?.cron ||
			job.schedule?.timezone !== entry.schedule?.timezone ||
			(await this.isDeleting(job))
		)
			return;
		return job;
	}

	async listJobs(projectId: ProjectId, notebookId: NotebookId): Promise<JobDefinition[]> {
		const jobs: JobDefinition[] = [];
		let after: JobPage['next'] = null;
		do {
			const page = await this.listJobsPage(projectId, notebookId, 500, after ?? undefined);
			jobs.push(...page.items);
			after = page.next;
		} while (after);
		return jobs;
	}

	async listJobsPage(
		projectId: ProjectId,
		notebookId: NotebookId,
		limit: number,
		after?: NonNullable<JobPage['next']>,
	): Promise<JobPage> {
		const nb = paths.project(projectId).notebook(notebookId);
		const items: JobDefinition[] = [];
		let startAfter = after ? nb.jobIndex(after.createdAt, after.jobId) : undefined;
		let hasMore = false;
		while (items.length <= limit) {
			const listed = await this.bucket.list({
				prefix: nb.jobIndexPrefix,
				...(startAfter ? { startAfter } : {}),
				limit: limit + 1 - items.length,
			});
			if (listed.objects.length === 0) break;
			startAfter = listed.objects[listed.objects.length - 1]?.key;
			const refs = listed.objects.flatMap((object) => {
				const name = object.key.slice(nb.jobIndexPrefix.length).replace(/\.json$/, '');
				const separator = name.indexOf('_job-');
				if (separator === -1) return [];
				const createdAt = name.slice(0, separator);
				const candidate = name.slice(separator + 1);
				if (!Number.isFinite(Date.parse(createdAt)) || !JobId.is(candidate)) return [];
				return [{ createdAt, jobId: JobId.parse(candidate) }];
			});
			const page = await mapWithConcurrency(refs, BUCKET_SCAN_CONCURRENCY, ({ jobId }) =>
				this.readListedJob(projectId, notebookId, jobId),
			);
			for (const job of page) {
				if (job) items.push(job);
				if (items.length > limit) break;
			}
			hasMore = items.length > limit || listed.truncated;
			if (items.length > limit || !listed.truncated) break;
		}
		if (items.length > limit) items.pop();
		const last = items[items.length - 1];
		return {
			items,
			next: hasMore && last ? { createdAt: last.created_at, jobId: last.id } : null,
		};
	}

	async getJob(projectId: ProjectId, notebookId: NotebookId, jobId: JobId): Promise<JobDefinition> {
		const key = paths.project(projectId).notebook(notebookId).job(jobId).head;
		const obj = await this.bucket.get(key);
		if (!obj) throw new NotFoundError(`Job ${jobId} not found`);
		const job = await readStoredJobDefinition(obj, key);
		if (job.project_id !== projectId || job.notebook_id !== notebookId || job.id !== jobId) {
			throw new StoredObjectError(key, 'schema_mismatch', {
				issues: [{ path: 'id', code: 'storage_key_mismatch' }],
			});
		}
		return job;
	}

	async createJob(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: CreateJobInput,
		actor: UserId,
		limits: JobLimits = {},
	): Promise<JobDefinition> {
		if (input.schedule) validateJobSchedule(input.schedule);
		validateTimeout(input.timeout_seconds, limits);
		const now = new Date().toISOString();
		const job = JobDefinitionSchema.parse({
			schema_version: CURRENT_JOB_DEFINITION_VERSION,
			id: createJobId(),
			notebook_id: notebookId,
			project_id: projectId,
			name: input.name,
			enabled: input.enabled ?? true,
			consumer_execution: input.consumer_execution ?? false,
			consumer_history: input.consumer_history ?? 'private',
			...(input.schedule ? { schedule: input.schedule } : {}),
			...(input.parameters ? { parameters: input.parameters } : {}),
			...(input.retry ? { retry: input.retry } : {}),
			...(input.timeout_seconds !== undefined ? { timeout_seconds: input.timeout_seconds } : {}),
			concurrency_policy: input.concurrency_policy ?? 'forbid',
			...(input.notifications ? { notifications: input.notifications } : {}),
			created_by: actor,
			created_at: now,
			updated_at: now,
		});
		const nb = paths.project(projectId).notebook(notebookId);
		const key = nb.job(job.id).head;
		const indexKey = nb.jobIndex(job.created_at, job.id);
		await this.bucket.put(key, JSON.stringify(job), { onlyIfNotExists: true });
		try {
			await this.bucket.put(indexKey, '', { onlyIfNotExists: true });
			await this.syncIndex('job.create', actor, job, jobIndexEntry(job), limits.maxPerNotebook);
		} catch (err) {
			if (!(await this.isIndexed(job))) await this.bucket.delete([key, indexKey]).catch(() => {});
			throw err;
		}
		return job;
	}

	async updateJob(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		input: UpdateJobInput,
		actor: UserId,
		expectedVersion?: string,
		limits: JobLimits = {},
	): Promise<JobDefinition> {
		if (input.schedule) validateJobSchedule(input.schedule);
		validateTimeout(input.timeout_seconds ?? undefined, limits);
		const key = paths.project(projectId).notebook(notebookId).job(jobId).head;
		let previous: JobDefinition | undefined;
		const updated = await mutateObject(
			this.bucket,
			key,
			(raw) => parseStoredJobDefinition(raw, key),
			(current) => {
				previous = current;
				assertVersionMatch(current.updated_at, expectedVersion);
				const next: JobDefinition = { ...current };
				if (input.consumer_execution !== undefined)
					next.consumer_execution = input.consumer_execution;
				if (input.consumer_history !== undefined) next.consumer_history = input.consumer_history;
				if (input.name !== undefined) next.name = input.name;
				if (input.enabled !== undefined) next.enabled = input.enabled;
				if (input.concurrency_policy !== undefined)
					next.concurrency_policy = input.concurrency_policy;
				applyOptional(next, 'schedule', input.schedule);
				applyOptional(next, 'parameters', input.parameters);
				applyOptional(next, 'retry', input.retry);
				applyOptional(next, 'timeout_seconds', input.timeout_seconds);
				applyOptional(next, 'notifications', input.notifications);
				next.updated_at = nextIsoTimestamp(current.updated_at, new Date().toISOString());
				return JobDefinitionSchema.parse(next);
			},
			{ notFound: () => new NotFoundError(`Job ${jobId} not found`) },
		);
		try {
			await this.syncIndex('job.update', actor, updated, jobIndexEntry(updated));
		} catch (err) {
			const prior = previous;
			if (prior && !(await this.isIndexed(updated))) {
				const rollback = await mutateObjectWithOutcome(
					this.bucket,
					key,
					(raw) => parseStoredJobDefinition(raw, key),
					(current) => (current.updated_at === updated.updated_at ? prior : null),
				).catch((rollbackError: unknown) => {
					logOperationalError(
						'job_update_rollback_failed',
						{ operation: 'job.update.rollback', object: key },
						rollbackError,
					);
					return null;
				});
				if (rollback?.written) {
					await this.syncIndex('job.update.rollback', actor, prior, jobIndexEntry(prior)).catch(
						(rollbackError: unknown) => {
							logOperationalError(
								'job_update_index_rollback_failed',
								{ operation: 'job.update.index.rollback', object: key },
								rollbackError,
							);
						},
					);
				} else {
					// The head kept the update, so the scheduler ignores it until the index catches up.
					await deferOrAwait(
						this.backgroundWork,
						'job.index_republish',
						async () => this.republishIndex(await this.getJob(projectId, notebookId, jobId)),
						this.metrics,
						{ project_id: projectId, notebook_id: notebookId, job_id: jobId },
					);
				}
			}
			throw err;
		}
		return updated;
	}

	async beginDelete(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		actor: UserId,
		expectedVersion?: string,
	): Promise<JobDefinition> {
		const job = await this.getJob(projectId, notebookId, jobId);
		assertVersionMatch(job.updated_at, expectedVersion);
		await putIfAbsent(
			this.bucket,
			paths.jobDeletionClaim(projectId, notebookId, jobId),
			new Date().toISOString(),
		);
		await this.bucket.delete(
			paths.project(projectId).notebook(notebookId).jobIndex(job.created_at, job.id),
		);
		await this.syncIndex('job.delete', actor, job, null);
		return job;
	}

	async isDeleting(
		job: Pick<JobDefinition, 'project_id' | 'notebook_id' | 'id'>,
	): Promise<boolean> {
		return (
			(await this.bucket.head(paths.jobDeletionClaim(job.project_id, job.notebook_id, job.id))) !==
			null
		);
	}

	async finishDelete(projectId: ProjectId, notebookId: NotebookId, jobId: JobId): Promise<void> {
		const job = paths.project(projectId).notebook(notebookId).job(jobId);
		const subordinate = (await listAllKeys(this.bucket, job.base)).filter(
			(key) => key !== job.head,
		);
		if (subordinate.length > 0) await this.bucket.delete(subordinate);
		try {
			await this.bucket.delete(job.head);
		} catch (error) {
			// A lost acknowledgement can leave no head for the delete route to retry.
			if (await this.bucket.head(job.head)) throw error;
		}
		await this.bucket.delete(paths.jobDeletionClaim(projectId, notebookId, jobId));
	}

	/**
	 * Publishes a head whose index entry was lost after the head write. The head and deletion
	 * checks run inside the snapshot CAS, so a concurrent update or delete wins.
	 */
	async republishIndex(job: JobDefinition): Promise<void> {
		const key = paths.project(job.project_id).notebook(job.notebook_id).job(job.id).head;
		await this.syncIndex(
			'job.index.republish',
			SYSTEM_ACTOR,
			job,
			jobIndexEntry(job),
			undefined,
			async () => {
				if (await this.isDeleting(job)) return true;
				const head = await this.bucket.get(key);
				return !head || (await readStoredJobDefinition(head, key)).updated_at !== job.updated_at;
			},
		);
	}

	// The catalog CAS can commit even when the caller loses its response.
	private async isIndexed(job: JobDefinition): Promise<boolean> {
		const notebook = await this.catalog.findNotebookEntry(job.project_id, job.notebook_id);
		const entry = notebook?.jobs?.find((candidate) => candidate.id === job.id);
		return !!entry && (entry.updated_at ?? '') >= job.updated_at;
	}

	private async syncIndex(
		operation: string,
		actor: UserId,
		job: JobDefinition,
		entry: SnapshotJobEntry | null,
		maxPerNotebook?: number,
		skip?: () => Promise<boolean>,
	): Promise<void> {
		await this.catalog.updateNotebookEntry(
			operation,
			actor,
			job.project_id,
			job.notebook_id,
			async (notebook) => {
				if (await skip?.()) return { jobs: notebook.jobs };
				const current = (notebook.jobs ?? []).find((candidate) => candidate.id === job.id);
				if (
					entry &&
					current?.updated_at &&
					current.updated_at.localeCompare(entry.updated_at ?? '') > 0
				) {
					return { jobs: notebook.jobs };
				}
				const others = (notebook.jobs ?? []).filter((candidate) => candidate.id !== job.id);
				if (entry && !current && maxPerNotebook !== undefined && others.length >= maxPerNotebook) {
					throw new ResourceExhaustedError(
						`Job limit reached for this notebook (${maxPerNotebook}). Delete a job before creating another.`,
					);
				}
				return { jobs: entry ? [...others, entry] : others };
			},
			undefined,
			{ project_id: job.project_id, notebook_id: job.notebook_id, job_id: job.id },
		);
	}
}

function applyOptional<
	K extends 'schedule' | 'parameters' | 'retry' | 'timeout_seconds' | 'notifications',
>(target: JobDefinition, key: K, value: JobDefinition[K] | null | undefined): void {
	if (value === undefined) return;
	if (value === null) delete target[key];
	else target[key] = value;
}
