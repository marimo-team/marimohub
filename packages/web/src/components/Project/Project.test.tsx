import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { deferred } from '@/test/deferred';
import { replaceTagInput } from '@/test/tagInput';
import { makeCapabilities } from '@/test/apiStub';
import { installMatchMedia, jsonError, setupUser } from '@/test/render';
import {
	PID,
	chooseNotebookAction,
	makeFetch,
	notebook,
	renderProject,
	stoppableSession,
} from './Project.testWorld';

afterEach(() => localStorage.removeItem('notebook-view'));

it('shows the data link from capabilities without loading integrations', async () => {
	const calls = makeFetch({
		capabilities: makeCapabilities({ data_browser: { available: true } }),
	});
	await renderProject();
	expect(await screen.findByRole('link', { name: 'Browse data' })).toHaveAttribute(
		'href',
		`/projects/${PID}/data`,
	);
	expect(calls.some(({ url }) => url.includes('/integrations'))).toBe(false);
});

describe('notebook filters', () => {
	it.each(['draft', 'archived', 'deleted'] as const)(
		'keeps %s status and all tags available outside the notebook link',
		async (status) => {
			const user = setupUser();
			const title = 'Long notebook title for customer retention and regional growth';
			makeFetch({
				notebooks: [
					{
						...notebook(),
						title,
						status,
						tags: [status, 'customer-retention-analysis', 'regional-growth', 'finance'],
					},
				],
			});
			await renderProject(`/projects/${PID}?status=${status}`);
			const row = within(screen.getByTestId('notebook-row'));
			expect(row.getAllByText(status)).toHaveLength(1);
			expect(row.getByText('customer-retention-analysis')).toBeInTheDocument();
			const tagButton = row.getByRole('button', { name: `Show all 3 tags for ${title}` });
			expect(tagButton.closest('a')).toBeNull();
			if (status === 'deleted')
				expect(row.queryByRole('link', { name: title })).not.toBeInTheDocument();
			else expect(row.getByRole('link', { name: title })).toBeInTheDocument();
			await user.click(tagButton);
			expect(await screen.findByText('finance')).toBeVisible();
		},
	);

	it.each([false, true])(
		'keeps one accessible session control in compact=%s table layouts',
		async (compact) => {
			installMatchMedia(compact);
			makeFetch({ sessions: [stoppableSession()] });
			await renderProject();
			expect(await screen.findAllByRole('button', { name: /^Session .* — details$/ })).toHaveLength(
				1,
			);
			const sessionHeader = screen.queryByRole('columnheader', { name: 'Sessions' });
			if (compact) expect(sessionHeader).not.toBeInTheDocument();
			else expect(sessionHeader).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Shut down kernel' })).toBeInTheDocument();
		},
	);

	it('shows notebook metadata in a labeled table and preserves the gallery toggle', async () => {
		const user = setupUser();
		makeFetch({ notebooks: [{ ...notebook(), tags: ['finance'] }] });
		await renderProject();
		const table = within(screen.getByRole('table', { name: 'Notebooks' }));
		expect(table.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
			'Notebook',
			'Author',
			'Updated',
			'Actions',
		]);
		const row = within(table.getAllByRole('row')[1]);
		expect(row.getByRole('link', { name: 'Forecast' })).toHaveAttribute(
			'href',
			`/projects/${PID}/notebooks/nb-1`,
		);
		expect(row.getByText('finance')).toBeInTheDocument();
		expect(
			row.getByRole('button', { name: 'Notebook actions for Forecast' }).closest('a'),
		).toBeNull();
		await user.click(screen.getByRole('button', { name: 'Gallery' }));
		expect(screen.queryByRole('table', { name: 'Notebooks' })).not.toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Forecast' })).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'List' }));
		expect(screen.getByRole('table', { name: 'Notebooks' })).toBeInTheDocument();
	});

	it.each(['viewer', 'app-user', 'editor', 'manager'] as const)(
		'only advertises folder import to editors and managers: %s',
		async (role) => {
			makeFetch({ notebooks: [], role });
			await renderProject();
			await screen.findByText('No notebooks yet');
			if (role === 'editor' || role === 'manager') {
				expect(screen.getByText(/import a folder with supporting files/)).toBeInTheDocument();
			} else {
				expect(screen.queryByText(/import a folder with supporting files/)).not.toBeInTheDocument();
				expect(
					screen.getByText('No notebooks are available in this project yet.'),
				).toBeInTheDocument();
			}
		},
	);

	it('loads gallery metadata once per project and never in list mode', async () => {
		const user = setupUser();
		const calls = makeFetch({
			notebooks: [notebook(), { ...notebook(), id: 'nb-2', title: 'Second' }],
		});
		await renderProject();
		expect(calls.filter((call) => call.url.includes('/thumbnail'))).toHaveLength(0);
		await user.click(screen.getByRole('button', { name: 'Gallery' }));
		await waitFor(() =>
			expect(calls.filter((call) => call.url.endsWith(`/projects/${PID}/thumbnails`))).toHaveLength(
				1,
			),
		);
		expect(calls.filter((call) => call.url.includes('/thumbnail'))).toHaveLength(1);
	});
	it('provides labeled controls and announces the result count', async () => {
		const user = setupUser();
		makeFetch();
		await renderProject();

		const toggle = screen.getByRole('button', { name: 'Filters' });
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
		expect(screen.queryByRole('search', { name: 'Filter notebooks' })).not.toBeInTheDocument();

		await user.click(toggle);
		expect(screen.getByRole('search', { name: 'Filter notebooks' })).toBeInTheDocument();
		expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument();
		expect(screen.getByRole('textbox', { name: 'Exact tag' })).toBeInTheDocument();
		const status = screen.getByRole('combobox', { name: 'Status' });
		expect(status).toBeInTheDocument();
		expect(within(status).getByRole('option', { name: 'Draft' })).toHaveValue('draft');
		await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('1 notebook'));
	});

	it('ANDs text, exact-tag, and status filters through the API', async () => {
		const user = setupUser();
		const calls = makeFetch({
			notebooks: [
				{ ...notebook(), title: 'Current forecast', tags: ['finance'] },
				{
					...notebook(),
					id: 'nb-archived',
					title: 'Archived forecast',
					description: 'Annual planning',
					tags: ['finance'],
					status: 'archived',
				},
				{
					...notebook(),
					id: 'nb-marketing',
					title: 'Archived campaign',
					description: 'Annual planning',
					tags: ['marketing'],
					status: 'archived',
				},
			],
		});
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'Filters' }));
		await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'annual');
		await user.type(screen.getByRole('textbox', { name: 'Exact tag' }), 'finance');
		await user.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'archived');
		await user.click(screen.getByRole('button', { name: 'Apply' }));

		await waitFor(() => {
			expect(screen.getByText('Archived forecast')).toBeInTheDocument();
			expect(screen.queryByText('Current forecast')).not.toBeInTheDocument();
			expect(screen.queryByText('Archived campaign')).not.toBeInTheDocument();
		});
		const request = [...calls]
			.reverse()
			.find((call) => call.method === 'GET' && call.url.includes(`/projects/${PID}/notebooks?`));
		const params = new URL(request?.url ?? '', 'http://localhost').searchParams;
		expect(Object.fromEntries(params)).toEqual({
			q: 'annual',
			tag: 'finance',
			status: 'archived',
			limit: '100',
		});
	});

	it('loads draft notebooks through the status picker', async () => {
		const user = setupUser();
		const calls = makeFetch({
			notebooks: [
				notebook(),
				{
					...notebook(),
					id: 'nb-draft',
					title: 'Import retry',
					status: 'draft',
				},
			],
		});
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'Filters' }));
		await user.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'draft');
		await user.click(screen.getByRole('button', { name: 'Apply' }));

		await waitFor(() => {
			expect(screen.getByText('Import retry')).toBeInTheDocument();
			expect(screen.queryByText('Forecast')).not.toBeInTheDocument();
		});
		const request = [...calls]
			.reverse()
			.find((call) => call.method === 'GET' && call.url.includes(`/projects/${PID}/notebooks?`));
		expect(new URL(request?.url ?? '', 'http://localhost').searchParams.get('status')).toBe(
			'draft',
		);
	});

	it('offers a reset path when filters have no results', async () => {
		const user = setupUser();
		makeFetch();
		await renderProject(`/projects/${PID}?q=missing`);

		expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute(
			'aria-expanded',
			'true',
		);
		expect(await screen.findByText('No notebooks match these filters')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Reset filters' }));
		expect(await screen.findByText('Forecast')).toBeInTheDocument();
		expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('');
	});
});

