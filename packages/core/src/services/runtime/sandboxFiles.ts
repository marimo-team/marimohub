import {
	containsRoot,
	validateRoots,
	sameBytes,
	verifySupportingBytes,
	checkSupportingSizes,
	excludedSupportingPath,
	underRoot,
} from '../content/supportingFiles';
import { studioViewRoot } from '../integrations/kinds/marimoStudio';
import { currentPublication } from '../content/localPublication';
import type { WorkspaceManifestEntry } from '../content/workspaceManifest';
import { runWorkspaceCapturePipeline, WORKSPACE_BATCH_BYTES } from './workspaceCapturePipeline';
import { openWorkspaceCaptureIndex } from './workspaceCaptureIndex';
import { captureStream } from './workspaceStreamCapture';
import { runWorkers } from '../../internal/workers';
import { observeRejection } from '../../async';
import {
	WORKSPACE_LIMITS,
	WORKSPACE_BUFFER_LIMIT,
	validateWorkspaceLimits,
	DEFAULT_LOCAL_ENTRY_NOTEBOOK,
	isSafeWorkspacePath,
	isWorkspaceInternalPath,
	workspaceArtifactPaths,
	workspaceDirectoryFromMarkerPath,
	workspaceDirectoryMarkerPath,
} from '../../integrations/remoteWorkspace';
import type { WorkspaceLimits } from '../../integrations/remoteWorkspace';
import { bufferedStream, transferFile, readWorkspaceBytes } from '../content/streamFile';
import { batchByWeight } from '../../batching';
import type { ByteBudget } from './byteBudget';
import { DirectTransferError, sandboxTransfer } from '../../ports/bucket';
import type { Bucket, BucketObject } from '../../ports/bucket';
import { NotFoundError, PreconditionFailedError } from '../../errors';
import { Semaphore, mapWithConcurrency, settleAllOrThrow } from '../../concurrency';
import type { NotebookWorkspaceService } from '../content/NotebookWorkspaceService';
import type { NotebookId, ProjectId } from '../../ids';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import { listFilesFailure } from '../../ports/sandbox';
import type {
	FileInfo,
	ListFilesResult,
	ReadFileResult,
	SandboxInstance,
} from '../../ports/sandbox';
import { MAX_ARTIFACT_BYTES, MAX_WORKSPACE_BYTES } from '../../constants';
import { shellQuote } from './shell';

import { isRegenerableArtifactPath } from '../../integrations/workspaceIgnore';
import { workspacePages } from '../catalog/storage';
import type { LocalPublicationToken } from '../content/localPublication';
import type { CommitSessionInput, SessionArtifacts } from '../content/NotebookService';
import { decodeUtf8PreservingBom } from '../../text';

/**
 * Restore GETs touch only the object store and byte-bounded API memory, so they
 * can fan out further than capture reads, which contend on the sandbox command
 * channel.
 */
const RESTORE_FETCH_CONCURRENCY = 32;
const CAPTURE_FILE_CONCURRENCY = 8;
// Acquire before opening either endpoint so queued sessions hold no connections or buffers.
const largeTransfers = new Semaphore(4);
// Leave command capacity for lifecycle operations while a workspace is in flight.
const WORKSPACE_TRANSFERS = 2;

// Reserve a full per-file budget for each read/upload slot, regardless of listed size.
function captureReadConcurrency(maxTotalBytes: number, readLimit: number): number {
	return Math.max(
		1,
		Math.min(
			CAPTURE_FILE_CONCURRENCY,
			Math.floor(Math.min(MAX_WORKSPACE_BYTES, maxTotalBytes) / readLimit),
		),
	);
}
export const CAPTURE_READ_TIMEOUT_MS = 10_000;
const warnedUnsupportedSandboxes = new WeakSet<SandboxInstance>();

function supportsBoundedReads(sandbox: SandboxInstance): boolean {
	if (typeof sandbox.readFileBounded === 'function') return true;
	if (!warnedUnsupportedSandboxes.has(sandbox)) {
		warnedUnsupportedSandboxes.add(sandbox);
		console.warn(
			'Sandbox adapter does not implement readFileBounded; artifact and workspace capture are disabled. ' +
				'New sandbox changes will not be saved; stored content is preserved. ' +
				'Implement readFileBounded to enable capture.',
		);
	}
	return false;
}

/**
 * Attempts for an idempotent sandbox transfer. A backend stream can reset mid-call
 * (see RUNBOOK H1: a transient gRPC `ECONNRESET` took down a replica); replaying
 * the same bytes to the same path is safe, so a failed restore should not sink
 * the whole session.
 */
const SANDBOX_TRANSFER_ATTEMPTS = 3;

function shouldStream(size: number, supported: boolean, operation: 'restore' | 'capture') {
	if (!supported && size > WORKSPACE_BUFFER_LIMIT)
		throw new Error(`Large workspace ${operation} requires streaming storage and compute`);
	return supported && size > WORKSPACE_BATCH_BYTES;
}

/**
 * An adapter that already spent its own retry budget marks the final error `retryable: false`,
 * so this layer does not multiply that budget.
 */
function isRetryable(error: unknown): boolean {
	return !(
		typeof error === 'object' &&
		error !== null &&
		'retryable' in error &&
		error.retryable === false
	);
}

/** Retry an idempotent op through transient backend faults, with linear backoff. */
async function withRetry<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		signal?.throwIfAborted();
		try {
			return await op();
		} catch (err) {
			if (attempt >= SANDBOX_TRANSFER_ATTEMPTS || !isRetryable(err)) throw err;
			await new Promise((resolve) => {
				setTimeout(resolve, 100 * attempt);
			});
		}
	}
}

async function createSandboxDirectories(
	sandbox: SandboxInstance,
	directories: readonly string[],
): Promise<void> {
	const execute = (command: string) =>
		withRetry(async () => {
			const result = await sandbox.exec(command);
			if (!result.success) throw new Error(`sandbox mkdir failed: ${result.stderr}`);
		});
	const maxCommandLength = 3800;
	let command = 'mkdir -p';
	for (const directory of new Set(directories)) {
		const argument = ` ${shellQuote(directory)}`;
		if (command.length > 'mkdir -p'.length && command.length + argument.length > maxCommandLength) {
			await execute(command);
			command = 'mkdir -p';
		}
		command += argument;
	}
	if (command.length > 'mkdir -p'.length) await execute(command);
}

/** One recursive listing of the working directory, shared by teardown's readers. */
export type WorkspaceListing = () => Promise<ListFilesResult>;

