import {
	AbortMultipartUploadCommand,
	CreateBucketCommand,
	DeleteBucketCommand,
	DeleteObjectsCommand,
	ListMultipartUploadsCommand,
	ListObjectsV2Command,
	S3Client,
} from '@aws-sdk/client-s3';
import type { BucketLocationConstraint } from '@aws-sdk/client-s3';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { S3Storage } from '../src/index';

function required(name: string) {
	const value = process.env[name];
	if (!value) throw new Error(`Missing ${name}`);
	return value;
}

function disposableService() {
	const endpoint = required('TRANSFER_ENDPOINT');
	if (!endpoint.startsWith('https://') || new URL(endpoint).origin !== endpoint)
		throw new Error('Expected an HTTPS origin');
	return {
		endpoint,
		region: required('TRANSFER_REGION'),
		credentials: {
			accessKeyId: required('TRANSFER_ACCESS_KEY_ID'),
			secretAccessKey: required('TRANSFER_SECRET_ACCESS_KEY'),
			sessionToken: process.env.TRANSFER_SESSION_TOKEN,
		},
		ca: undefined,
		stop() {},
	};
}

function localService(rust: boolean) {
	const user = rust ? 'RUSTFS_ACCESS_KEY' : 'MINIO_ROOT_USER';
	const password = rust ? 'RUSTFS_SECRET_KEY' : 'MINIO_ROOT_PASSWORD';
	const dir = mkdtempSync(join(tmpdir(), 'transfer-'));
	const ca = join(dir, rust ? 'rustfs_cert.pem' : 'public.crt');
	const roots = getCACertificates();
	const credentials = {
		accessKeyId: crypto.randomUUID().replaceAll('-', '').slice(0, 16),
		secretAccessKey: crypto.randomUUID(),
	};
	let container: string | undefined;
	function stop() {
		try {
			if (container) execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
		} finally {
			setDefaultCACertificates(roots);
			rmSync(dir, { recursive: true, force: true });
		}
	}
	try {
		execFileSync(
			'openssl',
			[
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-days',
				'1',
				'-subj',
				'/CN=localhost',
				'-addext',
				'subjectAltName=IP:127.0.0.1',
				'-keyout',
				join(dir, rust ? 'rustfs_key.pem' : 'private.key'),
				'-out',
				ca,
			],
			{ stdio: 'ignore' },
		);
		setDefaultCACertificates([...roots, readFileSync(ca, 'utf8')]);
		container = execFileSync(
			'docker',
			[
				'run',
				'--rm',
				'-d',
				'-p',
				'127.0.0.1::9000',
				'-v',
				`${dir}:/certs:ro`,
				'-e',
				user,
				'-e',
				password,
				...(rust
					? [
							'--user',
							'0',
							'--tmpfs',
							'/data',
							'-e',
							'RUSTFS_TLS_PATH=/certs',
							'rustfs/rustfs:1.0.1',
						]
					: [
							'minio/minio:RELEASE.2025-09-07T16-13-09Z',
							'server',
							'--certs-dir',
							'/certs',
							'/data',
						]),
			],
			{
				encoding: 'utf8',
				env: {
					...process.env,
					[user]: credentials.accessKeyId,
					[password]: credentials.secretAccessKey,
				},
			},
		).trim();
		const address = execFileSync('docker', ['port', container, '9000/tcp'], {
			encoding: 'utf8',
		}).trim();
		if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error('Expected loopback');
		return { endpoint: `https://${address}`, region: 'us-east-1', credentials, ca, stop };
	} catch (error) {
		stop();
		throw error;
	}
}

export async function startFixture(live: boolean, rust = false) {
	const { ca, stop, ...service } = live ? disposableService() : localService(rust);
	const Bucket = `transfer-test-${crypto.randomUUID()}`;
	const config = { ...service, forcePathStyle: true, bucket: Bucket };
	const client = new S3Client(config);
	const counts: Record<string, number> = { retries: 0 };
	const counters = () => ({ ...counts });
	let active = 0,
		peak = 0;
	const instances: S3Client[] = [];
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				await client.send(
					new CreateBucketCommand({
						Bucket,
						...(config.region === 'us-east-1' || config.region === 'auto'
							? {}
							: {
									CreateBucketConfiguration: {
										LocationConstraint: config.region as BucketLocationConstraint,
									},
								}),
					}),
				);
				break;
			} catch (error) {
				if (live || attempt >= 8) throw error;
				await delay(250);
			}
		}
	} catch (error) {
		client.destroy();
		stop();
		throw error;
	}

	function storage(direct: boolean) {
		const store = new S3Storage({ ...config, directTransfers: direct });
		const sdk: S3Client = Reflect.get(store, 'client');
		instances.push(sdk);
		sdk.middlewareStack.add(
			(next, context) => async (args) => {
				const op = (context.commandName ?? 'Unknown').replace(/Command$/, '');
				counts[op] = (counts[op] ?? 0) + 1;
				const { headers } = args.request as { headers: Record<string, string> };
				if (/^attempt=(?:[2-9]|[1-9]\d+)/.test(headers['amz-sdk-request'] ?? '')) counts.retries++;
				peak = Math.max(peak, ++active);
				try {
					return await next(args);
				} finally {
					active--;
				}
			},
			{ step: 'deserialize', name: 'measureOperations' },
		);
		return store;
	}

	async function inventory(clean: boolean) {
		let multipartUploads = 0,
			objects = 0;
		// One upload per file, with bounded concurrency. Refuse incomplete inventories.
		const page = await client.send(new ListMultipartUploadsCommand({ Bucket }));
		if (page.IsTruncated) throw new Error('Unexpected multipart backlog');
		for (const upload of page.Uploads ?? []) {
			multipartUploads++;
			if (clean)
				await client.send(
					new AbortMultipartUploadCommand({ Bucket, Key: upload.Key, UploadId: upload.UploadId }),
				);
		}
		let ContinuationToken: string | undefined;
		do {
			const result = await client.send(new ListObjectsV2Command({ Bucket, ContinuationToken }));
			const keys = result.Contents ?? [];
			objects += keys.length;
			if (clean && keys.length > 0) {
				const deleted = await client.send(
					new DeleteObjectsCommand({
						Bucket,
						Delete: { Objects: keys.map(({ Key }) => ({ Key })) },
					}),
				);
				if (deleted.Errors?.length) throw new Error('Cleanup failed');
			}
			ContinuationToken = result.NextContinuationToken;
			if (result.IsTruncated && !ContinuationToken) throw new Error('Incomplete inventory');
		} while (ContinuationToken);
		return { ...counters(), objects, multipartUploads, peak };
	}
	return {
		storage,
		ca,
		counters,
		stats: () => inventory(false),
		async close() {
			try {
				await inventory(true);
				await client.send(new DeleteBucketCommand({ Bucket }));
			} finally {
				for (const sdk of instances) sdk.destroy();
				client.destroy();
				stop();
			}
		},
	};
}
