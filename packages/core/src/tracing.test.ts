import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
	BasicTracerProvider,
	InMemorySpanExporter,
	SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
	createJobId,
	createNotebookId,
	createProjectId,
	createProposalId,
	createRunId,
	PreviewId,
} from './ids';
import type { UserId } from './ids';
import { createServices } from './services';
import { NotFoundError } from './errors';
import { MemoryBucket } from './testing/MemoryBucket';
import { traceContext, traced } from './tracing';
import { PreviewRecordSchema, previewKey } from './services/content/notebookPreviews';

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
	spanProcessors: [new SimpleSpanProcessor(exporter)],
});
trace.setGlobalTracerProvider(provider);
// traceContext() reads the ACTIVE span, which needs real context propagation.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

afterEach(() => exporter.reset());
afterAll(() => {
	trace.disable();
	context.disable();
});

class Fake {
	calls = 0;

	async fetch(id: string): Promise<string> {
		this.calls++;
		return `got:${id}`;
	}

	async explode(): Promise<never> {
		throw new Error('boom');
	}

	syncDouble(n: number): number {
		return n * 2;
	}

	async secretive(_bearer: string): Promise<void> {}
}

describe('traced', () => {
	it('wraps async methods in a span with allowlisted attributes', async () => {
		const svc = traced('Fake', new Fake(), { fetch: (id) => ({ 'test.id': id }) });
		await expect(svc.fetch('abc')).resolves.toBe('got:abc');

		const spans = exporter.getFinishedSpans();
		expect(spans).toHaveLength(1);
		expect(spans[0]?.name).toBe('Fake.fetch');
		expect(spans[0]?.attributes).toEqual({ 'test.id': 'abc' });
	});

	it('marks the span as an error on rejection and rethrows', async () => {
		const svc = traced('Fake', new Fake());
		await expect(svc.explode()).rejects.toThrow('boom');

		const spans = exporter.getFinishedSpans();
		expect(spans).toHaveLength(1);
		expect(spans[0]?.status.code).toBe(2); // SpanStatusCode.ERROR
		expect(spans[0]?.events.some((e) => e.name === 'exception')).toBe(true);
	});

	it('keeps sync methods sync', () => {
		const svc = traced('Fake', new Fake());
		expect(svc.syncDouble(21)).toBe(42);
		expect(exporter.getFinishedSpans()).toHaveLength(1);
	});

	it('still calls the method (and emits the span) when an extractor throws', async () => {
		const svc = traced('Fake', new Fake(), {
			fetch: () => {
				throw new Error('extractor bug');
			},
		});
		await expect(svc.fetch('abc')).resolves.toBe('got:abc');

		const spans = exporter.getFinishedSpans();
		expect(spans).toHaveLength(1);
		expect(spans[0]?.attributes).toEqual({});
	});

	it('records no attributes for methods without an extractor', async () => {
		const svc = traced('Fake', new Fake());
		await svc.secretive('mhub_pat_supersecret');

		const spans = exporter.getFinishedSpans();
		expect(spans[0]?.attributes).toEqual({});
	});

	it('preserves internal state access (`this` is the raw instance)', async () => {
		const raw = new Fake();
		const svc = traced('Fake', raw);
		await svc.fetch('x');
		expect(raw.calls).toBe(1);
	});

	it('invokes the current method after it is replaced on the target', async () => {
		const target = {
			async fetch(): Promise<string> {
				return 'original';
			},
		};
		const svc = traced('Fake', target);
		await expect(svc.fetch()).resolves.toBe('original');

		target.fetch = async () => 'replaced';
		expect(await target.fetch()).toBe('replaced');
		await expect(svc.fetch()).resolves.toBe('replaced');
	});
});

