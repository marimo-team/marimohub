import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { parse } from 'protobufjs';
import { expect, it, vi } from 'vitest';
import type { ApiDeps } from '@marimo-hub/api';
import { exportChatTrace } from './chatTraceExporter';

// Decode the OTLP wire fields independently of the production serializer.
const request = parse(`
	message Value { optional string string_value = 1; }
	message Attribute { optional string key = 1; optional Value value = 2; }
	message Resource { repeated Attribute attributes = 1; }
	message Span { optional bytes trace_id = 1; optional bytes span_id = 2; optional bytes parent_span_id = 4; optional string name = 5; repeated Attribute attributes = 9; }
	message ScopeSpans { repeated Span spans = 2; }
	message ResourceSpans { optional Resource resource = 1; repeated ScopeSpans scope_spans = 2; }
	message Request { repeated ResourceSpans resource_spans = 1; }
`).root.lookupType('Request');

const inputMessages = JSON.stringify([
	{ role: 'user', parts: [{ type: 'text', content: '日本語\n“quoted”' }] },
]);

const batch: Parameters<NonNullable<ApiDeps['exportChatTrace']>>[1] = {
	traceId: '1234567890abcdef1234567890abcdef',
	root: {
		operation: 'invoke_agent',
		name: 'agent',
		start: 1000,
		end: 1010,
		attributes: { 'gen_ai.conversation.id': 'conversation' },
	},
	children: [
		{
			operation: 'chat',
			name: 'model',
			start: 1001,
			end: 1009,
			attributes: { 'gen_ai.input.messages': inputMessages },
		},
	],
};

const collector = { url: 'https://collector.example', headers: {}, attributes: {} };

async function listen(server: Server) {
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing listener address');
	return `http://127.0.0.1:${address.port}/v1/traces`;
}

it('posts independent protobuf batches with project-specific authentication and parent IDs', async () => {
	const received = new Map<string, { body: Buffer; contentType: string | undefined }>();
	await using server = createServer(async (req, res) => {
		received.set(req.headers.authorization ?? '', {
			body: await buffer(req),
			contentType: req.headers['content-type'],
		});
		res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
	});
	const url = await listen(server);
	await Promise.all(
		['alpha', 'beta'].map((project) =>
			exportChatTrace(
				{
					url,
					headers: { Authorization: project },
					attributes: { 'wandb.project': project },
				},
				batch,
			),
		),
	);
	const traceIds = new Set<string>();
	for (const project of ['alpha', 'beta']) {
		const payload = received.get(project)!;
		expect(payload.contentType).toBe('application/x-protobuf');
		const decoded = request.decode(payload.body).toJSON();
		expect(decoded).toMatchObject({
			resourceSpans: [
				{
					resource: {
						attributes: expect.arrayContaining([
							{ key: 'wandb.project', value: { stringValue: project } },
						]),
					},
					scopeSpans: [{ spans: [{ name: 'invoke_agent agent' }, { name: 'chat model' }] }],
				},
			],
		});
		const [root, child] = decoded.resourceSpans[0].scopeSpans[0].spans;
		traceIds.add(root.traceId);
		expect(Buffer.from(root.traceId, 'base64').toString('hex')).toBe(batch.traceId);
		expect(root.parentSpanId).toBeUndefined();
		expect(child.attributes).toContainEqual({
			key: 'gen_ai.input.messages',
			value: { stringValue: inputMessages },
		});
		expect(child.traceId).toBe(root.traceId);
		expect(child.parentSpanId).toBe(root.spanId);
	}
	expect(traceIds.size).toBe(1);
});

it.each([401, 429, 503, 307, 200])(
	'rejects export failure or partial success (%i)',
	async (status) => {
		using transport = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(new Uint8Array([10, 2, 8, 1]), { status }));
		await expect(exportChatTrace(collector, batch)).rejects.toThrow();
		expect(transport).toHaveBeenCalledWith(
			'https://collector.example',
			expect.objectContaining({
				redirect: 'error',
				signal: expect.any(AbortSignal),
			}),
		);
	},
);

it('accepts a collector warning when every span was accepted', async () => {
	// partial_success { rejected_spans: 0, error_message: "hint" }
	const reply = new Uint8Array([10, 8, 8, 0, 18, 4, 104, 105, 110, 116]);
	using transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(reply));
	await expect(exportChatTrace(collector, batch)).resolves.toBeUndefined();
	expect(transport).toHaveBeenCalledOnce();
});

it.each(['stalled', 'oversized'] as const)(
	'cancels a %s collector response without retrying',
	async (mode) => {
		const deadline = new AbortController();
		using timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
		const cancelled = vi.fn();
		const reading = Promise.withResolvers<void>();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				reading.resolve();
				if (mode === 'oversized') controller.enqueue(new Uint8Array(64 * 1024 + 1));
			},
			cancel: cancelled,
		});
		using transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
		const failed = expect(exportChatTrace(collector, batch)).rejects.toThrow(
			mode === 'oversized' ? /byte limit/ : /deadline/,
		);
		await reading.promise;
		if (mode === 'stalled') deadline.abort(new Error('deadline'));
		await failed;
		expect(timeout).toHaveBeenCalledWith(5000);
		expect(cancelled).toHaveBeenCalledOnce();
		expect(transport).toHaveBeenCalledOnce();
	},
);

it('never forwards a collector credential to a redirect target', async () => {
	const paths: string[] = [];
	await using server = createServer((req, res) => {
		paths.push(req.url ?? '');
		if (req.url === '/v1/traces') res.writeHead(307, { location: '/other' }).end();
		else res.writeHead(200).end();
	});
	const url = await listen(server);
	await expect(
		exportChatTrace(
			{
				url,
				headers: { 'wandb-api-key': 'test-key' },
				attributes: {},
			},
			batch,
		),
	).rejects.toThrow();
	expect(paths).toEqual(['/v1/traces']);
});
