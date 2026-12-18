import {
	BROWSER_REQUEST_TIMEOUT_MS,
	BrowserLaunch,
	BrowserSource,
	connectBrowserEditor,
} from './browser-protocol';
import type { BrowserCommand, BrowserResult } from './browser-protocol';
import { watchBrowserDocument } from './browser-document';
import { exactOrigin } from './protocol';

interface SaveWorker {
	loadNotebook(request: { code: string }): Promise<void>;
	saveAppConfig(config: Record<string, unknown>): Promise<void>;
	readFile(request: unknown): Promise<unknown>;
	readNotebook(): Promise<string>;
	saveNotebook(request: unknown): Promise<unknown>;
}
interface MarimoBridge {
	initialized: { promise: Promise<void> };
	saveRpc: SaveWorker;
}
type RuntimeWindow = Window & {
	_marimo_private_PyodideBridge?: MarimoBridge;
};

async function startMarimo(source: string) {
	// marimo falls back to shared browser storage when the launch source trims to empty.
	const element = document.querySelector('marimo-code')!;
	const code = source.trim() ? source : decodeURIComponent(element.textContent);
	if (!code.trim()) throw new Error('Missing blank notebook template');
	element.textContent = encodeURIComponent(code);
	Object.defineProperty(window, '__MARIMO_EXPORT_CONTEXT__', {
		value: Object.freeze({ trusted: true, notebookCode: code }),
	});
	const entry = document.querySelector<HTMLScriptElement>('script[data-marimo-entry]')!.dataset
		.marimoEntry!;
	await import(/* @vite-ignore */ entry);
	const runtime = window as RuntimeWindow;
	const start = Date.now();
	while (!runtime._marimo_private_PyodideBridge) {
		if (Date.now() - start > 90_000) throw new Error('marimo bridge unavailable');
		await new Promise((resolve) => {
			setTimeout(resolve, 50);
		});
	}
	const bridge = runtime._marimo_private_PyodideBridge;
	await bridge.initialized.promise;
	await bridge.saveRpc.loadNotebook({ code });
	return bridge;
}

function download(code: string) {
	const url = URL.createObjectURL(new Blob([code], { type: 'text/x-python' }));
	const link = document.createElement('a');
	link.href = url;
	link.download = 'notebook.py';
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	link.click();
}

function failure(cause: unknown) {
	return {
		error: ((cause instanceof Error && cause.message) || 'Browser runtime failed').slice(0, 4096),
	};
}

async function runEditor(port: MessagePort, code: string) {
	let revision = 0;
	let pending: { command: BrowserCommand; finish: (result: BrowserResult) => void } | undefined;
	const { rpc } = connectBrowserEditor(port, {
		async flush(command) {
			const button = document.querySelector<HTMLButtonElement>('[data-testid="save-button"]');
			if (pending || !button || button.disabled)
				return { error: 'Editor is busy. Retry when ready.' };
			return new Promise<BrowserResult>((resolve) => {
				const timer = setTimeout(() => {
					pending = undefined;
					if (command === 'download') {
						resolve({ error: 'Download timed out. Retry the download.' });
						return;
					}
					resolve(report(new Error('Editor save command timed out.')));
				}, BROWSER_REQUEST_TIMEOUT_MS - 5000);
				pending = {
					command,
					finish(result) {
						clearTimeout(timer);
						resolve(result);
					},
				};
				button.click();
			});
		},
	});
	const report = (cause: unknown) => {
		const { error } = failure(cause);
		void rpc.status.asEvent({ phase: 'error', error });
		return { error };
	};
	const dirty = () => {
		void rpc.status.asEvent({ phase: 'dirty', revision: ++revision });
	};
	try {
		const bridge = await startMarimo(code);
		const storage = bridge.saveRpc;
		const currentConfig = await watchBrowserDocument(dirty);
		let workerConfig = currentConfig();
		let queue = Promise.resolve();
		// marimo captures sendSave before startup completes. Its save-worker reference stays dynamic.
		bridge.saveRpc = {
			loadNotebook: (request) => storage.loadNotebook(request),
			saveAppConfig: (config) => storage.saveAppConfig(config),
			readFile: (request) => storage.readFile(request),
			readNotebook: () => storage.readNotebook(),
			saveNotebook(request) {
				const requested = pending;
				pending = undefined;
				const local = requested?.command === 'download';
				if (!local) dirty();
				const savedRevision = revision;
				const config = currentConfig();
				const save = async () => {
					if (config !== workerConfig) {
						await storage.saveAppConfig(config);
						workerConfig = config;
					}
					await storage.saveNotebook(request);
					const contents = await storage.readNotebook();
					if (!contents.trim()) throw new Error('Notebook source is empty');
					if (local) return download(contents);
					if (!BrowserSource.safeParse(contents).success)
						throw new Error('Notebook source exceeds the browser save limit');
					const result = await rpc.save({ code: contents, revision: savedRevision });
					if ('error' in result) throw new Error(result.error);
					if (result.revision !== savedRevision)
						throw new Error('Hub acknowledged a different revision');
				};
				queue = queue.then(save, save);
				void queue.then(
					() => requested?.finish(local ? { ok: true } : { ok: true, revision: savedRevision }),
					(error: unknown) => {
						const result = local ? failure(error) : report(error);
						requested?.finish(result);
					},
				);
				return queue;
			},
		};
		await rpc.status.asEvent({ phase: 'ready' });
	} catch (error) {
		report(error);
	}
}

export function installBrowserRuntime() {
	const origin = exactOrigin(new URL(location.href).searchParams.get('parentOrigin') ?? '');
	if (origin === location.origin || parent === window)
		throw new Error('Open this browser runtime from the Hub');
	const launch = (event: MessageEvent) => {
		if (event.origin !== origin || event.source !== parent || event.ports.length !== 1) return;
		const parsed = BrowserLaunch.safeParse(event.data);
		if (!parsed.success) return;
		window.removeEventListener('message', launch);
		void runEditor(event.ports[0], parsed.data.code);
	};
	window.addEventListener('message', launch);
}
