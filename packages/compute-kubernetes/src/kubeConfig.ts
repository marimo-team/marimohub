import { existsSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import type { KubeConfig } from '@kubernetes/client-node';

const serviceAccount = '/var/run/secrets/kubernetes.io/serviceaccount';
const tokenFile = `${serviceAccount}/token`;

export function loadKubeConfig(
	kc: Pick<KubeConfig, 'loadFromClusterAndUser' | 'loadFromDefault'>,
	env: NodeJS.ProcessEnv = process.env,
	hasServiceAccountToken = () => existsSync(tokenFile),
): void {
	const host = env.KUBERNETES_SERVICE_HOST?.trim();
	const port = env.KUBERNETES_SERVICE_PORT?.trim();
	if (Boolean(host) !== Boolean(port)) {
		throw new Error('In-cluster Kubernetes configuration is incomplete.');
	}
	if (!host && !hasServiceAccountToken()) {
		kc.loadFromDefault();
		return;
	}

	const serverHost = host && isIPv6(host) ? `[${host}]` : host || 'kubernetes.default.svc';
	const serverPort = port || '443';
	const scheme = ['80', '8080', '8001'].includes(serverPort) ? 'http' : 'https';
	kc.loadFromClusterAndUser(
		{
			name: 'inCluster',
			server: `${scheme}://${serverHost}:${serverPort}`,
			caFile: `${serviceAccount}/ca.crt`,
			skipTLSVerify: false,
		},
		{
			name: 'inClusterUser',
			authProvider: { name: 'tokenFile', config: { tokenFile } },
		},
	);
}
