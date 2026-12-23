// Shared domain enums — the single source of truth for the small set of closed
// string unions used across the schema, services, and the API layer. Kept here
// (rather than inline `z.enum([...])`) so the core persistence schemas and the
// API response schemas validate against the same list instead of two hand-kept
// copies that can drift.

/** Lifecycle of a notebook. 'deleted' is a soft-delete tombstone. */
export const NOTEBOOK_STATUSES = ['draft', 'active', 'archived', 'deleted'] as const;
export type NotebookStatus = (typeof NOTEBOOK_STATUSES)[number];

/** Lifecycle of a project. 'deleted' is a soft-delete tombstone. */
export const PROJECT_STATUSES = ['active', 'deleted'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/**
 * Lifecycle of a kernel session. Live: `starting` (provisioning), `running`.
 * Leaving: `terminating` (stop requested, teardown in flight). Terminal (sticky):
 * `terminated` (clean stop), `failed` (provision/runtime error), `expired` (TTL).
 * Transitions are enforced by `services/runtime/sessionState.ts`.
 */
export const SESSION_STATUSES = [
	'starting',
	'running',
	'terminating',
	'terminated',
	'failed',
	'expired',
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const SANDBOX_STARTUP_PHASES = ['allocating', 'workspace', 'starting'] as const;
export type SandboxStartupPhase = (typeof SANDBOX_STARTUP_PHASES)[number];
export const STARTUP_DETAIL_MAX_LENGTH = 240;

/**
 * How a session's kernel serves the notebook. `edit` is the marimo editor
 * (shared, exclusive, or discard-only according to its policy); `app` serves it read-only via
 * `marimo run` — a per-notebook singleton shared by all editors, provisioned
 * copy-only, never written back. Named for what the user gets (an app), not
 * the CLI subcommand that implements it.
 */
export const SESSION_MODES = ['edit', 'app'] as const;
export type SessionMode = (typeof SESSION_MODES)[number];

/** Whether project editors share one persistent sandbox or use exclusive ownership. */
export const EDITOR_SANDBOX_SHARING_VALUES = ['shared', 'exclusive'] as const;
export type EditorSandboxSharing = (typeof EDITOR_SANDBOX_SHARING_VALUES)[number];

/** Where a notebook's source lives. `git` = a repository synced from an external host. */
export const SOURCE_TYPES = ['local', 'git'] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

/**
 * RANK in authz.ts orders role grants, not all runtime capabilities:
 * app-user always admits apps, while viewer runtime access depends on viewer mode.
 * Admin is reserved for owners, super admins, and legacy memberships.
 */
export const ROLES = ['admin', 'manager', 'editor', 'viewer', 'app-user'] as const;
export type Role = (typeof ROLES)[number];

/** Roles that project managers may grant to members and deployment defaults. */
export const ASSIGNABLE_ROLES = ['manager', 'editor', 'viewer', 'app-user'] as const;
export type AssignableRole = (typeof ASSIGNABLE_ROLES)[number];

/**
 * What an effective `viewer` gets (config: MARIMOHUB_VIEWER_MODE), ordered
 * least → most access; each tier is a superset of the previous. `static`
 * serves the last captured HTML snapshot — no compute, no code execution.
 * `applications` additionally admits viewers to the shared notebook app.
 * `ephemeral-sandbox` additionally provisions a real edit kernel whose session
 * is never written back (no version, snapshot, or workspace mutation on
 * teardown). Editors and above are unaffected.
 */
export const VIEWER_MODES = ['static', 'applications', 'ephemeral-sandbox'] as const;
export type ViewerMode = (typeof VIEWER_MODES)[number];

/**
 * The session modes an effective viewer may start or attach to, per viewer
 * mode — the single table behind every viewer-admission branch. What the
 * admitted session IS comes from `MODE_POLICY[mode].viewerSession`.
 */
export const VIEWER_SESSION_MODES: Record<ViewerMode, readonly SessionMode[]> = {
	static: [],
	applications: ['app'],
	'ephemeral-sandbox': ['app', 'edit'],
};

/**
 * The `VIEWER_SESSION_MODES` row for a possibly-unset viewer mode. Unset — and
 * any out-of-enum value an untyped library caller wires into the policy —
 * fails closed to `static` (grant nothing) instead of throwing inside an
 * authorization gate.
 */
export function viewerSessionModes(mode: ViewerMode | undefined): readonly SessionMode[] {
	return VIEWER_SESSION_MODES[mode ?? 'static'] ?? VIEWER_SESSION_MODES.static;
}

/** Port the marimo kernel listens on inside every sandbox (provisioner + probes). */
export const MARIMO_PORT = 2718;

// Whole-file reads (including sandbox restore/capture) need a size check before
// buffering. Workspace limits can be configured independently; git and archive
// ingestion, including packed sandbox archive restore, retain fixed bounds.

/** Default per-file workspace limit. Sandbox copies can also require base64 expansion. */
export const MAX_WORKSPACE_FILE_BYTES = 25 * 1024 * 1024; // 25MB
/** Total bytes retained in one mutable local workspace mirror. */
export const MAX_WORKSPACE_BYTES = 100 * 1024 * 1024; // 100MB
/** Files retained in one mutable local workspace mirror. Directory markers do not count. */
export const MAX_WORKSPACE_FILES = 1000;

export const MAX_JOB_CAPTURE_BYTES = 16 * 1024 * 1024;
export const JOB_CAPTURE_FORMAT = 'marimohub.job-events.v1';

/**
 * Per-file cap for session artifacts read off the sandbox on teardown (marimo's
 * rendered HTML and session JSON, plus the source files). An artifact beyond
 * this is omitted rather than buffered into a string.
 */
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024; // 25MB

/**
 * Cap on inbound HTTP request bodies. The API buffers request bodies in full
 * (Hono parses JSON in memory), so this bounds the ingest path (e.g. notebook
 * code POSTs) before anything is buffered.
 */
export const MAX_REQUEST_BYTES = 10 * 1024 * 1024; // 10MB

export const MAX_RESOLVED_USERS = 100;

export const MAX_SKILLS = 16;
export const MAX_SKILL_BYTES = 64 * 1024;

/**
 * Max concurrent object reads when a service scans a prefix (list-then-get-each).
 * Object storage handles high request concurrency well, so this turns an N-round-
 * trip sequential scan into bounded-parallel fan-out — bounded so a huge prefix
 * can't open unbounded sockets. Used with `mapWithConcurrency`.
 */
export const BUCKET_SCAN_CONCURRENCY = 16;

/**
 * Max concurrent object writes when a saga step persists a batch of blobs (e.g. a
 * notebook create, or a git-sync push whose file count is unbounded). Bounds the
 * fan-out so a large push can't fire thousands of simultaneous puts. Used by
 * `compensableWrite`.
 */
export const BUCKET_WRITE_CONCURRENCY = 16;

/** Max parsed records held by each ETag-validated metadata or session-record cache. */
export const METADATA_CACHE_MAX_ENTRIES = 10_000;

/** Notebook metadata outnumbers projects, so its validated cache holds more entries. */
export const NOTEBOOK_META_CACHE_MAX_ENTRIES = 50_000;

export const APP_HEARTBEAT_INTERVAL_MS = 30_000;
export const APP_USER_LEASE_MS = 240_000;
export const APP_PRESENCE_PERSIST_INTERVAL_MS = 60_000;
export const APP_RECONNECT_GRACE_MS = 15_000;
