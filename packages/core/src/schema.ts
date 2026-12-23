import {
	JobParametersSchema,
	JobParameterSchema,
	normalizeJobParameters,
} from './services/jobs/parameters';
import { asRecord } from './internal/validation';
import {
	PublicationActorSchema,
	SignedPreparationSchema,
	CommitVerificationSchema,
} from './sourceControlPublication';
import { ulidString, utcTimestamp } from './stringFormats';
import { z } from 'zod';
import { isAuthGroupId } from './ports/auth';
import { SchedulingMetadataSchema } from './schedulingMetadata';
import { ResourceSecurityLabelsSchema } from './securityLabels';
import { TokenGrantSchema } from './tokenGrants';
import { DomainError, ValidationError } from './errors';
import type { AssignableRole } from './constants';
import {
	ASSIGNABLE_ROLES,
	JOB_CAPTURE_FORMAT,
	MAX_JOB_CAPTURE_BYTES,
	NOTEBOOK_STATUSES,
	PROJECT_STATUSES,
	ROLES,
	SESSION_MODES,
	SESSION_STATUSES,
	STARTUP_DETAIL_MAX_LENGTH,
	SOURCE_TYPES,
} from './constants';
import {
	ProjectId,
	NotebookId,
	SnapshotId,
	VersionId,
	ProposalId,
	SessionId,
	SandboxId,
	TokenId,
	IntegrationId,
	AlertDestinationId,
	JobId,
	RunId,
	PreviewId,
	UserId,
} from './ids';

export const KERNEL_AUTH_TOKEN_PATTERN = /^mhub_kernel_[A-Za-z0-9_-]{43}$/;

// --- Schema versioning ---
//
// Only the immutable / append-only objects carry `schema_version`: snapshots,
// `project.json`, `meta.json`, `source.json`, `version.json`, and events. These
// persist indefinitely and are never rewritten in place, so a future schema bump
// needs an upgrade seam (lazy or fan-out) keyed on the version — see
// development_docs/migrations.md. Writers always stamp the CURRENT version (the
// constants below). Readers are intentionally forward-tolerant: the schemas accept
// any positive integer `schema_version`, so an object written by a newer replica
// during a rolling deploy (e.g. a v2 snapshot) does not crash an older reader.
// Normalizing a forward-read object to the in-memory shape is the job of the
// upgrade seam (see `upgradeSnapshot` in CatalogService), not the parser.
//
// Mutable operational objects (Session, Identity, FsSnapshot) carry NO
// `schema_version`: they are rewritten constantly or reaped, so they never need a
// migration and evolve safely through optional fields + zod defaults instead. The
// catalog pointer is its own case — a strict `version` literal, migrated in place
// on first write (so it is deliberately NOT forward-tolerant).
//
// To bump a version: change the relevant CURRENT_* constant (writers follow it)
// and add the upgrade branch in the corresponding seam. The read schema does
// not change — it already tolerates the new version.

/** A persisted object's `schema_version`: any positive integer on read. */
const SchemaVersionSchema = z.number().int().positive();

/** Current version stamped onto newly-written snapshots. */
export const CURRENT_SNAPSHOT_VERSION = 1;
/** Current version stamped onto newly-written projects. */
export const CURRENT_PROJECT_VERSION = 1;
/** Current version stamped onto newly-written notebook meta. */
export const CURRENT_NOTEBOOK_META_VERSION = 1;
/** Current version stamped onto newly-written source records. */
export const CURRENT_SOURCE_VERSION = 1;
/** Current version stamped onto newly-written versions. */
export const CURRENT_VERSION_VERSION = 1;
/** Current version stamped onto newly-written events. */
export const CURRENT_EVENT_VERSION = 1;

const MAX_STORED_OBJECT_ISSUES = 20;

/**
 * Parse an object read from storage, turning a schema mismatch into a labeled
 * error. Diagnostics retain field paths and issue codes, but not stored values
 * or validator messages.
 */
export class StoredObjectError extends DomainError {
	readonly code = 'SERVICE_UNAVAILABLE';
	readonly status = 503;
	readonly reason: 'invalid_json' | 'schema_mismatch';
	readonly object: string;
	readonly issues?: { path: string; code: string }[];
	readonly cause_name?: string;

	constructor(
		what: string,
		reason: 'invalid_json' | 'schema_mismatch',
		options?: { issues?: { path: string; code: string }[]; causeName?: string },
	) {
		super('Stored data is temporarily unavailable');
		this.name = 'StoredObjectError';
		this.object = what;
		this.reason = reason;
		this.issues = options?.issues;
		this.cause_name = options?.causeName;
	}
}

export function parseStored<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
	const result = schema.safeParse(value);
	if (result.success) return result.data;
	throw new StoredObjectError(what, 'schema_mismatch', {
		issues: result.error.issues.slice(0, MAX_STORED_OBJECT_ISSUES).map((issue) => ({
			path: issue.path.map(String).join('.'),
			code: issue.code,
		})),
	});
}

export async function readStored<T>(
	schema: z.ZodType<T>,
	body: { json(): Promise<unknown> },
	what: string,
): Promise<T> {
	return parseStored(schema, await readStoredJson(body, what), what);
}

export async function readStoredJson(
	body: { json(): Promise<unknown> },
	what: string,
): Promise<unknown> {
	let value: unknown;
	try {
		value = await body.json();
	} catch (err) {
		throw new StoredObjectError(what, 'invalid_json', {
			causeName: err instanceof Error ? err.name : `non-error(${typeof err})`,
		});
	}
	return value;
}

// --- ID schemas ---

// zod narrows `.refine(guard)` output to the guard's type, so refining with the
// `XId.is` guards (defined in ids.ts) both validates the format and brands the
// value — no `as` cast, and the regex lives only in ids.ts.
export const ProjectIdSchema = z.string().refine(ProjectId.is);
export const NotebookIdSchema = z.string().refine(NotebookId.is);
export const SnapshotIdSchema = z.string().refine(SnapshotId.is);
export const VersionIdSchema = z.string().refine(VersionId.is);
export const ProposalIdSchema = z.string().refine(ProposalId.is);
export const SessionIdSchema = z.string().refine(SessionId.is);
export const SandboxIdSchema = z.string().refine(SandboxId.is);
export const TokenIdSchema = z.string().refine(TokenId.is);
export const IntegrationIdSchema = z.string().refine(IntegrationId.is);
export const AlertDestinationIdSchema = z.string().refine(AlertDestinationId.is);
export const JobIdSchema = z.string().refine(JobId.is);
export const RunIdSchema = z.string().refine(RunId.is);
export const PreviewIdSchema = z.string().refine(PreviewId.is);
// User ids (`author`/`owner`/`user_id`/`actor` foreign keys) are the opaque auth
// `sub`. UserId.is only checks non-empty, so this brands without imposing a
// format the identity provider doesn't guarantee.
export const UserIdSchema = z.string().refine(UserId.is);

// --- Catalog ---

export const CatalogSchema = z.object({
	version: z.literal(1),
	updated_at: utcTimestamp(),
	current_snapshot_id: SnapshotIdSchema,
	current_snapshot_key: z.string(),
	previous_snapshot_id: SnapshotIdSchema.nullable(),
});

export type Catalog = z.infer<typeof CatalogSchema>;

// --- Snapshot ---

export const JobScheduleSchema = z.looseObject({
	/** Five-field cron expression, validated at write time (see services/jobs/cron.ts). */
	cron: z.string().min(1).max(100),
	/** IANA time zone the cron fields are evaluated in. */
	timezone: z.string().min(1).max(64),
});

export type JobSchedule = z.infer<typeof JobScheduleSchema>;

/**
 * The snapshot's per-notebook job index: just enough for the scheduler to find
 * every scheduled job without scanning `projects/**`. `job.json` stays
 * authoritative for the full definition. Maintained by `JobsService` through
 * `CatalogService.mutateSnapshot`, so the catalog invariant is untouched.
 */
export const SnapshotJobEntrySchema = z.looseObject({
	id: JobIdSchema,
	enabled: z.boolean(),
	schedule: JobScheduleSchema.optional(),
	updated_at: utcTimestamp().optional(),
});

export type SnapshotJobEntry = z.infer<typeof SnapshotJobEntrySchema>;

export const SnapshotNotebookEntrySchema = z.looseObject({
	is_template: z.boolean().optional(),
	id: NotebookIdSchema,
	title: z.string(),
	description: z.string(),
	status: z.enum(NOTEBOOK_STATUSES),
	source_type: z.enum(SOURCE_TYPES),
	author: UserIdSchema,
	created_at: utcTimestamp(),
	updated_at: utcTimestamp(),
	tags: z.array(z.string()),
	last_run_at: utcTimestamp().nullable(),
	compute_profile: z.string().optional(),
	app_compute_profile: z.string().optional(),
	/**
	 * Notebook security-label OVERRIDE projection, mirroring the tri-state on
	 * `SnapshotProjectEntrySchema.security_labels`: object = overridden, `null`
	 * = known no-override, absent = indeterminate. Enforcement evaluates the
	 * project labels AND the override, so an override can only add restrictions.
	 */
	security_labels: ResourceSecurityLabelsSchema.nullable().optional(),
	/**
	 * Set while a label mutation is in flight. Routine projections preserve it
	 * and keep `security_labels` indeterminate; only the mutation's own
	 * finalization clears it (see `catalogProjection.ts`).
	 */
	security_labels_pending: z.literal(true).optional(),
	/** Job index (see `SnapshotJobEntrySchema`); absent = no jobs defined. */
	jobs: z.array(SnapshotJobEntrySchema).optional(),
	key_prefix: z.string(),
	/** The move that published this entry, so a retried publication is recognized. */
	move_id: z.string().optional(),
	/**
	 * Set on the source entry from the move's fence until it publishes or is cancelled, so
	 * lists can show the notebook as moving without reading the move record.
	 */
	moving: z
		.looseObject({ move_id: z.string(), destination_project_id: ProjectIdSchema })
		.optional(),
});

