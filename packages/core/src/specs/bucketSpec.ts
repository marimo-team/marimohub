import { WorkspaceCaptureIndexSchema } from '../services/runtime/workspaceCaptureIndex';
import { WorkspaceManifestSchema } from '../services/content/workspaceManifest';
import {
	WorkingBranchRecordSchema,
	WorkingBranchSaveSchema,
	WorkingBranchCreationSchema,
	WorkingBranchCaptureSchema,
	WorkingBranchCleanupSchema,
	workingBranchPaths,
	WORKING_BRANCH_CLEANUP_KEY,
} from '../services/content/workingBranchRecords';
import { MigrationStateSchema } from '../services/catalog/MigrationService';
import { MetadataBackendMarkerSchema } from '../storage/backendMarker';
import { METADATA_BACKEND_KEY } from '../storage/metadataKeys';
import {
	HostRetryCleanupSchema,
	HostRetryExpirySchema,
	HostRetryRecordSchema,
} from '../services/runtime/HostRetryStore';
import {
	SearchHeadSchema,
	SearchCheckpointSchema,
	SearchSnapshotSchema,
	SearchCursorSchema,
} from '../search/contracts';
import { UploadRecordSchema, UploadIndexSchema } from '../services/content/ResumableUploads';
import {
	NotebookImportPreparationSchema,
	NotebookImportItemSchema,
} from '../services/content/NotebookImportService';
import {
	PreviewProjectSchema,
	PreviewAutomationTombstoneSchema,
	previewAutomationKey,
	PreviewReceiptsSchema,
	PreviewWorkSchema,
	PreviewCursorSchema,
	PreviewActiveProjectSchema,
	previewActiveProjectKey,
	previewProjectKey,
	previewReceiptsKey,
	previewWorkKey,
	previewCleanupCursorKey,
} from '../services/content/PreviewStore';
import { PreviewRecordSchema, previewKey } from '../services/content/notebookPreviews';
import { AgentHistoryRecordSchema } from '../services/runtime/NotebookAgentHistory';
import { WarmPoolRecordSchema } from '../services/runtime/WarmPoolStore';
import { AppPoolSchema } from '../services/runtime/AppPoolRouter';
import { ThumbnailRecordSchema } from '../services/content/ThumbnailService';
import { DeepLinkRecordSchema } from '../deepLinks';
import type { z } from 'zod';
import {
	CancelledNotebookMoveSchema,
	NotebookMoveSchema,
} from '../services/content/notebookMoveRecord';
import { jsonSchema } from './jsonSchema';
import {
	ImportId,
	IntegrationId,
	JobId,
	NotebookId,
	ProjectId,
	ProposalId,
	RunId,
	SessionId,
	SnapshotId,
	TokenId,
	UserId,
	VersionId,
} from '../ids';
import { SyncTokenRecordSchema } from '../integrations/syncedSource';
import { paths } from '../paths';
import { CursorSchema } from '../services/catalog/retentionCursor';
import { ProjectAlertConfigSchema } from '../services/notifications/ProjectAlertStore';
import { StoredConversationSchema, ConversationIndexSchema } from '../services/chat/schema';
import { IntegrationSetupRecordSchema } from '../services/integrations/IntegrationSetupService';
import { ChatPermissionRecordSchema } from '../services/chat/ChatPermissionStore';
import {
	AppClaimSchema,
	CatalogSchema,
	EditorClaimSchema,
	EventIdempotencyMarkerSchema,
	EventSchema,
	FsSnapshotSchema,
	IdentitySchema,
	IntegrationAdmissionsSchema,
	IntegrationRecordSchema,
	IntegrationVersionRecordSchema,
	JobDefinitionSchema,
	JobOccurrenceSchema,
	JobCaptureUploadSchema,
	JobRunMarkerSchema,
	JobRunSchema,
	ProjectRunIndexSchema,
	NotebookMetaSchema,
	PreviewRuntimeMetaSchema,
	NotebookProposalSchema,
	ProposalPayloadMarkerSchema,
	ProjectSchema,
	ProposalPublicationSchema,
	SessionSchema,
	SessionIndexSchema,
	SnapshotSchema,
	SourceSchema,
	TokenSchema,
	VersionSchema,
	VersionPruneCutoffSchema,
	WorkspaceMutationClaimSchema,
} from '../schema';

