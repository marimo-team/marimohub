import { resolveSchedulingMetadata } from '../../schedulingMetadata';
import { timeoutError } from './runState';
import type { NotebookBridgeRuntime } from '../../ports/notebookBridge';
import { mergeSessionEnv } from '../runtime/sandboxEnvironment';
import type { Bucket } from '../../ports/bucket';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { withDeadline } from '../../async';
import { Millis, sleep } from '../../duration';
import { DomainError, NotFoundError, UnavailableError } from '../../errors';
import { createSandboxId } from '../../ids';
import { logEvent } from '../../logs';
import { logOperationalError } from '../../operationalLog';
import type {
	ComputeResources,
	ExecResult,
	SandboxInstance,
	SandboxProvider,
} from '../../ports/sandbox';
import { paths } from '../../paths';
import type { VersionPaths } from '../../paths';
import { currentPublication } from '../content/localPublication';
import { JOB_CAPTURE_FILES, MAX_JOB_CAPTURE_BYTES } from './liveCapture';
import { readStored, VersionSchema } from '../../schema';
import type { GitSourceRevision, JobDefinition, JobRun, Project, RunError } from '../../schema';
import { utf8Tail } from '../../text';
import { Stopwatch } from '../../timing';
import { workspaceSourcePolicy } from '../../integrations/remoteWorkspace';
import { pullSourceGitOptions } from '../runtime/workspaceLayout';
import type { NotebookDetail, NotebookService } from '../content/NotebookService';
import type { ProjectService } from '../content/ProjectService';
import { resolveBaseImage } from '../runtime/resolveBaseImage';
import { resolveComputeProfile, toComputeResourceRecord } from '../runtime/resolveComputeProfile';
import type { ResolvedComputeProfile } from '../runtime/resolveComputeProfile';
import { resolveLaunchStrategyForSession } from '../runtime/launchStrategy';
import { resolveNotebookLaunchSource } from '../runtime/notebookLaunchSource';
import { SandboxProvisioner } from '../runtime/SandboxProvisioner';
import type { BucketConfig, PreparedSandbox, SessionEnv } from '../runtime/SandboxProvisioner';
import {
	CAPTURE_READ_TIMEOUT_MS,
	listFileSizes,
	readBoundedBytes,
	readCappedFile,
} from '../runtime/sandboxFiles';
import { shellQuote } from '../runtime/shell';
import type { JobsService } from './JobsService';
import type { JobRunService } from './JobRunService';
import type { CaptureKind } from './jobCapture';
import { jobLiveRunner } from './liveRunner';

/** Where the export lands inside the sandbox working dir; never persisted to the workspace. */
export const JOB_OUTPUT_FILE = '__marimo__/job_output.html';
/** Wall-clock allowance for sandbox creation + workspace copy + env setup, on top of `timeout_seconds`. */
export const JOB_PROVISION_ALLOWANCE_MS = Millis.minutes(10);
/** Tail of stdout+stderr kept on the run record's `logs.txt`. */
export const MAX_RUN_LOG_BYTES = 256 * 1024;
const EXIT_MARKER = '__MARIMOHUB_JOB_EXIT__';
const EXIT_MARKER_PATTERN = /(?:^|\n)__MARIMOHUB_JOB_EXIT__ (\d{1,3}) (exit|timeout)\n?$/;
const EXIT_STATUS_FILE = '__marimo__/.job_exit_status';
/**
 * Slack past `timeout_seconds` before the runner itself abandons the exec:
 * covers `timeout -k 30` plus the exec RPC's own deadline, so the in-process
 * bound only fires when both the sandbox and the adapter failed to stop it.
 */
const EXEC_GRACE_MS = Millis.minutes(2);
const DEFAULT_WORKDIR = '/workspace';

export interface JobRunnerSandboxConfig {
	bucket: BucketConfig;
	workdir?: string;
	startupTimeoutMs?: Millis;
	images?: string[];
	resources?: ComputeResources;
	computeProfile?: string;
	computeProfiles?: { name: string; resources: ComputeResources }[];
	computeProfileOverride?: 'none' | 'editors';
	/** Frontend asset base for a live run's follow view and stored output. Unset uses marimo's CDN. */
	assetUrl?: string;
}

