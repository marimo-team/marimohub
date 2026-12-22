import { CHAT_FILE_BYTES, ConversationSchema, messageText } from '@marimo-hub/core/chat';
import { describe, expect, it, vi } from 'vitest';
import { simulateReadableStream } from 'ai';
import type { LanguageModelV3StreamPart, LanguageModelV3StreamResult } from '@ai-sdk/provider';
import { UserId } from '@marimo-hub/core';

import type { Conversation, ConversationPermission } from '@marimo-hub/core/chat';
import type { ApiDeps } from '../context';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { chatAi, chatModel, hangingStream, textStream, toolCallStream } from '../testing/chat';
import { makeFakeCompute } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';

async function fixture(
	responses: LanguageModelV3StreamResult | LanguageModelV3StreamResult[],
	options: {
		bucket?: MemoryBucket;
		compute?: ApiDeps['compute'];
		userId?: UserId;
		ai?: Partial<NonNullable<ApiDeps['ai']>>;
	} = {},
) {
	const bucket = options.bucket ?? (await createInitializedBucket());
	const model = chatModel(...[responses].flat());
	const api = createTestApi({
		bucket,
		userId: options.userId,
		compute: options.compute,
		deps: chatAi(model, options.ai),
	});
	return { ...api, model };
}

async function createProject(request: ReturnType<typeof createTestApi>['request']) {
	const project = await expectOk(
		await request('POST', '/projects', { name: 'Sales', description: 'Sales analysis' }),
		'projects.create',
		201,
	);
	return project.id;
}

async function startConversation(
	request: ReturnType<typeof createTestApi>['request'],
	pid: string,
) {
	const { conversation } = await expectOk(
		await request('POST', `/projects/${pid}/conversations`, {}),
		'conversations.create',
	);
	return `/projects/${pid}/conversations/${conversation.id}`;
}

/** Parse an AI SDK UI message SSE body into its chunks. */
async function readChunks(response: Response): Promise<Record<string, unknown>[]> {
	expect(response.status).toBe(200);
	expect(response.headers.get('content-type')).toContain('text/event-stream');
	const text = await response.text();
	return text
		.split('\n\n')
		.filter((line) => line.startsWith('data: ') && !line.includes('[DONE]'))
		.map((line) => JSON.parse(line.slice('data: '.length)) as Record<string, unknown>);
}

/** Poll the saved record until `predicate` holds (the turn runs in the background). */
async function waitForRecord(
	request: ReturnType<typeof createTestApi>['request'],
	path: string,
	predicate: (conversation: Conversation) => boolean,
): Promise<Conversation> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const { conversation } = await expectOk(await request('GET', path), 'conversations.get');
		const record = ConversationSchema.parse(conversation);
		if (predicate(record)) return record;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error('The conversation never reached the expected state');
}

function openCard(conversation: Conversation): ConversationPermission | undefined {
	const part = conversation.messages.at(-1)?.parts.find((part) => part.type === 'data-permission');
	return part?.type === 'data-permission' ? part.data : undefined;
}

function permissionChunks(chunks: Record<string, unknown>[]): ConversationPermission[] {
	return chunks
		.filter((chunk) => chunk.type === 'data-permission')
		.map((chunk) => chunk.data as ConversationPermission);
}

