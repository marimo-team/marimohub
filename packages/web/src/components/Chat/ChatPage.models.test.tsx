import { expect, it, vi } from 'vitest';
import { conversationKeys } from '@/api/conversations';
import { screen, waitFor, within } from '@testing-library/react';
import { jsonError, jsonOk } from '@/test/render';
import {
	deferred,
	installChatPageHooks,
	refocusChat,
	replyChunks,
	uiStream,
	record,
	saved,
	setup,
	streamPath,
	textbox,
} from './ChatPage.testWorld';

installChatPageHooks();

const models = ['standard', 'fast'];
const picker = () => screen.findByRole('button', { name: /Chat model/ });

async function selectModel(user: ReturnType<typeof setup>['user'], name: string | RegExp) {
	await user.click(await picker());
	await user.click(await screen.findByRole('menuitemradio', { name }));
}

function heldReply(hold: Promise<void>) {
	return () => uiStream(replyChunks.slice(0, 3), { hold, rest: replyChunks.slice(3) });
}

it.each([{ options: undefined }, { options: [] }, { options: ['standard'] }])(
	'hides the picker without alternatives ($options)',
	async ({ options }) => {
		setup({ route: saved, models: options });
		await screen.findByText('Persisted project findings');
		expect(screen.queryByRole('button', { name: /Chat model/ })).toBeNull();
	},
);

it('starts on the default and keeps the model through first-message creation', async () => {
	const { user, writes } = setup({ models });
	expect(await picker()).toHaveTextContent('standard');
	await user.click(await picker());
	expect(screen.getByRole('menuitemradio', { name: /standard/, checked: true })).toBeVisible();
	await user.click(await screen.findByRole('menuitemradio', { name: 'fast', checked: false }));
	await user.click(await picker());
	expect(screen.getByRole('menuitemradio', { name: 'fast', checked: true })).toBeVisible();
	await user.keyboard('{Escape}');
	await user.type(textbox(), 'Compare trends{Enter}');
	await waitFor(() =>
		expect(writes).toContainEqual({
			path: streamPath,
			method: 'POST',
			body: { content: 'Compare trends', model: 'fast' },
		}),
	);
});

it('restores the saved model and lets the next message switch back to the default', async () => {
	const { user, writes } = setup({
		route: saved,
		models,
		detailResponse: () => jsonOk({ conversation: { ...record, model: 'fast' } }),
	});
	await screen.findByText('Persisted project findings');
	expect(await picker()).toHaveTextContent('fast');
	await selectModel(user, /standard/);
	await user.type(textbox(), 'Next{Enter}');
	await waitFor(() => expect(writes[0]?.body).toEqual({ content: 'Next', model: 'standard' }));
});

