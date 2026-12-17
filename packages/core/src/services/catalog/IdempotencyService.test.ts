import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { Millis } from '../../duration';
import { paths } from '../../paths';
import { validateMetadataRecord } from '../../storage/metadataValidation';
import { IdempotencyService } from './IdempotencyService';

describe('IdempotencyService', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('returns null before a key is recorded, the data after', async () => {
		const svc = new IdempotencyService(new MemoryBucket());
		expect(await svc.lookup('u1:POST /projects', 'k1')).toBeNull();

		await svc.record('u1:POST /projects', 'k1', { id: 'proj-1' });
		expect(await svc.lookup('u1:POST /projects', 'k1')).toEqual({ data: { id: 'proj-1' } });
	});

	it('atomically reserves only the first use of a scope and key', async () => {
		const svc = new IdempotencyService(new MemoryBucket());

		const claims = await Promise.all(
			Array.from({ length: 5 }, () => svc.reserve('u1:external-delivery', 'k1')),
		);

		expect(claims.filter(Boolean)).toHaveLength(1);
		expect(await svc.reserve('u1:external-delivery', 'k1')).toBe(false);
		expect(await svc.reserve('u1:external-delivery', 'k2')).toBe(true);
		expect(await svc.reserve('u2:external-delivery', 'k1')).toBe(true);
	});

	it('fails before reserving when storage cannot create the claim', async () => {
		const bucket = new MemoryBucket();
		const boom = new Error('put boom');
		vi.spyOn(bucket, 'put').mockRejectedValueOnce(boom);
		const svc = new IdempotencyService(bucket);

		await expect(svc.reserve('u1:external-delivery', 'k1')).rejects.toBe(boom);
		expect(await svc.lookup('u1:external-delivery', 'k1')).toBeNull();
	});

	it('does not reclaim a corrupt reservation', async () => {
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);
		expect(await svc.reserve('u1:external-delivery', 'k1')).toBe(true);
		const { objects } = await bucket.list({ prefix: paths.idempotencyPrefix });
		await bucket.put(objects[0].key, '{not-json');

		expect(await svc.reserve('u1:external-delivery', 'k1')).toBe(false);
	});

	it('scopes by (scope, key): a different key or scope misses', async () => {
		const svc = new IdempotencyService(new MemoryBucket());
		await svc.record('u1:POST /projects', 'k1', { id: 'proj-1' });

		expect(await svc.lookup('u1:POST /projects', 'k2')).toBeNull();
		expect(await svc.lookup('u2:POST /projects', 'k1')).toBeNull();
		expect(await svc.lookup('u1:POST /projects/{pid}/notebooks', 'k1')).toBeNull();
	});

	it('record is create-if-absent: a second record keeps the first value', async () => {
		const svc = new IdempotencyService(new MemoryBucket());
		await svc.record('u1:POST /projects', 'k1', { id: 'first' });
		await svc.record('u1:POST /projects', 'k1', { id: 'second' });

		expect(await svc.lookup('u1:POST /projects', 'k1')).toEqual({ data: { id: 'first' } });
	});

	it('replaces a corrupt record after treating lookup as a miss', async () => {
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);
		await svc.record('u1:POST /projects', 'k1', { id: 'first' });
		const { objects } = await bucket.list({ prefix: paths.idempotencyPrefix });
		await bucket.put(objects[0].key, '{"secret":"do-not-log"');
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		try {
			expect(await svc.lookup('u1:POST /projects', 'k1')).toBeNull();
			await svc.record('u1:POST /projects', 'k1', { id: 'recovered' });
			expect(await svc.lookup('u1:POST /projects', 'k1')).toEqual({
				data: { id: 'recovered' },
			});
			expect(
				log.mock.calls.some((call) =>
					String(call[0]).includes('corrupt_idempotency_record_replaced'),
				),
			).toBe(true);
			expect(log.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain('do-not-log');
		} finally {
			log.mockRestore();
		}
	});

	it('keeps repair read failures non-fatal after a lost create race', async () => {
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);
		await svc.record('u1:POST /projects', 'k1', { id: 'first' });
		vi.spyOn(bucket, 'get').mockRejectedValueOnce(new Error('transient read failure'));
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(svc.record('u1:POST /projects', 'k1', { id: 'second' })).resolves.toBeUndefined();
		expect(log.mock.calls[0]?.[0]).toContain('idempotency_record_repair_failed');
	});

	it('keeps repair write failures non-fatal after a corrupt-record race', async () => {
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);
		await svc.record('u1:POST /projects', 'k1', { id: 'first' });
		const { objects } = await bucket.list({ prefix: paths.idempotencyPrefix });
		await bucket.put(objects[0].key, '{not-json');
		const originalPut = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
			if (options?.onlyIfEtagMatches) return Promise.reject(new Error('transient write failure'));
			return originalPut(key, value, options);
		});
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});

		await expect(
			svc.record('u1:POST /projects', 'k1', { id: 'recovered' }),
		).resolves.toBeUndefined();
		expect(log.mock.calls[0]?.[0]).toContain('idempotency_record_repair_failed');
	});

	it('preserves a fresh delivery claim when an older prune resumes', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const service = new IdempotencyService(bucket);
		const replica = new IdempotencyService(bucket);
		const scope = 'u1:external-delivery';

		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		expect(await service.reserve(scope, 'k1')).toBe(true);
		vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, 'list').mockImplementationOnce(async (options) => {
			const page = await list(options);
			await replica.prune();
			expect(await replica.reserve(scope, 'k1')).toBe(true);
			return page;
		});

		await service.prune();
		expect(await replica.reserve(scope, 'k1')).toBe(false);
	});

	it('keeps a fresh delivery claim when the retention period is NaN', async () => {
		const service = new IdempotencyService(new MemoryBucket());
		expect(await service.reserve('delivery', 'once')).toBe(true);
		await service.prune(Millis.of(Number.NaN)).catch((error: unknown) => {
			expect(error).toBeInstanceOf(RangeError);
		});
		expect(await service.reserve('delivery', 'once')).toBe(false);
	});

	it('prune expires records past the retention window and keeps recent ones', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);

		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		await svc.record('u1:POST /projects', 'old', { id: 'old' });

		// Two days later the 24h-default sweep collects the old record.
		vi.setSystemTime(new Date('2026-01-03T00:00:00Z'));
		await svc.record('u1:POST /projects', 'fresh', { id: 'fresh' });

		expect(await svc.prune()).toBe(1);
		expect(await svc.lookup('u1:POST /projects', 'old')).toBeNull();
		expect(await svc.lookup('u1:POST /projects', 'fresh')).toEqual({ data: { id: 'fresh' } });
	});

	it('recognizes verified release markers without retrieving them on subsequent sweeps', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const service = new IdempotencyService(bucket);
		await service.reserve('delivery', 'key');
		vi.advanceTimersByTime(Millis.days(2));
		await service.prune();

		const [marker] = (await bucket.list({ prefix: paths.idempotencyPrefix })).objects;
		await expect(validateMetadataRecord((await bucket.get(marker.key))!)).resolves.toBeUndefined();
		vi.advanceTimersByTime(Millis.days(2));
		const freshReplica = new IdempotencyService(bucket);
		const get = vi.spyOn(bucket, 'get');
		expect(await freshReplica.prune()).toBe(0);
		expect(get.mock.calls.filter(([key]) => key === marker.key)).toHaveLength(1);
		get.mockClear();
		expect(await freshReplica.prune()).toBe(0);
		expect(await service.prune()).toBe(0);
		expect(get.mock.calls.filter(([key]) => key === marker.key)).toHaveLength(0);

		await bucket.put(marker.key, 'x'.repeat(marker.size));
		expect(await freshReplica.reserve('delivery', 'key')).toBe(false);
		vi.advanceTimersByTime(Millis.days(2));
		expect(await freshReplica.prune()).toBe(1);
		const claims = await Promise.all([
			service.reserve('delivery', 'key'),
			freshReplica.reserve('delivery', 'key'),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
	});

	it('bounds historical marker scans and resumes after a replica restart', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		for (let i = 0; i < 10_001; i++) {
			await bucket.put(paths.idempotencyKey(i.toString(16).padStart(64, '0')), '{"released":true}');
		}
		const service = new IdempotencyService(bucket);
		await service.record('create', 'last', 'old result');
		vi.advanceTimersByTime(Millis.days(2));
		const get = vi.spyOn(bucket, 'get');
		const list = vi.spyOn(bucket, 'list');
		let expired = 0;
		for (let pass = 0; pass < 40 && expired === 0; pass++) {
			get.mockClear();
			list.mockClear();
			expired += await new IdempotencyService(bucket).prune();
			expect(list).toHaveBeenCalledOnce();
			expect(
				get.mock.calls.filter(([key]) => key.startsWith(paths.idempotencyPrefix)).length,
			).toBeLessThanOrEqual(256);
		}
		expect(expired).toBe(1);
		expect(await service.lookup('create', 'last')).toBeNull();
		const cursor = (await bucket.get(paths.idempotencyPruneCursor))!;
		await expect(validateMetadataRecord(cursor)).resolves.toBeUndefined();
		expect(await cursor.json()).toEqual({ cursor: null });

		await bucket.put(paths.idempotencyKey('0'.repeat(64)), '{');
		vi.advanceTimersByTime(Millis.days(2));
		expect(await service.prune()).toBe(1);
	});

	it('resumes an empty truncated page with the opaque storage token', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const service = new IdempotencyService(bucket);
		await service.record('create', 'key', 'old');
		vi.advanceTimersByTime(Millis.days(2));
		const token = 'opaque:'.repeat(300);
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, 'list')
			.mockResolvedValueOnce({ objects: [], delimitedPrefixes: [], cursor: token, truncated: true })
			.mockImplementationOnce((options) => {
				expect(options?.cursor).toBe(token);
				return list({ ...options, cursor: undefined });
			});
		expect(await service.prune()).toBe(0);
		expect(await new IdempotencyService(bucket).prune()).toBe(1);
	});

	it('recovers from an invalid continuation and retries a storage outage', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const service = new IdempotencyService(bucket);
		await service.record('create', 'key', 'old');
		vi.advanceTimersByTime(Millis.days(2));
		await bucket.put(paths.idempotencyPruneCursor, JSON.stringify({ cursor: 'old-backend' }));
		const outage = new Error('listing unavailable');
		const list = vi
			.spyOn(bucket, 'list')
			.mockRejectedValueOnce(outage)
			.mockRejectedValueOnce(outage);
		await expect(service.prune()).rejects.toThrow('listing unavailable');
		expect(await (await bucket.get(paths.idempotencyPruneCursor))?.json()).toEqual({
			cursor: 'old-backend',
		});
		list.mockRejectedValueOnce(new Error('invalid storage continuation'));
		expect(await service.prune()).toBe(1);
		expect(list.mock.lastCall?.[0]?.cursor).toBeUndefined();
	});

	it('keeps the first new response when multiple replicas reuse an expired result', async () => {
		vi.useFakeTimers();
		const bucket = new MemoryBucket();
		const service = new IdempotencyService(bucket);
		const replica = new IdempotencyService(bucket);
		await service.record('create', 'key', 'old', 'old-fingerprint');
		vi.advanceTimersByTime(Millis.days(2));
		await service.prune();
		const put = bucket.put.bind(bucket);
		let paused = true;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (paused && options?.onlyIfEtagMatches) {
				paused = false;
				await replica.record('create', 'key', 'winner', 'winner-fingerprint');
			}
			return put(key, value, options);
		});

		await service.record('create', 'key', 'late', 'late-fingerprint');
		expect(await replica.lookup('create', 'key')).toEqual({
			data: 'winner',
			fingerprint: 'winner-fingerprint',
		});
	});

	it('lookup returns null when the stored record scope does not match (hash-collision guard)', async () => {
		const bucket = new MemoryBucket();
		const svc = new IdempotencyService(bucket);
		await svc.record('u1:POST /projects', 'k1', { id: 'proj-1' });

		// Tamper the stored record's scope in place, simulating a digest collision
		// where a record for a different scope lands at the same object key.
		const { objects } = await bucket.list({ prefix: paths.idempotencyPrefix });
		const key = objects[0].key;
		const record = await (await bucket.get(key))!
			.json()
			.then(z.record(z.string(), z.unknown()).parse);
		await bucket.put(key, JSON.stringify({ ...record, scope: 'u2:POST /other' }));

		expect(await svc.lookup('u1:POST /projects', 'k1')).toBeNull();
	});

	it('record rethrows a non-PreconditionFailed error from put', async () => {
		const bucket = new MemoryBucket();
		const boom = new Error('put boom');
		vi.spyOn(bucket, 'put').mockRejectedValue(boom);
		const svc = new IdempotencyService(bucket);

		await expect(svc.record('u1:POST /projects', 'k1', { id: 'x' })).rejects.toBe(boom);
	});

	it('prune writes under the _system/idempotency/ prefix', async () => {
		const bucket = new MemoryBucket();
		await new IdempotencyService(bucket).record('u1:POST /projects', 'k1', { id: 'proj-1' });

		const { objects } = await bucket.list({ prefix: paths.idempotencyPrefix });
		expect(objects).toHaveLength(1);
		expect(objects[0].key).toMatch(/^_system\/idempotency\/[0-9a-f]{64}\.json$/);
	});
});
