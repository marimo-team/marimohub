import { KubeConfig } from '@kubernetes/client-node';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadKubeConfig } from './kubeConfig';

function loader() {
	return { loadFromClusterAndUser: vi.fn(), loadFromDefault: vi.fn() };
}

describe('loadKubeConfig', () => {
	it('loads the default kubeconfig outside Kubernetes', () => {
		const kc = loader();
		loadKubeConfig(kc, {}, () => false);
		expect(kc.loadFromDefault).toHaveBeenCalledOnce();
		expect(kc.loadFromClusterAndUser).not.toHaveBeenCalled();
	});

	it('loads the in-cluster configuration when the service host and port are set', () => {
		const kc = loader();
		loadKubeConfig(kc, { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' });
		expect(kc.loadFromClusterAndUser).toHaveBeenCalledOnce();
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});

	afterEach(() => vi.unstubAllEnvs());

	it.each([
		[{}, 'https://kubernetes.default.svc:443'],
		[
			{ KUBERNETES_SERVICE_HOST: ' ', KUBERNETES_SERVICE_PORT: ' ' },
			'https://kubernetes.default.svc:443',
		],
		[
			{ KUBERNETES_SERVICE_HOST: ' 10.0.0.1 ', KUBERNETES_SERVICE_PORT: ' 443 ' },
			'https://10.0.0.1:443',
		],
		[
			{ KUBERNETES_SERVICE_HOST: '2001:db8::1', KUBERNETES_SERVICE_PORT: '8080' },
			'http://[2001:db8::1]:8080',
		],
	] as const)('configures the service account for %j', (env, server) => {
		const kc = new KubeConfig();
		vi.stubEnv('KUBECONFIG', '/unused-kubeconfig');
		loadKubeConfig(kc, env, () => true);
		expect(kc.getCurrentCluster()).toMatchObject({
			server,
			caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
			skipTLSVerify: false,
		});
		expect(kc.getCurrentUser()?.authProvider).toEqual({
			name: 'tokenFile',
			config: { tokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token' },
		});
	});

	it('reads KUBECONFIG outside the cluster and surfaces a missing file', () => {
		const dir = mkdtempSync(join(tmpdir(), 'hub-kubeconfig-'));
		try {
			const file = join(dir, 'config');
			vi.stubEnv('KUBECONFIG', file);
			const kc = new KubeConfig();
			expect(() => loadKubeConfig(kc, {}, () => false)).toThrow(/ENOENT/);
			writeFileSync(
				file,
				JSON.stringify({
					clusters: [{ name: 'dev', cluster: { server: 'https://dev.example' } }],
					contexts: [{ name: 'dev', context: { cluster: 'dev', user: 'dev' } }],
					users: [{ name: 'dev', user: {} }],
					'current-context': 'dev',
				}),
			);
			loadKubeConfig(kc, {}, () => false);
			expect(kc.getCurrentCluster()?.server).toBe('https://dev.example');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each([
		{ KUBERNETES_SERVICE_HOST: '10.0.0.1' },
		{ KUBERNETES_SERVICE_PORT: '443' },
		{ KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: ' ' },
		{ KUBERNETES_SERVICE_HOST: ' ', KUBERNETES_SERVICE_PORT: '443' },
	])('rejects partial in-cluster configuration %#', (env) => {
		const kc = loader();
		expect(() => loadKubeConfig(kc, env, () => true)).toThrow(
			'In-cluster Kubernetes configuration is incomplete.',
		);
		expect(kc.loadFromClusterAndUser).not.toHaveBeenCalled();
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});

	it('does not hide an in-cluster loading failure with a local kubeconfig fallback', () => {
		const kc = loader();
		kc.loadFromClusterAndUser.mockImplementation(() => {
			throw new Error('cluster configuration failed');
		});
		expect(() =>
			loadKubeConfig(kc, { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' }),
		).toThrow('cluster configuration failed');
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});
});