export interface JobRunContext {
	run: JobRun;
	job: JobDefinition;
	project: Project;
	notebook: NotebookDetail;
	/** The image and compute the run provisions with, resolved like a session start. */
	image: string | undefined;
	computeProfile: ResolvedComputeProfile;
	schedulingMetadata?: JobRun['scheduling_metadata'];
}

export interface JobRunnerDeps {
	notebookBridge?: NotebookBridgeRuntime;
	appBaseUrl?: string;
	bucket: Bucket;
	compute: SandboxProvider;
	notebooks: NotebookService;
	projects: ProjectService;
	jobs: JobsService;
	runs: JobRunService;
	sandbox: JobRunnerSandboxConfig;
	/**
	 * Credentials + files for the sandbox: the same WIF exchange and fail-closed
	 * integration render the session create route performs, supplied by the
	 * entrypoint so this stays vendor-agnostic. Absent = nothing injected.
	 */
	resolveSessionEnv?: (context: JobRunContext) => Promise<SessionEnv | undefined>;
	/**
	 * Execute runs under a marimo host inside the sandbox, so a run can be followed
	 * while it executes. Off runs `marimo export html`. Requires a sandbox image whose
	 * marimo serves the host protocol.
	 */
	liveRuns?: boolean;
	provisioner?: SandboxProvisioner;
	metrics?: Metrics;
}

/**
 * Sanitize a failure into the `{ code, message }` persisted on the run — the
 * same discipline as a failed session: a DomainError's own message is ours and
 * scrubbed at the throw site; anything else only contributes its class name.
 */
export function toRunError(err: unknown): RunError {
	if (err instanceof DomainError) return { code: err.code, message: err.message };
	const e = err instanceof Error ? err : new Error(String(err));
	return { code: 'RUN_FAILED', message: `The run failed (${e.name})` };
}

function logTail(value: string, maxBytes: number): string {
	const tail = utf8Tail(value, maxBytes);
	if (tail === value) return value;
	const dropped = new TextEncoder().encode(value).byteLength - maxBytes;
	return `[… ${dropped} bytes truncated]\n${tail}`;
}

function cliArgs(parameters: JobRun['parameters']): string {
	const entries = Object.entries(parameters ?? {});
	if (entries.length === 0) return '';
	// marimo can interpret a separate value containing "=" or starting with "-" as another key.
	return ` -- ${entries.map(([key, value]) => shellQuote(`--${key}=${value}`)).join(' ')}`;
}

/** The final marker distinguishes notebook exit codes from wrapper timeouts. */
export async function jobShellCommand(
	sandbox: Pick<SandboxInstance, 'exec' | 'writeFiles'>,
	workdir: string,
	start: string,
	run: Pick<JobRun, 'timeout_seconds' | 'parameters' | 'live'>,
): Promise<string> {
	const { timeout_seconds: timeoutSeconds, parameters, live } = run;
	const statusFile = shellQuote(EXIT_STATUS_FILE);
	const inner = `${start}${cliArgs(parameters)}; status=$?; printf '%s' "$status" > ${statusFile}; exit "$status"`;
	let launch = `sh -c ${shellQuote(inner)}`;
	// Linux limits each exec argument to 128 KiB on 4 KiB pages. Leave room for adapter wrappers.
	if (new TextEncoder().encode(launch).byteLength > 96 * 1024) {
		const directory = '__marimo__/.job-command';
		const script = `${directory}/run.sh`;
		const created = await sandbox.exec(`cd ${shellQuote(workdir)} && mkdir -m 700 ${directory}`);
		if (!created.success) throw new Error('Could not prepare private job command directory');
		await sandbox.writeFiles([
			{ path: `${workdir}/${script}`, content: `rm -f ${script} || exit 2\n${inner}` },
		]);
		launch = `sh ${script}`;
	}
	const deadline = live
		? `export MARIMOHUB_JOB_DEADLINE=$(( $(date +%s 2>/dev/null || echo 0) + ${timeoutSeconds} )); `
		: '';
	const bounded =
		`set -- ${launch}; ${deadline}` +
		`if command -v timeout >/dev/null 2>&1; then ` +
		`timeout -k 30 ${timeoutSeconds} "$@"; status=$?; ` +
		`if [ -f ${statusFile} ]; then status="$(cat ${statusFile})"; outcome=exit; ` +
		`else case "$status" in 124|137) outcome=timeout ;; *) outcome=exit ;; esac; fi; ` +
		`else "$@"; status=$?; outcome=exit; fi`;
	return `cd ${shellQuote(workdir)} && mkdir -p '__marimo__' && rm -f ${shellQuote(JOB_OUTPUT_FILE)} ${statusFile} && { ${bounded}; }; rm -f ${statusFile}; printf '\\n${EXIT_MARKER} %s %s\\n' "$status" "$outcome"`;
}