export function sharedWorkspaceListing(
	sandbox: SandboxInstance,
	workingDir: string,
): WorkspaceListing {
	let listing: Promise<ListFilesResult> | undefined;
	return () =>
		(listing ??= Promise.resolve().then(() =>
			sandbox.listFiles(workingDir, { recursive: true, includeHidden: true }),
		));
}

/** `commitSession` owns these; capture never uploads or mirror-deletes them. */
function isRootSourceFile(rel: string, entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK): boolean {
	return rel === entryNotebook || rel === 'pyproject.toml';
}

// Hooks are executable code; restoring them would run user-supplied scripts on
// the next `git` command if file modes were ever preserved.
function isGitHooksPath(rel: string): boolean {
	const segments = rel.split('/');
	return segments.some((segment, index) => segment === '.git' && segments[index + 1] === 'hooks');
}

function isCaptureExcluded(rel: string, entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK): boolean {
	return isMirrorProtected(rel, entryNotebook) || isGitHooksPath(rel);
}

/**
 * The files API can store regenerable paths. Capture does not own those copies.
 */
function isMirrorProtected(rel: string, entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK): boolean {
	return isRootSourceFile(rel, entryNotebook) || isRegenerableArtifactPath(rel);
}

function parentDirectory(rel: string): string {
	return rel.slice(0, Math.max(0, rel.lastIndexOf('/')));
}

/** The repository a path belongs to (`.git`, `pkg/.git`, …), or null outside any `.git`. */
function gitGroupOf(rel: string): string | null {
	const segments = rel.split('/');
	const index = segments.indexOf('.git');
	return index === -1 ? null : segments.slice(0, index + 1).join('/');
}

/**
 * Capture priority under the shared count/byte budget. `.git` is handled
 * separately; the rest must not let marimo caches or dotfiles crowd out data.
 */
function captureTier(rel: string): number {
	const segments = rel.split('/');
	if (segments.includes('__marimo__')) return 1;
	if (segments.some((segment) => segment.startsWith('.'))) return 2;
	return 0;
}

export interface WorkspaceRestoreStats {
	objectCount: number;
	bytes: number;
}

/** Trusted workspace-relative paths and their immutable source keys. */
export type WorkspaceOverlay = readonly {
	path: string;
	key: string;
	file?: WorkspaceManifestEntry;
}[];

export async function loadWorkspaceOverlay(
	bucket: Bucket,
	workingDir: string,
	overlay: WorkspaceOverlay = [],
) {
	return mapWithConcurrency(
		overlay,
		RESTORE_FETCH_CONCURRENCY,
		async ({ path, key, file }) => {
			const object = await bucket.get(key);
			if (!object) throw new NotFoundError(`Workspace source ${key} not found`);
			const content = await object.bytes();
			if (file) await verifySupportingBytes(file, content);
			return { path: `${workingDir}/${path}`, content };
		},
		{ drainOnError: true },
	);
}

export interface WorkspaceRestoreOptions {
	/** Receives ordinary file batches after readiness, with retries owned by restoreWorkspace. */
	writeFiles?: SandboxInstance['writeFiles'];
	limits?: WorkspaceLimits;
	/** Replaces matching workspace files in the first write batch. */
	overlay?: WorkspaceOverlay;
	/** Trusted generated files, outside source quotas; added only when absent from the listing and overlay. */
	defaultFiles?: readonly { path: string; content: Uint8Array }[];
	requireComplete?: boolean;
	/** Bucket reads can precede readiness. Sandbox writes must wait. */
	waitUntilReady?: () => Promise<void>;
	/** Bounds early reads and the next batch fetched during a write. */
	prefetchBudget?: ByteBudget;
	/** Relative path roots owned by another restore and therefore skipped. */
	excludeRelativeRoots?: readonly string[];
}

function reserveWorkspaceFile(
	budget: { files: number; bytes: number },
	size: number,
	limits: WorkspaceLimits,
	message: string,
	maxFileBytes = Math.min(WORKSPACE_BUFFER_LIMIT, limits.maxFileBytes),
) {
	budget.files++;
	budget.bytes += size;
	if (
		!Number.isSafeInteger(size) ||
		size < 0 ||
		size > maxFileBytes ||
		budget.files > limits.maxFiles ||
		budget.bytes > limits.maxTotalBytes
	)
		throw new Error(message);
}

/**
 * Copy workspace objects as raw bytes in batches. Overlays replace matching files in the first batch.
 * File writes create parent directories. Directory markers restore empty directories.
 */
