import { compareBucketKeys } from '@marimo-hub/core/ports/bucket';
import { describe, it, expect, vi } from 'vitest';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import { bucketContract } from '@marimo-hub/core/testing/contract';
import { R2BucketAdapter } from './index';

// ---------------------------------------------------------------------------
// Fake R2Bucket — a Map-based implementation of the R2 surface the adapter
// uses. Honors `onlyIf.etagMatches` and `onlyIf.etagDoesNotMatch === '*'`
// (create-if-absent) by returning null on conflict, matching the real R2 API.
// ---------------------------------------------------------------------------

interface FakeStored {
	httpMetadata?: R2HTTPMetadata;
	customMetadata?: Record<string, string>;
	body: Uint8Array;
	etag: string;
	size: number;
	uploaded: Date;
}

function toBytes(value: string | ArrayBuffer | ArrayBufferView): Uint8Array {
	if (typeof value === 'string') return new TextEncoder().encode(value);
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

let etagCounter = 0;

function makeR2Object(key: string, stored: FakeStored): R2Object {
	return {
		key,
		version: '1',
		etag: stored.etag,
		httpEtag: `"${stored.etag}"`,
		size: stored.size,
		uploaded: stored.uploaded,
		checksums: {} as R2Checksums,
		httpMetadata: stored.httpMetadata ?? {},
		customMetadata: stored.customMetadata ?? {},
		range: undefined,
		storageClass: 'Standard',
		writeHttpMetadata: () => {},
	};
}

function makeR2ObjectBody(key: string, stored: FakeStored): R2ObjectBody {
	return {
		...makeR2Object(key, stored),
		body: new Response(new Uint8Array(stored.body)).body,
		bodyUsed: false,
		text: async () => new TextDecoder().decode(stored.body),
		json: async <T>() => JSON.parse(new TextDecoder().decode(stored.body)) as T,
		arrayBuffer: async () =>
			stored.body.buffer.slice(
				stored.body.byteOffset,
				stored.body.byteOffset + stored.body.byteLength,
			) as ArrayBuffer,
		blob: async () => new Blob([new Uint8Array(stored.body)]),
	} as unknown as R2ObjectBody;
}

class FakeR2Bucket {
	private readonly uploads = new Map<string, Map<number, { bytes: Uint8Array; etag: string }>>();
	async createMultipartUpload(key: string) {
		const id = crypto.randomUUID();
		this.uploads.set(id, new Map());
		return this.resumeMultipartUpload(key, id);
	}
	resumeMultipartUpload(key: string, uploadId: string) {
		return {
			key,
			uploadId,
			uploadPart: async (partNumber: number, bytes: Uint8Array) => {
				const upload = this.uploads.get(uploadId);
				if (!upload) throw new Error('uploadPart: NoSuchUpload (10024)');
				const etag = crypto.randomUUID();
				upload.set(partNumber, { bytes, etag });
				return { partNumber, etag };
			},
			complete: async (parts: R2UploadedPart[]) => {
				const upload = this.uploads.get(uploadId);
				if (!upload) throw new Error('completeMultipartUpload: NoSuchUpload (10024)');
				const body = Buffer.concat(
					parts.map((part) => {
						const stored = upload.get(part.partNumber);
						if (!stored || part.etag !== stored.etag)
							throw new Error('completeMultipartUpload: InvalidPart');
						return stored.bytes;
					}),
				);
				const object = await this.put(key, body);
				this.uploads.delete(uploadId);
				return object!;
			},
			abort: async () => {
				if (!this.uploads.delete(uploadId))
					throw new Error('abortMultipartUpload: NoSuchUpload (10024)');
			},
		};
	}

	private readonly store = new Map<string, FakeStored>();

	async get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | R2Object | null> {
		const stored = this.store.get(key);
		if (!stored) return null;
		if ((options?.onlyIf as R2Conditional | undefined)?.etagDoesNotMatch === stored.etag)
			return makeR2Object(key, stored);
		return makeR2ObjectBody(key, stored);
	}

	async head(key: string): Promise<R2Object | null> {
		const stored = this.store.get(key);
		return stored ? makeR2Object(key, stored) : null;
	}

	async put(
		key: string,
		value: string | ArrayBuffer | ArrayBufferView,
		options?: R2PutOptions,
	): Promise<R2Object | null> {
		const existing = this.store.get(key);

		if (options?.onlyIf) {
			const cond = options.onlyIf as { etagMatches?: string; etagDoesNotMatch?: string };
			if (cond.etagMatches !== undefined && (!existing || existing.etag !== cond.etagMatches)) {
				return null;
			}
			if (cond.etagDoesNotMatch === '*' && existing) {
				return null;
			}
		}

		etagCounter++;
		const etag = `etag-${etagCounter}`;
		const body = toBytes(value);
		const stored: FakeStored = {
			body,
			etag,
			size: body.length,
			uploaded: new Date(),
			httpMetadata: options?.httpMetadata as R2HTTPMetadata | undefined,
			customMetadata: options?.customMetadata,
		};
		this.store.set(key, stored);
		return makeR2Object(key, stored);
	}

	async delete(key: string | string[]): Promise<void> {
		const keys = Array.isArray(key) ? key : [key];
		for (const k of keys) this.store.delete(k);
	}

	async list(options?: R2ListOptions): Promise<R2Objects> {
		const prefix = options?.prefix ?? '';
		const delimiter = options?.delimiter;
		const limit = options?.limit ?? 1000;
		const cursor = options?.cursor;
		const startAfter = options?.startAfter;

		const after = [cursor, startAfter].filter(Boolean).sort(compareBucketKeys).pop();

		const sorted = [...this.store.keys()]
			.filter((k) => k.startsWith(prefix))
			.sort(compareBucketKeys);

		const prefixes = new Set<string>();
		const objectKeys: string[] = [];
		let emitted = 0;
		let lastConsumed: string | undefined;
		let truncated = false;
		for (const key of sorted) {
			if (after && compareBucketKeys(key, after) <= 0) continue;
			if (delimiter) {
				const rest = key.slice(prefix.length);
				const idx = rest.indexOf(delimiter);
				if (idx !== -1) {
					const delimitedPrefix = prefix + rest.slice(0, idx + delimiter.length);
					if (prefixes.has(delimitedPrefix)) {
						lastConsumed = key;
						continue;
					}
					if (emitted === limit) {
						truncated = true;
						break;
					}
					prefixes.add(delimitedPrefix);
					emitted++;
					lastConsumed = key;
					continue;
				}
			}
			if (emitted === limit) {
				truncated = true;
				break;
			}
			objectKeys.push(key);
			emitted++;
			lastConsumed = key;
		}

		const objects: R2Object[] = objectKeys.map((key) => {
			return makeR2Object(key, this.store.get(key)!);
		});

		return {
			objects,
			truncated,
			cursor: truncated ? lastConsumed : undefined,
			delimitedPrefixes: [...prefixes],
		} as unknown as R2Objects;
	}
}

function makeFakeR2(): R2Bucket {
	return new FakeR2Bucket() as unknown as R2Bucket;
}

// ---------------------------------------------------------------------------
// Run the shared bucket contract suite against the R2BucketAdapter + fake R2.
// This validates CAS / create-if-absent parity with MemoryBucket and S3Storage.
// ---------------------------------------------------------------------------
bucketContract('R2BucketAdapter', () => new R2BucketAdapter(makeFakeR2()), { metadata: true });

// ---------------------------------------------------------------------------
// Focused unit tests for the null→PreconditionFailedError mapping.
// ---------------------------------------------------------------------------
describe('R2BucketAdapter CAS error mapping', () => {
	it('put with onlyIfEtagMatches + wrong etag → PreconditionFailedError', async () => {
		const adapter = new R2BucketAdapter(makeFakeR2());
		await adapter.put('k', 'v1');
		await expect(
			adapter.put('k', 'v2', { onlyIfEtagMatches: 'wrong-etag' }),
		).rejects.toBeInstanceOf(PreconditionFailedError);
	});

	it('put with onlyIfNotExists on an existing key → PreconditionFailedError', async () => {
		const adapter = new R2BucketAdapter(makeFakeR2());
		await adapter.put('k', 'v1');
		await expect(adapter.put('k', 'v2', { onlyIfNotExists: true })).rejects.toBeInstanceOf(
			PreconditionFailedError,
		);
	});

	it('put with onlyIfNotExists on a missing key succeeds', async () => {
		const adapter = new R2BucketAdapter(makeFakeR2());
		const result = await adapter.put('new', 'v1', { onlyIfNotExists: true });
		expect(result.etag).toBeTruthy();
	});

	it('honors an empty-string onlyIfEtagMatches as a precondition (not a truthy skip)', async () => {
		const adapter = new R2BucketAdapter(makeFakeR2());
		// Real etags are never empty, but presence — not truthiness — must gate the
		// CAS: an empty-string etag can't match a stored non-empty etag, so the write
		// is rejected rather than silently applied unconditionally.
		await adapter.put('k', 'v1');
		await expect(adapter.put('k', 'v2', { onlyIfEtagMatches: '' })).rejects.toBeInstanceOf(
			PreconditionFailedError,
		);
	});
});

describe('R2BucketAdapter list / put forwarding', () => {
	function makeR2Object2(key: string): R2Object {
		return {
			key,
			etag: 'e',
			size: 1,
			uploaded: new Date(),
		} as unknown as R2Object;
	}

	it('surfaces a cursor only when the result is truncated', async () => {
		let toReturn: unknown;
		const r2 = {
			list: async () => toReturn,
		} as unknown as R2Bucket;
		const adapter = new R2BucketAdapter(r2);

		toReturn = { objects: [], truncated: false, cursor: 'leftover', delimitedPrefixes: [] };
		expect((await adapter.list()).cursor).toBeUndefined();

		toReturn = { objects: [], truncated: true, cursor: 'more', delimitedPrefixes: [] };
		const truncated = await adapter.list();
		expect(truncated.truncated).toBe(true);
		expect(truncated.cursor).toBe('more');
	});

	it('forwards list options to R2 and omits startAfter when resuming', async () => {
		let seen: R2ListOptions | undefined;
		const r2 = {
			list: async (opts?: R2ListOptions) => {
				seen = opts;
				return { objects: [], truncated: false, delimitedPrefixes: [] };
			},
		} as unknown as R2Bucket;
		const adapter = new R2BucketAdapter(r2);

		await adapter.list({
			prefix: 'p/',
			delimiter: '/',
			cursor: 'tok',
			limit: 42,
			startAfter: 'p/0',
		});

		expect(seen).toMatchObject({
			prefix: 'p/',
			delimiter: '/',
			cursor: 'tok',
			limit: 42,
			startAfter: undefined,
		});
		await adapter.list({ prefix: 'p/', startAfter: 'p/0' });
		expect(seen?.startAfter).toBe('p/0');
	});

	it('passes through delimitedPrefixes from r2.list', async () => {
		const r2 = {
			list: async () => ({
				objects: [makeR2Object2('a/1')],
				truncated: false,
				delimitedPrefixes: ['a/', 'b/'],
			}),
		} as unknown as R2Bucket;
		const adapter = new R2BucketAdapter(r2);

		const res = await adapter.list({ delimiter: '/' });
		expect(res.delimitedPrefixes).toEqual(['a/', 'b/']);
	});

	it('forwards httpMetadata and customMetadata to r2.put', async () => {
		let seen: R2PutOptions | undefined;
		const r2 = {
			put: async (key: string, _value: unknown, opts?: R2PutOptions) => {
				seen = opts;
				return makeR2Object2(key);
			},
		} as unknown as R2Bucket;
		const adapter = new R2BucketAdapter(r2);

		await adapter.put('k', 'v', {
			httpMetadata: { contentType: 'text/x-python' },
			customMetadata: { source: 'git' },
		});

		expect(seen?.httpMetadata).toEqual({ contentType: 'text/x-python' });
		expect(seen?.customMetadata).toEqual({ source: 'git' });
	});
});

describe('R2BucketAdapter delete chunking', () => {
	function recordingR2(): { r2: R2Bucket; batches: (string | string[])[] } {
		const batches: (string | string[])[] = [];
		const r2 = {
			delete: async (keys: string | string[]) => {
				batches.push(keys);
			},
		} as unknown as R2Bucket;
		return { r2, batches };
	}

	it('chunks large deletes into batches of at most 1000 keys', async () => {
		const { r2, batches } = recordingR2();
		const keys = Array.from({ length: 2500 }, (_, index) => `k/${index}`);

		await new R2BucketAdapter(r2).delete(keys);

		expect(batches.map((batch) => (Array.isArray(batch) ? batch.length : 1))).toEqual([
			1000, 1000, 500,
		]);
		expect(batches.flat()).toEqual(keys);
	});

	it('does not call the binding for an empty array', async () => {
		const { r2, batches } = recordingR2();
		await new R2BucketAdapter(r2).delete([]);
		expect(batches).toHaveLength(0);
	});

	it('passes a single key through unchanged', async () => {
		const { r2, batches } = recordingR2();
		await new R2BucketAdapter(r2).delete('solo');
		expect(batches).toEqual(['solo']);
	});
});

describe('R2 multipart errors', () => {
	it('rejects missing uploads, unknown parts, and mismatched ETags', async () => {
		const bucket = new R2BucketAdapter(new FakeR2Bucket() as unknown as R2Bucket);
		await expect(bucket.multipart.complete('data', 'missing', [])).rejects.toThrow('NoSuchUpload');
		const { uploadId } = await bucket.multipart.create('data');
		const part = await bucket.multipart.putPart('data', uploadId, 1, new Uint8Array([1]));
		await expect(
			bucket.multipart.complete('data', uploadId, [{ ...part, etag: 'wrong' }]),
		).rejects.toThrow('InvalidPart');
		await expect(
			bucket.multipart.complete('data', uploadId, [{ partNumber: 2, etag: 'part-2' }]),
		).rejects.toThrow('InvalidPart');
		await bucket.multipart.putPart('data', uploadId, 1, new Uint8Array([2]));
		await expect(bucket.multipart.complete('data', uploadId, [part])).rejects.toThrow(
			'InvalidPart',
		);
		expect(await bucket.head('data')).toBeNull();
	});

	it('ignores already-aborted uploads but propagates provider failures', async () => {
		const fake = new FakeR2Bucket();
		const bucket = new R2BucketAdapter(fake as unknown as R2Bucket);
		const { uploadId } = await bucket.multipart.create('data');
		await bucket.multipart.abort('data', uploadId);
		await expect(bucket.multipart.abort('data', uploadId)).resolves.toBeUndefined();
		const failure = new Error('abortMultipartUpload: InternalError (10001)');
		vi.spyOn(fake, 'resumeMultipartUpload').mockImplementation(() => {
			throw failure;
		});
		await expect(bucket.multipart.abort('data', uploadId)).rejects.toBe(failure);
	});
});

it('propagates conditional GET failures instead of returning cached metadata', async () => {
	const failure = new Error('R2 unavailable');
	const r2 = { get: vi.fn().mockRejectedValue(failure) } as unknown as R2Bucket;
	await expect(new R2BucketAdapter(r2).get('key', { ifNoneMatch: 'etag' })).rejects.toBe(failure);
});
