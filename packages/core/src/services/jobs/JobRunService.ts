import { sameBytes } from '../content/supportingFiles';
import { inspectCapture } from './jobCapture';
import type { CaptureKind } from './jobCapture';
import { createRunCredential, hashRunCredential, parseRunCredential } from './runCredential';
import { readRetentionCursor, writeRetentionCursor } from '../catalog/retentionCursor';
import type { RetentionCursor } from '../catalog/retentionCursor';
import { encodeTime } from 'ulidx';
import { readNotebookMove } from '../content/notebookMoveRecord';
import { copyMovePrefix, moveJson } from '../content/moveObjects';
import type { Bucket } from '../../ports/bucket';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { forEachConcurrentUntilFailure } from '../../async';
import { Millis, sleep } from '../../duration';
import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	NotFoundError,
	UnavailableError,
} from '../../errors';
import { createRunId, JobId, NotebookId, ProjectId, RunId } from '../../ids';
import type { UserId, VersionId } from '../../ids';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import type { JobPaths, JobRunPaths } from '../../paths';
import {
	CURRENT_JOB_RUN_VERSION,
	normalizeJobParameters,
	JOB_CAPTURE_KINDS,
	JobCaptureUploadSchema,
	JobOccurrenceSchema,
	JobRunMarkerSchema,
	JobRunSchema,
	MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES,
	RunDiagnosticSummarySchema,
	RunMetadataSchema,
	RunMetadataPatchSchema,
	RunStopBodySchema,
	ProjectRunIndexSchema,
	parseStoredJobRun,
	readStored,
	readStoredJson,
	StoredObjectError,
} from '../../schema';
import type {
	JobCaptureUpload,
	ProjectRunIndex,
	JobDefinition,
	JobOccurrence,
	JobParameters,
	JobRun,
	JobRunMarker,
	RunError,
	RunTrigger,
	RunTags,
} from '../../schema';
import {
	acquireSingletonClaim,
	mutateObjectWithOutcome,
	putIfAbsent,
	releaseSingletonClaim,
	withCasRetry,
} from '../catalog/cas';
import {
	deleteByPrefix,
	iterateBucketPages,
	listAllKeys,
	listAllPrefixes,
	scanBucketRecords,
} from '../catalog/storage';
import { occurrenceKey, occurrenceKeyToInstant } from './cron';
import { isTerminalRunStatus, nextRunStatus } from './runState';
import type { RunEvent } from './runState';

function captureKind(key: string) {
	return JOB_CAPTURE_KINDS.find((name) => key.endsWith(`/${name}.ndjson`));
}

function assertRunKey(key: string, expected: string) {
	if (key !== expected)
		throw new StoredObjectError(key, 'schema_mismatch', {
			issues: [{ path: 'run_id', code: 'storage_key_mismatch' }],
		});
}

export interface EnqueueRunInput {
	job: JobDefinition;
	trigger: RunTrigger;
	triggeredBy?: UserId;
	scheduledFor?: string;
	parameters?: JobParameters;
	tags?: RunTags;
	metadata?: JobRun['metadata'];
	sourceVersionId?: VersionId;
	timeoutSeconds: number;
	attempt?: number;
	retryOf?: RunId;
	eligibleAt?: string;
	/** Reuse a pre-assigned id (the occurrence claim names the run before it exists). */
	runId?: RunId;
}

type JobRef = Pick<JobDefinition, 'project_id' | 'notebook_id' | 'id'>;

function jobRefForRun({ project_id, notebook_id, job_id }: JobRunMarker | JobRun): JobRef {
	return { project_id, notebook_id, id: job_id };
}

export interface ActiveRun {
	marker: JobRunMarker;
	/** Null when the marker outlived (or preceded) its record. */
	run: JobRun | null;
}

export interface ActiveRunSnapshot {
	entries: ActiveRun[];
	complete: boolean;
}

export interface RunOutputs {
	html?: string;
	logs?: string;
}

export interface CancelledRuns {
	runs: JobRun[];
	sandboxIds: string[];
}

export interface RunPage {
	items: JobRun[];
	nextRunId: RunId | null;
}

/**
 * How long a marker may exist without its run record before it is treated as
 * a crashed enqueue and dropped: the marker is written first, so a fresh
 * marker's record may still be on its way.
 */
export const DANGLING_MARKER_GRACE_MS = Millis.minutes(10);
const CAPTURE_UPLOAD_GRACE_MS = Millis.days(7);
const JOB_OPERATION_TTL_MS = Millis.seconds(30);
const JOB_OPERATION_WAIT_ATTEMPTS = 200;
const JOB_OPERATION_WAIT_MS = 25;

function parseOperationHolder(raw: unknown): string | null {
	if (!raw || typeof raw !== 'object' || !('holder' in raw)) {
		throw new Error('Invalid job operation claim');
	}
	const value = raw.holder;
	if (value !== null && typeof value !== 'string') {
		throw new Error('Invalid job operation claim holder');
	}
	return value;
}

function isOperationHolderLive(holder: string): boolean {
	const expires = Number(holder.slice(0, holder.indexOf(':')));
	return Number.isFinite(expires) && expires > Date.now();
}

// An absent claim has never changed. A held or legacy claim cannot validate an active-run scan.
function releasedOperation(raw: unknown): string | undefined {
	return raw &&
		typeof raw === 'object' &&
		'holder' in raw &&
		raw.holder === null &&
		'last_operation' in raw &&
		typeof raw.last_operation === 'string'
		? raw.last_operation
		: undefined;
}

function operationHolderToken(holder: string): string {
	return holder.slice(holder.indexOf(':') + 1);
}

/**
 * Owner of every run record (`runs/{rid}/run.json`, ETag CAS), occurrence
 * claim, immutable history entry, and active marker. Terminal runs are never
 * rewritten.
 */
export class JobRunService {
	async copyForMove(source: ProjectId, destination: ProjectId, nid: NotebookId): Promise<void> {
		const prefix = paths.project(source).notebook(nid).jobsPrefix;
		await copyMovePrefix(this.bucket, prefix, paths.project(destination).notebook(nid).jobsPrefix, {
			include: async (key) => {
				if (key.endsWith('/job.json')) return false;
				const kind = captureKind(key);
				if (!kind) return true;
				const record = `${prefix}${key.slice(0, key.lastIndexOf('/'))}/run.json`;
				return (await this.captureState(record, kind)) === 'published';
			},
			transform: (key, bytes) =>
				key.endsWith('/run.json')
					? moveJson(bytes, (run) => ({ ...run, project_id: destination }))
					: bytes,
		});
		const locators = await this.listProjectRunIndexs(destination, nid);
		await mapWithConcurrency(locators, BUCKET_SCAN_CONCURRENCY, (locator) =>
			this.putLocator(destination, locator),
		);
	}

