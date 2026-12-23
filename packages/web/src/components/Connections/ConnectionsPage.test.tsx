import { afterEach, expect, it, vi } from 'vitest';
import { siClickhouse } from 'simple-icons';
import { act, screen, waitFor, within } from '@testing-library/react';
import { installMatchMedia, jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';
import { projectKeys } from '@/api/queryKeys';
import { inventoryKey } from '@/api/connectionInventory';
import type { IntegrationKind } from '@/types';
import ConnectionsPage from './ConnectionsPage';

const kinds = [
	{
		kind: 'custom_css',
		title: 'Custom CSS',
		brand: { color: '#64748B' },
		category: 'other',
		browse_surfaces: [],
		data_support: {
			notebook: false,
			personal_sign_in: false,
			tables: false,
			table_preview: false,
			objects: false,
			sql: false,
		},
	},
	{
		kind: 'clickhouse',
		title: 'ClickHouse',
		brand: { icon: 'clickhouse', color: '#FFCC01' },
		category: 'database',
		browse_surfaces: ['tables'],
		data_support: {
			notebook: true,
			personal_sign_in: false,
			tables: true,
			table_preview: true,
			objects: false,
			sql: false,
		},
	},
	{
		kind: 's3',
		title: 'S3 object storage',
		brand: { color: '#569A31' },
		category: 'storage',
		browse_surfaces: ['objects'],
		data_support: {
			notebook: true,
			personal_sign_in: false,
			tables: false,
			table_preview: false,
			objects: true,
			sql: true,
		},
	},
] satisfies Pick<
	IntegrationKind,
	'kind' | 'title' | 'category' | 'browse_surfaces' | 'data_support' | 'brand'
>[];

const project = (project_id: string, shadowed = false) => ({
	project_id,
	project_name: 'Research',
	shadowed,
});
const local = {
	id: 'local',
	name: 'warehouse',
	scope: 'project',
	kind: 'clickhouse',
	enabled: true,
	projects: [project('a')],
	endpoint: 'private.example',
	locator: 'vault/key',
	configuration: { password: 'private-value' },
};
const org = {
	...local,
	id: 'default',
	scope: 'org',
	projects: [project('a', true), project('b'), project('c'), project('d')],
};
const css = { ...local, id: 'css', name: 'site-theme', kind: 'custom_css' };

function setup({
	pages = [[local]],
	editors = [],
	managers = [],
	partial = false,
	scopedRows = [local],
	rosterResponse,
	managedResponse,
	data = true,
	copyResponse,
	pageResponse,
	kindsResponse,
}: {
	pages?: (typeof local)[][];
	editors?: string[];
	managers?: string[];
	partial?: boolean;
	scopedRows?: (typeof local)[];
	rosterResponse?: () => Response;
	managedResponse?: () => Response | undefined;
	data?: boolean;
	copyResponse?: () => Response;
	pageResponse?: (index: number) => Response | undefined;
	kindsResponse?: () => Response;
} = {}) {
	installMatchMedia();
	const user = setupUser();
	const copies: unknown[] = [];
	const requests: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const { pathname, searchParams } = new URL(String(input), 'http://localhost');
			requests.push(String(input));
			if (pathname === '/api/v1/capabilities')
				return jsonOk({ integrations: { available: true }, data_browser: { available: data } });
			if (pathname === '/api/v1/integrations/kinds') return kindsResponse?.() ?? jsonOk(kinds);
			if (pathname === '/api/v1/integrations/inventory') {
				const index = Number(searchParams.get('cursor'));
				const scoped = searchParams.has('project_id');
				const scan = scoped ? [scopedRows] : pages;
				return (
					pageResponse?.(index) ??
					jsonOk({
						total: scan.flat().length,
						items: scan[index],
						coverage: { partial: partial && !scoped, projects_scanned: 1 },
						next_cursor: index + 1 < scan.length ? String(index + 1) : null,
					})
				);
			}
			if (pathname === '/api/v1/projects') {
				const managed = searchParams.has('managed_only');
				const editable = searchParams.has('editable_only');
				const override = managed && managedResponse?.();
				if (override) return override;
				if (!managed && !editable && rosterResponse) return rosterResponse();
				const ids = managed ? managers : editable ? [...editors, ...managers] : ['a', 'b'];
				return jsonOk({
					items: ids.map((id) => ({ id, name: 'Research', status: 'active' })),
					next_cursor: null,
				});
			}
			if (pathname.endsWith('/copy')) {
				copies.push({ pathname, body: JSON.parse(String(init?.body)), method: init?.method });
				return copyResponse?.() ?? jsonOk(local);
			}
			throw new Error('Unexpected request');
		}),
	);
	const view = renderWithClient(<ConnectionsPage />, { route: '/connections' });
	async function select(trigger: string, name: string) {
		const filters = screen.queryByRole('button', { name: /^Filters/, expanded: false });
		if (filters) await user.click(filters);
		await user.click(await screen.findByRole('button', { name: trigger }));
		await user.click(await screen.findByRole('option', { name }));
	}
	async function openCopy() {
		await user.click(await screen.findByRole('button', { name: 'Copy' }));
	}
	async function confirmCopy() {
		await user.click(screen.getByRole('button', { name: 'Confirm copy' }));
	}
	return { user, select, openCopy, confirmCopy, copies, requests, ...view };
}

