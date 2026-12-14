import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { KubernetesCompute } from '../../../packages/compute-kubernetes/src/index.ts';

const config = {
	namespace: 'marimo-kernels',
	image: 'mh-acceptance-kernel:local',
	imagePullPolicy: 'Never',
	control: 'http',
	exposureMode: 'proxy',
	agentSecret: randomBytes(32).toString('hex'),
};
const provider = new KubernetesCompute(config);
const id = 'sb-aaaaaaaaaaaaaaaa';
const kernel = provider.create(id);
const sibling = provider.create('sb-bbbbbbbbbbbbbbbb');

try {
	await kernel.ready();
	const bytes = Buffer.from([0, 255, 128, 10]);
	await kernel.writeFiles([{ path: '/workspace/data.bin', content: bytes }]);
	const process = await kernel.startProcess(
		'marimo edit /workspace/test.py --headless --host 0.0.0.0 --port 2718 --no-token',
	);
	await process.waitForPort(2718, { timeout: 30_000 });
	const { url } = await kernel.exposePort(2718, { hostname: '' });
	const health = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(10_000) });
	assert.equal(health.status, 200);
	console.log('Notebook reachable through the kernel Service');

	const wrongKey = new KubernetesCompute({
		...config,
		agentSecret: randomBytes(32).toString('hex'),
	});
	await assert.rejects(wrongKey.connectExisting(id).ready(), /TLS authentication failed/);
	const reconnected = new KubernetesCompute(config).connectExisting(id);
	const file = await reconnected.readFileBounded('/workspace/data.bin', {
		maxBytes: bytes.length,
		timeoutMs: 10_000,
	});
	assert.deepEqual(file, { success: true, encoding: 'base64', content: bytes.toString('base64') });
	console.log('Fresh adapter recovered binary data and rejected an incorrect key');

	const address = (await kernel.exec('hostname -i')).stdout.trim().split(/\s+/)[0];
	assert.ok(isIP(address));
	const probe = `import socket
try:
    socket.create_connection(("${address}", 2717), timeout=3).close()
except TimeoutError:
    print("blocked")
`;
	const result = await sibling.execInput('python3 -I -', Buffer.from(probe), { timeout: 10_000 });
	assert.equal(result.success, true, result.stderr);
	assert.equal(result.stdout.trim(), 'blocked', 'Sibling Pod could reach the private control port');
	console.log('NetworkPolicy blocked sibling TCP access to the healthy agent');
} finally {
	await Promise.all([sibling.destroy(), kernel.destroy()]);
}
