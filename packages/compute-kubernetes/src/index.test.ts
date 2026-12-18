import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NOT_A_DIRECTORY_EXIT_CODE,
	NOT_A_DIRECTORY_MARKER,
	MAX_WRITE_BATCH_FILES,
	shellQuote,
	WRITE_BATCH_COMMAND,
} from '@marimo-hub/compute-commons';
import { Millis } from '@marimo-hub/core/duration';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { NotebookId, ProjectId, SandboxId } from '@marimo-hub/core/ids';
import { listFilesFailure } from '@marimo-hub/core/ports/sandbox';
import {
	computeContract,
	isContractNonDirectoryFindCommand,
	scriptContractLaunch,
} from '@marimo-hub/core/testing/compute-contract';
import type { ContractLaunchScript } from '@marimo-hub/core/testing/compute-contract';
import {
	expectExecResult,
	expectFileResult,
	expectListFilesResult,
} from '@marimo-hub/core/testing/result-assertions';
import {
	KubernetesCompute,
	kubernetesProfileResources,
	schedulingValidator,
	parseImagePullMs,
	resourceName,
} from './index';
import type {
	EnsureSandboxOptions,
	K8sClient,
	K8sExecOptions,
	K8sExecResult,
	K8sPodPhaseInfo,
	KubernetesConfig,
} from './index';
import { MANAGED_BY_VALUE } from './shared';

/**
 * Tests for the native Kubernetes compute adapter.
 *
 * Hermetic: an in-memory fake `K8sClient` is injected via the constructor (no
 * cluster, no kubeconfig), the analogue of the CoreWeave adapter's fake SDK
 * client. The fake keeps a registry of Pods keyed by their resource name so
 * reconnect / list / delete behave realistically, and an `execImpl` hook lets a
 * test script the in-pod command results (PID echo, port probe, file reads).
 */

const SANDBOX_ID = 'sb-abc' as SandboxId;
const NAME = 'mh-sb-abc';

const baseConfig: KubernetesConfig = {
	image: 'my-image',
	hostname: 'hub.example.com',
	ingressTlsMode: 'controller-default',
	podReadyTimeout: Millis.seconds(2),
};

type ExecImpl = (command: string[], stdin?: string | Uint8Array) => K8sExecResult | undefined;

/** Swallow the adapter's structured `k8s_ensure` log lines; tests read the spy. */
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	warnSpy.mockRestore();
});

function makeWorld(opts?: {
	execImpl?: ExecImpl;
	phase?: string;
	schedulingFailure?: string;
	bootInfo?: Omit<K8sPodPhaseInfo, 'phase'>;
	imagePullMessage?: string;
}) {
	const ensured: EnsureSandboxOptions[] = [];
	const deleted: string[] = [];
	const deleteIngress: boolean[] = [];
	const execCalls: {
		name: string;
		command: string[];
		stdin?: string | Uint8Array;
		options?: K8sExecOptions;
	}[] = [];
	const pods = new Map<
		string,
		{ sandboxId: SandboxId; phase: string; managedBy?: string; uid?: string }
	>();

	const client: K8sClient = {
		ensureControlSecret: vi.fn(),
		setNotebookIdentity: vi.fn(),
		reconcileRoutes: vi.fn(async () => {}),
		ensure: async (o) => {
			ensured.push(o);
			const createdPod = !pods.has(o.name);
			if (createdPod)
				pods.set(o.name, {
					sandboxId: o.sandboxId,
					phase: opts?.phase ?? 'Running',
					managedBy: MANAGED_BY_VALUE,
					uid: 'pod-uid',
				});
			return { createdPod };
		},
		getPhase: async (name) => {
			const p = pods.get(name);
			return p ? { ...p, ...opts?.bootInfo } : undefined;
		},
		getSchedulingFailure: async () => opts?.schedulingFailure,
		getImagePullMessage: async () => opts?.imagePullMessage,
		exec: async (name, command, stdin, options) => {
			execCalls.push({ name, command, stdin, options });
			return opts?.execImpl?.(command, stdin) ?? { stdout: '', stderr: '', exitCode: 0 };
		},
		delete: async (name, options) => {
			deleted.push(name);
			deleteIngress.push(options.ingress);
			pods.delete(name);
		},
		list: async () =>
			[...pods.values()].map((p) => ({
				sandboxId: p.sandboxId,
				phase: p.phase,
				createdAt: '2020-01-01T00:00:00.000Z',
			})),
	};

	const setPhase = (name: string, phase: string) => {
		const p = pods.get(name);
		if (p) p.phase = phase;
	};

	return { client, ensured, deleted, deleteIngress, execCalls, pods, setPhase };
}

function makeCompute(world: ReturnType<typeof makeWorld>, config: KubernetesConfig = baseConfig) {
	return new KubernetesCompute(config, world.client);
}

/** The actual command string the adapter wraps in `['sh','-c', …]`. */
const shCmd = (call: { command: string[] }) => call.command[2];

describe('parseImagePullMs', () => {
	it('parses the kubelet Pulled message Go durations', () => {
		expect(
			parseImagePullMs('Successfully pulled image "x" in 588ms (588ms including waiting)'),
		).toBe(588);
		expect(parseImagePullMs('Successfully pulled image "x" in 2.096s (…)')).toBe(2096);
		expect(parseImagePullMs('Successfully pulled image "x" in 1m2.5s (…)')).toBe(62_500);
	});

	it('maps a cached image to 0 and unknown wording to undefined', () => {
		expect(parseImagePullMs('Container image "x" already present on machine')).toBe(0);
		expect(parseImagePullMs(undefined)).toBeUndefined();
		expect(parseImagePullMs('some future kubelet wording')).toBeUndefined();
	});
});

describe('resourceName', () => {
	it('derives a DNS-1123-safe name prefixed with mh-', () => {
		expect(resourceName('sb-abc' as SandboxId)).toBe('mh-sb-abc');
		expect(resourceName('SB_ABC.123' as SandboxId)).toBe('mh-sb-abc-123');
	});
});

