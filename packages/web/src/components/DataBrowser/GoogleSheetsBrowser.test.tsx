import { act, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { deferred } from '@/test/deferred';
import { browseKeys } from '@/api/queryKeys';
import { createTestQueryClient, jsonError, jsonOk, setupUser } from '@/test/render';
import {
	createdNotebook,
	icebergKind,
	IID,
	lakeEntry,
	PID,
	setup,
} from './DataBrowserPage.testWorld';

function renderSheets(
	preview: boolean,
	catalogResponse?: (url: URL) => Response | undefined,
	client?: ReturnType<typeof createTestQueryClient>,
) {
	return setup(
		`/projects/${PID}/data/${IID}`,
		{
			catalogResponse,
			kind: {
				...icebergKind,
				kind: 'google_sheets',
				title: 'Google Sheets',
				category: 'database',
				requirements: ['google-api-python-client>=2'],
			},
			entry: { ...lakeEntry, kind: 'google_sheets' },
			tables: ["June's budget", 'July'],
			capability: { metadata: true, preview },
		},
		client,
	);
}

async function chooseTab(user: ReturnType<typeof setupUser>, title: string) {
	await screen.findByRole('option', { name: title });
	await user.selectOptions(screen.getByRole('combobox', { name: 'Tab' }), title);
}

async function checkDeniedHistory(user: ReturnType<typeof setupUser>) {
	for (const direction of ['back', 'forward']) {
		await user.click(screen.getByTestId(`history-${direction}`));
		expect(screen.queryByRole('combobox', { name: 'Tab' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	}
}

it('loads values on demand, clears them on tab change, and seeds notebook dependencies', async () => {
	const user = setupUser();
	const fetchImpl = renderSheets(true);
	await chooseTab(user, "June's budget");
	await user.selectOptions(await screen.findByRole('combobox', { name: 'Range' }), '50');
	const previews = () =>
		fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/browse/preview'));
	expect(previews()).toHaveLength(0);
	await user.click(screen.getByRole('button', { name: 'Preview range' }));
	expect(await screen.findByText('paid')).toBeInTheDocument();
	expect(JSON.parse(String(previews()[0][1]?.body))).toEqual({
		namespace: ['tabs'],
		table: "June's budget",
		limit: 50,
	});
	await chooseTab(user, 'July');
	expect(screen.getByRole('combobox', { name: 'Tab' })).toHaveValue('July');
	expect(screen.queryByText('paid')).toBeNull();
	await user.click(await screen.findByRole('button', { name: 'Open in Notebook' }));
	expect((await createdNotebook(fetchImpl)).code).toContain('google-api-python-client>=2');
});

it('allows a notebook starter without loading cells in metadata mode', async () => {
	const user = setupUser();
	renderSheets(false);
	await chooseTab(user, 'July');
	expect(await screen.findByRole('button', { name: 'Open in Notebook' })).toBeEnabled();
	expect(screen.queryByRole('button', { name: 'Preview range' })).toBeNull();
});

it('drops a removed tab and its cached preview and can select the replacement', async () => {
	const user = setupUser();
	let removed = false;
	renderSheets(true, (url) =>
		removed && url.pathname.endsWith('/tables')
			? jsonOk({ items: ['Revised'], next_cursor: null })
			: undefined,
	);
	await chooseTab(user, 'July');
	await user.click(await screen.findByRole('button', { name: 'Preview range' }));
	await screen.findByText('paid');
	removed = true;
	await user.click(screen.getByRole('button', { name: 'Refresh' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
	expect(screen.queryByRole('option', { name: 'July' })).toBeNull();
	expect(screen.queryByText('paid')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	await chooseTab(user, 'Revised');
	expect(await screen.findByRole('button', { name: 'Preview range' })).toBeEnabled();
});

it.each(['preview', 'tables', 'schema'])(
	'hides old data and notebook actions after access is revoked on %s',
	async (resource) => {
		const user = setupUser();
		let revoked = false;
		const fetchImpl = renderSheets(true, (url) =>
			revoked && url.pathname.endsWith(`/${resource}`)
				? jsonError('FORBIDDEN', 'Share removed', 403)
				: undefined,
		);
		await chooseTab(user, 'July');
		await user.click(await screen.findByRole('button', { name: 'Preview range' }));
		await screen.findByText('paid');
		revoked = true;
		if (resource === 'preview')
			fetchImpl.mockResolvedValueOnce(jsonError('FORBIDDEN', 'Share removed', 403));
		await user.click(
			screen.getByRole('button', { name: resource === 'preview' ? 'Preview range' : 'Refresh' }),
		);
		expect(await screen.findByRole('alert')).toHaveTextContent('Share removed');
		expect(screen.queryByRole('combobox', { name: 'Tab' })).toBeNull();
		expect(screen.queryByText('paid')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
		await checkDeniedHistory(user);
		revoked = false;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		expect(await screen.findByRole('button', { name: 'Preview range' })).toBeEnabled();
		expect(screen.queryByText('paid')).toBeNull();
	},
);

it('allows retry after a quota error and renders formula-like strings and blanks as text', async () => {
	const user = setupUser();
	const fetchImpl = renderSheets(true);
	await chooseTab(user, 'July');
	const button = await screen.findByRole('button', { name: 'Preview range' });
	fetchImpl.mockResolvedValueOnce(jsonError('RESOURCE_EXHAUSTED', 'Quota exceeded', 429));
	await user.click(button);
	expect(await screen.findByRole('alert')).toHaveTextContent('Quota exceeded');
	fetchImpl.mockResolvedValueOnce(
		jsonOk({
			columns: ['Cost', '', 'Cost'],
			rows: [
				['=1+2', '', '<b>$3.00</b>'],
				['', '', ''],
			],
		}),
	);
	await user.click(screen.getByRole('button', { name: 'Preview range' }));
	await screen.findByText('=1+2');
	expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual([
		'Cost',
		'',
		'Cost',
	]);
	expect(screen.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
		'=1+2',
		'',
		'<b>$3.00</b>',
		'',
		'',
		'',
	]);
});

it.each([403, 409])(
	'forgets every starter on a new tab schema failure (%s), including browser history',
	async (status) => {
		const user = setupUser();
		let denied = false;
		let julyRequests = 0;
		renderSheets(true, (url) => {
			if (url.pathname.endsWith('/schema') && url.searchParams.get('table') === 'July')
				julyRequests++;
			if (denied && url.pathname.endsWith('/schema'))
				return jsonError(status === 403 ? 'FORBIDDEN' : 'CONFLICT', 'Check access', status);
		});
		await chooseTab(user, 'July');
		await screen.findByRole('button', { name: 'Open in Notebook' });
		denied = true;
		await chooseTab(user, "June's budget");
		expect(await screen.findByRole('alert')).toHaveTextContent('Check access');
		await checkDeniedHistory(user);
		denied = false;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByRole('button', { name: 'Open in Notebook' });
		await chooseTab(user, 'July');
		await screen.findByRole('button', { name: 'Open in Notebook' });
		expect(julyRequests).toBe(2);
	},
);

it('refreshes a renamed tab on preview failure and keeps its starter out of history', async () => {
	const user = setupUser();
	let renamed = false;
	const fetchImpl = renderSheets(true, (url) =>
		renamed && url.pathname.endsWith('/tables')
			? jsonOk({ items: ['August'], next_cursor: null })
			: undefined,
	);
	await chooseTab(user, 'July');
	const button = await screen.findByRole('button', { name: 'Preview range' });
	renamed = true;
	fetchImpl.mockResolvedValueOnce(jsonError('VALIDATION_ERROR', 'Tab moved', 422));
	await user.click(button);
	await screen.findByRole('option', { name: 'August' });
	expect(screen.queryByRole('option', { name: 'July' })).toBeNull();
	expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	await chooseTab(user, 'August');
	await screen.findByRole('button', { name: 'Open in Notebook' });
	await user.click(screen.getByTestId('history-back'));
	expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
	expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	await user.click(screen.getByTestId('history-forward'));
	expect(await screen.findByRole('combobox', { name: 'Tab' })).toHaveValue('August');
});

it('cancels a pending schema refresh when a preview denies access', async () => {
	const user = setupUser();
	const client = createTestQueryClient();
	const fetchImpl = renderSheets(true, undefined, client);
	await chooseTab(user, 'July');
	const preview = await screen.findByRole('button', { name: 'Preview range' });
	const queryKey = browseKeys.schema(PID, lakeEntry, ['tabs'], 'July');
	const late = deferred<Response>();
	const started = deferred<RequestInit>();
	fetchImpl.mockImplementationOnce(async (_url, init) => {
		started.resolve(init ?? {});
		return late.promise;
	});
	const refresh = client.refetchQueries({ queryKey });
	const { signal } = await started.promise;
	expect(signal?.aborted).toBe(false);
	fetchImpl.mockResolvedValueOnce(jsonError('FORBIDDEN', 'Access lost', 403));
	await user.click(preview);
	expect(await screen.findByRole('alert')).toHaveTextContent('Access lost');
	expect(signal?.aborted).toBe(true);
	await act(async () => {
		late.resolve(jsonOk({ columns: [], snippet: 'late response' }));
		await refresh;
	});
	expect(client.getQueryData(queryKey)).toBeNull();
	expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
});

it('does not restore stale schema when the same title is still listed', async () => {
	const user = setupUser();
	let stale = false;
	let listings = 0;
	const fetchImpl = renderSheets(true, (url) => {
		if (url.pathname.endsWith('/tables')) listings++;
		if (stale && url.pathname.endsWith('/schema') && url.searchParams.get('table') === 'July')
			return jsonError('VALIDATION_ERROR', 'Tab moved', 422);
	});
	await chooseTab(user, 'July');
	const button = await screen.findByRole('button', { name: 'Preview range' });
	stale = true;
	fetchImpl.mockResolvedValueOnce(jsonError('VALIDATION_ERROR', 'Tab moved', 422));
	await user.click(button);
	await screen.findByRole('alert');
	await chooseTab(user, "June's budget");
	await screen.findByRole('button', { name: 'Open in Notebook' });
	await user.click(screen.getByTestId('history-back'));
	await screen.findByRole('alert');
	expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	await waitFor(() => expect(listings).toBe(3));
});
