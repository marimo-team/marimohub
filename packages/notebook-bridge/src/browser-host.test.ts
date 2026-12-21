import { BrowserSource } from '@marimo-hub/core/browser-workspace';
import { browserRuntimeUrl } from './browser-url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserRuntime } from './browser-host';
import { BROWSER_PROTOCOL, connectBrowserEditor } from './browser-protocol';
import type { BrowserEditor, BrowserResult } from './browser-protocol';

// birpc captures timer functions at import time.
vi.hoisted(() => vi.useFakeTimers());
afterAll(() => vi.useRealTimers());
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function fixture(save = vi.fn(async (_code: string) => {}), ready = true) {
	const peer = { postMessage: vi.fn() };
	const frame = Object.assign(new EventTarget(), {
		ownerDocument: { location: { origin: 'https://hub.example' } },
		contentWindow: peer,
		setAttribute: vi.fn(),
		removeAttribute: vi.fn(),
		src: '',
	});
	const onState = vi.fn();
	const runtime = createBrowserRuntime({
		iframe: frame as unknown as HTMLIFrameElement,
		url: 'https://{id}.runtime.example/',
		code: 'original',
		workspace: { entry: 'notebook.py', files: [], directories: [] },
		save,
		onState,
	});
	frame.dispatchEvent(new Event('load'));
	const [launch, origin, [port]] = peer.postMessage.mock.calls[0];
	expect(launch).toEqual({
		protocol: BROWSER_PROTOCOL,
		code: 'original',
		workspace: { entry: 'notebook.py', files: [], directories: [] },
	});
	expect(origin).toBe(new URL(frame.src).origin);
	const flush = vi.fn<BrowserEditor['flush']>().mockResolvedValue({ ok: true });
	const editor = connectBrowserEditor(port, { flush });
	cleanups.push(runtime.dispose, editor.dispose);
	const { rpc } = editor;
	if (ready) {
		await rpc.status.asEvent({ phase: 'ready' });
		await vi.waitFor(() =>
			expect(onState).toHaveBeenLastCalledWith({ phase: 'ready', dirty: false }),
		);
	}
	async function publish(revision: number, code: string) {
		const result = await rpc.save({ revision, code });
		if ('ok' in result) await rpc.status.asEvent({ phase: 'acknowledged', revision });
		return result;
	}
	return { runtime, frame, peer, port, rpc, flush, onState, save, publish };
}

