/**
 * Production `K8sClient` — the integration seam to a real cluster via
 * `@kubernetes/client-node`. This is the INTEGRATION SURFACE the adapter header
 * warns about: the manifests below (keep-alive Pod, ClusterIP Service, per-session
 * Ingress) and the `exec`-subresource plumbing must be validated against a live
 * cluster + ingress controller. It is intentionally kept out of `index.ts` so the
 * adapter's orchestration logic stays unit-testable with an injected fake.
 *
 * `@kubernetes/client-node` is a heavyweight, optional, BRING-YOUR-OWN dependency
 * (like the `e2b` SDK): the type-only imports below are erased at build, and the
 * runtime module is loaded via a `import()` of a variable specifier so it is NEVER
 * bundled into the lean server image. To use this backend, install the client and
 * bake it into your image (`pnpm add @kubernetes/client-node`).
 */
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import type * as K8s from '@kubernetes/client-node';
import type {
	V1Container,
	V1Ingress,
	V1IngressTLS,
	V1ObjectMeta,
	V1Pod,
	V1Service,
	V1Status,
} from '@kubernetes/client-node';
import { isRecord } from '@marimo-hub/core/validation';
import { NotFoundError } from '@marimo-hub/core/errors';
import { SandboxId } from '@marimo-hub/core/ids';
import {
	CONTROL_AGENT,
	CONTROL_PORT,
	defaultImagePullPolicy,
	KERNEL_CONTAINER_NAME,
	MANAGED_BY_LABEL,
	MANAGED_BY_VALUE,
	portName,
	resolveIngressTlsMode,
	validateIngressAnnotations,
} from './shared';
import {
	withNotebookMetadata,
	managedMetadata,
	podMetadata,
	podSandboxId,
	sandboxSelector,
} from './podMetadata';
import { loadKubeConfig } from './kubeConfig';
import { validatePodTemplate } from './podTemplate';
import type {
	EnsureSandboxOptions,
	K8sClient,
	K8sExecOptions,
	K8sExecResult,
	K8sPodPhaseInfo,
	K8sSandboxInfo,
	KubernetesConfig,
} from './shared';

interface ExecSocket {
	on?(event: 'close' | 'error', listener: (event?: unknown) => void): void;
	addEventListener?(event: 'close' | 'error', listener: (event?: unknown) => void): void;
	close(): void;
}

function addExecSocketListener(
	socket: ExecSocket,
	event: 'close' | 'error',
	listener: (value?: unknown) => void,
): void {
	if (socket.on) {
		socket.on(event, listener);
		return;
	}
	if (socket.addEventListener) {
		socket.addEventListener(event, listener);
		return;
	}
	throw new Error('exec WebSocket does not support event listeners');
}

function execSocketError(value: unknown): Error {
	if (value instanceof Error) return value;
	if (isRecord(value)) {
		if (value.error instanceof Error) return value.error;
		if (typeof value.message === 'string' && value.message) return new Error(value.message);
		if (typeof value.error === 'string' && value.error) return new Error(value.error);
		return new Error('exec WebSocket error');
	}
	return new Error(String(value));
}

/** True when an error is a k8s API error with the given HTTP status code. */
function hasCode(err: unknown, code: number): boolean {
	return isRecord(err) && err.code === code;
}

function buildResources(r: EnsureSandboxOptions['resources']): V1Container['resources'] {
	if (!r) return undefined;
	const requests: Record<string, string> = {};
	const limits: Record<string, string> = {};
	if (r.cpu) requests.cpu = r.cpu;
	if (r.memory) requests.memory = r.memory;
	if (r.profileLimits?.cpu && r.cpu) limits.cpu = r.cpu;
	if (r.profileLimits?.memory && r.memory) limits.memory = r.memory;
	// GPUs are integer, non-overcommittable resources: they go in limits only.
	if (r.gpu) limits['nvidia.com/gpu'] = r.gpu;
	const out: V1Container['resources'] = {};
	if (Object.keys(requests).length > 0) out.requests = requests;
	if (Object.keys(limits).length > 0) out.limits = limits;
	return Object.keys(out).length > 0 ? out : undefined;
}

function ownsPod(pod: V1Pod, id: SandboxId): boolean {
	return (
		pod.metadata?.labels?.[MANAGED_BY_LABEL] === MANAGED_BY_VALUE &&
		podSandboxId(pod.metadata) === id
	);
}