// Valid IDs keep the path builders type-checked; substitute placeholders after building each key.
const PID = ProjectId.parse('proj-1111111111111100');
const NID = NotebookId.parse('nb-1111111111111101');
const VID = VersionId.parse('ver_11111111111111111111111102');
const PROPOSAL_ID = ProposalId.parse('prop-1111111111111103');
const SID = SessionId.parse('sess-1111111111111104');
const IID = IntegrationId.parse('intg-1111111111111105');
const TID = TokenId.parse('11111111111111111111111106');
const UID = UserId.parse('1111111111111107');
const SNAPSHOT_ID = SnapshotId.parse('snap-1111111111111108');
const JOB_ID = JobId.parse('job-1111111111111109');
const RUN_ID = RunId.parse('run_11111111111111111111111110');
const IMPORT_ID = ImportId.parse('imp-1111111111111111');
const templateIds = [
	[PID, '{pid}'],
	[NID, '{nid}'],
	[VID, '{vid}'],
	[PROPOSAL_ID, '{proposal_id}'],
	[SID, '{sid}'],
	[IID, '{iid}'],
	[TID, '{tid}'],
	[UID, '{uid}'],
	[SNAPSHOT_ID, '{snapshot_id}'],
	[JOB_ID, '{job_id}'],
	[RUN_ID, '{run_id}'],
	[IMPORT_ID, '{import_id}'],
] as const;
function withTemplateKey<T extends { key: string }>(item: T): T {
	let key = item.key;
	for (const [id, label] of templateIds) key = key.replaceAll(id, label);
	return { ...item, key };
}

// Some path builders encodeURIComponent their segment, which mangles the
// placeholder braces; restore them.
const template = (key: string) => key.replaceAll('%7B', '{').replaceAll('%7D', '}');

type Mutability = 'cas' | 'immutable' | 'last-writer-wins' | 'append-only';

interface BucketObject {
	/** Component name in `components.schemas`. */
	name: string;
	/** Bucket key template (no leading slash). */
	key: string;
	schema: z.ZodType;
	summary: string;
	mutability: Mutability;
	/** The sole writer, for CAS-managed records (see AGENTS.md "Key invariant"). */
	owner?: string;
	secretPaths?: readonly string[];
	tag: string;
}

interface BucketArtifact {
	name: string;
	key: string;
	summary: string;
	mutability: Mutability;
	owner?: string;
	tag: string;
}

const project = paths.project(PID);
const notebook = project.notebook(NID);
const proposal = notebook.proposal(PROPOSAL_ID);
const job = notebook.job(JOB_ID);
const jobRun = job.run(RUN_ID);
const notebookImport = project.notebookImport(IMPORT_ID);
const projectIntegration = project.integration(IID);
const orgIntegration = paths.orgIntegration(IID);

// `version(n)` zero-pads to 6 digits; widen the padded 0 back into a template.
const integrationVersionTemplate = (key: string) => key.replace('000000', '{n}');

