import { Millis, Seconds } from '@marimo-hub/core';
import type { SandboxExposureMode, SandboxProvider, WarmPoolSupport } from '@marimo-hub/core';
import type { SandboxConfig } from '@marimo-hub/api';
import { LocalCompute } from '@marimo-hub/compute-local';
import { ModalCompute } from '@marimo-hub/compute-modal';
import { CoreWeaveCompute, createKernelIngressPublisher } from '@marimo-hub/compute-coreweave';
import { createWandbCompute } from '@marimo-hub/compute-coreweave/wandb';
import { DockerCompute } from '@marimo-hub/compute-container/docker';
import { PodmanCompute } from '@marimo-hub/compute-container/podman';
import { BoxdCompute } from '@marimo-hub/compute-boxd';
import { E2bCompute } from '@marimo-hub/compute-e2b';
import {
	DEFAULT_AGENT_PORT,
	FargateCompute,
	validateFargateTaskDefinition,
} from '@marimo-hub/compute-fargate';
import {
	KubernetesCompute,
	schedulingValidator,
	loadPodTemplateFile,
	parseIngressAnnotations,
	validateIngressAnnotations,
	portRoutingCollision,
	resolveIngressTlsMode,
	validateIngressHostnameTemplate,
	validateLabels,
} from '@marimo-hub/compute-kubernetes';
import { parseBool, parseEnum, parseEnumOr, parseIntEnv, parseList, requiredVar } from './env';
import type { Env } from './env';
import { ConfigError } from './errors';
import type { LoadedAdapterLibraries } from './library';
import { CONFIG_SPEC } from './spec';
import { surfacePorts, validateNetworkSurfacePorts } from './surfaces';

const COMPUTE_BACKEND_VALUES = [
	...(CONFIG_SPEC.find((g) => g.selector === 'MARIMOHUB_COMPUTE_BACKEND')?.backends ?? [])
		.map((b) => b.selectorValue)
		.filter(Boolean),
	// Wiring-level aliases the registry does not list as first-class backends.
	'noop',
	'cloudflare',
];
const COMPUTE_BACKENDS = COMPUTE_BACKEND_VALUES.join(', ');

export function computeBackend(env: Env): string | undefined {
	return parseEnum(env, 'MARIMOHUB_COMPUTE_BACKEND', {
		allowed: COMPUTE_BACKEND_VALUES,
		remediation: `Set it to one of: ${COMPUTE_BACKENDS}.`,
		docs: 'docs/configuration.md',
	});
}

function parseBoxdLabels(value: string | undefined): Record<string, string> | undefined {
	const pairs = parseList(value);
	if (!pairs) return undefined;
	return Object.fromEntries(
		pairs.map((pair) => {
			const eq = pair.indexOf('=');
			if (eq <= 0)
				throw new ConfigError(`Invalid MARIMOHUB_COMPUTE_BOXD_LABELS entry: ${pair}`, {
					variable: 'MARIMOHUB_COMPUTE_BOXD_LABELS',
					remediation: 'Use comma-separated key=value pairs, like team=data,env=prod.',
				});
			return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()];
		}),
	);
}

/** Parse a `"start-end"` port range (e.g. `2718-2723`); undefined if unset. */
function parsePortRange(value: string | undefined): { start: number; end: number } | undefined {
	if (!value) return undefined;
	const m = value.match(/^(\d+)-(\d+)$/);
	if (!m)
		throw new ConfigError(
			`Invalid MARIMOHUB_COMPUTE_LOCAL_PORTS: ${value} (expected "start-end")`,
			{
				variable: 'MARIMOHUB_COMPUTE_LOCAL_PORTS',
				remediation: 'Use a numeric range like 2718-2723.',
			},
		);
	const start = Number(m[1]);
	const end = Number(m[2]);
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 1 ||
		end > 65_535 ||
		start > end
	) {
		throw new ConfigError(
			`Invalid MARIMOHUB_COMPUTE_LOCAL_PORTS: ${value} (ports must be 1-65535 and start must not exceed end)`,
			{
				variable: 'MARIMOHUB_COMPUTE_LOCAL_PORTS',
				remediation: 'Use an ascending TCP port range like 2718-2723.',
			},
		);
	}
	return { start, end };
}

const computeVar = (env: Env, key: string, backend: string) =>
	requiredVar(env, key, {
		remediation: `Required for the ${backend} compute backend.`,
		docs: 'docs/configuration.md#compute',
	});

function containerOwnerTag(env: Env, key: string): string | undefined {
	const value = env[key]?.trim();
	if (!value) return undefined;
	// Must stay safe both as a label value and inside `--filter label=key=value`.
	if (!/^[A-Za-z0-9_.-]{1,63}$/.test(value)) {
		throw new ConfigError(
			`Invalid ${key}: ${JSON.stringify(value)} is not a valid sandbox owner tag`,
			{
				variable: key,
				remediation:
					'Use 1-63 letters, digits, underscores, dots, and hyphens, or unset the variable.',
				docs: 'docs/configuration.md#compute',
			},
		);
	}
	return value;
}

function kubernetesIngressAnnotations(env: Env, key: string): Record<string, string> | undefined {
	try {
		return parseIngressAnnotations(env[key]);
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : 'invalid annotations';
		throw new ConfigError(`Invalid ${key} (${detail})`, {
			variable: key,
		});
	}
}

