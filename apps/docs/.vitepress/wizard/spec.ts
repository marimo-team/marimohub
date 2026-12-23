/**
 * Wizard model — derived from the single source of truth `CONFIG_SPEC`
 * (`@marimo-hub/config/spec`, pure data, imports no adapters) plus the small
 * amount of presentation/codegen metadata the env surface can't express.
 *
 * Add a backend or option by editing the data here (and `CONFIG_SPEC`); the
 * components and generators are fully data-driven and need no changes.
 */
import { CONFIG_SPEC, WORKSPACE_PERSISTENCE_MODES } from '@marimo-hub/config/spec';
import type { ConfigBackend, ConfigGroup, ConfigVar } from '@marimo-hub/config/spec';

export type { ConfigBackend, ConfigGroup, ConfigVar };

function group(name: string): ConfigGroup {
	const found = CONFIG_SPEC.find((g) => g.name === name);
	if (!found) throw new Error(`Wizard spec: missing config group "${name}"`);
	return found;
}

const STORAGE = group('Storage');
const COMPUTE = group('Compute');
const AUTH = group('Auth');
const AI = group('Managed AI');
const SERVER = group('Server / API');

/** Compute vars read regardless of backend (the pseudo-backend with no selector). */
export const SHARED_COMPUTE_VARS: ConfigVar[] =
	COMPUTE.backends.find((b) => !b.selectorValue)?.vars ?? [];

export type GroupKey = 'storage' | 'compute' | 'auth' | 'ai';

/** The selected backend value per port — the subset of the selection the Setup section needs. */
export type WizardSelectionKeys = Record<GroupKey, string>;

export interface SelectableBackend {
	value: string;
	name: string;
	description?: string;
	icon: string;
	vars: ConfigVar[];
}

export interface SelectableGroup {
	key: GroupKey;
	label: string;
	selector: string;
	default: string;
	backends: SelectableBackend[];
}

/** Emoji per backend, purely cosmetic. Falls back to a neutral marker. */
const ICONS: Record<string, string> = {
	// storage
	s3: '🪣',
	gcs: '☁️',
	azure: '🔷',
	fs: '📁',
	memory: '🧪',
	library: '🧩',
	// compute
	modal: '🚀',
	coreweave: '🧶',
	wandb: '🪄',
	docker: '🐳',
	podman: '🦭',
	e2b: '📦',
	boxd: '🧊',
	kubernetes: '☸️',
	local: '💻',
	none: '🚫',
	// auth
	oidc: '🔐',
	'proxy-header': '🛡️',
	dev: '🛠️',
	// managed ai
	'openai-compatible': '🤖',
};

/**
 * Turn a `CONFIG_SPEC` group into the wizard's selectable shape. Workers-only
 * backends (empty `vars`, wired by hand) are dropped — except compute `none`,
 * which is a real self-host choice.
 */
function selectable(
	key: GroupKey,
	label: string,
	cfg: ConfigGroup,
	defaultValue: string,
): SelectableGroup {
	const backends = cfg.backends
		.filter((b): b is ConfigBackend & { selectorValue: string } => Boolean(b.selectorValue))
		.filter((b) => b.vars.length > 0 || b.selectorValue === 'none')
		.map((b) => ({
			value: b.selectorValue,
			name: b.name,
			description: b.description,
			icon: ICONS[b.selectorValue] ?? '•',
			vars: b.vars,
		}));
	return { key, label, selector: cfg.selector ?? '', default: defaultValue, backends };
}

export const SELECTABLE_GROUPS: SelectableGroup[] = [
	selectable('storage', 'Storage', STORAGE, 's3'),
	selectable('compute', 'Compute', COMPUTE, 'modal'),
	selectable('auth', 'Auth', AUTH, 'oidc'),
	selectable('ai', 'Managed AI', AI, 'none'),
];

/** Look up a backend definition for a selected value. */
export function backendFor(key: GroupKey, value: string): SelectableBackend | undefined {
	return SELECTABLE_GROUPS.find((g) => g.key === key)?.backends.find((b) => b.value === value);
}

/** A non-selector option surfaced as its own control, pointing at a `CONFIG_SPEC` var. */
export interface ExtraOption {
	/** The env var id this option drives. */
	id: string;
	label: string;
	description: string;
	/** `enum` renders a segmented choice; `text` a free input. */
	kind: 'enum' | 'text';
	/** Allowed values for `enum`. */
	choices?: readonly string[];
	required?: boolean;
	default: string;
}

