import { Millis } from '@marimo-hub/core/duration';
import type { PersonalOAuthProfiles } from '@marimo-hub/core/ports/integrations';
import type { ChatRating } from '@marimo-hub/core/chat';
import type { ChatRuntime } from './chat/runtime';
import type { ChatTraceBatch } from './chat/tracing';
import { DEFAULT_MAX_QUEUED_RUNS_PER_JOB } from '@marimo-hub/core';
import type { PromiseMemo } from '@marimo-hub/core/cache';
import type { SearchService, SearchIndexer } from '@marimo-hub/core/search';
import type { WorkspaceLimits } from '@marimo-hub/core/remote-workspace';
import type { DeploymentThemeConfig } from '@marimo-hub/core/theme';
import type { NotebookBridgeRuntime } from '@marimo-hub/core/ports/notebook-bridge';
import type { Hono, MiddlewareHandler } from 'hono';
import type { LanguageModel, ToolLoopAgentSettings } from 'ai';
import type {
	DeploymentSkill,
	SourceControlAccountService,
	BackgroundWork,
	AppPoolPolicy,
	WarmPoolService,
	ResourceSecurityPolicy,
	AuthenticatedPrincipal,
	Authenticator,
	AssignableRole,
	AuthEntitlement,
	AuthUser,
	Bucket,
	BucketConfig,
	ComputeResources,
	createServices,
	EditorSandboxSharing,
	FederationTarget,
	ProjectIntegrationsService,
	ChatTraceDestination,
	KernelProbe,
	Metrics,
	Notifier,
	OrgIntegrationsService,
	PreflightReport,
	ProjectAlertDispatcher,
	ProjectAlertStore,
	SandboxExposure,
	SandboxProvider,
	SandboxUserHome,
	SessionMode,
	SessionRetirerDeps,
	Seconds,
	SourceControlRegistry,
	ViewerMode,
	WorkloadIdentityIssuer,
	NotebookId,
	ProjectId,
	UserId,
} from '@marimo-hub/core';

/** The service bundle produced by `createServices(bucket)` in @marimo-hub/core. */
export type Services = ReturnType<typeof createServices>;

/**
 * Workload Identity Federation capability, consolidated so it is
 * all-present-or-absent. The hub mints project-scoped OIDC tokens with `issuer`
 * and exchanges them via `target`. Projects may override the deployment default.
 * One target per deployment for now — promote to a keyed map when a second is real.
 */
export interface WifConfig {
	defaultEnabled: boolean;
	issuer: Pick<WorkloadIdentityIssuer, 'mint' | 'jwks'>;
	/** Public issuer URL: the token `iss` and the OIDC discovery `issuer`. */
	issuerUrl: string;
	/** The federation target (broker + audience + object store) sessions exchange against. */
	target: FederationTarget;
	credentialsEndpoint?: { keyMaterial: string };
}

/**
 * The marimohub-owned session lifetime policy (config: `MARIMOHUB_SESSION_*`).
 * `expires_at` is stamped from `maxLifetimeMs` when a session goes running; the
 * server's lifecycle sweep (apps/server) enforces the rest. All durations in ms.
 */
export interface SessionLifetimeConfig {
	/** Hard session lifetime → graceful save + teardown by the lifecycle sweep. */
	maxLifetimeMs: Millis;
	/** Reap after a stale heartbeat and no connections; apps may override the general deadline. */
	idleTimeoutMsByMode: Record<SessionMode, Millis>;
	/** Periodic save cadence for live sessions; 0 disables periodic snapshots. */
	snapshotIntervalMs: Millis;
	/** How far `expires_at` slides when editors are still connected at the deadline. */
	extensionMs: Millis;
	/** Consult the kernel's connection count before a lifetime/idle teardown. */
	connectionAware: boolean;
	/** How often the lifecycle sweep runs. */
	sweepIntervalMs: Millis;
}

/**
 * Notebook jobs (config: `MARIMOHUB_JOBS_*`). The API validates definitions and
 * enqueues runs against these; the maintenance replica's scheduler dispatches
 * and enforces them. Entrypoints use `DEFAULT_JOBS_CONFIG` when jobs are enabled.
 */
