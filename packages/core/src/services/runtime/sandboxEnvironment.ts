import { mergeRuntimeContributions } from './runtimeContributions';
import type { RuntimeContributions, SessionRender } from '../../ports/integrations';

/** Configuration injected before the notebook process starts. */
export interface SessionEnv extends RuntimeContributions {
	files?: SessionRender['files'];
	vars?: Record<string, string>;
	/** Image values win over defaults. Use vars for policy and credentials. */
	defaults?: Record<string, string>;
}

export function mergeSessionEnv(base: SessionEnv | undefined, add: SessionEnv): SessionEnv {
	return {
		...mergeRuntimeContributions(base, add),
		files: [...(base?.files ?? []), ...(add.files ?? [])],
		vars: { ...base?.vars, ...add.vars },
		defaults: { ...base?.defaults, ...add.defaults },
	};
}

export const GITHUB_TOKEN_URL_ENV = 'MARIMOHUB_GITHUB_TOKEN_URL';
export const GITHUB_TOKEN_CREDENTIAL_ENV = 'MARIMOHUB_GITHUB_TOKEN_CREDENTIAL';

export const AGENT_CONTEXT_DIR_ENV = 'MARIMOHUB_AGENT_CONTEXT_DIR';

export const PUBLISH_REQUEST_API_PATH = '/api/publish-requests/v1';
export const PUBLISH_REQUEST_KEY_PREFIX = 'mhub_review_';
export const PUBLISH_REQUEST_FILE_ENV = 'MARIMOHUB_PUBLISH_REQUEST_FILE';
export const SANDBOX_CONTEXT_FILE_ENV = 'MARIMOHUB_CONTEXT_FILE';
export const SANDBOX_INTEGRATIONS_DIR_ENV = 'MARIMOHUB_INTEGRATIONS_DIR';
/** Secondary surfaces only. */
export const SURFACE_KERNEL_URL_ENV = 'MARIMOHUB_KERNEL_URL';
/** Secondary surfaces only. */
export const SURFACE_KERNEL_TOKEN_FILE_ENV = 'MARIMOHUB_KERNEL_TOKEN_FILE';
export const BRIDGE_PARENT_ORIGIN_ENV = 'MARIMOHUB_BRIDGE_PARENT_ORIGIN';
export const BRIDGE_INSTALL_TIMEOUT_MS_ENV = 'MARIMOHUB_BRIDGE_INSTALL_TIMEOUT_MS';
export const BRIDGE_STARTUP_DEADLINE_MS_ENV = 'MARIMOHUB_BRIDGE_STARTUP_DEADLINE_MS';

/** Every `MARIMOHUB_*` name Hub itself sets in a sandbox process. */
export const HUB_SANDBOX_ENV = [
	GITHUB_TOKEN_URL_ENV,
	GITHUB_TOKEN_CREDENTIAL_ENV,
	PUBLISH_REQUEST_FILE_ENV,
	'MARIMOHUB_RUN_URL',
	'MARIMOHUB_RUN_CREDENTIAL',
	AGENT_CONTEXT_DIR_ENV,
	SANDBOX_CONTEXT_FILE_ENV,
	SANDBOX_INTEGRATIONS_DIR_ENV,
	SURFACE_KERNEL_URL_ENV,
	SURFACE_KERNEL_TOKEN_FILE_ENV,
	BRIDGE_PARENT_ORIGIN_ENV,
	BRIDGE_INSTALL_TIMEOUT_MS_ENV,
	BRIDGE_STARTUP_DEADLINE_MS_ENV,
] as const;

/**
 * Hub points marimo's config, cache, and state at `/tmp` (see marimoConfig.ts).
 * Config is forced because it carries policy; cache and state are fallbacks an
 * operator's image may set, but never a project.
 */
export const HUB_XDG_ENV = ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'] as const;

/**
 * marimo settings the Hub sandbox image pins with `ENV`
 * (images/marimo-sandbox/Dockerfile; a drift test keeps the two in sync).
 */
export const SANDBOX_IMAGE_MARIMO_ENV = [
	'MARIMO_VERSION',
	'MARIMO_SKIP_UPDATE_CHECK',
	'_MARIMO_APP_OVERLOAD_AUTO_DOWNLOAD',
] as const;

/** Names marimo reads as its own settings. */
export function isMarimoSettingName(name: string): boolean {
	return name.startsWith('MARIMO_');
}

/**
 * Project-supplied marimo settings become `defaults` so the sandbox image and
 * deployment-wide values (e.g. `MARIMO_RESTRICT_SHARING`) keep precedence; a
 * project can only fill in settings the operator did not pin.
 */
export function projectSessionEnv(
	render: RuntimeContributions &
		Pick<SessionEnv, 'files'> & {
			vars: Record<string, string>;
		},
): SessionEnv & Required<Pick<SessionEnv, 'vars' | 'defaults'>> {
	const vars: Record<string, string> = {};
	const defaults: Record<string, string> = {};
	for (const [name, value] of Object.entries(render.vars)) {
		(isMarimoSettingName(name) ? defaults : vars)[name] = value;
	}
	return {
		files: render.files,
		...mergeRuntimeContributions(render),
		vars,
		defaults,
	};
}
