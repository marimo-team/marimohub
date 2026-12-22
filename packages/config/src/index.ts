import { makeHubStorage } from './metadata';
import type { MetadataFactory } from './metadata';
import { resolveMarimoAssetUrl } from './marimoAssets';
import { resolveBrowserRuntimeUrl } from './browserRuntime';
import { makeSearch } from './search';
import { WORKSPACE_PERSISTENCE_MODES } from './spec';
import { parseWorkspaceLimits } from './workspaceLimits';
import { parseTheme } from './theme';
/**
 * Configuration composition root.
 *
 * `createFromEnv()` reads the `MARIMOHUB_*` environment, selects an adapter per
 * `*_BACKEND` selector, and returns the wired `ApiDeps` that `createApi` consumes.
 * This is the ONLY package that imports concrete adapters, so the dependency
 * graph still points inward (core/api never import it). The per-subsystem
 * factories live in `./storage`, `./compute`, `./auth`, and `./wif`; this file
 * only assembles them and parses the server-wide policy knobs.
 *
 * The `r2` / `cloudflare` / `cloudflare-access` selectors are Workers-only (they
 * need platform bindings, not env credentials) and are wired by hand in
 * examples/cloudflare-worker rather than here.
 */
import {
	aliasDeprecatedEnv,
	parseBool,
	parseEnum,
	parseEnumOr,
	parseIntEnv,
	parseList,
	parseOnOff,
	parseSecondsEnv,
	readFolded,
	warnLegacyEnv,
} from './env';
import { notebookBridgeRuntime } from '@marimo-hub/notebook-bridge/runtime';
import {
	composeAuthenticators,
	createServices,
	WarmPoolStore,
	AppPoolStore,
	WarmPoolService,
	Millis,
	mcpResourceUrl,
	normalizeBaseUrl,
	parseHttpUrl,
	MAX_TIMER_DELAY_MS,
	DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
	ProxyExposure,
	ASSIGNABLE_ROLES,
	EDITOR_SANDBOX_SHARING_VALUES,
	runPreflight,
	DataPreviewService,
	DataQueryService,
	DuckDBWasmDataPreview,
	SubdomainExposure,
	SandboxDataPreview,
	VIEWER_MODES,
} from '@marimo-hub/core';
import {
	createNodeDataQueryExecutorFactory,
	createNodeDuckDBWasmRuntimeFactory,
	guardedExtensionsAvailable,
} from '@marimo-hub/duckdb-wasm-runtime/node';
import type {
	DuckDBHttpSessionFactory,
	DuckDBWasmRuntimeMode,
} from '@marimo-hub/duckdb-wasm-runtime/node';
import { createPostgresDataQueryExecutorFactory } from '@marimo-hub/postgres-runtime/node';
import type {
	BackgroundWork,
	Bucket,
	EditorSandboxSharing,
	Metrics,
	AssignableRole,
	SandboxExposure,
	SandboxProvider,
	ViewerMode,
} from '@marimo-hub/core';
import type { ApiDeps, JobsConfig, McpConfig, SessionLifetimeConfig } from '@marimo-hub/api';
import { evaluateLoginPolicy } from '@marimo-hub/auth-oidc';
import { makeAi } from './ai';
import { serviceAccountsFromEnv } from './serviceAccount';
import {
	authBackend,
	makeAuth,
	oidcLoginPolicySelected,
	oidcLoginPolicyTimeoutSeconds,
	projectCreationRestricted,
} from './auth';
import { resolveSecretFiles } from './secretFiles';
import { buildConfigSummary } from './configSummary';
import { computeBackend, makeCompute, resolveSandboxImages } from './compute';
import {
	parseComputeProfileOverride,
	parseComputeProfiles,
	profilesForBackend,
	resolveResources,
	supportsComputeProfiles,
	unsupportedBackendNotice,
} from './computeProfiles';
import { integrationProbePolicy, integrationsEnabled, makeIntegrations } from './integrations';
import { ambientS3FromEnv } from './ambientS3';
import { createDuckDBHttpSessionFactory } from './duckdbHttpBroker';
import { createGuardedHostResolver } from './integrationProbe';
import { makeNotifier } from './notifications';
import { supportReports } from './support';
import { makeProjectAlerts } from './projectAlerts';
import { makeResourceSecurity, validateResourceSecurityEnv } from './resourceSecurity';
import { makeSourceControl } from './sourceControl';
import { makeSourceControlAccounts } from './sourceControlAccounts';
import { makeStorage, makeSandboxBucketConfig, storageBackend } from './storage';
import { loadAdapterLibraries } from './library';
import type { LoadedAdapterLibraries } from './library';
import {
	parseHtmlSnapshots,
	parseSessionIdleTimeouts,
	DEFAULT_SESSION_MAX_LIFETIME_S,
} from './sessionDefaults';
import { parseAppPoolPolicy } from './appPool';
import { makeWif } from './wif';
import { makeSandboxUserHome } from './userHome';
import { parseWarmPoolConfig } from './warmPool';

import type { Env } from './env';
import { parsePersonalOAuthConfig, parseSandboxAuth } from './sandboxAuth';
import { ConfigError } from './errors';
import {
	checkSandboxHostIsolation,
	sandboxHostIsolationMessage,
	sandboxHostIsolationRemediation,
} from './hostIsolation';
import { buildPreflightChecks } from './preflightChecks';
import { parseExperiments } from './experiments';
import { postgresDataAccessFeatures } from './postgresFeatures';
import { surfacesFromEnv } from './surfaces';

