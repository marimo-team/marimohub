import { exec } from 'node:child_process';
import {
	MAX_READ_BATCH_FILES,
	readBoundedFiles,
} from '../../packages/compute-commons/src/boundedRead';
import {
	directFiles,
	readFileRanges,
	writeFileRanges,
} from '../../packages/compute-commons/src/fileStream';
import type { LocalCompute } from '../../packages/compute-local/src/index';
import { createSandboxId } from '../../packages/core/src/ids';

// Let storage accept the bytes, then simulate a connection lost before the helper sees a status.
const dropPutResponse = `import http.client, sys
receive = http.client.HTTPSConnection.getresponse
def drop(self):
    response = receive(self)
    if self._method == "PUT" and response.status == 200:
        response.close()
        print("dropped", file=sys.stderr)
        raise http.client.RemoteDisconnected()
    return response
http.client.HTTPSConnection.getresponse = drop
`;

type Limits = { timeout: number; maxOutputBytes: number };

export function makeSandbox(
	compute: LocalCompute,
	ca: string | undefined,
	calls: Record<string, number>,
	dropPut: boolean,
) {
	const instance = compute.create(createSandboxId());
	const host = (path: string) => instance.resolveProcessPath!(path);
	const count = (name: string) => {
		calls[name] = (calls[name] ?? 0) + 1;
	};
	function run(command: string, input: Uint8Array, limits: Limits, drop = false) {
		return new Promise<{ success: boolean; stdout: string; stderr: string }>((resolve) => {
			// Some system Pythons ignore SSL_CERT_FILE. Trust just the disposable CA.
			const script = ca
				? command.replace(
						"python3 -I -c '",
						`python3 -I -c 'import ssl,os; ssl._create_default_https_context = lambda: ssl.create_default_context(cafile=os.environ["TEST_CA"]); ${
							drop ? dropPutResponse : ''
						}`,
					)
				: command;
			const child = exec(
				script,
				{
					timeout: limits.timeout,
					maxBuffer: limits.maxOutputBytes,
					env: { PATH: process.env.PATH, TEST_CA: ca },
				},
				(error, stdout, stderr) => {
					if (drop && stderr === 'dropped\n') count('droppedPut');
					resolve({ success: !error, stdout, stderr });
				},
			);
			child.stdin!.on('error', () => child.kill()).end(input);
		});
	}
	const read = (cmd: string, options: Limits) => run(cmd, new Uint8Array(), options);
	const files = directFiles((...args) => run(...args, dropPut));
	instance.directFiles = {
		fingerprint(path, size) {
			count('fingerprint');
			return files.fingerprint(host(path), size);
		},
		upload(path, size, version, request) {
			count('signedPut');
			return files.upload(host(path), size, version, request);
		},
		download(path, size, request) {
			count('signedGet');
			return files.download(host(path), size, request);
		},
	};
	instance.readFileStream = (path, size, version) => {
		count('controllerRead');
		return readFileRanges(host(path), size, read, version);
	};
	instance.writeFileStream = (path, chunks, size) => {
		count('controllerWrite');
		return writeFileRanges(host(path), chunks, size, run);
	};
	// The host's absolute temporary directory also counts toward the reader's argv limit.
	const pathBytes = Buffer.byteLength(host('/workspace/public/files/b00000.bin')) + 3;
	Object.assign(instance, {
		maxReadBatchFiles: Math.min(MAX_READ_BATCH_FILES, Math.floor(32000 / pathBytes)),
	});
	instance.readFilesBounded = (paths, options) => {
		count('readBatch');
		return readBoundedFiles(paths.map(host), options, read);
	};
	return instance;
}
