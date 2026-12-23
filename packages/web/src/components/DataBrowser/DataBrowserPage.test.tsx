import {
	createdNotebook,
	databricks,
	ordersUrl,
	notebookPost,
	lakeEntry,
	objectKind,
	IID,
	PID,
	pysparkKind,
	setup,
	sparkEntry,
	waitForSqlEditor,
} from './DataBrowserPage.testWorld';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { deferred } from '@/test/deferred';
import { projectKeys } from '@/api/queryKeys';
import { createTestQueryClient, installRangeClientRects, setupUser } from '@/test/render';

const sqlServerKind = {
	...pysparkKind,
	kind: 'sqlserver',
	title: 'Microsoft SQL Server',
	requirements: ['sqlalchemy>=2', 'pyodbc>=5.1', 'pymssql>=2.3'],
};
const sqlServerEntry = { ...lakeEntry, kind: sqlServerKind.kind };

function setupSqlServer(options: Parameters<typeof setup>[1]) {
	return setup(`/projects/${PID}/data/${IID}`, {
		kind: sqlServerKind,
		entry: sqlServerEntry,
		...options,
	});
}

describe('DataBrowserPage catalog', () => {
	beforeAll(installRangeClientRects);

	it.each([
		['pyodbc>=5.1', 'pymssql>=2.3'],
		['pymssql>=2.3', 'pyodbc>=5.1'],
	])('copies the SQL Server recipe and seeds only %s', async (selected, other) => {
		const user = setupUser();
		const requirements = ['sqlalchemy>=2', selected];
		const fetchImpl = setupSqlServer({
			notebookRequirements: () => requirements,
		});
		expect(await screen.findByText(selected)).toBeInTheDocument();
		expect(screen.queryByText(other)).toBeNull();
		expect(Boolean(screen.queryByText(/unixODBC/))).toBe(selected.startsWith('pyodbc'));
		expect(screen.getByText('pyproject.toml')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Copy Snippet' }));
		const snippet = await navigator.clipboard.readText();
		expect(snippet).toContain('def create_sqlserver_engine_lake():');
		expect(snippet).not.toContain('@app.cell');
		await user.click(screen.getByRole('button', { name: 'Open in Notebook' }));
		const body = await createdNotebook(fetchImpl);
		expect(body.code).toContain(`# dependencies = ${JSON.stringify(requirements)}`);
		expect(body.code).not.toContain(other);
		expect(body.code.replaceAll(/^ {4}/gm, '')).toContain(snippet);
	});

	it('keeps copying available but waits for SQL Server requirements before creating', async () => {
		const user = setupUser();
		const notebookRequirements = vi
			.fn()
			.mockReturnValueOnce(undefined)
			.mockReturnValue(['sqlalchemy>=2', 'pymssql>=2.3']);
		setupSqlServer({ notebookRequirements });
		expect(await screen.findByText(/Could not load SQL Server driver/)).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Copy Snippet' }));
		expect(await navigator.clipboard.readText()).toContain('def create_sqlserver_engine_lake():');
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText('pymssql>=2.3')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Open in Notebook' })).toBeEnabled();
	});

	it('uses the current SQL Server driver when the project list discovers a new revision', async () => {
		const user = setupUser();
		const client = createTestQueryClient();
		const entry = { ...sqlServerEntry };
		const fetch = setup(
			`/projects/${PID}/data/${IID}`,
			{
				kind: sqlServerKind,
				entry,
				notebookRequirements: () => [
					'sqlalchemy>=2',
					entry.current_version === 1 ? 'pyodbc>=5.1' : 'pymssql>=2.3',
				],
			},
			client,
		);
		await screen.findByText('pyodbc>=5.1');
		entry.current_version++;
		entry.updated_at = '2026-02-01T00:00:00Z';
		entry.name = 'revised';
		await act(async () => client.refetchQueries({ queryKey: projectKeys.integrations(PID) }));
		await screen.findByRole('button', { name: /revised/ });
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Open in Notebook' })).toBeEnabled(),
		);
		await user.click(screen.getByRole('button', { name: 'Open in Notebook' }));
		const { code } = await createdNotebook(fetch);
		expect(code).toContain('create_sqlserver_engine_revised');
		expect(code).toContain('pymssql>=2.3');
		expect(code).not.toContain('pyodbc');
	});

	it('blocks creation during a SQL Server refresh and seeds only the new driver', async () => {
		const user = setupUser();
		const refresh = deferred<string[]>();
		const notebookRequirements = vi
			.fn()
			.mockReturnValueOnce(['sqlalchemy>=2', 'pyodbc>=5.1'])
			.mockReturnValue(refresh.promise);
		const fetchImpl = setupSqlServer({ notebookRequirements });
		await screen.findByText('pyodbc>=5.1');
		const open = screen.getByRole('button', { name: 'Open in Notebook' });
		expect(open).toBeEnabled();
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await waitFor(() => expect(open).toBeDisabled());
		expect(screen.queryByText('pyodbc>=5.1')).toBeNull();
		expect(screen.getByText('Checking SQL Server driver…')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Copy Snippet' }));
		expect(await navigator.clipboard.readText()).toContain('def create_sqlserver_engine_lake():');
		open.click();
		expect(notebookPost(fetchImpl)).toBeUndefined();

		const updated = ['sqlalchemy>=2', 'pymssql>=2.3'];
		refresh.resolve(updated);
		await screen.findByText('pymssql>=2.3');
		expect(open).toBeEnabled();
		await user.click(open);
		const { code } = await createdNotebook(fetchImpl);
		expect(code).toContain(`# dependencies = ${JSON.stringify(updated)}`);
		expect(code).not.toContain('pyodbc');
	});

	it('cannot seed with a stale SQL Server driver after a failed refresh', async () => {
		const user = setupUser();
		const objectFailures: { capability?: string } = {};
		setupSqlServer({
			objectFailures,
			notebookRequirements: () => ['sqlalchemy>=2', 'pymssql>=2.3'],
		});
		await screen.findByText('pymssql>=2.3');
		objectFailures.capability = 'Temporarily unavailable';
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		expect(await screen.findByText(/Could not load SQL Server driver/)).toBeInTheDocument();
		expect(screen.queryByText('pymssql>=2.3')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open in Notebook' })).toBeNull();
	});

	it('resets copy feedback and exports distinct functions when switching SQL Server instances', async () => {
		const user = setupUser();
		setupSqlServer({
			entries: [sqlServerEntry, { ...sqlServerEntry, id: 'intg_east', name: 'east-coast' }],
			notebookRequirements: (url) => [
				'sqlalchemy>=2',
				url.pathname.includes(IID) ? 'pyodbc>=5.1' : 'pymssql>=2.3',
			],
		});
		await screen.findByText('pyodbc>=5.1');
		await user.click(screen.getByRole('button', { name: 'Copy Snippet' }));
		expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: /east-coast/ }));
		await screen.findByText('pymssql>=2.3');
		expect(screen.queryByText('pyodbc>=5.1')).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Copy Snippet' }));
		expect(await navigator.clipboard.readText()).toContain(
			'def create_sqlserver_engine_east_coast():',
		);
	});

	it('keeps the recipe available after clipboard denial and notebook creation failure', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}`, {
			kind: { ...pysparkKind, kind: 'snowflake', title: 'Snowflake' },
			entry: { ...lakeEntry, kind: 'snowflake' },
			notebookFailure: 'Creation unavailable',
		});
		const copy = await screen.findByRole('button', { name: 'Copy Snippet' });
		const write = vi
			.spyOn(navigator.clipboard, 'writeText')
			.mockRejectedValueOnce(new DOMException('Denied'));
		await user.click(copy);
		expect(write).toHaveBeenCalledOnce();
		expect(copy).toHaveTextContent('Copy Snippet');
		write.mockRestore();
		await user.click(screen.getByRole('button', { name: 'Open in Notebook' }));
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Open in Notebook' })).toBeEnabled(),
		);
		expect(screen.getByTestId('location')).toHaveTextContent(`/projects/${PID}/data/${IID}`);
		await user.click(copy);
		expect(await navigator.clipboard.readText()).toContain('def connect_snowflake_lake():');
	});

	it('shows PySpark connection info and opens its session snippet in a notebook', async () => {
		const user = setupUser();
		const fetchImpl = setup(`/projects/${PID}/data/${sparkEntry.id}`, {
			kind: pysparkKind,
			entry: sparkEntry,
		});

		expect(await screen.findByTestId('browse-integration')).toHaveTextContent('analytics-prod');
		expect(
			await screen.findByText(/cannot inspect its catalogs without opening a Spark session/),
		).toBeInTheDocument();
		expect(screen.getByText('pyspark[connect]>=4.2')).toBeInTheDocument();
		expect(screen.getByText(/SparkSession\.builder\.remote/)).toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Create PySpark Notebook' }));

		const body = await createdNotebook(fetchImpl);
		expect(body.title).toBe('connect_analytics_prod');
		expect(body.code).toContain('.joinpath("pyspark", "analytics-prod.json")');
		expect(body.code).toContain('builder.getOrCreate()');
	});

	it('offers the personal connection snippet for a notebook-only catalog', async () => {
		setup(`/projects/${PID}/data/${IID}`, {
			capability: { metadata: false, preview: false, personalSignIn: true },
		});
		expect(
			await screen.findByText(/from marimohub.personal_oauth import connect/),
		).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Create Iceberg Notebook' })).toBeEnabled();
	});
	it('shows a disabled Query control with the server blocker reason', async () => {
		setup(`/projects/${PID}/data/${IID}`, {
			role: 'manager',
			querySurface: { available: false, reason: 'Broker unavailable.' },
		});

		await screen.findByTestId('browse-namespace', undefined, { timeout: 5000 });
		expect(screen.getByRole('button', { name: 'Tables' })).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled();
		expect(screen.queryByRole('button', { name: 'Objects' })).not.toBeInTheDocument();
		expect(screen.getByText('Run SQL unavailable.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Query' })).toHaveAccessibleDescription(
			/Broker unavailable/,
		);
		expect(screen.getByText('Broker unavailable.')).toBeVisible();
		expect(screen.getByRole('link', { name: 'Open integration settings' })).toHaveAttribute(
			'href',
			`/projects/${PID}/integrations?iid=${IID}`,
		);
	});

	it('directs shared integration fixes to an organization administrator', async () => {
		setup(`/projects/${PID}/data/${IID}`, {
			role: 'manager',
			entry: { ...lakeEntry, scope: 'org' },
			querySurface: { available: false, reason: 'S3 endpoint missing.' },
		});
		await screen.findByText('Run SQL unavailable.');
		expect(
			screen.getByText(/Ask an organization administrator to edit this shared integration/),
		).toBeInTheDocument();
		expect(
			screen.queryByRole('link', { name: 'Open integration settings' }),
		).not.toBeInTheDocument();
	});

	it('shows the deployment blocker when the global Run SQL capability is off', async () => {
		setup(`/projects/${PID}/data/${IID}`, {
			role: 'manager',
			queryEnabled: false,
			querySurface: {
				available: false,
				reason: 'Run SQL is not enabled on this deployment.',
			},
		});

		await screen.findByTestId('browse-namespace', undefined, { timeout: 5000 });
		expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled();
		expect(screen.getByText('Run SQL is not enabled on this deployment.')).toBeInTheDocument();
	});

	it('restores a deep link: tree expanded to the namespace, table selected, schema shown', async () => {
		setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`);

		const namespace = await screen.findByTestId('browse-namespace', undefined, { timeout: 5000 });
		expect(namespace).toHaveAttribute('aria-expanded', 'true');
		const table = await screen.findByTestId('browse-table');
		expect(table).toHaveAttribute('aria-current', 'true');

		expect(await screen.findByText(/123[,.\s]456 rows/)).toBeInTheDocument();
		expect(screen.getByText('771 KiB')).toBeInTheDocument();
		expect(screen.getByText('format v2')).toBeInTheDocument();
		expect(screen.getByText('s3://warehouse/sales/orders')).toBeInTheDocument();
		expect(screen.getByText('day(ts)')).toBeInTheDocument();
		expect(screen.getByText(/load_catalog/)).toBeInTheDocument();
	});

	it('expands the ancestry when a deep link arrives while already mounted', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}`);

		const namespace = await screen.findByTestId('browse-namespace');
		expect(namespace).toHaveAttribute('aria-expanded', 'false');

		await user.click(screen.getByTestId('deeplink'));

		await waitFor(() => {
			expect(screen.getByTestId('browse-namespace')).toHaveAttribute('aria-expanded', 'true');
		});
		expect(await screen.findByTestId('browse-table')).toHaveAttribute('aria-current', 'true');
	});

	it('writes the selection into the URL when a table is clicked', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}`);

		await user.click(await screen.findByTestId('browse-namespace'));
		await user.click(await screen.findByTestId('browse-table'));

		await waitFor(() => {
			const location = screen.getByTestId('location').textContent ?? '';
			expect(location).toContain(`/projects/${PID}/data/${IID}`);
			expect(decodeURIComponent(location)).toContain(`ns=sales`);
			expect(location).toContain('table=orders');
		});
	});

	it('pages tables with Load more', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}`, { pagedTables: true });

		await user.click(await screen.findByTestId('browse-namespace'));
		expect(await screen.findByText('orders')).toBeInTheDocument();
		expect(screen.queryByText('refunds')).not.toBeInTheDocument();

		await user.click(screen.getByRole('button', { name: 'Load more' }));
		expect(await screen.findByText('refunds')).toBeInTheDocument();
	});

	it('finds a table under a collapsed namespace while a filter is active', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?q=orders`);

		// The namespace stays visible (its tables are not loaded yet), so the
		// filtered table remains reachable by expanding it.
		const namespace = await screen.findByTestId('browse-namespace');
		expect(screen.getByLabelText('Filter loaded tables')).toHaveValue('orders');
		await user.click(namespace);
		expect(await screen.findByTestId('browse-table')).toHaveTextContent('orders');
	});

	it('highlights the matched part of a filtered table name', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?q=ord`);

		await user.click(await screen.findByTestId('browse-namespace'));
		const table = await screen.findByTestId('browse-table');
		expect(table).toHaveTextContent('orders');
		expect(table.querySelector('mark')).toHaveTextContent('ord');
	});

	it('skips highlighting when case folding shifts offsets, instead of marking wrong characters', async () => {
		const user = setupUser();
		// 'İSTANBUL'.toLowerCase() is 'i̇stanbul' (one char longer), so lowered
		// offsets do not map back to the original name.
		setup(`/projects/${PID}/data/${IID}?q=stanbul`, { tables: ['İSTANBUL'] });

		await user.click(await screen.findByTestId('browse-namespace'));
		const table = await screen.findByTestId('browse-table');
		expect(table).toHaveTextContent('İSTANBUL');
		expect(table.querySelector('mark')).toBeNull();
	});

	const queryableS3 = {
		kind: objectKind,
		entry: { ...lakeEntry, kind: 's3' },
		querySurface: { available: true },
		aiQueryEnabled: true,
	};

	it('keeps editors on S3 objects when a deep link requests manager-only SQL', async () => {
		const fetchImpl = setup(`/projects/${PID}/data/${IID}?surface=query`, {
			...queryableS3,
			role: 'editor',
		});
		expect(await screen.findByText('events.jsonl')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Query' })).not.toBeInTheDocument();
		expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/browse/query'))).toBe(false);
	});

	it('opens the S3 SQL editor without table or AI controls', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}`, {
			...queryableS3,
			role: 'manager',
		});
		await user.click(await screen.findByRole('button', { name: 'Query' }));

		await waitForSqlEditor();
		expect(screen.queryByLabelText('AI SQL instruction')).not.toBeInTheDocument();
		expect(screen.queryByLabelText('Filter loaded tables')).not.toBeInTheDocument();
		expect(screen.queryByText(/cannot be browsed as a table catalog/)).not.toBeInTheDocument();
	});

	it('keeps the tree filter and AI controls available for SQL with a catalog', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?q=ord`, {
			role: 'manager',
			querySurface: { available: true },
			aiQueryEnabled: true,
		});

		await screen.findByTestId('browse-namespace', undefined, { timeout: 5000 });
		await user.click(screen.getByRole('button', { name: 'Query' }));

		expect(await screen.findByLabelText('Filter loaded tables')).toHaveValue('ord');
		expect(await screen.findByLabelText('AI SQL instruction')).toBeInTheDocument();
	});

	it('filters loaded tables and says so when nothing matches', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?q=zzz`);

		await user.click(await screen.findByTestId('browse-namespace'));
		expect(await screen.findByText('No loaded tables here match "zzz".')).toBeInTheDocument();
		expect(screen.queryByTestId('browse-table')).not.toBeInTheDocument();
	});

	it('resets the column filter when another table is selected', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			tables: ['orders', 'refunds'],
		});

		const filter = await screen.findByPlaceholderText('Filter columns...');
		await user.type(filter, 'zzz');
		expect(await screen.findByText('No columns match "zzz".')).toBeInTheDocument();

		await user.click(await screen.findByText('refunds'));

		expect(await screen.findByPlaceholderText('Filter columns...')).toHaveValue('');
		expect(screen.queryByText('No columns match "zzz".')).not.toBeInTheDocument();
	});

	it('creates a notebook seeded with the load snippet and navigates to it', async () => {
		const user = setupUser();
		const fetchImpl = setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`);

		await user.click(await screen.findByRole('button', { name: /Open in Notebook/ }));

		const body = await createdNotebook(fetchImpl);
		expect(body.title).toBe('explore_orders');
		expect(body.code).toContain('# sales.orders');
		expect(body.code).toContain('    catalog = load_catalog("lake")');
	});

	function previewPosts(fetchImpl: ReturnType<typeof setup>) {
		return fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/browse/preview'));
	}

	async function openWarehousePreview() {
		const user = setupUser();
		const client = createTestQueryClient();
		const route = [`/projects/${PID}/data`, ordersUrl];
		const fetchImpl = setup(route, databricks, client);
		await user.click(await screen.findByRole('tab', { name: 'Preview' }));
		const button = screen.getByRole('button', { name: 'Accept costs and load preview' });
		return { user, client, fetchImpl, button };
	}

	it('shows the notebook fallback without offering a chargeable preview for a view', async () => {
		const user = setupUser();
		const fetchImpl = setup(ordersUrl, {
			...databricks,
			notebookRequirements: async () => ['databricks-sql-connector>=3.4'],
			catalogResponse: (url) =>
				url.pathname.endsWith('/schema')
					? Response.json({
							success: true,
							data: {
								columns: [{ name: 'id', type: 'BIGINT', nullable: false }],
								snippet: 'def load_rows():\n    from databricks import sql',
								preview_unavailable_reason: 'Open this view in a notebook.',
							},
						})
					: undefined,
		});
		expect(await screen.findByText('Open this view in a notebook.')).toBeInTheDocument();
		expect(screen.queryByRole('tab', { name: 'Preview' })).not.toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: /Open in Notebook/ }));
		const { code } = await createdNotebook(fetchImpl);
		expect(code).toContain('databricks-sql-connector>=3.4');
		expect(code).toContain('def load_rows():');
		expect(previewPosts(fetchImpl)).toHaveLength(0);
	});

	it('never resumes a billable offline preview after leaving the table', async () => {
		const { user, client, fetchImpl, button } = await openWarehousePreview();
		try {
			act(() => onlineManager.setOnline(false));
			await user.click(button);
			expect(await screen.findByText(/offline.*Reconnect/)).toBeInTheDocument();
			expect(client.isMutating()).toBe(0);
			await user.click(screen.getByTestId('history-back'));
			expect(screen.queryByRole('tab', { name: 'Preview' })).not.toBeInTheDocument();
		} finally {
			await act(async () => {
				onlineManager.setOnline(true);
				await client.resumePausedMutations();
			});
		}
		expect(previewPosts(fetchImpl)).toHaveLength(0);
	});

	it('requires a fresh click after reconnecting on the same Databricks table', async () => {
		const { user, fetchImpl, button } = await openWarehousePreview();
		const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
		try {
			await user.click(button);
			expect(await screen.findByText(/offline.*Reconnect/)).toBeInTheDocument();
		} finally {
			online.mockRestore();
		}
		expect(previewPosts(fetchImpl)).toHaveLength(0);
		await user.click(button);
		expect(await screen.findByText('paid')).toBeInTheDocument();
		expect(previewPosts(fetchImpl)).toHaveLength(1);
	});

	it('warns about warehouse startup and cost before each Databricks preview', async () => {
		const { user, fetchImpl, button } = await openWarehousePreview();
		expect(screen.getByText(/start a stopped Databricks warehouse/)).toHaveTextContent(
			/incur charges/,
		);
		expect(previewPosts(fetchImpl)).toHaveLength(0);
		for (const count of [1, 2]) {
			await user.click(button);
			expect(await screen.findByText('paid')).toBeInTheDocument();
			expect(previewPosts(fetchImpl)).toHaveLength(count);
			expect(JSON.parse(String(previewPosts(fetchImpl)[count - 1][1]?.body))).toMatchObject({
				namespace: ['main', 'sales'],
				table: 'orders',
				allow_warehouse_cost: true,
				limit: 20,
			});
		}
	});

	it('loads a row preview only after the explicit button is pressed', async () => {
		const user = setupUser();
		const fetchImpl = setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			capability: { metadata: true, preview: true },
		});

		await user.click(await screen.findByRole('tab', { name: 'Preview' }));
		expect(screen.getByRole('button', { name: 'Load preview' })).toBeInTheDocument();
		expect(previewPosts(fetchImpl)).toHaveLength(0);

		await user.click(screen.getByRole('button', { name: 'Load preview' }));
		expect(await screen.findByText('paid')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Reload preview' })).toBeInTheDocument();
	});

	it('supports keyboard navigation and associates tabs with their panels', async () => {
		const user = setupUser();
		setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			capability: { metadata: true, preview: true },
		});

		const schemaTab = await screen.findByRole('tab', { name: 'Schema' });
		const previewTab = screen.getByRole('tab', { name: 'Preview' });
		schemaTab.focus();
		await user.keyboard('{ArrowRight}');

		expect(previewTab).toHaveFocus();
		expect(previewTab).toHaveAttribute('aria-selected', 'true');
		const previewPanel = screen.getByRole('tabpanel');
		expect(previewTab).toHaveAttribute('aria-controls', previewPanel.id);
		expect(previewPanel).toHaveAttribute('aria-labelledby', previewTab.id);

		await user.keyboard('{ArrowLeft}');
		expect(schemaTab).toHaveFocus();
		expect(schemaTab).toHaveAttribute('aria-selected', 'true');
	});

	it('returns to schema when refreshed capabilities disable previews', async () => {
		const user = setupUser();
		const capability = { metadata: true, preview: true };
		const fetchImpl = setup(`/projects/${PID}/data/${IID}?ns=sales&table=orders`, {
			capability,
		});
		await user.click(await screen.findByRole('tab', { name: 'Preview' }));
		expect(screen.getByRole('button', { name: 'Load preview' })).toBeInTheDocument();

		capability.preview = false;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));

		await waitFor(() =>
			expect(screen.queryByRole('tab', { name: 'Preview' })).not.toBeInTheDocument(),
		);
		expect(screen.getByPlaceholderText('Filter columns...')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Load preview' })).not.toBeInTheDocument();

		capability.preview = true;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await waitFor(() =>
			expect(screen.getByRole('tab', { name: 'Schema' })).toHaveAttribute('aria-selected', 'true'),
		);
		expect(screen.queryByRole('button', { name: 'Load preview' })).not.toBeInTheDocument();
		expect(previewPosts(fetchImpl)).toHaveLength(0);
	});
});

describe('object browser byte formatting', () => {
	it('rolls a value that rounds to 1024 of a unit over to the next unit', async () => {
		setup(`/projects/${PID}/data/${IID}?surface=objects&bucket=lake`, {
			kind: objectKind,
			entry: { ...lakeEntry, kind: 's3' },
			objectEntries: [
				{
					kind: 'object',
					name: 'almost-a-mebibyte.bin',
					key: 'almost-a-mebibyte.bin',
					size: 1_048_570,
				},
			],
		});

		await screen.findByText('almost-a-mebibyte.bin');
		expect(screen.queryByText('1024 KiB')).not.toBeInTheDocument();
		expect(screen.getByText('1.0 MiB')).toBeInTheDocument();
	});
});