export { makeStorage, storageBackend } from './storage';
export { ConfigError, isConfigError } from './errors';
export type { ConfigErrorOptions } from './errors';
export { createDuckDBHttpSessionFactory } from './duckdbHttpBroker';
export type { DuckDBHttpBrokerOptions } from './duckdbHttpBroker';
export { EXPERIMENTS, parseExperiments } from './experiments';
export type { Experiment } from './experiments';
export {
	ComputeProfileConfigError,
	hasConfiguredResources,
	parseComputeProfileOverride,
	parseComputeProfiles,
	profilesForBackend,
	resolveResources,
	supportsComputeProfiles,
	supportsGpuProfiles,
	unsupportedBackendNotice,
} from './computeProfiles';
export type {
	ComputeProfile,
	ComputeProfileOverride,
	ComputeProfilesConfig,
	ComputeResources,
} from './computeProfiles';
export { loadAdapterLibraries, resolveAdapterSpecifier } from './library';
export type { LoadedAdapterLibraries } from './library';
export { DEFAULT_SESSION_IDLE_TIMEOUT_S, DEFAULT_SESSION_MAX_LIFETIME_S } from './sessionDefaults';

const warnedUnsupportedProfileBackends = new Set<string>();

/**
 * When this process started, captured once at module load. Surfaced by
 * `GET /api/v1/version` so the UI can show when the pod last (re)started — distinct
 * from the image's build time.
 */
const PROCESS_STARTED_AT = new Date().toISOString();

/** Default concurrent-session cap per user when unset (a cost-DoS guard). */
const DEFAULT_MAX_SESSIONS_PER_USER = 10;

/** Default per-project concurrent app (`run`) session cap when unset. */
const DEFAULT_MAX_APPS_PER_PROJECT = 5;
const DEFAULT_MAX_DATA_PREVIEWS = 4;
const DEFAULT_MAX_DATA_PREVIEWS_PER_USER = 1;
const DEFAULT_DATA_PREVIEW_STARTUP_TIMEOUT_S = 120;
const DEFAULT_DATA_PREVIEW_EXECUTION_TIMEOUT_S = 30;
const DEFAULT_EMBEDDED_PREVIEW_MEMORY_LIMIT_MB = 128;
const DEFAULT_EMBEDDED_PREVIEW_IDLE_TIMEOUT_S = 300;
const DEFAULT_MAX_DATA_QUERIES = 4;
const DEFAULT_MAX_DATA_QUERIES_PER_USER = 1;
const DEFAULT_DATA_QUERY_ROWS = 10_000;
const DEFAULT_DATA_QUERY_BYTES = 2 * 1024 * 1024;
const DEFAULT_DATA_QUERY_TIMEOUT_S = 30;
const DEFAULT_DATA_QUERY_MEMORY_LIMIT_MB = 128;
const MAX_NODE_TIMER_SECONDS = Math.floor(MAX_TIMER_DELAY_MS / 1000);

/**
 * Parse a concurrency cap. `0` disables the cap (unlimited); unset falls back to
 * `dflt`. Not `parseIntEnv`: that treats `''` as unset but not `'  '`, and does
 * not reject a negative or fractional cap.
 */
function parseCap(env: Env, key: string, dflt: number): number | undefined {
	const raw = env[key];
	// Empty means unset, NOT `Number('') === 0` (which would silently disable the cap).
	if (raw === undefined || raw.trim() === '') return dflt;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) {
		throw new ConfigError(`Invalid ${key}: ${raw} (expected a non-negative integer)`, {
			variable: key,
			remediation: 'Use 0 (unlimited) or a positive integer.',
		});
	}
	return n === 0 ? undefined : n;
}

function dataPreviewFromEnv(
	env: Env,
	compute: SandboxProvider,
	computeBackendValue: string,
	httpSessionFactory?: DuckDBHttpSessionFactory,
	metrics?: Metrics,
): DataPreviewService | undefined {
	const image = env.MARIMOHUB_DATA_PREVIEW_IMAGE?.trim();
	if (env.MARIMOHUB_DATA_BROWSER?.trim().toLowerCase() !== 'full') return undefined;
	const sandboxSupported =
		image !== undefined &&
		image !== '' &&
		computeBackendValue !== 'local' &&
		computeBackendValue !== 'e2b' &&
		computeBackendValue !== 'none' &&
		computeBackendValue !== 'noop';
	const maxConcurrent = parsePositiveIntEnv(
		env,
		'MARIMOHUB_DATA_PREVIEW_MAX_CONCURRENT',
		DEFAULT_MAX_DATA_PREVIEWS,
	);
	const maxConcurrentPerUser = parsePositiveIntEnv(
		env,
		'MARIMOHUB_DATA_PREVIEW_MAX_CONCURRENT_PER_USER',
		DEFAULT_MAX_DATA_PREVIEWS_PER_USER,
	);
	const executionTimeoutMs = parseSecondsEnv(
		env,
		'MARIMOHUB_DATA_PREVIEW_EXECUTION_TIMEOUT_SECONDS',
		{ dflt: DEFAULT_DATA_PREVIEW_EXECUTION_TIMEOUT_S },
	);
	const startupTimeoutMs = parseSecondsEnv(env, 'MARIMOHUB_DATA_PREVIEW_STARTUP_TIMEOUT_SECONDS', {
		dflt: DEFAULT_DATA_PREVIEW_STARTUP_TIMEOUT_S,
	});
	const sandbox = sandboxSupported
		? new SandboxDataPreview(compute, {
				image,
				startupTimeoutMs,
				executionTimeoutMs,
			})
		: undefined;
	const duckdbWasm = new DuckDBWasmDataPreview(
		createNodeDuckDBWasmRuntimeFactory(
			embeddedPreviewRuntimeMode(env),
			httpSessionFactory,
			executionTimeoutMs,
			metrics,
		),
		{
			memoryLimitMb: parsePositiveIntEnv(
				aliasDeprecatedEnv(
					env,
					'MARIMOHUB_DATA_PREVIEW_EMBEDDED_MEMORY_LIMIT_MB',
					'MARIMOHUB_DUCKDB_WASM_MEMORY_LIMIT_MB',
				),
				'MARIMOHUB_DATA_PREVIEW_EMBEDDED_MEMORY_LIMIT_MB',
				DEFAULT_EMBEDDED_PREVIEW_MEMORY_LIMIT_MB,
			),
			startupTimeoutMs,
			executionTimeoutMs,
			maxPoolSize: maxConcurrent,
			idleTimeoutMs: parseSecondsEnv(
				aliasDeprecatedEnv(
					env,
					'MARIMOHUB_DATA_PREVIEW_EMBEDDED_IDLE_TIMEOUT_SECONDS',
					'MARIMOHUB_DUCKDB_WASM_IDLE_TIMEOUT_SECONDS',
				),
				'MARIMOHUB_DATA_PREVIEW_EMBEDDED_IDLE_TIMEOUT_SECONDS',
				{
					dflt: DEFAULT_EMBEDDED_PREVIEW_IDLE_TIMEOUT_S,
					allowZero: true,
				},
			),
			metrics,
		},
	);
	return new DataPreviewService({
		duckdbWasm,
		sandbox,
		maxConcurrent,
		maxConcurrentPerUser,
		metrics,
	});
}

