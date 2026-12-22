import { deferred } from '@/test/deferred';
import { expect, it, vi } from 'vitest';
import { screen, within, act, waitFor } from '@testing-library/react';
import { jsonError, jsonOk, setupUser } from '@/test/render';
import { IID, PID, databricks, ordersUrl, setup } from './DataBrowserPage.testWorld';

const full = { metadata: true, preview: true };
const tab = (name: string) => screen.findByRole('tab', { name });
const reads = (fetch: ReturnType<typeof setup>) =>
	fetch.mock.calls.filter(([url]) => String(url).endsWith('/browse/preview'));

const profileOk = (profile: unknown) => jsonOk({ profile });

it('reuses a paid preview sample on the Profile tab until another explicit execution', async () => {
	const user = setupUser();
	const columns = Array.from({ length: 50 }, (_, i) => `${'界'.repeat(82)}${i}`);
	const fetch = setup(ordersUrl, {
		...databricks,
		previewResponse: () =>
			jsonOk({
				columns,
				rows: [columns.map((_, i) => `value-${i}`)],
				profile: {
					rows_sampled: 1,
					sample_limit: 20,
					truncated: true,
					columns: columns.slice(0, 48).map((name) => ({
						name,
						null_count: 0,
						non_null_count: 1,
						distinct_count: 1,
						unsupported_count: 0,
					})),
				},
			}),
	});
	await user.click(await tab('Preview'));
	await user.click(screen.getByRole('button', { name: 'Accept costs and load preview' }));
	await screen.findByText('value-49');
	expect(screen.getByRole('button', { name: 'Accept costs and reload preview' })).toBeVisible();
	await user.click(await tab('Profile'));
	await screen.findByText('1 row sampled');
	expect(screen.getByRole('button', { name: 'Accept costs and reload profile' })).toBeVisible();
	expect(screen.getByText(/first 48 of 50 columns/)).toBeVisible();
	await user.click(await tab('Preview'));
	expect(await screen.findByText('value-49')).toBeVisible();
	expect(reads(fetch)).toHaveLength(1);
	expect(JSON.parse(String(reads(fetch)[0][1]?.body))).toMatchObject({
		include_profile: true,
		allow_warehouse_cost: true,
		limit: 20,
	});
});

it.each(['rotation', 'expiry'])(
	'clears a paid sample on credential %s without replaying it',
	async (change) => {
		const user = setupUser();
		const entry = { ...databricks.entry };
		let expired = false;
		const denied = () => jsonError('UNAUTHORIZED', 'Access expired', 401);
		const fetch = setup(ordersUrl, {
			...databricks,
			entry,
			connectionResponse: () => (expired ? denied() : undefined),
			previewResponse: () =>
				expired
					? denied()
					: jsonOk({
							columns: ['id'],
							rows: [['private row']],
							profile: { rows_sampled: 1, sample_limit: 20, columns: [] },
						}),
		});
		await user.click(await tab('Preview'));
		await user.click(screen.getByRole('button', { name: 'Accept costs and load preview' }));
		await screen.findByText('private row');
		if (change === 'expiry') {
			expired = true;
			await user.click(screen.getByRole('button', { name: 'Accept costs and reload preview' }));
			await screen.findByText(/Access expired/);
			expect(screen.queryByRole('tab', { name: 'Preview' })).toBeNull();
			expect(reads(fetch)).toHaveLength(2);
		} else {
			entry.current_version++;
			await user.click(screen.getByRole('button', { name: 'Refresh' }));
			await waitFor(() =>
				expect(screen.getByRole('tab', { name: 'Schema' })).toHaveAttribute(
					'aria-selected',
					'true',
				),
			);
			await user.click(await tab('Profile'));
			expect(screen.queryByText('1 row sampled')).toBeNull();
			await user.click(await tab('Preview'));
			expect(screen.getByRole('button', { name: 'Accept costs and load preview' })).toBeVisible();
			expect(reads(fetch)).toHaveLength(1);
		}
		expect(screen.queryByText('private row')).toBeNull();
	},
);

function matches(title: string, partial = false) {
	return jsonOk({
		integration_binding: 'unverified',
		partial,
		coverage: [],
		items: [
			{
				id: 'doc',
				kind: 'code',
				title,
				project_name: 'Example',
				href: '/projects/p_1/notebooks/nb_1',
				snippet: { text: 'select * from orders', highlights: [] },
			},
		],
	});
}

