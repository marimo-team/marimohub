import type {
	CliAuthorizationId,
	OAuthAuthorizationId,
	OAuthClientId,
	ImportId,
	IntegrationId,
	JobId,
	NotebookId,
	ProposalId,
	ProjectId,
	RunId,
	SandboxId,
	SessionId,
	SnapshotId,
	TokenId,
	UserId,
	VersionId,
} from './ids';

export interface VersionPaths {
	code: string;
	deps: string;
	meta: string;
	/** Optional packed copy fast path for restoring a synced sandbox. */
	workspaceArchive: string;
	workspaceManifest: string;
	workspacePrefix: string;
	workspaceFile: (rel: string) => string;
	/** Pull-source Git metadata, stored outside the workspace mirror. */
	gitPrefix: string;
	gitFile: (rel: string) => string;
	/** Optional rendered HTML snapshot captured on teardown (`notebook.html`). */
	html: string;
	/** Optional marimo session-state snapshot captured on teardown (`session.json`). */
	session: string;
	capture: (id: string) => { html: string; session: string; page: string };
}

interface LocalWorkspacePaths {
	workspacePrefix: string;
	workspaceFile: (rel: string) => string;
}

export interface NotebookPaths extends LocalWorkspacePaths {
	agentHistory: (userId: UserId) => string;
	thumbnail: string;
	thumbnailImages: string;
	thumbnailAttempt: (sandboxId: string) => string;
	thumbnailImage: (id: string) => string;
	deepLinksPrefix: string;
	deepLinkIndex: (slug: string) => string;
	/** Base directory: `projects/{pid}/notebooks/{nid}` */
	base: string;
	meta: string;
	previewMeta: string;
	readme: string;
	source: string;
	integrationSyncToken: string;
	/**
	 * Pointer to the notebook's current CoreWeave-native filesystem snapshot
	 * (`fs_snapshot.json`). A per-notebook, mutable, last-writer-wins sidecar —
	 * written ONLY by the snapshot path, never by commitSession/update/delete, so
	 * those teardown-path rewrites of meta.json/source.json cannot clobber it.
	 * Present only when MARIMOHUB_COMPUTE_COREWEAVE_FILESYSTEM_SNAPSHOT is enabled.
	 */
	fsSnapshot: string;
	/** Short-lived CAS claim serializing mutations of the workspace namespace. */
	workspaceMutationClaim: string;
	workspaceCaptureIndex: string;
	/** A moved notebook selects its mutable workspace through its metadata. */
	workspaceAt: (generation?: string) => LocalWorkspacePaths;
	code: string;
	deps: string;
	version: (vid: VersionId) => VersionPaths;
	publishRequestPrefix: (requestId: string) => string;
	proposal: (proposalId: ProposalId) => ProposalPaths;
	/** Prefix of the notebook's job definitions: `projects/{pid}/notebooks/{nid}/jobs/`. */
	jobsPrefix: string;
	jobIndexPrefix: string;
	jobIndex: (createdAt: string, jobId: JobId) => string;
	job: (jobId: JobId) => JobPaths;
}

export interface JobRunPaths {
	/** Prefix of everything under this run (record + captured outputs), for delete. */
	base: string;
	/** The run record (`run.json`): CAS-managed, written only by `JobRunService`. */
	record: string;
	/** Write-once captured HTML output of a finished run. */
	html: string;
	/** Write-once stdout+stderr of the export command (capped). */
	logs: string;
	snapshot: string;
	events: string;
}

export interface JobPaths {
	/** Prefix of everything under this job (definition, occurrences, runs), for delete. */
	base: string;
	/** The job definition head (`job.json`): CAS-managed, written only by `JobsService`. */
	head: string;
	/**
	 * Scheduled-fire claims, one immutable create-if-absent object per occurrence,
	 * keyed by the occurrence's UTC minute (`20260902T0600Z.json`). The claim is
	 * the fire-exactly-once anchor across replicas and ticks.
	 */
	occurrencesPrefix: string;
	occurrence: (occurrenceKey: string) => string;
	/** Immutable newest-first index entries for paginating run history. */
	runIndexPrefix: string;
	runIndex: (runId: RunId) => string;
	runsPrefix: string;
	run: (runId: RunId) => JobRunPaths;
}