function embeddedPreviewRuntimeMode(env: Env): DuckDBWasmRuntimeMode {
	const key = 'MARIMOHUB_DATA_PREVIEW_EMBEDDED_RUNTIME';
	if (env[key]?.trim()) return parseEnumOr(env, key, ['auto', 'worker'] as const, 'auto');
	const legacyKey = 'MARIMOHUB_DUCKDB_WASM_RUNTIME';
	const legacy = env[legacyKey]?.trim();
	if (!legacy) return 'auto';
	warnLegacyEnv(legacyKey, key);
	const mode = parseEnumOr(
		{ [legacyKey]: legacy },
		legacyKey,
		['auto', 'worker', 'inline'],
		'auto',
	);
	return mode === 'inline' ? 'worker' : mode;
}

function dataQueryFromEnv(
	env: Env,
	httpSessionFactory?: DuckDBHttpSessionFactory,
	metrics?: Metrics,
): DataQueryService | undefined {
	if (env.MARIMOHUB_DATA_BROWSER?.trim().toLowerCase() !== 'full') return undefined;
	// Guard before parsing the probe policy so a disabled integrations gate is
	// reported ahead of an invalid MARIMOHUB_INTEGRATIONS_PROBE value.
	if (!integrationsEnabled(env)) return undefined;
	const timeoutMs = parseSecondsEnv(env, 'MARIMOHUB_DATA_QUERY_TIMEOUT_SECONDS', {
		dflt: DEFAULT_DATA_QUERY_TIMEOUT_S,
		max: MAX_NODE_TIMER_SECONDS,
	});
	const policy = integrationProbePolicy(env);
	const postgresEnabled = policy !== 'off' && postgresDataAccessFeatures(env).enabled;
	const duckdbEnabled = !httpSessionFactory || guardedExtensionsAvailable();
	if (!duckdbEnabled && !postgresEnabled) return undefined;
	const duckdb = createNodeDataQueryExecutorFactory({
		memoryLimitMb: parsePositiveIntEnv(
			env,
			'MARIMOHUB_DATA_QUERY_MEMORY_LIMIT_MB',
			DEFAULT_DATA_QUERY_MEMORY_LIMIT_MB,
		),
		httpSessionFactory,
		metrics,
	});
	return new DataQueryService({
		executorFactories: {
			'duckdb-wasm': duckdbEnabled ? duckdb : undefined,
			...(postgresEnabled
				? {
						postgres: createPostgresDataQueryExecutorFactory({
							resolveHost: createGuardedHostResolver({
								allowPrivate: policy === 'private',
								timeoutMs,
							}),
							metrics,
						}),
					}
				: {}),
		},
		maxConcurrent: parsePositiveIntEnv(
			env,
			'MARIMOHUB_DATA_QUERY_MAX_CONCURRENT',
			DEFAULT_MAX_DATA_QUERIES,
		),
		maxConcurrentPerUser: parsePositiveIntEnv(
			env,
			'MARIMOHUB_DATA_QUERY_MAX_CONCURRENT_PER_USER',
			DEFAULT_MAX_DATA_QUERIES_PER_USER,
		),
		maxRows: parsePositiveIntEnv(env, 'MARIMOHUB_DATA_QUERY_MAX_ROWS', DEFAULT_DATA_QUERY_ROWS),
		maxBytes: parsePositiveIntEnv(env, 'MARIMOHUB_DATA_QUERY_MAX_BYTES', DEFAULT_DATA_QUERY_BYTES),
		executionTimeoutMs: timeoutMs,
	});
}

function parsePositiveIntEnv(env: Env, key: string, fallback: number): number {
	const value = parseIntEnv(env, key) ?? fallback;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new ConfigError(`Invalid ${key}: ${value} (expected a positive integer)`, {
			variable: key,
		});
	}
	return value;
}

/** Job scheduler defaults; `undefined` when `MARIMOHUB_JOBS` is off. See docs/jobs.md. */
const DEFAULT_JOBS_TICK_S = 60;
const DEFAULT_JOBS_MAX_CONCURRENT_RUNS = 5;
const DEFAULT_JOBS_MAX_CONCURRENT_RUNS_PER_PROJECT = 2;
const DEFAULT_JOBS_MAX_PER_NOTEBOOK = 5;
const DEFAULT_JOBS_DEFAULT_TIMEOUT_S = 1800;
const DEFAULT_JOBS_MAX_TIMEOUT_S = 14_400;
const DEFAULT_JOBS_RUN_RETENTION_DAYS = 30;
const DEFAULT_JOBS_CATCHUP_WINDOW_S = 600;

function parseInstantNotebookPreview(
	env: Env,
	exposure: string,
	assetUrl: string | undefined,
	hostServesRootEditorPage = false,
): boolean {
	if (!parseBool(env, 'MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW', false)) return false;
	// The saved page is served from the proxy route and must load its frontend
	// before any sandbox exists.
	if (exposure !== 'proxy' && !hostServesRootEditorPage)
		throw new ConfigError(
			'MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW=true requires MARIMOHUB_SANDBOX_EXPOSURE=proxy',
			{
				variable: 'MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW',
				docs: 'docs/configuration.md',
			},
		);
	if (!assetUrl)
		throw new ConfigError(
			'MARIMOHUB_INSTANT_NOTEBOOK_PREVIEW=true requires MARIMOHUB_COMPUTE_ASSET_URL',
			{
				variable: 'MARIMOHUB_COMPUTE_ASSET_URL',
				docs: 'docs/marimo-assets.md',
			},
		);
	return true;
}