afterEach(() => vi.unstubAllGlobals());

it('excludes non-data and unknown kinds from the catalog and its filters', async () => {
	const { user } = setup({
		pages: [
			[local],
			[
				{ ...css, projects: [project('b')] },
				{ ...org, kind: 'unknown' },
			],
		],
		managers: ['a', 'b'],
	});
	await screen.findByRole('link', { name: 'Open Data' });
	expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
	expect(screen.queryByText('site-theme')).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Filters' }));
	await user.click(screen.getByRole('button', { name: 'All providers Provider' }));
	expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
		'All providers',
		'ClickHouse',
	]);
	await user.keyboard('{Escape}');
	await user.click(screen.getByRole('button', { name: 'All projects Project' }));
	expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
		'All projects',
		'Research',
	]);
});

it.each([
	{ data: true, enabled: false, status: 'Blocked by disabled override' },
	{ data: false, enabled: false, status: 'Blocked by disabled override' },
	{ data: true, enabled: true, status: 'Overridden' },
])(
	'shows $status for a hidden override in a partial scan with browsing enabled=$data',
	async ({ data, enabled, status }) => {
		const { select } = setup({
			data,
			partial: true,
			pages: [[css]],
			scopedRows: [
				{ ...org, projects: [project('b', true)] },
				{ ...css, name: org.name, enabled, projects: [project('b')] },
			],
		});
		await screen.findByText('No connections found in the scanned projects.');
		await select('All projects Project', 'Research (b)');
		await screen.findByText(status, { selector: 'span' });
		if (enabled) await select('All statuses Status', 'Project override');
		expect(screen.getByText(status, { selector: 'span' })).toBeVisible();
		expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(1);
	},
);

it('offers a retry instead of showing an unfiltered inventory when kinds fail to load', async () => {
	let failed = true;
	const { user } = setup({
		pages: [[css, local]],
		kindsResponse: () => (failed ? jsonError('INTERNAL_ERROR', 'unavailable') : jsonOk(kinds)),
	});
	const retry = await screen.findByRole('button', { name: 'Retry' });
	expect(screen.queryByText('site-theme')).toBeNull();
	failed = false;
	await user.click(retry);
	await screen.findByText('warehouse');
	expect(screen.queryByText('site-theme')).toBeNull();
});

it('labels the page, heading and browser tab as Catalog', async () => {
	setup();
	const page = await screen.findByRole('region', { name: 'Catalog' });
	expect(within(page).getByRole('heading', { level: 1, name: 'Catalog' })).toBeVisible();
	expect(document.title).toBe('Catalog · marimohub');
});