describe('project conversations', () => {
	it('sets, changes and clears a private assistant rating across reads', async () => {
		const { request, bucket } = await fixture(textStream('answer'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const { conversation } = await expectOk(
			await request('POST', `${path}/messages`, { content: 'hello' }),
			'conversations.send',
		);
		const [user, assistant] = conversation.messages;
		const url = `${path}/messages/${assistant.id}/rating`;
		for (const body of [{}, { rating: 'sideways' }, { rating: 1 }])
			await expectError(await request('PUT', url, body), 422);
		await expectError(
			await request('PUT', `${path}/messages/missing/rating`, { rating: 'down' }),
			404,
		);
		const other = createTestApi({
			bucket,
			userId: UserId.parse('other'),
			deps: { ...chatAi(chatModel()), policy: { defaultRole: 'editor' } },
		});
		await expectError(await other.request('PUT', url, { rating: 'up' }), 404);
		await expectError(
			await request('PUT', `${path}/messages/${user.id}/rating`, { rating: 'up' }),
			404,
		);
		const disabled = createTestApi({
			bucket,
			deps: { ...chatAi(chatModel()), policy: { chatFeedback: false } },
		});
		await expectError(await disabled.request('PUT', url, { rating: 'up' }), 404);
		for (const rating of ['up', 'up', 'down', null]) {
			await expectOk(await request('PUT', url, { rating }), 'conversations.rateMessage');
			const saved = await expectOk(await request('GET', path), 'conversations.get');
			expect(saved.conversation.messages.at(-1)?.metadata.rating).toBe(rating ?? undefined);
		}
	});

	it('rejects a vote on an active reply while allowing feedback on a finished one', async () => {
		const { request } = await fixture([textStream('done'), hangingStream()]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const { conversation } = await expectOk(
			await request('POST', `${path}/messages`, { content: 'first' }),
			'conversations.send',
		);
		const stream = request('POST', `${path}/stream`, { content: 'next' });
		try {
			const active = await waitForRecord(request, path, (record) => Boolean(record.pending));
			await expectError(
				await request('PUT', `${path}/messages/${active.messages.at(-1)!.id}/rating`, {
					rating: 'down',
				}),
				409,
			);
			await expectOk(
				await request('PUT', `${path}/messages/${conversation.messages.at(-1)!.id}/rating`, {
					rating: 'up',
				}),
				'conversations.rateMessage',
			);
		} finally {
			await request('POST', `${path}/stop`);
			await readChunks(await stream);
		}
		expect(
			(await expectOk(await request('GET', path), 'conversations.get')).conversation.messages[1]
				.metadata.rating,
		).toBe('up');
	});

	it('is unavailable without a configured chat model', async () => {
		const bucket = await createInitializedBucket();
		const api = createTestApi({ bucket });
		const pid = await createProject(api.request);
		await expectError(await api.request('GET', `/projects/${pid}/conversations`), 404);
		const capabilities = await expectOk(await api.request('GET', '/capabilities'), 'capabilities');
		expect(capabilities.chat).toEqual({ available: false });
	});

	it('keeps conversations private to their owner and to human identities', async () => {
		const { request, bucket } = await fixture(textStream('hi'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const outsider = createTestApi({
			bucket,
			userId: UserId.parse('other'),
			deps: chatAi(chatModel()),
		});
		await expectError(await outsider.request('GET', `/projects/${pid}/conversations`), 404);
		const viewer = createTestApi({
			bucket,
			userId: UserId.parse('other'),
			deps: { ...chatAi(chatModel()), policy: { defaultRole: 'viewer' } },
		});
		await expectError(await viewer.request('GET', path), 404);
		await expectError(await viewer.request('DELETE', path), 404);
		await expectError(await viewer.request('POST', `${path}/messages`, { content: 'hello' }), 404);
		expect(
			(
				await expectOk(
					await viewer.request('GET', `/projects/${pid}/conversations`),
					'conversations.list',
				)
			).conversations,
		).toEqual([]);
		const machine = createTestApi({
			bucket,
			subject: { credential: { kind: 'service-account' } },
			deps: chatAi(chatModel()),
		});
		await expectError(await machine.request('GET', `/projects/${pid}/conversations`), 403);
	});

	it('lets no other user mutate, stop, answer, or re-attach to a private conversation', async () => {
		const { request, bucket } = await fixture([hangingStream(), textStream('x')]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const streaming = request('POST', `${path}/stream`, { content: 'long task' });
		await waitForRecord(request, path, (c) => Boolean(c.pending));
		const other = createTestApi({
			bucket,
			userId: UserId.parse('other'),
			deps: { ...chatAi(chatModel()), policy: { defaultRole: 'editor' } },
		});
		// An editor sees the project, but never another person's conversation.
		await expectError(await other.request('GET', path), 404);
		await expectError(await other.request('POST', `${path}/stop`), 404);
		await expectError(await other.request('GET', `${path}/stream`), 404);
		await expectError(
			await other.request('PATCH', path, { context: { working_notebook: null } }),
			404,
		);
		await expectError(await other.request('POST', `${path}/continuation/dismiss`), 404);
		await expectError(
			await other.request('POST', `${path}/permissions/${crypto.randomUUID()}`, {
				type: 'tool',
				decision: 'allow',
			}),
			404,
		);
		await expectError(
			await other.request('POST', `${path}/permissions/${crypto.randomUUID()}`, {
				type: 'skill_update',
				decision: 'approve',
				review_id: crypto.randomUUID(),
			}),
			404,
		);
		await expectError(await other.request('DELETE', path), 404);
		// The owner's turn is untouched by all of that.
		expect(
			(await expectOk(await request('GET', path), 'conversations.get')).conversation.pending,
		).toBeDefined();
		await expectOk(await request('POST', `${path}/stop`));
		await readChunks(await streaming);
	});

	it('closes stale consent answers and ignores unknown request ids', async () => {
		const { request } = await fixture([textStream('plain')]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		await expectOk(await request('POST', `${path}/messages`, { content: 'hello' }));
		expect(
			await expectOk(
				await request('POST', `${path}/permissions/${crypto.randomUUID()}`, {
					type: 'tool',
					decision: 'allow',
				}),
			),
		).toEqual({ accepted: false, reason: 'closed' });
		await expectError(
			await request('POST', `${path}/permissions/${crypto.randomUUID()}`, {
				type: 'tool',
				decision: 'maybe',
			}),
			422,
		);
	});

	it('accepts four same-named files, including one at the exact size limit', async () => {
		const { request } = await fixture(textStream('Ready'));
		const path = await startConversation(request, await createProject(request));
		const contents = [
			new Uint8Array(CHAT_FILE_BYTES).fill(42),
			Uint8Array.of(0),
			Uint8Array.of(128),
			Uint8Array.of(255),
		];
		const attachments = contents.map((bytes) => ({
			name: 'sample.csv',
			mediaType: 'text/csv',
			data: Buffer.from(bytes).toString('base64'),
		}));
		const { conversation } = await expectOk(
			await request('POST', `${path}/messages`, { content: '', attachments }),
			'conversations.send',
		);
		const files = conversation.messages[0].metadata.attachments!;
		expect(new Set(files.map((file) => file.id)).size).toBe(4);
		for (const [index, file] of files.entries()) {
			const response = await request('GET', `${path}/attachments/${file.id}`);
			expect(file.size).toBe(contents[index].byteLength);
			expect(Buffer.from(await response.arrayBuffer()).equals(contents[index])).toBe(true);
		}
	});

	it('rejects invalid batches before writing files or starting a model turn', async () => {
		const { request, model, bucket } = await fixture(textStream('Ready'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const valid = { name: 'sample.csv', mediaType: 'text/csv', data: 'YQ==' };
		const invalid = [
			[valid, valid, valid, valid, valid],
			[valid, { ...valid, data: '' }],
			[{ ...valid, data: '%%%=' }],
			[{ ...valid, data: Buffer.alloc(CHAT_FILE_BYTES + 1).toString('base64') }],
			[{ ...valid, mediaType: 'application/pdf' }],
			[{ ...valid, name: '   ' }],
			[{ ...valid, name: 'bad/file.csv' }],
			[{ ...valid, name: 'sales.csv\n' }],
			[{ ...valid, name: 'a'.repeat(181) }],
			[valid, { ...valid, name: 'plot.webp', mediaType: 'image/webp' }],
		];
		for (const attachments of invalid) {
			await expectError(await request('POST', `${path}/stream`, { content: '', attachments }), 422);
		}
		expect(model.doStreamCalls).toHaveLength(0);
		const { conversation } = await expectOk(await request('GET', path), 'conversations.get');
		expect(conversation.messages).toEqual([]);
		expect(conversation.pending).toBeUndefined();
		expect(
			(await bucket.list({ prefix: `projects/${pid}/conversations/` })).objects.filter((file) =>
				file.key.includes('/attachments/'),
			),
		).toEqual([]);
	});

	it('sends images to the model and keeps the original attachments private until deletion', async () => {
		const { request, model, bucket } = await fixture(textStream('Got the files'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const image = {
			name: 'plot.png',
			mediaType: 'image/png',
			data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t5kAAAAASUVORK5CYII=',
		};
		const csv = { name: 'data.csv', mediaType: 'text/csv', data: btoa('sales\n42') };
		await expectError(
			await request('POST', `${path}/messages`, {
				content: '',
				attachments: [{ ...image, data: csv.data }],
			}),
			422,
		);
		await readChunks(
			await request('POST', `${path}/stream`, { content: '', attachments: [csv, image] }),
		);
		const { conversation } = await expectOk(await request('GET', path), 'conversations.get');
		const files = conversation.messages[0].metadata.attachments!;
		expect(files.map((file) => file.name)).toEqual(['data.csv', 'plot.png']);
		expect(JSON.stringify(conversation)).not.toContain(image.data);
		const call = model.doStreamCalls[0];
		expect(call.prompt.find((message) => message.role === 'user')?.content).toEqual(
			expect.arrayContaining([expect.objectContaining({ type: 'file', mediaType: 'image/png' })]),
		);
		expect(call.tools?.map((tool) => tool.name)).toContain('load_chat_attachment');
		const url = `${path}/attachments/${files[0].id}`;
		const response = await request('GET', url);
		expect(await response.text()).toBe('sales\n42');
		const other = createTestApi({
			bucket,
			userId: UserId.parse('other'),
			deps: { ...chatAi(chatModel()), policy: { defaultRole: 'editor' } },
		});
		await expectError(await other.request('GET', url), 404);
		await expectOk(await request('DELETE', path));
		await expectError(await request('GET', url), 404);
		expect(
			(await bucket.list({ prefix: `projects/${pid}/conversations/` })).objects.some((file) =>
				file.key.includes('/attachments/'),
			),
		).toBe(false);
	});

	it('streams the reply, persists it, and never exposes provider credentials', async () => {
		const { request, model } = await fixture(textStream('Project overview'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const chunks = await readChunks(
			await request('POST', `${path}/stream`, { content: 'What is this project?' }),
		);
		expect(chunks.map((chunk) => chunk.type)).toEqual([
			'start',
			'message-metadata',
			'start-step',
			'text-start',
			'text-delta',
			'text-end',
			'finish-step',
			'finish',
		]);
		const saved = await expectOk(await request('GET', path), 'conversations.get');
		expect(saved.conversation.messages.map(messageText)).toEqual([
			'What is this project?',
			'Project overview',
		]);
		expect(saved.conversation.title).toBe('What is this project?');
		expect(saved.conversation.pending).toBeUndefined();
		expect(JSON.stringify(saved)).not.toContain('provider-secret');
		expect(model.doStreamCalls).toHaveLength(1);
		const call = model.doStreamCalls[0];
		expect(call.maxOutputTokens).toBe(8192);
		const prompt = JSON.stringify(call.prompt);
		expect(prompt).toContain('Sales analysis');
		expect(prompt).toContain('What is this project?');
		expect(prompt).not.toContain('provider-secret');
		expect(call.tools?.map((tool) => tool.name)).toContain('list_catalog');
		const list = await expectOk(
			await request('GET', `/projects/${pid}/conversations`),
			'conversations.list',
		);
		expect(list.conversations[0]).toMatchObject({ message_count: 2 });
		expect(list.conversations[0]).not.toHaveProperty('messages');
	});

	it('answers the blocking endpoint and refuses overlapping turns', async () => {
		const { request } = await fixture([textStream('First'), hangingStream(), textStream('Second')]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const result = await expectOk(
			await request('POST', `${path}/messages`, { content: 'hello' }),
			'conversations.send',
		);
		expect(messageText(result.conversation.messages.at(-1)!)).toBe('First');
		// Nothing was interrupted, so there is nothing to resume.
		await expectError(await request('POST', `${path}/resume`, {}), 409);
		const streaming = request('POST', `${path}/stream`, { content: 'long task' });
		await waitForRecord(request, path, (c) => Boolean(c.pending));
		await expectError(await request('POST', `${path}/messages`, { content: 'overlap' }), 409);
		await expectOk(await request('POST', `${path}/stop`));
		await readChunks(await streaming);
		const again = await expectOk(
			await request('POST', `${path}/messages`, { content: 'again' }),
			'conversations.send',
		);
		expect(messageText(again.conversation.messages.at(-1)!)).toBe('Second');
	});

	it('runs read-only tools without consent and records redacted previews', async () => {
		const { request, model } = await fixture([
			toolCallStream('list_catalog', { q: 'sales' }),
			textStream('Found nothing yet.'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const chunks = await readChunks(await request('POST', `${path}/stream`, { content: 'list' }));
		const types = chunks.map((chunk) => chunk.type);
		expect(types).toContain('tool-input-available');
		expect(types).toContain('tool-output-available');
		expect(types).not.toContain('data-permission');
		const saved = await expectOk(await request('GET', path), 'conversations.get');
		const assistant = saved.conversation.messages.at(-1)!;
		expect(assistant.parts.map((part) => part.type)).toEqual(['dynamic-tool', 'text']);
		const tool = assistant.parts[0];
		expect(tool).toMatchObject({ toolName: 'list_catalog', state: 'output-available' });
		expect((tool as { output?: unknown }).output).toBeTypeOf('string');
		// The model got the structured result; the second request carries the tool reply.
		expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('"projects"');
		expect(saved.conversation.continuation).toBeUndefined();
	});

	it.each([true, false])(
		'creates an approved notebook and opens its pane only when launched (launch=%s)',
		async (launch) => {
			const { request, model } = await fixture(
				[
					toolCallStream('create_notebook', {
						title: 'Revenue',
						code: 'import marimo as mo',
						launch,
					}),
					textStream('Created the notebook.'),
				],
				{ compute: makeFakeCompute() },
			);
			const pid = await createProject(request);
			const path = await startConversation(request, pid);
			const streaming = request('POST', `${path}/stream`, { content: 'make a notebook' });
			const cid = path.split('/').at(-1)!;
			const card = openCard(await waitForRecord(request, path, (c) => Boolean(openCard(c))));
			expect(card).toMatchObject({
				status: 'open',
				action: 'Create a notebook',
				can_remember: true,
			});
			expect(card!.details).toContainEqual({ label: 'Title', value: 'Revenue' });
			expect(card!.details).toContainEqual({ label: 'Code', value: 'import marimo as mo' });
			expect(
				await expectOk(
					await request('POST', `${path}/permissions/${card!.id}`, {
						type: 'tool',
						decision: 'allow',
					}),
				),
			).toEqual({ accepted: true });
			const chunks = await readChunks(await streaming);
			expect(permissionChunks(chunks).map((permission) => permission.status)).toEqual([
				'open',
				'allowed',
			]);
			expect(chunks.some((chunk) => chunk.type === 'data-working-notebook')).toBe(launch);
			const saved = await expectOk(await request('GET', path), 'conversations.get');
			expect(Boolean(saved.conversation.context.working_notebook)).toBe(launch);
			expect(saved.conversation.messages.at(-1)?.parts.map((part) => part.type)).toEqual([
				'dynamic-tool',
				'data-permission',
				'text',
			]);
			const notebooks = await expectOk(
				await request('GET', `/projects/${pid}/notebooks`),
				'notebooks.list',
			);
			expect(notebooks.items.map((item) => item.title)).toContain('Revenue');
			expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('notebook_id');
			expect(
				await expectOk(
					await request('POST', `${path}/permissions/${card!.id}`, {
						type: 'tool',
						decision: 'deny',
					}),
				),
			).toEqual({ accepted: false, reason: 'closed' });
			expect(cid).toBe(saved.conversation.id);
		},
	);

	it('leaves a stopped consent wait resumable without an uncertainty review', async () => {
		const { request } = await fixture([
			toolCallStream('create_notebook', { title: 'Later', code: 'import marimo' }),
			textStream('Resumed after the stop.'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const streaming = request('POST', `${path}/stream`, { content: 'make it' });
		await waitForRecord(request, path, (c) => Boolean(openCard(c)));
		await expectOk(await request('POST', `${path}/stop`));
		const chunks = await readChunks(await streaming);
		expect(permissionChunks(chunks).at(-1)?.status).toBe('cancelled');
		const stopped = await expectOk(await request('GET', path), 'conversations.get');
		// The call never ran, so nothing is uncertain: a plain pause, no acknowledgement needed.
		expect(stopped.conversation.continuation).toMatchObject({
			status: 'paused',
			reason: 'stopped',
			unresolved_calls: [],
		});
		const resumed = await expectOk(
			await request('POST', `${path}/resume`, {}),
			'conversations.resume',
		);
		expect(messageText(resumed.conversation.messages.at(-1)!)).toBe('Resumed after the stop.');
	});

	it('remembers "always" grants and lets the user revoke them', async () => {
		const { request } = await fixture([
			toolCallStream('create_notebook', { title: 'One', code: 'import marimo' }),
			textStream('Done one.'),
			toolCallStream('create_notebook', { title: 'Two', code: 'import marimo' }),
			textStream('Done two.'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const first = request('POST', `${path}/stream`, { content: 'one' });
		const rid = openCard(await waitForRecord(request, path, (c) => Boolean(openCard(c))))!.id;
		expect(
			await expectOk(
				await request('POST', `${path}/permissions/${rid}`, {
					type: 'skill_update',
					decision: 'approve',
					review_id: crypto.randomUUID(),
				}),
			),
		).toEqual({ accepted: false, reason: 'closed' });
		await expectOk(
			await request('POST', `${path}/permissions/${rid}`, { type: 'tool', decision: 'always' }),
		);
		expect(permissionChunks(await readChunks(await first)).at(-1)?.status).toBe('remembered');
		const grants = await expectOk(
			await request('GET', `/projects/${pid}/chat-permissions`),
			'chat-permissions.list',
		);
		expect(grants.grants.map((grant) => grant.scope_key)).toEqual(['tool:create_notebook']);
		const second = await readChunks(await request('POST', `${path}/stream`, { content: 'two' }));
		expect(permissionChunks(second).map((permission) => permission.status)).toEqual(['remembered']);
		expect(
			await expectOk(
				await request('DELETE', `/projects/${pid}/chat-permissions/${grants.grants[0].id}`),
			),
		).toEqual({ removed: true });
		expect(
			(
				await expectOk(
					await request('GET', `/projects/${pid}/chat-permissions`),
					'chat-permissions.list',
				)
			).grants,
		).toEqual([]);
	});

	it('skips consent-gated tools on non-interactive sends and tells the model', async () => {
		const { request, model } = await fixture([
			toolCallStream('create_notebook', { title: 'Nope', code: 'import marimo' }),
			textStream('I could not create it.'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const result = await expectOk(
			await request('POST', `${path}/messages`, { content: 'make it' }),
			'conversations.send',
		);
		const parts = result.conversation.messages.at(-1)!.parts;
		expect(parts.find((part) => part.type === 'data-permission')).toMatchObject({
			data: { status: 'unavailable' },
		});
		expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('cannot ask for permission');
		const notebooks = await expectOk(
			await request('GET', `/projects/${pid}/notebooks`),
			'notebooks.list',
		);
		expect(notebooks.items).toEqual([]);
	});

	it('accepts an ordinary denial without integration grants and continues the turn', async () => {
		const { request, bucket, model } = await fixture([
			toolCallStream('create_notebook', { title: 'Nope', code: 'import marimo' }),
			textStream('Understood, not creating it.'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const streaming = request('POST', `${path}/stream`, { content: 'make it' });
		const rid = openCard(await waitForRecord(request, path, (c) => Boolean(openCard(c))))!.id;
		const limited = createTestApi({
			bucket,
			deps: chatAi(model),
			subject: {
				credential: {
					kind: 'external-access-token',
					grant: { actions: ['project.read'], projects: '*' },
				},
			},
		});
		expect(
			await expectOk(
				await limited.request('POST', `${path}/permissions/${rid}`, {
					type: 'tool',
					decision: 'deny',
				}),
			),
		).toEqual({ accepted: true });
		const chunks = await readChunks(await streaming);
		expect(permissionChunks(chunks).at(-1)?.status).toBe('denied');
		const output = chunks.find((chunk) => chunk.type === 'tool-output-available');
		expect(String(output?.output)).toContain('denied');
		const saved = await expectOk(await request('GET', path), 'conversations.get');
		expect(messageText(saved.conversation.messages.at(-1)!)).toBe('Understood, not creating it.');
		expect(saved.conversation.continuation).toBeUndefined();
	});

	it('stops a running reply, keeps its partial text, and resumes the task', async () => {
		const cancelled = vi.fn();
		const { request, model } = await fixture([hangingStream(cancelled), textStream('Resumed.')]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const streaming = request('POST', `${path}/stream`, { content: 'long task' });
		await waitForRecord(
			request,
			path,
			(c) => Boolean(c.pending) && messageText(c.messages.at(-1)!) === 'Working',
		);
		expect(await expectOk(await request('POST', `${path}/stop`))).toEqual({ stopped: true });
		const chunks = await readChunks(await streaming);
		expect(chunks.at(-1)).toEqual({ type: 'error', errorText: 'The response was stopped.' });
		const stopped = await expectOk(await request('GET', path), 'conversations.get');
		expect(stopped.conversation.pending).toBeUndefined();
		expect(stopped.conversation.last_error).toBeUndefined();
		expect(stopped.conversation.continuation).toMatchObject({
			status: 'paused',
			reason: 'stopped',
		});
		expect(messageText(stopped.conversation.messages.at(-1)!)).toBe('Working');
		expect(await expectOk(await request('POST', `${path}/stop`))).toEqual({ stopped: false });
		const resumed = await expectOk(
			await request('POST', `${path}/resume`, {}),
			'conversations.resume',
		);
		expect(resumed.conversation.continuation).toBeUndefined();
		expect(messageText(resumed.conversation.messages.at(-1)!)).toBe('Resumed.');
		expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain(
			'Continue this original request: long task',
		);
		expect(cancelled).toHaveBeenCalled();
	});

	it('fences late stop and dismiss requests against the reply shown by the caller', async () => {
		const { request } = await fixture([hangingStream(), hangingStream()]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const start = async (body: { content: string } | { resume: true }) => {
			const stream = request('POST', `${path}/stream`, body);
			const active = await waitForRecord(
				request,
				path,
				(c) => Boolean(c.pending) && messageText(c.messages.at(-1)!) === 'Working',
			);
			return { stream, target: { expected_last_message_id: active.messages.at(-1)!.id } };
		};
		const first = await start({ content: 'Long task' });
		expect(await expectOk(await request('POST', `${path}/stop`, first.target))).toEqual({
			stopped: true,
		});
		await readChunks(await first.stream);
		const second = await start({ resume: true });
		try {
			expect(await expectOk(await request('POST', `${path}/stop`, first.target))).toEqual({
				stopped: false,
			});
		} finally {
			await request('POST', `${path}/stop`, second.target);
			await readChunks(await second.stream);
		}
		const dismiss = `${path}/continuation/dismiss`;
		await expectError(await request('POST', dismiss, first.target), 409);
		const saved = await expectOk(await request('GET', path), 'conversations.get');
		expect(saved.conversation.continuation?.reason).toBe('stopped');
		const dismissed = await expectOk(
			await request('POST', dismiss, second.target),
			'conversations.dismiss',
		);
		expect(dismissed.conversation.continuation).toBeUndefined();
	});

	it('re-attaches a reconnecting client to the running reply', async () => {
		const { request } = await fixture([hangingStream(), textStream('x')]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		expect((await request('GET', `${path}/stream`)).status).toBe(204);
		const streaming = request('POST', `${path}/stream`, { content: 'long task' });
		await waitForRecord(request, path, (c) => Boolean(c.pending));
		// Response headers arrive once the subscriber is attached; only then stop.
		const reconnect = await request('GET', `${path}/stream`);
		expect(reconnect.status).toBe(200);
		await expectOk(await request('POST', `${path}/stop`));
		const replay = await readChunks(reconnect);
		expect(replay.map((chunk) => chunk.type).slice(0, 3)).toEqual([
			'start',
			'message-metadata',
			'start-step',
		]);
		expect(replay.some((chunk) => chunk.type === 'text-delta' && chunk.delta === 'Working')).toBe(
			true,
		);
		expect(replay.at(-1)?.type).toBe('finish');
		await readChunks(await streaming);
	});

	it('masks provider failures, releases the claim, and lets the user retry', async () => {
		const { request } = await fixture([
			{
				stream: simulateReadableStream<LanguageModelV3StreamPart>({
					chunks: [{ type: 'error', error: new Error('secret-provider-key') }],
				}),
			},
			textStream('Recovered'),
		]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const failure = await expectError(
			await request('POST', `${path}/messages`, { content: 'hello' }),
			503,
		);
		expect(JSON.stringify(failure)).not.toContain('secret-provider-key');
		const failed = await expectOk(await request('GET', path), 'conversations.get');
		expect(failed.conversation.pending).toBeUndefined();
		expect(failed.conversation.last_error).toBeDefined();
		expect(failed.conversation.messages.map(messageText)).toEqual(['hello']);
		const result = await expectOk(
			await request('POST', `${path}/messages`, { content: 'retry' }),
			'conversations.send',
		);
		expect(messageText(result.conversation.messages.at(-1)!)).toBe('Recovered');
		expect(result.conversation.last_error).toBeUndefined();
	});

	it('aborts the turn when a blocking client disconnects', async () => {
		const cancelled = vi.fn();
		const { request, app } = await fixture([hangingStream(cancelled)]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		const controller = new AbortController();
		const pending = app.request(`/api/v1${path}/messages`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ content: 'hello' }),
			signal: controller.signal,
		});
		await waitForRecord(request, path, (c) => Boolean(c.pending));
		controller.abort();
		await expectError(await pending, 503);
		const saved = await expectOk(await request('GET', path), 'conversations.get');
		expect(saved.conversation.pending).toBeUndefined();
		expect(saved.conversation.continuation).toMatchObject({
			status: 'paused',
			reason: 'interrupted',
		});
	});

	it('manages the notebook pane and dismisses saved tasks', async () => {
		const { request } = await fixture([hangingStream()]);
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		await expectError(
			await request('PATCH', path, { context: { working_notebook: 'nb-0123456789abcdef' } }),
			404,
		);
		const notebook = await expectOk(
			await request('POST', `/projects/${pid}/notebooks`, {
				title: 'Pane',
				description: 'Pane notebook',
				code: 'import marimo as mo',
			}),
			'notebooks.create',
			201,
		);
		const updated = await expectOk(
			await request('PATCH', path, { context: { working_notebook: notebook.id } }),
			'conversations.update',
		);
		expect(updated.conversation.context.working_notebook).toBe(notebook.id);
		const cleared = await expectOk(
			await request('PATCH', path, { context: { working_notebook: null } }),
			'conversations.update',
		);
		expect(cleared.conversation.context.working_notebook).toBeNull();
		const streaming = request('POST', `${path}/stream`, { content: 'task' });
		await waitForRecord(request, path, (c) => Boolean(c.pending));
		await expectError(await request('POST', `${path}/continuation/dismiss`), 409);
		await expectOk(await request('POST', `${path}/stop`));
		await readChunks(await streaming);
		const dismissed = await expectOk(
			await request('POST', `${path}/continuation/dismiss`),
			'conversations.dismiss',
		);
		expect(dismissed.conversation.continuation).toBeUndefined();
		await expectOk(await request('DELETE', path));
		await expectError(await request('GET', path), 404);
	});

	it('rejects a turn whose request is malformed', async () => {
		const { request } = await fixture(textStream('x'));
		const pid = await createProject(request);
		const path = await startConversation(request, pid);
		await expectError(await request('POST', `${path}/stream`, { content: '' }), 422);
		await expectError(await request('POST', `${path}/stream`, { resume: true, extra: 1 }), 422);
		await expectError(
			await request('POST', `${path}/permissions/not-a-uuid`, { type: 'tool', decision: 'allow' }),
			422,
		);
		await expectError(
			await request('POST', `/projects/${pid}/conversations/not-a-ulid/messages`, { content: 'x' }),
			422,
		);
	});
});
