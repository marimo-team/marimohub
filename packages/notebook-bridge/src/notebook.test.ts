import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { startNotebookBridge } from './notebook';
import { wirePeer } from './testing-peer';
import { NAMESPACE } from './protocol';

// birpc captures timers at import, so its RPC timeouts must share the suite's clock.
vi.hoisted(() => vi.useFakeTimers());
afterAll(() => vi.useRealTimers());

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.clearAllTimers();
});
function fixture() {
	const win = new EventTarget();
	const parent = { postMessage: vi.fn() };
	const location = {
		search: '?early=1',
		pathname: '/hub/proxy/token/studio/initial/',
		origin: 'https://notebook.example',
	};
	const history = { pushState: vi.fn(), replaceState: vi.fn() };
	Object.assign(win, {
		parent,
		history,
		crypto: globalThis.crypto,
		location,
	});
	const options = { window: win as unknown as Window, parentOrigin: 'https://hub.example' };
	const bridge = startNotebookBridge(options);
	cleanups.push(() => bridge.dispose());
	const connect = (overrides = {}, origin = 'https://hub.example', source: unknown = parent) => {
		const ports = new MessageChannel();
		cleanups.push(() => {
			ports.port1.close();
			ports.port2.close();
		});
		const close = vi.spyOn(ports.port1, 'close');
		const documentId = parent.postMessage.mock.calls[0][0].documentId;
		const event = new Event('message');
		Object.assign(event, {
			origin,
			source,
			ports: [ports.port1],
			data: {
				namespace: NAMESPACE,
				kind: 'connect',
				documentId,
				connectionId: 'fresh',
				excludedKeys: [],
				version: { major: 1, minor: 0 },
				capabilities: ['query-params.v1'],
				...overrides,
			},
		});
		win.dispatchEvent(event);
		return { close, peer: ports.port2 };
	};
	const change = (search: string) => {
		location.search = search;
		win.dispatchEvent(new Event('popstate'));
	};
	const negotiate = async (connectionId = 'fresh', overrides = {}) => {
		const { peer: port } = connect({ connectionId, excludedKeys: ['provider'], ...overrides });
		const peer = wirePeer(port, connectionId);
		cleanups.push(peer.dispose);
		await expect(peer.call('connected')).resolves.toEqual({ ready: true });
		return peer;
	};
	const negotiatePaths = (connectionId = 'fresh', sandboxBasePath = '/hub/proxy/token/') =>
		negotiate(connectionId, {
			capabilities: ['query-params.v1', 'location-path.v1'],
			sandboxBasePath,
		});
	return { win, bridge, options, history, location, connect, change, negotiate, negotiatePaths };
}

