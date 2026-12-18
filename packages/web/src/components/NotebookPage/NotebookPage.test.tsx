import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { setupUser } from '@/test/render';
import { sessionKeys } from '@/api/queryKeys';
import {
	NID,
	PID,
	makeFetch,
	renderPage,
	runningSession,
	sessionPosts,
} from './NotebookPage.testWorld';

async function chooseSurfaceAction(
	user: ReturnType<typeof setupUser>,
	name: string,
): Promise<void> {
	await user.click(await screen.findByRole('button', { name: 'Open' }));
	await user.click(await screen.findByRole('menuitem', { name }));
}

describe('Source mode notice', () => {
	it('explains what survives and dismisses without reloading the editor', async () => {
		const user = setupUser();
		makeFetch({ role: 'editor', session: runningSession({ persistence_mode: 'source' }) });
		renderPage('edit');
		const frame = await screen.findByTitle('Forecast');
		const notice = screen.getByText(/Source mode saves/);
		expect(notice).toBeVisible();
		expect(notice).toHaveTextContent(
			'Source mode saves only the entry notebook and pyproject.toml.',
		);
		expect(notice).toHaveTextContent('Download other files like src/helpers.py before stopping.');
		await user.click(screen.getByRole('button', { name: 'Dismiss source mode notice' }));
		expect(notice).not.toBeInTheDocument();
		expect(screen.getByTitle('Forecast')).toBe(frame);
	});

	it.each(['workspace', 'none', undefined] as const)(
		'omits the warning for effective mode %s',
		async (persistence_mode) => {
			makeFetch({ role: 'editor', session: runningSession({ persistence_mode }) });
			renderPage('edit');
			await screen.findByTitle('Forecast');
			expect(screen.queryByText(/Source mode saves/)).toBeNull();
		},
	);
});

describe('Studio editor notice', () => {
	const integrations = [{ id: 'intg-studio', name: 'studio', kind: 'marimo_studio', version: 1 }];
	it.each([
		['source', 'local', 'Studio view files are temporary'],
		['workspace', 'local', 'Notebook versions exclude them'],
		['none', 'git', 'Commit and push the notebook and Studio view files'],
		[undefined, 'local', 'Export Studio view files before stopping this editor.'],
	] as const)(
		'explains %s persistence for %s notebooks',
		async (persistence_mode, source, guidance) => {
			const user = setupUser();
			makeFetch({
				role: 'editor',
				sourceType: source,
				session: runningSession({ integrations, persistence_mode }),
			});
			renderPage('edit');
			const dismiss = await screen.findByRole('button', { name: 'Dismiss Studio notice' });
			expect(screen.getByText(guidance, { exact: false })).toHaveTextContent(
				'can replace unsaved changes',
			);
			const frame = await screen.findByTitle('Forecast');
			await user.click(dismiss);
			expect(dismiss).not.toBeInTheDocument();
			expect(screen.getByTitle('Forecast')).toBe(frame);
		},
	);

	it.each([true, false])(
		'matches the working branch action when writes are enabled=%s',
		async (canWrite) => {
			makeFetch({
				role: 'editor',
				sourceType: 'git',
				workingBranch: true,
				sourceControlProviders: canWrite ? ['github'] : [],
				session: runningSession({ integrations, persistence_mode: 'none' }),
			});
			renderPage('edit');
			await screen.findByRole('button', { name: 'Dismiss Studio notice' });
			expect(!!screen.queryByRole('button', { name: 'Save to branch' })).toBe(canWrite);
			expect(!!screen.queryByText(/Use Save to branch before stopping/)).toBe(canWrite);
			expect(!!screen.queryByText(/Export the notebook and Studio view files/)).toBe(!canWrite);
		},
	);

	it('keeps the temporary session warning without suggesting a workspace save', async () => {
		makeFetch({
			role: 'viewer',
			viewerMode: 'ephemeral-sandbox',
			session: runningSession({ integrations, ephemeral: true, persistence_mode: 'none' }),
		});
		renderPage('edit');
		expect(await screen.findByText(/won't be saved/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Dismiss Studio notice' })).toBeNull();
	});

	it.each(['edit', 'app'] as const)(
		'omits the notice in a plain editor or Studio app (%s)',
		async (mode) => {
			makeFetch({
				role: 'editor',
				session: runningSession({ mode, integrations: mode === 'app' ? integrations : [] }),
			});
			renderPage(mode);
			await screen.findByTitle('Forecast');
			expect(screen.queryByRole('button', { name: 'Dismiss Studio notice' })).toBeNull();
		},
	);
});