function parseExitMarker(stdout: string): { exitCode: number; timedOut: boolean } | undefined {
	const match = EXIT_MARKER_PATTERN.exec(stdout);
	return match ? { exitCode: Number(match[1]), timedOut: match[2] === 'timeout' } : undefined;
}

export function parseExitCode(stdout: string): number | undefined {
	return parseExitMarker(stdout)?.exitCode;
}

function stripExitMarker(stdout: string): string {
	return stdout.replace(new RegExp(`\\n?${EXIT_MARKER} \\d{1,3} (?:exit|timeout)\\n?$`), '');
}

class RunCancelledError extends Error {
	constructor() {
		super('run cancelled');
		this.name = 'RunCancelledError';
	}
}

class RunDeadlineError extends Error {
	constructor() {
		super('run exceeded its deadline');
		this.name = 'RunDeadlineError';
	}
}

export interface ExportOutcome {
	event: 'succeed' | 'timeout' | 'fail';
	error?: RunError;
}

/**
 * Map what the run command reported onto the run's terminal transition.
 * `marimo export html` and the live runner both exit non-zero when a cell raised
 * but still write the HTML, so success requires both a zero status and an output file.
 */
export function classifyExport(input: {
	result: ExecResult;
	exitCode: number | undefined;
	timedOut?: boolean;
	hasHtml: boolean;
	timeoutSeconds: number;
}): ExportOutcome {
	const { result, exitCode, hasHtml, timeoutSeconds } = input;
	if (input.timedOut) return { event: 'timeout', error: timeoutError(timeoutSeconds) };
	if (result.success && exitCode === 0 && hasHtml) return { event: 'succeed' };
	const timedOut = exitCode === undefined && !result.success && /timed out/i.test(result.stderr);
	if (timedOut) return { event: 'timeout', error: timeoutError(timeoutSeconds) };
	if (exitCode !== undefined) {
		return {
			event: 'fail',
			error: {
				code: 'NOTEBOOK_FAILED',
				message: hasHtml
					? `One or more cells failed (the run exited with status ${exitCode})`
					: `The run exited with status ${exitCode} without producing output`,
			},
		};
	}
	return {
		event: 'fail',
		error: {
			code: 'RUN_FAILED',
			message: `The run command failed (${result.success ? 'no exit status' : result.error.code})`,
		},
	};
}

interface ExportCapture {
	outcome: ExportOutcome;
	exitCode: number | undefined;
	html: string | undefined;
	logs: string;
}

/**
 * Execute one queued run to completion: provision a copy-only sandbox with the
 * notebook's credentials, run the notebook once with the run's parameters
 * (`marimo export html`, or the live runner when `liveRuns` is set),
 * capture the rendered output and logs onto the run record, and destroy the
 * sandbox on every path. Never writes to the notebook's workspace or version
 * chain — outputs live under the run prefix and only there.
 */
export class JobRunner {
	private readonly provisioner: SandboxProvisioner;
	private readonly metrics: Metrics;

	constructor(private readonly deps: JobRunnerDeps) {
		this.provisioner = deps.provisioner ?? new SandboxProvisioner(deps.compute);
		this.metrics = deps.metrics ?? noopMetrics;
	}