function kubernetesIngressTlsMode(env: Env): 'disabled' | 'controller-default' | 'secret' {
	const modeKey = 'MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE';
	let mode: 'disabled' | 'controller-default' | 'secret';
	try {
		mode = resolveIngressTlsMode(env[modeKey], env.MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET);
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : 'invalid TLS settings';
		throw new ConfigError(`Invalid ${modeKey} (${detail})`, {
			variable: modeKey,
			remediation:
				'Use secret with a TLS secret name, or remove the secret when using controller-default/disabled.',
		});
	}

	const templateKey = 'MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE';
	const template = env[templateKey] ?? 'https://{id}.{host}';
	try {
		if (env.MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME) {
			validateIngressHostnameTemplate(template, mode);
		}
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : 'invalid hostname template';
		throw new ConfigError(`Invalid ${templateKey} (${detail})`, {
			variable: templateKey,
			remediation:
				mode === 'disabled'
					? 'Use an http:// hostname template without an authority port with disabled TLS.'
					: 'Use an https:// hostname template without an authority port when Kubernetes ingress TLS is enabled.',
		});
	}
	return mode;
}

export interface ComputeOptions {
	/** Selected exposure mode, used by backends with mode-specific network resources. */
	sandboxExposureMode?: SandboxExposureMode;
	/**
	 * The marimohub-owned session TTL (seconds) the record-driven lifecycle sweep
	 * enforces with a graceful save + teardown. Providers with a hard lifetime cap
	 * (CoreWeave, E2B, boxd) default that cap to 2× this — an orphan backstop only — and
	 * reject an explicit cap below it.
	 */
	sessionMaxLifetimeSeconds?: Seconds;
	/** Effective marimohub idle deadline; Modal uses 1.5× this as a fallback. */
	sessionIdleTimeoutMs?: Millis;
	/** Enabled secondary surfaces; backends that reserve ports at create time read theirs here. */
	surfaces?: SandboxConfig['surfaces'];
	libraries?: LoadedAdapterLibraries;
}

/**
 * Resolve a provider's hard sandbox-lifetime cap. Unset → 2× the session TTL, so
 * the provider only ever kills sandboxes the lifecycle sweep has lost track of.
 * An explicit value below the session TTL is a misconfiguration that would
 * SIGKILL active sessions (losing edits) before marimohub can save them — throw.
 */
export function resolveLifetimeBackstop(
	env: Env,
	key: string,
	sessionMaxLifetimeSeconds?: Seconds,
): Seconds | undefined {
	const explicit = parseIntEnv(env, key);
	if (explicit === undefined) {
		return sessionMaxLifetimeSeconds ? Seconds.of(sessionMaxLifetimeSeconds * 2) : undefined;
	}
	if (sessionMaxLifetimeSeconds && explicit < sessionMaxLifetimeSeconds) {
		throw new ConfigError(
			`${key} (${explicit}) must be >= the session TTL ` +
				`(MARIMOHUB_SESSION_MAX_LIFETIME_SECONDS = ${sessionMaxLifetimeSeconds}): a smaller ` +
				`provider cap hard-kills the sandbox (SIGKILL, no save) before marimohub can tear it ` +
				`down gracefully.`,
			{
				variable: key,
				remediation: 'Leave it unset to default to 2× the session TTL.',
				docs: 'docs/configuration.md#compute',
			},
		);
	}
	return Seconds.of(explicit);
}

/**
 * The deployment's selectable sandbox images, in order — `MARIMOHUB_COMPUTE_IMAGE`
 * parsed as a comma-separated list; the first entry is the default every notebook
 * uses unless it stores a `base_image` choice. For e2b the selectable values are
 * template ids, so `MARIMOHUB_COMPUTE_E2B_TEMPLATE` takes precedence. Empty for
 * backends with no image concept (local/none/noop).
 */
export function resolveSandboxImages(env: Env): string[] {
	const backend = computeBackend(env);
	switch (backend) {
		case undefined:
		case 'local':
		case 'none':
		case 'noop':
			return [];
		case 'fargate':
			return [];
		case 'e2b': {
			const templates = parseList(env.MARIMOHUB_COMPUTE_E2B_TEMPLATE);
			if (templates)
				return rejectModalImageRefs(backend, 'MARIMOHUB_COMPUTE_E2B_TEMPLATE', templates);
			return rejectModalImageRefs(
				backend,
				'MARIMOHUB_COMPUTE_IMAGE',
				parseList(env.MARIMOHUB_COMPUTE_IMAGE) ?? [],
			);
		}
		case 'boxd': {
			const snapshots = parseList(env.MARIMOHUB_COMPUTE_BOXD_SNAPSHOT);
			if (snapshots)
				return rejectModalImageRefs(backend, 'MARIMOHUB_COMPUTE_BOXD_SNAPSHOT', snapshots);
			return rejectModalImageRefs(
				backend,
				'MARIMOHUB_COMPUTE_IMAGE',
				parseList(env.MARIMOHUB_COMPUTE_IMAGE) ?? [],
			);
		}
		// Modal resolves `modal://` itself; a library adapter owns its own image syntax.
		case 'modal':
		case 'library':
			return parseList(env.MARIMOHUB_COMPUTE_IMAGE) ?? [];
		default:
			return rejectModalImageRefs(
				backend,
				'MARIMOHUB_COMPUTE_IMAGE',
				parseList(env.MARIMOHUB_COMPUTE_IMAGE) ?? [],
			);
	}
}

