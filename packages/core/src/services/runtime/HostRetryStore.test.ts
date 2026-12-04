import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { HostRetryStore, HOST_RETRY_REFRESH_MS, HOST_RETRY_WINDOW_MS } from './HostRetryStore';
import type { HostRetryClaim } from './HostRetryStore';
import { Millis } from '../../duration';
import { paths } from '../../paths';

const reply = { status: 201, body: { id: 'one-notebook' } };
async function claim(store: HostRetryStore, key = 'key', fingerprint = 'create') {
	const result = await store.acquire('user', key, fingerprint, false);
	expect(result.kind).toBe('claimed');
	return (result as { kind: 'claimed'; claim: HostRetryClaim }).claim;
}
afterEach(() => vi.useRealTimers());

describe('shared host retry receipts', () => {
	it('admits one of 32 concurrent independent instances and replays its receipt after restart', async () => {
		const bucket = new MemoryBucket();
		const read = bucket.get.bind(bucket);
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		let readers = 0;
		vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			const object = await read(key);
			if (readers < 32) {
				if (++readers === 32) release();
				await barrier;
			}
			return object;
		});
		const stores = Array.from({ length: 32 }, () => new HostRetryStore(bucket));
		const results = await Promise.all(
			stores.map((store) => store.acquire('user', 'key', 'create', false)),
		);
		expect(results.filter((result) => result.kind === 'claimed')).toHaveLength(1);
		expect(results.filter((result) => result.kind === 'pending')).toHaveLength(31);
		const winner = results.findIndex((result) => result.kind === 'claimed');
		const acquired = results[winner];
		if (acquired.kind !== 'claimed') throw new Error('Missing claim');
		await stores[winner].dispatch(acquired.claim);
		await stores[winner].finish(acquired.claim, reply);
		expect(await new HostRetryStore(bucket).acquire('user', 'key', 'create', false)).toEqual({
			kind: 'reply',
			reply,
		});
		await expect(stores[0].acquire('user', 'key', 'rename', false)).rejects.toThrow(
			'different request',
		);
		expect((await stores[0].acquire('other', 'key', 'create', false)).kind).toBe('claimed');
	});

	it('keeps an unresolved dispatched claim past the retry window', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const acquired = await claim(store);
		await store.dispatch(acquired);
		await store.finish(acquired);
		vi.advanceTimersByTime(Millis.days(2));
		expect(await store.compactExpired()).toBe(0);
		expect(await new HostRetryStore(bucket).acquire('user', 'key', 'create', false)).toEqual({
			kind: 'pending',
		});
	});

	it('retains claims after a receipt write failure, even when the side effect succeeded', async () => {
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const acquired = await claim(store);
		await store.dispatch(acquired);
		const write = bucket.put.bind(bucket);
		const put = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === acquired.key) throw new Error('Storage unavailable');
			return write(key, value, options);
		});
		await expect(store.finish(acquired, reply)).rejects.toThrow('Storage unavailable');
		put.mockRestore();
		expect(await new HostRetryStore(bucket).acquire('user', 'key', 'create', false)).toEqual({
			kind: 'pending',
		});
		await store.finish(acquired, reply);
		expect(await store.acquire('user', 'key', 'create', false)).toEqual({ kind: 'reply', reply });
	});

	it('releases pre-dispatch failures and definitive rejected requests', async () => {
		const store = new HostRetryStore(new MemoryBucket());
		await store.finish(await claim(store));
		const corrected = await claim(store, 'key', 'corrected');
		await store.dispatch(corrected);
		await store.finish(corrected, { status: 412, body: {} });
		expect((await store.acquire('user', 'key', 'new-request', false)).kind).toBe('claimed');
	});

	it('stops refreshing run receipts before the runtime receipt can expire', async () => {
		vi.useFakeTimers();
		const store = new HostRetryStore(new MemoryBucket());
		const run = { status: 202, body: { id: 'run' } };
		const acquired = await claim(store, 'key', 'run');
		await store.dispatch(acquired, 'session');
		await store.finish(acquired, run);
		const refreshed = await store.acquire('user', 'key', 'run', true);
		expect(refreshed.kind).toBe('claimed');
		await store.finish((refreshed as { kind: 'claimed'; claim: HostRetryClaim }).claim, run);
		vi.advanceTimersByTime(HOST_RETRY_REFRESH_MS);
		expect(await store.acquire('user', 'key', 'run', true)).toEqual({ kind: 'reply', reply: run });
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS - HOST_RETRY_REFRESH_MS + 1);
		expect((await store.acquire('user', 'key', 'run', true)).kind).toBe('claimed');
	});

	it('persists runtime bindings across instances and expires them only after settlement', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const acquired = await claim(store);
		await store.dispatch(acquired, 'original-session');
		await store.finish(acquired);
		const recovered = await claim(new HostRetryStore(bucket));
		expect(recovered.sessionId).toBe('original-session');
		await expect(store.dispatch(recovered, 'replacement')).rejects.toThrow('another runtime');
		await store.finish(recovered, { status: 503, body: {} });
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS + 1);
		const next = await claim(store, 'key', 'new-run');
		expect(next.sessionId).toBeUndefined();
		await expect(store.finish(recovered, reply)).rejects.toThrow('no longer owned');
		expect(await store.acquire('user', 'key', 'new-run', false)).toEqual({ kind: 'pending' });
	});

	it('fails closed on malformed stored receipts and hashes client-controlled keys', async () => {
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const acquired = await claim(store, '../unsafe/\n?token');
		expect(acquired.key).toMatch(/^_system\/host-retries\/[a-f0-9]{64}\.json$/);
		const held = { schema_version: 1, fingerprint: 'create', claimed_at: 0, dispatched: true };
		for (const record of [
			{ schema_version: 1 },
			{ ...held, claimed_at: undefined, owner: crypto.randomUUID() },
			held,
			{ ...held, owner: '' },
			{ ...held, owner: crypto.randomUUID(), expires: -1 },
		]) {
			await bucket.put(acquired.key, JSON.stringify(record));
			await expect(store.acquire('user', '../unsafe/\n?token', 'create', false)).rejects.toThrow();
		}
		await bucket.put(acquired.key, JSON.stringify({ ...held, owner: crypto.randomUUID() }));
		expect(await store.acquire('user', '../unsafe/\n?token', 'create', false)).toEqual({
			kind: 'pending',
		});
	});

	it('compacts expired replies without deleting heads or accepting a stale writer', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const acquired = await claim(store);
		await store.finish(acquired, reply);
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS + 1);
		expect(await store.compactExpired()).toBe(1);
		const head = (await bucket.get(acquired.key))!;
		const compacted = await head.json();
		expect(compacted).not.toHaveProperty('reply');
		expect(compacted).toMatchObject({ expires: 0 });
		vi.advanceTimersByTime(Millis.days(2));
		expect(await store.compactExpired()).toBe(0);
		expect((await bucket.head(acquired.key))?.etag).toBe(head.etag);
		await expect(store.finish(acquired, reply)).rejects.toThrow('no longer owned');
		const next = await claim(store, 'key', 'another-create');
		await store.dispatch(next);
		expect(await store.compactExpired()).toBe(0);
		expect((await bucket.list({ prefix: paths.hostRetriesPrefix })).objects).toHaveLength(1);
	});

	it('compacts an expired runtime refresh abandoned before dispatch', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const first = await claim(store);
		await store.dispatch(first, 'original');
		await store.finish(first, reply);
		const refresh = await store.acquire('user', 'key', 'create', true);
		if (refresh.kind !== 'claimed') throw new Error('Expected refresh claim');
		vi.advanceTimersByTime(Millis.days(1));
		expect(await store.compactExpired()).toBe(1);
		expect(await (await bucket.get(first.key))!.json()).toMatchObject({ expires: 0 });
		await expect(store.finish(refresh.claim, reply)).rejects.toThrow('no longer owned');
	});

	it('replays the new notebook ID when cleanup read the expired receipt before key reuse', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		await store.compactExpired();
		const original = await claim(store);
		await store.finish(original, reply);
		vi.advanceTimersByTime(Millis.hours(25));

		const creator = new HostRetryStore(bucket);
		const freshReply = { status: 201, body: { id: 'new-notebook' } };
		const get = bucket.get.bind(bucket);
		const read = vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			const snapshot = await get(key);
			if (key === original.key) {
				read.mockRestore();
				const reused = await claim(creator);
				await creator.dispatch(reused);
				await creator.finish(reused, freshReply);
			}
			return snapshot;
		});

		await store.compactExpired();
		expect(await creator.acquire('user', 'key', 'create', false)).toEqual({
			kind: 'reply',
			reply: freshReply,
		});
	});

	it('does not let expiry cleanup overwrite a concurrently renewed claim', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		await store.compactExpired();
		const acquired = await claim(store);
		await store.finish(acquired, reply);
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS + 1);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementationOnce(async (key, value, options) => {
			await claim(new HostRetryStore(bucket), 'key', 'renewed');
			return put(key, value, options);
		});
		expect(await store.compactExpired()).toBe(0);
		expect(await store.acquire('user', 'key', 'renewed', false)).toEqual({ kind: 'pending' });
	});

	it('indexes legacy receipts once and spends subsequent sweeps only on due work', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		const legacy = paths.hostRetry('f'.repeat(64));
		const record = {
			schema_version: 1,
			fingerprint: 'create',
			claimed_at: Date.now(),
			dispatched: false,
		};
		await Promise.all(
			Array.from({ length: 101 }, (_, i) =>
				bucket.put(
					paths.hostRetry(i.toString(16).padStart(64, '0')),
					JSON.stringify({ ...record, expires: 0 }),
				),
			),
		);
		await bucket.put(
			legacy,
			JSON.stringify({ ...record, reply, expires: Date.now() + HOST_RETRY_WINDOW_MS }),
		);
		await bucket.put(paths.hostRetryCleanup, JSON.stringify({ after: legacy }));
		await store.compactExpired();
		await new HostRetryStore(bucket).compactExpired();
		const list = vi.spyOn(bucket, 'list');
		const get = vi.spyOn(bucket, 'get');
		expect(await store.compactExpired()).toBe(0);
		expect(list.mock.calls.map(([options]) => options?.prefix)).toEqual([
			paths.hostRetryExpiryPrefix,
		]);
		expect(get.mock.calls.map(([key]) => key)).toEqual([paths.hostRetryCleanup]);
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS);
		expect(await store.compactExpired()).toBe(1);
		expect(await (await bucket.get(legacy))!.json()).not.toHaveProperty('reply');
	});

	it('requeues a finish that was still publishing when its marker expired', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		await store.compactExpired();
		const acquired = await claim(store);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementationOnce(async (key, body, options) => {
			const marker = await put(key, body, options);
			vi.setSystemTime(Date.now() + HOST_RETRY_WINDOW_MS);
			expect(await new HostRetryStore(bucket).compactExpired()).toBe(0);
			return marker;
		});
		await store.finish(acquired, reply);
		expect(await store.acquire('user', 'key', 'create', false)).toEqual({ kind: 'reply', reply });
		vi.setSystemTime(Date.now() + HOST_RETRY_WINDOW_MS);
		expect(await store.compactExpired()).toBe(1);
	});

	it('continues bounded cleanup across service restarts and preserves corrupt records', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const store = new HostRetryStore(bucket);
		await Promise.all(
			Array.from({ length: 101 }, async (_, index) => {
				await store.finish(await claim(store, String(index)), reply);
			}),
		);
		const corruptKey = paths.hostRetry('0'.repeat(64));
		await bucket.put(corruptKey, 'invalid json');
		vi.advanceTimersByTime(HOST_RETRY_WINDOW_MS + 1);
		expect(await store.compactExpired()).toBe(100);
		expect(await new HostRetryStore(bucket).compactExpired()).toBe(1);
		expect(await new HostRetryStore(bucket).compactExpired()).toBe(0);
		expect(await (await bucket.get(corruptKey))!.text()).toBe('invalid json');
	});
});
