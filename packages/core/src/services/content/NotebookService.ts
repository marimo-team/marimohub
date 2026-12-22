import {
	storedSupportingMatches,
	updateSupporting,
	prepareSupporting,
	readSupporting,
	readSupportingManifest,
	underRoot,
	validateRoots,
	writeSupporting,
} from './supportingFiles';
import type { SupportingFiles, SupportingTree } from './supportingFiles';
import { forEachConcurrentUntilFailure } from '../../async';
import { ulid } from 'ulidx';
import { NotebookAgentHistory } from '../runtime/NotebookAgentHistory';
import { CaptureTelemetry } from '../../internal/captureTelemetry';
import {
	readLocalPublication,
	readPublicationSource,
	prepareLocalPublication,
	publishLocalSource,
	publishedVersion,
	currentPublication,
	publicationArtifactKey,
	publicationArtifactKeys,
} from './localPublication';
import type { LocalPublicationToken } from './localPublication';
import {
	readRetentionCursor,
	writeRetentionCursor,
	retentionBatch,
} from '../catalog/retentionCursor';
import { BoundedLruMap } from '../../cache';
import type { PromiseMemo } from '../../cache';
import { canonicalJson } from '../../internal/canonicalJson';
import { sha256Hex } from '../../internal/sha256';
import { deferOrAwait } from '../../ports/backgroundWork';
import type { BackgroundWork } from '../../ports/backgroundWork';
import { copyMoveObject, copyMovePrefix, moveJson } from './moveObjects';
import {
	assertNotMoving,
	destinationNotebookMeta,
	removeCompletedNotebookMove,
} from './notebookMoveRecord';
import { fileParts, putStreamFile, readWorkspaceBytes } from './streamFile';
import { ResumableUploads } from './ResumableUploads';
import type { WorkspaceLimits } from '../../integrations/remoteWorkspace';
import {
	assertNoFileDirectoryConflicts,
	assertSourceBufferLimit,
	resolveNotebookWorkspace,
} from '../../integrations/workspaceFiles';
import { MetadataCache } from './metadataCache';
import type { ReadConsistency } from './metadataCache';
import { NotebookImportService } from './NotebookImportService';
import { PreviewStore } from './PreviewStore';
import {
	WorkingBranchStore,
	workingBranchPaths,
	WorkingBranchSaveSchema,
	WorkingBranchRecordSchema,
} from './workingBranchRecords';
import {
	previewAvailable,
	previewKey,
	PreviewRecordSchema,
	previewRecordReads,
} from './notebookPreviews';
import type { GitProviderHosts } from '../../integrations/gitRepo';
import { ThumbnailService } from './ThumbnailService';
import type { Bucket } from '../../ports/bucket';
import { forEachWithConcurrency, mapWithConcurrency } from '../../concurrency';
import {
	BUCKET_SCAN_CONCURRENCY,
	MAX_WORKSPACE_BYTES,
	BUCKET_WRITE_CONCURRENCY,
	NOTEBOOK_META_CACHE_MAX_ENTRIES,
} from '../../constants';
import { Millis } from '../../duration';
import {
	assertVersionMatch,
	ResourceExhaustedError,
	BadRequestError,
	ConflictError,
	HtmlSnapshotsDisabledError,
	NotFoundError,
	PreconditionFailedError,
} from '../../errors';
import { createNotebookId, createVersionId, NotebookId, SYSTEM_ACTOR, VersionId } from '../../ids';
import {
	isWorkspaceDirectoryMarkerPath,
	WORKSPACE_BUFFER_LIMIT,
	normalizeWorkspaceFilePath,
	localEntryNotebook,
	hiddenWorkspaceSnapshot,
	remoteWorkspaceEntry,
} from '../../integrations/remoteWorkspace';
import type { ProjectId, UserId } from '../../ids';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import { compensableWrite, metricsObserver, saga } from '../../saga';
import {
	JobRunMarkerSchema,
	NotebookMetaSchema,
	PreviewRuntimeMetaSchema,
	parseStored,
	readStored,
	SourceSchema,
	toPublicNotebookEntry,
	VersionSchema,
} from '../../schema';
import type { AuthSubject } from '../../authz';
import { AuthorizationService } from '../authorization/AuthorizationService';
import { filterByLabelConstraints } from '../authorization/labelFilter';
import type {
	AuthorizationPolicy,
	ResourceSecurityPolicy,
} from '../authorization/AuthorizationService';
import { normalizeSecurityLabels } from '../../securityLabels';
import type { ResourceSecurityLabels } from '../../securityLabels';
import type {
	Session,
	FsSnapshot,
	NotebookCreateFields,
	NotebookMeta,
	PublicNotebookEntry,
	Snapshot,
	LocalPublicationVersion,
	PublicationArtifact,
	SnapshotNotebookEntry,
	Source,
	Version,
} from '../../schema';
import type { CatalogService } from '../catalog/CatalogService';
import { projectsById } from '../catalog/snapshotCache';
import { mutateObject, mutateObjectWithOutcome } from '../catalog/cas';
import {
	buildNotebookEntry,
	buildNotebookMetadata,
	buildVersion,
	localSource,
	notebookCatalogPatch,
} from './notebookMeta';
import { SyncedNotebookService } from './SyncedNotebookService';
import {
	deleteByPrefix,
	workspacePages,
	listAllKeys,
	listAllPrefixes,
	scanBucketRecords,
} from '../catalog/storage';
import { loadNotebookCatalogPatch } from './catalogProjection';
import { readFsSnapshot } from './filesystemSnapshots';
import { createListFilter } from './listFilters';
import type { ListFilters } from './listFilters';
import type { WorkspaceDelta } from './workspaceDelta';
import { NotebookWorkspaceService } from './NotebookWorkspaceService';
import type { BrowserWriteStage } from './NotebookWorkspaceService';
import { DeepLinkService } from './DeepLinkService';
import { SessionService } from '../runtime/SessionService';
import { AppPoolStore } from '../runtime/AppPoolStore';
import { JobRunService } from '../jobs/JobRunService';
import { nextIsoTimestamp } from '../../utcDate';
import { decodeUtf8PreservingBom } from '../../text';
import {
	EditorPageSchema,
	EditorPageSessionSchema,
	fitsEditorPageLimit,
	matchingStarterPage,
	MAX_EDITOR_PAGE_BYTES,
	MAX_EDITOR_PAGE_SESSION_BYTES,
} from '../runtime/editorPage';
import type { EditorPage } from '../runtime/editorPage';

/**
 * Maximum number of immutable version folders to retain per notebook. Older
 * versions beyond this count are pruned after a code save. The current version
 * is always kept regardless of this bound. Conservative by design; make it
 * configurable if users ask for longer history.
 */
export const MAX_VERSIONS = 50;

/** Grace period before a soft-deleted notebook's storage is purged by the GC sweep. */
export const DEFAULT_DELETED_NOTEBOOK_RETENTION_MS = Millis.days(30);

const NOTEBOOK_GC_CURSOR_KEY = '_system/notebook-gc-cursor.json';
const GC_CYCLES_PER_DAY = 24;

interface WorkspaceStream {
	path: string;
	size: number;
	open: () => AsyncIterable<Uint8Array>;
}

export interface CreateNotebookInput extends NotebookCreateFields {
	code: string;
	deps?: string;
	/** Explicit entrypoints opt local notebooks into full workspace persistence. */
	entry_notebook?: string;
	workspaceFiles?: { path: string; bytes: Uint8Array }[];
	/** Requested IDs require a replayable source for fingerprinting before the creation claim. */
	workspaceStreams?: WorkspaceStream[];
}

export interface UpdateNotebookInput {
	is_template?: boolean;
	title?: string;
	description?: string;
	code?: string;
	tags?: string[];
	readme?: string;
	deps?: string;
	message?: string;
	/** `null` clears the choice back to the deployment default; `undefined` leaves it unchanged. */
	base_image?: string | null;
	app_base_image?: string | null;
	/** `null` clears the choice back to the deployment default; `undefined` leaves it unchanged. */
	compute_profile?: string | null;
	app_compute_profile?: string | null;
	scheduling_metadata?: NotebookMeta['scheduling_metadata'] | null;
}

export interface NotebookDeleteMutationResult {
	notebook: NotebookMeta;
	mutationId: Snapshot['snapshot_id'];
}

export interface NotebookDetail {
	meta: NotebookMeta;
	readme: string | null;
	source: Source;
}

/**
 * Artifacts read back from a sandbox on session teardown. `code`/`deps` are the
 * final notebook files; `html`/`session` are marimo's optional `__marimo__`
 * outputs. Every field is optional — the sandbox may be unreadable, or marimo
 * may not have produced a given file.
 */
export interface SessionArtifacts {
	code?: string;
	deps?: string;
	html?: string;
	session?: string;
}

export interface CommitSessionInput extends SessionArtifacts {
	supportingFiles?: SupportingFiles;
	supportingRoots?: string[];
	supportingCacheRoots?: string[];
	/** Serialized `EditorPage` captured from the live server for exactly this `code`. */
	page?: string;
}

export interface CapturePublicationAuthority {
	session: Session;
	stopLease?: { attemptId: string; leaseId: string };
}
export interface CommitSessionResult {
	overlaySizes?: ReadonlyMap<string, number>;
	captureAcknowledgedAt?: string;
	/** The version the artifacts were attached to (new or the reused current one). */
	versionId: VersionId;
	/** True when the session's edits differed from the current version, so a new one was cut. */
	newVersion: boolean;
	capturedHtml: boolean;
	capturedSession: boolean;
}

/**
 * A notebook in transit is unreadable and unwritable in both projects until the move
 * publishes. Every `meta.json` CAS callback repeats this check, because a writer that read
 * before the fence would otherwise retry onto the fenced record and keep its stamp.
 */
export class NotebookService {
	// This caches only the storage path; every request still validates the runtime metadata.
	private readonly previewMetadata = new BoundedLruMap<string, true>(
		NOTEBOOK_META_CACHE_MAX_ENTRIES,
	);

	private readonly metaCache: MetadataCache<NotebookMeta>;
	private readonly sourceCache: MetadataCache<Source>;
	private readonly versionContents = new BoundedLruMap<string, { code: string; deps: string }>(128);

	private async readVersionContents(key: string, depsKey: string) {
		const cached = this.versionContents.get(key);
		if (cached) return { ...cached, complete: true };
		const [codeObject, depsObject] = await Promise.all([
			this.bucket.get(key),
			this.bucket.get(depsKey),
		]);
		const code = codeObject ? decodeUtf8PreservingBom(await codeObject.bytes()) : undefined;
		const deps = depsObject ? decodeUtf8PreservingBom(await depsObject.bytes()) : '';
		// Version payloads are immutable. Bound retained strings to 16 MiB per service.
		if (code !== undefined && depsObject && (code.length + deps.length) * 2 <= 128 * 1024)
			this.versionContents.set(key, { code, deps });
		return { code, deps, complete: code !== undefined && !!depsObject };
	}

	readonly synced: SyncedNotebookService;
	readonly thumbnails: ThumbnailService;
	readonly agentHistory: NotebookAgentHistory;
	readonly workspace: NotebookWorkspaceService;
	readonly imports: NotebookImportService;

	/** Removes the metadata records first so the source stops resolving before its files go. */
	async removeMovedObjects(
		projectId: ProjectId,
		notebookId: NotebookId,
		bucket = this.bucket,
	): Promise<void> {
		const nb = paths.project(projectId).notebook(notebookId);
		await bucket.delete([nb.meta, nb.previewMeta]);
		await deleteByPrefix(bucket, `${nb.base}/`);
	}

	async pruneVersionsAfterMove(projectId: ProjectId, notebookId: NotebookId): Promise<void> {
		await this.pruneVersions(projectId, notebookId, MAX_VERSIONS);
	}

