import { createHash } from 'node:crypto';
import {
	CreateBucketCommand,
	DeleteBucketCommand,
	ListMultipartUploadsCommand,
	AbortMultipartUploadCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import { DockerCompute } from '@marimo-hub/compute-container/docker';
import { S3Storage } from '@marimo-hub/storage-s3';
import {
	CatalogService,
	ProjectService,
	NotebookService,
	UserId,
	createSandboxId,
	createProjectId,
	createNotebookId,
	paths,
	captureWorkspace,
	restoreWorkspace,
} from '@marimo-hub/core';
import { expect, it, vi } from 'vitest';

const endpoint = process.env.MARIMOHUB_TEST_S3_ENDPOINT;
const size = Number(process.env.MARIMOHUB_TEST_SANDBOX_BYTES);
const MiB = 1024 ** 2;

async function measure(name: string, work: () => Promise<unknown>) {
	const start = performance.now();
	const base = process.memoryUsage();
	let rss = base.rss,
		external = base.external;
	const sample = () => {
		const current = process.memoryUsage();
		rss = Math.max(rss, current.rss);
		external = Math.max(external, current.external);
	};
	const timer = setInterval(sample, 5);
	try {
		await work();
	} finally {
		clearInterval(timer);
		sample();
		const ms = performance.now() - start;
		console.log({
			name,
			size,
			ms,
			MiBps: ((size / MiB) * 1000) / ms,
			rss: rss / MiB,
			external: external / MiB,
			rssDelta: (rss - base.rss) / MiB,
			externalDelta: (external - base.external) / MiB,
		});
	}
}

const skipLive = !endpoint || !process.env.MARIMOHUB_TEST_SANDBOX_BYTES;

async function fixture() {
	const config = {
		bucket: `stream-${crypto.randomUUID()}`,
		endpoint,
		region: 'us-east-1',
		forcePathStyle: true,
		credentials: {
			accessKeyId: process.env.MARIMOHUB_TEST_S3_ACCESS_KEY ?? 'minioadmin',
			secretAccessKey: process.env.MARIMOHUB_TEST_S3_SECRET_KEY ?? 'minioadmin',
		},
	};
	const client = new S3Client(config);
	const bucket = new S3Storage(config);
	const compute = new DockerCompute({ image: 'python:3.12-slim' });
	await client.send(new CreateBucketCommand({ Bucket: config.bucket }));

	const uploads = async () =>
		(await client.send(new ListMultipartUploadsCommand({ Bucket: config.bucket }))).Uploads ?? [];
	const cleanup = async () => {
		try {
			for (const upload of await uploads()) {
				await client.send(
					new AbortMultipartUploadCommand({
						Bucket: config.bucket,
						Key: upload.Key,
						UploadId: upload.UploadId,
					}),
				);
			}
			const objects = await bucket.list({});
			if (objects.objects.length > 0) await bucket.delete(objects.objects.map((o) => o.key));
			await client.send(new DeleteBucketCommand({ Bucket: config.bucket }));
		} finally {
			client.destroy();
		}
	};
	return { bucket, compute, uploads, cleanup };
}

it.skipIf(skipLive)(
	'persists binary changes across fresh Docker sandboxes with MinIO',
	async ({ onTestFinished }) => {
		const { bucket, compute, cleanup } = await fixture();
		onTestFinished(cleanup);
		const actor = UserId.parse('stream-test');
		const catalog = new CatalogService(bucket);
		await catalog.initialize(actor);
		const pid = (
			await new ProjectService(bucket, catalog).createProject(
				{ name: 'Stream', description: '' },
				actor,
			)
		).id;
		const limits = {
			maxFileBytes: Math.max(size, 25 * MiB),
			maxFiles: 15000,
			maxTotalBytes: Math.max(size, 1024),
		};
		const notebooks = new NotebookService(
			bucket,
			catalog,
			undefined,
			undefined,
			undefined,
			undefined,
			limits,
		);
		const nid = (
			await notebooks.createNotebook(
				pid,
				{ title: 'Binary', description: '', code: '', entry_notebook: 'main.py' },
				actor,
			)
		).id;
		const service = notebooks.workspace;
		const prefix = paths.project(pid).notebook(nid).workspacePrefix;
		const expected = createHash('sha256'),
			modified = createHash('sha256');
		await measure('upload', async () => {
			const upload = await service.startUpload(pid, nid, { path: 'data.bin', size }, actor);
			for (let offset = 0, part = 1; offset < size; offset += upload.part_size, part++) {
				const bytes = new Uint8Array(Math.min(upload.part_size, size - offset)).fill(part % 256);
				expected.update(bytes);
				await service.putUploadPart(pid, nid, upload.id, part, bytes, actor);
				if (part === 1) bytes[0] = 255;
				modified.update(bytes);
			}
			await service.completeUpload(pid, nid, upload.id, actor);
		});
		const digest = modified.digest('hex');
		for (const first of [true, false]) {
			const sandbox = compute.create(createSandboxId());
			try {
				expect((await sandbox.exec('true')).success).toBe(true);
				await measure('restore', () =>
					restoreWorkspace(sandbox, bucket, prefix, '/workspace', {
						limits,
						requireComplete: true,
					}),
				);
				expect((await sandbox.exec('sha256sum /workspace/data.bin')).stdout.split(' ')[0]).toBe(
					first ? expected.digest('hex') : digest,
				);
				if (first) {
					if (size > 0)
						expect(
							(await sandbox.exec("printf '\\377' | dd of=/workspace/data.bin bs=1 conv=notrunc"))
								.success,
						).toBe(true);
					await measure('capture', () =>
						captureWorkspace(
							sandbox,
							bucket,
							pid,
							nid,
							'/workspace',
							'workspace',
							undefined,
							'main.py',
							limits,
						),
					);
				}
			} finally {
				await sandbox.destroy();
			}
		}
		await measure('download', async () => {
			const start = performance.now();
			const download = await service.download(pid, nid, 'data.bin');
			const actual = createHash('sha256');
			let first = true;
			for await (const chunk of download.body) {
				if (first) console.log('first byte ms', performance.now() - start);
				first = false;
				actual.update(chunk);
			}
			expect(actual.digest('hex')).toBe(digest);
		});
	},
	600_000,
);

it.skipIf(skipLive).for(['truncated file', 'lost acknowledgement'])(
	'aborts a multipart capture after the first MinIO part on %s',
	{ timeout: 60_000 },
	async (failure, { onTestFinished }) => {
		const { bucket, compute, uploads, cleanup } = await fixture();
		onTestFinished(cleanup);
		const pid = createProjectId();
		const nid = createNotebookId();
		const nb = paths.project(pid).notebook(nid);
		const key = nb.workspaceFile('data.bin');
		const other = nb.workspaceFile('absent');
		await bucket.put(key, 'previous');
		await bucket.put(other, 'keep');
		const sandbox = compute.create(createSandboxId());
		onTestFinished(() => sandbox.destroy());
		expect(
			(await sandbox.exec('mkdir -p /workspace && truncate -s 24M /workspace/data.bin')).success,
		).toBe(true);
		const put = bucket.multipart.putPart.bind(bucket.multipart);
		let uploaded = false;
		vi.spyOn(bucket.multipart, 'putPart').mockImplementationOnce(async (...args) => {
			const receipt = await put(...args);
			uploaded = true;
			if (failure === 'lost acknowledgement') throw new Error('lost acknowledgement');
			expect((await sandbox.exec('truncate -s 0 /workspace/data.bin')).success).toBe(true);
			return receipt;
		});
		await expect(
			captureWorkspace(sandbox, bucket, pid, nid, '/workspace', 'workspace'),
		).rejects.toThrow(
			failure === 'lost acknowledgement' ? failure : /file read failed|ended before/,
		);
		expect(uploaded).toBe(true);
		expect(await uploads()).toEqual([]);
		expect(await (await bucket.get(key))?.text()).toBe('previous');
		expect(await (await bucket.get(other))?.text()).toBe('keep');
	},
);

it.skipIf(skipLive)(
	'keeps the old Docker file through failed restores and retries from byte zero',
	async ({ onTestFinished }) => {
		const { bucket, compute, cleanup } = await fixture();
		onTestFinished(cleanup);
		const sandbox = compute.create(createSandboxId());
		onTestFinished(() => sandbox.destroy());
		const bytes = new Uint8Array(8 * MiB + 1).fill(42);
		await bucket.put('workspace/data.bin', bytes);
		expect(
			(await sandbox.exec('mkdir -p /workspace && printf old > /workspace/data.bin')).success,
		).toBe(true);
		const open = bucket.getStream.bind(bucket);
		const get = vi.spyOn(bucket, 'getStream').mockImplementation(async (key) => {
			const object = await open(key);
			if (!object) throw new Error('missing fixture');
			return {
				...object,
				body: object.body.pipeThrough(
					new TransformStream<Uint8Array, Uint8Array>({
						flush() {
							throw new Error('late checksum failure');
						},
					}),
				),
			};
		});
		const restore = () =>
			restoreWorkspace(sandbox, bucket, 'workspace/', '/workspace', { requireComplete: true });
		await expect(restore()).rejects.toThrow('late checksum failure');
		expect(get).toHaveBeenCalledTimes(3);
		expect((await sandbox.exec('cat /workspace/data.bin')).stdout).toBe('old');
		expect((await sandbox.exec('ls -A /workspace')).stdout.trim()).toBe('data.bin');
		get.mockRestore();
		await expect(restore()).resolves.toEqual({ objectCount: 1, bytes: bytes.length });
		expect((await sandbox.exec('sha256sum /workspace/data.bin')).stdout.split(' ')[0]).toBe(
			createHash('sha256').update(bytes).digest('hex'),
		);
	},
	60_000,
);

it.skipIf(skipLive)(
	'fails the whole restore if Docker exits after earlier files were written',
	async ({ onTestFinished }) => {
		const { bucket, compute, cleanup } = await fixture();
		onTestFinished(cleanup);
		const sandbox = compute.create(createSandboxId());
		onTestFinished(() => sandbox.destroy());
		const bytes = new Uint8Array(8 * MiB + 1).fill(77);
		await bucket.put('workspace/data.bin', bytes);
		await bucket.put('workspace/first.txt', 'keep');
		const write = sandbox.writeFileStream!.bind(sandbox);
		let stopped = false;
		vi.spyOn(sandbox, 'writeFileStream').mockImplementationOnce((path, chunks, size) => {
			async function* interrupted() {
				let sent = 0;
				for await (const chunk of chunks) {
					yield chunk;
					sent += chunk.length;
					if (!stopped && sent >= MiB) {
						await sandbox.destroy();
						stopped = true;
					}
				}
			}
			return write(path, interrupted(), size);
		});
		await expect(
			restoreWorkspace(sandbox, bucket, 'workspace/', '/workspace', { requireComplete: true }),
		).rejects.toThrow();
		expect(stopped).toBe(true);
		const fresh = compute.create(createSandboxId());
		onTestFinished(() => fresh.destroy());
		await restoreWorkspace(fresh, bucket, 'workspace/', '/workspace', { requireComplete: true });
		expect((await fresh.exec('cat /workspace/first.txt')).stdout).toBe('keep');
		expect((await fresh.exec('sha256sum /workspace/data.bin')).stdout.split(' ')[0]).toBe(
			createHash('sha256').update(bytes).digest('hex'),
		);
	},
	60_000,
);
