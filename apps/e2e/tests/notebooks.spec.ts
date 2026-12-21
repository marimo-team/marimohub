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
