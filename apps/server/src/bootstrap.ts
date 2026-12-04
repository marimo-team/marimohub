import { nodeMetadataFactory } from '@marimo-hub/config/metadata.node';
import { runMigrationAttempt } from './migrationControl';
import { serveMarimoAssets } from './marimoAssets';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { safeHttpInstrumentation } from './httpTracing';
import { secureHeaders } from 'hono/secure-headers';
import { Hono } from 'hono';
import type { ApiDeps } from '@marimo-hub/api';
import { createApi, SANDBOX_PROXY_PREFIXES } from '@marimo-hub/api';
import { createFromEnvAsync, isConfigError } from '@marimo-hub/config';
import { disposeNotifier } from '@marimo-hub/core';
import { configureLogLevel } from '@marimo-hub/core/logs';
import { DeferredWorkQueue } from './backgroundWork';
import {
	startMigrations,
	startPreviewPreparation,
	startJobScheduler,
	startMaintenance,
	startSearchIndexing,
	startSessionLifecycle,
	startWarmPools,
} from './cron';
import { compressResponse } from './compression';
import { validateServerEnv } from './env';
import { BackgroundLoops } from './backgroundLoops';
import { startWarmPoolPreconnect } from './warmPoolPreconnect';
import { logEvent } from './log';
import { fanoutMetrics, OtelMetrics, WideEventMetrics } from './metrics';
import { buildVersion, startOtel } from './otel';
import { onceAsync, settleAllWithin, settleEach } from './promise';
import { serveSpaFallback, serveStaticWithCache } from './staticCache';
import { RequestStorage } from './requestStorage';
import { SHELL_PREFETCH_CSP } from './shellPrefetch';
import type { UnmatchedUpgradeHandler } from './sandboxProxyWs';
import { attachSandboxProxyUpgrade } from './sandboxProxyWs';

const CLEANUP_TIMEOUT_MS = 10_000;
const MAX_HTTP_GRACE_MS = 10_000;

type Signal = 'SIGTERM' | 'SIGINT';

export interface BootstrapOverrides {
	createDeps?: (...args: Parameters<typeof createFromEnvAsync>) => ApiDeps | Promise<ApiDeps>;
	prepareDeps?: (deps: ApiDeps) => Promise<void>;
	hostname?: string;
	serveFn?: typeof serve;
	/** Owns unmatched sockets and must close any it declines. */
	onUnmatchedUpgrade?: UnmatchedUpgradeHandler;
	startOtelFn?: typeof startOtel;
	exit?: (code: number) => void;
	registerSignal?: (signal: Signal, handler: () => void) => void | (() => void);
}

export interface BootstrapHandle extends AsyncDisposable {
	server: ServerType;
	drain(): Promise<void>;
}