	/**
	 * Drops the source's released or expired operation claims once a moved notebook has left it.
	 * A live claim stays with its holder: deleting it would admit a second holder for the job.
	 */
	async finishMove(source: ProjectId, nid: NotebookId, bucket = this.bucket): Promise<void> {
		const idle: string[] = [];
		for (const key of await listAllKeys(bucket, paths.jobOperationClaimsForNotebook(source, nid))) {
			const object = await bucket.get(key);
			if (!object) continue;
			let holder: string | null = null;
			try {
				holder = parseOperationHolder(await object.json());
			} catch {
				// A corrupt claim is stale; acquisition replaces it the same way.
			}
			if (!holder || !isOperationHolderLive(holder)) idle.push(key);
		}
		if (idle.length > 0) await bucket.delete(idle);
		await this.deleteProjectLocators(source, nid, undefined, bucket);
	}

	/** Must run before the per-job run index it derives from is deleted. */
	async deleteProjectLocators(
		pid: ProjectId,
		nid: NotebookId,
		jid?: JobId,
		bucket = this.bucket,
	): Promise<void> {
		const locators = await this.listProjectRunIndexs(pid, nid, jid);
		if (locators.length > 0)
			await bucket.delete(locators.map((locator) => paths.project(pid).runIndex(locator.run_id)));
	}

	/** Project locators share their file names with per-job history entries, so no record is read. */
	private async listProjectRunIndexs(
		pid: ProjectId,
		nid: NotebookId,
		jid?: JobId,
	): Promise<ProjectRunIndex[]> {
		const notebook = paths.project(pid).notebook(nid);
		const jobIds = jid
			? [jid]
			: (await listAllPrefixes(this.bucket, notebook.jobsPrefix))
					.map((prefix) => prefix.slice(notebook.jobsPrefix.length).replace(/\/$/, ''))
					.filter((id) => JobId.is(id));
		const locators: ProjectRunIndex[] = [];
		for (const job_id of jobIds) {
			const prefix = notebook.job(job_id).runIndexPrefix;
			for (const key of await listAllKeys(this.bucket, prefix)) {
				const run_id = this.runIdFromIndex(prefix, key);
				if (run_id) locators.push({ notebook_id: nid, job_id, run_id });
			}
		}
		return locators;
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly metrics: Metrics = noopMetrics,
	) {}

	private runPaths(run: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>) {
		return paths.project(run.project_id).notebook(run.notebook_id).job(run.job_id).run(run.run_id);
	}

	private parseRunRecord(raw: unknown, key: string): JobRun {
		const run = parseStoredJobRun(raw, key);
		assertRunKey(key, this.runPaths(run).record);
		return run;
	}

	private async readRunRecord(body: { json(): Promise<unknown> }, key: string): Promise<JobRun> {
		return this.parseRunRecord(await readStoredJson(body, key), key);
	}

	private async loadRun(key: string): Promise<JobRun | null> {
		const object = await this.bucket.get(key);
		return object ? this.readRunRecord(object, key) : null;
	}

	async lastJobOperation(
		pid: ProjectId,
		nid: NotebookId,
		jid: JobId,
	): Promise<string | null | undefined> {
		const object = await this.bucket.get(paths.jobOperationClaim(pid, nid, jid));
		return object ? releasedOperation(await object.json()) : null;
	}

	async withJobMutation<T>(
		job: JobRef,
		work: (previousOperation?: string | null) => Promise<T>,
	): Promise<T> {
		const key = paths.jobOperationClaim(job.project_id, job.notebook_id, job.id);
		const token = createRunId();
		let holder = `${Date.now() + JOB_OPERATION_TTL_MS}:${token}`;
		let previousOperation: string | null | undefined = null;
		const claim = {
			bucket: this.bucket,
			key,
			serialize: (value: string | null) =>
				JSON.stringify(
					value === null ? { holder: null, last_operation: token } : { holder: value },
				),
			parseHolder: (raw: unknown) => {
				previousOperation = releasedOperation(raw);
				return parseOperationHolder(raw);
			},
			isHolderLive: async (value: string) => isOperationHolderLive(value),
		};
		for (let attempt = 0; attempt < JOB_OPERATION_WAIT_ATTEMPTS; attempt++) {
			const acquired = await acquireSingletonClaim(claim, holder);
			if (acquired.acquired) {
				let renewalInFlight: Promise<void> | undefined;
				let leaseLost = false;
				const renew = () => {
					if (renewalInFlight) return renewalInFlight;
					const pending = this.renewJobMutationClaim(key, token)
						.then((renewed) => {
							if (renewed) holder = renewed;
							else leaseLost = true;
						})
						.catch((err: unknown) => {
							leaseLost = true;
							logOperationalError(
								'job_operation_renew_failed',
								{ operation: 'job.operation.renew', object: key },
								err,
							);
						});
					const tracked = pending.finally(() => {
						if (renewalInFlight === tracked) renewalInFlight = undefined;
					});
					renewalInFlight = tracked;
					return tracked;
				};
				const renewalTimer = setInterval(() => {
					void renew();
				}, JOB_OPERATION_TTL_MS / 3);
				try {
					const result = await work(previousOperation);
					if (leaseLost) throw new UnavailableError('Job mutation lease was lost');
					return result;
				} finally {
					clearInterval(renewalTimer);
					await renewalInFlight;
					await releaseSingletonClaim(claim, holder);
				}
			}
			await sleep(JOB_OPERATION_WAIT_MS);
		}
		throw new UnavailableError('Job is busy; retry the operation');
	}

	private async renewJobMutationClaim(key: string, token: string): Promise<string | null> {
		return withCasRetry(this.bucket, async (cas) => {
			const existing = await this.bucket.get(key);
			if (!existing) return null;
			const current = parseOperationHolder(await existing.json());
			if (!current || operationHolderToken(current) !== token) return null;
			const renewed = `${Date.now() + JOB_OPERATION_TTL_MS}:${token}`;
			await cas.put(key, JSON.stringify({ holder: renewed }), {
				onlyIfEtagMatches: existing.etag,
			});
			return renewed;
		});
	}

	/**
	 * Write a `queued` run. The marker lands first, then the record — both
	 * create-if-absent, so a repeated enqueue for the same id (an occurrence repair
	 * after a crash) converges on the record that exists.
	 */
	async enqueue(input: EnqueueRunInput): Promise<JobRun> {
		const runId = input.runId ?? createRunId();
		const now = new Date().toISOString();
		const { job } = input;
		// Retries keep the original inputs, even an empty map, across edits to defaults and rules.
		const parameters = input.parameters ?? (input.retryOf ? undefined : job.parameters);
		const run = JobRunSchema.parse({
			schema_version: CURRENT_JOB_RUN_VERSION,
			run_id: runId,
			job_id: job.id,
			notebook_id: job.notebook_id,
			project_id: job.project_id,
			status: 'queued',
			trigger: input.trigger,
			tags: input.tags,
			metadata: input.metadata,
			initial_metadata: input.metadata,
			...(input.triggeredBy ? { triggered_by: input.triggeredBy } : {}),
			...(input.scheduledFor ? { scheduled_for: input.scheduledFor } : {}),
			...(input.sourceVersionId ? { source_version_id: input.sourceVersionId } : {}),
			...(parameters && Object.keys(parameters).length > 0 ? { parameters } : {}),
			attempt: input.attempt ?? 1,
			...(input.retryOf ? { retry_of: input.retryOf } : {}),
			timeout_seconds: input.timeoutSeconds,
			queued_at: now,
			...(input.eligibleAt ? { eligible_at: input.eligibleAt } : {}),
		});
		if (!input.retryOf && job.parameter_schema) {
			const normalized = normalizeJobParameters(job.parameter_schema, run.parameters);
			if (normalized !== undefined) run.parameters = normalized;
		}
		const result = await this.createRun(run);
		if (result.created) this.metrics.increment('jobs.runs.enqueued', 1, { trigger: input.trigger });
		return result.run;
	}

