import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { Millis, Seconds } from '@marimo-hub/core';
import { ModalCompute } from '@marimo-hub/compute-modal';
import { LocalCompute } from '@marimo-hub/compute-local';
import { DockerCompute } from '@marimo-hub/compute-container/docker';
import { PodmanCompute } from '@marimo-hub/compute-container/podman';
import * as coreweave from '@marimo-hub/compute-coreweave';
import { FargateCompute } from '@marimo-hub/compute-fargate';
import { KubernetesCompute } from '@marimo-hub/compute-kubernetes';
import type { KubernetesPodTemplate } from '@marimo-hub/compute-kubernetes';
import {
	makeCompute,
	resolveLifetimeBackstop,
	resolveSandboxImages,
	usesSandboxNativeObjectStorage,
} from './compute';
import { surfacesFromEnv } from './surfaces';
import { ConfigError } from './errors';

function getConfigError(run: () => unknown): ConfigError {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ConfigError);
		return error as ConfigError;
	}
	throw new Error('Expected configuration to fail');
}

/** Peek at a provider's private constructor config (test-only). */
const configOf = (provider: unknown) =>
	(
		provider as {
			config: {
				podTemplate?: KubernetesPodTemplate;
				imagePullPolicy?: string;
				image?: string;
				environment?: string;
				secretNames?: string[];
				template?: string;
				host?: string;
				bindHost?: string;
				network?: string;
				ownerTag?: string;
				idleFallbackMs?: number;
				kernelIngress?: coreweave.KernelIngressPublisher;
				ingressAnnotations?: Record<string, string>;
				ingressTlsMode?: string;
				tlsSecretName?: string;
				exposureMode?: string;
				hostname?: string;
				hostnameTemplate?: string;
				ingressClassName?: string;
				surfacePorts?: readonly number[];
				extraLabels?: Record<string, string>;
				runAsUser?: number;
				maxLifetimeSeconds?: number;
			};
		}
	).config;

/**
 * Backend-selector tests for `makeCompute`. It takes an env object, so each case
 * is hermetic — no `process.env`, no live SDK. Adapter constructors that touch a
 * vendor SDK (CoreWeave/E2B) are exercised only on the throw-before-construct
 * paths. Lazy adapters and KubernetesCompute are constructed directly;
 * KubernetesCompute only validates pod template and ingress configuration.
 */

const modalEnv = {
	MARIMOHUB_COMPUTE_BACKEND: 'modal',
	MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'tid',
	MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET: 'tsecret',
	MARIMOHUB_COMPUTE_IMAGE: 'img',
};

describe('Kubernetes pod template configuration', () => {
	const key = 'MARIMOHUB_COMPUTE_KUBERNETES_POD_TEMPLATE_FILE';
	const directories: string[] = [];
	function templateFile(source: string): string {
		const dir = mkdtempSync(join(tmpdir(), 'config-pod-template-'));
		directories.push(dir);
		const path = join(dir, 'pod.yaml');
		writeFileSync(path, source);
		return path;
	}
	afterEach(() => {
		for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it('rejects scheduling keys already owned by the Pod template', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				[key]: templateFile('metadata: {annotations: {priority: normal}}'),
				MARIMOHUB_COMPUTE_KUBERNETES_SCHEDULING_METADATA: '{"annotations":{"priority":["high"]}}',
			}),
		).toThrow(/deployment-controlled/);
	});

	it('loads a template at startup without contacting Kubernetes', () => {
		const path = templateFile(
			'spec:\n  serviceAccountName: fabric\n  automountServiceAccountToken: false\n',
		);
		const provider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes', [key]: path });
		expect(provider).toBeInstanceOf(KubernetesCompute);
		expect(configOf(provider).podTemplate).toEqual({
			spec: { serviceAccountName: 'fabric', automountServiceAccountToken: false },
		});
		writeFileSync(path, 'invalid');
		expect(configOf(provider).podTemplate?.spec?.serviceAccountName).toBe('fabric');
	});

	it.each([undefined, '', '   '])(
		'preserves existing configuration with no template: %j',
		(value) => {
			expect(
				configOf(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes', [key]: value }))
					.podTemplate,
			).toBeUndefined();
		},
	);

	it.each([
		'spec: [',
		'null',
		'{"kind":"Deployment"}',
		'spec:\n  containers:\n    - name: kernel',
		'spec:\n  containers:\n    - name: marimo\n      image: image:v1',
	])('reports invalid templates as startup ConfigErrors: %s', (source) => {
		const error = getConfigError(() =>
			makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes', [key]: templateFile(source) }),
		);
		expect(error.opts.variable).toBe(key);
		expect(error.opts.docs).toBe('docs/setup/compute/kubernetes.md');
	});

	it('reports a missing file as a ConfigError', () => {
		const path = templateFile('{}');
		rmSync(path);
		const error = getConfigError(() =>
			makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes', [key]: path }),
		);
		expect(error.opts.variable).toBe(key);
		expect(error.message).toContain('Cannot read pod template file');
	});

	it('does not read Kubernetes templates for other backends', () => {
		expect(
			makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'none', [key]: '/missing/pod.yaml' }),
		).toBeDefined();
	});
});