function serverVar(id: string): ConfigVar {
	const v = SERVER.backends[0]?.vars.find((x) => x.id === id);
	if (!v) throw new Error(`Wizard spec: missing server var "${id}"`);
	return v;
}

/** Every declared var, keyed by id (no selectors) — for value resolution. */
export const ALL_VARS_BY_ID = new Map<string, ConfigVar>(
	CONFIG_SPEC.flatMap((g) => g.backends.flatMap((b) => b.vars)).map((v) => [v.id, v]),
);

function serverChoice(id: string, choices: readonly string[]): ExtraOption {
	const variable = serverVar(id);
	return {
		id,
		label: variable.name,
		description: variable.description,
		kind: 'enum',
		choices,
		required: variable.required,
		default: variable.default ?? '',
	};
}

export const EXTRA_OPTIONS: ExtraOption[] = [
	serverChoice('MARIMOHUB_EDITOR_SANDBOX_SHARING', ['shared', 'exclusive']),
	serverChoice('MARIMOHUB_PERSIST_WORKSPACE', WORKSPACE_PERSISTENCE_MODES),
	{
		id: 'MARIMOHUB_COMPUTE_IMAGE',
		label: 'Sandbox image',
		description:
			SHARED_COMPUTE_VARS.find((v) => v.id === 'MARIMOHUB_COMPUTE_IMAGE')?.description ?? '',
		kind: 'text',
		default: '',
	},
];

export const OPTION_DEFAULTS = Object.fromEntries(EXTRA_OPTIONS.map((o) => [o.id, o.default]));

const ALL_BACKEND_VAR_IDS = new Set([
	...SELECTABLE_GROUPS.flatMap((g) => g.backends.flatMap((b) => b.vars.map((v) => v.id))),
	...SHARED_COMPUTE_VARS.map((v) => v.id),
]);

/** Extra options that live in the Server group — rendered as their own section. */
export const SERVER_EXTRA_VARS: ConfigVar[] = EXTRA_OPTIONS.filter(
	(o) => !ALL_BACKEND_VAR_IDS.has(o.id),
).map((o) => serverVar(o.id));

/**
 * LIBRARY-tab wiring per backend, mirroring `packages/config/src/index.ts`
 * (the source of truth for env → adapter construction; keep in sync). Each entry
 * names the adapter import and renders its constructor RHS from a value resolver.
 */
export interface BackendWiring {
	imports: string[];
	/** The right-hand-side expression, e.g. `new S3Storage({ ... })`. */
	rhs: (resolve: (id: string) => string) => string;
}

/** Quote a string literal for embedding in generated code. */
const q = (s: string): string => JSON.stringify(s);

/** `process.env.X` reference (with non-null assertion for required/secret values). */
const env = (id: string, required = false): string => `process.env.${id}${required ? '!' : ''}`;

/** Inline a non-secret value as a literal when known, else read from env. */
function lit(id: string, resolve: (id: string) => string): string {
	const v = resolve(id);
	return v ? q(v) : env(id);
}

export const STORAGE_WIRING: Record<string, BackendWiring> = {
	s3: {
		imports: [`import { S3Storage } from '@marimo-hub/storage-s3';`],
		rhs: (r) =>
			[
				`new S3Storage({`,
				`\tbucket: ${env('MARIMOHUB_STORAGE_S3_BUCKET', true)},`,
				`\tendpoint: ${lit('MARIMOHUB_STORAGE_S3_ENDPOINT', r)},`,
				`\tregion: ${lit('MARIMOHUB_STORAGE_S3_REGION', r)},`,
				`\tforcePathStyle: ${r('MARIMOHUB_STORAGE_S3_FORCE_PATH_STYLE') === 'true'},`,
				`\tmaxSockets: Number(${lit('MARIMOHUB_STORAGE_S3_MAX_SOCKETS', r)}),`,
				`})`,
			].join('\n'),
	},
	gcs: {
		imports: [`import { GcsStorage } from '@marimo-hub/storage-gcs';`],
		rhs: () =>
			[
				`new GcsStorage({`,
				`\tbucket: ${env('MARIMOHUB_STORAGE_GCS_BUCKET', true)},`,
				`\tserviceAccountKey: ${env('MARIMOHUB_STORAGE_GCS_SA_KEY')},`,
				`\taccessToken: ${env('MARIMOHUB_STORAGE_GCS_ACCESS_TOKEN')},`,
				`})`,
			].join('\n'),
	},
	azure: {
		imports: [`import { AzureStorage } from '@marimo-hub/storage-azure';`],
		rhs: () =>
			[
				`new AzureStorage(`,
				`\t${env('MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING')}`,
				`\t\t? {`,
				`\t\t\tcontainer: ${env('MARIMOHUB_STORAGE_AZURE_CONTAINER', true)},`,
				`\t\t\tconnectionString: ${env('MARIMOHUB_STORAGE_AZURE_CONNECTION_STRING', true)},`,
				`\t\t}`,
				`\t\t: {`,
				`\t\t\tcontainer: ${env('MARIMOHUB_STORAGE_AZURE_CONTAINER', true)},`,
				`\t\t\taccountUrl: ${env('MARIMOHUB_STORAGE_AZURE_ACCOUNT_URL', true)},`,
				`\t\t},`,
				`)`,
			].join('\n'),
	},
	fs: {
		imports: [`import { FsStorage } from '@marimo-hub/storage-fs';`],
		rhs: () =>
			[`new FsStorage({`, `\troot: ${env('MARIMOHUB_STORAGE_FS_ROOT', true)},`, `})`].join('\n'),
	},
	memory: {
		imports: [`import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';`],
		rhs: () => `new MemoryBucket()`,
	},
};