export type SnapshotNotebookEntry = z.infer<typeof SnapshotNotebookEntrySchema>;

export const ProjectDefaultRoleSchema = z.enum(['inherit', 'none', ...ASSIGNABLE_ROLES]);
export type ProjectDefaultRole = z.infer<typeof ProjectDefaultRoleSchema>;

// `looseObject` for the same rolling-deploy reason as SnapshotSchema below:
// entries round-trip through every replica's parse during a catalog CAS
// mutation, and a strict object would strip fields added by a newer version
// (exactly what happened to `member_emails` under strict parsing). The public
// projection (`toPublicProjectEntry`) is an explicit pick, so preserved unknown
// keys never leak into API responses.
export const SnapshotProjectEntrySchema = z.looseObject({
	id: ProjectIdSchema,
	name: z.string(),
	description: z.string(),
	owner: UserIdSchema,
	// Defaulted so catalog entries written before projects had a status (which
	// omit the field) still parse — zod fills 'active' on read. Like notebooks,
	// 'deleted' is a soft-delete tombstone; the deletion time is `updated_at`.
	status: z.enum(PROJECT_STATUSES).default('active'),
	created_at: utcTimestamp(),
	updated_at: utcTimestamp(),
	notebook_count: z.number().int().nonnegative(),
	notebooks: z.array(SnapshotNotebookEntrySchema),
	// Filtering aid added after the v1 snapshot shape shipped. Legacy entries
	// omit it; ProjectService falls back to project.json for those entries.
	tags: z.array(z.string()).optional(),
	// Set by a notebook move in the same snapshot write that moves the entry, so the search
	// crawler sees the request from the snapshot it already holds instead of a separate record.
	search_refresh: z.string().optional(),
	// These fields select candidates. Only access can decide roles without a metadata read.
	member_ids: z.array(UserIdSchema).optional(),
	default_role: ProjectDefaultRoleSchema.optional(),
	// Pending invite emails are normalized for identity reconciliation.
	member_emails: z.array(z.string().transform((e) => e.toLowerCase())).optional(),
	// Group ids are exact. Missing projections cannot grant access.
	member_groups: z.array(z.string()).optional(),
	// Absent access or any pending marker requires an authoritative project.json read.
	access: z
		.looseObject({
			members: z.array(z.lazy(() => ProjectMemberSchema)),
			default_role: ProjectDefaultRoleSchema,
			generation: z.string().optional(),
			version: z.number().int().positive().optional(),
			// The entry `updated_at` this summary was confirmed at. v0.6.4 writers advance
			// `updated_at` on a role-only member edit but never touch `access`.
			entry_updated_at: z.string().optional(),
		})
		.optional(),
	// A writer can remove only its own marker; other writers may still be active.
	// Ambiguous failures retain their markers until offline catalog recovery.
	access_pending: z.array(SnapshotIdSchema).optional(),
	/**
	 * Denormalized security-label projection for list filtering ahead of
	 * pagination. Tri-state: an object = labeled, `null` = KNOWN unlabeled,
	 * absent = indeterminate (a legacy entry, or a label mutation in flight) —
	 * an indeterminate entry must be decided from the authoritative
	 * `project.json`, never treated as unlabeled. The authoritative write and
	 * this projection are not atomic; the label mutation flow parks the
	 * projection at indeterminate first so a crash between the writes can only
	 * fail closed.
	 */
	security_labels: ResourceSecurityLabelsSchema.nullable().optional(),
	/**
	 * Set while a label mutation is in flight. Routine projections preserve it
	 * and keep `security_labels` indeterminate. Mutation completion or offline
	 * recovery clears it (see `catalogProjection.ts`).
	 */
	security_labels_pending: z.literal(true).optional(),
});

export type SnapshotProjectEntry = z.infer<typeof SnapshotProjectEntrySchema>;

// Public API shapes: `key_prefix` is an internal physical path and is never
// exposed to clients. The stored snapshot keeps it; the API strips it.
export type PublicNotebookEntry = Pick<
	SnapshotNotebookEntry,
	| 'id'
	| 'title'
	| 'description'
	| 'status'
	| 'source_type'
	| 'author'
	| 'created_at'
	| 'updated_at'
	| 'tags'
	| 'is_template'
	| 'last_run_at'
	| 'compute_profile'
	| 'app_compute_profile'
> & { moving?: { destination_project_id: ProjectId } };

// The project-list entry drops the nested `notebooks` array entirely: it is
// unbounded (a project can hold thousands of notebooks) and would let one row
// blow up a page that is otherwise bounded by the cursor. Clients use
// `notebook_count` for the summary and page `GET /projects/{pid}/notebooks` for
// the list. Membership and security labels stay internal. Tags are public so
// clients can group projects without fetching each project head.
export type PublicProjectEntry = Pick<
	SnapshotProjectEntry,
	| 'id'
	| 'name'
	| 'description'
	| 'owner'
	| 'status'
	| 'created_at'
	| 'updated_at'
	| 'notebook_count'
	| 'tags'
> & { tags: string[] };

export function toPublicNotebookEntry(entry: SnapshotNotebookEntry): PublicNotebookEntry {
	return {
		id: entry.id,
		title: entry.title,
		description: entry.description,
		status: entry.status,
		source_type: entry.source_type,
		author: entry.author,
		created_at: entry.created_at,
		updated_at: entry.updated_at,
		tags: entry.tags,
		is_template: entry.is_template,
		last_run_at: entry.last_run_at,
		compute_profile: entry.compute_profile,
		app_compute_profile: entry.app_compute_profile,
		moving: entry.moving && { destination_project_id: entry.moving.destination_project_id },
	};
}

// Explicit pick (not a rest-spread): the entry schema is loose, so unknown keys
// written by newer replicas survive parsing and MUST NOT leak into responses.
export function toPublicProjectEntry(
	entry: SnapshotProjectEntry & { tags: string[] },
): PublicProjectEntry {
	return {
		id: entry.id,
		name: entry.name,
		description: entry.description,
		owner: entry.owner,
		status: entry.status,
		created_at: entry.created_at,
		updated_at: entry.updated_at,
		notebook_count: entry.notebook_count,
		tags: entry.tags,
	};
}

// `looseObject` (not `object`): a snapshot is the one object that is read,
// mutated in memory, and re-written by *any* replica (`CatalogService`'s lazy
// upgrade + CAS commit). During a rolling deploy an old replica may read a
// snapshot a newer replica wrote with extra fields; a strict object would strip
// those unknown keys on the round-trip, silently destroying the newer data.
// Preserving unknown fields is the "old code tolerates new" half of the
// rolling-deploy compatibility policy (see development_docs/migrations.md). The matching
// "never downgrade the version" half lives in `CatalogService.mutateSnapshot`.
export const SnapshotSchema = z.looseObject({
	parent_snapshot_id: SnapshotIdSchema.optional(),
	snapshot_id: SnapshotIdSchema,
	schema_version: SchemaVersionSchema,
	created_at: utcTimestamp(),
	operation: z.string(),
	actor: UserIdSchema,
	projects: z.array(SnapshotProjectEntrySchema),
});

export type Snapshot = z.infer<typeof SnapshotSchema>;

// --- Email addresses ---

// Match the trusted IdP boundary: some providers issue addresses such as
// `user@localhost` that z.email rejects. Transport-unsafe input still fails.
export const EmailAddressSchema = z.string().refine(
	(value) => {
		if (value.length > 320 || /\s/.test(value)) return false;
		for (const character of value) {
			const code = character.charCodeAt(0);
			if (code <= 31 || code === 127) return false;
		}
		const at = value.indexOf('@');
		return at > 0 && at === value.lastIndexOf('@') && at < value.length - 1;
	},
	{ error: 'Invalid email address' },
);

export const MemberGroupSchema = z
	.string()
	.refine(isAuthGroupId, { error: 'Invalid identity-provider group id' });

// --- Project ---

export function assertAssignableRole(role: string): asserts role is AssignableRole {
	if (!(ASSIGNABLE_ROLES as readonly string[]).includes(role))
		throw new ValidationError('Cannot assign admin');
}

export interface MemberIdentityFields {
	user_id?: unknown;
	email?: unknown;
	group?: unknown;
	role?: string;
}

/**
 * Applies the member identity rules shared by stored rows, request bodies, and alert
 * payloads: exactly one of user id, email, or group, and a group never holds admin.
 * `select` maps differently named (or nullable) fields onto the canonical ones.
 */
export function withMemberIdentityRules<T extends z.ZodType>(
	schema: T,
	options: {
		select?: (value: z.output<T>) => MemberIdentityFields;
		identities?: string;
	} = {},
) {
	const select =
		options.select ??
		((value: unknown): MemberIdentityFields => {
			const member = asRecord(value);
			return {
				user_id: member?.user_id,
				email: member?.email,
				group: member?.group,
				role: typeof member?.role === 'string' ? member.role : undefined,
			};
		});
	return schema
		.refine(
			(value) => {
				const m = select(value);
				return [m.user_id, m.email, m.group].filter((id) => id != null).length === 1;
			},
			{
				error: `a member has exactly one of ${options.identities ?? 'user_id, email, or group'}`,
			},
		)
		.refine(
			(value) => {
				const m = select(value);
				return m.group == null || m.role !== 'admin';
			},
			{ error: 'a group member cannot hold admin' },
		);
}

