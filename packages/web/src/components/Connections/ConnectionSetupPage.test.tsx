import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { deferred } from '@/test/deferred';
import { installMatchMedia, jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';
import { ThemeProvider } from '@/context/ThemeContext';
import ConnectionSetupPage from './ConnectionSetupPage';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function setup(
	manager_request?: string,
	destination = 'data',
	expires_at = new Date(Date.now() + 900_000).toISOString(),
) {
	installMatchMedia();
	const request = {
		request_id: 'abc',
		kind: 'warehouse',
		destination,
		expires_at,
		status: 'pending',
		manager_request,
	};
	const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith('/me')) return jsonOk({ id: 'user' });
		if (url.endsWith('/integrations/kinds'))
			return jsonOk([
				{
					kind: 'warehouse',
					category: 'database',
					title: 'Warehouse',
					brand: { color: '#000000' },
					schema_version: 1,
					description: '',
					json_schema: { type: 'object', properties: {} },
					ui_hints: {},
					requirements: [],
					secret_sources: { inline: true, references: [] },
					browse_surfaces: [],
				},
			]);
		if (url.endsWith('/projects/p'))
			return jsonOk({ id: 'p', name: 'Demo', your_role: manager_request ? 'editor' : 'manager' });
		if (url.endsWith('/integration-setup/abc/save'))
			return jsonOk(
				{ ...request, status: 'completed', integration_id: 'intg-saved' },
				{ status: 201 },
			);
		if (url.includes('/integration-setup'))
			return jsonOk(request, { status: init?.method === 'POST' ? 201 : 200 });
		throw new Error('Unexpected request');
	});
	vi.stubGlobal('fetch', fetch);
	renderWithClient(
		<ThemeProvider>
			<Routes>
				<Route
					path="/projects/:pid/connection-setup/:requestId?"
					element={<ConnectionSetupPage />}
				/>
			</Routes>
		</ThemeProvider>,
		{ route: '/projects/p/connection-setup' },
	);
	return fetch;
}

it('uses the shared editor and waits for an explicit return to Data', async () => {
	const user = setupUser();
	const fetch = setup();
	await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
	await user.type(await screen.findByPlaceholderText('prod'), 'sales');
	await user.click(screen.getByRole('button', { name: 'Add integration' }));
	expect(await screen.findByRole('link', { name: 'Open in Data' })).toHaveAttribute(
		'href',
		'/projects/p/data/intg-saved',
	);
	const posts = fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
	expect(posts.map(([url]) => String(url))).toEqual([
		expect.stringMatching(/\/integration-setup$/),
		expect.stringMatching(/\/integration-setup\/abc\/save$/),
	]);
	expect(JSON.parse(String(posts[1][1]?.body))).toEqual({ name: 'sales', config: {} });
});

it('copies the manager request without opening the editor', async () => {
	const user = setupUser();
	setup('Please add a warehouse connection.');
	await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
	await user.click(await screen.findByRole('button', { name: 'Copy request' }));
	expect(await navigator.clipboard.readText()).toBe('Please add a warehouse connection.');
	expect(screen.queryByPlaceholderText('prod')).toBeNull();
});

