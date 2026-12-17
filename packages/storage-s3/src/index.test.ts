import { compareBucketKeys } from '@marimo-hub/core/ports/bucket';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { S3Client } from '@aws-sdk/client-s3';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import { bucketContract } from '@marimo-hub/core/testing/contract';
import { S3Storage, stripETag } from './index';

const CFG = {
	bucket: 'test-bucket',
	region: 'auto',
	forcePathStyle: true,
	credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
};

// ---------------------------------------------------------------------------
// Fake S3 transport. Rather than a live endpoint, spy on `S3Client.prototype.send`
// and dispatch the AWS SDK command objects against an in-memory, per-client store.
// This lets the SHARED bucket contract (CAS / create-if-absent / contention) run in
// CI against the real S3Storage code — the same coverage R2BucketAdapter gets via
// its fake R2 binding. `ignoreIfMatch` simulates a store that does NOT honor
// If-Match (to exercise the verifyConditionalWrites failure path).
// ---------------------------------------------------------------------------

interface Stored {
	contentType?: string;
	metadata?: Record<string, string>;
	body: Uint8Array;
	etag: string;
	lastModified: Date;
}

function namedError(name: string) {
	return Object.assign(new Error(name), { name });
}

function installFakeS3(opts: { ignoreIfMatch?: boolean } = {}) {
	// One store per client instance so each `new S3Storage(CFG)` is isolated, even
	// though the spy lives on the shared prototype.
	const stores = new WeakMap<object, { map: Map<string, Stored>; n: number }>();
	const uploads = new Map<
		string,
		{
			parts: Map<number, { bytes: Uint8Array; etag: string }>;
			contentType?: string;
			metadata?: Record<string, string>;
		}
	>();
	const calls: { name: string; input: Record<string, unknown> }[] = [];
	const toBytes = (v: unknown): Uint8Array =>
		typeof v === 'string' ? new TextEncoder().encode(v) : (v as Uint8Array);
	const storeFor = (client: object) => {
		let s = stores.get(client);
		if (!s) {
			s = { map: new Map<string, Stored>(), n: 0 };
			stores.set(client, s);
		}
		return s;
	};

	const spy = vi
		.spyOn(S3Client.prototype, 'send')
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		.mockImplementation(async function (this: object, command: any) {
			const name = command.constructor.name;
			const input = (command.input ?? {}) as Record<string, any>;
			calls.push({ name, input });
			const store = storeFor(this);

			switch (name) {
				case 'CreateMultipartUploadCommand': {
					const id = crypto.randomUUID();
					uploads.set(id, {
						parts: new Map(),
						contentType: input.ContentType,
						metadata: input.Metadata,
					});
					return { UploadId: id };
				}
				case 'UploadPartCommand': {
					const upload = uploads.get(input.UploadId)?.parts;
					if (!upload) throw namedError('NoSuchUpload');
					const etag = crypto.randomUUID();
					upload.set(input.PartNumber, { bytes: toBytes(input.Body), etag });
					return { ETag: etag };
				}
				case 'CompleteMultipartUploadCommand': {
					const session = uploads.get(input.UploadId);
					if (!session) throw namedError('NoSuchUpload');
					const upload = session.parts;
					const parts = input.MultipartUpload.Parts as { PartNumber: number; ETag: string }[];
					let previous = 0;
					const body = Buffer.concat(
						parts.map((part, index) => {
							if (part.PartNumber <= previous) throw namedError('InvalidPartOrder');
							previous = part.PartNumber;
							const stored = upload.get(part.PartNumber);
							if (!stored || part.ETag !== stored.etag) throw namedError('InvalidPart');
							if (index < parts.length - 1 && stored.bytes.byteLength < 5 * 1024 * 1024)
								throw namedError('EntityTooSmall');
							return stored.bytes;
						}),
					);
					const etag = `etag-${++store.n}`;
					store.map.set(input.Key, {
						body,
						etag,
						contentType: session.contentType,
						metadata: session.metadata,
						lastModified: new Date(),
					});
					uploads.delete(input.UploadId);
					return { ETag: etag };
				}
				case 'AbortMultipartUploadCommand':
					uploads.delete(input.UploadId);
					return {};
				case 'PutObjectCommand': {
					const existing = store.map.get(input.Key);
					if (!opts.ignoreIfMatch && input.IfMatch !== undefined) {
						if (!existing || existing.etag !== stripETag(input.IfMatch))
							throw namedError('PreconditionFailed');
					} else if (input.IfNoneMatch === '*' && existing) {
						throw namedError('PreconditionFailed');
					}
					store.n += 1;
					const etag = `etag-${store.n}`;
					store.map.set(input.Key, {
						body: toBytes(input.Body),
						contentType: input.ContentType,
						metadata: input.Metadata,
						etag,
						lastModified: new Date(),
					});
					return { ETag: `"${etag}"` };
				}
				case 'GetObjectCommand': {
					const s = store.map.get(input.Key);
					if (!s) throw namedError('NoSuchKey');
					if (input.IfNoneMatch === `"${s.etag}"`)
						throw Object.assign(new Error('NotModified'), { $metadata: { httpStatusCode: 304 } });
					return {
						Body: {
							transformToString: async () => new TextDecoder().decode(s.body),
							transformToByteArray: async () => s.body,
							transformToWebStream: () => new Response(new Uint8Array(s.body)).body,
						},
						ETag: `"${s.etag}"`,
						ContentLength: s.body.length,
						LastModified: s.lastModified,
						ContentType: s.contentType,
						Metadata: s.metadata,
					};
				}
				case 'HeadObjectCommand': {
					const s = store.map.get(input.Key);
					if (!s) throw namedError('NotFound');
					return {
						ETag: `"${s.etag}"`,
						ContentLength: s.body.length,
						LastModified: s.lastModified,
						ContentType: s.contentType,
						Metadata: s.metadata,
					};
				}
				case 'DeleteObjectCommand':
					store.map.delete(input.Key);
					return {};
				case 'DeleteObjectsCommand': {
					for (const o of input.Delete.Objects as { Key: string }[]) store.map.delete(o.Key);
					return {};
				}
				case 'ListObjectsV2Command': {
					const prefix: string = input.Prefix ?? '';
					const delimiter: string | undefined = input.Delimiter;
					const limit: number = input.MaxKeys ?? 1000;
					const after = [input.ContinuationToken, input.StartAfter]
						.filter(Boolean)
						.sort(compareBucketKeys)
						.pop();
					const sorted = [...store.map.keys()]
						.filter((k) => k.startsWith(prefix))
						.sort(compareBucketKeys);
					const prefixes = new Set<string>();
					const keys: string[] = [];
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
						keys.push(key);
						emitted++;
						lastConsumed = key;
					}
					return {
						Contents: keys.map((k) => {
							const s = store.map.get(k)!;
							return {
								Key: k,
								ETag: `"${s.etag}"`,
								Size: s.body.length,
								LastModified: s.lastModified,
								ContentType: s.contentType,
								Metadata: s.metadata,
							};
						}),
						IsTruncated: truncated,
						NextContinuationToken: truncated ? lastConsumed : undefined,
						CommonPrefixes: [...prefixes].sort(compareBucketKeys).map((Prefix) => ({ Prefix })),
					};
				}
				default:
					throw new Error(`fake S3 transport: unhandled command ${name}`);
			}
		});
	return { calls, spy };
}

