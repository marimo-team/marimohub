import { describe, expect, it, vi } from 'vitest';
import { loadKubeConfig } from './kubeConfig';

function loader() {
	return { loadFromCluster: vi.fn(), loadFromDefault: vi.fn() };
}

describe('loadKubeConfig', () => {
	it('loads the default kubeconfig outside Kubernetes', () => {
		const kc = loader();
		loadKubeConfig(kc, {});
		expect(kc.loadFromDefault).toHaveBeenCalledOnce();
		expect(kc.loadFromCluster).not.toHaveBeenCalled();
	});

	it('loads the in-cluster configuration when the service host and port are set', () => {
		const kc = loader();
		loadKubeConfig(kc, { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' });
		expect(kc.loadFromCluster).toHaveBeenCalledOnce();
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});

	it.each([
		{ KUBERNETES_SERVICE_HOST: '10.0.0.1' },
		{ KUBERNETES_SERVICE_PORT: '443' },
		{ KUBERNETES_SERVICE_HOST: ' ', KUBERNETES_SERVICE_PORT: '443' },
	])('rejects partial in-cluster configuration %#', (env) => {
		const kc = loader();
		expect(() => loadKubeConfig(kc, env)).toThrow(
			'In-cluster Kubernetes configuration is incomplete.',
		);
		expect(kc.loadFromCluster).not.toHaveBeenCalled();
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});

	it('does not hide an in-cluster loading failure with a local kubeconfig fallback', () => {
		const kc = loader();
		kc.loadFromCluster.mockImplementation(() => {
			throw new Error('cluster configuration failed');
		});
		expect(() =>
			loadKubeConfig(kc, { KUBERNETES_SERVICE_HOST: '10.0.0.1', KUBERNETES_SERVICE_PORT: '443' }),
		).toThrow('cluster configuration failed');
		expect(kc.loadFromDefault).not.toHaveBeenCalled();
	});
});
