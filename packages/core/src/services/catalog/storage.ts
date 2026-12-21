import type { z } from 'zod';
import type { Bucket, BucketObject, BucketListOptions, BucketListResult } from '../../ports/bucket';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { logOperationalError } from '../../operationalLog';
import { readStored } from '../../schema';

export async function* iterateBucketPages(
	bucket: Bucket,
	options: BucketListOptions = {},
	signal?: AbortSignal,
): AsyncIterable<BucketListResult> {
	let cursor = options.cursor;
	do {
		signal?.throwIfAborted();
		const page = await bucket.list({ ...options, cursor });
		signal?.throwIfAborted();
		yield page;
		// A missing continuation token is terminal, even on a truncated page.
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

// Neither a partial inventory nor an object outside this prefix can authorize
// a signed read, an incremental skip or a mirror deletion.
export async function* workspacePages(bucket: Bucket, prefix: string) {
	const cursors = new Set<string>();
	const keys = new Set<string>();
	for await (const page of iterateBucketPages(bucket, { prefix })) {
		if (
			page.delimitedPrefixes?.length ||
			page.truncated !== (page.cursor !== undefined) ||
			(page.truncated && (!page.cursor || cursors.has(page.cursor)))
		)
			throw new Error('Invalid workspace listing');
		if (page.cursor) cursors.add(page.cursor);
		for (const { key } of page.objects) {
			if (!key.startsWith(prefix) || keys.has(key)) throw new Error('Invalid workspace listing');
			keys.add(key);
		}
		yield page;
	}
}

/** Retain only matches across pages. Use for reads that leave the listed keyspace intact. */
export async function scanBucketRecords<T>(
	bucket: Bucket,
	prefix: string,
	read: (object: BucketObject) => Promise<T | null>,
): Promise<T[]> {
	const matches: T[] = [];
	for await (const page of iterateBucketPages(bucket, { prefix })) {
		const records = await mapWithConcurrency(page.objects, BUCKET_SCAN_CONCURRENCY, read);
		for (const record of records) {
			if (record !== null) matches.push(record);
		}
	}
	return matches;
}

/**
 * List every object under a prefix, paginating on the bucket cursor until the
 * listing is no longer truncated. The default list page is ~1000 objects, so a
 * prefix with more than that (e.g. `_system/sessions/`) spans multiple pages;
 * callers that must see the whole set use this rather than a single `bucket.list`.
 */
export async function listAllObjects(
	bucket: Bucket,
	prefix: string,
	signal?: AbortSignal,
): Promise<BucketObject[]> {
	const objects: BucketObject[] = [];
	for await (const res of iterateBucketPages(bucket, { prefix }, signal)) {
		objects.push(...res.objects);
	}
	return objects;
}

/**
 * List every object key under a prefix, paginating on the bucket cursor until
 * the listing is no longer truncated. The default list page is 1000 keys, so a
 * project subtree or a long version history can span multiple pages; callers
 * that need the full set (e.g. recursive delete) must use this rather than a
 * single `bucket.list`.
 */
export async function listAllKeys(bucket: Bucket, prefix: string): Promise<string[]> {
	const keys: string[] = [];
	for await (const res of iterateBucketPages(bucket, { prefix })) {
		for (const o of res.objects) {
			keys.push(o.key);
		}
	}
	return keys;
}

/** Collect every rolled-up prefix because remote stores paginate delimiter listings. */
export async function listAllPrefixes(
	bucket: Bucket,
	prefix: string,
	delimiter = '/',
): Promise<string[]> {
	const prefixes = new Set<string>();
	for await (const result of iterateBucketPages(bucket, { prefix, delimiter })) {
		for (const delimitedPrefix of result.delimitedPrefixes) {
			prefixes.add(delimitedPrefix);
		}
	}
	return [...prefixes].sort();
}

/**
 * Read and parse a set of JSON records in bounded parallel, dropping any that
 * vanished or fail to parse (logged as `stored_object_skipped`) so one corrupt
 * or legacy object never makes a whole listing unreadable. Preserves order.
 */
export async function readStoredObjects<T>(
	bucket: Bucket,
	keys: readonly string[],
	schema: z.ZodType<T>,
	operation: string,
): Promise<T[]> {
	const parsed = await mapWithConcurrency(keys, BUCKET_SCAN_CONCURRENCY, async (key) => {
		const obj = await bucket.get(key);
		if (!obj) return;
		try {
			return await readStored(schema, obj, key);
		} catch (err) {
			logOperationalError('stored_object_skipped', { operation, object: key }, err);
			return;
		}
	});
	return parsed.filter((value): value is Awaited<T> => value !== undefined);
}

// Finish listing before mutating: an adapter may use offset-based cursors.
async function deleteMatchingKeys(
	bucket: Bucket,
	prefix: string,
	include: (key: string) => boolean,
) {
	const keys: string[] = [];
	if (!prefix.endsWith('/')) throw new Error('Recursive deletion requires a directory prefix');
	const cursors = new Set<string>();
	for await (const page of iterateBucketPages(bucket, { prefix })) {
		if (page.truncated) {
			if (!page.cursor || cursors.has(page.cursor))
				throw new Error('Delete listing did not advance its cursor');
			cursors.add(page.cursor);
		}
		if (page.delimitedPrefixes.length > 0) throw new Error('Incomplete delete listing');
		for (const { key } of page.objects) {
			if (!key.startsWith(prefix)) throw new Error('Delete listing escaped its prefix');
			if (include(key)) keys.push(key);
		}
	}
	if (keys.length > 0) await bucket.delete(keys);
	return keys.length;
}

export async function deleteByPrefix(
	bucket: Bucket,
	prefix: string,
	deleteLast: readonly string[] = [],
): Promise<number> {
	const deleted = await deleteMatchingKeys(bucket, prefix, (key) => !deleteLast.includes(key));
	if (deleteLast.length === 0) return deleted;

	const remaining = await deleteMatchingKeys(bucket, prefix, (key) => {
		if (!deleteLast.includes(key)) throw new Error('Subtree changed during deletion');
		return true;
	});
	return deleted + remaining;
}