describe('stripETag', () => {
	it('strips surrounding double quotes', () => {
		expect(stripETag('"abc123"')).toBe('abc123');
		expect(stripETag('abc123')).toBe('abc123');
		expect(stripETag(undefined)).toBe('');
	});
});

// Full behavioral parity with MemoryBucket + R2BucketAdapter, now in CI.
describe('S3Storage against a fake S3 transport', () => {
	beforeEach(() => installFakeS3());
	afterEach(() => vi.restoreAllMocks());

	bucketContract('S3Storage (fake transport)', () => new S3Storage(CFG), { metadata: true });
});

describe('S3Storage command mapping', () => {
	let fake: ReturnType<typeof installFakeS3>;
	beforeEach(() => {
		fake = installFakeS3();
	});
	afterEach(() => vi.restoreAllMocks());

	it.each([403, 412, 500])('propagates HTTP %s during a conditional GET', async (status) => {
		const failure = Object.assign(new Error('read failed'), {
			$metadata: { httpStatusCode: status },
		});
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValueOnce(failure);
		await expect(new S3Storage(CFG).get('key', { ifNoneMatch: 'etag' })).rejects.toBe(failure);
	});

	it('does not accept an unsolicited 304 for an unconditional GET', async () => {
		const failure = Object.assign(new Error('unexpected 304'), {
			$metadata: { httpStatusCode: 304 },
		});
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValueOnce(failure);
		await expect(new S3Storage(CFG).get('key')).rejects.toBe(failure);
	});

	const puts = () => fake.calls.filter((c) => c.name === 'PutObjectCommand');

	it('returns each upload’s own version when two uploads finish at the same key', async () => {
		const bucket = new S3Storage(CFG);
		const stage = async (body: string) => {
			const { uploadId } = await bucket.multipart.create('data');
			const part = await bucket.multipart.putPart(
				'data',
				uploadId,
				1,
				new TextEncoder().encode(body),
			);
			return () => bucket.multipart.complete('data', uploadId, [part]);
		};
		const first = await stage('one');
		const second = await stage('second');
		const [firstResult, secondResult] = await Promise.all([first(), second()]);

		expect.soft([firstResult.size, secondResult.size]).toEqual([3, 6]);
		expect(firstResult.etag).not.toBe(secondResult.etag);
	});

	it('rejects missing uploads, invalid parts, and undersized non-final parts', async () => {
		const bucket = new S3Storage(CFG);
		await expect(bucket.multipart.complete('data', 'missing', [])).rejects.toThrow('NoSuchUpload');
		const { uploadId } = await bucket.multipart.create('data');
		const part = await bucket.multipart.putPart('data', uploadId, 1, new Uint8Array([1]));
		await expect(
			bucket.multipart.complete('data', uploadId, [{ ...part, etag: 'wrong' }]),
		).rejects.toThrow('InvalidPart');
		await expect(
			bucket.multipart.complete('data', uploadId, [{ partNumber: 2, etag: 'part-2' }]),
		).rejects.toThrow('InvalidPart');
		const last = await bucket.multipart.putPart('data', uploadId, 2, new Uint8Array([2]));
		await expect(bucket.multipart.complete('data', uploadId, [part, last])).rejects.toThrow(
			'EntityTooSmall',
		);
		const largeLast = await bucket.multipart.putPart(
			'data',
			uploadId,
			2,
			new Uint8Array(5 * 1024 * 1024),
		);
		await expect(bucket.multipart.complete('data', uploadId, [largeLast, part])).rejects.toThrow(
			'InvalidPartOrder',
		);
		await bucket.multipart.putPart('data', uploadId, 1, new Uint8Array([2]));
		await expect(bucket.multipart.complete('data', uploadId, [part])).rejects.toThrow(
			'InvalidPart',
		);
		expect(await bucket.head('data')).toBeNull();
	});

	it('maps onlyIfEtagMatches to a quoted If-Match (and no If-None-Match)', async () => {
		const s3 = new S3Storage(CFG);
		const first = await s3.put('cas', '1');
		await s3.put('cas', '2', { onlyIfEtagMatches: first.etag });

		const conditional = puts().at(-1)!;
		expect(conditional.input.IfMatch).toBe(`"${first.etag}"`);
		expect(conditional.input.IfNoneMatch).toBeUndefined();
	});

	it('maps onlyIfNotExists to If-None-Match: * (and no If-Match)', async () => {
		const s3 = new S3Storage(CFG);
		await s3.put('new', '1', { onlyIfNotExists: true });

		const call = puts().at(-1)!;
		expect(call.input.IfNoneMatch).toBe('*');
		expect(call.input.IfMatch).toBeUndefined();
	});

	it('passes content type and custom metadata through', async () => {
		const s3 = new S3Storage(CFG);
		await s3.put('k', 'v', {
			httpMetadata: { contentType: 'application/json' },
			customMetadata: { author: 'me' },
		});
		const call = puts().at(-1)!;
		expect(call.input.ContentType).toBe('application/json');
		expect(call.input.Metadata).toEqual({ author: 'me' });
	});

	it('keeps content type and custom metadata on completed multipart uploads', async () => {
		const s3 = new S3Storage(CFG);
		const { uploadId } = await s3.multipart.create('m', {
			httpMetadata: { contentType: 'application/octet-stream' },
			customMetadata: { author: 'me' },
		});
		const part = await s3.multipart.putPart('m', uploadId, 1, new Uint8Array([1]));
		await s3.multipart.complete('m', uploadId, [part]);
		expect(await s3.head('m')).toMatchObject({
			httpMetadata: { contentType: 'application/octet-stream' },
			customMetadata: { author: 'me' },
		});
	});

	it('get returns a bare (unquoted) etag and the byte size', async () => {
		const s3 = new S3Storage(CFG);
		const put = await s3.put('k', 'héllo'); // multi-byte to check byte length
		const got = await s3.get('k');
		expect(got).not.toBeNull();
		expect(got!.etag).toBe(put.etag);
		expect(got!.etag).not.toContain('"');
		expect(got!.size).toBe(new TextEncoder().encode('héllo').length);
		expect(await got!.text()).toBe('héllo');
	});

	it('single-key delete uses DeleteObjectCommand', async () => {
		const s3 = new S3Storage(CFG);
		await s3.put('k', 'v');
		await s3.delete('k');
		expect(fake.calls.some((c) => c.name === 'DeleteObjectCommand')).toBe(true);
		expect(await s3.get('k')).toBeNull();
	});

	it('batches a >1000-key delete into chunks of 1000', async () => {
		const s3 = new S3Storage(CFG);
		const keys = Array.from({ length: 2500 }, (_, i) => `k/${i}`);
		await s3.delete(keys);

		const batches = fake.calls.filter((c) => c.name === 'DeleteObjectsCommand');
		expect(batches).toHaveLength(3);
		expect((batches[0].input.Delete as { Objects: unknown[] }).Objects).toHaveLength(1000);
		expect((batches[2].input.Delete as { Objects: unknown[] }).Objects).toHaveLength(500);
	});

	it('maps list options onto the ListObjectsV2 input', async () => {
		const s3 = new S3Storage(CFG);
		await s3.list({ prefix: 'p/', limit: 50, delimiter: '/', startAfter: 'p/0', cursor: 'tok' });
		const call = fake.calls.find((c) => c.name === 'ListObjectsV2Command')!;
		expect(call.input.Prefix).toBe('p/');
		expect(call.input.MaxKeys).toBe(50);
		expect(call.input.Delimiter).toBe('/');
		expect(call.input.StartAfter).toBeUndefined();
		expect(call.input.ContinuationToken).toBe('tok');
		await s3.list({ prefix: 'p/', startAfter: 'p/0' });
		expect(fake.calls.at(-1)?.input.StartAfter).toBe('p/0');
	});

	it('surfaces delimited prefixes from a list response', async () => {
		const s3 = new S3Storage(CFG);
		await s3.put('a/1', 'x');
		await s3.put('a/2', 'y');
		await s3.put('top', 'z');
		const res = await s3.list({ delimiter: '/' });
		expect(res.delimitedPrefixes).toContain('a/');
		expect(res.objects.map((o) => o.key)).toContain('top');
	});
});

