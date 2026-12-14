import { errorFromAbortReason } from './internal/abort';
import { runWorkers } from './internal/workers';

export { PromiseMemo } from './cache';

/** Observe speculative work immediately while preserving its rejection for the eventual await. */
export function observeRejection(work: Promise<unknown> | undefined): void {
	void work?.catch(() => {});
}

export function disposable(cleanup: () => void): Disposable {
	let pending: (() => void) | undefined = cleanup;
	return {
		[Symbol.dispose]() {
			const release = pending;
			pending = undefined;
			release?.();
		},
	};
}

/** Already-aborted signals invoke the callback synchronously. Dispose to unsubscribe. */
export function onAbort(
	signal: AbortSignal | undefined,
	listener: () => void,
): Disposable | undefined {
	if (!signal) return;
	if (signal.aborted) {
		listener();
		return;
	}
	// Each subscription owns its registration even when callbacks are shared.
	const fire = () => listener();
	signal.addEventListener('abort', fire, { once: true });
	return disposable(() => signal.removeEventListener('abort', fire));
}

export interface DeadlineOptions {
	timeoutMs: number;
	timeoutError: () => Error;
	signal?: AbortSignal;
	abortError?: () => Error;
	/** Let the process exit while the deadline timer is pending (Node only). */
	unref?: boolean;
}

export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function assertTimerDelay(timeoutMs: number): void {
	const error = timerDelayError(timeoutMs);
	if (error) throw error;
}

function timerDelayError(timeoutMs: number): RangeError | undefined {
	return !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMER_DELAY_MS
		? new RangeError(`Timer delay must be an integer between 0 and ${MAX_TIMER_DELAY_MS} ms`)
		: undefined;
}

export function deadlineSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
	assertTimerDelay(timeoutMs);
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export function withAbortSignal<T>(
	work: PromiseLike<T>,
	signal?: AbortSignal,
	abortError: () => Error = () => errorFromAbortReason(signal?.reason),
): Promise<T> {
	if (!signal) return Promise.resolve(work);
	if (signal.aborted) {
		observeRejection(Promise.resolve(work));
		return Promise.reject(callErrorFactory(abortError));
	}
	// Keep this hot path allocation-light. Each race owns a unique listener.
	let listener: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		listener = () => reject(callErrorFactory(abortError));
		signal.addEventListener('abort', listener, { once: true });
	});
	return Promise.race([work, aborted]).finally(() => {
		if (listener) signal.removeEventListener('abort', listener);
	});
}

export function withDeadline<T>(
	work: PromiseLike<T> | ((signal: AbortSignal) => PromiseLike<T>),
	options: DeadlineOptions,
): Promise<T> {
	const invalidTimeout = timerDelayError(options.timeoutMs);
	if (invalidTimeout || options.signal?.aborted) {
		if (typeof work !== 'function') observeRejection(Promise.resolve(work));
		if (invalidTimeout) return Promise.reject(invalidTimeout);
		return Promise.reject(
			options.abortError
				? callErrorFactory(options.abortError)
				: errorFromAbortReason(options.signal?.reason),
		);
	}
	const timeout = new AbortController();
	const timer = setTimeout(
		() => timeout.abort(new DOMException('The operation timed out.', 'TimeoutError')),
		options.timeoutMs,
	);
	if (options.unref) (timer as { unref?: () => void }).unref?.();
	const signal = options.signal
		? AbortSignal.any([options.signal, timeout.signal])
		: timeout.signal;
	const pending =
		typeof work === 'function'
			? Promise.resolve().then(() => {
					signal.throwIfAborted();
					return work(signal);
				})
			: Promise.resolve(work);
	return withAbortSignal(pending, signal, () => {
		if (timeout.signal.aborted) return callErrorFactory(options.timeoutError);
		return options.abortError
			? callErrorFactory(options.abortError)
			: errorFromAbortReason(options.signal?.reason);
	}).finally(() => clearTimeout(timer));
}

function callErrorFactory(factory: () => Error): Error {
	try {
		return factory();
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
}

/**
 * Run `run` over `items` with at most `concurrency` in flight. After the first
 * failure no new item starts, and the call rejects with that failure only once
 * every started item has settled, so a caller can retry or clean up without
 * racing its own in-flight work.
 */
export async function forEachConcurrentUntilFailure<T>(options: {
	items: readonly T[];
	concurrency: number;
	run: (item: T, index: number) => Promise<void>;
	signal?: AbortSignal;
}): Promise<void> {
	await runWorkers({ ...options, onError: 'stop' });
}

/**
 * Cache promises, including rejections, for the lifetime of the caller-owned map. Use
 * `PromiseMemo` instead when a failed read must be retried within the same scope.
 */
export function cachedRead<K, V>(
	cache: Map<K, Promise<V>> | undefined,
	key: K,
	read: () => Promise<V>,
): Promise<V> {
	if (!cache) return read();
	let value = cache.get(key);
	if (!value) {
		value = read();
		cache.set(key, value);
	}
	return value;
}
