import { BUCKET_WRITE_CONCURRENCY } from '../../constants';
import { forEachConcurrentUntilFailure } from '../../async';
import { sha256Hex } from '../../internal/sha256';
import {
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '../../integrations/workspaceIgnore';
import { workspaceFileETag, workspaceFileDigest } from '../../integrations/browserWorkspace';
import type { BrowserWorkspaceManifest } from '../../integrations/browserWorkspace';
import { addBrowserFileSize, planWorkspaceDelta } from './workspaceDelta';
import type { WorkspaceDelta } from './workspaceDelta';
import {
	containsRoot,
	sameBytes,
	verifySupportingBytes,
	readSupportingManifest,
	underRoot,
} from './supportingFiles';
import type { WorkspaceManifestEntry } from './workspaceManifest';
import type { SupportingFiles, SupportingTree } from './supportingFiles';
import {
	assertWorkspaceStorage,
	bufferedStream,
	downloadStream,
	readWorkspaceBytes,
} from './streamFile';
import { currentPublication } from './localPublication';
import { ResumableUploads, uploadStatus } from './ResumableUploads';
import { KeyedSerialQueue, mapWithConcurrency } from '../../concurrency';
import { z } from 'zod';
import {
	WORKSPACE_LIMITS,
	WORKSPACE_BUFFER_LIMIT,
	validateWorkspaceLimits,
	hiddenWorkspaceSnapshot,
	workspaceArtifactPaths,
	isProtectedWorkspacePath,
	isWorkspaceDirectoryMarkerPath,
	workspaceDirectoryFromMarkerPath,
	workspaceDirectoryMarkerPath,
	workspaceOperationDenied,
	workspaceSourcePolicy,
} from '../../integrations/remoteWorkspace';
import type { WorkspaceLimits, WorkspaceOperation } from '../../integrations/remoteWorkspace';
import { sleep } from '../../duration';
import {
	BadRequestError,
	ConflictError,
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
} from '../../errors';
import { SYSTEM_ACTOR, VersionId } from '../../ids';
import type { NotebookId, ProjectId, UserId } from '../../ids';

import {
	assertSourceBufferLimit,
	assertTextSource,
	parentDirectories,
	normalizeWorkspaceDirectoryInput,
	normalizeWorkspacePathInput,
	resolveNotebookWorkspace,
	workspaceMimeType,
	workspacePathName,
} from '../../integrations/workspaceFiles';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import type { Bucket, BucketObject } from '../../ports/bucket';
import { parseStored, readStoredJson, WorkspaceMutationClaimSchema } from '../../schema';
import type { Source, WorkspaceMutationClaim } from '../../schema';
import { acquireSingletonClaim, releaseSingletonClaim, withCasRetry } from '../catalog/cas';
import type { SingletonClaimConfig } from '../catalog/cas';
import { iterateBucketPages, listAllKeys, workspacePages } from '../catalog/storage';
import type { NotebookDetail } from './NotebookService';

const DEFAULT_PAGE_SIZE = 200;
const WORKSPACE_MUTATION_LEASE_MS = 2 * 60_000;
const WORKSPACE_MUTATION_WAIT_ATTEMPTS = 100;
const WORKSPACE_MUTATION_RETRY_MS = 20;
/** Objects processed between lease renewals inside a multi-object mutation. */
export const WORKSPACE_MUTATION_HEARTBEAT_EVERY = 50;
export const MAX_WORKSPACE_SEARCH_RESULTS = 200;

export interface WorkspaceFileItem {
	path: string;
	name: string;
	kind: 'file' | 'directory';
	size?: number;
	modifiedAt?: number;
	mimeType?: string;
}

export interface WorkspaceListResult {
	items: WorkspaceFileItem[];
	cursor?: string;
}

interface WorkspaceServiceOwner {
	getNotebook(projectId: ProjectId, notebookId: NotebookId): Promise<NotebookDetail>;
	saveSupporting(
		projectId: ProjectId,
		notebookId: NotebookId,
		detail: NotebookDetail,
		actor: UserId,
		change: (files: SupportingFiles) => void,
		assertWritable: () => Promise<void>,
	): Promise<void>;
	saveSourceFile(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		content: string,
		actor: UserId,
		assertWritable: () => Promise<void>,
	): Promise<void>;
}

export interface WorkspaceMutationOptions {
	actor?: UserId;
	/**
	 * Re-run once the mutation lease is held. The API passes its active-session
	 * check here: a session that starts between the route's pre-flight check and
	 * the lease would otherwise restore over (and later mirror-delete) the write.
	 */
	assertMutable?: () => Promise<void>;
	/** Session publication can release in the background once its record fences source writes. */
	deferRelease?: (release: Promise<void>) => void;
}

export interface BrowserWriteStage {
	rollback(): Promise<void>;
	discard(): Promise<void>;
}

interface MutationLease {
	actor: UserId;
	assertHeld(): void;
	/** Extend the lease; throws `ConflictError` when another mutator took it over. */
	heartbeat(): Promise<void>;
}

interface WorkspaceContext {
	versionedPaths?: string[];
	supporting: ReadonlyMap<string, WorkspaceManifestEntry>;
	hiddenSnapshot: string | undefined;
	detail: NotebookDetail;
	prefix: string | null;
	publishedFiles: ReadonlyMap<string, string>;
}

type MutableWorkspaceContext = WorkspaceContext & { prefix: string };

type WorkspaceSizeContext =
	| MutableWorkspaceContext
	| {
			prefix: string;
			versionedPaths?: string[];
			sourceSizes: ReadonlyMap<string, number>;
			session?: { path: string; size: number };
	  };

function sessionOverlay(context: WorkspaceSizeContext) {
	if ('sourceSizes' in context) return context.session;
	const { source } = context.detail;
	if (source.type !== 'local') return;
	const snapshot = currentPublication(source)?.session_snapshot;
	if (snapshot)
		return {
			path: workspaceArtifactPaths(workspaceSourcePolicy(source).entryNotebook).session,
			size: snapshot.size_bytes,
		};
}

// A session mirror can outlive the source version that shadows it. Reserve the larger copy once.
function budgetedSize(session: ReturnType<typeof sessionOverlay>, path: string, bytes: number) {
	return session?.path === path ? Math.max(session.size, bytes) : bytes;
}

function visibleWorkspacePath(context: WorkspaceContext, path: string): string {
	const relative = normalizeWorkspacePathInput(path);
	if (relative === context.hiddenSnapshot)
		throw new NotFoundError(`Workspace file ${relative} not found`);
	return relative;
}

interface ParsedWorkspaceMutationClaim {
	holder: string | null;
	expiresAt: number | null;
}

const LegacyWorkspaceMutationClaimSchema = z.object({ holder: z.string().nullable() });

/** A heartbeat found the lease released or held by another mutator. */
class MutationLeaseLostError extends ConflictError {
	constructor(message = 'Workspace mutation lease was lost; retry the operation') {
		super(message);
		this.name = 'MutationLeaseLostError';
	}
}

const DENIED_VERBS: Record<WorkspaceOperation, string> = {
	create: 'created as a directory',
	write: 'written',
	move: 'moved',
	copy: 'replaced by a copy',
	delete: 'deleted',
};

function fileItem(path: string, object: { size: number; uploaded?: Date }): WorkspaceFileItem {
	return {
		path,
		name: workspacePathName(path),
		kind: 'file',
		size: object.size,
		modifiedAt: object.uploaded?.getTime(),
		mimeType: workspaceMimeType(path),
	};
}

function directoryItem(path: string): WorkspaceFileItem {
	return { path, name: workspacePathName(path), kind: 'directory' };
}

function parseWorkspaceMutationClaim(raw: unknown, key: string): ParsedWorkspaceMutationClaim {
	const claim = WorkspaceMutationClaimSchema.safeParse(raw);
	if (claim.success) {
		const { holder, expires_at } = claim.data;
		return { holder, expiresAt: expires_at === null ? null : Date.parse(expires_at) };
	}
	// Pre-release bodies encoded the expiry in the holder as `<id>:<epoch-ms>`.
	// A body that fits neither shape is corrupt and surfaces to the CAS helper.
	const legacy = parseStored(LegacyWorkspaceMutationClaimSchema, raw, key);
	if (legacy.holder === null) return { holder: null, expiresAt: null };
	const separator = legacy.holder.lastIndexOf(':');
	const expiresAt = Number(legacy.holder.slice(separator + 1));
	return {
		holder: legacy.holder,
		expiresAt: separator > 0 && Number.isFinite(expiresAt) ? expiresAt : null,
	};
}

function claimIsLive(claim: ParsedWorkspaceMutationClaim): boolean {
	return claim.holder !== null && claim.expiresAt !== null && claim.expiresAt > Date.now();
}

function serializeWorkspaceMutationClaim(holder: string | null): string {
	const claim: WorkspaceMutationClaim =
		holder === null
			? { holder: null, expires_at: null }
			: { holder, expires_at: new Date(Date.now() + WORKSPACE_MUTATION_LEASE_MS).toISOString() };
	return JSON.stringify(claim);
}

export class NotebookWorkspaceService {
	private readonly mutationQueues = new KeyedSerialQueue<string>();

	constructor(
		private readonly bucket: Bucket,
		private readonly owner: WorkspaceServiceOwner,
		readonly limits: WorkspaceLimits = WORKSPACE_LIMITS,
		private readonly htmlSnapshots = true,
	) {
		this.limits = validateWorkspaceLimits(limits);
	}

	async access(projectId: ProjectId, notebookId: NotebookId) {
		const { source } = await this.owner.getNotebook(projectId, notebookId);
		const policy = workspaceSourcePolicy(source);
		return {
			writable: policy.workspaceWritable,
			protectedPaths: policy.protectedPaths,
		};
	}

	async list(
		projectId: ProjectId,
		notebookId: NotebookId,
		path = '',
		cursor?: string,
		limit = DEFAULT_PAGE_SIZE,
	): Promise<WorkspaceListResult> {
		const context = await this.context(projectId, notebookId);
		if (!context.prefix) return { items: [] };
		const directory = normalizeWorkspaceDirectoryInput(path);
		const prefix = `${context.prefix}${directory ? `${directory}/` : ''}`;
		const hasOverlay = context.publishedFiles.size > 0;
		let state: { raw?: string; overlay: number } = { raw: cursor, overlay: -1 };
		if (cursor && hasOverlay) {
			try {
				state = z
					.object({ raw: z.string().optional(), overlay: z.number().int().min(-1) })
					.parse(JSON.parse(decodeURIComponent(cursor)));
			} catch {
				throw new BadRequestError('Invalid workspace cursor');
			}
		}
		const [critical, result] = await Promise.all([
			this.criticalFiles(context),
			state.overlay < 0 && !underRoot(directory, context.versionedPaths)
				? this.bucket.list({ prefix, delimiter: '/', cursor: state.raw, limit })
				: undefined,
		]);
		const overlays = new Map<string, WorkspaceFileItem>();
		for (const item of critical) {
			if (directory && !item.path.startsWith(`${directory}/`)) continue;
			const relative = item.path.slice(directory ? directory.length + 1 : 0);
			const child = relative.split('/')[0];
			const path = directory ? `${directory}/${child}` : child;
			overlays.set(path, relative.includes('/') ? directoryItem(path) : item);
		}
		const entries = new Map<string, WorkspaceFileItem>();
		if (result) {
			for (const object of result.objects) {
				const relative = object.key.slice(context.prefix.length);
				if (
					relative &&
					!underRoot(relative, context.versionedPaths) &&
					relative !== context.hiddenSnapshot &&
					!isWorkspaceDirectoryMarkerPath(relative) &&
					!overlays.has(relative)
				)
					entries.set(relative, fileItem(relative, object));
			}
			for (const child of result.delimitedPrefixes) {
				const relative = child.slice(context.prefix.length).replace(/\/$/, '');
				if (relative && !underRoot(relative, context.versionedPaths) && !overlays.has(relative))
					entries.set(relative, directoryItem(relative));
			}
			if (result.truncated && result.cursor)
				return {
					items: [...entries.values()],
					cursor: hasOverlay
						? encodeURIComponent(JSON.stringify({ raw: result.cursor, overlay: -1 }))
						: result.cursor,
				};
		}
		if (state.overlay < 0) state.overlay = 0;
		const items = [...entries.values()];
		const canonical = [...overlays.values()];
		while (items.length < limit && state.overlay < canonical.length)
			items.push(canonical[state.overlay++]);
		return {
			items,
			...(state.overlay < canonical.length
				? { cursor: encodeURIComponent(JSON.stringify({ overlay: state.overlay })) }
				: {}),
		};
	}

	private async publishedObjects(context: WorkspaceContext) {
		return Promise.all(
			Array.from(context.publishedFiles, async ([relative, key]) => {
				const size = context.supporting.get(relative)?.size_bytes;
				if (size !== undefined) return { path: relative, size, object: undefined };
				const object = await this.bucket.head(key);
				if (!object) throw new NotFoundError(`Committed workspace entry ${relative} is missing`);
				return { path: relative, size: object.size, object };
			}),
		);
	}

	private async criticalFiles(context: WorkspaceContext) {
		return (await this.publishedObjects(context)).map(({ path, size, object }) =>
			fileItem(path, object ?? { size }),
		);
	}

	async stat(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
	): Promise<WorkspaceFileItem> {
		const context = await this.context(projectId, notebookId);
		if (!context.prefix) throw new NotFoundError('Workspace entry not found');
		const relative = visibleWorkspacePath(context, path);
		const key = context.publishedFiles.get(relative);
		if (key) {
			const object = await this.bucket.head(key);
			if (!object) throw new NotFoundError(`Committed workspace file ${relative} not found`);
			return fileItem(relative, object);
		}
		if ([...context.publishedFiles.keys()].some((path) => path.startsWith(`${relative}/`)))
			return directoryItem(relative);
		if (underRoot(relative, context.versionedPaths))
			throw new NotFoundError('Workspace entry not found');
		return this.statIn(context.prefix, relative);
	}

	private async downloadKey(projectId: ProjectId, notebookId: NotebookId, path: string) {
		const context = await this.context(projectId, notebookId);
		if (!context.prefix) throw new NotFoundError('Workspace file not found');
		const relative = visibleWorkspacePath(context, path);
		if (underRoot(relative, context.versionedPaths) && !context.publishedFiles.has(relative))
			throw new NotFoundError('Workspace file not found');
		const key = context.publishedFiles.get(relative) ?? `${context.prefix}${relative}`;
		if (key.endsWith('/')) throw new NotFoundError(`Workspace file ${relative} not found`);
		return { relative, key, file: context.supporting.get(relative) };
	}

	private checkFileSize(size: number) {
		if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid workspace file size');
		if (size > this.limits.maxFileBytes) {
			throw new ResourceExhaustedError(`Workspace file exceeds ${this.limits.maxFileBytes} bytes`);
		}
	}

	async read(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
	): Promise<{ item: WorkspaceFileItem; bytes: Uint8Array }> {
		const { relative, key, file } = await this.downloadKey(projectId, notebookId, path);
		return this.readBytes(key, relative, file);
	}

	private async readBytes(key: string, relative: string, file?: WorkspaceManifestEntry) {
		const head = await this.bucket.head(key);
		if (!head) throw new NotFoundError(`Workspace file ${relative} not found`);
		this.checkFileSize(head.size);
		if (head.size > WORKSPACE_BUFFER_LIMIT)
			throw new ResourceExhaustedError('Use streaming download for files over 64 MiB');
		const body = await readWorkspaceBytes(this.bucket, key, head.size, this.limits);
		if (!body) throw new NotFoundError(`Workspace file ${relative} not found`);
		if (file) await verifySupportingBytes(file, body.bytes);
		return { item: fileItem(relative, body.object), bytes: body.bytes, etag: body.object.etag };
	}

	async download(projectId: ProjectId, notebookId: NotebookId, path: string) {
		const { relative, key, file } = await this.downloadKey(projectId, notebookId, path);
		const requireLength = this.limits.maxFileBytes > WORKSPACE_BUFFER_LIMIT;
		const object = file ? undefined : await this.bucket.getStream?.(key);
		if (object === undefined) {
			if (!file && this.bucket.getStream && requireLength)
				throw new ResourceExhaustedError('Workspace file requires a streaming length');
			const { item, bytes, etag } = await this.readBytes(key, relative, file);
			return { item, body: bufferedStream(bytes), size: bytes.byteLength, etag };
		}
		if (!object) throw new NotFoundError(`Workspace file ${relative} not found`);
		try {
			this.checkFileSize(object.size);
			const body = downloadStream(object.body, object.size);
			return { item: fileItem(relative, object), body, size: object.size, etag: object.etag };
		} catch (error) {
			void object.body.cancel().catch(() => {});
			throw error;
		}
	}

	async search(
		projectId: ProjectId,
		notebookId: NotebookId,
		query: string,
		path = '',
	): Promise<WorkspaceFileItem[]> {
		const context = await this.context(projectId, notebookId);
		if (!context.prefix) return [];
		const directory = normalizeWorkspaceDirectoryInput(path);
		const prefix = `${context.prefix}${directory ? `${directory}/` : ''}`;
		const needle = query.trim().toLowerCase();
		if (!needle) return [];
		const matchesSearch = (candidate: string) =>
			(!directory || candidate.startsWith(`${directory}/`)) &&
			candidate.toLowerCase().includes(needle);
		const results = new Map<string, WorkspaceFileItem>();
		const pages = underRoot(directory, context.versionedPaths)
			? []
			: iterateBucketPages(this.bucket, { prefix });
		pages: for await (const page of pages) {
			for (const object of page.objects) {
				const relative = object.key.slice(context.prefix.length);
				if (
					!relative ||
					underRoot(relative, context.versionedPaths) ||
					relative === context.hiddenSnapshot
				)
					continue;
				const marker = workspaceDirectoryFromMarkerPath(relative);
				if (marker !== null) {
					if (matchesSearch(marker)) results.set(marker, directoryItem(marker));
				} else {
					for (const parent of parentDirectories(relative)) {
						if (matchesSearch(parent) && results.get(parent)?.kind !== 'directory')
							results.set(parent, directoryItem(parent));
					}
					if (matchesSearch(relative)) results.set(relative, fileItem(relative, object));
				}
				if (results.size >= MAX_WORKSPACE_SEARCH_RESULTS) break pages;
			}
		}
		// Overlay published metadata without changing a matching mirror's position.
		for (const item of await this.criticalFiles(context)) {
			if (context.supporting.has(item.path))
				for (const parent of parentDirectories(item.path))
					if (matchesSearch(parent)) results.set(parent, directoryItem(parent));
			if (matchesSearch(item.path)) results.set(item.path, item);
		}
		return [...results.values()].slice(0, MAX_WORKSPACE_SEARCH_RESULTS);
	}

	/** Preflight a batch without buffering data files. Each write still checks its own lease and limits. */
	async planUploads(
		projectId: ProjectId,
		notebookId: NotebookId,
		files: readonly File[],
	): Promise<File[]> {
		if (files.length === 0) return [];
		const context = await this.mutableContext(projectId, notebookId, 'write', files[0].name);
		const entry = workspaceSourcePolicy(context.detail.source).entryNotebook;
		const proposed = new Map<string, File>();
		const session = sessionOverlay(context);
		const parents = new Set<string>();
		let bytes = 0;
		for (const file of files) {
			const path = visibleWorkspacePath(context, file.name);
			if (proposed.has(path)) throw new ConflictError(`Duplicate workspace path: ${path}`);
			this.checkFileSize(file.size);
			assertWorkspaceStorage(this.bucket, file.size);
			if (path === entry || path === 'pyproject.toml') {
				if (file.size > WORKSPACE_BUFFER_LIMIT)
					throw new ResourceExhaustedError('Source files may not exceed 64 MiB');
				assertTextSource(path, new Uint8Array(await file.arrayBuffer()));
			}
			proposed.set(path, file);
			bytes += budgetedSize(session, path, file.size);
			for (const parent of parentDirectories(path)) parents.add(parent);
		}
		for (const parent of parents) {
			if (proposed.has(parent))
				throw new ConflictError(`Workspace entry ${parent} cannot also be a directory`);
		}

		const shrinking = new Set<File>();
		let count = proposed.size;
		await this.scanFileSizes(context, '', (path, size) => {
			for (const parent of parentDirectories(path)) {
				if (proposed.has(parent))
					throw new ConflictError(`Workspace directory ${parent} already exists`);
			}
			if (isWorkspaceDirectoryMarkerPath(path)) return;
			if (parents.has(path)) throw new ConflictError(`Workspace entry ${path} is not a directory`);
			const replacement = proposed.get(path);
			if (replacement) {
				if (budgetedSize(session, path, replacement.size) < size) shrinking.add(replacement);
			} else {
				count++;
				bytes += size;
			}
		});
		this.checkCapacity(count, bytes);
		// Release space before any growth so the intermediate states fit too.
		return [...shrinking, ...files.filter((file) => !shrinking.has(file))];
	}

	async manifest(projectId: ProjectId, notebookId: NotebookId, detail: NotebookDetail) {
		const context = await this.contextFrom(projectId, notebookId, detail);
		return (await this.browserWorkspace(context)).manifest;
	}

	private async browserWorkspace(context: WorkspaceContext) {
		const { detail } = context;
		if (!context.prefix || detail.source.type !== 'local')
			throw new ConflictError('Requires a local workspace');
		const mutable = { ...context, prefix: context.prefix };
		const entry = workspaceSourcePolicy(detail.source).entryNotebook;
		const files: BrowserWorkspaceManifest['files'] = [];
		const markers = new Map<string, string[]>();
		const sizes = new Map<string, number>();
		// The notebook ETag covers source and dependencies, but ordinary files change independently.
		const records: [string, string][] = [];
		let total = 0;
		await this.scanFileSizes(mutable, '', async (path, size, object) => {
			const directory = workspaceDirectoryFromMarkerPath(path);
			if (directory === null) sizes.set(path, size);
			const file = context.supporting.get(path) ?? object;
			if (
				!file ||
				path === entry ||
				path === context.hiddenSnapshot ||
				isFolderImportExcludedPath(path)
			)
				return;
			const bytes = 'size_bytes' in file ? file.size_bytes : file.size;
			if (directory !== null) {
				// A folder can have both a legacy trailing-slash key and a directory marker.
				const keys = markers.get(directory);
				if (keys) keys.push(path);
				else markers.set(validateFolderImportPath(directory), [path]);
			} else {
				validateFolderImportPath(path);
				total = addBrowserFileSize(total, bytes);
			}
			const validator =
				'sha256' in file
					? `sha256:${file.sha256}`
					: file.etag
						? workspaceFileETag(file.etag)
						: await workspaceFileDigest((await this.readBytes(file.key, path)).bytes);
			if (directory === null) files.push({ path, size: bytes, validator });
			if (files.length > WORKSPACE_LIMITS.maxFiles || markers.size > WORKSPACE_LIMITS.maxFiles)
				throw new ResourceExhaustedError('Too many workspace entries for browser editing');
			if (path !== 'pyproject.toml') records.push([path, validator]);
		});
		if (!sizes.has('pyproject.toml')) throw new NotFoundError('Missing pyproject.toml');
		records.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		const revision = await sha256Hex(JSON.stringify(records));
		const manifest = { entry, files, directories: [...markers.keys()], revision };
		return { context: mutable, sizes, markers, manifest };
	}

	async sync(
		projectId: ProjectId,
		notebookId: NotebookId,
		delta: WorkspaceDelta,
		options: WorkspaceMutationOptions,
		publish: (
			detail: NotebookDetail,
			deps: string | undefined,
			heartbeat: () => Promise<void>,
			changes: {
				workspaceSizes: ReadonlyMap<string, number>;
				beforeSourcePublish?: (versionId: VersionId) => Promise<BrowserWriteStage>;
				changeFiles?: (files: SupportingFiles) => void;
			},
		) => Promise<NotebookDetail['meta']>,
	) {
		return this.withMutation(projectId, notebookId, options, async (lease) => {
			const {
				context,
				sizes,
				markers,
				manifest: current,
			} = await this.browserWorkspace(await this.context(projectId, notebookId));
			if (current.revision !== delta.revision)
				throw new PreconditionFailedError(
					'Workspace changed. Download your files and reopen the notebook.',
				);
			const plan = planWorkspaceDelta(current, delta, context, sizes.keys(), markers);
			const session = sessionOverlay(context);
			for (const path of delta.deleted) sizes.delete(path);
			for (const { path, bytes } of delta.files) {
				this.checkFileSize(bytes.length);
				sizes.set(path, budgetedSize(session, path, bytes.length));
			}
			const key = (path: string) => context.prefix + path;
			let filesWritten = false;
			const writeFiles = async (created?: string[]) => {
				await this.deleteKeys(plan.before.map(key), lease);
				await lease.heartbeat();

				await forEachConcurrentUntilFailure({
					items: plan.writes,
					concurrency: BUCKET_WRITE_CONCURRENCY,
					run: async ({ path, bytes, createOnly }) => {
						lease.assertHeld();
						try {
							await this.putWorkspaceFile(context.prefix, path, bytes, createOnly);
						} catch (error) {
							// A lost create acknowledgement can leave a child blocking its parent's restore.
							if (createOnly && created && !(error instanceof ConflictError)) {
								const stored = await this.bucket.get(key(path));
								if (stored?.size === bytes.length && sameBytes(await stored.bytes(), bytes))
									created.push(key(path));
							}
							throw error;
						}
						if (createOnly) created?.push(key(path));
					},
				});
				filesWritten = true;
			};
			// A move out of a versioned folder must land before publication removes its source.
			const writeFirst = plan.removesVersionedFile && plan.writes.length > 0;
			const meta = await publish(context.detail, plan.deps, lease.heartbeat, {
				workspaceSizes: sizes,
				changeFiles: plan.changeFiles,
				beforeSourcePublish: writeFirst
					? (versionId) =>
							this.stageBrowserWrites({
								prefix: context.prefix,
								recoveryPrefix: paths.project(projectId).notebook(notebookId).workspaceAt(versionId)
									.workspacePrefix,
								plan,
								lease,
								writeFiles,
							})
					: undefined,
			});
			if (!filesWritten) await writeFiles();
			await this.deleteKeys(plan.after.map(key), lease);
			await lease.heartbeat();
			// The old context still points at the previous version's dependencies and supporting files.
			const latest =
				plan.deps !== undefined || plan.changeFiles
					? await this.context(projectId, notebookId)
					: context;
			return { meta, revision: (await this.browserWorkspace(latest)).manifest.revision };
		});
	}

	private async stageBrowserWrites({
		prefix,
		recoveryPrefix,
		plan,
		lease,
		writeFiles,
	}: {
		prefix: string;
		recoveryPrefix: string;
		plan: ReturnType<typeof planWorkspaceDelta>;
		lease: MutationLease;
		writeFiles: (created: string[]) => Promise<void>;
	}): Promise<BrowserWriteStage> {
		const replaced = plan.writes.filter((write) => !write.createOnly).map((write) => write.path);
		// An unselected generation survives a crash or an inconclusive source CAS.
		const recoveryKeys: string[] = [];
		const discard = async () => {
			if (recoveryKeys.length === 0) return;
			await this.bucket
				.delete(recoveryKeys)
				.catch((error: unknown) =>
					logOperationalError(
						'notebook.browser_backup_cleanup_failed',
						{ object: recoveryPrefix },
						error,
					),
				);
		};
		const backups = await mapWithConcurrency(
			[...plan.before, ...replaced],
			BUCKET_WRITE_CONCURRENCY,
			async (path) => {
				const original = await this.bucket.get(prefix + path);
				if (!original) throw new ConflictError(`Workspace file ${path} changed`);
				const bytes = await original.bytes();
				if (bytes.length !== original.size) throw new Error('Incomplete workspace object');
				const key = recoveryPrefix + path;
				await this.bucket.put(key, bytes, {
					onlyIfNotExists: true,
					httpMetadata: original.httpMetadata,
					customMetadata: original.customMetadata,
				});
				recoveryKeys.push(key);
				return { original, bytes };
			},
			{ drainOnError: true },
		).catch(async (error: unknown) => {
			await discard();
			throw error;
		});
		const created: string[] = [];
		const rollback = async () => {
			// Remove created children before restoring a file that used to occupy their parent.
			await this.deleteKeys(created, lease);
			await lease.heartbeat();
			await forEachConcurrentUntilFailure({
				items: backups,
				concurrency: BUCKET_WRITE_CONCURRENCY,
				run: async ({ original, bytes }) => {
					const { key, httpMetadata, customMetadata } = original;
					if (original.etag && (await this.bucket.head(key))?.etag === original.etag) return;
					lease.assertHeld();
					await this.bucket.put(key, bytes, { httpMetadata, customMetadata });
				},
			});
			await discard();
		};
		try {
			await writeFiles(created);
			await lease.heartbeat();
			return { rollback, discard };
		} catch (error) {
			await rollback();
			throw error;
		}
	}

	async write(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		bytes: Uint8Array,
		actor: UserId,
		createOnly = false,
		options: WorkspaceMutationOptions = {},
	): Promise<WorkspaceFileItem> {
		return this.withMutation(projectId, notebookId, options, (lease) =>
			this.writeUnlocked(projectId, notebookId, path, bytes, actor, createOnly, lease),
		);
	}

	private async writeUnlocked(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		bytes: Uint8Array,
		actor: UserId,
		createOnly: boolean,
		lease: MutationLease,
	): Promise<WorkspaceFileItem> {
		const context = await this.mutableContext(projectId, notebookId, 'write', path);
		const relative = normalizeWorkspacePathInput(path);
		this.checkFileSize(bytes.byteLength);
		if (bytes.length > WORKSPACE_BUFFER_LIMIT)
			throw new ResourceExhaustedError('Use resumable uploads for files over 64 MiB');
		const existing = await this.checkDestination(context, relative, createOnly);

		if (underRoot(relative, context.versionedPaths)) {
			await this.owner.saveSupporting(
				projectId,
				notebookId,
				context.detail,
				actor,
				(files) => files.set(relative, bytes),
				lease.heartbeat,
			);
		} else if (
			relative === workspaceSourcePolicy(context.detail.source).entryNotebook ||
			relative === 'pyproject.toml'
		) {
			await this.owner.saveSourceFile(
				projectId,
				notebookId,
				relative,
				assertTextSource(relative, bytes),
				actor,
				lease.heartbeat,
			);
		} else {
			await this.assertWriteCapacity(context, relative, bytes.byteLength, existing);
			await lease.heartbeat();
			await this.putWorkspaceFile(context.prefix, relative, bytes, createOnly);
		}
		return this.stat(projectId, notebookId, relative);
	}

	private async putWorkspaceFile(
		prefix: string,
		path: string,
		bytes: Uint8Array,
		createOnly: boolean,
	) {
		try {
			await this.bucket.put(prefix + path, bytes, {
				httpMetadata: { contentType: workspaceMimeType(path) },
				...(createOnly ? { onlyIfNotExists: true } : {}),
			});
		} catch (error) {
			if (error instanceof PreconditionFailedError)
				throw new ConflictError(`Workspace entry ${path} already exists`);
			throw error;
		}
	}
	private uploads(projectId: ProjectId, notebookId: NotebookId) {
		return new ResumableUploads(
			this.bucket,
			`${paths.project(projectId).notebook(notebookId).base}/uploads/`,
		);
	}
	async startUpload(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: { path: string; size: number; create_only?: boolean },
		actor: UserId,
	) {
		const context = await this.mutableContext(projectId, notebookId, 'write', input.path);
		const path = normalizeWorkspacePathInput(input.path);
		const policy = workspaceSourcePolicy(context.detail.source);
		if (
			underRoot(path, context.versionedPaths) ||
			path === policy.entryNotebook ||
			path === 'pyproject.toml'
		)
			throw new BadRequestError('Use the file editor to replace notebook source files');
		if (input.create_only && (await this.lookup(context.prefix, path)))
			throw new ConflictError(`Workspace entry ${path} already exists`);
		const maxFile = this.limits.maxFileBytes;
		if (input.size > maxFile)
			throw new ResourceExhaustedError(`Workspace upload exceeds ${maxFile} bytes`);
		assertWorkspaceStorage(this.bucket, input.size);
		const contentType = workspaceMimeType(path) ?? 'application/octet-stream';
		return this.uploads(projectId, notebookId).start(
			{
				path,
				size: input.size,
				create_only: input.create_only ?? false,
				content_type: contentType,
			},
			actor,
			this.limits.maxTotalBytes,
			{},
			{ key: `${context.prefix}${path}`, options: { httpMetadata: { contentType } } },
		);
	}
	async getUpload(projectId: ProjectId, notebookId: NotebookId, id: string, actor: UserId) {
		await this.context(projectId, notebookId);
		return uploadStatus(await this.uploads(projectId, notebookId).get(id, actor));
	}
	async putUploadPart(
		projectId: ProjectId,
		notebookId: NotebookId,
		id: string,
		part: number,
		bytes: Uint8Array,
		actor: UserId,
	) {
		const uploads = this.uploads(projectId, notebookId);
		const record = await uploads.get(id, actor);
		await this.mutableContext(projectId, notebookId, 'write', record.path);
		return uploads.putPart(id, part, bytes, actor);
	}
	async cancelUpload(projectId: ProjectId, notebookId: NotebookId, id: string, actor: UserId) {
		await this.context(projectId, notebookId);
		await this.uploads(projectId, notebookId).cancel(id, actor);
	}
	async completeUpload(
		projectId: ProjectId,
		notebookId: NotebookId,
		id: string,
		actor: UserId,
		options: WorkspaceMutationOptions = {},
	) {
		return this.withMutation(projectId, notebookId, options, async (lease) => {
			const uploads = this.uploads(projectId, notebookId);
			const result = await uploads.complete(id, actor, async (record) => {
				const context = await this.mutableContext(projectId, notebookId, 'write', record.path);
				if (underRoot(record.path, context.versionedPaths))
					throw new ConflictError('This upload destination is now versioned');
				this.checkFileSize(record.size);
				assertWorkspaceStorage(this.bucket, record.size);
				const key = `${context.prefix}${record.path}`;
				if (record.backend?.direct && record.backend.key !== key)
					throw new ConflictError('Upload destination changed; start a new upload');
				const existing = await this.checkDestination(context, record.path, record.create_only);
				await this.assertWriteCapacity(context, record.path, record.size, existing);
				await lease.heartbeat();
				return async () => {
					const object = await uploads.publishToBucket(
						record,
						key,
						{
							httpMetadata: { contentType: record.content_type },
						},
						lease.heartbeat,
					);
					return { ...fileItem(record.path, object) };
				};
			});
			return z
				.object({
					path: z.string(),
					name: z.string(),
					kind: z.enum(['file', 'directory']),
					size: z.number().optional(),
					modifiedAt: z.number().optional(),
					mimeType: z.string().optional(),
				})
				.parse(result);
		});
	}
	async sweepUploads(projectId: ProjectId, notebookId: NotebookId) {
		await this.uploads(projectId, notebookId).sweep();
	}

	async createDirectory(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		options: WorkspaceMutationOptions = {},
	): Promise<WorkspaceFileItem> {
		return this.withMutation(projectId, notebookId, options, (lease) =>
			this.createDirectoryUnlocked(projectId, notebookId, path, lease),
		);
	}

	private async createDirectoryUnlocked(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		lease: MutationLease,
	): Promise<WorkspaceFileItem> {
		const context = await this.mutableContext(projectId, notebookId, 'create', path);
		const relative = normalizeWorkspacePathInput(path);
		if (underRoot(relative, context.versionedPaths))
			throw new BadRequestError('Create a file to add a directory inside a versioned folder');
		this.assertTargetUnprotected(context.detail.source, 'create', relative);
		await this.checkDestination(context, relative, true);
		lease.assertHeld();
		try {
			await this.bucket.put(
				`${context.prefix}${workspaceDirectoryMarkerPath(relative)}`,
				new Uint8Array(),
				{
					onlyIfNotExists: true,
				},
			);
		} catch (error) {
			if (error instanceof PreconditionFailedError) {
				throw new ConflictError(`Workspace entry ${relative} already exists`);
			}
			throw error;
		}
		return directoryItem(relative);
	}

	async delete(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		options: WorkspaceMutationOptions = {},
	): Promise<void> {
		return this.withMutation(projectId, notebookId, options, (lease) =>
			this.deleteUnlocked(projectId, notebookId, path, lease),
		);
	}

	private async deleteUnlocked(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		lease: MutationLease,
	): Promise<void> {
		const context = await this.mutableContext(projectId, notebookId, 'delete', path);
		const relative = normalizeWorkspacePathInput(path);
		if (underRoot(relative, context.versionedPaths)) {
			return this.owner.saveSupporting(
				projectId,
				notebookId,
				context.detail,
				lease.actor,
				(files) => {
					const entries = [...files.keys()].filter((path) => underRoot(path, [relative]));
					if (entries.length === 0) throw new NotFoundError('Workspace entry not found');
					for (const path of entries) files.delete(path);
				},
				lease.heartbeat,
			);
		}
		const key = `${context.prefix}${relative}`;
		const direct = await this.bucket.head(key);
		if (direct) {
			await lease.heartbeat();
			await this.bucket.delete(key);
			return;
		}
		const keys = await listAllKeys(this.bucket, `${key}/`);
		if (keys.length === 0) throw new NotFoundError(`Workspace entry ${relative} not found`);
		await this.deleteKeys(keys, lease);
	}

	private async deleteKeys(keys: string[], lease: MutationLease) {
		for (let index = 0; index < keys.length; index += WORKSPACE_MUTATION_HEARTBEAT_EVERY) {
			await lease.heartbeat();
			const batch = keys.slice(index, index + WORKSPACE_MUTATION_HEARTBEAT_EVERY);
			await this.bucket.delete(batch);
		}
	}

	async copy(
		projectId: ProjectId,
		notebookId: NotebookId,
		from: string,
		to: string,
		options: WorkspaceMutationOptions = {},
	): Promise<WorkspaceFileItem> {
		return this.withMutation(projectId, notebookId, options, (lease) =>
			this.copyUnlocked(projectId, notebookId, from, to, lease),
		);
	}

	private async copyUnlocked(
		projectId: ProjectId,
		notebookId: NotebookId,
		from: string,
		to: string,
		lease: MutationLease,
		move = false,
	): Promise<WorkspaceFileItem> {
		const context = await this.mutableContext(projectId, notebookId, 'copy', from);
		const source = normalizeWorkspacePathInput(from);
		const target = visibleWorkspacePath(context, to);
		this.assertTargetUnprotected(context.detail.source, 'copy', target);
		if (source === target || target.startsWith(`${source}/`)) {
			throw new BadRequestError('Cannot copy a workspace entry into itself');
		}
		await this.checkDestination(context, target, true);

		if (underRoot(source, context.versionedPaths) || underRoot(target, context.versionedPaths)) {
			if (!underRoot(source, context.versionedPaths) || !underRoot(target, context.versionedPaths))
				throw new ConflictError('Cannot transfer between versioned and unversioned folders');
			await this.owner.saveSupporting(
				projectId,
				notebookId,
				context.detail,
				lease.actor,
				(files) => {
					const entries = [...files].filter(([path]) => underRoot(path, [source]));
					if (entries.length === 0) throw new NotFoundError('Workspace entry not found');
					for (const [path, bytes] of entries) {
						files.set(target + path.slice(source.length), bytes);
						if (move) files.delete(path);
					}
				},
				lease.heartbeat,
			);
			return this.stat(projectId, notebookId, target);
		}
		const sourceKey = `${context.prefix}${source}`;
		const direct = await this.bucket.head(context.publishedFiles.get(source) ?? sourceKey);
		const files: { relative: string; size: number }[] = [];
		let addedFiles = 0;
		let addedBytes = 0;
		const include = (path: string, size: number) => {
			if (path === context.hiddenSnapshot) return;
			if (size > WORKSPACE_BUFFER_LIMIT)
				throw new ResourceExhaustedError('Copy and move support files up to 64 MiB');
			files.push({ relative: path, size });
			if (!isWorkspaceDirectoryMarkerPath(path)) {
				addedFiles++;
				addedBytes += size;
			}
		};
		if (direct) include(source, direct.size);
		else await this.scanFileSizes(context, `${source}/`, include);
		if (files.length === 0) throw new NotFoundError(`Workspace entry ${source} not found`);
		await this.assertCapacity(context, addedFiles, addedBytes);

		const written: string[] = [];
		try {
			for (const { relative, size } of files) {
				if (written.length > 0 && written.length % WORKSPACE_MUTATION_HEARTBEAT_EVERY === 0) {
					await lease.heartbeat();
				}
				const suffix = relative.slice(source.length);
				const targetKey = `${context.prefix}${target}${suffix}`;
				const body = await readWorkspaceBytes(
					this.bucket,
					context.publishedFiles.get(relative) ?? context.prefix + relative,
					size,
					this.limits,
				);
				if (!body) throw new ConflictError(`Workspace entry ${source} changed during copy`);
				lease.assertHeld();
				await this.bucket.put(targetKey, body.bytes, { onlyIfNotExists: true });
				written.push(targetKey);
			}
		} catch (error) {
			if (!(await this.ownsWrites(lease, error))) {
				throw new MutationLeaseLostError(
					`Workspace mutation lease was lost; the copy to ${target} was interrupted and may be partial`,
				);
			}
			if (written.length > 0) await this.bucket.delete(written).catch(() => {});
			if (error instanceof PreconditionFailedError) {
				throw new ConflictError(`Workspace entry ${target} already exists`);
			}
			throw error;
		}
		return direct ? this.statIn(context.prefix, target) : directoryItem(target);
	}

	async move(
		projectId: ProjectId,
		notebookId: NotebookId,
		from: string,
		to: string,
		options: WorkspaceMutationOptions = {},
	): Promise<WorkspaceFileItem> {
		return this.withMutation(projectId, notebookId, options, (lease) =>
			this.moveUnlocked(projectId, notebookId, from, to, lease),
		);
	}

	private async moveUnlocked(
		projectId: ProjectId,
		notebookId: NotebookId,
		from: string,
		to: string,
		lease: MutationLease,
	): Promise<WorkspaceFileItem> {
		const context = await this.mutableContext(projectId, notebookId, 'move', from);
		await this.mutableContext(projectId, notebookId, 'move', to);
		const copied = await this.copyUnlocked(projectId, notebookId, from, to, lease, true);
		if (underRoot(normalizeWorkspacePathInput(from), context.versionedPaths)) return copied;
		// A failed delete may have removed part of the source. Keep the complete
		// destination so an interrupted move cannot destroy the only remaining copy.
		await this.deleteUnlocked(projectId, notebookId, from, lease);
		return copied;
	}

	/**
	 * Whether a failed mutation may still delete what it wrote. The Bucket port
	 * has no conditional delete, so ownership is proven by renewing the lease
	 * instead: every mutator takes the lease before writing, so a renewal that
	 * succeeds means nobody else has touched these keys since the mutation
	 * began. Once the lease is gone the partial output is left for the new
	 * holder rather than risk deleting its writes.
	 */
	private async ownsWrites(lease: MutationLease, error: unknown): Promise<boolean> {
		if (error instanceof MutationLeaseLostError) return false;
		try {
			await lease.heartbeat();
			return true;
		} catch {
			return false;
		}
	}

	/** Serialize source mutations and editor admission across API replicas. */
	async withMutation<T>(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: WorkspaceMutationOptions,
		mutation: (lease: MutationLease) => Promise<T>,
	): Promise<T> {
		const queueKey = `${projectId}/${notebookId}`;
		return this.mutationQueues.run(queueKey, () =>
			this.withMutationClaim(projectId, notebookId, options, mutation),
		);
	}

	private async withMutationClaim<T>(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: WorkspaceMutationOptions,
		mutation: (lease: MutationLease) => Promise<T>,
	): Promise<T> {
		const key = paths.project(projectId).notebook(notebookId).workspaceMutationClaim;
		const claim = this.claimConfig(key);
		const holder = VersionId.create();
		for (let attempt = 0; attempt < WORKSPACE_MUTATION_WAIT_ATTEMPTS; attempt++) {
			// A stalled event loop can miss the renewal timer while another replica takes over.
			let expiresAt = Date.now() + WORKSPACE_MUTATION_LEASE_MS;
			const acquired = await acquireSingletonClaim(claim, holder);
			if (acquired.acquired) {
				let etag = acquired.etag;
				let renewalInFlight: Promise<void> | undefined;
				let leaseLost = false;
				const heartbeat = (): Promise<void> => {
					if (leaseLost) return Promise.reject(new MutationLeaseLostError());
					if (renewalInFlight) return renewalInFlight;
					const nextExpiry = Date.now() + WORKSPACE_MUTATION_LEASE_MS;
					renewalInFlight = this.renewClaim(key, holder, etag)
						.then((renewedEtag) => {
							etag = renewedEtag;
							expiresAt = nextExpiry;
						})
						.catch((error: unknown) => {
							leaseLost = true;
							throw error;
						})
						.finally(() => {
							renewalInFlight = undefined;
						});
					return renewalInFlight;
				};
				const renewalTimer = setInterval(() => {
					void heartbeat().catch(() => {});
				}, WORKSPACE_MUTATION_LEASE_MS / 3);
				let result: T;
				try {
					if (options.assertMutable) {
						await options.assertMutable();
						await heartbeat();
					}
					result = await mutation({
						actor: options.actor ?? SYSTEM_ACTOR,
						heartbeat,
						assertHeld() {
							if (leaseLost || Date.now() >= expiresAt) throw new MutationLeaseLostError();
						},
					});
				} finally {
					clearInterval(renewalTimer);
					await renewalInFlight?.catch(() => {});
					const release = releaseSingletonClaim(claim, holder, etag);
					if (options.deferRelease) options.deferRelease(release);
					else await release;
				}
				if (leaseLost) throw new MutationLeaseLostError();
				return result;
			}
			await sleep(WORKSPACE_MUTATION_RETRY_MS);
		}
		throw new ConflictError('Workspace is busy with another mutation; retry the operation');
	}

	/** The mutation lease over `workspace_mutation_claim.json` (see WorkspaceMutationClaimSchema). */
	private claimConfig(key: string): SingletonClaimConfig {
		return {
			bucket: this.bucket,
			key,
			serialize: serializeWorkspaceMutationClaim,
			// An expired lease reads as released, so the CAS helper replaces it in
			// place instead of waiting on a holder that will never come back.
			parseHolder: (raw) => {
				const claim = parseWorkspaceMutationClaim(raw, key);
				return claimIsLive(claim) ? claim.holder : null;
			},
			isHolderLive: async () => true,
		};
	}

	/**
	 * Extend the lease while a long mutation runs. `acquireSingletonClaim` is a
	 * no-op for the current holder, so renewal needs its own CAS write.
	 */
	private async renewClaim(key: string, holder: string, etag: string): Promise<string> {
		try {
			return (
				await this.bucket.put(key, serializeWorkspaceMutationClaim(holder), {
					onlyIfEtagMatches: etag,
				})
			).etag;
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
		}
		const renewed = await withCasRetry(this.bucket, async (cas) => {
			const existing = await this.bucket.get(key);
			if (!existing) return false;
			let current: ParsedWorkspaceMutationClaim;
			try {
				current = parseWorkspaceMutationClaim(await readStoredJson(existing, key), key);
			} catch {
				return false;
			}
			if (current.holder !== holder) return false;
			const written = await cas.put(key, serializeWorkspaceMutationClaim(holder), {
				onlyIfEtagMatches: existing.etag,
			});
			return written.etag;
		});
		if (!renewed) throw new MutationLeaseLostError();
		return renewed;
	}

	private async context(projectId: ProjectId, notebookId: NotebookId): Promise<WorkspaceContext> {
		return this.contextFrom(
			projectId,
			notebookId,
			await this.owner.getNotebook(projectId, notebookId),
		);
	}

	private async contextFrom(
		projectId: ProjectId,
		notebookId: NotebookId,
		detail: NotebookDetail,
	): Promise<WorkspaceContext> {
		const nb = paths.project(projectId).notebook(notebookId);
		const { prefix, publishedFiles } = resolveNotebookWorkspace(
			nb,
			detail.source,
			detail.meta.workspace_generation,
		);
		const descriptor = currentPublication(detail.source)?.supporting;
		const supporting = new Map<string, WorkspaceManifestEntry>();
		if (descriptor && detail.source.type === 'local') {
			const version = nb.version(detail.source.current_version_id);
			for (const file of await readSupportingManifest(this.bucket, version, descriptor)) {
				publishedFiles.set(file.path, version.workspaceFile(file.path));
				supporting.set(file.path, file);
			}
		}
		return {
			detail,
			versionedPaths: descriptor?.roots,
			supporting,
			prefix,
			publishedFiles,
			hiddenSnapshot: hiddenWorkspaceSnapshot(detail.source, this.htmlSnapshots),
		};
	}

	private async mutableContext(
		projectId: ProjectId,
		notebookId: NotebookId,
		operation: WorkspaceOperation,
		path: string,
	): Promise<MutableWorkspaceContext> {
		const context = await this.context(projectId, notebookId);
		const relative = visibleWorkspacePath(context, path);
		if (context.versionedPaths?.some((root) => root.startsWith(`${relative}/`)))
			throw new ConflictError('This directory contains a versioned folder');
		if (!context.prefix || workspaceOperationDenied(context.detail.source, operation, relative)) {
			throw new ForbiddenError(this.deniedMessage(context.detail.source, operation, relative));
		}
		if (
			(operation === 'move' || operation === 'delete') &&
			context.hiddenSnapshot?.startsWith(`${relative}/`) &&
			(await this.bucket.head(`${context.prefix}${context.hiddenSnapshot}`))
		) {
			throw new ConflictError(`Workspace directory ${relative} contains a retained snapshot`);
		}
		return { ...context, prefix: context.prefix };
	}

	private assertTargetUnprotected(
		source: Source,
		operation: 'copy' | 'create',
		target: string,
	): void {
		if (isProtectedWorkspacePath(source, target)) {
			throw new ForbiddenError(this.deniedMessage(source, operation, target));
		}
	}

	private deniedMessage(source: Source, operation: WorkspaceOperation, path: string): string {
		if (!workspaceSourcePolicy(source).workspaceWritable) {
			return 'Git-backed workspaces are read-only';
		}
		return `${path} cannot be ${DENIED_VERBS[operation]}`;
	}

	private async statIn(prefix: string, relative: string): Promise<WorkspaceFileItem> {
		const item = await this.lookup(prefix, relative);
		if (!item) throw new NotFoundError(`Workspace entry ${relative} not found`);
		return item;
	}

	private async lookup(prefix: string, relative: string, key = prefix + relative) {
		const object = await this.bucket.head(key);
		if (object) return fileItem(relative, object);
		const result = await this.bucket.list({ prefix: `${prefix}${relative}/`, limit: 1 });
		if (result.objects.length > 0 || result.delimitedPrefixes.length > 0)
			return directoryItem(relative);
	}

	private async checkDestination(
		context: MutableWorkspaceContext,
		relative: string,
		createOnly: boolean,
	) {
		if (containsRoot(relative, context.versionedPaths))
			throw new ConflictError('A versioned folder reserves this path');
		const existing =
			underRoot(relative, context.versionedPaths) && !context.publishedFiles.has(relative)
				? undefined
				: await this.lookup(context.prefix, relative, context.publishedFiles.get(relative));
		if (existing && (createOnly || existing.kind === 'directory'))
			throw new ConflictError(`Workspace entry ${relative} already exists`);
		// A published source reserves its path even before the workspace mirror is written.
		const session = sessionOverlay(context);
		if (
			session &&
			((createOnly && relative === session.path) ||
				session.path.startsWith(`${relative}/`) ||
				relative.startsWith(`${session.path}/`))
		)
			throw new ConflictError(`Workspace entry ${relative} conflicts with the saved session`);
		for (const path of context.publishedFiles.keys()) {
			if (path.startsWith(`${relative}/`))
				throw new ConflictError(`Workspace directory ${relative} already exists`);
		}
		for (const parent of parentDirectories(relative)) {
			if (
				context.publishedFiles.has(parent) ||
				(!underRoot(parent, context.versionedPaths) &&
					(await this.bucket.head(`${context.prefix}${parent}`)))
			) {
				throw new ConflictError(`Workspace entry ${parent} is not a directory`);
			}
		}
		return existing;
	}

	private async scanFileSizes(
		context: WorkspaceSizeContext,
		relativePrefix: string,
		visit: (path: string, size: number, object?: BucketObject) => void | Promise<void>,
	): Promise<void> {
		const prefix = context.prefix + relativePrefix;
		const published = new Map<string, { size: number; object?: BucketObject }>();
		// The launch overlay can exist without a mirror. Subtree copies read actual files.
		const session = relativePrefix === '' ? sessionOverlay(context) : undefined;
		let missingSession = session;
		if ('sourceSizes' in context) {
			for (const [path, size] of context.sourceSizes) published.set(path, { size });
		} else {
			for (const { path, size, object } of await this.publishedObjects(context)) {
				if (path.startsWith(relativePrefix)) published.set(path, { size, object });
			}
		}
		for await (const page of workspacePages(this.bucket, prefix)) {
			for (const object of page.objects) {
				const path = object.key.slice(context.prefix.length);
				if ('sourceSizes' in context && containsRoot(path, context.versionedPaths))
					throw new ConflictError(`Workspace file conflicts with versioned folder: ${path}`);
				if (underRoot(path, context.versionedPaths)) continue;
				const current = published.get(path);
				await visit(
					path,
					budgetedSize(session, path, current?.size ?? object.size),
					current?.object ?? object,
				);
				if (path === session?.path) missingSession = undefined;
				published.delete(path);
			}
		}
		if (missingSession) await visit(missingSession.path, missingSession.size);
		for (const [path, { size, object }] of published) await visit(path, size, object);
	}

	async assertSourceCapacity(
		prefix: string,
		entry: string,
		codeBytes: number,
		depsBytes: number,
		{
			previousBytes = 0,
			workspaceSizes,
			tree,
			sessionBytes,
		}: {
			previousBytes?: number;
			workspaceSizes?: ReadonlyMap<string, number>;
			tree?: SupportingTree;
			sessionBytes?: number;
		},
	) {
		this.checkFileSize(codeBytes);
		this.checkFileSize(depsBytes);
		assertSourceBufferLimit(codeBytes, depsBytes);
		if (workspaceSizes) {
			// A combined save can grow source while shrinking or deleting other files.
			const final = new Map(workspaceSizes);
			final.set(entry, codeBytes);
			final.set('pyproject.toml', depsBytes);
			this.checkCapacity(
				final.size,
				[...final.values()].reduce((a, b) => a + b, 0),
			);
			return;
		}
		// Replacing the two source files can only increase workspace usage if their sum grows.
		if (!tree && sessionBytes === undefined && codeBytes + depsBytes <= previousBytes) return;
		if (sessionBytes !== undefined) {
			this.checkFileSize(sessionBytes);
			if (sessionBytes > WORKSPACE_BUFFER_LIMIT)
				throw new ResourceExhaustedError('Session snapshot exceeds 64 MiB');
		}
		const sourceSizes = new Map([
			[entry, codeBytes],
			['pyproject.toml', depsBytes],
		]);
		for (const [path, bytes] of tree?.files ?? []) sourceSizes.set(path, bytes.length);
		await this.assertCapacity(
			{
				prefix,
				sourceSizes,
				versionedPaths: tree?.descriptor.roots,
				session:
					sessionBytes === undefined
						? undefined
						: { path: workspaceArtifactPaths(entry).session, size: sessionBytes },
			},
			0,
			0,
		);
		if (sessionBytes !== undefined)
			sourceSizes.set(workspaceArtifactPaths(entry).session, sessionBytes);
		return sourceSizes;
	}

	private async assertWriteCapacity(
		context: MutableWorkspaceContext,
		path: string,
		size: number,
		existing?: WorkspaceFileItem,
	) {
		const session = sessionOverlay(context);
		if (session?.path === path) {
			return this.assertCapacity(
				context,
				0,
				Math.max(session.size, size) - Math.max(session.size, existing?.size ?? 0),
			);
		}
		return this.assertCapacity(context, existing ? 0 : 1, size - (existing?.size ?? 0));
	}

	private async assertCapacity(
		context: WorkspaceSizeContext,
		addedFiles: number,
		addedBytes: number,
	): Promise<void> {
		let files = addedFiles;
		let bytes = addedBytes;
		await this.scanFileSizes(context, '', (path, size) => {
			if (isWorkspaceDirectoryMarkerPath(path)) return;
			files++;
			bytes += size;
		});
		this.checkCapacity(files, bytes);
	}

	private checkCapacity(files: number, bytes: number) {
		if (files > this.limits.maxFiles)
			throw new ResourceExhaustedError(`Workspace exceeds ${this.limits.maxFiles} files`);
		if (bytes > this.limits.maxTotalBytes) {
			throw new ResourceExhaustedError(`Workspace exceeds ${this.limits.maxTotalBytes} bytes`);
		}
	}
}
