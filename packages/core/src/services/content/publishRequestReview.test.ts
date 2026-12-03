import { describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { readPublishReviewFiles } from './publishRequestReview';
import type { ProposalChange } from '../../schema';

describe('publish request diff previews', () => {
	it('reserves both sides of a diff in file order and skips later reads when the budget is spent', async () => {
		const bucket = new MemoryBucket();
		const bytes = new Uint8Array(256 * 1024).fill(65);
		const changes = Array.from({ length: 48 }, (_, i) => ({
			change: {
				operation: 'modify' as const,
				path: String(i),
				size_bytes: bytes.length,
				sha256: 'a'.repeat(64),
			},
		}));
		for (const { change } of changes) await bucket.put(change.path, bytes);
		let active = 0;
		let peak = 0;
		const getBaseline = vi.fn(async (path: string) => {
			peak = Math.max(peak, ++active);
			const object = await bucket.get(path);
			active--;
			return object;
		});
		const readAfter = vi.fn(async () => bytes);
		const files = await readPublishReviewFiles({ changes, getBaseline, readAfter });
		expect(peak).toBeGreaterThan(1);
		expect(peak).toBeLessThanOrEqual(16);
		expect(getBaseline).toHaveBeenCalledTimes(16);
		expect(readAfter).toHaveBeenCalledTimes(8);
		expect(
			files
				.slice(0, 8)
				.every(
					(file) => file.before?.length === bytes.length && file.after?.length === bytes.length,
				),
		).toBe(true);
		expect(files.slice(8).every((file) => file.before === null && file.after === null)).toBe(true);
	});
	it('keeps smaller previews available after an oversized pair and reports a missing baseline', async () => {
		const bucket = new MemoryBucket();
		await bucket.put('large', new Uint8Array(256 * 1024 + 1));
		await bucket.put('deleted', 'old');
		const changes: ProposalChange[] = [
			{ operation: 'modify', path: 'large', size_bytes: 1, sha256: 'a'.repeat(64) },
			{ operation: 'delete', path: 'deleted' },
			{ operation: 'add', path: 'new', size_bytes: 3, sha256: 'b'.repeat(64) },
		];
		const readAfter = vi.fn(async () => new TextEncoder().encode('new'));
		const input = {
			changes: changes.map((change) => ({ change })),
			getBaseline: (path: string) => bucket.get(path),
			readAfter,
		};
		expect(await readPublishReviewFiles(input)).toMatchObject([
			{ before: null, after: null },
			{ before: 'old', after: '' },
			{ before: '', after: 'new' },
		]);
		expect(readAfter).toHaveBeenCalledTimes(1);
		await bucket.delete('deleted');
		await expect(readPublishReviewFiles(input)).rejects.toThrow('baseline has expired');
	});
});
