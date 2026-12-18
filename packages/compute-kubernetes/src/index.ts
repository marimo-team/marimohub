/** Native kernel Pods with exec or HTTP control. Reconnect uses the sandbox ID to find the same Pod. */
import { requestSandboxAgent } from '@marimo-hub/compute-commons/agent';
import {
	readFileRanges,
	writeFileRanges,
	deriveAgentToken,
	validateAgentSecret,
} from '@marimo-hub/compute-commons/node';
import { isIP } from 'node:net';
import { isRecord } from '@marimo-hub/core/validation';
import {
	AGENT_PROTOCOL_VERSION,
	AGENT_TRANSPORT_GRACE_MS,
	agentResponseBudget,
	validateOutputBudget,
	AgentHttpError,
	readBoundedFile,
	buildFindFilesCommand,
	buildGitCloneCommand,
	classifyListFilesFailure,
	launchWithProcess,
	parseFindFilesOutput,
	pollUntilReady,
	portWaitCommand,
	removeUndefined,
	shellQuote,
	ShellEnvironment,
	privateEnvironmentWriteCommand,
	batchFileWrites,
	encodeFileWriteBatch,
	WRITE_BATCH_COMMAND,
	WRITE_BATCH_CONCURRENCY,
} from '@marimo-hub/compute-commons';
import { forEachConcurrentUntilFailure } from '@marimo-hub/core/async';
import { Millis } from '@marimo-hub/core/duration';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { SandboxId } from '@marimo-hub/core/ids';
import type { Timings } from '@marimo-hub/core/timing';
import { createK8sClient } from './client';
import { validatePodTemplate } from './podTemplate';
import { detachedLaunch, processLogCommand } from './process';
import {
	CONTROL_PORT,
	MANAGED_BY_VALUE,
	resolveIngressTlsMode,
	validateIngressHostnameTemplate,
} from './shared';
import type {
	EnsureSandboxOptions,
	K8sClient,
	K8sExecResult,
	K8sPodPhaseInfo,
	KubernetesConfig,
} from './shared';
import {
	execResult,
	listFilesFailure,
	readFileFailure,
	validateSchedulingMetadata,
} from '@marimo-hub/core/ports/sandbox';
export * from './shared';
export { schedulingValidator } from './scheduling';
export { loadPodTemplateFile, parsePodTemplate, validatePodTemplate } from './podTemplate';
export type { KubernetesPodTemplate } from './podTemplate';
import type {
	BoundedReadOptions,
	ActiveSandbox,
	ComputeResources,
	CreateSandboxOptions,
	SandboxNotebook,
	ExecOptions,
	ExecResult,
	ExecStreamOptions,
	ExposePortOptions,
	ExposePortResult,
	GitCheckoutOptions,
	LaunchProcessOptions,
	ListFilesOptions,
	ListFilesResult,
	MountBucketOptions,
	ReadFileResult,
	SandboxFileWrite,
	SandboxLaunchResult,
	SandboxInstance,
	SandboxProcess,
	SandboxProvider,
	StartProcessOptions,
	SetEnvVarsOptions,
	WaitForPortOptions,
} from '@marimo-hub/core/ports/sandbox';

/** marimo's hardcoded kernel port (see `SandboxProvisioner`'s `MARIMO_PORT`). */
const DEFAULT_KERNEL_PORT = 2718;
/** Default marimo-capable image when `MARIMOHUB_COMPUTE_IMAGE` is unset. */
const DEFAULT_IMAGE = 'ghcr.io/marimo-team/marimo:latest';
/**
 * How often to poll a fresh Pod for `Running`. Each poll is one cheap pod GET;
 * a 1s interval would round every boot up to the next whole second (the same
 * quantization the CoreWeave adapter fixed with its tighter boot poll).
 */
const BOOT_POLL_INTERVAL_MS = 250;
/** Longest a single in-pod port wait may block before we re-issue it. */
const PORT_WAIT_CHUNK_MS = 30_000;
/** First such chunk, kept short so a kernel that dies on launch is caught quickly. */
const PORT_WAIT_FIRST_CHUNK_MS = 2_000;
/**
 * Cap on the post-boot diagnostics reads (the kubelet `Pulled` event, plus a
 * one-shot condition refresh when `Ready` lags `Running`; the rest of the
 * breakdown rides the boot poll for free). Best-effort — a slow API server
 * must never delay a sandbox that is already Running.
 */
const POST_BOOT_READ_TIMEOUT_MS = 250;
const EXEC_TIMEOUT_GRACE_MS = 100;
const EXEC_TIMEOUT_SUPERVISOR = `import os, signal, subprocess, sys
process = subprocess.Popen(['sh', '-lc', sys.argv[2]], start_new_session=True)
try:
	code = process.wait(timeout=float(sys.argv[1]) / 1000)
except subprocess.TimeoutExpired:
	os.killpg(process.pid, signal.SIGKILL)
	process.wait()
	code = 124
sys.exit(code)`;