it('searches indexed code only on opening Used in notebooks in metadata mode', async () => {
	const user = setupUser();
	const fetch = setup(ordersUrl, {
		codeSearch: true,
		catalogResponse: (url) => {
			if (url.pathname.endsWith('/browse/notebooks')) return matches('Revenue', true);
		},
	});
	const button = await tab('Used in notebooks');
	expect(screen.queryByRole('tab', { name: 'Profile' })).toBeNull();
	const searches = () =>
		fetch.mock.calls.filter(([url]) => String(url).includes('/browse/notebooks?'));
	expect(searches()).toHaveLength(0);
	await user.click(button);
	expect(await screen.findByText('Possible references')).toBeInTheDocument();
	expect(await screen.findByRole('link', { name: /Revenue/ })).toHaveAttribute(
		'href',
		'/projects/p_1/notebooks/nb_1',
	);
	expect(screen.getByText(/omit lower-ranked matches/)).toBeInTheDocument();
	expect(searches()).toHaveLength(1);
	const url = new URL(String(searches()[0][0]), 'http://test');
	expect(url.searchParams.getAll('namespace')).toEqual(['main', 'sales']);
	expect(url.searchParams.get('table')).toBe('orders');
	expect(reads(fetch)).toHaveLength(0);
});

it('explains unavailable search and loads an empty profile only on request', async () => {
	const user = setupUser();
	const fetch = setup(ordersUrl, {
		capability: full,
		profileResponse: () => profileOk({ rows_sampled: 0, sample_limit: 20, columns: [] }),
	});
	await user.click(await tab('Used in notebooks'));
	expect(screen.getByText(/code search is unavailable/)).toBeInTheDocument();
	await user.click(await tab('Profile'));
	expect(reads(fetch)).toHaveLength(0);
	await user.click(screen.getByRole('button', { name: 'Load profile' }));
	expect(await screen.findByText('This sample returned no rows.')).toBeInTheDocument();
	expect(reads(fetch)).toHaveLength(1);
	expect(JSON.parse(String(reads(fetch)[0][1]?.body))).toEqual({
		namespace: ['main', 'sales'],
		table: 'orders',
		limit: 20,
		include_profile: 'only',
	});
});

it('requires each Databricks profile click to accept charges and explains nested counts', async () => {
	const user = setupUser();
	const fetch = setup(ordersUrl, {
		...databricks,
		profileResponse: () =>
			profileOk({
				rows_sampled: 3,
				sample_limit: 20,
				columns: [
					{
						name: 'nested',
						null_count: 1,
						non_null_count: 2,
						distinct_count: 0,
						unsupported_count: 2,
					},
				],
			}),
	});
	await user.click(await tab('Profile'));
	expect(screen.getByText(/start a stopped Databricks warehouse/)).toHaveTextContent(
		/incur charges/,
	);
	const button = screen.getByRole('button', { name: 'Accept costs and load profile' });
	const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
	try {
		await user.click(button);
		expect(await screen.findByText(/offline/)).toBeInTheDocument();
	} finally {
		online.mockRestore();
	}
	expect(reads(fetch)).toHaveLength(0);
	for (const count of [1, 2]) {
		await user.click(button);
		expect(await screen.findByText('3 rows sampled')).toBeInTheDocument();
		expect(reads(fetch)).toHaveLength(count);
		expect(JSON.parse(String(reads(fetch)[count - 1][1]?.body))).toMatchObject({
			allow_warehouse_cost: true,
		});
	}
	expect(screen.getByText(/Distinct counts exclude/)).toBeInTheDocument();
	const row = screen.getByRole('row', { name: /nested/ });
	expect(
		within(row)
			.getAllByRole('cell')
			.map((cell) => cell.textContent),
	).toEqual(['nested', '1', '2', '—', '2']);
});

