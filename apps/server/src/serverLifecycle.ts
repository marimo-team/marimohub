import type { ApiDeps } from '@marimo-hub/api';
import { disposeNotifier } from '@marimo-hub/core';
import type { BackgroundWork, Metrics } from '@marimo-hub/core';
import { BackgroundLoops } from './backgroundLoops';
import { DeferredWorkQueue } from './backgroundWork';
import { WideEventMetrics } from './metrics';
import { runMigrationAttempt } from './migrationControl';
import { logEvent } from './log';
import { onceAsync, settleEach } from './promise';
import { startWarmPoolPreconnect } from './warmPoolPreconnect';
import {
	startMigrations,
	startPreviewPreparation,
	startJobScheduler,
	startMaintenance,
	startSearchIndexing,
	startSessionLifecycle,
	startWarmPools,
} from './cron';

interface ServerLifecycleOptions {
	createDeps(backgroundWork: BackgroundWork): ApiDeps | Promise<ApiDeps>;
	prepareDeps?(deps: ApiDeps): Promise<void>;
	runMaintenance: boolean;
	metrics?: Metrics;
	wideEvents?: WideEventMetrics;
}

/** Give services the supplied queue so shutdown also waits for work they enqueue. */
export async function startServerLifecycle(options: ServerLifecycleOptions) {
	const wideEvents = options.wideEvents ?? new WideEventMetrics();
	const metrics = options.metrics ?? wideEvents;
	const backgroundWork = new DeferredWorkQueue(metrics);
	const deps = await options.createDeps(backgroundWork);
	deps.backgroundWork = backgroundWork;
	const loops = new BackgroundLoops(metrics);
	if (options.runMaintenance) deps.loopHealth = () => loops.health();
	const migrationShutdown = new AbortController();
	deps.requestMigrationTick = async () => {
		if (
			migrationShutdown.signal.aborted ||
			!backgroundWork.tryDefer('migration.attempt', async () => {
				try {
					await runMigrationAttempt(deps, migrationShutdown.signal);
				} catch {
					logEvent({ level: 'error', event: 'migration_attempt_failed' });
				}
			})
		)
			throw new Error('Migration registration unavailable');
	};

	const stops: (() => void)[] = [];
	let drainJobs: (() => Promise<void>) | undefined;
	const closeNotifier = onceAsync(() =>
		deps.notifier ? disposeNotifier(deps.notifier) : undefined,
	);
	const closeBrowser = onceAsync(() => deps.dataBrowser?.close?.());
	let closing: Promise<void> | undefined;
	// The host stops admission and waits for outstanding requests or provisioning here.
	const drain = (drainHost?: () => Promise<void>) =>
		(closing ??= (async () => {
			migrationShutdown.abort();
			const errors: unknown[] = [];
			const attempt = async (work: () => unknown) => {
				try {
					await work();
				} catch (error) {
					errors.push(error);
				}
			};
			const stopped = stops.map(attempt);
			const hostDrained = attempt(() => drainHost?.());
			const browserClosed = hostDrained.then(() => attempt(closeBrowser));
			// A timed-out tick can still dispatch a job. Its job can enqueue final writes.
			const jobsDrained = attempt(() => loops.drain()).then(() =>
				settleEach([() => drainJobs?.()]),
			);
			await Promise.all([...stopped, hostDrained, jobsDrained]);
			await attempt(() => backgroundWork.drain());
			await Promise.all([
				browserClosed,
				attempt(() => deps.storageLifecycle?.close()),
				attempt(closeNotifier),
				attempt(() => deps.compute[Symbol.asyncDispose]?.()),
			]);
			if (errors.length > 0) throw new AggregateError(errors, 'Server lifecycle shutdown failed');
		})());
	try {
		await deps.storageLifecycle?.ready();
		await options.prepareDeps?.(deps);
		stops.push(startMigrations(deps, loops));
		if (options.runMaintenance) {
			// `loops.drain()` already awaits the warm-pool attempt.
			const warmPools = startWarmPools(deps, loops);
			if (warmPools) stops.push(warmPools.stop);
			stops.push(startMaintenance(deps, wideEvents, loops));
			const stopSearch = startSearchIndexing(deps, loops);
			if (stopSearch) stops.push(stopSearch);
			const stopPreviews = startPreviewPreparation(deps, loops);
			if (stopPreviews) stops.push(stopPreviews);
			const stopLifecycle = startSessionLifecycle(deps, loops);
			if (stopLifecycle) stops.push(stopLifecycle);
			if (deps.jobs) {
				const jobScheduler = startJobScheduler(deps, wideEvents, loops);
				stops.push(jobScheduler.stop);
				drainJobs = jobScheduler.drain;
			}
		}

		const preconnect = startWarmPoolPreconnect(deps, loops);
		if (preconnect) stops.push(preconnect.stop);
	} catch (error) {
		try {
			await drain();
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], 'Server lifecycle startup failed');
		}
		throw error;
	}
	return {
		deps,
		drain,
		// On a process deadline the HTTP server may force-close the browser early.
		forceCleanup: () =>
			settleEach([closeBrowser, () => backgroundWork.drain().then(closeNotifier)]),
	};
}
