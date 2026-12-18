import { EventEmitter } from 'node:events';
import type * as K8s from '@kubernetes/client-node';
import type { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotebookId, ProjectId, SandboxId } from '@marimo-hub/core/ids';

const k8sMock = vi.hoisted(() => {
	class CoreV1Api {}
	class NetworkingV1Api {}

	const core = {
		createNamespacedPod: vi.fn(),
		createNamespacedSecret: vi.fn(),
		patchNamespacedPod: vi.fn(),
		createNamespacedService: vi.fn(),
		readNamespacedService: vi.fn(),
		replaceNamespacedService: vi.fn(),
		readNamespacedPod: vi.fn(),
		listNamespacedEvent: vi.fn(),
		deleteNamespacedService: vi.fn(),
		deleteNamespacedPod: vi.fn(),
		listNamespacedPod: vi.fn(),
	};
	const net = {
		createNamespacedIngress: vi.fn(),
		readNamespacedIngress: vi.fn(),
		replaceNamespacedIngress: vi.fn(),
		deleteNamespacedIngress: vi.fn(),
	};
	const exec = vi.fn();
	const kubeConfigs: unknown[] = [];

	class KubeConfig {
		loadFromClusterAndUser = vi.fn();
		loadFromDefault = vi.fn();
		makeApiClient = vi.fn((api: unknown) => {
			if (api === CoreV1Api) return core;
			if (api === NetworkingV1Api) return net;
			throw new Error('unexpected api client');
		});

		constructor() {
			kubeConfigs.push(this);
		}
	}

	class Exec {
		exec = exec;
	}

	return { CoreV1Api, NetworkingV1Api, KubeConfig, Exec, core, net, exec, kubeConfigs };
});

vi.mock('@kubernetes/client-node', async (importOriginal) => ({
	...(await importOriginal<typeof K8s>()),
	CoreV1Api: k8sMock.CoreV1Api,
	NetworkingV1Api: k8sMock.NetworkingV1Api,
	KubeConfig: k8sMock.KubeConfig,
	Exec: k8sMock.Exec,
}));

import { createK8sClient, podManifest } from './client';
import { remainingAnnotationBytes } from '@marimo-hub/compute-commons';
import { parsePodTemplate } from './podTemplate';
import { projectedToken } from './podTemplate.testUtils';
import {
	defaultImagePullPolicy,
	MANAGED_BY_LABEL,
	MANAGED_BY_VALUE,
	SANDBOX_ID_ANNOTATION,
} from './shared';

const SANDBOX_ID = 'sb-aaaaaaaaaaaaaaaa' as SandboxId;
const OWNED_POD = {
	metadata: {
		uid: 'pod-uid',
		resourceVersion: '2',
		labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
		annotations: { [SANDBOX_ID_ANNOTATION]: SANDBOX_ID },
	},
	status: { phase: 'Running' },
};
const OWNED_SERVICE = {
	metadata: {
		uid: 'service-uid',
		resourceVersion: '1',
		labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
	},
};
const OWNED_INGRESS = {
	metadata: { ...OWNED_SERVICE.metadata, uid: 'ingress-uid' },
};

function podAbsent(times = 1): void {
	for (let i = 0; i < times; i++) {
		k8sMock.core.readNamespacedPod.mockRejectedValueOnce({ code: 404 });
	}
}

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
	vi.stubEnv('KUBERNETES_SERVICE_HOST', '10.0.0.1');
	vi.stubEnv('KUBERNETES_SERVICE_PORT', '443');
	for (const fn of [
		k8sMock.core.createNamespacedPod,
		k8sMock.core.createNamespacedSecret,
		k8sMock.core.patchNamespacedPod,
		k8sMock.core.createNamespacedService,
		k8sMock.core.readNamespacedService,
		k8sMock.core.replaceNamespacedService,
		k8sMock.core.readNamespacedPod,
		k8sMock.core.listNamespacedEvent,
		k8sMock.core.deleteNamespacedService,
		k8sMock.core.deleteNamespacedPod,
		k8sMock.core.listNamespacedPod,
		k8sMock.net.createNamespacedIngress,
		k8sMock.net.readNamespacedIngress,
		k8sMock.net.replaceNamespacedIngress,
		k8sMock.net.deleteNamespacedIngress,
		k8sMock.exec,
	]) {
		fn.mockReset().mockResolvedValue({});
	}
	k8sMock.kubeConfigs.length = 0;
	k8sMock.core.createNamespacedPod.mockImplementation(async ({ body }: { body: K8s.V1Pod }) => ({
		...body,
		metadata: { ...body.metadata, uid: 'new-uid' },
	}));
	k8sMock.core.readNamespacedPod.mockResolvedValue(OWNED_POD);
	k8sMock.core.readNamespacedService.mockResolvedValue(OWNED_SERVICE);
	k8sMock.net.readNamespacedIngress.mockResolvedValue(OWNED_INGRESS);
});

