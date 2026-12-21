import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '@/test/deferred';
import { jsonError, jsonOk, setupUser } from '@/test/render';
import { PID, makeFetch, renderProject, template } from './Project.testWorld';

async function openCreate() {
	const user = setupUser();
	const calls = makeFetch({ role: 'editor' });
	await renderProject();
	await user.click(screen.getByRole('button', { name: 'New Notebook' }));
	const dialog = within(screen.getByRole('dialog'));
	const click = (name: string) => user.click(dialog.getByRole('button', { name }));
	const select = async () => user.click(await dialog.findByText(template.title));
	async function previewTemplate() {
		await click('From template');
		await select();
		await dialog.findByText('print(42)');
	}
	return { user, calls, dialog, click, select, previewTemplate };
}

describe('notebook templates', () => {
	it('searches and previews a template before creating an independent notebook', async () => {
		const { user, calls, dialog, click, select } = await openCreate();
		expect(calls.some((call) => call.url.includes('notebook-templates'))).toBe(false);
		await click('From template');
		expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
		expect(await dialog.findByText('Starters')).toBeVisible();
		const search = dialog.getByRole('searchbox', { name: 'Search templates' });
		await user.keyboard('/');
		expect(search).toHaveFocus();
		await user.type(search, 'missing');
		expect(await dialog.findByText('No matching templates.')).toBeVisible();
		await user.clear(search);
		await select();
		expect(await dialog.findByText('print(42)')).toBeVisible();
		expect(dialog.getByText('Revenue by region')).toBeVisible();
		const title = dialog.getByLabelText('Notebook Name');
		expect(title).toHaveValue('Weekly report');
		await user.clear(title);
		await user.type(title, 'Sales report');
		await click('Create');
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

	it('uses the source thumbnail and keeps a template selectable if its image fails', async () => {
		const { dialog, click, select } = await openCreate();
		vi.mocked(fetch).mockResolvedValueOnce(
			jsonOk({ items: [{ ...template, thumbnail_revision: 'latest' }], next_cursor: null }),
		);
		await click('From template');
		const image = await dialog.findByRole('presentation');
		expect(image).toHaveAttribute(
			'src',
			'/api/v1/projects/proj-starters/notebooks/nb-report/thumbnail/image?r=latest',
		);
		fireEvent.error(image);
		expect(image).not.toBeInTheDocument();
		await select();
		await dialog.findByText('print(42)');
		expect(dialog.getByRole('button', { name: 'Create' })).toBeEnabled();
	});

	it('retries a failed list and handles an empty library without submitting', async () => {
		const { calls, dialog, click } = await openCreate();
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('INTERNAL_ERROR', 'Unavailable', 500));
		await click('From template');
		expect(await dialog.findByRole('alert')).toHaveTextContent('Could not load templates');
		vi.mocked(fetch).mockResolvedValueOnce(jsonOk({ items: [], next_cursor: null }));
		await click('Retry');
		expect(await dialog.findByText(/No templates available/)).toBeVisible();
		expect(dialog.getByRole('button', { name: 'Create' })).toBeDisabled();
		expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
	});

	it('retains the first page after a failed next page and retries the same cursor', async () => {
		const { dialog, click } = await openCreate();
		const first = { ...template, id: 'first', title: 'First' };
		vi.mocked(fetch).mockResolvedValueOnce(jsonOk({ items: [first], next_cursor: 'page2' }));
		await click('From template');
		await dialog.findByText('First');
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('INTERNAL_ERROR', 'Unavailable', 500));
		await click('Load more templates');
		expect(await dialog.findByRole('alert')).toHaveTextContent('Could not load more templates');
		expect(dialog.getByText('First')).toBeVisible();
		vi.mocked(fetch).mockResolvedValueOnce(
			jsonOk({ items: [{ ...template, id: 'second', title: 'Second' }], next_cursor: null }),
		);
		await click('Retry');
		expect(await dialog.findByText('Second')).toBeVisible();
		expect(dialog.getByText('First')).toBeVisible();
		expect(String(vi.mocked(fetch).mock.calls.at(-1)?.[0])).toContain('cursor=page2');
	});

	it('keeps creation disabled during an unavailable preview and lets the user retry', async () => {
		const { dialog, click, select } = await openCreate();
		await click('From template');
		await dialog.findByText(template.title);
		const pending = deferred<Response>();
		vi.mocked(fetch).mockReturnValueOnce(pending.promise);
		await select();
		expect(await dialog.findByText('Loading preview…')).toBeVisible();
		const create = dialog.getByRole('button', { name: 'Create' });
		expect(create).toBeDisabled();
		pending.resolve(jsonError('NOT_FOUND', 'Source unavailable', 404));
		expect(await dialog.findByRole('alert')).toHaveTextContent('Source unavailable');
		expect(create).toBeDisabled();
		await click('Retry preview');
		expect(await dialog.findByText('print(42)')).toBeVisible();
		expect(create).toBeEnabled();
	});

	it('refreshes stale results and retains a custom name when choosing another starter', async () => {
		const { user, dialog, click, previewTemplate } = await openCreate();
		await previewTemplate();
		const title = dialog.getByLabelText('Notebook Name');
		await user.clear(title);
		await user.type(title, 'My report');
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('CONFLICT', 'Template removed', 409));
		await click('Create');
		expect(await dialog.findByRole('alert')).toHaveTextContent('Template removed');
		vi.mocked(fetch).mockResolvedValueOnce(
			jsonOk({ items: [{ ...template, title: 'Replacement' }], next_cursor: null }),
		);
		await click('Change template');
		await user.click(await dialog.findByText('Replacement'));
		expect(await dialog.findByText('print(42)')).toBeVisible();
		expect(dialog.getByLabelText('Notebook Name')).toHaveValue('My report');
		expect(dialog.queryByRole('alert')).toBeNull();
	});

	it('reuses the copy key on retry and changes it for a new title without randomUUID', async ({
		onTestFinished,
	}) => {
		const { user, dialog, click, previewTemplate } = await openCreate();
		await previewTemplate();
		vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});
		async function failCopy(message: string) {
			vi.mocked(fetch).mockResolvedValueOnce(jsonError('INTERNAL_ERROR', message, 500));
			await click('Create');
			await waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(message));
			const request = vi.mocked(fetch).mock.calls.at(-1)!;
			const key = new Headers(request[1]?.headers).get('Idempotency-Key');
			expect(key).toBeTruthy();
			return key;
		}
		const original = await failCopy('First failure');
		expect(await failCopy('Retry failed')).toBe(original);
		await user.type(dialog.getByLabelText('Notebook Name'), ' revised');
		expect(await failCopy('Revised copy failed')).not.toBe(original);
	});

	it('preserves uploaded code and its name separately from the template draft', async () => {
		const { user, calls, dialog, click, previewTemplate } = await openCreate();
		const file = new File(['print("uploaded")'], 'analysis.py', { type: 'text/x-python' });
		await user.upload(screen.getByRole('dialog').querySelector('input[type="file"]')!, file);
		await waitFor(() => expect(dialog.getByLabelText('Notebook Name')).toHaveValue('analysis'));
		await previewTemplate();
		expect(dialog.getByLabelText('Notebook Name')).toHaveValue('Weekly report');
		await user.type(dialog.getByLabelText('Notebook Name'), ' draft');
		await click('Blank or file');
		expect(dialog.getByLabelText('Notebook Name')).toHaveValue('analysis');
		await click('Create');
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
				title: 'analysis',
				code: 'print("uploaded")',
			}),
		);
	});
});
