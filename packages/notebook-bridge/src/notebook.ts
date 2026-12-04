import {
	Connect,
	NAVIGATION_CAPABILITY,
	PATH_CAPABILITY,
	HANDSHAKE_TIMEOUT_MS,
	NAMESPACE,
	Probe,
	QUERY_CAPABILITY,
	QuerySnapshot,
	UPDATE_INTERVAL_MS,
	VERSION,
	VIEW_CAPABILITY,
	compatible,
	exactOrigin,
	randomIdentifier,
} from './protocol';
import type {
	BridgeHandle,
	BridgeStatus,
	EditorView,
	HostApi,
	NotebookApi,
	StatusOptions,
} from './protocol';
import { observeAppLinks } from './navigation';
import { notebookQueryParams } from './query';
import { parseSandboxBasePath, relativeNotebookPath } from './path';
import { createChannelRpc } from './transport';
import { editorView, setEditorView, supportsEditorView } from './editorView';
import { createHandshakeRetry } from './handshake';

export interface NotebookBridgeOptions extends StatusOptions {
	parentOrigin: string;
	window?: Window;
}
const instances = new WeakMap<Window, BridgeHandle>();

export function startNotebookBridge(options: NotebookBridgeOptions): BridgeHandle {
	const win = options.window ?? window;
	const existing = instances.get(win);
	if (existing) return existing;
	const parentOrigin = exactOrigin(options.parentOrigin);
	const documentId = randomIdentifier(win.crypto);
	let status: BridgeStatus = 'connecting';
	let channel: ReturnType<typeof createChannelRpc<HostApi, NotebookApi>> | undefined;
	let excludedKeys: string[] = [];
	let basePath: string | undefined;
	let stopLinks: (() => void) | undefined;
	let navigating = false;
	let connectionId: string | undefined;
	let revision = 0;
	let views = false;
	let viewObserver: MutationObserver | undefined;
	let lastSent: string | undefined;
	let lastView: EditorView | null = null;
	let inFlight = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let readyTimer: ReturnType<typeof setTimeout> | undefined;
	const updateStatus = (next: BridgeStatus) => {
		status = next;
		if (next !== 'connected') viewObserver?.disconnect();
		options.onStatus?.(next);
	};
	const disconnect = () => {
		clearTimeout(timer);
		timer = undefined;
		clearTimeout(readyTimer);
		stopLinks?.();
		stopLinks = undefined;
		navigating = false;
		channel?.dispose();
		channel = undefined;
	};
	const connectionFailed = (current: typeof channel) => {
		if (channel !== current || status === 'disposed') return;
		disconnect();
		updateStatus('unavailable');
	};
	const ready = () => {
		if (status === 'disposed' || win.parent === win) return;
		win.parent.postMessage(
			{
				namespace: NAMESPACE,
				kind: 'ready',
				version: VERSION,
				capabilities: [
					QUERY_CAPABILITY,
					NAVIGATION_CAPABILITY,
					PATH_CAPABILITY,
					...(supportsEditorView(win) ? [VIEW_CAPABILITY] : []),
				],
				documentId,
			},
			parentOrigin,
		);
	};
	const handshake = createHandshakeRetry(ready, () => updateStatus('unavailable'));
	const schedule = () => {
		if (status !== 'connected' || navigating || inFlight || timer !== undefined) return;
		timer = setTimeout(() => {
			timer = undefined;
			flush();
		}, UPDATE_INTERVAL_MS);
	};
	const sendQuery = (current: NonNullable<typeof channel>) => {
		const params = notebookQueryParams(win.location.search, excludedKeys);
		// Once paths are negotiated, absent means "unchanged" to the host, so an unrepresentable
		// location must clear the saved path instead of leaving a stale one to be shared or restored.
		const path = basePath
			? (relativeNotebookPath(win.location.pathname, basePath) ?? '')
			: undefined;
		const search = JSON.stringify([params.toString(), path]);
		if (search === lastSent) return;
		const parsed = QuerySnapshot.safeParse({
			revision: ++revision,
			entries: [...params],
			...(path !== undefined ? { path } : {}),
		});
		if (!parsed.success) return;
		return current.rpc.replaceQuery(parsed.data).then((result) => {
			if (channel === current && result.applied) lastSent = search;
		});
	};
	const flush = () => {
		const current = channel;
		if (status !== 'connected' || !current || navigating || inFlight) return;
		const query = sendQuery(current);
		const view = views ? (editorView(win) ?? null) : null;
		const report =
			view !== lastView
				? current.rpc.reportView(view).then((result) => {
						if (channel === current && result.applied) lastView = view;
					})
				: undefined;
		if (!query && !report) return;
		inFlight = true;
		void Promise.all([query, report])
			.catch(() => connectionFailed(current))
			.finally(() => {
				if (channel === current) {
					inFlight = false;
					schedule();
				}
			});
	};
	const onMessage = (event: MessageEvent) => {
		if (status === 'disposed' || event.source !== win.parent || event.origin !== parentOrigin)
			return;
		if (Probe.safeParse(event.data).success) {
			ready();
			return;
		}
		const parsed = Connect.safeParse(event.data);
		if (!parsed.success) return;
		if (
			parsed.data.documentId !== documentId ||
			event.ports.length !== 1 ||
			!compatible(parsed.data) ||
			parsed.data.connectionId === connectionId
		) {
			for (const port of event.ports) port.close();
			return;
		}
		let appBaseUrl: string | undefined;
		if (parsed.data.capabilities.includes(NAVIGATION_CAPABILITY) && parsed.data.appBaseUrl) {
			try {
				const base = new URL(parsed.data.appBaseUrl);
				if (
					base.origin === parentOrigin &&
					!base.username &&
					!base.password &&
					!base.search &&
					!base.hash &&
					base.pathname.endsWith('/app/')
				)
					appBaseUrl = base.href;
			} catch {
				/* An invalid optional capability must not break query mirroring. */
			}
		}
		disconnect();
		connectionId = parsed.data.connectionId;
		handshake.stop();
		views = parsed.data.capabilities.includes(VIEW_CAPABILITY) && supportsEditorView(win);
		excludedKeys = parsed.data.excludedKeys;
		basePath =
			parsed.data.capabilities.includes(PATH_CAPABILITY) && parsed.data.sandboxBasePath
				? parseSandboxBasePath(parsed.data.sandboxBasePath, win.location.origin)
				: undefined;
		lastSent = undefined;
		lastView = null;
		inFlight = false;
		updateStatus('connecting');
		channel = createChannelRpc<HostApi, NotebookApi>(
			event.ports[0],
			parsed.data.connectionId,
			'notebook',
			{
				async setView(view) {
					return { applied: views && status === 'connected' && (await setEditorView(win, view)) };
				},
				connected() {
					clearTimeout(readyTimer);
					updateStatus('connected');
					if (views) {
						viewObserver ??= new MutationObserver(schedule);
						viewObserver.observe(win.document, {
							subtree: true,
							childList: true,
							attributes: true,
							attributeFilter: ['hidden', 'data-connection-state'],
						});
					}
					if (appBaseUrl && !stopLinks) {
						stopLinks = observeAppLinks(
							win,
							appBaseUrl,
							excludedKeys,
							(destination) => {
								const current = channel;
								if (status !== 'connected' || !current || navigating) return;
								navigating = true;
								void current.rpc
									.navigateApp(destination)
									.then((result) => {
										if (channel === current && !result.applied) {
											navigating = false;
											schedule();
										}
									})
									.catch(() => connectionFailed(current));
							},
							basePath !== undefined,
						);
					}
					schedule();
					return { ready: true };
				},
			},
		);
		const current = channel;
		readyTimer = setTimeout(() => connectionFailed(current), HANDSHAKE_TIMEOUT_MS);
	};
	const originalPush = win.history.pushState;
	const originalReplace = win.history.replaceState;
	const wrap = (original: History['pushState']): History['pushState'] =>
		function (this: History, ...args) {
			const result = original.apply(this, args);
			schedule();
			return result;
		};
	const push = wrap(originalPush);
	const replace = wrap(originalReplace);
	win.history.pushState = push;
	win.history.replaceState = replace;
	win.addEventListener('message', onMessage);
	win.addEventListener('popstate', schedule);
	const handle: BridgeHandle = {
		get status() {
			return status;
		},
		dispose() {
			if (status === 'disposed') return;
			handshake.stop();
			disconnect();
			win.removeEventListener('message', onMessage);
			win.removeEventListener('popstate', schedule);
			if (win.history.pushState === push) win.history.pushState = originalPush;
			if (win.history.replaceState === replace) win.history.replaceState = originalReplace;
			instances.delete(win);
			updateStatus('disposed');
		},
	};
	instances.set(win, handle);
	if (win.parent === win) updateStatus('unavailable');
	else handshake.start();
	return handle;
}