// A member names exactly one user id, email invite, or IdP group.
// The schema lowercases emails on parse so the authz comparison (see authz.ts)
// can rely on the invariant even for rows written outside ProjectService. An
// email row keeps matching during the pending window, then becomes an id row on
// the next membership write or maintenance sweep after the invitee signs in.
export const ProjectMemberSchema = withMemberIdentityRules(
	z.object({
		user_id: UserIdSchema.optional(),
		email: EmailAddressSchema.transform((email) => email.toLowerCase()).optional(),
		group: MemberGroupSchema.optional(),
		role: z.enum(ROLES),
	}),
);

export type ProjectMember = z.infer<typeof ProjectMemberSchema>;

/**
 * Per-project workload-identity federation: whether this project's sandboxes
 * receive federated storage credentials ("when"), and which deployment-registered
 * federation target to use ("for what"). Absent inherits the deployment default.
 * Explicit `enabled: false` disables federated credentials. The deployment owns
 * the capability (issuer + targets); a project manager overrides the default here.
 */
export const ProjectFederationSchema = z.object({
	enabled: z.boolean(),
	/**
	 * Target name this project selects, for when the deployment registers more than
	 * one. The deployment exposes a single target today, so this is accepted but not
	 * yet consulted.
	 */
	target: z.string().optional(),
});

export type ProjectFederation = z.infer<typeof ProjectFederationSchema>;

export const ProjectSchema = z.object({
	scheduling_metadata: SchedulingMetadataSchema.optional(),
	schema_version: SchemaVersionSchema,
	id: ProjectIdSchema,
	name: z.string(),
	description: z.string(),
	owner: UserIdSchema,
	members: z.array(ProjectMemberSchema),
	/** Absent or inherit uses deployment and OIDC defaults; none is members-only. */
	default_role: ProjectDefaultRoleSchema.optional(),
	/** Optional WIF override; see ProjectFederationSchema. */
	federation: ProjectFederationSchema.optional(),
	// Defaulted for backward compatibility: project.json written before this
	// field existed omits it and reads back as 'active'. See the matching field
	// on SnapshotProjectEntrySchema.
	status: z.enum(PROJECT_STATUSES).default('active'),
	created_at: utcTimestamp(),
	updated_at: utcTimestamp(),
	tags: z.array(z.string()),
	/**
	 * Optional resource security labels — the AUTHORITATIVE copy (the snapshot
	 * entry carries a projection). Absent = unlabeled: current role behavior.
	 * Labels only add restrictions; they never grant access. Mutated only
	 * through the dedicated security-label flow, never by project updates.
	 */
	security_labels: ResourceSecurityLabelsSchema.optional(),
});

export type Project = z.infer<typeof ProjectSchema>;

// `schema_version` is an internal persistence/migration concern; the public API
// never exposes it. The detail responses project through these before serializing.
export type PublicProject = Omit<Project, 'schema_version'>;
export function toPublicProject(project: Project): PublicProject {
	const { schema_version: _schema_version, ...rest } = project;
	return rest;
}

// --- Notebook meta ---

export const RuntimeSchema = z.object({
	python_version: z.string().optional(),
	marimo_version: z.string().optional(),
});

export type Runtime = z.infer<typeof RuntimeSchema>;

export const NotebookMetaSchema = z.object({
	is_template: z.boolean().optional(),
	scheduling_metadata: SchedulingMetadataSchema.optional(),
	preview: z.object({ notebook_id: NotebookIdSchema, preview_id: PreviewIdSchema }).optional(),
	schema_version: SchemaVersionSchema,
	id: NotebookIdSchema,
	project_id: ProjectIdSchema,
	title: z.string(),
	description: z.string(),
	status: z.enum(NOTEBOOK_STATUSES),
	author: z.string(),
	created_at: utcTimestamp(),
	updated_at: utcTimestamp(),
	last_run_at: utcTimestamp().nullable(),
	tags: z.array(z.string()),
	runtime: RuntimeSchema.optional(),
	// Absent = the deployment's default image. Only a non-default choice is
	// persisted; session start resolves it against the configured list and falls
	// back to the default when the image is no longer offered.
	base_image: z.string().optional(),
	app_base_image: z.string().optional(),
	// Absent = the deployment's default compute profile. Only a non-default
	// choice is persisted.
	compute_profile: z.string().optional(),
	app_compute_profile: z.string().optional(),
	/**
	 * Optional security-label override — authoritative copy. Enforced IN
	 * ADDITION to the project's labels (both must be satisfied), so an override
	 * can keep or increase restrictions but never lower them. Absent = the
	 * notebook inherits the project labels unchanged.
	 */
	security_labels: ResourceSecurityLabelsSchema.optional(),
	/** Binds the detail ETag to the README, which lives in a separate object. */
	readme_sha256: z.string().optional(),
	/** Set while a cross-project move is in progress; the notebook is unreadable until cleared. */
	move_id: z.string().optional(),
	/** Selects the local workspace copied by the move that published this notebook. */
	workspace_generation: ulidString().optional(),
});

export type NotebookMeta = z.infer<typeof NotebookMetaSchema>;

export interface NotebookCreateFields {
	title: string;
	description: string;
	tags?: string[];
	readme?: string;
	runtime?: Runtime;
	base_image?: string;
	app_base_image?: string;
	compute_profile?: string;
	app_compute_profile?: string;
}

export const PreviewRuntimeMetaSchema = NotebookMetaSchema.extend({
	preview: NotebookMetaSchema.shape.preview.unwrap(),
});

export type PublicNotebookMeta = Omit<
	NotebookMeta,
	'schema_version' | 'preview' | 'move_id' | 'workspace_generation' | 'readme_sha256'
>;
export function toPublicNotebookMeta(meta: NotebookMeta): PublicNotebookMeta {
	const {
		schema_version: _schema_version,
		preview: _preview,
		move_id: _move_id,
		workspace_generation: _workspace_generation,
		readme_sha256: _readme_sha256,
		...rest
	} = meta;
	return rest;
}

// --- Source ---

export const PublicationArtifactSchema = z.object({
	captured_at: utcTimestamp(),
	size_bytes: z.number().int().nonnegative(),
	// Absent for legacy sidecars adopted when the publication head is initialized.
	capture_id: z.uuid().optional(),
	sha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
});

export const MAX_VERSIONED_FOLDERS = 16;
const VersionedPathsSchema = z.array(z.string().min(1)).min(1).max(MAX_VERSIONED_FOLDERS);

export const LocalPublicationVersionSchema = z.object({
	supporting: z
		.object({
			roots: VersionedPathsSchema,
			sha256: z.string().regex(/^[a-f0-9]{64}$/),
		})
		.optional(),
	version_id: VersionIdSchema,
	content_updated_at: utcTimestamp().optional(),
	// The initial source or first seed of an empty notebook, before its first capture.
	starter_sha256: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	html_snapshot: PublicationArtifactSchema.optional(),
	session_snapshot: PublicationArtifactSchema.optional(),
	// The marimo editor page for this source, served while a sandbox starts.
	page_snapshot: PublicationArtifactSchema.optional(),
});

export const LocalPublicationSchema = z.object({
	generation: z.uuid(),
	versions: z.array(LocalPublicationVersionSchema).max(1000),
});
export type LocalPublication = z.infer<typeof LocalPublicationSchema>;
export type LocalPublicationVersion = z.infer<typeof LocalPublicationVersionSchema>;
export type PublicationArtifact = z.infer<typeof PublicationArtifactSchema>;

export const LocalSourceSchema = z.object({
	// NOTE: SourceSchema discriminates on `type` (below), NOT on schema_version,
	// so loosening schema_version here does not weaken the discriminated union.
	schema_version: SchemaVersionSchema,
	type: z.literal('local'),
	entry_notebook: z.string().optional(),
	current_version_id: VersionIdSchema,
	publication: LocalPublicationSchema.optional(),
	creation: z.object({ fingerprint: z.string(), created_at: utcTimestamp() }).optional(),
});

// A Git repository mirrored into the store by CI push or a configured provider
// reader. `repo`, `branch`, and `commit` remain provider-neutral coordinates.
// Host detection takes precedence over an explicit provider claim; provider is
// null when neither is available. Sync fields are null until the first sync.
// Static repository coordinates supplied when a git-backed notebook is configured.
export const GitSourceConfigSchema = z.object({
	repo: z.string(),
	branch: z.string(),
	root_path: z.string(),
	entry_notebook: z.string(),
});

export type GitSourceConfig = z.infer<typeof GitSourceConfigSchema>;

// Immutable repository coordinates recorded on a synced notebook version.
export const GitSourceRevisionSchema = z.object({
	provider: z.string().min(1).nullable(),
	...GitSourceConfigSchema.shape,
	commit: z.string().min(1),
});

export type GitSourceRevision = z.infer<typeof GitSourceRevisionSchema>;

