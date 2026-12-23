import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as ApiHooks from '@/api/hooks';
import { BrowserNotebookPage } from './BrowserNotebookPage';
import { createBrowserRuntime } from '@marimo-hub/notebook-bridge/browser-host';
import { loadBrowserSource, saveBrowserSource, saveBrowserWorkspace } from '@/api/browserRuntime';

vi.mock('@/api/hooks', async (importOriginal) => ({
	...(await importOriginal<typeof ApiHooks>()),
	useCapabilitiesQuery: () => ({ data: { jobs: { available: true } } }),
	capabilitiesQueryOptions: () => ({
		queryKey: ['capabilities'],
		queryFn: async () => ({ browser_runtime_url: 'https://{id}.runtime.example/' }),
	}),
}));
vi.mock('@/api/browserRuntime', () => ({
	loadBrowserSource: vi.fn(),
	saveBrowserSource: vi.fn(),
	saveBrowserWorkspace: vi.fn(),
}));
vi.mock('@marimo-hub/notebook-bridge/browser-host', () => ({ createBrowserRuntime: vi.fn() }));
const handle = {
	save: vi.fn<() => Promise<void>>(),
	download: vi.fn<() => Promise<void>>(),
	downloadWorkspace: vi.fn<() => Promise<void>>(),
	dispose: vi.fn(),
};
beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(loadBrowserSource).mockResolvedValue({
		code: 'original',
		title: 'Demo',
		revision: '"one"',
		workspaceRevision: 'start',
		workspace: { entry: 'notebook.py', directories: [], files: [] },
	});
	vi.mocked(saveBrowserSource).mockResolvedValue('"two"');
	handle.save.mockResolvedValue();
	handle.download.mockResolvedValue();
	vi.mocked(createBrowserRuntime).mockImplementation((options) => {
		options.onState({ phase: 'ready', dirty: false });
		return handle;
	});
});
function mount(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	const router = createMemoryRouter(
		[
			{ path: '/projects/:pid/notebooks/:nid/browser', element: <BrowserNotebookPage /> },
			{ path: '/projects/p', element: <p>Project</p> },
			{ path: '/history', element: <p>Previous page</p> },
		],
		{ initialEntries: ['/history', '/projects/p/notebooks/n/browser'] },
	);
	render(
		<QueryClientProvider client={client}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}
async function expectEditorClosed(destination: string) {
	await screen.findByText(destination);
	await waitFor(() => expect(handle.dispose).toHaveBeenCalledOnce());
}

describe('browser notebook page', () => {
	it('warns about unsaved browser changes without leaving the notebook', async () => {
		const cache = new QueryClient();
		cache.setQueryData(['capabilities'], {
			browser_runtime_url: 'https://{id}.runtime.example/',
			jobs: { available: true },
		});
		mount(cache);
		await screen.findByText('Saved to Hub');
		const { onState } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		act(() => onState({ phase: 'ready', dirty: true }));
		fireEvent.click(screen.getByRole('button', { name: 'New job' }));
		const dialog = await screen.findByRole('dialog', { name: 'New job' });
		expect(dialog).toHaveTextContent('latest saved version of Demo');
		expect(dialog).toHaveTextContent('You have unsaved changes');
		expect(handle.dispose).not.toHaveBeenCalled();
		expect(handle.save).not.toHaveBeenCalled();
	});

	it.each(['loading', 'error'] as const)(
		'can leave a %s runtime without losing edits',
		async (phase) => {
			vi.mocked(createBrowserRuntime).mockImplementation((options) => {
				options.onState({
					phase,
					dirty: false,
					...(phase === 'error' ? { error: 'Startup failed' } : {}),
				});
				return handle;
			});
			handle.save.mockRejectedValue(new Error('Browser runtime is not ready'));
			mount();
			await waitFor(() => expect(createBrowserRuntime).toHaveBeenCalled());
			fireEvent.click(screen.getByRole('button', { name: 'Back to project' }));
			await expectEditorClosed('Project');
			expect(handle.save).not.toHaveBeenCalled();
		},
	);

	it('keeps a dirty editor mounted when the query cache is invalidated', async () => {
		const cache = new QueryClient();
		mount(cache);
		await screen.findByText('Saved to Hub');
		const { onState } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		act(() => onState({ phase: 'ready', dirty: true }));
		await act(() => cache.invalidateQueries());
		expect(loadBrowserSource).toHaveBeenCalledOnce();
		expect(handle.dispose).not.toHaveBeenCalled();
		const unload = new Event('beforeunload', { cancelable: true });
		window.dispatchEvent(unload);
		expect(unload.defaultPrevented).toBe(true);
	});

	it('guards browser history navigation and preserves the original destination', async () => {
		const router = mount();
		await screen.findByText('Saved to Hub');
		const { onState } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		act(() => onState({ phase: 'ready', dirty: true }));
		await act(() => router.navigate(-1));
		fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(handle.dispose).not.toHaveBeenCalled();
		await act(() => router.navigate(-1));
		fireEvent.click(await screen.findByRole('button', { name: 'Leave without saving' }));
		await expectEditorClosed('Previous page');
		expect(handle.save).not.toHaveBeenCalled();
	});

	it('leaves directly when the final save reports clean in the same turn', async () => {
		mount();
		await screen.findByText('Saved to Hub');
		const { onState } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		act(() => onState({ phase: 'ready', dirty: true }));
		handle.save.mockImplementationOnce(async () => onState({ phase: 'ready', dirty: false }));
		fireEvent.click(screen.getByRole('button', { name: 'Back to project' }));
		await expectEditorClosed('Project');
		expect(handle.save).toHaveBeenCalledOnce();
	});

	it('uses the authenticated source and advances the precondition after each save', async () => {
		mount();
		await screen.findByText('Saved to Hub');
		const options = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		expect(options.code).toBe('original');
		await act(() => options.save('first'));
		await act(() => options.save('second'));
		expect(saveBrowserSource).toHaveBeenNthCalledWith(1, 'p', 'n', 'first', '"one"');
		expect(saveBrowserSource).toHaveBeenNthCalledWith(2, 'p', 'n', 'second', '"two"');
	});
	it('advances the correct preconditions across alternating file and source saves', async () => {
		vi.mocked(saveBrowserWorkspace)
			.mockResolvedValueOnce({ revision: '"files"', workspaceRevision: 'updated' })
			.mockResolvedValueOnce({ revision: '"final"', workspaceRevision: 'last' });
		mount();
		await screen.findByText('Saved to Hub');
		const { save } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		const changes = { files: [], directories: ['empty'], removedDirectories: [], deleted: [] };
		await act(() => save('first', changes));
		await act(() => save('second'));
		await act(() => save('third', { ...changes, directories: ['other'] }));
		expect(saveBrowserWorkspace).toHaveBeenNthCalledWith(
			1,
			'p',
			'n',
			'first',
			'"one"',
			'start',
			changes,
		);
		expect(saveBrowserSource).toHaveBeenCalledExactlyOnceWith('p', 'n', 'second', '"files"');
		expect(saveBrowserWorkspace).toHaveBeenNthCalledWith(2, 'p', 'n', 'third', '"two"', 'updated', {
			...changes,
			directories: ['other'],
		});
		expect(createBrowserRuntime).toHaveBeenCalledOnce();
	});
	it('keeps the editor after failed save-and-stop and still offers download', async () => {
		handle.save.mockRejectedValue(new Error('Source changed'));
		mount();
		await screen.findByText('Saved to Hub');
		fireEvent.click(screen.getByRole('button', { name: 'Save and stop' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('Source changed');
		expect(screen.getByTitle('Browser notebook')).toBeInTheDocument();
		expect(handle.dispose).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Download Python' }));
		await waitFor(() => expect(handle.download).toHaveBeenCalledOnce());
	});
	it('waits for save acknowledgement before removing the runtime', async () => {
		let acknowledge!: () => void;
		handle.save.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					acknowledge = resolve;
				}),
		);
		mount();
		await screen.findByText('Saved to Hub');
		fireEvent.click(screen.getByRole('button', { name: 'Save and stop' }));
		expect(handle.dispose).not.toHaveBeenCalled();
		await act(async () => acknowledge());
		await screen.findByText('Your notebook is saved. The browser kernel has stopped.');
		expect(screen.queryByTitle('Browser notebook')).not.toBeInTheDocument();
		expect(handle.dispose).toHaveBeenCalledOnce();
	});
	it('never fetches source when browser editing is disabled', async () => {
		const cache = new QueryClient();
		cache.setQueryData(['capabilities'], {});
		mount(cache);
		expect(await screen.findByRole('alert')).toHaveTextContent('not enabled');
		expect(loadBrowserSource).not.toHaveBeenCalled();
		expect(createBrowserRuntime).not.toHaveBeenCalled();
	});

	it('removes a failed startup and disables commands that have no live editor', async () => {
		vi.mocked(createBrowserRuntime).mockImplementation(() => {
			throw new Error('Source limit exceeded');
		});
		mount();
		expect(await screen.findByRole('alert')).toHaveTextContent('Source limit exceeded');
		expect(screen.queryByTitle('Browser notebook')).toBeNull();
		for (const name of ['Download Python', 'Save', 'Save and stop'])
			expect(screen.getByRole('button', { name })).toBeDisabled();
		fireEvent.click(screen.getByRole('button', { name: 'Back to project' }));
		await screen.findByText('Project');
	});

	it('lets users cancel a discard after a conflict and leave explicitly without another write', async () => {
		mount();
		await screen.findByText('Saved to Hub');
		const { onState } = vi.mocked(createBrowserRuntime).mock.calls[0][0];
		act(() => onState({ phase: 'error', dirty: true, error: 'Source changed' }));
		expect(screen.getByRole('button', { name: 'Save and stop' })).toBeDisabled();
		const back = screen.getByRole('button', { name: 'Back to project' });
		fireEvent.click(back);
		fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(handle.dispose).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Download Python' }));
		await waitFor(() => expect(handle.download).toHaveBeenCalledOnce());
		fireEvent.click(back);
		fireEvent.click(await screen.findByRole('button', { name: 'Leave without saving' }));
		await expectEditorClosed('Project');
		expect(handle.save).not.toHaveBeenCalled();
	});

	it('distinguishes download failure from a failed save', async () => {
		handle.download.mockRejectedValueOnce(new Error('Download timed out'));
		mount();
		await screen.findByText('Saved to Hub');
		fireEvent.click(screen.getByRole('button', { name: 'Download Python' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('Download timed out');
		expect(screen.getByRole('status')).toHaveTextContent('Saved to Hub');
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(handle.save).toHaveBeenCalledOnce();
	});

	it('does not start a runtime when source authorization fails', async () => {
		vi.mocked(loadBrowserSource).mockRejectedValue(new Error('Requires editor role'));
		mount();
		expect(await screen.findByRole('alert')).toHaveTextContent('Requires editor role');
		expect(createBrowserRuntime).not.toHaveBeenCalled();
	});
});
