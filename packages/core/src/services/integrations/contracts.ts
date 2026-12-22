import type { PromiseMemo } from '../../cache';
import type { IntegrationSkill } from './agentSkill';
import type { traceDestination } from './kinds/chatTraces';
import type { z } from 'zod';
import type { mcpServerConfig } from './kinds/mcpServer';
import type { IntegrationId, ProjectId, SessionId, UserId } from '../../ids';
import type {
	ReconcileIntegrationInput,
	IntegrationPrecondition,
	IntegrationReconciliationPlan,
	IntegrationReconciliationResult,
	BrowseCapabilityResult,
	PersonalOAuthProfiles,
	BrowseNamespacesRequest,
	BrowsePage,
	BrowsePageRequest,
	CopyIntegrationOptions,
	CreateIntegrationInput,
	IntegrationDetail,
	IntegrationEntry,
	IntegrationVersionPage,
	IntegrationComparison,
	RestoreCredentials,
	IntegrationVersionPageRequest,
	IntegrationSecretSources,
	KindDescriptor,
	QueryReadinessCheck,
	QueryReadinessRequest,
	SessionRender,
	SessionRenderContext,
	TableSchema,
	TablePreview,
	TablePreviewRequest,
	TestIntegrationRequest,
	TestResult,
	UpdateIntegrationInput,
} from '../../ports/integrations';
import type {
	ObjectUploadRequest,
	ObjectBody,
	ObjectBrowseContext,
	ObjectBucket,
	ObjectDetail,
	ObjectEntry,
	ObjectIdentity,
	ObjectListRequest,
	ObjectOpenRequest,
	ObjectPage,
	ObjectPageRequest,
	ObjectPreview,
	ObjectPreviewRequest,
	ObjectSearchPage,
	ObjectSearchRequest,
	ObjectVersion,
	ObjectVersionRequest,
} from '../../ports/objectBrowser';
import type { PreviewCredentialVars } from './data-preview/programs';
import type { DataQueryResult } from './data-query';

export interface IntegrationTestOptions {
	expectedVersion?: string;
	signal?: AbortSignal;
	/** The caller already charged the first request, even if secret resolution fails. */
	chargeAdditionalRequest?: () => void;
}

export interface IntegrationListOptions {
	/** Share the inherited summaries across projects within one inventory request. */
	readMemo?: PromiseMemo;
	/** Charge the full scope before fetching any heads, including missing or staged ones. */
	reserveHeads?: (count: number) => void;
	/** Per-scope directory budget (1–500), including staged, deleted and headless instances.
	 * Exceeding it throws ResourceExhaustedError before reading instance heads. */
	maxHeads?: number;
	signal?: AbortSignal;
}

export interface ResolvedAgentContext {
	instructions: string;
	skills: IntegrationSkill[];
}

export interface ChatMcpServer {
	scope: 'project' | 'org';
	id: IntegrationId;
	name: string;
	revision: string;
	assertCurrent(): Promise<void>;
	/** Rechecks scope, revision, and endpoint before resolving the server credential. */
	open(allowedEndpoints: readonly string[]): Promise<z.infer<typeof mcpServerConfig>>;
}

export type ChatTraceDestination = ReturnType<typeof traceDestination>;

export interface ChatTraceRecipient {
	id: IntegrationId;
	revision: string;
	open(allowedEndpoints: readonly string[]): Promise<ChatTraceDestination>;
}

export interface IntegrationPublication {
	beforePublish(): Promise<void>;
	onUncertain?(): void;
}