export async function restoreWorkspace(
	sandbox: SandboxInstance,
	bucket: Bucket,
	sourcePrefix: string,
	workingDir: string,
	options: WorkspaceRestoreOptions = {},
): Promise<WorkspaceRestoreStats> {
	// Check listed sizes before any body read or sandbox write, including on later pages.
	const limits = validateWorkspaceLimits(options.limits ?? WORKSPACE_LIMITS);
	const writeFiles = options.writeFiles ?? sandbox.writeFiles.bind(sandbox);
	const overlay = options.overlay ?? [];
	const overlayPaths = new Set(overlay.map(({ path }) => path));
	const defaults = new Map<string, Uint8Array>();
	const excluded = (path: string) => underRoot(path, options.excludeRelativeRoots);
	for (const { path, content } of options.defaultFiles ?? []) {
		if (!isSafeWorkspacePath(path) || isWorkspaceInternalPath(path) || isGitHooksPath(path))
			throw new Error(`restoreWorkspace: unsafe default path: ${path}`);
		if (!overlayPaths.has(path) && !defaults.has(path) && !excluded(path))
			defaults.set(path, content);
	}

	// Immutable source files take priority over ordinary files in the workspace budget.
	const budget = { files: 0, bytes: 0 };
	for (const { key, file } of overlay) {
		const bytes = file?.size_bytes ?? (await bucket.head(key))?.size;
		if (bytes === undefined) throw new NotFoundError(`Workspace source ${key} not found`);
		reserveWorkspaceFile(
			budget,
			bytes,
			limits,
			'restoreWorkspace: source overlay exceeds workspace limits',
		);
	}

	const wanted: { key: string; dest: string; size: number; etag: string }[] = [];
	const streamed: typeof wanted = [];
	const canStream = !!(sandbox.writeFileStream && bucket.getStream);
	const directories: string[] = [];
	for await (const page of workspacePages(bucket, sourcePrefix)) {
		for (const obj of page.objects) {
			const rel = obj.key.slice(sourcePrefix.length);
			// A skipped or oversized file still shadows a generated default.
			defaults.delete(rel);
			const markerDirectory = workspaceDirectoryFromMarkerPath(rel);
			const path = markerDirectory ?? rel;
			if (!path || isGitHooksPath(path) || excluded(path)) continue;
			// Bucket keys are untrusted. Validate both files and directories before joining the mount path.
			if (!isSafeWorkspacePath(path) || isWorkspaceInternalPath(path)) {
				if (options.requireComplete)
					throw new Error(`restoreWorkspace: unsafe workspace path: ${path}`);
				console.warn(`restoreWorkspace: unsafe workspace path; skipping ${path}`);
				continue;
			}
			if (markerDirectory !== null) {
				directories.push(`${workingDir}/${path}`);
				continue;
			}
			if (overlayPaths.has(rel)) continue;
			if (!Number.isSafeInteger(obj.size) || obj.size < 0)
				throw new Error('Invalid workspace object size');
			if (obj.size > limits.maxFileBytes) {
				if (options.requireComplete) {
					throw new Error(
						`restoreWorkspace: per-file cap (${limits.maxFileBytes}) exceeded: ${rel} (${obj.size} bytes)`,
					);
				}
				console.warn(
					`restoreWorkspace: per-file cap (${limits.maxFileBytes}) exceeded; skipping ${rel} (${obj.size} bytes)`,
				);
				continue;
			}
			const exceeded =
				budget.files >= limits.maxFiles
					? `file count cap (${limits.maxFiles})`
					: budget.bytes + obj.size > limits.maxTotalBytes
						? `total-byte cap (${limits.maxTotalBytes})`
						: undefined;
			if (exceeded) {
				const message = `restoreWorkspace: ${exceeded} exceeded: ${obj.key}`;
				if (options.requireComplete) throw new Error(message);
				console.warn(message);
				continue;
			}
			budget.files++;
			budget.bytes += obj.size;
			const stream = shouldStream(obj.size, canStream, 'restore');
			(stream ? streamed : wanted).push({
				key: obj.key,
				etag: obj.etag,
				dest: `${workingDir}/${rel}`,
				size: obj.size,
			});
		}
	}
	const defaultFiles = Array.from(defaults, ([path, content]) => ({
		path: `${workingDir}/${path}`,
		content,
	}));
	const overlayFiles = await loadWorkspaceOverlay(bucket, workingDir, overlay);

	// File writes create parents, but an empty workspace still needs a working directory.
	if (
		streamed.length === 0 &&
		wanted.length === 0 &&
		overlayFiles.length === 0 &&
		defaultFiles.length === 0
	) {
		await options.waitUntilReady?.();
		await createSandboxDirectories(sandbox, directories.length > 0 ? directories : [workingDir]);
		return { objectCount: 0, bytes: 0 };
	}

	let objectCount = 0;
	let bytes = 0;
	let ready = !options.waitUntilReady;
	const batches =
		wanted.length > 0
			? batchByWeight(wanted, { weight: (item) => item.size, maxWeight: WORKSPACE_BATCH_BYTES })
			: [[]];
	const fetchBatch = (batch: (typeof batches)[number]) =>
		mapWithConcurrency(
			batch,
			RESTORE_FETCH_CONCURRENCY,
			async (f) => {
				const body = await readWorkspaceBytes(bucket, f.key, f.size, limits);
				if (!body) {
					if (options.requireComplete) {
						throw new Error(`restoreWorkspace: listed object is missing: ${f.key}`);
					}
					return;
				}
				if (options.requireComplete && f.etag && body.object.etag !== f.etag)
					throw new Error('Workspace object changed during restore');
				return { path: f.dest, content: body.bytes };
			},
			{ drainOnError: true },
		);
	const startBatch = (batch: (typeof batches)[number], reserve: boolean) => {
		const reservation = reserve
			? options.prefetchBudget?.tryReserve(batch.reduce((sum, f) => sum + f.size, 0))
			: undefined;
		if (reserve && options.prefetchBudget && !reservation) return;
		const loaded = fetchBatch(batch);
		observeRejection(loaded);
		return { loaded, reservation };
	};
	let pending: ReturnType<typeof startBatch>;
	try {
		for (let index = 0; index < batches.length; index++) {
			let current = pending ?? startBatch(batches[index], !ready);
			pending = undefined;
			if (!current) {
				await options.waitUntilReady?.();
				ready = true;
				current = startBatch(batches[index], false)!;
			}
			using _reservation = current.reservation;
			const fetched = await current.loaded;
			const hasOverlay = overlayFiles.length > 0;
			const files = [
				...overlayFiles.splice(0),
				...fetched.filter((f) => f !== undefined),
				...defaultFiles.splice(0),
			];
			await options.waitUntilReady?.();
			ready = true;
			// Overlay buffers are outside the prefetch budget; do not add lookahead while they are live.
			if (!hasOverlay && index + 1 < batches.length) {
				pending = startBatch(batches[index + 1], true);
			}
			await settleAllOrThrow([
				createSandboxDirectories(sandbox, directories.splice(0)),
				files.length > 0 ? withRetry(() => writeFiles(files)) : Promise.resolve(),
			]);
			objectCount += files.length;
			for (const f of files) bytes += f.content.byteLength;
		}
	} finally {
		// A failed write must not leave lookahead reads or their reservation behind.
		if (pending) {
			await pending.loaded.catch(() => {});
			pending.reservation?.[Symbol.dispose]();
		}
	}
	await runWorkers({
		items: streamed,
		concurrency: WORKSPACE_TRANSFERS,
		onError: 'stop',
		run: async (file) => {
			// Only retry before dispatch. A replay could accept a replaced destination as its baseline.
			await largeTransfers.run(async () => {
				const direct = bucket.directTransfers;
				const files = sandbox.directFiles;
				if (direct && files && file.etag) {
					const request = await withRetry(() => direct.download(file.key, file.etag));
					await sandboxTransfer('download', () => files.download(file.dest, file.size, request));
					return;
				}
				const object = await withRetry(async () => {
					let stream = await bucket.getStream!(file.key);
					if (stream === undefined && limits.maxFileBytes <= WORKSPACE_BUFFER_LIMIT) {
						const body = await readWorkspaceBytes(bucket, file.key, file.size, limits);
						if (body) stream = { ...body.object, body: bufferedStream(body.bytes) };
					}
					if (!stream)
						throw new Error(`Large workspace object unavailable for streaming: ${file.key}`);
					return stream;
				});
				try {
					if (object.size !== file.size)
						throw new Error('Workspace object size changed during restore');
					if (file.etag && file.etag !== object.etag)
						throw new Error('Workspace object changed during restore');
					await transferFile(object.body, file.size, (source) =>
						sandbox.writeFileStream!(file.dest, source, file.size),
					);
				} finally {
					await object.body.cancel().catch(() => {});
				}
			});
			objectCount++;
			bytes += file.size;
		},
	});
	return { objectCount, bytes };
}

