import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	disposable,
	onAbort,
	observeRejection,
	deadlineSignal,
	MAX_TIMER_DELAY_MS,
	withAbortSignal,
	withDeadline,
} from '../async';

describe('scoped cleanup', () => {
	it('releases once even when cleanup throws', () => {
		const cleanup = vi.fn(() => {
			throw new Error('failed');
		});
		const resource = disposable(cleanup);
		expect(() => resource[Symbol.dispose]()).toThrow('failed');
		resource[Symbol.dispose]();
		expect(cleanup).toHaveBeenCalledOnce();
	});

	it('handles prior cancellation synchronously and ignores absent signals', () => {
		const listener = vi.fn();
		onAbort(undefined, listener);
		onAbort(AbortSignal.abort(), listener);
		expect(listener).toHaveBeenCalledOnce();
	});

	it('removes only its own subscription on scope exit', () => {
		const controller = new AbortController();
		const listener = vi.fn();
		using _first = onAbort(controller.signal, listener);
		{
			using _second = onAbort(controller.signal, listener);
		}
		controller.abort();
		expect(listener).toHaveBeenCalledOnce();
	});

	it('preserves an early rejection for a later await', async () => {
		const error = new Error('prefetch failed');
		const work = Promise.reject(error);
		observeRejection(work);
		await new Promise((resolve) => setTimeout(resolve, 0));
		await expect(work).rejects.toBe(error);
	});
});

describe('withDeadline', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		{ unref: true, expected: false },
		{ unref: undefined, expected: true },
	])(
		'keeps the deadline timer ref-ed unless unref is set ($unref)',
		async ({ unref, expected }) => {
			const timers: ReturnType<typeof setTimeout>[] = [];
			const original = globalThis.setTimeout;
			vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
				...args: Parameters<typeof setTimeout>
			) => {
				const timer = original(...args);
				timers.push(timer);
				return timer;
			}) as typeof setTimeout);
			let hasRef: boolean | undefined;
			await withDeadline(
				async () => {
					hasRef = timers[0]?.hasRef();
				},
				{ timeoutMs: 60_000, timeoutError: () => new Error('late'), unref },
			);
			expect(hasRef).toBe(expected);
		},
	);

	it('returns work that finishes before the deadline', async () => {
		await expect(
			withDeadline(Promise.resolve('done'), {
				timeoutMs: 100,
				timeoutError: () => new Error('late'),
			}),
		).resolves.toBe('done');
	});

	it('uses the caller-provided timeout error', async () => {
		await expect(
			withDeadline(new Promise(() => {}), {
				timeoutMs: 5,
				timeoutError: () => new RangeError('late'),
			}),
		).rejects.toThrow(new RangeError('late'));
	});

	it('passes a signal that aborts at the deadline', async () => {
		let observed: AbortSignal | undefined;
		const result = withDeadline(
			async (signal) => {
				observed = signal;
				await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
				return 'late';
			},
			{ timeoutMs: 5, timeoutError: () => new Error('timed out') },
		);
		await expect(result).rejects.toThrow('timed out');
		expect(observed?.aborted).toBe(true);
	});

	it('skips deferred work cancelled before dispatch and keeps the caller error', async () => {
		const controller = new AbortController();
		const run = vi.fn(async () => 1);
		const result = withDeadline(run, {
			timeoutMs: 60_000,
			timeoutError: () => new Error('timed out'),
			signal: controller.signal,
			abortError: () => new Error('cancelled'),
		});
		controller.abort();
		await expect(result).rejects.toThrow('cancelled');
		expect(run).not.toHaveBeenCalled();
	});

	it('distinguishes caller cancellation from its deadline', async () => {
		const controller = new AbortController();
		const result = withDeadline(new Promise(() => {}), {
			timeoutMs: 60_000,
			timeoutError: () => new Error('timed out'),
			signal: controller.signal,
			abortError: () => new Error('cancelled'),
		});
		controller.abort();
		await expect(result).rejects.toThrow('cancelled');
	});

	it('races a promise against an AbortSignal', async () => {
		const controller = new AbortController();
		const result = withAbortSignal(new Promise(() => {}), controller.signal);
		controller.abort();
		await expect(result).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('rejects delays that overflow the platform timer', async () => {
		expect(() => deadlineSignal(MAX_TIMER_DELAY_MS + 1)).toThrow(RangeError);
		await expect(
			withDeadline(Promise.reject(new Error('already running')), {
				timeoutMs: MAX_TIMER_DELAY_MS + 1,
				timeoutError: () => new Error('late'),
			}),
		).rejects.toThrow(RangeError);
	});
});
