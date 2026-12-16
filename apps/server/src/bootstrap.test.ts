import { configureLogLevel, logEvent } from '@marimo-hub/core/logs';
import { ACTOR } from '@marimo-hub/core/testing';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import type { ServerType } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiDeps } from '@marimo-hub/api';
import { createInitializedBucket, makeTestDeps } from '@marimo-hub/api/testing';
import { ConfigError } from '@marimo-hub/config';
import {
	createServices,
	deferOrAwait,
	InFlightWork,
	ProxyExposure,
	SubdomainExposure,
	WarmPoolService,
	WarmPoolStore,
	createSandboxId,
} from '@marimo-hub/core';
import { bootstrap } from './bootstrap';
import type { BootstrapOverrides } from './bootstrap';
import {
	startMigrations,
	startJobScheduler,
	startMaintenance,
	startPreviewPreparation,
	startSessionLifecycle,
	startWarmPools,
} from './cron';
import type { OtelHandle } from './otel';
import { attachSandboxProxyUpgrade } from './sandboxProxyWs';
import type * as SandboxProxyWs from './sandboxProxyWs';

vi.mock('./cron', () => ({
	startMigrations: vi.fn(() => vi.fn()),
	startSearchIndexing: vi.fn(),
	startPreviewPreparation: vi.fn(() => vi.fn()),
	startMaintenance: vi.fn(() => vi.fn()),
	startWarmPools: vi.fn(),
	startSessionLifecycle: vi.fn(() => vi.fn()),
	startJobScheduler: vi.fn(() => ({ stop: vi.fn(), drain: vi.fn(async () => {}) })),
}));

vi.mock('./sandboxProxyWs', async (importOriginal) => {
	const actual = await importOriginal<typeof SandboxProxyWs>();
	return { attachSandboxProxyUpgrade: vi.fn(actual.attachSandboxProxyUpgrade) };
});

type Signal = 'SIGTERM' | 'SIGINT';
type PreflightReport = Awaited<ReturnType<NonNullable<ApiDeps['preflight']>>>;

const BASE_ENV = { MARIMOHUB_STATIC_ROOT: './public', MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: '10' };

function fakeServer(closeImmediately = true) {
	let finishClose: (() => void) | undefined;
	const close = vi.fn((callback?: () => void) => {
		if (closeImmediately) callback?.();
		else finishClose = callback;
	});
	const closeIdleConnections = vi.fn();
	const on = vi.fn();
	const server = { close, closeIdleConnections, on, listening: true } as unknown as ServerType;
	return { server, close, closeIdleConnections, finishClose: () => finishClose?.() };
}

function makeHarness(
	deps: ApiDeps,
	options: { closeImmediately?: boolean; otel?: OtelHandle | null } = {},
) {
	const server = fakeServer(options.closeImmediately);
	const createDeps = vi.fn<NonNullable<BootstrapOverrides['createDeps']>>(() => deps);
	const serveFn = vi.fn<NonNullable<BootstrapOverrides['serveFn']>>(() => server.server);
	const exit = vi.fn<(code: number) => void>();
	const signals = new Map<Signal, () => void>();
	const registerSignal = vi.fn((signal: Signal, handler: () => void) => {
		signals.set(signal, handler);
		return () => signals.delete(signal);
	});
	const startOtelFn = vi.fn(() => options.otel ?? null);
	const overrides = {
		createDeps,
		serveFn,
		exit,
		registerSignal,
		startOtelFn,
	} satisfies BootstrapOverrides;
	return { ...server, createDeps, serveFn, exit, signals, startOtelFn, overrides };
}

