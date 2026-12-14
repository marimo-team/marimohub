import { expect, it, vi } from 'vitest';
import { Link } from 'react-router-dom';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { eventStreamResponse } from '@/test/eventStream';
import {
	makeFetch,
	NID,
	PID,
	renderPage,
	runningSession,
	sessionPosts,
} from './NotebookPage.testWorld';

const URL = 'https://sandbox.example/proxy/token/';

function failPreviewReads(fetch: ReturnType<typeof makeFetch>, path: RegExp) {
	vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) =>
		path.test(String(url))
			? Response.json(
					{ success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Offline' } },
					{ status: 503 },
				)
			: fetch(url, init),
	);
}

/** A start whose event stream the test drives, over the page's usual canned responses. */
function streamedStart(previewStartup: 'eager' | 'lazy' = 'eager') {
	const impl = makeFetch({ role: 'editor', previewStartup });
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

it('keeps the source visible during lazy admission until the editor frame is available', async () => {
	const send = streamedStart('lazy');
	renderPage();
	const source = await screen.findByText('print("saved source")');
	fireEvent.click(screen.getByRole('button', { name: 'Start editor' }));
	await screen.findByText('Starting editor…');
	expect(source).toBeInTheDocument();
	expect(screen.queryByRole('button', { name: 'Start editor' })).toBeNull();
	await send('editor-page', { url: URL });
	await waitFor(() => expect(document.querySelector('iframe')?.src).toContain(URL));
	expect(source).not.toBeInTheDocument();
	await send('result', { success: true, data: runningSession({ sandbox_url: URL }) });
	await screen.findByRole('button', { name: /Session Running/ });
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
		renderPage();
		const start = await screen.findByRole('button', { name: 'Start editor' });
		if (html) await waitFor(() => expect(document.querySelector('iframe')?.srcdoc).toBe(html));
		else {
			await screen.findByText('print("saved source")');
			expect(screen.getByRole('button', { name: 'Source' })).toHaveAttribute(
				'aria-pressed',
				'true',
			);
		}
		fireEvent.click(screen.getByRole('button', { name: 'Outputs' }));
		if (!html) await screen.findByText('No outputs yet');
		fireEvent.click(screen.getByRole('button', { name: 'Source' }));
		await screen.findByText('print("saved source")');
		expect(sessionPosts(fetch)).toHaveLength(0);
		fireEvent.click(start);
		await screen.findByRole('button', { name: /Session Running/ });
		expect(sessionPosts(fetch)).toHaveLength(1);
	},
);

it('does not start a session when a reader scrolls and closes the preview', async () => {
	const fetch = makeFetch({ role: 'editor', previewStartup: 'lazy', html: '<p>saved</p>' });
	const view = renderPage();
	fireEvent.click(await screen.findByRole('button', { name: 'Source' }));
	fireEvent.scroll(await screen.findByText('print("saved source")'));
	fireEvent.click(screen.getByRole('button', { name: 'Outputs' }));
	await waitFor(() => expect(document.querySelector('iframe')?.srcdoc).toBe('<p>saved</p>'));
	view.unmount();
	expect(sessionPosts(fetch)).toHaveLength(0);
});

it.each([
	{ variant: 'app', sourceType: 'local', entryNotebook: 'notebook.py' },
	{ variant: 'edit', sourceType: 'git', entryNotebook: 'notebook.py' },
	{ variant: 'edit', sourceType: 'local', entryNotebook: 'notes.md' },
] as const)(
	'preserves normal startup for $variant $sourceType $entryNotebook',
	async ({ variant, sourceType, entryNotebook }) => {
		const fetch = makeFetch({ role: 'editor', previewStartup: 'lazy', sourceType, entryNotebook });
		renderPage(variant);
		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
		expect(screen.queryByRole('button', { name: 'Start editor' })).toBeNull();
	},
);

it('keeps a failed output and source read offline, then respects denied admission', async () => {
	const impl = makeFetch({
		role: 'editor',
		previewStartup: 'lazy',
		createError: { code: 'FORBIDDEN', message: 'Editor access was revoked', status: 403 },
	});
	failPreviewReads(impl, /\/(html|versions\/ver-2)$/);
	renderPage();
	await screen.findByText('Could not load the saved source.');
	fireEvent.click(screen.getByRole('button', { name: 'Outputs' }));
	await screen.findByText('Failed to load the notebook outputs.');
	fireEvent.click(screen.getByRole('button', { name: 'Source' }));
	await screen.findByText('Could not load the saved source.');
	expect(sessionPosts(impl)).toHaveLength(0);
	fireEvent.click(screen.getByRole('button', { name: 'Start editor' }));
	await screen.findByText('Editor access was revoked');
	expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
	expect(document.querySelector('iframe')).toBeNull();
	expect(sessionPosts(impl)).toHaveLength(1);
});

it('checks exclusive ownership only after activation and waits for the reader’s choice', async () => {
	const fetch = makeFetch({
		role: 'editor',
		previewStartup: 'lazy',
		editorSharing: 'exclusive',
		editorOwner: { id: 'other', activity: 'active' },
	});
	renderPage();
	await screen.findByText('print("saved source")');
	expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/editor-session'))).toBe(false);
	fireEvent.click(screen.getByRole('button', { name: 'Start editor' }));
	await screen.findByText(/owns the saved editing session/);
	expect(sessionPosts(fetch)).toHaveLength(0);
	expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/takeover'))).toBe(false);
	fireEvent.click(screen.getByRole('button', { name: 'Open temporary sandbox' }));
	await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
	expect(JSON.parse(String(sessionPosts(fetch)[0]?.[1]?.body))).toMatchObject({
		edit_intent: 'temporary',
	});
});

it.each(['editor', 'viewer'] as const)(
	'uses the offline preview for role %s when startup capabilities are unavailable',
	async (role) => {
		const impl = makeFetch({ role, html: '<html>saved</html>' });
		failPreviewReads(impl, /\/capabilities/);
		renderPage();
		await waitFor(() =>
			expect(document.querySelector('iframe')?.srcdoc).toBe('<html>saved</html>'),
		);
		expect(sessionPosts(impl)).toHaveLength(0);
		if (role === 'viewer') {
			expect(screen.queryByRole('button', { name: 'Start editor' })).toBeNull();
		} else {
			fireEvent.click(screen.getByRole('button', { name: 'Start editor' }));
			await screen.findByRole('button', { name: /Session Running/ });
			expect(sessionPosts(impl)).toHaveLength(1);
		}
	},
);

it('requires a new gesture after navigating from a live editor to another notebook', async () => {
	const impl = makeFetch({ role: 'editor', previewStartup: 'lazy', html: '<html>outputs</html>' });
	const fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
		impl(String(url).replace('/notebooks/next', `/notebooks/${NID}`), init),
	);
	vi.stubGlobal('fetch', fetch);
	renderPage('edit', {
		controls: <Link to={`/projects/${PID}/notebooks/next`}>Next notebook</Link>,
	});
	fireEvent.click(await screen.findByRole('button', { name: 'Start editor' }));
	await screen.findByRole('button', { name: /Session Running/ });
	fireEvent.click(screen.getByRole('link', { name: 'Next notebook' }));
	await screen.findByRole('button', { name: 'Start editor' });
	await waitFor(() =>
		expect(document.querySelector('iframe')?.srcdoc).toBe('<html>outputs</html>'),
	);
	expect(sessionPosts(fetch).map(([url]) => String(url))).toEqual([
		expect.stringContaining(`/notebooks/${NID}/sessions`),
	]);
	fireEvent.click(screen.getByRole('button', { name: 'Start editor' }));
	await screen.findByRole('button', { name: /Session Running/ });
	expect(sessionPosts(fetch).map(([url]) => String(url))).toEqual([
		expect.stringContaining(`/notebooks/${NID}/sessions`),
		expect.stringContaining('/notebooks/next/sessions'),
	]);
});

