import { describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '../testing/MemoryBucket';
import { bucketStorage } from '../ports/metadata';
import { createLogicalStorage } from './logicalBucket';

function fixture(namespace = 'test', epoch = 1) {
	const raw = new MemoryBucket();
	const metadata = new MemoryBucket();
	return { raw, ...createLogicalStorage(raw, metadata, { namespace, epoch }) };
}
const metaKey = 'projects/p/notebooks/n/meta.json';
const artifactKey = 'projects/p/notebooks/n/workspace/data.json';

describe('logical storage', () => {
	it('only signs artifact operations', async () => {
		const directTransfers = { upload: vi.fn(), download: vi.fn() };
		const raw = Object.assign(new MemoryBucket(), { directTransfers });
		const { logicalBucket, artifacts } = createLogicalStorage(raw, new MemoryBucket(), {
			namespace: 'test',
			epoch: 1,
		});
		for (const bucket of [logicalBucket, artifacts]) {
			expect(() => bucket.directTransfers!.download(metaKey, 'etag')).toThrow('artifact key');
			expect(() =>
				bucket.directTransfers!.upload(metaKey, 1, 'digest', undefined, async () => {}),
			).toThrow('artifact key');
			await bucket.directTransfers!.download(artifactKey, 'etag');
		}
		expect(directTransfers.download).toHaveBeenCalledTimes(2);
		expect(directTransfers.upload).not.toHaveBeenCalled();
	});

	it('keeps host editor settings in object storage with split metadata', async () => {
		const { raw, logicalBucket, metadata } = fixture();
		const key = 'user-configs/user_1/marimo.toml';
		await logicalBucket.put(key, '[display]');
		expect(await (await logicalBucket.get(key))?.text()).toBe('[display]');
		expect(await raw.head(key)).not.toBeNull();
		expect(await metadata.head(key)).toBeNull();
		expect(() => logicalBucket.get('user-configs/user_1/unknown')).toThrow('Unclassified');
	});

	it('routes only retained source for valid project and notebook IDs to artifacts', async () => {
		const { raw, logicalBucket, metadata } = fixture();
		const prefix = 'retained-source/proj-0123456789abcdef';
		for (const id of ['nb_legacy', 'nb-0123456789abcdef']) {
			const key = `${prefix}/${id}/notebook.py`;
			await logicalBucket.put(key, 'source', { onlyIfNotExists: true });
			expect(await (await raw.get(key))?.text()).toBe('source');
			expect(await metadata.head(key)).toBeNull();
			await logicalBucket.delete(key);
			expect(await raw.head(key)).toBeNull();
		}
		for (const key of [
			'retained-source/../nb_legacy/notebook.py',
			`${prefix}/../notebook.py`,
			`${prefix}/nb_legacy/data.csv`,
			`${prefix}/nb_legacy/sub/notebook.py`,
		]) {
			expect(() => logicalBucket.get(key)).toThrow('Unclassified');
		}
	});

	it('preserves bucket-only identity and arbitrary keys', async () => {
		const bucket = new MemoryBucket();
		const storage = bucketStorage(bucket);
		expect(storage.logicalBucket).toBe(bucket);
		expect(storage.metadata).toBe(bucket);
		expect(storage.artifacts).toBe(bucket);
		await storage.logicalBucket.put('external', 'ok');
	});

	it('does not read legacy metadata or fall back after deletion', async () => {
		const { raw, metadata, logicalBucket, artifacts } = fixture();
		await raw.put(metaKey, 'stale');
		await logicalBucket.put(metaKey, 'current');
		await logicalBucket.put(artifactKey, 'payload');
		expect(await (await metadata.get(metaKey))!.text()).toBe('current');
		expect(await (await raw.get(artifactKey))!.text()).toBe('payload');
		await logicalBucket.delete(metaKey);
		expect(await logicalBucket.get(metaKey)).toBeNull();
		expect(() => artifacts.get(metaKey)).toThrow();
		expect(() => logicalBucket.get('_system/metadata-backend.json')).toThrow();
	});

	it('omits deleted project prefixes backed only by stale metadata after migration', async () => {
		const { raw, logicalBucket } = fixture();
		await raw.put('projects/old/project.json', 'legacy copy');
		await logicalBucket.put('projects/old/project.json', 'current copy');
		await logicalBucket.put('projects/live/project.json', 'live');
		await logicalBucket.delete('projects/old/project.json');
		expect((await logicalBucket.list({ prefix: 'projects/old/' })).objects).toEqual([]);

		const page = await logicalBucket.list({ prefix: 'projects/', delimiter: '/' });
		expect(page.delimitedPrefixes).toEqual(['projects/live/']);
	});

	it('retains CAS and conditional GET semantics', async () => {
		const { logicalBucket } = fixture();
		const written = await logicalBucket.put(metaKey, 'one', { onlyIfNotExists: true });
		expect(await logicalBucket.get(metaKey, { ifNoneMatch: written.etag })).toMatchObject({
			notModified: true,
		});
		await logicalBucket.put(metaKey, 'two', { onlyIfEtagMatches: written.etag });
		await expect(
			logicalBucket.put(metaKey, 'three', { onlyIfEtagMatches: written.etag }),
		).rejects.toThrow();
	});

	it('merges more than a source page without omissions or legacy duplicates', async () => {
		const { raw, logicalBucket } = fixture();
		const expected = [];
		for (let i = 0; i < 1005; i++) {
			const prefix = `projects/${String(i).padStart(4, '0')}/`;
			for (const suffix of ['project.json', 'notebooks/n/workspace/file']) {
				const key = prefix + suffix;
				await logicalBucket.put(key, 'x');
				expected.push(key);
			}
			await raw.put(`${prefix}project.json`, 'stale');
		}
		await raw.put('_system/metadata-backend.json', 'control');
		const actual = [];
		let cursor: string | undefined;
		do {
			const page = await logicalBucket.list({ limit: 37, cursor });
			actual.push(...page.objects.map((object) => object.key));
			cursor = page.cursor;
		} while (cursor);
		expect(actual).toEqual(expected.sort());
	});

	it.each([10, 2000])(
		'passes bounded delimiter listing to each backend (limit %s)',
		async (limit) => {
			const { raw, metadata, logicalBucket } = fixture();
			await raw.put('projects/p/notebooks/n/workspace/folder/deep/file', 'x');
			await raw.put(
				'projects/p/notebooks/n/workspace-generations/01ARZ3NDEKTSV4RRFFQ69G5FAV/folder/deep/file',
				'y',
			);
			await metadata.put(metaKey, '{}');
			const rawList = vi.spyOn(raw, 'list');
			const metaList = vi.spyOn(metadata, 'list');
			const result = await logicalBucket.list({
				prefix: 'projects/p/notebooks/n/',
				delimiter: '/',
				limit,
			});
			expect(result.delimitedPrefixes).toEqual([
				'projects/p/notebooks/n/workspace-generations/',
				'projects/p/notebooks/n/workspace/',
			]);
			expect(result.objects.map((object) => object.key)).toEqual([metaKey]);
			for (const [spy, pageLimit] of [
				[rawList, 1000],
				[metaList, Math.min(limit, 1000)],
			] as const) {
				expect(spy).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ delimiter: '/', limit: pageLimit }),
				);
			}
		},
	);
	it('reads stale bucket metadata in full raw pages for small logical limits', async () => {
		const { raw, logicalBucket } = fixture();
		for (let i = 0; i < 100; i++)
			await raw.put(`_system/job-deletions/p/n/${String(i).padStart(3, '0')}.json`, '{}');
		const rawList = vi.spyOn(raw, 'list');
		const result = await logicalBucket.list({ prefix: '_system/job-deletions/p/n/', limit: 1 });
		expect(result.objects).toEqual([]);
		expect(rawList).toHaveBeenCalledOnce();
	});
	it('deduplicates delimiter prefixes across stores and page boundaries', async () => {
		const { logicalBucket } = fixture();
		await logicalBucket.put(metaKey, 'x');
		await logicalBucket.put(artifactKey, 'x');
		await logicalBucket.put('projects/q/project.json', 'x');
		const first = await logicalBucket.list({ prefix: 'projects/', delimiter: '/', limit: 1 });
		expect(first.delimitedPrefixes).toEqual(['projects/p/']);
		const last = await logicalBucket.list({
			prefix: 'projects/',
			delimiter: '/',
			limit: 1,
			cursor: first.cursor,
		});
		expect(last.delimitedPrefixes).toEqual(['projects/q/']);
		expect(last.truncated).toBe(false);
	});

	it('round-trips Unicode cursors and rejects changed query or epoch', async () => {
		const { raw, metadata, logicalBucket } = fixture('部署');
		await logicalBucket.put('projects/é/project.json', 'x');
		await logicalBucket.put('projects/龍/project.json', 'x');
		const first = await logicalBucket.list({ limit: 1 });
		expect((await logicalBucket.list({ cursor: first.cursor })).objects).toHaveLength(1);
		await expect(logicalBucket.list({ cursor: first.cursor, delimiter: '/' })).rejects.toThrow(
			'cursor',
		);
		const other = createLogicalStorage(raw, metadata, { namespace: '部署', epoch: 2 });
		await expect(other.logicalBucket.list({ cursor: first.cursor })).rejects.toThrow('cursor');
	});

	it('preserves streaming and multipart capabilities only for artifacts', async () => {
		const raw = new MemoryBucket();
		const putStream = vi.fn(async (key: string) => raw.put(key, 'stream'));
		const multipart = {
			isolatedSessions: true as const,
			create: vi.fn(async () => ({ uploadId: 'upload' })),
			putPart: vi.fn(async () => ({ partNumber: 1, etag: 'part' })),
			complete: vi.fn(async () => raw.put(artifactKey, 'parts')),
			abort: vi.fn(async () => {}),
		};
		const getStream = vi.fn(async () => null);
		const source = Object.assign(raw, { getStream, putStream, multipart });
		const { logicalBucket } = createLogicalStorage(source, new MemoryBucket(), {
			namespace: 'test',
			epoch: 1,
		});
		async function* chunks() {
			yield new Uint8Array([1]);
		}
		await logicalBucket.getStream!(artifactKey);
		expect(getStream).toHaveBeenCalledWith(artifactKey);
		expect(() => logicalBucket.getStream!(metaKey)).toThrow();
		await logicalBucket.putStream!(artifactKey, chunks(), 1);
		expect(putStream).toHaveBeenCalledOnce();
		expect(() => logicalBucket.putStream!(metaKey, chunks(), 1)).toThrow();
		expect(logicalBucket.multipart!.isolatedSessions).toBe(true);
		await logicalBucket.multipart!.create(artifactKey);
		await logicalBucket.multipart!.putPart(artifactKey, 'upload', 1, new Uint8Array([1]));
		await logicalBucket.multipart!.complete(artifactKey, 'upload', []);
		await logicalBucket.multipart!.abort(artifactKey, 'upload');
		expect(() => logicalBucket.multipart!.create(metaKey)).toThrow();
		expect(() =>
			logicalBucket.multipart!.putPart(metaKey, 'upload', 1, new Uint8Array()),
		).toThrow();
		expect(() => logicalBucket.multipart!.complete(metaKey, 'upload', [])).toThrow();
		expect(() => logicalBucket.multipart!.abort(metaKey, 'upload')).toThrow();
		expect(multipart.create).toHaveBeenCalledOnce();
		expect(multipart.putPart).toHaveBeenCalledOnce();
		expect(multipart.complete).toHaveBeenCalledOnce();
		expect(multipart.abort).toHaveBeenCalledOnce();
	});

	it('can retry a partially completed mixed delete', async () => {
		const { raw, logicalBucket } = fixture();
		await logicalBucket.put(metaKey, 'x');
		await logicalBucket.put(artifactKey, 'x');
		vi.spyOn(raw, 'delete').mockRejectedValueOnce(new Error('unavailable'));
		await expect(logicalBucket.delete([metaKey, artifactKey])).rejects.toThrow();
		await logicalBucket.delete([metaKey, artifactKey]);
		expect((await logicalBucket.list()).objects).toEqual([]);
	});
});