	async execute(
		queued: JobRun,
		onDestroyed?: (id: ReturnType<typeof createSandboxId>) => void,
	): Promise<JobRun> {
		const { runs } = this.deps;
		const startedAt = Date.now();
		const deadlineAt = startedAt + queued.timeout_seconds * 1000 + JOB_PROVISION_ALLOWANCE_MS;
		const deadline = new Date(deadlineAt).toISOString();
		const beforeDeadline = <T>(work: PromiseLike<T>): Promise<T> =>
			withDeadline(work, {
				timeoutMs: Math.max(0, deadlineAt - Date.now()),
				timeoutError: () => new RunDeadlineError(),
			});
		const fields = {
			project_id: queued.project_id,
			notebook_id: queued.notebook_id,
			job_id: queued.job_id,
			run_id: queued.run_id,
			trigger: queued.trigger,
			attempt: queued.attempt,
		};
		let context: JobRunContext;
		try {
			context = await beforeDeadline(this.loadContext(queued));
		} catch (err) {
			const overran = err instanceof RunDeadlineError;
			const { run } = await runs.transition(queued, overran ? 'timeout' : 'fail', () => ({
				finished_at: new Date().toISOString(),
				deadline_at: deadline,
				error: overran ? timeoutError(queued.timeout_seconds) : toRunError(err),
			}));
			logOperationalError('job_run_context_failed', { operation: 'job.run.load', ...fields }, err);
			return run;
		}

		const sandboxId = createSandboxId();
		const provisionStartedAt = new Date();
		const computeResources = toComputeResourceRecord(context.computeProfile.resources);
		const claimed = await runs.transition(queued, 'provision', () => ({
			sandbox_id: sandboxId,
			started_at: provisionStartedAt.toISOString(),
			deadline_at: deadline,
			...(context.image !== undefined ? { image: context.image } : {}),
			...(context.computeProfile.name !== undefined
				? { compute_profile: context.computeProfile.name }
				: {}),
			...(context.schedulingMetadata ? { scheduling_metadata: context.schedulingMetadata } : {}),
			...(computeResources !== undefined ? { compute_resources: computeResources } : {}),
		}));
		// A concurrently cancelled run loses this CAS and stops here.
		if (!claimed.transitioned) return claimed.run;
		context.run = claimed.run;

		let sandbox: SandboxInstance | undefined;
		let final: JobRun = claimed.run;
		const stopwatch = new Stopwatch();
		let counters: Record<string, number> = {};
		const destroySandbox = async (instance: SandboxInstance) => {
			try {
				await instance.destroy();
				onDestroyed?.(sandboxId);
			} catch (err) {
				logOperationalError(
					'job_sandbox_destroy_failed',
					{ operation: 'job.run.destroy', ...fields },
					err,
				);
			}
		};
		try {
			let live = false;
			const preparing = this.provisionOptions(context, sandboxId).then((options) => {
				live = options.jobRunner !== undefined;
				return this.provisioner.prepare(options);
			});
			let prepared: PreparedSandbox;
			try {
				prepared = await beforeDeadline(preparing);
			} catch (err) {
				// A deadline does not cancel prepare(); reclaim a handle that arrives later.
				void preparing.then((late) => destroySandbox(late.sandbox)).catch(() => {});
				throw err;
			}
			sandbox = prepared.sandbox;
			Object.assign(stopwatch.timings, prepared.timings);
			counters = prepared.counters;

			const reconnectReference = prepared.sandbox.reconnectReference;
			const started = await runs.transition(claimed.run, 'start', () =>
				live
					? {
							live: { workdir: prepared.workdir },
							...(reconnectReference !== undefined
								? { reconnect_reference: reconnectReference }
								: {}),
						}
					: {},
			);
			if (!started.transitioned) throw new RunCancelledError();
			context.run = started.run;

			const { outcome, exitCode, html, logs } = await stopwatch.time('exec', () =>
				beforeDeadline(this.runUntilStopped(prepared, context.run)),
			);
			const output = await stopwatch.time('capture', () =>
				beforeDeadline(
					runs.putOutputs(context.run, {
						...(html !== undefined ? { html } : {}),
						logs,
					}),
				),
			);
			const capture =
				live && exitCode !== undefined
					? await stopwatch.time('recording', () =>
							this.collectCapture(prepared, context.run, deadlineAt),
						)
					: undefined;
			final = (
				await runs.transition(context.run, outcome.event, () => ({
					finished_at: new Date().toISOString(),
					...(exitCode !== undefined ? { exit_code: exitCode } : {}),
					...(outcome.error ? { error: outcome.error } : {}),
					output,
					...(capture ? { capture } : {}),
				}))
			).run;
		} catch (err) {
			if (err instanceof RunCancelledError) {
				final = await runs
					.getRun(queued.project_id, queued.notebook_id, queued.job_id, queued.run_id)
					.catch(() => context.run);
			} else {
				const overran = err instanceof RunDeadlineError;
				if (!overran) {
					logOperationalError('job_run_failed', { operation: 'job.run.execute', ...fields }, err);
				}
				const failed = await runs
					.transition(context.run, overran ? 'timeout' : 'fail', () => ({
						finished_at: new Date().toISOString(),
						error: overran ? timeoutError(context.run.timeout_seconds) : toRunError(err),
					}))
					.catch(() => null);
				if (failed) final = failed.run;
			}
		} finally {
			// prepare() owns cleanup until it returns a sandbox handle.
			if (sandbox) await destroySandbox(sandbox);
		}
		this.metrics.increment('jobs.runs.finished', 1, { status: final.status });
		logEvent({
			level: final.status === 'succeeded' ? 'info' : 'warn',
			event: 'job_run',
			...fields,
			sandbox_id: sandboxId,
			image: final.image ?? null,
			compute_profile: final.compute_profile ?? null,
			status: final.status,
			exit_code: final.exit_code ?? null,
			error_code: final.error?.code ?? null,
			duration_ms: Date.now() - startedAt,
			...Object.fromEntries(
				Object.entries(stopwatch.timings).map(([phase, ms]) => [`run_${phase}_ms`, ms]),
			),
			...Object.fromEntries(
				Object.entries(counters).map(([name, value]) => [`run_${name}`, value]),
			),
		});
		return final;
	}

