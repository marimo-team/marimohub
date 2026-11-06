import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { FastNotebookFrame } from './FastNotebookFrame';
import type { RenderStatus } from '@/fast-render/contract';

let channels: FakeChannel[];
class FakePort {
	postMessage = vi.fn();
	close = vi.fn();
	onmessage?: (event: { data: RenderStatus }) => void;
}
class FakeChannel {
	port1 = new FakePort();
	port2 = new FakePort();
	constructor() {
		channels.push(this);
	}
}
const status = (value: RenderStatus) =>
	act(() => channels.at(-1)!.port1.onmessage?.({ data: value }));
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
beforeEach(() => {
	channels = [];
	vi.useFakeTimers();
	vi.stubGlobal('MessageChannel', FakeChannel);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('fast render handoff', () => {
	it('keeps the iframe through mount and attachment and cancels fallback deadlines', async () => {
		const fallback = vi.fn();
		const props = { notebookId: 'p:n', moduleUrl: '/preview.js', title: 'N', onFallback: fallback };
		const view = render(<FastNotebookFrame {...props} />);
		const iframe = screen.getByTitle('N');
		fireEvent.load(iframe);
		expect(channels[0].port1.postMessage).toHaveBeenCalledWith({
			type: 'mount',
			moduleUrl: '/preview.js',
			notebookId: 'p:n',
		});
		status({ type: 'mounted' });
		await advance(20_000);
		expect(fallback).not.toHaveBeenCalled();
		view.rerender(<FastNotebookFrame {...props} runtimeUrl="/proxy/token/" />);
		expect(screen.getByTitle('N')).toBe(iframe);
		expect(channels[0].port1.postMessage).toHaveBeenLastCalledWith({
			type: 'attach',
			url: `${location.origin}/proxy/token/`,
			generation: 1,
		});
		status({ type: 'live', generation: 1 });
		await advance(20_000);
		expect(fallback).not.toHaveBeenCalled();
		expect(screen.queryByRole('status')).not.toBeInTheDocument();
		view.unmount();
		expect(channels[0].port1.postMessage).toHaveBeenLastCalledWith({ type: 'dispose' });
		expect(channels[0].port1.close).toHaveBeenCalled();
	});
	it('falls back if the shell never mounts', async () => {
		const fallback = vi.fn();
		render(
			<FastNotebookFrame
				notebookId="p:n"
				moduleUrl="/preview.js"
				title="N"
				onFallback={fallback}
			/>,
		);
		await advance(10_000);
		expect(fallback).toHaveBeenCalledOnce();
	});
	it('ignores stale attachment acknowledgements and times out the current attempt', async () => {
		const fallback = vi.fn();
		const props = { notebookId: 'p:n', moduleUrl: '/preview.js', title: 'N', onFallback: fallback };
		const view = render(<FastNotebookFrame {...props} runtimeUrl="/proxy/one/" />);
		fireEvent.load(screen.getByTitle('N'));
		status({ type: 'mounted' });
		view.rerender(<FastNotebookFrame {...props} runtimeUrl="/proxy/two/" />);
		status({ type: 'live', generation: 1 });
		await advance(15_000);
		expect(fallback).toHaveBeenCalledOnce();
	});
	it('rejects cross-origin runtime URLs', async () => {
		const fallback = vi.fn();
		render(
			<FastNotebookFrame
				notebookId="p:n"
				moduleUrl="/preview.js"
				title="N"
				runtimeUrl="https://foreign.example/"
				onFallback={fallback}
			/>,
		);
		fireEvent.load(screen.getByTitle('N'));
		status({ type: 'mounted' });
		expect(fallback).toHaveBeenCalledOnce();
		expect(channels[0].port1.postMessage).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: 'attach' }),
		);
	});
});