it('keeps a queued message on the model selected when it was queued', async () => {
	const hold = deferred<void>();
	const { user, writes } = setup({
		route: saved,
		models,
		streamResponse: heldReply(hold.promise),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'First{Enter}');
	await screen.findByRole('button', { name: 'Stop response' });
	await selectModel(user, 'fast');
	await user.type(textbox(), 'Second{Enter}');
	await selectModel(user, /standard/);
	expect(
		within(screen.getByRole('region', { name: 'Queued messages' })).getByText('fast'),
	).toBeVisible();
	hold.resolve();
	await waitFor(() => expect(writes[1]?.body).toEqual({ content: 'Second', model: 'fast' }));
});

it('uses the picker when resuming a task with a retired model', async () => {
	const { user, writes } = setup({
		route: saved,
		models,
		detailResponse: () =>
			jsonOk({
				conversation: {
					...record,
					model: 'retired',
					continuation: {
						status: 'paused',
						reason: 'stopped',
						task: 'Summarize',
						observations: [],
						unresolved_calls: [],
					},
				},
			}),
	});
	const resume = await screen.findByRole('button', { name: 'Continue task' });
	expect(await picker()).toHaveTextContent('standard');
	await selectModel(user, 'fast');
	await user.click(resume);
	await waitFor(() =>
		expect(writes[0]?.body).toEqual({ resume: true, model: 'fast', acknowledge_uncertain: false }),
	);
});

it('discards unsent changes on conversation switches and resets new chats', async () => {
	const { user } = setup({
		models: [...models, 'large'],
		conversations: [
			{ id: 'first', title: 'First chat' },
			{ id: 'second', title: 'Second chat' },
		],
		detailResponse: (id) =>
			jsonOk({
				conversation: {
					...record,
					id,
					model: id === 'first' ? 'fast' : 'large',
				},
			}),
	});
	await user.click(await screen.findByRole('button', { name: 'History' }));
	await user.click(await screen.findByRole('button', { name: /^First chat/ }));
	await user.click(await screen.findByRole('button', { name: 'Chat model: fast' }));
	await user.click(await screen.findByRole('menuitemradio', { name: /standard/ }));
	await user.click(screen.getByRole('button', { name: /^Second chat/ }));
	await screen.findByRole('button', { name: 'Chat model: large' });
	await user.click(screen.getByRole('button', { name: /^First chat/ }));
	await screen.findByRole('button', { name: 'Chat model: fast' });
	await user.click(screen.getByRole('button', { name: 'New chat' }));
	expect(await picker()).toHaveTextContent('standard');
});

it('retries a rejected queued message with its own model without changing a newer draft', async () => {
	const hold = deferred<void>();
	let attempt = 0;
	const { user, writes } = setup({
		route: saved,
		models,
		streamResponse: () => {
			attempt++;
			if (attempt === 2) return jsonError('CONFLICT', 'Already running', 409);
			return uiStream(replyChunks, { hold: hold.promise });
		},
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'First{Enter}');
	await screen.findByRole('button', { name: 'Stop response' });
	await selectModel(user, 'fast');
	await user.type(textbox(), 'Second{Enter}Third');
	await selectModel(user, /standard/);
	hold.resolve();
	await user.click(await screen.findByRole('button', { name: 'Retry message' }));
	await waitFor(() => expect(writes[2]?.body).toEqual({ content: 'Second', model: 'fast' }));
	expect(textbox()).toHaveValue('Third');
	expect(await picker()).toHaveTextContent('standard');
});

it.each(['send', 'resume'])('inherits another tab’s choice on an untouched %s', async (action) => {
	let model = 'standard';
	const { user, writes } = setup({
		route: saved,
		models,
		detailResponse: () =>
			jsonOk({
				conversation: {
					...record,
					model,
					continuation:
						action === 'resume'
							? {
									status: 'paused',
									reason: 'stopped',
									task: 'Summarize',
									observations: [],
									unresolved_calls: [],
								}
							: undefined,
				},
			}),
	});
	await screen.findByText('Persisted project findings');
	expect(await picker()).toHaveTextContent('standard');
	model = 'fast';
	if (action === 'resume')
		await user.click(await screen.findByRole('button', { name: 'Continue task' }));
	else await user.type(textbox(), 'Next{Enter}');
	await waitFor(() =>
		expect(writes[0]?.body).toEqual(
			action === 'resume' ? { resume: true, acknowledge_uncertain: false } : { content: 'Next' },
		),
	);
	await screen.findByRole('button', { name: 'Chat model: fast' });
});

it('keeps a newer model-only choice when a send fails before the turn is claimed', async () => {
	const response = deferred<Response>();
	const { user, writes } = setup({ route: saved, models, streamResponse: response.promise });
	await screen.findByText('Persisted project findings');
	await selectModel(user, 'fast');
	await user.type(textbox(), 'First{Enter}');
	await screen.findByRole('button', { name: 'Stop response' });
	await selectModel(user, /standard/);
	response.resolve(jsonError('CONFLICT', 'Already running', 409));
	await screen.findByRole('button', { name: 'Retry message' });
	expect(writes[0]?.body).toEqual({ content: 'First', model: 'fast' });
	expect(await picker()).toHaveTextContent('standard');
	expect(textbox()).toHaveValue('');
});

it('blocks an open delete confirmation while focus rechecks the account', async () => {
	const identity = deferred<Response>();
	const me = vi.fn<() => Response | Promise<Response>>(() => jsonOk({ id: 'alice' }));
	const { user, writes } = setup({ route: saved, userResponse: me });
	await screen.findByText('Persisted project findings');
	const composer = textbox();
	await user.click(screen.getByRole('button', { name: 'History' }));
	await user.click(
		await screen.findByRole('button', { name: 'Delete conversation Saved investigation' }),
	);
	const confirm = await screen.findByRole('button', { name: 'Delete' });
	me.mockReturnValueOnce(identity.promise);
	try {
		await refocusChat();
		await waitFor(() => expect(composer.closest('[inert]')).not.toBeNull());
		if (confirm.isConnected && !confirm.closest('[inert]')) await user.click(confirm);
		expect(writes).toEqual([]);
	} finally {
		identity.resolve(jsonOk({ id: 'alice' }));
	}
});

it('drops private state when focus reveals an account change', async () => {
	const identity = deferred<void>();
	let owner = 'alice';
	const { user, client, listRequests } = setup({
		route: saved,
		models,
		userResponse: async () => {
			if (owner === 'bob') await identity.promise;
			return jsonOk({ id: owner });
		},
		detailResponse: () =>
			owner === 'alice'
				? jsonOk({ conversation: { ...record, model: 'fast' } })
				: jsonError('NOT_FOUND', 'Conversation not found', 404),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Private draft');
	expect(await picker()).toHaveTextContent('fast');
	const alice = conversationKeys('alice', 'sales');
	const bob = conversationKeys('bob', 'sales');
	expect(client.getQueryData(alice.detail(record.id))).toBeDefined();
	expect(client.getQueryData(bob.detail(record.id))).toBeUndefined();
	owner = 'bob';
	await refocusChat();
	await waitFor(() => expect(textbox().closest('[inert]')).not.toBeNull());
	expect(listRequests()).toBe(1);
	expect(client.getQueryState(alice.detail(record.id))?.status).toBe('success');
	identity.resolve();
	await waitFor(() => expect(client.getQueryState(bob.detail(record.id))?.status).toBe('error'));
	expect(screen.queryByText('Persisted project findings')).toBeNull();
	expect(textbox()).toHaveValue('');
	expect(await picker()).toHaveTextContent('standard');
	await waitFor(() => expect(client.getQueryData(alice.detail(record.id))).toBeUndefined());
	await user.click(screen.getByRole('button', { name: 'Leave chat' }));
	await user.click(screen.getByRole('button', { name: 'Return to chat' }));
	await screen.findByRole('button', { name: 'History' });
	expect(screen.getByTestId('location')).not.toHaveTextContent('conversation=');
});

it('permits manual recovery of a failed first draft without discarding a newer model', async () => {
	const creation = deferred<Response>();
	const { user, writes } = setup({ models, createResponse: creation.promise });
	await selectModel(user, 'fast');
	await user.type(textbox(), 'First{Enter}');
	await waitFor(() => expect(writes).toHaveLength(1));
	await selectModel(user, /standard/);
	creation.resolve(jsonError('INTERNAL_ERROR', 'Creation failed'));
	await user.click(await screen.findByRole('button', { name: 'Restore draft' }));
	expect(textbox()).toHaveValue('First');
	expect(await picker()).toHaveTextContent('standard');
});

it('blocks private refresh and interaction after a failed account check until retry succeeds', async () => {
	const me = vi.fn(() => jsonOk({ id: 'alice' }));
	const details = vi.fn(() => jsonOk({ conversation: record }));
	const { user, listRequests } = setup({
		route: saved,
		models,
		userResponse: me,
		detailResponse: details,
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Unsent');
	me.mockReturnValueOnce(jsonError('INTERNAL_ERROR', 'Unavailable', 503));
	await refocusChat();
	await screen.findByRole('alert');
	expect(screen.queryByRole('textbox')).toBeNull();
	expect(screen.queryByText('Persisted project findings')).toBeNull();
	expect(listRequests()).toBe(1);
	expect(details).toHaveBeenCalledOnce();
	await user.click(screen.getByRole('button', { name: 'Retry' }));
	await waitFor(() => expect(textbox()).toHaveValue('Unsent'));
	await waitFor(() => expect(listRequests()).toBe(2));
	expect(details).toHaveBeenCalledTimes(2);
	expect(me).toHaveBeenCalledTimes(3);
});

it('keeps a live stream, draft and open picker across same-user account validation', async () => {
	const identity = deferred<Response>();
	const hold = deferred<void>();
	const me = vi.fn<() => Response | Promise<Response>>(() => jsonOk({ id: 'alice' }));
	const { user, writes, listRequests } = setup({
		route: saved,
		models,
		userResponse: me,
		streamResponse: heldReply(hold.promise),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'First{Enter}');
	await screen.findByText('Live project answer');
	await user.type(textbox(), 'Unsent');
	await user.click(await picker());
	await screen.findByRole('menuitemradio', { name: 'fast' });
	me.mockReturnValueOnce(identity.promise);
	try {
		await refocusChat();
		await waitFor(() =>
			expect(screen.getByText('Live project answer').closest('[inert]')).not.toBeNull(),
		);
		expect(listRequests()).toBe(1);
		identity.resolve(jsonOk({ id: 'alice' }));
		await waitFor(() =>
			expect(screen.getByText('Live project answer').closest('[inert]')).toBeNull(),
		);
		await screen.findByRole('menuitemradio', { name: 'fast' });
		await user.keyboard('{Escape}');
		expect(textbox()).toHaveValue('Unsent');
		expect(screen.getByText('Live project answer')).toBeVisible();
		expect(screen.getByRole('button', { name: 'Stop response' })).toBeVisible();
		expect(writes).toHaveLength(1);
		expect(me).toHaveBeenCalledTimes(2);
		await waitFor(() => expect(listRequests()).toBe(2));
	} finally {
		hold.resolve();
	}
});

it('refreshes a freshly created conversation when reopened after another tab switched models', async () => {
	let model = 'standard';
	const { user, writes } = setup({
		models,
		detailResponse: () => jsonOk({ conversation: { ...record, model } }),
	});
	await picker();
	await user.type(textbox(), 'First{Enter}');
	await waitFor(() => expect(writes).toHaveLength(2));
	await screen.findByText('Persisted project findings');
	await user.click(screen.getByRole('button', { name: 'Leave chat' }));
	model = 'fast';
	await user.click(screen.getByRole('button', { name: 'Return to chat' }));
	await screen.findByRole('button', { name: 'Chat model: fast' });
});

it('uses the remote pending model after a local turn and queues without a stale override', async () => {
	const hold = deferred<void>();
	let pending = false;
	const { user, writes } = setup({
		route: saved,
		models,
		detailResponse: (id) =>
			jsonOk({
				conversation: {
					...record,
					id,
					model: id === record.id && !pending ? 'fast' : 'standard',
					pending: pending ? { id: 'remote', expires_at: '2099-01-01T00:00:00Z' } : undefined,
				},
			}),
		reconnectResponse: heldReply(hold.promise),
	});
	await screen.findByText('Persisted project findings');
	await selectModel(user, 'fast');
	await user.type(textbox(), 'First{Enter}');
	await waitFor(() => expect(writes[0]?.body).toEqual({ content: 'First', model: 'fast' }));
	await user.click(screen.getByRole('button', { name: 'Switch conversation' }));
	await user.click(await screen.findByRole('button', { name: 'History' }));
	pending = true;
	await user.click(await screen.findByRole('button', { name: /^Saved investigation/ }));
	await screen.findByRole('button', { name: 'Stop response' });
	expect(await picker()).toHaveTextContent('standard');
	await user.type(textbox(), 'Queued{Enter}');
	await screen.findByRole('region', { name: 'Queued messages' });
	pending = false;
	hold.resolve();
	await waitFor(() => expect(writes[1]?.body).toEqual({ content: 'Queued' }));
});

it('updates the saved selection on a fast same-user refocus without another interaction', async () => {
	let model = 'standard';
	const { listRequests } = setup({
		route: saved,
		models,
		detailResponse: () => jsonOk({ conversation: { ...record, model } }),
	});
	await screen.findByText('Persisted project findings');
	expect(await picker()).toHaveTextContent('standard');
	model = 'fast';
	await refocusChat();
	await screen.findByRole('button', { name: 'Chat model: fast' });
	expect(listRequests()).toBe(2);
});

it('holds a queued message when the stream finishes during account validation', async () => {
	const identity = deferred<Response>();
	const hold = deferred<void>();
	const me = vi.fn<() => Response | Promise<Response>>(() => jsonOk({ id: 'alice' }));
	const { user, writes, listRequests, client } = setup({
		route: saved,
		models,
		userResponse: me,
		streamResponse: heldReply(hold.promise),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'First{Enter}');
	await screen.findByText('Live project answer');
	await user.type(textbox(), 'Second{Enter}');
	await screen.findByRole('region', { name: 'Queued messages' });
	me.mockReturnValueOnce(identity.promise);
	await refocusChat();
	await waitFor(() => expect(textbox().closest('[inert]')).not.toBeNull());
	hold.resolve();
	await waitFor(() =>
		expect(client.getQueryState(conversationKeys('alice', 'sales').list)?.isInvalidated).toBe(true),
	);
	expect(writes).toHaveLength(1);
	expect(listRequests()).toBe(1);
	identity.resolve(jsonOk({ id: 'alice' }));
	await waitFor(() => expect(writes[1]?.body).toEqual({ content: 'Second' }));
});
