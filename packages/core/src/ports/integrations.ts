import type { ReferenceSecretValue } from '../services/integrations/secretFields';
import type { PersonalOAuthProfiles } from '../services/integrations/personalOAuth';
import type { TempS3Creds } from './credentialBroker';
import type { IntegrationId, RunId, SessionId, UserId } from '../ids';
import type { BrowseSurface, ObjectBrowseCapability } from './objectBrowser';

export type {
	PersonalOAuthProfile,
	PersonalOAuthProfiles,
} from '../services/integrations/personalOAuth';

export type QueryDialect = 'duckdb' | 'postgresql';

export const INTEGRATION_CATEGORIES = [
	'database',
	'catalog',
	'engine',
	'storage',
	'package_registry',
	'other',
] as const;
export type IntegrationCategory = (typeof INTEGRATION_CATEGORIES)[number];

/** Widgets supported by the schema-driven integration form. */
export type FieldWidget =
	| 'text'
	| 'password'
	| 'textarea'
	| 'select'
	| 'toggle'
	| 'number'
	| 'kv-pairs';

/**
 * Cosmetic layer hints keyed by dotted config paths (`auth.clientSecret`).
 * Purely additive to the JSON Schema — a hint must never change what value is
 * stored (that belongs in the schema).
 */
export interface FieldHint {
	widget?: FieldWidget;
	code_language?: 'json' | 'toml';
	code_schema?: 'opencode' | 'claude-settings';
	/** File extensions accepted by the textarea's optional import control. */
	file_accept?: string[];
	placeholder?: string;
	/** Section heading used to group related fields. */
	group?: string;
	order?: number;
	/** Whether the group starts inside the advanced disclosure. */
	advanced?: boolean;
	docs_url?: string;
}

export type UiHints = Record<string, FieldHint>;

/** Vendor brand presentation; cosmetic only. */
export interface KindBrand {
	/** simple-icons slug; omitted when no vendor mark exists. */
	icon?: string;
	/** `#rrggbb`; always present so consumers can tint icon-less fallbacks. */
	color: string;
}

export interface IntegrationSecretReferenceSource {
	backend: string;
	title: string;
	locator_placeholder: string;
	locator_help: string;
	docs_url?: string;
}

export interface IntegrationSecretSources {
	inline: boolean;
	references: IntegrationSecretReferenceSource[];
}

export interface IntegrationDataSupport {
	notebook: boolean;
	personal_sign_in: boolean;
	tables: boolean;
	table_preview: boolean;
	objects: boolean;
	sql: boolean;
}

export function isDataKind({
	data_support: support,
}: Pick<KindDescriptor, 'data_support'>): boolean {
	return support.notebook || support.tables || support.objects || support.sql;
}

/** Serializable kind description used to build integration forms. */
export interface KindDescriptor {
	kind: string;
	title: string;
	description: string;
	category: IntegrationCategory;
	brand: KindBrand;
	schema_version: number;
	/** Form schema derived from the kind's Zod config schema. */
	json_schema: Record<string, unknown>;
	ui_hints: UiHints;
	/** Whether this deployment can run the kind's connectivity probe. */
	supports_test: boolean;
	/** Whether this deployment can browse the kind's catalog metadata. */
	supports_browse: boolean;
	/** Kind-level data operations, independent of deployment adapters and credentials. */
	data_support: IntegrationDataSupport;
	/** Whether the deployment provides the kind's SQL engine. */
	supports_sql: boolean;
	/** Read-only resource models this deployment exposes for the kind. */
	browse_surfaces: BrowseSurface[];
	secret_sources: IntegrationSecretSources;
	/** Informational package requirements for notebook code. */
	requirements: string[];
	/** Present when a second enabled instance in the same group can fail notebook startup. */
	shared_environment?: { group: string; title: string; variables: string };
}

/** Connectivity result whose details must be safe to return to users. */
export interface TestResult {
	ok: boolean;
	latency_ms?: number;
	details?: string;
}

interface CatalogCachePolicy {
	/** Skip caching when upstream shares can change independently of the connection. */
	cacheable?: false;
}

/**
 * One page of read-only catalog metadata. `next_cursor` is the upstream
 * pagination token passed through opaquely; null on the last page.
 */
export interface BrowsePage<T> extends CatalogCachePolicy {
	items: T[];
	next_cursor: string | null;
}

export interface BrowsePageRequest {
	limit: number;
	cursor?: string;
	/** Effective upstream identity for engines that authorize each query. */
	query_user?: string;
	signal?: AbortSignal;
}

export interface BrowseNamespacesRequest extends BrowsePageRequest {
	/** List namespaces nested under this one; absent lists the roots. */
	parent?: string[];
}

export interface TableColumn {
	name: string;
	type: string;
	nullable: boolean;
	comment?: string;
}

