import {
	AggregationTemporality,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import type { MetricData } from '@opentelemetry/sdk-metrics';
import { describe, expect, it, vi } from 'vitest';
import { launchNotebookSession } from '@marimo-hub/api';
import { makeTestDeps, createInitializedBucket } from '@marimo-hub/api/testing';
import { ACTOR, makeFakeSandbox, fakeComputeFrom } from '@marimo-hub/core/testing';
import type { Metrics } from '@marimo-hub/core';
import { fanoutMetrics, OtelMetrics, WideEventMetrics } from './metrics';

describe('WideEventMetrics', () => {
	it('accumulates repeated increments', () => {
		const metrics = new WideEventMetrics();
		metrics.increment('cas_conflicts');
		metrics.increment('cas_conflicts', 2);
		expect(metrics.collect()).toMatchObject({ 'counter.cas_conflicts': 3 });
	});

	it('keeps only the latest gauge value', () => {
		const metrics = new WideEventMetrics();
		metrics.gauge('live_sessions', 5);
		metrics.gauge('live_sessions', 8);
		expect(metrics.collect()).toMatchObject({ 'gauge.live_sessions': 8 });
	});

	it('summarizes histogram observations', () => {
		const metrics = new WideEventMetrics();
		metrics.histogram('object_browser.latency_ms', 4);
		metrics.histogram('object_browser.latency_ms', 10);
		expect(metrics.collect()).toMatchObject({
			'histogram.object_browser.latency_ms.count': 2,
			'histogram.object_browser.latency_ms.sum': 14,
			'histogram.object_browser.latency_ms.max': 10,
		});
	});

	it('flattens counters and gauges under prefixed keys', () => {
		const metrics = new WideEventMetrics();
		metrics.increment('a');
		metrics.gauge('b', 1);
		expect(metrics.collect()).toEqual({ 'counter.a': 1, 'gauge.b': 1 });
	});
});

async function collect(
	provider: MeterProvider,
	exporter: InMemoryMetricExporter,
): Promise<Map<string, MetricData>> {
	await provider.forceFlush();
	const metrics = exporter
		.getMetrics()
		.flatMap((rm) => rm.scopeMetrics)
		.flatMap((sm) => sm.metrics);
	return new Map(metrics.map((m) => [m.descriptor.name, m]));
}

describe('OtelMetrics', () => {
	function setup() {
		const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
		const provider = new MeterProvider({
			readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })],
		});
		return { exporter, provider, metrics: new OtelMetrics(provider) };
	}

	it('exports one provision and two logical starts for a cold launch followed by reuse', async () => {
		const { exporter, provider, metrics } = setup();
		try {
			const deps = makeTestDeps(await createInitializedBucket(), {
				compute: fakeComputeFrom(makeFakeSandbox().instance),
			});
			deps.metrics = metrics;
			const project = await deps.services.projects.createProject(
				{ name: 'Example', description: '' },
				ACTOR,
			);
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Example', description: '', code: 'import marimo' },
				ACTOR,
			);
			for (const reused of [false, true]) {
				const receipt = await launchNotebookSession({
					deps,
					pid: project.id,
					nid: notebook.id,
					body: undefined,
					user: { id: ACTOR, email: 'user@example.com', credential: { kind: 'development' } },
					request: {
						method: 'POST',
						path: '/private-path',
						hostname: 'localhost',
						appBaseUrl: 'http://localhost',
					},
				});
				expect((await receipt.completion).reused).toBe(reused);
			}
			const data = await collect(provider, exporter);
			expect(data.get('sessions.start')?.dataPoints.map((p) => [p.attributes, p.value])).toEqual(
				['cold', 'reuse'].map((path) => [{ mode: 'edit', outcome: 'success', path }, 1]),
			);
			expect(data.get('sandbox.provision')?.dataPoints).toHaveLength(1);
			expect(
				data.get('sandbox.startup_phase_seconds')?.dataPoints.map((p) => p.attributes.phase),
			).toEqual(['allocating', 'workspace', 'starting']);
			expect(data.get('sessions.ready_seconds')?.dataPoints).toHaveLength(2);
			for (const name of [
				'sessions.admission',
				'sessions.start',
				'sessions.ready_seconds',
				'sandbox.provision',
				'sandbox.provision_seconds',
				'sandbox.startup_phase_seconds',
			]) {
				const labels = JSON.stringify(data.get(name)?.dataPoints.map((point) => point.attributes));
				for (const secret of [ACTOR, project.id, notebook.id, 'private-path'])
					expect(labels).not.toContain(secret);
			}
		} finally {
			await provider.shutdown();
		}
	});

	it('accumulates counters per name with tags', async () => {
		const { exporter, provider, metrics } = setup();
		metrics.increment('catalog.cas.conflict');
		metrics.increment('catalog.cas.conflict', 2);
		metrics.increment('sessions.reaped', 3, { reason: 'expired' });

		const byName = await collect(provider, exporter);
		expect(byName.get('catalog.cas.conflict')?.dataPoints[0]?.value).toBe(3);
		const reaped = byName.get('sessions.reaped')?.dataPoints[0];
		expect(reaped?.value).toBe(3);
		expect(reaped?.attributes).toEqual({ reason: 'expired' });
		await provider.shutdown();
	});

	it('records the latest gauge value', async () => {
		const { exporter, provider, metrics } = setup();
		metrics.gauge('sessions.live', 5);
		metrics.gauge('sessions.live', 2);

		const byName = await collect(provider, exporter);
		expect(byName.get('sessions.live')?.dataPoints[0]?.value).toBe(2);
		await provider.shutdown();
	});

	it('records histogram distributions with tags', async () => {
		const { exporter, provider, metrics } = setup();
		metrics.histogram('object_browser.s3.latency_ms', 12, { operation: 'list_objects' });
		metrics.histogram('object_browser.s3.latency_ms', 20, { operation: 'list_objects' });

		const byName = await collect(provider, exporter);
		const point = byName.get('object_browser.s3.latency_ms')?.dataPoints[0];
		expect(point?.attributes).toEqual({ operation: 'list_objects' });
		expect(point?.value).toMatchObject({ count: 2, sum: 32 });
		await provider.shutdown();
	});
});