describe('notebook observer lifecycle', () => {
	it('installs once and preserves later History wrappers on disposal', () => {
		const { bridge, options, history } = fixture();
		expect(startNotebookBridge(options)).toBe(bridge);
		const replacement = vi.fn();
		history.pushState = replacement;
		bridge.dispose();
		bridge.dispose();
		expect(history.pushState).toBe(replacement);
		expect(bridge.status).toBe('disposed');
	});
	it('rejects stale document IDs and incompatible majors', () => {
		const { bridge, connect } = fixture();
		expect(connect({ documentId: 'previous' }).close).toHaveBeenCalledOnce();
		expect(connect({ version: { major: 2, minor: 0 } }).close).toHaveBeenCalledOnce();
		expect(bridge.status).toBe('connecting');
	});
	it('rejects unexpected parent windows and origins', () => {
		const { bridge, connect } = fixture();
		connect({}, 'https://evil.example');
		connect({}, 'https://hub.example', {});
		expect(bridge.status).toBe('connecting');
	});
	it('bounds incomplete negotiation and rejects connection replay', () => {
		const { bridge, connect } = fixture();
		connect();
		expect(connect().close).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(10_000);
		expect(bridge.status).toBe('unavailable');
		bridge.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});
	it('coalesces updates while a request is pending and sends only the latest snapshot', async () => {
		const { negotiate, change } = fixture();
		const peer = await negotiate();
		await vi.advanceTimersByTimeAsync(100);
		const first = await peer.nextRequest();
		expect(first.a).toEqual([{ revision: 1, entries: [['early', '1']] }]);
		change('?discard=1');
		change('?tag=one&tag=two&empty=&provider=secret&access_token=secret');
		await vi.advanceTimersByTimeAsync(1000);
		expect(peer.requests).toHaveLength(0);
		peer.reply(first, { applied: true });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		await vi.advanceTimersByTimeAsync(100);
		const latest = await peer.nextRequest();
		expect(latest.a).toEqual([
			{
				revision: 2,
				entries: [
					['tag', 'one'],
					['tag', 'two'],
					['empty', ''],
				],
			},
		]);
		peer.reply(latest, { applied: true });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		change('?tag=one&tag=two&empty=&provider=changed');
		await vi.advanceTimersByTimeAsync(1000);
		expect(peer.requests).toHaveLength(0);
	});
	it('retries an unaccepted snapshot with a newer revision', async () => {
		const { negotiate } = fixture();
		const peer = await negotiate();
		await vi.advanceTimersByTimeAsync(100);
		const first = await peer.nextRequest();
		peer.reply(first, { applied: false });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		await vi.advanceTimersByTimeAsync(100);
		const retry = await peer.nextRequest();
		expect(retry.a).toEqual([{ revision: 2, entries: [['early', '1']] }]);
	});
	it('ignores acknowledgements from a replaced connection with an update outstanding', async () => {
		const { negotiate, change, bridge } = fixture();
		const old = await negotiate();
		await vi.advanceTimersByTimeAsync(100);
		const outstanding = await old.nextRequest();
		change('?new=1');
		const current = await negotiate('replacement');
		old.reply(outstanding, { applied: true });
		await vi.advanceTimersByTimeAsync(100);
		const latest = await current.nextRequest();
		expect(latest.a).toEqual([{ revision: 2, entries: [['new', '1']] }]);
		expect(bridge.status).toBe('connected');
	});
	it('cancels an in-flight update without resurrecting timers or status', async () => {
		const { negotiate, bridge, change } = fixture();
		const peer = await negotiate();
		await vi.advanceTimersByTimeAsync(100);
		const pending = await peer.nextRequest();
		bridge.dispose();
		peer.reply(pending, { applied: true });
		change('?late=1');
		await vi.advanceTimersByTimeAsync(20_000);
		expect(bridge.status).toBe('disposed');
		expect(vi.getTimerCount()).toBe(0);
		expect(peer.requests).toHaveLength(0);
	});
	it('recovers from an oversized snapshot and sends a subsequent clear', async () => {
		const { negotiate, change } = fixture();
		change(`?large=${'x'.repeat(70_000)}`);
		const peer = await negotiate();
		await vi.advanceTimersByTimeAsync(1000);
		expect(peer.requests).toHaveLength(0);
		change('');
		await vi.advanceTimersByTimeAsync(100);
		const cleared = await peer.nextRequest();
		expect(cleared.a).toEqual([{ revision: 2, entries: [] }]);
	});
	it('accepts a fresh host after the initial readiness window expires', async () => {
		const { negotiate, bridge, change } = fixture();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(bridge.status).toBe('unavailable');
		change('?late-host=ready');
		const peer = await negotiate();
		await vi.advanceTimersByTimeAsync(100);
		expect((await peer.nextRequest()).a).toEqual([
			{ revision: 1, entries: [['late-host', 'ready']] },
		]);
		expect(bridge.status).toBe('connected');
	});
	it('allows a new observer after disposal with a new document identifier', () => {
		const { bridge, options, win } = fixture();
		const parent = (win as unknown as Window).parent;
		const posts = vi.mocked(parent.postMessage);
		const first = posts.mock.calls[0][0] as { documentId: string };
		bridge.dispose();
		const next = startNotebookBridge(options);
		cleanups.push(() => next.dispose());
		const last = posts.mock.calls.at(-1)![0] as { documentId: string };
		expect(last.documentId).not.toBe(first.documentId);
		expect(next).not.toBe(bridge);
	});
});