export async function bootstrap(
	env: Record<string, string | undefined>,
	overrides: BootstrapOverrides = {},
): Promise<BootstrapHandle | undefined> {
	const createDeps = overrides.createDeps ?? createFromEnvAsync;
	const prepareDeps = overrides.prepareDeps;
	const serveFn = overrides.serveFn ?? serve;
	const startOtelFn = overrides.startOtelFn ?? startOtel;
	const exit = overrides.exit ?? ((code) => process.exit(code));
	const registerSignal =
		overrides.registerSignal ??
		((signal: Signal, handler: () => void) => {
			process.once(signal, handler);
			return () => process.off(signal, handler);
		});

	configureLogLevel(env.LOG_LEVEL);
	let thumbnailDeadline: number | undefined;
	const wideEvents = new WideEventMetrics();

	// Tracing + metrics (standard OTEL_* env vars); the global providers must
	// register before requests are served.
	const otel = startOtelFn(buildVersion(env));

	const otelMetrics = otel?.metrics ? new OtelMetrics() : undefined;
	const metrics = otelMetrics ? fanoutMetrics(wideEvents, otelMetrics) : wideEvents;
	const backgroundWork = new DeferredWorkQueue(metrics);
	const requestStorage = new RequestStorage();

	// Config errors are deterministic — a restart can't fix them — so print a readable
	// remediation block to stderr and exit. (Transient backend problems go through the
	// non-fatal preflight below instead, so they never crashloop a replica.)
	let validatedEnv: Record<string, string | undefined>;
	let deps: ApiDeps;
	try {
		validatedEnv = validateServerEnv(env);
		deps = await createDeps(validatedEnv, metrics, {
			metadataFactory: nodeMetadataFactory,
			tracing: otel?.tracing ?? false,
			backgroundWork,
			decorateBucket: requestStorage.wrap,
		});
		try {
			await deps.storageLifecycle?.ready();
			await prepareDeps?.(deps);
		} catch (error) {
			await deps.storageLifecycle?.close();
			throw error;
		}
	} catch (err) {
		if (isConfigError(err)) {
			console.error(`\n${err.format()}\n`);
			exit(1);
			return undefined;
		}
		throw err;
	}
	const drainTimeoutMs =
		Number(
			validatedEnv.MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS ??
				(validatedEnv.MARIMOHUB_RUN_MAINTENANCE === 'true' ? 120 : 180),
		) * 1000;
	deps.sandbox.thumbnailDeadline = () => thumbnailDeadline;
	deps.backgroundWork = backgroundWork;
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
	// Installed for metrics-only mode too: RED metrics still record, spans don't.
	const tracing = otel ? safeHttpInstrumentation({ disableTracing: !otel.tracing }) : undefined;
	deps.tracingMiddleware = (c, next) =>
		requestStorage.middleware(c, async () => {
			if (tracing) await tracing(c, next);
			else await next();
		});
	const loops = new BackgroundLoops(metrics);
	if (validatedEnv.MARIMOHUB_RUN_MAINTENANCE === 'true') deps.loopHealth = () => loops.health();
	const app = createApi(deps);

	// Boot preflight: probe downstream deps (storage conditional-writes, OIDC
	// discovery, WIF key, compute). Log each non-ok check, but DO NOT exit on a
	// connectivity failure — a transient blip must not crashloop the pod. Exit only on
	// a `fatal` result: a deterministic, unsafe-to-run misconfiguration (e.g. a store
	// that ignores conditional writes, which would corrupt the catalog).
	const report = await deps.preflight?.();
	if (report) {
		for (const check of report.checks) {
			if (check.status === 'ok' || check.status === 'skipped') continue;
			logEvent({
				level: check.status === 'fail' ? 'error' : 'warn',
				event: 'preflight_check',
				check: check.name,
				status: check.status,
				message: check.message,
				remediation: check.remediation,
				fatal: check.fatal ?? false,
				latencyMs: check.latencyMs,
			});
		}
		logEvent({ level: 'info', event: 'preflight_complete', ok: report.ok, fatal: report.fatal });
		if (report.fatal) {
			logEvent({ level: 'error', event: 'boot_failed', reason: 'preflight_fatal' });
			exit(1);
			return undefined;
		}
	}

	const staticRoot = validatedEnv.MARIMOHUB_STATIC_ROOT ?? './public';
	app.use('/_marimo/*', serveMarimoAssets(staticRoot));

	// Keep SPA policy separate from terminal API, kernel-proxy, and snapshot responses.
	app.use(
		'*',
		secureHeaders({
			contentSecurityPolicyReportOnly: {
				defaultSrc: ["'self'"],
				baseUri: ["'self'"],
				objectSrc: ["'none'"],
				scriptSrc: ["'self'", "'wasm-unsafe-eval'", SHELL_PREFETCH_CSP],
				styleSrc: ["'self'", "'unsafe-inline'"],
				fontSrc: ["'self'"],
				imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
				connectSrc: ["'self'"],
				// Direct exposure uses provider-issued origins that are unknown at startup.
				frameSrc:
					deps.sandbox.exposure?.mode === 'proxy' ? ["'self'"] : ["'self'", 'https:', 'http:'],
				workerSrc: ["'self'", 'blob:'],
			},
		}),
	);

	// Serve the prebuilt SPA. API routes (registered inside createApi) are terminal,
	// so they take precedence; everything else falls through to static assets, with
	// a single-page-app fallback to index.html.
	const spaFallback = serveSpaFallback(staticRoot, validatedEnv.MARIMOHUB_APP_BASE_URL);
	app.get('/', spaFallback);
	app.get('/index.html', spaFallback);
	app.use('/*', serveStaticWithCache({ root: staticRoot }));
	app.get('*', spaFallback);

	const flushMetrics = () => logEvent({ level: 'info', event: 'metrics', ...wideEvents.collect() });
	const metricsTimer = setInterval(flushMetrics, 60_000);
	metricsTimer.unref();
	const stops: (() => void)[] = [() => clearInterval(metricsTimer), startMigrations(deps, loops)];
	const runtimeDrains: (() => Promise<void>)[] = [];
	// Maintenance loops run on one replica. Metrics flush on every replica.
	if (validatedEnv.MARIMOHUB_RUN_MAINTENANCE === 'true') {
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
			runtimeDrains.push(jobScheduler.drain);
		}
	}

	const preconnect = startWarmPoolPreconnect(deps, loops);
	if (preconnect) stops.push(preconnect.stop);

	const port = Number(validatedEnv.PORT ?? 3000);
	// Unset listens on every interface, which a container needs to publish the port.
	const hostname = overrides.hostname ?? validatedEnv.MARIMOHUB_BIND_HOST;
	const serverApp = new Hono();
	serverApp.use('/api/*', compressResponse());
	if (deps.sandbox.exposure?.mode === 'proxy') {
		for (const prefix of Object.values(SANDBOX_PROXY_PREFIXES)) {
			const path = `${prefix}/*`;
			serverApp.use(path, compressResponse());
			serverApp.all(path, (c) => {
				// Node fetch adds accept-encoding when absent. Negotiate only at this boundary.
				const headers = new Headers(c.req.raw.headers);
				headers.set('accept-encoding', 'identity');
				return app.fetch(new Request(c.req.raw, { headers }), c.env);
			});
		}
	}
	// Node bindings in env back getConnInfo for routes behind this wrapper.
	serverApp.all('*', (c) => app.fetch(c.req.raw, c.env));

	const serverOptions = {
		fetch: serverApp.fetch,
		port,
		...(hostname ? { hostname } : {}),
	};
	const server = serveFn(serverOptions, (info) => {
		const address = info.address.includes(':') ? `[${info.address}]` : info.address;
		logEvent({
			level: 'info',
			event: 'server_started',
			'service.version': buildVersion(validatedEnv),
			address: `http://${address}:${info.port}`,
		});
	});

	const proxySockets = attachSandboxProxyUpgrade(
		server,
		deps,
		overrides.onUnmatchedUpgrade ??
			((_req, socket) => {
				socket.destroy();
			}),
	);

	const unregisterSignals: (() => void)[] = [];
	let drainPromise: Promise<void> | undefined;
	const waitForBackgroundTasks = (): Promise<void> => backgroundWork.drain();
	const closeNotifier = onceAsync(() =>
		deps.notifier ? disposeNotifier(deps.notifier) : undefined,
	);
	const closeStorage = onceAsync(() => deps.storageLifecycle?.close());
	const closeDataBrowser = onceAsync(() => deps.dataBrowser?.close?.());
	const shutdownOtel = onceAsync(() => {
		flushMetrics();
		return otel?.shutdown();
	});
	const drain = (): Promise<void> => {
		drainPromise ??= (async () => {
			thumbnailDeadline = Date.now() + drainTimeoutMs - 1000;
			for (const unregisterSignal of unregisterSignals.splice(0)) unregisterSignal();
			// Cancel future ticks first. An in-flight sweep still has the remaining drain
			// window to release its lease; the lease TTL is the fallback if it outlives it.
			migrationShutdown.abort();
			for (const stopLoop of stops) stopLoop();

			const closed = new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			if ('closeIdleConnections' in server) server.closeIdleConnections();
			// Open kernel WebSockets would otherwise hold `closed`, and with it compute
			// dispose and the telemetry flush, for the whole budget.
			const forceClose = setTimeout(
				() => {
					if ('closeAllConnections' in server) server.closeAllConnections();
					proxySockets.destroyAll();
				},
				Math.min(MAX_HTTP_GRACE_MS, drainTimeoutMs / 2),
			);
			forceClose.unref();
			void closed.then(() => clearTimeout(forceClose));
			const disposeCompute = deps.compute[Symbol.asyncDispose];
			const runtimeDrained = Promise.allSettled([
				// Timed-out ticks can still dispatch jobs until their actual work settles.
				loops.drain().then(() => settleEach(runtimeDrains)),
				closed,
			]).then(waitForBackgroundTasks);
			const resourcesClosed = Promise.allSettled([
				runtimeDrained.then(closeStorage),
				closed.then(closeDataBrowser),
				runtimeDrained.then(closeNotifier),
				runtimeDrained.then(() => disposeCompute?.call(deps.compute)),
			]);

			// Kubernetes must allow this budget plus the final cleanup window.
			const result = await settleAllWithin([resourcesClosed.then(shutdownOtel)], drainTimeoutMs);
			if (result === 'timed-out') {
				logEvent({ level: 'warn', event: 'drain_timeout', timeoutMs: drainTimeoutMs });
				await settleAllWithin(
					[closeDataBrowser(), waitForBackgroundTasks().then(closeNotifier), shutdownOtel()],
					CLEANUP_TIMEOUT_MS,
				);
			}
		})();
		return drainPromise;
	};

	const handle: BootstrapHandle = {
		server,
		drain,
		[Symbol.asyncDispose]: drain,
	};
	const drainAndExit = () => {
		void drain().then(
			() => exit(0),
			(err: unknown) => {
				logEvent({
					level: 'error',
					event: 'drain_failed',
					message: err instanceof Error ? err.message : String(err),
				});
				exit(1);
			},
		);
	};
	for (const signal of ['SIGTERM', 'SIGINT'] as const) {
		const unregisterSignal = registerSignal(signal, drainAndExit);
		if (unregisterSignal) unregisterSignals.push(unregisterSignal);
	}
	return handle;
}