it('drops previous matches when the next search is denied on a metadata-only table', async () => {
	const user = setupUser();
	let denied = false;
	const fetch = setup(ordersUrl, {
		capability: full,
		codeSearch: true,
		catalogResponse: (url) => {
			if (url.pathname.endsWith('/browse/schema'))
				return jsonOk({ columns: [], preview_unavailable_reason: 'Metadata only' });
			if (url.pathname.endsWith('/browse/notebooks'))
				return denied ? jsonError('FORBIDDEN', 'Access denied', 403) : matches('Private report');
		},
	});
	await user.click(await tab('Used in notebooks'));
	expect(screen.queryByRole('tab', { name: 'Profile' })).toBeNull();
	expect(await screen.findByText('Private report')).toBeInTheDocument();
	await user.click(await tab('Schema'));
	denied = true;
	await user.click(await tab('Used in notebooks'));
	expect(await screen.findByText('Access denied')).toBeInTheDocument();
	expect(screen.queryByText('Private report')).toBeNull();
	expect(reads(fetch)).toHaveLength(0);
});

it.each(['Profile', 'Used in notebooks'])(
	'cancels %s and ignores a late response after switching tables',
	async (name) => {
		const user = setupUser();
		const pending = deferred<Response>();
		const fetch = setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			tables: ['orders', 'refunds'],
			capability: full,
			codeSearch: true,
			profileResponse: () => pending.promise,
			catalogResponse: (url) =>
				url.pathname.endsWith('/browse/notebooks') ? pending.promise : undefined,
		});
		await user.click(await tab(name));
		if (name === 'Profile') await user.click(screen.getByRole('button', { name: 'Load profile' }));
		const signal = () =>
			fetch.mock.calls.find(([url]) => /\/browse\/(preview|notebooks)/.test(String(url)))?.[1]
				?.signal;
		await waitFor(() => expect(signal()?.aborted).toBe(false));
		await user.click(await screen.findByText('refunds'));
		await waitFor(() => expect(signal()?.aborted).toBe(true));
		await act(async () =>
			pending.resolve(
				name === 'Profile' ? profileOk({ rows_sampled: 7, columns: [] }) : matches('Old match'),
			),
		);
		expect(await tab('Schema')).toHaveAttribute('aria-selected', 'true');
		expect(screen.queryByText(/7 rows sampled|Old match/)).toBeNull();
		expect(reads(fetch)).toHaveLength(name === 'Used in notebooks' ? 0 : 1);
	},
);

it.each(['Profile', 'Preview', 'Used in notebooks'])(
	'drops the entire table when %s discovers a demotion',
	async (name) => {
		let role: 'editor' | 'viewer' = 'editor';
		const user = setupUser();
		const deny = () => {
			role = 'viewer';
			return jsonError('FORBIDDEN', 'Role changed', 403);
		};
		const fetch = setup(ordersUrl, {
			capability: full,
			codeSearch: true,
			role: () => role,
			profileResponse: deny,
			previewResponse: deny,
			catalogResponse: (url) => (url.pathname.endsWith('/browse/notebooks') ? deny() : undefined),
		});
		await user.click(await tab(name));
		if (name === 'Profile') await user.click(screen.getByRole('button', { name: 'Load profile' }));
		if (name === 'Preview') await user.click(screen.getByRole('button', { name: 'Load preview' }));
		expect(await screen.findByText(/read-only access/)).toBeInTheDocument();
		expect(screen.queryByRole('tablist', { name: 'Table details' })).toBeNull();
		expect(reads(fetch)).toHaveLength(name === 'Used in notebooks' ? 0 : 1);
	},
);

it('flags a limited profile and clears it when a reload fails without retrying', async () => {
	const user = setupUser();
	let fail = false;
	const fetch = setup(ordersUrl, {
		capability: full,
		profileResponse: () =>
			fail
				? jsonError('SERVICE_UNAVAILABLE', 'Warehouse unavailable', 503)
				: profileOk({
						rows_sampled: 20,
						sample_limit: 20,
						truncated: true,
						columns: [
							{
								name: 'mixed',
								null_count: 4,
								non_null_count: 16,
								distinct_count: 7,
								unsupported_count: 2,
							},
						],
					}),
	});
	await user.click(await tab('Profile'));
	await user.click(screen.getByRole('button', { name: 'Load profile' }));
	expect(await screen.findByText(/row limit reached/i)).toBeInTheDocument();
	expect(screen.getByText('mixed')).toBeInTheDocument();
	fail = true;
	await user.click(screen.getByRole('button', { name: 'Reload profile' }));
	expect(await screen.findByText('Warehouse unavailable')).toBeInTheDocument();
	expect(screen.queryByText('mixed')).toBeNull();
	expect(reads(fetch)).toHaveLength(2);
});