// Mutable live sync state for a git-backed notebook.
export const GitSourceSchema = z.object({
	schema_version: SchemaVersionSchema,
	type: z.literal('git'),
	provider: z.string().min(1).nullable(),
	...GitSourceConfigSchema.shape,
	pending_config: GitSourceConfigSchema.optional(),
	sync_mode: z.enum(['push', 'pull']),
	current_version_id: VersionIdSchema.nullable(),
	prune_cutoff: VersionIdSchema.optional(),
	commit: z.string().nullable(),
	last_synced_at: utcTimestamp().nullable(),
	working_branch: z
		.object({
			id: z.string().regex(/^[a-f0-9]{64}$/),
			base_branch: z.string().min(1),
			fork_commit: z.string().min(1),
			created_by: UserIdSchema,
		})
		.optional(),
});

export const SourceSchema = z.discriminatedUnion('type', [LocalSourceSchema, GitSourceSchema]);

export type Source = z.infer<typeof SourceSchema>;
export type LocalSource = z.infer<typeof LocalSourceSchema>;
export type GitSource = z.infer<typeof GitSourceSchema>;

export function toPublicGitSource(source: GitSource) {
	const { schema_version: _schema_version, prune_cutoff: _prune_cutoff, ...rest } = source;
	return rest;
}

export type PublicSource =
	| Omit<LocalSource, 'schema_version' | 'publication' | 'creation'>
	| ReturnType<typeof toPublicGitSource>;
export function toPublicSource(source: Source): PublicSource {
	if (source.type === 'git') return toPublicGitSource(source);
	const {
		schema_version: _schema_version,
		publication: _publication,
		creation: _creation,
		...rest
	} = source;
	return rest;
}

// --- Version ---

// Records the presence and size of an optional artifact captured into a version
// folder on session teardown (the rendered `notebook.html` and the marimo
// `session.json`). It carries no storage path — clients address notebooks by id
// (see development_docs/bucket_spec.md §4.7). Absent when the artifact was not captured.
export const SnapshotDescriptorSchema = z.object({
	captured_at: utcTimestamp(),
	size_bytes: z.number().int().nonnegative(),
});

export type SnapshotDescriptor = z.infer<typeof SnapshotDescriptorSchema>;

export const VersionSchema = z.object({
	schema_version: SchemaVersionSchema,
	version_id: VersionIdSchema,
	notebook_id: NotebookIdSchema,
	saved_at: utcTimestamp(),
	author: UserIdSchema,
	message: z.string(),
	parent_id: VersionIdSchema.nullable(),
	// Optional teardown snapshots living beside the code in this version folder.
	// Forward-tolerant: a reader that predates these fields simply ignores them,
	// so no migration of existing version.json objects is required.
	html_snapshot: SnapshotDescriptorSchema.optional(),
	session_snapshot: SnapshotDescriptorSchema.optional(),
	// The git commit a sync-cut version mirrors (git-synced sources only; the
	// UI links it to the host). Forward-tolerant like the snapshots above.
	commit: z.string().optional(),
	git_source: GitSourceRevisionSchema.optional(),
});

export type Version = z.infer<typeof VersionSchema>;

export type PublicVersion = Omit<Version, 'schema_version'>;
export function toPublicVersion(version: Version): PublicVersion {
	const { schema_version: _schema_version, ...rest } = version;
	return rest;
}

// --- Synced-source proposals ---

