import { describe, expect, it, vi } from 'vitest';
import { connectRenderShell } from './shell';
import type { FastRenderAdapter, FastRenderEditor, RenderCommand } from './contract';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function world(baseUrl = 'https://hub.test/fast-render.html') {
	const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null } as unknown as MessagePort;
	const editor = {
		attachRuntime: vi.fn<FastRenderEditor['attachRuntime']>().mockResolvedValue(),
		dispose: vi.fn(),
	};
	const mount = vi.fn<FastRenderAdapter['mount']>().mockResolvedValue(editor);
	const adapter: FastRenderAdapter = { version: 1, mount };
	const loadModule = vi.fn().mockResolvedValue({ fastRenderAdapter: adapter });
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}'));
	const dispose = connectRenderShell({
		port,
		element: document.createElement('div'),
		baseUrl,
		loadModule,
		fetch,
	});
	const command = (data: RenderCommand) =>
		Promise.resolve(port.onmessage?.call(port, new MessageEvent('message', { data })));
	const mounted = () => command({ type: 'mount', moduleUrl: '/preview.js', notebookId: 'p:n' });
	return { port, editor, mount, adapter, loadModule, fetch, dispose, command, mounted };
}

describe('preview adapter failure and cancellation', () => {
	it.each(['/', '/marimohub/', '/team%20one/hub/'])(
		'uses the shell deployment prefix %s for snapshot requests',
		async (prefix) => {
			const env = world(`https://hub.test${prefix}fast-render.html?ignored=1#ignored`);
			await env.mounted();
			const url = `https://hub.test${prefix}api/render/v1`;
			expect(env.fetch).toHaveBeenCalledWith(`${url}/notebooks/p%3An`, expect.any(Object));
			expect(env.mount).toHaveBeenCalledWith(
				expect.objectContaining({ host: { url, notebookId: 'p:n' } }),
			);
		},
	);
	it('closes cleanly when the parent port stops accepting messages', async () => {
		const env = world();
		vi.mocked(env.port.postMessage).mockImplementation(() => {
			throw new Error('closed channel');
		});
		await expect(env.mounted()).resolves.toBeUndefined();
		expect(env.editor.dispose).toHaveBeenCalledOnce();
		expect(env.port.close).toHaveBeenCalledOnce();
	});
	it('never mounts when disposal races an outstanding availability request', async () => {
		const env = world();
		const response = deferred<Response>();
		env.fetch.mockReturnValue(response.promise);
		const mounting = env.mounted();
		env.dispose();
		expect(env.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
		response.resolve(new Response('{}'));
		await mounting;
		expect(env.mount).not.toHaveBeenCalled();
		expect(env.port.postMessage).not.toHaveBeenCalled();
	});
	it('rejects a cross-origin runtime before attempting attachment', async () => {
		const env = world();
		await env.mounted();
		await env.command({ type: 'attach', url: 'https://foreign.test/runtime', generation: 1 });
		expect(env.editor.attachRuntime).not.toHaveBeenCalled();
		expect(env.port.postMessage).toHaveBeenLastCalledWith({ type: 'failed' });
		expect(env.editor.dispose).toHaveBeenCalledOnce();
	});
	it.each([401, 403, 404, 500])(
		'falls back and closes when the snapshot request returns %i',
		async (status) => {
			const env = world();
			env.fetch.mockResolvedValue(new Response('{}', { status }));
			await env.mounted();
			expect(env.mount).not.toHaveBeenCalled();
			expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
			expect(env.port.close).toHaveBeenCalledOnce();
		},
	);
	it.each(['module-rejected', 'fetch-rejected', 'wrong-version', 'mount-rejected'])(
		'falls back on %s',
		async (failure) => {
			const env = world();
			if (failure === 'module-rejected')
				env.loadModule.mockRejectedValue(new Error('missing module'));
			if (failure === 'fetch-rejected') env.fetch.mockRejectedValue(new Error('offline'));
			if (failure === 'wrong-version')
				env.loadModule.mockResolvedValue({ fastRenderAdapter: { version: 2 } });
			if (failure === 'mount-rejected') env.mount.mockRejectedValue(new Error('invalid snapshot'));
			await env.mounted();
			expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
			expect(env.port.close).toHaveBeenCalledOnce();
		},
	);
	it('rejects an untrusted module before fetching or importing', async () => {
		const env = world();
		await env.command({
			type: 'mount',
			moduleUrl: 'https://foreign.test/editor.js',
			notebookId: 'p:n',
		});
		expect(env.fetch).not.toHaveBeenCalled();
		expect(env.loadModule).not.toHaveBeenCalled();
		expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
	});
	it('disposes a late mount once without acknowledging a dead page', async () => {
		const env = world();
		const pending = deferred<FastRenderEditor>();
		env.mount.mockReturnValue(pending.promise);
		const mounting = env.mounted();
		await vi.waitFor(() => expect(env.mount).toHaveBeenCalledOnce());
		env.dispose();
		expect(env.mount.mock.calls[0][0].signal.aborted).toBe(true);
		pending.resolve(env.editor);
		await mounting;
		env.dispose();
		expect(env.editor.dispose).toHaveBeenCalledOnce();
		expect(env.port.postMessage).not.toHaveBeenCalled();
		expect(env.port.close).toHaveBeenCalledOnce();
	});
	it('aborts attachment and closes the port even if editor disposal throws', async () => {
		const env = world();
		await env.mounted();
		const pending = deferred<void>();
		env.editor.attachRuntime.mockReturnValue(pending.promise);
		const attaching = env.command({ type: 'attach', url: '/proxy/one/', generation: 1 });
		env.editor.dispose.mockImplementation(() => {
			throw new Error('broken adapter cleanup');
		});
		expect(() => env.dispose()).not.toThrow();
		expect(env.editor.attachRuntime.mock.calls[0][0].signal.aborted).toBe(true);
		pending.resolve();
		await attaching;
		env.dispose();
		expect(env.editor.dispose).toHaveBeenCalledOnce();
		expect(env.port.close).toHaveBeenCalledOnce();
		expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'mounted' });
	});
	it('ignores a rejected superseded attachment and only acknowledges its replacement', async () => {
		const env = world();
		await env.mounted();
		const first = deferred<void>();
		const second = deferred<void>();
		env.editor.attachRuntime.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
		const one = env.command({ type: 'attach', url: '/proxy/one/', generation: 1 });
		const two = env.command({ type: 'attach', url: '/proxy/two/', generation: 2 });
		expect(env.editor.attachRuntime.mock.calls[0][0].signal.aborted).toBe(true);
		first.reject(new Error('aborted'));
		second.resolve();
		await Promise.all([one, two]);
		expect(env.port.postMessage).toHaveBeenLastCalledWith({ type: 'live', generation: 2 });
		expect(env.port.postMessage).toHaveBeenCalledTimes(2);
		env.dispose();
	});
	it('disposes an editor that cannot attach and never reports mounted', async () => {
		const env = world();
		env.mount.mockResolvedValue({ dispose: env.editor.dispose } as unknown as FastRenderEditor);
		await env.mounted();
		expect(env.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'failed' });
		expect(env.editor.dispose).toHaveBeenCalledOnce();
	});
	it('falls back once and disposes when the current runtime attachment rejects', async () => {
		const env = world();
		await env.mounted();
		env.editor.attachRuntime.mockRejectedValue(new Error('bootstrap denied'));
		await env.command({ type: 'attach', url: '/proxy/one/', generation: 1 });
		expect(env.port.postMessage).toHaveBeenLastCalledWith({ type: 'failed' });
		expect(env.editor.dispose).toHaveBeenCalledOnce();
		expect(env.port.close).toHaveBeenCalledOnce();
	});
});