function parseLiveRuns(env: Env): JobsConfig['liveRuns'] {
	if (!parseOnOff(env, 'MARIMOHUB_JOBS_LIVE_RUNS', { fallback: false, docs: 'docs/jobs.md' })) {
		return undefined;
	}
	const signingSecret = env.MARIMOHUB_AUTH_SESSION_SECRET;
	if (!signingSecret) {
		throw new ConfigError(
			'MARIMOHUB_JOBS_LIVE_RUNS=on requires MARIMOHUB_AUTH_SESSION_SECRET to protect run follow tokens',
			{ variable: 'MARIMOHUB_AUTH_SESSION_SECRET', docs: 'docs/jobs.md' },
		);
	}
	return { signingSecret };
}

function parseJobsConfig(env: Env): JobsConfig | undefined {
	if (!parseOnOff(env, 'MARIMOHUB_JOBS', { fallback: false, docs: 'docs/jobs.md' })) {
		return undefined;
	}
	const tickMs = parseSecondsEnv(env, 'MARIMOHUB_JOBS_TICK_SECONDS', {
		dflt: DEFAULT_JOBS_TICK_S,
		max: MAX_NODE_TIMER_SECONDS,
	});
	const defaultTimeoutMs = parseSecondsEnv(env, 'MARIMOHUB_JOBS_DEFAULT_TIMEOUT_SECONDS', {
		dflt: DEFAULT_JOBS_DEFAULT_TIMEOUT_S,
		max: MAX_NODE_TIMER_SECONDS,
	});
	const maxTimeoutMs = parseSecondsEnv(env, 'MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS', {
		dflt: DEFAULT_JOBS_MAX_TIMEOUT_S,
		max: MAX_NODE_TIMER_SECONDS,
	});
	if (defaultTimeoutMs > maxTimeoutMs) {
		throw new ConfigError(
			'MARIMOHUB_JOBS_DEFAULT_TIMEOUT_SECONDS must not exceed MARIMOHUB_JOBS_MAX_TIMEOUT_SECONDS',
			{ variable: 'MARIMOHUB_JOBS_DEFAULT_TIMEOUT_SECONDS', docs: 'docs/jobs.md' },
		);
	}
	const retentionDays = parsePositiveIntEnv(
		env,
		'MARIMOHUB_JOBS_RUN_RETENTION_DAYS',
		DEFAULT_JOBS_RUN_RETENTION_DAYS,
	);
	return {
		tickMs,
		maxConcurrentRuns: parsePositiveIntEnv(
			env,
			'MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS',
			DEFAULT_JOBS_MAX_CONCURRENT_RUNS,
		),
		maxConcurrentRunsPerProject: parsePositiveIntEnv(
			env,
			'MARIMOHUB_JOBS_MAX_CONCURRENT_RUNS_PER_PROJECT',
			DEFAULT_JOBS_MAX_CONCURRENT_RUNS_PER_PROJECT,
		),
		maxQueuedRunsPerJob: parsePositiveIntEnv(
			env,
			'MARIMOHUB_JOBS_MAX_QUEUED_RUNS_PER_JOB',
			DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
		),
		maxPerNotebook: parseCap(env, 'MARIMOHUB_JOBS_MAX_PER_NOTEBOOK', DEFAULT_JOBS_MAX_PER_NOTEBOOK),
		defaultTimeoutMs,
		maxTimeoutMs,
		runRetentionMs: Millis.days(retentionDays),
		catchupWindowMs: parseSecondsEnv(env, 'MARIMOHUB_JOBS_CATCHUP_WINDOW_SECONDS', {
			dflt: DEFAULT_JOBS_CATCHUP_WINDOW_S,
			max: MAX_NODE_TIMER_SECONDS,
		}),
		liveRuns: parseLiveRuns(env),
	};
}

function parseMcpConfig(
	env: Env,
	externalIssuer?: string,
	external?: ReturnType<typeof makeAuth>['externalAuthenticator'],
): McpConfig | undefined {
	const enabled = parseOnOff(env, 'MARIMOHUB_MCP', { fallback: false, docs: 'docs/mcp.md' });
	const clientIds = parseList(env.MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS);
	if (
		env.MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS !== undefined &&
		(!clientIds || !external || !enabled)
	) {
		throw new ConfigError(
			'MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS requires client IDs, MCP, and external OIDC access tokens.',
			{ variable: 'MARIMOHUB_MCP_DISCOVERY_CLIENT_IDS' },
		);
	}
	const manualTokens = parseOnOff(env, 'MARIMOHUB_MCP_MANUAL_TOKENS', {
		fallback: false,
		docs: 'docs/mcp.md',
	});
	if (!enabled) {
		if (manualTokens) {
			throw new ConfigError('MARIMOHUB_MCP_MANUAL_TOKENS=on requires MARIMOHUB_MCP=on', {
				variable: 'MARIMOHUB_MCP_MANUAL_TOKENS',
				remediation: 'Set MARIMOHUB_MCP=on or unset MARIMOHUB_MCP_MANUAL_TOKENS',
				docs: 'docs/mcp.md',
			});
		}
		return undefined;
	}
	const baseUrl = env.MARIMOHUB_APP_BASE_URL;
	if (!baseUrl) {
		throw new ConfigError('MARIMOHUB_APP_BASE_URL is required when MARIMOHUB_MCP=on', {
			variable: 'MARIMOHUB_MCP',
			remediation: 'Set MARIMOHUB_APP_BASE_URL to the public marimohub URL.',
			docs: 'docs/mcp.md',
		});
	}
	const parsed = parseHttpUrl(baseUrl);
	if (!parsed.ok) {
		throw new ConfigError('MARIMOHUB_APP_BASE_URL must be a credential-free HTTP(S) URL', {
			variable: 'MARIMOHUB_APP_BASE_URL',
			docs: 'docs/mcp.md',
		});
	}
	// Mirrors @hono/mcp's checkIssuerUrl
	if (
		parsed.url.protocol !== 'https:' &&
		parsed.url.hostname !== 'localhost' &&
		parsed.url.hostname !== '127.0.0.1'
	) {
		throw new ConfigError('MARIMOHUB_APP_BASE_URL must use HTTPS when MARIMOHUB_MCP=on', {
			variable: 'MARIMOHUB_APP_BASE_URL',
			remediation:
				'set MARIMOHUB_APP_BASE_URL to a https:// URL. Plain http:// is accepted only for localhost and 127.0.0.1.',
			docs: 'docs/mcp.md',
		});
	}
	const publicBaseUrl = normalizeBaseUrl(parsed.url);
	if (externalIssuer && env.MARIMOHUB_AUTH_OIDC_CLIENT_ID === mcpResourceUrl(publicBaseUrl)) {
		throw new ConfigError('The browser client ID must differ from the public MCP URL.', {
			variable: 'MARIMOHUB_AUTH_OIDC_CLIENT_ID',
			remediation: 'Use a distinct OIDC client ID for browser login.',
		});
	}
	return {
		publicBaseUrl,
		manualTokens,
		...(clientIds && external
			? {
					authenticateDiscovery: (request: Request, resource: string) =>
						external.authenticateDiscovery(request, resource, clientIds),
				}
			: {}),
		...(externalIssuer ? { externalAuthorizationServer: externalIssuer } : {}),
	};
}

