import { BrowserSource } from '@marimo-hub/core/browser-workspace';
import {
	BROWSER_REQUEST_TIMEOUT_MS,
	BrowserLaunch,
	WorkspaceChanges,
	connectBrowserEditor,
} from './browser-protocol';
import { zipSync } from 'fflate';
import type { BrowserCommand, BrowserResult, BrowserWorkspace } from './browser-protocol';
import { watchBrowserDocument } from './browser-document';
import { exactOrigin } from './protocol';

interface SaveRequest {
	filename: string;
	layout?: { type: string } | null;
}
interface SaveWorker {
	loadNotebook(request: { code: string; filename: string }): Promise<void>;
	readLayout(): Promise<BrowserWorkspace['files'][number]>;
	saveAppConfig(config: Record<string, unknown>): Promise<void>;
	readFile(request: unknown): Promise<unknown>;
	readNotebook(): Promise<string>;
	saveNotebook(request: SaveRequest): Promise<unknown>;
}
interface MarimoBridge {
	rpc: {
		proxy: {
			request: {
				workspaceChanged(): Promise<boolean>;
				captureWorkspace(request: SaveRequest): Promise<WorkspaceChanges>;
				acknowledgeWorkspace(): Promise<boolean>;
				downloadWorkspace(layout?: BrowserWorkspace['files'][number]): Promise<BrowserWorkspace>;
			};
		};
	};
	initialized: { promise: Promise<void> };
	saveRpc: SaveWorker;
}
type RuntimeWindow = Window & {
	_marimo_private_PyodideBridge?: MarimoBridge;
};

async function startMarimo(source: string, workspace: BrowserWorkspace) {
	// marimo falls back to shared browser storage when the launch source trims to empty.
	const element = document.querySelector('marimo-code')!;
	const code = source.trim() ? source : decodeURIComponent(element.textContent);
	if (!code.trim()) throw new Error('Missing blank notebook template');
	element.textContent = encodeURIComponent(code);
	Object.defineProperty(window, '__MARIMO_EXPORT_CONTEXT__', {
		value: Object.freeze({ trusted: true, notebookCode: code, workspace }),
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
	const filename = `/marimo/${workspace.entry}`;
	await bridge.saveRpc.loadNotebook({ code, filename });
	return { bridge, filename };
}

function download(blob: Blob, name: string) {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	link.click();
}

function failure(cause: unknown) {
	return {
		error: ((cause instanceof Error && cause.message) || 'Browser runtime failed').slice(0, 4096),
	};
}

function downloadWorkspace(contents: string, snapshot: BrowserWorkspace) {
	const files = Object.fromEntries(snapshot.files.map(({ path, bytes }) => [path, bytes]));
	for (const path of snapshot.directories) files[`${path}/`] = new Uint8Array();
	files[snapshot.entry] = new TextEncoder().encode(contents);
	const archive = zipSync(files, { level: 0 });
	download(new Blob([Uint8Array.from(archive)], { type: 'application/zip' }), 'workspace.zip');
}

async function runEditor(port: MessagePort, code: string, workspace: BrowserWorkspace) {
	let blocked = false;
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
					if (command !== 'save') {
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
		blocked = true;
		const { error } = failure(cause);
		void rpc.status.asEvent({ phase: 'error', error });
		return { error };
	};
	const dirty = () => {
		void rpc.status.asEvent({ phase: 'dirty', revision: ++revision });
	};
	try {
		const { bridge, filename } = await startMarimo(code, workspace);
		const files = bridge.rpc.proxy.request;
		const storage = bridge.saveRpc;
		const currentConfig = await watchBrowserDocument(dirty);
		let workerConfig = currentConfig();
		let queue = Promise.resolve();
		let saving = 0;
		// marimo captures sendSave before startup completes. Its save-worker reference stays dynamic.
		bridge.saveRpc = {
			loadNotebook: (request) => storage.loadNotebook(request),
			readLayout: () => storage.readLayout(),
			saveAppConfig: (config) => storage.saveAppConfig(config),
			readFile: (request) => storage.readFile(request),
			readNotebook: () => storage.readNotebook(),
			saveNotebook(request) {
				const requested = pending;
				pending = undefined;
				const local = requested !== undefined && requested.command !== 'save';
				if (!local) {
					saving++;
					dirty();
				}
				const savedRevision = revision;
				const config = currentConfig();
				const save = async () => {
					if (config !== workerConfig) {
						await storage.saveAppConfig(config);
						workerConfig = config;
					}
					const notebook = { ...request, filename };
					await storage.saveNotebook(notebook);
					const contents = await storage.readNotebook();
					if (!contents.trim()) throw new Error('Notebook source is empty');
					if (requested?.command === 'archive') {
						const layout = notebook.layout ? await storage.readLayout() : undefined;
						return downloadWorkspace(contents, await files.downloadWorkspace(layout));
					}
					if (local)
						return download(new Blob([contents], { type: 'text/x-python' }), 'notebook.py');
					if (!BrowserSource.safeParse(contents).success)
						throw new Error('Notebook source exceeds the browser save limit');
					const changes = WorkspaceChanges.parse(await files.captureWorkspace(notebook));
					const changed = Object.values(changes).some((list) => list.length > 0);
					const result = await rpc.save({
						code: contents,
						revision: savedRevision,
						...(changed && { changes }),
					});
					if ('error' in result) throw new Error(result.error);
					if (result.revision !== savedRevision)
						throw new Error('Hub acknowledged a different revision');
					if (await files.acknowledgeWorkspace()) dirty();
				};
				queue = queue.then(save, save).finally(() => {
					if (!local) saving--;
				});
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
		// Python and the file browser can change files without editing a cell.
		const watchFiles = async () => {
			if (blocked) return;
			try {
				if (!pending && !saving && (await files.workspaceChanged()) && !saving && !pending) {
					dirty();
					document.querySelector<HTMLButtonElement>('[data-testid="save-button"]')?.click();
				}
			} catch (error) {
				// Long-running Python can outlast marimo's RPC deadline. Only retry the read-only poll.
				if (!(error instanceof Error && error.message === 'RPC request timed out.')) {
					dirty();
					report(error);
					return;
				}
			}
			setTimeout(() => void watchFiles(), 1000);
		};
		void watchFiles();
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
		void runEditor(event.ports[0], parsed.data.code, parsed.data.workspace);
	};
	window.addEventListener('message', launch);
}