describe('deleted notebook tombstones', () => {
	it.each(['list', 'gallery'])(
		'keeps full-width deleted rows and historical actions in %s mode',
		async (view) => {
			localStorage.setItem('notebook-view', view);
			const user = setupUser();
			makeFetch({
				notebooks: [
					{
						...notebook(),
						status: 'deleted',
						source_type: 'git',
					},
				],
				sessions: [stoppableSession()],
			});
			await renderProject(`/projects/${PID}?status=deleted`);

			const row = await screen.findByTestId('notebook-row');
			expect(within(row).getByText('Forecast')).toBeInTheDocument();
			if (view === 'gallery') {
				expect(row).toHaveClass('col-span-full');
				expect(row.parentElement).toHaveClass('grid');
				expect(within(row).getByText('by').parentElement).toContainElement(
					within(row).getByText('me'),
				);
			}
			expect(within(row).getByText('deleted')).toBeInTheDocument();
			expect(within(row).queryByRole('link', { name: 'Forecast' })).not.toBeInTheDocument();
			expect(
				within(row).queryByRole('button', { name: 'Shut down kernel' }),
			).not.toBeInTheDocument();

			await user.click(
				within(row).getByRole('button', { name: 'Historical actions for Forecast' }),
			);
			const menu = await screen.findByRole('menu');
			for (const label of [
				'View static outputs',
				'Version history',
				'Download notebook file',
				'Download outputs (HTML)',
				'Download workspace',
			]) {
				expect(within(menu).getByRole('menuitem', { name: label })).toBeInTheDocument();
			}
			for (const label of [
				'Jobs & schedules',
				'Rename',
				'Duplicate',
				'Run as app',
				'Sync settings',
				'Delete',
			]) {
				expect(within(menu).queryByRole('menuitem', { name: label })).not.toBeInTheDocument();
			}

			await user.click(within(menu).getByRole('menuitem', { name: 'View static outputs' }));
			expect(await screen.findByText('snapshot page')).toBeInTheDocument();
		},
	);
});