function execCommand(cmd: string, login: boolean, timeout?: number): string[] {
	if (!login || timeout === undefined || timeout <= 0) {
		return ['sh', login ? '-lc' : '-c', cmd];
	}
	const supervisorTimeout = Math.max(1, timeout - Math.min(EXEC_TIMEOUT_GRACE_MS, timeout / 10));
	return [
		'sh',
		'-lc',
		`exec python3 -I -c ${shellQuote(EXEC_TIMEOUT_SUPERVISOR)} ${shellQuote(String(supervisorTimeout))} ${shellQuote(cmd)}`,
	];
}

/**
 * Milliseconds from a kubelet `Pulled` event message — `Successfully pulled
 * image "…" in 2.096s (…)` parses the Go duration; `already present on machine`
 * means the pull cost nothing. `undefined` when the message is missing or from
 * a kubelet whose wording changed.
 */
export function parseImagePullMs(message: string | undefined): number | undefined {
	if (!message) return undefined;
	if (message.includes('already present')) return 0;
	const duration = message.match(/ in ([0-9.hms]+)/)?.[1];
	if (!duration) return undefined;
	const unitMs: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
	let ms = 0;
	let matched = false;
	for (const [, value, unit] of duration.matchAll(/([\d.]+)(ms|s|m|h)/g)) {
		matched = true;
		ms += Number(value) * unitMs[unit];
	}
	return matched && Number.isFinite(ms) ? Math.round(ms) : undefined;
}

export function kubernetesProfileResources(
	resources: ComputeResources | undefined,
): KubernetesConfig['resources'] {
	if (!resources || (resources.cpu === undefined && resources.memoryBytes === undefined)) {
		return undefined;
	}
	return {
		...(resources.cpu !== undefined ? { cpu: `${Math.ceil(resources.cpu * 1000)}m` } : {}),
		...(resources.memoryBytes !== undefined
			? { memory: `${Math.ceil(resources.memoryBytes / 1024 ** 2)}Mi` }
			: {}),
		profileLimits: {
			...(resources.cpu !== undefined ? { cpu: true } : {}),
			...(resources.memoryBytes !== undefined ? { memory: true } : {}),
		},
	};
}

/** Derive a DNS-1123-safe resource name from a `SandboxId`. */
export function resourceName(id: SandboxId): string {
	const slug = String(id)
		.toLowerCase()
		.replaceAll(/[^a-z0-9-]/g, '-')
		.replaceAll(/^-+|-+$/g, '')
		.slice(0, 60);
	return `mh-${slug || 'sandbox'}`;
}

/** The hostname template in effect, applying the mode/surface-aware defaults. */
function hostnameTemplate(config: KubernetesConfig): string {
	if (config.hostnameTemplate) return config.hostnameTemplate;
	if ((config.exposureMode ?? 'subdomain') === 'proxy')
		return 'http://{name}.{namespace}.svc.cluster.local:{port}';
	return (config.surfacePorts?.length ?? 0) > 0
		? 'https://{id}-{port}.{host}'
		: 'https://{id}.{host}';
}

function renderHostname(
	template: string,
	vars: { id: string; name: string; namespace: string; host: string; token: string; port: number },
): string {
	return template
		.replaceAll('{id}', vars.id)
		.replaceAll('{name}', vars.name)
		.replaceAll('{namespace}', vars.namespace)
		.replaceAll('{port}', String(vars.port))
		.replaceAll('{host}', vars.host)
		.replaceAll('{token}', vars.token);
}

/** Find collisions by Ingress DNS hostname (subdomain) or origin (proxy). */
export function portRoutingCollision(
	config: KubernetesConfig,
): { ports: [number, number]; destination: string } | undefined {
	const proxy = (config.exposureMode ?? 'subdomain') === 'proxy';
	if (!proxy && !config.hostname) return undefined; // subdomain without a host is unroutable
	const template = hostnameTemplate(config);
	const ports = [config.kernelPort ?? DEFAULT_KERNEL_PORT, ...(config.surfacePorts ?? [])];
	const byDestination = new Map<string, number>();
	for (const port of ports) {
		const url = new URL(
			renderHostname(template, {
				id: 'sandbox',
				name: 'service',
				namespace: 'namespace',
				host: config.hostname || 'host.invalid',
				token: '',
				port,
			}),
		);
		const destination = proxy ? url.origin : url.hostname;
		const clash = byDestination.get(destination);
		if (clash !== undefined) return { ports: [clash, port], destination };
		byDestination.set(destination, port);
	}
	return undefined;
}

function assertDistinctPortRouting(config: KubernetesConfig): void {
	const collision = portRoutingCollision(config);
	if (collision) {
		const [a, b] = collision.ports;
		throw new Error(
			`A kubernetes hostname template must route each reserved port to a distinct destination, but ports ${a} and ${b} both resolve to ${collision.destination}`,
		);
	}
}

const emptyCounters = { file_write_waves: 0, env_writes: 0, stream_execs: 0, status_polls: 0 };

