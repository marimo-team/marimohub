import { expect, it } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { jsonOk, jsonError } from '@/test/render';
import {
	deferred,
	installChatPageHooks,
	record,
	saved,
	setup,
	textbox,
} from './ChatPage.testWorld';

installChatPageHooks();

const catalog = {
	id: 'a',
	name: 'catalog',
	scope: 'org',
	can_manage: false,
	excluded: false,
	tools: ['lookup'],
	issue: null,
};

async function openPicker(user: ReturnType<typeof setup>['user']) {
	await user.click(await screen.findByRole('button', { name: 'Add context' }));
	await user.click(screen.getByRole('menuitem', { name: 'MCP servers' }));
}

it.each(['send', 'exclude'] as const)(
	'uses one conversation when %s starts first',
	async (first) => {
		const creation = deferred<Response>();
		const patch = deferred<Response>();
		const { user, writes } = setup({
			createResponse: creation.promise,
			patchResponse: () => patch.promise,
			mcpResponse: () => jsonOk({ servers: [catalog], can_create: false }),
		});
		const message = 'Keep this message';
		await user.type(
			await screen.findByRole('textbox', { name: 'Message the project assistant' }),
			message,
		);
		const send = screen.getByRole('button', { name: 'Send message' });
		if (first === 'send') await user.click(send);
		await openPicker(user);
		await user.click(await screen.findByRole('option', { name: /catalog/ }));
		const toggle = () => screen.getByRole('button', { name: 'Exclude from this chat' });
		await user.click(toggle());
		await waitFor(() => expect(writes).toHaveLength(1));
		if (first === 'send') {
			expect(toggle()).toHaveAttribute('aria-disabled', 'true');
			expect(screen.getByText('Creating chat…')).toBeVisible();
			expect(writes[0].body).toMatchObject({ title: message });
		} else {
			expect(send).toBeDisabled();
			expect(writes[0].body).toEqual({ exclude_mcp_server: 'a' });
		}
		await act(async () => creation.resolve(jsonOk({ conversation: record })));
		await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(saved));
		if (first === 'send') {
			await waitFor(() => expect(toggle()).not.toHaveAttribute('aria-disabled', 'true'));
			await user.click(toggle());
			await waitFor(() => expect(writes.some((w) => w.method === 'PATCH')).toBe(true));
			await act(async () => patch.resolve(jsonOk({ conversation: record })));
			await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled());
		}
		await user.click(screen.getByRole('button', { name: 'Close' }));
		if (first === 'exclude') {
			expect(textbox()).toHaveValue(message);
			await user.click(screen.getByRole('button', { name: 'Send message' }));
		}
		await waitFor(() => expect(writes.filter((w) => w.path.endsWith('/stream'))).toHaveLength(1));
		expect(writes.filter((w) => w.path.endsWith('/conversations'))).toHaveLength(1);
		expect(writes.find((w) => w.path.endsWith('/stream'))).toMatchObject({
			path: '/api/v1/projects/sales/conversations/conversation-1/stream',
			body: { content: message },
		});
	},
);

it('restores the unsent draft and unlocks scope changes when first send fails', async () => {
	const creation = deferred<Response>();
	const { user, writes } = setup({
		createResponse: creation.promise,
		mcpResponse: () => jsonOk({ servers: [catalog], can_create: false }),
	});
	await user.type(
		await screen.findByRole('textbox', { name: 'Message the project assistant' }),
		'Keep this draft{Enter}',
	);
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	const toggle = screen.getByRole('button', { name: 'Exclude from this chat' });
	expect(toggle).toHaveAttribute('aria-disabled', 'true');
	await act(async () => creation.resolve(jsonError('UNAVAILABLE', 'Chat unavailable')));
	await waitFor(() => expect(toggle).not.toHaveAttribute('aria-disabled', 'true'));
	await user.click(screen.getByRole('button', { name: 'Close' }));
	expect(textbox()).toHaveValue('Keep this draft');
	expect(writes).toHaveLength(1);
});

