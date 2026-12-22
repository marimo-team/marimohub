export { ProvisionAttempt, startupFailure } from './runtime/lifecycleMetrics';
export { admissionCaps, assertAdmissionRank, EditorClaimLostError } from './runtime/admission';
import type { HubStorage } from '../ports/metadata';
export { SourceControlAccountService } from './identity/SourceControlAccountService';
import { MigrationService } from './catalog/MigrationService';
import {
	backgroundMigrations,
	retiredMigrations,
	SESSION_INDEX_MIGRATION,
} from './catalog/migrations';
export { MigrationService } from './catalog/MigrationService';
export type {
	BackgroundMigration,
	MigrationContext,
	MigrationBatch,
} from './catalog/MigrationService';
import type { BackgroundWork } from '../ports/backgroundWork';
import { NotebookMoveService } from './content/NotebookMoveService';
export { NotebookMoveService } from './content/NotebookMoveService';
export type { NotebookMoveContext } from './content/NotebookMoveService';
import type { WorkspaceLimits } from '../integrations/remoteWorkspace';
import { NotebookPreviewService } from './content/NotebookPreviewService';
import { previewKey } from './content/notebookPreviews';
import type { NotebookPreview } from './content/notebookPreviews';
import type { GitProviderHosts } from '../integrations/gitRepo';
import type { Bucket, BucketObject } from '../ports/bucket';
import { noopMetrics } from '../ports/metrics';
import type { Metrics } from '../ports/metrics';
import type { JobId, NotebookId, ProjectId, ProposalId, RunId, SessionId, UserId } from '../ids';
import { SingleFlight } from '../cache';
import { paths } from '../paths';
import { traced } from '../tracing';
import type { AttrExtractors } from '../tracing';
import { CatalogService } from './catalog/CatalogService';
import { EventService } from './catalog/EventService';
import { IdempotencyService } from './catalog/IdempotencyService';
import { IdentityService } from './identity/IdentityService';
import { MaintenanceService } from './catalog/MaintenanceService';
import { NotebookService } from './content/NotebookService';
import { DeepLinkService } from './content/DeepLinkService';
import { WorkingBranchService } from './content/WorkingBranchService';
import type { SourceControlRegistry } from '../ports/sourceControl';
export { assertActivePublishSession } from './runtime/SessionService';
export { computeChangesDigest } from './content/proposalCapture';
export { inspectPublishRequest } from './content/publishRequestReview';
import { NotebookProposalService } from './content/NotebookProposalService';
import { ProjectService } from './content/ProjectService';
import { HostRetryStore } from './runtime/HostRetryStore';
import { SessionService } from './runtime/SessionService';
import { RuntimeInspectionService } from './runtime/RuntimeInspectionService';
import { JobsService } from './jobs/JobsService';
import { JobRunService } from './jobs/JobRunService';
import { TokenService } from './tokens/TokenService';
import { CliAuthorizationService } from './tokens/CliAuthorizationService';
import { OAuthAuthorizationService } from './oauth/OAuthAuthorizationService';
import { OAuthClientStore } from './oauth/OAuthClientStore';
import { OAuthRateLimitService } from './oauth/OAuthRateLimitService';

