import {
	BrowserSource,
	BrowserWorkspaceManifest,
	BrowserWorkspacePath,
	WorkspaceSyncManifest,
} from '@marimo-hub/core/browser-workspace';
import { WORKSPACE_LIMITS } from '@marimo-hub/core/remote-workspace';
import { z } from 'zod';
import { createPortRpc } from './port-rpc';

export const BROWSER_PROTOCOL = 'marimo-hub-wasm-v3';
export const BROWSER_REQUEST_TIMEOUT_MS = 30_000;
const files = z
	.array(z.object({ path: BrowserWorkspacePath, bytes: z.instanceof(Uint8Array) }))
	.max(WORKSPACE_LIMITS.maxFiles)
	.refine(
		(entries) =>
			entries.every(({ bytes }) => bytes.length <= WORKSPACE_LIMITS.maxFileBytes) &&
			entries.reduce((sum, { bytes }) => sum + bytes.length, 0) <= WORKSPACE_LIMITS.maxTotalBytes,
	);

// Only the parent holds the hub revision. The worker exchanges bytes in place of upload paths.
const workspace = BrowserWorkspaceManifest.omit({ revision: true }).extend({ files });
export const WorkspaceChanges = WorkspaceSyncManifest.omit({ revision: true, code: true }).extend({
	files,
});
export type BrowserWorkspace = z.infer<typeof workspace>;
export type WorkspaceChanges = z.infer<typeof WorkspaceChanges>;
export const BrowserLaunch = z.object({
	protocol: z.literal(BROWSER_PROTOCOL),
	code: BrowserSource,
	workspace,
});

const revision = z.number().int().nonnegative();
const error = z.string().min(1).max(4096);
const status = z.discriminatedUnion('phase', [
	z.object({ phase: z.literal('ready') }),
	z.object({ phase: z.literal('dirty'), revision }),
	z.object({ phase: z.literal('acknowledged'), revision }),
	z.object({ phase: z.literal('error'), error }),
]);
const snapshot = z.object({ code: BrowserSource, revision, changes: WorkspaceChanges.optional() });
const command = z.enum(['save', 'download', 'archive']);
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
