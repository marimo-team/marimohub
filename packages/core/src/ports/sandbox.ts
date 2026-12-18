import type { SchedulingMetadata } from '../schedulingMetadata';
import { BadRequestError } from '../errors';
import type { SignedObjectRequest } from './bucket';
import type { NotebookId, ProjectId, SandboxId, UserId } from '../ids';
import type { SandboxStartupPhase } from '../constants';
import type { Millis } from '../duration';
import type { Timings } from '../timing';

type ExecFailureCode = 'COMMAND_FAILED' | 'SPAWN_FAILED' | 'BACKEND_ERROR';

export type ExecResult =
	| { success: true; stdout: string; stderr: string }
	| {
			success: false;
			stdout: string;
			stderr: string;
			error: { code: ExecFailureCode };
	  };

export function execResult(
	success: boolean,
	stdout: string,
	stderr: string,
	failureCode: ExecFailureCode = 'COMMAND_FAILED',
): ExecResult {
	return success
		? { success: true, stdout, stderr }
		: { success: false, stdout, stderr, error: { code: failureCode } };
}

export interface GitCheckoutOptions {
	targetDir?: string;
	branch?: string;
}

export interface MountBucketOptions {
	/**
	 * What to mount: the storage bucket name when `endpoint` is set, otherwise a
	 * provider-managed bucket handle (for providers that mount without an endpoint).
	 */
	bucketName: string;
	mountPath: string;
	prefix: string;
	/**
	 * S3-compatible endpoint. Optional — some providers mount a bucket directly,
	 * with no endpoint or credentials passed into the sandbox.
	 */
	endpoint?: string;
	credentials?: {
		accessKeyId: string;
		secretAccessKey: string;
	};
}

export interface StartProcessOptions {
	processId?: string;
	cwd?: string;
	env?: Record<string, string | undefined>;
	timeout?: number;
}

export interface LaunchProcessOptions extends Omit<StartProcessOptions, 'timeout'> {
	setup?: string;
	port: number;
	/** Readiness mode; the shared launch supervisor currently uses TCP. */
	waitForPort?: Omit<WaitForPortOptions, 'timeout'>;
	/** One deadline shared by setup and readiness. Zero disables the deadline. */
	startupTimeout: number;
}

export interface WaitForPortOptions {
	mode?: 'http' | 'tcp';
	path?: string;
	timeout?: number;
}

export interface SandboxProcess {
	readonly id: string;
	readonly command: string;
	kill(signal?: string): Promise<void>;
	waitForPort(port: number, options?: WaitForPortOptions): Promise<void>;
	getLogs(): Promise<{ stdout: string; stderr: string }>;
}

export interface SandboxLaunchTimings {
	setup: number;
	start: number;
	waitport: number;
}

export type SandboxLaunchFailureReason =
	| 'setup_exit'
	| 'setup_timeout'
	| 'kernel_exit'
	| 'readiness_timeout'
	| 'transport_failure';

export type SandboxLaunchResult =
	| {
			success: true;
			process: SandboxProcess;
			/** Required when supportsLaunchSetupOutput is true and setup was supplied. */
			setupOutput?: { stdout: string; stderr: string };
			timings: SandboxLaunchTimings;
	  }
	| {
			success: false;
			reason: SandboxLaunchFailureReason;
			exitCode?: number;
			stdout: string;
			stderr: string;
			timings: SandboxLaunchTimings;
	  };

export type ReadFileResult =
	| { success: true; content: string; encoding?: 'utf-8' | 'base64' }
	| {
			success: false;
			content: '';
			error: {
				code: 'NOT_FOUND' | 'READ_FAILED' | 'BACKEND_ERROR';
				reason?: string;
				exec_code?: ExecFailureCode;
				stdout_bytes?: number;
				/** Internal diagnostics; do not serialize raw sandbox output into operational logs. */
				stderr?: string;
			};
	  };

export function readFileFailure(
	code: 'NOT_FOUND' | 'READ_FAILED' | 'BACKEND_ERROR' = 'READ_FAILED',
): ReadFileResult {
	return { success: false, content: '', error: { code } };
}

export interface BoundedReadOptions {
	/** Nonnegative safe integer whose base64 size is also a safe integer. */
	maxBytes: number;
	/** Positive, at most 2^31 - 1 ms; fractional milliseconds round up. */
	timeoutMs: number;
}

export interface BoundedBatchReadOptions extends BoundedReadOptions {
	/** Maximum sum of decoded file bytes, independent of per-file limits. */
	maxTotalBytes: number;
}

