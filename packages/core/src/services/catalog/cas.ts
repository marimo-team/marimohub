import type { Bucket, BucketObject, BucketPutOptions } from '../../ports/bucket';
import { parseBucketJson } from '../../ports/bucket';
import { sleep } from '../../duration';
import { ConflictError, NotFoundError, PreconditionFailedError } from '../../errors';
import { logOperationalError } from '../../operationalLog';
import { readStoredJson } from '../../schema';

// Compare-and-swap helpers for the object store — one tested retry loop shared by
// the catalog pointer and session records.

const DEFAULT_RETRIES = 5;
// Equal jitter keeps a minimum delay while desynchronizing competing writers.
const DEFAULT_BACKOFF = (attempt: number) =>
	Math.floor(50 * (attempt + 1) * (0.5 + Math.random() / 2));

export interface CasRetryOptions {
	/** Max attempts before giving up (default 5). */
	retries?: number;
	/** Retry delay in ms for zero-based attempt n. Default range: [25·(n+1), 50·(n+1)). */
	backoffMs?: (attempt: number) => number;
	/** Run at the start of each attempt (e.g. bump a metrics counter). */
	onAttempt?: (attempt: number) => void;
	/** Run when a conditional write through `CasWriter` loses the race. */
	onConflict?: (attempt: number, error: PreconditionFailedError) => void;
	/** Run once when all attempts are exhausted, before throwing `ConflictError`. */
	onExhausted?: (error: PreconditionFailedError | undefined) => void;
}

type CasPutOptions = Omit<BucketPutOptions, 'onlyIfEtagMatches' | 'onlyIfNotExists'> &
	(
		| { onlyIfEtagMatches: string; onlyIfNotExists?: never }
		| { onlyIfEtagMatches?: never; onlyIfNotExists: true }
	);

export interface CasWriter {
	put(key: string, value: string | Uint8Array, options: CasPutOptions): Promise<BucketObject>;
}

class CasWriteConflictError extends Error {
	constructor(readonly precondition: PreconditionFailedError) {
		super(precondition.message, { cause: precondition });
		this.name = 'CasWriteConflictError';
	}
}

const casWriterFor = (bucket: Bucket): CasWriter => ({
	async put(key, value, options) {
		try {
			return await bucket.put(key, value, options);
		} catch (err) {
			if (err instanceof PreconditionFailedError) throw new CasWriteConflictError(err);
			throw err;
		}
	},
});

/**
 * Retry conditional writes made through `CasWriter` with backoff. Errors thrown
 * directly by the attempt propagate, including client-facing precondition errors.
 */
export async function withCasRetry<T>(
	bucket: Bucket,
	attempt: (writer: CasWriter) => Promise<T>,
	options: CasRetryOptions = {},
): Promise<T> {
	const {
		retries = DEFAULT_RETRIES,
		backoffMs = DEFAULT_BACKOFF,
		onAttempt,
		onConflict,
		onExhausted,
	} = options;
	const writer = casWriterFor(bucket);
	let lastConflict: PreconditionFailedError | undefined;
	for (let i = 0; i < retries; i++) {
		onAttempt?.(i);
		try {
			return await attempt(writer);
		} catch (err) {
			if (err instanceof CasWriteConflictError) {
				lastConflict = err.precondition;
				onConflict?.(i, err.precondition);
				if (i + 1 < retries) await sleep(backoffMs(i));
				continue;
			}
			throw err;
		}
	}
	onExhausted?.(lastConflict);
	throw new ConflictError('Write conflict: max retries exceeded', { cause: lastConflict });
}

export interface SingletonClaimConfig {
	bucket: Bucket;
	/** The one object anchoring the singleton (e.g. `_system/apps/{pid}/{nid}.json`). */
	key: string;
	/** Serialize a holder id into the stored claim body; `null` writes the free marker. */
	serialize: (holder: string | null) => string;
	/** Extract the holder id from a stored claim (`null` = released); throw on a corrupt body. */
	parseHolder: (raw: unknown) => string | null;
	/**
	 * Whether a holder still owns the claim. A claim whose holder is not live is
	 * stale and gets replaced — the self-healing that makes a leaked claim (crash
	 * between claim and release) harmless.
	 */
	isHolderLive: (holder: string) => Promise<boolean>;
	/**
	 * Observe a release that failed for a reason OTHER than losing the CAS race
	 * (bucket outage, corrupt claim body). The release still swallows it — every
	 * caller is unguarded and a leaked claim self-heals on the next acquire — so
	 * this hook is the only signal that it happened.
	 */
	onReleaseError?: (err: unknown) => void;
	retry?: CasRetryOptions;
}

/**
 * Acquire a single-holder claim over one bucket object: create-if-absent when
 * the key is absent (exactly one concurrent acquirer wins), replace via ETag CAS
 * when the standing claim is released, stale, or corrupt, no-op when `holder`
 * already owns it. Returns `{ acquired: false, holder }` when someone live holds it.
 */
export async function acquireSingletonClaim(
	cfg: SingletonClaimConfig,
	holder: string,
): Promise<{ acquired: true; holder: string; etag: string } | { acquired: false; holder: string }> {
	const body = cfg.serialize(holder);
	return withCasRetry(
		cfg.bucket,
		async (cas) => {
			const existing = await cfg.bucket.get(cfg.key);
			if (!existing) {
				const written = await cas.put(cfg.key, body, { onlyIfNotExists: true });
				return { acquired: true, holder, etag: written.etag };
			}
			const serialized = await existing.text();
			let current: string | null | undefined;
			try {
				current = cfg.parseHolder(parseBucketJson(serialized));
			} catch (err) {
				logOperationalError(
					'corrupt_singleton_claim_replaced',
					{ operation: 'singleton_claim.acquire', object: cfg.key },
					err,
				);
				// Corrupt claim — stale by definition; replaced below.
			}
			if (current === holder) return { acquired: true, holder, etag: existing.etag };
			if (current && (await cfg.isHolderLive(current))) {
				return { acquired: false, holder: current };
			}
			// CAS the replacement so two concurrent stale-claim replacers can't both win.
			const written = await cas.put(cfg.key, body, { onlyIfEtagMatches: existing.etag });
			return { acquired: true, holder, etag: written.etag };
		},
		cfg.retry,
	);
}

