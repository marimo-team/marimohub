import { utcTimestamp } from '../../stringFormats';
import { z } from 'zod';
import type { Bucket } from '../../ports/bucket';
import { Millis } from '../../duration';
import { PreconditionFailedError } from '../../errors';
import { EtagRecordCache } from '../../etagRecordCache';
import { sha256Hex } from '../../internal/sha256';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import { readStored } from '../../schema';
import { putIfMatch } from './cas';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';

// Every backend supports conditional PUT; unconditional DELETE could erase a later claim.
const RELEASED = '{"released":true}';
const DEFAULT_RETENTION_MS = Millis.days(1);
const PRUNE_PAGE_SIZE = 256;

const ActiveRecordSchema = z.object({
	schema_version: z.literal(1),
	scope: z.string(),
	data: z.unknown(),
	fingerprint: z.string().optional(),
	created_at: utcTimestamp(),
});

export const IdempotencyRecordSchema = z.union([
	ActiveRecordSchema,
	z.strictObject({ released: z.literal(true) }),
]);
export const IdempotencyPruneCursorSchema = z.object({ cursor: z.string().min(1).nullable() });
type ActiveRecord = z.infer<typeof ActiveRecordSchema>;

async function digestKey(scope: string, key: string): Promise<string> {
	// Hash so an arbitrary client key never produces an unsafe/oversized object key,
	// and the (scope, key) pair maps to exactly one object.
	return sha256Hex(`${scope}\n${key}`);
}

/**
 * At-most-once replay for the create routes, keyed by `(user, route,
 * Idempotency-Key)`. Records live under `_system/idempotency/`. Concurrent callers can both
 * create before either records a response. The first stored response wins.
 * Reserve a distinct claim scope before an external side effect that cannot
 * tolerate that window.
 */
export class IdempotencyService {
	private readonly released = new EtagRecordCache<true>();

	constructor(private readonly bucket: Bucket) {}

	/** Existing claims, including corrupt records, fail closed. */
	async reserve(scope: string, key: string): Promise<boolean> {
		const objectKey = paths.idempotencyKey(await digestKey(scope, key));
		const record: ActiveRecord = {
			schema_version: 1,
			scope,
			data: null,
			created_at: new Date().toISOString(),
		};
		try {
			await this.bucket.put(objectKey, JSON.stringify(record), { onlyIfNotExists: true });
			return true;
		} catch (err) {
			if (!(err instanceof PreconditionFailedError)) throw err;
			const existing = await this.bucket.get(objectKey);
			if (
				!existing?.etag ||
				existing.size !== RELEASED.length ||
				(await existing.text()) !== RELEASED
			)
				return false;
			try {
				await this.bucket.put(objectKey, JSON.stringify(record), {
					onlyIfEtagMatches: existing.etag,
				});
				return true;
			} catch (conflict) {
				if (conflict instanceof PreconditionFailedError) return false;
				throw conflict;
			}
		}
	}

	/** The recorded `data` for a prior `(scope, key)`, or null if this is a first use. */
	async lookup(
		scope: string,
		key: string,
	): Promise<{ data: unknown; fingerprint?: string } | null> {
		const objectKey = paths.idempotencyKey(await digestKey(scope, key));
		const obj = await this.bucket.get(objectKey);
		if (!obj) return null;
		// A corrupt record must not brick this key for the whole retention window:
		// fail open (treat as first use) rather than 500 every replay until it prunes.
		let record: z.infer<typeof IdempotencyRecordSchema>;
		try {
			record = await readStored(IdempotencyRecordSchema, obj, objectKey);
		} catch (err) {
			logOperationalError(
				'stored_object_skipped',
				{ operation: 'idempotency.lookup', object: objectKey },
				err,
			);
			return null;
		}
		if ('released' in record || record.scope !== scope) return null;
		return {
			data: record.data,
			...(record.fingerprint !== undefined ? { fingerprint: record.fingerprint } : {}),
		};
	}