describe('S3Storage error classification', () => {
	afterEach(() => vi.restoreAllMocks());

	it('translates a precondition failure on conditional put into PreconditionFailedError', async () => {
		installFakeS3();
		const s3 = new S3Storage(CFG);
		await s3.put('k', 'v1');
		await expect(s3.put('k', 'v2', { onlyIfEtagMatches: 'wrong' })).rejects.toBeInstanceOf(
			PreconditionFailedError,
		);
	});

	it('propagates a non-precondition error from put unchanged (not as PreconditionFailedError)', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('AccessDenied'), {
				name: 'AccessDenied',
				$metadata: { httpStatusCode: 403 },
			}),
		);
		const s3 = new S3Storage(CFG);
		const err = await s3.put('k', 'v').catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(PreconditionFailedError);
		expect(err).toMatchObject({ name: 'AccessDenied' });
	});

	it('propagates a non-NotFound error from get rather than returning null', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('AccessDenied'), {
				name: 'AccessDenied',
				$metadata: { httpStatusCode: 403 },
			}),
		);
		const s3 = new S3Storage(CFG);
		await expect(s3.get('k')).rejects.toThrow('AccessDenied');
	});

	it('propagates a non-NotFound error from head rather than returning null', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('AccessDenied'), {
				name: 'AccessDenied',
				$metadata: { httpStatusCode: 403 },
			}),
		);
		const s3 = new S3Storage(CFG);
		await expect(s3.head('k')).rejects.toThrow('AccessDenied');
	});

	it('treats a status-404 error with a non-NoSuchKey name as not-found (get and head)', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('SomethingWeird'), {
				name: 'SomethingWeird',
				$metadata: { httpStatusCode: 404 },
			}),
		);
		const s3 = new S3Storage(CFG);
		expect(await s3.get('k')).toBeNull();
		expect(await s3.head('k')).toBeNull();
	});

	it('maps a status-412 error with a non-PreconditionFailed name to PreconditionFailedError', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('SomeOtherName'), {
				name: 'SomeOtherName',
				$metadata: { httpStatusCode: 412 },
			}),
		);
		const s3 = new S3Storage(CFG);
		const error = await s3
			.put('k', 'v', { onlyIfEtagMatches: 'x' })
			.catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(PreconditionFailedError);
		expect(error).toMatchObject({ message: 'ETag mismatch for key "k"' });
	});

	it('reports an existing key for a create-if-absent 412', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('PreconditionFailed'), {
				name: 'PreconditionFailed',
				$metadata: { httpStatusCode: 412 },
			}),
		);
		const error = await new S3Storage(CFG)
			.put('k', 'v', { onlyIfNotExists: true })
			.catch((cause: unknown) => cause);

		expect(error).toBeInstanceOf(PreconditionFailedError);
		expect(error).toMatchObject({ message: 'Key "k" already exists' });
	});

	it('maps a conditional-write 409 to PreconditionFailedError', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('ConditionalRequestConflict'), {
				name: 'ConditionalRequestConflict',
				$metadata: { httpStatusCode: 409 },
			}),
		);
		const s3 = new S3Storage(CFG);

		for (const operation of [
			() => s3.put('k', 'v', { onlyIfEtagMatches: 'e' }),
			() => s3.put('k2', 'v', { onlyIfNotExists: true }),
		]) {
			const error = await operation().catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(PreconditionFailedError);
			expect(error).toMatchObject({
				message: expect.stringMatching(/^Conditional request conflict for key "k2?"$/),
			});
		}
	});

	it('maps a missing object on an If-Match put to PreconditionFailedError', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('NoSuchKey'), {
				name: 'NoSuchKey',
				$metadata: { httpStatusCode: 404 },
			}),
		);
		const s3 = new S3Storage(CFG);

		const error = await s3
			.put('k', 'v', { onlyIfEtagMatches: 'e' })
			.catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(PreconditionFailedError);
		expect(error).toMatchObject({ message: 'Key "k" does not exist' });
	});

	it('propagates an unrelated 409 unchanged for conditional and unconditional puts', async () => {
		vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(
			Object.assign(new Error('OperationAborted'), {
				name: 'OperationAborted',
				$metadata: { httpStatusCode: 409 },
			}),
		);
		const s3 = new S3Storage(CFG);
		for (const operation of [
			() => s3.put('plain', 'v'),
			() => s3.put('cas', 'v', { onlyIfEtagMatches: 'e' }),
			() => s3.put('create', 'v', { onlyIfNotExists: true }),
		]) {
			const error = await operation().catch((cause: unknown) => cause);
			expect(error).not.toBeInstanceOf(PreconditionFailedError);
			expect(error).toMatchObject({ name: 'OperationAborted' });
		}
	});
});

