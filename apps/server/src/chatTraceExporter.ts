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
import { z } from 'zod';

const partialSuccess = z.object({
	rejectedSpans: z.union([z.int().nonnegative(), z.string().regex(/^(0|[1-9]\d*)$/)]).nullish(),
	errorMessage: z.string().nullish(),
	// Don't silently discard a rejection as an unknown extension.
	rejected_spans: z.never().optional(),
});

const jsonTraceResponse = z
	.looseObject({ partialSuccess: partialSuccess.nullish(), partial_success: z.never().optional() })
	.refine((reply) => Object.keys(reply).length === 0 || Object.hasOwn(reply, 'partialSuccess'));

function rejectedSpans(reply: Uint8Array, contentType: string | null) {
	const mediaType = contentType?.split(';', 1)[0].trim().toLowerCase();
	try {
		// Self-hosted Weave can acknowledge a protobuf request with JSON.
		if (mediaType === 'application/json') {
			const json = new TextDecoder('utf-8', { fatal: true }).decode(reply);
			return Number(jsonTraceResponse.parse(JSON.parse(json)).partialSuccess?.rejectedSpans ?? 0);
		}
		if (
			!mediaType ||
			mediaType === 'application/x-protobuf' ||
			mediaType === 'application/protobuf' ||
			mediaType === 'application/octet-stream'
		) {
			return ProtobufTraceSerializer.deserializeResponse(reply)?.partialSuccess?.rejectedSpans ?? 0;
		}
	} catch {
		// Parser errors can include private collector diagnostics.
	}
	throw new Error('Invalid OTLP response');
}

class TurnSpans extends NoopSpanProcessor {
	readonly spans: ReadableSpan[] = [];
	override onEnd(span: ReadableSpan) {
		this.spans.push(span);
	}
}

// Fan-out changes the resource and credentials, but all receivers should see the same trace.
const randomIds = new RandomIdGenerator();
const spanIdFor = weakMemo(() => randomIds.generateSpanId());

export const exportChatTrace: NonNullable<ApiDeps['exportChatTrace']> = async (
	destination,
	batch,
) => {
	const collected = new TurnSpans();
	let current = batch.root;
	const provider = new BasicTracerProvider({
		idGenerator: {
			generateTraceId: () => batch.traceId,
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
		// Accepted and Partial Content don't confirm delivery, even with an empty body.
		if (!response.ok || response.status === 202 || response.status === 206) {
			void response.body?.cancel().catch(() => {});
			throw new Error('OTLP export failed');
		}
		if (!response.body) return;
		const reply = await readResponseBytes(response, 64 * 1024, signal);
		if (reply.length === 0) return;
		if (response.status !== 200) throw new Error('OTLP export failed');
		// Collectors can send an advisory message even when they accepted every span.
		if (rejectedSpans(reply, response.headers.get('content-type')) !== 0)
			throw new Error('OTLP receiver reported partial success');
	} finally {
		await provider.shutdown();
	}
};