/** Session-lifecycle defaults (seconds). See docs/configuration.md#server--api. */
const DEFAULT_SESSION_SNAPSHOT_INTERVAL_S = 120; // 2m periodic-save floor
const DEFAULT_SESSION_LIFETIME_EXTENSION_S = 1800; // 30m slide while editors connected
const DEFAULT_SESSION_SWEEP_INTERVAL_S = 60;

/**
 * Parse the marimohub-owned session lifetime policy: the graceful TTL enforced
 * by the lifecycle sweep, the idle timeout, the periodic snapshot cadence, and
 * connection-awareness. All optional with safe defaults; snapshot interval `0`
 * disables periodic snapshots.
 */
function parseSessionLifetime(env: Env): SessionLifetimeConfig {
	const seconds = (key: string, dflt: number, opts?: { allowZero?: boolean }) =>
		parseSecondsEnv(env, key, { dflt, ...opts });

	return {
		maxLifetimeMs: seconds(
			'MARIMOHUB_SESSION_MAX_LIFETIME_SECONDS',
			DEFAULT_SESSION_MAX_LIFETIME_S,
		),
		idleTimeoutMsByMode: parseSessionIdleTimeouts(env),
		snapshotIntervalMs: seconds(
			'MARIMOHUB_SESSION_SNAPSHOT_INTERVAL_SECONDS',
			DEFAULT_SESSION_SNAPSHOT_INTERVAL_S,
			{ allowZero: true },
		),
		extensionMs: seconds(
			'MARIMOHUB_SESSION_LIFETIME_EXTENSION_SECONDS',
			DEFAULT_SESSION_LIFETIME_EXTENSION_S,
		),
		connectionAware: parseBool(env, 'MARIMOHUB_SESSION_CONNECTION_AWARE', true),
		sweepIntervalMs: seconds(
			'MARIMOHUB_SESSION_SWEEP_INTERVAL_SECONDS',
			DEFAULT_SESSION_SWEEP_INTERVAL_S,
		),
	};
}

/**
 * The fallback role granted to any logged-in user who is not the project owner
 * or an explicit member. Defaults to `editor` so a logged-in user can edit
 * notebooks out of the box; set `none` (or `viewer`) to keep writes
 * members-only. Project edit/delete always requires `manager`, so even `editor`
 * here cannot reach it.
 */
function parseDefaultRole(env: Env): AssignableRole | undefined {
	// `none` deserializes to undefined (members-only); unset falls back to `editor`.
	return parseEnum(env, 'MARIMOHUB_DEFAULT_ROLE', {
		allowed: ASSIGNABLE_ROLES,
		fallback: 'editor',
		offValues: ['none'],
	});
}

/**
 * What an effective `viewer` gets, each tier a superset of the last. `static`
 * (the default) serves the last captured HTML snapshot — no compute, no code
 * execution; `applications` also admits viewers to the shared notebook app;
 * `ephemeral-sandbox` additionally provisions a real edit kernel whose session
 * is never written back. Throws on any other value.
 */
function parseViewerMode(env: Env): ViewerMode {
	return parseEnumOr(env, 'MARIMOHUB_VIEWER_MODE', VIEWER_MODES, 'static');
}

function parseEditorSandboxSharing(env: Env): EditorSandboxSharing {
	return parseEnumOr(
		env,
		'MARIMOHUB_EDITOR_SANDBOX_SHARING',
		EDITOR_SANDBOX_SHARING_VALUES,
		'shared',
	);
}

function parsePersistWorkspace(env: Env): 'source' | 'workspace' {
	const variable = 'MARIMOHUB_PERSIST_WORKSPACE';
	const value = readFolded(env, variable);
	const mode = WORKSPACE_PERSISTENCE_MODES.find((choice) => choice === value);
	if (mode) return mode;
	throw new ConfigError(`${variable} requires an explicit choice.`, {
		variable,
		remediation:
			`Set ${variable}=source to save the entry notebook, pyproject.toml and any tracked Studio views, ` +
			`or ${variable}=workspace for best-effort capture of extra files at teardown. ` +
			'Anyone with notebook read access can read captured .env files and Git metadata. Folder imports always use workspace capture.',
		docs: 'docs/persistence.md#workspace-saves',
	});
}

function assertSandboxHostIsolated(env: Env): void {
	const isolation = checkSandboxHostIsolation(env);
	if (isolation.isolated) return;
	const detail = sandboxHostIsolationMessage(isolation);
	throw new ConfigError(detail, {
		variable: 'MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME',
		remediation: sandboxHostIsolationRemediation(isolation),
		docs: 'docs/security.md',
	});
}