function taggedCaches(listed: readonly FileInfo[]) {
	const files = listed.filter(
		({ relativePath }) =>
			isSafeWorkspacePath(relativePath) && !isWorkspaceInternalPath(relativePath),
	);
	const taggedDirectories = new Set<string>();
	const seen = new Set<string>();
	for (const file of files) {
		const rel = file.relativePath;
		if (seen.has(rel)) throw new Error('Invalid workspace listing');
		seen.add(rel);
		if (file.type === 'file' && (rel === 'CACHEDIR.TAG' || rel.endsWith('/CACHEDIR.TAG'))) {
			taggedDirectories.add(parentDirectory(rel));
		}
	}
	const isTaggedCache = (rel: string): boolean => {
		if (taggedDirectories.has('')) return true;
		for (let path = rel; path; path = parentDirectory(path)) {
			if (taggedDirectories.has(path)) return true;
		}
		return false;
	};
	const outermost = [...taggedDirectories].filter(
		(directory) => directory === '' || !isTaggedCache(parentDirectory(directory)),
	);
	return { files, isTaggedCache, taggedRoots: taggedDirectories.has('') ? [''] : outermost };
}

class WorkspaceReadError extends Error {
	override readonly name = 'WorkspaceReadError';
	readonly reason: string;
	constructor(reason: string) {
		super('Workspace file read failed');
		// External adapters may include private diagnostics in their reason field.
		this.reason = [
			'incomplete_batch',
			'incomplete_read',
			'invalid_response',
			'size_mismatch',
			'transport_error',
			'timeout',
			'size_limit',
			'output_limit',
			'invalid_batch',
			'invalid_base64',
			'exec_failed',
			'invalid_options',
			'invalid_path',
			'not_regular',
			'io_error',
			'permission_denied',
			'not_found',
			'NOT_FOUND',
			'BACKEND_ERROR',
			'READ_FAILED',
		].includes(reason)
			? reason
			: 'other';
	}
}

async function readWorkspaceBatch(
	sandbox: SandboxInstance,
	workingDir: string,
	batch: FileInfo[],
	signal?: AbortSignal,
) {
	const paths = batch.map((file) => `${workingDir}/${file.relativePath}`);
	const maxBytes = Math.max(...batch.map((file) => file.size));
	const maxTotalBytes = batch.reduce((sum, file) => sum + file.size, 0);
	const options = { maxBytes, maxTotalBytes, timeoutMs: CAPTURE_READ_TIMEOUT_MS };
	const results = await withRetry(async () => {
		const values =
			batch.length > 1
				? await sandbox.readFilesBounded!(paths, options)
				: [await sandbox.readFileBounded!(paths[0], options)];
		if (!Array.isArray(values)) throw new WorkspaceReadError('invalid_response');
		if (values.some((value) => !value.success && value.error.reason === 'transport_error'))
			throw new WorkspaceReadError('transport_error');
		return values;
	}, signal);
	if (results.length !== batch.length) throw new WorkspaceReadError('incomplete_batch');
	return batch.map((file, i) => {
		const result = decodeBoundedBytes(results[i], file.size);
		if (!result?.success)
			throw new WorkspaceReadError(
				result?.error.reason ?? result?.error.code ?? 'invalid_response',
			);
		if (result.bytes.length !== file.size) throw new WorkspaceReadError('size_mismatch');
		return result.bytes;
	});
}

async function readStudioProject(
	sandbox: SandboxInstance,
	workingDir: string,
	files: readonly FileInfo[],
	path: string,
) {
	const file = files.find((file) => file.relativePath === path);
	if (!file || file.type === 'directory') return;
	if (
		file.type !== 'file' ||
		!Number.isSafeInteger(file.size) ||
		file.size < 0 ||
		file.size > MAX_ARTIFACT_BYTES
	)
		throw new Error(`Unsafe Studio project file: ${path}`);
	const [bytes] = await readWorkspaceBatch(sandbox, workingDir, [file]);
	return new TextDecoder().decode(bytes);
}

// Studio stages writes and renames beside their targets, including whole view directories.
const STUDIO_TEMPORARY_PATH = /(?:^|\/)\.marimo-studio-(?:stage|aside|write)-[0-9a-f]{32}(?:\/|$)/;

export async function captureSupportingFiles(
	sandbox: SandboxInstance,
	workingDir: string,
	token: LocalPublicationToken,
	limits: WorkspaceLimits,
	progress?: () => Promise<void> | void,
	studio?: Pick<SessionArtifacts, 'code' | 'deps'>,
) {
	const entry = token.source.entry_notebook ?? DEFAULT_LOCAL_ENTRY_NOTEBOOK;
	let discovered: string | undefined;
	const previousRoots = currentPublication(token.source)?.supporting?.roots ?? [];
	if (previousRoots.length === 0 && studio?.code === undefined) return;
	let roots = previousRoots;
	const cacheRoots = new Set<string>();
	const captured = new Map<string, Uint8Array>();
	// Other sandbox processes can still edit a file while marimo is paused, including same-size rewrites.
	for (const verify of [false, true]) {
		const listed = await sharedWorkspaceListing(sandbox, workingDir)();
		if (!listed.success) throw new Error(`Versioned file listing failed: ${listed.error.code}`);
		const { files, isTaggedCache, taggedRoots } = taggedCaches(listed.files);
		const studioRoot =
			studio?.code === undefined
				? undefined
				: await studioViewRoot(entry, studio.code, studio.deps, (path) =>
						readStudioProject(sandbox, workingDir, files, path),
					);
		if (verify && studioRoot !== discovered)
			throw new Error('Studio configuration changed during capture');
		discovered = studioRoot;
		const eligible = (path: string) =>
			!isTaggedCache(path) && !excludedSupportingPath(path) && !STUDIO_TEMPORARY_PATH.test(path);
		// A project-wide integration must not claim a directory just because its name matches.
		if (studioRoot && !underRoot(studioRoot, previousRoots)) {
			const prefix = `${studioRoot}/`;
			const hasView = files.some(
				({ relativePath: path, type }) =>
					type === 'file' &&
					path.startsWith(prefix) &&
					/^[^/]+\/view\.toml$/.test(path.slice(prefix.length)) &&
					eligible(path),
			);
			if (verify && hasView !== roots.includes(studioRoot))
				throw new Error('Studio views changed during capture');
			if (hasView && !verify)
				roots = validateRoots(
					[...previousRoots.filter((root) => !root.startsWith(prefix)), studioRoot],
					entry,
				);
		}
		if (roots.length === 0) continue;
		for (const file of listed.files) {
			const path = file.relativePath;
			const ancestor = containsRoot(path, roots);
			if (!ancestor && !underRoot(path, roots)) continue;
			if (
				!isSafeWorkspacePath(path) ||
				isWorkspaceInternalPath(path) ||
				(file.type !== 'directory' && (ancestor || file.type !== 'file'))
			)
				throw new Error(`Unsafe entry in versioned folder: ${path}`);
		}
		if (roots.some(isTaggedCache) || previousRoots.some(isTaggedCache))
			throw new Error('CACHEDIR.TAG would hide versioned files');
		for (const path of taggedRoots) {
			if (underRoot(path, previousRoots)) cacheRoots.add(path);
		}
		const selected = files.filter(
			({ type, relativePath: path }) => type === 'file' && underRoot(path, roots) && eligible(path),
		);
		checkSupportingSizes(selected, limits);
		if (verify && captured.size !== selected.length)
			throw new Error('Versioned file listing changed during capture');
		await runWorkspaceCapturePipeline({
			sandbox,
			workingDir,
			files: selected,
			readConcurrency: 2,
			progress,
			read: (batch, signal) => readWorkspaceBatch(sandbox, workingDir, batch, signal),
			put: async (file, bytes) => {
				if (!verify) {
					captured.set(file.relativePath, bytes);
					return;
				}
				const original = captured.get(file.relativePath);
				if (!original || !sameBytes(original, bytes))
					throw new Error(`Versioned file changed during capture: ${file.relativePath}`);
			},
		});
	}
	if (roots.length === 0) return;
	return {
		supportingFiles: captured,
		supportingRoots: roots,
		supportingCacheRoots: [...cacheRoots],
	};
}