export {
	RuntimeInspectionService,
	RuntimeInspectionSchema,
} from './runtime/RuntimeInspectionService';
export { HostRetryStore } from './runtime/HostRetryStore';
export type { HostRetryClaim, HostRetryReply } from './runtime/HostRetryStore';
export { DeepLinkService } from './content/DeepLinkService';
export { CatalogService } from './catalog/CatalogService';
export type { KnownObject } from './catalog/cas';
export type { CatalogRecoverySource, CatalogRecoveryReport } from './catalog/recovery';
export { EventService, MAX_EVENT_RANGE_DAYS } from './catalog/EventService';
export { IdempotencyService } from './catalog/IdempotencyService';
export { SyncedNotebookService } from './content/SyncedNotebookService';
export { IdentityService } from './identity/IdentityService';
export {
	CliAuthorizationService,
	formatCliDeviceUserCode,
	normalizeCliDeviceUserCode,
	parseCliAuthorizationCode,
} from './tokens/CliAuthorizationService';
export type {
	CliDevicePollResult,
	RequestedCliDeviceAuthorization,
} from './tokens/CliAuthorizationService';
export {
	OAUTH_TOKEN_LIFETIME_DAYS_MAX,
	OAuthAuthorizationService,
} from './oauth/OAuthAuthorizationService';
export type { BeginOAuthAuthorizationInput } from './oauth/OAuthAuthorizationService';
export { OAuthClientStore } from './oauth/OAuthClientStore';
export type { OAuthClientRecord, RegisterOAuthClientInput } from './oauth/OAuthClientStore';
export { OAUTH_RATE_LIMITS, OAuthRateLimitService } from './oauth/OAuthRateLimitService';
export type {
	OAuthRateLimitEndpoint,
	OAuthRateLimitServiceOptions,
} from './oauth/OAuthRateLimitService';
export { MaintenanceService } from './catalog/MaintenanceService';
export type { ExpireSnapshotsOptions, PruneEventsOptions } from './catalog/MaintenanceService';
export { MaintenanceLock } from './catalog/MaintenanceLock';
export type { ImportNotebookInput } from './content/NotebookImportService';
export { MAX_VERSIONS, NotebookService } from './content/NotebookService';
export {
	MAX_WORKSPACE_SEARCH_RESULTS,
	NotebookWorkspaceService,
} from './content/NotebookWorkspaceService';
export type {
	WorkspaceFileItem,
	WorkspaceListResult,
	WorkspaceMutationOptions,
} from './content/NotebookWorkspaceService';
export {
	DEFAULT_PROPOSAL_PAYLOAD_RETENTION_MS,
	DEFAULT_PROPOSAL_PAYLOAD_SWEEP_GRACE_MS,
	NotebookProposalService,
} from './content/NotebookProposalService';
export type {
	CaptureProposalInput,
	CaptureProposalResult,
	NotebookProposalRecord,
	PruneExpiredProposalPayloadsOptions,
	PublishProposalChangeRequestInput,
} from './content/NotebookProposalService';
export type { CreateNotebookInput, NotebookDetail } from './content/NotebookService';
export {
	applyGitSourceUpdate,
	assertSyncedSource,
	createGitSource,
	effectiveGitSourceConfig,
	isAtBranchHead,
	providerForRepo,
	sourceDrift,
} from '../integrations/syncedSource';
export type {
	CreateSyncedNotebookInput,
	SourceDrift,
	SyncNotebookInput,
	UpdateSyncedNotebookSourceInput,
} from '../integrations/syncedSource';
export { claimInviteRows, ProjectService } from './content/ProjectService';
export type {
	ClaimedInviteRows,
	InviteIdentityResolver,
	NewMember,
} from './content/ProjectService';
export {
	MAX_PROJECT_ALERT_DESTINATIONS,
	ProjectAlertConfigSchema,
	ProjectAlertStore,
	StoredProjectAlertDestinationSchema,
} from './notifications/ProjectAlertStore';
export type {
	CreateProjectAlertDestinationInput,
	ProjectAlertConfig,
	ProjectAlertDestination,
	ResolvedProjectAlertDestination,
	StoredProjectAlertDestination,
	UpdateProjectAlertDestinationInput,
} from './notifications/ProjectAlertStore';
export { IntegrationInventoryService } from './integrations/IntegrationInventoryService';
export { AesGcmSecretCodec } from './secrets/AesGcmSecretCodec';
export type { AesGcmSecretCodecOptions } from './secrets/AesGcmSecretCodec';
export {
	assertValidEnvironmentName,
	AWS_CONTAINER_CREDENTIAL_ENV,
	STATIC_AWS_CREDENTIAL_ENV,
	WEB_IDENTITY_AWS_CREDENTIAL_ENV,
} from './integrations/environmentName';
export {
	MAX_INTEGRATIONS_PER_SCOPE,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
} from './integrations/ProjectIntegrationsStore';
export type {
	IntegrationQueryGate,
	IntegrationsStoreOptions,
} from './integrations/ProjectIntegrationsStore';
export type {
	ChatMcpServer,
	ChatTraceDestination,
	IntegrationTestOptions,
	OrgIntegrationsService,
	ProjectIntegrationsService,
	ResolvedAgentContext,
} from './integrations/contracts';
export {
	assertValidDataQuerySql,
	DataQueryService,
	DataQueryUserError,
	MAX_DATA_QUERY_SQL_BYTES,
} from './integrations/data-query';
export type {
	DataQueryConnection,
	DataQueryEngine,
	DuckDBDataQueryPlan,
	DataQueryExecution,
	DataQueryExecutorFactory,
	DataQueryInput,
	DataQueryPlan,
	PostgresDataQueryPlan,
	DataQueryResult,
	DataQueryServiceOptions,
	DataQueryStatement,
	DisposableDataQueryExecutor,
} from './integrations/data-query';
export {
	DataPreviewService,
	DuckDBWasmDataPreview,
	SandboxDataPreview,
	sqlIdentifier,
	sqlLiteral,
} from './integrations/data-preview';
export type {
	DataPreviewServiceOptions,
	DuckDBPreviewProgram,
	DuckDBPreviewParameter,
	DuckDBPreviewStatement,
	DuckDBHttpAccess,
	DuckDBS3StorageAccess,
	DuckDBWasmDataPreviewOptions,
	DuckDBWasmRuntime,
	DuckDBWasmRuntimeFactory,
	PreviewProgramAvailability,
	PreviewProgramInput,
	PreviewPrograms,
	PythonPreviewProgram,
	SandboxDataPreviewOptions,
} from './integrations/data-preview';
export { IntegrationRegistry } from './integrations/registry';
export { isIpAddressHost, isValidS3Bucket } from './integrations/kinds/common';
export { defineIntegration, envSegment } from './integrations/sdk';
export type {
	DatabaseBrowseDefinition,
	IntegrationDefinition,
	RenderInput,
	RenderOutput,
} from './integrations/sdk';
export { SECRET_MARK, SecretReplacement, zSecret } from './integrations/secretFields';
export {
	assertValidIntegrationName,
	INTEGRATIONS_DIR,
	INTEGRATIONS_DIR_ENV,
} from './integrations/bundle';
export {
	athena,
	azureBlob,
	bigquery,
	googleSheets,
	clickhouse,
	customEnv,
	databricks,
	defaultRegistry,
	ducklake,
	duckdbHttp,
	gcs,
	huggingFace,
	icebergBigQuery,
	icebergDynamoDb,
	icebergGlue,
	icebergHive,
	icebergRest,
	icebergSql,
	mongodb,
	motherduck,
	mysql,
	postgres,
	pyspark,
	redshift,
	s3,
	snowflake,
	sqlserver,
	trino,
	wandb,
} from './integrations/kinds';
export { ReconciliationService } from './runtime/ReconciliationService';
export type { ActiveSandboxSource, ReconcileResult } from './runtime/ReconciliationService';
export { SandboxDiagnosticLease } from './runtime/SandboxDiagnosticLease';
export { kernelActiveConnections } from './runtime/kernelActiveConnections';
export type { ConnectionProbe } from './runtime/kernelActiveConnections';
export { SessionLifecycleService } from './runtime/sessionLifecycle';
export { sessionOwner } from './runtime/sessionOwner';
export { reconnectSessionSandbox, sessionSandbox } from './runtime/sessionSandbox';
export type { SessionLifecycleConfig, SweepResult } from './runtime/sessionLifecycle';
export {
	bearerToken,
	hashPatSecret,
	isPatRequest,
	isPersonalAccessToken,
	PAT_PREFIX,
	TokenService,
} from './tokens/TokenService';
export type { CreatedToken, CreateTokenInput } from './tokens/TokenService';
export { composeAuthenticators } from './tokens/composeAuthenticators';
export {
	ServiceAccountCredentials,
	ServiceAccountsConfigSchema,
	generateServiceAccountToken,
} from './tokens/ServiceAccountCredentials';
export type { ServiceAccountsConfig } from './tokens/ServiceAccountCredentials';
export { listAllKeys, readStoredObjects } from './catalog/storage';
export {
	acquireSingletonClaim,
	mutateObject,
	mutateObjectWithOutcome,
	putIfAbsent,
	releaseSingletonClaim,
	withCasRetry,
	type CasRetryOptions,
	type CasWriter,
	type ObjectMutationOutcome,
} from './catalog/cas';
export {
	createWorkspaceLoadStrategies,
	DEFAULT_SANDBOX_STARTUP_TIMEOUT_MS,
	SandboxProvisioner,
} from './runtime/SandboxProvisioner';
export type {
	BootOptions,
	BootedSandbox,
	WorkspacePrefetch,
	BucketConfig,
	PreparedSandbox,
	ProvisionOptions,
	ProvisionResult,
	WorkspaceLoadContext,
	WorkspaceLoadStrategies,
	WorkspaceLoadStrategy,
} from './runtime/SandboxProvisioner';
export { captureWorkspace, restoreWorkspace } from './runtime/sandboxFiles';
export {
	pullSourceGitOptions,
	pullSourceRootPath,
	sandboxWorkspaceLayout,
} from './runtime/workspaceLayout';
export type { SandboxWorkspaceLayout } from './runtime/workspaceLayout';
export { ProxyExposure, SubdomainExposure } from './runtime/sandboxExposure';
export {
	ACTIVE_STATUSES,
	isTerminal,
	MODE_POLICY,
	nextStatus,
	PRESENT_STATUSES,
	type SessionEvent,
	sessionMode,
	type SessionModePolicy,
	sessionModePolicy,
	sessionPersistsEdits,
	TERMINAL_STATUSES,
} from './runtime/sessionState';
export {
	canStartSessionMode,
	type SessionAction,
	type SessionActor,
	sessionCan,
	isPersonalOAuthCredential,
	sessionGrants,
} from './runtime/sessionAuthz';
export { AuthorizationService } from './authorization/AuthorizationService';
export { LocalResourceConstraintPolicy } from './authorization/LocalResourceConstraintPolicy';
export type {
	AuthorizationDecision,
	AuthorizationDenialCategory,
	AuthorizationPolicy,
	AuthorizationResource,
	AuthorizationSubject,
	NotebookLabelOverride,
	ResourceSecurityPolicy,
	SessionAdmissionRecord,
} from './authorization/AuthorizationService';
export {
	ACTION_RULES,
	AUTHORIZATION_ACTIONS,
	DEPLOYMENT_ACTIONS,
	PROJECT_ACTIONS,
	projectActionMinRole,
	SESSION_ACTIONS,
} from './authorization/actions';
export type {
	AuthorizationAction,
	DeploymentAction,
	ProjectAction,
	SessionScopedAction,
} from './authorization/actions';
export { signProxyToken, verifyProxyToken } from './runtime/proxyToken';
export { matchingStarterPage, renderEditorPage } from './runtime/editorPage';
export {
	editorPageGrantCookie,
	editorPageGrantFromCookies,
	signEditorPageGrant,
	verifyEditorPageGrant,
} from './runtime/editorPageGrant';
export { currentPublication } from './content/localPublication';
export type { EditorPage } from './runtime/editorPage';
export { createKernelAuthToken, KERNEL_AUTH_TOKEN_FILE } from './runtime/kernelAuth';
export {
	buildSandboxContext,
	SANDBOX_CONTEXT_COMMAND_MARKER,
	sandboxContextPath,
	sandboxContextFile,
	writeSandboxContext,
} from './runtime/sandboxContext';
export type { SandboxContext, SandboxContextInput } from './runtime/sandboxContext';
export { effectivePersistenceMode } from './runtime/sessionPersistence';
export type { PersistenceMode } from './runtime/sessionPersistence';
export * from './runtime/sandboxEnvironment';
export { kernelBasePathFromUrl, localKernelBasePath } from './runtime/sandboxExposure';
export { resolveBaseImage, resolveImageOverride } from './runtime/resolveBaseImage';
export {
	resolveComputeProfile,
	storedComputeProfile,
	toComputeResourceRecord,
} from './runtime/resolveComputeProfile';
export type { ComputeProfileConfig, ResolvedComputeProfile } from './runtime/resolveComputeProfile';
export { resolveLaunchStrategyForSession } from './runtime/launchStrategy';
export type { ResolvedLaunchStrategy } from './runtime/launchStrategy';
export { resolveNotebookLaunchSource } from './runtime/notebookLaunchSource';
export { buildMarimoLaunch } from './runtime/marimoLaunch';
export type { MarimoLaunchMode, MarimoLaunchStrategyName } from './runtime/marimoLaunch';
export { executeInActiveKernel, KernelDiscoveryTimeoutError } from './runtime/activeKernel';
export { bootstrapKernel } from './runtime/kernelBootstrap';
export type { KernelBootstrapResult } from './runtime/kernelBootstrap';
export { probeKernelLiveness } from './runtime/kernelProbe';
export type { KernelLiveness, KernelProbe, KernelProbeOptions } from './runtime/kernelProbe';
export {
	executeInKernel,
	kernelBaseUrl,
	KernelHttpError,
	listKernelSessions,
	parseSseStream,
} from './runtime/kernelExecute';
export type {
	KernelExecuteResult,
	KernelOutput,
	KernelSession,
	SseEvent,
} from './runtime/kernelExecute';
export { runPreflight } from './runtime/preflight';
export type {
	CheckOutcome,
	CheckResult,
	CheckStatus,
	PreflightCheck,
	PreflightReport,
	RunPreflightOptions,
} from './runtime/preflight';
export { WorkloadIdentityIssuer } from './identity/WorkloadIdentityIssuer';
export type { WifClaims, JwksKey } from './identity/WorkloadIdentityIssuer';
export { s3CredsToEnv, s3TargetEnv } from './identity/s3CredsEnv';
export {
	containerCredentialsEnv,
	validateWifCredentialsUrl,
	wifCredentialsDeadline,
	mintWifCredentialsToken,
	toContainerCredentialsResponse,
	verifyWifCredentialsToken,
	wifCredentialsSubject,
} from './identity/containerCredentials';
export type {
	WifCredentialsSubject,
	WifCredentialsTokenClaims,
} from './identity/containerCredentials';
export { sessionCredentialSubject, sessionCredentialDeadline } from './identity/sessionCredential';
export type { SessionCredentialSubject } from './identity/sessionCredential';
export {
	githubTokenEnv,
	mintGitHubTokenCredential,
	validateGitHubTokenUrl,
	verifyGitHubTokenCredential,
} from './identity/githubTokenCredential';
export type { GitHubTokenCredentialClaims } from './identity/githubTokenCredential';
export {
	exchangeFederatedStorageCredentials,
	exchangeFederatedStorageEnv,
	projectSubject,
} from './identity/federation';
export {
	aiModelChoices,
	buildMarimoAiToml,
	marimoAiContributor,
	mintAiSessionToken,
	verifyAiSessionToken,
	MARIMOHUB_AI_PROVIDER,
} from './ai/aiSessionConfig';
export type { AiSessionConfig, AiTokenClaims } from './ai/aiSessionConfig';
export { isAnthropicBedrockModel } from './ai/bedrockModels';
export {
	assembleMarimoToml,
	parseMarimoToml,
	marimoConfigToSessionEnv,
	marimoBrandDisplay,
	marimoNotebookDefaults,
	marimoSharingDisabled,
} from './marimoConfig';
export type { MarimoConfigContributor } from './marimoConfig';
export {
	captureFilesystemSnapshot,
	createOrRestoreSandbox,
	reapFilesystemSnapshots,
	resolveRestoreSnapshot,
} from './content/filesystemSnapshots';
export {
	isPastAuthorizationDeadline,
	SessionService,
	validateAnonymousApp,
	type InitiatorLimits,
	type SessionStartupStatus,
	sessionWorkspaceDir,
} from './runtime/SessionService';
export { captureThumbnail } from './runtime/captureThumbnail';
export {
	RECLAIM_BLOCKED_REASONS,
	SessionRetirer,
	TakeoverRetirementError,
} from './runtime/SessionRetirer';
export type {
	ReclaimBlockedReason,
	ReclaimOutcome,
	SessionRetirerDeps,
} from './runtime/SessionRetirer';
export * from './runtime/surfaces';