	/**
	 * The caller's persisted deadline also bounds artifact reads after the shell
	 * and exec RPC timeouts have stopped covering the operation.
	 */
	private async runUntilStopped(prepared: PreparedSandbox, run: JobRun): Promise<ExportCapture> {
		const controller = new AbortController();
		const observeStop = async (): Promise<never> => {
			while (true) {
				await sleep(1000, controller.signal);
				if (run.deadline_at && Date.parse(run.deadline_at) <= Date.now())
					throw new RunDeadlineError();
				const current = await this.deps.runs
					.getRun(run.project_id, run.notebook_id, run.job_id, run.run_id)
					.catch((error: unknown) => {
						logOperationalError(
							'job_stop_poll_failed',
							{ operation: 'job.run.stop_poll', run_id: run.run_id },
							error,
						);
						return null;
					});
				if (!current) continue;
				if (current.status === 'cancelled') throw new RunCancelledError();
				if (current.stop_request && Date.parse(current.stop_request.deadline_at) <= Date.now()) {
					await this.deps.runs.cancel(current, current.stop_request.requested_by);
					throw new RunCancelledError();
				}
			}
		};
		try {
			return await Promise.race([this.runExport(prepared, run, controller.signal), observeStop()]);
		} finally {
			controller.abort();
		}
	}

	private async collectCapture(
		{ sandbox, workdir }: PreparedSandbox,
		run: JobRun,
		deadlineAt: number,
	) {
		// Leave time for the terminal CAS even if a sandbox or bucket stops responding.
		const timeoutMs = Math.min(
			CAPTURE_READ_TIMEOUT_MS,
			deadlineAt - Date.now() - Millis.seconds(1),
		);
		if (timeoutMs <= 0) return;
		const collect = (kind: CaptureKind) =>
			withDeadline(
				async (signal) => {
					const file = await readBoundedBytes(
						sandbox,
						`${workdir}/__marimo__/${JOB_CAPTURE_FILES[kind]}`,
						MAX_JOB_CAPTURE_BYTES,
						timeoutMs,
					);
					if (!file?.success || signal.aborted) return;
					return this.deps.runs.putCapture(run, kind, file.bytes, signal);
				},
				{ timeoutMs, timeoutError: () => new RunDeadlineError() },
			).catch(() => {});
		const [snapshot, events] = await Promise.all([collect('snapshot'), collect('events')]);
		if (!snapshot && !events) return;
		return { ...(snapshot && { snapshot }), ...(events && { events }) };
	}

