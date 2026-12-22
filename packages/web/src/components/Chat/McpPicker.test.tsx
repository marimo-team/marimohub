import { expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { agentContext } from '../../../../core/src/services/integrations/kinds/agentContext';
import { mcpServer } from '../../../../core/src/services/integrations/kinds/mcpServer';
import { IntegrationRegistry } from '../../../../core/src/services/integrations/registry';
import { jsonOk, jsonError } from '@/test/render';
import { conversationKeys } from '@/api/conversations';
import {
	deferred,
	installChatPageHooks,
	refocusChat,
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
			expect(writes[0].body).toEqual({ context: { excluded_mcp_servers: ['a'] } });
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
				body: { context_version: record.context_version, context: { excluded_mcp_servers: ['a'] } },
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
	expect(writes[0].body).toEqual({ context: { excluded_mcp_servers: ['a'] } });
	expect(textbox()).toHaveValue('Unsent');
});

it.each(['new', 'project', 'org'] as const)(
	'keeps the draft and skill actions after saving an MCP server (%s)',
	async (mode) => {
		const registry = new IntegrationRegistry();
		registry.register(mcpServer);
		registry.register(agentContext);
		const kinds = [mcpServer, agentContext].map(({ kind }) => ({
			...registry.describe(kind),
			secret_sources: { inline: true, references: [] },
		}));
		const entry = {
			id: catalog.id,
			name: catalog.name,
			scope: mode === 'org' ? 'org' : 'project',
			kind: mcpServer.kind,
			enabled: true,
			current_version: 1,
			updated_at: '2026-12-01T00:00:00Z',
		};
		const config = { url: 'https://tools.example/mcp', allowed_tools: [{ name: 'lookup' }] };
		const requests: Request[] = [];
		const me = vi.fn<() => Response | Promise<Response>>(() => jsonOk({ id: 'alice' }));
		const { user, writes } = setup({
			userResponse: me,
			route: saved,
			mcpResponse: () =>
				jsonOk({
					can_create: true,
					servers: [{ ...catalog, scope: entry.scope, can_manage: true }],
				}),
			skillResponse: () => jsonOk({ skills: [] }),
			integrationResponse: (request) => {
				if (request.method !== 'GET') {
					requests.push(request);
					return jsonOk(entry);
				}
				if (new URL(request.url).pathname === '/api/v1/integrations/inventory') {
					const projects = [{ project_id: 'sales', project_name: 'Sales', shadowed: false }];
					return jsonOk({
						items: [{ ...entry, projects }],
						coverage: { partial: false, projects_scanned: 1 },
						total: 1,
						next_cursor: null,
					});
				}
				if (request.url.endsWith('/kinds')) return jsonOk(kinds);
				if (request.url.endsWith('/a')) return jsonOk({ ...entry, config });
				return jsonOk({ items: [entry], next_cursor: null });
			},
		});
		await screen.findByText('Persisted project findings');
		await user.type(textbox(), 'Keep this draft');
		await openPicker(user);
		const click = async (name: string) => user.click(await screen.findByRole('button', { name }));
		if (mode === 'new') {
			await click('Add server');
			const name = await screen.findByLabelText('Name');
			await user.type(name, 'research');
			const identity = deferred<Response>();
			me.mockReturnValueOnce(identity.promise);
			await refocusChat();
			await waitFor(() => expect(name.closest('[inert]')).not.toBeNull());
			identity.resolve(jsonOk({ id: 'alice' }));
			await waitFor(() => expect(name.closest('[inert]')).toBeNull());
			expect(name).toHaveValue('research');
			await user.type(screen.getByLabelText(/^Url/i), config.url);
			await click('Add integration');
		} else {
			await user.click(await screen.findByRole('option', { name: /catalog/ }));
			await click('Edit server');
			if (mode === 'org') expect(await screen.findByText('Inherits')).toBeVisible();
			await user.type(await screen.findByDisplayValue(config.url), '/v2');
			await click('Save changes');
		}
		await waitFor(() => expect(requests).toHaveLength(1));
		const scope = mode === 'org' ? 'org' : 'projects/sales';
		expect(new URL(requests[0].url).pathname).toBe(
			`/api/v1/${scope}/integrations${mode === 'new' ? '' : '/a'}`,
		);
		expect(requests[0].method).toBe(mode === 'new' ? 'POST' : 'PATCH');
		if (mode !== 'new')
			expect(requests[0].headers.get('If-Match')).toBe(JSON.stringify(entry.updated_at));
		expect(await requests[0].json()).toMatchObject(
			mode === 'new'
				? { kind: 'mcp_server', name: 'research', config: { url: config.url } }
				: { name: entry.name, config: { ...config, url: `${config.url}/v2` } },
		);
		await click('Close');
		await click('Add context');
		await user.click(screen.getByRole('menuitem', { name: 'Skills' }));
		expect(await screen.findByRole('button', { name: 'Manage skills' })).toBeVisible();
		await click('Close');
		expect(textbox()).toHaveValue('Keep this draft');
		expect(writes).toEqual([]);
	},
);

