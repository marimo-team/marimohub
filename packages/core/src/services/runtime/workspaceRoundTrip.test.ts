import { createHash } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { createNotebookId, createProjectId } from '../../ids';
import { paths } from '../../paths';
import { DirectTransferError } from '../../ports/bucket';
import type { Bucket, DirectTransfers } from '../../ports/bucket';
import type { SandboxInstance } from '../../ports/sandbox';
import { makeFsSandbox, MemoryBucket } from '../../testing';
import { collectBytes } from '../content/streamFile';
import { captureWorkspace, restoreWorkspace } from './sandboxFiles';

const mount = '/workspace';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const manifest = (fs: Map<string, Uint8Array>) =>
	new Map([...fs].map(([path, bytes]) => [path, hash(bytes)]));

it.each([true, false])(
	'round trips mixed captures, skips a repeated stop and drains failures (direct=%s)',
	async (direct) => {
		const pid = createProjectId(),
			nid = createNotebookId();
		const nb = paths.project(pid).notebook(nid);
		const bucket: Bucket = new MemoryBucket();
		const large = new Uint8Array(8 * 1024 * 1024 + 11).fill(185);
		const files = new Map([
			['a', Uint8Array.of(0, 1, 2)],
			['b', new Uint8Array()],
			['dir/large', large],
		]);
		let active = 0;
		const upload = vi.fn<DirectTransfers['upload']>(async (key, size, sha256, etag, send) => {
			active++;
			try {
				await send({ url: key, headers: {} });
				expect(hash(staged!)).toBe(sha256);
				expect(staged).toHaveLength(size);
				return await bucket.put(
					key,
					staged!,
					etag ? { onlyIfEtagMatches: etag } : { onlyIfNotExists: true },
				);
			} finally {
				active--;
				staged = undefined;
			}
		});
		let staged: Uint8Array | undefined;
		const download = vi.fn<DirectTransfers['download']>(async (key, etag) => {
			expect((await bucket.head(key))?.etag).toBe(etag);
			return { url: key, headers: {} };
		});
		if (direct) bucket.directTransfers = { upload, download };
		const stream = vi.fn<NonNullable<Bucket['putStream']>>(async (key, chunks, size, condition) =>
			bucket.put(key, await collectBytes(chunks, size), condition),
		);
		bucket.putStream = stream;
		bucket.getStream = async (key) => {
			const obj = await bucket.get(key);
			if (!obj) return null;
			const bytes = await obj.bytes();
			return {
				...obj,
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(bytes);
						controller.close();
					},
				}),
			};
		};
		let interrupted = false;
		function sandbox(fs: Map<string, Uint8Array>) {
			const { instance } = makeFsSandbox({ files: fs });
			const rel = (path: string) => path.slice(mount.length + 1);
			instance.readFilesBounded = async (paths, options) =>
				Promise.all(paths.map((path) => instance.readFileBounded!(path, options)));
			instance.readFileStream = async function* (path) {
				active++;
				try {
					const bytes = fs.get(rel(path))!;
					yield bytes.subarray(0, 27);
					yield bytes.subarray(27);
					if (interrupted) throw new Error('late failure');
				} finally {
					active--;
				}
			};
			instance.writeFileStream = async (path, chunks, size) => {
				fs.set(rel(path), await collectBytes(chunks, size));
			};
			instance.directFiles = {
				async fingerprint(path) {
					return { version: '1', sha256: hash(fs.get(rel(path))!) };
				},
				async upload(path) {
					staged = Uint8Array.from(fs.get(rel(path))!);
					if (interrupted) throw new Error('late failure');
				},
				async download(path, _size, request) {
					fs.set(rel(path), Uint8Array.from(await (await bucket.get(request.url))!.bytes()));
				},
			};
			return instance;
		}
		const capture = (instance: SandboxInstance) =>
			captureWorkspace(
				instance,
				bucket,
				pid,
				nid,
				mount,
				'workspace',
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				true,
			);
		const restore = async () => {
			const fs = new Map<string, Uint8Array>();
			await restoreWorkspace(sandbox(fs), bucket, nb.workspacePrefix, mount, {
				requireComplete: true,
			});
			return fs;
		};
		if (direct) {
			const broken = sandbox(files);
			broken.directFiles!.fingerprint = async () => {
				throw new Error('private-token');
			};
			await expect(capture(broken)).rejects.toMatchObject({
				details: { workspace_phase: 'stream', workspace_reason: 'fingerprint', workspace_files: 0 },
				message: 'Direct transfer failed: fingerprint',
			});
			upload.mockRejectedValueOnce(new DirectTransferError('list_parts', 403, true));
			await expect(capture(sandbox(files))).rejects.toMatchObject({
				details: {
					workspace_phase: 'stream',
					workspace_reason: 'list_parts',
					workspace_http_status: 403,
					workspace_abort_failed: true,
					workspace_files: 0,
				},
			});
			broken.directFiles = sandbox(files).directFiles;
			for (const [failure, expected] of [
				[{ reason: 'response' }, 'response'],
				[{ reason: 'private-token' }, undefined],
				[{ reason: 'connect', status: 'private-token' }, undefined],
			] as const) {
				broken.directFiles!.upload = () => {
					throw Object.assign(new Error('private-token'), failure);
				};
				await expect(capture(broken)).rejects.toMatchObject({
					message: 'Direct transfer failed: upload_part',
					details: {
						workspace_reason: 'upload_part',
						workspace_transfer_reason: expected,
						workspace_http_status: undefined,
					},
				});
			}
			upload.mockClear();
		}
		await capture(sandbox(files));
		const fresh = await restore();
		expect(manifest(fresh)).toEqual(manifest(files));
		const puts = vi.spyOn(bucket, 'put');
		await capture(sandbox(fresh));
		expect(puts).not.toHaveBeenCalled();
		expect(download).toHaveBeenCalledTimes(direct ? 1 : 0);
		expect(upload).toHaveBeenCalledTimes(direct ? 1 : 0);
		expect(stream).toHaveBeenCalledTimes(direct ? 0 : 1);
		fresh.delete('a');
		fresh.get('dir/large')![0]++;
		interrupted = true;
		await expect(capture(sandbox(fresh))).rejects.toThrow(
			direct ? 'Direct transfer failed: upload_part' : 'late failure',
		);
		expect(active).toBe(0);
		expect(staged).toBeUndefined();
		expect(manifest(await restore())).toEqual(manifest(files));
		interrupted = false;
		await capture(sandbox(fresh));
		expect(manifest(await restore())).toEqual(manifest(fresh));
		expect(active).toBe(0);
	},
);