it('keeps duplicate names separate and shows only summaries to viewers across pages', async () => {
	const { client, requests, container, select } = setup({
		pages: [[org], [{ ...local, enabled: false, kind: 's3' }]],
	});
	expect(await screen.findAllByRole('heading', { name: 'warehouse' })).toHaveLength(2);
	expect(
		screen.getByText('Blocked by disabled override', { selector: 'span' }),
	).toBeInTheDocument();
	expect(screen.getByText('Disabled at source', { selector: 'span' })).toBeInTheDocument();
	expect(screen.getAllByText('Inherited', { selector: 'span' })).toHaveLength(3);
	expect(screen.queryByRole('link')).toBeNull();
	expect(screen.queryByRole('button', { name: /Copy|Open Data|Manage/ })).toBeNull();
	expect(
		requests.every((url) =>
			/^\/api\/v1\/(capabilities|projects\?|integrations\/(inventory\?|kinds))/.test(url),
		),
	).toBe(true);
	for (const value of ['private.example', 'vault/key', 'private-value']) {
		expect(container.innerHTML).not.toContain(value);
		expect(JSON.stringify(client.getQueriesData({ queryKey: inventoryKey }))).not.toContain(value);
	}
	await select('All sources Source', 'Organization');
	await select('All statuses Status', 'Blocked by disabled override');
	expect(screen.getByText('Research (a)', { selector: 'span' })).toBeInTheDocument();
	expect(screen.queryByText('Research (b)', { selector: 'span' })).toBeNull();
	await select('All providers Provider', 'S3 object storage');
	expect(screen.getByText('No connections match these filters.')).toBeInTheDocument();
});

it('requires a choice only among eligible inherited projects and respects a project filter', async () => {
	const { user, select } = setup({ pages: [[org, local]], editors: ['a', 'b', 'c'] });
	await user.click(await screen.findByRole('button', { name: 'Open Data' }));
	const dialog = within(screen.getByRole('dialog'));
	expect(dialog.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
		'/projects/b/data/default',
		'/projects/c/data/default',
	]);
	expect(dialog.getByText('Research (c)')).toBeInTheDocument();
	await user.keyboard('{Escape}');
	await select('All projects Project', 'Research (b)');
	expect(screen.getByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/b/data/default',
	);
	expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
});

it('opens the local override and never the shadowed or disabled default', async () => {
	setup({
		pages: [
			[
				org,
				local,
				{ ...org, id: 'disabled', name: 'other', enabled: false, projects: [project('a')] },
			],
		],
		editors: ['a'],
	});
	expect(await screen.findByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/a/data/local',
	);
	expect(screen.getByText('Project override', { selector: 'span' })).toBeVisible();
	expect(screen.getByText('Overridden')).toBeVisible();
	expect(screen.getAllByRole('link')).toHaveLength(1);
});

it.each([['a'], ['b', 'c']].map((managers) => ({ managers })))(
	'requires management of both projects ($managers)',
	async ({ managers }) => {
		setup({ managers, editors: ['a'] });
		await screen.findByRole('link', { name: 'Open Data' });
		expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
	},
);

it('requires an explicit managed destination and confirmation before copying', async () => {
	const { user, openCopy, confirmCopy, copies, requests } = setup({
		managers: ['a', 'b', 'c'],
		editors: ['d'],
		data: false,
	});
	await openCopy();
	expect(screen.getByText(/from Research \(a\)/)).toBeInTheDocument();
	expect(screen.getByRole('dialog')).not.toHaveTextContent('The source is disabled');
	expect(screen.getByRole('button', { name: 'Confirm copy' })).toBeDisabled();
	await user.click(
		await screen.findByRole('button', { name: 'Choose a project Destination project' }),
	);
	expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
		'Choose a project',
		'Research (b)',
		'Research (c)',
	]);
	await user.click(screen.getByRole('option', { name: 'Research (c)' }));
	expect(copies).toEqual([]);
	await confirmCopy();
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(copies).toEqual([
		{
			method: 'POST',
			pathname: '/api/v1/projects/c/integrations/copy',
			body: { source_project_id: 'a', source_integration_id: 'local', name: 'warehouse' },
		},
	]);
	expect(requests.filter((url) => url.includes('/inventory'))).toHaveLength(2);
	expect(screen.getByRole('link', { name: 'Manage' })).toHaveAttribute(
		'href',
		'/projects/a/integrations?iid=local',
	);
});

