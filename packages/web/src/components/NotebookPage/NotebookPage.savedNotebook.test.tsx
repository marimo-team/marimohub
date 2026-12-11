import { expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { eventStreamResponse } from '@/test/eventStream';
import { makeFetch, renderPage, runningSession, sessionPosts } from './NotebookPage.testWorld';

const URL = 'https://sandbox.example/proxy/token/';

/** A start whose event stream the test drives, over the page's usual canned responses. */
function streamedStart() {
	const impl = makeFetch({ role: 'editor' });
	const stream = eventStreamResponse();
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
			String(url).endsWith('/sessions') && init?.method === 'POST'
				? stream.response
				: impl(url, init),
		),
	);
	return async (event: string, data: unknown) => {
		await act(async () => {
			stream.send(event, data);
			await Promise.resolve();
		});
	};
}

it('shows the saved notebook during startup and keeps its frame when the sandbox runs', async () => {
	const send = streamedStart();
	renderPage();
	await send('progress', {
		phase: 'allocating',
		started_at: new Date().toISOString(),
		attempt: 1,
		observed: ['allocating'],
	});
	expect(await screen.findByText('Starting your notebook')).toBeInTheDocument();
	expect(document.querySelector('iframe')).toBeNull();

	await send('editor-page', { url: URL });
	const frame = await waitFor(() => {
		const iframe = document.querySelector('iframe');
		expect(iframe).not.toBeNull();
		return iframe!;
	});
	expect(frame.getAttribute('src')).toContain(URL);
	// No startup notice joins the frame: one that left when the sandbox ran would resize it.
	expect(screen.queryByText('Starting your notebook')).toBeNull();
	expect(screen.queryByLabelText('Session startup')).toBeNull();

	await send('result', { success: true, data: runningSession({ sandbox_url: URL }) });
	expect(await screen.findByRole('button', { name: /Session Running/ })).toBeInTheDocument();
	// A remount would reload marimo and discard the page that just attached.
	expect(document.querySelector('iframe')).toBe(frame);
});

it('replaces the saved notebook with the failure when startup fails', async () => {
	const send = streamedStart();
	renderPage();
	await send('editor-page', { url: URL });
	await waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());

	await send('error', {
		success: false,
		error: { code: 'SERVICE_UNAVAILABLE', message: 'No sandbox capacity', status: 503 },
	});
	await waitFor(() => expect(document.querySelector('iframe')).toBeNull());
	expect(await screen.findByRole('button', { name: /Session Failed/ })).toBeInTheDocument();
});

it('falls back to the startup view when the saved notebook answers with an error body', async () => {
	const send = streamedStart();
	renderPage();
	await send('editor-page', { url: URL });
	const frame = await waitFor(() => {
		const iframe = document.querySelector('iframe');
		expect(iframe).not.toBeNull();
		return iframe!;
	});
	Object.defineProperty(frame, 'contentDocument', {
		get: () => ({ contentType: 'application/json' }),
	});
	fireEvent.load(frame);
	await waitFor(() => expect(document.querySelector('iframe')).toBeNull());
	expect(screen.getByText('Starting sandbox...')).toBeInTheDocument();

	await send('result', { success: true, data: runningSession({ sandbox_url: URL }) });
	// A new frame loads the live editor, so the error body is not kept.
	await waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
	expect(document.querySelector('iframe')).not.toBe(frame);
});

it.each([null, '<html>saved outputs</html>'])(
	'defers compute until Start editor with snapshot %s',
	async (html) => {
		const fetch = makeFetch({ role: 'editor', previewStartup: 'lazy', html });
		vi.stubGlobal('fetch', fetch);
		renderPage();
		const start = await screen.findByRole('button', { name: 'Start editor' });
		if (html) await waitFor(() => expect(document.querySelector('iframe')?.srcdoc).toBe(html));
		else await screen.findByText('No outputs yet');
		fireEvent.click(screen.getByRole('button', { name: 'Source' }));
		await screen.findByText('print("saved source")');
		expect(sessionPosts(fetch)).toHaveLength(0);
		fireEvent.click(start);
		await screen.findByRole('button', { name: /Session Running/ });
		expect(sessionPosts(fetch)).toHaveLength(1);
	},
);