export class WorkspaceCaptureError extends Error {
	override readonly name = 'WorkspaceCaptureError';
	constructor(
		readonly details: {
			workspace_phase: string;
			workspace_reason?: string;
			workspace_transfer_reason?: DirectTransferError['reason'];
			workspace_http_status?: number;
			workspace_abort_failed?: boolean;
			workspace_files: number;
			workspace_bytes: number;
		},
		cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : 'Workspace capture failed', { cause });
	}
}

// The mirror includes unconditional deletes and some providers only support
// unconditional multipart completion. Serialize those with API mutations too.
export async function withWorkspaceCaptureLease(
	workspace: NotebookWorkspaceService,
	projectId: ProjectId,
	notebookId: NotebookId,
	renew: (() => Promise<void> | void) | undefined,
	capture: (progress: () => Promise<void> | void) => Promise<void>,
) {
	await workspace.withMutation(projectId, notebookId, {}, (lease) =>
		capture(() => {
			lease.assertHeld();
			return renew?.();
		}),
	);
}

/**
 * Save runtime files to `workspace/` on teardown. `commitSession` owns the entry
 * notebook and `pyproject.toml`. Capture preserves stored source files and regenerable caches.
 * A regular `CACHEDIR.TAG` file excludes its directory and descendants from
 * uploads. Detection uses file presence, not contents.
 *
 * `workspace` mode saves visible files first, then `__marimo__/`, then hidden
 * files within the file and byte limits. Each Git directory goes last and must
 * fit as a whole to avoid an incomplete repository. Capture excludes Git hooks.
 * Reads have byte and time limits. Skipped uploads retain their stored copies,
 * except tagged caches: they are regenerable, so their stored copies (including
 * ones captured before tag detection, which restore would otherwise re-tag and
 * pin) are removed like missing files.
 *
 * Cleanup deletes missing files after complete `workspace` captures and all unprotected runtime
 * files outside tagged caches in `source` mode. A failed listing prevents
 * uploads and cleanup; a thrown listing rejects `workspace` mode only. Pass
 * `listing` to share one listing with `readSessionArtifacts`; `source` mode
 * lists only when a stored key could be deleted.
 */