it('shows an empty inventory', async () => {
	setup({ pages: [[]] });
	expect(await screen.findByText('No connections found.')).toBeInTheDocument();
});

it('narrows partial coverage using a project outside the first scan', async () => {
	const { select, requests } = setup({ partial: true, pages: [[]] });
	await screen.findByText(/Some connections could not be listed/);
	await select('All projects Project', 'Research (a)');
	expect(await screen.findByText('warehouse')).toBeInTheDocument();
	expect(requests.some((url) => url.includes('project_id=a'))).toBe(true);
});

it.each([403, 404])(
	'refreshes project access and closes the dialog after a %s copy denial',
	async (status) => {
		const managers = ['a', 'b'];
		const { openCopy, confirmCopy, select, copies, requests } = setup({
			managers,
			copyResponse: () => {
				managers.pop();
				return jsonError(status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', 'private.example', status);
			},
		});
		await openCopy();
		await select('Choose a project Destination project', 'Research (b)');
		await confirmCopy();
		await waitFor(() => expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull());
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(requests.filter((path) => path.includes('managed_only=true'))).toHaveLength(3);
		expect(requests.filter((path) => path.includes('/inventory'))).toHaveLength(2);
		expect(copies).toHaveLength(1);
		expect(document.body).not.toHaveTextContent('private.example');
	},
);

it.each([
	{ edit: undefined, expected: 'renamed' },
	{ edit: 'custom-name', expected: 'custom-name' },
	{ edit: '', expected: '' },
])('uses "$expected" as the copy name after the source is renamed', async ({ edit, expected }) => {
	const rows = [local];
	const { openCopy, select, user, client, confirmCopy, copies } = setup({
		pages: [rows],
		managers: ['a', 'b'],
	});
	await openCopy();
	await select('Choose a project Destination project', 'Research (b)');
	const input = () => screen.getByRole('textbox', { name: 'Connection name' });
	if (edit !== undefined) {
		await user.clear(input());
		if (edit) await user.type(input(), edit);
	}

	rows[0] = { ...local, name: 'renamed' };
	await act(() => client.invalidateQueries({ queryKey: inventoryKey }));
	await within(screen.getByRole('dialog')).findByText('renamed');
	expect(input()).toHaveValue(expected);
	if (!expected) {
		expect(screen.getByRole('button', { name: 'Confirm copy' })).toBeDisabled();
		expect(copies).toEqual([]);
		return;
	}
	await confirmCopy();
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(copies[0]).toMatchObject({ body: { name: expected } });
});

it('discards a removed source while the copy dialog is open', async () => {
	const rows = [local];
	const { openCopy, client } = setup({ pages: [rows], managers: ['a', 'b'] });
	await openCopy();
	rows.pop();
	await act(() => client.invalidateQueries({ queryKey: inventoryKey }));
	await screen.findByText('No connections found.');
	expect(screen.queryByRole('dialog')).toBeNull();
	expect(document.body).not.toHaveTextContent('warehouse');
});

it('removes an ineligible destination from an open form and prevents submission', async () => {
	const managers = ['a', 'b', 'c'];
	const { openCopy, select, client } = setup({ managers });
	await openCopy();
	await select('Choose a project Destination project', 'Research (c)');
	managers.pop();
	await act(() => client.invalidateQueries({ queryKey: projectKeys.list() }));
	await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm copy' })).toBeDisabled());
	expect(screen.getByRole('dialog')).not.toHaveTextContent('Research (c)');
});

it.each([422, 500])(
	'preserves a failed copy after %s and retries only after confirmation',
	async (status) => {
		let first = true;
		const { user, openCopy, confirmCopy, select, copies } = setup({
			managers: ['a', 'b'],
			copyResponse: () => {
				if (!first) return jsonOk(local);
				first = false;
				return jsonError(
					status === 422 ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR',
					'private.example',
					status,
				);
			},
		});
		await openCopy();
		await select('Choose a project Destination project', 'Research (b)');
		await confirmCopy();
		expect(await screen.findByRole('alert')).toHaveTextContent(
			status === 422 ? 'try a different name' : 'Check the destination before retrying',
		);
		expect(document.body).not.toHaveTextContent('private.example');
		const input = screen.getByRole('textbox', { name: 'Connection name' });
		await user.clear(input);
		await user.type(input, 'new-name');
		expect(copies).toHaveLength(1);
		await confirmCopy();
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(copies[1]).toMatchObject({
			pathname: '/api/v1/projects/b/integrations/copy',
			body: { name: 'new-name' },
		});
	},
);

it('rejects contradictory inheritance when a local override is renamed between inventory pages', async () => {
	const first = { ...org, projects: [project('a')] };
	const { user } = setup({
		pages: [[first], [local]],
		editors: ['a'],
	});
	await screen.findByText(/^(Could not load connections\.|Inherited)$/, {
		selector: ':not(option)',
	});
	expect(
		screen.queryAllByRole('link', { name: 'Open Data' }).map((link) => link.getAttribute('href')),
	).not.toContain('/projects/a/data/default');
	expect(screen.queryByText('Inherited', { selector: 'span' })).toBeNull();
	first.projects = [project('a', true)];
	await user.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/a/data/local',
	);
});