function rejectModalImageRefs(backend: string, variable: string, images: string[]): string[] {
	const modalImage = images.find((image) => image.startsWith('modal://'));
	if (modalImage !== undefined) {
		throw new ConfigError(
			`${variable} entry ${JSON.stringify(modalImage)} is a Modal image reference, which the ${backend} compute backend cannot pull`,
			{
				variable,
				remediation:
					variable === 'MARIMOHUB_COMPUTE_E2B_TEMPLATE'
						? 'Replace modal:// entries with E2B template IDs, or set MARIMOHUB_COMPUTE_BACKEND=modal.'
						: variable === 'MARIMOHUB_COMPUTE_BOXD_SNAPSHOT'
							? 'Replace modal:// entries with boxd snapshot names, or set MARIMOHUB_COMPUTE_BACKEND=modal.'
							: 'Replace modal:// entries with container registry references, or set MARIMOHUB_COMPUTE_BACKEND=modal.',
				docs: 'docs/configuration.md#compute',
			},
		);
	}
	return images;
}

/**
 * True when the coreweave backend vends per-sandbox CAIOS creds itself
 * (sandbox-native WIF via `object_storage_access`). `makeWif` consults this:
 * hub-minted static `AWS_*` env would shadow the sidecar's auto-refreshing
 * creds in the AWS credential chain, so the two are mutually exclusive.
 */
export function usesSandboxNativeObjectStorage(env: Env): boolean {
	return (
		computeBackend(env) === 'coreweave' &&
		parseList(env.MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_BUCKETS) !== undefined
	);
}

/**
 * Surface ports the CoreWeave create must reserve up front (v1 ports are
 * create-time only). Deriving them here keeps `multiPort` honest: it is
 * advertised exactly when the configured surfaces' ports are on every sandbox.
 */
function coreWeaveExtraPorts(surfaces: SandboxConfig['surfaces']): readonly number[] | undefined {
	const ports = surfacePorts(surfaces);
	return ports.length > 0 ? ports : undefined;
}

/**
 * Sandbox v1 has no per-create profile selection or network modes; the SDK
 * rejects those options client-side. Fail at boot with the replacement rather
 * than at the first provision with a cryptic validation error. (The user-home
 * profile var is rejected in `userHome.ts`, next to the feature it
 * configures.)
 */
function rejectUnsupportedCoreWeaveVars(env: Env): void {
	const unsupported = [
		'MARIMOHUB_COMPUTE_COREWEAVE_PROFILE',
		'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_MODE',
		'MARIMOHUB_COMPUTE_COREWEAVE_EGRESS_MODE',
	] as const;
	for (const variable of unsupported) {
		if (env[variable] !== undefined) {
			throw new ConfigError(
				`${variable} is not supported: Sandbox v1 has no per-create profile selection or network modes`,
				{
					variable,
					remediation:
						"Remove the variable. Sandboxes run under the runner's default policy; for custom specs create a sandbox template and set MARIMOHUB_COMPUTE_COREWEAVE_TEMPLATE_ID.",
					docs: 'docs/setup/compute/coreweave.md',
				},
			);
		}
	}
}

function parseLabels(env: Env, key: string): Record<string, string> | undefined {
	const entries: [string, string][] = [];
	for (const pair of parseList(env[key]) ?? []) {
		const eq = pair.indexOf('=');
		const name = eq === -1 ? '' : pair.slice(0, eq).trim();
		if (!name)
			throw new ConfigError(`Invalid ${key} entry: ${pair} (expected key=value)`, {
				variable: key,
			});
		entries.push([name, pair.slice(eq + 1).trim()]);
	}
	if (entries.length === 0) return undefined;
	const out = Object.fromEntries(entries);
	try {
		validateLabels(out);
	} catch (cause) {
		const detail = cause instanceof Error ? cause.message : 'invalid labels';
		throw new ConfigError(`Invalid ${key} (${detail})`, {
			variable: key,
			docs: 'docs/setup/compute/kubernetes.md',
		});
	}
	return out;
}

// Linux uids are unsigned 32-bit; Kubernetes rejects negatives at admission.
const MAX_UID = 0xff_ff_ff_ff;

function parseRunAsUser(env: Env, key: string): number | undefined {
	const uid = parseIntEnv(env, key);
	if (uid === undefined) return undefined;
	if (uid < 0 || uid > MAX_UID)
		throw new ConfigError(`Invalid ${key}: ${uid} (expected a uid between 0 and ${MAX_UID})`, {
			variable: key,
			docs: 'docs/setup/compute/kubernetes.md',
		});
	return uid;
}

function parseObjectStoragePermission(env: Env): 'read' | 'read-write' | undefined {
	const raw = env.MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION?.trim() || undefined;
	if (raw === undefined || raw === 'read' || raw === 'read-write') return raw;
	throw new ConfigError(
		`Invalid MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION: ${raw} (expected read or read-write)`,
		{ variable: 'MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION' },
	);
}

// Mirrors the modal SDK's own object-name check (`isValidObjectName` in its
// name_utils): at most 64 of [A-Za-z0-9._-], and not shaped like an app id.
const MODAL_OBJECT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MODAL_APP_ID = /^ap-[A-Za-z0-9]{22}$/;

function parseModalSecretNames(env: Env): string[] | undefined {
	const key = 'MARIMOHUB_COMPUTE_MODAL_SECRETS';
	const names = parseList(env[key]);
	if (!names) return undefined;
	for (const name of names) {
		if (!MODAL_OBJECT_NAME.test(name) || MODAL_APP_ID.test(name)) {
			throw new ConfigError(`Invalid ${key} entry: ${JSON.stringify(name)}`, {
				variable: key,
				remediation:
					'Use a comma-separated list of Modal secret names. Each name has at most 64 letters, digits, dots, dashes or underscores.',
				docs: 'docs/setup/compute/modal.md',
			});
		}
	}
	return [...new Set(names)];
}