describe('makeCompute backend selection', () => {
	it('requires an explicit backend (no default)', () => {
		expect(() => makeCompute({})).toThrow(/MARIMOHUB_COMPUTE_BACKEND/);
	});

	it('selects modal', () => {
		expect(makeCompute(modalEnv)).toBeInstanceOf(ModalCompute);
	});

	it('folds a mixed-case modal backend selector', () => {
		expect(makeCompute({ ...modalEnv, MARIMOHUB_COMPUTE_BACKEND: 'Modal' })).toBeInstanceOf(
			ModalCompute,
		);
	});

	it('sets the Modal idle fallback to 1.5x the graceful session timeout', () => {
		expect(
			configOf(makeCompute(modalEnv, { sessionIdleTimeoutMs: Millis.minutes(30) })).idleFallbackMs,
		).toBe(Millis.minutes(45));
	});

	it('forwards the selected Modal environment', () => {
		expect(
			configOf(
				makeCompute({
					...modalEnv,
					MARIMOHUB_COMPUTE_MODAL_ENVIRONMENT: 'notebooks',
				}),
			).environment,
		).toBe('notebooks');
	});

	it('parses deployment-wide Modal secret names', () => {
		expect(
			configOf(
				makeCompute({
					...modalEnv,
					MARIMOHUB_COMPUTE_MODAL_SECRETS: ' shared-credentials, , huggingface, ',
				}),
			).secretNames,
		).toEqual(['shared-credentials', 'huggingface']);
	});

	it('collapses duplicate Modal secret names', () => {
		expect(
			configOf(
				makeCompute({
					...modalEnv,
					MARIMOHUB_COMPUTE_MODAL_SECRETS: 'huggingface, shared, huggingface,shared',
				}),
			).secretNames,
		).toEqual(['huggingface', 'shared']);
	});

	it.each(['my secret', 'a/b', 'x'.repeat(65), 'ap-0123456789abcdefghijkl'])(
		'rejects an invalid Modal secret name: %j',
		(name) => {
			const error = getConfigError(() =>
				makeCompute({ ...modalEnv, MARIMOHUB_COMPUTE_MODAL_SECRETS: `ok, ${name}` }),
			);
			expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_MODAL_SECRETS');
			expect(error.message).toContain(JSON.stringify(name));
		},
	);

	it.each([undefined, '', ' ,  , '])('adds no Modal secrets for an empty list: %j', (value) => {
		expect(
			configOf(makeCompute({ ...modalEnv, MARIMOHUB_COMPUTE_MODAL_SECRETS: value })).secretNames,
		).toBeUndefined();
	});

	it('selects docker', () => {
		expect(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'docker' })).toBeInstanceOf(DockerCompute);
	});

	it('selects podman', () => {
		expect(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'podman' })).toBeInstanceOf(PodmanCompute);
	});

	it.each(['docker', 'podman'])('reserves configured surface ports for %s', (backend) => {
		const surfaces = surfacesFromEnv({
			MARIMOHUB_SURFACES: 'marimo,vscode,opencode',
			MARIMOHUB_SURFACE_VSCODE_PORT: '9443',
			MARIMOHUB_SURFACE_OPENCODE_PORT: '5096',
		});
		const provider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: backend }, { surfaces });
		expect(provider.capabilities?.multiPort).toBe(true);
		expect(configOf(provider).surfacePorts).toEqual([9443, 5096]);
		const defaultProvider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: backend });
		expect(defaultProvider.capabilities?.multiPort).toBe(false);
		expect(configOf(defaultProvider).surfacePorts).toEqual([]);
	});

	it.each(['docker', 'podman'])(
		'uses only the selected %s engine connection settings',
		(backend) => {
			const provider = makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: backend,
				MARIMOHUB_COMPUTE_DOCKER_HOST: 'docker.test',
				MARIMOHUB_COMPUTE_DOCKER_BIND_HOST: '127.0.0.2',
				MARIMOHUB_COMPUTE_DOCKER_NETWORK: 'docker-network',
				MARIMOHUB_COMPUTE_PODMAN_HOST: 'podman.test',
				MARIMOHUB_COMPUTE_PODMAN_BIND_HOST: '127.0.0.3',
				MARIMOHUB_COMPUTE_PODMAN_NETWORK: 'podman-network',
			});
			expect(configOf(provider)).toMatchObject({
				host: `${backend}.test`,
				bindHost: backend === 'docker' ? '127.0.0.2' : '127.0.0.3',
				network: `${backend}-network`,
			});
		},
	);

	describe.each(['docker', 'podman'])('%s network routing', (backend) => {
		const prefix = `MARIMOHUB_COMPUTE_${backend.toUpperCase()}`;
		const routing = `${prefix}_ROUTING`;
		const network = `${prefix}_NETWORK`;
		const ack = `${prefix}_ACK_SHARED_NETWORK`;
		const env = {
			MARIMOHUB_COMPUTE_BACKEND: backend,
			[network]: 'hub-sandboxes',
			[routing]: 'network',
			[ack]: 'true',
		};
		const proxy = { sandboxExposureMode: 'proxy' } as const;

		it('keeps published ports unless explicitly selected, even in proxy mode', () => {
			expect(configOf(makeCompute({ ...env, [routing]: undefined }, proxy))).toMatchObject({
				routing: 'published',
			});
			expect(configOf(makeCompute(env, proxy))).toMatchObject({
				routing: 'network',
				network: 'hub-sandboxes',
			});
			expect(
				getConfigError(() => makeCompute({ ...env, [routing]: 'typo' }, proxy)).opts.variable,
			).toBe(routing);
		});

		it.each([6000, 6667, 10080])(
			'rejects Fetch-blocked VS Code port %i only with network routing',
			(port) => {
				const surfaces = surfacesFromEnv({
					MARIMOHUB_SURFACES: 'marimo,vscode',
					MARIMOHUB_SURFACE_VSCODE_PORT: String(port),
				});
				const options = { ...proxy, surfaces };
				const error = getConfigError(() => makeCompute(env, options));
				expect(error.opts.variable).toBe('MARIMOHUB_SURFACE_VSCODE_PORT');
				expect(error.message).toContain(String(port));
				expect(
					configOf(makeCompute({ ...env, [routing]: 'published' }, options)).surfacePorts,
				).toEqual([port]);
			},
		);

		it('accepts a neighboring VS Code port with network routing', () => {
			const surfaces = surfacesFromEnv({
				MARIMOHUB_SURFACES: 'marimo,vscode',
				MARIMOHUB_SURFACE_VSCODE_PORT: '6001',
			});
			expect(configOf(makeCompute(env, { ...proxy, surfaces })).surfacePorts).toEqual([6001]);
		});

		it('requires proxy exposure', () => {
			expect(() => makeCompute(env, { sandboxExposureMode: 'subdomain' })).toThrow(
				'MARIMOHUB_SANDBOX_EXPOSURE=proxy',
			);
		});

		it.each([undefined, '', ' ', 'bridge', 'host', 'none', 'container:other', 'default'])(
			'rejects network %j',
			(value) => {
				expect(
					getConfigError(() => makeCompute({ ...env, [network]: value }, proxy)).opts.variable,
				).toBe(network);
			},
		);

		it.each([undefined, 'false', '1', 'TRUE'])(
			'rejects shared network acknowledgement %j',
			(value) => {
				const error = getConfigError(() =>
					makeCompute(
						{ ...env, MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED: 'true', [ack]: value },
						proxy,
					),
				);
				expect(error.opts.variable).toBe(ack);
				expect(error.format()).toContain(`${ack}=true`);
			},
		);
	});

	it('rejects Podman network modes that are valid Docker network names', () => {
		for (const name of ['private', 'pasta', 'slirp4netns']) {
			const env = {
				MARIMOHUB_COMPUTE_BACKEND: 'podman',
				MARIMOHUB_COMPUTE_PODMAN_NETWORK: name,
				MARIMOHUB_COMPUTE_PODMAN_ROUTING: 'network',
				MARIMOHUB_COMPUTE_PODMAN_ACK_SHARED_NETWORK: 'true',
			};
			expect(() => makeCompute(env, { sandboxExposureMode: 'proxy' })).toThrow(
				'user-defined network',
			);
		}
	});

	it.each(['docker', 'podman'])('configures the %s sandbox owner tag', (backend) => {
		const key = `MARIMOHUB_COMPUTE_${backend.toUpperCase()}_OWNER_TAG`;
		for (const ownerTag of [undefined, 'hub-prod', '  Hub_1.prod-a\t', 'a'.repeat(63)]) {
			const provider = makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: backend,
				[key]: ownerTag,
			});
			expect(configOf(provider).ownerTag).toBe(ownerTag?.trim());
		}
	});

	it.each(['docker', 'podman'])('treats a blank %s owner tag as unset', (backend) => {
		const key = `MARIMOHUB_COMPUTE_${backend.toUpperCase()}_OWNER_TAG`;
		for (const value of ['', '   ', '\t\n']) {
			const provider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: backend, [key]: value });
			expect(configOf(provider).ownerTag).toBeUndefined();
		}
	});

	it.each(['docker', 'podman'])('rejects invalid %s owner tags at startup', (backend) => {
		const key = `MARIMOHUB_COMPUTE_${backend.toUpperCase()}_OWNER_TAG`;
		for (const value of [
			'team=prod',
			'team prod',
			'team\nprod',
			'team/prod',
			'é',
			'a'.repeat(64),
		]) {
			const error = getConfigError(() =>
				makeCompute({ MARIMOHUB_COMPUTE_BACKEND: backend, [key]: value }),
			);
			expect(error.opts.variable).toBe(key);
			expect(error.opts.remediation).toContain('letters, digits, underscores, dots, and hyphens');
		}
	});

	it.each(['docker', 'podman'])("ignores the other backend's owner tag for %s", (backend) => {
		const otherKey =
			backend === 'docker'
				? 'MARIMOHUB_COMPUTE_PODMAN_OWNER_TAG'
				: 'MARIMOHUB_COMPUTE_DOCKER_OWNER_TAG';
		const env = {
			MARIMOHUB_COMPUTE_BACKEND: backend,
			[otherKey]: 'invalid=other',
		};
		expect(configOf(makeCompute(env)).ownerTag).toBeUndefined();
		expect(
			configOf(
				makeCompute({
					...env,
					[`MARIMOHUB_COMPUTE_${backend.toUpperCase()}_OWNER_TAG`]: 'hub-own',
				}),
			).ownerTag,
		).toBe('hub-own');
	});

	it('forwards Podman-specific connection and network settings', () => {
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'podman',
					MARIMOHUB_COMPUTE_PODMAN_HOST: 'kernels.example.test',
					MARIMOHUB_COMPUTE_PODMAN_BIND_HOST: '0.0.0.0',
					MARIMOHUB_COMPUTE_PODMAN_NETWORK: 'marimohub',
				}),
			),
		).toMatchObject({
			host: 'kernels.example.test',
			bindHost: '0.0.0.0',
			network: 'marimohub',
		});
	});

	it('selects local', () => {
		expect(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'local' })).toBeInstanceOf(LocalCompute);
	});

	it('passes the configured sandbox root to local compute', () => {
		expect(
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'local',
				MARIMOHUB_COMPUTE_LOCAL_ROOT: '/var/lib/marimohub/sandboxes',
			}),
		).toMatchObject({ root: '/var/lib/marimohub/sandboxes' });
	});

	it('selects wandb (the CoreWeave adapter behind the W&B gateway)', () => {
		expect(
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'wandb',
				MARIMOHUB_COMPUTE_WANDB_API_KEY: 'wb-key',
				MARIMOHUB_COMPUTE_IMAGE: 'img',
			}),
		).toBeInstanceOf(coreweave.CoreWeaveCompute);
	});

	it.each(['none', 'noop'])('returns a no-op provider for %s', (backend) => {
		const provider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: backend });
		expect(() => provider.create('sb-x' as never)).toThrow(/No compute backend configured/);
	});

	it('no-op provider proxy resolves to null', async () => {
		const provider = makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'none' });
		expect(await provider.proxy(new Request('http://x/'))).toBeNull();
	});
});