it.each(['cycle', 'revocation', 'failure'])(
	'discards earlier summaries after a pagination %s and retries from page one',
	async (fault) => {
		let fail = true;
		const { user, requests } = setup({
			pages: [[local], [org]],
			pageResponse: (index) => {
				if (!fail || index === 0) return;
				if (fault === 'failure') return jsonError('INTERNAL_ERROR', 'private.example');
				return jsonOk({
					total: 2,
					items: [org],
					coverage: { projects_scanned: fault === 'revocation' ? 0 : 1, partial: false },
					next_cursor: fault === 'cycle' ? '1' : null,
				});
			},
		});
		await screen.findByText('Could not load connections.');
		expect(document.body).not.toHaveTextContent(/warehouse|private.example/);
		fail = false;
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findAllByRole('heading', { name: 'warehouse' })).toHaveLength(2);
		expect(
			requests.filter((url) => url.includes('/inventory') && !url.includes('cursor')),
		).toHaveLength(2);
	},
);

it('rechecks access before offering copy destinations', async () => {
	const managers = ['a', 'b'];
	const { user, copies } = setup({ managers });
	const copy = await screen.findByRole('button', { name: 'Copy' });
	managers.pop();
	await user.click(copy);
	await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
	expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
	expect(copies).toEqual([]);
});

it('keeps projects beyond the summary available for selection', async () => {
	const projects = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => project(id));
	const { user } = setup({ pages: [[{ ...org, projects }]], editors: ['f', 'g'] });
	await user.click(await screen.findByRole('button', { name: 'Show 2 more projects' }));
	expect(screen.getByText('Research (g)', { selector: 'span' })).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Show fewer projects' }));
	await user.click(screen.getByRole('button', { name: 'Open Data' }));
	expect(within(screen.getByRole('dialog')).getAllByRole('link')).toHaveLength(2);
});

it.each([true, false])(
	'requires a project choice for a partial inherited scan (Data available: %s)',
	async (data) => {
		const { user, select, requests } = setup({
			pages: [[{ ...org, projects: [project('a')] }]],
			scopedRows: [{ ...org, projects: [project('b')] }],
			partial: true,
			data,
			managers: ['a', 'b'],
		});
		const name = data ? 'Open Data' : 'View integrations';
		const suffix = data ? 'data/default' : 'integrations?iid=default';
		await user.click(await screen.findByRole('button', { name }));
		const dialog = within(screen.getByRole('dialog'));
		expect(dialog.getAllByRole('link')).toHaveLength(1);
		expect(dialog.getByRole('link', { name: 'Research (a)' })).toHaveAttribute(
			'href',
			`/projects/a/${suffix}`,
		);
		expect(dialog.queryByText('Research (b)')).toBeNull();
		await user.keyboard('{Escape}');
		await select('All projects Project', 'Research (b)');
		expect(await screen.findByRole('link', { name })).toHaveAttribute(
			'href',
			`/projects/b/${suffix}`,
		);
		expect(requests.some((url) => url.includes('project_id=b'))).toBe(true);
	},
);

