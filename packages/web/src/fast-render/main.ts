import type { FastRenderAdapter } from './contract';
import { connectRenderShell } from './shell';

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
	const dispose = connectRenderShell({
		port,
		element: document.getElementById('root')!,
		baseUrl: location.href,
		fetch,
		loadModule: (url) =>
			import(/* @vite-ignore */ url) as Promise<{ fastRenderAdapter: FastRenderAdapter }>,
	});
	window.addEventListener('pagehide', dispose, { once: true });
});
