import { once } from 'node:events';
import { nodeMetadataFactory } from '@marimo-hub/config/metadata.node';
import { serveMarimoAssets } from './marimoAssets';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { safeHttpInstrumentation } from './httpTracing';
import { secureHeaders } from 'hono/secure-headers';
import { Hono } from 'hono';
import type { ApiDeps } from '@marimo-hub/api';
import { createApi, SANDBOX_PROXY_PREFIXES } from '@marimo-hub/api';
import { ConfigError, createFromEnvAsync, isConfigError } from '@marimo-hub/config';
import { configureLogLevel } from '@marimo-hub/core/logs';
import { compressResponse } from './compression';
import { readDeploymentSkills } from './deploymentSkills';
import { validateServerEnv } from './env';
import { startServerLifecycle } from './serverLifecycle';
import { logEvent } from './log';
import { fanoutMetrics, OtelMetrics, WideEventMetrics } from './metrics';
import { chatFeedbackExporter } from './chatFeedbackExporter';
import { exportChatTrace } from './chatTraceExporter';
import { buildVersion, startOtel } from './otel';
import { onceAsync, settleAllWithin } from './promise';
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

async function checkPreflight(deps: ApiDeps) {
	// Only deterministic misconfiguration should prevent a replica from starting.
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
			throw new ConfigError('Fatal startup preflight failure');
		}
	}
}

function createServerApp(
	app: ReturnType<typeof createApi>,
	deps: ApiDeps,
	validatedEnv: Record<string, string | undefined>,
) {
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

	return serverApp;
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
	const requestStorage = new RequestStorage();

	// Config errors are deterministic — a restart can't fix them — so print a readable
	// remediation block to stderr and exit. (Transient backend problems go through the
	// non-fatal preflight below instead, so they never crashloop a replica.)
	let validatedEnv: Record<string, string | undefined>;
	let serverApp!: ReturnType<typeof createServerApp>;
	let lifecycle: Awaited<ReturnType<typeof startServerLifecycle>>;
	try {
		validatedEnv = validateServerEnv(env);
		lifecycle = await startServerLifecycle({
			createDeps: (backgroundWork) =>
				createDeps(validatedEnv, metrics, {
					metadataFactory: nodeMetadataFactory,
					tracing: otel?.tracing ?? false,
					backgroundWork,
					decorateBucket: requestStorage.wrap,
				}),
			prepareDeps: async (deps) => {
				await prepareDeps?.(deps);
				if (validatedEnv.MARIMOHUB_SKILLS_DIR !== undefined)
					deps.deploymentSkills = await readDeploymentSkills(validatedEnv.MARIMOHUB_SKILLS_DIR);
				if (validatedEnv.OTEL_SDK_DISABLED?.toLowerCase() !== 'true') {
					deps.chatFeedbackExporter = chatFeedbackExporter;
					deps.exportChatTrace = exportChatTrace;
				}
				deps.sandbox.thumbnailDeadline = () => thumbnailDeadline;
				// Installed for metrics-only mode too: RED metrics still record, spans don't.
				const tracing = otel
					? safeHttpInstrumentation({ disableTracing: !otel.tracing })
					: undefined;
				deps.tracingMiddleware = (c, next) =>
					requestStorage.middleware(c, async () => {
						if (tracing) await tracing(c, next);
						else await next();
					});
				const app = createApi(deps);

				await checkPreflight(deps);
				serverApp = createServerApp(app, deps, validatedEnv);
			},
			runMaintenance: validatedEnv.MARIMOHUB_RUN_MAINTENANCE === 'true',
			metrics,
			wideEvents,
		});
	} catch (err) {
		if (otel)
			await settleAllWithin([Promise.resolve().then(() => otel.shutdown())], CLEANUP_TIMEOUT_MS);
		if (isConfigError(err)) {
			console.error(`\n${err.format()}\n`);
			exit(1);
			return undefined;
		}
		throw err;
	}
	const { deps } = lifecycle;
	const drainTimeoutMs =
		Number(
			validatedEnv.MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS ??
				(validatedEnv.MARIMOHUB_RUN_MAINTENANCE === 'true' ? 120 : 180),
		) * 1000;
	const flushMetrics = () => logEvent({ level: 'info', event: 'metrics', ...wideEvents.collect() });
	const metricsTimer = setInterval(flushMetrics, 60_000);
	metricsTimer.unref();
	const port = Number(validatedEnv.PORT ?? 3000);
	// Unset listens on every interface, which a container needs to publish the port.
	const hostname = overrides.hostname ?? validatedEnv.MARIMOHUB_BIND_HOST;
	const serverOptions = {
		fetch: serverApp.fetch,
		port,
		...(hostname ? { hostname } : {}),
	};
	let server: ServerType | undefined;
	let proxySockets: ReturnType<typeof attachSandboxProxyUpgrade> | undefined;
	const unregisterSignals: (() => void)[] = [];
	const closeHttp = async () => {
		if (!server) return;
		const listener = server;
		const closed = new Promise<void>((resolve) => {
			listener.close(() => resolve());
		});
		if ('closeIdleConnections' in listener) listener.closeIdleConnections();
		// Node does not close upgraded WebSockets with the HTTP listener.
		const forceClose = setTimeout(
			() => {
				if ('closeAllConnections' in listener) listener.closeAllConnections();
				proxySockets?.destroyAll();
			},
			Math.min(MAX_HTTP_GRACE_MS, drainTimeoutMs / 2),
		);
		forceClose.unref();
		try {
			await closed;
		} finally {
			clearTimeout(forceClose);
		}
	};

	let drainPromise: Promise<void> | undefined;
	const shutdownOtel = onceAsync(() => {
		flushMetrics();
		return otel?.shutdown();
	});
	const drain = (): Promise<void> => {
		drainPromise ??= (async () => {
			thumbnailDeadline = Date.now() + drainTimeoutMs - 1000;
			for (const unregisterSignal of unregisterSignals.splice(0)) unregisterSignal();
			clearInterval(metricsTimer);
			const resourcesClosed = lifecycle.drain(closeHttp);

			// Kubernetes must allow this budget plus the final cleanup window.
			const result = await settleAllWithin(
				[resourcesClosed.then(shutdownOtel, shutdownOtel)],
				drainTimeoutMs,
			);
			if (result === 'settled') await resourcesClosed;
			else {
				logEvent({ level: 'warn', event: 'drain_timeout', timeoutMs: drainTimeoutMs });
				await settleAllWithin([lifecycle.forceCleanup(), shutdownOtel()], CLEANUP_TIMEOUT_MS);
			}
		})();
		return drainPromise;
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
	try {
		server = serveFn(serverOptions, (info) => {
			const address = info.address.includes(':') ? `[${info.address}]` : info.address;
			logEvent({
				level: 'info',
				event: 'server_started',
				'service.version': buildVersion(validatedEnv),
				address: `http://${address}:${info.port}`,
			});
		});

		proxySockets = attachSandboxProxyUpgrade(
			server,
			deps,
			overrides.onUnmatchedUpgrade ??
				((_req, socket) => {
					socket.destroy();
				}),
		);

		if (!server.listening) await once(server, 'listening');
		for (const signal of ['SIGTERM', 'SIGINT'] as const) {
			const unregisterSignal = registerSignal(signal, drainAndExit);
			if (unregisterSignal) unregisterSignals.push(unregisterSignal);
		}
		return { server, drain, [Symbol.asyncDispose]: drain };
	} catch (error) {
		await drain();
		throw error;
	}
}
