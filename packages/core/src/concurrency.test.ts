import { describe, expect, it, vi } from 'vitest';
import { withAbortSignal } from './async';
import {
	forEachWithConcurrency,
	InFlightWork,
	KeyedAdmission,
	mapWithConcurrency,
	prefetchOne,
	Semaphore,
	settleAllOrThrow,
} from './concurrency';

describe('Semaphore', () => {
	it.each([0, -1, 1.5, Number.NaN])('rejects an invalid permit count: %s', (permits) => {
		expect(() => new Semaphore(permits)).toThrow(/positive integer/);
	});

	it('releases a permit when work rejects and rejects over-release', async () => {
		const semaphore = new Semaphore(1);
		await expect(
			semaphore.run(async () => {
				throw new Error('failed');
			}),
		).rejects.toThrow('failed');
		expect(semaphore.available).toBe(1);
		expect(() => semaphore.release()).toThrow(/more times than acquire/);
	});

	it('rejects an already-aborted admission without consuming a permit', async () => {
		const semaphore = new Semaphore(1);
		const reason = new Error('cancelled');
		const work = vi.fn(async () => {});
		await expect(semaphore.run(work, AbortSignal.abort(reason))).rejects.toBe(reason);
		expect(work).not.toHaveBeenCalled();
		expect(semaphore.available).toBe(1);
		expect(semaphore.pending).toBe(0);
	});

	it('removes cancelled waiters and preserves FIFO admission for remaining work', async () => {
		const semaphore = new Semaphore(1);
		await semaphore.acquire();
		const controller = new AbortController();
		const reason = new Error('expired');
		const started: string[] = [];
		const first = semaphore.run(async () => {
			started.push('first');
		});
		const cancelled = semaphore.run(async () => {
			started.push('cancelled');
		}, controller.signal);
		const rejected = expect(cancelled).rejects.toBe(reason);
		const last = semaphore.run(async () => {
			started.push('last');
		});
		expect(semaphore.pending).toBe(3);
		controller.abort(reason);
		await rejected;
		expect(semaphore.pending).toBe(2);
		expect(semaphore.available).toBe(0);
		semaphore.release();
		await Promise.all([first, last]);
		expect(started).toEqual(['first', 'last']);
		expect(semaphore.available).toBe(1);
		expect(semaphore.pending).toBe(0);
	});

	it.each([false, true])('normalizes non-Error cancellation with queued=%s', async (queued) => {
		const semaphore = new Semaphore(1);
		if (queued) await semaphore.acquire();
		const controller = new AbortController();
		if (!queued) controller.abort('cancelled');
		const pending = semaphore.run(async () => {}, controller.signal);
		const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		if (queued) controller.abort('cancelled');
		await rejected;
		if (queued) semaphore.release();
		expect(semaphore.available).toBe(1);
		expect(semaphore.pending).toBe(0);
	});

	it('returns a granted permit if cancellation wins before work starts', async () => {
		const semaphore = new Semaphore(1);
		await semaphore.acquire();
		const controller = new AbortController();
		const reason = new Error('expired');
		const work = vi.fn(async () => {});
		const pending = semaphore.run(work, controller.signal);
		const rejected = expect(pending).rejects.toBe(reason);
		semaphore.release();
		controller.abort(reason);
		await rejected;
		expect(work).not.toHaveBeenCalled();
		expect(semaphore.available).toBe(1);
		expect(semaphore.pending).toBe(0);
	});

	it('keeps a running task admitted until it settles after cancellation', async () => {
		const semaphore = new Semaphore(1);
		const controller = new AbortController();
		const work = Promise.withResolvers<void>();
		const pending = semaphore.run(() => work.promise, controller.signal);
		await Promise.resolve();
		controller.abort();
		expect(semaphore.available).toBe(0);
		work.resolve();
		await pending;
		expect(semaphore.available).toBe(1);
	});
});

describe('cancellable concurrency', () => {
	it('honors cancellation before deferred dispatch, including empty queues', async () => {
		const controller = new AbortController();
		const reason = new Error('cancelled');
		const run = vi.fn(async () => 1);
		const work = mapWithConcurrency([1], 1, run, { signal: controller.signal });
		controller.abort(reason);
		await expect(work).rejects.toBe(reason);
		await expect(forEachWithConcurrency([], 1, run, { signal: controller.signal })).rejects.toBe(
			reason,
		);
		expect(run).not.toHaveBeenCalled();
	});

	it('stops admitting work on abort and drains active tasks without a listener per item', async () => {
		const controller = new AbortController();
		const registration = vi.spyOn(controller.signal, 'addEventListener');
		const release = Promise.withResolvers<void>();
		const reason = new Error('stop');
		const started: number[] = [];
		const work = forEachWithConcurrency(
			[0, 1, 2],
			2,
			async (id) => {
				started.push(id);
				if (id === 0) await release.promise;
				else controller.abort(reason);
			},
			{ signal: controller.signal, drainOnError: true },
		);
		const rejected = vi.fn();
		const settled = work.catch(rejected);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(started).toEqual([0, 1]);
		expect(rejected).not.toHaveBeenCalled();
		expect(registration).not.toHaveBeenCalled();
		release.resolve();
		await settled;
		expect(rejected).toHaveBeenCalledWith(reason);
	});

	it('snapshots the queue and discards callback results for side effects', async () => {
		const items = [1, 2];
		const run = vi.fn(async (value: number) => value);
		const work = forEachWithConcurrency(items, 1, run);
		items.pop();
		await expect(work).resolves.toBeUndefined();
		expect(run.mock.calls).toEqual([
			[1, 0],
			[2, 1],
		]);
	});
});