/** Application service for project integrations and inherited organization integrations. */
export interface ProjectIntegrationsService {
	listChatTraceDestinations?(projectId: ProjectId): Promise<ChatTraceRecipient[]>;
	listChatServers?(projectId: ProjectId): Promise<ChatMcpServer[]>;
	resolveAgentContext(projectId: ProjectId): Promise<ResolvedAgentContext>;
	planReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
	): Promise<IntegrationReconciliationPlan>;
	applyReconciliation(
		projectId: ProjectId,
		input: ReconcileIntegrationInput,
		expected: IntegrationPrecondition,
		actor: UserId,
	): Promise<IntegrationReconciliationResult>;
	listKinds(): KindDescriptor[];
	secretSources(): IntegrationSecretSources;
	list(projectId: ProjectId, options?: IntegrationListOptions): Promise<IntegrationEntry[]>;
	get(projectId: ProjectId, id: IntegrationId): Promise<IntegrationDetail>;
	getInheritedAgentDetail(projectId: ProjectId, id: IntegrationId): Promise<IntegrationDetail>;
	create(
		projectId: ProjectId,
		input: CreateIntegrationInput,
		actor: UserId,
		beforePublish?: (id: IntegrationId) => Promise<void>,
	): Promise<IntegrationDetail>;
	update(
		projectId: ProjectId,
		id: IntegrationId,
		input: UpdateIntegrationInput,
		actor: UserId,
		expectedVersion?: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail>;
	/** Returns false when the integration was already absent. */
	delete(projectId: ProjectId, id: IntegrationId, expectedVersion?: string): Promise<boolean>;
	compareVersion(
		projectId: ProjectId,
		id: IntegrationId,
		version: number,
	): Promise<IntegrationComparison>;
	restoreVersion(
		projectId: ProjectId,
		id: IntegrationId,
		version: number,
		credentials: RestoreCredentials,
		actor: UserId,
		expectedVersion: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail>;
	listVersions(
		projectId: ProjectId,
		id: IntegrationId,
		page?: IntegrationVersionPageRequest,
	): Promise<IntegrationVersionPage>;
	test(
		projectId: ProjectId,
		request: TestIntegrationRequest,
		objectContext?: ObjectBrowseContext,
		options?: IntegrationTestOptions,
	): Promise<TestResult>;
	queryReadiness(request: QueryReadinessRequest): QueryReadinessCheck[];
	/**
	 * Read-only catalog browsing. Unlike `get`/`test`, the id resolves
	 * project-first, then the inherited org tier (shadowed org instances read
	 * as absent) — the merged view members already have.
	 */
	browseCapability(
		projectId: ProjectId,
		id: IntegrationId,
		objectContext?: ObjectBrowseContext,
		profiles?: PersonalOAuthProfiles,
	): Promise<BrowseCapabilityResult>;
	browseNamespaces(
		projectId: ProjectId,
		id: IntegrationId,
		request: BrowseNamespacesRequest,
	): Promise<BrowsePage<string[]>>;
	browseTables(
		projectId: ProjectId,
		id: IntegrationId,
		namespace: string[],
		request: BrowsePageRequest,
	): Promise<BrowsePage<string>>;
	browseTableSchema(
		projectId: ProjectId,
		id: IntegrationId,
		namespace: string[],
		table: string,
		request?: Pick<TablePreviewRequest, 'query_user' | 'signal'>,
	): Promise<TableSchema>;
	browseTablePreview(
		projectId: ProjectId,
		id: IntegrationId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		namespace: string[],
		table: string,
		request: TablePreviewRequest,
		credentialVars?: PreviewCredentialVars,
	): Promise<TablePreview>;
	runDataQuery(
		projectId: ProjectId,
		id: IntegrationId,
		principal: { userId: UserId; email: string },
		sessionId: SessionId,
		sql: string,
		signal?: AbortSignal,
	): Promise<DataQueryResult>;
	browseObjectBuckets(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPageRequest,
	): Promise<ObjectPage<ObjectBucket>>;
	browseObjects(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectListRequest,
	): Promise<ObjectPage<ObjectEntry>>;
	searchObjects(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectSearchRequest,
	): Promise<ObjectSearchPage>;
	browseObjectDetail(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectIdentity,
	): Promise<ObjectDetail>;
	browseObjectVersions(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectVersionRequest,
	): Promise<ObjectPage<ObjectVersion>>;
	browseObjectPreview(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectPreviewRequest,
	): Promise<ObjectPreview>;
	putObject?(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectUploadRequest,
	): Promise<void>;
	openObject(
		projectId: ProjectId,
		id: IntegrationId,
		context: ObjectBrowseContext,
		request: ObjectOpenRequest,
	): Promise<ObjectBody>;
	copy(
		sourceProjectId: ProjectId,
		id: IntegrationId,
		targetProjectId: ProjectId,
		options: CopyIntegrationOptions,
		actor: UserId,
		beforePublish?: () => Promise<void>,
	): Promise<IntegrationDetail>;
	/** Renders enabled project and unshadowed organization integrations for one session. */
	resolveForSession(
		projectId: ProjectId,
		context: SessionRenderContext,
	): Promise<SessionRender | undefined>;
}

/** Application service for deployment-wide integrations. */
export interface OrgIntegrationsService {
	listKinds(): KindDescriptor[];
	secretSources(): IntegrationSecretSources;
	list(): Promise<IntegrationEntry[]>;
	get(id: IntegrationId): Promise<IntegrationDetail>;
	create(input: CreateIntegrationInput, actor: UserId): Promise<IntegrationDetail>;
	update(
		id: IntegrationId,
		input: UpdateIntegrationInput,
		actor: UserId,
		expectedVersion?: string,
	): Promise<IntegrationDetail>;
	delete(id: IntegrationId, expectedVersion?: string): Promise<boolean>;
	compareVersion(id: IntegrationId, version: number): Promise<IntegrationComparison>;
	restoreVersion(
		id: IntegrationId,
		version: number,
		credentials: RestoreCredentials,
		actor: UserId,
		expectedVersion: string,
		publication?: IntegrationPublication,
	): Promise<IntegrationDetail>;
	listVersions(
		id: IntegrationId,
		page?: IntegrationVersionPageRequest,
	): Promise<IntegrationVersionPage>;
	test(
		request: TestIntegrationRequest,
		objectContext?: ObjectBrowseContext,
		options?: IntegrationTestOptions,
	): Promise<TestResult>;
	queryReadiness(request: QueryReadinessRequest): QueryReadinessCheck[];
}