export interface JobsConfig {
	/** Scheduler/dispatcher interval on the maintenance replica. */
	tickMs: Millis;
	/** Deployment-wide cap on runs holding a sandbox. */
	maxConcurrentRuns: number;
	/** Per-project slice of the above. */
	maxConcurrentRunsPerProject: number;
	/** Manual admission cap per job; undefined uses DEFAULT_MAX_QUEUED_RUNS_PER_JOB. */
	maxQueuedRunsPerJob?: number;
	/** Definition cap per notebook; undefined = unlimited. */
	maxPerNotebook?: number;
	/** Run deadline when the job sets none. */
	defaultTimeoutMs: Millis;
	/** Ceiling on a job's own `timeout_seconds`. */
	maxTimeoutMs: Millis;
	/** Run records + outputs older than this are pruned by maintenance. */
	runRetentionMs: Millis;
	/** How stale an occurrence may be and still fire (once). */
	catchupWindowMs: Millis;
	/**
	 * Execute runs under a marimo host so they can be followed while running.
	 * `signingSecret` keys the per-user, per-run follow tokens.
	 */
	liveRuns?: { signingSecret: string };
}

export const DEFAULT_JOBS_CONFIG: JobsConfig = {
	tickMs: Millis.minutes(1),
	maxConcurrentRuns: 5,
	maxConcurrentRunsPerProject: 2,
	maxQueuedRunsPerJob: DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
	maxPerNotebook: 5,
	defaultTimeoutMs: Millis.minutes(30),
	maxTimeoutMs: Millis.hours(4),
	runRetentionMs: Millis.days(30),
	catchupWindowMs: Millis.minutes(10),
};

export interface SandboxComputeProfile {
	name: string;
	resources: ComputeResources;
}

export interface SandboxUserHomeResolver {
	resolve(user: AuthUser): SandboxUserHome;
}