export interface FileInfo {
	name: string;
	absolutePath: string;
	relativePath: string;
	type: 'file' | 'directory' | 'symlink' | 'other';
	size: number;
}

export type ListFilesResult =
	| { success: true; files: FileInfo[] }
	| {
			success: false;
			files: [];
			error: { code: 'NOT_A_DIRECTORY' | 'LIST_FAILED' | 'BACKEND_ERROR' };
	  };

export function listFilesFailure(
	code: 'NOT_A_DIRECTORY' | 'LIST_FAILED' | 'BACKEND_ERROR' = 'LIST_FAILED',
): ListFilesResult {
	return { success: false, files: [], error: { code } };
}

export interface ListFilesOptions {
	recursive?: boolean;
	includeHidden?: boolean;
}

export interface ExposePortOptions {
	hostname: string;
	token?: string;
	name?: string;
}

export interface ExposePortResult {
	url: string;
}

export interface ExecStreamOptions {
	timeout?: number;
}

export interface ExecOptions {
	timeout?: number;
	maxOutputBytes?: number;
}

/** One file to write into a sandbox. `Uint8Array` content is written verbatim. */
export interface SandboxFileWrite {
	path: string;
	content: string | Uint8Array;
}

export interface SetEnvVarsOptions {
	/** Apply each var only when the sandbox does not already define it. */
	onlyIfUnset?: boolean;
}

export interface SandboxInstance {
	setNotebookIdentity?(notebook: SandboxNotebook, signal: AbortSignal): Promise<void>;
	/**
	 * Return undefined only before dispatch to permit exec fallback.
	 * Reject after dispatch to prevent mutation replay. Bound response size and duration.
	 */
	requestLifecycle?(
		directory: string,
		request: Record<string, unknown>,
	): Promise<string | undefined>;

