import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { EditorView } from '@marimo-hub/notebook-bridge/protocol';
import type { HostBridgeOptions } from '@marimo-hub/notebook-bridge/host';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { deferred } from '@/test/deferred';
import { AppLinkPage } from './AppLinkPage';
import { NotebookFrame } from './NotebookFrame';

const connections = vi.hoisted(
	() =>
		[] as {
			options: HostBridgeOptions;
			dispose: ReturnType<typeof vi.fn>;
			setView: ReturnType<typeof vi.fn<(view: EditorView) => Promise<boolean>>>;
		}[],
);
vi.mock(import('@marimo-hub/notebook-bridge/host'), async (importOriginal) => ({
	...(await importOriginal()),
	createHostBridge: (options: HostBridgeOptions) => {
		const dispose = vi.fn();
		const setView = vi.fn(async (view: EditorView) => {
			options.onView?.(view);
			return true;
		});
		connections.push({ options, dispose, setView });
		return { status: 'connected', dispose, setView };
	},
}));
afterEach(() => {
	connections.length = 0;
	localStorage.clear();
	vi.unstubAllGlobals();
});

function Location() {
	const location = useLocation();
	const navigate = useNavigate();
	return (
		<>
			<output data-testid="location">
				{location.pathname}
				{location.search}
				{location.hash}
			</output>
			<button type="button" onClick={() => void navigate(-1)}>
				Back
			</button>
		</>
	);
}

it.each(['/', '/prefix'])(
	'routes app links under %s and ignores queries from the previous frame',
	(basename) => {
		const onQuery = vi.fn(() => true);
		render(
			<MemoryRouter
				basename={basename}
				initialEntries={[`${basename === '/' ? '' : basename}/app/source?id=old`]}
			>
				<Location />
				<NotebookFrame
					title="Notebook"
					src="https://sandbox.example/?access_token=secret"
					sandboxUrl="https://sandbox.example/?access_token=secret"
					onQuery={onQuery}
				/>
			</MemoryRouter>,
		);
		const oldFrame = screen.getByTitle('Notebook');
		const connection = connections.at(-1)!;
		expect(connection.options.appBaseUrl).toBe(
			`${window.location.origin}${basename === '/' ? '' : basename}/app/`,
		);
		act(() => {
			expect(
				connection.options.onNavigateApp!({
					slug: 'team/match',
					entries: [
						['id', 'xyz'],
						['tag', 'a'],
						['tag', 'b'],
					],
					hash: '#result',
				}),
			).toBe(true);
			expect(connection.options.onQuery({ revision: 1, entries: [['stale', 'ignored']] })).toBe(
				false,
			);
		});
		expect(screen.getByTestId('location')).toHaveTextContent(
			'/app/team/match?id=xyz&tag=a&tag=b#result',
		);
		expect(onQuery).not.toHaveBeenCalled();
		expect(screen.getByTitle('Notebook')).not.toBe(oldFrame);
		expect(connection.dispose).toHaveBeenCalledOnce();
		expect(connection.options.onNavigateApp!({ slug: 'ignored', entries: [], hash: '' })).toBe(
			false,
		);
		fireEvent.click(screen.getByText('Back'));
		expect(screen.getByTestId('location')).toHaveTextContent('/app/source?id=old');
	},
);

it('reconnects even when an app link points to the current URL', () => {
	render(
		<MemoryRouter initialEntries={['/app/match?id=xyz']}>
			<NotebookFrame
				title="Notebook"
				src="https://sandbox.example/"
				sandboxUrl="https://sandbox.example/"
			/>
		</MemoryRouter>,
	);
	const oldFrame = screen.getByTitle('Notebook');
	act(() => {
		connections.at(-1)!.options.onNavigateApp!({
			slug: 'match',
			entries: [['id', 'xyz']],
			hash: '',
		});
	});
	expect(screen.getByTitle('Notebook')).not.toBe(oldFrame);
});

it.each([403, 404, 503])(
	'shows target resolution failure %s without starting a session or accepting old queries',
	async (status) => {
		const fetch = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						success: false,
						error: {
							code:
								status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'SERVICE_UNAVAILABLE',
							message: 'Target unavailable',
						},
					}),
					{ status, headers: { 'content-type': 'application/json' } },
				),
		);
		vi.stubGlobal('fetch', fetch);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<MemoryRouter initialEntries={['/source']}>
					<Location />
					<Routes>
						<Route
							path="/source"
							element={
								<NotebookFrame
									title="Source"
									src="https://sandbox.example/"
									sandboxUrl="https://sandbox.example/"
								/>
							}
						/>
						<Route path="/app/*" element={<AppLinkPage />} />
					</Routes>
				</MemoryRouter>
			</QueryClientProvider>,
		);
		const connection = connections.at(-1)!;
		act(() => {
			connection.options.onNavigateApp!({
				slug: 'team/missing',
				entries: [['id', 'xyz']],
				hash: '',
			});
		});
		expect(
			await screen.findByRole('heading', {
				name: status === 404 ? 'App link not found' : 'Unable to open app',
			}),
		).toBeInTheDocument();
		expect(screen.queryByTitle('Source')).not.toBeInTheDocument();
		expect(screen.getByTestId('location')).toHaveTextContent('/app/team/missing?id=xyz');
		expect(connection.dispose).toHaveBeenCalledOnce();
		expect(connection.options.onQuery({ revision: 1, entries: [['old', 'value']] })).toBe(false);
		expect(fetch).toHaveBeenCalledOnce();
		expect(fetch.mock.calls[0]).toEqual(
			expect.arrayContaining([expect.stringContaining('/deep-links/team%2Fmissing')]),
		);
	},
);