describe('Project — Delete Project (type-to-confirm)', () => {
	it('enables Delete only once the exact project name is typed, then DELETEs', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		expect(document.title).toBe('Sales · marimohub');
		await user.click(screen.getByRole('button', { name: 'Delete project' }));
		const dialog = screen.getByRole('dialog');
		const confirm = within(dialog).getByRole('button', { name: 'Delete' });
		expect(confirm).toBeDisabled();

		const field = within(dialog).getByLabelText(/Type "Sales" to confirm/);
		await user.type(field, 'Sale');
		expect(confirm).toBeDisabled();

		await user.type(field, 's');
		expect(confirm).toBeEnabled();

		await user.click(confirm);
		await waitFor(() =>
			expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith(`/projects/${PID}`))).toBe(
				true,
			),
		);
		await waitFor(() => expect(screen.getByText('home')).toBeInTheDocument());
	});
});

describe('Project — Edit notebook tags', () => {
	async function openTagEditor(initial: string[] = []) {
		const user = setupUser();
		const calls = makeFetch({ role: 'editor', notebooks: [{ ...notebook(), tags: initial }] });
		await renderProject();
		await chooseNotebookAction(user, 'Edit tags');
		const dialog = within(await screen.findByRole('dialog', { name: 'Edit notebook tags' }));
		const tags = dialog.getByRole('textbox', { name: 'Tags' });
		const save = dialog.getByRole('button', { name: 'Save' });
		const patch = () => calls.find((call) => call.method === 'PATCH');
		return { user, dialog, tags, save, patch };
	}

	it.each([
		{ initial: [], input: 'team/a, shared, team/a', expected: ['team/a', 'shared'] },
		{ initial: ['old'], input: 'new', expected: ['new'] },
		{ initial: ['old'], input: ' , ', expected: [] },
	])(
		'saves only notebook tags when changing $initial to $expected',
		async ({ initial, input, expected }) => {
			const { user, tags, save, patch } = await openTagEditor(initial);
			expect(tags).toHaveTextContent(initial.join(''));
			await user.click(tags);
			replaceTagInput(tags, input);
			await user.click(save);
			await waitFor(() => {
				expect(patch()?.url).toContain(`/projects/${PID}/notebooks/nb-1`);
				expect(patch()?.body).toEqual({ tags: expected });
			});
		},
	);

	it('keeps the draft on a server failure and allows retrying the same tags', async () => {
		const { user, dialog, tags, save, patch } = await openTagEditor(['ops']);
		expect(save).toBeDisabled();
		await user.click(tags);
		replaceTagInput(tags, 'team/a,Data Team');
		const response = deferred<Response>();
		vi.mocked(fetch).mockReturnValueOnce(response.promise);
		await user.click(save);
		expect(save).toBeDisabled();
		expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
		response.resolve(jsonError('INTERNAL_ERROR', 'Could not save notebook tags', 500));
		expect(await screen.findByText('Could not save notebook tags')).toBeVisible();
		expect(tags).toHaveTextContent('team/a');
		expect(tags).toHaveTextContent('Data Team');
		await user.click(save);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(patch()?.body).toEqual({
			tags: ['team/a', 'Data Team'],
		});
	});

	it('lets the editor correct an overlong tag after a validation error', async () => {
		const { user, tags, save, patch } = await openTagEditor();
		await user.click(tags);
		replaceTagInput(tags, 'a'.repeat(257));
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('VALIDATION_ERROR', 'Tag too long', 422));
		await user.click(save);
		expect(await screen.findByText('Tag too long')).toBeVisible();
		expect(tags).toHaveTextContent('a'.repeat(257));
		await user.click(tags);
		replaceTagInput(tags, 'a'.repeat(256));
		await user.click(save);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(patch()?.body).toEqual({
			tags: ['a'.repeat(256)],
		});
	});
});

