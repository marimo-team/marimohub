import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { projectKeys } from '@/api/queryKeys';
import { setupUser } from '@/test/render';
import { chooseNotebookAction, makeFetch, notebook, renderProject } from './Project.testWorld';

describe('Project — Notebook Actions: configuration', () => {
	it.each([
		['viewer', false],
		['editor', false],
		['manager', true],
		['admin', true],
	] as const)('checks project management actions for a %s', async (role, canManage) => {
		makeFetch({ role });
		await renderProject();

		for (const name of ['Edit project', 'Delete project']) {
			expect(screen.queryByRole('button', { name }) !== null, name).toBe(canManage);
		}
	});

	it.each([
		['viewer', false],
		['editor', true],
		['manager', true],
		['admin', true],
	] as const)('checks notebook edit actions for a %s', async (role, canEdit) => {
		const user = setupUser();
		makeFetch({ role, capabilities: { sandbox_images: ['img-a'] } });
		await renderProject();

		await user.click(screen.getByRole('button', { name: /Notebook actions for/ }));
		const menu = within(await screen.findByRole('menu'));
		expect(menu.getByRole('menuitem', { name: 'Version history' })).toBeVisible();
		for (const name of ['Rename', 'Notebook details', 'Delete', 'Environment']) {
			expect(menu.queryByRole('menuitem', { name }) !== null, name).toBe(canEdit);
		}
		await user.click(menu.getByRole('menuitem', { name: 'Copy or move' }));
		expect(await screen.findByRole('menuitem', { name: 'Copy to project…' })).toBeVisible();
		expect(screen.queryByRole('menuitem', { name: 'Duplicate' }) !== null).toBe(canEdit);
		const canManage = role === 'manager' || role === 'admin';
		expect(screen.queryByRole('menuitem', { name: 'Move to project…' }) !== null).toBe(canManage);
		if (canEdit) {
			await user.click(menu.getByRole('menuitem', { name: 'Notebook details' }));
			expect(await screen.findByRole('menuitem', { name: 'Edit tags' })).toBeVisible();
			expect(screen.getByRole('menuitem', { name: 'Edit thumbnail' })).toBeVisible();
			expect(screen.queryByRole('menuitem', { name: 'Mark as template' }) !== null).toBe(canManage);
		}
	});

	it.each([true, false])('toggles the template flag from %s', async (marked) => {
		const user = setupUser();
		const calls = makeFetch({ notebooks: [{ ...notebook(), is_template: marked }] });
		await renderProject();
		if (marked) expect(screen.getByText('Template')).toBeVisible();
		await chooseNotebookAction(
			user,
			'Notebook details',
			marked ? 'Unmark as template' : 'Mark as template',
		);
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({ is_template: !marked }),
		);
	});

	it('groups related notebook actions with separators', async () => {
		const user = setupUser();
		makeFetch({ capabilities: { sandbox_images: ['img-a'], jobs: { available: true } } });
		await renderProject();

		await user.click(screen.getByRole('button', { name: /Notebook actions for/ }));
		const menu = await screen.findByRole('menu');

		expect(within(menu).getAllByRole('separator')).toHaveLength(2);
		expect(
			within(menu)
				.getAllByRole('menuitem')
				.map((item) => item.textContent),
		).toEqual([
			'Run as app',
			'Browse files',
			'View static outputs',
			'Version history',
			'Jobs & schedules',
			'Rename',
			'Notebook details',
			'Copy or move',
			'Environment',
			'Download',
			'Delete',
		]);
	});

	it.each([
		['git', false],
		['git', true],
		['local', true],
	] as const)(
		'offers previews for %s notebooks with the integration enabled: %s',
		async (sourceType, enabled) => {
			const user = setupUser();
			makeFetch({
				notebooks: [{ ...notebook(), source_type: sourceType }],
				capabilities: { source_control: { preview_providers: enabled ? ['github'] : [] } },
			});
			await renderProject();
			await user.click(screen.getByRole('button', { name: /Notebook actions for/ }));
			await screen.findByRole('menu');
			if (enabled && sourceType === 'git')
				expect(await screen.findByRole('menuitem', { name: 'Previews' })).toBeInTheDocument();
			else expect(screen.queryByRole('menuitem', { name: 'Previews' })).not.toBeInTheDocument();
		},
	);

	it('opens the persisted workspace browser from the notebook menu', async () => {
		const user = setupUser();
		makeFetch();
		await renderProject();

		await chooseNotebookAction(user, 'Browse files');

		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText('Browse files · Forecast')).toBeInTheDocument();
		expect(
			within(dialog).queryByText(/notebook.py and pyproject.toml can be edited/),
		).not.toBeInTheDocument();
		expect(await within(dialog).findAllByText('notebook.py')).toHaveLength(2);
	});

	it('shows hidden entries, working layout toggles, metadata, and icon tooltips', async () => {
		const user = setupUser();
		makeFetch({
			workspaceEntries: {
				'/': [
					{
						path: '/.gitignore',
						name: '.gitignore',
						kind: 'file',
						size: 12,
						modified_at: 1_741_183_200_000,
						mime_type: 'text/plain',
					},
					{
						path: '/notebook.py',
						name: 'notebook.py',
						kind: 'file',
						size: 18,
						modified_at: 1_741_183_200_000,
						mime_type: 'text/x-python',
					},
				],
			},
		});
		await renderProject();
		await chooseNotebookAction(user, 'Browse files');

		const dialog = await screen.findByRole('dialog');
		const tree = await within(dialog).findByRole('treegrid', { name: 'Workspace tree' });
		expect(await within(tree).findByText('.gitignore')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'List view' })).toHaveAttribute(
			'aria-pressed',
			'true',
		);
		expect(within(dialog).getByRole('button', { name: 'List view' }).parentElement).toHaveAttribute(
			'title',
			'List view',
		);
		expect(within(dialog).getByRole('button', { name: 'Back' }).parentElement).toHaveAttribute(
			'title',
			'Back',
		);

		expect(within(dialog).getByRole('button', { name: 'Refresh' })).toHaveAccessibleName('Refresh');

		await user.click(within(dialog).getByRole('button', { name: 'Table view' }));
		expect(within(dialog).getByRole('button', { name: 'Table view' })).toHaveAttribute(
			'aria-pressed',
			'true',
		);
		const table = await within(dialog).findByRole('grid', { name: 'Workspace files' });
		expect(within(table).getByRole('columnheader', { name: /Name/ })).toBeInTheDocument();
		expect(within(table).getByRole('columnheader', { name: /Type/ })).toBeInTheDocument();
		expect(within(table).getByText('text/x-python')).toBeInTheDocument();
		expect(within(table).getByText('18 B')).toBeInTheDocument();
	});

	it('navigates a sidebar file to its parent and keeps the file selected', async () => {
		const user = setupUser();
		const calls = makeFetch({
			workspaceEntries: {
				'/': [{ path: '/data', name: 'data', kind: 'directory' }],
				'/data': [
					{
						path: '/data/analysis.py',
						name: 'analysis.py',
						kind: 'file',
						size: 24,
						modified_at: 1_741_183_200_000,
						mime_type: 'text/x-python',
					},
				],
			},
		});
		await renderProject();
		await chooseNotebookAction(user, 'Browse files');

		const dialog = await screen.findByRole('dialog');
		const tree = await within(dialog).findByRole('treegrid', { name: 'Workspace tree' });
		const expand = tree.querySelector<HTMLButtonElement>('button[slot="chevron"]');
		expect(expand).not.toBeNull();
		await user.click(expand!);
		await user.click(await within(tree).findByText('analysis.py'));

		await waitFor(() => expect(within(dialog).getByText('/data')).toBeInTheDocument());
		expect(within(dialog).queryByText('This folder is empty.')).not.toBeInTheDocument();
		expect(
			calls.some((call) => {
				const url = new URL(call.url, 'http://localhost');
				return (
					url.pathname.endsWith('/workspace/entries') &&
					url.searchParams.get('path') === '/data/analysis.py'
				);
			}),
		).toBe(false);
		const content = within(dialog).getByRole('grid', { name: 'Workspace files' });
		expect(within(content).getByRole('row', { name: /analysis.py/ })).toHaveAttribute(
			'data-selected',
			'true',
		);
	});

	it('keeps the shared file Open action enabled', async () => {
		const user = setupUser();
		makeFetch();
		await renderProject();
		await chooseNotebookAction(user, 'Browse files');

		const dialog = await screen.findByRole('dialog');
		const content = await within(dialog).findByRole('grid', { name: 'Workspace files' });
		const file = await within(content).findByRole('row', { name: /notebook.py/ });
		await user.click(file);
		const shortcut = new KeyboardEvent('keydown', {
			key: 'o',
			metaKey: true,
			bubbles: true,
			cancelable: true,
		});
		file.dispatchEvent(shortcut);
		expect(shortcut.defaultPrevented).toBe(true);

		await user.pointer({ target: file, keys: '[MouseRight]' });

		const menu = await screen.findByRole('menu', { name: 'Context menu' });
		expect(within(menu).getByRole('menuitem', { name: 'Open' })).toBeEnabled();
	});

	it('clears sidebar directory selection after navigation', async () => {
		const user = setupUser();
		makeFetch({
			workspaceEntries: {
				'/': [{ path: '/data', name: 'data', kind: 'directory' }],
				'/data': [{ path: '/data/analysis.py', name: 'analysis.py', kind: 'file' }],
			},
		});
		await renderProject();
		await chooseNotebookAction(user, 'Browse files');

		const dialog = await screen.findByRole('dialog');
		const tree = await within(dialog).findByRole('treegrid', { name: 'Workspace tree' });
		const directory = await within(tree).findByText('data');
		await user.click(directory);

		await waitFor(() => expect(within(dialog).getByText('/data')).toBeInTheDocument());
		expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();
		expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeDisabled();
		expect(within(dialog).queryByText('1 selected')).not.toBeInTheDocument();

		await user.click(directory);
		expect(within(dialog).getByRole('button', { name: 'Rename' })).toBeDisabled();
		expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeDisabled();
	});

	it('"View static outputs" opens the sandbox-free snapshot page', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await chooseNotebookAction(user, 'View static outputs');
		expect(await screen.findByText('snapshot page')).toBeInTheDocument();
		// A navigation, not compute: no session create fired.
		expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/sessions'))).toBe(false);
	});

	it('deletes a notebook only after confirmation', async () => {
		const user = setupUser();
		const calls = makeFetch();
		await renderProject();

		await chooseNotebookAction(user, 'Delete');
		const dialog = screen.getByRole('dialog');
		expect(within(dialog).getByText(/delete "Forecast"/i)).toBeInTheDocument();
		expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/notebooks/nb-1'))).toBe(
			false,
		);

		await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await waitFor(() =>
			expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/notebooks/nb-1'))).toBe(
				true,
			),
		);
	});

	it('hides "Jobs & schedules" when the deployment has jobs off', async () => {
		const user = setupUser();
		makeFetch({
			capabilities: {
				federation: { available: false, default_enabled: false },
				jobs: { available: false },
			},
		});
		await renderProject();

		await user.click(await screen.findByRole('button', { name: /Notebook actions for/ }));
		const menu = await screen.findByRole('menu');
		const labels = within(menu)
			.getAllByRole('menuitem')
			.map((item) => item.textContent);
		expect(labels).toContain('Version history');
		expect(labels).not.toContain('Jobs & schedules');
	});

	it.each([{ images: ['img-b'] }, { images: ['img-a', 'img-b'] }])(
		'offers "Change base image" for $images',
		async ({ images }) => {
			const user = setupUser();
			makeFetch({
				capabilities: {
					federation: { available: false, default_enabled: false },
					sandbox_images: images,
				},
			});
			await renderProject();

			await chooseNotebookAction(user, 'Environment', 'Change base image');
			const dialog = await screen.findByRole('dialog');
			expect(within(dialog).getByText('Change Base Image')).toBeInTheDocument();
			expect(await within(dialog).findByRole('radio', { name: /Default/ })).toBeInTheDocument();
			const appImages = within(dialog).getByRole('radiogroup', { name: 'App image' });
			expect(within(appImages).getByRole('radio', { name: 'img-b' })).toBeInTheDocument();
		},
	);

	it('hides "Change base image" when no images are configured', async () => {
		const user = setupUser();
		makeFetch({
			capabilities: {
				federation: { available: false, default_enabled: false },
				sandbox_images: [],
			},
		});
		await renderProject();

		await user.click(screen.getByRole('button', { name: /Notebook actions for/ }));
		expect(await screen.findByText('Rename')).toBeInTheDocument();
		expect(screen.queryByText('Environment')).not.toBeInTheDocument();
	});

	it('does not clutter the notebook list when there is only one compute profile', async () => {
		makeFetch({
			capabilities: {
				federation: { available: false, default_enabled: false },
				compute_profiles: [{ name: 'small', cpu: 1, memory_bytes: 2 * 1024 ** 3 }],
				compute_profile_override: 'editors',
			},
		});
		await renderProject();

		expect(screen.queryByText('small')).not.toBeInTheDocument();
	});

	it('lets a viewer name a code-only copy in an editable project', async () => {
		const user = setupUser();
		const calls = makeFetch({
			role: 'viewer',
			copyDestinations: [{ id: 'proj-other', name: 'Analysis' }],
		});
		const { client } = await renderProject();
		const roster = projectKeys.filteredList({ status: 'active' });
		client.setQueryData(roster, [{ id: 'proj-other', name: 'Analysis', notebook_count: 0 }]);
		await chooseNotebookAction(user, 'Copy or move', 'Copy to project…');
		expect(await screen.findByText(/Only the saved notebook code/)).toBeVisible();
		const name = await screen.findByRole('textbox', { name: 'Notebook name' });
		expect(name).toHaveValue('Forecast');
		await user.clear(name);
		await user.type(name, 'My forecast');
		await user.click(screen.getByRole('radio', { name: 'Analysis' }));
		await user.click(screen.getByRole('button', { name: 'Copy' }));
		expect(await screen.findByText('Destination project')).toBeVisible();
		expect(client.getQueryState(roster)?.isInvalidated).toBe(true);
		expect(calls.find((call) => call.url.endsWith('/notebooks/nb-1/copy'))).toMatchObject({
			method: 'POST',
			body: { destination_project_id: 'proj-other', title: 'My forecast' },
		});
	});

	it('distinguishes copy destinations with the same project name', async () => {
		const user = setupUser();
		makeFetch({
			copyDestinations: [
				{ id: 'proj-first', name: 'Analysis' },
				{ id: 'proj-other', name: 'Analysis' },
			],
		});
		await renderProject();
		await chooseNotebookAction(user, 'Copy or move', 'Copy to project…');
		expect(await screen.findByRole('radio', { name: /proj-first/ })).toBeVisible();
		expect(screen.getByRole('radio', { name: /proj-other/ })).toBeVisible();
	});

	it('excludes the source project when there is nowhere else to copy', async () => {
		const user = setupUser();
		makeFetch({ copyDestinations: [{ id: 'proj-x', name: 'Sales' }] });
		await renderProject();
		await chooseNotebookAction(user, 'Copy or move', 'Copy to project…');
		expect(await screen.findByText(/You need editor access/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
	});

	it('duplicates a notebook from the overflow menu', async () => {
		const user = setupUser();
		const calls = makeFetch();
		const toastLoading = vi.spyOn(toast, 'loading');
		const toastSuccess = vi.spyOn(toast, 'success');
		await renderProject();

		await chooseNotebookAction(user, 'Copy or move', 'Duplicate');

		await waitFor(() =>
			expect(
				calls.some((c) => c.method === 'POST' && c.url.endsWith('/notebooks/nb-1/duplicate')),
			).toBe(true),
		);
		// A slow duplicate shows progress, and the success toast replaces it in place.
		expect(toastLoading).toHaveBeenCalledWith(expect.stringContaining('Duplicating'));
		await waitFor(() =>
			expect(toastSuccess).toHaveBeenCalledWith(expect.stringContaining('Duplicated'), {
				id: toastLoading.mock.results[0]?.value,
			}),
		);
	});
});