describe('S3Storage list truncation and delete edge cases', () => {
	afterEach(() => vi.restoreAllMocks());

	it('maps IsTruncated/NextContinuationToken and clears the cursor when not truncated', async () => {
		const spy = vi.spyOn(S3Client.prototype, 'send');

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		spy.mockResolvedValueOnce({
			Contents: [],
			IsTruncated: true,
			NextContinuationToken: 'next-tok',
		} as any);
		const truncated = await new S3Storage(CFG).list();
		expect(truncated.truncated).toBe(true);
		expect(truncated.cursor).toBe('next-tok');

		// A store that returns a token but reports IsTruncated=false must not leak a cursor.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		spy.mockResolvedValueOnce({
			Contents: [],
			IsTruncated: false,
			NextContinuationToken: 'leftover',
		} as any);
		const done = await new S3Storage(CFG).list();
		expect(done.truncated).toBe(false);
		expect(done.cursor).toBeUndefined();
	});

	it('sends no command for an empty key array delete', async () => {
		const spy = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
		await new S3Storage(CFG).delete([]);
		expect(spy).not.toHaveBeenCalled();
	});

	it('surfaces per-object errors in a DeleteObjects batch response (HTTP 200 with Errors[])', async () => {
		// The real S3 batch delete returns HTTP 200 with a per-key Errors[] array; a
		// key that failed (e.g. AccessDenied) must not be silently reported as deleted.
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			async (command: any) => {
				if (command.constructor.name === 'DeleteObjectsCommand') {
					return {
						Deleted: [],
						Errors: [{ Key: 'k/1', Code: 'AccessDenied', Message: 'Access Denied' }],
					} as never;
				}
				return {} as never;
			},
		);
		const s3 = new S3Storage(CFG);
		await expect(s3.delete(['k/1', 'k/2'])).rejects.toThrow();
	});

	it('attempts every batch before rejecting, even when an early batch has an error', async () => {
		let deleteCalls = 0;
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			async (command: any) => {
				if (command.constructor.name === 'DeleteObjectsCommand') {
					deleteCalls++;
					// The first batch has a failing key; the second must still be attempted.
					return deleteCalls === 1
						? { Deleted: [], Errors: [{ Key: 'k/0', Code: 'AccessDenied' }] }
						: ({ Deleted: [], Errors: [] } as never);
				}
				return {} as never;
			},
		);
		// 1500 keys → two 1000-max batches.
		const keys = Array.from({ length: 1500 }, (_, i) => `k/${i}`);
		await expect(new S3Storage(CFG).delete(keys)).rejects.toThrow(/AccessDenied/);
		expect(deleteCalls).toBe(2);
	});
});