/** Everything about how a notebook sandbox is mounted, exposed, and persisted. */
export interface SandboxConfig {
	personalOAuth?: {
		profiles: PersonalOAuthProfiles;
		ownerIngress: boolean;
	};
	gitIdentity?: 'none' | 'user';
	/** Ingress identity headers stripped before HTTP and WebSocket kernel forwarding. */
	credentialHeaders?: readonly string[];
	/** Bucket connection info the sandbox mounts for notebook files (was `c.env.R2_*`). */
	bucket: BucketConfig;
	/** Public hostname used when exposing kernel ports (was `c.env.SANDBOX_HOSTNAME`). */
	hostname: string;
	/**
	 * Working directory inside the sandbox where notebook files land and marimo
	 * runs. Must be writable by the sandbox image's user — e.g. the marimo OSS
	 * image runs as a non-root user with no `/workspace`. Config:
	 * MARIMOHUB_COMPUTE_WORKDIR. Defaults to `/workspace`.
	 */
	workdir: string;
	/**
	 * Optional base URL marimo loads its frontend assets from (passed to the kernel
	 * as `--asset-url`), e.g. a CDN. Config: MARIMOHUB_COMPUTE_ASSET_URL.
	 * Undefined = use the image's bundled assets.
	 */
	assetUrl?: string;
	/** Isolated static browser runtime. No sandbox is allocated for this launch mode. */
	browserRuntimeUrl?: string;
	/** Composition roots supply the offline runtime payload to enable notebook URL mirroring. */
	notebookBridge?: NotebookBridgeRuntime;
	/**
	 * How long a session provision waits for the marimo kernel to come up before
	 * failing the start (config: MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS).
	 * Undefined = the core default (2 minutes). Also served on
	 * `/api/v1/capabilities` so the client bounds its own startup wait with the
	 * same value.
	 */
	startupTimeoutMs?: Millis;
	/**
	 * How kernels are surfaced to the browser (config: MARIMOHUB_SANDBOX_EXPOSURE):
	 * `subdomain` (direct, isolated domain) or `proxy` (forwarded through the app at
	 * `…/proxy/<token>/`), independent of the compute backend. Optional — `createApi`
	 * defaults it to `subdomain` when omitted. A `ProxyExposure` carries its own
	 * routing-token signing secret, so no separate secret field is needed.
	 */
	exposure?: SandboxExposure;
	/** Native marimo token authentication for new sessions. Defaults to off. */
	auth?: 'on' | 'off';
	/**
	 * Public URL for browser links (MARIMOHUB_APP_BASE_URL). Can include a path prefix.
	 * Falls back to the request origin when unset.
	 */
	appBaseUrl?: string;
	/**
	 * Whether a notebook's non-source runtime files survive a session
	 * (config: MARIMOHUB_PERSIST_WORKSPACE). `source` persists only the source
	 * files (`notebook.py` + `pyproject.toml`); `workspace` also captures the rest
	 * of the working dir into `workspace/` on teardown and restores it next session.
	 */
	persistWorkspace: 'source' | 'workspace';
	/** Retain editors on incomplete workspace capture during explicit stops, expiry and reclamation. */
	requireWorkspaceOnStop?: boolean;
	beforeEditorExpiry?: SessionRetirerDeps['beforeEditorExpiry'];
	automaticThumbnails?: boolean;
	/**
	 * Serve a notebook's saved editor page while its sandbox starts, and capture that page
	 * on save. Requires proxy exposure and a shared asset origin. Config: MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW.
	 */
	instantNotebookPreview?: boolean;
	thumbnailDeadline?: () => number | undefined;
	/**
	 * Session lifetime policy. Optional — absent (library/Workers wiring, tests)
	 * means sessions get no `expires_at` and no lifecycle sweep runs; the
	 * heartbeat reaper and provider caps are the only lifetime bounds.
	 */
	sessionLifetime?: SessionLifetimeConfig;
	/**
	 * Selectable sandbox images, in order — `images[0]` is the default every
	 * notebook uses unless it stores a `base_image` choice
	 * (config: MARIMOHUB_COMPUTE_IMAGE as a comma-separated list; template ids for
	 * e2b). Empty/absent = no picker; the compute adapter's own default applies.
	 */
	images?: string[];
	/** Resources from the deployment's default compute profile. */
	resources?: ComputeResources;
	/** Name of the default compute profile, persisted on newly-created sessions. */
	computeProfile?: string;
	appComputeProfiles?: SandboxComputeProfile[];
	/** Ordered profiles available to session provisioning; the first is the default. */
	computeProfiles?: SandboxComputeProfile[];
	/** Whether editors may persist a non-default profile on a notebook. */
	computeProfileOverride?: 'none' | 'editors';
	previewComputeProfile?: string;
	/** Resolve personal storage for owner-isolated editor sandboxes. */
	userHome?: SandboxUserHomeResolver;
	surfaces?: {
		vscode?: {
			flavor: 'code-server' | 'openvscode';
			start: 'on-demand' | 'eager';
			port: number;
			settings: Record<string, unknown>;
			extensionGallery: string;
			embed: 'tab' | 'iframe';
		};
		opencode?: {
			start: 'on-demand' | 'eager';
			port: number;
			embed: 'tab' | 'iframe';
		};
	};
}

/**
 * Managed-AI capability: the upstream provider the proxy fronts plus the secret it
 * signs/verifies session tokens with. Present enables auto-injection of marimo AI
 * config into every session and the `/api/ai/v1` proxy; absent disables both. The
 * upstream credentials live server-side and are NEVER injected into a sandbox.
 */
export interface AiProxyConfig {
	/** Upstream OpenAI-compatible base URL; the proxy POSTs to `<base>/chat/completions`. */
	upstreamBaseUrl: string;
	/** The real upstream provider key — server-side only. Omitted for request-signed backends. */
	upstreamApiKey?: string;
	/** Optional fetch adapter that authenticates the upstream request (for example, AWS SigV4). */
	upstreamFetch?: (request: Request) => Promise<Response>;
	/**
	 * Optional `OpenAI-Project` header value sent upstream (e.g. W&B Inference uses
	 * it as `entity/project` for usage attribution). Omit for providers that ignore it.
	 */
	upstreamProject?: string;
	/** Default upstream model id surfaced to marimo (e.g. `gpt-4o-mini`). */
	model: string;
	/** Secret used to sign/verify the per-session token (the auth session secret). */
	signingSecret: string;
	/** Optional allowlist of upstream model ids; off-list requests fall back to `model`. */
	allowedModels?: string[];
	maxTokens?: number;
	rules?: string;
	/** Session-token lifetime in seconds. */
	tokenTtlSeconds?: Seconds;
	/** Default inference model when no custom project chat runtime is configured. */
	languageModel?: LanguageModel;
	/** Builds an alternate inference model after chat validates the id. */
	languageModelFor?: (id: string) => LanguageModel;
	chatRuntime?: ChatRuntime;
	/** Provider options sent with every chat call (reasoning settings and the like). */
	chatProviderOptions?: NonNullable<ToolLoopAgentSettings['providerOptions']>;
	/** Project chat budgets; absent disables chat even when a language model exists. */
	chat?: ChatConfig;
	generateSql?: (input: {
		fileSource?: boolean;
		mode: 'generate' | 'revise';
		instruction: string;
		sql?: string;
		schema: string;
		dialect: 'duckdb' | 'postgresql';
		signal: AbortSignal;
	}) => Promise<string>;
	/**
	 * Translate an OpenAI Chat Completions request to a backend that only speaks a
	 * non-OpenAI API (Bedrock Converse for Anthropic Claude), returning an
	 * OpenAI-shaped response. Present only for backends that need it; the proxy
	 * uses it in place of the raw passthrough for models it covers. Streaming
	 * failures are reported through `onStreamError` (the 200 headers are already
	 * sent), while a rejected promise signals a pre-stream failure.
	 */
	converse?: (input: {
		payload: Record<string, unknown>;
		model: string;
		signal: AbortSignal;
		onStreamError?: (error: unknown) => void;
	}) => Response | Promise<Response>;
}

