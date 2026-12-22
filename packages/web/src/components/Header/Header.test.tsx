import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { AuthProvider } from '@/context/AuthContext';
import type { ColorMode } from '@marimo-hub/core/theme';
import { ThemeProvider } from '@/context/ThemeContext';
import { installMatchMedia, jsonOk, renderWithClient, setupUser } from '@/test/render';
import { Header } from './Header';

const MCP_URL = 'https://hub.example.com/team/mcp';

const USER = { id: 'usr-123', email: 'ada@example.com' };

function LocationProbe() {
	return <output data-testid="location">{useLocation().pathname}</output>;
}

/**
 * `setupUser()` installs its own `navigator.clipboard`, so the app's must
 * be stubbed afterwards or the copy silently succeeds against user-event's stub.
 */
function setup(
	writeText: (value: string) => Promise<void> = () => Promise.resolve(),
	me: Record<string, unknown> = USER,
	mcpAvailable = false,
	colorMode: ColorMode = 'user',
) {
	installMatchMedia(false);
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === '/api/v1/capabilities')
				return jsonOk({
					integrations: { available: true },
					mcp: { available: mcpAvailable, url: mcpAvailable ? MCP_URL : null },
				});
			if (url === '/api/v1/me') return jsonOk(me);
			if (url === '/api/v1/me/tokens') return jsonOk([]);
			if (url === '/api/v1/projects') return jsonOk({ items: [], next_cursor: null });
			if (url === '/api/v1/integrations/kinds') return jsonOk([]);
			if (url.startsWith('/api/v1/org/integrations?')) {
				return jsonOk({
					items: [
						{
							id: 'intg-1',
							kind: 'postgres',
							name: 'warehouse',
							enabled: true,
							current_version: 1,
							created_by: 'u',
							created_at: '',
							updated_at: '',
							scope: 'org',
						},
					],
					next_cursor: null,
				});
			}
			throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
		}),
	);
	const user = setupUser();
	const clipboard = vi.fn(writeText);
	Object.defineProperty(navigator, 'clipboard', {
		value: { writeText: clipboard },
		configurable: true,
	});
	const rendered = renderWithClient(
		<ThemeProvider>
			<AuthProvider>
				<>
					<Header />
					<LocationProbe />
				</>
			</AuthProvider>
		</ThemeProvider>,
		{ route: '/', branding: { color_mode: colorMode } },
	);
	return { user, clipboard, ...rendered };
}

async function openUserMenu(user: ReturnType<typeof setupUser>) {
	await waitFor(() =>
		expect(screen.getByRole('button', { name: 'User menu' })).toBeInTheDocument(),
	);
	await user.click(screen.getByRole('button', { name: 'User menu' }));
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	// Neither of the above reverts a property descriptor, so the stub would stay
	// installed over the real Clipboard API for the rest of the run.
	Reflect.deleteProperty(navigator, 'clipboard');
	localStorage.clear();
	document.documentElement.classList.remove('dark');
});