describe('browser runtime host', () => {
	it('limits UTF-8 bytes, including non-ASCII source', () => {
		const code = 'é'.repeat(1_000_000);
		expect(BrowserSource.safeParse(code).success).toBe(true);
		expect(BrowserSource.safeParse(`${code}é`).success).toBe(false);
	});
	it('uses a fresh origin for each production launch', () => {
		const template = 'https://{id}.runtime.example/editor/';
		const first = browserRuntimeUrl(template, 'https://hub.example');
		const second = browserRuntimeUrl(template, 'https://hub.example');
		expect(first.origin).not.toBe(second.origin);
		expect(first.pathname).toBe('/editor/');
		expect(first.searchParams.get('parentOrigin')).toBe('https://hub.example');
	});
	it('only sends source to loopback from a local Hub with a different hostname', () => {
		const local = 'http://127.0.0.1:8771/';
		expect(() => browserRuntimeUrl(local, 'https://hub.example')).toThrow('loopback');
		expect(() => browserRuntimeUrl(local, 'http://127.0.0.1:5175')).toThrow('separate hostname');
		expect(browserRuntimeUrl(local, 'http://localhost:5175').hostname).toBe('127.0.0.1');
	});
	it('rejects same-origin, insecure, and credential-bearing runtime URLs', () => {
		for (const url of [
			'https://hub.example/wasm',
			'https://runtime.example/',
			'http://runtime.example/',
			'https://x:y@runtime.example/',
			'http://localhost:3000/',
		])
			expect(() => browserRuntimeUrl(url, 'http://localhost:3000')).toThrow();
	});
	it('ignores malformed, oversized and wrong-direction calls on the port', async () => {
		const f = await fixture();
		for (const m of ['constructor', 'flush', 'toString', null, {}])
			f.port.postMessage({ t: 'q', i: '1', m, a: [] });
		for (const invalid of [
			{ revision: -1, code: 'bad' },
			{ revision: 1, code: 'x'.repeat(2_000_001) },
		])
			f.port.postMessage({ t: 'q', i: '2', m: 'save', a: [invalid] });
		await f.rpc.save({ revision: 1, code: 'ok' });
		expect(f.save).toHaveBeenCalledExactlyOnceWith('ok');
	});
	it('rejects early publication and never resumes after a startup timeout', async () => {
		const f = await fixture(undefined, false);
		await expect(f.runtime.save()).rejects.toThrow('not ready');
		expect(await f.rpc.save({ revision: 1, code: 'early' })).toHaveProperty('error');
		await vi.advanceTimersByTimeAsync(120_000);
		await f.rpc.status.asEvent({ phase: 'ready' });
		expect(await f.rpc.save({ revision: 2, code: 'late' })).toHaveProperty('error');
		await expect(f.runtime.save()).rejects.toThrow('did not become ready');
		expect(f.save).not.toHaveBeenCalled();
	});
	it('does not expose an editor that failed before it became ready', async () => {
		const f = await fixture(undefined, false);
		await f.rpc.status.asEvent({ phase: 'dirty', revision: 1 });
		await f.rpc.status.asEvent({ phase: 'error', error: 'Worker failed' });
		await f.rpc.status.asEvent({ phase: 'ready' });
		await f.rpc.save({ revision: 2, code: 'late' });
		expect(f.onState).toHaveBeenLastCalledWith({
			phase: 'unavailable',
			dirty: false,
			error: 'Worker failed',
		});
		await expect(f.runtime.download()).rejects.toThrow('not ready');
		expect(f.save).not.toHaveBeenCalled();
	});
	it('does not let an unrelated autosave satisfy a flush', async () => {
		const f = await fixture();
		f.flush.mockImplementationOnce(async () => {
			await f.rpc.save({ revision: 1, code: 'autosave' });
			return { ok: true };
		});
		await expect(f.runtime.save()).rejects.toThrow('latest edits');
	});
	it('rejects empty snapshots and duplicate or stale revisions without writing', async () => {
		const f = await fixture();
		for (const value of [
			{ revision: 1, code: '' },
			{ revision: 2, code: '   ' },
		])
			expect(await f.rpc.save(value)).toHaveProperty('error');
		expect(await f.rpc.save({ revision: 3, code: 'ok' })).toMatchObject({ ok: true });
		for (const revision of [2, 3])
			expect(await f.rpc.save({ revision, code: 'stale' })).toHaveProperty('error');
		expect(f.save).toHaveBeenCalledExactlyOnceWith('ok');
	});
	it('can retry a download after a timeout without disabling saves', async () => {
		const f = await fixture();
		f.flush.mockReturnValueOnce(new Promise(() => {}));
		const result = expect(f.runtime.download()).rejects.toThrow('timed out');
		await vi.advanceTimersByTimeAsync(30_000);
		await result;
		await f.runtime.download();
		f.flush.mockImplementationOnce(() => f.publish(1, 'ok'));
		await f.runtime.save();
	});
	it('keeps autosaves dirty through worker acknowledgement, including intervening writes', async () => {
		const f = await fixture();
		f.onState.mockClear();
		await f.rpc.save({ revision: 1, code: 'saved' });
		expect(f.onState).toHaveBeenLastCalledWith({ phase: 'saving', dirty: true });
		await f.rpc.status.asEvent({ phase: 'dirty', revision: 2 });
		await f.rpc.status.asEvent({ phase: 'acknowledged', revision: 1 });
		await vi.waitFor(() =>
			expect(f.onState).toHaveBeenLastCalledWith({ phase: 'ready', dirty: true }),
		);
		expect(f.onState).not.toHaveBeenCalledWith(expect.objectContaining({ dirty: false }));
		await f.rpc.save({ revision: 2, code: 'edited' });
		await f.rpc.status.asEvent({ phase: 'acknowledged', revision: 1 });
		expect(await f.rpc.save({ revision: 3, code: 'overlapping' })).toHaveProperty('error');
		await f.rpc.status.asEvent({ phase: 'acknowledged', revision: 2 });
		await vi.waitFor(() =>
			expect(f.onState).toHaveBeenLastCalledWith({ phase: 'ready', dirty: false }),
		);
	});
	it('requires both a Hub save and an editor acknowledgement', async () => {
		const f = await fixture();
		await expect(f.runtime.save()).rejects.toThrow('latest edits');
		const gate = deferred<BrowserResult>();
		f.flush.mockImplementationOnce(async () => {
			await f.publish(1, 'saved');
			return gate.promise;
		});
		const done = vi.fn();
		const pending = f.runtime.save().then(done);
		await vi.waitFor(() => expect(f.save).toHaveBeenCalled());
		await expect(f.runtime.download()).rejects.toThrow('busy');
		expect(done).not.toHaveBeenCalled();
		gate.resolve({ ok: true, revision: 1 });
		await pending;
		expect(done).toHaveBeenCalledOnce();
	});
	it('prevents closing over edits that arrived during a save and rejects overlapping writes', async () => {
		const gate = deferred<void>();
		const f = await fixture(vi.fn(async () => gate.promise));
		f.flush.mockImplementationOnce(() => f.publish(1, 'first'));
		const result = expect(f.runtime.save()).rejects.toThrow('latest edits');
		await vi.waitFor(() => expect(f.save).toHaveBeenCalledOnce());
		await f.rpc.status.asEvent({ phase: 'dirty', revision: 2 });
		expect(await f.rpc.save({ revision: 2, code: 'second' })).toHaveProperty('error');
		expect(f.onState).toHaveBeenLastCalledWith({ phase: 'saving', dirty: true });
		gate.resolve();
		await result;
		expect(f.onState).toHaveBeenLastCalledWith({ phase: 'ready', dirty: true });
		f.flush.mockImplementationOnce(() => f.publish(2, 'second'));
		await f.runtime.save();
		expect(f.onState).toHaveBeenLastCalledWith({ phase: 'ready', dirty: false });
	});
	it('keeps changes dirty when an HTTP save completes after a runtime failure', async () => {
		const gate = deferred<void>();
		const f = await fixture(vi.fn(async () => gate.promise));
		const result = f.rpc.save({ revision: 1, code: 'edited' });
		await f.rpc.status.asEvent({ phase: 'error', error: 'Worker failed' });
		await vi.waitFor(() =>
			expect(f.onState).toHaveBeenLastCalledWith({
				phase: 'error',
				dirty: true,
				error: 'Worker failed',
			}),
		);
		gate.resolve();
		expect(await result).toEqual({ error: 'Worker failed' });
		expect(f.onState).toHaveBeenLastCalledWith({
			phase: 'error',
			dirty: true,
			error: 'Worker failed',
		});
	});
	it('guards unsaved files if the worker fails after the Hub accepted a write', async () => {
		const f = await fixture();
		const changes = {
			files: [{ path: 'binary', bytes: new Uint8Array([0, 255]) }],
			deleted: [],
			directories: [],
			removedDirectories: [],
		};
		expect(await f.rpc.save({ revision: 1, code: 'edited', changes })).toMatchObject({ ok: true });
		expect(f.save).toHaveBeenCalledExactlyOnceWith('edited', changes);
		await f.rpc.status.asEvent({ phase: 'error', error: 'Workspace scan failed' });
		await vi.waitFor(() =>
			expect(f.onState).toHaveBeenLastCalledWith({
				phase: 'error',
				dirty: true,
				error: 'Workspace scan failed',
			}),
		);
		await expect(f.runtime.save()).rejects.toThrow('Workspace scan failed');
		await f.runtime.downloadWorkspace();
		expect(f.flush).toHaveBeenCalledExactlyOnceWith('archive');
		expect(f.save).toHaveBeenCalledOnce();
	});
	it('blocks further publication after conflict but allows recovery downloads', async () => {
		const f = await fixture(
			vi.fn(async () => {
				throw new Error('Conflict');
			}),
		);
		expect(await f.rpc.save({ revision: 1, code: 'edited' })).toEqual({ error: 'Conflict' });
		await expect(f.runtime.save()).rejects.toThrow('Conflict');
		expect(await f.rpc.save({ revision: 2, code: 'again' })).toEqual({ error: 'Conflict' });
		expect(f.save).toHaveBeenCalledOnce();
		await f.runtime.download();
		expect(f.flush).toHaveBeenCalledWith('download');
	});
	it.each(['reloaded', 'closed'])(
		'rejects pending requests when %s and never resends source',
		async (reason) => {
			const f = await fixture();
			const result = expect(f.runtime.save()).rejects.toThrow(reason);
			if (reason === 'closed') f.runtime.dispose();
			else f.frame.dispatchEvent(new Event('load'));
			await result;
			expect(f.peer.postMessage).toHaveBeenCalledOnce();
		},
	);
	it('times out an unacknowledged save without reporting success', async () => {
		const f = await fixture();
		f.flush.mockReturnValueOnce(new Promise(() => {}));
		const result = expect(f.runtime.save()).rejects.toThrow('timed out');
		await vi.advanceTimersByTimeAsync(30_000);
		await result;
		expect(f.onState.mock.calls.at(-1)![0].phase).toBe('error');
	});
});