const objects: BucketObject[] = [
	{
		name: 'NotebookMove',
		key: paths.notebookMove(NID),
		schema: NotebookMoveSchema,
		summary: 'Resumable cross-project notebook move, leased by its running executor.',
		mutability: 'cas',
		owner: 'NotebookMoveService',
		tag: 'notebook',
	},
	{
		name: 'CancelledNotebookMove',
		key: project.cancelledNotebookMove(NID),
		schema: CancelledNotebookMoveSchema,
		summary: 'Identifies uncommitted destination writes that arrive after a move is cancelled.',
		mutability: 'last-writer-wins',
		owner: 'NotebookMoveService',
		tag: 'notebook',
	},
	{
		name: 'SearchHead',
		key: '_system/search/projects/{pid}/{source}/head.json',
		schema: SearchHeadSchema,
		summary: 'Current search snapshot or retained deletion tombstone.',
		mutability: 'cas',
		owner: 'BucketSearchIndex',
		tag: 'search',
	},
	{
		name: 'SearchSnapshot',
		key: '_system/search/projects/{pid}/{source}/snapshots/{generation}.json',
		schema: SearchSnapshotSchema,
		summary: 'Immutable bounded search corpus for a project and source.',
		mutability: 'immutable',
		tag: 'search',
	},
	{
		name: 'SearchCrawlPage',
		key: '_system/search/projects/{pid}/{source}/pages/{page}.json',
		schema: SearchSnapshotSchema,
		summary: 'Immutable page of a resumable search crawl.',
		mutability: 'immutable',
		tag: 'search',
	},
	{
		name: 'SearchCheckpoint',
		key: '_system/search/projects/{pid}/{source}/crawl.json',
		schema: SearchCheckpointSchema,
		summary: 'Resumable crawl state and expected publication revision.',
		mutability: 'cas',
		owner: 'SearchIndexer',
		tag: 'search',
	},
	{
		name: 'SearchCursor',
		key: '_system/search/cursor.json',
		schema: SearchCursorSchema,
		summary: 'Round-robin discovery and cleanup cursors.',
		mutability: 'cas',
		owner: 'SearchIndexer',
		tag: 'search',
	},
	{
		name: 'NotebookPreview',
		key: previewKey(PID, NID, '{preview_id}'),
		schema: PreviewRecordSchema,
		summary: 'Published preview revision, ownership, and terminal cleanup fence.',
		mutability: 'cas',
		owner: 'NotebookPreviewService',
		tag: 'notebook',
	},
	{
		name: 'PreviewProject',
		key: previewProjectKey(PID),
		schema: PreviewProjectSchema,
		summary: 'Bounded active preview membership, recovery intents, and artifact reservations.',
		mutability: 'cas',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'PreviewAutomationTombstone',
		key: previewAutomationKey(PID, '{automation_key}'),
		schema: PreviewAutomationTombstoneSchema,
		summary:
			'Retired PR automation replay fence, retained independently of active project membership.',
		mutability: 'cas',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'PreviewActiveProject',
		key: previewActiveProjectKey(PID, '{work_id}'),
		schema: PreviewActiveProjectSchema,
		summary: 'Active project discovery marker, removed after its project CAS fences publication.',
		mutability: 'immutable',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'PreviewReceipts',
		key: previewReceiptsKey(PID),
		schema: PreviewReceiptsSchema,
		summary: 'Seven-day bounded idempotency receipts, separate from listing membership.',
		mutability: 'cas',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'PreviewWork',
		key: previewWorkKey,
		schema: PreviewWorkSchema,
		summary: 'Fair project preparation cursor and bounded deployment-wide leases.',
		mutability: 'cas',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'PreviewCleanupCursor',
		key: previewCleanupCursorKey,
		schema: PreviewCursorSchema,
		summary: 'Bounded project cleanup scan position.',
		mutability: 'cas',
		owner: 'PreviewStore',
		tag: 'notebook',
	},
	{
		name: 'Thumbnail',
		key: notebook.thumbnail,
		schema: ThumbnailRecordSchema,
		summary: 'Selected custom and generated thumbnail references.',
		mutability: 'cas',
		owner: 'ThumbnailService',
		tag: 'notebook',
	},
	{
		name: 'DeepLink',
		key: paths.deepLink('{slug}'),
		schema: DeepLinkRecordSchema,
		summary: 'Authoritative slug mapping or released marker.',
		mutability: 'cas',
		owner: 'DeepLinkService',
		tag: 'deep-links',
	},
	{
		name: 'Catalog',
		key: paths.catalog,
		schema: CatalogSchema,
		summary: 'The one mutable pointer in the catalog snapshot chain.',
		mutability: 'cas',
		owner: 'CatalogService.mutateSnapshot',
		tag: 'catalog',
	},
	{
		name: 'Snapshot',
		key: paths.snapshot(SNAPSHOT_ID),
		schema: SnapshotSchema,
		summary: 'Immutable full-catalog snapshot addressed by the catalog pointer.',
		mutability: 'immutable',
		tag: 'catalog',
	},
	{
		name: 'Project',
		key: project.meta,
		schema: ProjectSchema,
		summary: 'Project record: members, federation override, status.',
		mutability: 'last-writer-wins',
		tag: 'project',
	},
	{
		name: 'ProjectAlertConfig',
		key: project.alerts,
		schema: ProjectAlertConfigSchema,
		summary: 'Project-scoped Slack and signed-webhook alert destinations.',
		mutability: 'cas',
		owner: 'ProjectAlertStore',
		secretPaths: [
			'destinations.*.webhook_url',
			'destinations.*.url',
			'destinations.*.signing_secret',
		],
		tag: 'project',
	},
	{
		name: 'ProjectConversation',
		key: template(paths.conversation(PID, UID, '{cid}')),
		schema: StoredConversationSchema,
		summary:
			'Private per-user project chat conversation: messages as UI message parts, the turn claim, and the saved task.',
		mutability: 'cas',
		owner: 'ConversationService',
		tag: 'project',
	},
	{
		name: 'ProjectConversationIndex',
		key: template(paths.conversationIndex(PID, UID)),
		schema: ConversationIndexSchema,
		summary: 'Per-user list of conversation ids in a project.',
		mutability: 'cas',
		owner: 'ConversationService',
		tag: 'project',
	},
	{
		name: 'IntegrationSetupRecord',
		key: template(paths.integrationSetup(PID, UID)),
		schema: IntegrationSetupRecordSchema,
		summary: 'Short-lived connection setup requests and completion IDs for one project member.',
		mutability: 'cas',
		owner: 'IntegrationSetupService',
		tag: 'project',
	},
	{
		name: 'ChatPermissionRecord',
		key: template(paths.chatPermissions(PID, UID)),
		schema: ChatPermissionRecordSchema,
		summary: 'Remembered "always allow" chat tool consents, private to the user and project.',
		mutability: 'cas',
		owner: 'ChatPermissionStore',
		tag: 'project',
	},
	{
		name: 'NotebookMeta',
		key: notebook.meta,
		schema: NotebookMetaSchema,
		summary: 'Notebook metadata record.',
		mutability: 'last-writer-wins',
		tag: 'notebook',
	},

	{
		name: 'PreviewRuntimeMeta',
		key: notebook.previewMeta,
		schema: PreviewRuntimeMetaSchema,
		summary: 'Immutable runtime metadata isolated from older notebook writers.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'Source',
		key: notebook.source,
		schema: SourceSchema,
		summary: 'Notebook source descriptor: local head pointer or git-sync state.',
		mutability: 'last-writer-wins',
		tag: 'notebook',
	},
	{
		name: 'Version',
		key: notebook.version(VID).meta,
		schema: VersionSchema,
		summary: 'Immutable saved-version record beside the version folder.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'WorkspaceManifest',
		key: notebook.version(VID).workspaceManifest,
		schema: WorkspaceManifestSchema,
		summary:
			'Immutable synced workspace paths, byte sizes, and SHA-256 digests; written for working-branch notebook versions only.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'NotebookProposal',
		key: proposal.meta,
		schema: NotebookProposalSchema,
		summary: 'Immutable synced-session change proposal.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'ProposalPublication',
		key: proposal.publication,
		schema: ProposalPublicationSchema,
		summary: 'CAS-managed publication state for a synced-session proposal.',
		mutability: 'cas',
		owner: 'NotebookProposalService',
		tag: 'notebook',
	},
	{
		name: 'WorkingBranch',
		key: workingBranchPaths(PID, NID).head,
		schema: WorkingBranchRecordSchema,
		summary:
			'Claimed branch identity, publication lease, save and PR association; retain deletion tombstones.',
		mutability: 'cas',
		owner: 'WorkingBranchService',
		tag: 'notebook',
	},
	{
		name: 'WorkingBranchSave',
		key: workingBranchPaths(PID, NID).save('{save_id}'),
		schema: WorkingBranchSaveSchema,
		summary: 'Resumable save receipt; retain after payload expiry to prevent replay.',
		mutability: 'cas',
		owner: 'WorkingBranchService',
		tag: 'notebook',
	},
	{
		name: 'WorkingBranchCreation',
		key: '_system/working-branches/creations/{pid}/{creation_id}.json',
		schema: WorkingBranchCreationSchema,
		summary: 'Immutable idempotency receipt pinning notebook identity and fork commit.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'WorkingBranchCapture',
		key: workingBranchPaths(PID, NID).capture('{save_id}'),
		schema: WorkingBranchCaptureSchema,
		summary: 'Immutable captured source changes with base64 content; bounded recovery retention.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'WorkingBranchCleanup',
		key: WORKING_BRANCH_CLEANUP_KEY,
		schema: WorkingBranchCleanupSchema,
		summary: 'Bounded working-branch recovery cleanup cursor.',
		mutability: 'cas',
		owner: 'WorkingBranchService',
		tag: 'notebook',
	},
	{
		name: 'ProposalPayloadMarker',
		key: paths.proposalPayloadMarker(PID, NID, PROPOSAL_ID),
		schema: ProposalPayloadMarkerSchema,
		summary: 'Immutable retention marker for ephemeral proposal change content.',
		mutability: 'immutable',
		tag: 'notebook',
	},
	{
		name: 'WorkspaceCaptureIndex',
		key: notebook.workspaceCaptureIndex,
		schema: WorkspaceCaptureIndexSchema,
		summary: 'Optional content digests tied to the stored workspace generation and object ETags.',
		mutability: 'cas',
		owner: 'captureWorkspace',
		tag: 'notebook',
	},
	{
		name: 'AgentHistory',
		key: template(notebook.agentHistory(UID)),
		schema: AgentHistoryRecordSchema,
		summary: 'Native agent conversations private to one notebook and user.',
		mutability: 'cas',
		owner: 'NotebookAgentHistory',
		tag: 'notebook',
	},
	{
		name: 'FsSnapshot',
		key: notebook.fsSnapshot,
		schema: FsSnapshotSchema,
		summary: 'Pointer to the notebook’s current provider-native filesystem snapshot.',
		mutability: 'last-writer-wins',
		tag: 'notebook',
	},
	{
		name: 'SyncTokenRecord',
		key: notebook.integrationSyncToken,
		schema: SyncTokenRecordSchema,
		summary: 'Hashed push-sync token for a git-synced notebook.',
		mutability: 'last-writer-wins',
		tag: 'notebook',
	},
	{
		name: 'JobDefinition',
		key: job.head,
		schema: JobDefinitionSchema,
		summary: 'Notebook job definition head: schedule, parameters, retry and timeout policy.',
		mutability: 'cas',
		owner: 'JobsService',
		tag: 'job',
	},
	{
		name: 'JobOccurrence',
		key: job.occurrence('{occurrence_key}'),
		schema: JobOccurrenceSchema,
		summary: 'Immutable scheduled-fire claim (create-if-absent) naming the run it produced.',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'ProjectRunIndex',
		key: `${project.runIndexPrefix}{reverse_ulid}.json`,
		schema: ProjectRunIndexSchema,
		summary:
			'Rebuildable newest-first run locator. Tags, state and authorization remain in authoritative records.',
		tag: 'job',
		mutability: 'immutable',
		owner: 'JobRunService',
	},
	{
		name: 'JobRun',
		key: jobRun.record,
		schema: JobRunSchema,
		summary: 'Job run record: CAS-managed status transitions; terminal runs are never rewritten.',
		mutability: 'cas',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobCaptureUpload',
		key: paths.jobCaptureUpload('{upload_id}'),
		schema: JobCaptureUploadSchema,
		summary: 'Cleanup marker for a private recording PUT that can outlive its job or project.',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobCaptureCleanupCursor',
		key: paths.jobCaptureCleanupCursor,
		schema: CursorSchema,
		summary: 'Position of the bounded sweep of unfinished job capture uploads.',
		mutability: 'cas',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobCaptureOrphanCursor',
		key: paths.jobCaptureOrphanCursor,
		schema: CursorSchema,
		summary: 'Position of the bounded scan for late recordings after upload markers expire.',
		mutability: 'cas',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobRunMarker',
		key: paths.jobRunMarker(PID, RUN_ID),
		schema: JobRunMarkerSchema,
		summary: 'Active-run marker: exists only while a run is non-terminal.',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'IntegrationAdmissions',
		key: project.integrationAdmissions,
		schema: IntegrationAdmissionsSchema,
		summary: 'Reservations for concurrent integration creates in this scope.',
		mutability: 'cas',
		owner: 'ProjectIntegrationsStore',
		tag: 'integration',
	},
	{
		name: 'IntegrationRecord',
		key: projectIntegration.head,
		schema: IntegrationRecordSchema,
		summary: 'Project integration head: kind, name, enabled, current_version pointer.',
		mutability: 'cas',
		owner: 'ProjectIntegrationsStore',
		tag: 'integration',
	},
	{
		name: 'IntegrationVersionRecord',
		key: integrationVersionTemplate(projectIntegration.version(0)),
		schema: IntegrationVersionRecordSchema,
		summary:
			'Immutable integration config revision (secret fields stored as managed envelopes or external references).',
		mutability: 'immutable',
		tag: 'integration',
	},
	{
		name: 'IntegrationAdmissions',
		key: paths.orgIntegrationAdmissions,
		schema: IntegrationAdmissionsSchema,
		summary: 'Reservations for concurrent integration creates in this scope.',
		mutability: 'cas',
		owner: 'OrgIntegrationsStore',
		tag: 'integration',
	},
	{
		name: 'IntegrationRecord',
		key: orgIntegration.head,
		schema: IntegrationRecordSchema,
		summary: 'Org integration head, inherited by every project.',
		mutability: 'cas',
		owner: 'OrgIntegrationsStore',
		tag: 'integration',
	},
	{
		name: 'IntegrationVersionRecord',
		key: integrationVersionTemplate(orgIntegration.version(0)),
		schema: IntegrationVersionRecordSchema,
		summary: 'Immutable org integration config revision.',
		mutability: 'immutable',
		tag: 'integration',
	},
	{
		name: 'SessionIndex',
		key: template(paths.sessionIndexForUser(UID)),
		schema: SessionIndexSchema,
		summary: 'Per-user session references, validated before cap ranking.',
		mutability: 'cas',
		owner: 'SessionService',
		tag: 'session',
	},
	{
		name: 'Session',
		key: paths.session(PID, SID),
		schema: SessionSchema,
		summary: 'Session lifecycle record, partitioned by project.',
		mutability: 'cas',
		owner: 'SessionService',
		tag: 'session',
	},
	{
		name: 'VersionPruneCutoff',
		key: paths.versionPruneCutoff(PID, NID),
		schema: VersionPruneCutoffSchema,
		summary: 'Monotonic boundary that closes old versions to newly created sessions.',
		mutability: 'cas',
		owner: 'SessionService',
		tag: 'session',
	},
	{
		name: 'WarmPool',
		key: paths.warmPool('{backend}'),
		schema: WarmPoolRecordSchema,
		summary: 'Deployment-wide warm sandbox reservations and session handoffs.',
		mutability: 'cas',
		owner: 'WarmPoolStore',
		tag: 'session',
	},
	{
		name: 'AppPool',
		key: paths.appPool(PID, NID),
		schema: AppPoolSchema,
		summary: 'App sandbox reservations, visit assignments, and visit leases.',
		mutability: 'cas',
		owner: 'AppPoolStore',
		tag: 'session',
	},
	{
		name: 'AppClaim',
		key: paths.appClaim(PID, NID),
		schema: AppClaimSchema,
		summary: 'Per-notebook app-sandbox singleton claim.',
		mutability: 'cas',
		owner: 'SessionService.claimApp/releaseApp',
		tag: 'session',
	},
	{
		name: 'EditorClaim',
		key: paths.editorClaim(PID, NID),
		schema: EditorClaimSchema,
		summary: 'Per-notebook editor claim, including takeover transfer state.',
		mutability: 'cas',
		owner: 'SessionService',
		tag: 'session',
	},
	{
		name: 'NotebookImportPreparation',
		key: notebookImport.preparation,
		schema: NotebookImportPreparationSchema,
		summary: 'Actor and expiry for an immutable uploaded folder snapshot.',
		mutability: 'immutable',
		owner: 'NotebookImportService',
		tag: 'notebook',
	},
	{
		name: 'NotebookImportItem',
		key: notebookImport.item('{entry_hash}'),
		schema: NotebookImportItemSchema,
		summary:
			'Fenced attempts and publication receipt for one imported entrypoint, keyed by the SHA-256 of its path; purged 7 days after the import expires.',
		mutability: 'cas',
		owner: 'NotebookImportService',
		tag: 'notebook',
	},
	{
		name: 'WorkspaceUpload',
		key: `${notebook.base}/uploads/{upload_id}.json`,
		schema: UploadRecordSchema,
		summary:
			'Resumable upload ownership, part checksum reservations and receipts, and publication result.',
		mutability: 'cas',
		owner: 'ResumableUploads',
		tag: 'notebook',
	},
	{
		name: 'WorkspaceUploadIndex',
		key: `${notebook.base}/uploads/index.json`,
		schema: UploadIndexSchema,
		summary: 'Bounded reservations for unfinished uploads.',
		mutability: 'cas',
		owner: 'ResumableUploads',
		tag: 'notebook',
	},
	{
		name: 'ObjectUpload',
		key: `${project.objectUploadsPrefix}{upload_id}.json`,
		schema: UploadRecordSchema,
		summary:
			'Resumable upload ownership, part checksum reservations and receipts, and publication result.',
		mutability: 'cas',
		owner: 'ResumableUploads',
		tag: 'project',
	},
	{
		name: 'ObjectUploadIndex',
		key: `${project.objectUploadsPrefix}index.json`,
		schema: UploadIndexSchema,
		summary: 'Bounded reservations for unfinished uploads.',
		mutability: 'cas',
		owner: 'ResumableUploads',
		tag: 'project',
	},
	{
		name: 'WorkspaceMutationClaim',
		key: paths.project(PID).notebook(NID).workspaceMutationClaim,
		schema: WorkspaceMutationClaimSchema,
		summary: 'Short-lived lease serializing workspace file mutations for one notebook.',
		mutability: 'cas',
		owner: 'NotebookWorkspaceService',
		tag: 'notebook',
	},
	{
		name: 'Identity',
		key: template(paths.identity(UID)),
		schema: IdentitySchema,
		summary: 'User directory record mapping the auth sub to its display identity.',
		mutability: 'cas',
		owner: 'IdentityService',
		tag: 'auth',
	},
	{
		name: 'Token',
		key: paths.token(TID),
		schema: TokenSchema,
		summary: 'Personal access token record (hash only; the secret never lands here).',
		mutability: 'last-writer-wins',
		tag: 'auth',
	},
	{
		name: 'Event',
		key: paths.event('{date}', '{id}'),
		schema: EventSchema,
		summary: 'Append-only audit event.',
		mutability: 'append-only',
		tag: 'ops',
	},
	{
		name: 'MetadataBackendMarker',
		key: METADATA_BACKEND_KEY,
		schema: MetadataBackendMarkerSchema,
		summary:
			'Selects the metadata backend (bucket or PostgreSQL) and its epoch. Always stored in the artifact bucket; hosts refuse to start while it is frozen.',
		mutability: 'cas',
		owner: 'MetadataTransfer',
		tag: 'ops',
	},
	{
		name: 'MigrationState',
		key: paths.migration('{id}'),
		schema: MigrationStateSchema,
		summary: 'Background migration lease, resumable cursor, or permanent completion receipt.',
		mutability: 'cas',
		owner: 'MigrationService',
		tag: 'ops',
	},
	{
		name: 'HostRetryCleanup',
		key: paths.hostRetryCleanup,
		schema: HostRetryCleanupSchema,
		summary: 'Backfill cursor and completion record for the host retry expiry index.',
		mutability: 'cas',
		owner: 'HostRetryStore',
		tag: 'ops',
	},
	{
		name: 'HostRetryExpiry',
		key: paths.hostRetryExpiry('{expires}', '{id}'),
		schema: HostRetryExpirySchema,
		summary: 'Expiry-ordered work item for host receipt compaction.',
		mutability: 'immutable',
		owner: 'HostRetryStore',
		tag: 'ops',
	},
	{
		name: 'HostRetryRecord',
		key: paths.hostRetry('{digest}'),
		schema: HostRetryRecordSchema,
		summary:
			'Shared host mutation claim, runtime binding, and retry receipt. Expired receipts retain a compact CAS head.',
		mutability: 'cas',
		owner: 'HostRetryStore',
		tag: 'ops',
	},
	{
		name: 'EventIdempotencyMarker',
		key: template(paths.eventIdempotency('{date}', '{id}')),
		schema: EventIdempotencyMarkerSchema,
		summary: 'Create-if-absent mapping from a stable idempotency key to one audit event.',
		mutability: 'immutable',
		owner: 'EventService',
		tag: 'ops',
	},
];