describe('createK8sClient', () => {
	const sandbox = {
		name: 'mh-sb',
		namespace: 'kernels',
		sandboxId: SANDBOX_ID,
		image: 'kernel',
		ports: [{ port: 2718, host: '' }],
	};

	it('recovers after Kubernetes configuration becomes available', async () => {
		const client = createK8sClient({ namespace: sandbox.namespace });
		vi.stubEnv('KUBERNETES_SERVICE_PORT', '');
		await expect(client.getPhase(sandbox.name)).rejects.toThrow(/configuration is incomplete/);
		vi.stubEnv('KUBERNETES_SERVICE_PORT', '443');
		await expect(client.getPhase(sandbox.name)).resolves.toMatchObject({ phase: 'Running' });
	});

	it('accepts a concurrent token Secret create but propagates authorization failures', async () => {
		const api = k8sMock.core.createNamespacedSecret;
		const client = createK8sClient({ namespace: sandbox.namespace });
		api.mockRejectedValueOnce({ code: 409 }).mockRejectedValueOnce({ code: 403 });
		const ensure = () =>
			client.ensureControlSecret(sandbox.name, 'uid', 'secret-name', 'test-token');
		await ensure();
		await expect(ensure()).rejects.toMatchObject({ code: 403 });
		expect(api).toHaveBeenCalledTimes(2);
		expect(api).toHaveBeenCalledWith({
			namespace: sandbox.namespace,
			body: {
				immutable: true,
				metadata: {
					name: 'secret-name',
					ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: sandbox.name, uid: 'uid' }],
				},
				stringData: { token: 'test-token' },
			},
		});
	});

	it('rejects routing the private port to an existing HTTP pod during an exec-mode rollout', async () => {
		const pod = podManifest({ ...sandbox, httpControl: true });
		k8sMock.core.readNamespacedPod.mockResolvedValue({ ...pod, metadata: OWNED_POD.metadata });
		const client = createK8sClient({ namespace: sandbox.namespace });
		await expect(
			client.ensure({ ...sandbox, ports: [{ port: 2717, host: 'kernel.example.com' }] }),
		).rejects.toThrow(/control port/);
		expect(k8sMock.core.createNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.createNamespacedIngress).not.toHaveBeenCalled();
	});

	const notebook = {
		projectId: 'proj-aaaaaaaaaaaaaaaa' as ProjectId,
		notebookId: 'nb-aaaaaaaaaaaaaaaa' as NotebookId,
		title: '📚 Sales',
	};
	function setNotebookIdentity(uid = OWNED_POD.metadata.uid) {
		return createK8sClient({ namespace: sandbox.namespace }).setNotebookIdentity(
			sandbox.name,
			sandbox.sandboxId,
			uid,
			notebook,
			new AbortController().signal,
		);
	}

	it('patches the observed Pod version with the same notebook identity as a cold start', async () => {
		const warm = podManifest(sandbox).metadata!;
		const cold = podManifest({ ...sandbox, notebook }).metadata!;
		const { uid, resourceVersion } = OWNED_POD.metadata;
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
			metadata: { ...warm, uid, resourceVersion },
		});
		await setNotebookIdentity();
		expect(k8sMock.core.patchNamespacedPod).toHaveBeenCalledWith(
			{
				name: sandbox.name,
				namespace: sandbox.namespace,
				body: [
					{ op: 'test', path: '/metadata/uid', value: uid },
					{ op: 'test', path: '/metadata/resourceVersion', value: resourceVersion },
					{ op: 'add', path: '/metadata/labels', value: cold.labels },
					{ op: 'add', path: '/metadata/annotations', value: cold.annotations },
				],
			},
			expect.anything(),
		);
	});

	it.each([0, 1])(
		'budgets a Unicode title against live annotations (%i bytes short of the legacy title)',
		async (shortfall) => {
			const legacyTitle = 'marimohub.io/notebook-title';
			const annotations = {
				...OWNED_POD.metadata.annotations,
				'hub.marimo.io/compute-profile': 'edit',
				'operator/padding': '',
			};
			const remaining = remainingAnnotationBytes(Object.entries(annotations));
			annotations['operator/padding'] = 'x'.repeat(
				remaining - Buffer.byteLength(legacyTitle + notebook.title) + shortfall,
			);
			k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
				metadata: { ...OWNED_POD.metadata, annotations },
			});
			await setNotebookIdentity();
			const { body } = k8sMock.core.patchNamespacedPod.mock.calls[0][0];
			expect(body).toContainEqual({
				op: 'add',
				path: '/metadata/annotations',
				value: {
					...annotations,
					...(shortfall === 0 ? { [legacyTitle]: notebook.title } : {}),
				},
			});
			expect(body).toContainEqual({
				op: 'add',
				path: '/metadata/labels',
				value: expect.objectContaining({ 'hub.marimo.io/notebook-id': notebook.notebookId }),
			});
		},
	);

	it.each([
		{ labels: {} },
		{ annotations: { [SANDBOX_ID_ANNOTATION]: 'another-sandbox' } },
		{
			annotations: {
				[SANDBOX_ID_ANNOTATION]: SANDBOX_ID,
				'marimohub.io/sandbox-id': 'another-sandbox',
			},
		},
	])('skips the patch when ownership changes on the same Pod: %j', async (change) => {
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
			metadata: { ...OWNED_POD.metadata, resourceVersion: '3', ...change },
		});
		await expect(setNotebookIdentity()).rejects.toThrow('changed');
		expect(k8sMock.core.patchNamespacedPod).not.toHaveBeenCalled();
	});

	it('skips the patch when the claimed Pod was replaced before the read', async () => {
		await expect(setNotebookIdentity('old-uid')).rejects.toThrow('changed');
		expect(k8sMock.core.patchNamespacedPod).not.toHaveBeenCalled();
	});

	it.each([
		{ 'marimohub.io/sandbox-id': SANDBOX_ID },
		{ 'hub.marimo.io/sandbox-id': SANDBOX_ID },
		{ 'marimohub.io/sandbox-id': SANDBOX_ID, 'hub.marimo.io/sandbox-id': SANDBOX_ID },
	])('recognizes Pod identity %j across its lifecycle', async (annotations) => {
		const pod = { ...OWNED_POD, metadata: { ...OWNED_POD.metadata, annotations } };
		k8sMock.core.readNamespacedPod.mockResolvedValue(pod);
		k8sMock.core.listNamespacedPod.mockResolvedValue({ items: [pod] });
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(client.ensure(sandbox)).resolves.toEqual({ createdPod: false, uid: 'pod-uid' });
		expect(await client.getPhase('mh-sb')).toMatchObject({ sandboxId: SANDBOX_ID });
		expect(await client.list()).toMatchObject([{ sandboxId: SANDBOX_ID }]);
		await client.delete('mh-sb', { ingress: false, sandboxId: SANDBOX_ID });
		expect(k8sMock.core.deleteNamespacedPod).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		'keeps a reconciled Service attached to its Pod (dual labels: %s)',
		async (dual) => {
			const labels = {
				...OWNED_POD.metadata.labels,
				'marimohub.io/sandbox-name': sandbox.name,
				...(dual ? { 'hub.marimo.io/sandbox-name': sandbox.name } : {}),
			};
			k8sMock.core.readNamespacedPod.mockResolvedValue({
				metadata: {
					...OWNED_POD.metadata,
					labels,
					annotations: { 'marimohub.io/sandbox-id': SANDBOX_ID },
				},
			});
			k8sMock.core.createNamespacedService.mockRejectedValueOnce({ code: 409 });
			k8sMock.core.readNamespacedService.mockResolvedValue({
				...OWNED_SERVICE,
				spec: { selector: { 'hub.marimo.io/sandbox-name': sandbox.name } },
			});
			await createK8sClient({ namespace: sandbox.namespace }).ensure(sandbox);
			const selector = k8sMock.core.replaceNamespacedService.mock.calls[0][0].body.spec.selector;
			expect(selector).toEqual({ 'marimohub.io/sandbox-name': sandbox.name });
			expect(labels).toMatchObject(selector);
		},
	);

	it.each([
		[SANDBOX_ID, 'sb-bbbbbbbbbbbbbbbb'],
		['sb-bbbbbbbbbbbbbbbb', SANDBOX_ID],
		[SANDBOX_ID, ''],
		['', SANDBOX_ID],
	])(
		'rejects conflicting identities after a concurrent Pod create (%j, %j)',
		async (current, legacy) => {
			podAbsent();
			k8sMock.core.createNamespacedPod.mockRejectedValueOnce({ code: 409 });
			const pod = {
				metadata: {
					...OWNED_POD.metadata,
					annotations: {
						[SANDBOX_ID_ANNOTATION]: current,
						'marimohub.io/sandbox-id': legacy,
					},
				},
			};
			k8sMock.core.readNamespacedPod.mockResolvedValue(pod);
			k8sMock.core.listNamespacedPod.mockResolvedValue({ items: [pod] });
			const client = createK8sClient({ namespace: 'kernels' });
			await expect(client.ensure(sandbox)).rejects.toThrow(/does not belong/);
			expect(k8sMock.core.createNamespacedService).not.toHaveBeenCalled();
			expect(await client.list()).toEqual([]);
			await expect(
				client.delete('mh-sb', { ingress: false, sandboxId: SANDBOX_ID }),
			).rejects.toThrow(/Refusing to delete/);
			expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
		},
	);

	it.each([true, false])(
		'creates pod identity annotations only when supplied (%s)',
		async (supplied) => {
			podAbsent();
			const title = `Example notebook — Δ measurements / ${'x'.repeat(70)}`;
			const extraLabels = {
				'hub.marimo.io/project-id': 'spoofed-project',
				'marimohub.io/project-id': 'spoofed-project',
				'hub.marimo.io/notebook-id': 'spoofed-notebook',
				'marimohub.io/notebook-id': 'spoofed-notebook',
				team: 'analytics',
			};
			const client = createK8sClient({ namespace: 'kernels' });
			await client.ensure({
				name: 'mh-sb',
				namespace: 'kernels',
				sandboxId: SANDBOX_ID,
				image: 'kernel:v1',
				ports: [{ port: 2718, host: '' }],
				extraLabels,
				...(supplied
					? {
							notebook: {
								projectId: 'proj-aaaaaaaaaaaaaaaa' as ProjectId,
								notebookId: 'nb-aaaaaaaaaaaaaaaa' as NotebookId,
								title,
							},
						}
					: {}),
			});
			const metadata = k8sMock.core.createNamespacedPod.mock.calls[0][0].body.metadata;
			expect(metadata.annotations).toEqual({
				'marimohub.io/sandbox-id': SANDBOX_ID,
				[SANDBOX_ID_ANNOTATION]: SANDBOX_ID,
				...(supplied
					? { 'marimohub.io/notebook-title': title, 'hub.marimo.io/notebook-title': title }
					: {}),
			});
			expect(metadata.labels).toEqual({
				team: 'analytics',
				[MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
				'hub.marimo.io/sandbox-name': 'mh-sb',
				'marimohub.io/sandbox-name': 'mh-sb',
				...(supplied
					? {
							'hub.marimo.io/project-id': 'proj-aaaaaaaaaaaaaaaa',
							'marimohub.io/project-id': 'proj-aaaaaaaaaaaaaaaa',
							'hub.marimo.io/notebook-id': 'nb-aaaaaaaaaaaaaaaa',
							'marimohub.io/notebook-id': 'nb-aaaaaaaaaaaaaaaa',
						}
					: {}),
			});
			const selector = k8sMock.core.createNamespacedService.mock.calls[0][0].body.spec.selector;
			expect(selector).toEqual({ 'marimohub.io/sandbox-name': 'mh-sb' });
			expect(metadata.labels).toMatchObject(selector);
			expect(extraLabels['marimohub.io/project-id']).toBe('spoofed-project');
			expect(extraLabels['marimohub.io/notebook-id']).toBe('spoofed-notebook');
		},
	);

	it.each([true, false])(
		'repairs missing routes without creating a Pod (hosted: %s)',
		async (hosted) => {
			const client = createK8sClient({ namespace: 'kernels' });
			await client.reconcileRoutes({
				name: 'mh-sb',
				namespace: 'kernels',
				sandboxId: SANDBOX_ID,
				image: 'kernel:v1',
				ports: [{ port: 2718, host: hosted ? 'sb.example.com' : '' }],
			});
			expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
			expect(k8sMock.core.createNamespacedService).toHaveBeenCalledExactlyOnceWith({
				namespace: 'kernels',
				body: expect.objectContaining({
					spec: expect.objectContaining({
						selector: { 'marimohub.io/sandbox-name': 'mh-sb' },
						ports: [{ name: 'kernel', port: 2718, targetPort: 2718, protocol: 'TCP' }],
					}),
				}),
			});
			expect(k8sMock.net.createNamespacedIngress).toHaveBeenCalledTimes(hosted ? 1 : 0);
		},
	);

	it('repairs inconsistent Service and Ingress routes without changing the Pod', async () => {
		const metadata = {
			name: 'mh-sb',
			resourceVersion: '7',
			labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
		};
		k8sMock.core.createNamespacedService.mockRejectedValueOnce({ code: 409 });
		k8sMock.core.readNamespacedService.mockResolvedValueOnce({
			metadata,
			spec: {
				clusterIP: '10.0.0.7',
				selector: { 'marimohub.io/sandbox-name': 'wrong-pod' },
				ports: [{ port: 80, targetPort: 80 }],
			},
		});
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress.mockResolvedValueOnce({
			metadata,
			spec: { rules: [{ host: 'wrong.example.com' }] },
		});
		await createK8sClient({ namespace: 'kernels' }).reconcileRoutes({
			name: 'mh-sb',
			namespace: 'kernels',
			sandboxId: SANDBOX_ID,
			image: 'kernel:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
		});
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.replaceNamespacedService.mock.calls[0]?.[0].body.spec).toMatchObject({
			clusterIP: '10.0.0.7',
			selector: { 'marimohub.io/sandbox-name': 'mh-sb' },
			ports: [{ port: 2718, targetPort: 2718 }],
		});
		expect(k8sMock.net.replaceNamespacedIngress.mock.calls[0]?.[0].body.spec.rules).toEqual([
			{
				host: 'sb.example.com',
				http: {
					paths: [
						{
							path: '/',
							pathType: 'Prefix',
							backend: { service: { name: 'mh-sb', port: { number: 2718 } } },
						},
					],
				},
			},
		]);
	});

	it('sends template fields to Kubernetes without changing the Service or Ingress', async () => {
		podAbsent(2);
		const client = createK8sClient({ namespace: 'kernels' });
		const options = {
			name: 'mh-sb',
			namespace: 'kernels',
			sandboxId: SANDBOX_ID,
			image: 'kernel:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
		};
		await client.ensure(options);
		const service = structuredClone(k8sMock.core.createNamespacedService.mock.calls[0]?.[0].body);
		const ingress = structuredClone(k8sMock.net.createNamespacedIngress.mock.calls[0]?.[0].body);
		const podTemplate = parsePodTemplate(projectedToken);
		await client.ensure({ ...options, podTemplate });
		expect(k8sMock.core.createNamespacedPod.mock.calls[1]?.[0].body).toMatchObject(podTemplate);
		expect(k8sMock.core.createNamespacedService.mock.calls[1]?.[0].body).toEqual(service);
		expect(k8sMock.net.createNamespacedIngress.mock.calls[1]?.[0].body).toEqual(ingress);
	});

	it('does not create any resources for an invalid template', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(
			client.ensure({
				name: 'mh-sb',
				namespace: 'kernels',
				sandboxId: SANDBOX_ID,
				image: 'kernel:v1',
				ports: [{ port: 2718, host: '' }],
				podTemplate: { metadata: { labels: { [MANAGED_BY_LABEL]: 'other' } } },
			}),
		).rejects.toThrow(/reserved management, selector, or notebook identity/);
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.createNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.createNamespacedIngress).not.toHaveBeenCalled();
		expect(k8sMock.kubeConfigs).toHaveLength(0);
	});

	it('reconnects to an existing Pod without sending a create', async () => {
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: '' }],
				namespace: 'kernels',
			}),
		).resolves.toEqual({ createdPod: false, uid: 'pod-uid' });
		expect(k8sMock.core.readNamespacedPod).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
		});
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
	});

	it('reads Pod existence on every ensure after creation and deletion', async () => {
		podAbsent();
		const client = createK8sClient({ namespace: 'kernels' });
		const options = {
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: '' }],
			namespace: 'kernels',
		};

		await expect(client.ensure(options)).resolves.toEqual({ createdPod: true, uid: 'new-uid' });
		await expect(client.ensure(options)).resolves.toEqual({ createdPod: false, uid: 'pod-uid' });
		podAbsent();
		await expect(client.ensure(options)).resolves.toEqual({ createdPod: true, uid: 'new-uid' });
		expect(k8sMock.core.readNamespacedPod).toHaveBeenCalledTimes(3);
		expect(k8sMock.core.createNamespacedPod).toHaveBeenCalledTimes(2);
	});

	it('propagates a Pod read transport error without creating a Pod', async () => {
		const error = new Error('connection reset');
		k8sMock.core.readNamespacedPod.mockRejectedValueOnce(error);
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: '' }],
				namespace: 'kernels',
			}),
		).rejects.toBe(error);
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
	});

	it('drains a slow Ingress write before reporting a Service failure to cleanup', async () => {
		const pending = Promise.withResolvers<void>();
		const error = new Error('service denied');
		const order: string[] = [];
		k8sMock.core.createNamespacedService.mockRejectedValueOnce(error);
		k8sMock.net.createNamespacedIngress.mockImplementationOnce(async () => {
			await pending.promise;
			order.push('ingress');
		});
		const client = createK8sClient({ namespace: sandbox.namespace });
		const result = client
			.ensure({ ...sandbox, ports: [{ port: 2718, host: 'sb.example.com' }] })
			.catch((cause: unknown) => {
				order.push('cleanup');
				return cause;
			});
		await vi.waitFor(() => expect(k8sMock.net.createNamespacedIngress).toHaveBeenCalledOnce());
		pending.resolve();
		expect(await result).toBe(error);
		expect(order).toEqual(['ingress', 'cleanup']);
	});

	it('creates the Pod when it does not exist yet', async () => {
		k8sMock.core.readNamespacedPod.mockRejectedValueOnce({ code: 404 });
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: '' }],
				namespace: 'kernels',
			}),
		).resolves.toEqual({ createdPod: true, uid: 'new-uid' });
		expect(k8sMock.core.createNamespacedPod).toHaveBeenCalledOnce();
	});

	it('creates pod, service, and ingress manifests and tolerates already-exists responses', async () => {
		podAbsent();
		k8sMock.core.createNamespacedPod.mockRejectedValueOnce({ code: 409 });
		const client = createK8sClient({ namespace: 'kernels' });

		// A 409 on the Pod means we reconnected to an existing sandbox.
		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
				ingressClassName: 'nginx',
				ingressAnnotations: {
					'route.openshift.io/termination': 'edge',
				},
				tlsSecretName: 'wildcard-cert',
				serviceAccountName: 'kernel-sa',
				imagePullSecret: 'regcred',
				resources: { cpu: '2', memory: '4Gi', gpu: '1' },
			}),
		).resolves.toEqual({ createdPod: false, uid: 'pod-uid' });

		expect(k8sMock.kubeConfigs).toHaveLength(1);
		const pod = k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body;
		expect(pod).toMatchObject({
			metadata: {
				name: 'mh-sb',
				namespace: 'kernels',
				labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
				annotations: { [SANDBOX_ID_ANNOTATION]: SANDBOX_ID },
			},
			spec: {
				// Short grace: the keep-alive `sleep` ignores SIGTERM, and 30s of
				// Terminating per deleted Pod holds resources for nothing.
				terminationGracePeriodSeconds: 5,
				serviceAccountName: 'kernel-sa',
				imagePullSecrets: [{ name: 'regcred' }],
				containers: [
					{
						name: 'marimo',
						image: 'kernel-image:v1',
						// Pinned tag → cached nodes skip the registry round-trip.
						imagePullPolicy: 'IfNotPresent',
						ports: [{ containerPort: 2718, name: 'kernel' }],
						resources: {
							requests: { cpu: '2', memory: '4Gi' },
							limits: { 'nvidia.com/gpu': '1' },
						},
					},
				],
			},
		});
		expect(k8sMock.core.createNamespacedService.mock.calls[0]?.[0].body).toMatchObject({
			spec: { selector: { 'marimohub.io/sandbox-name': 'mh-sb' } },
		});
		expect(k8sMock.net.createNamespacedIngress.mock.calls[0]?.[0].body).toMatchObject({
			metadata: {
				annotations: { 'route.openshift.io/termination': 'edge' },
			},
			spec: {
				ingressClassName: 'nginx',
				tls: [{ hosts: ['sb.example.com'], secretName: 'wildcard-cert' }],
				rules: [{ host: 'sb.example.com' }],
			},
		});
		expect(k8sMock.net.readNamespacedIngress).not.toHaveBeenCalled();
		expect(k8sMock.net.replaceNamespacedIngress).not.toHaveBeenCalled();
	});

	it('names every port and routes a rule per hosted port with multiple surfaces', async () => {
		podAbsent();
		const client = createK8sClient({ namespace: 'kernels' });
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [
				{ port: 2718, host: 'sb-2718.example.com' },
				{ port: 8443, host: 'sb-8443.example.com' },
			],
			namespace: 'kernels',
			ingressClassName: 'nginx',
			tlsSecretName: 'wildcard-cert',
		});

		const pod = k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body;
		expect(pod.spec.containers[0].ports).toEqual([
			{ containerPort: 2718, name: 'kernel' },
			{ containerPort: 8443, name: 'port-8443' },
		]);
		const service = k8sMock.core.createNamespacedService.mock.calls[0]?.[0].body;
		expect(service.spec.ports).toEqual([
			{ name: 'kernel', port: 2718, targetPort: 2718, protocol: 'TCP' },
			{ name: 'port-8443', port: 8443, targetPort: 8443, protocol: 'TCP' },
		]);
		const ingress = k8sMock.net.createNamespacedIngress.mock.calls[0]?.[0].body;
		expect(ingress.spec.tls).toEqual([
			{ hosts: ['sb-2718.example.com', 'sb-8443.example.com'], secretName: 'wildcard-cert' },
		]);
		expect(ingress.spec.rules).toEqual([
			{
				host: 'sb-2718.example.com',
				http: {
					paths: [
						{
							path: '/',
							pathType: 'Prefix',
							backend: { service: { name: 'mh-sb', port: { number: 2718 } } },
						},
					],
				},
			},
			{
				host: 'sb-8443.example.com',
				http: {
					paths: [
						{
							path: '/',
							pathType: 'Prefix',
							backend: { service: { name: 'mh-sb', port: { number: 8443 } } },
						},
					],
				},
			},
		]);
	});

	it('preserves the legacy default alias for the ingress-controller certificate', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'kernels',
			ingressTlsMode: 'default',
		});

		const ingress = k8sMock.net.createNamespacedIngress.mock.calls[0]?.[0].body;
		expect(ingress.spec.tls).toEqual([{}]);
	});

	it('reconciles an existing managed ingress with current annotations and TLS', async () => {
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress.mockResolvedValueOnce({
			metadata: {
				name: 'mh-sb',
				resourceVersion: '7',
				labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE, 'controller.example/label': 'keep' },
				annotations: { 'old.example/setting': 'stale' },
				finalizers: ['controller.example/finalizer'],
				ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: 'owner', uid: 'uid' }],
			},
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'kernels',
			ingressAnnotations: { 'route.openshift.io/termination': 'edge' },
			ingressTlsMode: 'controller-default',
		});

		expect(k8sMock.net.readNamespacedIngress).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
		});
		expect(k8sMock.net.replaceNamespacedIngress).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: expect.objectContaining({
				metadata: expect.objectContaining({
					resourceVersion: '7',
					labels: {
						[MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
						'controller.example/label': 'keep',
					},
					annotations: { 'route.openshift.io/termination': 'edge' },
					finalizers: ['controller.example/finalizer'],
				}),
				spec: expect.objectContaining({ tls: [{}] }),
			}),
		});
	});

	it.each([
		{ clusterIPs: ['10.0.0.7'], ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack' },
		{ clusterIPs: ['fd00::7'], ipFamilies: ['IPv6'], ipFamilyPolicy: 'SingleStack' },
		{
			clusterIPs: ['10.0.0.7', 'fd00::7'],
			ipFamilies: ['IPv4', 'IPv6'],
			ipFamilyPolicy: 'PreferDualStack',
		},
		{
			clusterIPs: ['fd00::7', '10.0.0.7'],
			ipFamilies: ['IPv6', 'IPv4'],
			ipFamilyPolicy: 'RequireDualStack',
		},
	])(
		'reconciles service ports while preserving $ipFamilyPolicy addresses and families $ipFamilies',
		async ({ clusterIPs, ipFamilies, ipFamilyPolicy }) => {
			const clusterIP = clusterIPs[0];
			k8sMock.core.createNamespacedService.mockRejectedValueOnce({ code: 409 });
			k8sMock.core.readNamespacedService.mockResolvedValueOnce({
				metadata: {
					name: 'mh-sb',
					resourceVersion: '9',
					labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
				},
				spec: { clusterIP, clusterIPs, ipFamilies, ipFamilyPolicy, ports: [{ port: 2718 }] },
			});
			const client = createK8sClient({ namespace: 'kernels' });

			await client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [
					{ port: 2718, host: 'sb.example.com' },
					{ port: 8443, host: 'sb-8443.example.com' },
				],
				namespace: 'kernels',
			});

			expect(k8sMock.core.readNamespacedService).toHaveBeenCalledWith({
				name: 'mh-sb',
				namespace: 'kernels',
			});
			expect(k8sMock.core.replaceNamespacedService).toHaveBeenCalledWith({
				name: 'mh-sb',
				namespace: 'kernels',
				body: expect.objectContaining({
					metadata: expect.objectContaining({ resourceVersion: '9' }),
					spec: expect.objectContaining({
						clusterIP,
						clusterIPs,
						ipFamilies,
						ipFamilyPolicy,
						ports: [
							expect.objectContaining({ port: 2718 }),
							expect.objectContaining({ port: 8443 }),
						],
					}),
				}),
			});
		},
	);

	it('refuses to replace an unmanaged ingress', async () => {
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress.mockResolvedValueOnce({
			metadata: { resourceVersion: '7', labels: { 'app.kubernetes.io/managed-by': 'other' } },
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
			}),
		).rejects.toThrow(/unmanaged Ingress/);
		expect(k8sMock.net.replaceNamespacedIngress).not.toHaveBeenCalled();
	});

	it('rejects a managed ingress without a resource version', async () => {
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress.mockResolvedValueOnce({
			metadata: { labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE } },
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
			}),
		).rejects.toThrow(/has no resourceVersion/);
		expect(k8sMock.net.replaceNamespacedIngress).not.toHaveBeenCalled();
	});

	it('re-reads and retries an ingress replacement conflict', async () => {
		podAbsent();
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress
			.mockResolvedValueOnce({
				metadata: {
					resourceVersion: '7',
					labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
				},
			})
			.mockResolvedValueOnce({
				metadata: {
					resourceVersion: '8',
					labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
				},
			});
		k8sMock.net.replaceNamespacedIngress
			.mockRejectedValueOnce({ code: 409 })
			.mockResolvedValueOnce({});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
			}),
		).resolves.toEqual({ createdPod: true, uid: 'new-uid' });
		expect(k8sMock.net.readNamespacedIngress).toHaveBeenCalledTimes(2);
		expect(k8sMock.net.replaceNamespacedIngress).toHaveBeenCalledTimes(2);
		expect(k8sMock.net.replaceNamespacedIngress.mock.calls[1]?.[0].body.metadata).toMatchObject({
			resourceVersion: '8',
		});
	});

	it('removes TLS when reconciling an ingress in disabled mode', async () => {
		k8sMock.net.createNamespacedIngress.mockRejectedValueOnce({ code: 409 });
		k8sMock.net.readNamespacedIngress.mockResolvedValueOnce({
			metadata: {
				resourceVersion: '8',
				labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
			},
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'kernels',
			ingressTlsMode: 'disabled',
		});

		const replacement = k8sMock.net.replaceNamespacedIngress.mock.calls[0]?.[0].body;
		expect(replacement.spec.tls).toBeUndefined();
	});

	it.each([
		['uppercase DNS prefix', 'Example.com/name'],
		['name longer than 63 characters', `example.com/${'a'.repeat(64)}`],
		['prefix longer than 253 characters', `${'a'.repeat(254)}/name`],
		['multiple separators', 'example.com/part/name'],
	])('rejects an invalid ingress annotation key: %s', async (_label, key) => {
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
				ingressAnnotations: { [key]: 'value' },
			}),
		).rejects.toThrow(/invalid .*annotation/i);
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.createNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.createNamespacedIngress).not.toHaveBeenCalled();
	});

	it('rejects ingress annotations larger than 256 KiB before making API calls', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
				ingressAnnotations: { name: 'x'.repeat(256 * 1024) },
			}),
		).rejects.toThrow(/256 KiB/);
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
	});

	it('omits TLS when ingress TLS is disabled', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'kernels',
			ingressTlsMode: 'disabled',
		});

		const ingress = k8sMock.net.createNamespacedIngress.mock.calls[0]?.[0].body;
		expect(ingress.spec.tls).toBeUndefined();
	});

	it('rejects secret TLS mode without a secret name', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image:v1',
				ports: [{ port: 2718, host: 'sb.example.com' }],
				namespace: 'kernels',
				ingressTlsMode: 'secret',
			}),
		).rejects.toThrow(/requires a TLS secret name/);
		expect(k8sMock.core.createNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.createNamespacedService).not.toHaveBeenCalled();
	});

	it('skips ingress creation when no host is configured', async () => {
		podAbsent();
		const client = createK8sClient({});

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image',
				ports: [{ port: 2718, host: '' }],
				namespace: 'default',
			}),
		).resolves.toEqual({ createdPod: true, uid: 'new-uid' });

		expect(k8sMock.net.createNamespacedIngress).not.toHaveBeenCalled();
	});

	it('honours an explicit imagePullPolicy override', async () => {
		podAbsent();
		const client = createK8sClient({});
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: '' }],
			namespace: 'default',
			imagePullPolicy: 'Always',
		});

		const pod = k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body;
		expect(pod.spec.containers[0].imagePullPolicy).toBe('Always');
	});

	it('defaults the pull policy per tag mutability, like Kubernetes itself', async () => {
		podAbsent();
		// Mutable :latest must keep refreshing — a cached stale image would
		// otherwise be served forever under IfNotPresent.
		const client = createK8sClient({});
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'ghcr.io/marimo-team/marimo:latest',
			ports: [{ port: 2718, host: '' }],
			namespace: 'default',
		});
		const pod = k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body;
		expect(pod.spec.containers[0].imagePullPolicy).toBe('Always');

		expect(defaultImagePullPolicy('img')).toBe('Always');
		expect(defaultImagePullPolicy('img:latest')).toBe('Always');
		expect(defaultImagePullPolicy('img:v1')).toBe('IfNotPresent');
		expect(defaultImagePullPolicy('img@sha256:abc')).toBe('IfNotPresent');
		// A registry port is not a tag.
		expect(defaultImagePullPolicy('registry:5000/img')).toBe('Always');
		expect(defaultImagePullPolicy('registry:5000/img:v1')).toBe('IfNotPresent');
	});

	it('limits scheduling labels and annotations to the Pod', async () => {
		podAbsent();
		const client = createK8sClient({});
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'default',
			schedulingMetadata: { labels: { queue: 'batch' }, annotations: { priority: 'normal' } },
		});
		expect(k8sMock.core.createNamespacedPod.mock.calls[0][0].body.metadata).toMatchObject({
			labels: {
				queue: 'batch',
				[MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
				'hub.marimo.io/sandbox-name': 'mh-sb',
			},
			annotations: { priority: 'normal', [SANDBOX_ID_ANNOTATION]: SANDBOX_ID },
		});
		for (const call of [
			k8sMock.core.createNamespacedService.mock.calls[0],
			k8sMock.net.createNamespacedIngress.mock.calls[0],
		]) {
			expect(call[0].body.metadata.labels.queue).toBeUndefined();
			expect(call[0].body.metadata.annotations?.priority).toBeUndefined();
		}
	});

	it('spreads extra labels onto the Pod, Service, and Ingress under the managed labels', async () => {
		podAbsent();
		const client = createK8sClient({});
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: 'sb.example.com' }],
			namespace: 'default',
			extraLabels: {
				team: 'data',
				// Admission-critical: user labels never override the ones lookups key on.
				[MANAGED_BY_LABEL]: 'someone-else',
				'marimohub.io/sandbox-name': 'not-mh-sb',
			},
		});

		expect(k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body.metadata.labels).toEqual({
			team: 'data',
			[MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
			'hub.marimo.io/sandbox-name': 'mh-sb',
			'marimohub.io/sandbox-name': 'mh-sb',
		});
		for (const call of [
			k8sMock.core.createNamespacedService.mock.calls[0],
			k8sMock.net.createNamespacedIngress.mock.calls[0],
		]) {
			expect(call?.[0].body.metadata.labels).toMatchObject({
				team: 'data',
				[MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
			});
		}
	});

	it('omits the Pod securityContext unless a uid is configured', async () => {
		podAbsent(3);
		const client = createK8sClient({});
		const base = {
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image:v1',
			ports: [{ port: 2718, host: '' }],
			namespace: 'default',
		};
		await client.ensure(base);
		await client.ensure({ ...base, runAsUser: 1000 });
		await client.ensure({ ...base, runAsUser: 0 });

		const specs = k8sMock.core.createNamespacedPod.mock.calls.map((c) => c[0].body.spec);
		expect(specs[0].securityContext).toBeUndefined();
		expect(specs[1].securityContext).toEqual({
			runAsUser: 1000,
			runAsNonRoot: true,
			fsGroup: 1000,
		});
		// Root is a valid pin; runAsNonRoot: true would make the kubelet refuse it.
		expect(specs[2].securityContext).toEqual({ runAsUser: 0, runAsNonRoot: false, fsGroup: 0 });
	});

	it('adds limits only for fields supplied by a compute profile', async () => {
		podAbsent();
		const client = createK8sClient({});
		await client.ensure({
			name: 'mh-sb',
			sandboxId: SANDBOX_ID,
			image: 'kernel-image',
			ports: [{ port: 2718, host: '' }],
			namespace: 'default',
			resources: {
				cpu: '2',
				memory: '1024Mi',
				profileLimits: { memory: true },
			},
		});

		const pod = k8sMock.core.createNamespacedPod.mock.calls[0]?.[0].body;
		expect(pod.spec.containers[0].resources).toEqual({
			requests: { cpu: '2', memory: '1024Mi' },
			limits: { memory: '1024Mi' },
		});
	});

	it('returns undefined for a missing pod phase and rethrows other read errors', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		k8sMock.core.readNamespacedPod.mockRejectedValueOnce({ code: 404 });
		k8sMock.core.readNamespacedPod.mockRejectedValueOnce(new Error('api down'));

		await expect(client.getPhase('missing')).resolves.toBeUndefined();
		await expect(client.getPhase('broken')).rejects.toThrow('api down');
		expect(k8sMock.core.readNamespacedPod).toHaveBeenCalledWith({
			name: 'missing',
			namespace: 'kernels',
		});
	});

	it('returns the latest FailedScheduling event message', async () => {
		k8sMock.core.listNamespacedEvent.mockResolvedValueOnce({
			items: [
				{ reason: 'Pulled', message: 'image pulled' },
				{
					reason: 'FailedScheduling',
					message: 'stale scheduling failure',
					lastTimestamp: new Date('2026-01-01T00:00:00.000Z'),
					metadata: {},
				},
				{
					reason: 'FailedScheduling',
					message: '0/3 nodes are available: 3 Insufficient memory.',
					lastTimestamp: new Date('2026-01-01T00:02:00.000Z'),
					metadata: {},
				},
				{
					reason: 'FailedScheduling',
					message: 'older failure returned last',
					lastTimestamp: new Date('2026-01-01T00:01:00.000Z'),
					metadata: {},
				},
			],
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(client.getSchedulingFailure('mh-sb')).resolves.toBe(
			'0/3 nodes are available: 3 Insufficient memory.',
		);
		expect(k8sMock.core.listNamespacedEvent).toHaveBeenCalledWith({
			namespace: 'kernels',
			fieldSelector: 'involvedObject.kind=Pod,involvedObject.name=mh-sb',
		});
	});

	it('getPhase carries the boot timestamps from True conditions on the same read', async () => {
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
			metadata: {
				...OWNED_POD.metadata,
				uid: 'uid-current',
				creationTimestamp: new Date('2026-01-01T00:00:00.000Z'),
			},
			status: {
				phase: 'Running',
				conditions: [
					{
						type: 'PodScheduled',
						status: 'True',
						lastTransitionTime: new Date('2026-01-01T00:00:00.100Z'),
					},
					// A transient not-Ready condition must not be reported as readiness.
					{
						type: 'Ready',
						status: 'False',
						lastTransitionTime: new Date('2026-01-01T00:00:01.000Z'),
					},
					{
						type: 'Ready',
						status: 'True',
						lastTransitionTime: new Date('2026-01-01T00:00:02.500Z'),
					},
				],
			},
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(client.getPhase('mh-sb')).resolves.toEqual({
			managedBy: MANAGED_BY_VALUE,
			sandboxId: SANDBOX_ID,
			phase: 'Running',
			uid: 'uid-current',
			createdAt: new Date('2026-01-01T00:00:00.000Z'),
			scheduledAt: new Date('2026-01-01T00:00:00.100Z'),
			readyAt: new Date('2026-01-01T00:00:02.500Z'),
		});
	});

	it('getImagePullMessage matches only the current Pod incarnation', async () => {
		k8sMock.core.listNamespacedEvent.mockResolvedValueOnce({
			items: [
				{ reason: 'Scheduled', message: 'assigned' },
				// Same Pod NAME from a previous session — a recreated Pod reuses the
				// deterministic name, so only the current UID's event counts.
				{
					reason: 'Pulled',
					message: 'stale pull from a previous pod',
					involvedObject: { uid: 'uid-old' },
				},
				{
					reason: 'Pulled',
					message: 'Successfully pulled image "img" in 2.096s (…)',
					involvedObject: { uid: 'uid-current' },
				},
			],
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(client.getImagePullMessage('mh-sb', 'uid-current')).resolves.toBe(
			'Successfully pulled image "img" in 2.096s (…)',
		);
	});

	it('getImagePullMessage is best-effort: an unreadable event list yields undefined', async () => {
		k8sMock.core.listNamespacedEvent.mockRejectedValueOnce(new Error('api down'));
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(client.getImagePullMessage('mh-sb', 'uid-current')).resolves.toBeUndefined();
	});

	it('collects exec stdout/stderr and maps terminal status to an exit code', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		k8sMock.exec.mockImplementation(
			async (
				_namespace: string,
				_name: string,
				_container: string,
				_command: string[],
				stdout: Writable,
				stderr: Writable,
				stdin: Readable | null,
				_tty: boolean,
				statusCallback: (status: unknown) => void,
			) => {
				stdin?.resume();
				stdout.write('out');
				stderr.write('err');
				statusCallback({
					status: 'Failure',
					details: { causes: [{ reason: 'ExitCode', message: '7' }] },
				});
				const socket = new EventEmitter();
				setTimeout(() => socket.emit('close'), 0);
				return socket;
			},
		);

		await expect(client.exec('pod-1', ['sh', '-lc', 'cmd'], 'input')).resolves.toEqual({
			stdout: 'out',
			stderr: 'err',
			exitCode: 7,
		});
		expect(k8sMock.exec.mock.calls[0]?.slice(0, 4)).toEqual([
			'kernels',
			'pod-1',
			'marimo',
			['sh', '-lc', 'cmd'],
		]);
	});

	it('preserves exec socket errors when both listener APIs are available', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		const socket = Object.assign(new EventEmitter(), {
			addEventListener: vi.fn(),
			close: vi.fn(),
		});
		k8sMock.exec.mockImplementationOnce(async () => {
			setTimeout(() => socket.emit('error', new Error('socket connection failed')), 0);
			return socket;
		});

		await expect(client.exec('pod-1', ['sh', '-lc', 'cmd'])).rejects.toThrow(
			'socket connection failed',
		);
		expect(socket.addEventListener).not.toHaveBeenCalled();
	});

	it('unwraps errors from EventTarget exec sockets', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		const socket = Object.assign(new EventTarget(), { close: vi.fn() });
		k8sMock.exec.mockImplementationOnce(async () => {
			setTimeout(() => {
				const event = Object.assign(new Event('error'), {
					error: new Error('native socket failed'),
				});
				socket.dispatchEvent(event);
			}, 0);
			return socket;
		});

		await expect(client.exec('pod-1', ['sh', '-lc', 'cmd'])).rejects.toThrow(
			'native socket failed',
		);
	});

	it.each([false, true])('closes on output overflow (before connection: %s)', async (early) => {
		const client = createK8sClient({ namespace: 'kernels' });
		const socket = Object.assign(new EventTarget(), { close: vi.fn() });
		k8sMock.exec.mockImplementationOnce(
			async (_ns, _name, _container, _cmd, stdout: Writable, stderr: Writable) => {
				const emit = () => {
					stdout.write('1234');
					stderr.write('5');
					stdout.write('ignored');
				};
				if (early) emit();
				else setTimeout(emit, 0);
				return socket;
			},
		);
		await expect(
			client.exec('pod', ['cat', '/file'], undefined, { maxOutputBytes: 4, timeout: 100 }),
		).rejects.toThrow('byte limit');
		await vi.waitFor(() => expect(socket.close).toHaveBeenCalledOnce());
	});

	it('closes the exec WebSocket when the command times out', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		const socket = Object.assign(new EventTarget(), { close: vi.fn() });
		k8sMock.exec.mockResolvedValueOnce(socket);

		await expect(
			client.exec('pod-1', ['sh', '-lc', 'uv sync'], undefined, { timeout: 10 }),
		).rejects.toThrow('command timed out after 10ms');
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it('closes an exec WebSocket that connects after the command times out', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		const socket = Object.assign(new EventTarget(), { close: vi.fn() });
		let connect: ((connectedSocket: typeof socket) => void) | undefined;
		k8sMock.exec.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					connect = resolve;
				}),
		);

		await expect(
			client.exec('pod-1', ['sh', '-lc', 'uv sync'], undefined, { timeout: 10 }),
		).rejects.toThrow('command timed out after 10ms');
		connect?.(socket);
		await vi.waitFor(() => expect(socket.close).toHaveBeenCalledOnce());
	});

	it('rethrows a 403 RBAC-forbidden pod create (only 409 is tolerated)', async () => {
		podAbsent();
		k8sMock.core.createNamespacedPod.mockRejectedValueOnce({ code: 403 });
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.ensure({
				name: 'mh-sb',
				sandboxId: SANDBOX_ID,
				image: 'kernel-image',
				ports: [{ port: 2718, host: '' }],
				namespace: 'kernels',
			}),
		).rejects.toMatchObject({ code: 403 });
	});

	it('rethrows a non-404 delete error (e.g. 403)', async () => {
		k8sMock.net.deleteNamespacedIngress.mockRejectedValueOnce({ code: 403 });
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(
			client.delete('mh-sb', { ingress: true, sandboxId: SANDBOX_ID }),
		).rejects.toMatchObject({ code: 403 });
	});

	it('streams a Uint8Array stdin as raw bytes to the pod (objectMode:false)', async () => {
		const client = createK8sClient({ namespace: 'kernels' });
		const received: Buffer[] = [];
		let objectMode: boolean | undefined;
		let everyChunkWasRawBytes = true;
		k8sMock.exec.mockImplementation(
			async (
				_namespace: string,
				_name: string,
				_container: string,
				_command: string[],
				_stdout: Writable,
				_stderr: Writable,
				stdin: Readable | null,
				_tty: boolean,
				statusCallback: (status: unknown) => void,
			) => {
				const socket = new EventEmitter();
				objectMode = stdin?.readableObjectMode;
				stdin?.on('data', (chunk) => {
					// In object mode the whole Uint8Array would arrive as one non-Buffer
					// object chunk; a byte stream delivers Buffer chunks.
					if (!Buffer.isBuffer(chunk)) everyChunkWasRawBytes = false;
					received.push(Buffer.from(chunk));
				});
				stdin?.on('end', () => {
					statusCallback({ status: 'Success' });
					setTimeout(() => socket.emit('close'), 0);
				});
				return socket;
			},
		);

		const bytes = new Uint8Array([0xff, 0x00, 0x80, 0x7f]);
		const res = await client.exec('pod-1', ['sh', '-lc', 'cat'], bytes);
		expect(objectMode).toBe(false);
		expect(everyChunkWasRawBytes).toBe(true);
		expect([...Buffer.concat(received)]).toEqual([0xff, 0x00, 0x80, 0x7f]);
		expect(res.exitCode).toBe(0);
	});

	it.each([
		['a missing ExitCode cause', { status: 'Failure' }],
		[
			'a non-numeric ExitCode cause',
			{ status: 'Failure', details: { causes: [{ reason: 'ExitCode', message: 'boom' }] } },
		],
	])('defaults a Failure status with %s to exit code 1', async (_label, status) => {
		const client = createK8sClient({ namespace: 'kernels' });
		k8sMock.exec.mockImplementation(
			async (
				_namespace: string,
				_name: string,
				_container: string,
				_command: string[],
				_stdout: Writable,
				_stderr: Writable,
				stdin: Readable | null,
				_tty: boolean,
				statusCallback: (status: unknown) => void,
			) => {
				stdin?.resume();
				statusCallback(status);
				const socket = new EventEmitter();
				setTimeout(() => socket.emit('close'), 0);
				return socket;
			},
		);

		await expect(client.exec('pod-1', ['sh', '-lc', 'cmd'])).resolves.toMatchObject({
			exitCode: 1,
		});
	});

	it('deletes ingress, service, and pod while tolerating 404s', async () => {
		k8sMock.net.deleteNamespacedIngress.mockRejectedValueOnce({ code: 404 });
		const client = createK8sClient({ namespace: 'kernels' });

		await client.delete('mh-sb', { ingress: true, sandboxId: SANDBOX_ID });

		expect(k8sMock.net.deleteNamespacedIngress).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'ingress-uid', resourceVersion: '1' } },
		});
		expect(k8sMock.core.deleteNamespacedService).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'service-uid', resourceVersion: '1' } },
		});
		expect(k8sMock.core.deleteNamespacedPod).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'pod-uid', resourceVersion: '2' } },
		});
	});

	it('deletes only the service and pod when no ingress was managed', async () => {
		const client = createK8sClient({ namespace: 'kernels' });

		await client.delete('mh-sb', { ingress: false, sandboxId: SANDBOX_ID });

		expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
		expect(k8sMock.net.readNamespacedIngress).not.toHaveBeenCalled();
		expect(k8sMock.core.deleteNamespacedService).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'service-uid', resourceVersion: '1' } },
		});
		expect(k8sMock.core.deleteNamespacedPod).toHaveBeenCalledWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'pod-uid', resourceVersion: '2' } },
		});
	});

	it.each([
		{ labels: {} },
		{ labels: { [MANAGED_BY_LABEL]: 'someone-else' } },
		{ annotations: {} },
		{ annotations: { [SANDBOX_ID_ANNOTATION]: 'another-sandbox' } },
	])('refuses to delete resources for a foreign Pod %j', async (metadata) => {
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
			metadata: { ...OWNED_POD.metadata, ...metadata },
		});
		await expect(
			createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
				ingress: true,
				sandboxId: SANDBOX_ID,
			}),
		).rejects.toThrow('owned by another sandbox');
		expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
	});

	it('refuses deletion when the legacy ID changes on the same Pod during cleanup', async () => {
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce(OWNED_POD).mockResolvedValueOnce({
			metadata: {
				...OWNED_POD.metadata,
				annotations: {
					...OWNED_POD.metadata.annotations,
					'marimohub.io/sandbox-id': 'sb-bbbbbbbbbbbbbbbb',
				},
			},
		});
		await expect(
			createK8sClient({}).delete('mh-sb', { ingress: false, sandboxId: SANDBOX_ID }),
		).rejects.toThrow(/changed during cleanup/);
		expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
	});

	it('cleans up routes for a missing Pod without deleting a replacement', async () => {
		k8sMock.core.readNamespacedPod.mockRejectedValue({ code: 404 });
		await createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
			ingress: true,
			sandboxId: SANDBOX_ID,
		});
		expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.deleteNamespacedService).toHaveBeenCalledOnce();
		expect(k8sMock.net.deleteNamespacedIngress).toHaveBeenCalledOnce();
	});

	it.each([
		{ route: 'service', change: 'replaced' },
		{ route: 'service', change: 'updated' },
		{ route: 'ingress', change: 'replaced' },
		{ route: 'ingress', change: 'updated' },
	])('preserves $route $change after Pod deletion', async ({ route, change }) => {
		const original = route === 'service' ? OWNED_SERVICE : OWNED_INGRESS;
		let current = { ...original.metadata };
		let deleted = false;
		const remove =
			route === 'service'
				? k8sMock.core.deleteNamespacedService
				: k8sMock.net.deleteNamespacedIngress;
		k8sMock.core.deleteNamespacedPod.mockImplementationOnce(async () => {
			current = {
				...current,
				uid: change === 'replaced' ? 'replacement-uid' : current.uid,
				resourceVersion: '2',
			};
		});
		remove.mockImplementation(async ({ body }) => {
			if (
				body?.preconditions?.uid !== current.uid ||
				body?.preconditions?.resourceVersion !== current.resourceVersion
			) {
				throw Object.assign(new Error('route precondition failed'), { code: 409 });
			}
			deleted = true;
		});
		await expect(
			createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
				ingress: true,
				sandboxId: SANDBOX_ID,
			}),
		).rejects.toMatchObject({ code: 409 });
		expect(deleted).toBe(false);
		expect(remove).toHaveBeenCalledExactlyOnceWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: original.metadata.uid, resourceVersion: '1' } },
		});
	});

	it.each([false, true])(
		'skips teardown if a Pod appears or changes (initially absent: %s)',
		async (absent) => {
			if (absent) k8sMock.core.readNamespacedPod.mockRejectedValueOnce({ code: 404 });
			else k8sMock.core.readNamespacedPod.mockResolvedValueOnce(OWNED_POD);
			k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
				...OWNED_POD,
				metadata: { ...OWNED_POD.metadata, uid: 'replacement-uid' },
			});
			await expect(
				createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
					ingress: true,
					sandboxId: SANDBOX_ID,
				}),
			).rejects.toThrow('changed during cleanup');
			expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
			expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
			expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
		},
	);

	it('does not delete routes that were absent from the teardown snapshot', async () => {
		k8sMock.core.readNamespacedService.mockRejectedValueOnce({ code: 404 });
		k8sMock.net.readNamespacedIngress.mockRejectedValueOnce({ code: 404 });
		await createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
			ingress: true,
			sandboxId: SANDBOX_ID,
		});
		expect(k8sMock.core.deleteNamespacedPod).toHaveBeenCalledOnce();
		expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
	});

	it.each([{ labels: {} }, { uid: undefined }, { resourceVersion: undefined }])(
		'refuses route cleanup without ownership and identity %j',
		async (metadata) => {
			k8sMock.core.readNamespacedService.mockResolvedValueOnce({
				metadata: { ...OWNED_SERVICE.metadata, ...metadata },
			});
			await expect(
				createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
					ingress: true,
					sandboxId: SANDBOX_ID,
				}),
			).rejects.toThrow(/unmanaged|no UID or resourceVersion/);
			expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
			expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
			expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
		},
	);

	it('requires the Pod UID before deleting any resources', async () => {
		k8sMock.core.readNamespacedPod.mockResolvedValueOnce({
			metadata: { ...OWNED_POD.metadata, uid: undefined },
		});
		await expect(
			createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
				ingress: true,
				sandboxId: SANDBOX_ID,
			}),
		).rejects.toThrow('has no UID');
		expect(k8sMock.core.deleteNamespacedPod).not.toHaveBeenCalled();
		expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
	});

	it('propagates a Pod delete precondition conflict without retrying by name', async () => {
		k8sMock.core.deleteNamespacedPod.mockRejectedValueOnce({ code: 409 });
		await expect(
			createK8sClient({ namespace: 'kernels' }).delete('mh-sb', {
				ingress: true,
				sandboxId: SANDBOX_ID,
			}),
		).rejects.toMatchObject({ code: 409 });
		expect(k8sMock.core.deleteNamespacedPod).toHaveBeenCalledExactlyOnceWith({
			name: 'mh-sb',
			namespace: 'kernels',
			body: { preconditions: { uid: 'pod-uid', resourceVersion: '2' } },
		});
		expect(k8sMock.core.deleteNamespacedService).not.toHaveBeenCalled();
		expect(k8sMock.net.deleteNamespacedIngress).not.toHaveBeenCalled();
	});

	it('lists only pods with well-formed sandbox annotations', async () => {
		k8sMock.core.listNamespacedPod.mockResolvedValueOnce({
			items: [
				{
					metadata: {
						annotations: { [SANDBOX_ID_ANNOTATION]: SANDBOX_ID },
						creationTimestamp: new Date('2026-01-01T00:00:00.000Z'),
					},
					status: { phase: 'Running' },
				},
				{
					metadata: {
						annotations: { [SANDBOX_ID_ANNOTATION]: 'native-k8s-id' },
					},
					status: { phase: 'Running' },
				},
			],
		});
		const client = createK8sClient({ namespace: 'kernels' });

		await expect(client.list()).resolves.toEqual([
			{
				sandboxId: SANDBOX_ID,
				phase: 'Running',
				createdAt: '2026-01-01T00:00:00.000Z',
			},
		]);
		expect(k8sMock.core.listNamespacedPod).toHaveBeenCalledWith({
			namespace: 'kernels',
			labelSelector: `${MANAGED_BY_LABEL}=${MANAGED_BY_VALUE}`,
		});
	});
});
