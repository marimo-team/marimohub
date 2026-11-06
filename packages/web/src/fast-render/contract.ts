// Hub preview contract, not a published marimo API. See development_docs/fast-renders.md.
// TODO(marimo): implement host mount and native bootstrap/attachment behind this adapter.
export interface FastRenderEditor {
	attachRuntime(input: { url: string; signal: AbortSignal }): Promise<void>;
	dispose(): void;
}

export interface FastRenderAdapter {
	version: 1;
	mount(input: {
		element: HTMLElement;
		host: { url: string; notebookId: string };
		readOnly: true;
		signal: AbortSignal;
	}): Promise<FastRenderEditor>;
}

export type RenderCommand =
	| { type: 'mount'; moduleUrl: string; notebookId: string }
	| { type: 'attach'; url: string; generation: number }
	| { type: 'dispose' };
export type RenderStatus =
	| { type: 'mounted' }
	| { type: 'live'; generation: number }
	| { type: 'failed' };

export function sameOriginUrl(value: string, base: string): string {
	const url = new URL(value, base);
	if (url.origin !== new URL(base).origin || url.username || url.password)
		throw new Error('Fast renders require a same-origin URL');
	return url.href;
}