export const STORED_OBJECTS = objects.map(withTemplateKey);
const artifactDefinitions: BucketArtifact[] = [
	{
		name: 'WorkspaceUploadPart',
		key: `${notebook.base}/uploads/{upload_id}/parts/{part}`,
		summary: 'Immutable upload part, retained until completion, cancellation, or expiry.',
		mutability: 'immutable',
		owner: 'ResumableUploads',
		tag: 'notebook',
	},
	{
		name: 'ObjectUploadPart',
		key: `${project.objectUploadsPrefix}{upload_id}/parts/{part}`,
		summary: 'Immutable upload part, retained until completion, cancellation, or expiry.',
		mutability: 'immutable',
		owner: 'ResumableUploads',
		tag: 'project',
	},
	{
		name: 'NotebookImportSnapshot',
		key: notebookImport.snapshot,
		summary: 'Uploaded ZIP snapshot reused by notebook import attempts until expiry cleanup.',
		mutability: 'immutable',
		owner: 'NotebookImportService',
		tag: 'notebook',
	},
	{
		name: 'ThumbnailImage',
		key: notebook.thumbnailImage('{image_id}'),
		summary: 'Immutable 960×540 PNG thumbnail.',
		mutability: 'immutable',
		owner: 'ThumbnailService',
		tag: 'notebook',
	},
	{
		name: 'ThumbnailAttempt',
		key: notebook.thumbnailAttempt('{sandbox_id}').replace('%7Bsandbox_id%7D', '{sandbox_id}'),
		summary: 'Create-once shutdown capture attempt with started_at timestamp.',
		mutability: 'immutable',
		owner: 'ThumbnailService',
		tag: 'notebook',
	},
	{
		name: 'DeepLinkIndex',
		key: notebook.deepLinkIndex('{slug}'),
		summary: 'Empty index marker. Lists check ownership against the global slug mapping.',
		mutability: 'immutable',
		owner: 'DeepLinkService',
		tag: 'deep-links',
	},
	{
		name: 'JobDefinitionIndex',
		key: notebook.jobIndex('{created_at}', JOB_ID),
		summary:
			'Empty create-if-absent job index entry. Lexicographic key order is oldest-first by created_at, then job_id.',
		mutability: 'immutable',
		owner: 'JobsService',
		tag: 'job',
	},
	{
		name: 'JobRunIndex',
		key: `${job.runIndexPrefix}{reverse_ulid}.json`,
		summary:
			'Empty create-if-absent run index entry. The complemented ULID makes lexicographic key order newest-first.',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobRunOutputHtml',
		key: jobRun.html,
		summary: 'Write-once rendered notebook output captured by a job run.',
		mutability: 'immutable',
		tag: 'job',
	},
	{
		name: 'JobRunSnapshot',
		key: jobRun.snapshot,
		summary:
			'Private source-bearing final host snapshot (marimohub.job-events.v1 NDJSON, up to 16 MiB).',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobRunEvents',
		key: jobRun.events,
		summary:
			'Private source-bearing ordered host events (marimohub.job-events.v1 NDJSON, up to 16 MiB).',
		mutability: 'immutable',
		owner: 'JobRunService',
		tag: 'job',
	},
	{
		name: 'JobRunLogs',
		key: jobRun.logs,
		summary: 'Write-once stdout+stderr tail of a job run (editor-only via the API).',
		mutability: 'immutable',
		tag: 'job',
	},
	{
		name: 'GitDirectoryFile',
		key: notebook.version(VID).gitFile('{relative_path}'),
		summary: 'Immutable pull-source Git metadata file, addressed relative to `.git`.',
		mutability: 'immutable',
		tag: 'notebook',
	},
];
const ARTIFACTS = artifactDefinitions.map(withTemplateKey);