describe('fanoutMetrics', () => {
	it('omits histogram support when no target implements it', () => {
		const target: Metrics = { increment: vi.fn(), gauge: vi.fn() };

		expect(fanoutMetrics(target).histogram).toBeUndefined();
	});

	it('forwards every call to all targets', () => {
		const target: Metrics = { increment: vi.fn(), gauge: vi.fn() };
		const wide = new WideEventMetrics();
		const fan = fanoutMetrics(target, wide);

		fan.increment('catalog.cas.conflict', 2, { source: 'test' });
		fan.gauge('sessions.live', 7);
		fan.histogram?.('object_browser.latency_ms', 12, { operation: 'list_objects' });

		expect(target.increment).toHaveBeenCalledWith('catalog.cas.conflict', 2, { source: 'test' });
		expect(target.gauge).toHaveBeenCalledWith('sessions.live', 7, undefined);
		expect(wide.collect()).toEqual({
			'counter.catalog.cas.conflict{"source":"test"}': 2,
			'gauge.sessions.live': 7,
			'histogram.object_browser.latency_ms{"operation":"list_objects"}.count': 1,
			'histogram.object_browser.latency_ms{"operation":"list_objects"}.max': 12,
			'histogram.object_browser.latency_ms{"operation":"list_objects"}.sum': 12,
		});
	});
});

it('keeps distinct label sets for counters, gauges, and histograms', () => {
	const metrics = new WideEventMetrics();
	for (const label of ['audit', 'teardown']) {
		metrics.increment('background.failed', 1, { label, retry: false });
		metrics.increment('background.failed', 2, { retry: false, label });
		metrics.gauge('background.in_flight', 2, { label });
		metrics.gauge('background.in_flight', 0, { label });
		metrics.histogram('background.duration_ms', 5, { label });
	}
	const values = metrics.collect();
	expect(Object.keys(values)).toHaveLength(10);
	for (const label of ['audit', 'teardown']) {
		expect(values[`counter.background.failed{"label":"${label}","retry":false}`]).toBe(3);
		expect(values[`gauge.background.in_flight{"label":"${label}"}`]).toBe(0);
		expect(values[`histogram.background.duration_ms{"label":"${label}"}.sum`]).toBe(5);
	}
});

it('bounds labeled series and reports dropped samples while updating admitted series', () => {
	const metrics = new WideEventMetrics();
	for (let i = 0; i < 2049; i++) metrics.gauge('app_pool.visits', 1, { notebook_id: i });
	metrics.gauge('app_pool.visits', 0, { notebook_id: 0 });
	const values = metrics.collect();
	expect(Object.keys(values)).toHaveLength(2049);
	expect(values['counter.metrics.dropped_samples']).toBe(1);
	expect(values['gauge.app_pool.visits{"notebook_id":0}']).toBe(0);
});

it.each(['counter', 'gauge', 'histogram'] as const)(
	'limits %s series per metric name without suppressing unrelated signals',
	(kind) => {
		const metrics = new WideEventMetrics();
		const record = {
			counter: metrics.increment.bind(metrics),
			gauge: metrics.gauge.bind(metrics),
			histogram: metrics.histogram.bind(metrics),
		}[kind];
		for (let i = 0; i < 2048; i++) record('busy', 1, { notebook_id: i });
		record('busy', 10, { notebook_id: 2048 });
		record('busy', 2, { notebook_id: 0 });
		record('critical', 3);
		record('critical', 4, { label: 'teardown' });
		record('another', 5);

		const values = metrics.collect();
		expect(values['counter.metrics.dropped_samples']).toBe(1);
		const retained = `${kind}.busy{"notebook_id":0}`;
		const dropped = `${kind}.busy{"notebook_id":2048}`;
		if (kind === 'histogram') {
			expect(values).toMatchObject({
				[`${retained}.count`]: 2,
				[`${retained}.sum`]: 3,
				[`${retained}.max`]: 2,
				'histogram.critical.count': 1,
				'histogram.critical.sum': 3,
				'histogram.critical{"label":"teardown"}.sum': 4,
				'histogram.another.sum': 5,
			});
			expect(values[`${dropped}.count`]).toBeUndefined();
			expect(Object.keys(values)).toHaveLength(2051 * 3 + 1);
		} else {
			expect(values).toMatchObject({
				[retained]: kind === 'counter' ? 3 : 2,
				[`${kind}.critical`]: 3,
				[`${kind}.critical{"label":"teardown"}`]: 4,
				[`${kind}.another`]: 5,
			});
			expect(values[dropped]).toBeUndefined();
			expect(Object.keys(values)).toHaveLength(2052);
		}
	},
);