function withWarmPoolSupport(provider: SandboxProvider, support: WarmPoolSupport): SandboxProvider {
	return Object.assign(provider, { warmPool: support });
}

export function makeCompute(env: Env, opts?: ComputeOptions): SandboxProvider {
	const backend = computeBackend(env);
	if (!backend) {
		throw new ConfigError('Missing required env var: MARIMOHUB_COMPUTE_BACKEND', {
			variable: 'MARIMOHUB_COMPUTE_BACKEND',
			remediation: `Set it to one of: ${COMPUTE_BACKENDS}.`,
			docs: 'docs/configuration.md',
		});
	}
	// Each provider is constructed with the DEFAULT image (first of the list); a
	// notebook's non-default choice rides in per-create via CreateSandboxOptions.
	const defaultImage = parseList(env.MARIMOHUB_COMPUTE_IMAGE)?.[0];
	switch (backend) {
		case 'library':
			if (opts?.libraries?.compute) return opts.libraries.compute;
			throw new ConfigError(
				'MARIMOHUB_COMPUTE_BACKEND=library requires a preloaded adapter; use createFromEnvAsync().',
				{
					variable: 'MARIMOHUB_COMPUTE_LIBRARY',
					remediation: 'Use createFromEnvAsync() in the Node server composition root.',
					docs: 'development_docs/ports.md#external-adapter-libraries',
				},
			);
		case 'modal': {
			const tokenId = computeVar(env, 'MARIMOHUB_COMPUTE_MODAL_TOKEN_ID', 'modal');
			const tokenSecret = computeVar(env, 'MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET', 'modal');
			computeVar(env, 'MARIMOHUB_COMPUTE_IMAGE', 'modal');
			if (!defaultImage)
				throw new ConfigError('MARIMOHUB_COMPUTE_IMAGE must contain at least one image', {
					variable: 'MARIMOHUB_COMPUTE_IMAGE',
					remediation: 'Set an image reference, or a comma-separated list of them.',
					docs: 'docs/configuration.md#compute',
				});
			return new ModalCompute({
				tokenId,
				tokenSecret,
				image: defaultImage,
				environment: env.MARIMOHUB_COMPUTE_MODAL_ENVIRONMENT,
				secretNames: parseModalSecretNames(env),
				// App name scopes reconciler enumeration (listActive) to sandboxes this
				// deployment owns, so it never reaps co-tenant sandboxes in the workspace.
				appName: env.MARIMOHUB_COMPUTE_MODAL_APP_NAME,
				...(opts?.sessionIdleTimeoutMs !== undefined
					? { idleFallbackMs: Math.ceil(opts.sessionIdleTimeoutMs * 1.5) }
					: {}),
			});
		}
		case 'coreweave': {
			// CoreWeave Sandboxes via the @coreweave/cwsandbox SDK (Sandbox v1, Node
			// gRPC). A marimo-capable image (marimo + uv + python) should be supplied
			// via MARIMOHUB_COMPUTE_IMAGE; the kernel is reached at its public-ingress
			// URL, whose hostname scheme is CoreWeave backend specific — set
			// MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME (and, if needed, a HOSTNAME_TEMPLATE).
			rejectUnsupportedCoreWeaveVars(env);
			if (
				env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_CLASS?.trim() &&
				!env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE?.trim()
			) {
				// The class only feeds the hub-published kernel Ingress, which the
				// namespace enables — reject the inert combination.
				throw new ConfigError(
					'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_CLASS requires MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE',
					{
						variable: 'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_CLASS',
						remediation:
							'Set the ingress namespace to enable hub-published kernel Ingresses, or remove the class.',
						docs: 'docs/deploying/cks.md',
					},
				);
			}
			let ingressAnnotations = kubernetesIngressAnnotations(
				env,
				'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS',
			);
			const compressionMiddleware =
				env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE?.trim();
			if (compressionMiddleware) {
				if (!env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE?.trim()) {
					throw new ConfigError(
						'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE requires MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE',
						{ variable: 'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE' },
					);
				}
				const annotation = 'traefik.ingress.kubernetes.io/router.middlewares';
				const merged = {
					...ingressAnnotations,
					[annotation]: [
						...new Set([
							...(parseList(ingressAnnotations?.[annotation]) ?? []),
							compressionMiddleware,
						]),
					].join(','),
				};
				try {
					ingressAnnotations = validateIngressAnnotations(merged);
				} catch (cause) {
					const detail = cause instanceof Error ? cause.message : 'invalid annotations';
					throw new ConfigError(`Invalid combined CoreWeave ingress annotations (${detail})`, {
						remediation:
							'Reduce MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS or MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE to fit the combined annotation size limit.',
					});
				}
			}
			if (ingressAnnotations && !env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE?.trim()) {
				throw new ConfigError(
					'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS requires MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE',
					{ variable: 'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS' },
				);
			}
			const maxLifetimeSeconds = resolveLifetimeBackstop(
				env,
				'MARIMOHUB_COMPUTE_COREWEAVE_MAX_LIFETIME_SECONDS',
				opts?.sessionMaxLifetimeSeconds,
			);
			const provider = new CoreWeaveCompute({
				apiKey: computeVar(env, 'MARIMOHUB_COMPUTE_COREWEAVE_API_KEY', 'coreweave'),
				extraPorts: coreWeaveExtraPorts(opts?.surfaces),
				baseUrl: env.MARIMOHUB_COMPUTE_COREWEAVE_BASE_URL,
				dataPlaneMode: parseEnum(env, 'MARIMOHUB_COMPUTE_COREWEAVE_DATA_PLANE_MODE', {
					allowed: ['direct', 'auto', 'gateway'] as const,
					fallback: 'auto',
					docs: 'docs/configuration.md#coreweave-sandbox',
				}),
				image: defaultImage,
				ownerTag: env.MARIMOHUB_COMPUTE_COREWEAVE_OWNER_TAG,
				hostnameTemplate: env.MARIMOHUB_COMPUTE_COREWEAVE_HOSTNAME_TEMPLATE,
				// A bare v1 create schedules on the managed serverless pool, so the
				// runner id defaults on: set-but-empty opts out for serverless.
				runnerId:
					env.MARIMOHUB_COMPUTE_COREWEAVE_RUNNER_ID === undefined
						? 'marimohub'
						: env.MARIMOHUB_COMPUTE_COREWEAVE_RUNNER_ID.trim() || undefined,
				// CKS runners without endpoint routes reject a `public` kernel service
				// and expose a `custom` one as a bare ClusterIP Service; the hub then
				// publishes the Ingress itself. Both follow from the namespace being set.
				...(env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE?.trim()
					? {
							kernelVisibility: 'custom' as const,
							kernelIngress: createKernelIngressPublisher({
								namespace: env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE.trim(),
								ingressAnnotations,
								ingressClassName:
									env.MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_CLASS?.trim() || 'traefik',
							}),
						}
					: {}),
				// Per-create specs come from a sandbox template; without one, sandboxes
				// run under the runner's default policy.
				templateId: env.MARIMOHUB_COMPUTE_COREWEAVE_TEMPLATE_ID,
				userHomeTemplateId: env.MARIMOHUB_COMPUTE_COREWEAVE_USER_HOME_TEMPLATE_ID,
				maxLifetimeSeconds,
				// Off by default; do NOT enable alongside MARIMOHUB_PERSIST_WORKSPACE=workspace,
				// which would double-persist the same state.
				filesystemSnapshot: parseBool(env, 'MARIMOHUB_COMPUTE_COREWEAVE_FILESYSTEM_SNAPSHOT'),
				objectStorageBuckets: parseList(env.MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_BUCKETS),
				objectStoragePermission: parseObjectStoragePermission(env),
				objectStorageEndpoint: env.MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_ENDPOINT,
				objectStorageRegion: env.MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_REGION,
			});
			return maxLifetimeSeconds === undefined
				? provider
				: withWarmPoolSupport(provider, { maxLifetimeMs: maxLifetimeSeconds * 1000 });
		}
		case 'wandb':
			// CoreWeave Sandboxes via the W&B gateway — the same adapter and endpoint as
			// `coreweave`, authenticated with a W&B API key (gRPC metadata) instead of a
			// CoreWeave key. The option surface is deliberately restricted: the gateway
			// does not support profile/placement overrides, GPU requests, or non-default
			// egress modes, and CAIOS vending is unconfirmed through it (use hub-minted
			// WIF for bucket access). Kernel URLs need no hostname config: the managed
			// runner assigns each kernel an HTTPS endpoint the adapter resolves at expose time.
			return createWandbCompute({
				apiKey: computeVar(env, 'MARIMOHUB_COMPUTE_WANDB_API_KEY', 'wandb'),
				entity: env.MARIMOHUB_COMPUTE_WANDB_ENTITY,
				project: env.MARIMOHUB_COMPUTE_WANDB_PROJECT,
				baseUrl: env.MARIMOHUB_COMPUTE_WANDB_BASE_URL,
				image: defaultImage,
				ownerTag: env.MARIMOHUB_COMPUTE_WANDB_OWNER_TAG,
				maxLifetimeSeconds: resolveLifetimeBackstop(
					env,
					'MARIMOHUB_COMPUTE_WANDB_MAX_LIFETIME_SECONDS',
					opts?.sessionMaxLifetimeSeconds,
				),
			});
		case 'docker':
		case 'podman': {
			const Container = backend === 'docker' ? DockerCompute : PodmanCompute;
			const variables =
				backend === 'docker'
					? {
							host: 'MARIMOHUB_COMPUTE_DOCKER_HOST',
							bindHost: 'MARIMOHUB_COMPUTE_DOCKER_BIND_HOST',
							network: 'MARIMOHUB_COMPUTE_DOCKER_NETWORK',
							routing: 'MARIMOHUB_COMPUTE_DOCKER_ROUTING',
							ackSharedNetwork: 'MARIMOHUB_COMPUTE_DOCKER_ACK_SHARED_NETWORK',
							ownerTag: 'MARIMOHUB_COMPUTE_DOCKER_OWNER_TAG',
						}
					: {
							host: 'MARIMOHUB_COMPUTE_PODMAN_HOST',
							bindHost: 'MARIMOHUB_COMPUTE_PODMAN_BIND_HOST',
							network: 'MARIMOHUB_COMPUTE_PODMAN_NETWORK',
							routing: 'MARIMOHUB_COMPUTE_PODMAN_ROUTING',
							ackSharedNetwork: 'MARIMOHUB_COMPUTE_PODMAN_ACK_SHARED_NETWORK',
							ownerTag: 'MARIMOHUB_COMPUTE_PODMAN_OWNER_TAG',
						};
			const routing = parseEnumOr(env, variables.routing, ['published', 'network'], 'published');
			const network = env[variables.network];
			if (routing === 'network') {
				if (opts?.sandboxExposureMode !== 'proxy') {
					throw new ConfigError(
						`${variables.routing}=network requires MARIMOHUB_SANDBOX_EXPOSURE=proxy`,
						{
							variable: variables.routing,
							docs: 'docs/security.md',
						},
					);
				}
				if (!Container.isNamedNetwork(backend, network)) {
					throw new ConfigError(`${variables.routing}=network requires a user-defined network`, {
						variable: variables.network,
						remediation: `Set ${variables.network} to a DNS-enabled network shared with the hub.`,
					});
				}
				if (env[variables.ackSharedNetwork] !== 'true') {
					throw new ConfigError(
						'Containers on a shared network can reach other kernels and may bypass the hub’s authentication proxy.',
						{
							variable: variables.ackSharedNetwork,
							remediation: `Set ${variables.ackSharedNetwork}=true only after securing the shared network.`,
							docs: 'docs/security.md#shared-container-networks',
						},
					);
				}
				validateNetworkSurfacePorts(opts?.surfaces);
			}
			return new Container({
				image: defaultImage,
				host: env[variables.host],
				bindHost: env[variables.bindHost],
				network,
				routing,
				ownerTag: containerOwnerTag(env, variables.ownerTag),
				surfacePorts: surfacePorts(opts?.surfaces),
			});
		}
		case 'e2b':
			// E2B sandboxes (e2b.dev): per-session sandbox with a public per-port URL
			// (https://<port>-<id>.e2b.app). The `e2b` SDK is an optional, bring-your-own
			// dependency — install it and bake it into the image to use this backend.
			// MARIMOHUB_COMPUTE_E2B_TEMPLATE is an E2B template (with marimo + uv), NOT a
			// container image; it falls back to MARIMOHUB_COMPUTE_IMAGE for convenience.
			return new E2bCompute({
				apiKey: computeVar(env, 'MARIMOHUB_COMPUTE_E2B_API_KEY', 'e2b'),
				template: parseList(env.MARIMOHUB_COMPUTE_E2B_TEMPLATE)?.[0] ?? defaultImage,
				domain: env.MARIMOHUB_COMPUTE_E2B_DOMAIN,
				ownerTag: env.MARIMOHUB_COMPUTE_E2B_OWNER_TAG,
				maxLifetimeSeconds: resolveLifetimeBackstop(
					env,
					'MARIMOHUB_COMPUTE_E2B_MAX_LIFETIME_SECONDS',
					opts?.sessionMaxLifetimeSeconds,
				),
			});
		case 'boxd':
			// boxd machines (boxd.sh): one isolated machine per session, served on its own
			// HTTPS route. The `@boxd-sh/sdk` package is an optional, bring-your-own
			// dependency. MARIMOHUB_COMPUTE_BOXD_SNAPSHOT names a boxd snapshot, not a
			// container image; it falls back to MARIMOHUB_COMPUTE_IMAGE.
			return new BoxdCompute({
				apiKey: computeVar(env, 'MARIMOHUB_COMPUTE_BOXD_API_KEY', 'boxd'),
				snapshot: parseList(env.MARIMOHUB_COMPUTE_BOXD_SNAPSHOT)?.[0] ?? defaultImage,
				org: env.MARIMOHUB_COMPUTE_BOXD_ORG,
				region: env.MARIMOHUB_COMPUTE_BOXD_REGION,
				ownerTag: env.MARIMOHUB_COMPUTE_BOXD_OWNER_TAG,
				namePrefix: env.MARIMOHUB_COMPUTE_BOXD_NAME_PREFIX,
				labels: parseBoxdLabels(env.MARIMOHUB_COMPUTE_BOXD_LABELS),
				workdir: env.MARIMOHUB_COMPUTE_WORKDIR,
				maxLifetimeSeconds: resolveLifetimeBackstop(
					env,
					'MARIMOHUB_COMPUTE_BOXD_MAX_LIFETIME_SECONDS',
					opts?.sessionMaxLifetimeSeconds,
				),
			});
		case 'local':
			// Dev backend: spawns `uv run marimo edit` as a host subprocess and
			// serves the kernel at http://<host>:<port> for the browser to iframe.
			// Requires `uv` + Python on the host; not for shared/production use.
			// In Docker, set BIND_HOST=0.0.0.0 + PORTS to a published range.
			return new LocalCompute({
				root: env.MARIMOHUB_COMPUTE_LOCAL_ROOT,
				host: env.MARIMOHUB_COMPUTE_LOCAL_HOST,
				bindHost: env.MARIMOHUB_COMPUTE_LOCAL_BIND_HOST,
				ports: parsePortRange(env.MARIMOHUB_COMPUTE_LOCAL_PORTS),
			});
		case 'kubernetes': {
			const templateKey = 'MARIMOHUB_COMPUTE_KUBERNETES_POD_TEMPLATE_FILE';
			const templatePath = env[templateKey]?.trim();
			let podTemplate;
			if (templatePath) {
				try {
					podTemplate = loadPodTemplateFile(templatePath);
				} catch (cause) {
					const detail = cause instanceof Error ? cause.message : 'invalid pod template';
					throw new ConfigError(`Invalid ${templateKey}: ${detail}`, {
						variable: templateKey,
						docs: 'docs/setup/compute/kubernetes.md',
					});
				}
			}
			// Native Kubernetes: a Pod + Service per session, with an Ingress added for
			// subdomain exposure. Proxy exposure reaches the Service inside the cluster.
			const resources = {
				cpu: env.MARIMOHUB_COMPUTE_KUBERNETES_CPU,
				memory: env.MARIMOHUB_COMPUTE_KUBERNETES_MEMORY,
				gpu: env.MARIMOHUB_COMPUTE_KUBERNETES_GPU,
			};
			const hasResources = resources.cpu || resources.memory || resources.gpu;
			const podReadySeconds = parseIntEnv(
				env,
				'MARIMOHUB_COMPUTE_KUBERNETES_POD_READY_TIMEOUT_SECONDS',
			);
			const pullPolicy = env.MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY?.trim() || undefined;
			const proxyExposure = opts?.sandboxExposureMode === 'proxy';
			const ingressTlsMode = proxyExposure ? undefined : kubernetesIngressTlsMode(env);
			const ports = surfacePorts(opts?.surfaces);
			const customTemplate = env.MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE;
			// Each surface port needs its own subdomain, so the default becomes port-aware.
			const hostnameTemplate =
				customTemplate ??
				(!proxyExposure && ports.length > 0 ? 'https://{id}-{port}.{host}' : undefined);
			// Reject templates that route two ports to the same destination — {port} only
			// in the path (subdomain) or a hardcoded port (proxy) collides a surface onto
			// the kernel. Validated against rendered URLs, so it can't diverge from routing.
			if (ports.length > 0) {
				const collision = portRoutingCollision({
					exposureMode: opts?.sandboxExposureMode,
					hostname: proxyExposure ? undefined : env.MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME,
					hostnameTemplate,
					surfacePorts: ports,
				});
				if (collision) {
					const [a, b] = collision.ports;
					throw new ConfigError(
						`Invalid MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE for secondary surfaces: ` +
							`ports ${a} and ${b} both resolve to ${collision.destination}`,
						{
							variable: 'MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE',
							remediation:
								'Route each port to a distinct destination — include {port} in the subdomain host, e.g. https://{id}-{port}.{host}.',
						},
					);
				}
			}
			// Proxy exposure publishes no Ingress, so a template built on the public
			// host (the subdomain default) would yield a URL with nothing behind it.
			if (proxyExposure && hostnameTemplate && /\{host\}|\{token\}/.test(hostnameTemplate)) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE for proxy exposure: ${hostnameTemplate} ` +
						'(proxy mode reaches the Service inside the cluster and creates no Ingress for {host}/{token} URLs)',
					{
						variable: 'MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE',
						remediation:
							'Unset it, or use an in-cluster template such as http://{name}.{namespace}.svc.cluster.local:{port}.',
					},
				);
			}
			if (
				pullPolicy !== undefined &&
				pullPolicy !== 'Always' &&
				pullPolicy !== 'IfNotPresent' &&
				pullPolicy !== 'Never'
			) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY: ${pullPolicy}`,
					{
						variable: 'MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY',
						remediation: 'Use Always, IfNotPresent, or Never.',
					},
				);
			}
			const control = env.MARIMOHUB_COMPUTE_KUBERNETES_CONTROL?.trim() || 'exec';
			if (control !== 'exec' && control !== 'http')
				throw new ConfigError('Invalid Kubernetes control mode', {
					variable: 'MARIMOHUB_COMPUTE_KUBERNETES_CONTROL',
					remediation: 'Use exec or http.',
				});
			const extraLabels = parseLabels(env, 'MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS');
			const policyKey = 'MARIMOHUB_COMPUTE_KUBERNETES_SCHEDULING_METADATA';
			const policy = env[policyKey]?.trim();
			let validateSchedulingMetadata;
			if (policy) {
				try {
					validateSchedulingMetadata = schedulingValidator(policy, { extraLabels, podTemplate });
				} catch (cause) {
					const detail = cause instanceof Error ? cause.message : 'invalid scheduling policy';
					throw new ConfigError(`Invalid ${policyKey}: ${detail}`, {
						variable: policyKey,
						docs: 'docs/setup/compute/kubernetes.md',
					});
				}
			}
			const provider = new KubernetesCompute({
				validateSchedulingMetadata,
				control,
				agentSecret: env.MARIMOHUB_COMPUTE_KUBERNETES_AGENT_SECRET,
				podTemplate,
				exposureMode: opts?.sandboxExposureMode,
				namespace: env.MARIMOHUB_COMPUTE_KUBERNETES_NAMESPACE,
				image: defaultImage,
				surfacePorts: ports,
				hostname: proxyExposure ? undefined : env.MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME,
				hostnameTemplate,
				ingressClassName: proxyExposure
					? undefined
					: env.MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_CLASS,
				ingressAnnotations: proxyExposure
					? undefined
					: kubernetesIngressAnnotations(env, 'MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS'),
				ingressTlsMode,
				tlsSecretName: proxyExposure ? undefined : env.MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET,
				serviceAccountName: env.MARIMOHUB_COMPUTE_KUBERNETES_SERVICE_ACCOUNT,
				imagePullSecret: env.MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_SECRET,
				imagePullPolicy: pullPolicy,
				resources: hasResources ? resources : undefined,
				extraLabels,
				runAsUser: parseRunAsUser(env, 'MARIMOHUB_COMPUTE_KUBERNETES_RUN_AS_USER'),
				podReadyTimeout:
					podReadySeconds === undefined ? undefined : Millis.seconds(podReadySeconds),
			});
			return withWarmPoolSupport(provider, {
				maxLifetimeMs: null,
				configuration: control === 'http' ? { control, podTemplate } : podTemplate,
			});
		}
		case 'fargate': {
			if (env.MARIMOHUB_COMPUTE_IMAGE?.trim()) {
				throw new ConfigError(
					'MARIMOHUB_COMPUTE_IMAGE is not supported by the fargate backend; the pre-registered ECS task definition owns the image',
					{
						variable: 'MARIMOHUB_COMPUTE_IMAGE',
						remediation:
							'Unset MARIMOHUB_COMPUTE_IMAGE and change the approved ECS task-definition revision to change the image.',
						docs: 'docs/setup/compute/fargate.md',
					},
				);
			}
			if (opts?.sandboxExposureMode !== 'proxy') {
				throw new ConfigError('The fargate backend requires MARIMOHUB_SANDBOX_EXPOSURE=proxy', {
					variable: 'MARIMOHUB_SANDBOX_EXPOSURE',
					remediation: 'Set MARIMOHUB_SANDBOX_EXPOSURE=proxy for private ENI routing.',
					docs: 'docs/setup/compute/fargate.md',
				});
			}
			const listRequired = (key: string): string[] => {
				const values = parseList(env[key]);
				if (!values) {
					throw new ConfigError(`Missing required env var: ${key}`, {
						variable: key,
						remediation: `Set one or more comma-separated values for the fargate backend.`,
						docs: 'docs/setup/compute/fargate.md',
					});
				}
				return values;
			};
			const agentPort =
				parseIntEnv(env, 'MARIMOHUB_COMPUTE_FARGATE_AGENT_PORT') ?? DEFAULT_AGENT_PORT;
			if (!Number.isSafeInteger(agentPort) || agentPort < 1 || agentPort > 65_535) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_FARGATE_AGENT_PORT: ${env.MARIMOHUB_COMPUTE_FARGATE_AGENT_PORT}`,
					{ variable: 'MARIMOHUB_COMPUTE_FARGATE_AGENT_PORT' },
				);
			}
			const readySeconds =
				parseIntEnv(env, 'MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS') ?? 120;
			if (!Number.isSafeInteger(readySeconds) || readySeconds < 1) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS: ${env.MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS}`,
					{ variable: 'MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS' },
				);
			}
			const readyTimeoutMs = Millis.seconds(readySeconds);
			if (!Number.isSafeInteger(readyTimeoutMs)) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS: ${env.MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS}`,
					{ variable: 'MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS' },
				);
			}
			const secret = computeVar(env, 'MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET', 'fargate');
			if (Buffer.byteLength(secret, 'utf8') < 32) {
				throw new ConfigError('MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET must be at least 32 bytes', {
					variable: 'MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET',
				});
			}
			const taskDefinitionValue = computeVar(
				env,
				'MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION',
				'fargate',
			);
			let taskDefinition: string;
			try {
				taskDefinition = validateFargateTaskDefinition(taskDefinitionValue);
			} catch (cause) {
				throw new ConfigError(
					`Invalid MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION: ${
						cause instanceof Error ? cause.message : String(cause)
					}`,
					{
						variable: 'MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION',
						remediation:
							'Use a task-definition family:revision or ARN ending in a numeric revision.',
						docs: 'docs/setup/compute/fargate.md',
					},
				);
			}
			return new FargateCompute({
				cluster: computeVar(env, 'MARIMOHUB_COMPUTE_FARGATE_CLUSTER', 'fargate'),
				taskDefinition,
				containerName: env.MARIMOHUB_COMPUTE_FARGATE_CONTAINER_NAME?.trim() || 'marimo',
				subnets: listRequired('MARIMOHUB_COMPUTE_FARGATE_SUBNETS'),
				securityGroups: listRequired('MARIMOHUB_COMPUTE_FARGATE_SECURITY_GROUPS'),
				assignPublicIp: parseBool(env, 'MARIMOHUB_COMPUTE_FARGATE_ASSIGN_PUBLIC_IP'),
				platformVersion: env.MARIMOHUB_COMPUTE_FARGATE_PLATFORM_VERSION?.trim() || 'LATEST',
				owner: computeVar(env, 'MARIMOHUB_COMPUTE_FARGATE_OWNER', 'fargate'),
				agentSecret: secret,
				agentPort,
				readyTimeoutMs,
				exposureMode: opts.sandboxExposureMode,
			});
		}
		case 'cloudflare':
			throw new ConfigError(
				'MARIMOHUB_COMPUTE_BACKEND=cloudflare requires a Workers Durable Object binding; wire it in examples/cloudflare-worker.',
				{ variable: 'MARIMOHUB_COMPUTE_BACKEND' },
			);
		case 'none':
		case 'noop':
			// No compute: storage/auth/API work and notebooks are browsable, but
			// provisioning a kernel session fails. Useful for local dev without Modal.
			return {
				create() {
					throw new Error(
						'No compute backend configured (MARIMOHUB_COMPUTE_BACKEND=none). Set it to "modal" to run kernels.',
					);
				},
				async proxy() {
					return null;
				},
			};
		default:
			throw new ConfigError(`Unknown MARIMOHUB_COMPUTE_BACKEND: ${backend}`, {
				variable: 'MARIMOHUB_COMPUTE_BACKEND',
				remediation: `Supported backends: ${COMPUTE_BACKENDS}.`,
				docs: 'docs/configuration.md#compute',
			});
	}
}