	/**
	 * Copies notebook files, versions, and source into the destination. The metadata record is
	 * written last and still fenced by `moveId`, so the copy never resolves before publication.
	 */
	async copyForMove(
		source: ProjectId,
		destination: ProjectId,
		nid: NotebookId,
		updatedAt: string,
		moveId: string,
		assertCurrent?: () => Promise<void>,
	): Promise<void> {
		const from = paths.project(source).notebook(nid);
		const to = paths.project(destination).notebook(nid);
		const metaFiles = ['meta.json', 'preview-runtime.json'];
		await copyMovePrefix(this.bucket, `${from.base}/`, `${to.base}/`, {
			include: (key) =>
				!metaFiles.includes(key) &&
				!/^(workspace\/|workspace-generations\/|agent-history\/|jobs\/|job-index\/|proposals\/|thumbnail.json$|thumbnails\/|thumbnail-attempts\/|deep-links\/|uploads\/|workspace_capture_index\.json$|workspace_mutation_claim.json$|integration_sync_token.json$|fs_snapshot.json$)/.test(
					key,
				),
		});
		for (const file of metaFiles) {
			await assertCurrent?.();
			const sourceKey = `${from.base}/${file}`;
			const destinationKey = `${to.base}/${file}`;
			const sourceMeta = await this.bucket.get(sourceKey);
			if (!sourceMeta) continue;
			const sourcePointer = await readStored(
				NotebookMetaSchema.pick({ workspace_generation: true }),
				sourceMeta,
				sourceKey,
			);
			const existing = await this.bucket.get(destinationKey);
			let generation: string | undefined;
			if (existing) {
				const staged = await readStored(
					NotebookMetaSchema.pick({ move_id: true, workspace_generation: true }),
					existing,
					destinationKey,
				);
				if (staged.move_id !== moveId)
					throw new ConflictError('The move destination contains different data');
				// A fenced head already references a complete copy. A retry must never write
				// into that generation: the notebook could reopen while the PUT is in flight.
				generation = staged.workspace_generation;
			} else {
				generation = ulid();
				const prefix = to.workspaceAt(generation).workspacePrefix;
				try {
					await copyMovePrefix(
						this.bucket,
						from.workspaceAt(sourcePointer.workspace_generation).workspacePrefix,
						prefix,
						{ freshWorkspace: true },
					);
					await assertCurrent?.();
				} catch (error) {
					// This writer has not dispatched the pointer yet, so nobody can select its files.
					await deleteByPrefix(this.bucket, prefix).catch((cleanupError: unknown) =>
						logOperationalError(
							'notebook.move_workspace_cleanup_failed',
							{ object: prefix },
							cleanupError,
						),
					);
					throw error;
				}
			}
			await copyMoveObject(this.bucket, sourceKey, destinationKey, (bytes) =>
				moveJson(bytes, (meta) => ({
					...destinationNotebookMeta(meta, destination, updatedAt, generation),
					move_id: moveId,
				})),
			);
		}
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly catalog: CatalogService,
		private readonly metrics: Metrics = noopMetrics,
		private readonly sessions = new SessionService(bucket, metrics),
		private readonly deepLinks = new DeepLinkService(bucket, metrics),
		repositoryHosts?: GitProviderHosts,
		workspaceLimits?: WorkspaceLimits,
		private readonly backgroundWork?: BackgroundWork,
		readonly htmlSnapshots = true,
	) {
		this.metaCache = new MetadataCache(
			bucket,
			NOTEBOOK_META_CACHE_MAX_ENTRIES,
			undefined,
			metrics,
			{ cache: 'notebook', service: 'NotebookService' },
		);
		this.sourceCache = new MetadataCache(
			bucket,
			NOTEBOOK_META_CACHE_MAX_ENTRIES,
			undefined,
			metrics,
			{ cache: 'source', service: 'NotebookService' },
		);
		this.thumbnails = new ThumbnailService(bucket, this);
		this.agentHistory = new NotebookAgentHistory(bucket, sessions);
		this.imports = new NotebookImportService(bucket, this, catalog);
		this.synced = new SyncedNotebookService(bucket, catalog, metrics, {
			repositoryHosts,
			getNotebook: (projectId, notebookId) => this.getNotebook(projectId, notebookId),
			pruneVersions: (projectId, notebookId, keep) =>
				this.pruneVersions(projectId, notebookId, MAX_VERSIONS, keep),
		});
		this.workspace = new NotebookWorkspaceService(
			bucket,
			{
				getNotebook: (projectId, notebookId) => this.getNotebook(projectId, notebookId),
				saveSupporting: async (projectId, notebookId, detail, actor, change, assertWritable) => {
					await this.updateNotebookFrom(
						detail,
						projectId,
						notebookId,
						{ message: 'Edit versioned files' },
						actor,
						detail.meta.updated_at,
						assertWritable,
						{ changeFiles: change },
					);
				},
				saveSourceFile: (projectId, notebookId, path, content, actor, assertWritable) =>
					this.saveWorkspaceSourceFile(projectId, notebookId, path, content, actor, assertWritable),
			},
			workspaceLimits,
			htmlSnapshots,
		);
	}

	/**
	 * `path` is a string, not a literal union, because an imported local source's
	 * entrypoint can be any notebook path. Callers only route the source's
	 * entrypoint and `pyproject.toml` here.
	 */
	private async saveWorkspaceSourceFile(
		projectId: ProjectId,
		notebookId: NotebookId,
		path: string,
		content: string,
		actor: UserId,
		assertWritable: () => Promise<void>,
	): Promise<void> {
		const detail = await this.getNotebook(projectId, notebookId);
		const input = path === 'pyproject.toml' ? { deps: content } : { code: content };
		await this.updateNotebookFrom(
			detail,
			projectId,
			notebookId,
			{ ...input, message: `Edit ${path}` },
			actor,
			detail.meta.updated_at,
			assertWritable,
		);
	}

	async listNotebooks(
		projectId: ProjectId,
		filter?: ListFilters<NotebookMeta['status']> & {
			templatesOnly?: boolean;
			subject?: AuthSubject;
			policy?: AuthorizationPolicy;
			resourceSecurity?: ResourceSecurityPolicy;
			action?: 'project.read' | 'app.read' | 'project.events.read';
		},
		/** A caller listing several projects can share one snapshot read. */
		shared?: Snapshot,
	): Promise<PublicNotebookEntry[]> {
		const snapshot = shared ?? (await this.catalog.getCurrentSnapshot());
		const project = projectsById(snapshot).get(projectId);
		if (!project) {
			throw new NotFoundError(`Project ${projectId} not found`);
		}
		const matches = createListFilter<SnapshotNotebookEntry>(filter, (notebook) => [
			notebook.title,
			notebook.description,
		]);
		const matching = project.notebooks.filter(
			(entry) => (!filter?.templatesOnly || (entry.is_template && !entry.moving)) && matches(entry),
		);
		if (filter?.subject === undefined) return matching.map(toPublicNotebookEntry);
		// Security-label override filter, mirroring the project list: the caller
		// already satisfied the PROJECT labels to see this list at all, so only
		// notebook overrides are decided here — one batch per action, with
		// indeterminate (legacy or mutation-in-flight) projections resolved from
		// the authoritative notebook record, failing closed when unreadable.
		const authz = new AuthorizationService(filter.policy, filter.resourceSecurity);
		return (
			await filterByLabelConstraints(
				authz,
				filter.subject,
				matching,
				(entry) =>
					// Meta-only read: an unavailable readme/source blob must not hide a
					// notebook whose label state is perfectly resolvable.
					this.getSecurityLabels(projectId, entry.id, {
						includeDeleted: filter.status === 'deleted',
					}),
				filter.action,
			)
		).map(toPublicNotebookEntry);
	}