// Attribute allowlists for the traced wrappers below: stable identifiers and
// bucket keys only — never raw arguments, which can carry secrets (the PAT
// bearer in TokenService.verify, emails in IdentityService.getByEmail/search,
// notebook content).
const project = (id: ProjectId) => ({ 'marimohub.project_id': id });
const user = (id: UserId) => ({ 'marimohub.user_id': id });
const notebook = (projectId: ProjectId, notebookId: NotebookId) => ({
	...project(projectId),
	'marimohub.notebook_id': notebookId,
});
const job = (projectId: ProjectId, notebookId: NotebookId, jobId: JobId) => ({
	...notebook(projectId, notebookId),
	'marimohub.job_id': jobId,
});
const run = (projectId: ProjectId, notebookId: NotebookId, jobId: JobId, runId: RunId) => ({
	...job(projectId, notebookId, jobId),
	'marimohub.run_id': runId,
});
const proposal = (projectId: ProjectId, notebookId: NotebookId, proposalId: ProposalId) => ({
	...notebook(projectId, notebookId),
	'marimohub.proposal_id': proposalId,
});
const preview = (pid: ProjectId, nid: NotebookId, id: string) => ({
	...notebook(pid, nid),
	'marimohub.preview_id': id,
	'bucket.key': previewKey(pid, nid, id),
});
const previewRecord = (record: Pick<NotebookPreview, 'project_id' | 'notebook_id' | 'id'>) =>
	preview(record.project_id, record.notebook_id, record.id);