describe('makeCompute fail-fast', () => {
	it('throws for the cloudflare backend (needs a Workers binding)', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'cloudflare' })).toThrow(ConfigError);
	});

	it('preserves the missing-backend error for an empty selector', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: '' })).toThrow(
			/Missing required env var: MARIMOHUB_COMPUTE_BACKEND/,
		);
	});

	it('rejects an unknown backend with the shared enum error', () => {
		const error = getConfigError(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'firecracker' }));

		expect(error.message).toMatch(/Invalid MARIMOHUB_COMPUTE_BACKEND: firecracker/);
		for (const alias of ['noop', 'cloudflare']) {
			expect(error.message).toContain(alias);
			expect(error.opts.remediation).toContain(alias);
		}
	});

	it('requires the modal token id', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'modal' })).toThrow(
			/MARIMOHUB_COMPUTE_MODAL_TOKEN_ID/,
		);
	});

	it('requires the modal token secret', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'modal',
				MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'tid',
				MARIMOHUB_COMPUTE_IMAGE: 'img',
			}),
		).toThrow(/MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET/);
	});

	it('requires a modal image', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'modal',
				MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'tid',
				MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET: 'tsecret',
			}),
		).toThrow(/MARIMOHUB_COMPUTE_IMAGE/);
	});

	it('selects kubernetes', () => {
		expect(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes' })).toBeInstanceOf(
			KubernetesCompute,
		);
	});

	it('selects fargate with strict private-proxy configuration', () => {
		const provider = makeCompute(
			{
				MARIMOHUB_COMPUTE_BACKEND: 'fargate',
				MARIMOHUB_COMPUTE_FARGATE_CLUSTER: 'marimohub',
				MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION: 'kernel:1',
				MARIMOHUB_COMPUTE_FARGATE_SUBNETS: 'subnet-a,subnet-b',
				MARIMOHUB_COMPUTE_FARGATE_SECURITY_GROUPS: 'sg-kernel',
				MARIMOHUB_COMPUTE_FARGATE_OWNER: 'prod-a',
				MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET: 'a'.repeat(32),
			},
			{ sandboxExposureMode: 'proxy' },
		);
		expect(provider).toBeInstanceOf(FargateCompute);
		expect(provider.capabilities).toEqual({ multiPort: true });
	});

	it('rejects an image setting and subdomain exposure for fargate', () => {
		const env = {
			MARIMOHUB_COMPUTE_BACKEND: 'fargate',
			MARIMOHUB_COMPUTE_FARGATE_CLUSTER: 'marimohub',
			MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION: 'kernel:1',
			MARIMOHUB_COMPUTE_FARGATE_SUBNETS: 'subnet-a',
			MARIMOHUB_COMPUTE_FARGATE_SECURITY_GROUPS: 'sg-kernel',
			MARIMOHUB_COMPUTE_FARGATE_OWNER: 'prod-a',
			MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET: 'a'.repeat(32),
		};
		expect(() =>
			makeCompute(
				{ ...env, MARIMOHUB_COMPUTE_IMAGE: 'arbitrary:image' },
				{ sandboxExposureMode: 'proxy' },
			),
		).toThrow(/MARIMOHUB_COMPUTE_IMAGE/);
		expect(() => makeCompute(env)).toThrow(/requires MARIMOHUB_SANDBOX_EXPOSURE=proxy/);
	});

	it('requires a pinned fargate task-definition revision', () => {
		const env = {
			MARIMOHUB_COMPUTE_BACKEND: 'fargate',
			MARIMOHUB_COMPUTE_FARGATE_CLUSTER: 'marimohub',
			MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION: 'kernel',
			MARIMOHUB_COMPUTE_FARGATE_SUBNETS: 'subnet-a',
			MARIMOHUB_COMPUTE_FARGATE_SECURITY_GROUPS: 'sg-kernel',
			MARIMOHUB_COMPUTE_FARGATE_OWNER: 'prod-a',
			MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET: 'a'.repeat(32),
		};
		expect(() => makeCompute(env, { sandboxExposureMode: 'proxy' })).toThrow(/numeric revision/);
		expect(
			makeCompute(
				{
					...env,
					MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION:
						'arn:aws:ecs:us-east-1:123456789012:task-definition/kernel:7',
				},
				{ sandboxExposureMode: 'proxy' },
			),
		).toBeInstanceOf(FargateCompute);
	});

	it('rejects a fargate ready timeout that overflows milliseconds', () => {
		expect(() =>
			makeCompute(
				{
					MARIMOHUB_COMPUTE_BACKEND: 'fargate',
					MARIMOHUB_COMPUTE_FARGATE_CLUSTER: 'marimohub',
					MARIMOHUB_COMPUTE_FARGATE_TASK_DEFINITION: 'kernel:1',
					MARIMOHUB_COMPUTE_FARGATE_SUBNETS: 'subnet-a',
					MARIMOHUB_COMPUTE_FARGATE_SECURITY_GROUPS: 'sg-kernel',
					MARIMOHUB_COMPUTE_FARGATE_OWNER: 'prod-a',
					MARIMOHUB_COMPUTE_FARGATE_AGENT_SECRET: 'a'.repeat(32),
					MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS: String(
						Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1,
					),
				},
				{ sandboxExposureMode: 'proxy' },
			),
		).toThrow(/MARIMOHUB_COMPUTE_FARGATE_READY_TIMEOUT_SECONDS/);
	});

	it('configures kubernetes proxy mode without public ingress settings', () => {
		expect(
			configOf(
				makeCompute(
					{
						MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
						MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'sandboxes.example.net',
						MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_CLASS: 'nginx',
						MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert',
					},
					{ sandboxExposureMode: 'proxy' },
				),
			),
		).toMatchObject({
			exposureMode: 'proxy',
			hostname: undefined,
			ingressClassName: undefined,
			ingressTlsMode: undefined,
			tlsSecretName: undefined,
		});
	});

	it('rejects a public hostname template under kubernetes proxy exposure', () => {
		for (const template of ['https://{id}.{host}', 'http://{name}.{namespace}/{token}']) {
			const error = getConfigError(() =>
				makeCompute(
					{
						MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
						MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: template,
					},
					{ sandboxExposureMode: 'proxy' },
				),
			);
			expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE');
			expect(error.message).toContain(template);
			expect(error.opts.remediation).toContain('{name}.{namespace}');
		}
	});

	it('keeps in-cluster hostname templates under kubernetes proxy exposure', () => {
		const template = 'http://{name}.{namespace}.svc:{port}';
		expect(
			configOf(
				makeCompute(
					{
						MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
						MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: template,
					},
					{ sandboxExposureMode: 'proxy' },
				),
			),
		).toMatchObject({ exposureMode: 'proxy', hostnameTemplate: template });
		expect(
			configOf(
				makeCompute(
					{
						MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
						MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'https://{id}.{host}',
					},
					{ sandboxExposureMode: 'subdomain' },
				),
			),
		).toMatchObject({ hostnameTemplate: 'https://{id}.{host}' });
	});

	it('selects the Kubernetes control transport at startup', () => {
		const env = { MARIMOHUB_COMPUTE_BACKEND: 'kubernetes' };
		expect(configOf(makeCompute(env))).toMatchObject({ control: 'exec' });
		const http = { ...env, MARIMOHUB_COMPUTE_KUBERNETES_CONTROL: 'http' };
		expect(() => makeCompute(http)).toThrow(/KUBERNETES_AGENT_SECRET/);
		expect(
			configOf(makeCompute({ ...http, MARIMOHUB_COMPUTE_KUBERNETES_AGENT_SECRET: 's'.repeat(32) })),
		).toMatchObject({ control: 'http' });
		expect(() => makeCompute({ ...env, MARIMOHUB_COMPUTE_KUBERNETES_CONTROL: 'other' })).toThrow(
			/control mode/,
		);
	});

	it('rejects an invalid kubernetes image pull policy', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY: 'ifnotpresent',
			}),
		).toThrow(/MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY/);
	});

	it('only accepts approved scheduling keys and values for each metadata kind', () => {
		const compute = makeCompute({
			MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
			MARIMOHUB_COMPUTE_KUBERNETES_SCHEDULING_METADATA: JSON.stringify({
				labels: { queue: ['batch', 'interactive'] },
				annotations: { priority: ['high'] },
			}),
		});
		const validate = compute.validateSchedulingMetadata!;
		validate({ labels: { queue: 'batch' }, annotations: { priority: 'high' } });
		expect(() => validate({ labels: { queue: 'other' } })).toThrow(/Unapproved/);
		expect(() => validate({ annotations: { queue: 'batch' } })).toThrow(/Unapproved/);
		expect(() => validate({ labels: { constructor: 'bad' } })).toThrow(/Unapproved/);
	});

	it.each([
		{ labels: { 'bad key': ['batch'] } },
		{ labels: { queue: ['a'.repeat(64)] } },
		{ annotations: { priority: ['é'.repeat(513)] } },
		{ labels: { 'hub.marimo.io/notebook-id': ['spoof'] } },
		{ labels: { 'app.kubernetes.io/managed-by': ['spoof'] } },
		{ annotations: { 'marimohub.io/sandbox-id': ['spoof'] } },
		{ annotations: { 'hub.marimo.io/compute-profile': ['spoof'] } },
		{ labels: { team: ['override'] } },
	])('rejects invalid or reserved scheduling policy %j', (policy) => {
		const error = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS: 'team=analytics',
				MARIMOHUB_COMPUTE_KUBERNETES_SCHEDULING_METADATA: JSON.stringify(policy),
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_SCHEDULING_METADATA');
	});

	it('parses kubernetes pod labels and leaves them unset when empty', () => {
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS:
						' team = data , app.kubernetes.io/part-of=marimohub, flag= ',
				}),
			).extraLabels,
		).toEqual({ team: 'data', 'app.kubernetes.io/part-of': 'marimohub', flag: '' });
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS: ' ',
				}),
			).extraLabels,
		).toBeUndefined();
	});

	it.each(['team', '=owner', ' =owner', 'team=data,=x'])(
		'rejects a kubernetes pod label without a key: %j',
		(labels) => {
			const error = getConfigError(() =>
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS: labels,
				}),
			);
			expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS');
			expect(error.message).toMatch(/expected key=value/);
		},
	);

	it.each([
		['__proto__=data', /label name/],
		['team name=data', /label name/],
		['team=data=prod', /label value/],
		['team=da ta', /label value/],
		[`team=${'x'.repeat(64)}`, /label value/],
		['a/b/c=1', /label key/],
		['-team=data', /label name/],
		['Team.Example.com/owner=x', /DNS prefix/],
	])('rejects a kubernetes pod label Kubernetes would refuse: %j', (labels, detail) => {
		const error = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS: labels,
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_POD_LABELS');
		expect(error.message).toMatch(detail);
	});

	it('forwards a kubernetes run-as uid, including root', () => {
		const k8s = (uid?: string) =>
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_RUN_AS_USER: uid,
				}),
			).runAsUser;
		expect(k8s(undefined)).toBeUndefined();
		// Whitespace must not become uid 0 (root) via Number(' ') === 0.
		expect(k8s(' ')).toBeUndefined();
		expect(k8s('1000')).toBe(1000);
		expect(k8s('0')).toBe(0);
		expect(k8s('4294967295')).toBe(4294967295);
	});

	it.each(['-1', '4294967296', '1.5', 'nobody'])(
		'rejects an invalid kubernetes run-as uid: %s',
		(uid) => {
			const error = getConfigError(() =>
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_RUN_AS_USER: uid,
				}),
			);
			expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_RUN_AS_USER');
		},
	);

	it('forwards kubernetes ingress annotations and default-certificate TLS mode', () => {
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS:
						'{"route.openshift.io/termination":"edge"}',
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'controller-default',
				}),
			),
		).toMatchObject({
			ingressAnnotations: { 'route.openshift.io/termination': 'edge' },
			ingressTlsMode: 'controller-default',
		});
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'default',
				}),
			),
		).toMatchObject({ ingressTlsMode: 'controller-default' });
	});

	it('forwards explicit disabled mode without a TLS secret', () => {
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled',
				}),
			),
		).toMatchObject({ ingressTlsMode: 'disabled', tlsSecretName: undefined });
	});

	it('preserves implicit TLS-secret behavior for kubernetes ingress', () => {
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert',
				}),
			),
		).toMatchObject({ ingressTlsMode: 'secret', tlsSecretName: 'wildcard-cert' });
		expect(configOf(makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'kubernetes' }))).toMatchObject({
			ingressTlsMode: 'controller-default',
		});
	});

	it('reserves surface ports and advertises multiPort for kubernetes with a surface', () => {
		const surfaces = surfacesFromEnv({ MARIMOHUB_SURFACES: 'marimo,vscode' });
		const compute = makeCompute(
			{
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
			},
			{ surfaces },
		);
		expect(compute.capabilities).toEqual({ multiPort: true });
		expect(configOf(compute)).toMatchObject({
			surfacePorts: [8443],
			hostnameTemplate: 'https://{id}-{port}.{host}',
		});
	});

	it('rejects a kubernetes subdomain template whose ports share a destination', () => {
		const surfaces = surfacesFromEnv({ MARIMOHUB_SURFACES: 'marimo,vscode' });
		const error = getConfigError(() =>
			makeCompute(
				{
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
					MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'https://{id}.{host}',
				},
				{ surfaces },
			),
		);
		expect(error.message).toMatch(/both resolve to/);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE');
	});

	it.each([
		'https://{id}.{host}:{port}',
		'https://{id}-{port}.{host}:8443',
		'https://{id}-{port}.{host}:443',
	])('rejects a kubernetes subdomain template with an authority port: %s', (template) => {
		const surfaces = surfacesFromEnv({ MARIMOHUB_SURFACES: 'marimo,vscode' });
		const error = getConfigError(() =>
			makeCompute(
				{
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
					MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: template,
				},
				{ surfaces },
			),
		);
		expect(error.message).toMatch(/authority port/);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE');
	});

	it('requires URL schemes that match the kubernetes ingress TLS mode', () => {
		const disabledError = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled',
			}),
		);
		expect(disabledError.message).toMatch(/requires an http:\/\//);
		expect(disabledError.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE');
		const enabledError = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
				MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'http://{id}.{host}',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'controller-default',
			}),
		);
		expect(enabledError.message).toMatch(/requires an https:\/\//);
		expect(enabledError.opts.variable).toBe('MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE');
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
					MARIMOHUB_COMPUTE_SANDBOX_HOSTNAME: 'kernels.example.com',
					MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'http://{id}.{host}',
					MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled',
				}),
			),
		).toMatchObject({ ingressTlsMode: 'disabled' });
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'HTTPS://{id}.{host}',
			}),
		).not.toThrow();
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_HOSTNAME_TEMPLATE: 'HTTP://{id}.{host}',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled',
			}),
		).not.toThrow();
	});

	it.each([
		'not-json',
		'[]',
		'{"route.openshift.io/termination":true}',
		'{"":"edge"}',
		'{"Example.com/name":"edge"}',
		`{"example.com/${'a'.repeat(64)}":"edge"}`,
	])('rejects invalid kubernetes ingress annotations: %s', (annotations) => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS: annotations,
			}),
		).toThrow(/MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_ANNOTATIONS/);
	});

	it('rejects invalid or contradictory kubernetes ingress TLS settings', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'other',
			}),
		).toThrow(/MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE/);
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'secret',
			}),
		).toThrow(/requires a TLS secret name/);
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'controller-default',
				MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert',
			}),
		).toThrow(/conflicts with a TLS secret name/);
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_INGRESS_TLS_MODE: 'disabled',
				MARIMOHUB_COMPUTE_KUBERNETES_TLS_SECRET: 'wildcard-cert',
			}),
		).toThrow(/conflicts with a TLS secret name/);
	});

	it('requires the e2b api key before constructing the adapter', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'e2b' })).toThrow(
			/MARIMOHUB_COMPUTE_E2B_API_KEY/,
		);
	});

	it('requires the boxd api key before constructing the adapter', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'boxd' })).toThrow(
			/MARIMOHUB_COMPUTE_BOXD_API_KEY/,
		);
	});

	it('requires the coreweave api key before constructing the adapter', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'coreweave' })).toThrow(
			/MARIMOHUB_COMPUTE_COREWEAVE_API_KEY/,
		);
	});

	it.each([
		[undefined, 'auto'],
		['', 'auto'],
		['direct', 'direct'],
		['auto', 'auto'],
		['gateway', 'gateway'],
		[' AUTO ', 'auto'],
	])('configures CoreWeave data connections from %j as %s', (value, expected) => {
		const provider = makeCompute({
			MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
			MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
			MARIMOHUB_COMPUTE_COREWEAVE_DATA_PLANE_MODE: value,
		});
		expect(configOf(provider)).toMatchObject({ dataPlaneMode: expected });
	});

	it('rejects an unknown CoreWeave data connection mode at startup', () => {
		const error = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
				MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
				MARIMOHUB_COMPUTE_COREWEAVE_DATA_PLANE_MODE: 'invalid',
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_COREWEAVE_DATA_PLANE_MODE');
		expect(error.message).toContain('expected direct, auto, gateway');
	});

	it('requires the wandb api key before constructing the adapter', () => {
		expect(() => makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'wandb' })).toThrow(
			/MARIMOHUB_COMPUTE_WANDB_API_KEY/,
		);
	});

	it('rejects an unknown coreweave object-storage permission', () => {
		expect(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
				MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
				MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_BUCKETS: 'org-data',
				MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION: 'write-only',
			}),
		).toThrow(/OBJECT_STORAGE_PERMISSION/);
	});
});