class KubernetesSandboxInstance implements SandboxInstance {
	readonly supportsBucketMount = false;
	private readonly name: string;
	private readonly namespace: string;
	private readonly image: string;
	private readonly hostname: string;
	private readonly kernelPort: number;
	private readonly surfacePorts: readonly number[];
	private readonly subdomainExposure: boolean;
	private controlToken?: string;
	private resolved = false;
	private ensuring?: Promise<void>;
	private execCount = 0;
	private counters = { ...emptyCounters };
	private firstDataplaneStarted = false;
	private dataplaneTimings: Timings = {};
	private lastEnsureTimings?: Timings;
	/** Latest Pod snapshot from the boot poll (uid + condition timestamps). */
	private bootInfo?: K8sPodPhaseInfo;

	constructor(
		private readonly id: SandboxId,
		private readonly config: KubernetesConfig,
		private readonly client: K8sClient,
		private readonly existingOnly = false,
		private readonly notebook?: SandboxNotebook,
		private readonly computeProfile?: string,
		private readonly schedulingMetadata?: CreateSandboxOptions['schedulingMetadata'],
	) {
		this.name = resourceName(id);
		this.namespace = config.namespace ?? 'default';
		this.image = config.image ?? DEFAULT_IMAGE;
		this.hostname = config.hostname ?? '';
		this.kernelPort = config.kernelPort ?? DEFAULT_KERNEL_PORT;
		this.surfacePorts = config.surfacePorts ?? [];
		this.subdomainExposure = (config.exposureMode ?? 'subdomain') === 'subdomain';
	}

	/** The per-session Ingress host for a port, or empty when none is managed. */
	private ingressHostFor(port: number): string {
		if (!this.subdomainExposure || !this.hostname) return '';
		// Reuse the URL template, then keep just its host component.
		return new URL(this.urlFrom(this.hostname, '', port)).host;
	}

	/** Kernel first, then each reserved surface port, with its Ingress host. */
	private portSpecs(): { port: number; host: string }[] {
		return [
			{ port: this.kernelPort, host: this.ingressHostFor(this.kernelPort) },
			...this.surfacePorts.map((port) => ({ port, host: this.ingressHostFor(port) })),
		];
	}

	private urlFrom(hostname: string, token: string, port: number): string {
		return renderHostname(hostnameTemplate(this.config), {
			id: String(this.id),
			name: this.name,
			namespace: this.namespace,
			host: hostname,
			token,
			port,
		});
	}

	/**
	 * Materialise the Pod/Service/Ingress and block until the Pod is `Running`.
	 * Reconnect (idempotent create) rather than re-create when the resources already
	 * exist, so a re-resolved instance (teardown's `compute.create(id)`) operates on
	 * the SAME Pod, e.g. to read notebook files back before destroy. The Ingress host
	 * comes from deploy-time config (`hostname`), so it is known on first use.
	 */
	private async ensure(): Promise<void> {
		if (this.resolved) return;
		if (this.ensuring) return this.ensuring;
		this.ensuring = this.ensurePod();
		try {
			await this.ensuring;
		} finally {
			this.ensuring = undefined;
		}
	}

	private async ensurePod(): Promise<void> {
		this.controlToken = undefined;
		this.bootInfo = undefined;
		this.environment.invalidate();
		const options: EnsureSandboxOptions = {
			httpControl: this.config.control === 'http',
			notebook: this.notebook,
			computeProfile: this.computeProfile,
			schedulingMetadata: this.schedulingMetadata,
			podTemplate: this.config.podTemplate,
			name: this.name,
			sandboxId: this.id,
			ports: this.portSpecs(),
			image: this.image,
			namespace: this.namespace,
			ingressClassName: this.config.ingressClassName,
			ingressAnnotations: this.config.ingressAnnotations,
			ingressTlsMode: this.config.ingressTlsMode,
			tlsSecretName: this.config.tlsSecretName,
			serviceAccountName: this.config.serviceAccountName,
			imagePullSecret: this.config.imagePullSecret,
			imagePullPolicy: this.config.imagePullPolicy,
			resources: this.config.resources,
			extraLabels: this.config.extraLabels,
			runAsUser: this.config.runAsUser,
		};
		if (this.existingOnly) {
			const pod = await this.existingPod();
			await this.client.reconcileRoutes(options);
			const confirmed = await this.existingPod();
			if (pod.uid !== confirmed.uid) {
				throw new NotFoundError(`Kubernetes sandbox ${this.id} was replaced during reconnect`);
			}
			this.bootInfo = confirmed;
			if (this.config.control === 'http') {
				await this.waitForRunning();
			}
			this.resolved = true;
			return;
		}
		const t0 = Date.now();
		const { createdPod, uid } = await this.client.ensure(options);
		const t1 = Date.now();
		await this.waitForRunning(uid);
		this.resolved = true;
		await this.recordEnsure(createdPod, t1 - t0, Date.now() - t1);
	}