const ProposalContentChangeSchema = z.object({
	path: z.string().min(1),
	operation: z.enum(['add', 'modify']),
	size_bytes: z.number().int().nonnegative(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const ProposalDeleteChangeSchema = z.object({
	path: z.string().min(1),
	operation: z.literal('delete'),
});

export const ProposalChangeSchema = z.discriminatedUnion('operation', [
	ProposalContentChangeSchema,
	ProposalDeleteChangeSchema,
]);

export type ProposalChange = z.infer<typeof ProposalChangeSchema>;

export const NotebookProposalSchema = z.object({
	schema_version: SchemaVersionSchema,
	proposal_id: ProposalIdSchema,
	notebook_id: NotebookIdSchema,
	session_id: SessionIdSchema,
	author: UserIdSchema,
	created_at: utcTimestamp(),
	base_version_id: VersionIdSchema,
	capture_strategy: z.enum(['entry-notebook', 'git-working-tree']).default('entry-notebook'),
	source: GitSourceRevisionSchema.extend({ provider: z.string().min(1) }),
	target_proposal_id: ProposalIdSchema.optional(),
	branch_proposal_id: ProposalIdSchema.optional(),
	changes: z.array(ProposalChangeSchema).min(1).max(1_000),
});

export type NotebookProposal = z.infer<typeof NotebookProposalSchema>;

export const ProposalPayloadMarkerSchema = z.object({
	schema_version: SchemaVersionSchema,
	proposal_id: ProposalIdSchema,
	project_id: ProjectIdSchema,
	notebook_id: NotebookIdSchema,
	expires_at: utcTimestamp(),
	change_indexes: z
		.array(z.number().int().nonnegative())
		.max(1_000)
		.refine((indexes) => new Set(indexes).size === indexes.length, 'Change indexes must be unique'),
});

export type ProposalPayloadMarker = z.infer<typeof ProposalPayloadMarkerSchema>;

export const ChangeRequestPublicationSchema = z.object({
	verification: CommitVerificationSchema.optional(),
	provider: z.string().min(1),
	number: z.number().int().positive(),
	url: z.url().refine((value) => value.startsWith('https://')),
	head_branch: z.string().min(1),
	head_commit: z.string().min(1),
});

export const ProposalPublicationSchema = z.discriminatedUnion('state', [
	z.looseObject({
		state: z.literal('pending'),
		publication_actor: PublicationActorSchema.optional(),
		signed_preparation: SignedPreparationSchema.optional(),
		publication_lease: z.object({ owner: z.string(), until: z.number() }).optional(),
		updated_at: utcTimestamp(),
	}),
	z.looseObject({
		state: z.literal('published'),
		publication_actor: PublicationActorSchema.optional(),
		signed_preparation: SignedPreparationSchema.optional(),
		publication_lease: z.object({ owner: z.string(), until: z.number() }).optional(),
		updated_at: utcTimestamp(),
		change_request: ChangeRequestPublicationSchema,
		previous_root_head: z.string().optional(),
	}),
]);

export type ProposalPublication = z.infer<typeof ProposalPublicationSchema>;

// --- Filesystem snapshot ---
//
// Per-notebook pointer to the current CoreWeave-native filesystem snapshot,
// stored in the mutable `fs_snapshot.json` sidecar (latest-wins). The id is an
// opaque provider-native string (NOT branded — unlike the catalog `SnapshotId`
// ULID). No `provider` field: the capability gate (`asFilesystemSnapshots`)
// already ensures only a snapshot-capable backend reads or writes this pointer,
// so a backend switch ignores it.
export const ComputeResourceRecordSchema = z.looseObject({
	cpu: z.number().optional(),
	memory_bytes: z.number().optional(),
	gpu: z.string().optional(),
});

export type ComputeResourceRecord = z.infer<typeof ComputeResourceRecordSchema>;

export const FsSnapshotSchema = z.object({
	snapshot_id: z.string(),
	captured_at: utcTimestamp(),
	size_bytes: z.number().int().nonnegative().optional(),
	compute_profile: z.string().optional(),
	compute_resources: ComputeResourceRecordSchema.optional(),
	owner_user_id: UserIdSchema.optional(),
	private_editor: z.literal(true).optional(),
});

export type FsSnapshot = z.infer<typeof FsSnapshotSchema>;

// --- Integration ---

export const MAX_INTEGRATIONS_PER_SCOPE = 500;
export const IntegrationAdmissionsSchema = z
	.array(
		z.object({
			id: IntegrationIdSchema,
			staged_etag: z.string(),
			skill_edit: z
				.object({
					names: z.array(z.string()),
					expires_at: z.number().int(),
				})
				.optional(),
		}),
	)
	.max(MAX_INTEGRATIONS_PER_SCOPE);

// Mutable CAS-managed head; IntegrationVersionRecord objects are immutable.
export const IntegrationRecordSchema = z.looseObject({
	id: IntegrationIdSchema,
	/** Owning project; absent on org-scoped heads (`_system/integrations/…`). */
	project_id: ProjectIdSchema.optional(),
	/** Stable registry discriminator; changing it requires a migration. */
	kind: z.string(),
	/** Instance name used to derive rendered paths and environment variables. */
	name: z.string(),
	/** The previous name remains reserved until this rename commits or rolls back. */
	rename_from: z.string().optional(),
	rename_token: z.string().optional(),
	/** Disabled integrations are omitted from session rendering. */
	enabled: z.boolean(),
	current_version: z.number().int().positive(),
	/** Lower version numbers skipped by a concurrent publisher until their own head CAS succeeds. */
	unpublished_versions: z.array(z.number().int().positive()).optional(),
	/**
	 * Copy of `current_version`'s non-secret `ambient_env` switch, for kinds that
	 * have one, so listing reads no version record. Older heads omit it until a
	 * list backfills it.
	 */
	ambient_env: z.boolean().optional(),
	created_by: UserIdSchema,
	created_at: utcTimestamp(),
	updated_at: utcTimestamp(),
});

export type IntegrationRecord = z.infer<typeof IntegrationRecordSchema>;

/** Storage schema version for immutable integration config records. */
export const CURRENT_INTEGRATION_CONFIG_VERSION = 1;

export const IntegrationVersionRecordSchema = z.object({
	schema_version: SchemaVersionSchema,
	version: z.number().int().positive(),
	kind: z.string(),
	/** Kind schema version used to select the migration chain. */
	kind_schema_version: z.number().int().positive(),
	/** Config with secret fields replaced by encrypted envelopes. */
	config: z.record(z.string(), z.unknown()),
	created_by: UserIdSchema,
	created_at: utcTimestamp(),
	change_note: z.string().optional(),
});

export type IntegrationVersionRecord = z.infer<typeof IntegrationVersionRecordSchema>;

export const SecretEnvelopeSchema = z.object({
	kek_id: z.string(),
	alg: z.literal('A256GCM'),
	/** base64 */
	iv: z.string(),
	/** base64 */
	ciphertext: z.string(),
});

export type SecretEnvelopeRecord = z.infer<typeof SecretEnvelopeSchema>;

// --- Session ---

export const SurfaceStateSchema = z.looseObject({
	status: z.enum(['starting', 'ready', 'stopping', 'stopped', 'failed', 'unavailable']),
	attempt_id: z.string().optional(),
	attempt_started_at: utcTimestamp().optional(),
	cancelled_attempt_id: z.string().optional(),
	port: z.number().int().positive().optional(),
	url: z.string().optional(),
	origin_url: z.string().optional(),
	proxy_path: z.enum(['strip-prefix', 'preserve-prefix']).optional(),
	started_at: utcTimestamp().optional(),
	probe: z
		.looseObject({
			available: z.boolean(),
			reason: z.string().optional(),
			version: z.string().optional(),
		})
		.optional(),
	last_error: z.string().optional(),
});

export type SurfaceState = z.infer<typeof SurfaceStateSchema>;

export const PreviewSessionOriginSchema = z.object({
	type: z.literal('preview'),
	notebook_id: NotebookIdSchema,
	preview_id: PreviewIdSchema,
	revision_id: VersionIdSchema,
	commit: z.string().regex(/^[a-fA-F0-9]{40}$/),
});

export const SandboxReconnectReferenceSchema = z.string().min(1).max(4096);

// `looseObject` for the same rolling-deploy reason as TokenSchema: every status
// change is a CAS read-modify-write of the whole record, so a strict parse on an
// older replica would strip fields a newer replica wrote (e.g. the `integrations`
// audit pin) and silently rewrite the record without them on the next heartbeat.
// The API projection (`toSessionResponse` in routes/sessions.ts) is an explicit
// pick, so preserved unknown keys never leak into a response.
export const SessionStopAttemptSchema = z.object({
	id: z.uuid(),
	request_key: z.string().max(128).optional(),
	requested_by: UserIdSchema.optional(),
	previous_id: z.uuid().optional(),
	trigger: z.enum(['interactive', 'idle', 'lifetime', 'reconcile', 'takeover', 'security']),
	force: z.boolean(),
	require_workspace: z.literal(true).optional(),
	requested_at: utcTimestamp(),
	finalized_at: utcTimestamp().optional(),
	eligible_heartbeat: utcTimestamp().optional(),
	eligible_expires_at: utcTimestamp().optional(),
	updated_at: utcTimestamp(),
	outcome: z.enum([
		'pending',
		'capturing',
		'durable',
		'stopping',
		'stopped',
		'retained',
		'uncertain',
	]),
	lease_id: z.uuid().optional(),
	lease_expires_at: utcTimestamp().optional(),
	runtime_token: z.uuid().optional(),
	runtime_directory: z.string().optional(),
	runtime_state: z.enum(['running', 'paused', 'stopped', 'unknown']).optional(),
	failure: z.object({ code: z.string(), retryable: z.boolean() }).optional(),
	captured_at: utcTimestamp().optional(),
	version_id: VersionIdSchema.optional(),
});
export type SessionStopAttempt = z.infer<typeof SessionStopAttemptSchema>;

// Stored phases stay open strings: a record written by a newer replica during a rolling deploy
// must still parse here. Readers normalize to SANDBOX_STARTUP_PHASES.
const StoredStartupPhaseSchema = z.string().min(1).max(64);

export const SessionStartupSchema = z.object({
	sandbox_id: SandboxIdSchema,
	phase: StoredStartupPhaseSchema,
	detail: z.string().max(STARTUP_DETAIL_MAX_LENGTH).optional(),
	attempt: z.number().int().positive(),
	started_at: utcTimestamp(),
	observed: z.array(StoredStartupPhaseSchema).max(32),
});

const SessionIntegrationsSchema = z
	.array(
		z.object({
			id: IntegrationIdSchema,
			name: z.string(),
			kind: z.string(),
			version: z.number().int().positive(),
		}),
	)
	.optional();

export const SessionStartupCompletionSchema = z.object({
	id: z.uuid(),
	sandbox_id: SandboxIdSchema,
	ready_at: utcTimestamp(),
	sandbox_url: z.url(),
	sandbox_origin_url: z.url().optional(),
	used_fallback: z.boolean().optional(),
	expires_at: utcTimestamp().optional(),
	sandbox_deadline_at: utcTimestamp().optional(),
	reconnect_reference: SandboxReconnectReferenceSchema.optional(),
	integrations: SessionIntegrationsSchema,
	startup: SessionStartupSchema.optional(),
});

export const PullRequestTextSchema = z.object({
	title: z.string().trim().min(1).max(256),
	body: z.string().max(65_536),
});
export const SessionPublishDraftSchema = z.object({
	text_hash: z.string().regex(/^[0-9a-f]{64}$/),
	attempt: z.object({ id: z.uuid(), until: z.number() }).optional(),
	saved_commit: z.string().optional(),
	save_reviewer: UserIdSchema.optional(),
	id: z.uuid(),
	reviewer: UserIdSchema.optional(),
	pull_request_url: z.url().optional(),
	digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export const SessionSchema = z.looseObject({
	scheduling_metadata: SchedulingMetadataSchema.optional(),
	/** An embedding host may acknowledge admission while provisioning continues. */
	admitted_at: utcTimestamp().optional(),
	startup_completion: SessionStartupCompletionSchema.optional(),
	startup: SessionStartupSchema.optional(),
	status_changed_at: utcTimestamp().optional(),
	stop: SessionStopAttemptSchema.optional(),
	stop_receipts: z.array(SessionStopAttemptSchema).max(16).optional(),
	last_durable_capture: z.object({ at: utcTimestamp(), version_id: VersionIdSchema }).optional(),
	last_capture_attempt_at: utcTimestamp().optional(),
	save_dirty: z.object({ id: z.uuid(), acknowledged_at: utcTimestamp() }).optional(),
	/** Immutable resource attribution; survives runtime artifact cleanup. */
	origin: PreviewSessionOriginSchema.optional(),
	idle_timeout_ms: z.number().int().positive().optional(),
	session_id: SessionIdSchema,
	/** Internal workspace identity. Public notebook identity comes from sessionResourceNotebookId. */
	notebook_id: NotebookIdSchema,
	project_id: ProjectIdSchema,
	user_id: UserIdSchema,
	initiator_id: UserIdSchema.optional(),
	/** Charges the initiator's separate anonymous app quota for this allocation. */
	anonymous_app: z.literal(true).optional(),
	/** Host-owned, persistent workspace without personal or project credentials. */
	isolated_editor: z.literal(true).optional(),
	status: z.enum(SESSION_STATUSES),
	started_at: utcTimestamp(),
	last_heartbeat: utcTimestamp(),
	/**
	 * When the lifecycle sweep will gracefully reap this session (save + destroy).
	 * Stamped at `setRunning` as now + the session TTL, so the clock starts when the
	 * kernel is actually live; slides forward while editors stay connected
	 * (connection-aware extension). Absent on records that predate the sweep.
	 */
	expires_at: utcTimestamp().optional(),
	/** Non-extendable expiry of the entitlement credential that authorized this kernel. */
	authorization_expires_at: utcTimestamp().optional(),
	/**
	 * Last time the periodic snapshotter saved the notebook back to the bucket.
	 * Cadence bookkeeping only — `commitSession` dedupes unchanged content, so this
	 * never gates on whether anything changed.
	 */
	last_snapshot_at: utcTimestamp().optional(),
	/**
	 * Set after sandbox destruction is confirmed. Claim replacement and
	 * reconciliation use it to distinguish terminal records still awaiting teardown
	 * from sandboxes that are already gone.
	 */
	sandbox_reclaimed_at: utcTimestamp().optional(),
	/** Provider-guaranteed upper bound, recorded after provisioning completes. */
	sandbox_deadline_at: utcTimestamp().optional(),
	/** Set by `beginTerminating`, cleared by `markTerminated`; starts the reclaim teardown grace. */
	terminating_at: utcTimestamp().optional(),
	/**
	 * Durable takeover checkpoint written after the strict source/workspace capture
	 * and before sandbox destruction. A draining retry can safely skip a second
	 * capture when destruction succeeded but a later session-record write failed.
	 */
	takeover_capture_completed_at: utcTimestamp().optional(),
	/**
	 * A discard-only session. This includes viewer throwaways and explicit
	 * temporary editors: nothing is written back at teardown — no version,
	 * HTML/session snapshot, workspace mirror, or FS snapshot. Absent means the
	 * session can persist if its mode and editor claim permit it.
	 */
	ephemeral: z.boolean().optional(),
	/** Policy advertised at launch. Capture still evaluates the active deployment policy. */
	persistence_mode: z.enum(['source', 'workspace', 'none']).optional(),
	/** Only an explicitly restricted editor kernel is safe for viewer attachment. */
	personal_oauth: z.literal(true).optional(),
	restricted_viewer_credentials: z.boolean().optional(),
	editor_sandbox_sharing: z.enum(['shared', 'exclusive']).optional(),
	ended_reason: z.enum(['takeover']).optional(),
	ended_by_user_id: UserIdSchema.optional(),
	/**
	 * `edit` (editor sandbox) or `app` (read-only, shared per notebook, never
	 * written back — see `sessionPersistsEdits`). Absent = `edit` (records
	 * predating the field); read via `sessionMode()`, never directly. Immutable
	 * for the session's life.
	 */
	mode: z.enum(SESSION_MODES).optional(),
	/**
	 * The immutable notebook version used to start the session. App sessions compare
	 * it with the current head for staleness; edit sessions use it as save provenance.
	 */
	source_version_id: VersionIdSchema.optional(),
	working_branch_version_id: VersionIdSchema.optional(),
	app_pool: z.literal(true).optional(),
	/**
	 * Connection count for shared app/editor sessions from the lifecycle sweep's
	 * last kernel probe — approximate by design.
	 */
	active_connections: z.number().int().nonnegative().optional(),
	reclaim_probe_failed_since: utcTimestamp().optional(),
	connections_checked_at: utcTimestamp().optional(),
	runtime: RuntimeSchema.optional(),
	sandbox_id: SandboxIdSchema.optional(),
	/** Adapter-owned reconnect data. API responses omit it. */
	reconnect_reference: SandboxReconnectReferenceSchema.optional(),
	/** Plaintext, session-scoped credential for marimo. Never expose it as a response field. */
	kernel_auth_token: z.string().regex(KERNEL_AUTH_TOKEN_PATTERN).optional(),
	publish_request_key_hash: z
		.string()
		.regex(/^[0-9a-f]{64}$/)
		.optional(),
	publish_draft: SessionPublishDraftSchema.optional(),
	sandbox_url: z.string().optional(),
	compute_profile: z.string().optional(),
	compute_resources: ComputeResourceRecordSchema.optional(),
	compute_from_snapshot: z.boolean().optional(),
	/**
	 * Server-reachable kernel endpoint, persisted only in `proxy` exposure mode so
	 * the app's `/proxy/*` forwarder can reach the kernel. Distinct from
	 * `sandbox_url` (the client-facing `…/proxy/<token>/` URL) and never returned in
	 * the API response. Absent in `subdomain` mode (the client reaches the kernel
	 * directly).
	 */
	sandbox_origin_url: z.string().optional(),
	surfaces: z.record(z.string(), SurfaceStateSchema).optional(),
	used_fallback: z.boolean().optional(),
	/**
	 * Why a session went `failed` — a sanitized `{ code, message }` set by
	 * `markFailed` when a provision fails, so the client polling the record sees a
	 * reason instead of a bare `failed`. Optional: successful/older records omit it,
	 * and it NEVER carries secret material (see the projection in `sessions.ts`).
	 */
	error: z.object({ code: z.string(), message: z.string() }).optional(),
	/**
	 * The audit pin: exactly which integration config versions rendered into this
	 * sandbox at provision. Written once at `setRunning`, never mutated. Absent =
	 * none rendered (or the record predates integrations).
	 */
	integrations: SessionIntegrationsSchema,
});

export type Session = z.infer<typeof SessionSchema>;

export const SessionIndexSchema = z.object({
	user_id: UserIdSchema,
	entries: z
		.array(z.object({ session_id: SessionIdSchema, project_id: ProjectIdSchema }))
		.refine((entries) => new Set(entries.map((entry) => entry.session_id)).size === entries.length)
		.meta({ 'x-unique-by': 'session_id' })
		.describe(
			'Each session_id must occur only once, including across different project_id values.',
		),
});
export type SessionIndexRecord = z.infer<typeof SessionIndexSchema>;

export const VersionPruneCutoffSchema = z.object({
	cutoff_version_id: VersionIdSchema,
});

export type VersionPruneCutoff = z.infer<typeof VersionPruneCutoffSchema>;

// --- App claim ---
//
// Legacy singleton claim, retained during pool migration. Release through
// SessionService; a CAS-written null holder prevents racing cleanup from
// deleting another holder's claim.
export const AppClaimSchema = z.object({
	session_id: SessionIdSchema.nullable(),
	claimed_at: utcTimestamp(),
});

export type AppClaim = z.infer<typeof AppClaimSchema>;

export const EditorClaimSchema = z.looseObject({
	session_id: SessionIdSchema.nullable(),
	sharing: z.enum(['shared', 'exclusive']),
	claimed_at: utcTimestamp(),
	transfer: z
		.looseObject({
			takeover_id: z.string().min(1).max(255),
			requested_by: UserIdSchema,
			expected_activity: z.enum(['active', 'idle', 'unknown', 'starting']),
			phase: z.enum(['requested', 'draining', 'ready']),
			requested_at: utcTimestamp(),
			drain_lease_id: z.string().min(1).max(255).optional(),
			drain_lease_expires_at: utcTimestamp().optional(),
			drain_lease_stage: z
				.enum(['capturing', 'snapshotting', 'destroying', 'finalizing'])
				.optional(),
			drain_lease_progress_deadline_at: utcTimestamp().optional(),
			replacement_session_id: SessionIdSchema.optional(),
		})
		.optional(),
});

export type EditorClaim = z.infer<typeof EditorClaimSchema>;

// Per-notebook workspace mutation lease at
// `projects/{pid}/notebooks/{nid}/workspace_mutation_claim.json`, written only
// by `NotebookWorkspaceService`. A lease past `expires_at` is stale and gets
// replaced, so a crashed mutator cannot wedge the workspace. `holder: null` is
// the free marker a release CAS-writes in place of a delete. A union rather
// than a refine so the generated bucket contract encodes the two valid states
// (released or held) instead of accepting a mixed one.
export const WorkspaceMutationClaimSchema = z.union([
	z.object({ holder: z.null(), expires_at: z.null() }),
	z.object({ holder: z.string().min(1), expires_at: utcTimestamp() }),
]);

export type WorkspaceMutationClaim = z.infer<typeof WorkspaceMutationClaimSchema>;

// --- Jobs ---
//
// A job is a per-notebook headless-run definition (schedule + policy) at
// `projects/{pid}/notebooks/{nid}/jobs/{job-id}/job.json`; a run is the record
// of one execution beside it. Both are CAS-managed mutable records with exactly
// one writer each (`JobsService`, `JobRunService`), `looseObject` for the same
// rolling-deploy reason as Session. Terminal runs are never rewritten; retention
// deletes whole `runs/{rid}/` prefixes.

export const RUN_STATUSES = [
	'queued',
	'provisioning',
	'running',
	'succeeded',
	'failed',
	'timed_out',
	'cancelled',
	'skipped',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const RUN_TRIGGERS = ['schedule', 'manual'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

/** `forbid` skips a scheduled fire while a run of the same job is still active. */
export const JOB_CONCURRENCY_POLICIES = ['forbid', 'allow'] as const;
export type JobConcurrencyPolicy = (typeof JOB_CONCURRENCY_POLICIES)[number];

export const JOB_NOTIFICATION_EVENTS = ['failure', 'success'] as const;
export type JobNotificationEvent = (typeof JOB_NOTIFICATION_EVENTS)[number];

export * from './services/jobs/parameters';

export const MAX_JOB_NAME_LENGTH = 120;
export const MAX_JOB_RETRIES = 5;
export const MAX_JOB_RETRY_BACKOFF_SECONDS = 3600;
export const DEFAULT_MAX_QUEUED_RUNS_PER_JOB = 20;
export const MIN_JOB_TIMEOUT_SECONDS = 60;

export const CURRENT_JOB_DEFINITION_VERSION = 1;
export const CURRENT_JOB_RUN_VERSION = 1;

export const JobRetryPolicySchema = z.looseObject({
	max_retries: z.number().int().min(0).max(MAX_JOB_RETRIES),
	backoff_seconds: z.number().int().min(0).max(MAX_JOB_RETRY_BACKOFF_SECONDS).default(60),
});

export type JobRetryPolicy = z.infer<typeof JobRetryPolicySchema>;

export const JobNotificationsSchema = z.looseObject({
	on: z
		.array(z.enum(JOB_NOTIFICATION_EVENTS))
		.min(1)
		.refine((events) => new Set(events).size === events.length, {
			error: 'Notification events must be unique',
		})
		.meta({ uniqueItems: true }),
});

export type JobNotifications = z.infer<typeof JobNotificationsSchema>;

export const JobDefinitionSchema = z
	.looseObject({
		schema_version: z.literal(CURRENT_JOB_DEFINITION_VERSION),
		id: JobIdSchema,
		notebook_id: NotebookIdSchema,
		project_id: ProjectIdSchema,
		name: z.string().min(1).max(MAX_JOB_NAME_LENGTH),
		enabled: z.boolean(),
		consumer_execution: z.boolean().optional(),
		consumer_history: z.enum(['private', 'shared']).optional(),
		/** Absent = manual-trigger only. */
		schedule: JobScheduleSchema.optional(),
		parameters: JobParametersSchema.optional(),
		parameter_schema: JobParameterSchema.optional(),
		retry: JobRetryPolicySchema.optional(),
		/** Absent = the deployment default; capped by MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS. */
		timeout_seconds: z.number().int().min(MIN_JOB_TIMEOUT_SECONDS).optional(),
		concurrency_policy: z.enum(JOB_CONCURRENCY_POLICIES).default('forbid'),
		/** Delivered through the project's alert destinations (`job.run.*` kinds). */
		notifications: JobNotificationsSchema.optional(),
		created_by: UserIdSchema,
		created_at: utcTimestamp(),
		updated_at: utcTimestamp(),
	})
	.superRefine((job, ctx) => {
		try {
			const parameters = normalizeJobParameters(job.parameter_schema, job.parameters);
			if (parameters !== undefined) job.parameters = parameters;
		} catch (error) {
			if (!(error instanceof ValidationError)) throw error;
			ctx.addIssue({ code: 'custom', path: ['parameters'], message: error.message });
		}
	});

export type JobDefinition = z.infer<typeof JobDefinitionSchema>;

export const RunErrorSchema = z.looseObject({ code: z.string(), message: z.string() });

export type RunError = z.infer<typeof RunErrorSchema>;

export const RunTagKeySchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
export const RunTagValueSchema = z.string().max(256);
export const RunTagsSchema = z
	.record(RunTagKeySchema, RunTagValueSchema)
	.refine((tags) => Object.keys(tags).length <= 32, 'At most 32 tags are allowed')
	.refine(
		(tags) => new TextEncoder().encode(JSON.stringify(tags)).length <= 8192,
		'Tags must fit in 8192 UTF-8 bytes',
	)
	.meta({ maxProperties: 32 });
export type RunTags = z.infer<typeof RunTagsSchema>;

export const MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES = 2048;
export const RunDiagnosticSummarySchema = z
	.string()
	.min(1)
	.max(MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES)
	.refine((text) => /[^\s\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text))
	.refine((text) => !/\p{Cs}/u.test(text))
	.refine((text) => !/\p{Cc}/u.test(text.replaceAll(/[\t\r\n]/g, '')))
	.refine((text) => new TextEncoder().encode(text).length <= MAX_RUN_DIAGNOSTIC_SUMMARY_BYTES);

export const RunMetadataSchema = z
	.record(RunTagKeySchema, z.union([z.string().max(2048), z.number(), z.boolean()]))
	.refine((value) => Object.keys(value).length <= 32, 'At most 32 metadata entries are allowed')
	.refine(
		(value) => new TextEncoder().encode(JSON.stringify(value)).length <= 8192,
		'Metadata must fit in 8192 UTF-8 bytes',
	)
	.meta({ maxProperties: 32 });
export type RunMetadata = z.infer<typeof RunMetadataSchema>;
export const RunMetadataPatchSchema = z
	.record(RunTagKeySchema, z.union([z.string().max(2048), z.number(), z.boolean(), z.null()]))
	.refine((value) => Object.keys(value).length <= 32, 'At most 32 patch entries are allowed')
	.refine(
		(value) => new TextEncoder().encode(JSON.stringify(value)).length <= 8192,
		'Patch must fit in 8192 UTF-8 bytes',
	);
export const RunStopRequestSchema = z.object({
	requested_at: utcTimestamp(),
	deadline_at: utcTimestamp(),
	requested_by: UserIdSchema,
	acknowledged_at: utcTimestamp().optional(),
});
export const RunStopBodySchema = z.strictObject({
	grace_seconds: z.number().int().min(1).max(300).optional(),
});
export const ProjectRunIndexSchema = z.object({
	notebook_id: NotebookIdSchema,
	job_id: JobIdSchema,
	run_id: RunIdSchema,
});
export type ProjectRunIndex = z.infer<typeof ProjectRunIndexSchema>;

export const JOB_CAPTURE_KINDS = ['snapshot', 'events'] as const;
export const JobCaptureUploadSchema = ProjectRunIndexSchema.extend({
	id: z.uuid(),
	project_id: ProjectIdSchema,
	kind: z.enum(JOB_CAPTURE_KINDS),
});
export type JobCaptureUpload = z.infer<typeof JobCaptureUploadSchema>;

export const JobCaptureFileSchema = z.object({
	format: z.literal(JOB_CAPTURE_FORMAT),
	status: z.enum(['complete', 'incomplete', 'truncated']),
	bytes: z.number().int().positive().max(MAX_JOB_CAPTURE_BYTES),
});

export const JobRunSchema = z.looseObject({
	capture: z
		.object({
			snapshot: JobCaptureFileSchema.optional(),
			events: JobCaptureFileSchema.optional(),
		})
		.optional(),
	scheduling_metadata: SchedulingMetadataSchema.optional(),
	metadata: RunMetadataSchema.optional(),
	initial_metadata: RunMetadataSchema.optional(),
	diagnostic_summary: RunDiagnosticSummarySchema.optional(),
	stop_request: RunStopRequestSchema.optional(),
	execution_credential_hash: z.string().optional(),
	tags: RunTagsSchema.optional(),
	schema_version: z.literal(CURRENT_JOB_RUN_VERSION),
	run_id: RunIdSchema,
	job_id: JobIdSchema,
	notebook_id: NotebookIdSchema,
	project_id: ProjectIdSchema,
	status: z.enum(RUN_STATUSES),
	trigger: z.enum(RUN_TRIGGERS),
	/** Manual runs only; scheduled runs attribute to the job. */
	triggered_by: UserIdSchema.optional(),
	/** The occurrence this scheduled run fired for. */
	scheduled_for: utcTimestamp().optional(),
	/** The notebook head at enqueue time — the same provenance app sessions carry. */
	source_version_id: VersionIdSchema.optional(),
	/** As-executed parameters, persisted for audit. */
	parameters: JobParametersSchema.optional(),
	attempt: z.number().int().min(1).default(1),
	retry_of: RunIdSchema.optional(),
	/** Stamped when the run goes `provisioning`; the reconciler reads it. */
	sandbox_id: SandboxIdSchema.optional(),
	/** Credential-free locator for reattaching to the sandbox of a `live` run. */
	reconnect_reference: SandboxReconnectReferenceSchema.optional(),
	/**
	 * Set when the run executes under a marimo host, so it can be followed while `running`.
	 * `workdir` is the sandbox directory that holds the host descriptor.
	 */
	live: z.looseObject({ workdir: z.string().min(1) }).optional(),
	/** The sandbox image and compute the run provisioned with — the same provenance a session carries. */
	image: z.string().optional(),
	compute_profile: z.string().optional(),
	compute_resources: ComputeResourceRecordSchema.optional(),
	timeout_seconds: z.number().int().min(1),
	queued_at: utcTimestamp(),
	/** A retry's backoff: not dispatched before this instant. */
	eligible_at: utcTimestamp().optional(),
	started_at: utcTimestamp().optional(),
	finished_at: utcTimestamp().optional(),
	/** Watchdog anchor: a run still active past this instant is timed out. */
	deadline_at: utcTimestamp().optional(),
	exit_code: z.number().int().optional(),
	/** Sanitized like a session's `error`; never carries secret material. */
	error: RunErrorSchema.optional(),
	output: z
		.looseObject({
			html_bytes: z.number().int().nonnegative(),
			logs_bytes: z.number().int().nonnegative().optional(),
		})
		.optional(),
	cancelled_by: UserIdSchema.optional(),
});

export type JobRun = z.infer<typeof JobRunSchema>;

const StoredJobVersionSchema = z.looseObject({ schema_version: SchemaVersionSchema });

export function parseStoredJobDefinition(value: unknown, what: string): JobDefinition {
	const { schema_version } = parseStored(StoredJobVersionSchema, value, what);
	switch (schema_version) {
		case 1:
			return parseStored(JobDefinitionSchema, value, what);
		default:
			throw new StoredObjectError(what, 'schema_mismatch', {
				issues: [{ path: 'schema_version', code: 'unsupported_version' }],
			});
	}
}

export async function readStoredJobDefinition(
	body: { json(): Promise<unknown> },
	what: string,
): Promise<JobDefinition> {
	return parseStoredJobDefinition(await readStoredJson(body, what), what);
}

export function parseStoredJobRun(value: unknown, what: string): JobRun {
	const { schema_version } = parseStored(StoredJobVersionSchema, value, what);
	switch (schema_version) {
		case 1:
			return parseStored(JobRunSchema, value, what);
		default:
			throw new StoredObjectError(what, 'schema_mismatch', {
				issues: [{ path: 'schema_version', code: 'unsupported_version' }],
			});
	}
}

export async function readStoredJobRun(
	body: { json(): Promise<unknown> },
	what: string,
): Promise<JobRun> {
	return parseStoredJobRun(await readStoredJson(body, what), what);
}

/** Scheduled-fire claim: create-if-absent, immutable (see `paths.job().occurrence`). */
export const JobOccurrenceSchema = z.object({
	run_id: RunIdSchema,
	fired_at: utcTimestamp(),
	outcome: z.enum(['run', 'skip']).optional(),
});

export type JobOccurrence = z.infer<typeof JobOccurrenceSchema>;

/** Execution/finalization marker under `_system/job-runs/` (see `paths.jobRunMarker`). */
export const JobRunMarkerSchema = z.object({
	run_id: RunIdSchema,
	continuation_run_id: RunIdSchema,
	job_id: JobIdSchema,
	notebook_id: NotebookIdSchema,
	project_id: ProjectIdSchema,
	created_at: utcTimestamp(),
});

export type JobRunMarker = z.infer<typeof JobRunMarkerSchema>;

// Explicit picks (not rest-spreads): both schemas are loose, so preserved unknown
// keys must never leak into a response.
export type PublicJobDefinition = Pick<
	JobDefinition,
	| 'id'
	| 'notebook_id'
	| 'project_id'
	| 'name'
	| 'enabled'
	| 'consumer_execution'
	| 'consumer_history'
	| 'schedule'
	| 'parameters'
	| 'parameter_schema'
	| 'retry'
	| 'timeout_seconds'
	| 'concurrency_policy'
	| 'notifications'
	| 'created_by'
	| 'created_at'
	| 'updated_at'
>;

export function toPublicJobDefinition(job: JobDefinition): PublicJobDefinition {
	return {
		id: job.id,
		notebook_id: job.notebook_id,
		project_id: job.project_id,
		name: job.name,
		enabled: job.enabled,
		consumer_execution: job.consumer_execution ?? false,
		consumer_history: job.consumer_history ?? 'private',
		...(job.schedule !== undefined
			? { schedule: { cron: job.schedule.cron, timezone: job.schedule.timezone } }
			: {}),
		...(job.parameter_schema !== undefined ? { parameter_schema: job.parameter_schema } : {}),
		...(job.parameters !== undefined ? { parameters: job.parameters } : {}),
		...(job.retry !== undefined
			? {
					retry: {
						max_retries: job.retry.max_retries,
						backoff_seconds: job.retry.backoff_seconds,
					},
				}
			: {}),
		...(job.timeout_seconds !== undefined ? { timeout_seconds: job.timeout_seconds } : {}),
		concurrency_policy: job.concurrency_policy,
		...(job.notifications !== undefined ? { notifications: { on: job.notifications.on } } : {}),
		created_by: job.created_by,
		created_at: job.created_at,
		updated_at: job.updated_at,
	};
}

export type PublicJobRun = Pick<
	JobRun,
	| 'tags'
	| 'metadata'
	| 'diagnostic_summary'
	| 'stop_request'
	| 'run_id'
	| 'job_id'
	| 'notebook_id'
	| 'project_id'
	| 'status'
	| 'trigger'
	| 'triggered_by'
	| 'scheduled_for'
	| 'source_version_id'
	| 'parameters'
	| 'attempt'
	| 'retry_of'
	| 'image'
	| 'compute_profile'
	| 'scheduling_metadata'
	| 'compute_resources'
	| 'timeout_seconds'
	| 'queued_at'
	| 'eligible_at'
	| 'started_at'
	| 'finished_at'
	| 'deadline_at'
	| 'exit_code'
	| 'error'
	| 'output'
	| 'cancelled_by'
> & {
	/** The run executes under a marimo host and can be followed while it is running. */
	live?: boolean;
};

export function toPublicJobRun(run: JobRun): PublicJobRun {
	return {
		metadata: run.metadata,
		...(run.diagnostic_summary !== undefined ? { diagnostic_summary: run.diagnostic_summary } : {}),
		stop_request: run.stop_request,
		tags: run.tags,
		run_id: run.run_id,
		job_id: run.job_id,
		notebook_id: run.notebook_id,
		project_id: run.project_id,
		status: run.status,
		trigger: run.trigger,
		...(run.triggered_by !== undefined ? { triggered_by: run.triggered_by } : {}),
		...(run.scheduled_for !== undefined ? { scheduled_for: run.scheduled_for } : {}),
		...(run.source_version_id !== undefined ? { source_version_id: run.source_version_id } : {}),
		...(run.parameters !== undefined ? { parameters: run.parameters } : {}),
		attempt: run.attempt,
		...(run.retry_of !== undefined ? { retry_of: run.retry_of } : {}),
		...(run.image !== undefined ? { image: run.image } : {}),
		...(run.compute_profile !== undefined ? { compute_profile: run.compute_profile } : {}),
		...(run.scheduling_metadata ? { scheduling_metadata: run.scheduling_metadata } : {}),
		...(run.compute_resources !== undefined
			? {
					compute_resources: {
						...(run.compute_resources.cpu !== undefined ? { cpu: run.compute_resources.cpu } : {}),
						...(run.compute_resources.memory_bytes !== undefined
							? { memory_bytes: run.compute_resources.memory_bytes }
							: {}),
						...(run.compute_resources.gpu !== undefined ? { gpu: run.compute_resources.gpu } : {}),
					},
				}
			: {}),
		timeout_seconds: run.timeout_seconds,
		queued_at: run.queued_at,
		...(run.eligible_at !== undefined ? { eligible_at: run.eligible_at } : {}),
		...(run.started_at !== undefined ? { started_at: run.started_at } : {}),
		...(run.finished_at !== undefined ? { finished_at: run.finished_at } : {}),
		...(run.deadline_at !== undefined ? { deadline_at: run.deadline_at } : {}),
		...(run.exit_code !== undefined ? { exit_code: run.exit_code } : {}),
		...(run.error !== undefined
			? { error: { code: run.error.code, message: run.error.message } }
			: {}),
		...(run.output !== undefined
			? {
					output: {
						html_bytes: run.output.html_bytes,
						...(run.output.logs_bytes !== undefined ? { logs_bytes: run.output.logs_bytes } : {}),
					},
				}
			: {}),
		...(run.cancelled_by !== undefined ? { cancelled_by: run.cancelled_by } : {}),
		...(run.live !== undefined ? { live: true } : {}),
	};
}

// --- Identity ---
//
// A directory record mapping a stable user id (the auth `sub`) to its current
// human-readable identity. Upserted on every authenticated request (throttled),
// so it never goes stale: opaque ids stored as `author`/`user_id` foreign keys
// are resolved against this directory at read time. IdentityService owns these
// mutable per-user records and updates them with ETag compare-and-swap.
export const IdentitySchema = z.object({
	id: UserIdSchema,
	// Keep legacy reads permissive. IdentityService validates new writes so an
	// older invalid record remains readable and can be repaired after sign-in.
	email: z.string(),
	name: z.string(),
	picture_url: z.url({ protocol: /^https$/ }).optional(),
	suspended_at: utcTimestamp().optional(),
	updated_at: utcTimestamp(),
});

export type Identity = z.infer<typeof IdentitySchema>;

// --- Personal access token ---
//
// A machine credential acting as its issuing user (CI, scripts, the CLI). Only
// the SHA-256 of the secret is stored. A mutable per-token object (the coarse
// `last_used_at` refresh rewrites it), so it carries no `schema_version`.
//
// `looseObject` for the same rolling-deploy reason as the snapshot schemas: the
// `last_used_at` touch reads-modifies-writes the whole record, so a strict parse
// would strip fields a newer replica added and silently downgrade the object.
// The API projection (`toResponse` in routes/tokens.ts) is an explicit pick, so
// preserved unknown keys never leak into a response.
const TokenBaseSchema = {
	id: TokenIdSchema,
	user_id: UserIdSchema,
	name: z.string(),
	/** Lowercase-hex SHA-256 of the token secret. Never leaves the server. */
	hash: z.string(),
	created_at: utcTimestamp(),
	expires_at: utcTimestamp().optional(),
	/** Daily-coalesced usage marker; concurrent touches are intentionally last-writer-wins. */
	last_used_at: utcTimestamp().optional(),
};

export const TokenSchema = z
	.looseObject({
		...TokenBaseSchema,
		credential_version: z.literal(2).optional(),
		mcp_resource: z.url().optional(),
		grant: TokenGrantSchema.optional(),
		oauth: z
			.object({
				client_id: z.string().min(1),
				resource: z.url(),
				scopes: z.array(z.string().min(1)).min(1),
			})
			.optional(),
	})
	.refine(
		(token) => (token.credential_version === 2) === (token.grant !== undefined),
		'A version 2 token must have a grant, and a grant requires version 2',
	)
	.refine(
		(token) => token.oauth === undefined || token.credential_version === 2,
		'An OAuth token must be a version 2 token',
	)
	.refine(
		(token) =>
			token.mcp_resource === undefined ||
			(token.credential_version === 2 && token.oauth === undefined),
		'A manual MCP token requires a version 2 grant and cannot have an OAuth binding',
	)
	.meta({
		not: { required: ['mcp_resource', 'oauth'] },
		dependentRequired: {
			credential_version: ['grant'],
			grant: ['credential_version'],
			oauth: ['credential_version', 'grant'],
			mcp_resource: ['credential_version', 'grant'],
		},
	});

export type Token = z.infer<typeof TokenSchema>;

// Explicit Pick (not Omit): the schema is loose, so `Token` carries an index
// signature; `Omit` would collapse the named keys under it (and preserved
// unknown fields must never leak into a response anyway — same reasoning as
// `toPublicProjectEntry`). The one field to hide is `hash`.
export type PublicToken = Pick<
	Token,
	| 'id'
	| 'user_id'
	| 'name'
	| 'created_at'
	| 'expires_at'
	| 'last_used_at'
	| 'grant'
	| 'mcp_resource'
>;
export function toPublicToken(token: Token): PublicToken {
	return {
		id: token.id,
		user_id: token.user_id,
		name: token.name,
		created_at: token.created_at,
		...(token.expires_at !== undefined ? { expires_at: token.expires_at } : {}),
		...(token.last_used_at !== undefined ? { last_used_at: token.last_used_at } : {}),
		...(token.grant !== undefined ? { grant: token.grant } : {}),
		...(token.mcp_resource !== undefined ? { mcp_resource: token.mcp_resource } : {}),
	};
}

// --- Event ---

export const EventSchema = z.looseObject({
	id: z.string().min(1),
	schema_version: SchemaVersionSchema,
	ts: utcTimestamp(),
	event: z.string(),
	actor: UserIdSchema,
});

export type Event = z.infer<typeof EventSchema>;

export const EventIdempotencyMarkerSchema = z.object({
	event_id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/),
	body: z.string(),
});
