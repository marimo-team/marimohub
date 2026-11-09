import type { FastRenderAdapter, FastRenderEditor, RenderCommand, RenderStatus } from './contract';
import { sameOriginUrl } from './contract';

export function connectRenderShell({
	port,
	element,
	baseUrl,
	loadModule,
	fetch,
}: {
	port: Pick<MessagePort, 'postMessage' | 'close' | 'onmessage'>;
	element: HTMLElement;
	baseUrl: string;
	loadModule: (url: string) => Promise<{ fastRenderAdapter: FastRenderAdapter }>;
	fetch: typeof globalThis.fetch;
}) {
	const lifetime = new AbortController();
	let attaching: AbortController | undefined;
	let editor: FastRenderEditor | undefined;
	let mounting = false;
	const releaseEditor = () => {
		const current = editor;
		editor = undefined;
		try {
			current?.dispose?.();
		} catch {
			/* Adapter cleanup must not prevent closing the channel. */
		}
	};
	const send = (status: RenderStatus) => port.postMessage(status);
	const dispose = () => {
		if (lifetime.signal.aborted) return;
		lifetime.abort();
		attaching?.abort();
		releaseEditor();
		port.onmessage = null;
		port.close();
	};
	port.onmessage = async (event: MessageEvent<RenderCommand>) => {
		if (lifetime.signal.aborted) return;
		try {
			const command = event.data;
			if (command.type === 'dispose') {
				dispose();
				return;
			}
			if (command.type === 'mount') {
				if (mounting) return;
				mounting = true;
				const moduleUrl = sameOriginUrl(command.moduleUrl, baseUrl);
				const hostUrl = new URL('./api/render/v1', baseUrl).href;
				const [module, available] = await Promise.all([
					loadModule(moduleUrl),
					fetch(`${hostUrl}/notebooks/${encodeURIComponent(command.notebookId)}`, {
						credentials: 'same-origin',
						cache: 'no-store',
						signal: lifetime.signal,
					}),
				]);
				if (!available.ok || module.fastRenderAdapter?.version !== 1)
					throw new Error('Preview adapter or snapshot unavailable');
				lifetime.signal.throwIfAborted();
				editor = await module.fastRenderAdapter.mount({
					element,
					host: { url: hostUrl, notebookId: command.notebookId },
					readOnly: true,
					signal: lifetime.signal,
				});
				if (lifetime.signal.aborted) {
					releaseEditor();
					return;
				}
				if (typeof editor?.attachRuntime !== 'function' || typeof editor?.dispose !== 'function')
					throw new Error('Preview adapter cannot attach a runtime');
				send({ type: 'mounted' });
			} else if (command.type === 'attach' && editor && !lifetime.signal.aborted) {
				attaching?.abort();
				const attempt = new AbortController();
				attaching = attempt;
				try {
					await editor.attachRuntime({
						url: sameOriginUrl(command.url, baseUrl),
						signal: AbortSignal.any([attempt.signal, lifetime.signal]),
					});
				} catch (error) {
					if (attempt.signal.aborted) return;
					throw error;
				}
				if (!attempt.signal.aborted && !lifetime.signal.aborted)
					send({ type: 'live', generation: command.generation });
			}
		} catch {
			if (!lifetime.signal.aborted) {
				try {
					send({ type: 'failed' });
				} catch {
					// A disconnected parent cannot receive the fallback notification.
				} finally {
					dispose();
				}
			}
		}
	};
	return dispose;
}
