import {
	decideHostRetryAcquire,
	hostRetryClaim,
	hostRetryExpired,
	HOST_CLAIM_LEASE_MS,
	HOST_RETRY_REFRESH_MS,
	HOST_RETRY_WINDOW_MS,
	runtimeRetryExpired,
	settleHostRetryClaim,
} from '@marimo-hub/host-protocol/retry-store';
import type {
	HostRetryAcquisition,
	HostRetryClaim,
	HostRetryRecord,
	HostRetryReply,
	HostRetryStore as HostRetryStorePort,
} from '@marimo-hub/host-protocol/retry-store';
import { z } from 'zod';
import type { Bucket } from '../../ports/bucket';
import { ConflictError, PreconditionFailedError, UnavailableError } from '../../errors';
import { sha256Hex } from '../../internal/sha256';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import { readStored, StoredObjectError } from '../../schema';
import { withCasRetry } from '../catalog/cas';

export { HOST_CLAIM_LEASE_MS, HOST_RETRY_REFRESH_MS, HOST_RETRY_WINDOW_MS };
const ReplySchema = z.object({ status: z.number().int().min(100).max(599), body: z.unknown() });
const RecordFields = z.object({
	schema_version: z.literal(1),
	fingerprint: z.string().min(1),
	owner: z.uuid().optional(),
	claimed_at: z.number().nonnegative(),
	session_id: z.string().min(1).optional(),
	dispatched: z.boolean(),
	expires: z.number().nonnegative().optional(),
	reply: ReplySchema.optional(),
	cleanup_id: z.uuid().optional(),
});
// A record is either held by an owner or carries an expiry. A union, rather than a refinement,
// keeps that invariant in the generated JSON Schema.
export const HostRetryRecordSchema = z.union([
	RecordFields.extend({ owner: z.uuid() }),
	// Compaction tombstones written by pre-release builds omit `claimed_at`; they hold no
	// claim or receipt, so an epoch default changes nothing about how they settle.
	RecordFields.extend({
		expires: z.number().nonnegative(),
		claimed_at: z.number().nonnegative().default(0),
	}),
]);
export const HostRetryCleanupSchema = z.object({
	after: z.string().optional(),
	indexed: z.boolean().optional(),
});
export const HostRetryExpirySchema = z.object({
	digest: z.string().regex(/^[a-f0-9]{64}$/),
	source_etag: z.string().optional(),
});
type Record = z.infer<typeof HostRetryRecordSchema>;
export type { HostRetryClaim, HostRetryReply };

function fromStored(record: Record): HostRetryRecord {
	return {
		fingerprint: record.fingerprint,
		owner: record.owner,
		claimedAt: record.claimed_at,
		sessionId: record.session_id,
		dispatched: record.dispatched,
		expires: record.expires,
		reply: record.reply,
	};
}

function toStored(record: HostRetryRecord, cleanupId?: string): string {
	return JSON.stringify({
		schema_version: 1,
		cleanup_id: cleanupId,
		fingerprint: record.fingerprint,
		owner: record.owner,
		claimed_at: record.claimedAt,
		session_id: record.sessionId,
		dispatched: record.dispatched,
		expires: record.expires,
		reply: record.reply,
	} satisfies z.input<typeof RecordFields>);
}

/** The library's retry contract, kept in the bucket so every API instance shares one view. */
export class HostRetryStore implements HostRetryStorePort {
	constructor(private readonly bucket: Bucket) {}

	async acquire(
		scope: string,
		key: string,
		fingerprint: string,
		refresh: boolean,
	): Promise<HostRetryAcquisition> {
		const objectKey = paths.hostRetry(await sha256Hex(JSON.stringify([scope, key])));
		return withCasRetry(this.bucket, async (writer) => {
			const object = await this.bucket.get(objectKey);
			const previous = object ? await readStored(HostRetryRecordSchema, object, objectKey) : null;
			const owner = crypto.randomUUID();
			const decision = decideHostRetryAcquire(
				previous && fromStored(previous),
				fingerprint,
				refresh,
				owner,
				Date.now(),
			);
			if (decision.kind === 'conflict')
				throw new ConflictError('Idempotency-Key was used for a different request');
			if (decision.kind !== 'claim') return decision;
			const cleanupId =
				object && decision.record.expires && decision.record.sessionId
					? await this.enqueue(objectKey, decision.record.expires, object.etag)
					: undefined;
			await writer.put(
				objectKey,
				toStored(decision.record, cleanupId),
				object ? { onlyIfEtagMatches: object.etag } : { onlyIfNotExists: true },
			);
			return {
				kind: 'claimed',
				claim: hostRetryClaim(objectKey, decision.record, owner),
			};
		});
	}