describe('S3Storage.verifyConditionalWrites', () => {
	afterEach(() => vi.restoreAllMocks());

	it('resolves against a store that enforces atomic conditional writes', async () => {
		installFakeS3();
		const s3 = new S3Storage(CFG);
		await expect(s3.verifyConditionalWrites()).resolves.toBeUndefined();
	});

	it('throws when the store ignores If-Match (accepts a wrong-etag write)', async () => {
		installFakeS3({ ignoreIfMatch: true });
		const s3 = new S3Storage(CFG);
		await expect(s3.verifyConditionalWrites()).rejects.toThrow(/conditional writes/i);
	});
});

// Live contract: runs only when a real S3-compatible endpoint is configured.
// e.g. spin up MinIO and set MARIMOHUB_TEST_S3_ENDPOINT/_BUCKET/_KEY/_SECRET.
const endpoint = process.env.MARIMOHUB_TEST_S3_ENDPOINT;
if (endpoint) {
	bucketContract(
		'S3Storage (live)',
		() =>
			new S3Storage({
				bucket: process.env.MARIMOHUB_TEST_S3_BUCKET ?? 'marimohub-test',
				endpoint,
				region: process.env.MARIMOHUB_TEST_S3_REGION ?? 'auto',
				forcePathStyle: true,
				credentials: {
					accessKeyId: process.env.MARIMOHUB_TEST_S3_KEY ?? 'minioadmin',
					secretAccessKey: process.env.MARIMOHUB_TEST_S3_SECRET ?? 'minioadmin',
				},
			}),
		{ metadata: true },
	);
} else {
	describe.skip('S3Storage live contract', () => {
		it('set MARIMOHUB_TEST_S3_ENDPOINT to run against a real S3/MinIO', () => {});
	});
}