describe('usesSandboxNativeObjectStorage', () => {
	it('is true only for the coreweave backend with a non-empty bucket list', () => {
		const buckets = { MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_BUCKETS: 'org-data' };
		expect(
			usesSandboxNativeObjectStorage({ MARIMOHUB_COMPUTE_BACKEND: 'coreweave', ...buckets }),
		).toBe(true);
		expect(usesSandboxNativeObjectStorage({ MARIMOHUB_COMPUTE_BACKEND: 'coreweave' })).toBe(false);
		expect(usesSandboxNativeObjectStorage({ MARIMOHUB_COMPUTE_BACKEND: 'modal', ...buckets })).toBe(
			false,
		);
		expect(usesSandboxNativeObjectStorage(buckets)).toBe(false);
	});

	it('stays false for wandb (CAIOS vending is unconfirmed through the W&B gateway)', () => {
		expect(
			usesSandboxNativeObjectStorage({
				MARIMOHUB_COMPUTE_BACKEND: 'wandb',
				MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_BUCKETS: 'org-data',
			}),
		).toBe(false);
	});
});

describe('sandbox image list', () => {
	it('resolveSandboxImages parses MARIMOHUB_COMPUTE_IMAGE as a comma-separated list', () => {
		expect(
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'modal',
				MARIMOHUB_COMPUTE_IMAGE: 'img-a, img-b,img-c',
			}),
		).toEqual(['img-a', 'img-b', 'img-c']);
		expect(resolveSandboxImages({})).toEqual([]);
	});

	it.each(['local', 'none', 'noop', 'fargate'])(
		'resolveSandboxImages is empty for %s',
		(backend) => {
			expect(
				resolveSandboxImages({
					MARIMOHUB_COMPUTE_BACKEND: backend,
					MARIMOHUB_COMPUTE_IMAGE: 'img',
				}),
			).toEqual([]);
		},
	);

	it('resolveSandboxImages prefers the e2b template list over the image list', () => {
		expect(
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'e2b',
				MARIMOHUB_COMPUTE_E2B_TEMPLATE: 'tpl-a,tpl-b',
				MARIMOHUB_COMPUTE_IMAGE: 'img-a,img-b',
			}),
		).toEqual(['tpl-a', 'tpl-b']);
		expect(
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'e2b',
				MARIMOHUB_COMPUTE_IMAGE: 'img-a,img-b',
			}),
		).toEqual(['img-a', 'img-b']);
	});

	it('preserves named Modal references in a mixed image list', () => {
		const env = {
			...modalEnv,
			MARIMOHUB_COMPUTE_IMAGE: 'modal://marimo-sandbox:v1, ghcr.io/acme/marimo:latest',
		};

		expect(configOf(makeCompute(env)).image).toBe('modal://marimo-sandbox:v1');
		expect(resolveSandboxImages(env)).toEqual([
			'modal://marimo-sandbox:v1',
			'ghcr.io/acme/marimo:latest',
		]);
	});

	it.each(['docker', 'podman', 'kubernetes', 'coreweave', 'wandb', 'e2b', 'boxd', 'cloudflare'])(
		'rejects modal:// image references for %s at startup',
		(backend) => {
			const error = getConfigError(() =>
				resolveSandboxImages({
					MARIMOHUB_COMPUTE_BACKEND: backend,
					MARIMOHUB_COMPUTE_IMAGE: 'ghcr.io/acme/marimo:latest, modal://marimo-sandbox:v1',
				}),
			);
			expect(error.message).toContain('modal://marimo-sandbox:v1');
			expect(error.message).toContain(backend);
			expect(error.opts).toMatchObject({
				variable: 'MARIMOHUB_COMPUTE_IMAGE',
				docs: 'docs/configuration.md#compute',
			});
			expect(error.opts.remediation).toContain('MARIMOHUB_COMPUTE_BACKEND=modal');
		},
	);

	it('rejects modal:// e2b template references against the template variable', () => {
		const error = getConfigError(() =>
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'e2b',
				MARIMOHUB_COMPUTE_E2B_TEMPLATE: 'modal://tpl',
				MARIMOHUB_COMPUTE_IMAGE: 'img-a',
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_E2B_TEMPLATE');
		expect(
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'e2b',
				MARIMOHUB_COMPUTE_E2B_TEMPLATE: 'tpl-a',
				MARIMOHUB_COMPUTE_IMAGE: 'modal://ignored',
			}),
		).toEqual(['tpl-a']);
	});

	it.each(['modal', 'library', 'local'])('accepts modal:// image entries for %s', (backend) => {
		expect(() =>
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: backend,
				MARIMOHUB_COMPUTE_IMAGE: 'modal://marimo-sandbox:v1',
			}),
		).not.toThrow();
	});

	it('constructs providers with the first image as their default', () => {
		expect(
			configOf(makeCompute({ ...modalEnv, MARIMOHUB_COMPUTE_IMAGE: 'img-a,img-b' })).image,
		).toBe('img-a');
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'docker',
					MARIMOHUB_COMPUTE_IMAGE: 'img-a,img-b',
				}),
			).image,
		).toBe('img-a');
		expect(
			configOf(
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'podman',
					MARIMOHUB_COMPUTE_IMAGE: 'img-a,img-b',
				}),
			).image,
		).toBe('img-a');
	});

	it('e2b template default is the first template id', () => {
		const compute = makeCompute({
			MARIMOHUB_COMPUTE_BACKEND: 'e2b',
			MARIMOHUB_COMPUTE_E2B_API_KEY: 'key',
			MARIMOHUB_COMPUTE_E2B_TEMPLATE: 'tpl-a,tpl-b',
		});
		expect(configOf(compute).template).toBe('tpl-a');
	});

	it('resolveSandboxImages prefers the boxd snapshot list over the image list', () => {
		expect(
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'boxd',
				MARIMOHUB_COMPUTE_BOXD_SNAPSHOT: 'snap-a, snap-b',
				MARIMOHUB_COMPUTE_IMAGE: 'img-a',
			}),
		).toEqual(['snap-a', 'snap-b']);
		const error = getConfigError(() =>
			resolveSandboxImages({
				MARIMOHUB_COMPUTE_BACKEND: 'boxd',
				MARIMOHUB_COMPUTE_BOXD_SNAPSHOT: 'modal://snap',
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_BOXD_SNAPSHOT');
		expect(error.opts.remediation).toContain('boxd snapshot names');
	});

	it('wires the boxd backend from its variables', () => {
		const compute = makeCompute({
			MARIMOHUB_COMPUTE_BACKEND: 'boxd',
			MARIMOHUB_COMPUTE_BOXD_API_KEY: 'key',
			MARIMOHUB_COMPUTE_BOXD_SNAPSHOT: 'snap-a,snap-b',
			MARIMOHUB_COMPUTE_BOXD_ORG: 'acme',
			MARIMOHUB_COMPUTE_BOXD_REGION: 'nyc',
			MARIMOHUB_COMPUTE_BOXD_OWNER_TAG: 'hub-a',
			MARIMOHUB_COMPUTE_BOXD_NAME_PREFIX: 'hub-a-',
			MARIMOHUB_COMPUTE_BOXD_LABELS: 'team=data, env=prod',
			MARIMOHUB_COMPUTE_WORKDIR: '/srv/nb',
		});
		expect(compute.capabilities?.multiPort).toBe(true);
		expect(configOf(compute)).toEqual({
			apiKey: 'key',
			snapshot: 'snap-a',
			org: 'acme',
			region: 'nyc',
			ownerTag: 'hub-a',
			namePrefix: 'hub-a-',
			labels: { team: 'data', env: 'prod' },
			workdir: '/srv/nb',
		});
	});

	it('defaults the boxd lifetime cap to twice the session lifetime', () => {
		const env = { MARIMOHUB_COMPUTE_BACKEND: 'boxd', MARIMOHUB_COMPUTE_BOXD_API_KEY: 'key' };
		expect(
			configOf(makeCompute(env, { sessionMaxLifetimeSeconds: Seconds.of(3600) }))
				.maxLifetimeSeconds,
		).toBe(7200);
		expect(() =>
			makeCompute(
				{ ...env, MARIMOHUB_COMPUTE_BOXD_MAX_LIFETIME_SECONDS: '60' },
				{ sessionMaxLifetimeSeconds: Seconds.of(3600) },
			),
		).toThrow(/MARIMOHUB_COMPUTE_BOXD_MAX_LIFETIME_SECONDS/);
	});

	it('rejects a boxd label without a key', () => {
		const error = getConfigError(() =>
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'boxd',
				MARIMOHUB_COMPUTE_BOXD_API_KEY: 'key',
				MARIMOHUB_COMPUTE_BOXD_LABELS: 'team=data,=x',
			}),
		);
		expect(error.opts.variable).toBe('MARIMOHUB_COMPUTE_BOXD_LABELS');
	});

	it('modal rejects an image value that parses to an empty list', () => {
		expect(() => makeCompute({ ...modalEnv, MARIMOHUB_COMPUTE_IMAGE: ' , ' })).toThrow(
			/at least one image/,
		);
	});
});