export async function captureWorkspace(
	sandbox: SandboxInstance,
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
	workingDir: string,
	mode: 'source' | 'workspace',
	listing: WorkspaceListing = sharedWorkspaceListing(sandbox, workingDir),
	entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK,
	configuredLimits: WorkspaceLimits = WORKSPACE_LIMITS,
	htmlSnapshots = true,
	workspaceGeneration?: string,
	required = false,
	checkpoint?: () => Promise<{
		token: LocalPublicationToken;
		artifacts: CommitSessionInput;
		inheritedSessionBytes?: number;
	}>,
	progress?: () => Promise<void> | void,
	versionedPaths?: readonly string[],
	overlaySizes?: ReadonlyMap<string, number>,
): Promise<void> {
	const limits = validateWorkspaceLimits(configuredLimits);
	if (!supportsBoundedReads(sandbox)) {
		if (required) throw new Error('Bounded workspace reads are unavailable');
		return;
	}
	const notebook = paths.project(projectId).notebook(notebookId);
	const nb = notebook.workspaceAt(workspaceGeneration);
	const warnListingFailed = (code: string) =>
		console.warn(
			`captureWorkspace: listing ${workingDir} failed (${code}); skipping capture + cleanup`,
		);

	const artifactPaths = workspaceArtifactPaths(entryNotebook);
	const excludedHtml = htmlSnapshots ? undefined : artifactPaths.html;
	if (mode === 'source') {
		const deletable: string[] = [];
		for await (const page of workspacePages(bucket, nb.workspacePrefix)) {
			for (const { key } of page.objects) {
				const rel = key.slice(nb.workspacePrefix.length);
				if (
					rel &&
					!underRoot(rel, versionedPaths) &&
					!containsRoot(rel, versionedPaths) &&
					rel !== excludedHtml &&
					!isMirrorProtected(rel, entryNotebook)
				)
					deletable.push(key);
			}
		}
		if (deletable.length === 0) return;
		const listed = await listing().catch(() => listFilesFailure('BACKEND_ERROR'));
		if (!listed.success) {
			// A failed listing cannot distinguish deleted files from protected caches.
			warnListingFailed(listed.error.code);
			return;
		}
		const { isTaggedCache } = taggedCaches(listed.files);
		const staleKeys = deletable.filter(
			(key) => !isTaggedCache(key.slice(nb.workspacePrefix.length)),
		);
		if (staleKeys.length > 0) {
			await progress?.();
			await bucket.delete(staleKeys);
		}
		return;
	}

	const listed = await listing().catch((cause: unknown) => {
		if (!required) throw cause;
		return listFilesFailure('BACKEND_ERROR');
	});

	if (!listed.success) {
		if (required)
			throw new WorkspaceCaptureError(
				{
					workspace_phase: 'listing',
					workspace_reason: listed.error.code,
					workspace_files: 0,
					workspace_bytes: 0,
				},
				new Error(`Workspace listing failed: ${listed.error.code}`),
			);
		warnListingFailed(listed.error.code);
		return;
	}

	const { files, isTaggedCache, taggedRoots } = taggedCaches(listed.files);
	for (const directory of taggedRoots) {
		console.warn(
			directory
				? `captureWorkspace: ${directory.slice(0, 256)} contains CACHEDIR.TAG; skipping it and removing its stored copy`
				: 'captureWorkspace: the workspace root contains CACHEDIR.TAG; skipping every runtime file and removing their stored copies',
		);
	}
	if (!required && versionedPaths && !overlaySizes)
		throw new Error('Missing published workspace sizes');
	const existing = new Map<string, BucketObject>();
	// Incomplete best-effort captures retain the old mirror. Reserve it until cleanup succeeds.
	const reserved = new Map(overlaySizes);
	for await (const page of workspacePages(bucket, nb.workspacePrefix)) {
		for (const object of page.objects) {
			const rel = object.key.slice(nb.workspacePrefix.length);
			if (underRoot(rel, versionedPaths) || containsRoot(rel, versionedPaths)) continue;
			existing.set(object.key, object);
			if (
				overlaySizes &&
				!isRootSourceFile(rel, entryNotebook) &&
				workspaceDirectoryFromMarkerPath(rel) === null
			)
				reserved.set(rel, Math.max(reserved.get(rel) ?? 0, object.size));
		}
	}
	let totalFiles = reserved.size;
	let totalBytes = 0;
	for (const size of reserved.values()) totalBytes += size;
	const growth = ({ relativePath, size }: FileInfo) => {
		const prior = reserved.get(relativePath);
		return { count: prior === undefined ? 1 : 0, bytes: Math.max(0, size - (prior ?? 0)) };
	};
	const present = new Set<string>();
	let skippedGit = false;

	// Reserve budgets from listed sizes before concurrent reads and uploads.
	const selected: FileInfo[] = [];
	const directoryMarkers: string[] = [];
	const candidates: { file: FileInfo; tier: number }[] = [];
	const gitGroups = new Map<
		string,
		{
			files: FileInfo[];
			directoryMarkers: string[];
			count: number;
			bytes: number;
			fitsPerFileCap: boolean;
		}
	>();
	const gitGroupFor = (group: string) => {
		let entry = gitGroups.get(group);
		if (!entry) {
			entry = { files: [], directoryMarkers: [], count: 0, bytes: 0, fitsPerFileCap: true };
			gitGroups.set(group, entry);
		}
		return entry;
	};
	for (const file of files) {
		const rel = file.relativePath;
		if (
			underRoot(rel, versionedPaths) ||
			rel === excludedHtml ||
			isCaptureExcluded(rel, entryNotebook) ||
			isTaggedCache(rel)
		)
			continue;
		const group = gitGroupOf(rel);
		if (file.type === 'directory') {
			(group === null ? directoryMarkers : gitGroupFor(group).directoryMarkers).push(
				workspaceDirectoryMarkerPath(rel),
			);
			continue;
		}
		if (file.type !== 'file') continue;
		if (!Number.isSafeInteger(file.size) || file.size < 0)
			throw new Error('Invalid sandbox file size');
		present.add(rel);
		if (group !== null) {
			const entry = gitGroupFor(group);
			entry.files.push(file);
			const delta = growth(file);
			entry.bytes += delta.bytes;
			entry.count += delta.count;
			if (file.size > limits.maxFileBytes) entry.fitsPerFileCap = false;
			continue;
		}
		candidates.push({ file, tier: captureTier(rel) });
	}
	// Stable sort keeps listing order within a tier.
	candidates.sort((left, right) => left.tier - right.tier);

	for (const { file } of candidates) {
		const { relativePath: rel, size } = file;
		const delta = growth(file);
		if (totalFiles + delta.count > limits.maxFiles) {
			console.warn(
				`captureWorkspace: file count cap (${limits.maxFiles}) reached; skipping ${rel}`,
			);
			continue;
		}
		if (size > limits.maxFileBytes) {
			console.warn(
				`captureWorkspace: per-file cap (${limits.maxFileBytes}) exceeded; skipping ${rel} (${size} bytes)`,
			);
			continue;
		}
		if (totalBytes + delta.bytes > limits.maxTotalBytes) {
			console.warn(
				`captureWorkspace: total-byte cap (${limits.maxTotalBytes}) would be exceeded; skipping ${rel} (${size} bytes)`,
			);
			continue;
		}
		selected.push(file);
		totalFiles += delta.count;
		totalBytes += delta.bytes;
	}

	// Root repository first, then nested ones in listing order.
	const orderedGitGroups = [...gitGroups].sort(
		([left], [right]) => Number(right === '.git') - Number(left === '.git'),
	);
	for (const [group, entry] of orderedGitGroups) {
		if (
			entry.fitsPerFileCap &&
			totalFiles + entry.count <= limits.maxFiles &&
			totalBytes + entry.bytes <= limits.maxTotalBytes
		) {
			selected.push(...entry.files);
			directoryMarkers.push(...entry.directoryMarkers);
			totalFiles += entry.count;
			totalBytes += entry.bytes;
		} else {
			// A stale but complete repository beats a deleted one, so the stored
			// copy is kept whole rather than mirror-deleted.
			skippedGit = true;
			console.warn(
				`captureWorkspace: ${group.slice(0, 256)} (${entry.files.length} files, ${entry.bytes} bytes) does not fit the remaining workspace budget; keeping the stored copy`,
			);
		}
	}

	let complete = selected.length === present.size && !skippedGit;
	let budget: { files: number; bytes: number } | undefined;
	const exceeded = 'Workspace exceeds capture limits';
	if (required) {
		if (!complete) throw new Error(exceeded);
		budget = { files: selected.length, bytes: totalBytes };
		if (checkpoint) {
			// Native outputs can exist only in the checkpoint. Count each restored path once.
			const { token, artifacts, inheritedSessionBytes } = await checkpoint();
			const encoder = new TextEncoder();
			const deps =
				artifacts.deps === undefined
					? ((await bucket.head(notebook.version(token.source.current_version_id).deps))?.size ?? 0)
					: encoder.encode(artifacts.deps).length;
			const sessionBytes =
				artifacts.session === undefined
					? inheritedSessionBytes
					: encoder.encode(artifacts.session).length;
			const mirror =
				sessionBytes === undefined
					? undefined
					: selected.find((file) => file.relativePath === artifactPaths.session);
			if (mirror) {
				budget.files--;
				budget.bytes -= mirror.size;
			}
			const sizes = [encoder.encode(artifacts.code).length, deps];
			if (sessionBytes !== undefined) sizes.push(sessionBytes);
			for (const bytes of artifacts.supportingFiles?.values() ?? []) sizes.push(bytes.length);
			for (const size of sizes) reserveWorkspaceFile(budget, size, limits, exceeded);
		}
	}
	// Protected stored files survive cleanup even when absent from the paused sandbox.
	if (budget) {
		for (const { key, size } of existing.values()) {
			const rel = key.slice(nb.workspacePrefix.length);
			if (
				(rel === excludedHtml || isRegenerableArtifactPath(rel)) &&
				!isRootSourceFile(rel, entryNotebook) &&
				!isGitHooksPath(rel) &&
				workspaceDirectoryFromMarkerPath(rel) === null
			)
				reserveWorkspaceFile(budget, size, limits, exceeded, limits.maxFileBytes);
		}
	}
	const index = await openWorkspaceCaptureIndex(
		bucket,
		projectId,
		notebookId,
		workspaceGeneration,
		existing,
	);
	// Presence comes from the listing: skipped uploads retain the last good copy.
	const canStream = !!(sandbox.readFileStream && (bucket.multipart || bucket.putStream));
	const buffered: FileInfo[] = [];
	const streamed: FileInfo[] = [];
	for (const file of selected)
		(shouldStream(file.size, canStream, 'capture') ? streamed : buffered).push(file);
	let phase = 'stream',
		completed = 0,
		capturedBytes = 0;
	try {
		await runWorkers({
			items: streamed,
			concurrency: WORKSPACE_TRANSFERS,
			onError: 'stop',
			run: async ({ relativePath: rel, size }) => {
				const key = nb.workspaceFile(rel);
				await largeTransfers.run(() =>
					captureStream(bucket, sandbox, index, key, `${workingDir}/${rel}`, size, progress),
				);
				capturedBytes += size;
				completed++;
			},
		});
		const readLimit = Math.min(
			limits.maxFileBytes,
			canStream ? WORKSPACE_BATCH_BYTES : WORKSPACE_BUFFER_LIMIT,
		);
		phase = 'read';
		if (required) {
			await runWorkspaceCapturePipeline({
				sandbox,
				workingDir,
				files: buffered,
				readConcurrency: captureReadConcurrency(limits.maxTotalBytes, readLimit),
				progress,
				read: (batch, signal) => readWorkspaceBatch(sandbox, workingDir, batch, signal),
				put: async (file, bytes) => {
					try {
						await index.put(nb.workspaceFile(file.relativePath), bytes);
					} catch (cause) {
						throw new WorkspaceCaptureError(
							{
								workspace_phase: 'put',
								workspace_files: completed,
								workspace_bytes: capturedBytes,
							},
							cause,
						);
					}
					completed++;
					capturedBytes += file.size;
				},
			});
		} else {
			await runWorkers({
				items: buffered,
				concurrency: captureReadConcurrency(limits.maxTotalBytes, readLimit),
				onError: 'stop',
				run: async ({ relativePath: rel, size }) => {
					await progress?.();
					const result = await readBoundedBytes(
						sandbox,
						`${workingDir}/${rel}`,
						Math.min(readLimit, overlaySizes ? size : limits.maxTotalBytes - capturedBytes),
					);
					if (
						!result?.success ||
						result.bytes.byteLength < size ||
						capturedBytes + result.bytes.byteLength > limits.maxTotalBytes
					) {
						complete = false;
						console.warn(`captureWorkspace: could not read ${rel.slice(0, 256)}; skipping`);
						return;
					}
					capturedBytes += result.bytes.byteLength;
					await index.put(nb.workspaceFile(rel), result.bytes);
				},
			});
		}
		phase = 'markers';
		await progress?.();
		await runWorkers({
			items: directoryMarkers,
			concurrency: CAPTURE_FILE_CONCURRENCY,
			onError: 'stop',
			run: async (marker) => {
				await progress?.();
				await index.put(nb.workspaceFile(marker), new Uint8Array());
			},
		});
		for (const marker of directoryMarkers) present.add(marker);

		if (!complete) return;
		phase = 'cleanup';
		await progress?.();
		const staleKeys = [...existing.keys()].filter((key) => {
			const rel = key.slice(nb.workspacePrefix.length);
			if (!rel || rel === excludedHtml || isMirrorProtected(rel, entryNotebook)) return false;
			if (isGitHooksPath(rel)) return true;
			return !present.has(rel);
		});
		if (staleKeys.length > 0) {
			await bucket.delete(staleKeys);
		}
		await index.finish();
	} catch (cause) {
		if (!required || cause instanceof WorkspaceCaptureError) throw cause;
		throw new WorkspaceCaptureError(
			{
				workspace_phase: phase,
				...(cause instanceof WorkspaceReadError ? { workspace_reason: cause.reason } : {}),
				...(cause instanceof DirectTransferError
					? {
							workspace_reason: cause.operation,
							workspace_transfer_reason: cause.reason,
							workspace_http_status: cause.status,
							workspace_abort_failed: cause.abortFailed,
						}
					: {}),
				...(phase === 'stream' && cause instanceof PreconditionFailedError
					? {
							workspace_reason: 'write_conflict',
							workspace_abort_failed: 'abortFailed' in cause && cause.abortFailed === true,
						}
					: {}),
				workspace_files: completed,
				workspace_bytes: capturedBytes,
			},
			cause,
		);
	}
}