const renderAt = (entry: string) =>
	render(
		<MemoryRouter initialEntries={[entry]}>
			<Location />
			<NotebookFrame
				title="Notebook"
				src="https://sandbox.example/studio/missing/"
				sandboxUrl="https://sandbox.example/"
			/>
		</MemoryRouter>,
	);

it('offers the notebook home when a loaded saved path never connects', () => {
	renderAt('/notebook?__mh_path=studio%2Fmissing%2F&id=1#cell');
	fireEvent.load(screen.getByTitle('Notebook'));
	expect(screen.queryByText(/Notebook not visible/)).not.toBeInTheDocument();
	act(() => connections.at(-1)!.options.onStatus!('unavailable'));
	expect(screen.getByText(/Notebook not visible/).parentElement).toHaveTextContent(
		'The saved notebook page did not connect.',
	);
	fireEvent.click(screen.getByRole('button', { name: 'Open notebook home' }));
	expect(screen.getByTestId('location')).toHaveTextContent('/notebook?id=1#cell');
	expect(screen.queryByText(/Notebook not visible/)).not.toBeInTheDocument();
});

it('keeps loaded notebooks without a saved path free of recovery help', () => {
	renderAt('/notebook?id=1');
	fireEvent.load(screen.getByTitle('Notebook'));
	act(() => connections.at(-1)!.options.onStatus!('unavailable'));
	expect(screen.queryByText(/Notebook not visible/)).not.toBeInTheDocument();
});

it('lets the saved-path help be dismissed', () => {
	renderAt('/notebook?__mh_path=studio%2Fmissing%2F');
	fireEvent.load(screen.getByTitle('Notebook'));
	act(() => connections.at(-1)!.options.onStatus!('unavailable'));
	fireEvent.click(screen.getByRole('button', { name: 'Dismiss notebook help' }));
	expect(screen.queryByText(/Notebook not visible/)).not.toBeInTheDocument();
	expect(screen.getByTestId('location')).toHaveTextContent(
		'/notebook?__mh_path=studio%2Fmissing%2F',
	);
});

const chatSrc = 'https://sandbox.example/?provider=one&id=42#cell';
function openChatEditor(src = chatSrc, user = 'edge-test') {
	return render(
		<MemoryRouter>
			<NotebookFrame chatEditorUser={user} title="Report" src={src} sandboxUrl={src} />
		</MemoryRouter>,
	);
}

it('switches the compact chat view in place and remembers it for the next notebook', async () => {
	const src = 'https://sandbox.example/?theme=dark';
	const first = openChatEditor(src, 'alice');
	const iframe = screen.getByTitle('Report');
	const previewSrc = `${src}&show-chrome=false&view-as=present`;
	expect(iframe).toHaveAttribute('src', previewSrc);
	act(() => connections.at(-1)!.options.onView?.('present'));
	await act(async () => {
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	});
	expect(screen.getByTitle('Report')).toBe(iframe);
	expect(iframe).toHaveAttribute('src', previewSrc);
	expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
	first.unmount();
	const second = openChatEditor(src, 'alice');
	expect(screen.getByTitle('Report')).toHaveAttribute('src', `${src}&show-chrome=false`);
	second.unmount();
	openChatEditor(src, 'bob');
	expect(screen.getByTitle('Report')).toHaveAttribute('src', previewSrc);
	act(() => connections.at(-1)!.options.onUnsupportedView?.());
	expect(screen.getByTitle('Report')).toHaveAttribute('src', src);
	expect(screen.queryByRole('group', { name: 'Notebook view' })).not.toBeInTheDocument();
	localStorage.removeItem('marimohub.chat.notebook-view.alice');
});

it('remembers a view selected inside marimo across disconnects and notebook launches', () => {
	const first = openChatEditor();
	const { onView } = connections.at(-1)!.options;
	act(() => {
		onView?.('present');
		onView?.('edit');
		onView?.(undefined);
	});
	first.unmount();
	openChatEditor('https://sandbox.example/second');
	expect(screen.getByTitle('Report')).toHaveAttribute(
		'src',
		'https://sandbox.example/second?show-chrome=false',
	);
});