/** Project chat budgets (config: `MARIMOHUB_AI_CHAT*`). */
export interface ChatConfig {
	/** Wall-clock budget for one assistant turn, in seconds (30–900). */
	taskTimeoutSeconds: number;
	/** How long a consent card waits for an answer before the tool call is skipped, in seconds (30–900). */
	permissionTimeoutSeconds: number;
	/** Minimum gap between durable saves of a streaming assistant message, in milliseconds. */
	saveThrottleMs: number;
}

export const DEFAULT_CHAT_CONFIG: ChatConfig = {
	taskTimeoutSeconds: 300,
	permissionTimeoutSeconds: 300,
	saveThrottleMs: 1500,
};

/** Deployment-wide authorization / abuse-guard knobs. */
export interface PolicyConfig {
	/** How persistent edit sandboxes are shared between editors. */
	editorSandboxSharing?: EditorSandboxSharing;
	/**
	 * Deployment-wide fallback role (config: MARIMOHUB_DEFAULT_ROLE) granted to any
	 * authenticated user who is neither the project owner nor an explicit member.
	 * `editor` lets every logged-in user edit notebooks; undefined keeps writes
	 * members-only. Project edit/delete always requires `manager`, so a default of
	 * `editor` can never reach it.
	 */
	defaultRole?: AssignableRole;
	/**
	 * What an effective `viewer` gets (config: MARIMOHUB_VIEWER_MODE), each tier
	 * a superset of the last: `static` (the last captured HTML snapshot; sessions
	 * stay editor-only), `applications` (viewers may also use the shared notebook
	 * app), or `ephemeral-sandbox` (viewers additionally get a real edit kernel
	 * whose session is never written back). Optional — `createApi` defaults it to
	 * `static` so library/Workers wiring gets the safe mode without opting in.
	 */
	viewerMode?: ViewerMode;
	/**
	 * Extra Origins allowed for state-changing requests, beyond the deployment's
	 * own (same-origin is always allowed; requests with no Origin — non-browser
	 * clients — are not blocked). CSRF defense-in-depth for the cookie session.
	 */
	allowedOrigins?: string[];
	chatTraceEndpoints?: string[];
	chatFeedback?: boolean;
	chatTraceCaptureContent?: boolean;
	chatMcpEndpoints?: string[];
	/**
	 * Max concurrent non-terminal sessions a single user may hold. A cost-DoS
	 * guard (each session is billable compute); the create-session route rejects
	 * with 429 past the cap. Counts `edit` sessions, and separately bounds the
	 * apps a single user has STARTED — without that, freely creatable projects
	 * would let one user escape the cost ceiling entirely via `maxAppsPerProject`
	 * slots. Unset/undefined = unlimited.
	 */
	maxConcurrentSessionsPerUser?: number;
	/**
	 * Max concurrent app sessions per project
	 * (config: MARIMOHUB_MAX_APPS_PER_PROJECT). Checked after reuse, so
	 * attaching to a running app never trips it. Unset/undefined = unlimited.
	 */
	maxAppsPerProject?: number;
	appPool?: AppPoolPolicy;
	/**
	 * Deployment super admins (config: MARIMOHUB_SUPER_ADMINS): entries granted
	 * implicit `admin` on every project and visibility of all projects. An
	 * entry containing `@` matches only the login email (case-insensitive);
	 * any other entry matches only the user id (exact) — see
	 * `isSuperAdmin` in core. Static super-admin status also applies to PATs;
	 * session-only OIDC group entitlements do not. Unset = no super admins.
	 */
	superAdmins?: string[];
	/** Require super-admin or OIDC project-creator entitlement for project creation. */
	projectCreationRestricted?: boolean;
	/** Whether authenticated sessions can carry IdP membership groups. */
	groupsCarried?: boolean;
}

