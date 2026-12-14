import { errorFromAbortReason } from './abort';
import { assertPositiveInteger } from './validation';

interface WorkerOptions<T, R> {
	items: readonly T[];
	concurrency: number;
	run: (item: T, index: number) => Promise<R>;
	signal?: AbortSignal;
	onError: 'reject' | 'drain' | 'stop';
	collect?: boolean;
}

/**
 * 'reject' reports the first error immediately while the queue keeps running.
 * 'drain' finishes the queue and reports the first error in input order.
 * 'stop' closes the queue on the first failure and waits for active work.
 */
export function runWorkers<T, R>(options: WorkerOptions<T, R> & { collect: true }): Promise<R[]>;
export function runWorkers<T, R>(options: WorkerOptions<T, R> & { collect?: false }): Promise<void>;
export function runWorkers<T, R>({
	items,
	concurrency,
	run,
	signal,
	onError,
	collect,
}: WorkerOptions<T, R>): Promise<R[] | void> {
	assertPositiveInteger('concurrency', concurrency);
	if (signal?.aborted) return Promise.reject(errorFromAbortReason(signal.reason));
	if (items.length === 0) return Promise.resolve(collect ? [] : undefined);

	// Deferred workers snapshot the queue before callers can change it.
	const deferred = onError !== 'stop';
	// oxlint-disable-next-line unicorn/prefer-spread -- spreading fills holes with undefined
	const input = deferred ? items.slice() : items;
	let results: R[] | undefined = collect ? Array.from({ length: input.length }) : undefined;

	let next = 0;
	let failure: { index: number; error: unknown } | undefined;
	return new Promise<R[] | void>((resolve, reject) => {
		const worker = async () => {
			while (next < input.length) {
				if (signal?.aborted || (failure && onError === 'stop')) return;
				const index = next++;
				if (deferred && !(index in input)) continue;
				try {
					const value = await run(input[index], index);
					if (results) results[index] = value;
				} catch (error) {
					results = undefined;
					if (!failure || (onError === 'drain' && index < failure.index)) {
						failure = { index, error };
						// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the callback rejection like Promise.all
						if (onError === 'reject') reject(error);
					}
				}
			}
		};
		const workers = Array.from({ length: Math.min(concurrency, items.length) }, () =>
			deferred ? Promise.resolve().then(worker) : worker(),
		);
		void Promise.all(workers).then(() => {
			if (failure && onError === 'reject') return;
			// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the first rejection in input order
			if (failure) reject(failure.error);
			else if (signal?.aborted) reject(errorFromAbortReason(signal.reason));
			else resolve(results);
		}, reject);
	});
}
