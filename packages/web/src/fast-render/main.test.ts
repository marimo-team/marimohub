import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRenderShell } from './shell';

vi.mock('./shell', () => ({ connectRenderShell: vi.fn() }));
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(connectRenderShell).mockReset();
});

describe('preview shell connection boundary', () => {
	it('only accepts one connection from its same-origin parent and disposes on pagehide', async () => {
		vi.resetModules();
		const listeners = new Map<string, EventListenerOrEventListenerObject>();
		vi.spyOn(window, 'addEventListener').mockImplementation((type, listener) => {
			listeners.set(type, listener);
		});
		const dispose = vi.fn();
		vi.mocked(connectRenderShell).mockReturnValue(dispose);
		await import('./main');
		const message = listeners.get('message') as EventListener;
		const port = {} as MessagePort;
		const connect = (overrides: MessageEventInit = {}) =>
			message(
				new MessageEvent('message', {
					origin: location.origin,
					source: parent,
					data: { type: 'marimohub:fast-render' },
					ports: [port],
					...overrides,
				}),
			);
		connect({ origin: 'https://foreign.test' });
		connect({ source: null });
		connect({ data: null });
		connect({ ports: [] });
		expect(connectRenderShell).not.toHaveBeenCalled();
		connect();
		connect();
		expect(connectRenderShell).toHaveBeenCalledOnce();
		expect(connectRenderShell).toHaveBeenCalledWith(
			expect.objectContaining({ port, baseUrl: location.href }),
		);
		(listeners.get('pagehide') as EventListener)(new Event('pagehide'));
		expect(dispose).toHaveBeenCalledOnce();
	});
});
