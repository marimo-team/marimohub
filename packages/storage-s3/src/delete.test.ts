import { DeleteObjectsCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { S3Storage } from './index';

describe('S3 multi-object delete', () => {
	afterEach(() => vi.restoreAllMocks());

	const keys = Array.from({ length: 4501 }, (_, i) => `prefix/${i}`);
	it('bounds concurrent requests and collects partial failures across waves', async () => {
		const batches: string[][] = [];
		let active = 0;
		let peak = 0;
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command) => {
			if (!(command instanceof DeleteObjectsCommand)) throw new Error('unexpected command');
			const batch = command.input.Delete!;
			expect(batch.Quiet).toBe(true);
			const values = batch.Objects!.map(({ Key }) => Key!);
			batches.push(values);
			active++;
			peak = Math.max(peak, active);
			await Promise.resolve();
			active--;
			return { Errors: values.length === 1000 ? [{ Code: 'AccessDenied' }] : [] } as never;
		});
		await expect(new S3Storage({ bucket: 'test' }).delete(keys)).rejects.toThrow(
			/4 object.*AccessDenied/,
		);
		expect(peak).toBe(4);
		expect(batches.flat()).toEqual(keys);
	});

	it('omits object names and unrecognized provider details', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
			Errors: [{ Key: 'prefix/0', Code: 'prefix/0', Message: 'provider detail' }],
		} as never);
		await expect(new S3Storage({ bucket: 'test' }).delete(['prefix/0'])).rejects.toThrow(
			/^S3 batch delete failed for 1 object\(s\): unknown$/,
		);
	});

	it('drains active requests and stops scheduling on a transport failure', async () => {
		const completed: number[] = [];
		let started = 0;
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
			const index = started++;
			if (index === 0) throw new Error('transport failure');
			await new Promise((resolve) => setTimeout(resolve, 1));
			completed.push(index);
			return {} as never;
		});
		await expect(new S3Storage({ bucket: 'test' }).delete(keys)).rejects.toThrow(
			/transport failure/,
		);
		expect(completed.sort((a, b) => a - b)).toEqual([1, 2, 3]);
		expect(started).toBe(4);
	});
});
