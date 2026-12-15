import { createHash } from 'node:crypto';
import { CreateBucketCommand, DeleteBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { DockerCompute } from '@marimo-hub/compute-container/docker';
import { S3Storage } from '@marimo-hub/storage-s3';
import {
	CatalogService,
	ProjectService,
	NotebookService,
	UserId,
	createSandboxId,
	paths,
	captureWorkspace,
	restoreWorkspace,
} from '@marimo-hub/core';
import { expect, it } from 'vitest';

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

it.skipIf(!endpoint || !process.env.MARIMOHUB_TEST_SANDBOX_BYTES)(
	'persists binary changes across fresh Docker sandboxes with MinIO',
	async () => {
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
		try {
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
		} finally {
			try {
				const objects = await bucket.list({});
				if (objects.objects.length > 0) await bucket.delete(objects.objects.map((o) => o.key));
				await client.send(new DeleteBucketCommand({ Bucket: config.bucket }));
			} finally {
				client.destroy();
			}
		}
	},
	600000,
);