it('does not offer an unscanned project until it has verified inheritance', async () => {
	const { select } = setup({
		pages: [[{ ...org, projects: [project('a')] }]],
		scopedRows: [
			{ ...org, projects: [project('b', true)] },
			{ ...local, enabled: false, projects: [project('b')] },
		],
		partial: true,
		editors: ['a', 'b'],
	});
	await screen.findByText(/Some connections could not be listed/);
	await select('All projects Project', 'Research (b)');
	expect(
		await screen.findByText('Blocked by disabled override', { selector: 'span' }),
	).toBeVisible();
	expect(screen.queryByRole('link')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Open Data' })).toBeNull();
});

it('allows retrying a failed project list even if the scan returned no connections', async () => {
	let failed = true;
	const { user, select, requests } = setup({
		partial: true,
		pages: [[]],
		rosterResponse: () =>
			failed
				? jsonError('INTERNAL_ERROR', 'private.example')
				: jsonOk({ items: [{ id: 'a', name: 'Finance' }], next_cursor: null }),
	});
	const retry = await screen.findByRole('button', { name: 'Retry project list' });
	expect(screen.getByRole('alert')).toHaveTextContent('Could not load the full project list');
	expect(screen.getByText('No connections found in the scanned projects.')).toBeVisible();
	expect(document.body).not.toHaveTextContent(
		/private.example|Choose a project to narrow the scan/,
	);
	failed = false;
	await user.click(retry);
	await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
	expect(requests.filter((url) => url.includes('/inventory'))).toHaveLength(1);
	await select('All projects Project', 'Finance');
	expect(await screen.findByText('warehouse')).toBeVisible();
});

it('warns that a disabled source produces an enabled copy before confirmation', async () => {
	const { openCopy, copies, user } = setup({
		partial: true,
		pages: [[{ ...local, enabled: false }]],
		managers: ['a', 'b'],
	});
	expect(await screen.findByRole('link', { name: 'Manage' })).toHaveAttribute(
		'href',
		'/projects/a/integrations?iid=local',
	);
	await openCopy();
	expect(screen.getByRole('dialog')).toHaveTextContent(
		'The source is disabled. The copy will be enabled in the destination project.',
	);
	await user.click(screen.getByRole('button', { name: 'Cancel' }));
	expect(copies).toEqual([]);
});

it('links directly when a complete scan has just one eligible inherited project', async () => {
	setup({ pages: [[org, local]], editors: ['b'] });
	expect(await screen.findByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/b/data/default',
	);
});

it('pairs each project with its status under one organization default', async () => {
	setup({ pages: [[org, local]] });
	const table = within(await screen.findByRole('table', { name: 'Connections' }));
	expect(table.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
		'Connection',
		'Provider',
		'Project',
		'Status',
		'Actions',
	]);
	expect(table.getByText('Org default')).toBeVisible();
	const [, first, second, , , override] = table.getAllByRole('row');
	expect(within(first).getByRole('rowheader')).toHaveAttribute('rowspan', '4');
	expect(within(first).getByText('ClickHouse')).toBeVisible();
	expect(first).toHaveTextContent(/Research \(a\).*Overridden/);
	expect(second).toHaveTextContent(/Research \(b\).*Inherited/);
	expect(override).toHaveTextContent(/Research \(a\).*Project override/);
	expect(within(override).queryByText('Project')).toBeNull();
});

it('keeps the active count and reset available with filters collapsed', async () => {
	const { user, select } = setup({ pages: [[org, local]] });
	await screen.findByRole('table');
	const toggle = screen.getByRole('button', { name: 'Filters', expanded: false });
	expect(screen.queryByRole('button', { name: 'All projects Project' })).toBeNull();
	await select('All sources Source', 'Organization');
	await select('All statuses Status', 'Inherited');
	await user.click(toggle);
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	expect(toggle).toHaveAccessibleName(/Filters.*2.*active/);
	expect(screen.queryByText('Research (a)')).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Clear filters' }));
	expect(toggle).toHaveAccessibleName('Filters');
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	expect(screen.getAllByText('Research (a)')).toHaveLength(2);
});