const session = (projectId: ProjectId, id: SessionId) => ({
	...project(projectId),
	'marimohub.session_id': id,
});
const bucketKey = (key: string | string[]) => ({ 'bucket.key': key });
const scope = (scope: string) => ({ 'marimohub.scope': scope });

const bucketAttrs: AttrExtractors<Bucket> = {
	get: bucketKey,
	head: bucketKey,
	put: bucketKey,
	delete: bucketKey,
	list: (options) => ({ 'bucket.prefix': options?.prefix }),
};

export interface CreateServicesOptions {
	backgroundWork?: BackgroundWork;
	htmlSnapshots?: boolean;
	workspaceLimits?: WorkspaceLimits;
	repositoryHosts?: GitProviderHosts;
	sourceControl?: SourceControlRegistry;
	/**
	 * Wrap the bucket and every service in OTEL spans (one per method call).
	 * Enable only when a global tracer provider is registered — otherwise the
	 * wrappers pay Proxy overhead to produce non-recording spans.
	 */
	tracing?: boolean;
}

/**
 * Compose the domain services over a bucket. `metrics` is optional and defaults
 * to a no-op, so tests and library-mode callers are unaffected; entrypoints pass
 * a real emitter (e.g. the wide-event logger) to light up observability.
 */
export function createServices(
	storage: Bucket | HubStorage,
	metrics: Metrics = noopMetrics,
	options?: CreateServicesOptions,
) {
	const rawBucket = 'logicalBucket' in storage ? storage.logicalBucket : storage;
	const wrap = <T extends object>(name: string, service: T, attrs?: AttrExtractors<T>): T =>
		options?.tracing ? traced(name, service, attrs) : service;

	// Wrapped as constructed, so cross-service calls (NotebookService →
	// CatalogService → Bucket) are traced too.
	const bucket = wrap('Bucket', rawBucket, bucketAttrs);
	const metadata =
		!('logicalBucket' in storage) || storage.metadata === rawBucket
			? bucket
			: wrap('MetadataStore', storage.metadata, bucketAttrs);
	const events = wrap('EventService', new EventService(metadata), {
		append: (event) => ({ 'marimohub.event': event.event, ...user(event.actor) }),
		getEvents: (date) => ({ 'marimohub.date': date }),
	});
	const catalog = wrap(
		'CatalogService',
		new CatalogService(
			bucket,
			metrics,
			events,
			undefined,
			undefined,
			rawBucket,
			options?.backgroundWork,
		),
		{
			initialize: user,
		},
	);
	const identities = wrap('IdentityService', new IdentityService(metadata), {
		get: user,
		isSuspended: user,
		setSuspension: user,
	});
	const deepLinks = wrap('DeepLinkService', new DeepLinkService(metadata, metrics));
	const projects = wrap(
		'ProjectService',
		new ProjectService(
			bucket,
			catalog,
			metrics,
			(emails) => identities.getUniqueByEmails(emails),
			deepLinks,
		),
		{
			getProject: project,
			findProject: project,
			updateProject: project,
			deleteProject: project,
			hardDeleteProject: project,
			addMember: project,
			updateMemberRole: project,
			removeMember: project,
			claimPendingInvites: () => ({}),
		},
	);
	const sessions = wrap(
		'SessionService',
		new SessionService(
			metadata,
			metrics,
			undefined,
			(): boolean => migrations.isComplete(SESSION_INDEX_MIGRATION),
			'logicalBucket' in storage ? storage.sessions : undefined,
			'logicalBucket' in storage ? storage.transactions : undefined,
		),
		{
			createSession: (input) => ({
				...notebook(input.project_id, input.notebook_id),
				...user(input.user_id),
			}),
			getSession: session,
			setRunning: session,
			extendExpiry: session,
			markSnapshotted: session,
			markSandboxReclaimed: session,
			heartbeat: session,
			beginTerminating: session,
			markTerminated: session,
			terminate: session,
			markFailed: session,
			listSessions: (notebookId) => ({ 'marimohub.notebook_id': notebookId }),
			listActiveByProject: project,
			advanceVersionPruneCutoff: notebook,
			listProtectedVersionIds: notebook,
			countActiveAppsForProject: project,
			listActiveAppsForProject: project,
			countActiveForUser: user,
		},
	);
	const runtimeInspection = wrap(
		'RuntimeInspectionService',
		new RuntimeInspectionService(bucket, sessions, catalog),
	);
	const notebooks = wrap(
		'NotebookService',
		new NotebookService(
			bucket,
			catalog,
			metrics,
			sessions,
			deepLinks,
			options?.repositoryHosts,
			options?.workspaceLimits,
			options?.backgroundWork,
			options?.htmlSnapshots,
		),
		{
			listNotebooks: project,
			createNotebook: project,
			getNotebook: notebook,
			getNotebookContent: notebook,
			duplicateNotebook: notebook,
			updateNotebook: notebook,
			restoreVersion: notebook,
			commitSession: notebook,
			deleteNotebook: notebook,
			hardDeleteNotebook: notebook,
			listVersions: notebook,
			getVersion: notebook,
			getLatestHtmlSnapshot: notebook,
			getFsSnapshot: notebook,
			setFsSnapshot: notebook,
		},
	);
	const proposals = wrap(
		'NotebookProposalService',
		new NotebookProposalService(bucket, metrics, options?.sourceControl),
		{
			captureProposal: (input) => notebook(input.projectId, input.notebookId),
			captureProposalWithOutcome: (input) => notebook(input.projectId, input.notebookId),
			getProposal: proposal,
			getReusableProposal: proposal,
			publishChangeRequest: (input) =>
				proposal(input.projectId, input.notebookId, input.proposalId),
			pruneExpiredPayloads: () => ({}),
		},
	);
	const tokens = wrap('TokenService', new TokenService(metadata, identities), {
		list: user,
		revoke: (userId, tokenId) => ({ ...user(userId), 'marimohub.token_id': tokenId }),
	});
	const cliAuthorizations = wrap(
		'CliAuthorizationService',
		new CliAuthorizationService(metadata, tokens),
	);
	const oauthClients = wrap('OAuthClientStore', new OAuthClientStore(metadata));
	const oauthAuthorizations = wrap(
		'OAuthAuthorizationService',
		new OAuthAuthorizationService(metadata, tokens),
	);
	const oauthRateLimits = wrap('OAuthRateLimitService', new OAuthRateLimitService(metadata));
	const jobs = wrap(
		'JobsService',
		new JobsService(bucket, catalog, options?.backgroundWork, metrics),
		{
			listJobs: notebook,
			listJobsPage: notebook,
			createJob: notebook,
			getJob: job,
			updateJob: job,
			beginDelete: job,
			finishDelete: job,
		},
	);
	const jobRuns = wrap('JobRunService', new JobRunService(bucket, metrics), {
		getRun: run,
		runExists: run,
		listRuns: job,
		listRunsPage: job,
		scanRunsPage: job,
	});
	const maintenance = wrap('MaintenanceService', new MaintenanceService(bucket, metrics));
	const idempotency = wrap('IdempotencyService', new IdempotencyService(metadata), {
		lookup: scope,
		record: scope,
	});
	const previews = wrap('NotebookPreviewService', new NotebookPreviewService(bucket, notebooks), {
		get: preview,
		projectRecords: (pid, nid) => (nid ? notebook(pid, nid) : project(pid)),
		list: notebook,
		source: notebook,
		create: notebook,
		prepare: previewRecord,
		reapAdmissions: previewRecord,
		reserveAdmission: previewRecord,
		releaseAdmission: previewRecord,
		commitAdmission: previewRecord,
		retire: previewRecord,
		cleanup: previewRecord,
		prune: previewRecord,
	});

	const migrations = wrap(
		'MigrationService',
		new MigrationService(
			bucket,
			backgroundMigrations(bucket, projects, sessions, jobRuns),
			retiredMigrations,
		),
	);

	return {
		catalog,
		events,
		projects,
		notebooks,
		proposals,
		previews,
		workingBranches: wrap(
			'WorkingBranchService',
			new WorkingBranchService({
				bucket,
				notebooks,
				sessions,
				sourceControl: options?.sourceControl,
			}),
		),
		moves: wrap(
			'NotebookMoveService',
			new NotebookMoveService(bucket, catalog, {
				notebooks,
				sessions,
				jobs,
				jobRuns,
				proposals,
				previews,
				deepLinks,
			}),
			{
				move: (input) => ({
					...notebook(input.source, input.notebookId),
					'marimohub.destination_project_id': input.destination,
				}),
				cancel: (input) => notebook(input.source, input.notebookId),
			},
		),
		sessions,
		runtimeInspection,
		jobs,
		jobRuns,
		deepLinks,
		identities,
		tokens,
		cliAuthorizations,
		oauthClients,
		oauthAuthorizations,
		oauthRateLimits,
		hostRetries: wrap('HostRetryStore', new HostRetryStore(metadata)),
		migrations,
		maintenance,
		idempotency,
	};
}