	private async existingPod(): Promise<K8sPodPhaseInfo> {
		const pod = await this.client.getPhase(this.name);
		if (!pod) throw new NotFoundError(`Kubernetes sandbox ${this.id} is no longer running`);
		this.checkPod(pod);
		if (pod.phase === 'Succeeded' || pod.phase === 'Failed') {
			throw new NotFoundError(`Kubernetes sandbox ${this.id} is no longer running`);
		}
		// Pending and Unknown can recover (a restarting node, a lost kubelet heartbeat).
		if (pod.phase !== 'Running') {
			throw new Error(`Kubernetes sandbox ${this.id} is not running (${pod.phase ?? 'unknown'})`);
		}
		return pod;
	}

	/**
	 * Record where the boot went — the adapter-side create/boot waits plus the
	 * cluster-side schedule/pull/ready breakdown — into `drainTimings()` (folded
	 * into the `session_provision` wide event as `provision_reachable_*_ms`) and
	 * one structured `k8s_ensure` log line. The condition timestamps were
	 * captured by the boot poll itself; only the image-pull event needs a read
	 * here, and it is capped so it cannot hold up an already-Running sandbox.
	 */
	private async recordEnsure(createdPod: boolean, createMs: number, bootMs: number): Promise<void> {
		const timings: Timings = { create: createMs, boot: bootMs };
		let pullMessage: string | undefined;
		// A reconnect's Pod booted long ago — its conditions would report a stale
		// breakdown as if this provision paid for it.
		if (createdPod) {
			// The poll stops at the first Running snapshot, and `Ready=True` can lag
			// that by a status update — refresh once (bounded, concurrent with the
			// event read) so the ready timestamp isn't silently dropped.
			const [message, refreshed] = await Promise.all([
				this.bounded(this.client.getImagePullMessage(this.name, this.bootInfo?.uid)),
				this.bootInfo?.readyAt
					? undefined
					: // Caught on the inner promise: getPhase can reject even after the
						// bound fires, and a late rejection must not go unhandled.
						this.bounded(this.client.getPhase(this.name).catch(() => {})),
			]);
			pullMessage = message;
			// Accept the refresh only for the SAME Pod incarnation: the deterministic
			// name means a Pod deleted and recreated in this window would otherwise
			// donate its own boot timestamps to this one's breakdown.
			const info = refreshed && refreshed.uid === this.bootInfo?.uid ? refreshed : this.bootInfo;
			const since = (from?: Date, to?: Date): number | undefined =>
				from && to && to.getTime() >= from.getTime() ? to.getTime() - from.getTime() : undefined;
			const schedule = since(info?.createdAt, info?.scheduledAt);
			const ready = since(info?.createdAt, info?.readyAt);
			const pull = parseImagePullMs(pullMessage);
			if (schedule !== undefined) timings.schedule = schedule;
			if (ready !== undefined) timings.pod_ready = ready;
			if (pull !== undefined) timings.image_pull = pull;
		}
		this.lastEnsureTimings = timings;
		console.warn(
			JSON.stringify({
				ts: new Date().toISOString(),
				event: 'k8s_ensure',
				sandbox_id: this.id,
				pod: this.name,
				namespace: this.namespace,
				created: createdPod,
				create_ms: createMs,
				boot_ms: bootMs,
				...(timings.schedule !== undefined ? { schedule_ms: timings.schedule } : {}),
				...(timings.image_pull !== undefined ? { image_pull_ms: timings.image_pull } : {}),
				...(timings.pod_ready !== undefined ? { pod_ready_ms: timings.pod_ready } : {}),
				...(pullMessage ? { image_pull_event: pullMessage } : {}),
			}),
		);
	}