export interface ConfigSettingSummary {
	/** Env var id, e.g. `MARIMOHUB_AUTH_OIDC_ISSUER`. */
	key: string;
	/** Human-readable name from the config spec. */
	name: string;
	/** The configured (or default) value; always null when `secret`. */
	value: string | null;
	secret: boolean;
	/** Whether the env var is explicitly set in this deployment. */
	set: boolean;
}

/**
 * Read-only description of the deployment's configuration, served by the
 * super-admin `GET /api/v1/admin/config` route. Assembled by
 * `@marimo-hub/config` from its config spec — secret values are never copied
 * in, only whether they are set. Values reflect the serving replica's
 * environment at boot.
 */
export interface ConfigSummary {
	groups: {
		/** Spec group name, e.g. `Auth`, `Storage`. */
		name: string;
		/** The resolved backend selector for the group; null for selector-less groups. */
		backend: string | null;
		settings: ConfigSettingSummary[];
	}[];
}

export type LoginPolicyAnalysisResult = { durationMs: number } & (
	| {
			outcome: 'allow';
			entitlements: readonly AuthEntitlement[];
			/** Normalized by `normalizeAuthGroups`: unique, sorted, and within bounds. */
			groups: readonly string[];
	  }
	| { outcome: 'deny'; reason?: string }
	| { outcome: 'timeout' }
	| { outcome: 'error' }
	| { outcome: 'invalid'; problem: string }
);

export interface PolicyAnalyzerCapability {
	loginPolicy?: {
		evaluate(input: {
			identity: { id: UserId; email: string };
			idTokenClaims: Record<string, unknown>;
			userInfoClaims?: Record<string, unknown>;
		}): Promise<LoginPolicyAnalysisResult>;
	};
	classificationOrder: readonly string[];
}

export interface McpConfig {
	publicBaseUrl: string;
	manualTokens?: boolean;
	externalAuthorizationServer?: string;
	authenticateDiscovery?: (request: Request, resource: string) => Promise<boolean>;
}

export interface LoopHealth {
	/**
	 * `failing`: the last completed attempt failed. `stalled`: an attempt outlived its
	 * deadline, or nothing completed within deadline + interval.
	 */
	status: 'ok' | 'failing' | 'stalled' | 'stopping';
	last_started_at: number | null;
	last_completed_at: number | null;
	last_success_at: number | null;
	last_duration_ms: number | null;
	seconds_since_success: number | null;
	consecutive_failures: number;
	timeouts: number;
	interval_ms: number;
	deadline_ms: number;
}

export interface LoopHealthReport {
	status: 'ok' | 'degraded' | 'stalled';
	loops: Record<string, LoopHealth>;
}

/**
 * Everything the API needs, injected at composition time. This replaces the
 * Cloudflare-specific `Bindings: Env` coupling — routes read it from the Hono
 * context (`c.get('deps')`) instead of instantiating adapters from `c.env`.
 */
