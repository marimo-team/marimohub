import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { UserId } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import { DefaultChatTransport } from 'ai';
import type { UIMessageChunk } from 'ai';
import {
	ConversationPermissionSchema,
	ConversationSchema,
	messageText,
} from '@marimo-hub/core/chat';
import { executeTurn, reconnectTurn, stopConversation } from '../../src/chat/operations';
import { expectOk } from '../../src/testing';
import type { Call } from './fixture';
import { setup } from './fixture';
import { pin } from './runtime';

const url = 'https://weather.invalid/mcp';
const projectRule = 'Use only synthetic counters';
const skill = 'Increment the fixture by one';
const script: Call[] = [
	['read', { filePath: 'example.py' }],
	['edit', { filePath: 'example.py', oldString: 'count = 1', newString: 'count = 2' }],
	['hub_load_agent_skill', { name: 'counter' }],
	['hub_list_catalog', {}],
	['hub_mcp__weather__forecast', {}],
	['hub_create_notebook', { title: 'Unapproved', code: 'import marimo' }],
];
const answer = 'Edited the private copy. No notebook published.';

function permission(chunk: UIMessageChunk) {
	if (chunk.type === 'error') throw new Error(chunk.errorText);
	if (chunk.type !== 'data-permission') return;
	const card = ConversationPermissionSchema.parse(chunk.data);
	expect(chunk.id).toBe(card.id);
	return card;
}