describe('bootstrap', () => {
	let deps: ApiDeps;

	beforeEach(async () => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		deps = makeTestDeps(await createInitializedBucket());
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.mocked(startMaintenance).mockImplementation(() => vi.fn());
		vi.mocked(startPreviewPreparation).mockImplementation(() => vi.fn());
		vi.mocked(startSessionLifecycle).mockImplementation(() => vi.fn());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('closes an unclaimed proxy-mode upgrade before shutdown', async () => {
		vi.useRealTimers();
		deps.sandbox.exposure = new ProxyExposure('a-secret-that-is-at-least-thirty-two-bytes');
		const server = createServer({ keepAliveTimeout: 10 });
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const harness = makeHarness(deps);
		const handle = await bootstrap(BASE_ENV, { ...harness.overrides, serveFn: () => server });
		const proxy = vi.mocked(attachSandboxProxyUpgrade).mock.results.at(-1)!.value;
		const upgraded = vi.fn();
		server.once('upgrade', upgraded);
		const request = get({
			host: '127.0.0.1',
			port: (server.address() as AddressInfo).port,
			path: '/unclaimed',
			headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
		});
		try {
			const closed = vi.fn();
			request.on('error', () => {});
			request.once('close', closed);
			await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
			expect(upgraded).toHaveBeenCalledOnce();
			expect(proxy.size).toBe(0);
		} finally {
			request.destroy();
			await handle!.drain();
		}
	});

	it('does not start traffic or workers before storage is ready', async () => {
		const gate = Promise.withResolvers<void>();
		deps.storageLifecycle = { ready: vi.fn(() => gate.promise), close: vi.fn(async () => {}) };
		const harness = makeHarness(deps);
		const starting = bootstrap(BASE_ENV, harness.overrides);
		await vi.waitFor(() => expect(deps.storageLifecycle!.ready).toHaveBeenCalledOnce());
		expect(harness.serveFn).not.toHaveBeenCalled();
		expect(startMigrations).not.toHaveBeenCalled();
		gate.resolve();
		const handle = await starting;
		await handle!.drain();
		expect(deps.storageLifecycle.close).toHaveBeenCalledOnce();
	});

	it('closes failed storage initialization without accepting requests', async () => {
		deps.storageLifecycle = {
			ready: vi.fn(async () => {
				throw new Error('storage unavailable');
			}),
			close: vi.fn(async () => {}),
		};
		const shutdown = vi.fn(async () => {});
		const harness = makeHarness(deps, {
			otel: { tracing: false, metrics: true, logs: false, shutdown },
		});
		await expect(bootstrap(BASE_ENV, harness.overrides)).rejects.toThrow('storage unavailable');
		expect(shutdown).toHaveBeenCalledOnce();
		expect(harness.serveFn).not.toHaveBeenCalled();
		expect(deps.storageLifecycle.close).toHaveBeenCalledOnce();
	});

	it('releases workers and storage when the port is in use', async () => {
		vi.useRealTimers();
		const occupied = createServer().listen(0, '127.0.0.1');
		await once(occupied, 'listening');
		try {
			const stop = vi.fn();
			vi.mocked(startMigrations).mockReturnValueOnce(stop);
			const close = vi.fn(async () => {});
			deps.storageLifecycle = { ready: async () => {}, close };
			const { overrides } = makeHarness(deps);
			await expect(
				bootstrap(
					{ ...BASE_ENV, PORT: String((occupied.address() as AddressInfo).port) },
					{ ...overrides, serveFn: undefined, hostname: '127.0.0.1' },
				),
			).rejects.toMatchObject({ code: 'EADDRINUSE' });
			expect(stop).toHaveBeenCalledOnce();
			expect(close).toHaveBeenCalledOnce();
		} finally {
			await new Promise<void>((resolve) => {
				occupied.close(() => resolve());
			});
		}
	});

	it('closes ready storage when dependency preparation fails', async () => {
		deps.storageLifecycle = { ready: vi.fn(async () => {}), close: vi.fn(async () => {}) };
		const harness = makeHarness(deps);
		await expect(
			bootstrap(BASE_ENV, {
				...harness.overrides,
				prepareDeps: async () => {
					throw new Error('dependency preparation failed');
				},
			}),
		).rejects.toThrow('dependency preparation failed');
		expect(deps.storageLifecycle.close).toHaveBeenCalledOnce();
		expect(harness.serveFn).not.toHaveBeenCalled();
		expect(startMigrations).not.toHaveBeenCalled();
	});

	it.each(['true', 'false'])(
		'starts migrations independently of maintenance (%s)',
		async (maintenance) => {
			const stop = vi.fn();
			vi.mocked(startMigrations).mockReturnValueOnce(stop);
			const harness = makeHarness(deps);
			const handle = await bootstrap(
				{ ...BASE_ENV, MARIMOHUB_RUN_MAINTENANCE: maintenance },
				harness.overrides,
			);
			expect(startMigrations).toHaveBeenCalledWith(deps, expect.anything());
			await handle!.drain();
			expect(stop).toHaveBeenCalledOnce();
		},
	);

	it('registers manual migrations before completion and cancels them during shutdown', async () => {
		const gate = Promise.withResolvers<boolean>();
		const tick = vi.spyOn(deps.services.migrations, 'tick').mockReturnValue(gate.promise);
		const handle = await bootstrap(BASE_ENV, makeHarness(deps).overrides);
		await deps.requestMigrationTick!();
		expect(tick).toHaveBeenCalledOnce();
		const signal = tick.mock.calls[0][0]!;
		expect(signal.aborted).toBe(false);
		const draining = handle!.drain();
		expect(signal.aborted).toBe(true);
		await expect(deps.requestMigrationTick!()).rejects.toThrow('unavailable');
		gate.resolve(false);
		await draining;
	});

	it('configures the shared logger from LOG_LEVEL', async () => {
		const harness = makeHarness(deps);
		const handle = await bootstrap({ ...BASE_ENV, LOG_LEVEL: 'warn' }, harness.overrides);
		try {
			vi.mocked(console.log).mockClear();
			logEvent({ level: 'info', event: 'filtered' });
			logEvent({ level: 'warn', event: 'visible' });
			expect(console.log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('visible'));
		} finally {
			await handle!.drain();
			configureLogLevel();
		}
	});

	it('flushes labeled metrics on an API replica and stops the timer on drain', async () => {
		const harness = makeHarness(deps);
		const handle = await bootstrap(BASE_ENV, harness.overrides);
		const metrics = harness.createDeps.mock.calls[0][1]!;
		metrics.increment('background.failed', 1, { label: 'teardown' });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('counter.background.failed'));
		const event = vi
			.mocked(console.log)
			.mock.calls.map(([line]) => JSON.parse(line as string) as Record<string, unknown>)
			.find((event) => event.event === 'metrics');
		expect(event?.['counter.background.failed{"label":"teardown"}']).toBe(1);
		await handle!.drain();
		vi.mocked(console.log).mockClear();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(console.log).not.toHaveBeenCalled();
	});

	it.each([
		new SubdomainExposure(),
		new ProxyExposure('a-secret-that-is-at-least-thirty-two-bytes'),
	])('compresses API JSON with $mode exposure', async (exposure) => {
		vi.useRealTimers();
		deps.sandbox.exposure = exposure;
		deps.authenticator = {
			authenticate: async () => ({
				id: ACTOR,
				email: 'actor@example.com',
				credential: { kind: 'development' },
			}),
		};
		await createServices(deps.bucket).projects.createProject(
			{ name: 'Compression', description: 'description '.repeat(500) },
			ACTOR,
		);
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		for (const encoding of ['gzip', 'identity']) {
			const response = (await fetch(
				new Request('http://localhost/api/v1/projects', {
					headers: { 'Accept-Encoding': encoding },
				}),
				{} as never,
			)) as Response;
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Encoding')).toBe(encoding === 'gzip' ? 'gzip' : null);
			const bytes = Buffer.from(await response.arrayBuffer());
			const body = (encoding === 'gzip' ? gunzipSync(bytes) : bytes).toString();
			expect(body).toContain('Compression');
			const revalidated = (await fetch(
				new Request('http://localhost/api/v1/projects', {
					headers: {
						'Accept-Encoding': encoding,
						'If-None-Match': response.headers.get('ETag')!,
					},
				}),
				{} as never,
			)) as Response;
			expect(revalidated.status).toBe(304);
			expect(revalidated.headers.get('Vary')).toContain('Accept-Encoding');
			expect(revalidated.headers.has('Content-Encoding')).toBe(false);
			expect(await revalidated.text()).toBe('');
		}
	});

	it.each([
		['/api/ai/v1/models', 'GET', 404],
		['/api/cli/v1/token', 'POST', 422],
		['/api/sync/git/v1/projects/invalid/notebooks/invalid', 'POST', 401],
	] as const)('compresses JSON errors under %s', async (path, method, status) => {
		vi.useRealTimers();
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		const request = async (encoding: string) =>
			(await fetch(
				new Request(`http://localhost${path}`, {
					method,
					headers: {
						'Accept-Encoding': encoding,
						'Content-Type': 'application/json',
						'X-Request-Id': 'compression-regression',
					},
					...(method === 'POST' ? { body: '{}' } : {}),
				}),
				{} as never,
			)) as Response;
		const compressed = await request('gzip');
		const identity = await request('identity');
		expect(compressed.status).toBe(status);
		expect(identity.status).toBe(status);
		expect(compressed.headers.get('Content-Encoding')).toBe('gzip');
		expect(identity.headers.has('Content-Encoding')).toBe(false);
		expect(compressed.headers.get('Vary')).toContain('Accept-Encoding');
		expect(gunzipSync(Buffer.from(await compressed.arrayBuffer())).toString()).toBe(
			await identity.text(),
		);
	});

	it('logs the build version at boot when telemetry export is disabled', async () => {
		const harness = makeHarness(deps);
		await bootstrap({ ...BASE_ENV, MARIMOHUB_VERSION: '1.2.3' }, harness.overrides);
		harness.serveFn.mock.calls[0][1]!({ address: '127.0.0.1', port: 3000, family: 'IPv4' });
		expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toMatchObject({
			event: 'server_started',
			'service.version': '1.2.3',
		});
	});

	it.each(['false', 'true'])(
		'preconnects on every replica and keeps health non-blocking (maintenance=%s)',
		async (maintenance) => {
			const connect = vi.fn(async () => {
				throw new Error('Direct endpoint unavailable');
			});
			deps.compute = { ...deps.compute, preconnect: connect };
			const store = new WarmPoolStore(deps.bucket, 'coreweave');
			deps.warmPool = new WarmPoolService(store, deps.compute, deps.services.sessions, {
				enabled: true,
				size: 1,
				profiles: [{ key: 'configured', resources: {} }],
				creationTimeoutMs: 300_000,
				minimumRemainingMs: 0,
			});
			await store.mutate((record) =>
				record.pools.push({
					key: 'configured',
					failures: 0,
					retry_at: 0,
					members: [
						{
							sandbox_id: createSandboxId(),
							state: 'ready',
							token: 'token',
							assigned: false,
							created_at: Date.now(),
							checked_at: Date.now(),
							ready_until: Date.now() + 60_000,
							operation_until: 0,
							reconnect_reference: 'reference',
						},
					],
				}),
			);
			const harness = makeHarness(deps);
			const handle = await bootstrap(
				{ ...BASE_ENV, MARIMOHUB_RUN_MAINTENANCE: maintenance },
				harness.overrides,
			);
			await vi.advanceTimersByTimeAsync(0);
			expect(connect).toHaveBeenCalledOnce();
			const response = (await harness.serveFn.mock.calls[0][0].fetch(
				new Request('http://localhost/api/health'),
				{} as never,
			)) as Response;
			expect(response.status).toBe(200);
			await handle!.drain();
		},
	);

	it('reports maintenance health as unavailable when loops are disabled', async () => {
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		const res = (await fetch(
			new Request('http://localhost/api/health/maintenance'),
			{} as never,
		)) as Response;
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: 'unavailable', loops: {} });
	});

	it('preserves API fallback responses', async () => {
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		const res = (await fetch(
			new Request('http://localhost/missing', { method: 'POST' }),
			{} as never,
		)) as Response;
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({
			success: false,
			error: { code: 'NOT_FOUND', message: 'Route not found' },
		});
	});

	it('serves loop health without authentication: 200 when degraded, 503 only when stalled', async () => {
		const run = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('bucket unavailable'));
		vi.mocked(startMaintenance).mockImplementation(
			(_deps, _metrics, loops) =>
				loops!.start({
					name: 'maintenance',
					intervalMs: 100,
					deadlineMs: 250,
					run,
				}).stop,
		);
		const harness = makeHarness(deps);
		const handle = await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);
		vi.spyOn(deps.authenticator, 'authenticate').mockImplementation(() => {
			throw new Error('must not authenticate');
		});
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		const health = async () =>
			(await fetch(
				new Request('http://localhost/api/health/maintenance'),
				{} as never,
			)) as Response;

		await vi.advanceTimersByTimeAsync(350);
		let res = await health();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			status: 'degraded',
			loops: { maintenance: { status: 'failing', consecutive_failures: 4 } },
		});

		const hung = Promise.withResolvers<void>();
		run.mockReturnValueOnce(hung.promise);
		await vi.advanceTimersByTimeAsync(300);
		res = await health();
		expect(res.status).toBe(503);
		expect(await res.json()).toMatchObject({
			status: 'stalled',
			loops: { maintenance: { status: 'stalled', timeouts: 1, last_success_at: null } },
		});

		hung.resolve();
		run.mockResolvedValue(undefined);
		await vi.advanceTimersByTimeAsync(100);
		res = await health();
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ status: 'ok' });
		await handle?.drain();
	});

	it('adds report-only CSP to SPA responses without changing API policies', async () => {
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);
		const fetch = harness.serveFn.mock.calls[0][0].fetch;
		const spa = (await fetch(new Request('http://localhost/'), {} as never)) as Response;
		expect(spa.headers.get('content-security-policy-report-only')).toContain(
			"script-src 'self' 'wasm-unsafe-eval'",
		);
		expect(spa.headers.get('content-security-policy')).toBeNull();
		const api = (await fetch(new Request('http://localhost/api/health'), {} as never)) as Response;
		expect(api.headers.get('content-security-policy-report-only')).toBeNull();
	});

	it.each([
		['proxy', new ProxyExposure('secret'), "frame-src 'self'"],
		['subdomain', new SubdomainExposure(), "frame-src 'self' https: http:"],
	] as const)(
		'scopes SPA connection and frame sources for %s',
		async (_mode, exposure, framePolicy) => {
			deps.sandbox.exposure = exposure;
			const harness = makeHarness(deps);
			await bootstrap(BASE_ENV, harness.overrides);
			const fetch = harness.serveFn.mock.calls[0][0].fetch;
			const response = (await fetch(new Request('http://localhost/'), {} as never)) as Response;
			const directives = response.headers.get('content-security-policy-report-only')!.split('; ');
			expect(directives).toContain("connect-src 'self'");
			expect(directives).toContain(framePolicy);
		},
	);

	it('exits on a fatal preflight result without serving', async () => {
		const report: PreflightReport = {
			ok: false,
			fatal: true,
			checks: [
				{
					name: 'storage',
					status: 'fail',
					fatal: true,
					message: 'conditional writes ignored',
				},
			],
		};
		deps.preflight = async () => report;
		const harness = makeHarness(deps);

		await expect(bootstrap(BASE_ENV, harness.overrides)).resolves.toBeUndefined();
		expect(harness.exit).toHaveBeenCalledWith(1);
		expect(harness.serveFn).not.toHaveBeenCalled();
	});

	it('serves after a non-fatal preflight failure', async () => {
		const report: PreflightReport = {
			ok: false,
			fatal: false,
			checks: [
				{
					name: 'storage',
					status: 'fail',
					fatal: false,
					message: 'storage unavailable',
				},
			],
		};
		deps.preflight = async () => report;
		const harness = makeHarness(deps);

		await expect(bootstrap(BASE_ENV, harness.overrides)).resolves.toBeDefined();
		expect(harness.serveFn).toHaveBeenCalledOnce();
		expect(harness.exit).not.toHaveBeenCalled();
	});

	it('passes the port and fetch handler as the exact default serve options', async () => {
		const harness = makeHarness(deps);

		await bootstrap({ ...BASE_ENV, PORT: '4100' }, harness.overrides);

		expect(harness.serveFn).toHaveBeenCalledWith(
			{ fetch: expect.any(Function), port: 4100 },
			expect.any(Function),
		);
	});

	it('passes an explicit hostname to the server', async () => {
		const harness = makeHarness(deps);

		await bootstrap(BASE_ENV, { ...harness.overrides, hostname: '127.0.0.1' });

		expect(harness.serveFn).toHaveBeenCalledWith(
			{ fetch: expect.any(Function), hostname: '127.0.0.1', port: 3000 },
			expect.any(Function),
		);
	});

	it('passes MARIMOHUB_BIND_HOST to the server', async () => {
		const harness = makeHarness(deps);

		await bootstrap({ ...BASE_ENV, MARIMOHUB_BIND_HOST: '::1' }, harness.overrides);

		expect(harness.serveFn).toHaveBeenCalledWith(
			{ fetch: expect.any(Function), hostname: '::1', port: 3000 },
			expect.any(Function),
		);
	});

	it('prefers an explicit hostname over MARIMOHUB_BIND_HOST', async () => {
		const harness = makeHarness(deps);

		await bootstrap(
			{ ...BASE_ENV, MARIMOHUB_BIND_HOST: '0.0.0.0' },
			{ ...harness.overrides, hostname: '127.0.0.1' },
		);

		expect(harness.serveFn).toHaveBeenCalledWith(
			{ fetch: expect.any(Function), hostname: '127.0.0.1', port: 3000 },
			expect.any(Function),
		);
	});

	it.each([
		[{ address: '127.0.0.1', family: 'IPv4' as const, port: 3000 }, 'http://127.0.0.1:3000'],
		[{ address: '::1', family: 'IPv6' as const, port: 4100 }, 'http://[::1]:4100'],
	])('logs the concrete bound address %#', async (address, expected) => {
		const harness = makeHarness(deps);
		await bootstrap(BASE_ENV, harness.overrides);

		const onListening = harness.serveFn.mock.calls[0][1];
		onListening?.(address);

		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"server_started"'));
		expect(JSON.parse(vi.mocked(console.log).mock.calls.at(-1)![0])).toMatchObject({
			address: expected,
			'service.version': 'dev',
		});
	});

	it('prepares dependencies before preflight and serving', async () => {
		const order: string[] = [];
		deps.preflight = async () => {
			order.push('preflight');
			return { ok: true, fatal: false, checks: [] };
		};
		const harness = makeHarness(deps);
		harness.serveFn.mockImplementationOnce(() => {
			order.push('serve');
			return harness.server;
		});

		await bootstrap(BASE_ENV, {
			...harness.overrides,
			prepareDeps: async () => {
				order.push('prepare');
			},
		});

		expect(order).toEqual(['prepare', 'preflight', 'serve']);
	});

	it('registers both drain signals without OpenTelemetry', async () => {
		const harness = makeHarness(deps);

		await bootstrap(BASE_ENV, harness.overrides);

		expect([...harness.signals.keys()]).toEqual(['SIGTERM', 'SIGINT']);
	});

	it('closes connections and exits at the drain deadline', async () => {
		const harness = makeHarness(deps, { closeImmediately: false });
		await bootstrap(BASE_ENV, harness.overrides);

		harness.signals.get('SIGTERM')?.();

		expect(harness.close).toHaveBeenCalledOnce();
		expect(harness.closeIdleConnections).toHaveBeenCalledOnce();
		expect(harness.exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(harness.exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(harness.exit).toHaveBeenCalledWith(0);
	});

	it('removes its signal handlers when the drain starts', async () => {
		const harness = makeHarness(deps, { closeImmediately: false });
		await bootstrap(BASE_ENV, harness.overrides);

		harness.signals.get('SIGTERM')?.();

		// A second signal must reach Node's default handler and kill the process.
		expect(harness.signals.size).toBe(0);
	});

	it('force-closes held connections so maintenance finishes inside its budget', async () => {
		const harness = makeHarness(deps, { closeImmediately: false });
		const closeAllConnections = vi.fn(() => harness.finishClose());
		Object.assign(harness.server, { closeAllConnections });
		const dispose = vi.fn(async () => {});
		const shutdown = vi.fn(async () => {});
		harness.startOtelFn.mockReturnValue({ tracing: false, metrics: false, logs: false, shutdown });
		harness.createDeps.mockReturnValue({
			...deps,
			compute: { ...deps.compute, [Symbol.asyncDispose]: dispose },
		});
		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(closeAllConnections).not.toHaveBeenCalled();
		expect(dispose).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(closeAllConnections).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
		expect(shutdown).toHaveBeenCalledOnce();
		expect(harness.exit).toHaveBeenCalledWith(0);
		expect(console.log).not.toHaveBeenCalledWith(
			expect.stringContaining('"event":"drain_timeout"'),
		);
	});

	it('destroys held proxy WebSockets at the forced-close mark', async () => {
		const harness = makeHarness(deps, { closeImmediately: false });
		const destroyAll = vi.fn(() => harness.finishClose());
		vi.mocked(attachSandboxProxyUpgrade).mockReturnValueOnce({ destroyAll, size: 1 });
		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(destroyAll).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(destroyAll).toHaveBeenCalledOnce();
		expect(harness.exit).toHaveBeenCalledWith(0);
		expect(console.log).not.toHaveBeenCalledWith(
			expect.stringContaining('"event":"drain_timeout"'),
		);
	});

	it('logs a warning and still exits 0 when the drain times out', async () => {
		const harness = makeHarness(deps, { closeImmediately: false });
		await bootstrap(BASE_ENV, harness.overrides);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(10_000);

		expect(harness.exit).toHaveBeenCalledWith(0);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"drain_timeout"'));
	});

	it('logs an error and exits non-zero when the drain rejects', async () => {
		vi.mocked(startMaintenance).mockReturnValueOnce(() => {
			throw new Error('stop failed');
		});
		const harness = makeHarness(deps);
		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(0);

		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"drain_failed"'));
		expect(harness.exit).toHaveBeenCalledWith(1);
		expect(harness.exit).not.toHaveBeenCalledWith(0);
	});

	it.each(['maintenance', 'preview_preparation', 'session_lifecycle'])(
		'waits for %s work before disposing compute and flushing telemetry',
		async (name) => {
			const work = Promise.withResolvers<void>();
			if (name === 'maintenance') {
				vi.mocked(startMaintenance).mockImplementationOnce(
					(_deps, _metrics, loops) =>
						loops!.start({ name: 'maintenance', intervalMs: 60_000, run: () => work.promise }).stop,
				);
			} else {
				const startLoop =
					name === 'preview_preparation' ? startPreviewPreparation : startSessionLifecycle;
				vi.mocked(startLoop).mockImplementationOnce(
					(_deps, loops) =>
						loops!.start({ name: 'session', intervalMs: 60_000, run: () => work.promise }).stop,
				);
			}
			const dispose = vi.fn(async () => {});
			const shutdown = vi.fn(async () => {});
			const harness = makeHarness(
				{ ...deps, compute: { ...deps.compute, [Symbol.asyncDispose]: dispose } },
				{
					otel: { tracing: false, metrics: false, logs: false, shutdown },
				},
			);
			await bootstrap(
				{
					...BASE_ENV,
					MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
					MARIMOHUB_RUN_MAINTENANCE: 'true',
				},
				harness.overrides,
			);
			await vi.advanceTimersByTimeAsync(0);
			harness.signals.get('SIGTERM')?.();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(harness.exit).not.toHaveBeenCalled();
			expect(dispose).not.toHaveBeenCalled();
			expect(shutdown).not.toHaveBeenCalled();
			work.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(dispose).toHaveBeenCalledOnce();
			expect(shutdown).toHaveBeenCalledOnce();
			expect(harness.exit).toHaveBeenCalledWith(0);
		},
	);

	it.each([undefined, '5'])(
		'bounds stalled maintenance shutdown with timeout=%s',
		async (timeout) => {
			vi.mocked(startMaintenance).mockImplementationOnce(
				(_deps, _metrics, loops) =>
					loops!.start({
						name: 'maintenance',
						intervalMs: 60_000,
						deadlineMs: 1000,
						run: () => new Promise(() => {}),
					}).stop,
			);
			const dispose = vi.fn(async () => {});
			const shutdown = vi.fn(async () => {});
			const harness = makeHarness(
				{ ...deps, compute: { ...deps.compute, [Symbol.asyncDispose]: dispose } },
				{
					otel: { tracing: false, metrics: false, logs: false, shutdown },
				},
			);
			await bootstrap(
				{
					...BASE_ENV,
					MARIMOHUB_RUN_MAINTENANCE: 'true',
					MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: timeout,
				},
				harness.overrides,
			);
			harness.signals.get('SIGTERM')?.();
			const budget = Number(timeout ?? 120) * 1000;
			await vi.advanceTimersByTimeAsync(budget - 1);
			expect(harness.exit).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(harness.exit).toHaveBeenCalledWith(0);
			expect(dispose).not.toHaveBeenCalled();
			expect(shutdown).toHaveBeenCalledOnce();
			expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"event":"drain_timeout"'));
		},
	);

	it.each(['throw', 'reject'] as const)(
		'waits for retained maintenance work when the job drain fails with %s',
		async (failure) => {
			const retained = Promise.withResolvers<void>();
			vi.mocked(startMaintenance).mockImplementationOnce(
				(_deps, _metrics, loops) =>
					loops!.start({
						name: 'maintenance',
						intervalMs: 60_000,
						run: async () => {},
						drain: () => retained.promise,
					}).stop,
			);
			vi.mocked(startJobScheduler).mockReturnValueOnce({
				stop: vi.fn(),
				drain: () => {
					if (failure === 'throw') throw new Error('job drain failed');
					return Promise.reject(new Error('job drain failed'));
				},
			});
			const dispose = vi.fn(async () => {});
			const harness = makeHarness({
				...deps,
				compute: { ...deps.compute, [Symbol.asyncDispose]: dispose },
			});
			await bootstrap(
				{
					...BASE_ENV,
					MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
					MARIMOHUB_RUN_MAINTENANCE: 'true',
				},
				harness.overrides,
			);
			harness.signals.get('SIGTERM')?.();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(harness.exit).not.toHaveBeenCalled();
			expect(dispose).not.toHaveBeenCalled();
			retained.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(dispose).toHaveBeenCalledOnce();
			expect(harness.exit).toHaveBeenCalledWith(0);
		},
	);

	it.each(['throw', 'reject'] as const)(
		'flushes telemetry even when forced cleanup fails with %s',
		async (failure) => {
			deps.dataBrowser = {
				preview: true,
				close: () => {
					if (failure === 'throw') throw new Error('cleanup failed');
					return Promise.reject(new Error('cleanup failed'));
				},
			};
			const shutdown = vi.fn(async () => {});
			const harness = makeHarness(deps, {
				closeImmediately: false,
				otel: { tracing: false, metrics: false, logs: false, shutdown },
			});
			await bootstrap(BASE_ENV, harness.overrides);
			harness.signals.get('SIGTERM')?.();
			await vi.advanceTimersByTimeAsync(10_000);
			expect(shutdown).toHaveBeenCalledOnce();
			expect(harness.exit).toHaveBeenCalledWith(0);
		},
	);

	it('bounds hung telemetry cleanup and never flushes it twice', async () => {
		const shutdown = vi.fn(() => new Promise<void>(() => {}));
		const harness = makeHarness(deps, {
			otel: { tracing: false, metrics: false, logs: false, shutdown },
		});
		const handle = await bootstrap(BASE_ENV, harness.overrides);
		const first = handle!.drain();
		const second = handle!.drain();
		expect(first).toBe(second);
		await vi.advanceTimersByTimeAsync(19_999);
		let drained = false;
		void first.then(() => {
			drained = true;
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(drained).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await first;
		expect(shutdown).toHaveBeenCalledOnce();
	});

	it('flushes OpenTelemetry during drain', async () => {
		const shutdown = vi.fn().mockResolvedValue(undefined);
		const harness = makeHarness(deps, {
			otel: { tracing: false, metrics: false, logs: false, shutdown },
		});
		await bootstrap(BASE_ENV, harness.overrides);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(0);

		expect(shutdown).toHaveBeenCalledOnce();
		expect(harness.exit).toHaveBeenCalledWith(0);
	});

	it('closes the data-preview backend after active HTTP requests have drained', async () => {
		const closePreview = vi.fn().mockResolvedValue(undefined);
		deps.dataBrowser = { preview: true, close: closePreview };
		const harness = makeHarness(deps, { closeImmediately: false });
		const handle = await bootstrap(BASE_ENV, harness.overrides);

		const draining = handle?.drain();
		expect(harness.close).toHaveBeenCalledOnce();
		expect(closePreview).not.toHaveBeenCalled();

		harness.finishClose();
		await draining;
		expect(closePreview).toHaveBeenCalledOnce();
	});

	it('closes the data-preview backend when WebSockets outlive the drain deadline', async () => {
		const closePreview = vi.fn().mockResolvedValue(undefined);
		deps.dataBrowser = { preview: true, close: closePreview };
		const harness = makeHarness(deps, { closeImmediately: false });
		const handle = await bootstrap(BASE_ENV, harness.overrides);

		const draining = handle?.drain();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(closePreview).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		await draining;
		expect(closePreview).toHaveBeenCalledOnce();
	});

	it('exits after a bounded wait when forced data-preview cleanup does not finish', async () => {
		const closePreview = vi.fn(() => new Promise<void>(() => {}));
		deps.dataBrowser = { preview: true, close: closePreview };
		const harness = makeHarness(deps, { closeImmediately: false });
		await bootstrap(BASE_ENV, harness.overrides);

		harness.signals.get('SIGTERM')?.();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(closePreview).toHaveBeenCalledOnce();
		expect(harness.exit).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(9_999);
		expect(harness.exit).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(harness.exit).toHaveBeenCalledWith(0);
	});

	it('disposes compute during drain', async () => {
		const dispose = vi.fn().mockResolvedValue(undefined);
		const compute = { ...deps.compute, [Symbol.asyncDispose]: dispose };
		const harness = makeHarness({ ...deps, compute });
		const handle = await bootstrap(BASE_ENV, harness.overrides);

		await handle?.drain();
		await handle?.drain();

		expect(dispose).toHaveBeenCalledOnce();
	});

	it.each(['resolve', 'reject'] as const)(
		'waits for jobs dispatched by a timed-out tick until they %s',
		async (outcome) => {
			const tick = Promise.withResolvers<void>();
			const job = Promise.withResolvers<void>();
			const runs = new InFlightWork();
			vi.mocked(startJobScheduler).mockImplementationOnce((_deps, _metrics, loops) => {
				const loop = loops!.start({
					name: 'job_scheduler',
					intervalMs: 60_000,
					deadlineMs: 1000,
					run: async () => {
						await tick.promise;
						void runs.track(job.promise).catch(() => {});
					},
				});
				return {
					stop: loop.stop,
					drain: async () => {
						await loop.drain();
						await runs.drain();
					},
				};
			});
			const dispose = vi.fn(async () => {});
			const harness = makeHarness({
				...deps,
				compute: { ...deps.compute, [Symbol.asyncDispose]: dispose },
			});
			await bootstrap(
				{
					...BASE_ENV,
					MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
					MARIMOHUB_RUN_MAINTENANCE: 'true',
				},
				harness.overrides,
			);
			await vi.advanceTimersByTimeAsync(1000);
			harness.signals.get('SIGTERM')?.();
			await vi.advanceTimersByTimeAsync(0);
			tick.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(dispose).not.toHaveBeenCalled();
			expect(harness.exit).not.toHaveBeenCalled();
			if (outcome === 'resolve') job.resolve();
			else job.reject(new Error('job failed'));
			await vi.advanceTimersByTimeAsync(0);
			expect(dispose).toHaveBeenCalledOnce();
			expect(harness.exit).toHaveBeenCalledWith(0);
		},
	);

	it('disposes compute only after the job scheduler is drained', async () => {
		let finishSchedulerDrain!: () => void;
		const schedulerDrain = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					finishSchedulerDrain = resolve;
				}),
		);
		const stopScheduler = vi.fn();
		vi.mocked(startJobScheduler).mockReturnValueOnce({
			stop: stopScheduler,
			drain: schedulerDrain,
		});
		const dispose = vi.fn().mockResolvedValue(undefined);
		const compute = { ...deps.compute, [Symbol.asyncDispose]: dispose };
		const harness = makeHarness({ ...deps, compute });
		const handle = await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);

		const draining = handle?.drain();
		await vi.advanceTimersByTimeAsync(0);
		expect(stopScheduler).toHaveBeenCalledOnce();
		expect(schedulerDrain).toHaveBeenCalledOnce();
		expect(stopScheduler.mock.invocationCallOrder[0]).toBeLessThan(
			schedulerDrain.mock.invocationCallOrder[0],
		);
		expect(dispose).not.toHaveBeenCalled();

		finishSchedulerDrain();
		await draining;
		expect(dispose).toHaveBeenCalledOnce();
	});

	it('defaults API shutdown to a 180 second drain budget', async () => {
		const harness = makeHarness(deps);
		const handle = await bootstrap({ MARIMOHUB_STATIC_ROOT: './public' }, harness.overrides);
		void deps.backgroundWork!.defer('test', () => new Promise(() => {}));
		const draining = handle!.drain();
		await vi.advanceTimersByTimeAsync(179_999);
		expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('drain_timeout'));
		await vi.advanceTimersByTimeAsync(1);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"timeoutMs":180000'));
		await vi.advanceTimersByTimeAsync(10_000);
		await draining;
	});

	it('drains 32 slow session stops before disposing compute', async () => {
		const dispose = vi.fn(async () => {});
		deps.compute = { ...deps.compute, [Symbol.asyncDispose]: dispose };
		const harness = makeHarness(deps);
		const handle = await bootstrap({ MARIMOHUB_STATIC_ROOT: './public' }, harness.overrides);
		const stopped = vi.fn(async () => {
			await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
		});
		for (let i = 0; i < 32; i++) {
			expect(deps.backgroundWork!.defer('session.stop', stopped)).toBeUndefined();
		}
		const draining = handle!.drain();
		await vi.advanceTimersByTimeAsync(119_999);
		expect(dispose).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await draining;
		expect(stopped).toHaveBeenCalledTimes(32);
		expect(dispose).toHaveBeenCalledOnce();
		expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('drain_timeout'));
	});

	it('drains core work, including nested tasks, before disposing compute', async () => {
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const dispose = vi.fn(async () => {});
		deps.compute = { ...deps.compute, [Symbol.asyncDispose]: dispose };
		const harness = makeHarness(deps);
		harness.createDeps.mockImplementation((_env, metrics, options) => {
			deps.services = createServices(deps.bucket, metrics, {
				backgroundWork: options?.backgroundWork,
			});
			const append = deps.services.events.append.bind(deps.services.events);
			vi.spyOn(deps.services.events, 'append').mockImplementation(async (event) => {
				entered.resolve();
				await gate.promise;
				await deferOrAwait(options?.backgroundWork, 'test.nested', async () => {
					expect(dispose).not.toHaveBeenCalled();
				});
				return append(event);
			});
			return deps;
		});
		const handle = await bootstrap(BASE_ENV, harness.overrides);
		await deps.services.projects.createProject({ name: 'Background', description: '' }, ACTOR);
		await entered.promise;
		const draining = handle!.drain();
		await vi.advanceTimersByTimeAsync(0);
		expect(dispose).not.toHaveBeenCalled();
		gate.resolve();
		await draining;
		expect(dispose).toHaveBeenCalledOnce();
	});

	it('tracks background deliveries and disposes their notifier after they settle', async () => {
		let finishDelivery: (() => void) | undefined;
		const delivery = new Promise<void>((resolve) => {
			finishDelivery = resolve;
		});
		const disposeNotifier = vi.fn(async () => {});
		deps.notifier = {
			deliver: vi.fn(async () => 'delivered' as const),
			[Symbol.asyncDispose]: disposeNotifier,
		};
		const harness = makeHarness(deps);
		const handle = await bootstrap(BASE_ENV, harness.overrides);
		void deps.backgroundWork!.defer('test', () => delivery);

		let drained = false;
		const draining = handle?.drain().then(() => {
			drained = true;
		});
		await Promise.resolve();
		expect(drained).toBe(false);
		expect(disposeNotifier).not.toHaveBeenCalled();

		finishDelivery?.();
		await draining;
		expect(disposeNotifier).toHaveBeenCalledOnce();
	});

	it('does not close the notifier underneath a stuck background delivery', async () => {
		const closeNotifier = vi.fn();
		deps.notifier = { deliver: vi.fn(async () => 'delivered' as const), close: closeNotifier };
		const harness = makeHarness(deps, { closeImmediately: false });
		const handle = await bootstrap(BASE_ENV, harness.overrides);
		void deps.backgroundWork!.defer('test', () => new Promise<void>(() => {}));

		const draining = handle?.drain();
		await vi.advanceTimersByTimeAsync(9_999);
		expect(closeNotifier).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(closeNotifier).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(10_000);
		await draining;
		expect(closeNotifier).not.toHaveBeenCalled();
	});

	it('closes the notifier only once across repeated drains', async () => {
		const closeNotifier = vi.fn();
		deps.notifier = { deliver: vi.fn(async () => 'delivered' as const), close: closeNotifier };
		const harness = makeHarness(deps);
		const handle = await bootstrap(BASE_ENV, harness.overrides);

		await handle?.drain();
		await handle?.drain();

		expect(closeNotifier).toHaveBeenCalledOnce();
	});

	it.each([
		['starts', 'true', 1],
		['does not start', undefined, 0],
	] as const)('%s maintenance loops when enabled is %s', async (_label, enabled, calls) => {
		const harness = makeHarness(deps);
		await bootstrap({ ...BASE_ENV, MARIMOHUB_RUN_MAINTENANCE: enabled }, harness.overrides);

		expect(startMaintenance).toHaveBeenCalledTimes(calls);
		expect(startWarmPools).toHaveBeenCalledTimes(calls);
		expect(startPreviewPreparation).toHaveBeenCalledTimes(calls);
		expect(startSessionLifecycle).toHaveBeenCalledTimes(calls);
	});

	it('starts the job scheduler with maintenance only when jobs are on', async () => {
		await bootstrap(BASE_ENV, makeHarness(deps).overrides);
		expect(startJobScheduler).not.toHaveBeenCalled();

		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			makeHarness(deps).overrides,
		);
		expect(startJobScheduler).toHaveBeenCalledOnce();

		vi.mocked(startJobScheduler).mockClear();
		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			makeHarness({ ...deps, jobs: undefined }).overrides,
		);
		expect(startJobScheduler).not.toHaveBeenCalled();
	});

	it('cancels maintenance loops before draining connections', async () => {
		const stopMaintenance = vi.fn();
		const stopLifecycle = vi.fn();
		const stopPreviews = vi.fn();
		vi.mocked(startMaintenance).mockReturnValueOnce(stopMaintenance);
		vi.mocked(startSessionLifecycle).mockReturnValueOnce(stopLifecycle);
		vi.mocked(startPreviewPreparation).mockReturnValueOnce(stopPreviews);
		const harness = makeHarness(deps);
		await bootstrap(
			{
				...BASE_ENV,
				MARIMOHUB_SHUTDOWN_TIMEOUT_SECONDS: undefined,
				MARIMOHUB_RUN_MAINTENANCE: 'true',
			},
			harness.overrides,
		);

		harness.signals.get('SIGTERM')?.();

		for (const stop of [stopMaintenance, stopLifecycle, stopPreviews]) {
			expect(stop).toHaveBeenCalledOnce();
			expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
				harness.close.mock.invocationCallOrder[0],
			);
		}
	});

	it.each([
		[
			'synchronous',
			() => {
				throw new ConfigError('missing storage backend');
			},
		],
		[
			'asynchronous',
			async () => {
				throw new ConfigError('missing storage backend');
			},
		],
	] as const)('exits on a %s configuration error without serving', async (_mode, fail) => {
		const harness = makeHarness(deps);
		harness.createDeps.mockImplementationOnce(fail);

		await expect(bootstrap(BASE_ENV, harness.overrides)).resolves.toBeUndefined();
		expect(harness.exit).toHaveBeenCalledWith(1);
		expect(harness.serveFn).not.toHaveBeenCalled();
		expect(console.error).toHaveBeenCalledWith(
			expect.stringContaining('Configuration error: missing storage backend'),
		);
	});

	it('exits before serving and redacts both sources of conflicting S3 credentials', async () => {
		const harness = makeHarness(deps);
		const env = {
			...BASE_ENV,
			MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY: 'private-inline-key',
			MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY_FILE: '/run/secrets/private-path',
		};
		await bootstrap(env, { ...harness.overrides, createDeps: undefined });
		expect(harness.exit).toHaveBeenCalledWith(1);
		expect(harness.serveFn).not.toHaveBeenCalled();
		const output = vi.mocked(console.error).mock.calls.flat().join(' ');
		expect(output).toContain('MARIMOHUB_STORAGE_S3_SECRET_ACCESS_KEY_FILE');
		expect(output).not.toContain('private-inline-key');
		expect(output).not.toContain('private-path');
	});

	it('awaits asynchronous dependency creation before serving', async () => {
		const harness = makeHarness(deps);
		harness.createDeps.mockImplementationOnce(async () => deps);

		await bootstrap(BASE_ENV, harness.overrides);

		expect(harness.serveFn).toHaveBeenCalledOnce();
	});

	it('exits on invalid server-owned environment without creating adapters', async () => {
		const harness = makeHarness(deps);

		await expect(
			bootstrap({ ...BASE_ENV, PORT: 'not-a-port' }, harness.overrides),
		).resolves.toBeUndefined();
		expect(harness.exit).toHaveBeenCalledWith(1);
		expect(harness.createDeps).not.toHaveBeenCalled();
		expect(harness.serveFn).not.toHaveBeenCalled();
	});

	it.each(['', '[::1]', '127.0.0.1:3000'])(
		'exits on MARIMOHUB_BIND_HOST=%j without creating adapters',
		async (value) => {
			const harness = makeHarness(deps);

			await expect(
				bootstrap({ ...BASE_ENV, MARIMOHUB_BIND_HOST: value }, harness.overrides),
			).resolves.toBeUndefined();
			expect(harness.exit).toHaveBeenCalledWith(1);
			expect(harness.createDeps).not.toHaveBeenCalled();
			expect(harness.serveFn).not.toHaveBeenCalled();
		},
	);

	it('can be drained with await using without exiting the process', async () => {
		const harness = makeHarness(deps);

		{
			await using handle = await bootstrap(BASE_ENV, harness.overrides);
			expect(handle?.server).toBe(harness.server);
		}

		expect(harness.close).toHaveBeenCalledOnce();
		expect(harness.exit).not.toHaveBeenCalled();
		expect(harness.signals.size).toBe(0);
	});
});
