import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { wirePeer } from './testing-peer';
import { createHostBridge } from './host';
import type { AppNavigation } from './protocol';
import { HANDSHAKE_TIMEOUT_MS, NAMESPACE } from './protocol';
import { mergeNotebookQuery } from './query';

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function fixture({
	navigation = false,
	peerNavigation = navigation,
	paths = false,
	peerPaths = paths,
	views = false,
	peerViews = views,
	sandboxUrl = 'https://notebook.example/hub/proxy/token/?provider=secret',
}: {
	navigation?: boolean;
	peerNavigation?: boolean;
	paths?: boolean;
	peerPaths?: boolean;
	views?: boolean;
	peerViews?: boolean;
	sandboxUrl?: string;
} = {}) {
	const parent = new EventTarget();
	Object.assign(parent, { crypto: globalThis.crypto });
	const frame = new EventTarget();
	const peer = { postMessage: vi.fn() };
	Object.assign(frame, { ownerDocument: { defaultView: parent }, contentWindow: peer });
	const onQuery = vi.fn(() => true);
	const onStatus = vi.fn();
	const onNavigateApp = vi.fn<(destination: AppNavigation) => boolean>(() => true);
	const bridge = createHostBridge({
		iframe: frame as HTMLIFrameElement,
		origin: 'https://notebook.example',
		...(paths ? { sandboxUrl } : {}),
		excludedKeys: ['provider'],
		onQuery,
		...(views ? { onView: vi.fn() } : {}),
		onStatus,
		...(navigation ? { appBaseUrl: 'https://hub.example/prefix/app/', onNavigateApp } : {}),
	});
	cleanups.push(() => bridge.dispose());
	const ready = (overrides = {}, origin = 'https://notebook.example', source: unknown = peer) => {
		const event = new Event('message');
		Object.assign(event, {
			origin,
			source,
			data: {
				namespace: NAMESPACE,
				kind: 'ready',
				documentId: 'frozen-document',
				version: { major: 1, minor: 7 },
				capabilities: [
					'query-params.v1',
					'optional.future',
					...(peerNavigation ? ['app-navigation.v1'] : []),
					...(peerPaths ? ['location-path.v1'] : []),
					...(peerViews ? ['editor-view.v1'] : []),
				],
				future: true,
				...overrides,
			},
		});
		parent.dispatchEvent(event);
	};
	const negotiate = async (documentId = 'frozen-document') => {
		const connected = new Promise<void>((resolve) => {
			onStatus.mockImplementation((status) => {
				if (status === 'connected') resolve();
			});
		});
		ready({ documentId });
		const [connect, , ports] = peer.postMessage.mock.calls.at(-1)!;
		const port = ports[0] as MessagePort;
		cleanups.push(() => port.close());
		const remote = wirePeer(port, connect.connectionId);
		cleanups.push(remote.dispose);
		const request = await remote.nextRequest();
		remote.reply(request, { ready: true });
		await connected;
		return remote;
	};
	return { parent, frame, peer, bridge, ready, onQuery, onStatus, onNavigateApp, negotiate };
}

