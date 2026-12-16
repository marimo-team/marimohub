import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KubeConfig } from '@kubernetes/client-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotebookId, ProjectId, SandboxId } from '@marimo-hub/core/ids';
import { createK8sClient } from './client';
import { KubernetesCompute } from './index';
import { parsePodTemplate, validatePodTemplate } from './podTemplate';
import { projectedToken } from './podTemplate.testUtils';
import { MANAGED_BY_LABEL, MANAGED_BY_VALUE, SANDBOX_ID_ANNOTATION } from './shared';
import type { EnsureSandboxOptions } from './shared';

const options: EnsureSandboxOptions = {
	name: 'mh-transport',
	namespace: 'kernels',
	sandboxId: 'sb-transport' as SandboxId,
	image: 'runtime:v1',
	ports: [{ port: 2718, host: '' }],
};

describe('Kubernetes SDK HTTP transport', () => {
	let server: Server | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolve, reject) =>
				server!.close((error) => (error ? reject(error) : resolve())),
			);
			server = undefined;
		}
	});

	async function serve(handler: RequestListener) {
		server = createServer(handler);
		await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
		const address = server.address() as AddressInfo;
		vi.stubEnv('KUBERNETES_SERVICE_HOST', '127.0.0.1');
		vi.stubEnv('KUBERNETES_SERVICE_PORT', String(address.port));
		vi.spyOn(KubeConfig.prototype, 'loadFromClusterAndUser').mockImplementation(
			function (this: KubeConfig) {
				this.loadFromOptions({
					clusters: [
						{ name: 'test', server: `http://127.0.0.1:${address.port}`, skipTLSVerify: true },
					],
					users: [{ name: 'test' }],
					contexts: [{ name: 'test', cluster: 'test', user: 'test' }],
					currentContext: 'test',
				});
			},
		);
		vi.spyOn(KubeConfig.prototype, 'loadFromDefault').mockImplementation(() => {
			throw new Error('Tests must not read local kubeconfig');
		});
		return createK8sClient({ namespace: 'kernels' });
	}

	async function cluster(podStatus = 201, existingPod?: object, podReadStatus?: number) {
		const requests: { path: string; body: unknown }[] = [];
		const reads: string[] = [];
		const client = await serve((request, response) => {
			if (request.method === 'GET') {
				reads.push(request.url!);
				const found =
					existingPod !== undefined &&
					request.url!.includes('/pods/') &&
					(podStatus !== 409 || requests.some((r) => r.path.endsWith('/pods')));
				const status = request.url!.includes('/pods/')
					? (podReadStatus ?? (found ? 200 : 404))
					: 404;
				response.writeHead(status, { 'content-type': 'application/json' });
				response.end(
					JSON.stringify(
						found
							? existingPod
							: {
									apiVersion: 'v1',
									kind: 'Status',
									status: 'Failure',
									code: status,
									reason: status === 404 ? 'NotFound' : 'ReadFailed',
								},
					),
				);
				return;
			}
			let body = '';
			request.setEncoding('utf8');
			request.on('data', (chunk: string) => {
				body += chunk;
			});
			request.on('end', () => {
				const parsedBody: unknown = JSON.parse(body);
				requests.push({ path: request.url!, body: parsedBody });
				const status = request.url!.endsWith('/pods') ? podStatus : 201;
				response.writeHead(status, { 'content-type': 'application/json' });
				response.end(
					JSON.stringify(
						status === 201
							? parsedBody
							: {
									apiVersion: 'v1',
									kind: 'Status',
									status: 'Failure',
									code: status,
									message: 'Pod rejected by test API',
									reason: status === 409 ? 'AlreadyExists' : 'Invalid',
								},
					),
				);
			});
		});
		return { client, requests, reads };
	}

	it('preserves projected tokens, false security settings, and octal modes on the wire', async () => {
		const { client, requests } = await cluster();
		const podTemplate = parsePodTemplate(projectedToken);
		await expect(client.ensure({ ...options, podTemplate })).resolves.toEqual({ createdPod: true });
		expect(requests).toHaveLength(2);
		expect(requests.find((r) => r.path.endsWith('/pods'))?.body).toMatchObject(podTemplate);
		expect(requests.find((r) => r.path.endsWith('/services'))?.body).toMatchObject({
			spec: { selector: { 'marimohub.io/sandbox-name': options.name } },
		});
	});

	it('exposes the SDK dropping unfamiliar Pod and container fields after local validation', async () => {
		const { client, requests } = await cluster();
		const podTemplate = validatePodTemplate({
			spec: {
				futurePodOption: { enabled: true },
				containers: [{ name: 'marimo', futureContainerOption: { enabled: true } }],
			},
		});
		await client.ensure({ ...options, podTemplate });
		const body = requests.find((r) => r.path.endsWith('/pods'))?.body;
		expect(body).toMatchObject({ spec: { containers: [{ name: 'marimo', image: 'runtime:v1' }] } });
		// Characterize the SDK limitation until pod submission preserves raw JSON.
		expect(JSON.stringify(body)).not.toContain('futurePodOption');
		expect(JSON.stringify(body)).not.toContain('futureContainerOption');
		expect(JSON.stringify(podTemplate)).toContain('futurePodOption');
		expect(JSON.stringify(podTemplate)).toContain('futureContainerOption');
	});

	it.each([400, 403, 422, 429, 500, 503])(
		'propagates API rejection %i without treating the Pod as created',
		async (code) => {
			const { client, requests } = await cluster(code);
			await expect(
				client.ensure({ ...options, podTemplate: { spec: { serviceAccountName: 'missing' } } }),
			).rejects.toMatchObject({ code });
			expect(requests.map((r) => r.path)).toEqual(['/api/v1/namespaces/kernels/pods']);
		},
	);

	it.each([401, 403, 409, 429, 500, 503])(
		'propagates Pod read failure %i without attempting a Pod create',
		async (code) => {
			const { client, requests, reads } = await cluster(201, undefined, code);
			await expect(client.ensure(options)).rejects.toMatchObject({ code });
			expect(reads).toContain(`/api/v1/namespaces/kernels/pods/${options.name}`);
			expect(requests).toEqual([]);
		},
	);

	const ownedPod = (metadata: object = {}) => ({
		apiVersion: 'v1',
		kind: 'Pod',
		metadata: {
			name: options.name,
			namespace: 'kernels',
			labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
			annotations: { [SANDBOX_ID_ANNOTATION]: options.sandboxId },
			...metadata,
		},
	});

	const notebook = {
		projectId: 'proj-aaaaaaaaaaaaaaaa' as ProjectId,
		notebookId: 'nb-aaaaaaaaaaaaaaaa' as NotebookId,
		title: '📚',
	};

	it.each([
		['GET', 404],
		['PATCH', 403],
		['PATCH', 422],
	] as const)('stops after %s returns %i during a warm claim update', async (method, code) => {
		const requests: { method?: string; contentType?: string }[] = [];
		const client = await serve((req, res) => {
			requests.push({ method: req.method, contentType: req.headers['content-type'] });
			const status = req.method === method ? code : 200;
			res.writeHead(status, { 'content-type': 'application/json' });
			res.end(
				JSON.stringify(
					status === 200
						? ownedPod({ uid: 'pod-uid', resourceVersion: '7' })
						: { kind: 'Status', status: 'Failure', code },
				),
			);
		});
		await expect(
			client.setNotebookIdentity(
				options.name,
				options.sandboxId,
				'pod-uid',
				notebook,
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code });
		expect(requests.map((r) => r.method)).toEqual(method === 'GET' ? ['GET'] : ['GET', 'PATCH']);
		if (method === 'PATCH') expect(requests[1].contentType).toBe('application/json-patch+json');
	});

	it.each(['GET', 'PATCH'])(
		'aborting a stalled %s closes the underlying request',
		async (method) => {
			const waiting = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			const client = await serve((req, res) => {
				if (req.method === method) {
					res.once('close', closed.resolve);
					waiting.resolve();
					return;
				}
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify(ownedPod({ uid: 'pod-uid', resourceVersion: '7' })));
			});
			const controller = new AbortController();
			const update = client.setNotebookIdentity(
				options.name,
				options.sandboxId,
				'pod-uid',
				notebook,
				controller.signal,
			);
			await waiting.promise;
			controller.abort();
			await expect(update).rejects.toMatchObject({ name: 'AbortError' });
			await closed.promise;
		},
	);

	it('treats an existing owned Pod as a reconnect without sending a create', async () => {
		const { client, requests, reads } = await cluster(201, ownedPod());
		await expect(
			client.ensure({ ...options, podTemplate: { spec: { serviceAccountName: 'new-account' } } }),
		).resolves.toEqual({ createdPod: false });
		expect(reads).toContain(`/api/v1/namespaces/kernels/pods/${options.name}`);
		expect(requests.map((r) => r.path)).toEqual(['/api/v1/namespaces/kernels/services']);
	});

	it.each([
		['an unmanaged Pod', { labels: {} }, /does not belong to sandbox/],
		[
			"another sandbox's Pod",
			{
				labels: { [MANAGED_BY_LABEL]: MANAGED_BY_VALUE },
				annotations: { [SANDBOX_ID_ANNOTATION]: 'sb-other' },
			},
			/does not belong to sandbox/,
		],
		['a terminating Pod', { deletionTimestamp: '2026-11-18T00:00:00Z' }, /no longer running/],
	])('refuses to reuse %s', async (_name, metadata, message) => {
		const { client, requests } = await cluster(201, ownedPod(metadata));
		await expect(client.ensure(options)).rejects.toThrow(message);
		expect(requests).toEqual([]);
	});

	it('rejects warm reconnects while a terminating Pod still reports Running', async () => {
		const { client, requests } = await cluster(201, {
			...ownedPod({ deletionTimestamp: '2026-11-18T00:00:00Z' }),
			status: { phase: 'Running' },
		});
		const sandbox = new KubernetesCompute({ namespace: options.namespace }, client).connectExisting(
			options.sandboxId,
		);
		await expect(sandbox.ready!()).rejects.toThrow(/no longer running/);
		expect(requests).toEqual([]);
	});

	it('treats a create that loses the race to another writer as a reconnect', async () => {
		const { client, requests } = await cluster(409, ownedPod());
		await expect(
			client.ensure({ ...options, podTemplate: { spec: { serviceAccountName: 'new-account' } } }),
		).resolves.toEqual({ createdPod: false });
		expect(requests.map((r) => r.path).sort()).toEqual([
			'/api/v1/namespaces/kernels/pods',
			'/api/v1/namespaces/kernels/services',
		]);
	});

	it('makes no HTTP requests when template validation fails', async () => {
		const { client, requests } = await cluster();
		await expect(
			client.ensure({
				...options,
				podTemplate: { metadata: { labels: { 'marimohub.io/sandbox-name': 'other' } } },
			}),
		).rejects.toThrow(/reserved management, selector, or notebook identity/);
		expect(requests).toEqual([]);
		expect(KubeConfig.prototype.loadFromClusterAndUser).not.toHaveBeenCalled();
	});
});