describe('Header', () => {
	it('shows the signed-in user and their id in the menu', async () => {
		const { user } = setup();
		await openUserMenu(user);

		expect(screen.getByText(USER.email)).toBeInTheDocument();
		expect(screen.getByText(USER.id)).toBeInTheDocument();
	});

	it('renders the validated profile picture without sending a referrer', async () => {
		const picture = 'https://images.example.com/ada.png';
		const { container } = setup(undefined, { ...USER, name: 'Ada', picture_url: picture });
		await waitFor(() => expect(container.querySelector('img')).toBeInTheDocument());
		const image = container.querySelector('img');
		expect(image).toHaveAttribute('src', picture);
		expect(image).toHaveAttribute('referrerpolicy', 'no-referrer');
	});

	it('falls back to the user initial when the profile picture fails', async () => {
		const { container } = setup(undefined, {
			...USER,
			name: 'Ada',
			picture_url: 'https://images.example.com/missing.png',
		});
		const image = await waitFor(() => {
			const element = container.querySelector('img');
			if (!element) throw new Error('Expected profile image to render');
			return element;
		});
		fireEvent.error(image);

		expect(container.querySelector('img')).not.toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'User menu' })).toHaveTextContent('A');
	});

	it('copies the user id — invites are addressed by id, not email', async () => {
		const { user, clipboard } = setup();
		await openUserMenu(user);

		await user.click(screen.getByRole('menuitem', { name: /Copy user id/ }));

		expect(clipboard).toHaveBeenCalledWith(USER.id);
	});

	it('opens the API tokens dialog from the menu', async () => {
		const { user } = setup(undefined, USER, true);
		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
		await openUserMenu(user);

		await user.click(screen.getByRole('menuitem', { name: /API tokens/ }));

		await waitFor(() =>
			expect(screen.getByRole('heading', { name: 'API tokens' })).toBeInTheDocument(),
		);
		expect(screen.queryByLabelText('MCP server URL')).not.toBeInTheDocument();
	});

	it('connects clients from the dedicated MCP dialog', async () => {
		const { user, clipboard } = setup(undefined, USER, true);
		await openUserMenu(user);
		await user.click(await screen.findByRole('menuitem', { name: 'MCP' }));
		expect(await screen.findByRole('heading', { name: 'Connect with MCP' })).toBeInTheDocument();
		const installLink = new URL(
			screen.getByRole('link', { name: 'Add to Cursor' }).getAttribute('href')!,
		);
		expect(installLink.protocol).toBe('cursor:');
		expect(installLink.searchParams.get('name')).toBe('marimohub');
		expect(JSON.parse(atob(installLink.searchParams.get('config')!))).toEqual({ url: MCP_URL });
		await user.click(screen.getByRole('button', { name: 'Copy mcp server url' }));
		expect(clipboard).toHaveBeenLastCalledWith(MCP_URL);

		await user.click(screen.getByRole('tab', { name: 'Claude' }));
		await user.click(screen.getByRole('button', { name: 'Copy claude code command' }));
		expect(clipboard).toHaveBeenLastCalledWith(
			`claude mcp add --transport http --scope user marimohub '${MCP_URL}'`,
		);

		await user.click(screen.getByRole('tab', { name: 'Codex' }));
		expect(screen.getByLabelText('Codex command')).toHaveValue(
			`codex mcp add marimohub --url '${MCP_URL}'`,
		);
		expect(screen.getByLabelText('Codex login command')).toHaveValue('codex mcp login marimohub');

		await user.click(screen.getByRole('tab', { name: 'OpenCode' }));
		await user.click(screen.getByRole('button', { name: 'Copy configuration' }));
		expect(JSON.parse(clipboard.mock.calls.at(-1)![0])).toEqual({
			mcp: { marimohub: { type: 'remote', url: MCP_URL } },
		});
		await user.click(screen.getByRole('tab', { name: 'OpenCode' }));
		await user.keyboard('{ArrowRight}');
		expect(screen.getByRole('tab', { name: 'Other' })).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('tabpanel')).toHaveTextContent('Streamable HTTP');
	});

	it('hides MCP when the deployment does not support it', async () => {
		const { user } = setup();
		await openUserMenu(user);
		expect(screen.queryByRole('menuitem', { name: 'MCP' })).not.toBeInTheDocument();
	});

	it.each([
		['member', USER],
		['app user', { ...USER, app_only: true }],
		['admin', { ...USER, is_super_admin: true }],
	] as const)(
		'hides the theme toggle for a %s when the deployment forces a mode',
		async (_role, account) => {
			setup(undefined, account, false, 'light');
			await screen.findByRole('button', { name: 'User menu' });
			expect(screen.queryByRole('button', { name: 'Toggle theme' })).not.toBeInTheDocument();
		},
	);

	it('toggles the theme', async () => {
		const { user } = setup();
		expect(document.documentElement).not.toHaveClass('dark');

		await user.click(screen.getByRole('button', { name: 'Toggle theme' }));
		expect(document.documentElement).toHaveClass('dark');

		await user.click(screen.getByRole('button', { name: 'Toggle theme' }));
		expect(document.documentElement).not.toHaveClass('dark');
	});

	it('hides the user menu until the identity resolves', () => {
		setup();
		expect(screen.queryByRole('button', { name: 'User menu' })).not.toBeInTheDocument();
	});

	it('links to Catalog from global navigation', async () => {
		const { user } = setup();
		const link = await screen.findByRole('link', { name: 'Catalog' });
		expect(link).toHaveAttribute('href', '/connections');
		await user.click(link);
		expect(screen.getByTestId('location')).toHaveTextContent('/connections');
	});

	it('offers Org defaults to super admins only', async () => {
		const { user } = setup();
		await openUserMenu(user);
		expect(screen.queryByRole('menuitem', { name: /Org defaults/ })).not.toBeInTheDocument();
		expect(screen.queryByRole('menuitem', { name: /Admin/ })).not.toBeInTheDocument();
	});

	it('navigates super admins to the admin section', async () => {
		const { user } = setup(undefined, { ...USER, is_super_admin: true });
		await openUserMenu(user);
		await user.click(screen.getByRole('menuitem', { name: /Admin/ }));
		expect(screen.getByTestId('location')).toHaveTextContent('/admin/users');
	});

	it('opens the org integrations dialog for a super admin and lists the org entries', async () => {
		const { user } = setup(undefined, { ...USER, is_super_admin: true });
		await openUserMenu(user);

		await user.click(screen.getByRole('menuitem', { name: /Org defaults/ }));

		await waitFor(() =>
			expect(screen.getByRole('heading', { name: 'Org defaults' })).toBeInTheDocument(),
		);
		// The list must come from GET /org/integrations, not the project routes.
		expect(await screen.findByText('warehouse')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Edit warehouse' })).toBeInTheDocument();
	});
});

it('keeps app-only accounts out of authoring shortcuts', async () => {
	const { user } = setup(undefined, { ...USER, app_only: true, can_create_projects: false }, true);
	await screen.findByRole('button', { name: 'User menu' });
	expect(screen.getByRole('link', { name: 'marimohub home' })).toHaveAttribute('href', '/apps');
	expect(screen.queryByRole('link', { name: 'Projects' })).toBeNull();
	expect(screen.queryByRole('link', { name: 'Catalog' })).toBeNull();
	await user.click(screen.getByRole('button', { name: 'User menu' }));
	expect(screen.queryByRole('menuitem', { name: 'API tokens' })).toBeNull();
	expect(screen.queryByRole('menuitem', { name: /MCP/ })).toBeNull();
});

it('offers project creation to an explicitly authorized app-only account', async () => {
	setup(undefined, { ...USER, app_only: true, can_create_projects: true });
	expect(await screen.findByRole('link', { name: 'Projects' })).toHaveAttribute(
		'href',
		'/projects',
	);
});