describe('host lifecycle and frozen v1 peer', () => {
	it('rejects spoofed windows and origins before creating a channel', () => {
		const { ready, peer, bridge } = fixture();
		ready({}, 'https://evil.example');
		ready({}, 'https://notebook.example', {});
		ready({ documentId: 1 });
		expect(peer.postMessage).toHaveBeenCalledOnce();
		expect(bridge.status).toBe('connecting');
	});
	it.each([{ version: { major: 2, minor: 0 } }, { capabilities: ['future.v2'] }])(
		'disables incompatible peers without RPC: %o',
		(overrides) => {
			const { ready, peer, bridge } = fixture();
			ready(overrides);
			expect(bridge.status).toBe('unavailable');
			expect(peer.postMessage).toHaveBeenCalledOnce();
		},
	);
	it('bounds retries and restarts only on a new iframe load', () => {
		vi.useFakeTimers();
		const { frame, peer, bridge } = fixture();
		vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
		expect(bridge.status).toBe('unavailable');
		const count = peer.postMessage.mock.calls.length;
		expect(count).toBeLessThan(16);
		vi.advanceTimersByTime(30_000);
		expect(peer.postMessage).toHaveBeenCalledTimes(count);
		frame.dispatchEvent(new Event('load'));
		expect(bridge.status).toBe('connecting');
		bridge.dispose();
		bridge.dispose();
		frame.dispatchEvent(new Event('load'));
		vi.advanceTimersByTime(30_000);
		expect(bridge.status).toBe('disposed');
		expect(vi.getTimerCount()).toBe(0);
	});
	it('negotiates additive fields, filters provider keys and ignores stale revisions and disposed channels', async () => {
		const { ready, peer, bridge, onQuery, onStatus } = fixture();
		const connected = new Promise<void>((resolve) => {
			onStatus.mockImplementation((status) => {
				if (status === 'connected') resolve();
			});
		});
		ready();
		const [connect, origin, ports] = peer.postMessage.mock.calls.at(-1)!;
		expect(origin).toBe('https://notebook.example');
		expect(connect.excludedKeys).toEqual(['provider']);
		const port = ports[0] as MessagePort;
		cleanups.push(() => port.close());
		let response: ((value: unknown) => void) | undefined;
		const send = (packet: unknown) =>
			port.postMessage(
				JSON.stringify({ namespace: NAMESPACE, connectionId: connect.connectionId, packet }),
			);
		port.onmessage = (event) => {
			const { packet } = JSON.parse(event.data) as {
				packet: { t: string; i: string; r?: unknown };
			};
			if (packet.t === 'q') send({ t: 's', i: packet.i, r: { ready: true, optional: true } });
			else response?.(packet.r);
		};
		await connected;
		const update = (revision: number) =>
			new Promise<unknown>((resolve) => {
				response = resolve;
				send({
					t: 'q',
					i: String(revision),
					m: 'replaceQuery',
					a: [
						{
							revision,
							entries: [
								['tag', 'one'],
								['tag', 'two'],
								['provider', 'secret'],
								['access_token', 'secret'],
							],
						},
					],
				});
			});
		await expect(update(2)).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledWith({
			revision: 2,
			entries: [
				['tag', 'one'],
				['tag', 'two'],
			],
		});
		await expect(update(1)).resolves.toEqual({ applied: false });
		expect(onQuery).toHaveBeenCalledOnce();
		bridge.dispose();
		send({ t: 'q', i: 'late', m: 'replaceQuery', a: [{ revision: 100, entries: [] }] });
		expect(onQuery).toHaveBeenCalledOnce();
	});
	it('enforces the rate boundary and suppresses equal filtered snapshots, including clear', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { negotiate, onQuery } = fixture();
		const remote = await negotiate();
		const send = (revision: number, entries: [string, string][]) =>
			remote.call('replaceQuery', { revision, entries });
		await expect(send(1, [['id', 'one']])).resolves.toEqual({ applied: true });
		vi.setSystemTime(Date.now() + 99);
		await expect(send(2, [['id', 'two']])).resolves.toEqual({ applied: false });
		vi.setSystemTime(Date.now() + 1);
		await expect(send(3, [['id', 'two']])).resolves.toEqual({ applied: true });
		vi.setSystemTime(Date.now() + 100);
		await expect(
			send(4, [
				['id', 'two'],
				['provider', 'secret'],
			]),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledTimes(2);
		await expect(send(5, [])).resolves.toEqual({ applied: true });
		vi.setSystemTime(Date.now() + 100);
		await expect(send(6, [])).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledTimes(3);
		expect(onQuery).toHaveBeenLastCalledWith({ revision: 5, entries: [] });
	});
	it('does not cache snapshots that the router refuses', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { negotiate, onQuery } = fixture();
		onQuery.mockReturnValueOnce(false);
		const remote = await negotiate();
		await expect(
			remote.call('replaceQuery', { revision: 1, entries: [['id', 'one']] }),
		).resolves.toEqual({ applied: false });
		vi.setSystemTime(Date.now() + 100);
		await expect(
			remote.call('replaceQuery', { revision: 2, entries: [['id', 'one']] }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledTimes(2);
	});
	it('resets revisions and snapshot equality after a new document loads', async () => {
		const { negotiate, onQuery, frame } = fixture();
		const first = await negotiate();
		await expect(
			first.call('replaceQuery', { revision: 100, entries: [['id', 'one']] }),
		).resolves.toEqual({ applied: true });
		frame.dispatchEvent(new Event('load'));
		const second = await negotiate('new-document');
		first.send({
			t: 'q',
			i: 'late',
			m: 'replaceQuery',
			a: [{ revision: 101, entries: [['id', 'stale']] }],
		});
		await expect(
			second.call('replaceQuery', { revision: 1, entries: [['id', 'one']] }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledTimes(2);
		expect(onQuery).toHaveBeenLastCalledWith({ revision: 1, entries: [['id', 'one']] });
	});
	it('ignores a queued handshake acknowledgement after a document replacement', async () => {
		const NativeMessageChannel = globalThis.MessageChannel;
		const channels: MessageChannel[] = [];
		vi.stubGlobal(
			'MessageChannel',
			class extends NativeMessageChannel {
				constructor() {
					super();
					channels.push(this);
				}
			},
		);
		const { ready, peer, frame, bridge, onStatus } = fixture();
		ready();
		const [connect, , ports] = peer.postMessage.mock.calls.at(-1)!;
		const port = ports[0] as MessagePort;
		const old = wirePeer(port, connect.connectionId);
		cleanups.push(old.dispose);
		const pending = await old.nextRequest();
		const replaced = new Promise<ReturnType<typeof wirePeer>>((resolve) => {
			// Run after RPC receives the reply, before its promise continuation can connect.
			channels[0].port1.addEventListener(
				'message',
				() => {
					frame.dispatchEvent(new Event('load'));
					ready({ documentId: 'next-document' });
					const [next, , nextPorts] = peer.postMessage.mock.calls.at(-1)!;
					const replacement = wirePeer(nextPorts[0], next.connectionId);
					cleanups.push(replacement.dispose);
					resolve(replacement);
				},
				{ once: true },
			);
		});
		old.reply(pending, { ready: true });
		const replacement = await replaced;
		const acknowledgement = await replacement.nextRequest();
		expect(bridge.status).toBe('connecting');
		expect(onStatus).not.toHaveBeenCalledWith('connected');
		replacement.reply(acknowledgement, { ready: true });
		await vi.waitFor(() => expect(bridge.status).toBe('connected'));
		expect(peer.postMessage.mock.calls.filter(([data]) => data.kind === 'connect')).toHaveLength(2);
	});
	it('does not open another channel for repeated ready messages', async () => {
		const { ready, peer, negotiate } = fixture();
		await negotiate();
		ready();
		ready({ documentId: 'unsolicited-document' });
		expect(peer.postMessage.mock.calls.filter(([data]) => data.kind === 'connect')).toHaveLength(1);
	});

	it('closes an untransferred port and disables the connection when transfer fails', () => {
		const { ready, peer, bridge } = fixture();
		let close: MockInstance<() => void> | undefined;
		peer.postMessage.mockImplementation((data, _origin, ports) => {
			if (data.kind !== 'connect') return;
			close = vi.spyOn(ports[0] as MessagePort, 'close');
			throw new DOMException('Transfer failed', 'DataCloneError');
		});
		ready();
		expect(bridge.status).toBe('unavailable');
		expect(close).toHaveBeenCalledOnce();
	});
});

describe('app navigation', () => {
	it('filters credentials and fences old queries and repeated navigation', async () => {
		const { negotiate, onNavigateApp, onQuery, peer } = fixture({ navigation: true });
		const remote = await negotiate();
		expect(peer.postMessage.mock.calls.at(-1)![0]).toMatchObject({
			appBaseUrl: 'https://hub.example/prefix/app/',
			capabilities: ['query-params.v1', 'app-navigation.v1'],
		});
		const destination = {
			slug: 'team/match',
			entries: [
				['id', 'xyz'],
				['provider', 'secret'],
				['access_token', 'secret'],
				['file', 'notebook.py'],
			],
			hash: '#result',
		};
		await expect(remote.call('navigateApp', destination)).resolves.toEqual({ applied: true });
		expect(onNavigateApp).toHaveBeenCalledExactlyOnceWith({
			slug: 'team/match',
			entries: [['id', 'xyz']],
			hash: '#result',
		});
		await expect(
			remote.call('replaceQuery', { revision: 1, entries: [['old', 'value']] }),
		).resolves.toEqual({ applied: false });
		await expect(remote.call('navigateApp', destination)).resolves.toEqual({ applied: false });
		expect(onQuery).not.toHaveBeenCalled();
	});
	it.each([
		[false, false],
		[true, false],
		[false, true],
	])(
		'does not enable navigation unless both sides opt in (host: %s, notebook: %s)',
		async (enabled, peerEnabled) => {
			const { negotiate, onNavigateApp, peer } = fixture({
				navigation: enabled,
				peerNavigation: peerEnabled,
			});
			const remote = await negotiate();
			expect(peer.postMessage.mock.calls.at(-1)![0]).not.toHaveProperty('appBaseUrl');
			await expect(
				remote.call('navigateApp', { slug: 'match', entries: [], hash: '' }),
			).resolves.toEqual({ applied: false });
			expect(onNavigateApp).not.toHaveBeenCalled();
		},
	);
	it('rejects malformed destinations before dispatch and resumes after a declined navigation', async () => {
		const { negotiate, onNavigateApp, onQuery } = fixture({ navigation: true });
		const remote = await negotiate();
		for (const slug of ['../admin', '//evil.example', 'match?next=evil', '%2e%2e', 'match\\evil']) {
			remote.send({ t: 'q', i: slug, m: 'navigateApp', a: [{ slug, entries: [], hash: '' }] });
		}
		await remote.call('replaceQuery', { revision: 1, entries: [] });
		expect(onNavigateApp).not.toHaveBeenCalled();
		onNavigateApp.mockReturnValueOnce(false);
		await expect(
			remote.call('navigateApp', { slug: 'match', entries: [], hash: '' }),
		).resolves.toEqual({ applied: false });
		await expect(
			remote.call('navigateApp', { slug: 'match', entries: [], hash: '' }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledOnce();
	});
});

it('resumes queries after the navigation callback throws and permits another click', async () => {
	const { negotiate, onNavigateApp, onQuery } = fixture({ navigation: true });
	const remote = await negotiate();
	onNavigateApp.mockImplementationOnce(() => {
		throw new Error('Router unavailable');
	});
	const destination = { slug: 'match', entries: [], hash: '' };
	await expect(remote.call('navigateApp', destination)).resolves.toEqual({ applied: false });
	await expect(
		remote.call('replaceQuery', { revision: 1, entries: [['id', 'retained']] }),
	).resolves.toEqual({ applied: true });
	expect(onQuery).toHaveBeenCalledExactlyOnceWith({ revision: 1, entries: [['id', 'retained']] });
	await expect(remote.call('navigateApp', destination)).resolves.toEqual({ applied: true });
	expect(onNavigateApp).toHaveBeenCalledTimes(2);
});

it('rejects navigation before the handshake completes', async () => {
	const { ready, peer, onNavigateApp } = fixture({ navigation: true });
	ready();
	const [connect, , ports] = peer.postMessage.mock.calls.at(-1)!;
	const remote = wirePeer(ports[0], connect.connectionId);
	cleanups.push(remote.dispose);
	await remote.nextRequest();
	await expect(
		remote.call('navigateApp', { slug: 'match', entries: [], hash: '' }),
	).resolves.toEqual({ applied: false });
	expect(onNavigateApp).not.toHaveBeenCalled();
});

it('rejects queued navigation from an old document and resets the fence on reload', async () => {
	const { negotiate, frame, onNavigateApp, onQuery } = fixture({ navigation: true });
	const old = await negotiate();
	const destination = { slug: 'match', entries: [], hash: '' };
	await old.call('navigateApp', destination);
	old.send({ t: 'q', i: 'queued', m: 'navigateApp', a: [{ ...destination, slug: 'stale' }] });
	frame.dispatchEvent(new Event('load'));
	const current = await negotiate('new-document');
	await expect(current.call('replaceQuery', { revision: 0, entries: [] })).resolves.toEqual({
		applied: true,
	});
	await expect(current.call('navigateApp', destination)).resolves.toEqual({ applied: true });
	expect(onNavigateApp.mock.calls.map(([value]) => value.slug)).toEqual(['match', 'match']);
	expect(onQuery).toHaveBeenCalledOnce();
});

it('drops invalid navigation arguments before invoking the host', async () => {
	const { negotiate, onNavigateApp } = fixture({ navigation: true });
	const remote = await negotiate();
	const valid = { slug: 'match', entries: [], hash: '' };
	for (const value of [
		null,
		{},
		{ ...valid, slug: 'a'.repeat(64) },
		{ ...valid, entries: [['id', 123]] },
		{ ...valid, entries: [['id']] },
		{ ...valid, entries: Array.from({ length: 257 }, () => ['id', 'x']) },
		{ ...valid, entries: [['id', 'é'.repeat(11000)]] },
		{ ...valid, hash: 'https://evil.example' },
		{ ...valid, hash: '#bad\n' },
		{ ...valid, hash: `#${'x'.repeat(8192)}` },
	])
		remote.send({ t: 'q', i: 'invalid', m: 'navigateApp', a: [value] });
	remote.send({ t: 'q', i: 'extra', m: 'navigateApp', a: [valid, valid] });
	await remote.call('replaceQuery', { revision: 1, entries: [] });
	expect(onNavigateApp).not.toHaveBeenCalled();
	await expect(remote.call('navigateApp', valid)).resolves.toEqual({ applied: true });
});

describe('path negotiation', () => {
	it('disables paths when the sandbox URL differs from the peer origin', async () => {
		const { negotiate, peer, onQuery } = fixture({
			paths: true,
			sandboxUrl: 'https://foreign.example/foreign/proxy/token/?provider=secret',
		});
		const remote = await negotiate();
		const connect = peer.postMessage.mock.calls.at(-1)![0];
		expect(connect).not.toHaveProperty('sandboxBasePath');
		expect(connect.capabilities).not.toContain('location-path.v1');
		await expect(
			remote.call('replaceQuery', { revision: 1, entries: [['id', '1']], path: 'studio/data/' }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledExactlyOnceWith({ revision: 1, entries: [['id', '1']] });
	});
	it.each([
		[true, true],
		[true, false],
		[false, true],
	])('host %s / notebook %s', async (enabled, peerEnabled) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { negotiate, peer, onQuery } = fixture({ paths: enabled, peerPaths: peerEnabled });
		const remote = await negotiate();
		const connect = peer.postMessage.mock.calls.at(-1)![0];
		const negotiated = enabled && peerEnabled;
		expect(connect.capabilities.includes('location-path.v1')).toBe(negotiated);
		expect(connect.sandboxBasePath).toBe(negotiated ? '/hub/proxy/token/' : undefined);
		expect(JSON.stringify(connect)).not.toContain('secret');
		await expect(
			remote.call('replaceQuery', { revision: 1, entries: [['id', '1']], path: 'studio/data/' }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenLastCalledWith({
			revision: 1,
			entries: [['id', '1']],
			...(negotiated ? { path: 'studio/data/' } : {}),
		});
		vi.setSystemTime(Date.now() + 100);
		await remote.call('replaceQuery', {
			revision: 2,
			entries: [['id', '1']],
			path: 'studio/settings/',
		});
		expect(onQuery).toHaveBeenCalledTimes(negotiated ? 2 : 1);
		if (negotiated) {
			vi.setSystemTime(Date.now() + 100);
			await remote.call('replaceQuery', { revision: 3, entries: [], path: '' });
			expect(onQuery).toHaveBeenLastCalledWith({ revision: 3, entries: [], path: '' });
		}
	});
	it('forwards an empty path so a stale saved path is cleared', async () => {
		const { negotiate, onQuery } = fixture({ paths: true });
		let search = '?__mh_path=studio%2Fdata%2F&id=1';
		onQuery.mockImplementation(((snapshot: { entries: [string, string][]; path?: string }) => {
			search = mergeNotebookQuery(search, snapshot.entries, ['provider'], snapshot.path);
			return true;
		}) as () => boolean);
		const remote = await negotiate();
		await expect(
			remote.call('replaceQuery', { revision: 1, entries: [['id', '1']], path: '' }),
		).resolves.toEqual({ applied: true });
		expect(onQuery).toHaveBeenCalledExactlyOnceWith({
			revision: 1,
			entries: [['id', '1']],
			path: '',
		});
		expect(search).toBe('?id=1');
	});
	it('rejects invalid paths before dispatch without disabling valid updates', async () => {
		const { negotiate, onQuery } = fixture({ paths: true });
		const remote = await negotiate();
		for (const path of ['../admin', '%2e%2e/admin', '//evil.example', 'x'.repeat(4097)]) {
			remote.send({
				t: 'q',
				i: 'invalid',
				m: 'replaceQuery',
				a: [{ revision: 1, entries: [], path }],
			});
		}
		await remote.call('replaceQuery', { revision: 2, entries: [], path: 'studio/data/' });
		expect(onQuery).toHaveBeenCalledExactlyOnceWith({
			revision: 2,
			entries: [],
			path: 'studio/data/',
		});
	});
});

it.each([true, false])('gates app path metadata on path capability (%s)', async (paths) => {
	const { negotiate, onNavigateApp } = fixture({ navigation: true, paths });
	const remote = await negotiate();
	await remote.call('navigateApp', {
		slug: 'match',
		entries: [
			['id', '1'],
			['__mh_path', 'studio/data/'],
		],
		hash: '',
	});
	expect(onNavigateApp).toHaveBeenCalledExactlyOnceWith({
		slug: 'match',
		entries: [['id', '1'], ...(paths ? [['__mh_path', 'studio/data/']] : [])],
		hash: '',
	});
});

it('keeps path and query unchanged on refused, throttled, or stale updates', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	const { negotiate, onQuery } = fixture({ paths: true });
	const remote = await negotiate();
	const first = { revision: 1, entries: [['id', 'one']], path: 'studio/one/' };
	onQuery.mockReturnValueOnce(false);
	await expect(remote.call('replaceQuery', first)).resolves.toEqual({ applied: false });
	vi.setSystemTime(Date.now() + 100);
	await expect(remote.call('replaceQuery', { ...first, revision: 2 })).resolves.toEqual({
		applied: true,
	});
	expect(onQuery).toHaveBeenCalledTimes(2);
	const second = { revision: 3, entries: [['id', 'two']], path: 'studio/two/' };
	await expect(remote.call('replaceQuery', second)).resolves.toEqual({ applied: false });
	expect(onQuery).toHaveBeenCalledTimes(2);
	vi.setSystemTime(Date.now() + 100);
	await expect(remote.call('replaceQuery', { ...second, revision: 4 })).resolves.toEqual({
		applied: true,
	});
	vi.setSystemTime(Date.now() + 100);
	await expect(remote.call('replaceQuery', { ...first, revision: 3 })).resolves.toEqual({
		applied: false,
	});
	expect(onQuery).toHaveBeenCalledTimes(3);
	expect(onQuery).toHaveBeenLastCalledWith({ ...second, revision: 4 });
});

it('ignores queued paths from a replaced document and resets revision tracking', async () => {
	const { negotiate, onQuery, frame } = fixture({ paths: true });
	const old = await negotiate();
	await old.call('replaceQuery', { revision: 99, entries: [], path: 'studio/old/' });
	frame.dispatchEvent(new Event('load'));
	const current = await negotiate('replacement');
	old.send({
		t: 'q',
		i: 'late',
		m: 'replaceQuery',
		a: [{ revision: 100, entries: [], path: 'studio/stale/' }],
	});
	await expect(
		current.call('replaceQuery', { revision: 0, entries: [], path: 'studio/new/' }),
	).resolves.toEqual({ applied: true });
	expect(onQuery).toHaveBeenCalledTimes(2);
	expect(onQuery).toHaveBeenLastCalledWith({ revision: 0, entries: [], path: 'studio/new/' });
});

it('rejects malformed path types without poisoning revision tracking', async () => {
	const { negotiate, onQuery } = fixture({ paths: true });
	const remote = await negotiate();
	for (const path of [null, 123, false, [], {}, ['studio/data/']]) {
		remote.send({
			t: 'q',
			i: 'invalid',
			m: 'replaceQuery',
			a: [{ revision: 999, entries: [], path }],
		});
	}
	await expect(
		remote.call('replaceQuery', { revision: 1, entries: [], path: '' }),
	).resolves.toEqual({ applied: true });
	expect(onQuery).toHaveBeenCalledExactlyOnceWith({ revision: 1, entries: [], path: '' });
});

it.each([
	{ views: true, peerViews: false },
	{ views: false, peerViews: true },
])('requires both peers to opt into editor switching (%o)', async (options) => {
	const { bridge, negotiate } = fixture(options);
	const remote = await negotiate();
	await expect(bridge.setView('edit')).resolves.toBe(false);
	expect(remote.requests).toHaveLength(0);
	await expect(remote.call('reportView', 'edit')).resolves.toEqual({ applied: false });
});

it('rejects the wrong acknowledgement and ignores a late reply after a frame reload', async () => {
	const { bridge, negotiate, frame } = fixture({ views: true });
	const remote = await negotiate();
	const malformed = bridge.setView('edit');
	remote.reply(await remote.nextRequest(), { ready: true });
	await expect(malformed).resolves.toBe(false);
	const pending = bridge.setView('edit');
	const request = await remote.nextRequest();
	frame.dispatchEvent(new Event('load'));
	remote.reply(request, { applied: true });
	await expect(pending).resolves.toBe(false);
	const replacement = await negotiate('replacement');
	const retry = bridge.setView('edit');
	replacement.reply(await replacement.nextRequest(), { applied: true });
	await expect(retry).resolves.toBe(true);
});