describe('KubernetesCompute', () => {
	it('requires the public URL scheme to match ingress TLS', () => {
		const world = makeWorld();
		expect(() =>
			makeCompute(world, {
				...baseConfig,
				hostname: undefined,
				ingressTlsMode: 'disabled',
			}),
		).not.toThrow();
		expect(() => makeCompute(world, { ...baseConfig, ingressTlsMode: 'disabled' })).toThrow(
			/requires an http:\/\//,
		);
		expect(() =>
			makeCompute(world, {
				...baseConfig,
				hostnameTemplate: 'http://{id}.{host}',
			}),
		).toThrow(/requires an https:\/\//);
		expect(() =>
			makeCompute(world, {
				...baseConfig,
				ingressTlsMode: 'disabled',
				hostnameTemplate: 'http://{id}.{host}',
			}),
		).not.toThrow();
		expect(() =>
			makeCompute(world, {
				...baseConfig,
				hostnameTemplate: 'HTTPS://{id}.{host}',
			}),
		).not.toThrow();
		expect(() =>
			makeCompute(world, {
				...baseConfig,
				ingressTlsMode: 'disabled',
				hostnameTemplate: 'HTTP://{id}.{host}',
			}),
		).not.toThrow();
	});

	it.each([
		'https://{id}.{host}:{port}',
		'https://{id}-{port}.{host}:8443',
		'https://{id}-{port}.{host}:443',
	])('rejects an authority port in a subdomain template: %s', (hostnameTemplate) => {
		const world = makeWorld();
		for (const surfacePorts of [[], [8443]]) {
			expect(() => makeCompute(world, { ...baseConfig, surfacePorts, hostnameTemplate })).toThrow(
				/authority port/,
			);
		}
	});

	describe('secondary surface ports', () => {
		it('advertises multiPort exactly when surface ports are configured', () => {
			const world = makeWorld();
			expect(makeCompute(world, baseConfig).capabilities).toEqual({ multiPort: false });
			expect(makeCompute(world, { ...baseConfig, surfacePorts: [8443] }).capabilities).toEqual({
				multiPort: true,
			});
		});

		it('rejects a subdomain template whose ports share one Ingress host', () => {
			const world = makeWorld();
			// {port} absent from the host, and {port} only in the path, both collide.
			for (const hostnameTemplate of ['https://{id}.{host}', 'https://{id}.{host}/{port}']) {
				expect(() =>
					makeCompute(world, { ...baseConfig, surfacePorts: [8443], hostnameTemplate }),
				).toThrow(/distinct destination/);
			}
		});

		it('rejects a proxy template with a hardcoded port when surfaces are set', () => {
			const world = makeWorld();
			expect(() =>
				makeCompute(world, {
					...baseConfig,
					exposureMode: 'proxy',
					surfacePorts: [8443],
					hostnameTemplate: 'http://mh-{id}.ns.svc.cluster.local:2718',
				}),
			).toThrow(/distinct destination/);
		});

		it('accepts the proxy default template, which carries {port} per destination', () => {
			const world = makeWorld();
			expect(() =>
				makeCompute(world, { ...baseConfig, exposureMode: 'proxy', surfacePorts: [8443] }),
			).not.toThrow();
		});

		it('reserves each surface port with its own per-port Ingress host', async () => {
			const world = makeWorld();
			await makeCompute(world, { ...baseConfig, surfacePorts: [8443] })
				.create(SANDBOX_ID)
				.exec('true');
			expect(world.ensured[0].ports).toEqual([
				{ port: 2718, host: 'sb-abc-2718.hub.example.com' },
				{ port: 8443, host: 'sb-abc-8443.hub.example.com' },
			]);
		});

		it('exposes distinct URLs per port and honours the port argument', async () => {
			const world = makeWorld();
			const inst = makeCompute(world, { ...baseConfig, surfacePorts: [8443] }).create(SANDBOX_ID);
			const kernel = await inst.exposePort(2718, { hostname: 'hub.example.com' });
			const surface = await inst.exposePort(8443, { hostname: 'hub.example.com' });
			expect(kernel.url).toBe('https://sb-abc-2718.hub.example.com');
			expect(surface.url).toBe('https://sb-abc-8443.hub.example.com');
			expect(kernel.url).not.toBe(surface.url);
		});

		it('exposes a surface port on the in-cluster Service in proxy mode', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world, {
				...baseConfig,
				exposureMode: 'proxy',
				namespace: 'marimo-sandboxes',
				surfacePorts: [8443],
			})
				.create(SANDBOX_ID)
				.exposePort(8443, { hostname: 'hub.example.com' });
			expect(url).toBe('http://mh-sb-abc.marimo-sandboxes.svc.cluster.local:8443');
		});
	});

	describe('exec()', () => {
		it('runs user commands in a login shell (profile-provided PATH keeps working)', async () => {
			const world = makeWorld();
			const result = await makeCompute(world).create(SANDBOX_ID).exec('echo hi');
			expectExecResult(result, { success: true, stdout: '', stderr: '' });
			expect(world.execCalls.at(-1)).toMatchObject({
				name: NAME,
				command: ['sh', '-lc', 'echo hi'],
			});
		});

		it('reports success=false on a non-zero exit', async () => {
			const world = makeWorld({
				execImpl: () => ({ stdout: '', stderr: 'boom', exitCode: 1 }),
			});
			const result = await makeCompute(world).create(SANDBOX_ID).exec('bad');
			expectExecResult(result, { success: false, stderr: 'boom' });
		});

		it('runs the timeout supervisor in the login shell and passes the client deadline', async () => {
			const world = makeWorld();

			await makeCompute(world).create(SANDBOX_ID).exec('uv sync', { timeout: 300_000 });

			expect(world.execCalls.at(-1)?.options).toEqual({ timeout: 300_000 });
			const command = world.execCalls.at(-1)?.command;
			expect(command?.slice(0, 2)).toEqual(['sh', '-lc']);
			expect(command?.[2]).toContain('exec python3 -I -c ');
			expect(command?.[2]).toContain('os.killpg(process.pid, signal.SIGKILL)');
			expect(command?.[2]).toContain(`${shellQuote('299900')} ${shellQuote('uv sync')}`);
		});

		it('quotes hostile command text passed to the timeout supervisor', async () => {
			const world = makeWorld();
			const hostile = `printf '%s' "$(id)"; touch /tmp/escaped; echo \`whoami\``;

			await makeCompute(world).create(SANDBOX_ID).exec(hostile, { timeout: 5000 });

			const command = world.execCalls.at(-1)?.command;
			expect(command?.slice(0, 2)).toEqual(['sh', '-lc']);
			expect(command?.[2]).toContain(`${shellQuote('4900')} ${shellQuote(hostile)}`);
		});
	});

	describe('execInput()', () => {
		it('uses a login shell for python while leaving session env unflushed', async () => {
			const world = makeWorld();
			const instance = makeCompute(world).create(SANDBOX_ID);
			await instance.setEnvVars({ TOKEN: 'session-secret' });
			const input = new TextEncoder().encode('{"content":"données"}');
			const result = await instance.execInput!('python3 -I -c installer -', input, {
				timeout: 10_000,
				maxOutputBytes: 4096,
			});
			expectExecResult(result, { success: true, stdout: '', stderr: '' });
			expect(world.execCalls).toHaveLength(1);
			const call = world.execCalls[0];
			expect(call.command.slice(0, 2)).toEqual(['sh', '-lc']);
			expect(call.command[2]).toContain(shellQuote('python3 -I -c installer -'));
			expect(call.command[2]).not.toContain('session-secret');
			expect(call.stdin).toBe(input);
			expect(call.options).toEqual({ timeout: 10_000, maxOutputBytes: 4096 });
		});
	});

	describe('lazy ensure()', () => {
		it('validates placement before contacting the cluster and forwards approved metadata', async () => {
			const world = makeWorld();
			const compute = makeCompute(world, {
				...baseConfig,
				validateSchedulingMetadata: schedulingValidator(
					'{"labels":{"queue":["batch"]}}',
					baseConfig,
				),
			});
			expect(() =>
				compute.create(SANDBOX_ID, { schedulingMetadata: { labels: { queue: 'admin' } } }),
			).toThrow(/Unapproved/);
			expect(world.ensured).toHaveLength(0);
			const schedulingMetadata = { labels: { queue: 'batch' } };
			const instance = compute.create(SANDBOX_ID, { schedulingMetadata });
			schedulingMetadata.labels.queue = 'admin';
			await instance.ready!();
			expect(world.ensured[0].schedulingMetadata).toEqual({ labels: { queue: 'batch' } });
		});

		it('forwards notebook identity at creation and reconnects without it', async () => {
			const world = makeWorld();
			const compute = makeCompute(world);
			const notebook = {
				projectId: 'proj-aaaaaaaaaaaaaaaa' as ProjectId,
				notebookId: 'nb-aaaaaaaaaaaaaaaa' as NotebookId,
				title: `Example notebook — Δ / ${'x'.repeat(70)}`,
			};
			await compute.create(SANDBOX_ID, { notebook }).ready!();
			expect(world.ensured[0].notebook).toEqual(notebook);
			const claimed = compute.connectExisting(SANDBOX_ID);
			await claimed.ready!();
			const signal = new AbortController().signal;
			await claimed.setNotebookIdentity!(notebook, signal);
			expect(world.client.setNotebookIdentity).toHaveBeenCalledExactlyOnceWith(
				NAME,
				SANDBOX_ID,
				'pod-uid',
				notebook,
				signal,
			);
			expect(world.ensured).toHaveLength(1);
			await compute.connectExisting(SANDBOX_ID).destroy();
			expect(world.deleted).toEqual([NAME]);
		});

		it('validates programmatic templates before creating a sandbox', () => {
			const world = makeWorld();
			expect(() =>
				makeCompute(world, {
					...baseConfig,
					podTemplate: {
						spec: { containers: [{ name: 'wrong' }] },
					} as unknown as KubernetesConfig['podTemplate'],
				}),
			).toThrow(/spec.containers.0.name/);
			expect(world.ensured).toHaveLength(0);
		});

		it('keeps the startup template across sessions and profile overrides', async () => {
			const world = makeWorld();
			const podTemplate: NonNullable<KubernetesConfig['podTemplate']> = {
				spec: {
					serviceAccountName: 'fabric',
					containers: [
						{ name: 'marimo', env: [{ name: 'FABRIC_URL', value: 'https://fabric.example.com' }] },
					],
				},
			};
			const original = structuredClone(podTemplate);
			const compute = makeCompute(world, { ...baseConfig, podTemplate });
			podTemplate.spec!.containers![0].env![0].value = 'changed-after-startup';
			await compute
				.create(SANDBOX_ID, { image: 'profile-image', resources: { cpu: 2 } })
				.exec('true');
			await compute.create('sb-second' as SandboxId).exec('true');
			expect(world.ensured).toHaveLength(2);
			expect(world.ensured[0]).toMatchObject({
				podTemplate: original,
				image: 'profile-image',
				resources: { cpu: '2000m', profileLimits: { cpu: true } },
			});
			expect(world.ensured[1]).toMatchObject({ podTemplate: original, image: baseConfig.image });
		});

		it('materialises the Pod with our name, image, port, and ingress host', async () => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID).exec('true');
			expect(world.ensured).toHaveLength(1);
			const o = world.ensured[0];
			expect(o).toMatchObject({
				name: NAME,
				sandboxId: SANDBOX_ID,
				image: 'my-image',
				namespace: 'default',
				ports: [{ port: 2718, host: 'sb-abc.hub.example.com' }],
			});
		});

		it('ensures once across repeated calls on the same instance', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('a');
			await inst.exec('b');
			expect(world.ensured).toHaveLength(1);
		});

		it('shares pod creation and readiness across concurrent first uses', async () => {
			const world = makeWorld();
			const created = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const ensure = world.client.ensure;
			world.client.ensure = async (options) => {
				const result = await ensure(options);
				created.resolve();
				await release.promise;
				return result;
			};
			const phase = vi.spyOn(world.client, 'getPhase');
			const inst = makeCompute(world).create(SANDBOX_ID);
			const pending = Promise.all([
				inst.ready!(),
				inst.exec('a'),
				inst.writeFiles([{ path: '/workspace/b', content: 'b' }]),
			]);
			await created.promise;
			expect(world.ensured).toHaveLength(1);
			expect(world.execCalls).toHaveLength(0);
			release.resolve();
			await pending;
			expect(world.ensured).toHaveLength(1);
			expect(phase).toHaveBeenCalledTimes(2);
			expect(world.execCalls).toHaveLength(2);
		});

		it.each([{ managedBy: 'another-controller' }, { sandboxId: 'another-sandbox' as SandboxId }])(
			'refuses exec if Pod ownership changes before readiness %j',
			async (ownership) => {
				const world = makeWorld({ bootInfo: ownership });
				await expect(makeCompute(world).create(SANDBOX_ID).exec('true')).rejects.toThrow(
					/does not belong/,
				);
				expect(world.execCalls).toEqual([]);
			},
		);

		it('refuses a replacement between Pod admission and the first boot poll', async () => {
			const world = makeWorld();
			vi.spyOn(world.client, 'ensure').mockResolvedValueOnce({ createdPod: true, uid: 'original' });
			vi.spyOn(world.client, 'getPhase').mockResolvedValueOnce({
				managedBy: MANAGED_BY_VALUE,
				sandboxId: SANDBOX_ID,
				uid: 'replacement',
				phase: 'Running',
			});
			await expect(makeCompute(world).create(SANDBOX_ID).exec('true')).rejects.toThrow(/replaced/);
			expect(world.execCalls).toEqual([]);
		});

		it('retries a failed shared creation on the next use', async () => {
			const world = makeWorld();
			const ensure = vi.spyOn(world.client, 'ensure');
			ensure.mockRejectedValueOnce(new Error('API unavailable'));
			const inst = makeCompute(world).create(SANDBOX_ID);
			const results = await Promise.allSettled([inst.ready!(), inst.exec('a')]);
			expect(results).toEqual([
				{ status: 'rejected', reason: new Error('API unavailable') },
				{ status: 'rejected', reason: new Error('API unavailable') },
			]);
			expect(ensure).toHaveBeenCalledOnce();
			expect(world.execCalls).toHaveLength(0);
			await inst.exec('b');
			expect(ensure).toHaveBeenCalledTimes(2);
			expect(world.execCalls).toHaveLength(1);
		});

		it('retries readiness after a shared pod-status read fails', async () => {
			const world = makeWorld();
			const phase = vi.spyOn(world.client, 'getPhase');
			phase.mockRejectedValueOnce(new Error('status unavailable'));
			const inst = makeCompute(world).create(SANDBOX_ID);
			const results = await Promise.allSettled([inst.ready!(), inst.exec('a')]);
			expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
			expect(phase).toHaveBeenCalledOnce();
			expect(world.execCalls).toHaveLength(0);
			await inst.exec('b');
			expect(world.ensured).toHaveLength(2);
			expect(world.pods.size).toBe(1);
			expect(world.execCalls).toHaveLength(1);
		});

		it('does not hold later callers behind post-boot diagnostics', async () => {
			const world = makeWorld();
			const pullRead = Promise.withResolvers<void>();
			const pullMessage = Promise.withResolvers<string | undefined>();
			world.client.getImagePullMessage = () => {
				pullRead.resolve();
				return pullMessage.promise;
			};
			const sandbox = makeCompute(world).create(SANDBOX_ID);
			let firstSettled = false;
			const first = sandbox.exec('first').finally(() => {
				firstSettled = true;
			});
			await pullRead.promise;

			await sandbox.exec('second');

			expect(firstSettled).toBe(false);
			expect(world.execCalls.map(shCmd)).toEqual(['second']);
			pullMessage.resolve(undefined);
			await first;
		});

		it('a re-resolved instance operates on the same Pod name', async () => {
			const world = makeWorld();
			const compute = makeCompute(world);
			await compute.create(SANDBOX_ID).exec('true');
			// A fresh instance (as the API does for teardown) targets the same Pod.
			await compute
				.create(SANDBOX_ID)
				.writeFiles([{ path: '/workspace/notebook.py', content: 'x=1' }]);
			expect(world.execCalls.every((c) => c.name === NAME)).toBe(true);
		});

		it('a per-create image override replaces the configured Pod image', async () => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID, { image: 'override-image' }).exec('true');
			expect(world.ensured[0]).toMatchObject({ image: 'override-image' });
		});

		it('passes deployment settings through to the client', async () => {
			const world = makeWorld();
			await makeCompute(world, {
				...baseConfig,
				ingressAnnotations: { 'route.openshift.io/termination': 'edge' },
				ingressTlsMode: 'controller-default',
				serviceAccountName: 'marimo-kernel',
				imagePullSecret: 'regcred',
				imagePullPolicy: 'Always',
				resources: { cpu: '2', memory: '4Gi', gpu: '1' },
				extraLabels: { team: 'data' },
				runAsUser: 1000,
			})
				.create(SANDBOX_ID)
				.exec('true');
			expect(world.ensured[0]).toMatchObject({
				ingressAnnotations: { 'route.openshift.io/termination': 'edge' },
				ingressTlsMode: 'controller-default',
				serviceAccountName: 'marimo-kernel',
				imagePullSecret: 'regcred',
				imagePullPolicy: 'Always',
				resources: { cpu: '2', memory: '4Gi', gpu: '1' },
				extraLabels: { team: 'data' },
				runAsUser: 1000,
			});
		});

		it('maps profile resources to equal requests and limits', async () => {
			expect(kubernetesProfileResources({})).toBeUndefined();
			expect(kubernetesProfileResources({ cpu: 1.5, memoryBytes: 2 * 1024 ** 3 })).toEqual({
				cpu: '1500m',
				memory: '2048Mi',
				profileLimits: { cpu: true, memory: true },
			});
			expect(kubernetesProfileResources({ cpu: 1.2344 })).toEqual({
				cpu: '1235m',
				profileLimits: { cpu: true },
			});

			const world = makeWorld();
			await makeCompute(world)
				.create(SANDBOX_ID, {
					resources: { cpu: 1.5, memoryBytes: 2 * 1024 ** 3 },
				})
				.exec('true');
			expect(world.ensured[0].resources).toEqual({
				cpu: '1500m',
				memory: '2048Mi',
				profileLimits: { cpu: true, memory: true },
			});
		});

		it('limits only profile fields when overlaying legacy requests', async () => {
			const world = makeWorld();
			await makeCompute(world, {
				...baseConfig,
				resources: { cpu: '2', memory: '4Gi' },
			})
				.create(SANDBOX_ID, { resources: { memoryBytes: 1024 ** 3 } })
				.exec('true');
			expect(world.ensured[0].resources).toEqual({
				cpu: '2',
				memory: '1024Mi',
				profileLimits: { memory: true },
			});
		});

		it('throws immediately when the pod enters a terminal phase while becoming ready', async () => {
			const world = makeWorld({ phase: 'Failed' });

			await expect(makeCompute(world).create(SANDBOX_ID).exec('true')).rejects.toThrow(
				/entered terminal phase Failed/,
			);
		});

		it('times out when the Pod stays Pending (never reaches Running)', async () => {
			const world = makeWorld({ phase: 'Pending' });
			const compute = makeCompute(world, { ...baseConfig, podReadyTimeout: Millis.of(30) });
			await expect(compute.create(SANDBOX_ID).exec('true')).rejects.toThrow(
				/timed out waiting for pod .* to reach Running/,
			);
		});

		it('includes the scheduler rejection when a pending Pod times out', async () => {
			const world = makeWorld({
				phase: 'Pending',
				schedulingFailure: '0/3 nodes are available: 3 Insufficient cpu.',
			});
			const compute = makeCompute(world, { ...baseConfig, podReadyTimeout: Millis.of(30) });
			await expect(compute.create(SANDBOX_ID).exec('true')).rejects.toThrow(/Insufficient cpu/);
		});
	});

	describe('writeFile() / readFile()', () => {
		it.each(['transport', 'command'] as const)(
			'drains active transfers after a %s failure without scheduling more',
			async (failure) => {
				const world = makeWorld();
				const inst = makeCompute(world).create(SANDBOX_ID);
				await inst.ready!();
				const first = Promise.withResolvers<K8sExecResult>();
				const second = Promise.withResolvers<K8sExecResult>();
				const entered = Promise.withResolvers<void>();
				const exec = vi
					.spyOn(world.client, 'exec')
					.mockImplementationOnce(() => first.promise)
					.mockImplementationOnce(() => {
						entered.resolve();
						return second.promise;
					});
				const files = Array.from({ length: MAX_WRITE_BATCH_FILES * 3 }, (_, i) => ({
					path: `/workspace/${i}.py`,
					content: 'data',
				}));
				let settled = false;
				const write = inst.writeFiles(files);
				const rejected = expect(write).rejects.toThrow('connection reset');
				void write.then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				);
				await entered.promise;
				expect(exec).toHaveBeenCalledTimes(2);
				if (failure === 'transport') first.reject(new Error('connection reset'));
				else first.resolve({ stdout: '', stderr: 'connection reset', exitCode: 1 });
				try {
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(settled).toBe(false);
				} finally {
					second.resolve({ stdout: '', stderr: 'secondary error', exitCode: 1 });
					await rejected;
				}
				expect(exec).toHaveBeenCalledTimes(2);
				await inst.writeFiles(files.slice(0, 2));
				expect(exec).toHaveBeenCalledTimes(3);
			},
		);

		it('writes many small files in bounded batches through one exec per batch', async () => {
			const world = makeWorld();
			const files = Array.from({ length: MAX_WRITE_BATCH_FILES * 2 }, (_, i) => ({
				path: `/workspace/${i}.py`,
				content: `print(${i})`,
			}));
			await makeCompute(world).create(SANDBOX_ID).writeFiles(files);
			const writes = world.execCalls.filter((call) => call.stdin !== undefined);
			expect(writes).toHaveLength(2);
			for (const call of writes) {
				expect(shCmd(call)).toBe(WRITE_BATCH_COMMAND);
				expect(call.command[1]).toBe('-lc');
				expect(call.stdin).toBeInstanceOf(Uint8Array);
			}
		});

		it('does not create a pod for an empty file list', async () => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID).writeFiles([]);
			expect(world.ensured).toHaveLength(0);
			expect(world.execCalls).toHaveLength(0);
		});

		it('propagates a failed batch write', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2] === WRITE_BATCH_COMMAND
						? { stdout: '', stderr: 'permission denied', exitCode: 1 }
						: undefined,
			});
			await expect(
				makeCompute(world)
					.create(SANDBOX_ID)
					.writeFiles([
						{ path: '/workspace/one.py', content: 'one' },
						{ path: '/workspace/two.py', content: 'two' },
					]),
			).rejects.toThrow('writeFiles batch failed: permission denied');
		});

		it('writeFile pipes content via stdin and mkdir -p the parent dir', async () => {
			const world = makeWorld();
			await makeCompute(world)
				.create(SANDBOX_ID)
				.writeFiles([{ path: '/workspace/notebook.py', content: 'x=1' }]);
			const call = world.execCalls.at(-1)!;
			expect(call.stdin).toBe('x=1');
			expect(shCmd(call)).toContain("mkdir -p '/workspace'");
			expect(shCmd(call)).toContain("cat > '/workspace/notebook.py'");
			// Protocol command, NOT a login shell: profile stdout would corrupt the
			// exec result, and cat/mkdir need no profile PATH.
			expect(call.command[1]).toBe('-c');
		});

		it('readFile runs its cat in a non-login shell (profile stdout would corrupt content)', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].startsWith('cat -- ')
						? { stdout: 'print(1)', stderr: '', exitCode: 0 }
						: undefined,
			});
			await makeCompute(world).create(SANDBOX_ID).readFile('/workspace/notebook.py');
			const call = world.execCalls.find((c) => shCmd(c).startsWith('cat -- '))!;
			expect(call.command[1]).toBe('-c');
		});

		it('readFile returns file contents from the in-pod cat', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].startsWith('cat -- ')
						? { stdout: 'print(1)', stderr: '', exitCode: 0 }
						: undefined,
			});
			const res = await makeCompute(world).create(SANDBOX_ID).readFile('/workspace/notebook.py');
			expectFileResult(res, { success: true, content: 'print(1)', encoding: 'utf-8' });
		});

		it('readFile returns success:false when cat fails', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].startsWith('cat -- ') ? { stdout: '', stderr: 'missing', exitCode: 1 } : undefined,
			});
			const res = await makeCompute(world).create(SANDBOX_ID).readFile('/workspace/missing.py');

			expect(res).toEqual({
				success: false,
				content: '',
				error: { code: 'READ_FAILED' },
			});
		});

		it('writeFile streams a large file via stdin, never into the exec argv (ARG_MAX)', async () => {
			const world = makeWorld();
			const big = new Uint8Array(1024 * 1024).fill(65);
			await makeCompute(world)
				.create(SANDBOX_ID)
				.writeFiles([{ path: '/workspace/big.bin', content: big }]);
			const call = world.execCalls.at(-1)!;
			// The bytes ride stdin verbatim…
			expect(call.stdin).toBe(big);
			// …and the argv (mkdir && cat > path) never carries them.
			expect(shCmd(call).length).toBeLessThan(big.length);
		});

		it('writeFile throws when the in-pod write command fails', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].includes('cat >')
						? { stdout: '', stderr: 'permission denied', exitCode: 1 }
						: undefined,
			});

			await expect(
				makeCompute(world)
					.create(SANDBOX_ID)
					.writeFiles([{ path: '/workspace/notebook.py', content: 'x=1' }]),
			).rejects.toThrow(/permission denied/);
		});
	});

	it('does not execute with an incomplete environment and retries preparation after failure', async () => {
		let fail = true;
		const world = makeWorld({
			execImpl: (_cmd, stdin) =>
				stdin && fail ? { stdout: '', stderr: 'private token value', exitCode: 1 } : undefined,
		});
		const sb = makeCompute(world).create(SANDBOX_ID);
		await sb.setEnvVars({ TOKEN: 'private token value' });
		await expect(sb.exec('run-user-command')).rejects.toThrow(
			'Could not prepare sandbox environment',
		);
		expect(world.execCalls.some((call) => shCmd(call).includes('run-user-command'))).toBe(false);
		fail = false;
		await sb.exec('run-user-command');
		await sb.exec('second-user-command');
		expect(world.execCalls.filter((call) => call.stdin)).toHaveLength(2);
		expect(world.execCalls.flatMap((call) => call.command).join(' ')).not.toContain(
			'private token value',
		);
	});

	describe('listFiles()', () => {
		const findOutput = (lines: string[]) => `${lines.join('\0')}\0`;

		it('parses find output and filters hidden files', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].includes('find')
						? {
								stdout: findOutput([
									'f\t10\t/workspace/a.py',
									'd\t4096\t/workspace/sub',
									'l\t0\t/workspace/link',
									'f\t5\t/workspace/.hidden',
								]),
								stderr: '',
								exitCode: 0,
							}
						: undefined,
			});
			const res = await makeCompute(world).create(SANDBOX_ID).listFiles('/workspace');
			expectListFilesResult(res, {
				success: true,
				files: [
					{
						name: 'a.py',
						absolutePath: '/workspace/a.py',
						relativePath: 'a.py',
						type: 'file',
						size: 10,
					},
					{
						name: 'sub',
						absolutePath: '/workspace/sub',
						relativePath: 'sub',
						type: 'directory',
						size: 4096,
					},
					{
						name: 'link',
						absolutePath: '/workspace/link',
						relativePath: 'link',
						type: 'symlink',
						size: 0,
					},
				],
			});
		});

		it('includes hidden files when requested and omits maxdepth for recursive listings', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].includes('find')
						? { stdout: findOutput(['f\t5\t/workspace/.hidden']), stderr: '', exitCode: 0 }
						: undefined,
			});
			const res = await makeCompute(world)
				.create(SANDBOX_ID)
				.listFiles('/workspace', { recursive: true, includeHidden: true });
			expect(res.files.map((f) => f.name)).toEqual(['.hidden']);
			const find = world.execCalls.find((c) => shCmd(c).includes('find'))!;
			expect(shCmd(find)).not.toContain('-maxdepth 1');
		});

		it('returns success:false when find fails', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].includes('find') ? { stdout: '', stderr: 'missing', exitCode: 1 } : undefined,
			});
			await expect(makeCompute(world).create(SANDBOX_ID).listFiles('/workspace')).resolves.toEqual(
				listFilesFailure(),
			);
		});

		it('returns success:false when ensure or exec throws', async () => {
			const world = makeWorld({ phase: 'Failed' });

			await expect(makeCompute(world).create(SANDBOX_ID).listFiles('/workspace')).resolves.toEqual(
				listFilesFailure('BACKEND_ERROR'),
			);
		});
	});

	describe('mountBucket()', () => {
		it('throws so the provisioner falls back to file copy, before ensuring anything', async () => {
			const world = makeWorld();
			await expect(
				makeCompute(world).create(SANDBOX_ID).mountBucket({
					bucketName: 'b',
					endpoint: 'e',
					mountPath: '/m',
					prefix: 'p',
				}),
			).rejects.toThrow(/file copy/);
			expect(world.ensured).toHaveLength(0);
		});
	});

	describe('startProcess().waitForPort()', () => {
		it('launches marimo detached and waits with a chunked IN-POD loop', async () => {
			let chunks = 0;
			const world = makeWorld({
				execImpl: (cmd) => {
					if (cmd[2].includes('setsid')) return { stdout: '4242', stderr: '', exitCode: 0 };
					if (cmd[2].includes('connect_ex')) {
						chunks++;
						return { stdout: '', stderr: '', exitCode: chunks >= 2 ? 0 : 1 };
					}
					// Liveness check between chunks: the kernel is still running.
					if (cmd[2].startsWith('kill -0')) return { stdout: '', stderr: '', exitCode: 0 };
					return;
				},
			});
			const inst = makeCompute(world).create(SANDBOX_ID);
			const proc = await inst.startProcess('uv run marimo edit --port 2718', {
				cwd: '/workspace',
				env: { SESSION_TOKEN: 'a b', OMITTED: undefined },
				processId: 'kernel-process',
			});
			await proc.waitForPort(2718, { timeout: 5000 });
			expect(chunks).toBe(2);

			// The probe loops in-pod on its own deadline — one exec per CHUNK, not
			// one exec per probe attempt.
			const wait = world.execCalls.find((c) => shCmd(c).includes('connect_ex'))!;
			expect(shCmd(wait)).toContain('while');

			const launch = world.execCalls.find((c) => shCmd(c).includes('setsid'))!;
			expect(shCmd(launch)).toContain("cd '/workspace'");
			expect(shCmd(launch)).not.toContain('export SESSION_TOKEN=');
			expect(shCmd(launch)).not.toContain('a b');
			expect(world.execCalls.find((c) => c.stdin)?.stdin).toContain("export SESSION_TOKEN='a b';");
			expect(shCmd(launch)).not.toContain('OMITTED');
			expect(shCmd(launch)).toContain('uv run marimo edit --port 2718');
			// Profile output must not contaminate the PID returned by the supervisor.
			expect(launch.command[1]).toBe('-c');
			expect(shCmd(launch)).toContain('setsid sh -c');
			expect(proc.id).toBe('kernel-process');
		});

		it.each([
			{ stdout: '', exitCode: 0 },
			{ stdout: 'unexpected output', exitCode: 0 },
			{ stdout: '4242', exitCode: 1 },
		])('rejects an unsuccessful launch receipt %j', async (result) => {
			const world = makeWorld({
				execImpl: (cmd) => (cmd[2].includes('setsid') ? { ...result, stderr: '' } : undefined),
			});
			await expect(
				makeCompute(world).create(SANDBOX_ID).startProcess('run kernel'),
			).rejects.toThrow(/no valid process ID/);
		});

		it('honors a sub-second timeout in the chunk it hands to the pod', async () => {
			const world = makeWorld({
				execImpl: (cmd) => {
					if (cmd[2].includes('setsid')) return { stdout: '4242', stderr: '', exitCode: 0 };
					if (cmd[2].includes('connect_ex')) return { stdout: '', stderr: '', exitCode: 0 };
					return;
				},
			});
			const proc = await makeCompute(world).create(SANDBOX_ID).startProcess('run kernel');
			await proc.waitForPort(2718, { timeout: 250 });
			const wait = world.execCalls.find((c) => shCmd(c).includes('connect_ex'))!;
			expect(shCmd(wait)).toContain('time.monotonic()+0.25');
		});

		it('reports a kernel that died as exited-before-port, with its log', async () => {
			const world = makeWorld({
				execImpl: (cmd) => {
					if (cmd[2].includes('setsid')) return { stdout: '4242', stderr: '', exitCode: 0 };
					if (cmd[2].includes('connect_ex')) return { stdout: '', stderr: '', exitCode: 1 };
					if (cmd[2].startsWith('kill -0')) return { stdout: '', stderr: '', exitCode: 1 };
					if (cmd[2].startsWith('cat ') && cmd[2].includes('/tmp/mh-proc')) {
						return { stdout: 'Traceback: boom', stderr: '', exitCode: 0 };
					}
					return;
				},
			});
			const proc = await makeCompute(world).create(SANDBOX_ID).startProcess('run kernel');
			// The first line must match the provisioner's crash attribution
			// (`/before port \d+/`) so a crash is never reported as a timeout.
			await expect(proc.waitForPort(2718, { timeout: 5000 })).rejects.toThrow(
				/^process exited before port 2718 opened\.\nTraceback: boom/,
			);
		});

		it('times out with the pod name and log when the port never opens', async () => {
			const world = makeWorld({
				execImpl: (cmd) => {
					if (cmd[2].includes('setsid')) return { stdout: '4242', stderr: '', exitCode: 0 };
					if (cmd[2].includes('connect_ex')) return { stdout: '', stderr: '', exitCode: 1 };
					if (cmd[2].startsWith('kill -0')) return { stdout: '', stderr: '', exitCode: 0 };
					if (cmd[2].startsWith('cat ') && cmd[2].includes('/tmp/mh-proc')) {
						return { stdout: 'still importing', stderr: '', exitCode: 0 };
					}
					return;
				},
			});
			const proc = await makeCompute(world).create(SANDBOX_ID).startProcess('run kernel');
			await expect(proc.waitForPort(2718, { timeout: 100 })).rejects.toThrow(
				/timed out waiting for port 2718 on pod mh-sb-abc after 100ms[\s\S]*still importing/,
			);
		});

		it('getLogs reads the launch log and kill sends the requested signal', async () => {
			const world = makeWorld({
				execImpl: (cmd) => {
					if (cmd[2].includes('setsid')) return { stdout: '4242\n', stderr: '', exitCode: 0 };
					if (cmd[2].startsWith('cat ') && cmd[2].includes('/tmp/mh-proc')) {
						return { stdout: 'kernel log', stderr: '', exitCode: 0 };
					}
					return;
				},
			});
			const proc = await makeCompute(world).create(SANDBOX_ID).startProcess('run kernel');

			await expect(proc.getLogs()).resolves.toEqual({ stdout: 'kernel log', stderr: '' });
			await proc.kill('KILL');

			const kill = world.execCalls.find((c) => shCmd(c).includes('kill -KILL 4242'));
			expect(kill).toBeDefined();
		});
	});

	describe('exposePort()', () => {
		it('returns the per-session subdomain URL by default', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world)
				.create(SANDBOX_ID)
				.exposePort(2718, { hostname: 'hub.example.com', token: 'sb-abc' });
			expect(url).toBe('https://sb-abc.hub.example.com');
		});

		it('honours a custom hostnameTemplate', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world, {
				...baseConfig,
				hostnameTemplate: 'https://{host}/s/{id}/{port}',
			})
				.create(SANDBOX_ID)
				.exposePort(2718, { hostname: 'hub.example.com' });
			expect(url).toBe('https://hub.example.com/s/sb-abc/2718');
		});

		it('substitutes the exposure token in a custom hostnameTemplate', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world, {
				...baseConfig,
				hostnameTemplate: 'https://{host}/proxy/{token}/{port}',
			})
				.create(SANDBOX_ID)
				.exposePort(2718, { hostname: 'hub.example.com', token: 'tok-123' });

			expect(url).toBe('https://hub.example.com/proxy/tok-123/2718');
		});

		it('uses the internal Service and does not request an Ingress in proxy mode', async () => {
			const world = makeWorld();
			const inst = makeCompute(world, {
				...baseConfig,
				exposureMode: 'proxy',
				namespace: 'marimo-sandboxes',
			}).create('SB_ABC.123' as SandboxId);

			await expect(inst.exposePort(2718, { hostname: 'hub.example.com' })).resolves.toEqual({
				url: 'http://mh-sb-abc-123.marimo-sandboxes.svc.cluster.local:2718',
			});
			expect(world.ensured).toHaveLength(1);
			expect(world.ensured[0]?.ports.every((p) => p.host === '')).toBe(true);

			await inst.destroy();
			expect(world.deleteIngress).toEqual([false]);
		});

		it('honours a custom internal hostnameTemplate in proxy mode', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world, {
				...baseConfig,
				exposureMode: 'proxy',
				namespace: 'marimo-sandboxes',
				hostnameTemplate: 'http://mh-{id}.marimo-sandboxes.svc.cluster.local:{port}',
			})
				.create(SANDBOX_ID)
				.exposePort(2718, { hostname: 'hub.example.com' });

			expect(url).toBe('http://mh-sb-abc.marimo-sandboxes.svc.cluster.local:2718');
			expect(world.ensured[0]?.ports.every((p) => p.host === '')).toBe(true);
		});

		it('substitutes the Service name and namespace in a proxy template', async () => {
			const world = makeWorld();
			const { url } = await makeCompute(world, {
				...baseConfig,
				exposureMode: 'proxy',
				namespace: 'marimo-sandboxes',
				hostnameTemplate: 'http://{name}.{namespace}.svc.internal:{port}',
			})
				.create('SB_ABC.123' as SandboxId)
				.exposePort(2718, { hostname: 'hub.example.com' });

			expect(url).toBe('http://mh-sb-abc-123.marimo-sandboxes.svc.internal:2718');
		});
	});

	describe('destroy()', () => {
		it('prepares retained environment values at a new path when the same instance recreates its pod', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.setEnvVars({ TOKEN: 'secret' });
			await inst.setEnvVars({ CACHE: '/tmp/cache' }, { onlyIfUnset: true });
			await inst.exec('first');
			await inst.exec('second');
			const writes = () => world.execCalls.filter((call) => call.stdin !== undefined);
			expect(writes()).toHaveLength(1);
			const originalCommand = shCmd(world.execCalls.at(-1)!);
			await inst.destroy();
			expect(world.pods.size).toBe(0);
			await inst.exec('first');
			await inst.exec('second');

			expect(world.ensured).toHaveLength(2);
			expect(writes().map((call) => call.stdin)).toEqual([
				"export TOKEN='secret'; [ -n \"${CACHE+x}\" ] || export CACHE='/tmp/cache'; ",
				"export TOKEN='secret'; [ -n \"${CACHE+x}\" ] || export CACHE='/tmp/cache'; ",
			]);
			const newPath = shCmd(writes()[1]).match(/cat > '([^']+)'/)?.[1];
			expect(newPath).toMatch(/^\/tmp\/marimohub-env-.+\/env.sh$/);
			expect(originalCommand).not.toContain(newPath);
			expect(shCmd(world.execCalls.at(-1)!)).toContain(`. '${newPath}'`);
		});

		it('deletes the session resources and is idempotent', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('true');
			await inst.destroy();
			expect(world.deleted).toEqual([NAME]);
			await inst.destroy(); // re-resolve + delete again; fake tolerates the miss
			expect(world.deleted).toEqual([NAME, NAME]);
			expect(world.deleteIngress).toEqual([true, true]);
		});

		it('attempts legacy Ingress cleanup when a subdomain hostname was removed', async () => {
			const world = makeWorld();
			const inst = makeCompute(world, { ...baseConfig, hostname: undefined }).create(SANDBOX_ID);

			await inst.exec('true');
			expect(world.ensured[0]?.ports.every((p) => p.host === '')).toBe(true);

			await inst.destroy();
			expect(world.deleteIngress).toEqual([true]);
		});
	});

	describe('provider surface', () => {
		it('execStream exposes stdout as a readable stream', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2] === 'stream' ? { stdout: 'stream output', stderr: '', exitCode: 0 } : undefined,
			});

			const stream = await makeCompute(world).create(SANDBOX_ID).execStream('stream');

			expect(await new Response(stream).text()).toBe('stream output');
		});

		it('prefixes exec commands with accumulated environment variables', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);

			await inst.setEnvVars({ TOKEN: "a'b" });
			await inst.setEnvVars({ MODE: 'prod' });
			await inst.exec('echo "$TOKEN:$MODE"');

			const exec = world.execCalls.find((c) => shCmd(c).includes('echo "$TOKEN:$MODE"'));
			expect(shCmd(exec!)).not.toContain('export TOKEN');
			expect(world.execCalls.find((c) => c.stdin)?.stdin).toBe(
				"export TOKEN='a'\\''b'; export MODE='prod'; ",
			);
		});

		it('applies onlyIfUnset vars as guarded defaults after the forced exports', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);

			await inst.setEnvVars({ MODE: 'prod' });
			await inst.setEnvVars({ CACHE: '/tmp/c' }, { onlyIfUnset: true });
			await inst.exec('echo defaults');

			const exec = world.execCalls.find((c) => shCmd(c).includes('echo defaults'));
			expect(shCmd(exec!)).not.toContain('export MODE');
			expect(world.execCalls.find((c) => c.stdin)?.stdin).toBe(
				"export MODE='prod'; [ -n \"${CACHE+x}\" ] || export CACHE='/tmp/c'; ",
			);
		});

		it('proxy() is a no-op (kernel reached via its Ingress host)', async () => {
			const world = makeWorld();
			expect(await makeCompute(world).proxy(new Request('http://x/'))).toBeNull();
		});

		it('listActive() maps Pods back to SandboxIds and drops terminal ones', async () => {
			const world = makeWorld();
			const compute = makeCompute(world);
			await compute.create('sb-abc' as SandboxId).exec('true');
			await compute.create('sb-def' as SandboxId).exec('true');
			world.setPhase('mh-sb-def', 'Failed');

			const active = await compute.listActive();
			expect(active).toEqual([{ id: 'sb-abc', createdAt: '2020-01-01T00:00:00.000Z' }]);
		});
	});

	describe('boot observability', () => {
		const bootInfo: Omit<K8sPodPhaseInfo, 'phase'> = {
			uid: 'uid-1',
			createdAt: new Date(1000),
			scheduledAt: new Date(1080),
			readyAt: new Date(3300),
		};
		const imagePullMessage = 'Successfully pulled image "img" in 2.096s (2.5s including waiting)';

		it('drainTimings reports create/boot plus the cluster-side breakdown, once', async () => {
			const world = makeWorld({ bootInfo, imagePullMessage });
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('true');
			const timings = inst.drainTimings!();
			expect(timings.create).toBeGreaterThanOrEqual(0);
			expect(timings.boot).toBeGreaterThanOrEqual(0);
			expect(timings).toMatchObject({ schedule: 80, pod_ready: 2300, image_pull: 2096 });
			expect(inst.drainTimings!()).toEqual({});
		});

		it('a reconnect skips the (stale) cluster-side breakdown', async () => {
			const world = makeWorld({ bootInfo, imagePullMessage });
			const compute = makeCompute(world);
			await compute.create(SANDBOX_ID).exec('true');
			// Same Pod, new instance — the breakdown belongs to the first boot.
			const reconnected = compute.create(SANDBOX_ID);
			await reconnected.exec('true');
			const timings = reconnected.drainTimings!();
			expect(timings.schedule).toBeUndefined();
			expect(timings.image_pull).toBeUndefined();
		});

		it('refreshes the conditions once when Ready lags the Running snapshot', async () => {
			const world = makeWorld({ imagePullMessage });
			const base = {
				managedBy: MANAGED_BY_VALUE,
				sandboxId: SANDBOX_ID,
				phase: 'Running',
				uid: 'uid-1',
				createdAt: new Date(1000),
				scheduledAt: new Date(1080),
			};
			let reads = 0;
			// Ready flips True only after the boot poll has already seen Running.
			world.client.getPhase = async () =>
				++reads === 1 ? base : { ...base, readyAt: new Date(3300) };
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('true');
			expect(inst.drainTimings!()).toMatchObject({ pod_ready: 2300, image_pull: 2096 });
			expect(reads).toBe(2);
		});

		it('discards a Ready refresh from a different Pod incarnation', async () => {
			const world = makeWorld({ imagePullMessage });
			const base = {
				managedBy: MANAGED_BY_VALUE,
				sandboxId: SANDBOX_ID,
				phase: 'Running',
				uid: 'uid-1',
				createdAt: new Date(1000),
				scheduledAt: new Date(1080),
			};
			let reads = 0;
			// The Pod was deleted and recreated (same name, new uid) between the
			// Running poll and the refresh — its timestamps are not this boot's.
			world.client.getPhase = async () =>
				++reads === 1
					? base
					: { ...base, uid: 'uid-2', createdAt: new Date(9000), readyAt: new Date(9500) };
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('true');
			const timings = inst.drainTimings!();
			expect(timings.schedule).toBe(80);
			expect(timings.pod_ready).toBeUndefined();
		});

		it('a hanging image-pull-event read cannot block readiness', async () => {
			vi.useFakeTimers();
			try {
				const world = makeWorld({ bootInfo });
				world.client.getImagePullMessage = () => new Promise(() => {});
				const inst = makeCompute(world).create(SANDBOX_ID);
				const ready = inst.ready!();
				await vi.advanceTimersByTimeAsync(1000);
				await ready;
				const timings = inst.drainTimings!();
				expect(timings.create).toBeGreaterThanOrEqual(0);
				// The poll-captured breakdown still lands; only the pull ms is missing.
				expect(timings.schedule).toBe(80);
				expect(timings.image_pull).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		});

		it('drainCounters counts exec round-trips and resets on drain', async () => {
			const world = makeWorld();
			const inst = makeCompute(world).create(SANDBOX_ID);
			await inst.exec('a');
			await inst.exec('b');
			expect(inst.drainCounters!()).toEqual({
				execs: 2,
				file_write_waves: 0,
				env_writes: 0,
				stream_execs: 2,
				status_polls: 1,
			});
			expect(inst.drainCounters!()).toEqual({
				execs: 0,
				file_write_waves: 0,
				env_writes: 0,
				stream_execs: 0,
				status_polls: 0,
			});
		});

		it('emits one structured k8s_ensure log line per boot', async () => {
			const world = makeWorld({ bootInfo, imagePullMessage });
			await makeCompute(world).create(SANDBOX_ID).exec('true');
			const lines = warnSpy.mock.calls
				.map((c: unknown[]) => c[0])
				.filter((s: unknown): s is string => typeof s === 'string' && s.includes('k8s_ensure'));
			expect(lines).toHaveLength(1);
			expect(JSON.parse(lines[0])).toMatchObject({
				event: 'k8s_ensure',
				sandbox_id: 'sb-abc',
				pod: NAME,
				namespace: 'default',
				created: true,
				schedule_ms: 80,
				image_pull_ms: 2096,
				pod_ready_ms: 2300,
				image_pull_event: imagePullMessage,
			});
		});
	});

	describe('gitCheckout', () => {
		it('shell-quotes the clone args (fixes the prior unquoted injection)', async () => {
			const world = makeWorld();
			// A malicious repo string that WOULD break out of the old unquoted command.
			await makeCompute(world)
				.create(SANDBOX_ID)
				.gitCheckout('https://x/y; rm -rf /', { branch: 'main', targetDir: 'w' });

			const git = world.execCalls.find((c) => shCmd(c).includes('git clone'));
			expect(shCmd(git!)).toBe("git clone --branch 'main' 'https://x/y; rm -rf /' 'w'");
		});

		it('throws when the clone fails', async () => {
			const world = makeWorld({
				execImpl: (cmd) =>
					cmd[2].includes('git clone') ? { stdout: '', stderr: 'fatal', exitCode: 1 } : undefined,
			});
			await expect(
				makeCompute(world).create(SANDBOX_ID).gitCheckout('https://x/y'),
			).rejects.toThrow(/git checkout failed/);
		});
	});
});

