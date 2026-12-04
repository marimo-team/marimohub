import { z } from 'zod';
import { MAX_PATH_LENGTH, validNotebookPath } from './path';

export const NAMESPACE = 'marimohub.notebook-bridge';
export const VERSION = { major: 1, minor: 3 } as const;
export const VIEW_CAPABILITY = 'editor-view.v1';
export const EditorView = z.enum(['edit', 'present']);
export type EditorView = z.infer<typeof EditorView>;
export const PATH_CAPABILITY = 'location-path.v1';
export const NAVIGATION_CAPABILITY = 'app-navigation.v1';
export const QUERY_CAPABILITY = 'query-params.v1';
export const HANDSHAKE_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 5_000;
export const UPDATE_INTERVAL_MS = 100;
export const MAX_QUERY_BYTES = 64 * 1024;
const identifier = z.string().min(1).max(128);
const version = z.object({
	major: z.number().int().nonnegative(),
	minor: z.number().int().nonnegative(),
});
const capabilities = z.array(z.string().max(128)).max(32);
const base = { namespace: z.literal(NAMESPACE), version, capabilities };
export const Ready = z.object({ ...base, kind: z.literal('ready'), documentId: identifier });
export const Connect = z.object({
	...base,
	kind: z.literal('connect'),
	documentId: identifier,
	connectionId: identifier,
	appBaseUrl: z.string().max(8192).optional(),
	sandboxBasePath: z.string().max(8192).optional(),
	excludedKeys: z.array(z.string().max(MAX_QUERY_BYTES)).max(256),
});
export const Probe = z.object({ namespace: z.literal(NAMESPACE), kind: z.literal('probe') });
export const QuerySnapshot = z
	.object({
		revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
		path: z.string().max(MAX_PATH_LENGTH).refine(validNotebookPath).optional(),
		entries: z
			.array(z.tuple([z.string().max(MAX_QUERY_BYTES), z.string().max(MAX_QUERY_BYTES)]))
			.max(256),
	})
	.refine(({ entries }) => new URLSearchParams(entries).toString().length <= MAX_QUERY_BYTES);
export const AppNavigation = z
	.object({
		// Keep the slug grammar aligned with core's DeepLinkSlugSchema.
		slug: z
			.string()
			.min(1)
			.max(63)
			.regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?![\s\S])/),
		entries: QuerySnapshot.shape.entries,
		hash: z
			.string()
			.max(8192)
			// eslint-disable-next-line no-control-regex -- Reject URL controls before constructing a navigation target.
			.regex(/^(?:#[^\u0000-\u0020\u007f]*)?(?![\s\S])/),
	})
	.refine(({ entries }) => new URLSearchParams(entries).toString().length <= MAX_QUERY_BYTES);
export type AppNavigation = z.infer<typeof AppNavigation>;
export type QuerySnapshot = z.infer<typeof QuerySnapshot>;
export const QueryResult = z.object({ applied: z.boolean() });
export type QueryResult = z.infer<typeof QueryResult>;
export interface HostApi {
	reportView(view: EditorView | null): QueryResult;
	replaceQuery(snapshot: QuerySnapshot): QueryResult;
	navigateApp(destination: AppNavigation): QueryResult;
}
export interface NotebookApi {
	connected(): { ready: true };
	setView(view: EditorView): Promise<QueryResult>;
}
export const ConnectedResult = z.object({ ready: z.literal(true) });

export type BridgeStatus = 'connecting' | 'connected' | 'unavailable' | 'disposed';
export interface BridgeHandle {
	readonly status: BridgeStatus;
	dispose(): void;
}
export interface StatusOptions {
	onStatus?: (status: BridgeStatus) => void;
}

export function compatible(peer: { version: { major: number }; capabilities: string[] }): boolean {
	return peer.version.major === VERSION.major && peer.capabilities.includes(QUERY_CAPABILITY);
}

export function exactOrigin(value: string): string {
	const url = new URL(value);
	if (!['http:', 'https:'].includes(url.protocol) || url.origin !== value)
		throw new Error('Expected an HTTP(S) origin');
	return url.origin;
}

export function randomIdentifier(crypto: Pick<Crypto, 'getRandomValues'>): string {
	// getRandomValues also works on HTTP deployments where randomUUID is unavailable.
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, '0'),
	).join('');
}
