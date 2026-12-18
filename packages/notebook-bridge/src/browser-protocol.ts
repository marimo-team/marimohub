import { z } from 'zod';
import { createPortRpc } from './port-rpc';

export const BROWSER_PROTOCOL = 'marimo-hub-wasm-v1';
export const BROWSER_REQUEST_TIMEOUT_MS = 30_000;
const MAX_SOURCE_BYTES = 2_000_000;
export const BrowserSource = z
	.string()
	.max(MAX_SOURCE_BYTES)
	.refine((code) => new TextEncoder().encode(code).length <= MAX_SOURCE_BYTES);
export const BrowserLaunch = z.object({
	protocol: z.literal(BROWSER_PROTOCOL),
	code: BrowserSource,
});

const revision = z.number().int().nonnegative();
const error = z.string().min(1).max(4096);
const status = z.discriminatedUnion('phase', [
	z.object({ phase: z.literal('ready') }),
	z.object({ phase: z.literal('dirty'), revision }),
	z.object({ phase: z.literal('error'), error }),
]);
const snapshot = z.object({ code: BrowserSource, revision });
const command = z.enum(['save', 'download']);
const result = z.union([
	z.strictObject({ error }),
	z.strictObject({ ok: z.literal(true), revision: revision.optional() }),
]);
export type BrowserCommand = z.infer<typeof command>;
export type BrowserResult = z.infer<typeof result>;
export interface BrowserHost {
	status(state: z.infer<typeof status>): void;
	save(source: z.infer<typeof snapshot>): Promise<BrowserResult>;
}
export interface BrowserEditor {
	flush(command: BrowserCommand): Promise<BrowserResult>;
}

// Only the launch transfers a port. Each direction accepts a closed set of methods.
const id = z.string().min(1).max(128);
const response = z.object({ t: z.literal('s'), i: id, r: result });
const hostPacket = z.union([
	response,
	z.object({ t: z.literal('q'), m: z.literal('status'), a: z.tuple([status]) }),
	z.object({ t: z.literal('q'), i: id, m: z.literal('save'), a: z.tuple([snapshot]) }),
]);
const editorPacket = z.union([
	response,
	z.object({ t: z.literal('q'), i: id, m: z.literal('flush'), a: z.tuple([command]) }),
]);
export function connectBrowserHost(port: MessagePort, handlers: BrowserHost) {
	return createPortRpc<BrowserEditor, BrowserHost>(port, handlers, {
		timeout: BROWSER_REQUEST_TIMEOUT_MS,
		decode: (data) => hostPacket.safeParse(data).data,
	});
}
export function connectBrowserEditor(port: MessagePort, handlers: BrowserEditor) {
	return createPortRpc<BrowserHost, BrowserEditor>(port, handlers, {
		timeout: BROWSER_REQUEST_TIMEOUT_MS - 5000,
		decode: (data) => editorPacket.safeParse(data).data,
	});
}