export const SESSION_ARTIFACT_FIELDS = ['code', 'deps', 'html', 'session'] as const;

export function sessionArtifactFields(htmlSnapshots: boolean): readonly (keyof SessionArtifacts)[] {
	return htmlSnapshots
		? SESSION_ARTIFACT_FIELDS
		: SESSION_ARTIFACT_FIELDS.filter((field) => field !== 'html');
}

export function sessionArtifactPaths(
	mountPath: string,
	entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK,
): Record<keyof SessionArtifacts, string> {
	const artifacts = workspaceArtifactPaths(entryNotebook);
	return {
		code: `${mountPath}/${entryNotebook}`,
		deps: `${mountPath}/pyproject.toml`,
		html: `${mountPath}/${artifacts.html}`,
		session: `${mountPath}/${artifacts.session}`,
	};
}

export async function readSessionArtifacts(
	sandbox: SandboxInstance,
	mountPath: string,
	listing: WorkspaceListing = sharedWorkspaceListing(sandbox, mountPath),
	entryNotebook = DEFAULT_LOCAL_ENTRY_NOTEBOOK,
	hints?: { sizes: ReadonlyMap<string, number>; reusable?: CommitSessionInput },
	strict = false,
	htmlSnapshots = true,
): Promise<CommitSessionInput> {
	if (!supportsBoundedReads(sandbox)) return {};
	const fields = sessionArtifactFields(htmlSnapshots);
	const files = sessionArtifactPaths(mountPath, entryNotebook);
	const listed =
		strict && !hints && sandbox.readFilesBounded
			? await listing().catch(() => listFilesFailure('BACKEND_ERROR'))
			: undefined;
	const sizes = hints?.sizes ?? (await fileSizes(listed ? async () => listed : listing));
	const artifactSizes = fields.map((field) =>
		sizes.has(files[field]) ? sizes.get(files[field]) : 0,
	);
	// Keep large captures on individual reads to bound the aggregate response.
	const canBatch =
		sandbox.readFilesBounded &&
		(listed?.success || (hints && !hints.reusable)) &&
		artifactSizes.every(
			(size): size is number => typeof size === 'number' && Number.isSafeInteger(size) && size >= 0,
		) &&
		artifactSizes.reduce((total, size) => total + size, 0) <= MAX_ARTIFACT_BYTES;
	const batch = canBatch
		? await sandbox.readFilesBounded!(
				fields.map((field) => files[field]),
				{
					maxBytes: MAX_ARTIFACT_BYTES,
					maxTotalBytes: MAX_ARTIFACT_BYTES,
					// One exec reads every artifact, so it gets the sum of the per-file deadlines.
					timeoutMs:
						CAPTURE_READ_TIMEOUT_MS * Math.max(1, artifactSizes.filter((size) => !!size).length),
				},
			)
		: undefined;
	if (canBatch && (!Array.isArray(batch) || batch.length !== fields.length))
		throw new Error('Incomplete bounded read batch');
	let totalBytes = 0;
	const decodedBatch = batch?.map((result) => {
		const decoded = decodeBoundedBytes(result, MAX_ARTIFACT_BYTES);
		if (decoded?.success) totalBytes += decoded.bytes.byteLength;
		if (totalBytes > MAX_ARTIFACT_BYTES) throw new Error('Bounded read batch exceeds byte limit');
		return decoded;
	});
	const read = async (field: keyof SessionArtifacts) => {
		if (hints?.reusable && Object.hasOwn(hints.reusable, field)) return hints.reusable[field];
		const result = decodedBatch
			? decodedBatch[fields.indexOf(field)]
			: await readCappedBytes(sandbox, files[field], sizes);
		return field === 'code' || (strict && field !== 'html')
			? decodeNotebookCode(
					result,
					files[field],
					sizes,
					field === 'code' ? entryNotebook : field,
					field === 'code',
				)
			: result?.success
				? new TextDecoder().decode(result.bytes)
				: undefined;
	};
	const artifacts: CommitSessionInput = { html: undefined };
	await Promise.all(
		fields.map(async (field) => {
			artifacts[field] = await read(field);
		}),
	);
	return artifacts;
}