	private async runExport(
		prepared: PreparedSandbox,
		run: JobRun,
		signal: AbortSignal,
	): Promise<ExportCapture> {
		const { sandbox, workdir } = prepared;
		const timeoutMs = run.timeout_seconds * 1000;
		const command = await jobShellCommand(sandbox, workdir, prepared.launch.start, run);
		signal.throwIfAborted();
		const result = await withDeadline(
			sandbox.exec(command, { timeout: timeoutMs + Millis.minutes(1) }),
			{ timeoutMs: timeoutMs + EXEC_GRACE_MS, timeoutError: () => new RunDeadlineError(), signal },
		);
		const marker = parseExitMarker(result.stdout);
		const exitCode = marker?.exitCode;
		const logs = logTail(
			[stripExitMarker(result.stdout), result.stderr].filter((s) => s.trim()).join('\n'),
			MAX_RUN_LOG_BYTES,
		);
		const sizes = await listFileSizes(sandbox, `${workdir}/__marimo__`);
		const html = await readCappedFile(sandbox, `${workdir}/${JOB_OUTPUT_FILE}`, sizes);
		const outcome = classifyExport({
			result,
			exitCode,
			timedOut: marker?.timedOut,
			hasHtml: html !== undefined,
			timeoutSeconds: run.timeout_seconds,
		});
		return { outcome, exitCode, html, logs };
	}

	private async loadContext(run: JobRun): Promise<JobRunContext> {
		const { jobs, notebooks, projects } = this.deps;
		const [job, project, notebook] = await Promise.all([
			jobs.getJob(run.project_id, run.notebook_id, run.job_id),
			projects.getProject(run.project_id),
			notebooks.getNotebook(run.project_id, run.notebook_id),
		]);
		if (project.status === 'deleted')
			throw new NotFoundError(`Project ${run.project_id} not found`);
		if (notebook.meta.status === 'deleted') {
			throw new NotFoundError(`Notebook ${run.notebook_id} not found`);
		}
		const { sandbox } = this.deps;
		const logFallback = (config: string) =>
			logEvent({
				level: 'warn',
				event: 'stored_config_fallback',
				config,
				project_id: run.project_id,
				notebook_id: run.notebook_id,
				job_id: run.job_id,
				run_id: run.run_id,
				reason: 'selection_unavailable',
				recovered: true,
			});
		return {
			run,
			job,
			project,
			notebook,
			image: resolveBaseImage(notebook.meta.base_image, sandbox.images ?? [], () =>
				logFallback('base_image'),
			),
			schedulingMetadata: resolveSchedulingMetadata(
				this.deps.compute,
				project.scheduling_metadata,
				notebook.meta.scheduling_metadata,
			),
			computeProfile: resolveComputeProfile(
				sandbox,
				notebook.meta.compute_profile,
				sandbox.computeProfileOverride === 'editors',
				() => logFallback('compute_profile'),
			),
		};
	}

	private async pinnedSourceRevision(
		version: VersionPaths,
	): Promise<GitSourceRevision | undefined> {
		const object = await this.deps.bucket.get(version.meta);
		if (!object) return undefined;
		return (await readStored(VersionSchema, object, version.meta)).git_source;
	}