it('keeps an exclusive editor locked when the ownership check fails and takeover is cancelled', async () => {
	const fetch = makeFetch({
		role: 'editor',
		previewStartup: 'lazy',
		editorSharing: 'exclusive',
		editorOwner: { id: 'other', activity: 'active' },
		editorStateFailures: 1,
	});
	renderPage();
	fireEvent.click(await screen.findByRole('button', { name: 'Start editor' }));
	await screen.findByText('Unable to check who owns the editor sandbox.');
	expect(sessionPosts(fetch)).toHaveLength(0);
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	fireEvent.click(await screen.findByRole('button', { name: 'Take over editing' }));
	fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(screen.getByText(/owns the saved editing session/)).toBeInTheDocument();
	expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/takeover'))).toBe(false);
	expect(sessionPosts(fetch)).toHaveLength(0);
});

it('requires explicit retry after a lazy start fails, even with repeated activation', async () => {
	const options: Parameters<typeof makeFetch>[0] = {
		role: 'editor',
		previewStartup: 'lazy',
		createError: { code: 'COMPUTE_UNAVAILABLE', message: 'No capacity', status: 503 },
	};
	const fetch = makeFetch(options);
	renderPage();
	const button = await screen.findByRole('button', { name: 'Start editor' });
	act(() => {
		fireEvent.click(button);
		fireEvent.click(button);
	});
	await screen.findByText('No capacity');
	expect(sessionPosts(fetch)).toHaveLength(1);
	expect(screen.queryByText('Starting editor…')).toBeNull();
	expect(document.querySelector('iframe')).toBeNull();
	options.createError = undefined;
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	await screen.findByRole('button', { name: /Session Running/ });
	expect(sessionPosts(fetch)).toHaveLength(2);
});