export interface TableSchema extends CatalogCachePolicy {
	preview_unavailable_reason?: string;
	columns: TableColumn[];
	/** Partition fields, e.g. `region` or `day(ts)`. */
	partitioning?: string[];
	/** Ready-to-paste notebook code that loads this table via the integration. */
	snippet?: string;
	/** Table root location, e.g. `s3://warehouse/sales/orders`. */
	location?: string;
	/** Table format version (Iceberg: 1, 2, or 3). */
	format_version?: number;
	/** Facts from the table's current snapshot, when the catalog reports one. */
	current_snapshot?: {
		committed_at?: string;
		total_records?: number;
		total_data_size_bytes?: number;
	};
}

/** A bounded, JSON-safe row sample returned by the data browser. */
export interface TablePreview {
	columns: string[];
	rows: unknown[][];
}

export interface TablePreviewRequest {
	allow_warehouse_cost?: boolean;
	limit: number;
	query_user?: string;
	signal?: AbortSignal;
}

/**
 * Whether one stored instance can be browsed from the hub. Kind support alone
 * is not enough: the verdict depends on the instance config (auth method, TLS
 * material) and on the deployment having browsing wired.
 */
export interface BrowseCapabilityResult {
	/** Resolved integration kind for internal dialect and adapter decisions. */
	integration_kind: string;
	blocked?: 'disabled' | 'invalid_connection';
	preview_blocked?: 'missing_preview_runtime' | 'preview_runtime_unavailable';
	personal_oauth_approved?: boolean;
	/** Only an installed S3 adapter using ambient auth can consume a federated retry. */
	can_retry_with_federation?: boolean;
	metadata: boolean;
	/** Whether this instance can preview rows through a guarded adapter or runtime. */
	hub_preview: boolean;
	reason?: string;
	/**
	 * The resolved head's config version and last-write time. Callers that
	 * cache browse results key on BOTH: the version invalidates on config
	 * edits, `updated_at` on head-only writes (a rename changes the snippet an
	 * instance renders without bumping the version). Required — an
	 * implementation that omitted them would let cached results outlive the
	 * state they were computed from. Not exposed over the API.
	 */
	current_version: number;
	updated_at: string;
	surfaces: {
		personal_sign_in?: boolean;
		/** Package names and constraints for kinds with configuration-dependent requirements. */
		notebook_requirements?: string[];
		tables?: { available: boolean; preview: boolean; reason?: string };
		objects?: ObjectBrowseCapability;
		query?: { available: boolean; dialect: QueryDialect; reason?: string };
	};
}

/** The only network path allowed to integration probes; implementations enforce egress policy. */
export interface IntegrationProbe {
	fetch(url: string, init?: ProbeRequestInit): Promise<ProbeResponse>;
	connect(request: ProbeConnectRequest): Promise<void>;
}

export interface ProbeConnectRequest {
	hostname: string;
	port: number;
	tls: boolean;
	signal?: AbortSignal;
}

export interface ProbeRequestInit {
	method?: 'GET' | 'POST';
	headers?: Record<string, string>;
	body?: string;
	signal?: AbortSignal;
}

export interface ProbeResponse {
	ok: boolean;
	status: number;
	headers?: Readonly<Record<string, string>>;
	/** Body parsed as JSON, or `undefined` when it is not JSON (or was truncated). */
	json(): Promise<unknown>;
}

/** Where an integration instance lives. Org instances are deployment-wide and
 *  inherited by every project; a same-name project instance (enabled or not)
 *  shadows the org one, which makes it both the override and the opt-out. */
export type IntegrationScopeKind = 'project' | 'org';

/** List projection that intentionally omits config. */
export interface IntegrationEntry {
	id: IntegrationId;
	kind: string;
	name: string;
	enabled: boolean;
	current_version: number;
	created_by: UserId;
	created_at: string;
	updated_at: string;
	/** The storage tier that owns this integration. */
	scope: IntegrationScopeKind;
	/** Org entries in a project listing only: a same-name project integration shadows this one. */
	shadowed?: boolean;
	/** The config's `ambient_env` switch, for kinds that have one. */
	ambient_env?: boolean;
}

export function hasInheritedSettings(
	entry: Pick<IntegrationEntry, 'kind' | 'enabled' | 'shadowed'>,
) {
	return (
		entry.enabled &&
		!entry.shadowed &&
		(entry.kind === 'agent_context' || entry.kind === 'mcp_server')
	);
}

/** Detail projection whose secret fields are always redacted. */
export interface IntegrationDetail extends IntegrationEntry {
	config: Record<string, unknown>;
	change_note?: string;
}

export interface IntegrationComparison {
	etag: string;
	requires_manual_auth: boolean;
	requires_skill_edit: boolean;
	current_version: number;
	updated_at: string;
	current: Record<string, unknown>;
	selected: Record<string, unknown>;
	credentials: { path: string; can_keep: boolean; can_clear: boolean; remove_only: boolean }[];
}

export type RestoreCredentials = Record<
	string,
	'keep' | 'clear' | { value: string | ReferenceSecretValue }
>;

export interface IntegrationVersionMeta {
	skill_index?: { name: string; digest: string }[] | null;
	version: number;
	kind_schema_version: number;
	created_by: UserId;
	created_at: string;
	change_note?: string;
}

