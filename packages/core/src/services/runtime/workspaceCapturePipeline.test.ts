import { describe, expect, it, vi } from 'vitest';
import type { FileInfo } from '../../ports/sandbox';
import { runWorkspaceCapturePipeline, WORKSPACE_BATCH_BYTES } from './workspaceCapturePipeline';
import { shellQuote } from './shell';

function fixture(count: number, size = 1) {
	const files: FileInfo[] = Array.from({ length: count }, (_, i) => ({
		type: 'file',
		size,
		name: String(i),
		relativePath: String(i),
		absolutePath: `/work/${i}`,
	}));
	const sandbox = {
		readFilesBounded: vi.fn(),
		maxReadBatchFiles: 256,
	};
	const read = vi.fn(async (batch: FileInfo[]) =>
		batch.map((file) => Uint8Array.of(Number(file.name))),
	);
	const put = vi.fn(async (_file: FileInfo, _bytes: Uint8Array) => {});
	return { files, sandbox, workingDir: '/work', readConcurrency: 2, read, put };
}

describe('workspace capture pipeline', () => {
	it.each([
		[256, 513, [256, 256, 1]],
		[undefined, 33, [16, 16, 1]],
	])('honors a bounded reader advertising %s paths', async (limit, count, expected) => {
		const options = fixture(count);
		await runWorkspaceCapturePipeline({
			...options,
			sandbox: { ...options.sandbox, maxReadBatchFiles: limit },
		});
		expect(options.read.mock.calls.map(([batch]) => batch.length)).toEqual(expected);
		expect(options.put).toHaveBeenCalledTimes(count);
		for (const [file, bytes] of options.put.mock.calls)
			expect(bytes[0]).toBe(Number(file.name) % 256);
	});

	it('bounds quoted command bytes even when files are empty', async () => {
		const options = fixture(100, 0);
		for (const file of options.files) file.relativePath += '\'雪\n"'.repeat(100);
		options.read.mockImplementation(async (batch) => batch.map(() => new Uint8Array()));
		await runWorkspaceCapturePipeline(options);
		expect(options.read.mock.calls.length).toBeGreaterThan(1);
		for (const [batch] of options.read.mock.calls) {
			const command = shellQuote(JSON.stringify(batch.map((file) => `/work/${file.relativePath}`)));
			expect(new TextEncoder().encode(command).byteLength).toBeLessThanOrEqual(32 * 1024);
		}
	});

	it('keeps exact-fit payloads together and larger files separate', async () => {
		const options = fixture(4);
		options.files[0].size = WORKSPACE_BATCH_BYTES - 1;
		options.files[3].size = WORKSPACE_BATCH_BYTES + 1;
		options.read.mockImplementation(async (batch) =>
			batch.map((file) => new Uint8Array(file.size)),
		);
		await runWorkspaceCapturePipeline(options);
		expect(options.read.mock.calls.map(([batch]) => batch.map((file) => file.name))).toEqual([
			['0', '1'],
			['2'],
			['3'],
		]);
	});

	it('overlaps reads with writes and stops reading when all three batches are blocked', async () => {
		const options = fixture(1280);
		const unlock = Promise.withResolvers<void>();
		const full = Promise.withResolvers<void>();
		let writes = 0;
		options.put.mockImplementation(async () => {
			if (++writes === 24) full.resolve();
			await unlock.promise;
		});
		const work = runWorkspaceCapturePipeline(options);
		await full.promise;
		expect(options.read).toHaveBeenCalledTimes(3);
		expect(writes).toBe(24);
		unlock.resolve();
		await work;
		expect(writes).toEqual(options.files.length);
	});

	it('reserves lifecycle command capacity and bounds admission across captures', async () => {
		const unlock = Promise.withResolvers<void>();
		const full = Promise.withResolvers<void>();
		let active = 0,
			peak = 0;
		const small = fixture(1);
		const busy = fixture(768);
		const read = vi.fn(async (batch: FileInfo[]) => {
			peak = Math.max(peak, ++active);
			if (active === 4) full.resolve();
			await unlock.promise;
			active--;
			return batch.map(() => Uint8Array.of(1));
		});
		const runs = [
			fixture(1),
			fixture(1),
			busy,
			busy,
			...Array.from({ length: 4 }, () => fixture(1)),
		].map((o) => runWorkspaceCapturePipeline({ ...o, read }));
		await full.promise;
		expect(read.mock.calls.filter(([batch]) => batch.length === 256)).toHaveLength(2);
		expect(read).toHaveBeenCalledTimes(4);
		unlock.resolve();
		await Promise.all(runs);
		expect(peak).toBe(4);
		expect(active).toBe(0);
		await runWorkspaceCapturePipeline(small);
		expect(small.put).toHaveBeenCalledOnce();
	});

	it('aborts queued work across batches on throttle, drains active uploads and releases reservations', async () => {
		const options = fixture(1024);
		const unlock = Promise.withResolvers<void>();
		const failed = Promise.withResolvers<void>();
		const stopped = vi.fn();
		const throttle = new Error('too many requests');
		let active = 0;
		options.put.mockImplementation(async () => {
			if (++active === 2) {
				active--;
				failed.resolve();
				throw throttle;
			}
			await unlock.promise;
			active--;
		});
		const work = runWorkspaceCapturePipeline(options).finally(stopped);
		await failed.promise;
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(stopped).not.toHaveBeenCalled();
		const started = options.put.mock.calls.length;
		expect(started).toBeLessThanOrEqual(24);
		unlock.resolve();
		await expect(work).rejects.toBe(throttle);
		expect(active).toBe(0);
		expect(options.put).toHaveBeenCalledTimes(started);
		expect(options.read.mock.calls.length).toBeLessThanOrEqual(3);
		await runWorkspaceCapturePipeline({ ...options, put: async () => {} });
	});

	it('reserves oversized non-streaming buffers one at a time, without blocking small reads', async () => {
		const a = fixture(1, WORKSPACE_BATCH_BYTES + 1);
		const b = fixture(1, WORKSPACE_BATCH_BYTES + 1);
		const c = fixture(1);
		const hold = Promise.withResolvers<void>();
		a.put.mockImplementation(() => hold.promise);
		const runs = [runWorkspaceCapturePipeline(a), runWorkspaceCapturePipeline(b)];
		await runWorkspaceCapturePipeline(c);
		expect(a.put).toHaveBeenCalledOnce();
		expect(b.read).not.toHaveBeenCalled();
		expect(c.put).toHaveBeenCalledOnce();
		hold.resolve();
		await Promise.all(runs);
		expect(b.put).toHaveBeenCalledOnce();
	});

	it('does not publish a read after lease renewal fails', async () => {
		const options = fixture(8);
		const progress = vi
			.fn()
			.mockResolvedValueOnce(undefined)
			.mockRejectedValue(new Error('lease lost'));
		await expect(runWorkspaceCapturePipeline({ ...options, progress })).rejects.toThrow(
			'lease lost',
		);
		expect(options.read).toHaveBeenCalledOnce();
		expect(options.put).not.toHaveBeenCalled();
	});
});