	/** A terminal-at-birth record for a scheduled fire the concurrency policy declined. */
	async writeSkipped(
		input: Omit<EnqueueRunInput, 'trigger' | 'triggeredBy'> & { reason: RunError },
	): Promise<JobRun> {
		const runId = input.runId ?? createRunId();
		const now = new Date().toISOString();
		const { job } = input;
		const run = JobRunSchema.parse({
			schema_version: CURRENT_JOB_RUN_VERSION,
			run_id: runId,
			job_id: job.id,
			notebook_id: job.notebook_id,
			project_id: job.project_id,
			status: 'skipped',
			trigger: 'schedule',
			...(input.scheduledFor ? { scheduled_for: input.scheduledFor } : {}),
			...(input.sourceVersionId ? { source_version_id: input.sourceVersionId } : {}),
			attempt: 1,
			timeout_seconds: input.timeoutSeconds,
			queued_at: now,
			finished_at: now,
			error: input.reason,
		});
		const result = await this.createRun(run);
		if (result.created) this.metrics.increment('jobs.runs.skipped');
		return result.run;
	}

	private async createRun(run: JobRun): Promise<{ run: JobRun; created: boolean }> {
		const { project_id: pid, notebook_id: nid, job_id: jid, run_id: rid } = run;
		const marker: JobRunMarker = {
			project_id: pid,
			notebook_id: nid,
			job_id: jid,
			run_id: rid,
			continuation_run_id: createRunId(),
			created_at: run.queued_at,
		};
		await putIfAbsent(this.bucket, paths.jobRunMarker(pid, rid), JSON.stringify(marker));
		const job = paths.project(pid).notebook(nid).job(jid);
		await putIfAbsent(this.bucket, job.runIndex(rid), '');
		const created = await putIfAbsent(this.bucket, job.run(rid).record, JSON.stringify(run));
		const persisted = created ? run : await this.getRun(pid, nid, jid, rid);
		// Acceptance is durable already; the marker keeps failed indexing retryable.
		try {
			await this.publishProjectRun(persisted);
		} catch (error) {
			logOperationalError(
				'job_run_index_publish_failed',
				{ operation: 'job.run.index', run_id: rid },
				error,
			);
		}
		return { run: persisted, created };
	}

	async migrateProjectRunIndexEntry(key: string, signal?: AbortSignal): Promise<void> {
		if (!/^projects\/[^/]+\/notebooks\/[^/]+\/jobs\/[^/]+\/runs\/[^/]+\/run\.json$/.test(key))
			return;
		signal?.throwIfAborted();
		const object = await this.bucket.get(key);
		if (!object) return;
		let run: JobRun;
		try {
			run = await this.readRunRecord(object, key);
		} catch (error) {
			if (!(error instanceof StoredObjectError)) throw error;
			// A deterministic failure would otherwise wedge the one-time migration on this batch.
			this.skipStoredObject('job.run.index.migrate', key, error);
			return;
		}
		signal?.throwIfAborted();
		await this.publishProjectRun(run);
	}

	async publishProjectRun(run: JobRun): Promise<void> {
		await this.putLocator(run.project_id, ProjectRunIndexSchema.parse(run));
	}

	private async putLocator(pid: ProjectId, locator: ProjectRunIndex): Promise<void> {
		await putIfAbsent(
			this.bucket,
			paths.project(pid).runIndex(locator.run_id),
			JSON.stringify(locator),
		);
	}

	private skipStoredObject(operation: string, key: string, error: unknown): null {
		logOperationalError('stored_object_skipped', { operation, object: key }, error);
		return null;
	}

	async listProjectRunsPage(
		pid: ProjectId,
		limit: number,
		after?: RunId,
		tag?: { key: string; value: string },
	): Promise<RunPage> {
		const project = paths.project(pid);
		const page = await this.readHistoryPage(
			project.runIndexPrefix,
			limit,
			after ? project.runIndex(after) : undefined,
			async (key, rid) => {
				const object = await this.bucket.get(key);
				if (!object) return null;
				// One bad locator must not fail the page for every reader of the project.
				let ref: ProjectRunIndex;
				try {
					ref = await readStored(ProjectRunIndexSchema, object, key);
				} catch (error) {
					if (!(error instanceof StoredObjectError)) throw error;
					return this.skipStoredObject('job.run.list', key, error);
				}
				if (ref.run_id !== rid)
					return this.skipStoredObject(
						'job.run.list',
						key,
						new Error('Invalid project run locator'),
					);
				return this.readHistoryRun({ ...ref, project_id: pid });
			},
		);
		return {
			...page,
			items: tag
				? page.items.filter(
						(run) =>
							run.tags && Object.hasOwn(run.tags, tag.key) && run.tags[tag.key] === tag.value,
					)
				: page.items,
		};
	}

	async backfillProjectRuns(job: JobDefinition, limit: number, after?: RunId): Promise<RunPage> {
		const source = paths.project(job.project_id).notebook(job.notebook_id).job(job.id);
		const page = await this.readHistoryPage(
			source.runIndexPrefix,
			limit,
			after ? source.runIndex(after) : undefined,
			(_key, rid) =>
				this.readHistoryRun({
					project_id: job.project_id,
					notebook_id: job.notebook_id,
					job_id: job.id,
					run_id: rid,
				}),
		);
		await mapWithConcurrency(page.items, BUCKET_SCAN_CONCURRENCY, (run) =>
			this.publishProjectRun(run),
		);
		return page;
	}

	private async readHistoryRun(
		ref: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>,
	): Promise<JobRun | null> {
		const key = this.runPaths(ref).record;
		const object = await this.bucket.get(key);
		if (!object) return null;
		try {
			return await this.readRunRecord(object, key);
		} catch (error) {
			return this.skipStoredObject('job.run.list', key, error);
		}
	}

	private async readHistoryPage(
		prefix: string,
		limit: number,
		startAfter: string | undefined,
		read: (key: string, rid: RunId) => Promise<JobRun | null>,
	): Promise<RunPage> {
		const listed = await this.bucket.list({
			prefix,
			limit: Math.max(1, Math.min(500, limit)),
			...(startAfter ? { startAfter } : {}),
		});
		const ids = listed.objects.map(({ key }) => {
			const rid = this.runIdFromIndex(prefix, key);
			if (!rid) throw new Error('Invalid run history index');
			return rid;
		});
		const runs = await mapWithConcurrency(listed.objects, BUCKET_SCAN_CONCURRENCY, (entry, index) =>
			read(entry.key, ids[index]),
		);
		return {
			items: runs.filter((run) => run !== null),
			nextRunId: listed.truncated && ids.length > 0 ? ids[ids.length - 1] : null,
		};
	}