export const COMPUTE_WIRING: Record<string, BackendWiring> = {
	modal: {
		imports: [`import { ModalCompute } from '@marimo-hub/compute-modal';`],
		rhs: () =>
			[
				`new ModalCompute({`,
				`\ttokenId: ${env('MARIMOHUB_COMPUTE_MODAL_TOKEN_ID', true)},`,
				`\ttokenSecret: ${env('MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET', true)},`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE', true)},`,
				`\tidleTimeout: ${env('MARIMOHUB_COMPUTE_IDLE_TIMEOUT')},`,
				`})`,
			].join('\n'),
	},
	coreweave: {
		imports: [`import { CoreWeaveCompute } from '@marimo-hub/compute-coreweave';`],
		rhs: (r) =>
			[
				`new CoreWeaveCompute({`,
				`\tapiKey: ${env('MARIMOHUB_COMPUTE_COREWEAVE_API_KEY', true)},`,
				`\tdataPlaneMode: ${lit('MARIMOHUB_COMPUTE_COREWEAVE_DATA_PLANE_MODE', r)},`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE')},`,
				`})`,
			].join('\n'),
	},
	wandb: {
		imports: [`import { createWandbCompute } from '@marimo-hub/compute-coreweave/wandb';`],
		rhs: (r) =>
			[
				`createWandbCompute({`,
				`\tapiKey: ${env('MARIMOHUB_COMPUTE_WANDB_API_KEY', true)},`,
				`\tentity: ${lit('MARIMOHUB_COMPUTE_WANDB_ENTITY', r)},`,
				`\tproject: ${lit('MARIMOHUB_COMPUTE_WANDB_PROJECT', r)},`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE')},`,
				`})`,
			].join('\n'),
	},
	docker: {
		imports: [`import { DockerCompute } from '@marimo-hub/compute-container/docker';`],
		rhs: (r) =>
			[
				`new DockerCompute({`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE')},`,
				`\thost: ${lit('MARIMOHUB_COMPUTE_DOCKER_HOST', r)},`,
				`\tbindHost: ${lit('MARIMOHUB_COMPUTE_DOCKER_BIND_HOST', r)},`,
				`\townerTag: ${lit('MARIMOHUB_COMPUTE_DOCKER_OWNER_TAG', r)},`,
				`})`,
			].join('\n'),
	},
	podman: {
		imports: [`import { PodmanCompute } from '@marimo-hub/compute-container/podman';`],
		rhs: (r) =>
			[
				`new PodmanCompute({`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE')},`,
				`\thost: ${lit('MARIMOHUB_COMPUTE_PODMAN_HOST', r)},`,
				`\tbindHost: ${lit('MARIMOHUB_COMPUTE_PODMAN_BIND_HOST', r)},`,
				`\tnetwork: ${lit('MARIMOHUB_COMPUTE_PODMAN_NETWORK', r)},`,
				`\townerTag: ${lit('MARIMOHUB_COMPUTE_PODMAN_OWNER_TAG', r)},`,
				`})`,
			].join('\n'),
	},
	e2b: {
		imports: [`import { E2bCompute } from '@marimo-hub/compute-e2b';`],
		rhs: () =>
			[
				`new E2bCompute({`,
				`\tapiKey: ${env('MARIMOHUB_COMPUTE_E2B_API_KEY', true)},`,
				`\ttemplate: process.env.MARIMOHUB_COMPUTE_E2B_TEMPLATE ?? process.env.MARIMOHUB_COMPUTE_IMAGE,`,
				`})`,
			].join('\n'),
	},
	boxd: {
		imports: [`import { BoxdCompute } from '@marimo-hub/compute-boxd';`],
		rhs: () =>
			[
				`new BoxdCompute({`,
				`\tapiKey: ${env('MARIMOHUB_COMPUTE_BOXD_API_KEY', true)},`,
				`\tsnapshot: process.env.MARIMOHUB_COMPUTE_BOXD_SNAPSHOT ?? process.env.MARIMOHUB_COMPUTE_IMAGE,`,
				`})`,
			].join('\n'),
	},
	kubernetes: {
		imports: [
			`import { KubernetesCompute, parseIngressAnnotations, resolveIngressTlsMode } from '@marimo-hub/compute-kubernetes';`,
		],
		rhs: (r) =>
			[
				`new KubernetesCompute({`,
				`\tnamespace: ${lit('MARIMOHUB_COMPUTE_KUBERNETES_NAMESPACE', r)},`,
				`\timage: ${env('MARIMOHUB_COMPUTE_IMAGE')},`,
				`\thostname: ${env('MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME')},`,
				`\tingressClassName: ${env('MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_CLASS')},`,
				`\tingressAnnotations: parseIngressAnnotations(`,
				`\t\tprocess.env.MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS,`,
				`\t),`,
				`\tingressTlsMode: resolveIngressTlsMode(`,
				`\t\tprocess.env.MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE,`,
				`\t\tprocess.env.MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET,`,
				`\t),`,
				`\ttlsSecretName: ${env('MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET')},`,
				`})`,
			].join('\n'),
	},
	local: {
		imports: [`import { LocalCompute } from '@marimo-hub/compute-local';`],
		rhs: (r) =>
			[
				`new LocalCompute({`,
				`\thost: ${lit('MARIMOHUB_COMPUTE_LOCAL_HOST', r)},`,
				`\tbindHost: ${lit('MARIMOHUB_COMPUTE_LOCAL_BIND_HOST', r)},`,
				`})`,
			].join('\n'),
	},
	none: {
		imports: [],
		rhs: () =>
			[
				`{`,
				`\tcreate() {`,
				`\t\tthrow new Error('No compute backend configured.');`,
				`\t},`,
				`\tasync proxy() {`,
				`\t\treturn null;`,
				`\t},`,
				`}`,
			].join('\n'),
	},
};

