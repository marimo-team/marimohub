import { weakMemo } from '@marimo-hub/core/cache';
import { readResponseBytes } from '@marimo-hub/core/response-body';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
	AlwaysOnSampler,
	BasicTracerProvider,
	NoopSpanProcessor,
	RandomIdGenerator,
} from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ApiDeps } from '@marimo-hub/api';

class TurnSpans extends NoopSpanProcessor {
	readonly spans: ReadableSpan[] = [];
	override onEnd(span: ReadableSpan) {
		this.spans.push(span);
	}
}

// Fan-out changes the resource and credentials, but all receivers should see the same trace.
const randomIds = new RandomIdGenerator();
const traceIdFor = weakMemo(() => randomIds.generateTraceId());
const spanIdFor = weakMemo(() => randomIds.generateSpanId());

export const exportChatTrace: NonNullable<ApiDeps['exportChatTrace']> = async (
	destination,
	batch,
) => {
	const collected = new TurnSpans();
	let current = batch.root;
	const provider = new BasicTracerProvider({
		idGenerator: {
			generateTraceId: () => traceIdFor(batch),
			generateSpanId: () => spanIdFor(current),
		},
		resource: resourceFromAttributes({ 'service.name': 'marimohub', ...destination.attributes }),
		sampler: new AlwaysOnSampler(),
		spanProcessors: [collected],
	});
	try {
		const tracer = provider.getTracer('marimohub.project-chat');
		let parent = ROOT_CONTEXT;
		for (const record of [batch.root, ...batch.children]) {
			current = record;
			const span = tracer.startSpan(
				`${record.operation} ${record.name}`,
				{
					kind: record.operation === 'chat' ? SpanKind.CLIENT : SpanKind.INTERNAL,
					startTime: record.start,
					attributes: {
						'gen_ai.agent.name': batch.root.attributes['gen_ai.agent.name'],
						'gen_ai.conversation.id': batch.root.attributes['gen_ai.conversation.id'],
						...record.attributes,
						'gen_ai.operation.name': record.operation,
					},
				},
				parent,
			);
			if (record === batch.root) parent = trace.setSpan(ROOT_CONTEXT, span);
			if (record.failed) span.setStatus({ code: SpanStatusCode.ERROR });
			span.end(record.end);
		}
		const bytes = ProtobufTraceSerializer.serializeRequest(collected.spans);
		if (!bytes) throw new Error('Trace serialization failed');
		const signal = AbortSignal.timeout(5000);
		const response = await fetch(destination.url, {
			method: 'POST',
			redirect: 'error',
			signal,
			headers: { ...destination.headers, 'content-type': 'application/x-protobuf' },
			body: new Uint8Array(bytes),
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new Error('OTLP export failed');
		}
		if (response.body) {
			const reply = await readResponseBytes(response, 64 * 1024, signal);
			const partial = ProtobufTraceSerializer.deserializeResponse(reply)?.partialSuccess;
			// Collectors can send an advisory message even when they accepted every span.
			if (partial?.rejectedSpans) throw new Error('OTLP receiver reported partial success');
		}
	} finally {
		await provider.shutdown();
	}
};