	async getRun(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		runId: RunId,
	): Promise<JobRun> {
		const key = paths.project(projectId).notebook(notebookId).job(jobId).run(runId).record;
		const run = await this.loadRun(key);
		if (!run) throw new NotFoundError(`Run ${runId} not found`);
		return run;
	}

	async runExists(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		runId: RunId,
	): Promise<boolean> {
		const key = paths.project(projectId).notebook(notebookId).job(jobId).run(runId).record;
		return (await this.bucket.head(key)) !== null;
	}

	async listRuns(projectId: ProjectId, notebookId: NotebookId, jobId: JobId): Promise<JobRun[]> {
		const runs: JobRun[] = [];
		for await (const run of this.iterateRuns(projectId, notebookId, jobId)) runs.push(run);
		return runs;
	}

	private async *iterateRuns(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		afterRunId?: RunId,
	): AsyncGenerator<JobRun> {
		let cursor = afterRunId;
		do {
			const page = await this.listRunsPage(projectId, notebookId, jobId, 500, cursor);
			yield* page.items;
			cursor = page.nextRunId ?? undefined;
		} while (cursor);
	}

	/** Scan at most limit index entries. Empty pages can carry a continuation. */
	async scanRunsPage(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		limit: number,
		afterRunId?: RunId,
	): Promise<RunPage> {
		const job = paths.project(projectId).notebook(notebookId).job(jobId);
		return this.readHistoryPage(
			job.runIndexPrefix,
			limit,
			afterRunId ? job.runIndex(afterRunId) : undefined,
			(_key, run_id) =>
				this.readHistoryRun({
					project_id: projectId,
					notebook_id: notebookId,
					job_id: jobId,
					run_id,
				}),
		);
	}

	async listRunsPage(
		projectId: ProjectId,
		notebookId: NotebookId,
		jobId: JobId,
		limit: number,
		afterRunId?: RunId,
	): Promise<RunPage> {
		const job = paths.project(projectId).notebook(notebookId).job(jobId);
		const items: JobRun[] = [];
		let startAfter = afterRunId ? job.runIndex(afterRunId) : undefined;
		let hasMore = false;
		while (items.length <= limit) {
			const listed = await this.bucket.list({
				prefix: job.runIndexPrefix,
				...(startAfter ? { startAfter } : {}),
				limit: limit + 1 - items.length,
			});
			if (listed.objects.length === 0) break;
			startAfter = listed.objects[listed.objects.length - 1]?.key;
			const page = await mapWithConcurrency(
				listed.objects,
				BUCKET_SCAN_CONCURRENCY,
				async (index) => {
					const runId = this.runIdFromIndex(job.runIndexPrefix, index.key);
					if (!runId) return;
					const recordKey = job.run(runId).record;
					const record = await this.bucket.get(recordKey);
					if (!record) return;
					try {
						return await this.readRunRecord(record, recordKey);
					} catch (err) {
						logOperationalError(
							'stored_object_skipped',
							{ operation: 'job.run.list', object: recordKey },
							err,
						);
					}
				},
			);
			for (const run of page) {
				if (run) items.push(run);
				if (items.length > limit) break;
			}
			hasMore = items.length > limit || listed.truncated;
			if (items.length > limit || !listed.truncated) break;
		}
		if (items.length > limit) items.pop();
		return {
			items,
			nextRunId: hasMore && items.length > 0 ? items[items.length - 1].run_id : null,
		};
	}

	private runIdFromIndex(prefix: string, key: string): RunId | null {
		const reversed = key.slice(prefix.length).replace(/\.json$/, '');
		if (reversed.length !== 26) return null;
		const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
		const body = Array.from(reversed, (char) => alphabet[31 - alphabet.indexOf(char)]).join('');
		const candidate = `run_${body}`;
		return RunId.is(candidate) ? candidate : null;
	}

	/**
	 * Apply one FSM event as an ETag CAS. `transitioned: false` means the edge was
	 * illegal against the fresh record (e.g. a cancel already landed); the caller
	 * then acts on the returned record. Terminal transitions retain the marker
	 * until finalization finishes.
	 */
	async transition(
		ref: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>,
		event: RunEvent,
		patch: (run: JobRun) => Partial<JobRun> = () => ({}),
	): Promise<{ run: JobRun; transitioned: boolean }> {
		const outcome = await this.updateRun(ref, (current) => {
			const next = nextRunStatus(current.status, event);
			if (next === null) return null;
			const status = current.stop_request && isTerminalRunStatus(next) ? 'cancelled' : next;
			const update = patch(current);
			if (Object.hasOwn(update, 'tags')) throw new Error('Run tags are immutable');
			if (Object.hasOwn(update, 'diagnostic_summary'))
				throw new Error('Use the diagnostic summary update operation');
			if (Object.hasOwn(update, 'metadata') || Object.hasOwn(update, 'initial_metadata'))
				throw new Error('Use the metadata update operation');
			return {
				...current,
				...update,
				status,
				...(status === 'cancelled' && current.stop_request && event !== 'cancel'
					? { cancelled_by: current.stop_request.requested_by }
					: {}),
			};
		});
		if (outcome.transitioned) {
			this.metrics.increment('jobs.runs.transition', 1, { event, status: outcome.run.status });
		}
		return outcome;
	}

	private async updateRun(
		ref: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>,
		update: (current: JobRun) => JobRun | null,
	) {
		const key = this.runPaths(ref).record;
		const result = await mutateObjectWithOutcome(
			this.bucket,
			key,
			(raw) => this.parseRunRecord(raw, key),
			(current) => {
				const value = update(current);
				return value ? JobRunSchema.parse(value) : null;
			},
			{
				notFound: () => new NotFoundError(`Run ${ref.run_id} not found`),
				onConflict: () => this.metrics.increment('jobs.runs.cas.conflict'),
				onExhausted: () => this.metrics.increment('jobs.runs.cas.exhausted'),
			},
		);
		return { run: result.value, transitioned: result.written };
	}

	private assertExecutionWritable(current: JobRun, field: string) {
		const now = Date.now();
		if (
			isTerminalRunStatus(current.status) ||
			(current.deadline_at && Date.parse(current.deadline_at) <= now) ||
			(current.stop_request && Date.parse(current.stop_request.deadline_at) <= now)
		)
			throw new ConflictError(`Run no longer accepts ${field}`);
	}

	async setDiagnosticSummary(ref: JobRun, summary: unknown): Promise<JobRun> {
		const parsed = RunDiagnosticSummarySchema.safeParse(summary);
		if (!parsed.success)
			throw new BadRequestError(
				`Expected nonblank plain text up to ${MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES} UTF-8 bytes`,
			);
		const { run } = await this.updateRun(ref, (current) => {
			if (
				current.attempt !== ref.attempt ||
				current.execution_credential_hash !== ref.execution_credential_hash
			)
				throw new ForbiddenError('Invalid run credential');
			this.assertExecutionWritable(current, 'diagnostic summaries');
			return { ...current, diagnostic_summary: parsed.data };
		});
		return run;
	}