// Storage resets can remain undetected until this cache expires.
const CATALOG_POPULATED_TTL_MS = 30_000;
// A catalog seen populated never needs seeding again, so later checks only HEAD the pointer:
// a missing pointer is the reset that needs recovery. Comparing ETags instead would re-read
// the whole snapshot after nearly every save.
const populatedCatalogCheckedAt = new WeakMap<Bucket, number>();
// Entries leave on settlement, so these Maps never retain a bucket.
const catalogHeads = new SingleFlight<Bucket, BucketObject | null>();
const catalogPopulatedReads = new SingleFlight<Bucket, boolean>();
const defaultProjectCreations = new SingleFlight<Bucket, void>();

export async function ensureInitialized(
	bucket: Bucket,
	actor: UserId,
	options: { createDefaultProject?: boolean | (() => Promise<boolean>) } = {},
): Promise<void> {
	const seeding = options.createDefaultProject !== false;
	const populatedAt = populatedCatalogCheckedAt.get(bucket);
	const checkedAt = Date.now();
	if (seeding && populatedAt !== undefined && checkedAt - populatedAt < CATALOG_POPULATED_TTL_MS)
		return;
	const exists = await catalogHeads.run(bucket, () => bucket.head(paths.catalog));
	if (exists && !seeding) return;
	if (exists && populatedAt !== undefined) {
		populatedCatalogCheckedAt.set(bucket, checkedAt);
		return;
	}
	if (!exists) populatedCatalogCheckedAt.delete(bucket);

	const services = createServices(bucket);
	// initialize() is atomic (create-if-absent on catalog.json), so concurrent
	// callers converge on a single catalog rather than clobbering one another.
	if (!exists) await services.catalog.initialize(actor);
	if (!seeding) return;

	const populated = await catalogPopulatedReads.run(
		bucket,
		async () => (await services.catalog.getCurrentSnapshot()).projects.length > 0,
	);
	// Empty catalogs must retry authorization for a later caller with project creation access.
	if (populated) {
		populatedCatalogCheckedAt.set(bucket, checkedAt);
		return;
	}
	if (
		typeof options.createDefaultProject === 'function' &&
		!(await options.createDefaultProject())
	) {
		return;
	}
	// A concurrent caller may have seeded the catalog while this caller was authorized.
	if (populatedCatalogCheckedAt.has(bucket)) return;
	// Shares one creation in-process; separate processes can still each seed a project.
	await defaultProjectCreations.run(bucket, async () => {
		await services.projects.createProject(
			{ name: 'My Project', description: 'Default project' },
			actor,
		);
	});
	populatedCatalogCheckedAt.set(bucket, checkedAt);
}