/**
 * Keyset page over the version history. The page bounds the work: an
 * implementation must read only the records it returns, never the whole
 * (unbounded, append-only) history.
 */
export interface IntegrationVersionPageRequest {
	canManage?: boolean;
	/** Max records to return; callers apply their own default and ceiling. */
	limit: number;
	/** Opaque `next_cursor` from the previous page. */
	cursor?: string;
}

export interface IntegrationVersionPage {
	/** Newest first. */
	items: IntegrationVersionMeta[];
	/**
	 * Cursor for the next page, or null on the last one. A page can hold fewer
	 * than `limit` items and still carry a cursor (a record removed underneath the
	 * reader), so callers follow the cursor rather than the item count.
	 */
	next_cursor: string | null;
}

export interface CreateIntegrationInput {
	kind: string;
	name: string;
	/** Authoring config; secret fields are plaintext strings. */
	config: Record<string, unknown>;
	change_note?: string;
}

export interface UpdateIntegrationInput {
	name?: string;
	enabled?: boolean;
	/**
	 * Authoring shape; an untouched secret submitted as `{ $secret: { set: true } }`
	 * keeps the stored value (merge-keep) — editing never requires re-entry.
	 */
	config?: Record<string, unknown>;
	change_note?: string;
}

export type TestIntegrationRequest =
	| { source: 'draft'; kind: string; config: Record<string, unknown>; id?: IntegrationId }
	| { source: 'stored'; id: IntegrationId };

export interface QueryReadinessRequest {
	kind: string;
	config: Record<string, unknown>;
}

export interface QueryReadinessCheck {
	id: string;
	label: string;
	ready: boolean;
	field: string;
	reason: string;
}

export interface CopyIntegrationOptions {
	/** Name for the copy; defaults to the source instance's name. */
	name?: string;
}

export type WorkloadRef = { kind: 'session'; id: SessionId } | { kind: 'job-run'; id: RunId };

export interface FederatedCredentialResolver<
	T extends TempS3Creds | undefined = TempS3Creds | undefined,
> {
	(): Promise<T>;
	/** Stable across rotation; scoped to the WIF configuration, project, and workload kind. */
	sourceIdentity?: string;
}

export interface IntegrationWorkloadContext {
	personalOAuth?: PersonalOAuthProfiles;
	workload: WorkloadRef;
	principal: { userId: UserId; email: string };
}

export interface SessionRenderContext extends IntegrationWorkloadContext {
	resolveFederatedCredentials?: FederatedCredentialResolver;
}

export interface IntegrationVersionPin {
	id: IntegrationId;
	name: string;
	kind: string;
	version: number;
}

export interface PresentationContent {
	css?: string;
	htmlHead?: string;
}

export interface PresentationFiles {
	cssFiles?: string[];
	htmlHeadFile?: string;
}

export interface LoggingDestination {
	name: string;
	url: string;
	headers: Record<string, string>;
	level: 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';
	serviceName: string;
	loggerNames?: string[];
	attributes: Record<string, string>;
}

/** Contributions consumed by the shared workload launch pipeline. */
export interface RuntimeContributions {
	/** Resolved OTLP/HTTP destinations; credentials never enter the audit manifest. */
	logging?: LoggingDestination[];
	/** Logical sandbox paths, resolved for the notebook process during injection. */
	marimoPresentation?: PresentationFiles;
	/** Require local filesystem semantics instead of an object-storage mount. */
	workspaceLoadMode?: 'copy-only';
	/** Reload the notebook when another tool edits it on disk. */
	watch?: boolean;
	/** Exact package pins layered onto the workload process. */
	runtimePackages?: string[];
	/** Shell file paths, run in order before dependency setup. Relative until bundled. */
	startupScripts?: string[];
}

/** Files, variables, and audit pins produced for session provisioning. */
export interface SessionRender extends RuntimeContributions {
	files: { path: string; content: string; relativeTo?: 'home' }[];
	vars: Record<string, string>;
	/** Version pins persisted on the session record. */
	attachments: IntegrationVersionPin[];
	/** User-safe notices about best-effort integration features. */
	warnings: string[];
}

export interface ReconcileIntegrationInput {
	change_note?: string;
	kind: string;
	name: string;
	config: Record<string, unknown>;
	enabled?: boolean;
	mode?: 'insert' | 'ensure' | 'upsert';
	allowOrgOverride?: boolean;
}

export type IntegrationPrecondition =
	| { state: 'absent' }
	| { state: 'existing'; id: IntegrationId; revision: string };

export interface IntegrationReconciliationPlan {
	name: string;
	kind: string;
	action: 'create' | 'update' | 'unchanged';
	changed_paths: string[];
	precondition: IntegrationPrecondition;
	org_override: boolean;
}

export interface IntegrationReconciliationResult {
	name: string;
	kind: string;
	id: IntegrationId;
	action: 'created' | 'updated' | 'unchanged';
	current_version: number;
	config_changed: boolean;
}