	/** Record a first-use response. Best-effort: a lost create-if-absent race is ignored. */
	async record(scope: string, key: string, data: unknown, fingerprint?: string): Promise<void> {
		const objectKey = paths.idempotencyKey(await digestKey(scope, key));
		const record: ActiveRecord = {
			schema_version: 1,
			scope,
			data,
			...(fingerprint !== undefined ? { fingerprint } : {}),
			created_at: new Date().toISOString(),
		};
		try {
			await this.bucket.put(objectKey, JSON.stringify(record), { onlyIfNotExists: true });
		} catch (err) {
			if (!(err instanceof PreconditionFailedError)) throw err;
			let existing;
			try {
				existing = await this.bucket.get(objectKey);
			} catch (repairErr) {
				logOperationalError(
					'idempotency_record_repair_failed',
					{ operation: 'idempotency.record', object: objectKey },
					repairErr,
				);
				return;
			}
			if (!existing?.etag) return;
			let corruption: unknown;
			try {
				const prior = await readStored(IdempotencyRecordSchema, existing, objectKey);
				if (!('released' in prior)) return;
			} catch (readErr) {
				corruption = readErr;
			}
			try {
				await this.bucket.put(objectKey, JSON.stringify(record), {
					onlyIfEtagMatches: existing.etag,
				});
				if (corruption)
					logOperationalError(
						'corrupt_idempotency_record_replaced',
						{ operation: 'idempotency.record', object: objectKey },
						corruption,
					);
			} catch (replaceErr) {
				if (replaceErr instanceof PreconditionFailedError) return;
				logOperationalError(
					'idempotency_record_repair_failed',
					{ operation: 'idempotency.record', object: objectKey },
					replaceErr,
				);
			}
		}
	}

	/** Expire records past the retention window (by object `uploaded` time). */
	async prune(retentionMs = DEFAULT_RETENTION_MS): Promise<number> {
		if (!Number.isFinite(retentionMs) || retentionMs < 0)
			throw new RangeError('Idempotency retention must be nonnegative');
		const cutoff = Date.now() - retentionMs;
		let expired = 0;
		const cursorKey = paths.idempotencyPruneCursor;
		const stored = await this.bucket.get(cursorKey);
		let cursor: string | null | undefined;
		if (stored) {
			const body = await stored.text();
			try {
				cursor = IdempotencyPruneCursorSchema.parse(JSON.parse(body)).cursor;
			} catch (error) {
				logOperationalError(
					'stored_object_skipped',
					{ operation: 'idempotency.prune', object: cursorKey },
					error,
				);
			}
		}
		const options = { prefix: paths.idempotencyPrefix, limit: PRUNE_PAGE_SIZE };
		// A provider token can expire or belong to a former metadata backend.
		const page = cursor
			? await this.bucket.list({ ...options, cursor }).catch(() => this.bucket.list(options))
			: await this.bucket.list(options);
		await mapWithConcurrency(page.objects, BUCKET_SCAN_CONCURRENCY, async (object) => {
			if (
				!object.etag ||
				object.uploaded.getTime() >= cutoff ||
				this.released.get(object.key, object.etag)
			)
				return;
			if (object.size === RELEASED.length) {
				const current = await this.bucket.get(object.key);
				if (!current || current.etag !== object.etag) return;
				if ((await current.text()) === RELEASED) {
					this.released.set(current.key, current.etag, true);
					return;
				}
			}
			try {
				const marker = await this.bucket.put(object.key, RELEASED, {
					onlyIfEtagMatches: object.etag,
				});
				this.released.set(marker.key, marker.etag, true);
				expired++;
			} catch (error) {
				if (!(error instanceof PreconditionFailedError)) throw error;
			}
		});
		const next = page.truncated ? page.cursor : null;
		if (next === undefined) throw new Error('Truncated idempotency page has no continuation');
		if ((stored || next) && next !== cursor)
			await putIfMatch(this.bucket, cursorKey, JSON.stringify({ cursor: next }), stored?.etag);
		return expired;
	}
}