	/** Credential-free, serializable provider locator, available after readiness. */
	readonly reconnectReference?: string;
	/** HOME in sandbox file coordinates; adapters with mapped process paths must provide this. */
	getHomeDirectory?(): Promise<string>;
	/** Whether `mountBucket` is a real backend capability rather than a copy fallback signal. */
	readonly supportsBucketMount?: boolean;
	resolveProcessPath?(path: string): string;
	/** Map a sandbox-local URL to the address reachable by its processes. */
	resolveProcessUrl?(url: string): string;
	isPortReady?(port: number, options?: Omit<WaitForPortOptions, 'timeout'>): Promise<boolean>;
	/**
	 * Resolve the backing sandbox without running anything in it, so an adapter
	 * that creates lazily pays its create here rather than inside whichever call
	 * touches it first. Optional: callers fall back to a no-op `exec`, which forces
	 * the same resolution at the cost of a command round-trip.
	 */
	ready?(): Promise<void>;
	exec(cmd: string, options?: ExecOptions): Promise<ExecResult>;
	/** Internal commands with stdin, without session environment injection. */
	execInput?(cmd: string, input: Uint8Array, options?: ExecOptions): Promise<ExecResult>;
	execStream(cmd: string, options?: ExecStreamOptions): Promise<ReadableStream>;
	readFile(path: string): Promise<ReadFileResult>;
	/** Reject symlinks/nonregular files; cap transport bytes and cancel on deadline/overflow. */
	readFileBounded?(path: string, options: BoundedReadOptions): Promise<ReadFileResult>;
	/** Scoped requests travel via private stdin only. Never return provider diagnostics.
	 * Upload must check that the fingerprinted source is still current.
	 * Download must validate the exact length before atomic replacement.
	 */
	directFiles?: {
		fingerprint(path: string, size: number): Promise<{ version: string; sha256: string }>;
		upload(
			path: string,
			size: number,
			version: string,
			request: SignedObjectRequest,
		): Promise<void>;
		download(path: string, size: number, request: SignedObjectRequest): Promise<void>;
	};
	/** Reject unsafe or changing files and check for late errors before ending the iterator.
	 * When supplied, require the original directFiles fingerprint version from the first read.
	 */
	readFileStream?(path: string, size: number, version?: string): AsyncIterable<Uint8Array>;
	/** Stage beside the destination and replace only after clean EOF and an exact size match. */
	writeFileStream?(path: string, chunks: AsyncIterable<Uint8Array>, size: number): Promise<void>;
	/** Maximum paths per bounded read. Defaults to 16 for adapters with the original contract. */
	readonly maxReadBatchFiles?: number;
	/**
	 * Up to maxReadBatchFiles paths, with the single-file safety checks and results in input order.
	 * Enforce maxTotalBytes and the shared deadline before returning any successful batch.
	 * Missing files are per-file results; transport/protocol/aggregate failures fail every result.
	 */
	readFilesBounded?(
		paths: readonly string[],
		options: BoundedBatchReadOptions,
	): Promise<ReadFileResult[]>;
	/**
	 * List entries below a directory. An existing non-directory path returns
	 * `NOT_A_DIRECTORY`; it must never succeed with an empty file list.
	 */
	listFiles(path: string, options?: ListFilesOptions): Promise<ListFilesResult>;
	/**
	 * Write a set of files, creating parent directories. Always a set, so the
	 * adapter owns HOW: a backend with a native multi-file API sends one call,
	 * others loop with bounded parallelism — the caller never has to know which.
	 *
	 * `content` may be raw bytes, written verbatim; a backend whose write channel
	 * carries only text armors them itself. Callers must bound how much they pass
	 * at once — the whole set is resident in memory.
	 *
	 * An adapter that retries internally sets `retryable: false` on the error it
	 * throws once its retry budget expires; the hub does not retry that error.
	 */
	writeFiles(files: readonly SandboxFileWrite[]): Promise<void>;
	gitCheckout(repo: string, options?: GitCheckoutOptions): Promise<void>;
	/**
	 * Set env vars for every subsequent command and process in the sandbox.
	 * `onlyIfUnset` makes each var a fallback: the sandbox keeps its own value
	 * (image ENV, profile) when one is already defined. A key set both ways gets
	 * the forced value.
	 */
	setEnvVars(vars: Record<string, string>, options?: SetEnvVarsOptions): Promise<void>;
	mountBucket(options: MountBucketOptions): Promise<void>;
	unmountBucket(mountPath: string): Promise<void>;
	startProcess(cmd: string, options?: StartProcessOptions): Promise<SandboxProcess>;
	/**
	 * Opt into opportunistic workspace/session/bridge writes and setup inside launchProcess.
	 * Requires binary-safe writeFiles,
	 * python3 on PATH for the command transport, and launchProcess results with
	 * separate setup stdout/stderr on success and failure. Headless prepare()
	 * still completes setup before it returns.
	 */
	readonly supportsLaunchSetupOutput?: boolean;
	/**
	 * Start a checked setup + long-running process and wait for readiness as one
	 * adapter-owned operation. Optional for compatibility with external adapters.
	 */
	launchProcess?(cmd: string, options: LaunchProcessOptions): Promise<SandboxLaunchResult>;
	/**
	 * Reserve routing before the kernel opens its port. Return the stable URL when
	 * exposePort needs a running kernel; exposePort completes readiness afterward.
	 */
	prepareExposure?(port: number, options: ExposePortOptions): Promise<ExposePortResult | void>;
	/** Called before launch if prepareExposure does not return a URL, then after readiness. */
	exposePort(port: number, options: ExposePortOptions): Promise<ExposePortResult>;
	destroy(): Promise<void>;
	/** For asynchronous deletes, confirm provider absence without creating or starting compute. */
	isAbsent?(): Promise<boolean>;
	/**
	 * Return and CLEAR phase timings the adapter recorded internally — e.g. an
	 * adapter that resolves its sandbox lazily can report what the first call
	 * actually spent. Optional; the provisioner folds them into its own timings.
	 */
	drainTimings?(): Timings;
	/**
	 * Return and CLEAR non-duration counters the adapter accumulated — e.g. how
	 * many blocking commands a provision sent. Optional.
	 */
	drainCounters?(): Record<string, number>;
}

export interface ActiveSandbox {
	id: SandboxId;
	/** ISO timestamp the provider reports for sandbox creation, if available. */
	createdAt?: string;
}

/** Backend-neutral resources requested for one sandbox. Empty means provider defaults. */
export interface ComputeResources {
	/** CPU cores. Fractional values are allowed. */
	cpu?: number;
	/** Memory in bytes. */
	memoryBytes?: number;
	/** Provider GPU type, optionally suffixed with a count (for example, `A100:2`). */
	gpu?: string;
}

export function sameComputeResources(a: ComputeResources, b: ComputeResources): boolean {
	return a.cpu === b.cpu && a.memoryBytes === b.memoryBytes && a.gpu === b.gpu;
}