export function podManifest(o: EnsureSandboxOptions): V1Pod {
	const template = o.podTemplate === undefined ? undefined : validatePodTemplate(o.podTemplate);
	const spec = template?.spec;
	const kernel = spec?.containers?.find((c) => c.name === KERNEL_CONTAINER_NAME);
	const env = o.httpControl
		? [
				...(kernel?.env ?? []).filter(
					({ name }) =>
						!['MARIMOHUB_AGENT_TOKEN', 'MARIMOHUB_AGENT_PORT', 'MARIMOHUB_AGENT_BIND_IP'].includes(
							name,
						),
				),
				{
					name: 'MARIMOHUB_AGENT_TOKEN',
					valueFrom: { secretKeyRef: { name: `mh-control-${randomUUID()}`, key: 'token' } },
				},
				{ name: 'MARIMOHUB_AGENT_PORT', value: String(CONTROL_PORT) },
				{ name: 'MARIMOHUB_AGENT_BIND_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
			]
		: kernel?.env;
	return {
		...(template?.apiVersion ? { apiVersion: template.apiVersion } : {}),
		...(template?.kind ? { kind: template.kind } : {}),
		metadata: podMetadata(o, template?.metadata),
		spec: {
			...spec,
			restartPolicy: 'Never',
			securityContext:
				o.runAsUser === undefined
					? spec?.securityContext
					: {
							...spec?.securityContext,
							runAsUser: o.runAsUser,
							runAsNonRoot: o.runAsUser !== 0,
							fsGroup: o.runAsUser,
						},
			// The keep-alive `sleep` ignores SIGTERM, so the k8s default 30s grace
			// would leave every deleted Pod Terminating (still holding its resources,
			// still phase Running) for 30s. Nothing in the Pod needs a graceful stop —
			// session state is captured before destroy — so keep the window short.
			terminationGracePeriodSeconds: spec?.terminationGracePeriodSeconds ?? 5,
			serviceAccountName: o.serviceAccountName ?? spec?.serviceAccountName,
			imagePullSecrets: o.imagePullSecret ? [{ name: o.imagePullSecret }] : spec?.imagePullSecrets,
			containers: [
				{
					...kernel,
					name: KERNEL_CONTAINER_NAME,
					image: o.image,
					imagePullPolicy:
						o.imagePullPolicy ?? kernel?.imagePullPolicy ?? defaultImagePullPolicy(o.image),
					command: o.httpControl ? [CONTROL_AGENT, '--init'] : ['sh', '-c', 'sleep infinity'],
					env,
					ports: o.ports.map((p, i) => ({ containerPort: p.port, name: portName(i, p.port) })),
					resources: buildResources(o.resources),
				},
			],
		},
	};
}

function serviceManifest(o: EnsureSandboxOptions): V1Service {
	return {
		metadata: managedMetadata(o),
		spec: {
			selector: sandboxSelector(o.name),
			// A Service with more than one port requires a unique name on each.
			ports: o.ports.map((p, i) => ({
				name: portName(i, p.port),
				port: p.port,
				targetPort: p.port,
				protocol: 'TCP',
			})),
		},
	};
}

function ingressTls(o: EnsureSandboxOptions): V1IngressTLS[] | undefined {
	const mode = resolveIngressTlsMode(o.ingressTlsMode, o.tlsSecretName);
	if (mode === 'disabled') return undefined;
	if (mode === 'controller-default') return [{}];
	if (!o.tlsSecretName) throw new Error('Ingress TLS mode "secret" requires a TLS secret name');
	const hosts = [...new Set(o.ports.filter((p) => p.host).map((p) => p.host))];
	return [{ hosts, secretName: o.tlsSecretName }];
}

function ingressManifest(o: EnsureSandboxOptions): V1Ingress {
	return {
		metadata: {
			...managedMetadata(o),
			annotations: validateIngressAnnotations(o.ingressAnnotations),
		},
		spec: {
			ingressClassName: o.ingressClassName,
			tls: ingressTls(o),
			rules: o.ports
				.filter((p) => p.host)
				.map((p) => ({
					host: p.host,
					http: {
						paths: [
							{
								path: '/',
								pathType: 'Prefix',
								backend: { service: { name: o.name, port: { number: p.port } } },
							},
						],
					},
				})),
		},
	};
}

/** Map a terminal `V1Status` from an exec to a process exit code. */
function exitCodeFromStatus(status: V1Status | undefined): number {
	if (!status) return 0;
	if (status.status === 'Success') return 0;
	const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode');
	const code = cause?.message ? Number(cause.message) : Number.NaN;
	return Number.isNaN(code) ? 1 : code;
}

function collector(accept: (bytes: number) => boolean): { stream: Writable; text: () => string } {
	const chunks: Buffer[] = [];
	const stream = new Writable({
		write(chunk: Buffer, _enc, cb) {
			if (accept(chunk.length)) chunks.push(Buffer.from(chunk));
			cb();
		},
	});
	return { stream, text: () => Buffer.concat(chunks).toString('utf-8') };
}

const sdkExports = [
	'KubeConfig',
	'CoreV1Api',
	'NetworkingV1Api',
	'Exec',
	'Observable',
	'setHeaderOptions',
] as const;
type KubernetesSdk = Pick<typeof K8s, (typeof sdkExports)[number]>;

function isKubernetesSdk(value: unknown): value is KubernetesSdk {
	return isRecord(value) && sdkExports.every((key) => typeof value[key] === 'function');
}

/**
 * Load `@kubernetes/client-node` at runtime (never bundled) and build the API
 * handles. The variable specifier + the optional-dependency contract keep it out
 * of the server image; throw an actionable error when it isn't installed.
 */
async function loadApis() {
	const moduleName = ['@kubernetes', 'client-node'].join('/');
	let k8s: unknown;
	try {
		k8s = await import(/* @vite-ignore */ moduleName);
	} catch {
		throw new Error(
			"MARIMOHUB_COMPUTE_BACKEND=kubernetes requires the '@kubernetes/client-node' package. " +
				'Run `pnpm add @kubernetes/client-node` and bake it into the server image to use this backend.',
		);
	}
	if (!isKubernetesSdk(k8s)) throw new Error('Incompatible @kubernetes/client-node SDK exports');
	const kc = new k8s.KubeConfig();
	loadKubeConfig(kc);
	return {
		k8s,
		core: kc.makeApiClient(k8s.CoreV1Api),
		net: kc.makeApiClient(k8s.NetworkingV1Api),
		exec: new k8s.Exec(kc),
	};
}

export function createK8sClient(config: KubernetesConfig): K8sClient {
	const namespace = config.namespace ?? 'default';

	// Load the SDK + API handles once, lazily, on first use.
	let apisPromise: ReturnType<typeof loadApis> | undefined;
	const apis = () =>
		(apisPromise ??= loadApis().catch((error: unknown) => {
			apisPromise = undefined;
			throw error;
		}));

	/** True when the resource was created now, false when it already existed. */
	async function createTolerant(create: () => Promise<unknown>): Promise<boolean> {
		try {
			await create();
			return true;
		} catch (err) {
			if (hasCode(err, 409)) return false; // already exists — idempotent
			throw err;
		}
	}

	async function deleteTolerant(del: () => Promise<unknown>): Promise<void> {
		try {
			await del();
		} catch (err) {
			if (hasCode(err, 404)) return; // already gone — idempotent
			throw err;
		}
	}

	async function readOptional<T>(read: () => Promise<T>): Promise<T | undefined> {
		try {
			return await read();
		} catch (err) {
			if (hasCode(err, 404)) return;
			throw err;
		}
	}

	function routePreconditions(resource: V1Service | V1Ingress | undefined, kind: string) {
		if (!resource) return;
		const metadata = resource.metadata;
		if (metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY_VALUE) {
			throw new Error(`Refusing to delete unmanaged ${kind}`);
		}
		const { uid, resourceVersion } = metadata;
		if (!uid || !resourceVersion) throw new Error(`${kind} has no UID or resourceVersion`);
		return { uid, resourceVersion };
	}

	function mergeRouteMetadata(
		desired: V1ObjectMeta,
		existing: V1ObjectMeta | undefined,
		desiredLabels: V1ObjectMeta['labels'],
		resource: string,
	): void {
		if (existing?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY_VALUE) {
			throw new Error(`Refusing to replace unmanaged ${resource}`);
		}
		if (!existing.resourceVersion) throw new Error(`${resource} has no resourceVersion`);
		desired.resourceVersion = existing.resourceVersion;
		desired.labels = { ...existing.labels, ...desiredLabels };
		desired.finalizers = existing.finalizers;
		desired.ownerReferences = existing.ownerReferences;
	}

	async function reconcileIngress(net: K8s.NetworkingV1Api, desired: V1Ingress): Promise<void> {
		if (await createTolerant(() => net.createNamespacedIngress({ namespace, body: desired })))
			return;

		const metadata = desired.metadata;
		const name = metadata?.name;
		if (!metadata || !name) throw new Error('Cannot reconcile an Ingress without a name');
		const desiredLabels = metadata.labels;
		for (let attempt = 0; attempt < 3; attempt++) {
			const existing = await net.readNamespacedIngress({ name, namespace });
			mergeRouteMetadata(metadata, existing.metadata, desiredLabels, `Ingress "${name}"`);
			try {
				await net.replaceNamespacedIngress({ name, namespace, body: desired });
				return;
			} catch (err) {
				if (!hasCode(err, 409) || attempt === 2) throw err;
			}
		}
	}

	async function reconcileService(core: K8s.CoreV1Api, desired: V1Service): Promise<void> {
		if (await createTolerant(() => core.createNamespacedService({ namespace, body: desired })))
			return;

		const metadata = desired.metadata;
		const name = metadata?.name;
		if (!metadata || !name) throw new Error('Cannot reconcile a Service without a name');
		const desiredLabels = metadata.labels;
		for (let attempt = 0; attempt < 3; attempt++) {
			const existing = await core.readNamespacedService({ name, namespace });
			mergeRouteMetadata(metadata, existing.metadata, desiredLabels, `Service "${name}"`);
			// clusterIP is immutable; retain IP-family settings to avoid implicit stack changes.
			if (desired.spec) {
				desired.spec.clusterIP = existing.spec?.clusterIP;
				desired.spec.clusterIPs = existing.spec?.clusterIPs;
				desired.spec.ipFamilies = existing.spec?.ipFamilies;
				desired.spec.ipFamilyPolicy = existing.spec?.ipFamilyPolicy;
			}
			try {
				await core.replaceNamespacedService({ name, namespace, body: desired });
				return;
			} catch (err) {
				if (!hasCode(err, 409) || attempt === 2) throw err;
			}
		}
	}

	async function reconcileRoutes(
		service: V1Service,
		ingress: V1Ingress | undefined,
	): Promise<void> {
		const { core, net } = await apis();
		await Promise.all([
			reconcileService(core, service),
			ingress ? reconcileIngress(net, ingress) : undefined,
		]);
	}

	return {
		async ensureControlSecret(name, uid, secretName, token) {
			const { core } = await apis();
			await createTolerant(() =>
				core.createNamespacedSecret({
					namespace,
					body: {
						metadata: {
							name: secretName,
							ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name, uid }],
						},
						immutable: true,
						stringData: { token },
					},
				}),
			);
		},
		async setNotebookIdentity(name, sandboxId, uid, notebook, signal) {
			const { core, k8s } = await apis();
			const options: K8s.ConfigurationOptions = {
				middlewareMergeStrategy: 'append',
				middleware: [
					{
						pre: (request) => {
							request.setSignal(signal);
							return new k8s.Observable(Promise.resolve(request));
						},
						post: (response) => new k8s.Observable(Promise.resolve(response)),
					},
				],
			};
			const pod = await core.readNamespacedPod({ name, namespace }, options);
			const { metadata } = pod;
			if (!ownsPod(pod, sandboxId) || metadata?.uid !== uid || !metadata.resourceVersion)
				throw new Error(`Pod ${name} changed before warm pool metadata update`);
			const { labels, annotations } = withNotebookMetadata(metadata, notebook);
			await core.patchNamespacedPod(
				{
					name,
					namespace,
					body: [
						{ op: 'test', path: '/metadata/uid', value: uid },
						{ op: 'test', path: '/metadata/resourceVersion', value: metadata.resourceVersion },
						{ op: 'add', path: '/metadata/labels', value: labels },
						{ op: 'add', path: '/metadata/annotations', value: annotations },
					],
				},
				k8s.setHeaderOptions('Content-Type', 'application/json-patch+json', options),
			);
		},

		async reconcileRoutes(o: EnsureSandboxOptions): Promise<void> {
			await reconcileRoutes(
				serviceManifest(o),
				o.ports.some((p) => p.host) ? ingressManifest(o) : undefined,
			);
		},
		async ensure(o: EnsureSandboxOptions): Promise<{ createdPod: boolean }> {
			const pod = podManifest(o);
			const service = serviceManifest(o);
			const ingress = o.ports.some((p) => p.host) ? ingressManifest(o) : undefined;
			const { core } = await apis();
			// Avoid Pod admission on reconnects; tolerate a concurrent create after the read.
			const ensurePod = async (): Promise<boolean> => {
				let existing = await readOptional(() =>
					core.readNamespacedPod({ name: o.name, namespace }),
				);
				if (!existing) {
					if (await createTolerant(() => core.createNamespacedPod({ namespace, body: pod })))
						return true;
					existing = await core.readNamespacedPod({ name: o.name, namespace });
				}
				if (!ownsPod(existing, o.sandboxId)) {
					throw new NotFoundError(
						`Kubernetes Pod ${o.name} does not belong to sandbox ${o.sandboxId}`,
					);
				}
				if (existing.metadata?.deletionTimestamp) {
					throw new NotFoundError(`Kubernetes sandbox ${o.sandboxId} is no longer running`);
				}
				return false;
			};
			// Routes can reconcile before the Pod exists, including newly reserved ports.
			if (o.ports.some(({ port }) => port === CONTROL_PORT)) {
				const createdPod = await ensurePod();
				const actual = await core.readNamespacedPod({ name: o.name, namespace });
				if (actual.spec?.containers.some((c) => c.command?.includes(CONTROL_AGENT)))
					throw new Error('Cannot route the Kubernetes control port');
				await reconcileRoutes(service, ingress);
				return { createdPod };
			}
			const [createdPod] = await Promise.all([ensurePod(), reconcileRoutes(service, ingress)]);
			return { createdPod };
		},

		async getPhase(name: string): Promise<K8sPodPhaseInfo | undefined> {
			const { core } = await apis();
			try {
				const pod = await core.readNamespacedPod({ name, namespace });
				const transition = (type: string) =>
					pod.status?.conditions?.find((c) => c.type === type && c.status === 'True')
						?.lastTransitionTime;
				return {
					podIP: pod.status?.podIP,
					controlSecret: pod.spec?.containers
						.find((c) => c.name === KERNEL_CONTAINER_NAME && c.command?.includes(CONTROL_AGENT))
						?.env?.find((e) => e.name === 'MARIMOHUB_AGENT_TOKEN')?.valueFrom?.secretKeyRef?.name,
					managedBy: pod.metadata?.labels?.[MANAGED_BY_LABEL],
					sandboxId: podSandboxId(pod.metadata),
					phase: pod.status?.phase,
					uid: pod.metadata?.uid,
					createdAt: pod.metadata?.creationTimestamp,
					scheduledAt: transition('PodScheduled'),
					readyAt: transition('Ready'),
				};
			} catch (err) {
				if (hasCode(err, 404)) return undefined;
				throw err;
			}
		},

		async getSchedulingFailure(name: string): Promise<string | undefined> {
			const { core } = await apis();
			try {
				const events = await core.listNamespacedEvent({
					namespace,
					fieldSelector: `involvedObject.kind=Pod,involvedObject.name=${name}`,
				});
				const failures = events.items
					.filter(
						(event) =>
							event.reason === 'FailedScheduling' ||
							event.message?.toLowerCase().includes('unschedulable'),
					)
					.filter((event) => Boolean(event.message))
					.sort((a, b) => {
						const aTime =
							a.series?.lastObservedTime ??
							a.lastTimestamp ??
							a.eventTime ??
							a.metadata?.creationTimestamp ??
							a.firstTimestamp;
						const bTime =
							b.series?.lastObservedTime ??
							b.lastTimestamp ??
							b.eventTime ??
							b.metadata?.creationTimestamp ??
							b.firstTimestamp;
						return (aTime?.getTime() ?? 0) - (bTime?.getTime() ?? 0);
					});
				return failures.at(-1)?.message;
			} catch {
				return undefined;
			}
		},

		async getImagePullMessage(name: string, uid?: string): Promise<string | undefined> {
			const { core } = await apis();
			try {
				const events = await core.listNamespacedEvent({
					namespace,
					fieldSelector: `involvedObject.kind=Pod,involvedObject.name=${name}`,
				});
				// Events are name-scoped, and names are deterministic per sandbox — match
				// the current Pod's UID so a recreated Pod never picks up an old event.
				return events.items.find(
					(e) => e.reason === 'Pulled' && (!uid || e.involvedObject?.uid === uid),
				)?.message;
			} catch {
				// Diagnostics only — never fail a boot because the event was unreadable.
				return undefined;
			}
		},

		async exec(
			name: string,
			command: string[],
			stdin?: string | Uint8Array,
			options?: K8sExecOptions,
		): Promise<K8sExecResult> {
			const { exec } = await apis();
			// objectMode: false — the default would emit a Uint8Array as a single
			// object chunk instead of streaming its bytes to the pod's stdin.
			const stdinStream =
				stdin !== undefined ? Readable.from([stdin], { objectMode: false }) : null;

			return new Promise<K8sExecResult>((resolve, reject) => {
				let status: V1Status | undefined;
				let settled = false;
				let socket: ExecSocket | undefined;
				const finish = (result: K8sExecResult) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(result);
				};
				const fail = (error: unknown) => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					reject(execSocketError(error));
				};
				let bytes = 0;
				const accept = (length: number) => {
					if (settled) return false;
					bytes += length;
					if (options?.maxOutputBytes !== undefined && bytes > options.maxOutputBytes) {
						fail(new Error('Sandbox output exceeded byte limit'));
						stdinStream?.destroy();
						socket?.close();
						return false;
					}
					return true;
				};
				const out = collector(accept);
				const errc = collector(accept);
				const timer =
					options?.timeout !== undefined && options.timeout > 0
						? setTimeout(() => {
								stdinStream?.destroy();
								fail(new Error(`command timed out after ${options.timeout}ms`));
								socket?.close();
							}, options.timeout)
						: undefined;
				timer?.unref();
				exec
					.exec(
						namespace,
						name,
						KERNEL_CONTAINER_NAME,
						command,
						out.stream,
						errc.stream,
						stdinStream,
						false,
						(s) => {
							status = s;
						},
					)
					.then((connectedSocket: ExecSocket) => {
						socket = connectedSocket;
						if (settled) {
							connectedSocket.close();
							return;
						}
						addExecSocketListener(connectedSocket, 'close', () =>
							finish({
								stdout: out.text(),
								stderr: errc.text(),
								exitCode: exitCodeFromStatus(status),
							}),
						);
						addExecSocketListener(connectedSocket, 'error', fail);
					})
					.catch(fail);
			});
		},

		async delete(name: string, options: { ingress: boolean; sandboxId: SandboxId }): Promise<void> {
			const { core, net } = await apis();
			const pod = await readOptional(() => core.readNamespacedPod({ name, namespace }));
			if (pod && !ownsPod(pod, options.sandboxId)) {
				throw new Error(`Refusing to delete Pod "${name}" owned by another sandbox`);
			}
			const uid = pod?.metadata?.uid;
			if (pod && !uid) throw new Error(`Pod "${name}" has no UID`);
			// Capture routes before deleting the Pod; reconnect may replace or update them afterward.
			const [service, ingress] = await Promise.all([
				readOptional(() => core.readNamespacedService({ name, namespace })),
				options.ingress
					? readOptional(() => net.readNamespacedIngress({ name, namespace }))
					: undefined,
			]);
			const servicePreconditions = routePreconditions(service, `Service "${name}"`);
			const ingressPreconditions = routePreconditions(ingress, `Ingress "${name}"`);
			const confirmed = await readOptional(() => core.readNamespacedPod({ name, namespace }));
			if (
				confirmed?.metadata?.uid !== uid ||
				(confirmed && !ownsPod(confirmed, options.sandboxId))
			) {
				throw new Error(`Pod "${name}" changed during cleanup`);
			}
			if (confirmed) {
				const preconditions = { uid, resourceVersion: confirmed.metadata?.resourceVersion };
				await deleteTolerant(() =>
					core.deleteNamespacedPod({ name, namespace, body: { preconditions } }),
				);
			}
			await Promise.all([
				ingressPreconditions
					? deleteTolerant(() =>
							net.deleteNamespacedIngress({
								name,
								namespace,
								body: { preconditions: ingressPreconditions },
							}),
						)
					: undefined,
				servicePreconditions
					? deleteTolerant(() =>
							core.deleteNamespacedService({
								name,
								namespace,
								body: { preconditions: servicePreconditions },
							}),
						)
					: undefined,
			]);
		},

		async list(): Promise<K8sSandboxInfo[]> {
			const { core } = await apis();
			const pods = await core.listNamespacedPod({
				namespace,
				labelSelector: `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`,
			});
			const infos: K8sSandboxInfo[] = [];
			for (const pod of pods.items) {
				const sandboxId = podSandboxId(pod.metadata);
				if (!SandboxId.is(sandboxId)) continue;
				infos.push({
					sandboxId,
					phase: pod.status?.phase,
					createdAt: pod.metadata?.creationTimestamp
						? new Date(pod.metadata.creationTimestamp).toISOString()
						: undefined,
				});
			}
			return infos;
		},
	};
}