it('preserves previous chunks when a storage writer reads ahead before flushing', async () => {
	const pid = createProjectId(),
		nid = createNotebookId();
	const nb = paths.project(pid).notebook(nid);
	const bytes = new Uint8Array(8 * 1024 * 1024 + 1);
	bytes[bytes.length - 1] = 42;
	const { instance } = makeFsSandbox({ files: { large: bytes } });
	instance.readFileStream = async function* () {
		yield bytes;
	};
	const bucket: Bucket = new MemoryBucket();
	bucket.putStream = async (key, chunks, _size, options) => {
		const pending = await Array.fromAsync(chunks);
		return bucket.put(key, Buffer.concat(pending), options);
	};
	await captureWorkspace(instance, bucket, pid, nid, mount, 'workspace');
	expect(hash(await (await bucket.get(nb.workspaceFile('large')))!.bytes())).toBe(hash(bytes));
});

it('does not replay a dispatched download over a concurrently replaced destination', async () => {
	const bucket: Bucket = new MemoryBucket();
	const { instance, fs } = makeFsSandbox();
	await bucket.put('workspace/large', new Uint8Array(8 * 1024 * 1024 + 1));
	bucket.getStream = vi.fn();
	instance.writeFileStream = vi.fn();
	bucket.directTransfers = {
		upload: vi.fn(),
		download: async () => ({ url: 'unused', headers: {} }),
	};
	const changed = Uint8Array.of(9);
	const download = vi
		.fn()
		.mockImplementationOnce(async () => {
			fs.set('large', changed);
			throw Object.assign(new Error('destination changed'), { status: 412 });
		})
		.mockImplementation(async () => {
			fs.set('large', new Uint8Array());
		});
	instance.directFiles = { download, upload: vi.fn(), fingerprint: vi.fn() };
	await expect(restoreWorkspace(instance, bucket, 'workspace/', mount)).rejects.toMatchObject({
		operation: 'download',
		status: 412,
	});
	expect(download).toHaveBeenCalledOnce();
	expect(fs.get('large')).toBe(changed);
	expect(bucket.getStream).not.toHaveBeenCalled();
});
