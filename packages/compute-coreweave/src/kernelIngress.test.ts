import { describe, expect, it, vi } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn(async () => {}) }));
import { createKernelIngressPublisher } from './kernelIngress';
import type { KubernetesApi } from './kernelIngress';

interface Call {
	method: string;
	path: string;
	body?: unknown;
}

function fakeApi(handlers: {
	services?: () => unknown;
	ingressStatus?: number;
	deleteStatus?: number;
}) {
	const calls: Call[] = [];
	const api: KubernetesApi = {
		async request(method, path, body) {
			calls.push({ method, path, body });
			if (method === 'GET' && path.includes('/services')) {
				return { status: 200, body: JSON.stringify(handlers.services?.() ?? { items: [] }) };
			}
			if (method === 'POST') return { status: handlers.ingressStatus ?? 201, body: '{}' };
			if (method === 'DELETE') return { status: handlers.deleteStatus ?? 200, body: '{}' };
			return { status: 500, body: 'unexpected' };
		},
	};
	return { api, calls };
}

const target = { sandboxId: 'abc-123', host: 'abc-123.sandbox.example.com', port: 2718 };

describe('createKernelIngressPublisher', () => {
	it.each([{}, { items: [null] }, { items: [{ metadata: { name: 'service' } }] }])(
		'rejects malformed service listings %j before publishing',
		async (body) => {
			const { api, calls } = fakeApi({ services: () => body });
			const publisher = createKernelIngressPublisher({
				namespace: 'ns',
				ingressClassName: 'nginx',
				api,
			});
			await expect(publisher.publish(target)).rejects.toThrow('Invalid Kubernetes Service');
			expect(calls.map((call) => call.method)).toEqual(['GET']);
		},
	);

	it('polls at 100 ms while retaining a ten-second retry budget', async () => {
		vi.mocked(sleep).mockClear();
		const { api, calls } = fakeApi({});
		const publisher = createKernelIngressPublisher({
			namespace: 'sandboxes',
			ingressClassName: 'nginx',
			api,
		});
		await expect(publisher.publish(target)).rejects.toThrow('after 100 retries');
		expect(vi.mocked(sleep).mock.calls).toEqual(Array.from({ length: 100 }, () => [100]));
		expect(calls).toHaveLength(101);
	});

	it.each([403, 500])(
		'propagates Ingress publication failure without retrying: %i',
		async (ingressStatus) => {
			const { api, calls } = fakeApi({
				services: () => ({ items: [{ metadata: { name: 'svc', uid: 'uid' } }] }),
				ingressStatus,
			});
			const publisher = createKernelIngressPublisher({
				namespace: 'ns',
				ingressClassName: 'traefik',
				api,
			});
			await expect(publisher.publish(target)).rejects.toThrow(new RegExp(`HTTP ${ingressStatus}`));
			expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
		},
	);

	it('copies validated annotations onto the Ingress', async () => {
		const { api, calls } = fakeApi({
			services: () => ({ items: [{ metadata: { name: 'service', uid: 'uid' } }] }),
		});
		const annotations = {
			'traefik.ingress.kubernetes.io/router.middlewares': 'ns-compress@kubernetescrd',
		};
		const publisher = createKernelIngressPublisher({
			namespace: 'ns',
			ingressClassName: 'traefik',
			ingressAnnotations: annotations,
			api,
		});
		await publisher.publish(target);
		expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
			metadata: { annotations },
		});
	});

	it.each<Record<string, string>>([
		{ 'bad/key/name': 'x' },
		{ 'UPPER.example/key': 'x' },
		{ key: 'x'.repeat(256 * 1024) },
	])('rejects invalid annotations before contacting Kubernetes', (ingressAnnotations) => {
		const { api, calls } = fakeApi({});
		expect(() =>
			createKernelIngressPublisher({
				namespace: 'ns',
				ingressClassName: 'traefik',
				ingressAnnotations,
				api,
			}),
		).toThrow();
		expect(calls).toEqual([]);
	});

	it('creates an Ingress for the runner Service, owner-referenced to it', async () => {
		const { api, calls } = fakeApi({
			services: () => ({ items: [{ metadata: { name: 'sabc-123-service', uid: 'uid-1' } }] }),
		});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
		});
		await publisher.publish(target);
		const post = calls.find((c) => c.method === 'POST');
		expect(post?.path).toBe('/apis/networking.k8s.io/v1/namespaces/org-ns/ingresses');
		expect(post?.body).toMatchObject({
			metadata: {
				name: 'kernel-abc-123-2718',
				ownerReferences: [{ kind: 'Service', name: 'sabc-123-service', uid: 'uid-1' }],
			},
			spec: {
				ingressClassName: 'traefik',
				rules: [
					{
						host: 'abc-123.sandbox.example.com',
						http: {
							paths: [
								{ backend: { service: { name: 'sabc-123-service', port: { number: 2718 } } } },
							],
						},
					},
				],
			},
		});
	});

	it('waits for the Service the runner creates after the sandbox is running', async () => {
		let polls = 0;
		const { api, calls } = fakeApi({
			services: () => {
				polls++;
				return polls < 3 ? { items: [] } : { items: [{ metadata: { name: 'svc', uid: 'u' } }] };
			},
		});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
			retries: 5,
			retryDelayMs: 1,
		});
		await publisher.publish(target);
		expect(calls.filter((c) => c.method === 'GET')).toHaveLength(3);
		expect(calls.some((c) => c.method === 'POST')).toBe(true);
	});

	it('fails when the Service never appears', async () => {
		const { api } = fakeApi({});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
			retries: 1,
			retryDelayMs: 1,
		});
		await expect(publisher.publish(target)).rejects.toThrow(/no Service for sandbox/);
	});

	it('rejects a sandbox id that is not a bare DNS label (path/name injection guard)', async () => {
		const { api, calls } = fakeApi({});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
		});
		await expect(publisher.publish({ ...target, sandboxId: '../other-ns/evil' })).rejects.toThrow(
			/unexpected sandbox id shape/,
		);
		await expect(publisher.remove('kernel-x/../../y')).rejects.toThrow(
			/unexpected sandbox id shape/,
		);
		expect(calls).toHaveLength(0);
	});

	it('fails loudly when the sandbox label matches more than one Service', async () => {
		const { api } = fakeApi({
			services: () => ({
				items: [
					{ metadata: { name: 'svc-a', uid: 'uid-a' } },
					{ metadata: { name: 'svc-b', uid: 'uid-b' } },
				],
			}),
		});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
		});
		await expect(publisher.publish(target)).rejects.toThrow(/expected one Service/);
	});

	it('publishes one Ingress per port and removes them by label', async () => {
		const { api, calls } = fakeApi({
			services: () => ({ items: [{ metadata: { name: 'svc', uid: 'u' } }] }),
		});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
		});
		await publisher.publish({ ...target, port: 2718, host: 'abc-123-2718.sandbox.example.com' });
		await publisher.publish({ ...target, port: 8443, host: 'abc-123-8443.sandbox.example.com' });
		const posts = calls.filter((c) => c.method === 'POST');
		expect(posts.map((c) => (c.body as { metadata: { name: string } }).metadata.name)).toEqual([
			'kernel-abc-123-2718',
			'kernel-abc-123-8443',
		]);
		await publisher.remove('abc-123');
		const del = calls.find((c) => c.method === 'DELETE');
		expect(del?.path).toBe(
			`/apis/networking.k8s.io/v1/namespaces/org-ns/ingresses?labelSelector=${encodeURIComponent(
				'sandbox.coreweave.com/sandbox-id=abc-123',
			)}`,
		);
	});

	it('treats an existing Ingress as published and a missing one as removed', async () => {
		const { api } = fakeApi({
			services: () => ({ items: [{ metadata: { name: 'svc', uid: 'u' } }] }),
			ingressStatus: 409,
			deleteStatus: 404,
		});
		const publisher = createKernelIngressPublisher({
			namespace: 'org-ns',
			ingressClassName: 'traefik',
			api,
		});
		await expect(publisher.publish(target)).resolves.toBeUndefined();
		await expect(publisher.remove('abc-123')).resolves.toBeUndefined();
	});
});
