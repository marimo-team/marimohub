import { errorFromAbortReason } from './internal/abort';
import { assertPositiveInteger } from './internal/validation';

/**
 * Counting semaphore that gates async work to at most `permits` in-flight
 * tasks. Waiters are released in FIFO order.
 */
export class Semaphore {
	private readonly maxPermits: number;
	private permits: number;
	private readonly waiters: (() => void)[] = [];

	constructor(permits: number) {
		if (!Number.isInteger(permits) || permits < 1) {
			throw new Error(`Semaphore permits must be a positive integer, got ${permits}`);
		}
		this.maxPermits = permits;
		this.permits = permits;
	}

	/** Permits currently available. */
	get available(): number {
		return this.permits;
	}

	/** Number of waiters queued for a permit. */
	get pending(): number {
		return this.waiters.length;
	}

	acquire(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.reject(errorFromAbortReason(signal.reason));
		if (this.permits > 0) {
			this.permits--;
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const grant = () => {
				signal?.removeEventListener('abort', onAbort);
				resolve();
			};
			const onAbort = () => {
				this.waiters.splice(this.waiters.indexOf(grant), 1);
				reject(errorFromAbortReason(signal?.reason));
			};
			this.waiters.push(grant);
			signal?.addEventListener('abort', onAbort, { once: true });
		});
	}

	release(): void {
		const next = this.waiters.shift();
		if (next) {
			next();
			return;
		}
		if (this.permits >= this.maxPermits) {
			throw new Error(
				'Semaphore.release() called more times than acquire() — refusing to exceed initial permit count',
			);
		}
		this.permits++;
	}

	/** The signal cancels admission; started work retains its permit until it settles. */
	async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		await this.acquire(signal);
		try {
			if (signal?.aborted) throw errorFromAbortReason(signal.reason);
			return await fn();
		} finally {
			this.release();
		}
	}
}

/**
 * Map over `items` with bounded parallelism. Preserves input order in the
 * result. Rejects as soon as the first task rejects (like `Promise.all`);
 * remaining items still run in the background, but their results are dropped.
 * With drainOnError, finish every item before rejecting with the first error in input order.
 */
// oxlint-disable-next-line marimo/prefer-object-params -- map-style helper, mirrors Array.prototype.map
export function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
	options?: { drainOnError?: boolean },
): Promise<R[]> {
	assertPositiveInteger('concurrency', concurrency);
	if (items.length === 0) return Promise.resolve([]);

	// Preserve sparse inputs and snapshot queued values before callbacks can mutate them.
	// oxlint-disable-next-line unicorn/prefer-spread -- spreading fills holes with undefined
	const input = items.slice();
	let results: R[] | undefined = Array.from({ length: input.length });
	return new Promise<R[]>((resolve, reject) => {
		let next = 0;
		let failure: { index: number; error: unknown } | undefined;
		const worker = async () => {
			while (next < input.length) {
				const index = next++;
				if (!(index in input)) continue;
				try {
					const value = await fn(input[index], index);
					if (results) results[index] = value;
				} catch (error) {
					results = undefined;
					if (options?.drainOnError) {
						if (!failure || index < failure.index) failure = { index, error };
						continue;
					}
					// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the original rejection like Promise.all
					reject(error);
				}
			}
		};
		const workers = Array.from({ length: Math.min(concurrency, input.length) }, () =>
			Promise.resolve().then(worker),
		);
		void Promise.all(workers).then(() => {
			if (results) resolve(results);
			// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the original rejection
			else if (failure) reject(failure.error);
		}, reject);
	});
}

/** Overlap one read with processing the current item. Only for read-only, independent pages. */
export async function* prefetchOne<T>(source: AsyncIterable<T>): AsyncGenerator<T> {
	const iterator = source[Symbol.asyncIterator]();
	try {
		let current = await iterator.next();
		while (!current.done) {
			const pending = iterator.next();
			// The consumer may exit or throw before it asks for the prefetched page.
			void pending.catch(() => {});
			yield current.value;
			current = await pending;
		}
	} finally {
		await iterator.return?.();
	}
}

/**
 * Like `Promise.all`, but rejects only after every item settles, with the first rejection in
 * input order. Callers use it before cleanup that must not race their own in-flight work.
 */
export async function settleAllOrThrow<T>(work: readonly PromiseLike<T>[]): Promise<T[]> {
	const results = await Promise.allSettled(work);
	return results.map((result) => {
		if (result.status === 'rejected') throw result.reason;
		return result.value;
	});
}

export class KeyedAdmission<K> {
	private active = 0;
	private readonly activeByKey = new Map<K, number>();

	constructor(
		private maxConcurrent: number,
		private maxConcurrentPerKey: number,
		private readonly errors: { global: () => Error; perKey: () => Error },
	) {
		assertPositiveInteger('maxConcurrent', maxConcurrent);
		assertPositiveInteger('maxConcurrentPerKey', maxConcurrentPerKey);
	}

	reconfigure(maxConcurrent: number, maxConcurrentPerKey: number): void {
		assertPositiveInteger('maxConcurrent', maxConcurrent);
		assertPositiveInteger('maxConcurrentPerKey', maxConcurrentPerKey);
		this.maxConcurrent = maxConcurrent;
		this.maxConcurrentPerKey = maxConcurrentPerKey;
	}

	async run<T>(key: K, work: () => Promise<T>): Promise<T> {
		const release = this.acquire(key);
		try {
			return await work();
		} finally {
			release();
		}
	}

	get activeCount(): number {
		return this.active;
	}

	activeFor(key: K): number {
		return this.activeByKey.get(key) ?? 0;
	}

	acquire(key: K): () => void {
		const keyActive = this.activeByKey.get(key) ?? 0;
		if (keyActive >= this.maxConcurrentPerKey) throw this.errors.perKey();
		if (this.active >= this.maxConcurrent) throw this.errors.global();
		this.active++;
		this.activeByKey.set(key, keyActive + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active--;
			const remaining = (this.activeByKey.get(key) ?? 1) - 1;
			if (remaining === 0) this.activeByKey.delete(key);
			else this.activeByKey.set(key, remaining);
		};
	}
}

export class InFlightWork {
	private readonly work = new Set<Promise<unknown>>();

	async track<T>(promise: Promise<T>): Promise<T> {
		this.work.add(promise);
		try {
			return await promise;
		} finally {
			this.work.delete(promise);
		}
	}

	async drain(): Promise<void> {
		while (this.work.size > 0) {
			await Promise.allSettled(this.work);
		}
	}
}

export class KeyedSerialQueue<K> {
	private readonly tails = new Map<K, Promise<void>>();

	run<T>(key: K, work: () => Promise<T>): Promise<T> {
		const previous = this.tails.get(key) ?? Promise.resolve();
		const result = previous.then(work);
		const settled = result.then(
			() => {},
			() => {},
		);
		this.tails.set(key, settled);
		void settled.then(() => {
			// An older completion must not remove the tail of work queued behind it.
			if (this.tails.get(key) === settled) this.tails.delete(key);
		});
		return result;
	}
}