export interface ApiDeps {
	/** Telemetry attribution for an embedding host's stop-and-relaunch workflow. */
	isReplacementStop?(request: Request): boolean;
	/** Optional host-selected identities, evaluated after create authorization. */
	creationIds?: {
		project?(actor: UserId): ProjectId | undefined;
		notebook?(request: Request): NotebookId | undefined;
	};
	chatFeedbackExporter?: {
		create(
			destination: ChatTraceDestination,
			traceId: string,
			rating: ChatRating,
			creator: string,
		): Promise<string>;
		purge(destination: ChatTraceDestination, id: string): Promise<void>;
	};
	exportChatTrace?(destination: ChatTraceDestination, batch: ChatTraceBatch): Promise<void>;
	storageLifecycle?: { ready(): Promise<void>; close(): Promise<void> };
	/** Resolves after host registration, without waiting for migration work. */
	requestMigrationTick?: () => Promise<void>;
	/** Owned by one request or explicit operation. */
	readMemo?: PromiseMemo;
	search?: { service: SearchService; indexer: SearchIndexer };
	workspaceLimits?: WorkspaceLimits;
	warmPool?: WarmPoolService;
	theme?: DeploymentThemeConfig;
	supportReports?: boolean;
	projectNotebookTarget?: 'notebook' | 'app';
	services: Services;
	/** Operational signals shared by domain services and API-owned resource guards. */
	metrics?: Metrics;
	/**
	 * Pacing for in-request polls and retry backoff. `createApi` defaults it to a real
	 * timer; tests inject an immediate one to keep attempt counts without the wall-clock wait.
	 */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Logical storage view (used by initialization and the sandbox copy fallback). */
	bucket: Bucket;
	compute: SandboxProvider;
	/** Server-side source-control publishers and readers. Provider credentials never enter a sandbox. */
	sourceControl?: SourceControlRegistry;
	githubPublishActor?: 'app' | 'user';
	githubAccounts?: SourceControlAccountService;
	githubTokenEndpoint?: { keyMaterial: string };
	authenticator: Authenticator;
	/** Outbound notification channel. `createApi` supplies a no-op when absent. */
	notifier?: Notifier;
	/** Node-only project-scoped alert configuration and guarded delivery. */
	projectAlerts?: {
		store: ProjectAlertStore;
		dispatcher: ProjectAlertDispatcher;
		maxDestinations: number;
	};
	/** Keep non-critical work alive after the response, for example with Workers `waitUntil`. */
	backgroundWork?: BackgroundWork;
	/**
	 * The host does not drain deferred work on shutdown (its lifetime is bounded by the
	 * request), so session teardown must finish before the response.
	 */
	teardownInline?: boolean;
	/**
	 * Probe a reused `running` session's kernel on reconnect. A `dead` result (the
	 * sandbox is alive but marimo exited) retires the wedged session and provisions
	 * a fresh sandbox instead of serving a 502. Optional — `createApi` defaults it
	 * to a real network probe; absent, the reconnect path resumes the session as-is.
	 */
	kernelProbe?: KernelProbe;
	/**
	 * Optional sub-app contributing provider-specific auth routes — e.g. the
	 * app-native OIDC login/callback/logout flow. Mounted before the authN guard
	 * so those routes stay public.
	 */
	authRoutes?: Hono;
	/**
	 * Optional request-instrumentation middleware (e.g. @hono/otel: SERVER spans
	 * and/or RED metrics), registered ahead of every route — including the
	 * sandbox-proxy short-circuits. Absent (Workers, tests): no overhead.
	 */
	tracingMiddleware?: MiddlewareHandler;
	/** How the notebook sandbox is mounted, exposed, and persisted. */
	sandbox: SandboxConfig;
	/** Deployment-wide authorization / abuse-guard knobs (pure env-derived data). */
	policy: PolicyConfig;
	/** Notebook jobs; absent = the feature is off, routes 404 and no scheduler runs. */
	jobs?: JobsConfig;
	/** MCP and its OAuth server; absent = all MCP, OAuth, and consent routes return 404. */
	mcp?: McpConfig;
	/** Marimo host protocol tuning; absent = the protocol library's defaults. */
	host?: {
		/** How often a catalog event stream polls for a moved catalog pointer. */
		pollIntervalMs?: number;
	};
	/**
	 * Resource-security collaborators (constraint adapter + subject-context
	 * provider) — live ports, kept out of the data-only `policy`. Labeled
	 * projects and notebooks fail closed without them.
	 */
	resourceSecurity?: ResourceSecurityPolicy;
	/** Optional policy-analysis adapters and safe configuration metadata. */
	policyAnalyzer?: PolicyAnalyzerCapability;
	/**
	 * Probe downstream deps (storage/auth/compute/WIF). Built by `@marimo-hub/config`;
	 * logged once (non-fatal) at boot and served by `GET /api/health?deep=true`.
	 * Absent in library/Workers wiring, where the deep probe reports "unavailable".
	 */
	preflight?: () => Promise<PreflightReport>;
	/**
	 * In-memory background-loop progress served by `GET /api/health/maintenance`.
	 * Must not perform I/O: it backs a liveness probe.
	 */
	loopHealth?: () => LoopHealthReport;
	/**
	 * Workload Identity Federation: the hub-as-OIDC-issuer + its exchange target.
	 * Absent disables WIF (discovery/JWKS routes 404, no credentials injected).
	 * Projects inherit the deployment default unless they override `federation`.
	 */
	wif?: WifConfig;
	/**
	 * Managed AI: the upstream the `/api/ai/v1` proxy fronts. Absent disables managed
	 * AI (the proxy 404s, no AI config injected into sessions).
	 */
	ai?: AiProxyConfig;
	/**
	 * Configuration summary for the super-admin settings page. Absent
	 * (library/Workers wiring, tests): the route serves no groups, with the
	 * policy-derived fields still filled.
	 */
	configSummary?: ConfigSummary;
	/** Optional project integration service; absence disables its routes and injection. */
	integrations?: ProjectIntegrationsService;
	deploymentSkills?: DeploymentSkill[];
	/**
	 * Org-scoped (deployment-wide) integrations, inherited by every project and
	 * managed by super admins only. Wired alongside `integrations` — present iff
	 * it is.
	 */
	orgIntegrations?: OrgIntegrationsService;
	/**
	 * Read-only data browsing over integrations (MARIMOHUB_DATA_BROWSER).
	 * Absent disables the browse routes (404). Runtime selection stays behind the
	 * integration service.
	 */
	dataBrowser?: {
		preview: boolean;
		query?: boolean;
		checkPreview?: () => Promise<void>;
		close?: () => Promise<void>;
		objectBrowser?: {
			allowServerAmbientCredentials: boolean;
			maxConcurrentDownloads: number;
			maxConcurrentDownloadsPerUser: number;
			downloadTimeoutMs: Millis;
		};
	};
	/**
	 * Build/deploy identity surfaced read-only by `GET /api/v1/version` (the UI's
	 * footer info popover). Baked into the image at build time and read from env
	 * at composition. Undefined in dev and the Workers entrypoint, where the route
	 * reports `version: "dev"` and the rest as null/unknown.
	 */
	version?: {
		/** Deployment version — typically the short git SHA or a release tag. */
		version: string;
		/** Fully-qualified server Docker image reference (`repo:tag`), if known. */
		image?: string;
		/** The DEFAULT sandbox/kernel image (first of MARIMOHUB_COMPUTE_IMAGE); the full list is on /capabilities. */
		sandboxImage?: string;
		/** ISO timestamp this process started — i.e. when the pod last (re)started. */
		startedAt?: string;
		/** Replica identity — the pod/host name (k8s sets HOSTNAME to the pod name). */
		replica?: string;
		/** Node.js runtime version (e.g. `v24.3.0`); inferred at runtime. */
		node?: string;
		/** The resolved adapter selectors, for at-a-glance ops/debugging. */
		backends?: {
			storage: string;
			compute: string;
			auth: string;
		};
	};
}