computeContract(
	'KubernetesCompute',
	() => {
		// The adapter's launch rides startProcess: a detached in-pod supervisor plus
		// an in-pod port waiter and a log-file `cat`. The fake plays the supervisor:
		// it remembers the scripted transcript of the last contract launch, answers
		// the port probe per its readiness, reports the supervisor dead for failed
		// launches (so waitForPort aborts fast), and serves the transcript from the log.
		let launch: ContractLaunchScript | undefined;
		return makeCompute(
			makeWorld({
				execImpl: (command) => {
					const cmd = command.at(-1) ?? '';
					const scripted = scriptContractLaunch(cmd);
					if (scripted) {
						launch = scripted;
						return { stdout: '123\n', stderr: '', exitCode: 0 };
					}
					if (cmd.includes('connect_ex(("127.0.0.1"')) {
						return { stdout: '', stderr: '', exitCode: launch?.portOpen ? 0 : 1 };
					}
					if (cmd.startsWith('kill -0 ')) {
						return { stdout: '', stderr: '', exitCode: launch?.portOpen ? 0 : 1 };
					}
					if (cmd.startsWith('cat ') && cmd.includes('/tmp/mh-proc-')) {
						return { stdout: launch?.transcript ?? '', stderr: '', exitCode: 0 };
					}
					if (cmd === 'false') {
						return { stdout: '', stderr: 'failed', exitCode: 1 };
					}
					if (isContractNonDirectoryFindCommand(cmd)) {
						return {
							stdout: '',
							stderr: NOT_A_DIRECTORY_MARKER,
							exitCode: NOT_A_DIRECTORY_EXIT_CODE,
						};
					}
					return;
				},
			}),
			{ ...baseConfig, surfacePorts: [8443] },
		);
	},
	{ mountFallsBack: true, secondaryPort: 8443, semantics: { failingCommand: 'false', launch: {} } },
);

