import { BrowserSource } from '@marimo-hub/core/browser-workspace';
import { browserRuntimeUrl } from './browser-url';
import { BROWSER_PROTOCOL, connectBrowserHost } from './browser-protocol';
export type { BrowserWorkspace, WorkspaceChanges } from './browser-protocol';
import type {
	BrowserCommand,
	BrowserResult,
	BrowserWorkspace,
	WorkspaceChanges,
} from './browser-protocol';

export interface BrowserRuntimeState {
	phase: 'loading' | 'ready' | 'saving' | 'error' | 'unavailable';
	dirty: boolean;
	error?: string;
}
export interface BrowserRuntimeHandle {
	save(): Promise<void>;
	download(): Promise<void>;
	downloadWorkspace(): Promise<void>;
	dispose(): void;
}

export function createBrowserRuntime(options: {
	iframe: HTMLIFrameElement;
	url: string;
	code: string;
	workspace: BrowserWorkspace;
	save: (code: string, changes?: WorkspaceChanges) => Promise<void>;
	onState: (state: BrowserRuntimeState) => void;
}): BrowserRuntimeHandle {
	const { iframe, code } = options;
	const url = browserRuntimeUrl(options.url, iframe.ownerDocument.location.origin);
	if (!BrowserSource.safeParse(code).success)
		throw new Error('Notebook exceeds the browser runtime source limit');

	let channel: ReturnType<typeof connectBrowserHost> | undefined;
	let ready = false;
	let closed = false;
	let blocked: string | undefined;
	let busy = false;
	let saving: number | undefined;
	let revision = 0;
	let persisted = 0;
	const emit = () => {
		if (closed) return;
		// The worker can fail to verify the live filesystem after the Hub has committed.
		const dirty = saving !== undefined || revision > persisted || (ready && blocked !== undefined);
		if (blocked) {
			options.onState({ phase: ready ? 'error' : 'unavailable', dirty, error: blocked });
		} else {
			options.onState({ phase: saving ? 'saving' : ready ? 'ready' : 'loading', dirty });
		}
	};
	const fail = (error: string) => {
		clearTimeout(timeout);
		blocked ??= error.slice(0, 4096);
		emit();
	};
	const timeout = setTimeout(
		() => fail('Browser runtime did not become ready. Reopen to retry.'),
		120_000,
	);
	const load = () => {
		if (channel) {
			ready = false;
			const error = 'Browser runtime reloaded. Reopen to load the last saved source.';
			channel.dispose(new Error(error));
			fail(error);
			return;
		}
		if (blocked) return;
		const { port1, port2 } = new MessageChannel();
		channel = connectBrowserHost(port1, {
			status(state) {
				if (closed || (blocked && !ready)) return;
				switch (state.phase) {
					case 'error':
						return fail(state.error);
					case 'ready':
						clearTimeout(timeout);
						ready = true;
						break;
					case 'acknowledged':
						if (state.revision !== saving || state.revision !== persisted) return;
						saving = undefined;
						break;
					case 'dirty':
						if (!ready) return;
						revision = Math.max(revision, state.revision);
						break;
				}
				emit();
			},
			async save(snapshot): Promise<BrowserResult> {
				if (blocked) return { error: blocked };
				// The worker awaits each acknowledgement before sending the next snapshot.
				if (closed || !ready || saving || !snapshot.code.trim() || snapshot.revision <= persisted)
					return { error: 'Unexpected browser save' };
				revision = Math.max(revision, snapshot.revision);
				saving = snapshot.revision;
				emit();
				try {
					if (snapshot.changes) await options.save(snapshot.code, snapshot.changes);
					else await options.save(snapshot.code);
					if (!blocked) persisted = snapshot.revision;
				} catch (error) {
					fail((error instanceof Error && error.message) || 'Save failed');
				}
				return blocked ? { error: blocked } : { ok: true, revision: snapshot.revision };
			},
		});
		iframe.contentWindow?.postMessage(
			{ protocol: BROWSER_PROTOCOL, code, workspace: options.workspace },
			url.origin,
			[port2],
		);
	};

	const request = async (command: BrowserCommand) => {
		if (command === 'save' && blocked) throw new Error(blocked);
		if (!ready || !channel) throw new Error('Browser runtime is not ready');
		if (busy) throw new Error('Browser runtime is busy');
		busy = true;
		const before = persisted;
		let result: BrowserResult;
		try {
			result = await channel.rpc.flush(command);
		} catch (error) {
			if (channel.rpc.$closed) throw error;
			if (command !== 'save') throw new Error('Download timed out. Retry the download.');
			fail('Runtime request timed out. Keep this tab open and download your code.');
			throw new Error(blocked);
		} finally {
			busy = false;
		}
		if ('error' in result) throw new Error(result.error);
		if (command === 'save') {
			if (blocked) throw new Error(blocked);
			// An autosave can finish between the command and the editor's reply.
			if (result.revision !== persisted || persisted === before || persisted < revision || saving)
				throw new Error('The latest edits have not been saved. Save again before leaving.');
		}
	};
	iframe.addEventListener('load', load);
	iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-downloads');
	iframe.src = url.href;
	emit();
	return {
		save: () => request('save'),
		download: () => request('download'),
		downloadWorkspace: () => request('archive'),
		dispose() {
			closed = true;
			clearTimeout(timeout);
			iframe.removeEventListener('load', load);
			channel?.dispose();
			iframe.removeAttribute('src');
		},
	};
}