const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function reverseRunId(runId: RunId): string {
	return Array.from(
		runId.slice(4),
		(char) => CROCKFORD_BASE32[31 - CROCKFORD_BASE32.indexOf(char)],
	).join('');
}

export interface ProposalPaths {
	base: string;
	meta: string;
	publication: string;
	change: (index: number) => string;
}

export interface IntegrationPaths {
	/**
	 * The integration's head record (`integration.json`): kind, name, enabled,
	 * `current_version` pointer. CAS-managed via `mutateObject` — written only by
	 * `ProjectIntegrationsStore`.
	 */
	head: string;
	/** Immutable config-version record, keyed by zero-padded version number. */
	version: (n: number) => string;
	/** Prefix of everything under this integration (head + versions), for delete. */
	base: string;
}

export interface NotebookImportPaths {
	/** Prefix of everything under one import, for the purge after retention. */
	base: string;
	/** Immutable uploaded ZIP, deleted once the import expires. */
	snapshot: string;
	/** Immutable actor and expiry record. */
	preparation: string;
	itemsPrefix: string;
	/**
	 * CAS receipt for one entrypoint, keyed by the SHA-256 hex of its path so any
	 * valid path fits per-segment (255-byte) and whole-key (1024-byte) limits.
	 */
	item: (entrySha256: string) => string;
}

export interface ProjectPaths {
	cancelledNotebookMove: (nid: NotebookId) => string;
	runIndexPrefix: string;
	runIndex: (rid: RunId) => string;
	objectUploadsPrefix: string;
	meta: string;
	/** CAS-owned project alert destinations. */
	alerts: string;
	notebook: (nid: NotebookId) => NotebookPaths;
	/** Project-scoped integration instance: `projects/{pid}/integrations/{iid}/…`. */
	integration: (iid: IntegrationId) => IntegrationPaths;
	/** Prefix of the project's integrations: `projects/{pid}/integrations/`. */
	integrationsPrefix: string;
	integrationAdmissions: string;
	/**
	 * Per-name singleton claim anchoring integration-name uniqueness (the same
	 * claim class as the app claim; see `SingletonClaimConfig`). `_names` cannot
	 * collide with an instance dir — ids are always `intg-…`.
	 */
	integrationNameClaim: (name: string) => string;
	/** Folder-import scratch space: `projects/{pid}/imports/`. */
	notebookImportsPrefix: string;
	notebookImport: (id: ImportId) => NotebookImportPaths;
}

function versionPaths(base: string, vid: VersionId): VersionPaths {
	const prefix = `${base}/versions/${vid}`;
	const workspace = `${prefix}/workspace`;
	const git = `${prefix}/git`;
	return {
		code: `${prefix}/notebook.py`,
		deps: `${prefix}/pyproject.toml`,
		meta: `${prefix}/version.json`,
		workspaceArchive: `${prefix}/workspace.zip`,
		workspaceManifest: `${prefix}/workspace-manifest.json`,
		workspacePrefix: `${workspace}/`,
		workspaceFile: (rel: string) => `${workspace}/${rel}`,
		gitPrefix: `${git}/`,
		gitFile: (rel: string) => `${git}/${rel}`,
		html: `${prefix}/notebook.html`,
		session: `${prefix}/session.json`,
		capture: (id) => ({
			html: `${prefix}/captures/${id}/notebook.html`,
			session: `${prefix}/captures/${id}/session.json`,
			page: `${prefix}/captures/${id}/page.json`,
		}),
	};
}