	private async provisionOptions(
		context: JobRunContext,
		sandboxId: ReturnType<typeof createSandboxId>,
	) {
		const { bucket, sandbox } = this.deps;
		if (this.deps.appBaseUrl && !this.deps.notebookBridge)
			throw new UnavailableError('Job execution client is not configured');
		const { run, notebook } = context;
		const policy = workspaceSourcePolicy(notebook.source);
		const syncedVersionId = policy.persistSessionEdits
			? undefined
			: (run.source_version_id ?? notebook.source.current_version_id);
		if (!policy.persistSessionEdits && !syncedVersionId) {
			throw new NotFoundError('Synced notebook has not been synced yet');
		}
		const nb = paths.project(run.project_id).notebook(run.notebook_id);
		const syncedPaths = syncedVersionId ? nb.version(syncedVersionId) : undefined;
		// A queued run pins the version it was enqueued against, which may predate
		// a settings edit that moved the subtree or entry notebook. The pinned
		// revision, not the live source, describes the workspace being restored.
		const pinned =
			syncedPaths && run.source_version_id
				? await this.pinnedSourceRevision(syncedPaths)
				: undefined;
		const entryNotebook = pinned?.entry_notebook ?? policy.entryNotebook;
		const localVersion =
			policy.persistSessionEdits && notebook.source.current_version_id
				? nb.version(run.source_version_id ?? notebook.source.current_version_id)
				: undefined;
		const workspacePrefix =
			syncedPaths?.workspacePrefix ??
			nb.workspaceAt(notebook.meta.workspace_generation).workspacePrefix;
		const launchSource = await resolveNotebookLaunchSource({
			bucket,
			entryNotebook,
			workspacePrefix,
			localVersion,
			localCapture:
				notebook.source.type === 'local'
					? notebook.source.publication?.versions.find(
							(version) =>
								version.version_id ===
								(run.source_version_id ?? notebook.source.current_version_id),
						)
					: undefined,
		});
		const launchStrategy = await resolveLaunchStrategyForSession({
			entryNotebookKey: launchSource.entryNotebookKey,
			bucket,
		});
		// A resolver failure surfaces as the sanitized provision error, never as the
		// vendor text a credential lookup can carry. Domain errors keep their own
		// curated message.
		const sessionEnv = this.deps.resolveSessionEnv?.(context).catch((err: unknown) => {
			if (err instanceof DomainError) throw err;
			throw new UnavailableError('Failed to start sandbox while resolving credentials', {
				cause: err,
			});
		});
		void sessionEnv?.catch(() => {});
		// `uv-sandbox` re-executes marimo under uv, which the runner cannot supervise. A provider
		// that cannot reattach to a sandbox has no way to serve a follower, so it keeps the export.
		const live =
			this.deps.liveRuns === true &&
			launchStrategy.strategy !== 'uv-sandbox' &&
			this.deps.compute.connectExisting !== undefined;
		const executionEnv = this.deps.appBaseUrl
			? mergeSessionEnv(await sessionEnv, {
					vars: {
						MARIMOHUB_RUN_URL: `${this.deps.appBaseUrl.replace(/\/$/, '')}/api/job-execution/v1`,
						MARIMOHUB_RUN_CREDENTIAL: await this.deps.runs.issueExecutionCredential(run),
					},
				})
			: sessionEnv;
		return {
			sandboxId,
			projectId: run.project_id,
			notebookId: run.notebook_id,
			// No port is exposed for a job sandbox, so no hostname applies.
			hostname: '',
			bucket: sandbox.bucket,
			bucketHandle: bucket,
			workspaceLimits: this.deps.notebooks.workspace.limits,
			workdir: sandbox.workdir ?? DEFAULT_WORKDIR,
			startupTimeoutMs: sandbox.startupTimeoutMs,
			image: context.image,
			resources: context.computeProfile.resources,
			computeProfile: context.computeProfile.name,
			schedulingMetadata: context.schedulingMetadata,
			sessionEnv: executionEnv,
			entryNotebook,
			launchStrategy: launchStrategy.strategy,
			launchMode: 'job' as const,
			jobRunner: live ? jobLiveRunner(run) : undefined,
			assetUrl: live ? sandbox.assetUrl : undefined,
			notebookBridge: this.deps.appBaseUrl ? this.deps.notebookBridge : undefined,
			// Never a mount: an unattended sandbox must not write through to the
			// workspace mirror, and outputs belong under the run prefix only.
			workspaceLoadMode: 'copy-only' as const,
			workspacePrefix,
			workspaceOverlay: launchSource.workspaceOverlay,
			versionedPaths: currentPublication(notebook.source)?.supporting?.roots,
			workspaceRemovePaths: launchSource.workspaceRemovePaths,
			...pullSourceGitOptions(notebook.source, syncedPaths, pinned?.root_path),
			workspaceArchive: syncedPaths?.workspaceArchive,
		};
	}
}
