export const HOST_RETRY_WINDOW_MS = 5 * 60_000;
// Leave one minute for delivery before the runtime can expire its receipt.
export const HOST_RETRY_REFRESH_MS = 4 * 60_000;
export const HOST_CLAIM_LEASE_MS = 5 * 60_000;
export const HOST_BOUND_CLAIM_LEASE_MS = 2 * 60_000;

export interface HostRetryReply {
	status: number;
	body: unknown;
}

export interface HostRetryClaim {
	/** Storage key of the record; opaque to the caller. */
	key: string;
	/** Owner token of this attempt; a later attempt invalidates it. */
	owner: string;
	/** Runtime the request was bound to by an earlier attempt, if any. */
	sessionId?: string;
	/** Latest safe handoff time for a retry against a retained runtime binding. */
	redispatchBefore?: number;
}

type ExistingRetry =
	| { kind: 'reply'; reply: HostRetryReply }
	| { kind: 'pending' }
	| { kind: 'unresolved' };

export type HostRetryAcquisition = ExistingRetry | { kind: 'claimed'; claim: HostRetryClaim };

/**
 * Each (scope, key) has one owner. A different fingerprint conflicts while the record is live.
 * Reclaiming a lease fences the old owner. An unknown outcome without a runtime binding stays
 * pending. Bound retries must use the original runtime and key before `redispatchBefore`.
 * After that cutoff, a settled record returns its receipt or `unresolved` until it expires.
 */
export interface HostRetryStore {
	acquire(
		scope: string,
		key: string,
		fingerprint: string,
		refresh: boolean,
	): Promise<HostRetryAcquisition>;
	dispatch(claim: HostRetryClaim, sessionId?: string): Promise<void>;
	finish(claim: HostRetryClaim, reply?: HostRetryReply): Promise<void>;
}

/** A store-neutral view of one key's record; each store maps its own encoding to it. */
export interface HostRetryRecord {
	fingerprint: string;
	owner?: string;
	claimedAt: number;
	sessionId?: string;
	dispatched: boolean;
	expires?: number;
	reply?: HostRetryReply;
}

export type HostRetryAcquireDecision =
	| { kind: 'conflict' }
	| ExistingRetry
	| { kind: 'claim'; record: HostRetryRecord };

export function decideHostRetryAcquire(
	previous: HostRetryRecord | null,
	fingerprint: string,
	refresh: boolean,
	owner: string,
	now: number,
): HostRetryAcquireDecision {
	const lease = previous?.owner ? leaseState(previous, now) : 'free';
	const retained =
		previous && (lease === 'rebind' || (previous.expires ?? 0) > now) ? previous : null;
	if (previous && (lease === 'held' || retained) && previous.fingerprint !== fingerprint)
		return { kind: 'conflict' };
	if (lease === 'held') {
		// A stalled refresh still owns its dispatch, but the original success is safe to replay.
		if (retained?.reply && runtimeRetryExpired(retained, now))
			return { kind: 'reply', reply: retained.reply };
		return { kind: 'pending' };
	}
	if (retained) {
		const pastCutoff = now >= redispatchDeadline(retained);
		if (retained.reply && (!refresh || pastCutoff)) return { kind: 'reply', reply: retained.reply };
		if (retained.sessionId && pastCutoff) return { kind: 'unresolved' };
	}
	return {
		kind: 'claim',
		record: {
			fingerprint,
			owner,
			claimedAt: now,
			dispatched: false,
			sessionId: retained?.sessionId,
			reply: retained?.reply,
			expires: retained ? retryExpiry(retained) : undefined,
		},
	};
}

export function hostRetryClaim(
	key: string,
	record: HostRetryRecord,
	owner: string,
): HostRetryClaim {
	return {
		key,
		owner,
		sessionId: record.sessionId,
		redispatchBefore: record.sessionId ? redispatchDeadline(record) : undefined,
	};
}

export function settleHostRetryClaim(
	record: HostRetryRecord,
	reply: HostRetryReply | undefined,
	now: number,
): HostRetryRecord {
	// An unacknowledged mutation cannot be safely re-executed after a crash or lost reply.
	if (!reply && record.dispatched && !record.sessionId) return record;
	const kept = reply && reply.status < 400 ? reply : record.reply;
	// A slow runtime reply must not extend the original retry window.
	const anchor = record.sessionId ? record.claimedAt : now;
	return {
		...record,
		owner: undefined,
		expires: record.sessionId || kept ? retryExpiry(record, anchor) : 0,
		reply: kept,
	};
}

export function runtimeRetryExpired(record: HostRetryRecord, now: number): boolean {
	return !!record.sessionId && now >= redispatchDeadline(record);
}

export function hostRetryExpired(record: HostRetryRecord, now: number): boolean {
	return (
		(record.expires ?? 0) <= now &&
		(!record.owner || (!!record.sessionId && !record.dispatched && record.expires !== undefined))
	);
}

function leaseState(record: HostRetryRecord, now: number): 'held' | 'rebind' | 'free' {
	if (!record.dispatched) {
		return runtimeRetryExpired(record, now) || now >= record.claimedAt + HOST_CLAIM_LEASE_MS
			? 'free'
			: 'held';
	}
	if (!record.sessionId) return 'held';
	return record.claimedAt + HOST_BOUND_CLAIM_LEASE_MS <= now && now < redispatchDeadline(record)
		? 'rebind'
		: 'held';
}

function retryExpiry(record: HostRetryRecord, anchor = record.claimedAt): number {
	return record.expires ?? anchor + HOST_RETRY_WINDOW_MS;
}

function redispatchDeadline(record: HostRetryRecord): number {
	return retryExpiry(record) - HOST_RETRY_WINDOW_MS + HOST_RETRY_REFRESH_MS;
}