export {
	ThumbnailService,
	ThumbnailRecordSchema,
	ThumbnailMetadataSchema,
} from './content/ThumbnailService';
export { THUMBNAIL_MAX_BYTES, validateThumbnailPng } from './content/thumbnailPng';

export { AppPoolService } from './runtime/AppPoolService';
export { AppPoolStore } from './runtime/AppPoolStore';
export {
	routeApp,
	routeAppRetirement,
	AppPoolSchema,
	AppVisitSchema,
	DEFAULT_APP_POOL_POLICY,
} from './runtime/AppPoolRouter';
export type {
	AppPool,
	AppPoolMember,
	AppPoolPolicy,
	AppVisit,
	AppAdmission,
	AppPoolDecision,
	AppRetirementDecision,
} from './runtime/AppPoolRouter';

export { WarmPoolStore, WarmPoolRecordSchema } from './runtime/WarmPoolStore';
export {
	WarmPoolService,
	WarmPoolClaimExpiredError,
	WARM_POOL_MAX_IDLE_MS,
} from './runtime/WarmPoolService';
export type { WarmPoolConfig, WarmPoolClaim, WarmPoolProfile } from './runtime/WarmPoolService';

export { NotebookPreviewService } from './content/NotebookPreviewService';
export * from './content/notebookPreviews';

export { ResumableUploads, uploadStatus } from './content/ResumableUploads';
export type { UploadRecord } from './content/ResumableUploads';

export * from './content/previewAutomation';
export { WorkingBranchService } from './content/WorkingBranchService';
export type {
	WorkingBranchDependencies,
	SaveWorkingBranchInput,
} from './content/WorkingBranchService';
export {
	WorkingBranchSaveSchema,
	WorkingBranchRecordSchema,
	WorkingBranchChangeRequestSchema,
} from './content/workingBranchRecords';
export type { WorkingBranchSave, WorkingBranchRecord } from './content/workingBranchRecords';

export { MigrationInspectionSchema } from './catalog/migrationInspection';
export { SessionCaptureCoordinator } from './runtime/SessionCaptureCoordinator';
export {
	APP_JOB_CREDENTIAL_REFRESH_WINDOW_MS,
	signAppJobCredential,
	verifyAppJobCredential,
} from './runtime/appJobCredential';
export type { AppJobCredentialClaims } from './runtime/appJobCredential';
export { signSqlInspection, verifySqlInspection } from './integrations/data-query/inspection';
