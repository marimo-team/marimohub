import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { deferred } from '@/test/deferred';
import { replaceTagInput } from '@/test/tagInput';
import { setupUser } from '@/test/render';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { NotebookMenu } from './NotebookMenu';
import { makeFetch, renderPage, runningSession } from './NotebookPage.testWorld';

function LocationState() {
	const location = useLocation();
	return <output data-testid="location">{JSON.stringify(location)}</output>;
}

describe('Notebook header', () => {
	it('lets app viewers discover previews through the notebook menu', async () => {
		const user = setupUser();
		makeFetch({
			role: 'viewer',
			previewProviders: ['github'],
			sourceType: 'git',
			session: runningSession({ mode: 'app' }),
		});
		renderPage('app');
		await screen.findByRole('button', { name: /Session Running/ });
		expect(screen.getByText('Forecast')).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		expect(screen.getByRole('menuitem', { name: 'Previews' })).toHaveAttribute(
			'href',
			'/projects/proj-x/notebooks/nb-1/previews',
		);
	});

	it('hides previews for local notebooks even when GitHub previews are available', async () => {
		makeFetch({
			role: 'viewer',
			sourceType: 'local',
			previewProviders: ['github'],
			session: runningSession({ mode: 'app' }),
		});
		renderPage('app');
		await screen.findByRole('button', { name: /Session Running/ });
		expect(
			screen.queryByRole('button', { name: 'Forecast — notebook menu' }),
		).not.toBeInTheDocument();
	});

	it('shows a plain app title when previews are unavailable', async () => {
		makeFetch({ role: 'viewer', session: runningSession({ mode: 'app' }) });
		renderPage('app');
		await screen.findByRole('button', { name: /Session Running/ });
		expect(screen.getByText('Forecast')).toBeVisible();
		expect(
			screen.queryByRole('button', { name: 'Forecast — notebook menu' }),
		).not.toBeInTheDocument();
	});

	it.each(['edit', 'app'] as const)(
		'shows deployment announcements in %s mode',
		async (variant) => {
			makeFetch({ role: 'editor', session: runningSession({ mode: variant }) });
			renderPage(variant, { branding: { announcement: { id: 'm1', text: 'Maintenance Friday' } } });
			await screen.findByRole('button', { name: /Session Running/ });
			expect(screen.getByRole('complementary', { name: 'Announcement' })).toHaveTextContent(
				'Maintenance Friday',
			);
		},
	);

	it('preserves the notebook title when following the Jobs link', async () => {
		const user = setupUser();
		render(
			<MemoryRouter>
				<NotebookMenu
					projectId="proj-x"
					notebookId="nb-1"
					title="Forecast"
					canSync={false}
					showJobs
				/>
				<LocationState />
			</MemoryRouter>,
		);
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		const jobs = screen.getByRole('menuitem', { name: 'Jobs & schedules' });
		expect(jobs).toHaveAttribute('href', '/projects/proj-x/notebooks/nb-1/jobs');
		await user.click(jobs);
		expect(JSON.parse(screen.getByTestId('location').textContent)).toMatchObject({
			pathname: '/projects/proj-x/notebooks/nb-1/jobs',
			state: { title: 'Forecast' },
		});
	});

	it('prefixes the Jobs link with the router basename', async () => {
		const user = setupUser();
		render(
			<MemoryRouter basename="/hub" initialEntries={['/hub/projects/proj-x/notebooks/nb-1']}>
				<NotebookMenu
					projectId="proj-x"
					notebookId="nb-1"
					title="Forecast"
					canSync={false}
					showJobs
				/>
				<LocationState />
			</MemoryRouter>,
		);
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		const jobs = screen.getByRole('menuitem', { name: 'Jobs & schedules' });
		expect(jobs).toHaveAttribute('href', '/hub/projects/proj-x/notebooks/nb-1/jobs');
		await user.click(jobs);
		expect(JSON.parse(screen.getByTestId('location').textContent)).toMatchObject({
			pathname: '/projects/proj-x/notebooks/nb-1/jobs',
		});
	});

	it('waits for notebook metadata and discards unsaved tag edits on reopen', async () => {
		const user = setupUser();
		const notebook = deferred();
		const fetch = makeFetch({
			role: 'editor',
			tags: ['Research, Inc.'],
			notebookPromise: notebook.promise,
		});
		renderPage();
		await screen.findByRole('button', { name: /Session Running/ });
		await user.click(screen.getByRole('button', { name: /— notebook menu/ }));
		expect(screen.getByRole('menuitem', { name: 'Rename notebook…' })).toBeVisible();
		expect(screen.queryByRole('menuitem', { name: 'Edit tags…' })).toBeNull();
		notebook.resolve();
		await user.click(await screen.findByRole('menuitem', { name: 'Edit tags…' }));
		const dialog = within(await screen.findByRole('dialog', { name: 'Edit notebook tags' }));
		const tags = dialog.getByRole('textbox', { name: 'Tags' });
		expect(tags).toHaveTextContent('Research, Inc.');
		await user.click(tags);
		replaceTagInput(tags, 'draft');
		expect(tags).toHaveTextContent('draft');
		await user.click(dialog.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		await user.click(screen.getByRole('menuitem', { name: 'Edit tags…' }));
		const reopened = await screen.findByRole('textbox', { name: 'Tags' });
		expect(reopened).toHaveTextContent('Research, Inc.');
		expect(reopened).not.toHaveTextContent('draft');
		expect(fetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
	});

	it('opens the job editor in place with the saved notebook context', async () => {
		const user = setupUser();
		makeFetch({ role: 'editor' });
		renderPage();
		await screen.findByRole('button', { name: /Session Running/ });
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		await user.click(screen.getByRole('menuitem', { name: 'New job…' }));
		const dialog = await screen.findByRole('dialog', { name: 'New job' });
		expect(dialog).toHaveTextContent('latest saved version of Forecast');
		expect(dialog).toHaveTextContent('Unsaved edits are excluded');
	});

	it('groups notebook actions with attribution and opens the rename dialog', async () => {
		const user = setupUser();
		makeFetch({ role: 'editor' });
		renderPage();
		await screen.findByRole('button', { name: /Session Running/ });
		expect(screen.queryByText('Created by')).toBeNull();
		const menu = screen.getByRole('button', { name: 'Forecast — notebook menu' });
		menu.focus();
		await user.keyboard('{Enter}');
		expect(screen.getByText('Created by')).toBeVisible();
		expect(screen.getByRole('menuitem', { name: 'Jobs & schedules' })).toHaveAttribute(
			'href',
			'/projects/proj-x/notebooks/nb-1/jobs',
		);
		expect(screen.getByRole('menuitem', { name: 'Edit thumbnail…' })).toBeVisible();
		await user.click(screen.getByRole('menuitem', { name: 'Rename notebook…' }));
		expect(await screen.findByRole('dialog', { name: 'Rename Notebook' })).toBeVisible();
		await user.keyboard('{Escape}');
		await waitFor(() => expect(menu).toHaveFocus());
	});

	it('keeps sharing visible and confirms a shared stop from the session popover', async () => {
		const user = setupUser();
		const fetch = makeFetch({
			role: 'editor',
			session: runningSession({ mode: 'edit', editor_sandbox_sharing: 'shared' }),
		});
		renderPage();
		const session = await screen.findByRole('button', {
			name: 'Session Running · Shared — details',
		});
		expect(within(session).getByText('Shared')).toBeVisible();
		expect(screen.queryByText(/Project editors can view/)).toBeNull();
		expect(screen.queryByRole('button', { name: /Stop/ })).toBeNull();
		await user.click(session);
		expect(screen.getByText(/Personal agent history requires an exclusive editor/)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Stop shared session…' }));
		const confirmation = await screen.findByRole('dialog', { name: 'Stop Shared Sandbox' });
		expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
		await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
		expect(fetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
		await waitFor(() => expect(session).toHaveFocus());
	});

	it('does not expose session mutations without a server grant', async () => {
		const user = setupUser();
		makeFetch({ role: 'editor', session: runningSession({ can: { attach: true, stop: false } }) });
		renderPage();
		await user.click(await screen.findByRole('button', { name: /Session Running/ }));
		expect(screen.queryByRole('button', { name: /Stop|Restart/ })).toBeNull();
	});

	it('keeps unsaved-work warnings visible and hides notebook mutations from viewers', async () => {
		const user = setupUser();
		makeFetch({
			role: 'viewer',
			viewerMode: 'ephemeral-sandbox',
			session: runningSession({ mode: 'edit', ephemeral: true }),
		});
		renderPage();
		await screen.findByRole('button', { name: 'Session Running · Temporary — details' });
		expect(screen.getByText(/session is temporary and your changes won't be saved/)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Forecast — notebook menu' }));
		expect(
			screen.queryByRole('menuitem', { name: /New job|Rename|Edit tags|thumbnail/ }),
		).toBeNull();
		expect(screen.getByRole('menuitem', { name: 'Jobs & schedules' })).toBeVisible();
	});

	it('keeps navigation out of Share and available under Open without extra tools', async () => {
		const user = setupUser();
		makeFetch({ role: 'editor' });
		renderPage();
		await screen.findByRole('button', { name: /Session Running/ });
		await user.click(screen.getByRole('button', { name: 'Share notebook' }));
		expect(screen.getByRole('menuitem', { name: 'App links' })).toBeVisible();
		expect(screen.getByRole('menuitem', { name: 'Copy URL' })).toBeVisible();
		expect(screen.queryByRole('menuitem', { name: 'Run as app' })).toBeNull();
		expect(screen.queryByRole('menuitem', { name: 'View static outputs' })).toBeNull();
		await user.keyboard('{Escape}');
		await user.click(screen.getByRole('button', { name: 'Open' }));
		expect(screen.getByRole('menuitem', { name: 'Run as app' })).toBeVisible();
		expect(screen.getByRole('menuitem', { name: 'View static outputs' })).toBeVisible();
	});
});