	async patchMetadata(ref: JobRun, patch: unknown): Promise<JobRun> {
		const parsed = RunMetadataPatchSchema.safeParse(patch);
		if (!parsed.success) throw new BadRequestError('Invalid metadata patch');
		const { run } = await this.updateRun(ref, (current) => {
			this.assertExecutionWritable(current, 'metadata');
			const metadata = { ...current.metadata, ...parsed.data };
			for (const key of Object.keys(metadata)) {
				if (metadata[key] === null) delete metadata[key];
			}
			const bounded = RunMetadataSchema.safeParse(metadata);
			if (!bounded.success) throw new BadRequestError('Metadata exceeds its bounds');
			return { ...current, metadata: bounded.data };
		});
		return run;
	}

	async requestStop(ref: JobRun, by: UserId, graceSeconds?: number) {
		if (!RunStopBodySchema.safeParse({ grace_seconds: graceSeconds }).success)
			throw new BadRequestError('Grace must be an integer from 1 to 300 seconds');
		if (graceSeconds === undefined) return this.cancel(ref, by);
		return this.updateRun(ref, (current) => {
			if (isTerminalRunStatus(current.status) || current.stop_request) return null;
			const now = Date.now();
			if (current.status !== 'running')
				return {
					...current,
					status: 'cancelled',
					cancelled_by: by,
					finished_at: new Date(now).toISOString(),
				};

			const deadline = Math.min(
				now + graceSeconds * 1000,
				current.deadline_at ? Date.parse(current.deadline_at) : Infinity,
			);
			return {
				...current,
				stop_request: {
					requested_by: by,
					requested_at: new Date(now).toISOString(),
					deadline_at: new Date(deadline).toISOString(),
				},
			};
		});
	}

	async acknowledgeStop(ref: JobRun): Promise<JobRun> {
		const { run } = await this.updateRun(ref, (current) => {
			if (isTerminalRunStatus(current.status)) return null;
			if (!current.stop_request) throw new ConflictError('No stop was requested');
			const now = Date.now();
			const finishedAt = new Date(now).toISOString();
			const stopRequest = { ...current.stop_request };
			if (now < Date.parse(stopRequest.deadline_at)) stopRequest.acknowledged_at = finishedAt;
			return {
				...current,
				status: 'cancelled',
				cancelled_by: stopRequest.requested_by,
				finished_at: finishedAt,
				stop_request: stopRequest,
			};
		});
		return run;
	}

	async issueExecutionCredential(ref: JobRun): Promise<string> {
		const token = createRunCredential(ref);
		const hash = await hashRunCredential(token);
		await this.updateRun(ref, (current) => {
			if (current.status !== 'provisioning' || current.execution_credential_hash)
				throw new ConflictError('Run credential already issued or execution ended');
			return { ...current, execution_credential_hash: hash };
		});
		return token;
	}

	async authenticateExecution(token: string): Promise<JobRun> {
		const claims = parseRunCredential(token);
		if (!claims) throw new ForbiddenError('Invalid run credential');
		const run = await this.getRun(
			claims.project_id,
			claims.notebook_id,
			claims.job_id,
			claims.run_id,
		);
		if (
			run.attempt !== claims.attempt ||
			run.execution_credential_hash !== (await hashRunCredential(token)) ||
			!run.deadline_at ||
			Date.parse(run.deadline_at) <= Date.now()
		)
			throw new ForbiddenError('Invalid or expired run credential');
		return run;
	}

	async cancel(
		ref: Pick<JobRun, 'project_id' | 'notebook_id' | 'job_id' | 'run_id'>,
		by: UserId,
	): Promise<{ run: JobRun; transitioned: boolean }> {
		return this.transition(ref, 'cancel', () => ({
			finished_at: new Date().toISOString(),
			cancelled_by: by,
		}));
	}

	/**
	 * Claim a scheduled occurrence. Exactly one concurrent claimer wins the
	 * create-if-absent PUT; losers get the standing claim (or null when it vanished
	 * underneath them), so they can repair a run record a crash never wrote.
	 */
	async claimOccurrence(
		job: JobRef,
		occurrenceKey: string,
		runId: RunId,
		firedAt: string,
		outcome: JobOccurrence['outcome'] = 'run',
	): Promise<{ claimed: true } | { claimed: false; existing: JobOccurrence | null }> {
		const key = paths
			.project(job.project_id)
			.notebook(job.notebook_id)
			.job(job.id)
			.occurrence(occurrenceKey);
		const occurrence: JobOccurrence = { run_id: runId, fired_at: firedAt, outcome };
		if (
			!(await this.bucket.head(key)) &&
			(await putIfAbsent(this.bucket, key, JSON.stringify(occurrence)))
		)
			return { claimed: true };
		return { claimed: false, existing: await this.readOccurrence(key) };
	}

	private async readOccurrence(key: string): Promise<JobOccurrence | null> {
		const existing = await this.bucket.get(key);
		if (!existing) return null;
		try {
			return await readStored(JobOccurrenceSchema, existing, key);
		} catch (err) {
			logOperationalError(
				'corrupt_job_occurrence_ignored',
				{ operation: 'job.occurrence.read', object: key },
				err,
			);
			return null;
		}
	}

	async *incompleteOccurrences(job: JobDefinition, from: number, before: number) {
		const path = paths.project(job.project_id).notebook(job.notebook_id).job(job.id);
		const prefix = path.occurrencesPrefix;
		const startAfter = path.occurrence(occurrenceKey(from - 1));
		for await (const page of iterateBucketPages(this.bucket, { prefix, startAfter })) {
			for (const { key } of page.objects) {
				const instant = occurrenceKeyToInstant(key.slice(prefix.length).replace(/\.json$/, ''));
				if (instant === null || instant < from) continue;
				if (instant >= before) return;
				const claim = await this.readOccurrence(key);
				if (claim && !(await this.runExists(job.project_id, job.notebook_id, job.id, claim.run_id)))
					yield { instant, claim };
			}
		}
	}

	async listActiveSnapshot(projectId?: ProjectId): Promise<ActiveRunSnapshot> {
		const prefix = projectId ? paths.jobRunMarkersForProject(projectId) : paths.jobRunMarkersPrefix;
		let complete = true;
		const entries = await scanBucketRecords(this.bucket, prefix, async ({ key }) => {
			const markerObj = await this.bucket.get(key);
			if (!markerObj) return null;
			let marker: JobRunMarker;
			try {
				marker = await this.readMarker(markerObj, key);
			} catch (err) {
				complete = false;
				logOperationalError(
					'corrupt_job_run_marker_preserved',
					{ operation: 'job.run.marker.read', object: key },
					err,
				);
				return null;
			}
			const recordKey = this.runPaths(marker).record;
			const recordObj = await this.bucket.get(recordKey);
			if (!recordObj) return { marker, run: null };
			try {
				return { marker, run: await this.readRunRecord(recordObj, recordKey) };
			} catch (err) {
				complete = false;
				logOperationalError(
					'stored_object_skipped',
					{ operation: 'job.run.active', object: recordKey },
					err,
				);
				return { marker, run: null };
			}
		});
		return { entries, complete };
	}

	async listActive(projectId?: ProjectId): Promise<ActiveRun[]> {
		return (await this.listActiveSnapshot(projectId)).entries;
	}

