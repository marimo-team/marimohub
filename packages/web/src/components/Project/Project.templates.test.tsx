import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '@/test/deferred';
import { jsonError, jsonOk, setupUser } from '@/test/render';
import { makeFetch, renderProject } from './Project.testWorld';

async function openCreate() {
	const user = setupUser();
	const calls = makeFetch({ role: 'editor' });
	await renderProject();
	await user.click(screen.getByRole('button', { name: 'New Notebook' }));
	const dialog = within(screen.getByRole('dialog'));
	const click = (name: string) => user.click(dialog.getByRole('button', { name }));
	const select = async () => user.click(await dialog.findByText('Weekly report'));
	return { user, calls, dialog, click, select };
}

describe('template picker recovery', () => {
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
		const template = {
			id: 'first',
			project_id: 'team',
			project_name: 'Team',
			title: 'First',
			description: '',
		};
		vi.mocked(fetch).mockResolvedValueOnce(jsonOk({ items: [template], next_cursor: 'page2' }));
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
		await dialog.findByText('Weekly report');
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
		const { user, dialog, click, select } = await openCreate();
		await click('From template');
		await select();
		await dialog.findByText('print(42)');
		const title = dialog.getByLabelText('Notebook Name');
		await user.clear(title);
		await user.type(title, 'My report');
		vi.mocked(fetch).mockResolvedValueOnce(jsonError('CONFLICT', 'Template removed', 409));
		await click('Create');
		expect(await dialog.findByRole('alert')).toHaveTextContent('Template removed');
		vi.mocked(fetch).mockResolvedValueOnce(
			jsonOk({
				items: [
					{
						id: 'nb-report',
						project_id: 'proj-starters',
						project_name: 'Team',
						title: 'Replacement',
						description: '',
					},
				],
				next_cursor: null,
			}),
		);
		await click('Change template');
		await user.click(await dialog.findByText('Replacement'));
		expect(await dialog.findByText('print(42)')).toBeVisible();
		expect(dialog.getByLabelText('Notebook Name')).toHaveValue('My report');
		expect(dialog.queryByRole('alert')).toBeNull();
	});

	it('reuses the idempotency key after a lost copy response and changes it for a new title', async () => {
		const { user, dialog, click, select } = await openCreate();
		await click('From template');
		await select();
		await dialog.findByText('print(42)');
		const keys = [];
		for (const message of ['First failure', 'Second failure', 'Third failure']) {
			vi.mocked(fetch).mockResolvedValueOnce(jsonError('INTERNAL_ERROR', message, 500));
			await click('Create');
			await waitFor(() => expect(dialog.getByRole('alert')).toHaveTextContent(message));
			const request = vi.mocked(fetch).mock.calls.at(-1)!;
			keys.push(new Headers(request[1]?.headers).get('Idempotency-Key'));
			if (message === 'Second failure')
				await user.type(dialog.getByLabelText('Notebook Name'), ' revised');
		}
		expect(keys[0]).toBeTruthy();
		expect(keys[1]).toBe(keys[0]);
		expect(keys[2]).not.toBe(keys[0]);
	});

	it('preserves uploaded code and its name separately from the template draft', async () => {
		const { user, calls, dialog, click, select } = await openCreate();
		const file = new File(['print("uploaded")'], 'analysis.py', { type: 'text/x-python' });
		await user.upload(screen.getByRole('dialog').querySelector('input[type="file"]')!, file);
		await waitFor(() => expect(dialog.getByLabelText('Notebook Name')).toHaveValue('analysis'));
		await click('From template');
		await select();
		await dialog.findByText('print(42)');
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