describe('NotebookPage viewer modes', () => {
	it('explains pending editor cleanup and waits for a manual retry', async () => {
		const user = setupUser();
		const options: Parameters<typeof makeFetch>[0] = {
			role: 'editor',
			createError: {
				code: 'EDIT_SESSION_RETIRING',
				message: 'The previous editor session is still shutting down. Retry shortly.',
				status: 409,
			},
		};
		const impl = makeFetch(options);
		renderPage('edit');
		expect(
			await screen.findByText('The previous editor session is still shutting down. Retry shortly.'),
		).toBeVisible();
		expect(
			screen.getByText('Wait for cleanup to finish, then select Retry to start editing.'),
		).toBeVisible();
		expect(screen.queryByTitle('Forecast')).toBeNull();
		expect(sessionPosts(impl)).toHaveLength(1);
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(
			await screen.findByText('The previous editor session is still shutting down. Retry shortly.'),
		).toBeVisible();
		expect(sessionPosts(impl)).toHaveLength(2);
		expect(screen.queryByTitle('Forecast')).toBeNull();
		options.createError = undefined;
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(sessionPosts(impl)).toHaveLength(3));
		expect(await screen.findByTitle('Forecast')).toBeVisible();
		expect(
			screen.queryByText('Wait for cleanup to finish, then select Retry to start editing.'),
		).toBeNull();
	});

	it.each(['edit', 'app'] as const)('offers recovery for a stalled %s kernel', async (variant) => {
		const setTimeout = globalThis.setTimeout;
		vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) =>
			setTimeout(callback, delay === 15_000 ? 0 : delay, ...args),
		);
		makeFetch({
			role: 'editor',
			session: runningSession({
				mode: variant,
				sandbox_url: 'https://sandbox.example/kernel?access_token=kernel-secret#notebook',
			}),
		});
		const { unmount } = renderPage(variant);
		try {
			const iframe = await screen.findByTitle('Forecast');
			const link = await screen.findByRole('link', { name: 'Open in new window' });
			expect(link).toHaveAttribute('href', iframe.getAttribute('src'));
			expect(link).toHaveAttribute('href', expect.stringContaining('access_token=kernel-secret'));
			fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
			expect(screen.getByTitle('Forecast')).not.toBe(iframe);
		} finally {
			unmount();
		}
	});

	it('opens and stops VS Code without forwarding notebook query parameters', async () => {
		const user = setupUser();
		makeFetch({
			role: 'editor',
			vscode: { embed: 'iframe' },
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: false } },
			}),
		});
		renderPage('edit', {
			search: '?id=123&folder=/untrusted&access_token=untrusted&session_id=untrusted',
		});

		const notebookFrame = await screen.findByTitle('Forecast');
		const notebookUrl = new URL(notebookFrame.getAttribute('src')!);
		expect(notebookUrl.searchParams.get('id')).toBe('123');
		expect(notebookUrl.searchParams.get('folder')).toBe('/untrusted');
		expect(notebookUrl.searchParams.has('access_token')).toBe(false);
		expect(notebookUrl.searchParams.has('session_id')).toBe(false);

		expect(screen.queryByRole('tablist', { name: 'Notebook applications' })).toBeNull();
		await user.click(await screen.findByRole('button', { name: 'Open' }));
		expect(screen.getByRole('menuitem', { name: 'Start VS Code' })).toBeInTheDocument();
		expect(screen.queryByRole('menuitem', { name: 'Stop VS Code' })).toBeNull();
		await user.click(screen.getByRole('menuitem', { name: 'Start VS Code' }));
		const vscodeFrame = await screen.findByTitle('Forecast in VS Code');
		expect(vscodeFrame).toHaveAttribute('src', 'https://vscode.example/?folder=/workspace');
		expect(vscodeFrame.getAttribute('sandbox')).toContain('allow-same-origin');
		expect(screen.getByRole('tablist', { name: 'Notebook applications' })).toBeVisible();

		await chooseSurfaceAction(user, 'Stop VS Code');
		await waitFor(() => expect(screen.queryByTitle('Forecast in VS Code')).toBeNull());
		expect(screen.queryByRole('tablist', { name: 'Notebook applications' })).toBeNull();
	});

	it('keeps surface iframes mounted while the most recent split replaces the previous one', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			vscode: { embed: 'iframe' },
			opencode: { embed: 'iframe' },
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: true } },
			}),
		});
		renderPage();

		const notebookFrame = await screen.findByTitle('Forecast');
		const notebookPanel = notebookFrame.closest('[role="tabpanel"]');
		await chooseSurfaceAction(user, 'Start VS Code');
		const vscodeFrame = await screen.findByTitle('Forecast in VS Code');
		const vscodePanel = vscodeFrame.closest('[role="tabpanel"]');
		await chooseSurfaceAction(user, 'Start OpenCode');
		const opencodeFrame = await screen.findByTitle('Forecast in OpenCode');
		expect(opencodeFrame).toHaveAttribute('src', 'https://opencode.example/');
		expect(screen.getByTitle('Forecast in VS Code')).toBe(vscodeFrame);
		expect(vscodeFrame.parentElement).toBe(vscodePanel);
		expect(screen.getByTitle('Forecast')).toBe(notebookFrame);
		for (const frame of [notebookFrame, vscodeFrame, opencodeFrame]) {
			const permissions = frame.getAttribute('sandbox')!.split(' ');
			expect(permissions).toEqual(
				expect.arrayContaining(['allow-popups', 'allow-popups-to-escape-sandbox']),
			);
			expect(permissions).not.toContain('allow-top-navigation');
			expect(permissions).not.toContain('allow-top-navigation-by-user-activation');
		}
		expect(notebookFrame.closest('[role="tabpanel"]')).toBe(notebookPanel);
		expect(vscodePanel).toHaveAttribute('inert');
		expect(opencodeFrame.closest('[role="tabpanel"]')).not.toHaveAttribute('inert');
		expect(screen.getByRole('separator', { name: 'Resize split view' })).toBeInTheDocument();

		const openCodeCall = fetch.mock.calls.find(
			([url, init]) => String(url).endsWith('/surfaces/opencode') && init?.method === 'POST',
		);
		expect(JSON.parse(String(openCodeCall?.[1]?.body))).toEqual({});

		await chooseSurfaceAction(user, 'Stop VS Code');
		expect(screen.getByTitle('Forecast in OpenCode')).toBeInTheDocument();
		expect(
			fetch.mock.calls.some(
				([url, init]) => String(url).endsWith('/surfaces/vscode') && init?.method === 'DELETE',
			),
		).toBe(true);
	});

	it('opens and closes each surface when concurrent actions settle out of order', async () => {
		let resolveVscodeStart!: () => void;
		let resolveOpenCodeStart!: () => void;
		let resolveVscodeStop!: () => void;
		let resolveOpenCodeStop!: () => void;
		const user = setupUser();
		makeFetch({
			role: 'editor',
			vscode: { embed: 'iframe' },
			opencode: { embed: 'iframe' },
			vscodeStartPromise: new Promise((resolve) => (resolveVscodeStart = resolve)),
			opencodeStartPromise: new Promise((resolve) => (resolveOpenCodeStart = resolve)),
			vscodeStopPromise: new Promise((resolve) => (resolveVscodeStop = resolve)),
			opencodeStopPromise: new Promise((resolve) => (resolveOpenCodeStop = resolve)),
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: true } },
			}),
		});
		renderPage();

		await chooseSurfaceAction(user, 'Start VS Code');
		await chooseSurfaceAction(user, 'Start OpenCode');
		resolveOpenCodeStart();
		expect(await screen.findByTitle('Forecast in OpenCode')).toBeInTheDocument();
		resolveVscodeStart();
		expect(await screen.findByTitle('Forecast in VS Code')).toBeInTheDocument();

		await chooseSurfaceAction(user, 'Stop VS Code');
		await chooseSurfaceAction(user, 'Stop OpenCode');
		resolveOpenCodeStop();
		await waitFor(() => expect(screen.queryByTitle('Forecast in OpenCode')).toBeNull());
		expect(screen.getByTitle('Forecast in VS Code')).toBeInTheDocument();
		resolveVscodeStop();
		await waitFor(() => expect(screen.queryByTitle('Forecast in VS Code')).toBeNull());
	});

	it('opens a tab surface locally and only pops it out on request', async () => {
		const user = setupUser();
		const open = vi.spyOn(window, 'open').mockReturnValue(null);
		makeFetch({
			role: 'editor',
			opencode: { embed: 'tab' },
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: false, opencode: true } },
			}),
		});
		renderPage();

		await chooseSurfaceAction(user, 'Start OpenCode');
		expect(await screen.findByTitle('Forecast in OpenCode')).toHaveAttribute(
			'src',
			'https://opencode.example/',
		);
		expect(screen.getByRole('tab', { name: /OpenCode/ })).toHaveAttribute('aria-selected', 'true');
		expect(open).not.toHaveBeenCalled();

		await user.click(screen.getByRole('button', { name: 'Open OpenCode in a new browser tab' }));
		expect(open).toHaveBeenCalledWith('https://opencode.example/', '_blank', 'noopener,noreferrer');
	});

	it('confirms before stopping a surface from its application tab', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			opencode: { embed: 'tab' },
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: false, opencode: true } },
			}),
		});
		renderPage();

		await chooseSurfaceAction(user, 'Start OpenCode');
		await screen.findByTitle('Forecast in OpenCode');
		await user.click(screen.getByRole('button', { name: 'Close OpenCode' }));
		expect(screen.getByRole('dialog')).toHaveTextContent('Unsaved editor state may be lost.');
		expect(
			fetch.mock.calls.some(
				([url, init]) => String(url).endsWith('/surfaces/opencode') && init?.method === 'DELETE',
			),
		).toBe(false);

		await user.click(screen.getByRole('button', { name: 'Stop OpenCode' }));
		await waitFor(() => expect(screen.queryByTitle('Forecast in OpenCode')).toBeNull());
		expect(
			fetch.mock.calls.some(
				([url, init]) => String(url).endsWith('/surfaces/opencode') && init?.method === 'DELETE',
			),
		).toBe(true);
	});

	it.each([
		['git', 'apps/main.py', 'apps/main.py'],
		['local', 'reports/revenue.py', 'reports/revenue.py'],
		['local', undefined, 'notebook.py'],
	] as const)(
		'opens the entry notebook for %s source %s in VS Code',
		async (sourceType, entryNotebook, expectedPath) => {
			const user = setupUser();
			const fetch = makeFetch({
				role: 'editor',
				sourceType,
				entryNotebook,
				vscode: { embed: 'iframe' },
				session: runningSession({
					can: { attach: true, stop: true, surfaces: { vscode: true, opencode: false } },
				}),
			});
			renderPage();

			await chooseSurfaceAction(user, 'Start VS Code');
			await waitFor(() => {
				const call = fetch.mock.calls.find(
					([url, init]) => String(url).endsWith('/surfaces/vscode') && init?.method === 'POST',
				);
				expect(JSON.parse(String(call?.[1]?.body))).toEqual({ open: expectedPath });
			});
		},
	);

	it('disables VS Code start until synced notebook metadata is available', async () => {
		let releaseNotebook!: () => void;
		const notebookPromise = new Promise<void>((resolve) => {
			releaseNotebook = resolve;
		});
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			sourceType: 'git',
			entryNotebook: 'reports/weekly report.qmd',
			notebookPromise,
			vscode: { embed: 'iframe' },
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: false } },
			}),
		});
		renderPage();

		await screen.findByRole('button', { name: /Session Running/ });
		await user.click(screen.getByRole('button', { name: 'Open' }));
		expect(screen.getByRole('menuitem', { name: 'Start VS Code' })).toHaveAttribute(
			'aria-disabled',
			'true',
		);
		releaseNotebook();
		const startVscode = screen.getByRole('menuitem', { name: 'Start VS Code' });
		await waitFor(() => expect(startVscode).not.toHaveAttribute('aria-disabled'));
		await user.click(startVscode);
		await waitFor(() => {
			const call = fetch.mock.calls.find(
				([url, init]) => String(url).endsWith('/surfaces/vscode') && init?.method === 'POST',
			);
			expect(JSON.parse(String(call?.[1]?.body))).toEqual({
				open: 'reports/weekly report.qmd',
			});
		});
	});

	it('keeps the editor usable when starting VS Code fails', async () => {
		const user = setupUser();
		makeFetch({
			role: 'editor',
			vscode: { embed: 'iframe' },
			vscodeStartError: {
				code: 'SURFACE_UNAVAILABLE',
				message: 'code-server is unavailable',
				status: 409,
			},
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: false } },
			}),
		});
		renderPage();

		await chooseSurfaceAction(user, 'Start VS Code');
		await waitFor(() => expect(screen.queryByTitle('Forecast in VS Code')).toBeNull());
		expect(screen.getByRole('button', { name: /Session Running/ })).toBeEnabled();
		await user.click(screen.getByRole('button', { name: 'Open' }));
		await waitFor(() =>
			expect(screen.getByRole('menuitem', { name: 'Start VS Code' })).not.toHaveAttribute(
				'aria-disabled',
			),
		);
	});

	it('keeps the VS Code frame open when stopping the surface fails', async () => {
		const user = setupUser();
		makeFetch({
			role: 'editor',
			vscode: { embed: 'iframe' },
			vscodeStopError: {
				code: 'SERVICE_UNAVAILABLE',
				message: 'sandbox is unavailable',
				status: 503,
			},
			session: runningSession({
				can: { attach: true, stop: true, surfaces: { vscode: true, opencode: false } },
			}),
		});
		renderPage();

		await chooseSurfaceAction(user, 'Start VS Code');
		const frame = await screen.findByTitle('Forecast in VS Code');
		await chooseSurfaceAction(user, 'Stop VS Code');
		await waitFor(() => expect(screen.getByTitle('Forecast in VS Code')).toBe(frame));
		await user.click(screen.getByRole('button', { name: 'Open' }));
		await waitFor(() =>
			expect(screen.getByRole('menuitem', { name: 'Stop VS Code' })).not.toHaveAttribute(
				'aria-disabled',
			),
		);
	});

	it('starts shared editing without requesting exclusive ownership state', async () => {
		const fetch = makeFetch({ role: 'editor', editorSharing: 'shared', editorStateFailures: 1 });
		renderPage();

		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
		expect(
			fetch.mock.calls.some(([url]) => String(url).endsWith(`/notebooks/${NID}/editor-session`)),
		).toBe(false);
	});

	it('asks before starting compute when another editor owns an exclusive session', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'active' },
		});
		renderPage();
		expect(await screen.findByText(/owns the saved editing session/)).toBeInTheDocument();
		expect(sessionPosts(fetch)).toHaveLength(0);
		await user.click(screen.getByRole('button', { name: 'Open temporary sandbox' }));
		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
		expect(JSON.parse(String(sessionPosts(fetch)[0]?.[1]?.body))).toMatchObject({
			edit_intent: 'temporary',
		});
	});

	it('waits for the current user before deciding that an exclusive holder is someone else', async () => {
		let resolveMe!: (value: {
			id: string;
			email: string;
			logout_url: null;
			is_super_admin: boolean;
		}) => void;
		const mePromise = new Promise<{
			id: string;
			email: string;
			logout_url: null;
			is_super_admin: boolean;
		}>((resolve) => {
			resolveMe = resolve;
		});
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'idle' },
			mePromise,
		});
		renderPage();

		await waitFor(() =>
			expect(
				fetch.mock.calls.some(([url]) => String(url).endsWith(`/notebooks/${NID}/editor-session`)),
			).toBe(true),
		);
		expect(screen.queryByText(/owns the saved editing session/)).toBeNull();
		expect(sessionPosts(fetch)).toHaveLength(0);

		resolveMe({
			id: 'me',
			email: 'me@example.com',
			logout_url: null,
			is_super_admin: false,
		});
		expect(await screen.findByText(/owns the saved editing session/)).toBeInTheDocument();
	});

	it('does not classify an exclusive holder when the current-user request fails', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'me', activity: 'idle' },
			meFailures: 1,
		});
		renderPage();

		expect(
			await screen.findByText('Unable to confirm whether you own the editor sandbox.'),
		).toBeInTheDocument();
		expect(screen.queryByText(/owns the saved editing session/)).toBeNull();
		expect(sessionPosts(fetch)).toHaveLength(0);

		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
	});

	it('shows a transfer in progress without offering another takeover', async () => {
		makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'idle' },
			editorCanTakeOver: false,
			editorTransfer: 'draining',
		});
		renderPage();

		expect(await screen.findByText(/editing transfer is already in progress/)).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Takeover in progress' })).toBeDisabled();
		expect(screen.getByRole('button', { name: 'Open temporary sandbox' })).toBeEnabled();
	});

	it('warns and completes an exclusive takeover before starting the replacement', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'idle' },
		});
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Take over editing' }));
		expect(screen.getByText(/Their work will be saved/)).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Take Over' }));
		await waitFor(() =>
			expect(
				fetch.mock.calls.some(
					([url, init]) =>
						String(url).endsWith('/editor-session/takeover') && init?.method === 'POST',
				),
			).toBe(true),
		);
		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
	});

	it('starts a persistent replacement after takeover from a temporary sandbox', async () => {
		const user = setupUser();
		const temporary = runningSession({
			session_id: 'sess-temporary',
			ephemeral: true,
			editor_sandbox_sharing: 'exclusive',
		});
		const persistent = runningSession({
			session_id: 'sess-persistent',
			editor_sandbox_sharing: 'exclusive',
		});
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'idle' },
			sessionResponses: [temporary, persistent],
		});
		renderPage();

		await user.click(await screen.findByRole('button', { name: 'Open temporary sandbox' }));
		await screen.findByText(/Temporary sandbox/);
		await user.click(screen.getByRole('button', { name: 'Take over editing' }));
		await user.click(screen.getByRole('button', { name: 'Take Over' }));

		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(2));
		const [temporaryPost, replacementPost] = sessionPosts(fetch);
		expect(JSON.parse(String(temporaryPost?.[1]?.body))).toMatchObject({
			edit_intent: 'temporary',
		});
		expect(replacementPost?.[1]?.body).toBeUndefined();
	});

	it('shows an ownership-state error and retries before starting compute', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorStateFailures: 1,
		});
		renderPage();

		expect(
			await screen.findByText('Unable to check who owns the editor sandbox.'),
		).toBeInTheDocument();
		expect(sessionPosts(fetch)).toHaveLength(0);
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(sessionPosts(fetch)).toHaveLength(1));
	});

	it('keeps a temporary editor visible when an ownership refresh fails', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			editorSharing: 'exclusive',
			editorOwner: { id: 'other', activity: 'idle' },
			editorStateFailOn: [2],
			session: runningSession({ ephemeral: true, editor_sandbox_sharing: 'exclusive' }),
		});
		const { client, container } = renderPage();

		await user.click(await screen.findByRole('button', { name: 'Open temporary sandbox' }));
		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());

		await act(async () => {
			await client.refetchQueries({ queryKey: sessionKeys.editor(PID, NID) });
		});

		expect(
			fetch.mock.calls.filter(([url]) => String(url).endsWith('/editor-session')),
		).toHaveLength(2);
		expect(screen.queryByText('Unable to check who owns the editor sandbox.')).toBeNull();
		expect(container.querySelector('iframe')).not.toBeNull();
	});

	it('editor: starts a session and embeds the kernel iframe, no banner', async () => {
		const impl = makeFetch({ role: 'editor' });
		const { container } = renderPage();

		await waitFor(() =>
			expect(
				container.querySelector('iframe[src="https://sandbox.example/kernel?theme=light"]'),
			).not.toBeNull(),
		);
		expect(container.querySelector('iframe')?.getAttribute('sandbox')).toContain(
			'allow-same-origin',
		);
		expect(document.title).toBe('Forecast · marimohub');
		expect(sessionPosts(impl)).toHaveLength(1);
		expect(screen.queryByText(/won't be saved/)).toBeNull();
	});

	it('preserves the complete kernel URL when it adds marimo display parameters', async () => {
		makeFetch({
			role: 'editor',
			session: runningSession({
				sandbox_url:
					'https://sandbox.example/kernel?provider=one&access_token=kernel-secret#notebook',
			}),
		});
		const { container } = renderPage();

		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
		expect(container.querySelector('iframe')).toHaveAttribute(
			'src',
			'https://sandbox.example/kernel?provider=one&access_token=kernel-secret&theme=light#notebook',
		);
	});

	it.each([
		{ variant: 'edit' as const, message: 'Starting sandbox...' },
		{ variant: 'app' as const, message: 'Starting app...' },
	])(
		'keeps $variant startup feedback visible after receiving a starting session',
		async (testCase) => {
			makeFetch({
				role: 'editor',
				session: runningSession({
					mode: testCase.variant === 'app' ? 'app' : 'edit',
					status: 'starting',
					sandbox_url: undefined,
				}),
			});
			const { container } = renderPage(testCase.variant);

			await setupUser().click(
				await screen.findByRole('button', { name: 'Session Starting — details' }),
			);
			expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
			expect(screen.getByText(testCase.message)).toBeInTheDocument();
			expect(container.querySelector('iframe')).toBeNull();
		},
	);

	it('stops a viewer ephemeral session without a shared-sandbox warning', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'viewer',
			viewerMode: 'ephemeral-sandbox',
			session: runningSession({
				ephemeral: true,
				editor_sandbox_sharing: 'shared',
			}),
		});
		renderPage();

		await screen.findByText(/session is temporary/);
		await user.click(screen.getByRole('button', { name: /Session Running/ }));
		await user.click(screen.getByRole('button', { name: 'Stop' }));
		await waitFor(() =>
			expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true),
		);
		expect(screen.queryByText('Stop Shared Sandbox')).toBeNull();
	});

	it('uses a private restart warning for a viewer ephemeral session', async () => {
		const user = setupUser();
		makeFetch({
			role: 'viewer',
			viewerMode: 'ephemeral-sandbox',
			sourceType: 'git',
			headVersion: 'ver-2',
			session: runningSession({
				ephemeral: true,
				editor_sandbox_sharing: 'shared',
				source_version_id: 'ver-1',
			}),
		});
		renderPage();

		await user.click(await screen.findByText('Restart to update'));
		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText('Restart Session')).toBeInTheDocument();
		expect(within(dialog).queryByText(/All connected editors/)).toBeNull();
	});

	it('dark theme: forces the embedded app onto ?theme=dark', async () => {
		localStorage.setItem('marimohub-theme', 'dark');
		makeFetch({ role: 'editor' });
		const { container } = renderPage();

		await waitFor(() =>
			expect(
				container.querySelector('iframe[src="https://sandbox.example/kernel?theme=dark"]'),
			).not.toBeNull(),
		);
	});

	it('shows the selected compute profile in session details', async () => {
		makeFetch({
			role: 'editor',
			session: runningSession({ compute_profile: 'large' }),
			computeProfile: 'large',
			computeProfileOverride: 'editors',
			computeProfiles: [
				{ name: 'small', cpu: 1 },
				{ name: 'large', cpu: 8, memory_bytes: 32 * 1024 ** 3 },
			],
		});
		renderPage();

		await setupUser().click(await screen.findByRole('button', { name: /Session Running/ }));
		expect(await screen.findByText('large — 8 CPU · 32 Gi')).toBeInTheDocument();
	});

	it('viewer + static: renders the snapshot sandboxed, never starts a session', async () => {
		const impl = makeFetch({ role: 'viewer', html: '<html><body>outputs</body></html>' });
		const { container } = renderPage();

		await waitFor(() => expect(screen.getByText(/Static snapshot of outputs/)).toBeInTheDocument());
		const iframe = container.querySelector('iframe');
		expect(iframe).not.toBeNull();
		expect(iframe!.getAttribute('srcdoc')).toContain('outputs');
		// Opaque origin prevents snapshot scripts from reaching the hub document.
		expect(iframe!.getAttribute('sandbox')).toBe('allow-scripts');
		expect(screen.getByText(/sessions are disabled for viewers/)).toBeVisible();
		expect(screen.queryByRole('link', { name: 'Run as app' })).toBeNull();
		expect(sessionPosts(impl)).toHaveLength(0);
	});

	it('viewer + static without a snapshot: empty state, never starts a session', async () => {
		const impl = makeFetch({ role: 'viewer', html: null });
		renderPage();

		await waitFor(() => expect(screen.getByText('No outputs yet')).toBeInTheDocument());
		expect(screen.getByText(/sessions are disabled/)).toBeVisible();
		expect(screen.queryByRole('link', { name: 'Run as app' })).toBeNull();
		expect(sessionPosts(impl)).toHaveLength(0);
	});

	it.each([
		['with a snapshot', '<html><body>outputs</body></html>'],
		['without a snapshot', null],
	])(
		'viewer + applications %s: offers an app without starting an edit session',
		async (_, html) => {
			const user = setupUser();
			const impl = makeFetch({
				role: 'viewer',
				viewerMode: 'applications',
				html,
				session: runningSession({ mode: 'app' }),
			});
			renderPage('edit', { search: '?id=123&tag=one&tag=two&access_token=evil&file=other.py' });

			const runApp = await screen.findByRole('link', { name: 'Run as app' });
			expect(runApp).toHaveAttribute(
				'href',
				`/projects/${PID}/notebooks/${NID}/app?id=123&tag=one&tag=two`,
			);
			expect(screen.queryByText(/sessions are disabled/)).toBeNull();
			if (html) {
				expect(await screen.findByText(/Static snapshot of outputs/)).toBeVisible();
				expect(screen.getByTitle('Forecast')).toHaveAttribute('sandbox', 'allow-scripts');
			} else {
				expect(await screen.findByText('No outputs yet')).toBeVisible();
				expect(
					screen.getByText('Run this notebook as an app to view its live outputs.'),
				).toBeVisible();
			}
			expect(sessionPosts(impl)).toHaveLength(0);

			await user.click(runApp);

			await waitFor(() => expect(sessionPosts(impl)).toHaveLength(1));
			expect(JSON.parse(String(sessionPosts(impl)[0]?.[1]?.body))).toMatchObject({ mode: 'app' });
		},
	);

	it('viewer + ephemeral-sandbox: starts a session and shows the not-saved banner', async () => {
		const impl = makeFetch({
			role: 'viewer',
			viewerMode: 'ephemeral-sandbox',
			session: runningSession({ ephemeral: true }),
		});
		const { container } = renderPage();

		await waitFor(() => expect(screen.getByText(/won't be saved/)).toBeInTheDocument());
		expect(
			container.querySelector('iframe[src="https://sandbox.example/kernel?theme=light"]'),
		).not.toBeNull();
		expect(sessionPosts(impl)).toHaveLength(1);
	});
});
