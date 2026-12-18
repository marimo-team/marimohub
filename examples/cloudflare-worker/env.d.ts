import type { ThemeEnv } from '@marimo-hub/config/theme';
import type { Sandbox } from '@cloudflare/sandbox';
import type { AssignableRole } from '@marimo-hub/core/constants';

declare global {
	interface Env extends ThemeEnv {
		MARIMOHUB_METADATA_BACKEND?: string;
		MARIMOHUB_SESSION_IDLE_TIMEOUT_SECONDS?: string;
		MARIMOHUB_SESSION_APP_IDLE_TIMEOUT_SECONDS?: string;
		MARIMOHUB_APP_MAX_VISITS_PER_SESSION?: string;
		MARIMOHUB_APP_MAX_SESSIONS_PER_VERSION?: string;
		MARIMOHUB_EDITOR_SANDBOX_SHARING?: 'shared' | 'exclusive';
		MARIMOHUB_BROWSER_RUNTIME_URL?: string;
		// Notebook jobs are off unless `on` (see docs/jobs.md).
		MARIMOHUB_JOBS?: 'on' | 'off';
		MARIMOHUB_SANDBOX_AUTH?: string;
		MARIMOHUB_PERSONAL_OAUTH_PROFILES?: string;
		MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS?: string;
		NOTEBOOKS_BUCKET: R2Bucket;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		SANDBOX: DurableObjectNamespace<Sandbox<any>>;
		AUTH_MODE?: 'access' | 'dev';
		ACCESS_AUD?: string;
		ACCESS_TEAM?: string;
		USER_ID?: string;
		USER_EMAIL?: string;
		R2_BUCKET_NAME?: string;
		R2_S3_ENDPOINT?: string;
		R2_ACCESS_KEY_ID?: string;
		R2_SECRET_ACCESS_KEY?: string;
		SANDBOX_HOSTNAME?: string;
		SANDBOX_WORKDIR?: string;
		MARIMOHUB_COMPUTE_PROFILES?: string;
		MARIMOHUB_COMPUTE_PROFILE_OVERRIDE?: 'none' | 'editors';
		// Opt-in E2B compute (see src/e2b.ts). E2B_API_KEY is a wrangler secret.
		E2B_API_KEY?: string;
		E2B_TEMPLATE?: string;
		DEFAULT_ROLE?: AssignableRole | 'none';
		MARIMOHUB_SUPER_ADMINS?: string;
		PERSIST_WORKSPACE?: 'source' | 'workspace';
		MARIMOHUB_HTML_SNAPSHOTS?: string;
		MARIMOHUB_AUTOMATIC_THUMBNAILS?: string;
		AI_UPSTREAM_BASE_URL?: string;
		AI_UPSTREAM_API_KEY?: string;
		AI_MODEL?: string;
		AI_SESSION_SECRET?: string;
		AI_UPSTREAM_PROJECT?: string;
		// Wrangler secret used to encrypt integration fields; must be at least 32 characters.
		SECRETS_KEK?: string;
	}
}

export {};