/**
 * Select the sandbox-exposure (render) mode — how kernels are surfaced to the
 * browser, independent of the compute backend. `subdomain` (default) is today's
 * direct-to-isolated-domain behavior; `proxy` forwards kernel traffic through the
 * app. Proxy mode fails closed: it requires an explicit acknowledgement that it
 * serves untrusted code same-origin (XSS-capable), and a signing secret for its
 * routing tokens (reused from the session secret).
 */
function parseSandboxExposure(env: Env): SandboxExposure {
	const raw = env.MARIMOHUB_SANDBOX_EXPOSURE?.trim().toLowerCase();
	const mode = raw === undefined || raw === '' ? 'subdomain' : raw;
	if (mode === 'subdomain') {
		return new SubdomainExposure();
	}
	if (mode === 'proxy') {
		if (env.MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED !== 'true') {
			throw new ConfigError(
				'MARIMOHUB_SANDBOX_EXPOSURE=proxy serves untrusted notebook kernels same-origin with the ' +
					'app (a malicious notebook can script the control plane via XSS). Set ' +
					'MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED=true to acknowledge this and enable proxy mode, ' +
					'or use the default `subdomain` mode (isolated kernel domain).',
				{ variable: 'MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED', docs: 'docs/security.md' },
			);
		}
		const secret = env.MARIMOHUB_AUTH_SESSION_SECRET;
		if (!secret) {
			throw new ConfigError(
				'MARIMOHUB_SANDBOX_EXPOSURE=proxy requires MARIMOHUB_AUTH_SESSION_SECRET to sign its ' +
					'routing tokens (the same secret that signs session cookies).',
				{ variable: 'MARIMOHUB_AUTH_SESSION_SECRET', docs: 'docs/security.md' },
			);
		}
		// The ProxyExposure carries the signing secret; no separate dep is threaded.
		return new ProxyExposure(secret);
	}
	throw new ConfigError(
		`Invalid MARIMOHUB_SANDBOX_EXPOSURE: ${env.MARIMOHUB_SANDBOX_EXPOSURE} (expected subdomain or proxy)`,
		{ variable: 'MARIMOHUB_SANDBOX_EXPOSURE', docs: 'docs/security.md' },
	);
}

export interface CreateFromEnvOptions {
	/** The embedding host authenticates and serves saved pages on isolated sandbox origins. */
	hostServesRootEditorPage?: boolean;
	metadataFactory?: MetadataFactory;
	decorateBucket?: (bucket: Bucket) => Bucket;
	backgroundWork?: BackgroundWork;
	/** Wrap the bucket and services in OTEL spans (see `createServices`). */
	tracing?: boolean;
	libraries?: LoadedAdapterLibraries;
}

export function createFromEnv(
	env: Env = process.env,
	metrics?: Metrics,
	options?: CreateFromEnvOptions,
): ApiDeps {
	return createFromResolvedEnv(resolveSecretFiles(env), metrics, options);
}