describe('createServices tracing option', () => {
	it('traces notebook moves with both project ids', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const source = createProjectId();
		const destination = createProjectId();
		const notebookId = createNotebookId();
		await expect(
			services.moves.move({
				source,
				destination,
				notebookId,
				actor: 'actor' as UserId,
				authorize: async () => {},
			}),
		).rejects.toThrow(NotFoundError);
		const spans = exporter.getFinishedSpans();
		const move = spans.find((span) => span.name === 'NotebookMoveService.move');
		expect(move?.status.code).toBe(2);
		expect(move?.attributes).toEqual({
			'marimohub.project_id': source,
			'marimohub.notebook_id': notebookId,
			'marimohub.destination_project_id': destination,
		});
		expect(spans.find((span) => span.name === 'Bucket.get')?.parentSpanContext?.spanId).toBe(
			move?.spanContext().spanId,
		);
	});

	it('spans service and bucket calls with id/key attributes when enabled', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		await services.identities.get('user-1' as UserId);

		const spans = exporter.getFinishedSpans();
		const names = spans.map((s) => s.name);
		expect(names).toContain('IdentityService.get');
		expect(names).toContain('Bucket.get');
		const service = spans.find((s) => s.name === 'IdentityService.get');
		expect(service?.attributes).toEqual({ 'marimohub.user_id': 'user-1' });
		const bucket = spans.find((s) => s.name === 'Bucket.get');
		expect(String(bucket?.attributes['bucket.key'])).toContain('user-1');
	});

	it('traces preview failures and their storage calls when enabled', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const pid = createProjectId();
		const nid = createNotebookId();
		const id = PreviewId.parse(`prev-${'a'.repeat(16)}`);
		await expect(services.previews.get(pid, nid, id)).rejects.toThrow(NotFoundError);
		const spans = exporter.getFinishedSpans();
		const preview = spans.find((span) => span.name === 'NotebookPreviewService.get');
		expect(preview?.status.code).toBe(2);
		expect(preview?.attributes).toEqual({
			'marimohub.project_id': pid,
			'marimohub.notebook_id': nid,
			'marimohub.preview_id': id,
			'bucket.key': previewKey(pid, nid, id),
		});
		expect(preview?.events.some((event) => event.name === 'exception')).toBe(true);
		expect(spans.find((span) => span.name === 'Bucket.get')?.parentSpanContext?.spanId).toBe(
			preview?.spanContext().spanId,
		);
	});
	it('does not record an exception for an optional missing project', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const pid = createProjectId();
		await expect(services.projects.findProject(pid)).resolves.toBeNull();
		const spans = exporter.getFinishedSpans();
		expect(spans.find((span) => span.name === 'ProjectService.findProject')?.attributes).toEqual({
			'marimohub.project_id': pid,
		});
		expect(
			spans.every((span) => span.status.code !== SpanStatusCode.ERROR && span.events.length === 0),
		).toBe(true);
		await expect(services.projects.getProject(pid)).rejects.toThrow(NotFoundError);
	});

	it('identifies preview worker records without tracing source names or request fingerprints', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const record = PreviewRecordSchema.parse({
			schema_version: 1,
			id: PreviewId.parse(`prev-${'a'.repeat(16)}`),
			project_id: createProjectId(),
			notebook_id: createNotebookId(),
			name: 'private title',
			source: { type: 'branch', branch: 'private-branch' },
			repository: 'private/repo',
			root_path: '',
			entry_notebook: 'notebook.py',
			expires_at: new Date().toISOString(),
			created_by: 'user',
			created_at: new Date().toISOString(),
			request_fingerprint: 'secret fingerprint',
			state: 'deleted',
			preparation: 'pending',
			revisions: [],
		});
		await services.previews.prepare(record);
		const span = exporter
			.getFinishedSpans()
			.find((span) => span.name === 'NotebookPreviewService.prepare');
		expect(span?.attributes).toEqual({
			'marimohub.project_id': record.project_id,
			'marimohub.notebook_id': record.notebook_id,
			'marimohub.preview_id': record.id,
			'bucket.key': previewKey(record.project_id, record.notebook_id, record.id),
		});
	});

	it('leaves everything unwrapped by default', async () => {
		const services = createServices(new MemoryBucket());
		await services.identities.get('user-1' as UserId);
		await services.runtimeInspection.inspect();
		expect(exporter.getFinishedSpans()).toHaveLength(0);
	});

	it('parents runtime scans under inspection spans and traces cache hits without rescanning', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		await services.catalog.initialize('admin' as UserId);
		exporter.reset();

		const snapshot = await services.runtimeInspection.inspect();
		const spans = exporter.getFinishedSpans();
		const inspection = spans.find((span) => span.name === 'RuntimeInspectionService.inspect');
		expect(inspection).toBeDefined();
		for (const name of ['SessionService.inspectSessions', 'CatalogService.getCurrentSnapshot']) {
			const child = spans.find((span) => span.name === name);
			expect(child?.parentSpanContext?.spanId).toBe(inspection?.spanContext().spanId);
		}

		exporter.reset();
		expect(await services.runtimeInspection.inspect()).toBe(snapshot);
		expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
			'RuntimeInspectionService.inspect',
		]);
	});

	it('identifies proposals on lookup and publication spans', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const projectId = createProjectId();
		const notebookId = createNotebookId();
		const proposalId = createProposalId();

		await expect(
			services.proposals.getProposal(projectId, notebookId, proposalId),
		).rejects.toThrow();
		await expect(
			services.proposals.getReusableProposal(projectId, notebookId, proposalId),
		).rejects.toThrow();
		await expect(
			services.proposals.publishChangeRequest({
				projectId,
				notebookId,
				proposalId,
				publisher: { provider: 'github', openChangeRequest: vi.fn() },
				title: 'Publish proposal',
				body: '',
			}),
		).rejects.toThrow();

		for (const name of [
			'NotebookProposalService.getProposal',
			'NotebookProposalService.getReusableProposal',
			'NotebookProposalService.publishChangeRequest',
		]) {
			const span = exporter.getFinishedSpans().find((candidate) => candidate.name === name);
			expect(span?.attributes).toMatchObject({
				'marimohub.project_id': projectId,
				'marimohub.notebook_id': notebookId,
				'marimohub.proposal_id': proposalId,
			});
		}
	});

	it('identifies jobs and runs on service spans', async () => {
		const services = createServices(new MemoryBucket(), undefined, { tracing: true });
		const projectId = createProjectId();
		const notebookId = createNotebookId();
		const jobId = createJobId();
		const runId = createRunId();

		await expect(services.jobs.listJobsPage(projectId, notebookId, 10)).resolves.toEqual({
			items: [],
			next: null,
		});
		await expect(services.jobs.getJob(projectId, notebookId, jobId)).rejects.toThrow();
		await expect(services.jobRuns.getRun(projectId, notebookId, jobId, runId)).rejects.toThrow();

		const spans = exporter.getFinishedSpans();
		expect(
			spans.find((span) => span.name === 'JobsService.listJobsPage')?.attributes,
		).toMatchObject({
			'marimohub.project_id': projectId,
			'marimohub.notebook_id': notebookId,
		});
		expect(spans.find((span) => span.name === 'JobsService.getJob')?.attributes).toMatchObject({
			'marimohub.project_id': projectId,
			'marimohub.notebook_id': notebookId,
			'marimohub.job_id': jobId,
		});
		expect(spans.find((span) => span.name === 'JobRunService.getRun')?.attributes).toMatchObject({
			'marimohub.project_id': projectId,
			'marimohub.notebook_id': notebookId,
			'marimohub.job_id': jobId,
			'marimohub.run_id': runId,
		});
	});
});

describe('traceContext', () => {
	it('is undefined outside any span', () => {
		expect(traceContext()).toBeUndefined();
	});

	it('returns the active span ids', () => {
		provider.getTracer('test').startActiveSpan('op', (span) => {
			expect(traceContext()).toEqual({
				trace_id: span.spanContext().traceId,
				span_id: span.spanContext().spanId,
			});
			span.end();
		});
	});
});
