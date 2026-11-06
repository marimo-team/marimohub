import type { FastRenderAdapter, FastRenderEditor, RenderCommand, RenderStatus } from './contract';
import { sameOriginUrl } from './contract';

let connected = false;
window.addEventListener('message', (event: MessageEvent) => {
	if (
		connected ||
		event.source !== parent ||
		event.origin !== location.origin ||
		event.data?.type !== 'marimohub:fast-render' ||
		event.ports.length !== 1
	)
		return;
	connected = true;
	const port = event.ports[0];
	const lifetime = new AbortController();
	let attaching: AbortController | undefined;
	let editor: FastRenderEditor | undefined;
	let mounting = false;
	const send = (status: RenderStatus) => port.postMessage(status);
	const dispose = () => {
		lifetime.abort();
		attaching?.abort();
		editor?.dispose();
		port.close();
	};
	window.addEventListener('pagehide', dispose, { once: true });
	port.onmessage = async (event: MessageEvent<RenderCommand>) => {
		try {
			const command = event.data;
			if (command.type === 'dispose') {
				dispose();
				return;
			}
			if (command.type === 'mount') {
				if (mounting) return;
				mounting = true;
				const moduleUrl = sameOriginUrl(command.moduleUrl, location.href);
				const hostUrl = new URL('/api/render/v1', location.origin).href;
				const [module, available] = await Promise.all([
					import(/* @vite-ignore */ moduleUrl) as Promise<{ fastRenderAdapter: FastRenderAdapter }>,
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
					element: document.getElementById('root')!,
					host: { url: hostUrl, notebookId: command.notebookId },
					readOnly: true,
					signal: lifetime.signal,
				});
				if (lifetime.signal.aborted) {
					editor.dispose();
					return;
				}
				if (typeof editor.attachRuntime !== 'function' || typeof editor.dispose !== 'function')
					throw new Error('Preview adapter cannot attach a runtime');
				send({ type: 'mounted' });
			} else if (command.type === 'attach' && editor && !lifetime.signal.aborted) {
				attaching?.abort();
				const attempt = new AbortController();
				attaching = attempt;
				try {
					await editor.attachRuntime({
						url: sameOriginUrl(command.url, location.href),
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
			if (!lifetime.signal.aborted) send({ type: 'failed' });
		}
	};
});