describe('Project — Edit Project', () => {
	it('seeds the current values and PATCHes the edited name', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const dialog = screen.getByRole('dialog');
		expect(within(dialog).getByLabelText('Project Name')).toHaveValue('Sales');
		expect(within(dialog).getByLabelText('Description')).toHaveValue('revenue');

		const name = within(dialog).getByLabelText('Project Name');
		await user.clear(name);
		expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();

		await user.type(name, 'Sales EMEA');
		expect(within(dialog).getByRole('textbox', { name: 'Tags' })).toHaveTextContent('');
		const tags = within(dialog).getByRole('textbox', { name: 'Tags' });
		await user.click(tags);
		replaceTagInput(tags, ' research/vision, Team/Repo, ,shared ');
		expect(within(dialog).getByText(/won't be treated as a namespace/)).toBeInTheDocument();
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));

		await waitFor(() => {
			const patch = calls.find((c) => c.method === 'PATCH');
			expect(patch?.body).toMatchObject({
				name: 'Sales EMEA',
				description: 'revenue',
				tags: ['research/vision', 'Team/Repo', 'shared'],
			});
		});
	});

	it('preserves existing free-form tags when only the project name changes', async () => {
		const user = setupUser();
		const tags = ['Research, Inc.', 'Data Team', 'Team/Repo'];
		const calls = makeFetch({ project: { tags } });
		await renderProject();
		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const dialog = screen.getByRole('dialog');
		for (const tag of tags) expect(within(dialog).getByText(tag)).toBeInTheDocument();
		await user.type(within(dialog).getByLabelText('Project Name'), ' EMEA');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
				name: 'Sales EMEA',
				tags,
			}),
		);
	});

	it('sends an empty tag array when all tags are removed', async () => {
		const user = setupUser();
		const calls = makeFetch({ project: { tags: ['research/vision', 'shared'] } });
		await renderProject();
		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const dialog = screen.getByRole('dialog');
		const tags = within(dialog).getByRole('textbox', { name: 'Tags' });
		await user.click(tags);
		replaceTagInput(tags, ' , , ');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({ tags: [] }),
		);
	});

	it('discards cancelled edits and restores saved tags on reopening', async () => {
		const user = setupUser();
		const calls = makeFetch({ project: { tags: ['ops'] } });
		await renderProject();
		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const tags = within(screen.getByRole('dialog')).getByRole('textbox', { name: 'Tags' });
		await user.click(tags);
		replaceTagInput(tags, 'research/vision,draft');
		expect(tags).toHaveTextContent('draft');
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const reopened = within(screen.getByRole('dialog')).getByRole('textbox', { name: 'Tags' });
		expect(reopened).toHaveTextContent('ops');
		expect(reopened).not.toHaveTextContent('draft');
		expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0);
	});

	it('keeps edited tags after a failed save and permits retrying', async () => {
		const user = setupUser();
		const calls = makeFetch({ project: { tags: ['ops'] } });
		await renderProject();
		await user.click(screen.getByRole('button', { name: 'Edit project' }));
		const dialog = screen.getByRole('dialog');
		const tags = within(dialog).getByRole('textbox', { name: 'Tags' });
		await user.click(tags);
		replaceTagInput(tags, 'research/vision,Data Team');
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('INTERNAL_ERROR', 'Could not save tags', 500));
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		expect(await screen.findByText('Could not save tags')).toBeInTheDocument();
		expect(dialog).toBeInTheDocument();
		expect(tags).toHaveTextContent('research/vision');
		expect(tags).toHaveTextContent('Data Team');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
		expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
			tags: ['research/vision', 'Data Team'],
		});
	});
});

