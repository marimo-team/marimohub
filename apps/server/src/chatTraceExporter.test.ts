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

async function exportWithReply(response: Response) {
	using transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
	try {
		await exportChatTrace(collector, batch);
	} finally {
		expect(transport).toHaveBeenCalledExactlyOnceWith(
			collector.url,
			expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }),
		);
	}
}

const jsonHeaders = { 'content-type': 'application/json' };
const protobufHeaders = { 'content-type': 'application/x-protobuf' };
const httpFailure = /^OTLP export failed$/;
const partialFailure = /^OTLP receiver reported partial success$/;
const invalidReply = /^Invalid OTLP response$/;

it.each([201, 202, 206, 307, 401, 422, 429, 503])(
	'requires HTTP 200 for a JSON acknowledgement (got %i)',
	async (status) => {
		await expect(exportWithReply(Response.json({}, { status }))).rejects.toThrow(httpFailure);
	},
);

it.each([202, 206])('rejects HTTP %i even without a response body', async (status) => {
	await expect(exportWithReply(new Response(null, { status }))).rejects.toThrow(httpFailure);
});

it('requires HTTP 200 for a populated protobuf acknowledgement', async () => {
	const response = new Response(new Uint8Array([10, 0]), { status: 201, headers: protobufHeaders });
	await expect(exportWithReply(response)).rejects.toThrow(httpFailure);
});

it.each([undefined, protobufHeaders])(
	'handles protobuf partial success with headers %j',
	async (headers) => {
		// partial_success { rejected_spans: 0, error_message: "hint" }
		const warning = new Uint8Array([10, 8, 8, 0, 18, 4, 104, 105, 110, 116]);
		await expect(exportWithReply(new Response(warning, { headers }))).resolves.toBeUndefined();
		const rejected = new Uint8Array([10, 2, 8, 1]);
		await expect(exportWithReply(new Response(rejected, { headers }))).rejects.toThrow(
			partialFailure,
		);
	},
);

it.each([
	['no body', () => new Response(null, { status: 204 })],
	['empty 201 stream', () => new Response(new Uint8Array(), { status: 201 })],
	['empty stream', () => new Response(new Uint8Array())],
	['Weave JSON', () => Response.json({})],
	['JSON at the byte limit', () => new Response('{}'.padEnd(64 * 1024), { headers: jsonHeaders })],
] as const)('accepts a successful reply with %s', async (_name, response) => {
	await expect(exportWithReply(response())).resolves.toBeUndefined();
});

it.each([
	['application/x-protobuf', new Uint8Array([10, 2, 8])],
	['application/json', new Uint8Array([10, 0])],
	['application/problem+json', '{}'],
	['text/html', new Uint8Array([10, 0])],
] as const)('fails closed on an invalid or unsupported %s reply', async (contentType, reply) => {
	const response = new Response(reply, { headers: { 'content-type': contentType } });
	await expect(exportWithReply(response)).rejects.toThrow(invalidReply);
});

it.each([
	{},
	{ partialSuccess: null },
	{ partialSuccess: {} },
	{ partialSuccess: { rejectedSpans: null, errorMessage: null } },
	{ partialSuccess: { errorMessage: 'hint' } },
	{ partialSuccess: { rejectedSpans: 0 } },
	{ partialSuccess: { rejectedSpans: '0', errorMessage: 'hint', extra: 'ok' } },
	{ partialSuccess: {}, code: 0, message: 'OK' },
	{ partialSuccess: {}, errors: [] },
])('accepts an OTLP JSON acknowledgement %j', async (body) => {
	const response = Response.json(body, {
		headers: { 'content-type': 'Application/JSON; charset=utf-8' },
	});
	await expect(exportWithReply(response)).resolves.toBeUndefined();
});

it.each([1, '2', '9223372036854775807'])(
	'rejects OTLP JSON reporting %j rejected spans',
	async (rejectedSpans) => {
		const response = Response.json({
			partialSuccess: { rejectedSpans, errorMessage: 'private diagnostic', extra: 'ok' },
		});
		await expect(exportWithReply(response)).rejects.toThrow(partialFailure);
	},
);

it.each([
	'private diagnostic',
	'   ',
	'null',
	'[]',
	'{"error":"private diagnostic"}',
	'{"extra":"ok"}',
	'{"code":13,"message":"private diagnostic"}',
	'{"partial_success":{"rejected_spans":1}}',
	'{"partialSuccess":false}',
	'{"partialSuccess":null,"partial_success":{"rejected_spans":1}}',
	'{"partialSuccess":{"rejected_spans":1}}',
	'{"partialSuccess":{"rejectedSpans":"bad","extra":"ok"}}',
	'{"partialSuccess":{"errorMessage":42}}',
])('rejects malformed OTLP JSON without exposing the reply (%s)', async (body) => {
	await expect(exportWithReply(new Response(body, { headers: jsonHeaders }))).rejects.toThrow(
		invalidReply,
	);
});

it.each([-1, 0.5, '0x0', false, ''])(
	'rejects malformed rejectedSpans %j',
	async (rejectedSpans) => {
		const response = Response.json({ partialSuccess: { rejectedSpans } });
		await expect(exportWithReply(response)).rejects.toThrow(invalidReply);
	},
);

it('rejects invalid UTF-8 even inside a JSON warning', async () => {
	const body = Buffer.from('{"partialSuccess":{"errorMessage":"\u00ff"}}', 'latin1');
	await expect(exportWithReply(new Response(body, { headers: jsonHeaders }))).rejects.toThrow(
		invalidReply,
	);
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
				if (mode === 'oversized')
					controller.enqueue(new TextEncoder().encode('{}'.padEnd(64 * 1024 + 1)));
			},
			cancel: cancelled,
		});
		using transport = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(body, { headers: jsonHeaders }));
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