	async getNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: { readMemo?: PromiseMemo } = {},
	): Promise<NotebookDetail> {
		const nb = paths.project(projectId).notebook(notebookId);
		const [storedMeta, ownReadmeObj, sourceObj] = await Promise.all([
			this.readNotebookMeta(projectId, notebookId),
			this.bucket.get(nb.readme),
			this.bucket.get(nb.source),
		]);

		if (!sourceObj) {
			throw new NotFoundError(`Notebook ${notebookId} not found`);
		}

		// Preview runtimes have no README of their own; they show the parent's.
		const [resolvedMeta, readmeObj] = await Promise.all([
			this.resolvePreviewMeta(projectId, storedMeta, options.readMemo),
			storedMeta.preview
				? this.bucket.get(paths.project(projectId).notebook(storedMeta.preview.notebook_id).readme)
				: ownReadmeObj,
		]);
		const source = await readStored(SourceSchema, sourceObj, nb.source);
		const readme = readmeObj ? await readmeObj.text() : null;

		const contentTime =
			source.type === 'local'
				? source.publication?.versions.find(
						(version) => version.version_id === source.current_version_id,
					)?.content_updated_at
				: undefined;
		// Repair the metadata token if a capture committed its source but lost its metadata write.
		const meta =
			contentTime && resolvedMeta.updated_at < contentTime && !resolvedMeta.preview
				? await mutateObject(
						this.bucket,
						nb.meta,
						(raw) => parseStored(NotebookMetaSchema, raw, nb.meta),
						(current) => {
							assertNotMoving(current, notebookId);
							return current.status !== 'deleted' && current.updated_at < contentTime
								? { ...current, updated_at: contentTime }
								: null;
						},
					)
				: resolvedMeta;

		return { meta, readme, source };
	}

	private async readNotebookMeta(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: { consistency?: ReadConsistency } = {},
	): Promise<NotebookMeta> {
		const nb = paths.project(projectId).notebook(notebookId);
		// Separate preview metadata keeps old replicas from stripping the preview marker.
		const meta = await this.metaCache.read(
			this.previewMetadata.has(nb.previewMeta)
				? [nb.previewMeta, nb.meta]
				: [nb.meta, nb.previewMeta],
			(object) =>
				object.key === nb.meta
					? readStored(NotebookMetaSchema, object, nb.meta)
					: readStored(PreviewRuntimeMetaSchema, object, nb.previewMeta),
			options.consistency,
		);
		if (!meta) throw new NotFoundError(`Notebook ${notebookId} not found`);
		assertNotMoving(meta, notebookId);
		if (meta.preview) this.previewMetadata.set(nb.previewMeta, true);
		else this.previewMetadata.delete(nb.previewMeta);
		return meta;
	}

	async getNotebookMeta(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: { consistency?: ReadConsistency; readMemo?: PromiseMemo } = {},
	): Promise<NotebookMeta> {
		return this.resolvePreviewMeta(
			projectId,
			await this.readNotebookMeta(projectId, notebookId, options),
			options.readMemo,
		);
	}

	private async resolvePreviewMeta(
		projectId: ProjectId,
		meta: NotebookMeta,
		memo?: PromiseMemo,
	): Promise<NotebookMeta> {
		const notebookId = meta.id;
		if (!meta.preview) return meta;
		if (
			!(await new PreviewStore(this.bucket).project(projectId, memo)).entries.some(
				(entry) =>
					entry.intent.state === 'active' &&
					entry.intent.id === meta.preview!.preview_id &&
					entry.intent.notebook_id === meta.preview!.notebook_id,
			)
		)
			throw new NotFoundError('Preview not found');
		const recordKey = previewKey(projectId, meta.preview.notebook_id, meta.preview.preview_id);
		const readRecord = async () => {
			const object = await this.bucket.get(recordKey);
			if (!object) throw new NotFoundError('Preview not found');
			return readStored(PreviewRecordSchema, object, recordKey);
		};
		const [parent, record] = await Promise.all([
			this.getNotebookMeta(projectId, meta.preview.notebook_id, { readMemo: memo }),
			memo ? previewRecordReads(memo).read([this.bucket, recordKey], readRecord) : readRecord(),
		]);
		if (parent.preview || parent.status === 'deleted') throw new NotFoundError('Preview not found');
		if (
			!previewAvailable(record) ||
			!record.revisions.some(
				(revision) => revision.notebook_id === notebookId && revision.state === 'ready',
			)
		)
			throw new NotFoundError('Preview not found');
		return {
			...parent,
			id: notebookId,
			workspace_generation: meta.workspace_generation,
			preview: meta.preview,
			title: record.name,
			compute_profile: record.compute_profile,
		};
	}

	async getNotebookSource(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: { consistency?: ReadConsistency } = {},
	): Promise<Source> {
		const key = paths.project(projectId).notebook(notebookId).source;
		const source = await this.sourceCache.read(
			[key],
			(object) => readStored(SourceSchema, object, key),
			options.consistency,
		);
		if (!source) throw new NotFoundError(`Notebook ${notebookId} not found`);
		return source;
	}

	/**
	 * The notebook's security-label override from `meta` alone — one object read
	 * for the hot session/proxy gates, which must apply overrides without paying
	 * a full `getNotebook`. `null` = unlabeled. Only trash listings opt into
	 * deleted notebooks; session and proxy gates must reject them.
	 */
	async getSecurityLabels(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: {
			includeDeleted?: boolean;
			consistency?: ReadConsistency;
			readMemo?: PromiseMemo;
		} = {},
	): Promise<ResourceSecurityLabels | null> {
		const meta = await this.getNotebookMeta(projectId, notebookId, options);
		if (meta.status === 'deleted' && !options.includeDeleted) {
			throw new NotFoundError(`Notebook ${notebookId} not found`);
		}
		return meta.security_labels ?? null;
	}

	async getNotebookContent(
		projectId: ProjectId,
		notebookId: NotebookId,
		knownSource?: Source,
	): Promise<string> {
		let source = knownSource;
		let generation: string | undefined;
		if (!source) {
			const detail = await this.getNotebook(projectId, notebookId);
			source = detail.source;
			generation = detail.meta.workspace_generation;
		} else if (source.type === 'local' && !source.publication) {
			generation = (await this.getNotebookMeta(projectId, notebookId)).workspace_generation;
		}
		const nb = paths.project(projectId).notebook(notebookId);
		const { codeKey } = resolveNotebookWorkspace(nb, source, generation);
		return this.readNotebookCode(notebookId, source, codeKey);
	}

	private async readNotebookCode(
		notebookId: NotebookId,
		source: Source,
		key: string | undefined,
	): Promise<string> {
		const object = key && (await this.bucket.get(key));
		if (!object) {
			if (source.type === 'git')
				throw new NotFoundError(`Synced notebook ${notebookId} has not been synced`);
			throw new NotFoundError(`Notebook code for ${notebookId} not found`);
		}
		return decodeUtf8PreservingBom(await object.bytes());
	}

	async listWorkspaceFiles(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<{ path: string; bytes: Uint8Array }[]> {
		return this.workspaceFilesFor(
			projectId,
			notebookId,
			await this.getNotebook(projectId, notebookId),
		);
	}
	private async workspaceFilesFor(
		projectId: ProjectId,
		notebookId: NotebookId,
		{ meta, source }: NotebookDetail,
	) {
		const nb = paths.project(projectId).notebook(notebookId);
		const { prefix, publishedFiles } = resolveNotebookWorkspace(
			nb,
			source,
			meta.workspace_generation,
		);
		if (!prefix) return [];

		const hidden = hiddenWorkspaceSnapshot(source, this.htmlSnapshots);
		const supporting = currentPublication(source)?.supporting;
		let total = 0;
		const reserve = (size: number) => {
			total += size;
			if (
				!Number.isSafeInteger(size) ||
				size < 0 ||
				size > WORKSPACE_BUFFER_LIMIT ||
				total > MAX_WORKSPACE_BYTES
			)
				throw new ResourceExhaustedError(
					'Workspace too large to buffer. Download individual files instead.',
				);
		};
		const files = [];
		for await (const page of workspacePages(this.bucket, prefix)) {
			for (const { key, size } of page.objects) {
				const path = key.slice(prefix.length);
				if (
					path === hidden ||
					isWorkspaceDirectoryMarkerPath(path) ||
					publishedFiles.has(path) ||
					underRoot(path, supporting?.roots)
				)
					continue;
				reserve(size);
				files.push({ key, size, path });
			}
		}
		const read = await mapWithConcurrency(
			files,
			BUCKET_SCAN_CONCURRENCY,
			async ({ key, size, path }) => {
				const obj = await readWorkspaceBytes(this.bucket, key, size, this.workspace.limits);
				if (obj) return { path, bytes: obj.bytes };
			},
		);
		const result = read.filter((f): f is { path: string; bytes: Uint8Array } => f !== undefined);
		for (const [path, key] of publishedFiles) {
			const object = await this.bucket.get(key);
			if (!object) throw new NotFoundError(`Committed notebook file ${path} not found`);
			reserve(object.size);
			result.push({ path, bytes: await object.bytes() });
		}
		if (source.type === 'local' && supporting) {
			for (const [path, bytes] of await readSupporting(
				this.bucket,
				nb.version(source.current_version_id),
				supporting,
				this.workspace.limits,
			)) {
				reserve(bytes.length);
				result.push({ path, bytes });
			}
		}
		return result;
	}

	private async readDeps(depsKey: string): Promise<string> {
		const existing = await this.bucket.get(depsKey);
		return existing ? decodeUtf8PreservingBom(await existing.bytes()) : '';
	}

	async createNotebook(
		projectId: ProjectId,
		input: CreateNotebookInput,
		actor: UserId,
		requestedId?: NotebookId,
	): Promise<NotebookMeta> {
		return this.createNotebookWithLabels(projectId, input, actor, { requestedId });
	}

	async copyNotebookCode(
		detail: NotebookDetail,
		destination: ProjectId,
		title: string,
		actor: UserId,
	): Promise<NotebookMeta> {
		const { meta, source } = detail;
		const code = await this.getNotebookContent(meta.project_id, meta.id, source);
		return this.createNotebookWithLabels(
			destination,
			{ title, description: '', code, entry_notebook: source.entry_notebook },
			actor,
			{ securityLabels: meta.security_labels },
		);
	}

	private async createNotebookWithLabels(
		projectId: ProjectId,
		input: CreateNotebookInput,
		actor: UserId,
		{
			securityLabels,
			staging,
			requestedId,
			versionedPaths,
		}: {
			securityLabels?: ResourceSecurityLabels;
			staging?: { notebookId: NotebookId; beforeWrite?: () => Promise<void> };
			requestedId?: NotebookId;
			versionedPaths?: string[];
		},
	): Promise<NotebookMeta> {
		const notebookId =
			requestedId === undefined
				? (staging?.notebookId ?? createNotebookId())
				: NotebookId.parse(requestedId);
		let versionId = createVersionId();
		let now = new Date().toISOString();
		const { entryNotebook, workspaceFiles, streams } = initialWorkspace(
			input,
			this.workspace.limits,
		);
		// Multipart completion cannot use create-if-absent. Each writer gets a private generation.
		let recoveryGeneration: string | undefined =
			requestedId && streams.length > 0 ? ulid() : undefined;
		const nb = paths.project(projectId).notebook(notebookId);
		const tree = versionedPaths
			? await prepareSupporting(
					versionedPaths,
					new Map(
						workspaceFiles
							.filter((file) => underRoot(file.path, versionedPaths))
							.map((file) => [file.path, file.bytes]),
					),
					this.workspace.limits,
				)
			: undefined;
		const initial: LocalPublicationVersion = {
			version_id: versionId,
			supporting: tree?.descriptor,
		};
		const source = {
			...localSource(versionId, input.entry_notebook),
			publication: { generation: crypto.randomUUID(), versions: [initial] },
		};
		if (requestedId) {
			await this.assertNotebookIdNotRetired(projectId, notebookId);
			const project = projectsById(await this.catalog.getCurrentSnapshot()).get(projectId);
			if (!project || project.status === 'deleted') throw new NotFoundError('Project not found');
			if (project.notebooks.some((entry) => entry.id === notebookId))
				throw new ConflictError('Notebook already exists');
			if (
				!input.entry_notebook &&
				!input.workspaceFiles &&
				!input.workspaceStreams &&
				input.deps === undefined &&
				fitsEditorPageLimit(input.code)
			)
				initial.starter_sha256 = await sha256Hex(input.code);
			const fileHashes = await mapWithConcurrency(input.workspaceFiles ?? [], 2, async (file) => [
				file.path,
				await sha256Hex(file.bytes),
			]);
			for (const file of streams) {
				for await (const part of fileParts(file.open(), file.size))
					file.digests.push(await sha256Hex(part));
			}
			const workspaceStreams = streams.map(({ path, size, digests }) => [path, size, digests]);
			const fingerprint = await sha256Hex(
				canonicalJson([
					projectId,
					notebookId,
					actor,
					{
						...input,
						workspaceFiles: fileHashes,
						...(streams.length > 0 ? { workspaceStreams } : {}),
					},
				]),
			);
			try {
				await this.bucket.put(
					nb.source,
					JSON.stringify({ ...source, creation: { fingerprint, created_at: now } }),
					{ onlyIfNotExists: true },
				);
			} catch (error) {
				if (!(error instanceof PreconditionFailedError)) throw error;
				const existing = await this.getNotebookSource(projectId, notebookId);
				if (existing.type !== 'local' || existing.creation?.fingerprint !== fingerprint)
					throw new ConflictError('Notebook already exists');
				versionId = existing.current_version_id;
				now = existing.creation.created_at;
				recoveryGeneration = ulid();
			}
		}

		const { meta, readme } = await buildNotebookMetadata({
			notebookId,
			projectId,
			actor,
			now,
			status: 'active',
			input,
			securityLabels,
		});

		const version = buildVersion({
			versionId,
			notebookId,
			now,
			author: actor,
			message: 'Initial version',
			parentId: null,
		});

		const ver = nb.version(versionId);
		const workspace = nb.workspaceAt(recoveryGeneration);
		const codeKey = workspace.workspaceFile(entryNotebook);
		const writeStreams = async () => {
			for (const file of streams) {
				await staging?.beforeWrite?.();
				await putStreamFile(
					this.bucket,
					workspace.workspaceFile(file.path),
					initialFileBytes(file, requestedId ? file.digests : undefined),
					file.size,
				);
			}
		};
		const files: [string, string | Uint8Array][] = [
			...workspaceFiles.map((file): [string, Uint8Array] => [
				(tree?.files.has(file.path) ? ver : workspace).workspaceFile(file.path),
				file.bytes,
			]),
			[nb.readme, readme],
			[codeKey, input.code],
			[workspace.workspaceFile('pyproject.toml'), input.deps ?? ''],
			[ver.code, input.code],
			[ver.deps, input.deps ?? ''],
			[ver.meta, JSON.stringify(version)],
		];
		if (tree) files.push([ver.workspaceManifest, tree.manifest]);
		const append = () =>
			this.catalog.appendNotebookEntry(
				'notebook.create',
				actor,
				projectId,
				buildNotebookEntry(meta, 'local', nb.base, actor),
				requestedId
					? {
							ifAbsent: 'conflict',
							beforeAppend: () => this.assertNotebookIdNotRetired(projectId, notebookId),
						}
					: undefined,
			);
		if (requestedId) {
			// A delayed retry must never write into a workspace another attempt has published.
			let prepared = recoveryGeneration ? await this.bucket.get(nb.meta) : null;
			if (!prepared) {
				try {
					await forEachConcurrentUntilFailure({
						items: files,
						concurrency: BUCKET_WRITE_CONCURRENCY,
						run: ([key, value]) => this.putInitialFile(key, value),
					});
					await writeStreams();
				} catch (error) {
					if (recoveryGeneration) await deleteByPrefix(this.bucket, workspace.workspacePrefix);
					throw error;
				}
				if (recoveryGeneration) meta.workspace_generation = recoveryGeneration;
				try {
					await this.bucket.put(nb.meta, canonicalJson(meta), { onlyIfNotExists: true });
				} catch (error) {
					if (!(error instanceof PreconditionFailedError)) throw error;
					if (recoveryGeneration) await deleteByPrefix(this.bucket, workspace.workspacePrefix);
					// The other writer may have stored metadata without publishing to the catalog.
					prepared = await this.bucket.get(nb.meta);
					if (!prepared) throw new ConflictError('Notebook already exists');
				}
			}
			if (prepared) {
				const stored = await readStored(NotebookMetaSchema, prepared, nb.meta);
				meta.workspace_generation = stored.workspace_generation;
				if (!stored.readme_sha256) delete meta.readme_sha256;
				if (canonicalJson(meta) !== canonicalJson(stored))
					throw new ConflictError('Notebook already exists');
			}
			await append();
		} else {
			files.push([nb.source, JSON.stringify(source)]);
			await saga(metricsObserver(this.metrics, 'saga.notebook_create'))
				.step(
					'write_files',
					compensableWrite(
						[
							...files.map(([key, value]) => async () => {
								await staging?.beforeWrite?.();
								return this.bucket.put(key, value);
							}),
							...(streams.length > 0 ? [writeStreams] : []),
						],
						async () => {
							if (await this.catalog.findNotebookEntry(projectId, notebookId)) return;
							await this.bucket.delete([
								nb.meta,
								...files.map(([key]) => key),
								...streams.map((file) => workspace.workspaceFile(file.path)),
							]);
						},
					),
				)
				.step('metadata', async () => {
					await staging?.beforeWrite?.();
					return this.bucket.put(nb.meta, JSON.stringify(meta));
				})
				.step('catalog', () => (staging ? Promise.resolve() : append()))
				.run();
		}

		return meta;
	}

	private async assertNotebookIdNotRetired(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<void> {
		const pool = await new AppPoolStore(this.bucket).read(projectId, notebookId);
		if (pool?.deleted_at !== undefined) throw new ConflictError('Notebook ID has been retired');
	}

	private async putInitialFile(key: string, value: string | Uint8Array): Promise<void> {
		try {
			await this.bucket.put(key, value, { onlyIfNotExists: true });
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
			const existing = await this.bucket.get(key);
			if (!existing || (await sha256Hex(await existing.bytes())) !== (await sha256Hex(value)))
				throw new ConflictError('Notebook contents differ from the original create');
		}
	}

	async stageImportNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: CreateNotebookInput,
		actor: UserId,
		beforeWrite?: () => Promise<void>,
	): Promise<NotebookMeta> {
		return this.createNotebookWithLabels(projectId, input, actor, {
			staging: { notebookId, beforeWrite },
		});
	}

	async publishImportNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
		beforeAppend?: () => Promise<void>,
	): Promise<NotebookMeta> {
		const [meta, source] = await Promise.all([
			this.getNotebookMeta(projectId, notebookId, { consistency: 'validated' }),
			this.getNotebookSource(projectId, notebookId, { consistency: 'validated' }),
		]);
		// A replay after the user deleted the notebook must not report it as imported.
		if (meta.status === 'deleted') throw new NotFoundError(`Notebook ${notebookId} not found`);
		if (source.type !== 'local') throw new ConflictError('Expected a staged local notebook');
		const version = paths
			.project(projectId)
			.notebook(notebookId)
			.version(source.current_version_id);
		const required = await Promise.all(
			[version.meta, version.code, version.deps].map((key) => this.bucket.head(key)),
		);
		if (required.some((object) => !object))
			throw new ConflictError('Staged notebook version is incomplete');
		await this.catalog.appendNotebookEntry(
			'notebook.import',
			actor,
			projectId,
			buildNotebookEntry(meta, 'local', paths.project(projectId).notebook(notebookId).base, actor),
			{ ifAbsent: true, beforeAppend },
		);
		return meta;
	}

	/**
	 * Duplicate a notebook into a fresh local notebook in the same project: copy
	 * its current code, deps, readme, description, tags, and runtime under a new
	 * notebook id with its own initial version. Synced (git-backed) notebooks are
	 * duplicated as a plain local copy of their current entry-notebook code — the
	 * copy is detached from the upstream repo, so it is editable like any local
	 * notebook. The new title defaults to `"<title> (copy)"`.
	 */
	async duplicateNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
		newTitle?: string,
	): Promise<NotebookMeta> {
		const detail = await this.getNotebook(projectId, notebookId);
		const { meta, readme, source } = detail;
		const nb = paths.project(projectId).notebook(notebookId);
		const { codeKey, localDepsKey } = resolveNotebookWorkspace(
			nb,
			source,
			meta.workspace_generation,
		);
		const [code, deps] = await Promise.all([
			this.readNotebookCode(notebookId, source, codeKey),
			this.readDeps(localDepsKey),
		]);

		const local = source.type === 'local' ? source : undefined;
		const supporting = currentPublication(source)?.supporting;
		let workspaceFiles: CreateNotebookInput['workspaceFiles'];
		if (local?.entry_notebook)
			workspaceFiles = await this.workspaceFilesFor(projectId, notebookId, detail);
		else if (local && supporting) {
			const files = await readSupporting(
				this.bucket,
				nb.version(local.current_version_id),
				supporting,
				this.workspace.limits,
			);
			workspaceFiles = Array.from(files, ([path, bytes]) => ({ path, bytes }));
		}

		return this.createNotebookWithLabels(
			projectId,
			{
				title: newTitle?.trim() || `${meta.title} (copy)`,
				description: meta.description,
				code,
				tags: meta.tags,
				readme: readme ?? undefined,
				deps,
				runtime: meta.runtime,
				base_image: meta.base_image,
				app_base_image: meta.app_base_image,
				compute_profile: meta.compute_profile,
				app_compute_profile: meta.app_compute_profile,
				entry_notebook: source.entry_notebook,
				workspaceFiles,
			},
			actor,
			{ securityLabels: meta.security_labels, versionedPaths: supporting?.roots },
		);
	}

	/**
	 * Set or clear the notebook's security-label override (`labels: undefined`
	 * clears). Same fail-closed ordering as the project flow: park the snapshot
	 * projection at INDETERMINATE, write the authoritative `notebook.json`,
	 * then write the final projection — a crash between writes leaves the
	 * projection indeterminate, never wrong, and routine projections self-heal
	 * it. The override is enforced IN ADDITION to the project labels, so it can
	 * only add restrictions.
	 */
	async setSecurityLabels(
		projectId: ProjectId,
		notebookId: NotebookId,
		labels: ResourceSecurityLabels | undefined,
		actor: UserId,
		expectedVersion?: string,
	): Promise<NotebookMeta> {
		const normalized = labels === undefined ? undefined : normalizeSecurityLabels(labels);
		const nb = paths.project(projectId).notebook(notebookId);
		// A stale precondition is checked BEFORE parking the projection so a
		// rejected request never leaves the entry indeterminate; the CAS callback
		// repeats the authoritative check.
		if (expectedVersion !== undefined) {
			const metaObj = await this.bucket.get(nb.meta);
			if (!metaObj) throw new NotFoundError(`Notebook ${notebookId} not found`);
			const current = await readStored(NotebookMetaSchema, metaObj, nb.meta);
			assertVersionMatch(current.updated_at, expectedVersion);
		}
		// Park the projection at indeterminate AND mark the mutation in flight:
		// the marker keeps concurrent routine projections from resurrecting the
		// pre-mutation labels before finalization clears it.
		await this.catalog.updateNotebookEntry(
			'notebook.security_labels.pending',
			actor,
			projectId,
			notebookId,
			() => ({ security_labels: undefined, security_labels_pending: true }),
		);

		let previous: ResourceSecurityLabels | null = null;
		let updated: NotebookMeta;
		try {
			updated = await mutateObject(
				this.bucket,
				nb.meta,
				(raw) => parseStored(NotebookMetaSchema, raw, nb.meta),
				(current) => {
					assertNotMoving(current, notebookId);
					assertVersionMatch(current.updated_at, expectedVersion);
					if (current.status === 'deleted') {
						throw new NotFoundError(`Notebook ${notebookId} not found`);
					}
					previous = current.security_labels ?? null;
					const { security_labels: _cleared, ...rest } = current;
					return {
						...rest,
						...(normalized !== undefined ? { security_labels: normalized } : {}),
						updated_at: nextIsoTimestamp(current.updated_at, new Date().toISOString()),
					};
				},
				{ notFound: () => new NotFoundError(`Notebook ${notebookId} not found`) },
			);
		} catch (err) {
			// Thrown by the callback BEFORE the conditional put, so the record is
			// untouched and the projection can be re-derived from it (see the
			// project flow for why a put failure must stay indeterminate instead).
			if (err instanceof PreconditionFailedError || err instanceof NotFoundError) {
				await this.unparkSecurityLabels(projectId, notebookId, actor);
			}
			throw err;
		}

		await this.catalog.updateNotebookEntry(
			'notebook.security_labels',
			actor,
			projectId,
			notebookId,
			(entry) =>
				loadNotebookCatalogPatch(this.bucket, projectId, notebookId, entry, {
					finalizeSecurityLabels: true,
				}),
			undefined,
			{
				project_id: projectId,
				notebook_id: notebookId,
				previous_labels: previous,
				next_labels: normalized ?? null,
			},
		);

		return updated;
	}

	/** Notebook twin of `ProjectService.unparkSecurityLabels`; same rationale. */
	private async unparkSecurityLabels(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
	): Promise<void> {
		try {
			await this.catalog.updateNotebookEntry(
				'notebook.security_labels.rollback',
				actor,
				projectId,
				notebookId,
				(entry) =>
					loadNotebookCatalogPatch(this.bucket, projectId, notebookId, entry, {
						finalizeSecurityLabels: true,
					}),
			);
		} catch (err) {
			logOperationalError(
				'security_labels_rollback_failed',
				{
					operation: 'notebook.security_labels.rollback',
					project_id: projectId,
					notebook_id: notebookId,
				},
				err,
			);
		}
	}

	async syncWorkspace(
		projectId: ProjectId,
		notebookId: NotebookId,
		delta: WorkspaceDelta,
		actor: UserId,
		expectedVersion: string,
	) {
		return this.workspace.sync(
			projectId,
			notebookId,
			delta,
			{
				assertMutable: () => this.assertSourceUpdateAllowed(projectId, notebookId),
			},
			(detail, deps, heartbeat, changes) =>
				this.updateNotebookFrom(
					detail,
					projectId,
					notebookId,
					{ code: delta.code, deps, message: 'Browser editor save' },
					actor,
					expectedVersion,
					heartbeat,
					changes,
				),
		);
	}

	async updateNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: UpdateNotebookInput,
		actor: UserId,
		expectedVersion?: string,
	): Promise<NotebookMeta> {
		const update = async (assertWritable?: () => Promise<void>) =>
			this.updateNotebookFrom(
				await this.getNotebook(projectId, notebookId),
				projectId,
				notebookId,
				input,
				actor,
				expectedVersion,
				assertWritable,
			);
		// Blob writes must share the read lease so content matches its update token.
		if (input.code === undefined && input.deps === undefined && input.readme === undefined)
			return update();
		return this.workspace.withMutation(projectId, notebookId, {}, (lease) =>
			update(lease.heartbeat),
		);
	}

	private async assertSourceUpdateAllowed(projectId: ProjectId, notebookId: NotebookId) {
		const editors = await this.sessions.listEditorsBlockingSourceUpdate(projectId, notebookId);
		if (editors.length > 0) {
			throw new ConflictError(
				`Stored code cannot be replaced while persistent edit sessions can save: ${editors.map((session) => session.session_id).join(', ')}. Edit in the live session, or stop it and wait for sandbox cleanup. Then reread the notebook and retry.`,
			);
		}
	}

	private async updateNotebookFrom(
		detail: NotebookDetail,
		projectId: ProjectId,
		notebookId: NotebookId,
		input: UpdateNotebookInput,
		actor: UserId,
		expectedVersion?: string,
		assertWritable?: () => Promise<void>,
		{
			restoreVersionId,
			beforeSourcePublish,
			workspaceSizes,
			changeFiles,
		}: {
			restoreVersionId?: VersionId;
			beforeSourcePublish?: (versionId: VersionId) => Promise<BrowserWriteStage>;
			workspaceSizes?: ReadonlyMap<string, number>;
			changeFiles?: (files: SupportingFiles) => void;
		} = {},
	): Promise<NotebookMeta> {
		const { meta: existing } = detail;
		let { source } = detail;
		const updatingSource = input.code !== undefined || input.deps !== undefined || !!changeFiles;
		const token =
			source.type === 'local' && updatingSource
				? await this.beginSessionCapture(projectId, notebookId)
				: undefined;
		if (token) {
			if (
				(changeFiles || workspaceSizes || restoreVersionId) &&
				source.current_version_id !== token.source.current_version_id
			)
				throw new ConflictError('Notebook changed while editing versioned files');
			source = token.source;
			const contentTime = currentPublication(source)?.content_updated_at;
			if (contentTime && expectedVersion && contentTime > expectedVersion)
				assertVersionMatch(contentTime, expectedVersion);
		}
		// Preserve stale If-Match precedence for remote-source content updates; the CAS
		// callback repeats the authoritative check against the latest metadata.
		assertVersionMatch(existing.updated_at, expectedVersion);
		if (source.type !== 'local' && updatingSource) {
			throw new ConflictError('Remote-backed notebook source is updated only by sync');
		}
		if (updatingSource) await this.assertSourceUpdateAllowed(projectId, notebookId);

		const nb = paths.project(projectId).notebook(notebookId);
		const { codeKey, localDepsKey, prefix } = resolveNotebookWorkspace(
			nb,
			source,
			existing.workspace_generation,
		);
		const readmeChanged = input.readme !== undefined && input.readme !== (detail.readme ?? '');
		const [currentCode, currentDeps] = await Promise.all([
			updatingSource ? this.readNotebookCode(notebookId, source, codeKey) : undefined,
			updatingSource ? this.readDeps(localDepsKey) : undefined,
		]);
		let tree: SupportingTree | undefined;
		let replacement: { code: string; deps: string } | undefined;
		if (source.type === 'local' && currentCode !== undefined && currentDeps !== undefined) {
			const code = input.code ?? currentCode;
			const deps = input.deps ?? currentDeps;
			const current = currentPublication(source);
			if (current?.supporting) {
				const restore = restoreVersionId
					? token?.versions.find((v) => v.version_id === restoreVersionId)
					: undefined;
				if (restoreVersionId && !restore)
					throw new NotFoundError(`Version ${restoreVersionId} is not published`);
				tree = await updateSupporting(this.bucket, nb, this.workspace.limits, {
					current,
					restore,
					roots: current.supporting.roots,
					changeFiles,
				});
			}
			let changed =
				!!restoreVersionId ||
				code !== currentCode ||
				deps !== currentDeps ||
				tree?.descriptor.sha256 !== current?.supporting?.sha256;
			if (!changed) {
				const version = nb.version(source.current_version_id);
				const [stored, versionMeta] = await Promise.all([
					this.readVersionContents(version.code, version.deps),
					this.bucket.head(version.meta),
				]);
				// Equal workspace files can survive a partially failed version publication.
				changed = !versionMeta || !stored.complete || stored.code !== code || stored.deps !== deps;
			}
			if (changed || workspaceSizes) {
				await this.workspace.assertSourceCapacity(
					prefix!,
					localEntryNotebook(source),
					byteLength(code),
					byteLength(deps),
					{
						previousBytes: byteLength(currentCode) + byteLength(currentDeps),
						tree,
						workspaceSizes,
					},
				);
			}
			if (changed) replacement = { code, deps };
		}
		const readmeHash =
			input.readme !== undefined && (readmeChanged || existing.readme_sha256)
				? await sha256Hex(input.readme)
				: undefined;
		await assertWritable?.();
		const updated = await mutateObject(
			this.bucket,
			nb.meta,
			(raw) => parseStored(NotebookMetaSchema, raw, nb.meta),
			(current) => {
				assertNotMoving(current, notebookId);
				assertVersionMatch(current.updated_at, expectedVersion);
				if (current.status === 'deleted') {
					throw new NotFoundError(`Notebook ${notebookId} not found`);
				}
				const next = {
					...current,
					readme_sha256: readmeHash ?? current.readme_sha256,
					title: input.title ?? current.title,
					description: input.description ?? current.description,
					tags: input.tags ?? current.tags,
					is_template: input.is_template ?? current.is_template,
					scheduling_metadata:
						input.scheduling_metadata === null
							? undefined
							: (input.scheduling_metadata ?? current.scheduling_metadata),
					// null clears back to the deployment default (the key is dropped from
					// the written JSON); undefined leaves the stored choice as-is.
					base_image:
						input.base_image === null ? undefined : (input.base_image ?? current.base_image),
					app_base_image:
						input.app_base_image === null
							? undefined
							: (input.app_base_image ?? current.app_base_image),
					compute_profile:
						input.compute_profile === null
							? undefined
							: (input.compute_profile ?? current.compute_profile),
					app_compute_profile:
						input.app_compute_profile === null
							? undefined
							: (input.app_compute_profile ?? current.app_compute_profile),
				};
				const metadataChanged = JSON.stringify(next) !== JSON.stringify(current);
				if (!metadataChanged && !replacement && !readmeChanged) return null;
				return {
					...next,
					updated_at: nextIsoTimestamp(current.updated_at, new Date().toISOString()),
				};
			},
			{ notFound: () => new NotFoundError(`Notebook ${notebookId} not found`) },
		);
		const now = updated.updated_at;

		if (input.readme !== undefined && readmeChanged) {
			await assertWritable?.();
			await this.bucket.put(nb.readme, input.readme);
		}

		if (replacement && source.type === 'local' && token) {
			const { code, deps } = replacement;
			const versionId = createVersionId();
			const version = buildVersion({
				versionId,
				notebookId,
				now,
				author: actor,
				message: input.message ?? 'Update',
				parentId: source.current_version_id,
			});

			const ver = nb.version(versionId);
			await assertWritable?.();
			await writeSupporting(this.bucket, ver, tree);
			await Promise.all([
				this.bucket.put(ver.code, code, { onlyIfNotExists: true }),
				this.bucket.put(ver.deps, deps, { onlyIfNotExists: true }),
				this.bucket.put(ver.meta, JSON.stringify(version), { onlyIfNotExists: true }),
			]);
			// Some hosts create an empty notebook and seed it in a separate PATCH.
			const publication: LocalPublicationVersion = {
				version_id: versionId,
				supporting: tree?.descriptor,
			};
			if (
				!restoreVersionId &&
				currentCode === '' &&
				!deps &&
				currentPublication(source)?.starter_sha256 &&
				fitsEditorPageLimit(code)
			)
				publication.starter_sha256 = await sha256Hex(code);
			if (tree) await assertWritable?.();
			const stage = await beforeSourcePublish?.(versionId);
			try {
				await publishLocalSource(this.bucket, token, versionId, [publication, ...token.versions]);
			} catch (error) {
				if (!stage) throw error;
				if (!(await this.browserMovePublished(token, versionId))) {
					await stage.rollback();
					throw error;
				}
			}
			await stage?.discard();

			// Prune old versions after the new one is written. This is best-effort
			// and non-fatal: the save has already committed the new version above,
			// so a prune failure must never fail the user's save. We always keep the
			// just-written version (the new current_version_id).
			await this.pruneVersions(projectId, notebookId, MAX_VERSIONS, versionId);
		}

		await this.reconcileSavedNotebook(projectId, notebookId, actor);

		return updated;
	}

	private async browserMovePublished(token: LocalPublicationToken, versionId: VersionId) {
		// Even a CAS conflict can be an adapter retry after a lost acknowledgement.
		let lastError: unknown;
		for (let remaining = 3; remaining >= 0; remaining--) {
			try {
				const { source, etag } = await readPublicationSource(
					this.bucket,
					token.projectId,
					token.notebookId,
				);
				if (
					source.type === 'local' &&
					source.publication?.versions.some((v) => v.version_id === versionId)
				)
					return true;
				if (etag !== token.etag) return false;
				if (!remaining) break;
				// Fence a delayed write before undoing its destination.
				await publishLocalSource(
					this.bucket,
					token,
					token.source.current_version_id,
					token.versions,
				);
				return false;
			} catch (error) {
				lastError = error;
			}
		}
		logOperationalError(
			'notebook.browser_publication_uncertain',
			{
				project_id: token.projectId,
				notebook_id: token.notebookId,
				version_id: versionId,
			},
			lastError,
		);
		throw new ConflictError(`Could not confirm workspace publication. Recovery ID: ${versionId}`);
	}

	async restoreVersion(
		projectId: ProjectId,
		notebookId: NotebookId,
		versionId: VersionId,
		actor: UserId,
	): Promise<NotebookMeta> {
		const detail = await this.getNotebook(projectId, notebookId);
		if (detail.source.type !== 'local') {
			throw new ConflictError('Cannot restore a version of a non-local notebook');
		}

		if (
			detail.source.publication &&
			!detail.source.publication.versions.some((item) => item.version_id === versionId)
		)
			throw new NotFoundError(`Version ${versionId} is not published`);
		const ver = paths.project(projectId).notebook(notebookId).version(versionId);
		const [metaObj, codeObj, depsObj] = await Promise.all([
			this.bucket.get(ver.meta),
			this.bucket.get(ver.code),
			this.bucket.get(ver.deps),
		]);
		if (!metaObj || !codeObj || !depsObj) {
			throw new NotFoundError(`Version ${versionId} is incomplete`);
		}

		const code = decodeUtf8PreservingBom(await codeObj.bytes());
		const deps = decodeUtf8PreservingBom(await depsObj.bytes());
		return this.workspace.withMutation(projectId, notebookId, {}, (lease) =>
			this.updateNotebookFrom(
				detail,
				projectId,
				notebookId,
				{ code, deps, message: `Restore version ${versionId}` },
				actor,
				detail.meta.updated_at,
				lease.heartbeat,
				{ restoreVersionId: versionId },
			),
		);
	}

	/** Returns null for remote sources. Acquire before ownership checks and runtime reads. */
	async prepareSessionCapture(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<LocalPublicationToken | null> {
		const [meta, { source, etag }] = await Promise.all([
			this.getNotebookMeta(projectId, notebookId),
			readPublicationSource(this.bucket, projectId, notebookId),
		]);
		if (source.type !== 'local') return null;
		const token = await prepareLocalPublication(this.bucket, projectId, notebookId, {
			source,
			etag,
		});
		return { ...token, workspaceGeneration: meta.workspace_generation };
	}

	// Acquire before reading runtime bytes or validating editor ownership.
	async beginSessionCapture(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<LocalPublicationToken> {
		return readLocalPublication(this.bucket, projectId, notebookId);
	}

	async fenceSessionPublications(projectId: ProjectId, notebookId: NotebookId): Promise<Source> {
		const token = await this.beginSessionCapture(projectId, notebookId);
		return publishLocalSource(this.bucket, token, token.source.current_version_id, token.versions);
	}

	async commitSession(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: CommitSessionInput,
		actor: UserId,
		capture?: LocalPublicationToken,
		authority?: CapturePublicationAuthority,
		telemetry = new CaptureTelemetry(this.metrics),
	): Promise<CommitSessionResult | null> {
		const { meta, source: configured } = await telemetry.time('publication_validation', () =>
			this.getNotebook(projectId, notebookId),
		);
		if (meta.preview) throw new ConflictError('Preview sessions cannot persist changes');
		if (meta.status === 'deleted' || configured.type !== 'local' || input.code === undefined)
			return null;
		const code = input.code;
		const token = capture ?? (await this.beginSessionCapture(projectId, notebookId));
		if (token.projectId !== projectId || token.notebookId !== notebookId)
			throw new ConflictError('Capture belongs to another notebook');
		const source = token.source;
		const nb = paths.project(projectId).notebook(notebookId);
		const current = nb.version(source.current_version_id);
		const stored = await telemetry.time('version_read', () =>
			this.readVersionContents(current.code, current.deps),
		);
		const deps = input.deps ?? stored.deps;
		const currentCapture = currentPublication(source);
		const previousRoots = currentCapture?.supporting?.roots;
		const roots = input.supportingRoots
			? validateRoots(input.supportingRoots, localEntryNotebook(source))
			: previousRoots;
		if (previousRoots?.some((root) => !underRoot(root, roots)))
			throw new BadRequestError('Existing versioned folders must be retained');
		if (roots && !input.supportingFiles)
			throw new ConflictError('Versioned files were not captured');
		const tree =
			roots && input.supportingFiles
				? await prepareSupporting(roots, input.supportingFiles, this.workspace.limits)
				: undefined;
		// An identical capture proves no cached path disappeared, even if the stored manifest needs repair.
		const cacheRoots = input.supportingCacheRoots;
		if (cacheRoots?.length && tree?.descriptor.sha256 !== currentCapture?.supporting?.sha256) {
			const previous = await readSupportingManifest(
				this.bucket,
				current,
				currentCapture?.supporting,
			);
			if (previous.some((file) => underRoot(file.path, cacheRoots)))
				throw new ConflictError('CACHEDIR.TAG would hide versioned files');
		}
		const existingObjects = await telemetry.time('version_heads', () =>
			Promise.all([current.code, current.deps, current.meta].map((key) => this.bucket.head(key))),
		);
		const changed =
			!stored.complete ||
			existingObjects.some((object) => !object) ||
			input.code !== stored.code ||
			deps !== stored.deps ||
			roots?.some((root) => !previousRoots?.includes(root)) ||
			tree?.descriptor.sha256 !== currentCapture?.supporting?.sha256 ||
			(tree !== undefined && !(await storedSupportingMatches(this.bucket, current, tree)));
		const versionId = changed ? createVersionId() : source.current_version_id;
		const ver = nb.version(versionId);
		const previous = changed ? undefined : currentCapture;
		const overlaySizes =
			tree &&
			(await this.workspace.assertSourceCapacity(
				nb.workspaceAt(token.workspaceGeneration).workspacePrefix,
				localEntryNotebook(source),
				byteLength(code),
				byteLength(deps),
				{
					tree,
					sessionBytes:
						input.session === undefined
							? previous?.session_snapshot?.size_bytes
							: byteLength(input.session),
				},
			));

		const now = new Date().toISOString();
		const captureId = crypto.randomUUID();
		const publication: LocalPublicationVersion = {
			...previous,
			version_id: versionId,
			...(tree ? { supporting: tree.descriptor } : {}),
		};
		delete publication.starter_sha256;
		if (changed) publication.content_updated_at = nextIsoTimestamp(meta.updated_at, now);
		const html = this.htmlSnapshots ? input.html : undefined;
		let capturedHtml = html !== undefined;
		for (const [field, content] of [
			['html', html],
			['session', input.session],
			['page', await this.verifiedEditorPage(input.page, code)],
		] as const) {
			if (content === undefined) continue;
			try {
				const descriptorField = `${field}_snapshot` as const;
				const hash = await sha256Hex(content);
				const size = byteLength(content);
				const old = previous?.[descriptorField];
				if (old) {
					const key =
						field === 'page'
							? ver.capture(old.capture_id ?? '').page
							: publicationArtifactKey(projectId, notebookId, versionId, field, old);
					const head = await this.bucket.head(key);
					const same =
						head?.size === size &&
						(old.sha256 === hash || (!old.sha256 && (await this.artifactMatches(key, hash))));
					if (same) {
						this.metrics.increment('notebook.artifact_uploads_skipped');
						// The capture time tells a later session whether the page predates it.
						if (field === 'page')
							publication.page_snapshot = {
								...old,
								captured_at: nextIsoTimestamp(old.captured_at, now),
							};
						continue;
					}
				}
				await telemetry.time('artifact_upload', () =>
					this.bucket.put(ver.capture(captureId)[field], content, {
						onlyIfNotExists: true,
						httpMetadata: { contentType: field === 'html' ? 'text/html' : 'application/json' },
					}),
				);
				telemetry.histogram('uploaded_bytes', size, { artifact: field });
				publication[descriptorField] = {
					captured_at: old ? nextIsoTimestamp(old.captured_at, now) : now,
					size_bytes: size,
					capture_id: captureId,
					sha256: hash,
				};
			} catch (error) {
				if (field === 'session') throw error;
				if (field === 'html') capturedHtml = false;
				logOperationalError(
					`notebook.${field}_capture_failed`,
					{ operation: `notebook.capture_${field}`, notebook_id: notebookId },
					error,
				);
			}
		}
		if (changed) {
			await writeSupporting(this.bucket, ver, tree);
			await telemetry.time('version_upload', () =>
				Promise.all([
					this.bucket.put(ver.code, code, { onlyIfNotExists: true }),
					this.bucket.put(ver.deps, deps, { onlyIfNotExists: true }),
					this.bucket.put(
						ver.meta,
						JSON.stringify(
							buildVersion({
								versionId,
								notebookId,
								now,
								author: actor,
								message: 'Session edits',
								parentId: source.current_version_id,
							}),
						),
						{ onlyIfNotExists: true },
					),
				]),
			);
			telemetry.bytes('uploaded_bytes', code, 'code');
			telemetry.bytes('uploaded_bytes', deps, 'deps');
		}
		const versions =
			!changed && JSON.stringify(publication) === JSON.stringify(previous)
				? token.versions
				: [publication, ...token.versions.filter((version) => version.version_id !== versionId)];
		// Even equal bytes must fence older, already-dispatched publications.
		await telemetry.time('source_publish', async () => {
			if (authority)
				await this.sessions.commitCapturePublication(token, versionId, versions, authority, now);
			else await publishLocalSource(this.bucket, token, versionId, versions);
			telemetry.milestone('source_visible');
			if (authority) telemetry.milestone('durable');
		});
		if (changed)
			await telemetry
				.time('metadata_update', () =>
					mutateObject(
						this.bucket,
						nb.meta,
						(raw) => parseStored(NotebookMetaSchema, raw, nb.meta),
						(current) => {
							assertNotMoving(current, notebookId);
							return { ...current, updated_at: nextIsoTimestamp(current.updated_at, now) };
						},
					),
				)
				.catch((error: unknown) =>
					logOperationalError(
						'notebook.capture_metadata_failed',
						{ operation: 'notebook.capture_metadata', notebook_id: notebookId },
						error,
					),
				);
		await telemetry.time('reconcile', () =>
			this.reconcileSavedNotebook(projectId, notebookId, actor, !changed),
		);
		if (changed)
			await telemetry.time('prune', () =>
				this.pruneVersions(projectId, notebookId, MAX_VERSIONS, versionId),
			);
		return {
			versionId,
			newVersion: changed,
			...(overlaySizes ? { overlaySizes } : {}),
			...(authority ? { captureAcknowledgedAt: now } : {}),
			capturedHtml,
			capturedSession: input.session !== undefined,
		};
	}

	/** A page describes one source revision; one captured across an edit must not be published. */
	private async verifiedEditorPage(
		page: string | undefined,
		code: string,
	): Promise<string | undefined> {
		if (page === undefined || !fitsEditorPageLimit(page)) return;
		try {
			const { source_sha256 } = EditorPageSchema.parse(JSON.parse(page));
			if (source_sha256 === (await sha256Hex(code))) return page;
		} catch {
			// An unreadable page is treated like no page.
		}
	}

	/**
	 * The current version's editor page and saved session, for a session that is still
	 * starting. A host may supply a trusted template for a matching starter. Reads no compute.
	 */
	async getEditorPage(
		projectId: ProjectId,
		notebookId: NotebookId,
		hostEditorPage?: EditorPage,
	): Promise<{ page: EditorPage; session: unknown } | null> {
		// This read is on the path to the first paint, so it skips the README and revalidates
		// cached records instead of downloading them.
		const [meta, source] = await Promise.all([
			this.getNotebookMeta(projectId, notebookId, { consistency: 'validated' }),
			this.getNotebookSource(projectId, notebookId, { consistency: 'validated' }),
		]);
		if (source.type !== 'local' || meta.preview || meta.status === 'deleted') return null;
		const versionId = source.current_version_id;
		const published = currentPublication(source);
		const starter = matchingStarterPage(published, hostEditorPage);
		if (starter) return { page: starter, session: undefined };
		const descriptor = published?.page_snapshot;
		if (!descriptor?.capture_id || descriptor.size_bytes > MAX_EDITOR_PAGE_BYTES) return null;
		const version = paths.project(projectId).notebook(notebookId).version(versionId);
		const sessionDescriptor = published?.session_snapshot;
		const [pageObject, sessionObject] = await Promise.all([
			this.bucket.get(version.capture(descriptor.capture_id).page),
			sessionDescriptor && sessionDescriptor.size_bytes <= MAX_EDITOR_PAGE_SESSION_BYTES
				? this.bucket.get(
						publicationArtifactKey(projectId, notebookId, versionId, 'session', sessionDescriptor),
					)
				: undefined,
		]);
		if (!pageObject || pageObject.size > MAX_EDITOR_PAGE_BYTES) return null;
		let page: EditorPage;
		try {
			page = EditorPageSchema.parse(await pageObject.json());
		} catch {
			return null;
		}
		let session: unknown;
		try {
			// A descriptor can understate a replaced object; the stored size is the bound.
			if (sessionObject && sessionObject.size <= MAX_EDITOR_PAGE_SESSION_BYTES)
				session = EditorPageSessionSchema.parse(await sessionObject.json());
		} catch {
			// A page without outputs still shows the code.
		}
		return { page, session };
	}

	private async artifactMatches(key: string, hash: string): Promise<boolean> {
		const body = await this.bucket.get(key);
		return !!body && (await sha256Hex(decodeUtf8PreservingBom(await body.bytes()))) === hash;
	}

	private async reconcileSavedNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
		unchanged = false,
	): Promise<void> {
		const reconcile = () =>
			this.catalog.updateNotebookEntry('notebook.update', actor, projectId, notebookId, (entry) =>
				loadNotebookCatalogPatch(this.bucket, projectId, notebookId, entry),
			);
		try {
			if (unchanged) {
				const entry = await this.catalog.findNotebookEntry(projectId, notebookId);
				if (!entry) return;
				// Metadata can advance while the catalog lookup is in flight.
				const patch = await loadNotebookCatalogPatch(this.bucket, projectId, notebookId, entry);
				if (!patch || entry.updated_at === patch.updated_at) return;
			}
			await reconcile();
		} catch (error) {
			// Preserve save success. Each retry reads current metadata to avoid stale updates.
			const context = { project_id: projectId, notebook_id: notebookId };
			logOperationalError('notebook.catalog_projection_failed', context, error);
			await deferOrAwait(
				this.backgroundWork,
				'notebook.catalog_reconcile',
				reconcile,
				this.metrics,
				context,
			);
		}
	}

	async deleteNotebook(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
		expectedVersion?: string,
	): Promise<void> {
		await this.deleteNotebookWithMutation(projectId, notebookId, actor, expectedVersion);
	}

	async deleteNotebookWithMutation(
		projectId: ProjectId,
		notebookId: NotebookId,
		actor: UserId,
		expectedVersion?: string,
	): Promise<NotebookDeleteMutationResult | null> {
		const nb = paths.project(projectId).notebook(notebookId);
		const { value: updated, written } = await mutateObjectWithOutcome(
			this.bucket,
			nb.meta,
			(raw) => parseStored(NotebookMetaSchema, raw, nb.meta),
			(current) => {
				assertNotMoving(current, notebookId);
				assertVersionMatch(current.updated_at, expectedVersion);
				if (current.status === 'deleted') return null;
				return {
					...current,
					status: 'deleted' as const,
					updated_at: new Date().toISOString(),
				};
			},
			{ notFound: () => new NotFoundError(`Notebook ${notebookId} not found`) },
		);
		const snapshot = await this.catalog.updateNotebookEntry(
			'notebook.delete',
			actor,
			projectId,
			notebookId,
			async (entry) =>
				(await loadNotebookCatalogPatch(this.bucket, projectId, notebookId, entry)) ??
				notebookCatalogPatch(updated, entry),
			(p) => ({
				notebook_count: p.notebooks.filter(
					(entry) => entry.id !== notebookId && entry.status !== 'deleted',
				).length,
			}),
		);

		await new WorkingBranchStore(this.bucket).retire(projectId, notebookId);
		await new AppPoolStore(this.bucket, this.metrics).retireForDeletion(projectId, notebookId);
		await this.thumbnails.retire(projectId, notebookId);

		// Deleted notebook IDs never recur, so their claims cannot self-heal on admission.
		await this.bucket.delete(paths.appClaim(projectId, notebookId)).catch(() => {});
		await this.bucket.delete(paths.editorClaim(projectId, notebookId)).catch(() => {});
		await this.deepLinks.releaseNotebook(projectId, notebookId).catch((error: unknown) => {
			logOperationalError('deep_links.cleanup_failed', { operation: 'releaseNotebook' }, error);
		});
		return written ? { notebook: updated, mutationId: snapshot.snapshot_id } : null;
	}

	async listVersions(projectId: ProjectId, notebookId: NotebookId): Promise<Version[]> {
		const nb = paths.project(projectId).notebook(notebookId);
		const source = await this.getNotebookSource(projectId, notebookId);
		const versionPrefixes =
			source.type === 'local' && source.publication
				? source.publication.versions.map((version) => `${nb.base}/versions/${version.version_id}/`)
				: await listAllPrefixes(this.bucket, `${nb.base}/versions/`);

		const fetched = await mapWithConcurrency(
			versionPrefixes,
			BUCKET_SCAN_CONCURRENCY,
			async (pfx) => {
				const key = `${pfx}version.json`;
				const obj = await this.bucket.get(key);
				if (!obj) return; // listed-then-deleted race; skip rather than fail.
				try {
					const version = await readStored(VersionSchema, obj, key);
					return source.type === 'local' ? publishedVersion(source, version) : version;
				} catch (err) {
					logOperationalError(
						'stored_object_skipped',
						{ operation: 'notebook.version_list', object: key },
						err,
					);
					return;
				}
			},
		);
		return fetched.filter((v): v is Version => v !== undefined);
	}

	/**
	 * A malformed id is a client mistake, not a server fault: map the bare parse
	 * Error to a domain 404 so the API renders a 4xx instead of a raw 500.
	 */
	private parseVersionId(versionId: string): VersionId {
		try {
			return VersionId.parse(versionId);
		} catch {
			throw new NotFoundError(`Version ${versionId} not found`);
		}
	}

	async getVersion(
		projectId: ProjectId,
		notebookId: NotebookId,
		versionId: string,
	): Promise<{ version: Version; code: string }> {
		const vid = this.parseVersionId(versionId);
		const { source } = await this.getNotebook(projectId, notebookId);
		const ver = paths.project(projectId).notebook(notebookId).version(vid);
		const metaObj = await this.bucket.get(ver.meta);
		if (!metaObj) throw new NotFoundError(`Version ${versionId} not found`);
		const stored = await readStored(VersionSchema, metaObj, ver.meta);
		const entryNotebook = stored.git_source?.entry_notebook ?? remoteWorkspaceEntry(source);
		const codeObj = await this.bucket.get(
			entryNotebook ? ver.workspaceFile(entryNotebook) : ver.code,
		);
		if (!codeObj) throw new NotFoundError(`Version ${versionId} not found`);
		if (
			source.type === 'local' &&
			source.publication &&
			!source.publication.versions.some((version) => version.version_id === vid)
		)
			throw new NotFoundError(`Version ${versionId} was not published`);
		const version = source.type === 'local' ? publishedVersion(source, stored) : stored;
		const code = decodeUtf8PreservingBom(await codeObj.bytes());
		return { version, code };
	}

	/**
	 * One version's HTML snapshot. NotFoundError when the version itself is
	 * unknown; null when the version exists but captured no snapshot (or the
	 * object was pruned).
	 */
	async getVersionHtmlSnapshot(
		projectId: ProjectId,
		notebookId: NotebookId,
		versionId: string,
	): Promise<{ versionId: string; capturedAt: string; html: string } | null> {
		if (!this.htmlSnapshots) throw new HtmlSnapshotsDisabledError();
		const vid = this.parseVersionId(versionId);
		const source = await this.getNotebookSource(projectId, notebookId);
		const ver = paths.project(projectId).notebook(notebookId).version(vid);
		let descriptor: PublicationArtifact | undefined;
		if (source.type === 'local' && source.publication) {
			const published = source.publication.versions.find((version) => version.version_id === vid);
			if (!published) throw new NotFoundError(`Version ${versionId} not found`);
			descriptor = published.html_snapshot;
		} else {
			const object = await this.bucket.get(ver.meta);
			if (!object) throw new NotFoundError(`Version ${versionId} not found`);
			descriptor = (await readStored(VersionSchema, object, ver.meta)).html_snapshot;
		}
		if (!descriptor) return null;
		const object = await this.bucket.get(
			publicationArtifactKey(projectId, notebookId, vid, 'html', descriptor),
		);
		if (!object) return null;
		return { versionId: vid, capturedAt: descriptor.captured_at, html: await object.text() };
	}

	/**
	 * The newest version's HTML snapshot, for the viewer static mode. Snapshots
	 * are captured best-effort at teardown, so the current version may lack one
	 * while an older version has it — walk newest-first (version ULIDs sort
	 * chronologically) to the newest version carrying an `html_snapshot`
	 * descriptor. Null when no version has one (or the object was pruned between
	 * list and read).
	 */
	async getLatestHtmlSnapshot(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<{ versionId: string; capturedAt: string; html: string } | null> {
		if (!this.htmlSnapshots) throw new HtmlSnapshotsDisabledError();
		const versions = (await this.listVersions(projectId, notebookId))
			.filter((version) => version.html_snapshot)
			.sort((a, b) => b.version_id.localeCompare(a.version_id));
		for (const version of versions) {
			const snapshot = await this.getVersionHtmlSnapshot(projectId, notebookId, version.version_id);
			if (snapshot) return snapshot;
		}
		return null;
	}

	/**
	 * Prune immutable version folders beyond the newest `max`, reclaiming storage
	 * after a code save. Versions are keyed by ULID, which sorts chronologically
	 * (newest last), so we keep the lexicographically-largest `max` prefixes. The
	 * current version and versions used by live sessions are retained even if
	 * they fall outside the window.
	 *
	 * Best-effort: failures are swallowed (logged) so a prune error never fails
	 * the caller's save, which has already committed.
	 */
	private async pruneVersions(
		projectId: ProjectId,
		notebookId: NotebookId,
		max: number,
		keep?: VersionId,
	): Promise<void> {
		await deferOrAwait(
			this.backgroundWork,
			'notebook.version_prune',
			async () => {
				const nb = paths.project(projectId).notebook(notebookId);
				const versionsRoot = `${nb.base}/versions/`;

				// `listAllPrefixes` returns sorted `.../versions/{vid}/` prefixes, so the
				// newest (largest ULID) come last.
				const versionPrefixes = await listAllPrefixes(this.bucket, versionsRoot);
				let source = await this.getNotebookSource(projectId, notebookId);
				let token =
					source.type === 'local' && source.publication
						? await this.beginSessionCapture(projectId, notebookId)
						: undefined;
				const committedPrefixes = token
					? token.versions.map((item) => `${versionsRoot}${item.version_id}/`).sort()
					: versionPrefixes;
				const prunable = committedPrefixes.slice(0, Math.max(0, committedPrefixes.length - max));
				if (prunable.length > 0) {
					const cutoff = VersionId.parse(prunable.at(-1)!.slice(versionsRoot.length, -1));
					await this.sessions.advanceVersionPruneCutoff(projectId, notebookId, cutoff);
					if (source.type === 'git') {
						// Fence staged syncs in the same CAS head they must advance to publish.
						source = await mutateObject(
							this.bucket,
							nb.source,
							(raw) => parseStored(SourceSchema, raw, nb.source),
							(current) =>
								current.type === 'git' && (!current.prune_cutoff || current.prune_cutoff < cutoff)
									? { ...current, prune_cutoff: cutoff }
									: null,
						);
					}
				}
				const protectedVersionIds = new Set<VersionId>();
				if (prunable.length > 0) {
					for (const id of await this.sessions.listProtectedVersionIds(projectId, notebookId))
						protectedVersionIds.add(id);
					const branchObject = await this.bucket.get(
						workingBranchPaths(projectId, notebookId).head,
					);
					if (branchObject) {
						const branch = await readStored(
							WorkingBranchRecordSchema,
							branchObject,
							workingBranchPaths(projectId, notebookId).head,
						);
						if (branch.active_save) {
							const key = workingBranchPaths(projectId, notebookId).save(branch.active_save);
							const receipt = await this.bucket.get(key);
							if (receipt)
								protectedVersionIds.add(
									(await readStored(WorkingBranchSaveSchema, receipt, key)).base_version_id,
								);
						}
					}
				}
				if (source.current_version_id) protectedVersionIds.add(source.current_version_id);
				if (keep) protectedVersionIds.add(keep);
				const protectedPrefixes = new Set(
					[...protectedVersionIds].map((versionId) => `${versionsRoot}${versionId}/`),
				);

				const targets = prunable.filter((prefix) => !protectedPrefixes.has(prefix));
				if (source.type === 'local' && !token) {
					const removed = new Set(targets);
					token = await readLocalPublication(
						this.bucket,
						projectId,
						notebookId,
						new Set(
							versionPrefixes
								.filter((prefix) => !removed.has(prefix))
								.map((prefix) => prefix.slice(versionsRoot.length, -1)),
						),
					);
				}
				if (token) {
					// List before the CAS barrier: candidates staged using any older token
					// cannot publish after this barrier, including a paused upload.
					const candidates = await listAllKeys(this.bucket, versionsRoot);
					const removed = new Set(targets.map((prefix) => prefix.slice(versionsRoot.length, -1)));
					const retained = token.versions.filter((item) => !removed.has(item.version_id));
					const references = new Set<string>();
					const trees: string[] = [];
					for (const item of retained) {
						const version = nb.version(item.version_id);
						if (item.supporting) {
							references.add(version.workspaceManifest);
							trees.push(version.workspacePrefix);
						}
						for (const key of [version.code, version.deps, version.meta]) references.add(key);
						for (const key of publicationArtifactKeys(projectId, notebookId, item))
							references.add(key);
					}
					const garbage = candidates.filter(
						(key) => !references.has(key) && !trees.some((prefix) => key.startsWith(prefix)),
					);
					if (garbage.length === 0 && removed.size === 0) return;
					await publishLocalSource(this.bucket, token, token.source.current_version_id, retained);
					if (garbage.length > 0) await this.bucket.delete(garbage);
				} else {
					const keyLists = await mapWithConcurrency(targets, BUCKET_SCAN_CONCURRENCY, (prefix) =>
						listAllKeys(this.bucket, prefix),
					);
					if (keyLists.flat().length > 0) await this.bucket.delete(keyLists.flat());
				}
			},
			this.metrics,
			{ project_id: projectId, notebook_id: notebookId },
		);
	}

	/**
	 * Read the notebook's current filesystem-snapshot pointer, or null when none
	 * exists or it cannot be parsed. The pointer lives in a dedicated
	 * `fs_snapshot.json` sidecar so the teardown-path rewrites of source.json /
	 * meta.json never clobber it.
	 */
	async getFsSnapshot(projectId: ProjectId, notebookId: NotebookId): Promise<FsSnapshot | null> {
		return readFsSnapshot(this.bucket, paths.project(projectId).notebook(notebookId).fsSnapshot);
	}

	/**
	 * Overwrite the notebook's filesystem-snapshot pointer (latest-wins) and return
	 * the PREVIOUS one so the caller can delete the now-orphaned snapshot from the
	 * provider. Pass `null` to clear the pointer. A plain put (last-writer-wins, no
	 * CAS), which is acceptable under the latest-wins contract.
	 */
	async setFsSnapshot(
		projectId: ProjectId,
		notebookId: NotebookId,
		snapshot: FsSnapshot | null,
	): Promise<{ previous: FsSnapshot | null }> {
		if ((await this.readNotebookMeta(projectId, notebookId)).preview)
			throw new ConflictError('Preview sessions cannot persist changes');
		const previous = await this.getFsSnapshot(projectId, notebookId);
		const nb = paths.project(projectId).notebook(notebookId);
		if (snapshot) {
			await this.bucket.put(nb.fsSnapshot, JSON.stringify(snapshot));
		} else {
			await this.bucket.delete(nb.fsSnapshot);
		}
		return { previous };
	}

	/**
	 * Hard-delete a notebook's entire object subtree
	 * (`projects/{pid}/notebooks/{nid}/`), reclaiming all of its files, versions,
	 * README, and deps. This is the destructive operation the deferred GC pass
	 * needs for soft-deleted notebooks past their grace period.
	 *
	 * Refuses unless the notebook is soft-deleted (`status === 'deleted'`) so a
	 * live notebook can never be hard-deleted by mistake.
	 */
	async hardDeleteNotebook(projectId: ProjectId, notebookId: NotebookId): Promise<void> {
		const nb = paths.project(projectId).notebook(notebookId);
		const obj = await this.bucket.get(nb.meta);
		const meta = obj ? await readStored(NotebookMetaSchema, obj, nb.meta) : null;
		if (meta && meta.status !== 'deleted') {
			throw new Error(
				`Refusing to hard-delete notebook ${notebookId}: status is "${meta.status}", expected "deleted"`,
			);
		}
		await new WorkingBranchStore(this.bucket).retire(projectId, notebookId);
		await new AppPoolStore(this.bucket, this.metrics).retireForDeletion(projectId, notebookId);

		await this.deepLinks.releaseNotebook(projectId, notebookId);
		const matchingMarkers = await scanBucketRecords(
			this.bucket,
			paths.jobRunMarkersForProject(projectId),
			async ({ key }) => {
				const obj = await this.bucket.get(key);
				if (!obj) return null;
				try {
					const marker = await readStored(JobRunMarkerSchema, obj, key);
					return marker.notebook_id === notebookId ? key : null;
				} catch (err) {
					logOperationalError(
						'stored_object_skipped',
						{ operation: 'notebook.hard-delete.job-marker', object: key },
						err,
					);
					return null;
				}
			},
		);
		if (matchingMarkers.length > 0) await this.bucket.delete(matchingMarkers);
		await this.bucket.delete(paths.appClaim(projectId, notebookId));
		await this.bucket.delete(paths.editorClaim(projectId, notebookId));
		await this.bucket.delete(paths.versionPruneCutoff(projectId, notebookId));
		await removeCompletedNotebookMove(this.bucket, projectId, notebookId);
		await deleteByPrefix(this.bucket, paths.jobOperationClaimsForNotebook(projectId, notebookId));
		await deleteByPrefix(this.bucket, paths.jobDeletionClaimsForNotebook(projectId, notebookId));

		const prefix = `${nb.base}/`;
		await new ResumableUploads(this.bucket, `${prefix}uploads/`).cancelAll();
		// Keep the tombstone and snapshot locator available for a retention retry.
		await deleteByPrefix(this.bucket, prefix, [nb.meta, nb.fsSnapshot]);
	}

	private async sweepNotebookArtifacts(projects: Snapshot['projects']): Promise<boolean> {
		let repaired = false;
		const cursor = await readRetentionCursor(this.bucket, NOTEBOOK_GC_CURSOR_KEY);
		const now = Date.now();
		if (cursor.next_at !== undefined && cursor.next_at > now) return false;
		const total = projects.reduce((count, project) => count + project.notebooks.length, 0);
		if (total === 0) return false;
		const batchSize = Math.ceil(total / GC_CYCLES_PER_DAY);
		let preceding = 0;
		function* notebooks() {
			for (const project of projects) {
				for (const notebook of project.notebooks) {
					const key = `${project.id}/${notebook.id}`;
					if (key <= cursor.after) preceding++;
					yield { projectId: project.id, notebookId: notebook.id, status: notebook.status, key };
				}
			}
		}
		const batch = retentionBatch(notebooks(), cursor.after, batchSize);
		const last = batch.at(-1)!.key;
		this.metrics.gauge('notebook_gc.rotation.total', total);
		this.metrics.gauge('notebook_gc.rotation.position', (preceding % total) + batch.length);
		this.metrics.increment('notebook_gc.visited', batch.length);
		await forEachWithConcurrency(
			batch,
			BUCKET_SCAN_CONCURRENCY,
			async ({ projectId, notebookId, status }) => {
				// Repair interrupted deletes in the bounded rotation instead of scanning every head.
				if (status !== 'deleted') {
					const key = paths.project(projectId).notebook(notebookId).meta;
					try {
						const meta = await this.bucket.get(key);
						if (meta && (await readStored(NotebookMetaSchema, meta, key)).status === 'deleted') {
							await this.deleteNotebook(projectId, notebookId, SYSTEM_ACTOR);
							repaired = true;
						}
					} catch (error) {
						logOperationalError(
							'notebook_delete_repair_failed',
							{ operation: 'notebook.gc', object: key },
							error,
						);
					}
				}
				await this.pruneVersions(projectId, notebookId, MAX_VERSIONS);
				await this.workspace.sweepUploads(projectId, notebookId).catch((error: unknown) => {
					logOperationalError(
						'workspace_uploads.cleanup_failed',
						{ operation: 'prune', project_id: projectId, notebook_id: notebookId },
						error,
					);
				});
				await this.thumbnails.prune(projectId, notebookId).catch((error: unknown) => {
					logOperationalError(
						'thumbnails.cleanup_failed',
						{ operation: 'prune', project_id: projectId, notebook_id: notebookId },
						error,
					);
				});
			},
		);
		await writeRetentionCursor(
			this.bucket,
			NOTEBOOK_GC_CURSOR_KEY,
			last,
			cursor,
			Math.max(cursor.next_at ?? now, now - Millis.hours(1)) +
				Millis.days(1) / Math.ceil(total / batchSize),
		);
		return repaired;
	}

	/**
	 * GC sweep: hard-delete soft-deleted notebooks whose grace period has elapsed
	 * (deletion time = `updated_at`), then drop them from the snapshot. Returns the
	 * number purged plus any filesystem-snapshot pointers found on the purged
	 * notebooks — the provider-native snapshots they reference are NOT in the
	 * bucket, so the caller (which holds the concrete provider) must delete them or
	 * they leak billable storage. They are read off `fs_snapshot.json` BEFORE the
	 * subtree wipe removes it.
	 *
	 * Notebooks under a soft-deleted project are skipped — `sweepDeletedProjects`
	 * reclaims that whole subtree, so run it first. `notebook_count`
	 * was already decremented at soft-delete time, so it is left untouched here.
	 */
	async sweepDeletedNotebooks(
		retentionMs: number = DEFAULT_DELETED_NOTEBOOK_RETENTION_MS,
	): Promise<{ purged: number; orphanedSnapshots: FsSnapshot[] }> {
		const snapshot = await this.catalog.getCurrentSnapshot();
		const now = Date.now();

		let projects = snapshot.projects.filter((project) => project.status !== 'deleted');
		await forEachWithConcurrency(projects, BUCKET_SCAN_CONCURRENCY, async (project) => {
			await new ResumableUploads(this.bucket, paths.project(project.id).objectUploadsPrefix)
				.sweep()
				.catch((error: unknown) =>
					logOperationalError(
						'object_uploads.cleanup_failed',
						{ operation: 'prune', project_id: project.id },
						error,
					),
				);
			await this.imports.sweep(project.id).catch((error: unknown) => {
				logOperationalError(
					'notebook_imports.cleanup_failed',
					{ operation: 'prune', project_id: project.id },
					error,
				);
			});
		});
		if (await this.sweepNotebookArtifacts(projects))
			projects = (await this.catalog.getCurrentSnapshot()).projects.filter(
				(project) => project.status !== 'deleted',
			);
		const expired = (nb: SnapshotNotebookEntry) =>
			nb.status === 'deleted' && now - Date.parse(nb.updated_at) >= retentionMs;
		if (!projects.some((project) => project.notebooks.some(expired)))
			return { purged: 0, orphanedSnapshots: [] };
		function* stale() {
			for (const project of projects) {
				for (const nb of project.notebooks) {
					if (expired(nb))
						yield { projectId: project.id, notebookId: nb.id, key: `${project.id}/${nb.id}` };
				}
			}
		}

		const orphanedSnapshots: FsSnapshot[] = [];
		const deadline = Date.now() + Millis.minutes(5);
		const cursorKey = '_system/notebook-purge-cursor.json';
		const cursor = await readRetentionCursor(this.bucket, cursorKey);
		let after = cursor.after;
		let purged = 0;
		const jobRuns = new JobRunService(this.bucket, this.metrics);
		for (const { projectId, notebookId, key } of retentionBatch(stale(), cursor.after, 25)) {
			if (Date.now() >= deadline) break;
			try {
				const fs = await this.getFsSnapshot(projectId, notebookId);
				await jobRuns.deleteProjectLocators(projectId, notebookId);
				await this.hardDeleteNotebook(projectId, notebookId);
				if (fs) orphanedSnapshots.push(fs);
				// Commit each deletion so a later failure cannot replay the whole backlog.
				await this.catalog.mutateSnapshot(
					'notebook.gc',
					SYSTEM_ACTOR,
					(snap: Snapshot) => ({
						...snap,
						projects: snap.projects.map((project) =>
							project.id === projectId
								? {
										...project,
										notebooks: project.notebooks.filter((notebook) => notebook.id !== notebookId),
									}
								: project,
						),
					}),
					{ notebooks: [{ project_id: projectId, notebook_id: notebookId }] },
				);
				purged++;
			} catch (error) {
				logOperationalError(
					'notebook.gc.failed',
					{ project_id: projectId, notebook_id: notebookId },
					error,
				);
			}
			after = key;
		}
		await writeRetentionCursor(this.bucket, cursorKey, after, cursor);
		return { purged, orphanedSnapshots };
	}
}

function initialWorkspace(input: CreateNotebookInput, limits: WorkspaceLimits) {
	const entryNotebook = localEntryNotebook(input);
	const workspaceFiles = (input.workspaceFiles ?? []).filter(
		(file) => file.path !== entryNotebook && file.path !== 'pyproject.toml',
	);
	const streams = (input.workspaceStreams ?? []).map((file) => ({
		path: file.path,
		size: file.size,
		open: file.open.bind(file),
		digests: [] as string[],
	}));
	const codeBytes = byteLength(input.code);
	const depsBytes = byteLength(input.deps ?? '');
	assertSourceBufferLimit(codeBytes, depsBytes);
	const seen = new Set<string>();
	let total = 0;
	const count = (path: string, size: number) => {
		normalizeWorkspaceFilePath(path);
		if (seen.has(path)) throw new BadRequestError(`Duplicate workspace file: ${path}`);
		seen.add(path);
		total += size;
		if (
			!Number.isSafeInteger(size) ||
			size < 0 ||
			size > limits.maxFileBytes ||
			total > limits.maxTotalBytes ||
			seen.size > limits.maxFiles
		)
			throw new ResourceExhaustedError('Initial files exceed workspace limits');
	};
	count(entryNotebook, codeBytes);
	count('pyproject.toml', depsBytes);
	for (const file of workspaceFiles) count(file.path, file.bytes.length);
	for (const file of streams) count(file.path, file.size);
	assertNoFileDirectoryConflicts(seen);
	return { entryNotebook, workspaceFiles, streams };
}

async function* initialFileBytes(file: WorkspaceStream, expected?: readonly string[]) {
	if (!expected) {
		yield* file.open();
		return;
	}
	let index = 0;
	for await (const part of fileParts(file.open(), file.size)) {
		if ((await sha256Hex(part)) !== expected[index++])
			throw new ConflictError('Initial file changed during creation');
		yield part;
	}
}

function byteLength(s: string): number {
	return new TextEncoder().encode(s).length;
}
