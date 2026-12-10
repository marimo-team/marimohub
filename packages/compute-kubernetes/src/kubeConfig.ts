import type { KubeConfig } from '@kubernetes/client-node';

export function loadKubeConfig(
	kc: Pick<KubeConfig, 'loadFromCluster' | 'loadFromDefault'>,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const host = env.KUBERNETES_SERVICE_HOST?.trim();
	const port = env.KUBERNETES_SERVICE_PORT?.trim();
	if (host && port) {
		kc.loadFromCluster();
		return;
	}
	if (host || port) throw new Error('In-cluster Kubernetes configuration is incomplete.');
	kc.loadFromDefault();
}