function jobPaths(notebookBase: string, jobId: JobId): JobPaths {
	const base = `${notebookBase}/jobs/${jobId}`;
	return {
		base: `${base}/`,
		head: `${base}/job.json`,
		occurrencesPrefix: `${base}/occurrences/`,
		occurrence: (occurrenceKey: string) => `${base}/occurrences/${occurrenceKey}.json`,
		runIndexPrefix: `${base}/run-index/`,
		runIndex: (runId: RunId) => `${base}/run-index/${reverseRunId(runId)}.json`,
		runsPrefix: `${base}/runs/`,
		run: (runId: RunId) => {
			const runBase = `${base}/runs/${runId}`;
			return {
				base: `${runBase}/`,
				record: `${runBase}/run.json`,
				html: `${runBase}/output.html`,
				logs: `${runBase}/logs.txt`,
				snapshot: `${runBase}/snapshot.ndjson`,
				events: `${runBase}/events.ndjson`,
			};
		},
	};
}

function notebookPaths(projectBase: string, nid: NotebookId): NotebookPaths {
	const base = `${projectBase}/notebooks/${nid}`;
	const workspaceAt = (generation?: string): LocalWorkspacePaths => {
		const workspacePrefix =
			generation === undefined
				? `${base}/workspace/`
				: `${base}/workspace-generations/${generation}/`;
		return { workspacePrefix, workspaceFile: (rel) => workspacePrefix + rel };
	};
	const workspace = workspaceAt();
	return {
		base,
		agentHistory: (userId) => `${base}/agent-history/${encodeURIComponent(userId)}.json`,
		thumbnail: `${base}/thumbnail.json`,
		thumbnailImages: `${base}/thumbnails/`,
		thumbnailAttempt: (sandboxId: string) =>
			`${base}/thumbnail-attempts/${encodeURIComponent(sandboxId)}.json`,
		thumbnailImage: (id: string) => `${base}/thumbnails/${id}.png`,
		meta: `${base}/meta.json`,
		previewMeta: `${base}/preview-runtime.json`,
		readme: `${base}/README.md`,
		source: `${base}/source.json`,
		integrationSyncToken: `${base}/integration_sync_token.json`,
		fsSnapshot: `${base}/fs_snapshot.json`,
		workspaceMutationClaim: `${base}/workspace_mutation_claim.json`,
		workspaceCaptureIndex: `${base}/workspace_capture_index.json`,
		...workspace,
		workspaceAt,
		code: workspace.workspaceFile('notebook.py'),
		deps: workspace.workspaceFile('pyproject.toml'),
		version: (vid: VersionId) => versionPaths(base, vid),
		jobsPrefix: `${base}/jobs/`,
		deepLinksPrefix: `${base}/deep-links/`,
		deepLinkIndex: (slug: string) => `${base}/deep-links/${slug}.json`,
		jobIndexPrefix: `${base}/job-index/`,
		jobIndex: (createdAt: string, jobId: JobId) => `${base}/job-index/${createdAt}_${jobId}.json`,
		job: (jobId: JobId) => jobPaths(base, jobId),
		publishRequestPrefix: (id: string) => `${base}/publish-requests/${id}/`,
		proposal: (proposalId: ProposalId) => {
			const proposalBase = `${base}/proposals/${proposalId}`;
			return {
				base: `${proposalBase}/`,
				meta: `${proposalBase}/proposal.json`,
				publication: `${proposalBase}/publication.json`,
				change: (index: number) => `${proposalBase}/changes/${index}`,
			};
		},
	};
}

// Version keys are zero-padded so lexicographic key order == version order
// (mirroring the ULID convention for events/versions). 6 digits bounds a single
// integration at 999,999 config revisions — far past any real edit history.
const INTEGRATION_VERSION_PAD = 6;

function integrationPaths(projectBase: string, iid: IntegrationId): IntegrationPaths {
	const base = `${projectBase}/integrations/${iid}`;
	return {
		base: `${base}/`,
		head: `${base}/integration.json`,
		version: (n: number) =>
			`${base}/versions/${String(n).padStart(INTEGRATION_VERSION_PAD, '0')}.json`,
	};
}