it('searches servers and tools, scopes only this chat and keeps the draft', async () => {
	const { user, writes } = setup({
		route: saved,
		mcpResponse: () =>
			jsonOk({
				can_create: false,
				servers: [
					catalog,
					{
						id: 'b',
						name: 'reports',
						scope: 'project',
						can_manage: false,
						excluded: false,
						tools: [],
						issue: 'Server unavailable.',
					},
				],
			}),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Draft question');
	await openPicker(user);
	const search = await screen.findByRole('textbox', { name: /Search mcp servers/i });
	expect(screen.queryByRole('button', { name: 'Add server' })).toBeNull();
	await user.type(search, 'report');
	await user.click(screen.getByRole('option', { name: /reports/ }));
	expect(screen.getByText('Server unavailable.')).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Back to results' }));
	await user.clear(search);
	await user.type(search, 'look');
	await user.click(screen.getByRole('option', { name: /lookup catalog/ }));
	expect(screen.queryByRole('button', { name: 'Edit server' })).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Exclude from this chat' }));
	await waitFor(() =>
		expect(writes).toEqual([
			{
				method: 'PATCH',
				path: '/api/v1/projects/sales/conversations/conversation-1',
				body: { mcp_server: { id: 'a', excluded: true } },
			},
		]),
	);
	await user.click(screen.getByRole('button', { name: 'Close' }));
	expect(textbox()).toHaveValue('Draft question');
});

it('creates a private conversation on first exclusion and preserves unsent text', async () => {
	const { user, writes } = setup({
		mcpResponse: () =>
			jsonOk({
				can_create: true,
				servers: [{ ...catalog, scope: 'project', can_manage: true }],
			}),
	});
	await user.type(
		await screen.findByRole('textbox', { name: 'Message the project assistant' }),
		'Unsent',
	);
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	expect(screen.getByRole('button', { name: 'Edit server' })).toBeVisible();
	expect(screen.getByRole('button', { name: 'Add server' })).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Exclude from this chat' }));
	await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(saved));
	await user.click(screen.getByRole('button', { name: 'Close' }));
	expect(writes[0].body).toEqual({ exclude_mcp_server: 'a' });
	expect(textbox()).toHaveValue('Unsent');
});

it('keeps a pending exclusion visible, sanitizes a failed write and lets the user retry', async () => {
	const pending = deferred<Response>();
	let attempts = 0;
	let excluded = false;
	const { user, writes } = setup({
		route: saved,
		mcpResponse: () =>
			jsonOk({
				can_create: false,
				servers: [{ ...catalog, excluded, tools: excluded ? [] : catalog.tools }],
			}),
		patchResponse: () => {
			if (++attempts === 1) return pending.promise;
			excluded = true;
			return jsonOk({ conversation: { ...record, excluded_mcp_servers: ['a'] } });
		},
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Keep this draft');
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	const toggle = screen.getByRole('button', { name: 'Exclude from this chat' });
	await user.click(toggle);
	expect(toggle).toHaveAttribute('aria-disabled', 'true');
	await user.click(toggle);
	expect(writes).toHaveLength(1);
	expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
	expect(screen.getByRole('dialog', { name: 'MCP servers' })).toBeVisible();
	pending.resolve(jsonError('FORBIDDEN', 'private diagnostic', 403));
	expect(await screen.findByText(/Could not update this chat/)).toBeVisible();
	expect(toggle).toHaveFocus();
	expect(screen.queryByText(/private diagnostic/)).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Exclude from this chat' }));
	expect(await screen.findByRole('button', { name: 'Include in this chat' })).toBeEnabled();
	expect(screen.queryByText(/Could not update this chat/)).toBeNull();
	expect(writes).toHaveLength(2);
	await user.click(screen.getByRole('button', { name: 'Close' }));
	expect(textbox()).toHaveValue('Keep this draft');
});

it('drops stale management actions after losing access and recovers from an empty catalog', async () => {
	let count = 0;
	const { user } = setup({
		mcpResponse: () => {
			count++;
			if (count === 1) return jsonOk({ servers: [], can_create: true });
			if (count === 2) return jsonError('FORBIDDEN', 'private diagnostic', 403);
			return jsonOk({ servers: [], can_create: false });
		},
	});
	await openPicker(user);
	expect(await screen.findByRole('button', { name: 'Add server' })).toBeVisible();
	const refresh = screen.getByRole('button', { name: 'Refresh MCP servers' });
	await user.click(refresh);
	expect(await screen.findByText('MCP servers are unavailable.')).toBeVisible();
	expect(screen.queryByText(/private diagnostic/)).toBeNull();
	expect(screen.queryByRole('button', { name: 'Add server' })).toBeNull();
	await user.click(refresh);
	expect(await screen.findByText('No MCP servers are enabled for this project.')).toBeVisible();
	expect(screen.queryByRole('button', { name: 'Add server' })).toBeNull();
});
