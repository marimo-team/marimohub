/** A `text/event-stream` response whose events the test sends one at a time. */
export function eventStreamResponse() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({ start: (value) => (controller = value) });
	return {
		response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
		send(event: string, data: unknown) {
			controller.enqueue(
				new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
			);
		},
		close: () => controller.close(),
	};
}
