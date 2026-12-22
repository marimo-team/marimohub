import { beforeAll, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { installRangeClientRects, jsonError, jsonOk, setupUser } from '@/test/render';
import type { IntegrationCapabilities, IntegrationKind } from '@/types';
import {
	createdNotebook,
	IID,
	PID,
	lakeEntry,
	pysparkKind,
	setup,
	waitForSqlEditor,
} from './DataBrowserPage.testWorld';

const route = `/projects/${PID}/data/${IID}`;
const settings = `/projects/${PID}/integrations?iid=${IID}`;
const unsupported = {
	status: 'unavailable',
	reason: 'unsupported',
	next_action: 'choose_another_connection',
} as const;
const check = { status: 'check_required', next_action: 'check_connection' } as const;
const available = { status: 'available' } as const;
const denied = {
	status: 'unavailable',
	reason: 'permission_denied',
	next_action: 'request_access',
} as const;
const none: IntegrationCapabilities = {
	notebook: unsupported,
	tables: unsupported,
	table_preview: unsupported,
	objects: unsupported,
	object_preview: unsupported,
	object_download: unsupported,
	object_write: unsupported,
	sql: unsupported,
};

function database(kind: string, sql: boolean): IntegrationKind {
	return {
		...pysparkKind,
		kind,
		title: kind,
		category: 'database',
		requirements: sql ? [] : ['snowflake-connector-python'],
		data_support: {
			notebook: !sql,
			personal_sign_in: false,
			tables: false,
			table_preview: false,
			objects: false,
			sql,
		},
	};
}

function expectNoBrowse(fetch: ReturnType<typeof setup>) {
	expect(fetch.mock.calls.some(([url]) => String(url).includes('/browse'))).toBe(false);
}

describe('data connection landing pages', () => {
	beforeAll(installRangeClientRects);

	it('ignores a Custom CSS deep link and lists only data-capable connections', async () => {
		const css = { ...pysparkKind, kind: 'custom_css', title: 'Custom CSS', category: 'other' };
		const fetch = setup(route, {
			kindsResponse: () => jsonOk([css, database('snowflake', false)]),
			entries: [
				{ ...lakeEntry, kind: css.kind, name: 'site-theme' },
				{ ...lakeEntry, id: 'intg_db', kind: 'snowflake', name: 'warehouse' },
			],
		});
		await screen.findByText(/connection is missing/);
		expect(screen.getByTestId('browse-integration')).toHaveTextContent('warehouse');
		expect(screen.queryByText('site-theme')).toBeNull();
		expectNoBrowse(fetch);
	});

	it('opens a Snowflake notebook from the list without probing the provider', async () => {
		const user = setupUser();
		const fetch = setup(`/projects/${PID}/data`, {
			kind: database('snowflake', false),
			entry: { ...lakeEntry, kind: 'snowflake', capabilities: { ...none, notebook: available } },
		});
		await user.click(await screen.findByTestId('browse-integration'));
		expect(screen.getByTestId('location')).toHaveTextContent(route);
		expect(screen.getByRole('link', { name: 'Integration settings' })).toHaveAttribute(
			'href',
			settings,
		);
		await user.click(await screen.findByRole('button', { name: 'Open in Notebook' }));
		const { code } = await createdNotebook(fetch);
		expect(code).toContain('connect_snowflake_lake');
		expect(code).toContain('snowflake-connector-python');
		expectNoBrowse(fetch);
	});

	it.each(['duckdb_http', 'ducklake'])(
		'opens %s SQL without a table tree or an automatic run',
		async (kind) => {
			const user = setupUser();
			const fetch = setup(
				kind === 'ducklake' ? `${route}?surface=query&ns=sales&table=orders` : route,
				{
					kind: database(kind, true),
					role: 'manager',
					entry: { ...lakeEntry, kind, capabilities: { ...none, sql: check } },
					queryEnabled: true,
					connectionResponse: () =>
						jsonOk({
							capabilities: { ...none, sql: available },
							surfaces: { query: { available: true } },
						}),
				},
			);
			if (kind === 'duckdb_http')
				await user.click(await screen.findByRole('button', { name: 'Open SQL editor' }));
			await waitForSqlEditor();
			expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
			expect(screen.queryByText('Connect')).toBeNull();
			expect(
				fetch.mock.calls.some(
					([url, init]) =>
						/browse\/(namespaces|tables)/.test(String(url)) || init?.method === 'POST',
				),
			).toBe(false);
		},
	);

	it.each([
		[{ enabled: false }, 'Disabled'],
		[{ shadowed: true, scope: 'org' }, 'Shadowed'],
	] as const)('keeps %s summary-only on a deep link', async (override, label) => {
		const fetch = setup(`${route}?surface=query&ns=sales&table=orders`, {
			entry: { ...lakeEntry, ...override },
			role: 'manager',
			querySurface: { available: true },
		});
		await screen.findByText(label);
		expect(screen.getByRole('link', { name: 'Integration settings' })).toHaveAttribute(
			'href',
			settings,
		);
		expect(screen.queryByRole('button', { name: 'Query' })).toBeNull();
		expectNoBrowse(fetch);
	});

	it('leaves SQL for a disabled connection and restores the original selection on Back', async () => {
		const user = setupUser();
		const query = `${route}?surface=query&ns=sales&table=orders`;
		const fetch = setup(query, {
			role: 'manager',
			querySurface: { available: true },
			entries: [lakeEntry, { ...lakeEntry, id: 'intg_archive', name: 'archive', enabled: false }],
		});
		await waitForSqlEditor();
		fetch.mockClear();
		await user.click(screen.getByRole('button', { name: /archive/ }));
		await screen.findByText('This connection is disabled.');
		expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
		expect(screen.queryByLabelText('Filter loaded tables')).toBeNull();
		expectNoBrowse(fetch);

		await user.click(screen.getByTestId('history-back'));
		await waitForSqlEditor();
		expect(screen.getByTestId('location')).toHaveTextContent(query);
		expect(await screen.findByTestId('browse-table')).toHaveAttribute('aria-current', 'true');
		expect(fetch.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
	});

	it('shows only the permitted summary to viewers even for a notebook deep link', async () => {
		const fetch = setup(`${route}?surface=query`, {
			role: 'viewer',
			kind: database('snowflake', false),
			entry: { ...lakeEntry, kind: 'snowflake', capabilities: { ...none, notebook: denied } },
		});
		await screen.findByText(/read-only access/);
		expect(screen.getByRole('heading', { name: lakeEntry.name })).toBeInTheDocument();
		expect(screen.queryByText(/connect_snowflake/)).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
		expectNoBrowse(fetch);
	});

	it('retries failed integration kinds on Refresh before checking the connection', async () => {
		const user = setupUser();
		let down = true;
		const fetch = setup(route, {
			kindsResponse: () => (down ? jsonError('UNAVAILABLE', 'Kinds unavailable', 503) : undefined),
		});
		await screen.findByText('Kinds unavailable');
		expectNoBrowse(fetch);
		down = false;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByTestId('browse-namespace');
	});

	it.each(['tables', 'query'])(
		'keeps cached %s access revoked across a failed retry',
		async (surface) => {
			const user = setupUser();
			let failure: Response | undefined;
			setup(`${route}?surface=${surface}&ns=sales&table=orders`, {
				role: 'manager',
				querySurface: { available: true },
				capability: { metadata: true, preview: true },
				connectionResponse: () => failure?.clone(),
			});
			const expectAccess = async () => {
				if (surface === 'query') await waitForSqlEditor();
				else {
					await screen.findByRole('tab', { name: 'Preview' });
					await screen.findByText('s3://warehouse/sales/orders');
				}
				expect(screen.getByRole('button', { name: 'Query' })).toBeVisible();
			};
			const expectDenied = async (message: string) => {
				await screen.findByText(message);
				expect(screen.queryByText('s3://warehouse/sales/orders')).toBeNull();
				expect(screen.queryByText(/load_catalog/)).toBeNull();
				expect(screen.queryByTestId('browse-namespace')).toBeNull();
				expect(screen.queryByRole('tab', { name: 'Preview' })).toBeNull();
				expect(screen.queryByRole('button', { name: 'Query' })).toBeNull();
				expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
			};
			await expectAccess();
			failure = jsonError('FORBIDDEN', 'Access expired', 403);
			await user.click(screen.getByRole('button', { name: 'Refresh' }));
			await expectDenied('Access expired');
			failure = jsonError('UNAVAILABLE', 'Check unavailable', 503);
			await user.click(screen.getByRole('button', { name: 'Retry' }));
			await expectDenied('Check unavailable');
			failure = undefined;
			await user.click(screen.getByRole('button', { name: 'Retry' }));
			await expectAccess();
		},
	);

	it('honors a live denial even if the surfaces still advertise access', async () => {
		const fetch = setup(`${route}?surface=query&ns=sales&table=orders`, {
			role: 'manager',
			queryEnabled: true,
			entry: { ...lakeEntry, capabilities: { ...none, tables: check, sql: check } },
			connectionResponse: () =>
				jsonOk({
					capabilities: { ...none, tables: denied, sql: denied },
					surfaces: { tables: { available: true, preview: true }, query: { available: true } },
				}),
		});
		await screen.findByText('Run SQL unavailable.');
		expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled();
		expect(fetch.mock.calls.some(([url]) => String(url).includes('/browse/'))).toBe(false);
	});

	it('keeps a notebook-only connection discoverable without a built-in recipe', async () => {
		const fetch = setup(route, {
			kind: { ...database('motherduck', false), requirements: ['duckdb'] },
			entry: { ...lakeEntry, kind: 'motherduck', capabilities: { ...none, notebook: available } },
		});
		await screen.findByRole('heading', { name: 'Connect' });
		expect(screen.getByText('duckdb')).toBeInTheDocument();
		expectNoBrowse(fetch);
	});

	it('keeps table browsing when preview and notebook access are denied', async () => {
		setup(`${route}?ns=sales&table=orders`, {
			entry: {
				...lakeEntry,
				capabilities: { ...none, tables: check, table_preview: denied, notebook: denied },
			},
			connectionResponse: () =>
				jsonOk({
					capabilities: {
						...none,
						tables: available,
						table_preview: available,
						notebook: available,
					},
					surfaces: { tables: { available: true, preview: true } },
				}),
		});
		await screen.findByText('format v2');
		expect(screen.queryByRole('tab', { name: 'Preview' })).toBeNull();
		expect(screen.queryByText(/load_catalog/)).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	});

	it('directs editor-only checks to a notebook without a probe or snippet', async () => {
		const fetch = setup(route, {
			kind: pysparkKind,
			entry: {
				...lakeEntry,
				kind: 'pyspark',
				capabilities: {
					...none,
					notebook: { status: 'check_required', next_action: 'open_editor' },
				},
			},
		});
		await screen.findByText('Open a notebook editor to check this connection.');
		expect(screen.queryByText(/SparkSession/)).toBeNull();
		expectNoBrowse(fetch);
	});

	it('refreshes the project role before reusing SQL and restores access on promotion', async () => {
		const user = setupUser();
		let role: 'manager' | 'viewer' = 'manager';
		const fetch = setup(`${route}?surface=query`, {
			role: () => role,
			kind: database('ducklake', true),
			entry: { ...lakeEntry, kind: 'ducklake', capabilities: { ...none, sql: check } },
			querySurface: { available: true },
		});
		const editor = await waitForSqlEditor();
		expect(editor).not.toHaveTextContent('Select a table');
		role = 'viewer';
		fetch.mockClear();
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByText(/read-only access/);
		expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Query' })).toBeNull();
		expectNoBrowse(fetch);
		role = 'manager';
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await waitForSqlEditor();
	});

	it('retains notebook setup without calling an unavailable PostgreSQL adapter', async () => {
		const missing = {
			status: 'unavailable',
			reason: 'missing_adapter',
			next_action: 'install_adapter',
		} as const;
		const fetch = setup(`${route}?surface=query&ns=x&table=y`, {
			role: 'manager',
			kind: {
				...database('postgres', true),
				title: 'PostgreSQL',
				data_support: {
					notebook: true,
					tables: true,
					personal_sign_in: false,
					objects: false,
					table_preview: true,
					sql: true,
				},
			},
			entry: {
				...lakeEntry,
				kind: 'postgres',
				capabilities: { ...none, notebook: available, tables: missing, sql: missing },
			},
		});
		await screen.findByText('This deployment lacks the required adapter.');
		expect(screen.getByRole('heading', { name: 'Connect' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled();
		expectNoBrowse(fetch);
	});

	it.each([
		'ns=sales%1F%1Feu',
		'surface=objects&ns=sales',
		'surface=bad&ns=sales',
		`ns=${'bad%1F'.repeat(70)}sales`,
	])('ignores invalid table selections and still permits navigation (%#)', async (query) => {
		const user = setupUser();
		const fetch = setup(`${route}?${query}&table=orders`);
		const namespace = await screen.findByTestId('browse-namespace');
		expect(namespace).toHaveAttribute('aria-expanded', 'false');
		expect(fetch.mock.calls.some(([url]) => String(url).includes('/browse/schema'))).toBe(false);
		await user.click(namespace);
		await user.click(await screen.findByTestId('browse-table'));
		await screen.findByText('format v2');
	});

	it('does not use a crafted route as a connection id or settings target', async () => {
		const fetch = setup(
			`/projects/${PID}/data/%3Cscript%3E%26iid%3D${IID}?surface=query&ns=sales&table=orders`,
			{ role: 'manager', querySurface: { available: true } },
		);
		await screen.findByText(/connection is missing/);
		expect(screen.getByRole('link', { name: 'Integrations' })).toHaveAttribute(
			'href',
			`/projects/${PID}/integrations`,
		);
		expectNoBrowse(fetch);
	});

	it('links empty projects to Integrations', async () => {
		const fetch = setup(`/projects/${PID}/data`, { entries: [] });
		await screen.findByText('No data integrations');
		expect(screen.getByRole('link', { name: 'Request a connection' })).toHaveAttribute(
			'href',
			`/projects/${PID}/connection-setup`,
		);
		expect(screen.getByRole('link', { name: 'Integrations' })).toHaveAttribute(
			'href',
			`/projects/${PID}/integrations`,
		);
		expectNoBrowse(fetch);
	});

	it('links to the selected integration when browsing is off', async () => {
		const fetch = setup(route, { available: false });
		await screen.findByText('Data browsing is not available');
		expect(screen.getByRole('link', { name: 'Integrations' })).toHaveAttribute('href', settings);
		expectNoBrowse(fetch);
	});
});