function projectPaths(pid: ProjectId): ProjectPaths {
	const base = `projects/${pid}`;
	return {
		cancelledNotebookMove: (nid) => `${base}/cancelled-notebook-moves/${nid}.json`,
		runIndexPrefix: `projects/${pid}/run-index/`,
		runIndex: (rid) => `projects/${pid}/run-index/${reverseRunId(rid)}.json`,
		objectUploadsPrefix: `${base}/object-uploads/`,
		meta: `${base}/project.json`,
		alerts: `${base}/alerts.json`,
		notebook: (nid: NotebookId) => notebookPaths(base, nid),
		integration: (iid: IntegrationId) => integrationPaths(base, iid),
		integrationsPrefix: `${base}/integrations/`,
		integrationAdmissions: `${base}/integrations/_admissions.json`,
		integrationNameClaim: (name: string) =>
			`${base}/integrations/_names/${encodeURIComponent(name)}.json`,
		notebookImportsPrefix: `${base}/imports/`,
		notebookImport: (id: ImportId) => {
			const importBase = `${base}/imports/${id}/`;
			return {
				base: importBase,
				snapshot: `${importBase}snapshot.zip`,
				preparation: `${importBase}preparation.json`,
				itemsPrefix: `${importBase}items/`,
				item: (entrySha256: string) => `${importBase}items/${entrySha256}.json`,
			};
		},
	};
}