	/** A post-`Running` diagnostics read, capped so it cannot delay readiness. */
	private async bounded<T>(read: Promise<T>): Promise<T | undefined> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const gaveUp = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), POST_BOOT_READ_TIMEOUT_MS);
		});
		try {
			return await Promise.race([read, gaveUp]);
		} finally {
			clearTimeout(timer);
		}
	}

	drainTimings(): Timings {
		const t = { ...this.lastEnsureTimings, ...this.dataplaneTimings };
		this.dataplaneTimings = {};
		this.lastEnsureTimings = undefined;
		return t;
	}

	drainCounters(): Record<string, number> {
		const counters = { execs: this.execCount, ...this.counters };
		this.counters = { ...emptyCounters };
		this.execCount = 0;
		return counters;
	}

	async setNotebookIdentity(notebook: SandboxNotebook, signal: AbortSignal): Promise<void> {
		const uid = this.bootInfo?.uid;
		if (!uid) throw new Error(`Missing Pod UID for sandbox ${this.id}`);
		await this.client.setNotebookIdentity(this.name, this.id, uid, notebook, signal);
	}

	async ready(): Promise<void> {
		await this.ensure();
	}

	private checkPod(info: K8sPodPhaseInfo) {
		if (info.managedBy !== MANAGED_BY_VALUE || info.sandboxId !== this.id) {
			throw new NotFoundError(`Kubernetes Pod ${this.name} does not belong to sandbox ${this.id}`);
		}
		if (Boolean(info.controlSecret) !== (this.config.control === 'http'))
			throw new Error(
				'Kubernetes sandbox control mode changed. Drain active sandboxes before switching control modes.',
			);
	}

	private async agentReady(info: K8sPodPhaseInfo): Promise<boolean> {
		const { uid, controlSecret, podIP } = info;
		if (!uid || !controlSecret?.match(/^mh-control-[0-9a-f-]{36}$/))
			throw new Error('Invalid Kubernetes sandbox identity for HTTP control');
		if (!this.controlToken) {
			const token = deriveAgentToken(
				this.config.agentSecret!,
				JSON.stringify([this.namespace, this.id, uid]),
			);
			if (info.phase !== 'Running')
				await this.client.ensureControlSecret(this.name, uid, controlSecret, token);
			this.controlToken = token;
		}
		if (info.phase !== 'Running' || !podIP || !isIP(podIP)) return false;
		let result: unknown;
		try {
			result = await requestSandboxAgent({
				ip: podIP,
				port: CONTROL_PORT,
				transport: 'pod-tls',
				token: this.controlToken,
				path: '/health',
				timeoutMs: 1000,
				maxResponseBytes: 4096,
			});
		} catch (error) {
			if (
				error instanceof Error &&
				isRecord(error.cause) &&
				typeof error.cause.code === 'string' &&
				error.cause.code.startsWith('ERR_SSL_')
			)
				throw new Error('Kubernetes sandbox TLS authentication failed', { cause: error });
			if (error instanceof SyntaxError)
				throw new Error('Incompatible Kubernetes sandbox control agent: invalid health response', {
					cause: error,
				});
			if (error instanceof AgentHttpError && error.status >= 500) return false;
			if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'))
				return false;
			throw error;
		}
		if (
			!isRecord(result) ||
			result.protocolVersion !== AGENT_PROTOCOL_VERSION ||
			result.shellExec !== true ||
			typeof result.ok !== 'boolean'
		)
			throw new Error('Incompatible Kubernetes sandbox control agent');
		return result.ok;
	}

	private async waitForRunning(uid?: string): Promise<void> {
		const timeout = this.config.podReadyTimeout ?? Millis.minutes(2);
		await pollUntilReady(
			async () => {
				this.counters.status_polls++;
				const info = await this.client.getPhase(this.name);
				const expectedUid = uid ?? this.bootInfo?.uid;
				if (!info) {
					if (expectedUid)
						throw new NotFoundError(`Kubernetes sandbox ${this.id} is no longer running`);
					return false;
				}
				this.checkPod(info);
				if (expectedUid && info.uid !== expectedUid)
					throw new NotFoundError(`Kubernetes sandbox ${this.id} was replaced during startup`);
				this.bootInfo = info;
				const phase = info.phase;
				// A terminal phase is unrecoverable — throw to abort the wait at once.
				if (phase === 'Failed' || phase === 'Succeeded') {
					throw new Error(`pod ${this.name} entered terminal phase ${phase} before becoming ready`);
				}
				if (this.config.control === 'http') return this.agentReady(info);
				return phase === 'Running';
			},
			{
				timeoutMs: timeout,
				intervalMs: BOOT_POLL_INTERVAL_MS,
				timeoutMessage: async () => {
					const schedulingFailure = await this.client.getSchedulingFailure(this.name);
					const target =
						this.config.control === 'http' ? 'serve the HTTP control agent' : 'reach Running';
					return `timed out waiting for pod ${this.name} to ${target} after ${timeout}ms${
						schedulingFailure ? `: ${schedulingFailure}` : ''
					}`;
				},
			},
		);
	}

	private readonly environment = new ShellEnvironment(async (path, content) => {
		this.counters.env_writes++;
		const result = await this.execInPod(privateEnvironmentWriteCommand(path), {
			stdin: content,
			timeout: 10_000,
			maxOutputBytes: 64 * 1024,
		});
		if (result.exitCode !== 0) throw new Error('Could not prepare sandbox environment');
	});

	/**
	 * Run a shell command in the Pod, counting the round-trip.
	 *
	 * `login` splits two contracts: commands that run user/notebook code (exec,
	 * git, the kernel itself, the port probe) get a login shell so an image that
	 * exposes `uv`/`python3` via profile scripts keeps working; adapter-internal
	 * protocol commands whose stdout we parse (readFile's cat, the launch PID
	 * echo) get a plain `sh -c`, because profile output on stdout would corrupt
	 * the result — and they only use shell builtins/coreutils, so they need no
	 * profile PATH.
	 */
	private async execInPod(
		cmd: string,
		opts?: {
			login?: boolean;
			stdin?: string | Uint8Array;
			timeout?: number;
			maxOutputBytes?: number;
		},
	): Promise<K8sExecResult> {
		this.execCount++;
		const first = !this.firstDataplaneStarted;
		this.firstDataplaneStarted = true;
		const started = Date.now();
		try {
			if (this.config.control === 'http') {
				const limit = 96 * 1024 * 1024;
				const requested = opts?.maxOutputBytes ?? limit;
				validateOutputBudget(requested);
				const budget = Math.min(requested, limit);
				const timeout = Number.isFinite(opts?.timeout) ? (opts?.timeout ?? 0) : 0;
				const input = opts?.stdin;
				const result = await requestSandboxAgent({
					ip: this.bootInfo!.podIP!,
					port: CONTROL_PORT,
					transport: 'pod-tls',
					token: this.controlToken!,
					path: '/shell',
					timeoutMs: timeout ? timeout + AGENT_TRANSPORT_GRACE_MS : 0,
					maxResponseBytes: agentResponseBudget(budget),
					init: {
						method: 'POST',
						body: JSON.stringify({
							command: cmd,
							login: opts?.login ?? false,
							timeoutMs: timeout,
							maxOutputBytes: budget,
							stdinBase64: input === undefined ? undefined : Buffer.from(input).toString('base64'),
						}),
					},
				});
				if (
					!isRecord(result) ||
					typeof result.stdout !== 'string' ||
					typeof result.stderr !== 'string' ||
					typeof result.exitCode !== 'number'
				)
					throw new Error('Invalid sandbox agent command result');
				if (
					result.truncated ||
					Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > budget
				)
					throw new Error('Sandbox output exceeded byte limit');
				return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
			}
			this.counters.stream_execs++;
			return await this.client.exec(
				this.name,
				execCommand(cmd, opts?.login ?? false, opts?.timeout),
				opts?.stdin,
				{
					timeout: opts?.timeout,
					maxOutputBytes: opts?.maxOutputBytes,
				},
			);
		} finally {
			if (first) this.dataplaneTimings.first_dataplane = Date.now() - started;
		}
	}

	async execInput(cmd: string, input: Uint8Array, options?: ExecOptions): Promise<ExecResult> {
		await this.ensure();
		const result = await this.execInPod(cmd, {
			login: true,
			stdin: input,
			timeout: options?.timeout,
			maxOutputBytes: options?.maxOutputBytes,
		});
		return execResult(result.exitCode === 0, result.stdout, result.stderr);
	}

	async exec(cmd: string, options?: ExecOptions): Promise<ExecResult> {
		await this.ensure();
		const res = await this.execInPod(await this.environment.command(cmd), {
			login: true,
			timeout: options?.timeout,
			maxOutputBytes: options?.maxOutputBytes,
		});
		return execResult(res.exitCode === 0, res.stdout, res.stderr);
	}

	async execStream(cmd: string, options?: ExecStreamOptions): Promise<ReadableStream> {
		// The exec seam is request/response, not streaming; buffer then emit once.
		// Off the provision/teardown hot path (the provisioner uses exec/startProcess).
		const res = await this.exec(cmd, options);
		const encoder = new TextEncoder();
		return new ReadableStream({
			start(controller) {
				controller.enqueue(encoder.encode(res.stdout));
				controller.close();
			},
		});
	}

	readFileStream(path: string, size: number) {
		return readFileRanges(path, size, this.exec.bind(this));
	}
	writeFileStream(path: string, chunks: AsyncIterable<Uint8Array>, size: number) {
		return writeFileRanges(path, chunks, size, this.execInput.bind(this));
	}
	async readFileBounded(path: string, options: BoundedReadOptions): Promise<ReadFileResult> {
		return readBoundedFile(path, options, (command, limits) => this.exec(command, limits));
	}

	async readFile(path: string): Promise<ReadFileResult> {
		try {
			await this.ensure();
			const res = await this.execInPod(`cat -- ${shellQuote(path)}`);
			if (res.exitCode !== 0) return readFileFailure('READ_FAILED');
			return { success: true, content: res.stdout, encoding: 'utf-8' };
		} catch {
			return readFileFailure('BACKEND_ERROR');
		}
	}

	async writeFiles(files: readonly SandboxFileWrite[]): Promise<void> {
		if (files.length === 0) return;
		await this.ensure();
		// Drain active uploads before callers can retry or destroy the sandbox.
		await forEachConcurrentUntilFailure({
			items: batchFileWrites(files),
			concurrency: WRITE_BATCH_CONCURRENCY,
			run: async (batch) => {
				this.counters.file_write_waves++;
				const single = batch.length === 1;
				const file = batch[0];
				const dir = file.path.slice(0, file.path.lastIndexOf('/')) || '/';
				const command = single
					? `mkdir -p ${shellQuote(dir)} && cat > ${shellQuote(file.path)}`
					: WRITE_BATCH_COMMAND;
				const res = await this.execInPod(command, {
					stdin: single ? file.content : encodeFileWriteBatch(batch),
					login: !single,
				});
				if (res.exitCode !== 0) {
					throw new Error(
						`${single ? `writeFile ${file.path}` : 'writeFiles batch'} failed: ${res.stderr}`,
					);
				}
			},
		});
	}

	async listFiles(path: string, options?: ListFilesOptions): Promise<ListFilesResult> {
		// Best-effort via `find` (no native files API). Used by `captureWorkspace`
		// on teardown to enumerate the working dir under PERSIST_WORKSPACE=workspace.
		try {
			const res = await this.exec(buildFindFilesCommand(path, options));
			if (!res.success) {
				return listFilesFailure(classifyListFilesFailure(res));
			}
			return { success: true, files: parseFindFilesOutput(res.stdout, path, options) };
		} catch {
			return listFilesFailure('BACKEND_ERROR');
		}
	}

	async gitCheckout(repo: string, options?: GitCheckoutOptions): Promise<void> {
		// shellQuote'd args (via buildGitCloneCommand) close the injection hole the
		// previous raw interpolation left open.
		const res = await this.exec(buildGitCloneCommand(repo, options));
		if (!res.success) throw new Error(`git checkout failed: ${res.stderr}`);
	}

	async setEnvVars(vars: Record<string, string>, options?: SetEnvVarsOptions): Promise<void> {
		this.environment.setEnvVars(vars, options);
	}

	async mountBucket(_options: MountBucketOptions): Promise<void> {
		// No FUSE mount — throwing makes SandboxProvisioner fall back to copying
		// notebook files in/out via exec (the intended path, like Modal/CoreWeave).
		throw new Error(
			'mountBucket is not supported on the kubernetes backend; using file copy fallback',
		);
	}

	async unmountBucket(_mountPath: string): Promise<void> {
		// no-op: nothing was mounted.
	}

	async startProcess(cmd: string, options?: StartProcessOptions): Promise<SandboxProcess> {
		await this.ensure();
		// Separate launches from different hub replicas must not share completion markers.
		const logFile = `/tmp/mh-proc-${crypto.randomUUID()}.log`;
		const cwd = options?.cwd ? `cd ${shellQuote(options.cwd)} || exit 1; ` : '';
		const processCommand = await this.environment.command(cmd, removeUndefined(options?.env ?? {}));
		// Only the command uses a login shell: profile output stays in local logs,
		// while the supervisor reports its PID over the non-login exec transport.
		const launch = `${cwd}${detachedLaunch(processCommand, logFile)}`;
		const started = await this.execInPod(launch);
		const pid = started.stdout.trim();
		if (started.exitCode !== 0 || !/^[1-9][0-9]*$/.test(pid)) {
			throw new Error(`Failed to start process on pod ${this.name}: no valid process ID returned`);
		}

		const execIn = (c: string) => this.execInPod(c);
		const execLogin = (c: string) => this.execInPod(c, { login: true });
		const readLog = async () => (await execIn(processLogCommand(logFile))).stdout;
		const name = this.name;
		return {
			id: options?.processId ?? `k8s-proc-${pid}`,
			command: cmd,
			async kill(signal?: string): Promise<void> {
				const sig = signal ? `-${signal}` : '-TERM';
				try {
					await execIn(`kill ${sig} ${pid} 2>/dev/null || true`);
				} catch {
					// already gone — best effort.
				}
			},
			async waitForPort(port: number, opts?: WaitForPortOptions): Promise<void> {
				const timeout = opts?.timeout ?? 30_000;
				// Loop IN-POD rather than probing from here: every exec is a fresh
				// websocket through the API server plus a python3 spawn, so an external
				// poll quantizes the wait to that round-trip + interval grid. Chunked
				// (mirroring the CoreWeave adapter) so each boundary is where a dead
				// kernel gets noticed; the first chunk is short so a launch that fails
				// outright reports fast. `attempts` bounds the loop if the in-pod
				// waiter itself returns instantly (e.g. python3 missing).
				const deadline = Date.now() + timeout;
				const attempts = 1 + Math.ceil(timeout / PORT_WAIT_CHUNK_MS);
				let chunkMs = PORT_WAIT_FIRST_CHUNK_MS;
				for (let i = 0; i < attempts; i++) {
					const remainingMs = deadline - Date.now();
					if (remainingMs <= 0) break;
					// Fractional seconds: the in-pod waiter runs a monotonic ms-precision
					// deadline, so the chunks sum to the full timeout — no whole-second
					// rounding in either direction.
					const seconds = Number((Math.min(chunkMs, remainingMs) / 1000).toFixed(2));
					chunkMs = PORT_WAIT_CHUNK_MS;
					if ((await execLogin(portWaitCommand(port, seconds))).exitCode === 0) return;
					// The chunk elapsed with the port closed. A dead kernel never opens
					// it, so check liveness before spending another chunk — and word the
					// error so the provisioner classifies it as a crash, not a timeout.
					if ((await execIn(`kill -0 ${pid} 2>/dev/null`)).exitCode !== 0) {
						throw new Error(
							`process exited before port ${port} opened.\n${await readLog()}`.trim(),
						);
					}
				}
				throw new Error(
					`timed out waiting for port ${port} on pod ${name} after ${timeout}ms.\n${await readLog()}`,
				);
			},
			async getLogs(): Promise<{ stdout: string; stderr: string }> {
				return { stdout: await readLog(), stderr: '' };
			},
		};
	}

	async launchProcess(cmd: string, options: LaunchProcessOptions): Promise<SandboxLaunchResult> {
		return launchWithProcess({
			setup: options.setup,
			command: cmd,
			port: options.port,
			startupTimeout: options.startupTimeout,
			waitForPort: options.waitForPort,
			start: (command) =>
				this.startProcess(command, {
					cwd: options.cwd,
					env: options.env,
					processId: options.processId,
				}),
		});
	}

	async exposePort(port: number, options: ExposePortOptions): Promise<ExposePortResult> {
		// Prefer the deploy-time hostname for subdomain routing. Proxy mode's default
		// template does not use it and resolves the Service inside the cluster.
		if (this.config.control === 'http' && port === CONTROL_PORT)
			throw new Error('Cannot expose Kubernetes control port');
		await this.ensure();
		return { url: this.urlFrom(this.hostname || options.hostname, options.token ?? '', port) };
	}

	async destroy(): Promise<void> {
		// A removed hostname can leave an Ingress from earlier subdomain config.
		// Proxy mode remains free of Ingress API access.
		await this.client.delete(this.name, { ingress: this.subdomainExposure, sandboxId: this.id });
		this.resolved = false;
	}
}