export const AUTH_WIRING: Record<string, BackendWiring> = {
	oidc: {
		imports: [`import { createOidcAuth } from '@marimo-hub/auth-oidc';`],
		rhs: () =>
			[
				`createOidcAuth({`,
				`\tissuer: ${env('MARIMOHUB_AUTH_OIDC_ISSUER', true)},`,
				`\tclientId: ${env('MARIMOHUB_AUTH_OIDC_CLIENT_ID', true)},`,
				`\tclientSecret: ${env('MARIMOHUB_AUTH_OIDC_CLIENT_SECRET', true)},`,
				`\tredirectUri: ${env('MARIMOHUB_AUTH_OIDC_REDIRECT_URI', true)},`,
				`\tsessionSecret: ${env('MARIMOHUB_AUTH_SESSION_SECRET', true)},`,
				`\tallowedEmailDomains: (process.env.MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS ?? '').split(','),`,
				`})`,
			].join('\n'),
	},
	'proxy-header': {
		imports: [`import { ProxyHeaderAuthenticator } from '@marimo-hub/auth-proxy-header';`],
		rhs: () =>
			[
				`(() => {`,
				`\tconst domainsValue = process.env.MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS?.trim();`,
				`\tif (!domainsValue) {`,
				`\t\tthrow new Error('MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS is required.');`,
				`\t}`,
				`\tconst allowedEmailDomains =`,
				`\t\tdomainsValue === '*'`,
				`\t\t\t? undefined`,
				`\t\t\t: domainsValue`,
				`\t\t\t\t.split(',')`,
				`\t\t\t\t.map((domain) => domain.trim())`,
				`\t\t\t\t.filter(Boolean);`,
				`\tif (allowedEmailDomains?.length === 0) {`,
				`\t\tthrow new Error('MARIMOHUB_AUTH_ALLOWED_EMAIL_DOMAINS lists no domains.');`,
				`\t}`,
				``,
				`\tconst jwtConfigured = [`,
				`\t\tprocess.env.MARIMOHUB_AUTH_PROXY_JWT_ISSUER,`,
				`\t\tprocess.env.MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE,`,
				`\t\tprocess.env.MARIMOHUB_AUTH_PROXY_JWKS_URL,`,
				`\t].some((value) => Boolean(value?.trim()));`,
				`\tconst parseHeaders = () => {`,
				`\t\tconst raw = process.env.MARIMOHUB_AUTH_PROXY_HEADER;`,
				`\t\tif (raw === undefined || raw.trim() === '') return undefined;`,
				`\t\tconst headers = raw.split(',').map((header) => header.trim());`,
				`\t\tconst maximum = jwtConfigured ? 1 : 2;`,
				`\t\tconst headerName = new RegExp(${q("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")});`,
				`\t\tif (headers.length > maximum || headers.some((header) => !headerName.test(header))) {`,
				`\t\t\tthrow new Error(`,
				`\t\t\t\tjwtConfigured`,
				`\t\t\t\t\t? 'MARIMOHUB_AUTH_PROXY_HEADER must contain one valid JWT assertion header name.'`,
				`\t\t\t\t\t: 'MARIMOHUB_AUTH_PROXY_HEADER must contain one or two valid header names.',`,
				`\t\t\t);`,
				`\t\t}`,
				`\t\treturn headers;`,
				`\t};`,
				``,
				`\tif (jwtConfigured) {`,
				`\t\tconst audience = process.env.MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE?.trim();`,
				`\t\tif (!audience) {`,
				`\t\t\tthrow new Error(`,
				`\t\t\t\t'MARIMOHUB_AUTH_PROXY_JWT_AUDIENCE is required when proxy JWT verification is configured.',`,
				`\t\t\t);`,
				`\t\t}`,
				`\t\tconst headers = parseHeaders();`,
				`\t\tconst issuer = process.env.MARIMOHUB_AUTH_PROXY_JWT_ISSUER?.trim() || undefined;`,
				`\t\tconst jwksValue = process.env.MARIMOHUB_AUTH_PROXY_JWKS_URL?.trim();`,
				`\t\tconst jwksUrl = (() => {`,
				`\t\t\tif (!jwksValue) return undefined;`,
				`\t\t\ttry {`,
				`\t\t\t\tconst url = new URL(jwksValue);`,
				`\t\t\t\tif (url.protocol === 'https:' && !url.username && !url.password) {`,
				`\t\t\t\t\treturn url.toString();`,
				`\t\t\t\t}`,
				`\t\t\t} catch {}`,
				`\t\t\tthrow new Error(`,
				`\t\t\t\t'MARIMOHUB_AUTH_PROXY_JWKS_URL must be an HTTPS URL without credentials.',`,
				`\t\t\t);`,
				`\t\t})();`,
				`\t\treturn new ProxyHeaderAuthenticator({`,
				`\t\t\tmode: 'jwt',`,
				`\t\t\taudience,`,
				`\t\t\tallowedEmailDomains,`,
				`\t\t\t...(headers ? { header: headers[0] } : {}),`,
				`\t\t\t...(issuer ? { issuer } : {}),`,
				`\t\t\t...(jwksUrl ? { jwksUrl } : {}),`,
				`\t\t});`,
				`\t}`,
				``,
				`\tconst headers = parseHeaders();`,
				`\tif (!headers) {`,
				`\t\treturn new ProxyHeaderAuthenticator({ mode: 'headers', allowedEmailDomains });`,
				`\t}`,
				`\tif (headers.length === 1) {`,
				`\t\treturn new ProxyHeaderAuthenticator({`,
				`\t\t\tmode: 'headers',`,
				`\t\t\theaders: [headers[0]],`,
				`\t\t\tallowedEmailDomains,`,
				`\t\t});`,
				`\t}`,
				`\treturn new ProxyHeaderAuthenticator({`,
				`\t\tmode: 'headers',`,
				`\t\theaders: [headers[0], headers[1]],`,
				`\t\tallowedEmailDomains,`,
				`\t});`,
				`})()`,
			].join('\n'),
	},
	dev: {
		imports: [`import { DevAuthenticator } from '@marimo-hub/auth-dev';`],
		rhs: (r) =>
			[
				`new DevAuthenticator({`,
				`\tuserId: ${lit('MARIMOHUB_AUTH_DEV_USER_ID', r)},`,
				`\temail: ${lit('MARIMOHUB_AUTH_DEV_EMAIL', r)},`,
				`})`,
			].join('\n'),
	},
};