describe('mapWithConcurrency', () => {
	it('rejects invalid concurrency even for empty input', () => {
		expect(() => mapWithConcurrency([], 0, async () => 1)).toThrow(/positive integer/);
	});

	it('skips holes and returns undefined at those positions like Promise.all', async () => {
		const input = [1];
		input[2] = 3;
		const run = vi.fn(async (value: number) => value * 2);
		expect(await mapWithConcurrency(input, 2, run)).toStrictEqual([2, undefined, 6]);
		expect(run).toHaveBeenCalledTimes(2);
	});

	it('refills a free slot without waiting for a slow peer and preserves input order', async () => {
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const thirdStarted = Promise.withResolvers<void>();
		const started: number[] = [];
		const input = ['a', 'b', 'c'];
		const result = mapWithConcurrency(input, 2, async (value, index) => {
			started.push(index);
			if (index === 0) await first.promise;
			if (index === 1) await second.promise;
			if (index === 2) thirdStarted.resolve();
			return value;
		});
		input.pop();
		await Promise.resolve();
		expect(started).toEqual([0, 1]);
		second.resolve();
		await thirdStarted.promise;
		first.resolve();
		expect(await result).toEqual(['a', 'b', 'c']);
	});

	it('drains queued work and reports the first failure in input order when requested', async () => {
		const first = Promise.withResolvers<void>();
		const last = Promise.withResolvers<void>();
		const lastStarted = Promise.withResolvers<void>();
		const started: number[] = [];
		let settled = false;
		const work = mapWithConcurrency(
			[0, 1, 2, 3],
			2,
			async (index) => {
				started.push(index);
				if (index === 0) return first.promise;
				if (index === 1) throw new Error('fast');
				if (index === 3) {
					lastStarted.resolve();
					await last.promise;
				}
			},
			{ drainOnError: true },
		).finally(() => {
			settled = true;
		});
		const rejected = expect(work).rejects.toThrow('first');
		await lastStarted.promise;
		expect(started).toEqual([0, 1, 2, 3]);
		first.reject(new Error('first'));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settled).toBe(false);
		last.resolve();
		await rejected;
	});

	it('rejects while another worker is blocked and still drains later failures', async () => {
		const slow = Promise.withResolvers<void>();
		const drained = Promise.withResolvers<void>();
		const result = mapWithConcurrency([0, 1, 2, 3], 2, async (value) => {
			if (value === 0) return slow.promise;
			if (value === 3) return drained.resolve();
			throw new Error(String(value));
		});
		await expect(result).rejects.toThrow('1');
		await drained.promise;
		slow.resolve();
	});

	it('rejects a failed item without leaking permits to later work', async () => {
		const started: number[] = [];
		await expect(
			mapWithConcurrency([1, 2, 3], 1, async (value) => {
				started.push(value);
				if (value === 2) throw new Error('item failed');
				return value;
			}),
		).rejects.toThrow('item failed');
		await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));
	});
});

describe('prefetchOne', () => {
	it('reads one page ahead and closes the source on early return', async () => {
		const reads: number[] = [];
		let closed = false;
		async function* pages() {
			try {
				for (const page of [1, 2, 3]) {
					reads.push(page);
					yield page;
				}
			} finally {
				closed = true;
			}
		}
		for await (const page of prefetchOne(pages())) {
			expect(page).toBe(1);
			expect(reads).toEqual([1, 2]);
			break;
		}
		expect(closed).toBe(true);
		expect(reads).toEqual([1, 2]);
	});

	it('surfaces a failed read when the consumer advances', async () => {
		async function* pages() {
			yield 1;
			throw new Error('listing failed');
		}
		const stream = prefetchOne(pages());
		expect(await stream.next()).toEqual({ value: 1, done: false });
		await expect(stream.next()).rejects.toThrow('listing failed');
	});
});