/**
 * `ApiDeps` with the defaults `createApi` fills in (`resolveApiDeps`). Routes read
 * this from `c.get('deps')`; a helper that uses one of the defaulted fields takes
 * it instead of `ApiDeps` so it needs no fallback of its own.
 */
export type ResolvedApiDeps = Omit<ApiDeps, 'sandbox' | 'policy'> &
	Required<Pick<ApiDeps, 'workspaceLimits' | 'notifier' | 'sleep' | 'kernelProbe'>> & {
		sandbox: SandboxConfig & Required<Pick<SandboxConfig, 'exposure'>>;
		policy: PolicyConfig & Required<Pick<PolicyConfig, 'viewerMode' | 'editorSandboxSharing'>>;
	};

export type HonoEnv = {
	Variables: {
		deps: ResolvedApiDeps;
		user: AuthenticatedPrincipal;
		/**
		 * How the request authenticated, decided once in the authN middleware:
		 * `pat` (a personal access token) or `session` (cookie/SSO). Routes that
		 * must be session-only (token management) gate on this instead of re-parsing
		 * the Authorization header — two independent parses eventually disagree.
		 */
		authMethod: 'pat' | 'session';
		/** Per-request correlation id set by the `hono/request-id` middleware. */
		requestId: string;
	};
};