it('retains the draft and shows only a safe message when save is rejected', async () => {
	const user = setupUser();
	const fetch = setup();
	await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
	await user.type(await screen.findByPlaceholderText('prod'), 'keepme');
	fetch.mockResolvedValueOnce(jsonError('FORBIDDEN', 'private backend detail', 403));
	await user.click(screen.getByRole('button', { name: 'Add integration' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('no longer have permission');
	expect(screen.queryByText(/private backend detail/)).toBeNull();
	expect(screen.getByPlaceholderText('prod')).toHaveValue('keepme');
});

it.each(['chat', 'mcp'])(
	'does not automatically resume %s or send a follow-up',
	async (destination) => {
		const user = setupUser();
		const fetch = setup(undefined, destination);
		await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
		await user.type(await screen.findByPlaceholderText('prod'), 'example');
		await user.click(screen.getByRole('button', { name: 'Add integration' }));
		expect(await screen.findByText(/Return to your/)).toBeInTheDocument();
		expect(screen.queryByRole('link', { name: 'Open in Data' })).toBeNull();
		expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
	},
);

it('blocks an already expired form without sending the draft', async () => {
	const user = setupUser();
	const fetch = setup(undefined, 'data', new Date(0).toISOString());
	await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('expired');
	expect(screen.getByPlaceholderText('prod').closest('[inert]')).not.toBeNull();
	expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/save'))).toBe(false);
});

async function saveAcrossExpiry(result: Response | Error) {
	const user = setupUser();
	const expiry = Date.now() + 900_000;
	const fetch = setup(undefined, 'chat', new Date(expiry).toISOString());
	await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
	const input = await screen.findByPlaceholderText('prod');
	await user.type(input, 'sales');
	const save = deferred<Response>();
	fetch.mockReturnValueOnce(save.promise);
	vi.useFakeTimers();
	vi.setSystemTime(expiry - 1000);
	fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
	await act(() => vi.advanceTimersByTimeAsync(1));
	expect(String(fetch.mock.calls.at(-1)?.[0])).toMatch(/abc\/save$/);
	await act(() => vi.advanceTimersByTimeAsync(1000));
	expect(screen.queryByRole('alert')).toBeNull();
	await act(async () => {
		if (result instanceof Error) save.reject(result);
		else save.resolve(result);
		await vi.advanceTimersByTimeAsync(1);
	});
	expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/save'))).toHaveLength(1);
	return input;
}

it.each([
	['lost response', new TypeError('private backend detail')],
	['unconfirmed save', jsonError('CONFLICT', 'private backend detail', 409)],
	['server error', jsonError('INTERNAL_ERROR', 'private backend detail', 500)],
] as const)('keeps the original status link after expiry on %s', async (_, result) => {
	const input = await saveAcrossExpiry(result);
	expect(input).toHaveValue('sales');
	expect(input.closest('[inert]')).not.toBeNull();
	expect(screen.queryByText(/private backend detail/)).toBeNull();
	expect(screen.getByRole('alert')).toHaveTextContent('Could not confirm');
	expect(screen.getByRole('link', { name: 'Check setup status' })).toHaveAttribute(
		'href',
		'/projects/p/connection-setup/abc',
	);
	expect(screen.queryByRole('link', { name: 'Start a new setup' })).toBeNull();
});

it('shows a receipt for a save acknowledged after expiry', async () => {
	await saveAcrossExpiry(
		jsonOk(
			{ status: 'completed', destination: 'chat', integration_id: 'intg-saved' },
			{ status: 201 },
		),
	);
	expect(screen.getByText('Connection saved')).toBeVisible();
	expect(screen.getByText('intg-saved')).toBeVisible();
});

const correctable = [
	[422, 'VALIDATION_ERROR', 'try again'],
	[429, 'RESOURCE_EXHAUSTED', 'integration limit'],
] as const;

it.each(correctable)('requires a fresh setup after expiry on %i', async (status, code) => {
	const input = await saveAcrossExpiry(jsonError(code, 'private backend detail', status));
	expect(input.closest('[inert]')).not.toBeNull();
	expect(screen.getByRole('link', { name: 'Start a new setup' })).toHaveAttribute(
		'href',
		'/projects/p/connection-setup?from=chat',
	);
});

it.each(correctable)(
	'keeps the draft editable after %i and suppresses duplicate submits',
	async (status, code, message) => {
		const user = setupUser();
		const fetch = setup();
		await user.click(await screen.findByRole('button', { name: 'Warehouse' }));
		const input = await screen.findByPlaceholderText('prod');
		await user.type(input, 'warehouse');
		fetch.mockResolvedValueOnce(jsonError(code, 'private backend detail', status));
		const submit = screen.getByRole('button', { name: 'Add integration' });
		await user.click(submit);
		expect(await screen.findByRole('alert')).toHaveTextContent(message);
		expect(screen.queryByText(/private backend detail/)).toBeNull();
		expect(submit).toBeEnabled();
		expect(input).toHaveValue('warehouse');
		await user.type(input, 'two');
		await user.dblClick(submit);
		expect(await screen.findByText('Connection saved')).toBeInTheDocument();
		expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/save'))).toHaveLength(2);
	},
);