export const paths = {
	migration: (id: string): string => `_system/migrations/${id}.json`,
	notebookMoves: '_system/notebook-moves/',
	notebookMove: (nid: NotebookId) => `_system/notebook-moves/${nid}.json`,
	deepLink: (slug: string) => `_system/deep-links/${slug}.json`,
	catalog: '_system/catalog.json',
	snapshot: (id: SnapshotId) => `_system/snapshots/${id}.json`,
	snapshotsPrefix: '_system/snapshots/',
	// Sessions are partitioned by project so a project-scoped read
	// (`listActiveByProject`, `findReusable`) lists only `_system/sessions/{pid}/`
	// instead of the whole prefix. Deployment-wide sweeps (reaper, per-user count)
	// still list `sessionsPrefix` recursively.
	session: (projectId: ProjectId, id: SessionId) => `_system/sessions/${projectId}/${id}.json`,
	sessionsPrefix: '_system/sessions/',
	sessionIndexPrefix: '_system/session-index/users/',
	sessionIndexForUser: (userId: UserId) =>
		`_system/session-index/users/${encodeURIComponent(userId)}.json`,
	sessionsForProject: (projectId: ProjectId) => `_system/sessions/${projectId}/`,
	versionPruneCutoff: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/version-prune-cutoffs/${projectId}/${notebookId}.json`,
	versionPruneCutoffsForProject: (projectId: ProjectId) =>
		`_system/version-prune-cutoffs/${projectId}/`,
	/**
	 * Per-notebook app-singleton claim (see `AppClaimSchema`): names the `run`
	 * session that owns the notebook's shared app sandbox. CAS-managed via
	 * `SessionService.claimApp`/`releaseApp` only.
	 */
	appClaim: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/apps/${projectId}/${notebookId}.json`,
	warmPoolsPrefix: '_system/warm-pools/',
	warmPool: (backend: string) => `_system/warm-pools/${backend}.json`,
	warmPoolLock: '_system/_warm_pool.lock',
	appPoolsPrefix: '_system/app-pools/',
	appPool: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/app-pools/${projectId}/${notebookId}.json`,
	appPoolsForProject: (projectId: ProjectId) => `_system/app-pools/${projectId}/`,
	appClaimsForProject: (projectId: ProjectId) => `_system/apps/${projectId}/`,
	editorClaim: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/editors/${projectId}/${notebookId}.json`,
	editorClaimsForProject: (projectId: ProjectId) => `_system/editors/${projectId}/`,
	identity: (userId: UserId) => `_system/identities/${encodeURIComponent(userId)}.json`,
	identitiesPrefix: '_system/identities/',
	// One mutable record per personal access token, keyed by the id embedded in
	// the presented token so verification is a single GET (no index object).
	token: (tokenId: TokenId) => `_system/tokens/${tokenId}.json`,
	tokensPrefix: '_system/tokens/',
	cliAuthorization: (id: CliAuthorizationId) => `_system/cli-authorizations/${id}.json`,
	cliAuthorizationsPrefix: '_system/cli-authorizations/',
	cliDeviceUserCode: (code: string) => `_system/cli-device-user-codes/${code}.json`,
	cliDeviceUserCodesPrefix: '_system/cli-device-user-codes/',
	oauthClient: (id: OAuthClientId) => `_system/oauth-clients/${id}.json`,
	oauthClientsPrefix: '_system/oauth-clients/',
	oauthAuthorization: (id: OAuthAuthorizationId) => `_system/oauth-authorizations/${id}.json`,
	oauthAuthorizationsPrefix: '_system/oauth-authorizations/',
	oauthRateLimit: (endpoint: string) => `_system/oauth-rate-limits/${endpoint}.json`,
	eventsPrefix: '_system/events/',
	eventsForDate: (date: string) => `_system/events/${date}/`,
	event: (date: string, id: string) => `_system/events/${date}/${id}.json`,
	eventIdempotencyForDate: (date: string) => `_system/events/${date}/_idempotency/`,
	eventIdempotency: (date: string, id: string) =>
		`_system/events/${date}/_idempotency/${encodeURIComponent(id)}.json`,
	hostRetryCleanup: '_system/host-retry-cleanup.json',
	hostRetryExpiryPrefix: '_system/host-retry-expiry/',
	hostRetryExpiry: (expires: string, id: string) =>
		`_system/host-retry-expiry/${expires}_${id}.json`,
	hostRetriesPrefix: '_system/host-retries/',
	hostRetry: (digest: string) => `_system/host-retries/${digest}.json`,
	idempotencyPrefix: '_system/idempotency/',
	idempotencyPruneCursor: '_system/idempotency-prune-cursor.json',
	idempotencyKey: (digest: string) => `_system/idempotency/${digest}.json`,
	proposalPayloadMarkersPrefix: '_system/proposal-payloads/',
	proposalPayloadMarkersForNotebook: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/proposal-payloads/${projectId}/${notebookId}/`,
	proposalPayloadMarker: (projectId: ProjectId, notebookId: NotebookId, proposalId: ProposalId) =>
		`_system/proposal-payloads/${projectId}/${notebookId}/${proposalId}.json`,
	/**
	 * First-seen marker for a recordless sandbox the compute provider reports
	 * without a `createdAt`. Written once when the reconciler first observes such an
	 * orphan and deleted when it is reaped or vanishes — an append-only bound on how
	 * long a timestamp-less orphan can leak (see ReconciliationService Rule 3).
	 */
	reconcileOrphansPrefix: '_system/reconcile/orphans/',
	reconcileOrphan: (sandboxId: SandboxId) =>
		`_system/reconcile/orphans/${encodeURIComponent(sandboxId)}.json`,
	sandboxDiagnosticLeasesPrefix: '_system/sandbox-diagnostics/',
	sandboxDiagnosticLease: (userId: UserId) =>
		`_system/sandbox-diagnostics/${encodeURIComponent(userId)}.json`,
	jobCaptureUploadsPrefix: '_system/job-capture-uploads/',
	jobCaptureUpload: (id: string) => `_system/job-capture-uploads/${id}.json`,
	jobCaptureCleanupCursor: '_system/job-capture-cleanup-cursor.json',
	jobCaptureOrphanCursor: '_system/job-capture-orphan-cursor.json',
	/**
	 * One immutable marker per run. Terminal markers remain until the scheduler
	 * completes the run's durable finalization work.
	 */
	jobRunMarkersPrefix: '_system/job-runs/',
	jobRunMarkersForProject: (projectId: ProjectId) => `_system/job-runs/${projectId}/`,
	jobRunMarker: (projectId: ProjectId, runId: RunId) =>
		`_system/job-runs/${projectId}/${runId}.json`,
	jobOperationClaimsForProject: (projectId: ProjectId) => `_system/job-operations/${projectId}/`,
	jobOperationClaimsForNotebook: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/job-operations/${projectId}/${notebookId}/`,
	jobOperationClaim: (projectId: ProjectId, notebookId: NotebookId, jobId: JobId) =>
		`_system/job-operations/${projectId}/${notebookId}/${jobId}.json`,
	jobDeletionClaimsForProject: (projectId: ProjectId) => `_system/job-deletions/${projectId}/`,
	jobDeletionClaimsForNotebook: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/job-deletions/${projectId}/${notebookId}/`,
	jobDeletionClaim: (projectId: ProjectId, notebookId: NotebookId, jobId: JobId) =>
		`_system/job-deletions/${projectId}/${notebookId}/${jobId}.json`,
	previewRecords: (projectId: ProjectId, notebookId: NotebookId) =>
		`_system/previews/${projectId}/${notebookId}/`,
	preview: (projectId: ProjectId, notebookId: NotebookId, previewId: string) =>
		`_system/previews/${projectId}/${notebookId}/${previewId}.json`,
	previewAutomations: (projectId: ProjectId) => `_system/preview-automations/${projectId}/`,
	previewAutomation: (projectId: ProjectId, key: string) =>
		`_system/preview-automations/${projectId}/${key}.json`,
	previewProjectsPrefix: '_system/preview-projects/',
	previewProject: (projectId: ProjectId) => `_system/preview-projects/${projectId}.json`,
	previewActiveProjectsPrefix: '_system/preview-active-projects/',
	previewActiveProject: (projectId: ProjectId, workId: string) =>
		`_system/preview-active-projects/${projectId}/${workId}.json`,
	previewReceipts: (projectId: ProjectId) => `_system/preview-receipts/${projectId}.json`,
	previewWork: '_system/preview-work.json',
	previewCleanupCursor: '_system/preview-cleanup-cursor.json',
	/** Advisory lease guarding the single-writer maintenance sweep (see MaintenanceLock). */
	maintenanceLock: '_system/_maintenance.lock',
	/** Advisory lease for the session-lifecycle sweep — its own key, so the two loops
	 * (which share a replica and holder id) can never release each other's lease. */
	sessionLifecycleLock: '_system/_session_lifecycle.lock',
	/** Advisory lease for the job scheduler tick — its own key for the same reason. */
	jobSchedulerLock: '_system/_jobs.lock',
	/**
	 * Org-scoped integration instance, inherited by every project:
	 * `_system/integrations/{iid}/…`. Same layout and mutability classes as the
	 * project-scoped tree (CAS-managed head, immutable versions, per-name claim),
	 * written only by `OrgIntegrationsStore`.
	 */
	orgIntegration: (iid: IntegrationId) => integrationPaths('_system', iid),
	orgIntegrationsPrefix: '_system/integrations/',
	orgIntegrationAdmissions: '_system/integrations/_admissions.json',
	orgIntegrationNameClaim: (name: string) =>
		`_system/integrations/_names/${encodeURIComponent(name)}.json`,
	/**
	 * Private per-user project chat. Every key embeds the encoded owner id, so a
	 * conversation can only be addressed through its owner; the whole tree is
	 * deleted with the project prefix.
	 */
	conversationsForOwner: (projectId: ProjectId, owner: UserId) =>
		`projects/${projectId}/conversations/${encodeURIComponent(owner)}/`,
	conversationIndex: (projectId: ProjectId, owner: UserId) =>
		`projects/${projectId}/conversations/${encodeURIComponent(owner)}/_index.json`,
	conversation: (projectId: ProjectId, owner: UserId, conversationId: string) =>
		`projects/${projectId}/conversations/${encodeURIComponent(owner)}/${conversationId}.json`,
	conversationAttachments: (projectId: ProjectId, owner: UserId, conversationId: string) =>
		`projects/${projectId}/conversations/${encodeURIComponent(owner)}/${conversationId}/attachments/`,
	integrationSetup: (projectId: ProjectId, owner: UserId) =>
		`projects/${projectId}/integration-setup/${encodeURIComponent(owner)}.json`,
	chatPermissions: (projectId: ProjectId, owner: UserId) =>
		`projects/${projectId}/chat-permissions/${encodeURIComponent(owner)}.json`,
	project: projectPaths,
} as const;