it('refreshes after a conflict and keeps hidden exclusions on explicit retry', async () => {
	const pending = deferred<Response>();
	const refresh = deferred<Response>();
	const refreshing = deferred<void>();
	const other = { ...catalog, id: 'b', name: 'reports', tools: [] };
	let attempts = 0;
	let excluded = false;
	const { user, writes } = setup({
		route: saved,
		detailResponse: () =>
			jsonOk({
				conversation:
					attempts === 0
						? { ...record, context: { ...record.context, excluded_mcp_servers: ['b'] } }
						: {
								...record,
								context_version: 'latest',
								context: { ...record.context, excluded_mcp_servers: ['hidden'] },
							},
			}),
		mcpResponse: () => {
			if (attempts === 1) {
				refreshing.resolve();
				return refresh.promise;
			}
			return jsonOk({
				can_create: false,
				servers: [
					{ ...catalog, excluded, tools: excluded ? [] : catalog.tools },
					{ ...other, excluded: attempts === 0 },
				],
			});
		},
		patchResponse: () => {
			if (++attempts === 1) return pending.promise;
			excluded = true;
			return jsonOk({
				conversation: {
					...record,
					context: { ...record.context, excluded_mcp_servers: ['hidden', 'a'] },
				},
			});
		},
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Keep this draft');
	await openPicker(user);
	expect(await screen.findByRole('option', { name: /reports/ })).toHaveTextContent('Excluded');
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	const toggle = screen.getByRole('button', { name: 'Exclude from this chat' });
	await user.click(toggle);
	expect(toggle).toHaveAttribute('aria-disabled', 'true');
	await user.click(toggle);
	expect(writes).toHaveLength(1);
	expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
	expect(screen.getByRole('dialog', { name: 'MCP servers' })).toBeVisible();
	pending.resolve(jsonError('CONFLICT', 'private diagnostic', 409));
	await refreshing.promise;
	expect(toggle).toHaveAttribute('aria-disabled', 'true');
	expect(screen.getByRole('button', { name: 'Refresh MCP servers' })).toBeDisabled();
	refresh.resolve(jsonOk({ can_create: false, servers: [catalog, other] }));
	expect(await screen.findByText(/Could not update this chat/)).toBeVisible();
	expect(toggle).toHaveFocus();
	await user.click(screen.getByRole('button', { name: 'All servers' }));
	expect(screen.getByRole('option', { name: /reports/ })).not.toHaveTextContent('Excluded');
	await user.click(screen.getByRole('option', { name: /catalog/ }));
	expect(screen.queryByText(/private diagnostic/)).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Exclude from this chat' }));
	expect(await screen.findByRole('button', { name: 'Include in this chat' })).toBeEnabled();
	expect(screen.queryByText(/Could not update this chat/)).toBeNull();
	expect(writes.map((write) => write.body)).toEqual([
		{ context_version: record.context_version, context: { excluded_mcp_servers: ['b', 'a'] } },
		{ context_version: 'latest', context: { excluded_mcp_servers: ['hidden', 'a'] } },
	]);
	await user.click(screen.getByRole('button', { name: 'Close' }));
	expect(textbox()).toHaveValue('Keep this draft');
});

it('never replaces an omitted exclusion list with a partial picker selection', async () => {
	const { user, writes } = setup({
		route: saved,
		detailResponse: () =>
			jsonOk({
				conversation: { ...record, context: { repositories: [], working_notebook: null } },
			}),
		mcpResponse: () => jsonOk({ servers: [catalog], can_create: false }),
	});
	await screen.findByText('Persisted project findings');
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	await user.click(screen.getByRole('button', { name: 'Exclude from this chat' }));
	expect(await screen.findByText(/Could not update this chat/)).toBeVisible();
	expect(writes).toEqual([]);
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

it('shows a server re-enabled in another tab after the conversation refreshes on focus', async () => {
	let excluded = true;
	const { user, client } = setup({
		route: saved,
		detailResponse: () =>
			jsonOk({
				conversation: {
					...record,
					context_version: excluded ? 'before' : 'after',
					context: { ...record.context, excluded_mcp_servers: excluded ? [catalog.id] : [] },
				},
			}),
		mcpResponse: () =>
			jsonOk({
				can_create: false,
				servers: [{ ...catalog, excluded, tools: excluded ? [] : catalog.tools }],
			}),
	});
	await screen.findByText('Persisted project findings');
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	expect(screen.getByRole('button', { name: 'Include in this chat' })).toBeVisible();
	excluded = false;
	await refocusChat();
	const key = conversationKeys('user-1', 'sales').detail(record.id);
	await waitFor(() =>
		expect(client.getQueryData(key)).toMatchObject({ conversation: { context_version: 'after' } }),
	);
	expect(await screen.findByRole('button', { name: 'Exclude from this chat' })).toBeVisible();
});

it('pauses manual and post-save refreshes and edits until the account is verified', async () => {
	const identity = deferred<Response>();
	const patch = deferred<Response>();
	const me = vi.fn<() => Response | Promise<Response>>(() => jsonOk({ id: 'alice' }));
	const servers = vi.fn(() =>
		jsonOk({ can_create: true, servers: [{ ...catalog, can_manage: true }] }),
	);
	const { user, writes } = setup({
		route: saved,
		userResponse: me,
		mcpResponse: servers,
		patchResponse: () => patch.promise,
	});
	await screen.findByText('Persisted project findings');
	await openPicker(user);
	await user.click(await screen.findByRole('option', { name: /catalog/ }));
	const button = (name: string) => screen.getByRole('button', { name });
	const toggle = button('Exclude from this chat');
	await user.click(toggle);
	await waitFor(() => expect(writes).toHaveLength(1));
	me.mockReturnValueOnce(identity.promise);
	await refocusChat();
	await waitFor(() => expect(toggle).toBeDisabled());
	patch.resolve(jsonOk({ conversation: record }));
	await waitFor(() => expect(button('Close')).toBeEnabled());
	for (const control of [
		button('Refresh MCP servers'),
		button('Edit server'),
		button('Add server'),
		toggle,
	]) {
		expect(control).toBeDisabled();
		await user.click(control);
	}
	expect(servers).toHaveBeenCalledOnce();
	expect(writes).toHaveLength(1);
	identity.resolve(jsonOk({ id: 'alice' }));
	await waitFor(() => expect(button('Refresh MCP servers')).toBeEnabled());
	expect(button('Edit server')).toBeEnabled();
	expect(toggle).toBeEnabled();
	expect(servers).toHaveBeenCalledTimes(2);
});