const pathParams = (key: string) =>
	[...key.matchAll(/\{([a-z_]+)\}/g)].map(([, name]) => ({
		name,
		in: 'path',
		required: true,
		schema: { type: 'string' },
	}));

/**
 * OpenAPI 3.1 description of every JSON object persisted in the bucket, built
 * from the same zod schemas the services parse with. Each object is modeled as
 * a path with a GET (the shape every reader must accept — removing or narrowing
 * a field is breaking) and a PUT (the shape writers produce — a new required
 * field invalidates already-stored objects, so it is breaking too). CI diffs
 * the committed rendering against main with oasdiff.
 */
export function buildBucketSpec(): Record<string, unknown> {
	const specPaths: Record<string, unknown> = {};
	const schemas: Record<string, unknown> = {};

	for (const obj of STORED_OBJECTS) {
		schemas[obj.name] ??= jsonSchema(obj.schema);
		const ref = { $ref: `#/components/schemas/${obj.name}` };
		const opSuffix = obj.key
			.replaceAll(/\{[a-z_]+\}/g, '')
			.replaceAll(/[^a-zA-Z0-9]+/g, '_')
			.replaceAll(/^_+|_+$/g, '');
		specPaths[`/${obj.key}`] = {
			summary: obj.summary,
			parameters: pathParams(obj.key),
			'x-mutability': obj.mutability,
			...(obj.owner ? { 'x-owner': obj.owner } : {}),
			...(obj.secretPaths ? { 'x-secret-paths': obj.secretPaths } : {}),
			get: {
				operationId: `read_${opSuffix}`,
				summary: `Read ${obj.name}`,
				tags: [obj.tag],
				responses: {
					'200': {
						description: 'The stored object.',
						content: { 'application/json': { schema: ref } },
					},
				},
			},
			put: {
				operationId: `write_${opSuffix}`,
				summary: `Write ${obj.name}`,
				tags: [obj.tag],
				requestBody: {
					required: true,
					content: { 'application/json': { schema: ref } },
				},
				responses: { '204': { description: 'Stored.' } },
			},
		};
	}

	for (const artifact of ARTIFACTS) {
		const opSuffix = artifact.key
			.replaceAll(/\{[a-z_]+\}/g, '')
			.replaceAll(/[^a-zA-Z0-9]+/g, '_')
			.replaceAll(/^_+|_+$/g, '');
		const content = {
			'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
		};
		specPaths[`/${artifact.key}`] = {
			summary: artifact.summary,
			parameters: pathParams(artifact.key),
			'x-mutability': artifact.mutability,
			...(artifact.owner ? { 'x-owner': artifact.owner } : {}),
			get: {
				operationId: `read_${opSuffix}`,
				summary: `Read ${artifact.name}`,
				tags: [artifact.tag],
				responses: { '200': { description: 'The stored artifact.', content } },
			},
			put: {
				operationId: `write_${opSuffix}`,
				summary: `Write ${artifact.name}`,
				tags: [artifact.tag],
				requestBody: { required: true, content },
				responses: { '204': { description: 'Stored.' } },
			},
		};
	}

	return {
		openapi: '3.1.0',
		info: {
			title: 'marimohub bucket objects',
			version: '1.0.0',
			description: [
				'Machine-checkable description of every JSON object marimohub persists in',
				'its storage bucket plus artifact families with contractual storage',
				'semantics, generated from the zod schemas in',
				'`packages/core/src/schema.ts` and the key templates in',
				'`packages/core/src/paths.ts`. This is not an HTTP API: paths are bucket',
				'key templates, GET models what readers must accept, PUT models what',
				'writers produce. `x-mutability`/`x-owner` mirror the write-ownership',
				'invariants in AGENTS.md and development_docs/bucket_spec.md.',
				'',
				'Deliberately excluded (no zod schema; internal operational records or',
				'other non-JSON artifacts): idempotency records, integration name claims,',
				'reconcile orphan markers, sandbox diagnostic leases, advisory locks, and',
				'version/workspace file',
				'artifacts (notebook.py, pyproject.toml, notebook.html, version session.json,',
				'README.md, workspace files). Pull-source Git metadata and job run outputs',
				'are included because their immutable, scoped locations are part of a',
				'contract (the sync contract and the run-history API respectively).',
			].join('\n'),
		},
		tags: [
			{ name: 'catalog', description: 'Catalog pointer and snapshots (`_system/`)' },
			{ name: 'project', description: 'Per-project records (`projects/{pid}/`)' },
			{ name: 'notebook', description: 'Per-notebook records' },
			{
				name: 'search',
				description: 'Derived search indexes, resumable crawls, and deletion fences',
			},
			{ name: 'deep-links', description: 'Global app aliases and notebook-local indexes' },
			{ name: 'integration', description: 'Project- and org-scoped integration records' },
			{ name: 'session', description: 'Session records and sandbox claims' },
			{ name: 'job', description: 'Notebook job definitions, runs, and active-run markers' },
			{ name: 'auth', description: 'Identities and personal access tokens' },
			{ name: 'ops', description: 'Operational records' },
		],
		paths: specPaths,
		components: { schemas },
	};
}
