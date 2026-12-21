import { test, expect } from '@playwright/test';
import {
	createAndOpenProject,
	createNotebook,
	deleteNotebook,
	notebookRow,
	uniqueName,
} from './helpers';

test('notebook lifecycle: create, list, delete', async ({ page }) => {
	const project = uniqueName('proj');
	const notebook = uniqueName('nb');

	await createAndOpenProject(page, project);

	// CRUD only — we don't open the notebook, since running a kernel needs compute.
	await createNotebook(page, notebook);

	await deleteNotebook(page, notebook);
	await expect(notebookRow(page, notebook)).toHaveCount(0);
	await expect(page.getByText('No notebooks yet')).toBeVisible();
});

test('mark a starter and create an independent notebook in another project', async ({ page }) => {
	const source = uniqueName('Starters');
	const title = uniqueName('Forecast');
	const copy = uniqueName('Report');
	await createAndOpenProject(page, source);
	await createNotebook(page, title);
	await notebookRow(page, title).getByRole('button', { name: 'Notebook actions' }).click();
	await page.getByRole('menuitem', { name: 'Mark as template' }).click();
	await expect(notebookRow(page, title).getByText('Template', { exact: true })).toBeVisible();

	await createAndOpenProject(page, uniqueName('Analysis'));
	await page.getByRole('button', { name: 'New Notebook' }).click();
	await page.getByRole('button', { name: 'From template' }).click();
	await page.getByRole('searchbox', { name: 'Search templates' }).fill(source);
	await page.getByRole('button', { name: new RegExp(title) }).click();
	await expect(page.getByLabel('Saved code preview')).toContainText('import marimo');
	await page.getByLabel('Notebook Name').fill(copy);
	await page.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(notebookRow(page, copy)).toBeVisible();
	await expect(notebookRow(page, copy).getByText('Template', { exact: true })).toHaveCount(0);
});

test('a template unmarked in another tab cannot be used from an open preview', async ({
	page,
	context,
}) => {
	const project = uniqueName('Team');
	const title = uniqueName('Starter');
	await createAndOpenProject(page, project);
	await createNotebook(page, title);
	const row = notebookRow(page, title);
	const actions = row.getByRole('button', { name: 'Notebook actions' });
	await actions.click();
	await page.getByRole('menuitem', { name: 'Mark as template' }).click();
	const badge = row.getByText('Template', { exact: true });
	await expect(badge).toBeVisible();

	const other = await context.newPage();
	await other.goto(page.url());
	await other.getByRole('button', { name: 'New Notebook' }).click();
	await other.getByRole('button', { name: 'From template' }).click();
	const dialog = other.getByRole('dialog');
	await dialog.getByRole('searchbox').fill(title);
	await dialog.getByRole('button', { name: new RegExp(title) }).click();
	await expect(dialog.getByLabel('Saved code preview')).toContainText('import marimo');

	await actions.click();
	await page.getByRole('menuitem', { name: 'Unmark as template' }).click();
	await expect(badge).toHaveCount(0);
	await dialog.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(dialog.getByRole('alert')).toContainText('no longer available as a template');
	await dialog.getByRole('button', { name: 'Change template' }).click();
	await expect(dialog.getByText('No matching templates.')).toBeVisible();
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await other.reload();
	await expect(notebookRow(other, title)).toHaveCount(1);
});