it.each([
	'https://evil.example/app/',
	'https://hub.example/admin/',
	'https://hub.example/app/?token=secret',
	'not a URL',
])('ignores invalid app bases without disabling the query bridge: %s', async (appBaseUrl) => {
	const { connect, bridge } = fixture();
	const { peer: port } = connect({
		capabilities: ['query-params.v1', 'app-navigation.v1'],
		appBaseUrl,
	});
	const peer = wirePeer(port, 'fresh');
	cleanups.push(peer.dispose);
	await expect(peer.call('connected')).resolves.toEqual({ ready: true });
	expect(bridge.status).toBe('connected');
	await vi.advanceTimersByTimeAsync(100);
	const snapshot = await peer.nextRequest();
	expect(snapshot.m).toBe('replaceQuery');
	peer.reply(snapshot, { applied: true });
});

describe('path snapshots', () => {
	it('reports the early path, path-only updates, and a return to the base under one revision', async () => {
		const { negotiatePaths, location, history } = fixture();
		const peer = await negotiatePaths();
		for (const [index, path] of ['studio/initial/', 'studio/data/', ''].entries()) {
			location.pathname = `/hub/proxy/token/${path}`;
			history.pushState({}, '', location.pathname);
			await vi.advanceTimersByTimeAsync(100);
			const snapshot = await peer.nextRequest();
			expect(snapshot.a).toEqual([{ revision: index + 1, entries: [['early', '1']], path }]);
			peer.reply(snapshot, { applied: true });
			await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		}
	});
	it('clears the path when the frame is outside a valid base', async () => {
		const { negotiatePaths } = fixture();
		const peer = await negotiatePaths('fresh', '/outside/');
		await vi.advanceTimersByTimeAsync(100);
		expect((await peer.nextRequest()).a).toEqual([
			{ revision: 1, entries: [['early', '1']], path: '' },
		]);
	});
	it.each(['//evil.example/', 'http://[', '/hub/../', '/hub/proxy/token/?secret=1'])(
		'keeps queries usable with an unusable base %s',
		async (sandboxBasePath) => {
			const { negotiatePaths } = fixture();
			const peer = await negotiatePaths('fresh', sandboxBasePath);
			await vi.advanceTimersByTimeAsync(100);
			expect((await peer.nextRequest()).a).toEqual([{ revision: 1, entries: [['early', '1']] }]);
		},
	);

	it('coalesces pending path and query changes and retries a refused snapshot together', async () => {
		const { negotiatePaths, location, change } = fixture();
		const peer = await negotiatePaths();
		await vi.advanceTimersByTimeAsync(100);
		const initial = await peer.nextRequest();
		location.pathname = '/hub/proxy/token/studio/discarded/';
		change('?id=discarded');
		location.pathname = '/hub/proxy/token/studio/latest/';
		change('?id=latest&__mh_path=spoofed');
		await vi.advanceTimersByTimeAsync(500);
		expect(peer.requests).toHaveLength(0);
		peer.reply(initial, { applied: true });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		await vi.advanceTimersByTimeAsync(100);
		const latest = await peer.nextRequest();
		expect(latest.a).toEqual([
			{ revision: 2, entries: [['id', 'latest']], path: 'studio/latest/' },
		]);
		peer.reply(latest, { applied: false });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		await vi.advanceTimersByTimeAsync(100);
		const retry = await peer.nextRequest();
		expect(retry.a).toEqual([{ revision: 3, entries: [['id', 'latest']], path: 'studio/latest/' }]);
		peer.reply(retry, { applied: true });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		await vi.advanceTimersByTimeAsync(500);
		expect(peer.requests).toHaveLength(0);
	});

	it('recovers the latest path after an RPC timeout and ignores a late acknowledgement', async () => {
		const { negotiatePaths, location, change, bridge } = fixture();
		const old = await negotiatePaths('old');
		await vi.advanceTimersByTimeAsync(100);
		const pending = await old.nextRequest();
		await vi.advanceTimersByTimeAsync(5000);
		expect(bridge.status).toBe('unavailable');
		location.pathname = '/hub/proxy/token/studio/recovered/';
		change('?id=recovered');
		const current = await negotiatePaths('replacement');
		old.reply(pending, { applied: true });
		await vi.advanceTimersByTimeAsync(100);
		const recovered = await current.nextRequest();
		expect(recovered.a).toEqual([
			{ revision: 2, entries: [['id', 'recovered']], path: 'studio/recovered/' },
		]);
		expect(bridge.status).toBe('connected');
	});

	it.each(['/outside/view/', `/hub/proxy/token/${'x'.repeat(4097)}`])(
		'clears the path at an invalid location and resumes mirroring after leaving it (%#)',
		async (pathname) => {
			const { negotiatePaths, location, change } = fixture();
			const peer = await negotiatePaths();
			location.pathname = pathname;
			change('?id=outside');
			await vi.advanceTimersByTimeAsync(100);
			const invalid = await peer.nextRequest();
			expect(invalid.a).toEqual([{ revision: 1, entries: [['id', 'outside']], path: '' }]);
			peer.reply(invalid, { applied: true });
			await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
			location.pathname = '/hub/proxy/token/studio/valid/';
			change('?id=valid');
			await vi.advanceTimersByTimeAsync(100);
			expect((await peer.nextRequest()).a).toEqual([
				{ revision: 2, entries: [['id', 'valid']], path: 'studio/valid/' },
			]);
		},
	);

	it('clears a previously reported path when the frame leaves the sandbox base', async () => {
		const { negotiatePaths, location, history } = fixture();
		const peer = await negotiatePaths();
		location.pathname = '/hub/proxy/token/studio/data/';
		history.pushState({}, '', location.pathname);
		await vi.advanceTimersByTimeAsync(100);
		const data = await peer.nextRequest();
		expect(data.a).toEqual([{ revision: 1, entries: [['early', '1']], path: 'studio/data/' }]);
		peer.reply(data, { applied: true });
		await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		location.pathname = '/outside/';
		history.pushState({}, '', location.pathname);
		await vi.advanceTimersByTimeAsync(100);
		expect((await peer.nextRequest()).a).toEqual([
			{ revision: 2, entries: [['early', '1']], path: '' },
		]);
	});

	it('stops reporting paths when a replacement host does not negotiate the capability', async () => {
		const { negotiate, negotiatePaths } = fixture();
		const old = await negotiatePaths('old');
		await vi.advanceTimersByTimeAsync(100);
		const pending = await old.nextRequest();
		const current = await negotiate('replacement', { sandboxBasePath: '/hub/proxy/token/' });
		old.reply(pending, { applied: true });
		await vi.advanceTimersByTimeAsync(100);
		expect((await current.nextRequest()).a).toEqual([{ revision: 2, entries: [['early', '1']] }]);
	});
});

