import { chunk } from '../batching';
import { PreconditionFailedError } from '../errors';
import type { Bucket } from '../ports/bucket';

const CLEANUP_DELETE_BATCH_SIZE = 10;

/** Fence the observed head before deleting from one bounded page of immutable search objects. */
export async function pruneSearchObjects(options: {
	bucket: Bucket;
	prefix: string;
	retain: string | null;
	signal: AbortSignal;
	fence: () => Promise<unknown>;
}): Promise<void> {
	const { bucket, prefix, retain, signal, fence } = options;
	signal.throwIfAborted();
	const page = await bucket.list({ prefix, limit: 100 });
	signal.throwIfAborted();
	const cutoff = Date.now() - 24 * 3_600_000;
	const expired = page.objects.filter(
		(item) => item.key !== retain && item.uploaded.getTime() < cutoff,
	);
	if (expired.length === 0) return;
	signal.throwIfAborted();
	try {
		await fence();
	} catch (error) {
		if (error instanceof PreconditionFailedError) return;
		throw error;
	}
	for (const batch of chunk(expired, CLEANUP_DELETE_BATCH_SIZE)) {
		signal.throwIfAborted();
		await bucket.delete(batch.map((item) => item.key));
	}
	signal.throwIfAborted();
}