/**
 * Release a claim held by `holder`; a no-op when someone else holds it. CAS'd to
 * the free marker rather than deleted — the bucket port has no conditional
 * delete, so a read-then-delete would drop a claim a new holder acquired in that
 * window, handing the singleton to a third acquirer while that holder runs. The
 * cost is a pointer outliving the app; deleting the notebook or project reaps it.
 */
export async function releaseSingletonClaim(
	cfg: Pick<
		SingletonClaimConfig,
		'bucket' | 'key' | 'serialize' | 'parseHolder' | 'onReleaseError'
	>,
	holder: string,
	etag?: string,
): Promise<void> {
	try {
		if (etag !== undefined) {
			try {
				await cfg.bucket.put(cfg.key, cfg.serialize(null), { onlyIfEtagMatches: etag });
				return;
			} catch (error) {
				if (!(error instanceof PreconditionFailedError)) throw error;
			}
		}
		const existing = await cfg.bucket.get(cfg.key);
		if (!existing) return;
		if (cfg.parseHolder(await readStoredJson(existing, cfg.key)) !== holder) return;
		await cfg.bucket.put(cfg.key, cfg.serialize(null), { onlyIfEtagMatches: existing.etag });
	} catch (err) {
		// A losing CAS means someone re-acquired underneath us — exactly the claim
		// this release must not touch. Anything else (bucket read failure, corrupt
		// body) is a real failure, still swallowed so an unguarded caller's stop or
		// reconciliation pass survives it, but never silently.
		if (err instanceof PreconditionFailedError) return;
		if (cfg.onReleaseError) cfg.onReleaseError(err);
		else {
			logOperationalError(
				'singleton_claim_release_failed',
				{ operation: 'singleton_claim.release', object: cfg.key },
				err,
			);
		}
	}
}

/**
 * Create-if-absent as a boolean: true when this writer created the object,
 * false when it already existed (the conditional PUT lost). Every other failure
 * propagates. The building block of occurrence claims, run markers, and the
 * advisory leases.
 */
export async function putIfAbsent(
	bucket: Bucket,
	key: string,
	value: string | Uint8Array,
	options?: Omit<BucketPutOptions, 'onlyIfEtagMatches' | 'onlyIfNotExists'>,
): Promise<boolean> {
	try {
		await bucket.put(key, value, { ...options, onlyIfNotExists: true });
		return true;
	} catch (err) {
		if (err instanceof PreconditionFailedError) return false;
		throw err;
	}
}

/**
 * Create-if-absent without an ETag, ETag-conditional otherwise. Returns the new ETag,
 * or undefined when the conditional PUT lost the race. Every other failure propagates.
 */
export async function putIfMatch(
	bucket: Bucket,
	key: string,
	value: string | Uint8Array,
	etag?: string,
): Promise<string | undefined> {
	try {
		const written = await bucket.put(
			key,
			value,
			etag === undefined ? { onlyIfNotExists: true } : { onlyIfEtagMatches: etag },
		);
		return written.etag;
	} catch (err) {
		if (err instanceof PreconditionFailedError) return undefined;
		throw err;
	}
}

export interface KnownObject<T> {
	value: T;
	etag: string;
}

export interface ObjectMutationOptions<T> extends CasRetryOptions {
	notFound?: () => Error;
	known?: KnownObject<T>;
	/** Recheck external preconditions after each read, including retries. */
	beforeApply?: (record: KnownObject<T>) => Promise<void>;
}

export interface ObjectMutationOutcome<T> extends KnownObject<T> {
	written: boolean;
}

/**
 * A known snapshot must pair the value and ETag from the same object read.
 * It skips the first read. A write conflict rereads the object before retry.
 * A no-op returns the snapshot without revalidation, even after a concurrent deletion.
 */
export async function mutateObjectWithOutcome<T>(
	bucket: Bucket,
	key: string,
	parse: (raw: unknown) => T,
	apply: (current: T) => T | null,
	options: ObjectMutationOptions<T> = {},
): Promise<ObjectMutationOutcome<T>> {
	let known = options.known;
	return withCasRetry(
		bucket,
		async (cas) => {
			let record = known;
			known = undefined;
			if (!record) {
				const obj = await bucket.get(key);
				if (!obj) throw options.notFound?.() ?? new NotFoundError(`Object ${key} not found`);
				record = { value: parse(await readStoredJson(obj, key)), etag: obj.etag };
			}
			if (options.beforeApply) await options.beforeApply(record);
			const current = record.value;
			const next = apply(current);
			if (next === null) return { ...record, written: false };
			const stored = await cas.put(key, JSON.stringify(next), { onlyIfEtagMatches: record.etag });
			return { value: next, etag: stored.etag, written: true };
		},
		options,
	);
}

/**
 * Atomic read-modify-write of one JSON object. On a losing race, `apply` re-runs
 * against the fresh value and the committed or unchanged value is returned.
 */
export async function mutateObject<T>(
	bucket: Bucket,
	key: string,
	parse: (raw: unknown) => T,
	apply: (current: T) => T | null,
	options: ObjectMutationOptions<T> = {},
): Promise<T> {
	return (await mutateObjectWithOutcome(bucket, key, parse, apply, options)).value;
}