it('keeps both row actions in keyboard order with filters closed', async () => {
	const { user } = setup({ managers: ['a', 'b'] });
	const copy = await screen.findByRole('button', { name: 'Copy' });
	await user.tab();
	expect(screen.getByRole('button', { name: 'Filters' })).toHaveFocus();
	await user.tab();
	expect(screen.getByRole('link', { name: 'Open Data' })).toHaveFocus();
	await user.tab();
	expect(copy).toHaveFocus();
	await user.keyboard('{Enter}');
	expect(screen.getByRole('dialog')).toBeVisible();
});

it('shows the vendor mark when registered and a storage icon for an unbranded provider', async () => {
	setup({ pages: [[local, { ...local, id: 'archive', name: 'archive', kind: 's3' }]] });
	const logo = await screen.findByText('ClickHouse');
	expect(logo.querySelector('svg path')).toHaveAttribute('d', siClickhouse.path);
	expect(
		screen.getByText('S3 object storage').querySelector('svg.lucide-hard-drive'),
	).toBeInTheDocument();
});

it('matches both sides of an override but only opens the active local connection', async () => {
	const { select } = setup({ pages: [[org, local]], managers: ['a', 'b'] });
	await screen.findByRole('table');
	await select('All statuses Status', 'Project override');
	const [, inherited, active] = screen.getAllByRole('row');
	expect(inherited).toHaveTextContent('Overridden');
	expect(within(inherited).queryByRole('link')).toBeNull();
	expect(within(inherited).queryByRole('button')).toBeNull();
	expect(active).toHaveTextContent('Project override');
	expect(within(active).getByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/a/data/local',
	);
	expect(within(active).getByRole('button', { name: 'Copy' })).toBeVisible();
});

it('keeps a removed project filter explicit after refetch until cleared', async () => {
	const rows = [local];
	const { client, select, user } = setup({ pages: [rows] });
	await screen.findByRole('table');
	await select('All projects Project', 'Research');
	rows[0] = { ...local, projects: [project('b')] };
	await act(() => client.invalidateQueries({ queryKey: inventoryKey }));
	await screen.findByText('No connections match these filters.');
	expect(screen.getByRole('button', { name: 'Unavailable project Project' })).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Clear filters' }));
	expect(screen.getByText('warehouse')).toBeVisible();
});

it('keeps verified editor links and retries failed management permissions without rescanning', async () => {
	let failed = true;
	const { user, requests } = setup({
		editors: ['a'],
		managers: ['a', 'b'],
		managedResponse: () => (failed ? jsonError('FORBIDDEN', 'unavailable', 403) : undefined),
	});
	const retry = await screen.findByRole('button', { name: 'Retry permissions' });
	expect(await screen.findByRole('link', { name: 'Open Data' })).toBeVisible();
	expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
	failed = false;
	await user.click(retry);
	expect(await screen.findByRole('button', { name: 'Copy' })).toBeVisible();
	expect(requests.filter((url) => url.includes('/inventory'))).toHaveLength(1);
});

it('keeps the scoped project label when a roster refresh fails', async () => {
	let failed = false;
	const finance = { ...project('b'), project_name: 'Finance' };
	const { client, select } = setup({
		partial: true,
		pages: [[]],
		scopedRows: [{ ...local, projects: [finance] }],
		editors: ['b'],
		rosterResponse: () =>
			failed
				? jsonError('INTERNAL_ERROR', 'unavailable')
				: jsonOk({ items: [{ id: 'b', name: 'Finance' }], next_cursor: null }),
	});
	await screen.findByText(/Some connections could not be listed/);
	await select('All projects Project', 'Finance');
	await screen.findByRole('link', { name: 'Open Data' });
	failed = true;
	await act(() => client.invalidateQueries({ queryKey: projectKeys.list() }));
	await screen.findByRole('button', { name: 'Retry project list' });
	expect(screen.getByRole('button', { name: 'Finance Project' })).toBeVisible();
	expect(screen.getByRole('link', { name: 'Open Data' })).toHaveAttribute(
		'href',
		'/projects/b/data/local',
	);
});