describe('settleAllOrThrow', () => {
	it('resolves an empty input', async () => {
		await expect(settleAllOrThrow([])).resolves.toEqual([]);
	});

	it('returns every value in input order', async () => {
		const late = Promise.withResolvers<string>();
		const result = settleAllOrThrow([late.promise, Promise.resolve('b')]);
		late.resolve('a');
		await expect(result).resolves.toEqual(['a', 'b']);
	});

	it('waits for every item and rejects with the first rejection in input order', async () => {
		const first = new Error('first');
		const slow = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<void>();
		let settled = false;
		const result = settleAllOrThrow([
			slow.promise,
			Promise.reject(new Error('second')),
			pending.promise,
		])
			.catch((error: unknown) => error)
			.finally(() => {
				settled = true;
			});
		await Promise.resolve();
		slow.reject(first);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settled).toBe(false);
		pending.resolve();
		await expect(result).resolves.toBe(first);
	});

	it('propagates the abort reason of aborted work', async () => {
		const controller = new AbortController();
		const reason = new Error('cancelled');
		const result = settleAllOrThrow([
			Promise.resolve('done'),
			withAbortSignal(new Promise<string>(() => {}), controller.signal),
		]);
		controller.abort(reason);
		await expect(result).rejects.toBe(reason);
	});
});

describe('KeyedAdmission', () => {
	it('supports manually held, idempotently released permits', () => {
		const admission = new KeyedAdmission(1, 1, {
			global: () => new Error('global limit'),
			perKey: () => new Error('key limit'),
		});
		const release = admission.acquire('a');
		expect(admission.activeCount).toBe(1);
		expect(admission.activeFor('a')).toBe(1);
		expect(() => admission.acquire('b')).toThrow('global limit');
		release();
		release();
		expect(admission.activeCount).toBe(0);
	});

	it('reconfigures limits without forgetting active work', () => {
		const admission = new KeyedAdmission(1, 1, {
			global: () => new Error('global limit'),
			perKey: () => new Error('key limit'),
		});
		const first = admission.acquire('a');

		admission.reconfigure(2, 2);
		const second = admission.acquire('a');
		expect(admission.activeCount).toBe(2);
		expect(admission.activeFor('a')).toBe(2);
		expect(() => admission.acquire('a')).toThrow('key limit');
		expect(() => admission.acquire('b')).toThrow('global limit');

		first();
		second();
		expect(admission.activeCount).toBe(0);
	});

	it('enforces global and keyed limits and releases completed work', async () => {
		const admission = new KeyedAdmission(2, 1, {
			global: () => new Error('global limit'),
			perKey: () => new Error('key limit'),
		});
		let finishFirst: (() => void) | undefined;
		let finishSecond: (() => void) | undefined;
		const first = admission.run(
			'a',
			() =>
				new Promise<void>((resolve) => {
					finishFirst = resolve;
				}),
		);

		await expect(admission.run('a', async () => {})).rejects.toThrow('key limit');
		const second = admission.run(
			'b',
			() =>
				new Promise<void>((resolve) => {
					finishSecond = resolve;
				}),
		);
		await expect(admission.run('c', async () => {})).rejects.toThrow('global limit');

		finishSecond?.();
		await second;
		await expect(admission.run('c', async () => 'ok')).resolves.toBe('ok');
		finishFirst?.();
		await first;
	});

	it('releases keyed admission after rejected work', async () => {
		const admission = new KeyedAdmission(1, 1, {
			global: () => new Error('global limit'),
			perKey: () => new Error('key limit'),
		});
		await expect(
			admission.run('a', async () => {
				throw new Error('work failed');
			}),
		).rejects.toThrow('work failed');
		expect(admission.activeCount).toBe(0);
		expect(admission.activeFor('a')).toBe(0);
		await expect(admission.run('a', async () => 'recovered')).resolves.toBe('recovered');
	});
});

describe('InFlightWork', () => {
	it('waits for tracked work before draining', async () => {
		const inFlight = new InFlightWork();
		let finish: (() => void) | undefined;
		const tracked = inFlight.track(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		let drained = false;
		const drain = inFlight.drain().then(() => {
			drained = true;
		});
		await Promise.resolve();
		expect(drained).toBe(false);
		finish?.();
		await Promise.all([tracked, drain]);
		expect(drained).toBe(true);
	});

	it('waits for work tracked while an earlier drain snapshot is settling', async () => {
		const inFlight = new InFlightWork();
		let finishFirst: (() => void) | undefined;
		let finishSecond: (() => void) | undefined;
		const first = inFlight.track(
			new Promise<void>((resolve) => {
				finishFirst = resolve;
			}),
		);
		let drained = false;
		const drain = inFlight.drain().then(() => {
			drained = true;
		});
		const second = inFlight.track(
			new Promise<void>((resolve) => {
				finishSecond = resolve;
			}),
		);

		finishFirst?.();
		await first;
		await Promise.resolve();
		expect(drained).toBe(false);

		finishSecond?.();
		await Promise.all([second, drain]);
		expect(drained).toBe(true);
	});

	it('removes rejected work and lets drain settle', async () => {
		const inFlight = new InFlightWork();
		const tracked = inFlight.track(Promise.reject(new Error('delivery failed')));
		await expect(tracked).rejects.toThrow('delivery failed');
		await expect(inFlight.drain()).resolves.toBeUndefined();
	});
});