	async dispatch(claim: HostRetryClaim, sessionId?: string): Promise<void> {
		await this.update(claim, (record) => {
			if (record.sessionId && sessionId !== record.sessionId)
				throw new ConflictError('The request is bound to another runtime');
			if (runtimeRetryExpired(record, Date.now()))
				throw new UnavailableError('The runtime retry deadline has passed');
			return { ...record, dispatched: true, sessionId };
		});
		claim.sessionId = sessionId;
	}

	async finish(claim: HostRetryClaim, reply?: HostRetryReply): Promise<void> {
		await this.update(claim, (record) => settleHostRetryClaim(record, reply, Date.now()));
	}

	async compactExpired(): Promise<number> {
		await this.indexExistingReceipts();
		const page = await this.bucket.list({ prefix: paths.hostRetryExpiryPrefix, limit: 100 });
		let compacted = 0;
		for (const { key } of page.objects) {
			const name = key.slice(paths.hostRetryExpiryPrefix.length);
			if (Number(name.split('_', 1)[0]) > Date.now()) break;
			try {
				if (await this.compactReceipt(key)) compacted++;
			} catch (error) {
				if (error instanceof PreconditionFailedError) continue;
				if (!(error instanceof StoredObjectError)) throw error;
				logOperationalError(
					'stored_object_skipped',
					{ operation: 'hostRetries.compactExpired', object: key },
					error,
				);
			}
			await this.bucket.delete(key);
		}
		return compacted;
	}

	private async compactReceipt(key: string): Promise<boolean> {
		const marker = await this.bucket.get(key);
		if (!marker) return false;
		const { digest, source_etag } = await readStored(HostRetryExpirySchema, marker, key);
		const headKey = paths.hostRetry(digest);
		const object = await this.bucket.get(headKey);
		if (!object) return false;
		const head = await readStored(HostRetryRecordSchema, object, headKey);
		const condition = { onlyIfEtagMatches: object.etag };
		if (!head.expires || !hostRetryExpired(fromStored(head), Date.now())) {
			if (source_etag === object.etag) {
				// Fence a writer paused between enqueue and publication before removing its marker.
				await this.bucket.put(headKey, toStored(fromStored(head), crypto.randomUUID()), condition);
			}
			return false;
		}
		await this.bucket.put(
			headKey,
			toStored({
				fingerprint: head.fingerprint,
				claimedAt: head.claimed_at,
				dispatched: false,
				expires: 0,
			}),
			condition,
		);
		return true;
	}

	private async enqueue(key: string, expires: number, sourceEtag?: string): Promise<string> {
		const id = crypto.randomUUID();
		const digest = key.slice(paths.hostRetriesPrefix.length, -'.json'.length);
		await this.bucket.put(
			paths.hostRetryExpiry(String(expires).padStart(16, '0'), id),
			JSON.stringify({ digest, source_etag: sourceEtag }),
			{ onlyIfNotExists: true },
		);
		return id;
	}

	private async indexExistingReceipts(): Promise<void> {
		const cursorObject = await this.bucket.get(paths.hostRetryCleanup);
		const cursor = cursorObject
			? await readStored(HostRetryCleanupSchema, cursorObject, paths.hostRetryCleanup)
			: {};
		if (cursor.indexed) return;
		const page = await this.bucket.list({
			prefix: paths.hostRetriesPrefix,
			limit: 100,
			startAfter: cursor.indexed === false ? cursor.after : undefined,
		});
		for (const { key } of page.objects) {
			const object = await this.bucket.get(key);
			if (!object) continue;
			try {
				const record = await readStored(HostRetryRecordSchema, object, key);
				if (record.expires && !record.cleanup_id) await this.enqueue(key, record.expires);
			} catch (error) {
				if (!(error instanceof StoredObjectError)) throw error;
				logOperationalError(
					'stored_object_skipped',
					{ operation: 'hostRetries.indexExistingReceipts', object: key },
					error,
				);
			}
		}
		try {
			await this.bucket.put(
				paths.hostRetryCleanup,
				JSON.stringify({
					indexed: !page.truncated,
					after: page.truncated ? page.objects.at(-1)?.key : undefined,
				}),
				cursorObject ? { onlyIfEtagMatches: cursorObject.etag } : { onlyIfNotExists: true },
			);
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
		}
	}

	private async update(
		claim: HostRetryClaim,
		change: (record: HostRetryRecord) => HostRetryRecord,
	): Promise<void> {
		await withCasRetry(this.bucket, async (writer) => {
			const object = await this.bucket.get(claim.key);
			const record = object ? await readStored(HostRetryRecordSchema, object, claim.key) : null;
			if (!object || !record || record.owner !== claim.owner)
				throw new UnavailableError('Host retry claim is no longer owned by this request');
			const next = change(fromStored(record));
			const cleanupId =
				!next.owner && next.expires
					? await this.enqueue(claim.key, next.expires, object.etag)
					: record.cleanup_id;
			await writer.put(claim.key, toStored(next, cleanupId), {
				onlyIfEtagMatches: object.etag,
			});
		});
	}
}