	/** Sandbox ids held by active runs — the reconciler's second accounting source. */
	async activeSandboxIds(): Promise<string[]> {
		const active = await this.listActive();
		return active.flatMap(({ run }) =>
			run?.sandbox_id && !isTerminalRunStatus(run.status) ? [run.sandbox_id] : [],
		);
	}

	private async deleteUnpublishedCaptures(files: JobRunPaths, published?: JobRun['capture']) {
		const keys = JOB_CAPTURE_KINDS.filter((kind) => !published?.[kind]).map((kind) => files[kind]);
		if (keys.length > 0) await this.bucket.delete(keys);
	}

	async deleteMarker(
		run: Pick<JobRun, 'project_id' | 'run_id'>,
		beforeDelete?: (current: JobRun) => Promise<void>,
	): Promise<void> {
		const marker = await this.getMarker(run);
		if (marker) {
			const files = this.runPaths(marker);
			const current = await this.loadRun(files.record);
			if (current) {
				await this.publishProjectRun(current);
				if (current.live && isTerminalRunStatus(current.status))
					await this.deleteUnpublishedCaptures(files, current.capture);
				await beforeDelete?.(current);
			}
		}
		await this.bucket
			.delete(paths.jobRunMarker(run.project_id, run.run_id))
			.catch((err: unknown) => {
				logOperationalError(
					'job_run_marker_delete_failed',
					{
						operation: 'job.run.marker.delete',
						object: paths.jobRunMarker(run.project_id, run.run_id),
					},
					err,
				);
			});
	}

	async getMarker(run: Pick<JobRun, 'project_id' | 'run_id'>): Promise<JobRunMarker | null> {
		const key = paths.jobRunMarker(run.project_id, run.run_id);
		const obj = await this.bucket.get(key);
		return obj ? this.readMarker(obj, key) : null;
	}

	private async readMarker(obj: { json(): Promise<unknown> }, key: string): Promise<JobRunMarker> {
		const marker = await readStored(JobRunMarkerSchema, obj, key);
		assertRunKey(key, paths.jobRunMarker(marker.project_id, marker.run_id));
		return marker;
	}

	async putCapture(run: JobRun, kind: CaptureKind, bytes: Uint8Array, signal?: AbortSignal) {
		try {
			const descriptor = inspectCapture(run, kind, bytes);
			if (!descriptor) return;
			const files = this.runPaths(run);
			const current = await this.loadRun(files.record);
			if (
				!current?.live ||
				current.status !== 'running' ||
				signal?.aborted ||
				current.attempt !== run.attempt ||
				current.source_version_id !== run.source_version_id
			)
				return;

			const upload = JobCaptureUploadSchema.parse({ ...current, id: crypto.randomUUID(), kind });
			const marker = paths.jobCaptureUpload(upload.id);
			try {
				if (!(await putIfAbsent(this.bucket, marker, JSON.stringify(upload)))) return;
			} catch {
				// This dispatch owns a fresh UUID. Only its marker could have landed.
				await this.bucket.delete(marker);
				return;
			}
			if (signal?.aborted) {
				await this.bucket.delete(marker);
				return;
			}
			const key = files[kind];
			const created = await putIfAbsent(this.bucket, key, bytes, {
				httpMetadata: { contentType: 'application/x-ndjson' },
			}).catch(() => false);
			if ((await this.captureState(files.record, kind)) !== 'pending') {
				await this.reconcileCaptureUpload(upload, created ? 'confirmed' : 'unknown');
				return;
			}
			// A failed PUT can mean a lost acknowledgement or a different winning write.
			if (!created) {
				const object = await this.bucket.get(key);
				if (!object) return;
				if (object.size !== bytes.length || !sameBytes(await object.bytes(), bytes)) {
					await this.bucket.delete(marker);
					return;
				}
			}
			await this.bucket.delete(marker).catch(() => {});
			return descriptor;
		} catch {
			// Parsing and adapter errors can contain private event text.
			return;
		}
	}

	private async captureState(record: string, kind: CaptureKind) {
		const run = await this.loadRun(record);
		if (run && !isTerminalRunStatus(run.status)) return 'pending';
		return run?.capture?.[kind] ? 'published' : 'unpublished';
	}

	// A move can copy bytes and indexes before run.json. Only completed receipts are stable.
	private async cleanupMoveId(nid: NotebookId) {
		const record = await readNotebookMove(this.bucket, paths.notebookMove(nid));
		if (!record) return null;
		return record.move.phase === 'complete' ? record.move.id : undefined;
	}

	private async captureCleanupState(nid: NotebookId, record: string, kind: CaptureKind) {
		const before = await this.cleanupMoveId(nid);
		if (before === undefined) return 'pending';
		const state = await this.captureState(record, kind);
		// A run can disappear and return at the same key while the read is in flight.
		if (state === 'unpublished' && before !== (await this.cleanupMoveId(nid))) return 'pending';
		return state;
	}

	// A PUT can outlive the run, its finalization marker, and even its project.
	private async reconcileCaptureUpload(
		upload: JobCaptureUpload,
		state: 'confirmed' | 'unknown' | 'expired',
	): Promise<void> {
		const files = this.runPaths(upload);
		const key = files[upload.kind];
		// Observe the file before checking the move and run so a later copy cannot
		// be mistaken for an orphan based on an earlier missing record.
		const exists = await this.bucket.head(key);
		const capture = await this.captureCleanupState(upload.notebook_id, files.record, upload.kind);
		if (capture === 'pending') return;
		if (capture === 'unpublished') {
			if (exists) await this.bucket.delete(key);
			else if (state === 'unknown') return;
			else if (state === 'expired') {
				// Absence cannot prove a failed PUT. Enable discovery before dropping the locator.
				await putIfAbsent(this.bucket, paths.jobCaptureOrphanCursor, JSON.stringify({ after: '' }));
			}
		}
		await this.bucket.delete(paths.jobCaptureUpload(upload.id));
	}

	private async sweepCapturePage(
		prefix: string,
		cursorKey: string,
		visit: (key: string) => Promise<void>,
	) {
		const cursor = await readRetentionCursor(this.bucket, cursorKey);
		if (cursorKey === paths.jobCaptureOrphanCursor && cursor.etag === undefined) return;
		const page = await this.bucket.list({
			prefix,
			limit: 100,
			startAfter: cursor.after.startsWith(prefix) ? cursor.after : undefined,
		});
		await mapWithConcurrency(page.objects, BUCKET_SCAN_CONCURRENCY, async ({ key }) => {
			try {
				await visit(key);
			} catch (error) {
				logOperationalError(
					'job_capture_cleanup_failed',
					{ operation: 'job.capture.cleanup', object: key },
					error,
				);
			}
		});
		const after = page.truncated ? (page.objects.at(-1)?.key ?? '') : '';
		if (after || cursor.after || cursor.reset)
			await writeRetentionCursor(this.bucket, cursorKey, after, cursor);
	}