describe('Kubernetes warm sandbox reconnect', () => {
	it('repairs routes when reconnecting from another provider without ensuring a Pod', async () => {
		const world = makeWorld();
		await makeCompute(world).create(SANDBOX_ID).ready!();
		expectExecResult(await makeCompute(world).connectExisting(SANDBOX_ID).exec('true'), {
			success: true,
		});
		expect(world.ensured).toHaveLength(1);
		expect(world.client.reconcileRoutes).toHaveBeenCalledExactlyOnceWith(world.ensured[0]);
	});

	it('rejects a running Pod when route repair fails, and retries on the next use', async () => {
		const world = makeWorld();
		await makeCompute(world).create(SANDBOX_ID).ready!();
		vi.mocked(world.client.reconcileRoutes).mockRejectedValueOnce(new Error('route repair failed'));
		const sandbox = makeCompute(world).connectExisting(SANDBOX_ID);
		await expect(sandbox.exec('true')).rejects.toThrow('route repair failed');
		expect(world.execCalls).toHaveLength(0);
		expectExecResult(await sandbox.exec('true'), { success: true });
		expect(world.execCalls).toHaveLength(1);
		expect(world.client.reconcileRoutes).toHaveBeenCalledTimes(2);
		expect(world.ensured).toHaveLength(1);
	});

	it.each([
		{ managedBy: undefined },
		{ managedBy: 'someone-else' },
		{ sandboxId: undefined },
		{ sandboxId: 'another-sandbox' as SandboxId },
	])(
		'rejects a Pod with mismatched ownership %j before route repair or exec',
		async (ownership) => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID).ready!();
			Object.assign(world.pods.get(NAME)!, ownership);
			const error = await makeCompute(world)
				.connectExisting(SANDBOX_ID)
				.exec('true')
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(NotFoundError);
			expect(error).toHaveProperty('message', expect.stringContaining('does not belong'));
			expect(world.client.reconcileRoutes).not.toHaveBeenCalled();
			expect(world.execCalls).toHaveLength(0);
		},
	);

	it.each(['missing', 'Failed', 'replaced', 'foreign'])(
		'rejects a Pod that becomes %s during route repair',
		async (change) => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID).ready!();
			vi.mocked(world.client.reconcileRoutes).mockImplementationOnce(async () => {
				if (change === 'missing') world.pods.delete(NAME);
				else if (change === 'Failed') world.setPhase(NAME, change);
				else
					Object.assign(
						world.pods.get(NAME)!,
						change === 'replaced' ? { uid: 'new-uid' } : { managedBy: 'someone-else' },
					);
			});
			const error = await makeCompute(world)
				.connectExisting(SANDBOX_ID)
				.exec('true')
				.catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(NotFoundError);
			expect(error).toHaveProperty(
				'message',
				expect.stringMatching(/no longer running|was replaced|does not belong/),
			);
			expect(world.execCalls).toHaveLength(0);
			expect(world.ensured).toHaveLength(1);
		},
	);

	it('keeps a Pod lookup failure distinct from a missing Pod', async () => {
		const world = makeWorld();
		await makeCompute(world).create(SANDBOX_ID).ready!();
		vi.spyOn(world.client, 'getPhase').mockRejectedValueOnce(new Error('apiserver unavailable'));
		const error = await makeCompute(world).connectExisting(SANDBOX_ID).ready!().catch(
			(cause: unknown) => cause,
		);
		expect(error).toHaveProperty('message', 'apiserver unavailable');
		expect(error).not.toBeInstanceOf(NotFoundError);
	});

	it('fails without creating when the pod is missing', async () => {
		const world = makeWorld();
		const ready = makeCompute(world).connectExisting(SANDBOX_ID).ready!();
		await expect(ready).rejects.toBeInstanceOf(NotFoundError);
		await expect(ready).rejects.toThrow('no longer running');
		expect(world.ensured).toHaveLength(0);
		expect(world.pods.size).toBe(0);
		expect(world.client.reconcileRoutes).not.toHaveBeenCalled();
	});

	it.each(['Succeeded', 'Failed'])('rejects a %s pod without recreating it', async (phase) => {
		const world = makeWorld();
		await makeCompute(world).create(SANDBOX_ID).ready!();
		world.setPhase(NAME, phase);
		const ready = makeCompute(world).connectExisting(SANDBOX_ID).ready!();
		await expect(ready).rejects.toBeInstanceOf(NotFoundError);
		await expect(ready).rejects.toThrow('no longer running');
		expect(world.ensured).toHaveLength(1);
		expect(world.client.reconcileRoutes).not.toHaveBeenCalled();
	});

	it.each(['Pending', 'Unknown'])(
		'rejects a %s pod as retryable without recreating it',
		async (phase) => {
			const world = makeWorld();
			await makeCompute(world).create(SANDBOX_ID).ready!();
			world.setPhase(NAME, phase);
			const sandbox = makeCompute(world).connectExisting(SANDBOX_ID);
			const error = await sandbox.ready!().catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(NotFoundError);
			expect(error).toHaveProperty('message', expect.stringContaining(`not running (${phase})`));
			expect(world.ensured).toHaveLength(1);
			expect(world.client.reconcileRoutes).not.toHaveBeenCalled();
			world.setPhase(NAME, 'Running');
			expectExecResult(await sandbox.exec('true'), { success: true });
		},
	);
});