function decodeNotebookCode(
	result: BoundedBytesResult | undefined,
	absolutePath: string,
	sizes: ReadonlyMap<string, number>,
	entryNotebook: string,
	required: boolean,
): string | undefined {
	if (result?.success) return decodeUtf8PreservingBom(result.bytes);
	const code = result?.error.code ?? 'READ_FAILED';
	const error = Object.assign(new Error(`Could not read ${entryNotebook}: ${code}`), {
		code,
		reason:
			result?.error.reason ??
			((sizes.get(absolutePath) ?? 0) > MAX_ARTIFACT_BYTES ? 'size_limit' : undefined),
		exec_code: result?.error.exec_code,
		stdout_bytes: result?.error.stdout_bytes,
		operation: 'sandbox.read_session_artifacts',
		object: entryNotebook,
	});
	if (code !== 'NOT_FOUND') throw error;
	if (required)
		logOperationalError('session_notebook_missing', { operation: error.operation }, error);
	return undefined;
}

/** Listing sizes are an optimization; bounded reads enforce the actual limit. */
export async function listFileSizes(
	sandbox: SandboxInstance,
	mountPath: string,
): Promise<ReadonlyMap<string, number>> {
	return fileSizes(sharedWorkspaceListing(sandbox, mountPath));
}

// Transport limits still apply when listing is unavailable.
async function fileSizes(listing: WorkspaceListing): Promise<ReadonlyMap<string, number>> {
	const sizes = new Map<string, number>();
	const listed = await listing().catch(() => listFilesFailure('BACKEND_ERROR'));
	if (!listed.success) return sizes;
	for (const file of listed.files) {
		sizes.set(file.absolutePath, file.type === 'file' ? file.size : Infinity);
	}
	return sizes;
}

export async function readCappedFile(
	sandbox: SandboxInstance,
	absolutePath: string,
	sizes: ReadonlyMap<string, number>,
): Promise<string | undefined> {
	const result = await readCappedBytes(sandbox, absolutePath, sizes);
	return result?.success ? new TextDecoder().decode(result.bytes) : undefined;
}

type BoundedBytesResult =
	| { success: true; bytes: Uint8Array }
	| Extract<ReadFileResult, { success: false }>;

async function readCappedBytes(
	sandbox: SandboxInstance,
	absolutePath: string,
	sizes: ReadonlyMap<string, number>,
): Promise<BoundedBytesResult | undefined> {
	const size = sizes.get(absolutePath);
	if (size !== undefined && size > MAX_ARTIFACT_BYTES) {
		console.warn(
			`readCappedFile: per-file cap (${MAX_ARTIFACT_BYTES}) exceeded; omitting ${absolutePath} (${size} bytes)`,
		);
		return undefined;
	}
	return readBoundedBytes(sandbox, absolutePath, MAX_ARTIFACT_BYTES);
}

export async function readBoundedBytes(
	sandbox: SandboxInstance,
	path: string,
	maxBytes: number,
	timeoutMs = CAPTURE_READ_TIMEOUT_MS,
): Promise<BoundedBytesResult | undefined> {
	if (!supportsBoundedReads(sandbox)) return undefined;
	// External adapters must opt into the bounded contract; never fall back to readFile.
	const result = await sandbox.readFileBounded?.(path, {
		maxBytes,
		timeoutMs,
	});
	return decodeBoundedBytes(result, maxBytes);
}

function decodeBoundedBytes(
	result: ReadFileResult | undefined,
	maxBytes: number,
): BoundedBytesResult | undefined {
	if (!result?.success) return result;
	const encodedLimit = result.encoding === 'base64' ? 4 * Math.ceil(maxBytes / 3) : maxBytes;
	if (result.content.length > encodedLimit) return undefined;
	try {
		const bytes =
			result.encoding === 'base64'
				? base64Decode(result.content)
				: new TextEncoder().encode(result.content);
		return bytes.byteLength <= maxBytes ? { success: true, bytes } : undefined;
	} catch {
		return undefined;
	}
}

/** Decode a base64 string to raw bytes without depending on Node's `Buffer`. */
function base64Decode(b64: string): Uint8Array {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}