describe('provider lifetime backstop', () => {
	const KEY = 'MARIMOHUB_COMPUTE_COREWEAVE_MAX_LIFETIME_SECONDS';

	it('defaults to 2× the session TTL when unset', () => {
		expect(resolveLifetimeBackstop({}, KEY, Seconds.of(14400))).toBe(28800);
	});

	it('is undefined when unset and no session TTL is provided', () => {
		expect(resolveLifetimeBackstop({}, KEY)).toBeUndefined();
	});

	it('honors an explicit value >= the session TTL', () => {
		expect(resolveLifetimeBackstop({ [KEY]: '14400' }, KEY, Seconds.of(14400))).toBe(14400);
		expect(resolveLifetimeBackstop({ [KEY]: '86400' }, KEY, Seconds.of(14400))).toBe(86400);
	});

	it('rejects an explicit value below the session TTL (would SIGKILL before the graceful save)', () => {
		expect(() => resolveLifetimeBackstop({ [KEY]: '3600' }, KEY, Seconds.of(14400))).toThrow(
			ConfigError,
		);
		expect(() => resolveLifetimeBackstop({ [KEY]: '3600' }, KEY, Seconds.of(14400))).toThrow(
			/must be >= the session TTL/,
		);
	});

	it('fails fast through makeCompute for a coreweave cap below the session TTL', () => {
		expect(() =>
			makeCompute(
				{
					MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
					MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
					MARIMOHUB_COMPUTE_COREWEAVE_MAX_LIFETIME_SECONDS: '3600',
				},
				{ sessionMaxLifetimeSeconds: Seconds.of(14400) },
			),
		).toThrow(/must be >= the session TTL/);
	});

	it('fails fast through makeCompute for a wandb cap below the session TTL', () => {
		expect(() =>
			makeCompute(
				{
					MARIMOHUB_COMPUTE_BACKEND: 'wandb',
					MARIMOHUB_COMPUTE_WANDB_API_KEY: 'wb-key',
					MARIMOHUB_COMPUTE_WANDB_MAX_LIFETIME_SECONDS: '3600',
				},
				{ sessionMaxLifetimeSeconds: Seconds.of(14400) },
			),
		).toThrow(/must be >= the session TTL/);
	});
});

