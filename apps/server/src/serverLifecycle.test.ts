import { expect, it, vi } from 'vitest';
import { createInitializedBucket, makeTestDeps } from '@marimo-hub/api/testing';
import { startServerLifecycle } from '@marimo-hub/server/lifecycle';
import * as cron from './cron';

it('drains the last host write before closing storage', async () => {
	const deps = makeTestDeps(await createInitializedBucket());
	const close = vi.fn(async () => {});
	deps.storageLifecycle = { ready: async () => {}, close };
	const lifecycle = await startServerLifecycle({ createDeps: () => deps, runMaintenance: false });
	const write = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const draining = lifecycle.drain(async () => {
		await Promise.resolve();
		void deps.backgroundWork!.defer('capture', async () => {
			started.resolve();
			await write.promise;
		});
	});
	await started.promise;
	expect(close).not.toHaveBeenCalled();
	expect(lifecycle.drain()).toBe(draining);
	write.resolve();
	await draining;
	expect(close).toHaveBeenCalledOnce();
});

it('stops previously started workers and closes storage on startup failure', async () => {
	const deps = makeTestDeps(await createInitializedBucket());
	const close = vi.fn(async () => {});
	deps.storageLifecycle = { ready: async () => {}, close };
	const stop = vi.fn();
	using migrations = vi.spyOn(cron, 'startMigrations').mockReturnValue(stop);
	using warmPools = vi.spyOn(cron, 'startWarmPools').mockImplementation(() => {
		throw new Error('warm pool failed');
	});
	await expect(
		startServerLifecycle({ createDeps: () => deps, runMaintenance: true }),
	).rejects.toThrow('warm pool failed');
	expect(migrations).toHaveBeenCalledOnce();
	expect(warmPools).toHaveBeenCalledOnce();
	expect(stop).toHaveBeenCalledOnce();
	expect(close).toHaveBeenCalledOnce();
});