it('handles Chat HTTP approvals and the answer on the reconnected stream', async () => {
	const actualFetch = globalThis.fetch;
	const calls: string[] = [];
	using _remote = vi.spyOn(globalThis, 'fetch').mockImplementation(async (address, init) => {
		if (String(address) !== url) {
			if (new URL(String(address)).hostname !== '127.0.0.1')
				throw new Error('Unexpected destination');
			return actualFetch(address, init);
		}
		if (init?.method === 'GET') return new Response(null, { status: 405 });
		const { id, method, params } = JSON.parse(String(init?.body));
		let result;
		switch (method) {
			case 'initialize':
				result = {
					protocolVersion: params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'weather', version: '1' },
				};
				break;
			case 'notifications/initialized':
				return new Response(null, { status: 202 });
			case 'tools/list':
				result = {
					tools: [
						{
							name: 'forecast',
							annotations: { readOnlyHint: true },
							inputSchema: { type: 'object', properties: {} },
						},
					],
				};
				break;
			case 'tools/call':
				calls.push(params.name);
				result = { content: [{ type: 'text', text: 'Sunny' }] };
				break;
			default:
				throw new Error('Unexpected method');
		}
		return Response.json({ jsonrpc: '2.0', id, result });
	});

	const { input, integrations, inspect, requests, upstream, app, request } = await setup({
		script,
		answer,
		weatherUrl: url,
	});
	const { pid, cid: chatId } = input;
	inspect.mockImplementationOnce(async (repo, messages) => {
		expect(await readFile(`${repo}/example.py`, 'utf8')).toBe('count = 2\n');
		expect(JSON.stringify(messages)).toContain('count = 1');
	});
	await expect(
		reconnectTurn({
			...input,
			principal: { ...input.principal, id: UserId.parse('user_01HXY00000000000000000001') },
		}),
	).rejects.toThrow(/not found|forbidden|permission/i);
	await integrations.create(
		pid,
		{
			kind: 'agent_context',
			name: 'project',
			config: { instructions: projectRule, skills: [{ name: 'counter', content: skill }] },
		},
		ACTOR,
	);
	const path = `/projects/${pid}/conversations/${chatId}`;
	const api = `/api/v1${path}/stream`;
	const transport = new DefaultChatTransport({
		api,
		prepareSendMessagesRequest: ({ body }) => ({ api, body: body ?? {} }),
		prepareReconnectToStreamRequest: () => ({ api }),
		fetch: async (address, init) => app.request(String(address), init),
	});
	const client = new AbortController();
	const original = await transport.sendMessages({
		trigger: 'submit-message',
		chatId,
		messageId: undefined,
		messages: [],
		body: { content: 'Increment example.py' },
		abortSignal: client.signal,
	});
	let pendingId: string | undefined;
	const activity: string[] = [];
	let text = '';
	let finished = false;
	const cards = [];
	try {
		for await (const chunk of original) {
			const pending = permission(chunk);
			if (!pending) continue;
			expect(pending.status).toBe('open');
			pendingId = pending.id;
			client.abort();
			break;
		}
		expect(pendingId).toBeDefined();
		const replay = await transport.reconnectToStream({ chatId });
		if (!replay) throw new Error('No running turn to reconnect');
		for await (const chunk of replay) {
			if (chunk.type === 'tool-input-available') activity.push(chunk.toolName);
			if (chunk.type === 'text-delta') text += chunk.delta;
			finished = chunk.type === 'finish';
			const card = permission(chunk);
			if (!card) continue;
			cards.push(card);
			if (card.status !== 'open') continue;
			const forecast = card.id === pendingId;
			if (forecast) {
				expect(card.action).toBe('Run a tool on weather');
				expect(card.details).toContainEqual({ label: 'Destination', value: url });
			} else {
				expect(card.action).toBe('Create a notebook');
			}
			const decision = forecast ? 'allow' : 'deny';
			console.log('Approval', card.action, decision);
			expect(
				await expectOk(
					await request('POST', `${path}/permissions/${card.id}`, { decision }),
					'conversations.permissions.decide',
				),
			).toEqual({ accepted: true });
		}
	} finally {
		if (!finished) await request('POST', `${path}/stop`);
	}
	expect(finished).toBe(true);
	expect(text).toBe(answer);
	console.log('Replayed activity', activity);
	expect(activity).toEqual(script.map(([tool]) => tool.replace(/^hub_/, '')));
	expect(cards).toMatchObject([
		{ id: pendingId, status: 'open' },
		{ id: pendingId, status: 'allowed' },
		{ action: 'Create a notebook', status: 'open' },
		{ action: 'Create a notebook', status: 'denied' },
	]);
	expect(cards[2].id).not.toBe(pendingId);
	expect(cards[3].id).toBe(cards[2].id);
	expect(await transport.reconnectToStream({ chatId })).toBeNull();
	expect(calls).toEqual(['forecast']);
	expect(inspect).toHaveBeenCalledOnce();
	expect(requests).toHaveLength(script.length + 1);
	expect(requests[0]).toContain('Increment example.py');
	expect(requests[0]).toContain(pin.ref);
	expect(JSON.parse(requests[0]).tools).not.toContainEqual(
		expect.objectContaining({ function: expect.objectContaining({ name: 'bash' }) }),
	);
	expect(requests[1]).toContain('count = 1');
	expect(requests.at(-1)).toContain('Counter demo');
	expect(requests[0]).toContain(projectRule);
	expect(requests.at(-1)).toContain(skill);
	expect(requests.at(-1)).toContain('Sunny');
	expect(requests.at(-1)).toContain('denied');
	// Replay closes before the conversation service finishes saving the turn.
	await expect
		.poll(async () => {
			const saved = await expectOk(await request('GET', path), 'conversations.get');
			const { pending, messages } = ConversationSchema.parse(saved.conversation);
			if (pending) return;
			const last = messages.at(-1)!;
			return {
				text: messageText(last),
				permissions: last.parts
					.filter((p) => p.type === 'data-permission')
					.map((p) => p.data.status),
			};
		})
		.toEqual({ text: answer, permissions: ['allowed', 'denied'] });
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
	for (const [request] of upstream.mock.calls)
		expect(request.headers.get('authorization')).toBe('Bearer provider-secret');
	for (const payload of requests)
		expect(JSON.parse(payload)).toMatchObject({ model: 'configured-model', max_tokens: 8192 });
});

it('refuses unprompted writes and cancels stalled inference', async () => {
	const { input, adapter, upstream, onAbort, finished } = await setup();
	const run = adapter.run;
	adapter.run = async (request, host) => {
		const direct = await request.tools.create_notebook.execute(
			{ title: 'No card', code: 'import marimo' },
			'direct',
		);
		expect(direct).toMatchObject({ permission: 'unavailable' });
		return run(request, host);
	};
	const ready = Promise.withResolvers<void>();
	const upstreamAbort = vi.fn();
	upstream.mockImplementationOnce(async (request) => {
		await request.text();
		return new Response(
			new ReadableStream({
				start(controller) {
					request.signal.addEventListener(
						'abort',
						() => {
							upstreamAbort();
							controller.close();
						},
						{ once: true },
					);
					ready.resolve();
				},
			}),
			{ headers: { 'content-type': 'text/event-stream' } },
		);
	});
	const pending = executeTurn(input);
	const rejection = expect(pending).rejects.toThrow(/stopped/i);
	await Promise.race([ready.promise, pending]);
	await stopConversation(input);
	await rejection;
	await finished;
	expect(onAbort).toHaveBeenCalledWith(true);
	expect(upstreamAbort).toHaveBeenCalledOnce();
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
});