function createFromResolvedEnv(
	env: Env,
	metrics?: Metrics,
	options?: CreateFromEnvOptions,
): ApiDeps {
	// Warns on unknown experiment IDs; no experiment currently gates behavior.
	parseExperiments(env);
	const theme = parseTheme(env);
	const serviceAccounts = serviceAccountsFromEnv(env);
	const storage = makeStorage(env, options?.libraries);
	const hubStorage = makeHubStorage(storage, env, options?.metadataFactory);
	const bucket = options?.decorateBucket?.(hubStorage.logicalBucket) ?? hubStorage.logicalBucket;
	const metadata =
		hubStorage.metadata === hubStorage.logicalBucket
			? bucket
			: (options?.decorateBucket?.(hubStorage.metadata) ?? hubStorage.metadata);
	const exposure = parseSandboxExposure(env);
	// The same-origin isolation guard only applies to `subdomain` mode (a separate
	// public kernel domain). `proxy` mode is intentionally same-origin and gated by
	// its own explicit acknowledgement above.
	if (exposure.mode === 'subdomain') assertSandboxHostIsolated(env);
	const { authenticator, authRoutes, externalAuthenticator, externalIssuer } = makeAuth(
		env,
		options?.libraries,
	);
	const mcp = parseMcpConfig(env, externalIssuer, externalAuthenticator);
	const configuredLoginPolicy =
		authBackend(env) === 'oidc' && oidcLoginPolicySelected(env)
			? options?.libraries?.oidcLoginPolicy
			: undefined;
	const sessionLifetime = parseSessionLifetime(env);
	const sandboxImages = resolveSandboxImages(env);
	const computeProfiles = parseComputeProfiles(env.MARIMOHUB_COMPUTE_PROFILES);
	const computeBackendValue = computeBackend(env) ?? 'unset';
	const computeCapabilities = options?.libraries?.compute?.capabilities;
	const profilesSupported = supportsComputeProfiles(computeBackendValue, computeCapabilities);
	const appliedComputeProfiles = profilesForBackend(
		computeBackendValue,
		computeProfiles,
		computeCapabilities,
	);
	const computeResources = profilesSupported ? resolveResources(appliedComputeProfiles) : {};
	const computeProfileOverride = parseComputeProfileOverride(
		env.MARIMOHUB_COMPUTE_PROFILE_OVERRIDE,
	);
	const appProfiles = parseComputeProfiles(
		env.MARIMOHUB_COMPUTE_APP_PROFILES,
		'MARIMOHUB_COMPUTE_APP_PROFILES',
	);
	const appliedAppProfiles = profilesForBackend(
		computeBackendValue,
		appProfiles,
		computeCapabilities,
	);
	const appComputeProfiles =
		profilesSupported && appliedAppProfiles.profiles.length > 0
			? [...appliedAppProfiles.profiles]
			: undefined;
	const previewComputeProfile = env.MARIMOHUB_NOTEBOOK_PREVIEW_COMPUTE_PROFILE?.trim() || undefined;
	if (
		previewComputeProfile &&
		(!profilesSupported ||
			!appliedComputeProfiles.profiles.some((profile) => profile.name === previewComputeProfile))
	)
		throw new ConfigError(
			'MARIMOHUB_NOTEBOOK_PREVIEW_COMPUTE_PROFILE must name an available compute profile',
			{
				variable: 'MARIMOHUB_NOTEBOOK_PREVIEW_COMPUTE_PROFILE',
				docs: 'docs/configuration.md#compute',
			},
		);
	const editorSandboxSharing = parseEditorSandboxSharing(env);
	const userHome = makeSandboxUserHome(env, editorSandboxSharing);
	const profileNotice = unsupportedBackendNotice(
		computeBackendValue,
		computeProfiles,
		computeProfileOverride,
		computeCapabilities,
	);
	const appProfileNotice = unsupportedBackendNotice(
		computeBackendValue,
		appProfiles,
		'none',
		computeCapabilities,
		'MARIMOHUB_COMPUTE_APP_PROFILES',
	);
	if (
		(profileNotice || appProfileNotice) &&
		!warnedUnsupportedProfileBackends.has(computeBackendValue)
	) {
		if (profileNotice) console.warn(profileNotice);
		if (appProfileNotice) console.warn(appProfileNotice);
		warnedUnsupportedProfileBackends.add(computeBackendValue);
	}
	const sourceControlAccounts = makeSourceControlAccounts(env, bucket, editorSandboxSharing);
	const sourceControlConfig = makeSourceControl(env, sourceControlAccounts.githubAccounts, bucket);
	const workspaceLimits = parseWorkspaceLimits(env);
	const services = createServices(
		{
			...hubStorage,
			artifacts:
				hubStorage.artifacts === hubStorage.logicalBucket
					? bucket
					: (options?.decorateBucket?.(hubStorage.artifacts) ?? hubStorage.artifacts),
			metadata,
			logicalBucket: bucket,
		},
		metrics,
		{
			workspaceLimits,
			htmlSnapshots: parseHtmlSnapshots(env),
			backgroundWork: options?.backgroundWork,
			tracing: options?.tracing,
			repositoryHosts: sourceControlConfig.sourceControl?.repositoryHosts,
			sourceControl: sourceControlConfig.sourceControl,
		},
	);
	const projectAlerts = makeProjectAlerts(env, bucket, metrics);
	const surfaces = surfacesFromEnv(env);
	const compute = makeCompute(env, {
		sessionMaxLifetimeSeconds: Millis.toSeconds(sessionLifetime.maxLifetimeMs),
		sessionIdleTimeoutMs: sessionLifetime.idleTimeoutMsByMode.edit,
		sandboxExposureMode: exposure.mode,
		surfaces,
		libraries: options?.libraries,
	});
	if (surfaces?.opencode && exposure.mode === 'proxy') {
		throw new ConfigError('OpenCode does not support proxy sandbox exposure', {
			variable: 'MARIMOHUB_SURFACES',
		});
	}
	if (surfaces && compute.capabilities?.multiPort !== true) {
		throw new ConfigError(
			`The ${computeBackendValue} compute backend cannot expose secondary sandbox surfaces`,
			{ variable: 'MARIMOHUB_SURFACES' },
		);
	}
	const warmPool = parseWarmPoolConfig(env, {
		backend: computeBackendValue,
		compute,
		images: sandboxImages,
		profiles: profilesSupported ? appliedComputeProfiles : parseComputeProfiles(undefined),
		appProfiles: appComputeProfiles,
		sessionMaxLifetimeMs: sessionLifetime.maxLifetimeMs,
		startupTimeoutMs: parseSecondsEnv(env, 'MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS'),
	});
	const brokerPolicy =
		integrationsEnabled(env) && env.MARIMOHUB_DATA_BROWSER?.trim().toLowerCase() === 'full'
			? integrationProbePolicy(env)
			: undefined;
	const duckdbHttpSessionFactory =
		brokerPolicy !== undefined && brokerPolicy !== 'off'
			? createDuckDBHttpSessionFactory({
					allowPrivate: brokerPolicy === 'private',
					ambientS3: ambientS3FromEnv(env, 'iceberg_rest'),
					standaloneAmbientS3: ambientS3FromEnv(env, 's3'),
					metrics,
				})
			: undefined;
	const dataPreview = dataPreviewFromEnv(
		env,
		compute,
		computeBackendValue,
		duckdbHttpSessionFactory,
		metrics,
	);
	const dataQuery = dataQueryFromEnv(env, duckdbHttpSessionFactory, metrics);
	const deps: ApiDeps = {
		storageLifecycle: { ready: () => hubStorage.ready(), close: () => hubStorage.close() },
		workspaceLimits,
		warmPool: warmPool
			? new WarmPoolService(
					new WarmPoolStore(metadata, warmPool.backend),
					compute,
					services.sessions,
					warmPool.config,
					metrics,
					undefined,
					new AppPoolStore(metadata),
					notebookBridgeRuntime(),
				)
			: undefined,
		theme,
		supportReports: supportReports(env),
		projectNotebookTarget: parseEnumOr(
			env,
			'MARIMOHUB_PROJECT_NOTEBOOK_TARGET',
			['notebook', 'app'] as const,
			'notebook',
		),
		services,
		metrics,
		bucket,
		notifier: makeNotifier(env, metrics),
		projectAlerts,
		// Provider-side limits trail the graceful lifecycle deadlines: Modal idle by
		// 1.5× and CoreWeave/E2B lifetime by 2×.
		compute,
		authenticator: composeAuthenticators(services.tokens, authenticator, {
			external: externalAuthenticator,
			serviceAccounts,
		}),
		authRoutes,
		sandbox: {
			gitIdentity: parseEnumOr(
				env,
				'MARIMOHUB_GIT_SANDBOX_IDENTITY',
				['none', 'user'] as const,
				'none',
			),
			credentialHeaders: env.MARIMOHUB_AUTH_PROXY_HEADER?.split(',').map((header) => header.trim()),
			bucket: makeSandboxBucketConfig(env),
			hostname: env.MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME ?? '',
			workdir: env.MARIMOHUB_COMPUTE_WORKDIR ?? '/workspace',
			assetUrl: resolveMarimoAssetUrl(env),
			browserRuntimeUrl: resolveBrowserRuntimeUrl(env),
			notebookBridge: notebookBridgeRuntime(),
			// Unset defers to the core default (2 min); served on /api/v1/capabilities.
			startupTimeoutMs: parseSecondsEnv(env, 'MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS'),
			exposure,
			auth: parseSandboxAuth(env.MARIMOHUB_SANDBOX_AUTH),
			personalOAuth: parsePersonalOAuthConfig(
				env.MARIMOHUB_PERSONAL_OAUTH_PROFILES,
				env.MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS,
			),
			appBaseUrl: env.MARIMOHUB_APP_BASE_URL,
			persistWorkspace: parsePersistWorkspace(env),
			automaticThumbnails: parseBool(env, 'MARIMOHUB_AUTOMATIC_THUMBNAILS', true),
			instantNotebookPreview: parseInstantNotebookPreview(
				env,
				exposure.mode,
				resolveMarimoAssetUrl(env),
				options?.hostServesRootEditorPage,
			),
			sessionLifetime,
			images: sandboxImages,
			resources: computeResources,
			appComputeProfiles,
			computeProfile: profilesSupported ? appliedComputeProfiles.defaultProfile?.name : undefined,
			computeProfiles: profilesSupported ? [...appliedComputeProfiles.profiles] : [],
			previewComputeProfile,
			computeProfileOverride: profilesSupported ? computeProfileOverride : 'none',
			userHome,
			surfaces,
		},
		jobs: parseJobsConfig(env),
		mcp,
		policy: {
			groupsCarried:
				authBackend(env) === 'oidc' &&
				(oidcLoginPolicySelected(env) ||
					(parseList(env.MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUPS)?.length ?? 0) > 0 ||
					(parseList(env.MARIMOHUB_AUTH_OIDC_MEMBERSHIP_GROUP_PREFIXES)?.length ?? 0) > 0),
			appPool: parseAppPoolPolicy(env),
			defaultRole: parseDefaultRole(env),
			viewerMode: parseViewerMode(env),
			editorSandboxSharing,
			chatFeedback: parseBool(env, 'MARIMOHUB_CHAT_FEEDBACK', true),
			chatTraceCaptureContent: parseBool(env, 'MARIMOHUB_CHAT_TRACE_CAPTURE_CONTENT', true),
			chatTraceSplitSkillLoads: parseBool(env, 'MARIMOHUB_CHAT_TRACE_SPLIT_SKILL_LOADS', false),
			chatTraceEndpoints: parseList(env.MARIMOHUB_CHAT_TRACE_ENDPOINTS),
			chatMcpEndpoints: parseList(env.MARIMOHUB_CHAT_MCP_ENDPOINTS),
			allowedOrigins: parseList(env.MARIMOHUB_ALLOWED_ORIGINS),
			superAdmins: parseList(env.MARIMOHUB_SUPER_ADMINS),
			...(projectCreationRestricted(env) ? { projectCreationRestricted: true } : {}),
			maxConcurrentSessionsPerUser: parseCap(
				env,
				'MARIMOHUB_MAX_SESSIONS_PER_USER',
				DEFAULT_MAX_SESSIONS_PER_USER,
			),
			maxAppsPerProject: parseCap(
				env,
				'MARIMOHUB_MAX_APPS_PER_PROJECT',
				DEFAULT_MAX_APPS_PER_PROJECT,
			),
		},
		// Resource-security collaborators, injected beside the data-only policy
		// (no-op unless MARIMOHUB_AUTHZ_CLASSIFICATION_ORDER is configured).
		...(() => {
			const resourceSecurity = makeResourceSecurity(env, options?.libraries);
			return resourceSecurity ? { resourceSecurity } : {};
		})(),
		policyAnalyzer: {
			classificationOrder: validateResourceSecurityEnv(env).order ?? [],
			...(configuredLoginPolicy
				? {
						loginPolicy: {
							evaluate: (input) =>
								evaluateLoginPolicy(configuredLoginPolicy, input, {
									timeoutMs: oidcLoginPolicyTimeoutSeconds(env) * 1000,
								}),
						},
					}
				: {}),
		},
		// Read-only configuration for the super-admin settings page (secrets
		// redacted at assembly).
		configSummary: buildConfigSummary(env),
		// Workload Identity Federation (no-op unless the WIF env vars are configured).
		...makeWif(env),
		// Managed AI proxy (no-op unless MARIMOHUB_AI_BACKEND is configured).
		...makeAi(env),
		...sourceControlConfig,
		...sourceControlAccounts,
		...makeIntegrations(env, bucket, metrics, dataPreview, dataQuery),
		backgroundWork: options?.backgroundWork,
		// Deployment metadata surfaced read-only via GET /api/v1/version (UI footer).
		// MARIMOHUB_VERSION / MARIMOHUB_IMAGE are baked into the image at build time
		// (Dockerfile ARG → ENV); everything else is inferred from the live config +
		// runtime. HOSTNAME is set to the pod name by Kubernetes.
		version: {
			version: env.MARIMOHUB_VERSION || 'dev',
			image: env.MARIMOHUB_IMAGE,
			// The default (first configured) image; the full list is on /capabilities.
			sandboxImage: sandboxImages[0],
			startedAt: PROCESS_STARTED_AT,
			replica: env.HOSTNAME,
			node: process.version,
			backends: {
				storage: storageBackend(env),
				// Always set: makeCompute above threw if it was missing.
				compute: computeBackend(env) ?? 'unset',
				auth: authBackend(env) ?? 'unset',
			},
		},
	};
	// Deploy-time diagnostics: probe downstream deps (storage/auth/compute/WIF).
	// Logged once (non-fatal) at boot and served by GET /api/health?deep=true.
	deps.preflight = () => runPreflight(buildPreflightChecks(env, deps));
	deps.search = makeSearch(env, deps);
	return deps;
}

export async function createFromEnvAsync(
	env: Env = process.env,
	metrics?: Metrics,
	options?: CreateFromEnvOptions,
): Promise<ApiDeps> {
	const resolved = resolveSecretFiles(env);
	const libraries = await loadAdapterLibraries(resolved);
	return createFromResolvedEnv(resolved, metrics, { ...options, libraries });
}