it.each(['restricted', 'unavailable'])(
	'clears visible snippets on Refresh when search becomes %s without repeating paid reads',
	async (change) => {
		const user = setupUser();
		const pending = deferred<Response>();
		let searches = 0;
		const fetch = setup(ordersUrl, {
			...databricks,
			codeSearch: true,
			profileResponse: () => profileOk({ rows_sampled: 0, sample_limit: 20, columns: [] }),
			catalogResponse: (url) => {
				if (url.pathname.endsWith('/browse/notebooks'))
					return ++searches === 1 ? matches('Private report') : pending.promise;
			},
		});
		await user.click(await tab('Profile'));
		await user.click(screen.getByRole('button', { name: 'Accept costs and load profile' }));
		await screen.findByText('This sample returned no rows.');
		await user.click(await tab('Used in notebooks'));
		await screen.findByText('Private report');
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByText('Searching notebooks…');
		expect(screen.queryByText('Private report')).toBeNull();
		expect(screen.queryByText('select * from orders')).toBeNull();
		pending.resolve(
			change === 'restricted'
				? jsonOk({ items: [], coverage: [], partial: false })
				: jsonError('SERVICE_UNAVAILABLE', 'Search failed', 503),
		);
		await screen.findByText(change === 'restricted' ? /No possible references/ : 'Search failed');
		expect(screen.queryByText('Private report')).toBeNull();
		expect(searches).toBe(2);
		await user.click(await tab('Profile'));
		expect(screen.queryByText('This sample returned no rows.')).toBeNull();
		expect(reads(fetch)).toHaveLength(1);
	},
);

it('cancels a pending notebook search on Refresh and ignores its late matches', async () => {
	const user = setupUser();
	const first = deferred<Response>();
	let searches = 0;
	const fetch = setup(ordersUrl, {
		codeSearch: true,
		catalogResponse: (url) => {
			if (url.pathname.endsWith('/browse/notebooks'))
				return ++searches === 1 ? first.promise : matches('Current report');
		},
	});
	await user.click(await tab('Used in notebooks'));
	await waitFor(() => expect(searches).toBe(1));
	await user.click(screen.getByRole('button', { name: 'Refresh' }));
	await screen.findByText('Current report');
	expect(
		fetch.mock.calls.find(([url]) => String(url).includes('/browse/notebooks?'))?.[1]?.signal
			?.aborted,
	).toBe(true);
	await act(async () => first.resolve(matches('Old report')));
	expect(screen.queryByText('Old report')).toBeNull();
	expect(screen.getByText('Current report')).toBeInTheDocument();
	expect(reads(fetch)).toHaveLength(0);
});

it.each(['editor', 'viewer'] as const)(
	'clears notebook snippets on Refresh when a manager switches to the %s role',
	async (nextRole) => {
		const user = setupUser();
		let role: 'manager' | 'editor' | 'viewer' = 'manager';
		const pending = deferred<Response>();
		let searches = 0;
		const fetch = setup(ordersUrl, {
			role: () => role,
			codeSearch: true,
			catalogResponse: (url) => {
				if (url.pathname.endsWith('/browse/notebooks'))
					return ++searches === 1 ? matches('Manager report') : pending.promise;
			},
		});
		await user.click(await tab('Used in notebooks'));
		await screen.findByText('Manager report');
		role = nextRole;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await waitFor(() => expect(screen.queryByText('Manager report')).toBeNull());
		expect(screen.queryByText('select * from orders')).toBeNull();
		if (role === 'editor') {
			expect(await tab('Used in notebooks')).toHaveAttribute('aria-selected', 'true');
			await screen.findByText('Searching notebooks…');
			pending.resolve(matches('Editor report'));
			await screen.findByText('Editor report');
			expect(searches).toBe(2);
		} else {
			await screen.findByText(/read-only access/);
			expect(searches).toBe(1);
		}
		expect(reads(fetch)).toHaveLength(0);
	},
);