	private async sweepCaptureUploads(now: number) {
		await this.sweepCapturePage(
			paths.jobCaptureUploadsPrefix,
			paths.jobCaptureCleanupCursor,
			async (key) => {
				const object = await this.bucket.get(key);
				if (!object) return;
				const upload = await readStored(JobCaptureUploadSchema, object, key);
				assertRunKey(key, paths.jobCaptureUpload(upload.id));
				const expired = now - object.uploaded.getTime() >= CAPTURE_UPLOAD_GRACE_MS;
				await this.reconcileCaptureUpload(upload, expired ? 'expired' : 'unknown');
			},
		);
		await this.sweepCapturePage('projects/', paths.jobCaptureOrphanCursor, async (key) => {
			const kind = captureKind(key);
			if (!kind) return;
			const [, pid, , nid, , jid, , rid] = key.split('/');
			if (!ProjectId.is(pid) || !NotebookId.is(nid) || !JobId.is(jid) || !RunId.is(rid)) return;
			const files = paths.project(pid).notebook(nid).job(jid).run(rid);
			if (key !== files[kind]) return;
			if ((await this.captureCleanupState(nid, files.record, kind)) === 'unpublished')
				await this.bucket.delete(key);
		});
	}

	/** Write-once captured outputs; returns the byte counts to stamp on the record. */
	async putOutputs(run: JobRun, outputs: RunOutputs): Promise<NonNullable<JobRun['output']>> {
		const p = this.runPaths(run);
		const encoder = new TextEncoder();
		const output: NonNullable<JobRun['output']> = { html_bytes: 0 };
		if (outputs.html !== undefined) {
			const bytes = encoder.encode(outputs.html);
			output.html_bytes = await this.putOutput(p.html, bytes, 'text/html');
		}
		if (outputs.logs !== undefined) {
			const bytes = encoder.encode(outputs.logs);
			output.logs_bytes = await this.putOutput(p.logs, bytes, 'text/plain');
		}
		return output;
	}

	private async putOutput(key: string, bytes: Uint8Array, contentType: string): Promise<number> {
		if (await putIfAbsent(this.bucket, key, bytes, { httpMetadata: { contentType } })) {
			return bytes.byteLength;
		}
		const existing = await this.bucket.head(key);
		if (existing) return existing.size;
		throw new UnavailableError('Run output disappeared while it was being captured');
	}

	async readHtml(run: JobRun): Promise<string | null> {
		const obj = await this.bucket.get(this.runPaths(run).html);
		return obj ? obj.text() : null;
	}

	async readLogs(run: JobRun): Promise<string | null> {
		const obj = await this.bucket.get(this.runPaths(run).logs);
		return obj ? obj.text() : null;
	}

	/**
	 * Cancel every non-terminal run of a job (so a delete leaves no sandbox
	 * behind), returning the sandbox ids the caller must destroy.
	 */
	cancelRunsOfJob(job: JobRef, by: UserId): Promise<CancelledRuns> {
		return this.cancelRunsWhere(
			(marker) => marker.project_id === job.project_id && marker.job_id === job.id,
			by,
		);
	}