describe('HTTP control', () => {
	const secretName = 'mh-control-11111111-1111-4111-8111-111111111111';
	const config: KubernetesConfig = { ...baseConfig, control: 'http', agentSecret: 's'.repeat(32) };
	const healthy = { ok: true, protocolVersion: 2, shellExec: true };
	const bootInfo = { podIP: '10.0.0.1', controlSecret: secretName };
	const request = vi.fn<typeof fetch>();
	beforeEach(() => {
		request.mockReset();
		vi.stubGlobal('fetch', request);
	});
	afterEach(() => vi.unstubAllGlobals());

	it('uses the authenticated Pod agent for lifecycle requests and one bounded artifact batch', async () => {
		const world = makeWorld({ bootInfo });
		request
			.mockResolvedValueOnce(Response.json({ ...healthy, lifecycle: true }))
			.mockResolvedValueOnce(Response.json({ reply: '{"ok":true}' }))
			.mockResolvedValueOnce(
				Response.json({
					exitCode: 0,
					stdout: '[{"index":0,"content":"YQ=="},{"index":1,"reason":"not_found"}]',
					stderr: '',
				}),
			);
		const instance = makeCompute(world, config).create(SANDBOX_ID);
		const directory = `/tmp/marimohub-bridge/${SANDBOX_ID}/lifecycle`;
		expect(await instance.requestLifecycle!(directory, { action: 'status' })).toBe('{"ok":true}');
		const files = await instance.readFilesBounded!(['/a', '/b'], {
			maxBytes: 4,
			maxTotalBytes: 4,
			timeoutMs: 1000,
		});
		expect(files).toMatchObject([
			{ success: true, content: 'YQ==' },
			{ success: false, error: { code: 'NOT_FOUND' } },
		]);
		expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
			'/health',
			'/lifecycle',
			'/shell',
		]);
		const [url, init] = request.mock.calls[1];
		expect(url).toBe('https://10.0.0.1:2717/lifecycle');
		expect(new Headers(init?.headers).get('authorization')).toEqual(
			new Headers(request.mock.calls[0][1]?.headers).get('authorization'),
		);
		expect(JSON.parse(String(init?.body))).toEqual({
			sandboxId: SANDBOX_ID,
			request: { action: 'status' },
		});
		expect(world.execCalls).toEqual([]);
	});

	it.each([401, 404, 502])('does not replay a lifecycle request after HTTP %s', async (status) => {
		const world = makeWorld({ bootInfo });
		const instance = makeCompute(world, config).create(SANDBOX_ID);
		request
			.mockResolvedValueOnce(Response.json({ ...healthy, lifecycle: true }))
			.mockResolvedValueOnce(Response.json({ fallback: true }, { status }));
		const directory = `/tmp/marimohub-bridge/${SANDBOX_ID}/lifecycle`;
		await expect(
			instance.requestLifecycle!(directory, { action: 'commit-stop', token: crypto.randomUUID() }),
		).rejects.toMatchObject({ status });
		expect(request).toHaveBeenCalledTimes(2);
		expect(world.execCalls).toEqual([]);
	});

	it('skips native lifecycle dispatch when the Pod agent lacks support', async () => {
		request.mockResolvedValueOnce(Response.json(healthy));
		const instance = makeCompute(makeWorld({ bootInfo }), config).create(SANDBOX_ID);
		expect(await instance.requestLifecycle!('/dir', { action: 'status' })).toBeUndefined();
		expect(request).toHaveBeenCalledOnce();
	});

	it('creates a Pod token while pending and uses the private HTTP endpoint after reconnect', async () => {
		const world = makeWorld({
			phase: 'Pending',
			bootInfo: { podIP: 'fd00::2', controlSecret: secretName },
		});
		vi.mocked(world.client.ensureControlSecret).mockImplementation(async () =>
			world.setPhase(NAME, 'Running'),
		);
		request.mockImplementation(async (url) =>
			Response.json(
				String(url).endsWith('/health') ? healthy : { exitCode: 0, stdout: 'ok', stderr: '' },
			),
		);
		const compute = makeCompute(world, config);
		await compute.create(SANDBOX_ID).ready?.();
		const instance = compute.connectExisting(SANDBOX_ID);
		await instance.writeFiles([{ path: '/workspace/file', content: new Uint8Array([255, 0]) }]);
		expect(world.client.ensureControlSecret).toHaveBeenCalledOnce();
		const token = vi.mocked(world.client.ensureControlSecret).mock.calls[0][3];
		expect(token).toMatch(/^[0-9a-f]{64}$/);
		const [url, init] = request.mock.calls.at(-1)!;
		expect(url).toBe('https://[fd00::2]:2717/shell');
		expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
		expect(JSON.parse(String(init?.body))).toMatchObject({ stdinBase64: '/wA=', login: false });
		expect(world.execCalls).toEqual([]);
		await expect(instance.exposePort(2717, { hostname: '' })).rejects.toThrow(/control port/);
	});

	it.each([
		['authentication rejected', () => new Response(null, { status: 401 }), /401/],
		[
			'unsupported protocol',
			() => Response.json({ ...healthy, protocolVersion: 1 }),
			/incompatible/i,
		],
		[
			'missing shell capability',
			() => Response.json({ ...healthy, shellExec: false }),
			/incompatible/i,
		],
		['invalid JSON', () => new Response('{'), /incompatible/i],
	] as const)('fails startup immediately on %s', async (_label, response, error) => {
		const world = makeWorld({ bootInfo });
		request.mockImplementation(async () => response());
		await expect(makeCompute(world, config).create(SANDBOX_ID).exec('true')).rejects.toThrow(error);
		expect(request).toHaveBeenCalledOnce();
		expect(world.execCalls).toEqual([]);
	});

	it('applies the stream deadline to the HTTP command', async () => {
		const world = makeWorld({ bootInfo });
		request
			.mockResolvedValueOnce(Response.json(healthy))
			.mockImplementationOnce(async (_url, init) => {
				const command = JSON.parse(String(init?.body));
				expect(command.timeoutMs).toBe(300);
				return Response.json({ exitCode: 0, stdout: 'done', stderr: '' });
			});
		const stream = await makeCompute(world, config)
			.create(SANDBOX_ID)
			.execStream('echo done', { timeout: 300 });
		expect(await new Response(stream).text()).toBe('done');
	});

	it('retries transient health failures and waits for a positive readiness response', async () => {
		const world = makeWorld({ bootInfo });
		request
			.mockRejectedValueOnce(new TypeError('connection refused'))
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ ...healthy, ok: false }))
			.mockResolvedValueOnce(Response.json(healthy));
		await makeCompute(world, config).create(SANDBOX_ID).ready!();
		expect(request).toHaveBeenCalledTimes(4);
		expect(world.execCalls).toEqual([]);
	});

	it.each(['', 'invalid-address'])(
		'times out without sending a token to an invalid Pod IP (%s)',
		async (podIP) => {
			const world = makeWorld({ bootInfo: { ...bootInfo, podIP } });
			await expect(
				makeCompute(world, { ...config, podReadyTimeout: Millis.seconds(0.05) }).create(SANDBOX_ID)
					.ready!(),
			).rejects.toThrow(/timed out.*HTTP control/);
			expect(request).not.toHaveBeenCalled();
			expect(world.execCalls).toEqual([]);
		},
	);

	it('recovers from denied Secret creation only after an explicit retry', async () => {
		const world = makeWorld({ phase: 'Pending', bootInfo });
		vi.mocked(world.client.ensureControlSecret)
			.mockRejectedValueOnce(new Error('Forbidden'))
			.mockImplementationOnce(async () => world.setPhase(NAME, 'Running'));
		request.mockImplementation(async () => Response.json(healthy));
		const instance = makeCompute(world, config).create(SANDBOX_ID);
		await expect(instance.ready!()).rejects.toThrow('Forbidden');
		expect(request).not.toHaveBeenCalled();
		await instance.ready!();
		const [denied, retried] = vi.mocked(world.client.ensureControlSecret).mock.calls;
		expect(retried).toEqual(denied);
		expect(request).toHaveBeenCalledOnce();
		expect(world.execCalls).toEqual([]);
	});

	it.each(['replaced', 'removed'] as const)(
		'rejects a Pod %s while waiting for agent readiness',
		async (change) => {
			const world = makeWorld({ bootInfo });
			request.mockImplementation(async () => {
				if (change === 'removed') world.pods.delete(NAME);
				else world.pods.get(NAME)!.uid = 'another-uid';
				return new Response(null, { status: 503 });
			});
			await expect(makeCompute(world, config).create(SANDBOX_ID).ready!()).rejects.toThrow(
				change === 'removed' ? /no longer running/ : /replaced/,
			);
			expect(request).toHaveBeenCalledOnce();
			expect(world.execCalls).toEqual([]);
		},
	);

	it.each([
		['lost response', () => Promise.reject(new TypeError('connection reset')), /connection reset/],
		['HTTP failure', () => new Response(null, { status: 500 }), /500/],
		['missing stderr', () => Response.json({ stdout: '', exitCode: 0 }), /invalid.*result/i],
		[
			'truncated output',
			() => Response.json({ success: false, stdout: '', stderr: '', exitCode: 0, truncated: true }),
			/byte limit/,
		],
		[
			'combined output over budget',
			() => Response.json({ stdout: 'é', stderr: 'x', exitCode: 0 }),
			/byte limit/,
		],
	] as const)('does not replay a command after %s', async (_label, response, error) => {
		const world = makeWorld({ bootInfo });
		request
			.mockResolvedValueOnce(Response.json(healthy))
			.mockImplementationOnce(async () => response());
		await expect(
			makeCompute(world, config).create(SANDBOX_ID).execInput!('cat', new Uint8Array(), {
				maxOutputBytes: 2,
			}),
		).rejects.toThrow(error);
		expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
			'/health',
			'/shell',
		]);
		expect(world.execCalls).toEqual([]);
	});

	it('rejects an invalid output budget before dispatch', async () => {
		const world = makeWorld({ bootInfo });
		request.mockImplementation(async () => Response.json(healthy));
		const instance = makeCompute(world, config).create(SANDBOX_ID);
		await instance.ready!();
		await expect(
			instance.execInput!('true', new Uint8Array(), { maxOutputBytes: -1 }),
		).rejects.toThrow(/byte limit/);
		expect(request).toHaveBeenCalledOnce();
	});

	it('rejects a legacy Pod and reserved surface port', async () => {
		const world = makeWorld();
		await expect(makeCompute(world, config).create(SANDBOX_ID).ready?.()).rejects.toThrow(
			/control mode changed/,
		);
		expect(() => makeCompute(world, { ...config, surfacePorts: [2717] })).toThrow(/reserved/);
		expect(world.execCalls).toEqual([]);
	});
});
