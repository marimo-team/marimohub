import { KeyedSerialQueue } from '@marimo-hub/core/concurrency';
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

type BrowserDocument = Awaited<ReturnType<typeof watchBrowserDocument>>;
type SaveRequest = ReturnType<BrowserDocument['snapshot']> & { filename: string };
interface SaveWorker {
	loadNotebook(request: { code: string; filename: string }): Promise<void>;
	readLayout(): Promise<BrowserWorkspace['files'][number]>;
	saveAppConfig(config: Record<string, unknown>): Promise<void>;
	readNotebook(): Promise<string>;
	saveNotebook(request: SaveRequest): Promise<unknown>;
}
interface MarimoBridge {
	rpc: {
		addMessageListener(
			name: 'workspaceChanged',
			callback: (event: { error?: string }) => void,
		): void;
		send: { watchWorkspace(): void };
		proxy: {
			request: {
				captureWorkspace(request: SaveRequest): Promise<WorkspaceChanges>;
				acknowledgeWorkspace(): Promise<boolean>;
				downloadWorkspace(layout?: BrowserWorkspace['files'][number]): Promise<BrowserWorkspace>;
			};
		};
	};
	initialized: { promise: Promise<void> };
	saveRpc: SaveWorker;
}

async function startMarimo(
	source: string,
	workspace: BrowserWorkspace,
	save: (request: SaveRequest) => Promise<void>,
) {
	// marimo falls back to shared browser storage when the launch source trims to empty.
	const element = document.querySelector('marimo-code')!;
	const code = source.trim() ? source : decodeURIComponent(element.textContent);
	if (!code.trim()) throw new Error('Missing blank notebook template');
	element.textContent = encodeURIComponent(code);
	const entry = document.querySelector<HTMLScriptElement>('script[data-marimo-entry]')!.dataset
		.marimoEntry!;
	const filename = `/marimo/${workspace.entry}`;
	const bridge = await new Promise<MarimoBridge>((resolve, reject) => {
		Object.defineProperty(window, '__MARIMO_EXPORT_CONTEXT__', {
			value: Object.freeze({
				trusted: true,
				notebookCode: code,
				save,
				start(bridge: MarimoBridge) {
					resolve(bridge);
					return { code, workspace, filename };
				},
			}),
		});
		void import(/* @vite-ignore */ entry).catch(reject);
	});
	await bridge.initialized.promise;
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
	const saveButton = () => document.querySelector<HTMLButtonElement>('[data-testid="save-button"]');
	let pending: ((result: BrowserResult) => void) | undefined;
	let recover: ((command: Exclude<BrowserCommand, 'save'>) => Promise<void>) | undefined;
	const { rpc } = connectBrowserEditor(port, {
		async flush(command) {
			if (command !== 'save') {
				if (!recover) return { error: 'Editor is not ready' };
				try {
					await recover(command);
					return { ok: true };
				} catch (error) {
					return failure(error);
				}
			}
			const button = saveButton();
			if (pending || !button || button.disabled)
				return { error: 'Editor is busy. Retry when ready.' };
			return new Promise<BrowserResult>((resolve) => {
				const timer = setTimeout(() => {
					if (!pending) {
						resolve({ error: 'Save still pending. Wait for execution to finish before leaving.' });
						return;
					}
					pending = undefined;
					resolve(report(new Error('Editor save command timed out.')));
				}, BROWSER_REQUEST_TIMEOUT_MS - 5000);
				pending = (result) => {
					clearTimeout(timer);
					resolve(result);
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
		let persist: (request: SaveRequest) => Promise<void> = async () => {
			throw new Error('Editor is not ready');
		};
		const { bridge, filename } = await startMarimo(code, workspace, (request) => persist(request));
		const files = bridge.rpc.proxy.request;
		const storage = bridge.saveRpc;
		const editor = await watchBrowserDocument(dirty);
		// Keep Python recovery independent of a save waiting on the execution worker.
		const queue = new KeyedSerialQueue<'serialize' | 'publish'>();
		let workerConfig = editor.config();
		const serialize = (request: SaveRequest, config: typeof workerConfig, archive = false) =>
			queue.run('serialize', async () => {
				if (config !== workerConfig) {
					await storage.saveAppConfig(config);
					workerConfig = config;
				}
				await storage.saveNotebook(request);
				const contents = await storage.readNotebook();
				if (!contents.trim()) throw new Error('Notebook source is empty');
				const layout = archive && request.layout ? await storage.readLayout() : undefined;
				return { contents, layout };
			});
		let saving = 0;
		recover = async (command) => {
			const notebook = { ...editor.snapshot(), filename };
			const { contents, layout } = await serialize(
				notebook,
				editor.config(),
				command === 'archive',
			);
			if (command === 'download')
				return download(new Blob([contents], { type: 'text/x-python' }), 'notebook.py');
			downloadWorkspace(contents, await files.downloadWorkspace(layout));
		};
		persist = async (request) => {
			const finish = pending;
			pending = undefined;
			const notebook = { ...request, filename };
			const config = editor.config();
			saving++;
			dirty();
			const savedRevision = revision;
			try {
				await queue.run('publish', async () => {
					if (blocked) throw new Error('Saving is blocked. Download your changes.');
					const { contents } = await serialize(notebook, config);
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
					await rpc.status.asEvent({ phase: 'acknowledged', revision: savedRevision });
				});
				finish?.({ ok: true, revision: savedRevision });
			} catch (error) {
				const result = report(error);
				finish?.(result);
				throw error;
			} finally {
				saving--;
			}
		};
		bridge.rpc.addMessageListener('workspaceChanged', ({ error }) => {
			if (blocked) return;
			if (error) {
				dirty();
				report(new Error(error));
			} else if (!pending && !saving) {
				dirty();
				saveButton()?.click();
			}
		});
		await rpc.status.asEvent({ phase: 'ready' });
		bridge.rpc.send.watchWorkspace();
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