export class KubernetesCompute implements SandboxProvider {
	readonly validateSchedulingMetadata: SandboxProvider['validateSchedulingMetadata'];
	readonly capabilities: { multiPort: boolean };
	private client?: K8sClient;

	constructor(
		private readonly config: KubernetesConfig,
		client?: K8sClient,
	) {
		this.validateSchedulingMetadata = config.validateSchedulingMetadata;
		if (config.control === 'http') {
			validateAgentSecret(config.agentSecret, 'MARIMOHUB_COMPUTE_KUBERNETES_AGENT_SECRET');
			if ([config.kernelPort, ...(config.surfacePorts ?? [])].includes(CONTROL_PORT))
				throw new Error(`Port ${CONTROL_PORT} is reserved for Kubernetes HTTP control`);
		}
		if (config.podTemplate !== undefined) {
			this.config = { ...config, podTemplate: validatePodTemplate(config.podTemplate) };
		}
		const surfaced = (config.surfacePorts?.length ?? 0) > 0;
		if ((config.exposureMode ?? 'subdomain') === 'subdomain' && config.hostname) {
			const tlsMode = resolveIngressTlsMode(config.ingressTlsMode, config.tlsSecretName);
			validateIngressHostnameTemplate(hostnameTemplate(config), tlsMode);
		}
		if (surfaced) assertDistinctPortRouting(config);
		this.capabilities = { multiPort: surfaced };
		this.client = client;
	}