/** A per-user directory selected before the sandbox Pod is created. */
export interface SandboxUserHome {
	/** Profile-facing directory key, currently the user's canonical email. */
	key: string;
	/** User-facing path inside the sandbox. */
	path: string;
}

/**
 * Who a sandbox is for. Adapters that partition compute per tenant (an Armada
 * queue, a Kubernetes namespace) key on it; the rest ignore it.
 */
export interface SandboxOwner {
	projectId: ProjectId;
	userId?: UserId;
}

/** Notebook identity at creation time, for provider-side resource diagnostics. */
export interface SandboxNotebook {
	projectId: ProjectId;
	notebookId: NotebookId;
	/**
	 * User-controlled text with arbitrary Unicode and length, including empty strings.
	 * Adapters must handle all values within provider metadata limits, omitting the title if needed.
	 */
	title: string;
}

export interface SandboxStartupProgress {
	phase: SandboxStartupPhase;
	/** Public-facing text: no credentials, infrastructure identifiers, or raw logs. */
	detail?: string;
}

export interface SandboxStartupSnapshot extends SandboxStartupProgress {
	attempt: number;
	started_at: string;
	observed: SandboxStartupPhase[];
}

export function resolveSchedulingMetadata(
	provider: SandboxProvider,
	defaults?: SchedulingMetadata | null,
	overrides?: SchedulingMetadata,
): SchedulingMetadata | undefined {
	if (!defaults && !overrides) return;
	const result: SchedulingMetadata = {};
	for (const kind of ['labels', 'annotations'] as const) {
		const entries = { ...defaults?.[kind], ...overrides?.[kind] };
		if (Object.keys(entries).length > 0) result[kind] = entries;
	}
	if (!result.labels && !result.annotations) return;
	if (!provider.validateSchedulingMetadata) {
		throw new BadRequestError('Scheduling metadata is disabled for this deployment');
	}
	// Recheck the effective policy at launch in case the operator revoked a value.
	provider.validateSchedulingMetadata(result);
	return result;
}

export interface CreateSandboxOptions {
	schedulingMetadata?: SchedulingMetadata;
	/** Trusted pod annotations for a fresh allocation. Never supplied by the HTTP client. */
	annotations?: Record<string, string>;
	/** Best-effort startup updates; adapters may ignore this hook. */
	onProgress?: (progress: SandboxStartupProgress) => void;
	notebook?: SandboxNotebook;
	/**
	 * May the adapter reconnect to an existing sandbox with this id instead of
	 * creating one? Default true — teardown/reconnect re-resolve by id and need it.
	 * A fresh provision passes false: nothing can match yet, so the lookup is a
	 * wasted round-trip on the critical path.
	 */
	reuse?: boolean;
	/**
	 * Override the adapter's configured default image for THIS sandbox — a
	 * container image (modal/coreweave/docker/kubernetes) or an E2B template id.
	 * Omitted → the adapter's constructor default. Ignored by `local`.
	 */
	image?: string;
	/** Resources resolved by the control plane for this sandbox. */
	resources?: ComputeResources;
	/** Name of the compute profile `resources` came from; adapters may record it for diagnostics. */
	computeProfile?: string;
	/** Optional personal directory for an owner-isolated editor sandbox. */
	userHome?: SandboxUserHome;
	/**
	 * Control-plane idle deadline for this session. Providers may use it to set a
	 * later provider-side backstop; it is not the graceful lifecycle enforcement.
	 */
	sessionIdleTimeoutMs?: Millis;
	/**
	 * Who the sandbox is for, on every call where the caller holds a session
	 * record. Absent where it holds only an id (orphan reconciliation), so an
	 * adapter that keys on it must remember what it learned or look it up.
	 */
	owner?: SandboxOwner;
}

export interface ConnectSandboxOptions extends CreateSandboxOptions {
	/** Opaque reference obtained from a ready instance, never from a user request. */
	reconnectReference?: string;
}

export interface WarmPoolSupport {
	/** Guaranteed lifetime from before creation; null means no provider lifetime cap. */
	maxLifetimeMs: number | null;
	/** Serializable creation inputs not represented by environment variables, such as loaded templates. */
	configuration?: unknown;
}

