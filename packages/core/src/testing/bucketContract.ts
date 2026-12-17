/**
 * Shared behavioral contract for any `Bucket` adapter.
 *
 * The storage layer's correctness hinges on conditional writes (compare-and-swap
 * on ETag) — `CatalogService.mutateSnapshot` relies on a mismatched conditional
 * `put` throwing `PreconditionFailedError`. Run this contract against every
 * adapter (MemoryBucket, S3Storage, R2BucketAdapter) to guarantee parity.
 *
 * Imports `vitest` — only invoke from a `*.test.ts`. Exposed at the
 * `@marimo-hub/core/testing/contract` subpath so it is never pulled into runtime.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { PreconditionFailedError } from '../errors';
import { isNotModified } from '../ports/bucket';
import type { Bucket } from '../ports/bucket';

export function bucketContract(
	name: string,
	makeBucket: () => Bucket | Promise<Bucket>,
	options: { metadata?: boolean } = {},
): void {
	describe(`Bucket contract: ${name}`, () => {
		let bucket: Bucket;

		beforeEach(async () => {
			bucket = await makeBucket();
		});

		it('orders Unicode keys by UTF-8 bytes across pages and startAfter', async () => {
			const expected = ['unicode/é', 'unicode/龍', 'unicode/\uE000', 'unicode/😀'];
			for (const key of expected) await bucket.put(key, 'x');
			const first = await bucket.list({ prefix: 'unicode/', limit: 3 });
			expect(first.objects.map(({ key }) => key)).toEqual(expected.slice(0, 3));
			const last = await bucket.list({ prefix: 'unicode/', cursor: first.cursor });
			expect(last.objects.map(({ key }) => key)).toEqual(expected.slice(3));
			const after = await bucket.list({ prefix: 'unicode/', startAfter: expected[2] });
			expect(after.objects.map(({ key }) => key)).toEqual(expected.slice(3));
		});

		if (options.metadata) {
			it('preserves HTTP and custom metadata in head reads and conditional copies', async () => {
				const metadata = {
					httpMetadata: { contentType: 'image/png' },
					customMetadata: { source: 'notebook', revision: '42' },
				};
				await bucket.put('metadata/source', new Uint8Array([1, 2]), metadata);
				const source = await bucket.head('metadata/source');
				expect(source).toMatchObject(metadata);
				await bucket.put('metadata/copy', await (await bucket.get('metadata/source'))!.bytes(), {
					httpMetadata: source!.httpMetadata,
					customMetadata: source!.customMetadata,
					onlyIfNotExists: true,
				});
				expect(await bucket.head('metadata/copy')).toMatchObject(metadata);
				await bucket.delete(['metadata/source', 'metadata/copy']);
			});
		}

		it('streams the opened version through replacement and supports cancellation', async ({
			skip,
		}) => {
			if (!bucket.getStream) return skip();
			const key = 'stream/data.bin';
			expect(await bucket.getStream(key)).toBeNull();
			const bytes = new Uint8Array(600_000).fill(17);
			bytes[bytes.length - 1] = 255;
			const original = await bucket.put(key, bytes);
			const opened = await bucket.getStream(key);
			expect(opened).toMatchObject({ etag: original.etag, size: bytes.length });
			await bucket.put(key, '');
			const data = new Uint8Array(await new Response(opened!.body).arrayBuffer());
			expect(data.length).toBe(bytes.length);
			expect(data.every((value, i) => value === bytes[i])).toBe(true);
			expect(await new Response((await bucket.getStream(key))!.body).text()).toBe('');
			await bucket.put(key, bytes);
			const reader = (await bucket.getStream(key))!.body.getReader();
			await reader.read();
			await reader.cancel();
			expect((await reader.read()).done).toBe(true);
		});

		for (const size of [1, 3]) {
			it(`putStream rejects a ${size}-byte source declared as 2 bytes`, async ({ skip }) => {
				if (!bucket.putStream) return skip();
				const key = 'stream/data.bin';
				const original = await bucket.put(key, 'old');
				await expect(
					bucket.putStream(
						key,
						(async function* () {
							yield new Uint8Array(size);
						})(),
						2,
					),
				).rejects.toThrow();
				const stored = await bucket.get(key);
				expect(stored?.etag).toBe(original.etag);
				expect(await stored!.text()).toBe('old');
			});
		}

		it('multipart uploads publish ordered parts atomically and abort preserves existing data', async ({
			skip,
		}) => {
			if (!bucket.multipart) return skip();
			const multipart = bucket.multipart;
			const key = 'multipart/data.bin';
			await bucket.put(key, 'old');
			const first = new Uint8Array(5 * 1024 * 1024).fill(17);
			const last = new Uint8Array([0, 255, 2]);
			const { uploadId } = await multipart.create(key);
			const secondPart = await multipart.putPart(key, uploadId, 2, last);
			const firstPart = await multipart.putPart(key, uploadId, 1, first);
			expect(await (await bucket.get(key))!.text()).toBe('old');
			const complete = await multipart.complete(key, uploadId, [firstPart, secondPart]);
			const bytes = await (await bucket.get(key))!.bytes();
			expect(complete.size).toBe(first.length + last.length);
			expect(
				await crypto.subtle.digest('SHA-256', new Uint8Array(bytes.slice(0, first.length))),
			).toEqual(await crypto.subtle.digest('SHA-256', first));
			expect(new Uint8Array(bytes.slice(first.length))).toEqual(last);
			const cancelled = await multipart.create(key);
			await multipart.putPart(key, cancelled.uploadId, 1, new Uint8Array([3]));
			await multipart.abort(key, cancelled.uploadId);
			expect((await bucket.head(key))!.etag).toBe(complete.etag);
		});

		it('put then get returns the stored value and a non-empty etag', async () => {
			const put = await bucket.put('k/a.json', JSON.stringify({ x: 1 }));
			expect(put.etag).toBeTruthy();

			const got = await bucket.get('k/a.json');
			expect(got).not.toBeNull();
			expect(await got!.json()).toEqual({ x: 1 });
			expect(got!.etag).toBe(put.etag);
		});

		it('conditionally reads unchanged, changed, and missing objects', async () => {
			const key = 'conditional/object';
			const first = await bucket.put(key, 'first');
			const unchanged = await bucket.get(key, { ifNoneMatch: first.etag });
			expect(unchanged).toEqual({ key, etag: first.etag, notModified: true });
			expect(isNotModified(unchanged)).toBe(true);
			expect(unchanged?.etag).toBe((await bucket.head(key))?.etag);
			const second = await bucket.put(key, 'second');
			const changed = await bucket.get(key, { ifNoneMatch: first.etag });
			expect(changed?.etag).toBe(second.etag);
			if (!changed || isNotModified(changed)) throw new Error('Expected changed body');
			expect(await changed.text()).toBe('second');
			await bucket.delete(key);
			expect(await bucket.get(key, { ifNoneMatch: second.etag })).toBeNull();
		});

		it('returns bodies for empty validators and for a recreated object with different content', async () => {
			const key = 'conditional/recreated';
			const first = await bucket.put(key, 'old');
			const unvalidated = await bucket.get(key, { ifNoneMatch: '' });
			if (!unvalidated || isNotModified(unvalidated)) throw new Error('Expected body');
			expect(await unvalidated.text()).toBe('old');
			await bucket.delete(key);
			await bucket.put(key, 'replacement');
			const recreated = await bucket.get(key, { ifNoneMatch: first.etag });
			if (!recreated || isNotModified(recreated)) throw new Error('Expected replacement body');
			expect(await recreated.text()).toBe('replacement');
		});

		it('list reports the same etag as get for an unchanged object', async () => {
			const put = await bucket.put('etag/list.json', '{"v":1}');
			const listed = (await bucket.list({ prefix: 'etag/' })).objects.find(
				(object) => object.key === 'etag/list.json',
			);
			expect(listed?.etag).toBe(put.etag);
			expect((await bucket.get('etag/list.json'))?.etag).toBe(listed?.etag);
			await bucket.put('etag/list.json', '{"v":2}');
			const relisted = (await bucket.list({ prefix: 'etag/' })).objects.find(
				(object) => object.key === 'etag/list.json',
			);
			expect(relisted).toBeDefined();
			expect(relisted?.etag).not.toBe(listed?.etag);
			expect((await bucket.get('etag/list.json'))?.etag).toBe(relisted?.etag);
		});

		it('head reports a non-empty etag equal to get and changes on overwrite', async () => {
			await bucket.put('etag/head.json', '{"v":1}');
			const head = await bucket.head('etag/head.json');
			expect(head?.etag).toBeTruthy();
			expect((await bucket.get('etag/head.json'))?.etag).toBe(head?.etag);
			await bucket.put('etag/head.json', '{"v":2}');
			const reheaded = await bucket.head('etag/head.json');
			expect(reheaded?.etag).toBeTruthy();
			expect(reheaded?.etag).not.toBe(head?.etag);
			expect((await bucket.get('etag/head.json'))?.etag).toBe(reheaded?.etag);
		});

		it('binary round-trip: put Uint8Array, bytes() returns identical bytes', async () => {
			// A non-UTF-8 byte sequence (0xff 0xfe ... 0x00) that text() would mangle.
			const data = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x80, 0x7f, 0x00, 0xab]);
			const put = await bucket.put('bin/blob', data);
			expect(put.etag).toBeTruthy();
			expect(put.size).toBe(data.length);

			const got = await bucket.get('bin/blob');
			expect(got).not.toBeNull();
			const bytes = await got!.bytes();
			expect([...bytes]).toEqual([...data]);
			expect(got!.size).toBe(data.length);
		});

		it('string puts still decode via text() and bytes()', async () => {
			await bucket.put('bin/text', 'héllo');
			const got = await bucket.get('bin/text');
			expect(await got!.text()).toBe('héllo');
			// bytes() yields the UTF-8 encoding of the same string.
			expect([...(await got!.bytes())]).toEqual([...new TextEncoder().encode('héllo')]);
		});

		it('get and head of a missing key return null', async () => {
			expect(await bucket.get('missing')).toBeNull();
			expect(await bucket.head('missing')).toBeNull();
		});

		it('head returns metadata without a body', async () => {
			await bucket.put('k/h.txt', 'hello');
			const head = await bucket.head('k/h.txt');
			expect(head).not.toBeNull();
			expect(head!.size).toBeGreaterThan(0);
		});

		it('delete removes an object', async () => {
			await bucket.put('k/d.txt', 'bye');
			await bucket.delete('k/d.txt');
			expect(await bucket.get('k/d.txt')).toBeNull();
		});

		it('list returns objects under a prefix', async () => {
			await bucket.put('p/1', 'a');
			await bucket.put('p/2', 'b');
			await bucket.put('q/3', 'c');

			const res = await bucket.list({ prefix: 'p/' });
			const keys = res.objects.map((o) => o.key).sort();
			expect(keys).toEqual(['p/1', 'p/2']);
		});

		it('paginates with limit and cursor to completion without duplicates or gaps', async () => {
			const keys = Array.from({ length: 5 }, (_, i) => `pg/${i}`);
			for (const key of keys) await bucket.put(key, 'x');

			const seen: string[] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const result = await bucket.list({ prefix: 'pg/', limit: 2, cursor });
				expect(result.objects.length).toBeLessThanOrEqual(2);
				expect(Boolean(result.cursor)).toBe(result.truncated);
				seen.push(...result.objects.map((object) => object.key));
				cursor = result.truncated ? result.cursor : undefined;
				expect(++pages).toBeLessThan(20);
			} while (cursor);

			expect([...seen].sort()).toEqual(keys);
			expect(new Set(seen).size).toBe(keys.length);
		});

		it.each([0, -1, 1.5])('rejects invalid list limit %s', async (limit) => {
			await expect(bucket.list({ limit })).rejects.toThrow(
				'Bucket list limit must be a positive integer',
			);
		});

		it('treats startAfter as an exclusive lower bound', async () => {
			await bucket.put('sa/a', '1');
			await bucket.put('sa/b', '2');
			await bucket.put('sa/c', '3');

			const result = await bucket.list({ prefix: 'sa/', limit: 1, startAfter: 'sa/b' });
			expect(result.objects.map((object) => object.key)).toEqual(['sa/c']);
		});

		it('gives the page cursor precedence over startAfter', async () => {
			for (const key of ['resume/a', 'resume/b', 'resume/c']) await bucket.put(key, 'x');
			const options = { prefix: 'resume/', limit: 1 };
			const first = await bucket.list(options);
			expect(first.cursor).toBeDefined();
			const second = await bucket.list({
				...options,
				cursor: first.cursor,
				startAfter: 'resume/b',
			});
			expect(second.objects.map(({ key }) => key)).toEqual(['resume/b']);
		});

		it('paginates a delimited listing larger than the limit to completion', async () => {
			for (const key of ['dp/a/1', 'dp/a/2', 'dp/b/1', 'dp/c/1', 'dp/d/1', 'dp/top']) {
				await bucket.put(key, 'x');
			}

			const prefixes = new Set<string>();
			const objects = new Set<string>();
			let cursor: string | undefined;
			let pages = 0;
			do {
				const result = await bucket.list({ prefix: 'dp/', delimiter: '/', limit: 2, cursor });
				expect(result.objects.length + result.delimitedPrefixes.length).toBeLessThanOrEqual(2);
				expect(Boolean(result.cursor)).toBe(result.truncated);
				for (const prefix of result.delimitedPrefixes) prefixes.add(prefix);
				for (const object of result.objects) objects.add(object.key);
				cursor = result.truncated ? result.cursor : undefined;
				expect(++pages).toBeLessThan(20);
			} while (cursor);

			expect([...prefixes].sort()).toEqual(['dp/a/', 'dp/b/', 'dp/c/', 'dp/d/']);
			expect([...objects]).toEqual(['dp/top']);
		});

		it('omits the cursor from a non-truncated listing', async () => {
			await bucket.put('nt/1', 'x');
			const result = await bucket.list({ prefix: 'nt/' });
			expect(result.truncated).toBe(false);
			expect(result.cursor).toBeUndefined();
		});

		it('conditional put succeeds when the etag matches', async () => {
			const first = await bucket.put('cas.json', '1');
			const second = await bucket.put('cas.json', '2', { onlyIfEtagMatches: first.etag });
			expect(second.etag).not.toBe(first.etag);
			expect(await (await bucket.get('cas.json'))!.text()).toBe('2');
		});

		it('conditional put throws PreconditionFailedError on etag mismatch', async () => {
			await bucket.put('cas2.json', '1');
			await expect(
				bucket.put('cas2.json', '2', { onlyIfEtagMatches: 'definitely-not-the-etag' }),
			).rejects.toBeInstanceOf(PreconditionFailedError);
		});

		// A conditional put against an ABSENT key must fail, never create. This is
		// the invariant TokenService.touch relies on to avoid resurrecting a token
		// deleted (revoked) between load and the last_used_at write — an adapter that
		// treated a missing object as "matches" would silently reintroduce that bug.
		it('conditional put throws PreconditionFailedError on an absent key (no create)', async () => {
			await expect(
				bucket.put('cas-absent.json', 'x', { onlyIfEtagMatches: 'any-etag' }),
			).rejects.toBeInstanceOf(PreconditionFailedError);
			expect(await bucket.get('cas-absent.json')).toBeNull();
		});

		it('create-if-absent put succeeds when the key is absent', async () => {
			const put = await bucket.put('cia.json', '1', { onlyIfNotExists: true });
			expect(put.etag).toBeTruthy();
			expect(await (await bucket.get('cia.json'))!.text()).toBe('1');
		});

		it('create-if-absent put throws PreconditionFailedError when the key exists and leaves the original intact', async () => {
			await bucket.put('cia2.json', '1', { onlyIfNotExists: true });
			await expect(bucket.put('cia2.json', '2', { onlyIfNotExists: true })).rejects.toBeInstanceOf(
				PreconditionFailedError,
			);
			// The losing write must not have clobbered the original value.
			expect(await (await bucket.get('cia2.json'))!.text()).toBe('1');
		});

		// --- Concurrency: the invariants the catalog CAS actually depends on, and
		// the ones a single-shot boot probe can't prove. These pass trivially on the
		// in-memory adapter (it serializes), so their real value is running this same
		// contract against a LIVE store, where a non-atomic check-then-set or an
		// eventually-consistent ETag surfaces as >1 winner / a lost update.

		it('CAS under contention: many writers from one base etag, exactly one wins', async () => {
			const seed = await bucket.put('race-cas.json', '0');
			const N = 20;
			const results = await Promise.allSettled(
				Array.from({ length: N }, (_, i) =>
					bucket.put('race-cas.json', String(i + 1), { onlyIfEtagMatches: seed.etag }),
				),
			);

			const fulfilled = results.filter((r) => r.status === 'fulfilled');
			const rejected = results.filter((r) => r.status === 'rejected');

			// Exactly one writer may commit; the rest must lose with a precondition
			// failure (not a silently-accepted write — that would be a lost update).
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(N - 1);
			for (const r of rejected) {
				expect(r.reason).toBeInstanceOf(PreconditionFailedError);
			}

			// The persisted object must be exactly the winner's write, not a torn or
			// stale value.
			const winner = (fulfilled[0] as PromiseFulfilledResult<{ etag: string }>).value;
			const stored = await bucket.get('race-cas.json');
			expect(stored!.etag).toBe(winner.etag);
		});

		it('create-if-absent under contention: only one creator wins', async () => {
			const N = 20;
			const results = await Promise.allSettled(
				Array.from({ length: N }, (_, i) =>
					bucket.put('race-cia.json', String(i + 1), { onlyIfNotExists: true }),
				),
			);

			const fulfilled = results.filter((r) => r.status === 'fulfilled');
			const rejected = results.filter((r) => r.status === 'rejected');

			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(N - 1);
			for (const r of rejected) {
				expect(r.reason).toBeInstanceOf(PreconditionFailedError);
			}

			const winner = (fulfilled[0] as PromiseFulfilledResult<{ etag: string }>).value;
			const stored = await bucket.get('race-cia.json');
			expect(stored!.etag).toBe(winner.etag);
		});
	});
}