it.each(['button', 'unsupported bridge'])(
	'reopens the latest notebook location via %s',
	(fallback) => {
		const notebook = (retrySrc: string) => (
			<MemoryRouter>
				<NotebookFrame
					chatEditorUser="alice"
					title="Report"
					src={chatSrc}
					retrySrc={retrySrc}
					sandboxUrl={chatSrc}
				/>
			</MemoryRouter>
		);
		const { rerender } = render(notebook(chatSrc));
		const iframe = screen.getByTitle('Report');
		const initial = iframe.getAttribute('src');
		const { options } = connections.at(-1)!;
		const latest = 'https://sandbox.example/reports/?provider=one&id=43#total';
		rerender(notebook(latest));
		expect(iframe).toHaveAttribute('src', initial);
		if (fallback === 'button') {
			fireEvent.load(iframe);
			fireEvent.click(screen.getByRole('button', { name: 'Show full editor' }));
		} else {
			act(() => options.onUnsupportedView?.());
		}
		expect(iframe).toHaveAttribute('src', latest);
		rerender(notebook(chatSrc));
		expect(iframe).toHaveAttribute('src', latest);
	},
);

it('offers recovery when the full editor stalls after the compact editor loaded', async () => {
	vi.useFakeTimers();
	try {
		openChatEditor();
		fireEvent.load(screen.getByTitle('Report'));
		fireEvent.click(screen.getByRole('button', { name: 'Show full editor' }));
		await act(() => vi.advanceTimersByTimeAsync(15_000));
		expect(screen.getByRole('link', { name: 'Open in new window' })).toHaveAttribute(
			'href',
			chatSrc,
		);
	} finally {
		vi.useRealTimers();
	}
});

it('keeps the selected view and lets the user recover after a refused switch', async () => {
	openChatEditor();
	const iframe = screen.getByTitle('Report');
	const { options, setView } = connections.at(-1)!;
	act(() => options.onView?.('present'));
	setView.mockResolvedValueOnce(false);
	await act(async () => {
		fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
	});
	expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
	expect(localStorage.getItem('marimohub.chat.notebook-view.edge-test')).toBe('present');
	expect(screen.getByTitle('Report')).toBe(iframe);
	fireEvent.click(screen.getByRole('button', { name: 'Show full editor' }));
	expect(iframe).toHaveAttribute('src', chatSrc);
});

it('disables switching until the frame connects and offers the full editor when the bridge is unavailable', () => {
	openChatEditor();
	const { options, setView } = connections.at(-1)!;
	const edit = screen.getByRole('button', { name: 'Edit' });
	expect(edit).toBeDisabled();
	act(() => options.onStatus?.('unavailable'));
	fireEvent.click(edit);
	expect(setView).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole('button', { name: 'Show full editor' }));
	expect(screen.getByTitle('Report')).toHaveAttribute('src', chatSrc);
});

it('ignores repeated clicks and an acknowledgement from before a reconnect', async () => {
	openChatEditor();
	const { options, setView } = connections.at(-1)!;
	act(() => options.onView?.('present'));
	const response = deferred<boolean>();
	setView.mockReturnValueOnce(response.promise);
	const edit = screen.getByRole('button', { name: 'Edit' });
	fireEvent.click(edit);
	expect(edit).toBeDisabled();
	fireEvent.click(edit);
	expect(setView).toHaveBeenCalledOnce();
	act(() => {
		options.onView?.(undefined);
		options.onStatus?.('connecting');
		options.onStatus?.('connected');
		options.onView?.('present');
	});
	expect(edit).toBeEnabled();
	await act(async () => {
		response.resolve(true);
	});
	expect(localStorage.getItem('marimohub.chat.notebook-view.edge-test')).toBe('present');
	expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
});

it('switches views even when browser storage is blocked', async () => {
	const blocked = () => {
		throw new DOMException('Storage is blocked', 'SecurityError');
	};
	const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
	const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
	try {
		openChatEditor();
		const iframe = screen.getByTitle('Report');
		expect(iframe.getAttribute('src')).toContain('view-as=present');
		act(() => connections.at(-1)!.options.onView?.('present'));
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
		});
		expect(screen.getByRole('button', { name: 'Edit' })).toHaveAttribute('aria-pressed', 'true');
		expect(screen.getByTitle('Report')).toBe(iframe);
		expect(write).toHaveBeenCalledWith('marimohub.chat.notebook-view.edge-test', 'edit');
	} finally {
		read.mockRestore();
		write.mockRestore();
	}
});

it('leaves frame recovery available for a malformed sandbox URL', () => {
	openChatEditor('https://[');
	expect(screen.getByTitle('Report')).toHaveAttribute('src', 'https://[');
	expect(screen.queryByRole('group', { name: 'Notebook view' })).not.toBeInTheDocument();
	expect(connections).toHaveLength(0);
});

it('honors the saved Edit preference when the launch URL already requests presentation', () => {
	const key = 'marimohub.chat.notebook-view.edge-test';
	localStorage.setItem(key, 'edit');
	try {
		openChatEditor('https://sandbox.example/?view-as=present&provider=one#cell');
		expect(screen.getByTitle('Report')).toHaveAttribute(
			'src',
			'https://sandbox.example/?provider=one&show-chrome=false#cell',
		);
	} finally {
		localStorage.removeItem(key);
	}
});