export interface SandboxProvider {
	/** Opt-in requires strict reconnect and idempotent destruction by the original sandbox ID. */
	readonly warmPool?: WarmPoolSupport;
	/** Absent when the deployment does not accept user scheduling metadata. */
	validateSchedulingMetadata?(metadata: SchedulingMetadata): void;
	readonly capabilities?: {
		multiPort: boolean;
		/** Editor mount paths depend on the sandbox ID and must be refreshed on attach. */
		sessionSpecificPaths?: boolean;
		/** Applies resources.cpu and resources.memoryBytes from compute profiles. */
		computeProfiles?: boolean;
		/** Applies resources.gpu from compute profiles; implies computeProfiles. */
		gpuProfiles?: boolean;
	};
	/** Warm process-local transport state only; never create, execute or modify a sandbox. */
	preconnect?(
		id: SandboxId,
		options: { reconnectReference: string; timeoutMs: number; signal: AbortSignal },
	): Promise<boolean>;
	create(id: SandboxId, options?: CreateSandboxOptions): SandboxInstance;
	/** Attach without creating; a missing or stopped sandbox must fail on first use. */
	connectExisting?(id: SandboxId, options?: ConnectSandboxOptions): SandboxInstance;
	/** Reclaim runtime compute without starting a missing/stopped sandbox; durable metadata may remain. */
	destroyExisting?(id: SandboxId, options?: ConnectSandboxOptions): Promise<void>;
	/**
	 * Proxy an incoming request to a sandbox's exposed port.
	 * Returns a Response if the request matched a sandbox URL, null otherwise.
	 */
	proxy(request: Request): Promise<Response | null>;
	/**
	 * List the sandboxes the provider currently considers live, scoped to those
	 * THIS deployment owns (never co-tenant sandboxes in a shared account).
	 *
	 * Optional: providers that cannot enumerate omit it, and the reconciler skips
	 * provider-truth reconciliation for them. The returned `id` MUST equal the
	 * `sandbox_id` stored on the session record, so the reconciler can match a
	 * provider sandbox back to its record (or detect that none exists).
	 */
	listActive?(): Promise<ActiveSandbox[]>;
	[Symbol.asyncDispose]?(): PromiseLike<void>;
}

/**
 * OPTIONAL, backend-specific capability, deliberately kept OFF the
 * `SandboxInstance`/`SandboxProvider` contract so it never bloats what every
 * adapter must implement. Only CoreWeave implements it (gated by
 * `MARIMOHUB_COMPUTE_COREWEAVE_FILESYSTEM_SNAPSHOT`): capture the whole container
 * filesystem (venv, packages, caches) on teardown and boot the next session FROM
 * the snapshot. Detected via `asFilesystemSnapshots()`, mirroring the optional
 * `listActive?()` pattern; a no-op on every other backend.
 *
 * Independent of `MARIMOHUB_PERSIST_WORKSPACE` (vendor-neutral working-dir capture
 * into the bucket); enabling both double-persists state. Both off by default.
 */
export interface FilesystemSnapshots {
	/** Whether the feature is enabled for this provider (its config flag). */
	readonly filesystemSnapshotsEnabled: boolean;
	/** Create a sandbox restored FROM a native snapshot (boots from the image). */
	createFromSnapshot(
		id: SandboxId,
		snapshotId: string,
		options?: CreateSandboxOptions,
	): SandboxInstance;
	/** Capture the full filesystem of a live sandbox; returns the native snapshot id. */
	captureSnapshot(sandbox: SandboxInstance): Promise<{ snapshotId: string; sizeBytes?: number }>;
	/** Delete a native snapshot (best-effort latest-wins GC; tolerates not-found). */
	deleteSnapshot(snapshotId: string): Promise<void>;
}

/**
 * Narrow a provider to its optional `FilesystemSnapshots` capability, or
 * `undefined` when the backend does not support it (or has it disabled). The
 * provisioner gates every snapshot path on this, so non-CoreWeave backends —
 * which never implement these methods — silently skip capture/restore/GC.
 */
export function asFilesystemSnapshots(p: SandboxProvider): FilesystemSnapshots | undefined {
	return hasFilesystemSnapshots(p) ? p : undefined;
}

function hasFilesystemSnapshots(p: SandboxProvider): p is SandboxProvider & FilesystemSnapshots {
	return (
		'filesystemSnapshotsEnabled' in p &&
		p.filesystemSnapshotsEnabled === true &&
		'createFromSnapshot' in p &&
		typeof p.createFromSnapshot === 'function' &&
		'captureSnapshot' in p &&
		typeof p.captureSnapshot === 'function' &&
		'deleteSnapshot' in p &&
		typeof p.deleteSnapshot === 'function'
	);
}