it('declines setView on a notebook without negotiated editor controls', async () => {
	const { negotiate } = fixture();
	const peer = await negotiate();
	await expect(peer.call('setView', 'edit')).resolves.toEqual({ applied: false });
});

it('reports view changes and disconnects while the query exceeds the entry limit', async () => {
	const { win, negotiate, change } = fixture();
	let edit = false;
	let connected = true;
	let onMutation: () => void = () => {};
	vi.stubGlobal(
		'MutationObserver',
		class {
			constructor(callback: () => void) {
				onMutation = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	try {
		Object.assign(win, {
			__MARIMO_MOUNT_CONFIG__: { mode: 'edit' },
			document: {
				querySelector: (selector: string) =>
					selector === 'marimo-version'
						? { getAttribute: () => '0.26.1' }
						: connected
							? { querySelector: () => (edit ? { hasAttribute: () => false } : null) }
							: null,
			},
		});
		change(`?show-chrome=false&${Array(257).fill('tag=x').join('&')}`);
		const peer = await negotiate('chat', { capabilities: ['query-params.v1', 'editor-view.v1'] });
		for (const view of ['present', 'edit', null]) {
			edit = view === 'edit';
			connected = view !== null;
			onMutation();
			await vi.advanceTimersByTimeAsync(100);
			const report = await peer.nextRequest();
			expect(report).toMatchObject({ m: 'reportView', a: [view] });
			peer.reply(report, { applied: true });
			await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
		}
		change('?id=restored');
		await vi.advanceTimersByTimeAsync(100);
		const query = await peer.nextRequest();
		expect(query).toMatchObject({ m: 'replaceQuery', a: [{ entries: [['id', 'restored']] }] });
	} finally {
		vi.unstubAllGlobals();
	}
});
