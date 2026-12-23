import type { Page } from '@playwright/test';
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

test('notebook submenus fit a narrow viewport', async ({ page }) => {
	const notebook = uniqueName('nb');
	await createAndOpenProject(page, uniqueName('proj'));
	await createNotebook(page, notebook);
	await page.setViewportSize({ width: 375, height: 740 });

	await notebookRow(page, notebook).getByRole('button', { name: 'Notebook actions' }).click();
	await page.getByRole('menuitem', { name: 'Notebook details' }).click();
	await expect(page.getByRole('menu', { name: 'Notebook details' })).toBeInViewport({ ratio: 1 });
	await page.getByRole('menuitem', { name: 'Edit tags' }).click();
	await expect(page.getByRole('dialog', { name: 'Edit notebook tags' })).toBeVisible();
});

async function createTemplate(page: Page) {
	const source = uniqueName('Starters');
	const title = uniqueName('Forecast');
	await createAndOpenProject(page, source);
	await createNotebook(page, title);
	const row = notebookRow(page, title);
	const actions = row.getByRole('button', { name: 'Notebook actions' });
	await actions.click();
	await page.getByRole('menuitem', { name: 'Notebook details' }).click();
	await page.getByRole('menuitem', { name: 'Mark as template' }).click();
	const badge = row.getByText('Template', { exact: true });
	await expect(badge).toBeVisible();
	return { source, title, actions, badge };
}

async function previewTemplate(page: Page, title: string, search = title) {
	await page.getByRole('button', { name: 'New Notebook' }).click();
	await page.getByRole('button', { name: 'From template' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByRole('searchbox', { name: 'Search templates' }).fill(search);
	await dialog.getByRole('button', { name: new RegExp(title) }).click();
	await expect(dialog.getByLabel('Saved code preview')).toContainText('import marimo');
	return dialog;
}

test('mark a starter and create an independent notebook in another project', async ({ page }) => {
	const { source, title } = await createTemplate(page);
	const copy = uniqueName('Report');
	await createAndOpenProject(page, uniqueName('Analysis'));
	const dialog = await previewTemplate(page, title, source);
	await dialog.getByLabel('Notebook Name').fill(copy);
	await dialog.getByRole('button', { name: 'Create', exact: true }).click();
	await expect(notebookRow(page, copy)).toBeVisible();
	await expect(notebookRow(page, copy).getByText('Template', { exact: true })).toHaveCount(0);
});

test('a template unmarked in another tab cannot be used from an open preview', async ({
	page,
	context,
}) => {
	const { title, actions, badge } = await createTemplate(page);
	const other = await context.newPage();
	await other.goto(page.url());
	const dialog = await previewTemplate(other, title);

	await actions.click();
	await page.getByRole('menuitem', { name: 'Notebook details' }).click();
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