describe('Project — Create Notebook', () => {
	it('searches and previews a template before creating an independent notebook', async () => {
		const user = setupUser();
		const calls = makeFetch({ role: 'editor' });
		await renderProject();
		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = within(screen.getByRole('dialog'));
		expect(calls.some((call) => call.url.includes('notebook-templates'))).toBe(false);
		await user.click(dialog.getByRole('button', { name: 'From template' }));
		expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
		expect(await dialog.findByText('Starters')).toBeVisible();
		const search = dialog.getByRole('searchbox', { name: 'Search templates' });
		await user.type(search, 'missing');
		expect(await dialog.findByText('No matching templates.')).toBeVisible();
		await user.clear(search);
		await user.click(await dialog.findByText('Weekly report'));
		expect(await dialog.findByText('print(42)')).toBeVisible();
		expect(dialog.getByText('Revenue by region')).toBeVisible();
		const title = dialog.getByLabelText('Notebook Name');
		expect(title).toHaveValue('Weekly report');
		await user.clear(title);
		await user.type(title, 'Sales report');
		await user.click(dialog.getByRole('button', { name: 'Create' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		const posts = calls.filter((call) => call.method === 'POST');
		expect(posts).toHaveLength(1);
		expect(posts[0].url).toContain('/projects/proj-starters/notebooks/nb-report/copy');
		expect(posts[0].body).toEqual({
			title: 'Sales report',
			destination_project_id: PID,
			from_template: true,
		});
	});

	it('POSTs a blank notebook when no file is uploaded', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = screen.getByRole('dialog');
		await user.type(within(dialog).getByLabelText('Notebook Name'), 'Churn');
		await user.click(within(dialog).getByRole('button', { name: 'Create' }));

		await waitFor(() => {
			const post = calls.find((c) => c.method === 'POST');
			expect(post?.url).toContain(`/projects/${PID}/notebooks`);
			expect(post?.body).toMatchObject({ title: 'Churn', description: 'Churn' });
			const code = (post?.body as { code?: string } | undefined)?.code;
			expect(code).toContain('with app.setup:\n    import marimo as mo');
			expect(code).toContain('@app.cell(hide_code=True)\ndef _():');
			expect(code).toContain('marimo.App(width="medium", sql_output="native")');
			expect(code).toContain('mo.md("# Churn")');
		});
	});

	it('quotes the notebook name safely in the generated Python', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = screen.getByRole('dialog');
		await user.type(within(dialog).getByLabelText('Notebook Name'), 'Quote"""Break');
		await user.click(within(dialog).getByRole('button', { name: 'Create' }));

		await waitFor(() => {
			const post = calls.find((call) => call.method === 'POST');
			const code = (post?.body as { code?: string } | undefined)?.code;
			expect(code).toContain('mo.md("# Quote\\\"\\\"\\\"Break")');
			expect(code).not.toContain('r"""');
		});
	});

	it('stores the selected compute profile when creating a notebook', async () => {
		const user = setupUser();
		const calls = makeFetch({
			role: 'editor',
			capabilities: {
				federation: { available: false, default_enabled: false },
				compute_profiles: [
					{ name: 'small', cpu: 1, memory_bytes: 2 * 1024 ** 3 },
					{ name: 'large', cpu: 8, memory_bytes: 32 * 1024 ** 3 },
				],
				compute_profile_override: 'editors',
			},
		});
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = screen.getByRole('dialog');
		await user.type(within(dialog).getByLabelText('Notebook Name'), 'Churn');
		await user.click(within(dialog).getByRole('radio', { name: /large/ }));
		await user.click(within(dialog).getByRole('button', { name: 'Create' }));

		await waitFor(() => {
			const post = calls.find(
				(call) => call.method === 'POST' && call.url.endsWith(`/projects/${PID}/notebooks`),
			);
			expect(post?.body).toMatchObject({ compute_profile: 'large' });
		});
	});

	it('uploads a .py file, auto-fills the name, and POSTs the file contents', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = screen.getByRole('dialog');
		const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File(['print("hi from file")'], 'analysis.py', { type: 'text/x-python' });
		await user.upload(fileInput, file);

		await waitFor(() =>
			expect(within(dialog).getByLabelText('Notebook Name')).toHaveValue('analysis'),
		);

		await user.click(within(dialog).getByRole('button', { name: 'Create' }));
		await waitFor(() => {
			const post = calls.find((c) => c.method === 'POST');
			const code = (post?.body as { code?: string } | undefined)?.code;
			expect(code).toBe('print("hi from file")');
		});
	});

	it('rejects a file over the size limit and does not POST', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await user.click(screen.getByRole('button', { name: 'New Notebook' }));
		const dialog = screen.getByRole('dialog');
		const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
		const tooBig = new File([new Uint8Array(1_000_001)], 'big.py', { type: 'text/x-python' });
		await user.upload(fileInput, tooBig);

		expect(await screen.findByText(/too large/i)).toBeInTheDocument();
		expect(within(dialog).getByLabelText('Notebook Name')).toHaveValue('');
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
	});
});
