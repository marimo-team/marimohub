/**
 * Manual instrumentation avoids module hooks, which do not work in the server bundle.
 * Standard OTEL_* variables control exporters and sampling.
 */
import { metrics as metricsApi } from '@opentelemetry/api';
import { logs as logsApi } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
	defaultResource,
	detectResources,
	envDetector,
	hostDetector,
	processDetector,
	resourceFromAttributes,
	serviceInstanceIdDetector,
} from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import type { IMetricReader, ViewOptions } from '@opentelemetry/sdk-metrics';
import {
	AggregationType,
	InstrumentType,
	MeterProvider,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { BackgroundSpanProcessor } from './backgroundSpanProcessor';
import { LoopSampler } from './loopSampler';
import { logEvent } from './log';

/**
 * @hono/otel advises buckets that stop at 10 s. Opening a session can wait for a
 * sandbox pod to start, so the upper buckets keep those requests out of +Inf.
 */
export const httpDurationView: ViewOptions = {
	instrumentName: 'http.server.request.duration',
	instrumentType: InstrumentType.HISTOGRAM,
	aggregation: {
		type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
		options: {
			boundaries: [
				0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60, 120, 180,
				300,
			],
		},
	},
};

export interface OtelHandle {
	/** True when the request middleware should create SERVER spans. */
	tracing: boolean;
	/** True when a global MeterProvider is registered and exporting. */
	metrics: boolean;
	/** True when a global LoggerProvider is registered and exporting stdout wide-events. */
	logs: boolean;
	/** Flush buffered telemetry and stop exporting. */
	shutdown(): Promise<void>;
}

function isSdkDisabled(env: Record<string, string | undefined>): boolean {
	return env.OTEL_SDK_DISABLED?.toLowerCase() === 'true';
}

export function isTracingEnabled(env: Record<string, string | undefined> = process.env): boolean {
	if (isSdkDisabled(env)) return false;
	// Only the OTLP exporter (the spec default) is implemented. Any other
	// OTEL_TRACES_EXPORTER selection disables tracing rather than silently
	// exporting somewhere the operator did not choose.
	if ((env.OTEL_TRACES_EXPORTER ?? 'otlp') !== 'otlp') return false;
	return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
}

/**
 * The exporter OTEL_METRICS_EXPORTER selects, or null when metrics are off.
 * `otlp` (the spec default) also needs an OTLP endpoint; `prometheus` is
 * pull-based and needs none. Unimplemented selections disable metrics.
 */
export function metricsExporter(
	env: Record<string, string | undefined> = process.env,
): 'otlp' | 'prometheus' | null {
	if (isSdkDisabled(env)) return null;
	const exporter = env.OTEL_METRICS_EXPORTER ?? 'otlp';
	if (exporter === 'prometheus') return 'prometheus';
	if (exporter !== 'otlp') return null;
	return env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ? 'otlp' : null;
}

/**
 * True when structured logs should ship over OTLP. Mirrors {@link isTracingEnabled}:
 * `otlp` is the spec default, so pointing the server at a collector exports the
 * stdout wide-events too; `OTEL_LOGS_EXPORTER=none` keeps traces/metrics without
 * logs, and any other (unimplemented) selection disables log export.
 */
export function isLogsEnabled(env: Record<string, string | undefined> = process.env): boolean {
	if (isSdkDisabled(env)) return false;
	if ((env.OTEL_LOGS_EXPORTER ?? 'otlp') !== 'otlp') return false;
	return Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT);
}

function envMillis(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

function otlpMetricReader(): PeriodicExportingMetricReader {
	// Only the full sdk-node reads these env vars. The reader rejects a timeout
	// longer than the interval, so clamp rather than crash boot.
	const interval = envMillis('OTEL_METRIC_EXPORT_INTERVAL', 60_000);
	return new PeriodicExportingMetricReader({
		exporter: new OTLPMetricExporter(),
		exportIntervalMillis: interval,
		exportTimeoutMillis: Math.min(envMillis('OTEL_METRIC_EXPORT_TIMEOUT', 30_000), interval),
	});
}

/** `||`, not `??`: an empty `MARIMOHUB_VERSION=` build arg still means an unversioned build. */
export function buildVersion(env: Record<string, string | undefined>): string {
	return env.MARIMOHUB_VERSION || 'dev';
}

/**
 * Reads OTEL_* from process.env — the exporters and resource detectors do their
 * own env reading, so an injectable env here would be misleading.
 */
export function startOtel(version: string): OtelHandle | null {
	const tracing = isTracingEnabled();
	const metricsKind = metricsExporter();
	const logsEnabled = isLogsEnabled();
	if (!tracing && !metricsKind && !logsEnabled) return null;

	// Merge envDetector last so explicit OTEL attributes override detected and build defaults.
	const resource = defaultResource()
		.merge(resourceFromAttributes({ 'service.name': 'marimohub', 'service.version': version }))
		.merge(
			detectResources({
				detectors: [hostDetector, processDetector, serviceInstanceIdDetector, envDetector],
			}),
		);

	const shutdowns: (() => Promise<void>)[] = [];

	if (tracing) {
		const provider = new NodeTracerProvider({
			resource,
			sampler: new LoopSampler(),
			spanProcessors: [
				new BackgroundSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter())),
			],
		});
		// Global tracer provider + AsyncLocalStorage context + W3C propagation.
		provider.register();
		shutdowns.push(() => provider.shutdown());
	}

	if (metricsKind) {
		const reader: IMetricReader =
			metricsKind === 'prometheus'
				? // Serves /metrics itself; reads OTEL_EXPORTER_PROMETHEUS_HOST/PORT
					// (default: all interfaces, :9464).
					new PrometheusExporter()
				: otlpMetricReader();
		const meterProvider = new MeterProvider({
			resource,
			readers: [reader],
			views: [httpDurationView, { ...httpDurationView, instrumentName: '*_seconds' }],
		});
		// Lights up the RED metrics the @hono/otel middleware records.
		metricsApi.setGlobalMeterProvider(meterProvider);
		shutdowns.push(() => meterProvider.shutdown());
	}

	if (logsEnabled) {
		const loggerProvider = new LoggerProvider({
			resource,
			processors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],
		});
		// Backs the api-logs facade `emitLogRecord` calls from every logEvent, so
		// stdout wide-events also land in the backend and survive the pod.
		logsApi.setGlobalLoggerProvider(loggerProvider);
		shutdowns.push(() => loggerProvider.shutdown());
	}

	const endpoint =
		process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ??
		process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ??
		process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ??
		process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
	logEvent({
		level: 'info',
		event: 'otel_started',
		'service.version': version,
		tracing,
		metrics: metricsKind ?? 'off',
		logs: logsEnabled,
		endpoint: endpoint ? URL.parse(endpoint)?.origin : undefined,
	});
	return {
		tracing,
		metrics: metricsKind !== null,
		logs: logsEnabled,
		shutdown: async () => {
			await Promise.allSettled(shutdowns.map((fn) => fn()));
		},
	};
}