	private getClient(): K8sClient {
		if (!this.client) {
			this.client = createK8sClient(this.config);
		}
		return this.client;
	}

	create(id: SandboxId, options?: CreateSandboxOptions): SandboxInstance {
		return this.instance(id, options);
	}

	connectExisting(id: SandboxId, options?: CreateSandboxOptions): SandboxInstance {
		return this.instance(id, options, true);
	}

	private instance(
		id: SandboxId,
		options?: CreateSandboxOptions,
		existingOnly = false,
	): SandboxInstance {
		// Pod creation is lazy. Snapshot the approved values before returning to the caller.
		const schedulingMetadata =
			options?.schedulingMetadata && structuredClone(options.schedulingMetadata);
		validateSchedulingMetadata(this, schedulingMetadata);
		const profileResources = kubernetesProfileResources(options?.resources);
		const config =
			options?.image || profileResources
				? {
						...this.config,
						...(options?.image ? { image: options.image } : {}),
						...(profileResources
							? {
									resources: {
										...this.config.resources,
										...profileResources,
										profileLimits: {
											...this.config.resources?.profileLimits,
											...profileResources.profileLimits,
										},
									},
								}
							: {}),
					}
				: this.config;
		return new KubernetesSandboxInstance(
			id,
			config,
			this.getClient(),
			existingOnly,
			options?.notebook,
			options?.computeProfile,
			schedulingMetadata,
		);
	}

	async proxy(_request: Request): Promise<Response | null> {
		// Request-time forwarding belongs to the exposure layer, not the compute provider.
		return null;
	}

	async listActive(): Promise<ActiveSandbox[]> {
		// Pods this deployment owns, scoped by the managed-by label. The returned id
		// is the verbatim SandboxId read from the annotation, so the reconciler can
		// match a Pod back to its session record.
		const infos = await this.getClient().list();
		return infos
			.filter((i) => i.phase !== 'Failed' && i.phase !== 'Succeeded')
			.map((i) => ({ id: i.sandboxId, createdAt: i.createdAt }));
	}
}