	/** Cancel every non-terminal run of a notebook (a soft-delete must not leave it computing). */
	async cancelRunsOfNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		by: UserId,
	): Promise<CancelledRuns> {
		await this.waitForJobMutations(projectId, notebookId);
		return this.cancelRunsWhere(
			(marker) => marker.project_id === projectId && marker.notebook_id === notebookId,
			by,
		);
	}

	async cancelRunsOfProject(projectId: ProjectId, by: UserId): Promise<CancelledRuns> {
		await this.waitForJobMutations(projectId);
		return this.cancelRunsWhere((marker) => marker.project_id === projectId, by);
	}

	/**
	 * Waits out operations admitted before the notebook or project stopped accepting them.
	 * `strict` rejects when a claim cannot be listed or drained instead of logging and moving on,
	 * for callers that must not proceed while an operation may still write.
	 */
	async waitForJobMutations(
		projectId: ProjectId,
		notebookId?: NotebookId,
		{ strict = false }: { strict?: boolean } = {},
	): Promise<void> {
		// Deletion marks the parent first. Earlier fires hold these claims before
		// checking its status; later fires see the deletion and cannot enqueue.
		const projectPrefix = paths.jobOperationClaimsForProject(projectId);
		const prefix = notebookId
			? paths.jobOperationClaimsForNotebook(projectId, notebookId)
			: projectPrefix;
		let keys: string[];
		try {
			keys = await listAllKeys(this.bucket, prefix);
		} catch (err) {
			if (strict) throw err;
			logOperationalError(
				'job_operation_wait_failed',
				{ operation: 'job.operation.wait', object: prefix },
				err,
			);
			return;
		}
		await forEachConcurrentUntilFailure({
			items: keys,
			concurrency: BUCKET_SCAN_CONCURRENCY,
			run: async (key) => {
				try {
					const [notebook, job] = key.slice(projectPrefix.length).split('/');
					await this.withJobMutation(
						{
							project_id: projectId,
							notebook_id: NotebookId.parse(notebook),
							id: JobId.parse(job.replace(/\.json$/, '')),
						},
						async () => {},
					);
				} catch (err) {
					if (strict) throw err;
					logOperationalError(
						'job_operation_wait_failed',
						{ operation: 'job.operation.wait', object: key },
						err,
					);
				}
			},
		});
	}

	private async cancelRunsWhere(
		matches: (marker: JobRunMarker) => boolean,
		by: UserId,
	): Promise<CancelledRuns> {
		const active = (await this.listActive()).filter(({ marker }) => matches(marker));
		const sandboxIds: string[] = [];
		const runs: JobRun[] = [];
		for (const { run } of active) {
			if (!run) continue;
			const { run: cancelled, transitioned } = await this.cancel(run, by);
			if (cancelled.sandbox_id) sandboxIds.push(cancelled.sandbox_id);
			if (transitioned) {
				runs.push(cancelled);
			}
		}
		return { runs, sandboxIds };
	}

	readPruneCursor(): Promise<RetentionCursor> {
		return readRetentionCursor(this.bucket, '_system/job-prune-cursor.json');
	}

	writePruneCursor(after: string, previous: RetentionCursor): Promise<void> {
		return writeRetentionCursor(this.bucket, '_system/job-prune-cursor.json', after, previous);
	}

	/**
	 * Keep runs and occurrence claims through both retention windows so catch-up
	 * cannot recreate a completed run. A finite `maxRecords` sets the page size;
	 * pages continue until `deadline`, so by default one page is listed.
	 */
	async pruneJob(
		job: JobRef,
		retentionMs: number,
		now: number = Date.now(),
		occurrenceRetentionMs: number = retentionMs,
		maxRecords = Infinity,
		deadline = 0,
	): Promise<number> {
		if (maxRecords <= 0 || (await this.cleanupMoveId(job.notebook_id)) === undefined) return 0;
		const cutoff = now - Math.max(retentionMs, occurrenceRetentionMs);
		const jobPaths = paths.project(job.project_id).notebook(job.notebook_id).job(job.id);
		// An all-zero suffix excludes the cutoff millisecond in the reversed index.
		// Older IDs still need a finish-time check to protect long-running jobs.
		const cutoffRunId = RunId.parse(
			`run_${encodeTime(Math.max(0, Math.ceil(cutoff)), 10)}${'0'.repeat(16)}`,
		);
		if (Number.isFinite(maxRecords))
			return this.pruneJobBatch(job, jobPaths, cutoff, cutoffRunId, maxRecords, deadline);
		let pruned = 0;
		for await (const run of this.iterateRuns(
			job.project_id,
			job.notebook_id,
			job.id,
			cutoffRunId,
		)) {
			if (await this.pruneRun(run, cutoff, jobPaths)) pruned++;
		}
		for await (const page of iterateBucketPages(this.bucket, {
			prefix: jobPaths.occurrencesPrefix,
			limit: 100,
		})) {
			const stale = page.objects.filter(({ key }) => {
				const instant = occurrenceKeyToInstant(
					key.slice(jobPaths.occurrencesPrefix.length).replace(/\.json$/, ''),
				);
				return instant !== null && instant < cutoff;
			});
			if (stale.length > 0) await this.bucket.delete(stale.map(({ key }) => key));
		}
		if (pruned > 0) this.metrics.increment('jobs.runs.pruned', pruned);
		return pruned;
	}

	private async pruneJobBatch(
		job: JobRef,
		jobPaths: JobPaths,
		cutoff: number,
		cutoffRunId: RunId,
		limit: number,
		deadline: number,
	): Promise<number> {
		const runsKey = `${jobPaths.base}/prune-runs.json`;
		const cursor = await readRetentionCursor(this.bucket, runsKey);
		const cutoffKey = jobPaths.runIndex(cutoffRunId);
		let startAfter =
			cursor.after.startsWith(jobPaths.runIndexPrefix) && cursor.after > cutoffKey
				? cursor.after
				: cutoffKey;
		let after = '';
		let pruned = 0;
		for (;;) {
			const page = await this.bucket.list({ prefix: jobPaths.runIndexPrefix, limit, startAfter });
			for (const item of page.objects) {
				const id = this.runIdFromIndex(jobPaths.runIndexPrefix, item.key);
				if (!id) continue;
				const files = jobPaths.run(id);
				try {
					const run = await this.loadRun(files.record);
					if (!run) {
						if (await this.bucket.head(paths.jobRunMarker(job.project_id, id))) continue;
						await this.pruneMissingRun(job, id);
						continue;
					}
					if (await this.pruneRun(run, cutoff, jobPaths, item.key)) pruned++;
				} catch (error) {
					if (error instanceof Error && error.name === 'AbortError') throw error;
					logOperationalError(
						error instanceof StoredObjectError ? 'stored_object_skipped' : 'job_run_prune_failed',
						{ operation: 'job.run.prune', object: files.record },
						error,
					);
				}
			}
			after = page.truncated ? (page.objects.at(-1)?.key ?? '') : '';
			if (!after || Date.now() >= deadline) break;
			startAfter = after;
		}
		await writeRetentionCursor(this.bucket, runsKey, after, cursor);
		const occurrencesKey = `${jobPaths.base}/prune-occurrences.json`;
		const occurrenceCursor = await readRetentionCursor(this.bucket, occurrencesKey);
		let occurrenceAfter = occurrenceCursor.after.startsWith(jobPaths.occurrencesPrefix)
			? occurrenceCursor.after
			: '';
		for (;;) {
			const occurrences = await this.bucket.list({
				prefix: jobPaths.occurrencesPrefix,
				limit,
				startAfter: occurrenceAfter || undefined,
			});
			let live = false;
			const expired = occurrences.objects.filter(({ key }) => {
				const instant = occurrenceKeyToInstant(
					key.slice(jobPaths.occurrencesPrefix.length).replace(/\.json$/, ''),
				);
				if (instant !== null && instant >= cutoff) live = true;
				return instant !== null && instant < cutoff;
			});
			if (expired.length > 0) await this.bucket.delete(expired.map(({ key }) => key));
			// Keys sort chronologically, so everything after a live key is live too.
			occurrenceAfter =
				occurrences.truncated && !live ? (occurrences.objects.at(-1)?.key ?? '') : '';
			if (!occurrenceAfter || Date.now() >= deadline) break;
		}
		await writeRetentionCursor(this.bucket, occurrencesKey, occurrenceAfter, occurrenceCursor);
		if (pruned > 0) this.metrics.increment('jobs.runs.pruned', pruned);
		return pruned;
	}

	private async pruneRun(
		run: JobRun,
		cutoff: number,
		jobPaths: JobPaths,
		indexKey = jobPaths.runIndex(run.run_id),
	): Promise<boolean> {
		if (
			!isTerminalRunStatus(run.status) ||
			!(Date.parse(run.finished_at ?? run.queued_at) < cutoff)
		)
			return false;
		if (await this.bucket.head(paths.jobRunMarker(run.project_id, run.run_id))) return false;
		const remove = async () => {
			const files = jobPaths.run(run.run_id);
			// A partial delete must leave the run discoverable for the next sweep.
			await deleteByPrefix(this.bucket, files.base, run.live ? [files.record] : []);
			// Keep the job index until project cleanup succeeds so bounded pruning can retry.
			await this.bucket.delete(paths.project(run.project_id).runIndex(run.run_id));
			await this.bucket.delete(indexKey);
			return true;
		};
		if (!run.live) return remove();
		// A move starting after the retention scan drains source mutations before copying.
		return this.withJobMutation(jobRefForRun(run), async () => {
			if ((await this.cleanupMoveId(run.notebook_id)) === undefined) return false;
			return remove();
		});
	}

	private async pruneMissingRun(job: JobRef, id: RunId): Promise<boolean> {
		const before = await this.cleanupMoveId(job.notebook_id);
		if (before === undefined) return false;
		if (await this.runExists(job.project_id, job.notebook_id, job.id, id)) return false;
		if (before !== (await this.cleanupMoveId(job.notebook_id))) return false;
		const jobPaths = paths.project(job.project_id).notebook(job.notebook_id).job(job.id);
		await this.deleteUnpublishedCaptures(jobPaths.run(id));
		await this.bucket.delete(paths.project(job.project_id).runIndex(id));
		await this.bucket.delete(jobPaths.runIndex(id));
		return true;
	}

	async pruneDanglingMarker(marker: JobRunMarker): Promise<boolean> {
		if (!(await this.bucket.head(paths.jobRunMarker(marker.project_id, marker.run_id))))
			return false;
		if (!(await this.pruneMissingRun(jobRefForRun(marker), marker.run_id))) return false;
		await this.deleteMarker(marker);
		return true;
	}

	/**
	 * Drop markers missing past the dangling grace (a crash between marker and
	 * record on an enqueue). Terminal markers remain until finalization completes.
	 */
	async pruneStaleMarkers(now: number = Date.now()): Promise<number> {
		let pruned = 0;
		for (const { marker, run } of await this.listActive()) {
			const stale = !run && now - Date.parse(marker.created_at) > DANGLING_MARKER_GRACE_MS;
			if (!stale) continue;
			try {
				if (await this.pruneDanglingMarker(marker)) pruned++;
			} catch (err) {
				logOperationalError(
					'job_run_marker_prune_failed',
					{ operation: 'job.runs.prune_marker', run_id: marker.run_id },
					err,
				);
			}
		}
		await this.sweepCaptureUploads(now);
		return pruned;
	}
}

export { RunId };