describe('makeCompute local port range', () => {
	it('accepts a valid "start-end" range', () => {
		expect(
			makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'local',
				MARIMOHUB_COMPUTE_LOCAL_PORTS: '2718-2723',
			}),
		).toBeInstanceOf(LocalCompute);
	});

	it.each(['2718', '2718_2723', 'abc-def', '2718-'])(
		'throws ConfigError on the malformed range %o',
		(ports) => {
			expect(() =>
				makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'local', MARIMOHUB_COMPUTE_LOCAL_PORTS: ports }),
			).toThrow(/Invalid MARIMOHUB_COMPUTE_LOCAL_PORTS/);
		},
	);

	it.each(['3000-2999', '0-1', '1-65536', `${'9'.repeat(400)}-${'9'.repeat(400)}`])(
		'throws ConfigError on the invalid range %o',
		(ports) => {
			expect(() =>
				makeCompute({ MARIMOHUB_COMPUTE_BACKEND: 'local', MARIMOHUB_COMPUTE_LOCAL_PORTS: ports }),
			).toThrow(/Invalid MARIMOHUB_COMPUTE_LOCAL_PORTS/);
		},
	);
});

describe('optional compute configuration', () => {
	describe('makeCompute coreweave', () => {
		const env = {
			MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
			MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
		};
		it('passes kernel annotations to the configured ingress publisher', () => {
			const createPublisher = vi.spyOn(coreweave, 'createKernelIngressPublisher');
			const annotations = {
				'traefik.ingress.kubernetes.io/router.middlewares': 'sandboxes-compress@kubernetescrd',
			};
			try {
				const provider = makeCompute({
					...env,
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE: 'sandboxes',
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS: JSON.stringify(annotations),
				});
				expect(createPublisher).toHaveBeenCalledExactlyOnceWith({
					namespace: 'sandboxes',
					ingressClassName: 'traefik',
					ingressAnnotations: annotations,
				});
				expect(configOf(provider).kernelIngress).toBe(createPublisher.mock.results[0].value);
			} finally {
				createPublisher.mockRestore();
			}
		});
		it.each(['not-json', '[]', '{"a":1}', '{"bad/key/name":"x"}'])(
			'rejects malformed kernel annotations: %s',
			(annotations) => {
				expect(() =>
					makeCompute({
						...env,
						MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE: 'sandboxes',
						MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS: annotations,
					}),
				).toThrow(/MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS/);
			},
		);
		it('rejects annotations without a namespace', () => {
			expect(() =>
				makeCompute({ ...env, MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS: '{"a":"b"}' }),
			).toThrow(/requires MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE/);
		});

		it.each([
			[undefined, 'sandboxes-compress@kubernetescrd'],
			[
				'sandboxes-auth@kubernetescrd',
				'sandboxes-auth@kubernetescrd,sandboxes-compress@kubernetescrd',
			],
			[
				' sandboxes-auth@kubernetescrd, sandboxes-compress@kubernetescrd ',
				'sandboxes-auth@kubernetescrd,sandboxes-compress@kubernetescrd',
			],
			[
				'sandboxes-compress@kubernetescrd,,sandboxes-auth@kubernetescrd',
				'sandboxes-compress@kubernetescrd,sandboxes-auth@kubernetescrd',
			],
		])('merges middleware references with existing annotations: %s', (existing, expected) => {
			const createPublisher = vi.spyOn(coreweave, 'createKernelIngressPublisher');
			const annotation = 'traefik.ingress.kubernetes.io/router.middlewares';
			try {
				makeCompute({
					...env,
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE: 'sandboxes',
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS: JSON.stringify({
						'example.com/annotation': 'preserved',
						[annotation]: existing,
					}),
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE:
						' sandboxes-compress@kubernetescrd ',
				});
				expect(createPublisher).toHaveBeenCalledExactlyOnceWith({
					namespace: 'sandboxes',
					ingressClassName: 'traefik',
					ingressAnnotations: {
						'example.com/annotation': 'preserved',
						[annotation]: expected,
					},
				});
			} finally {
				createPublisher.mockRestore();
			}
		});

		it('rejects the compression middleware without an ingress namespace', () => {
			expect(() =>
				makeCompute({
					...env,
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE:
						'sandboxes-compress@kubernetescrd',
				}),
			).toThrow(
				'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE requires MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE',
			);
		});

		it('checks the combined annotation size after appending the compression middleware', () => {
			const error = getConfigError(() =>
				makeCompute({
					...env,
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_NAMESPACE: 'sandboxes',
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS: JSON.stringify({
						a: 'x'.repeat(256 * 1024 - 1),
					}),
					MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE:
						'sandboxes-compress@kubernetescrd',
				}),
			);
			expect(error.message).toMatch(/Invalid combined CoreWeave ingress annotations.*256 KiB/);
			expect(error.opts.remediation).toContain('MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_ANNOTATIONS');
			expect(error.opts.remediation).toContain(
				'MARIMOHUB_COMPUTE_COREWEAVE_INGRESS_COMPRESSION_MIDDLEWARE',
			);
		});

		it('treats an empty MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION as unset', () => {
			expect(() =>
				makeCompute({
					MARIMOHUB_COMPUTE_BACKEND: 'coreweave',
					MARIMOHUB_COMPUTE_COREWEAVE_API_KEY: 'key',
					MARIMOHUB_COMPUTE_COREWEAVE_OBJECT_STORAGE_PERMISSION: '',
				}),
			).not.toThrow();
		});
	});

	describe('makeCompute kubernetes', () => {
		it('treats an empty MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY as unset', () => {
			const provider = makeCompute({
				MARIMOHUB_COMPUTE_BACKEND: 'kubernetes',
				MARIMOHUB_COMPUTE_KUBERNETES_IMAGE_PULL_POLICY: '',
			});
			expect(configOf(provider).imagePullPolicy).toBeUndefined();
		});
	});
});
