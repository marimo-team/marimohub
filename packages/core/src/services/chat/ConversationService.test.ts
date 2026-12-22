import { describe, expect, it, vi } from 'vitest';
import { NotebookId, ProjectId, UserId } from '../../ids';
import { paths } from '../../paths';
import { MemoryBucket } from '../../testing/MemoryBucket';
import {
	ConflictError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
	ValidationError,
} from '../../errors';
import { contextVersion, ChatTurnStoppedError, ConversationService } from './ConversationService';
import type { CompleteTurn, TurnContext } from './ConversationService';
import { CHAT_LIMITS, messageText } from './schema';
import type { ChatRepository, ConversationMessagePart, ConversationPermission } from './schema';

const pid = ProjectId.parse('proj-0000000000000000');
const alice = UserId.parse('alice');
const bob = UserId.parse('bob');

const text = (value: string): ConversationMessagePart => ({ type: 'text', text: value });
const answer =
	(value: string): CompleteTurn =>
	async () => [text(value)];

function permission(
	toolCallId: string,
	overrides: Partial<ConversationPermission> = {},
): ConversationPermission {
	return {
		id: crypto.randomUUID(),
		tool_call_id: toolCallId,
		kind: 'tool',
		action: 'Create a notebook',
		details: [],
		scope: { key: 'tool:create_notebook', label: 'creating notebooks' },
		can_remember: true,
		status: 'open',
		expires_at: new Date(Date.now() + 60_000).toISOString(),
		...overrides,
	};
}

/** A turn that waits until the test releases it, exposing its context. */
function heldTurn() {
	const entered = Promise.withResolvers<TurnContext>();
	const release = Promise.withResolvers<readonly ConversationMessagePart[]>();
	const complete: CompleteTurn = async (_messages, turn) => {
		entered.resolve(turn);
		return release.promise;
	};
	return { complete, entered: entered.promise, release };
}

describe('ConversationService', () => {
	it('fences concurrent collection replacements inside the CAS retry', async () => {
		const service = new ConversationService(new MemoryBucket());
		const notebook = NotebookId.create();
		const initial = await service.create(pid, alice, undefined, { working_notebook: notebook });
		const version = await contextVersion(initial);
		const replace = (id: string) =>
			service.updateContext(pid, alice, initial.id, { excluded_mcp_servers: [id] }, version);
		const results = await Promise.allSettled([
			replace('intg-0000000000000001'),
			replace('intg-0000000000000002'),
		]);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.find((result) => result.status === 'rejected')?.reason).toBeInstanceOf(
			ConflictError,
		);
		const saved = await service.get(pid, alice, initial.id);
		expect(saved.working_notebook).toBe(notebook);
		expect(saved.excluded_mcp_servers).toHaveLength(1);
		await expect(
			service.updateContext(pid, bob, initial.id, { excluded_mcp_servers: [] }, version),
		).rejects.toThrow(NotFoundError);
	});
	it.each(['before write', 'after write'])(
		'cleans staged files after a storage error %s and allows a retry',
		async (failure) => {
			const bucket = new MemoryBucket();
			const service = new ConversationService(bucket);
			const { id } = await service.create(pid, alice);
			const prefix = paths.conversationAttachments(pid, alice, id);
			const put = bucket.put.bind(bucket);
			let writes = 0;
			const fault = vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
				if (key.startsWith(prefix) && ++writes === 2) {
					if (failure === 'after write') await put(key, bytes, options);
					throw new Error('Storage disconnected');
				}
				return put(key, bytes, options);
			});
			const file = { name: 'first.csv', mediaType: 'text/csv' as const, data: 'YQ==' };
			const options = { attachments: [file, { ...file, name: 'second.csv' }] };
			await expect(
				service.send(pid, alice, id, 'Read both', answer('Ready'), options),
			).rejects.toThrow('Storage disconnected');
			expect((await service.get(pid, alice, id)).messages).toEqual([]);
			expect((await bucket.list({ prefix })).objects).toHaveLength(0);
			fault.mockRestore();
			await service.send(pid, alice, id, 'Read both', answer('Ready'), options);
			expect((await bucket.list({ prefix })).objects).toHaveLength(2);
		},
	);

	it('starts the turn lease after slow attachment uploads', async () => {
		const bucket = new MemoryBucket();
		let now = Date.now();
		const service = new ConversationService(bucket, () => now, { leaseDurationMs: 60_000 });
		const { id } = await service.create(pid, alice);
		const prefix = paths.conversationAttachments(pid, alice, id);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			if (key.startsWith(prefix)) now += 65_000;
			return put(key, bytes, options);
		});
		const saved = await service.send(pid, alice, id, 'Analyze', answer('Ready'), {
			attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: 'YQ==' }],
		});
		expect(messageText(saved.messages.at(-1)!)).toBe('Ready');
	});

	it('retains readable attachments when the conversation claim was saved but its acknowledgement was lost', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const key = paths.conversation(pid, alice, id);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (target, bytes, options) => {
			const saved = await put(target, bytes, options);
			if (target === key) throw new Error('Lost claim acknowledgement');
			return saved;
		});
		await expect(
			service.send(pid, alice, id, '', answer('Ready'), {
				attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: 'YQ==' }],
			}),
		).rejects.toThrow('Lost claim acknowledgement');
		const saved = await service.get(pid, alice, id);
		expect(saved.pending).toBeDefined();
		const file = saved.messages[0].metadata.attachments![0];
		expect((await service.attachment(pid, alice, id, file.id)).bytes).toEqual(Uint8Array.of(97));
	});

	it('preserves an export receipt, rating and attachment when feedback lands during staging', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const first = await service.send(pid, alice, id, 'first', answer('done'));
		const messageId = first.messages.at(-1)!.id;
		const target = { messageId, traceId: 'a'.repeat(32), destinationId: 'weave', revision: '1' };
		const prefix = paths.conversationAttachments(pid, alice, id);
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			if (key.startsWith(prefix)) {
				await service.recordTraceExport(pid, alice, id, target);
				await service.rateMessage(pid, alice, id, messageId, 'up');
			}
			return put(key, bytes, options);
		});
		const saved = await service.send(pid, alice, id, 'next', answer('ready'), {
			attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: 'YQ==' }],
		});
		expect(saved.messages[1].metadata.rating).toBe('up');
		const file = saved.messages[2].metadata.attachments![0];
		expect((await service.attachment(pid, alice, id, file.id)).bytes).toEqual(Uint8Array.of(97));
		expect((await service.rateMessage(pid, alice, id, messageId, 'down')).targets).toEqual([
			target,
		]);
	});

	it('skips export registration after an empty stopped reply is removed', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		let messageId = '';
		await expect(
			service.send(pid, alice, id, 'stop', async (_messages, turn) => {
				messageId = turn.assistantMessageId;
				throw new ChatTurnStoppedError();
			}),
		).rejects.toThrow(ChatTurnStoppedError);
		const put = vi.spyOn(bucket, 'put');
		await expect(
			service.recordTraceExport(pid, alice, id, {
				messageId,
				traceId: 'a'.repeat(32),
				destinationId: 'weave',
				revision: '1',
			}),
		).resolves.toBeUndefined();
		expect(put).not.toHaveBeenCalled();
	});

	it('keeps only the winning upload when two sends claim the same conversation', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const prefix = paths.conversationAttachments(pid, alice, id);
		const staged = Promise.withResolvers<void>();
		const put = bucket.put.bind(bucket);
		let count = 0;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			const result = await put(key, bytes, options);
			if (key.startsWith(prefix)) {
				if (++count === 2) staged.resolve();
				await staged.promise;
			}
			return result;
		});
		const results = await Promise.allSettled(
			['a', 'b'].map((value) =>
				service.send(pid, alice, id, value, answer('Ready'), {
					attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: btoa(value) }],
				}),
			),
		);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.find((result) => result.status === 'rejected')?.reason).toBeInstanceOf(
			ConflictError,
		);
		const [message] = (await service.get(pid, alice, id)).messages;
		const file = message.metadata.attachments![0];
		expect((await bucket.list({ prefix })).objects.map((obj) => obj.key)).toEqual([
			prefix + file.id,
		]);
		expect(
			new TextDecoder().decode((await service.attachment(pid, alice, id, file.id)).bytes),
		).toBe(messageText(message));
	});

	it('isolates owners and projects', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		await expect(service.get(pid, bob, created.id)).rejects.toBeInstanceOf(NotFoundError);
		await expect(
			service.get(ProjectId.parse('proj-1111111111111111'), alice, created.id),
		).rejects.toBeInstanceOf(NotFoundError);
		expect(await service.list(pid, bob)).toEqual([]);
		expect((await service.list(pid, alice)).map((entry) => entry.id)).toEqual([created.id]);
		await expect(service.get(pid, alice, 'not-a-ulid')).rejects.toBeInstanceOf(NotFoundError);
	});

	it.each(['Quarterly sales review', 'New conversation'])(
		'keeps an explicit conversation title after the first turn (%s)',
		async (title) => {
			const service = new ConversationService(new MemoryBucket());
			const created = await service.create(pid, alice, title);
			await service.send(pid, alice, created.id, 'Summarize sales', answer('Done'));
			expect((await service.list(pid, alice))[0]?.title).toBe(title);
		},
	);

	it('keeps automatic titles valid Unicode when an emoji crosses the length limit', async () => {
		const service = new ConversationService(new MemoryBucket());
		const { id } = await service.create(pid, alice);
		const message = `${'a'.repeat(119)}📈 Forecast`;
		await service.send(pid, alice, id, message, answer('Done'));
		const [summary] = await service.list(pid, alice);
		expect(summary.title.length).toBeLessThanOrEqual(120);
		expect(summary.title.isWellFormed()).toBe(true);
	});

	it('does not copy attachment names into automatic titles or summaries', async () => {
		const service = new ConversationService(new MemoryBucket());
		const { id } = await service.create(pid, alice);
		const file = { name: 'Ada-private-payroll.csv', mediaType: 'text/csv' as const, data: 'YQ==' };
		const saved = await service.send(pid, alice, id, '', answer('Done'), { attachments: [file] });
		expect(saved.messages[0].metadata.attachments?.[0].name).toBe(file.name);
		expect(saved.title).not.toContain('payroll');
		expect(JSON.stringify(await service.list(pid, alice))).not.toContain('payroll');
	});

	it('titles a conversation from its first message and summarizes it in listings', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		expect(created.title).toBe('New conversation');
		const saved = await service.send(pid, alice, created.id, '  Summarize sales  ', answer('Done'));
		expect(saved.title).toBe('Summarize sales');
		expect(saved.messages.map(messageText)).toEqual(['Summarize sales', 'Done']);
		expect(saved.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
		expect(saved.pending).toBeUndefined();
		expect(saved.continuation).toBeUndefined();
		const [summary] = await service.list(pid, alice);
		expect(summary).toMatchObject({ id: created.id, title: 'Summarize sales', message_count: 2 });
		expect(summary).not.toHaveProperty('messages');
	});

	it('refuses a second turn while one is claimed and persists the finished turn', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'hello', held.complete);
		const context = await held.entered;
		await expect(
			service.send(pid, alice, created.id, 'second', answer('x')),
		).rejects.toBeInstanceOf(ConflictError);
		await expect(service.delete(pid, alice, created.id)).rejects.toBeInstanceOf(ConflictError);
		const claimed = await service.get(pid, alice, created.id);
		expect(claimed.pending).toBeDefined();
		expect(claimed.continuation?.status).toBe('running');
		expect(claimed.messages.at(-1)).toMatchObject({ id: context.assistantMessageId, parts: [] });
		held.release.resolve([text('first answer')]);
		await turn;
		const saved = await new ConversationService(bucket).get(pid, alice, created.id);
		expect(saved.messages.map(messageText)).toEqual(['hello', 'first answer']);
		expect(saved.pending).toBeUndefined();
	});

	it('persists streamed parts during the turn in order, including consent cards', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'make a notebook', held.complete);
		const context = await held.entered;
		const card = permission('call-1');
		await context.saveParts([
			text('Working on it.'),
			{
				type: 'dynamic-tool',
				toolName: 'create_notebook',
				toolCallId: 'call-1',
				state: 'input-available',
				input: '{"title":"Sales"}',
			},
			{ type: 'data-permission', id: card.id, data: card },
		]);
		const partial = await service.get(pid, alice, created.id);
		expect(partial.messages.at(-1)?.parts.map((part) => part.type)).toEqual([
			'text',
			'dynamic-tool',
			'data-permission',
		]);
		held.release.resolve([
			text('Working on it.'),
			{
				type: 'dynamic-tool',
				toolName: 'create_notebook',
				toolCallId: 'call-1',
				state: 'output-available',
				input: '{"title":"Sales"}',
				output: '{"notebook_id":"nb"}',
			},
			{ type: 'data-permission', id: card.id, data: { ...card, status: 'allowed' } },
			text('Created the notebook.'),
		]);
		const saved = await turn;
		expect(saved.messages.at(-1)?.parts).toHaveLength(4);
		expect(messageText(saved.messages.at(-1)!)).toBe('Working on it.Created the notebook.');
	});

	it('keeps saved partial output, records the failure, and allows another message', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'hello', held.complete);
		const context = await held.entered;
		await context.saveParts([
			text('Partial '),
			{ type: 'text', text: 'reply', state: 'streaming' },
		]);
		held.release.reject(new Error('provider exploded'));
		await expect(turn).rejects.toThrow('provider exploded');
		const failed = await service.get(pid, alice, created.id);
		expect(failed.pending).toBeUndefined();
		expect(failed.last_error).toMatch(/stopped before it finished/);
		expect(failed.continuation).toMatchObject({ status: 'paused', reason: 'interrupted' });
		expect(failed.messages.at(-1)?.parts).toEqual([
			text('Partial '),
			{ type: 'text', text: 'reply', state: 'done' },
		]);
		const recovered = await service.send(pid, alice, created.id, 'again', answer('Recovered'));
		expect(recovered.last_error).toBeUndefined();
		expect(recovered.continuation).toBeUndefined();
		expect(recovered.messages.map(messageText)).toEqual([
			'hello',
			'Partial reply',
			'again',
			'Recovered',
		]);
	});

	it('drops an assistant message that produced nothing before failing', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		await expect(
			service.send(pid, alice, created.id, 'hello', async () => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
		const failed = await service.get(pid, alice, created.id);
		expect(failed.messages.map(messageText)).toEqual(['hello']);
	});

	it('bounds the assistant text across parts and the stored record across cards', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		const half = text('x'.repeat(CHAT_LIMITS.answerCharacters / 2 + 1));
		await expect(context.saveParts([half, half])).rejects.toBeInstanceOf(ValidationError);
		// Consent cards count toward the record size even though they are not visible text.
		const value = 'c'.repeat(CHAT_LIMITS.consentDetailCharacters);
		const card = (id: string): ConversationMessagePart => ({
			type: 'data-permission',
			id: crypto.randomUUID(),
			data: permission(id, {
				details: Array.from({ length: 8 }, (_, i) => ({ label: `f${i}`, value })),
			}),
		});
		const cards = Array.from({ length: 4 }, (_, i) => card(`call-${i}`));
		await context.saveParts([...cards, text('done')]);
		held.release.resolve([...cards, text('done')]);
		await turn;
		await expect(service.send(pid, alice, created.id, 'more', answer('x'))).rejects.toThrow(
			/Conversation is full/,
		);
	});

	it('rejects an empty or oversized final answer', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		await expect(service.send(pid, alice, created.id, 'hi', answer('  '))).rejects.toBeInstanceOf(
			ValidationError,
		);
		await expect(
			service.send(
				pid,
				alice,
				created.id,
				'hi',
				answer('x'.repeat(CHAT_LIMITS.answerCharacters + 1)),
			),
		).rejects.toBeInstanceOf(ValidationError);
	});

	it('stops a turn requested from another replica and marks the task stopped', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket, Date.now, { stopPollMs: 10 });
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'long task', held.complete);
		const context = await held.entered;
		await context.saveParts([text('Thinking')]);
		expect(await new ConversationService(bucket).requestStop(pid, alice, created.id)).toBe(true);
		await new Promise<void>((resolve) =>
			context.stopSignal.addEventListener('abort', () => resolve()),
		);
		expect(context.stopSignal.reason).toBeInstanceOf(ChatTurnStoppedError);
		held.release.reject(context.stopSignal.reason);
		await expect(turn).rejects.toBeInstanceOf(ChatTurnStoppedError);
		const stopped = await service.get(pid, alice, created.id);
		expect(stopped.pending).toBeUndefined();
		expect(stopped.last_error).toBeUndefined();
		expect(stopped.continuation).toMatchObject({ status: 'paused', reason: 'stopped' });
		expect(messageText(stopped.messages.at(-1)!)).toBe('Thinking');
		expect(await service.requestStop(pid, alice, created.id)).toBe(false);
	});

	it('surfaces a stop on the next head write when nothing polls', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket, Date.now, { stopPollMs: 600_000 });
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		await service.requestStop(pid, alice, created.id);
		expect(context.stopSignal.aborted).toBe(false);
		await context.saveParts([text('step')]);
		expect(context.stopSignal.aborted).toBe(true);
		held.release.resolve([text('step')]);
		// The runner finished anyway; the service still honours the final parts.
		const saved = await turn;
		expect(saved.pending).toBeUndefined();
		expect(messageText(saved.messages.at(-1)!)).toBe('step');
	});

	it('treats an expired lease as interrupted and fences the stale runner', async () => {
		const bucket = new MemoryBucket();
		let now = Date.parse('2026-01-01T00:00:00Z');
		const service = new ConversationService(bucket, () => now, { leaseDurationMs: 60_000 });
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const stale = service.send(pid, alice, created.id, 'first', held.complete);
		const context = await held.entered;
		now += 61_000;
		const interrupted = await service.get(pid, alice, created.id);
		expect(interrupted.pending).toBeUndefined();
		expect(interrupted.continuation).toMatchObject({ status: 'paused', reason: 'interrupted' });
		const next = await service.send(pid, alice, created.id, 'second', answer('fresh'));
		expect(next.messages.map(messageText)).toEqual(['first', 'second', 'fresh']);
		await expect(context.saveParts([text('late')])).rejects.toBeInstanceOf(PreconditionFailedError);
		held.release.resolve([text('late answer')]);
		await expect(stale).rejects.toBeInstanceOf(PreconditionFailedError);
		const final = await service.get(pid, alice, created.id);
		expect(final.messages.map(messageText)).toEqual(['first', 'second', 'fresh']);
		expect(final.pending).toBeUndefined();
	});

	it('fences a runner whose lease lapsed even before anyone reclaims the turn', async () => {
		const bucket = new MemoryBucket();
		let now = Date.parse('2026-01-01T00:00:00Z');
		const service = new ConversationService(bucket, () => now, { leaseDurationMs: 60_000 });
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const stale = service.send(pid, alice, created.id, 'first', held.complete);
		const context = await held.entered;
		now += 61_000;
		await expect(context.saveParts([text('late')])).rejects.toBeInstanceOf(PreconditionFailedError);
		expect(context.stopSignal.aborted).toBe(true);
		held.release.resolve([text('late answer')]);
		await expect(stale).rejects.toBeInstanceOf(PreconditionFailedError);
		const final = await service.get(pid, alice, created.id);
		expect(final.messages.map(messageText)).toEqual(['first']);
		expect(final.continuation).toMatchObject({ status: 'paused', reason: 'interrupted' });
	});

	it('records checkpoints into the saved task and resumes it', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'build the report', held.complete);
		const context = await held.entered;
		await context.checkpoint({ type: 'tool_started', id: 'c1', name: 'list_catalog' });
		await context.checkpoint({
			type: 'tool_completed',
			id: 'c1',
			name: 'list_catalog',
			result: 'ok',
		});
		await context.checkpoint({ type: 'tool_started', id: 'c2', name: 'create_notebook' });
		await context.checkpoint({ type: 'paused', reason: 'tool_limit' });
		held.release.resolve([text('Paused before finishing.')]);
		const paused = await turn;
		expect(paused.continuation).toMatchObject({
			status: 'needs_review',
			reason: 'interrupted',
			task: 'build the report',
			observations: [{ name: 'list_catalog', result: 'ok' }],
			unresolved_calls: [{ name: 'create_notebook' }],
		});
		await expect(service.resume(pid, alice, created.id, answer('x'))).rejects.toBeInstanceOf(
			ConflictError,
		);
		const resumed = await service.resume(
			pid,
			alice,
			created.id,
			async (_messages, turn) => {
				expect(turn.continuation).toMatchObject({
					task: 'build the report',
					observations: [{ name: 'list_catalog', result: 'ok' }],
					unresolved_calls: [{ name: 'create_notebook' }],
				});
				expect(turn.review).toBeUndefined();
				return [text('Finished the report.')];
			},
			{ acknowledgeUncertain: true },
		);
		expect(resumed.continuation).toBeUndefined();
		expect(resumed.messages.map(messageText).slice(-2)).toEqual([
			'Continue the interrupted task.',
			'Finished the report.',
		]);
	});

	it('keeps an unresolved mutating task as review context for an unrelated question', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'deploy', held.complete);
		const context = await held.entered;
		await context.checkpoint({ type: 'tool_started', id: 'c1', name: 'update_notebook' });
		await context.checkpoint({ type: 'tool_started', id: 'c2', name: 'get_notebook' });
		held.release.reject(new Error('crash'));
		await expect(turn).rejects.toThrow('crash');
		const reviewed = await service.send(
			pid,
			alice,
			created.id,
			'what time is it?',
			async (_messages, turn) => {
				expect(turn.continuation).toBeUndefined();
				expect(turn.review?.unresolved_calls.map((call) => call.name)).toEqual([
					'update_notebook',
					'get_notebook',
				]);
				return [text('Noon.')];
			},
			{ readOnlyToolNames: new Set(['get_notebook']) },
		);
		expect(reviewed.continuation).toMatchObject({ status: 'needs_review', task: 'deploy' });
		await expect(service.dismissContinuation(pid, alice, created.id)).resolves.toMatchObject({
			continuation: undefined,
		});
		const uncertain = heldTurn();
		const readOnlyTurn = service.send(pid, alice, created.id, 'read something', uncertain.complete);
		const uncertainContext = await uncertain.entered;
		await uncertainContext.checkpoint({ type: 'tool_started', id: 'c3', name: 'get_notebook' });
		uncertain.release.reject(new Error('crash'));
		await expect(readOnlyTurn).rejects.toThrow('crash');
		expect((await service.get(pid, alice, created.id)).continuation?.status).toBe('needs_review');
		const cleared = await service.send(
			pid,
			alice,
			created.id,
			'another',
			async (_messages, turn) => {
				expect(turn.review).toBeUndefined();
				return [text('ok')];
			},
			{ readOnlyToolNames: new Set(['get_notebook']) },
		);
		expect(cleared.continuation).toBeUndefined();
	});

	it('bounds observations and keeps uncertain calls unresolved', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		for (let index = 0; index < 20; index++)
			await context.checkpoint({
				type: 'tool_completed',
				id: `c${index}`,
				name: 'list_catalog',
				result: 'x'.repeat(4000),
			});
		await context.checkpoint({ type: 'tool_started', id: 'm', name: 'run_job' });
		await context.checkpoint({
			type: 'tool_completed',
			id: 'm',
			name: 'run_job',
			result: 'timeout',
			outcome: 'uncertain',
		});
		held.release.resolve([text('done')]);
		const saved = await turn;
		expect(saved.continuation?.observations.length).toBeLessThanOrEqual(8);
		expect(saved.continuation?.omitted_observations).toBeGreaterThan(0);
		expect(saved.continuation?.unresolved_calls.map((call) => call.name)).toEqual(['run_job']);
		expect(saved.continuation?.status).toBe('needs_review');
	});

	it('can continue normally after a reviewed task hits the context limit', async () => {
		const service = new ConversationService(new MemoryBucket());
		const { id } = await service.create(pid, alice);
		await service.send(pid, alice, id, 'deploy', async (_messages, turn) => {
			await turn.checkpoint({ type: 'tool_started', id: 'c1', name: 'run_job' });
			return [text('Check the job outcome.')];
		});
		const reviewed = await service.resume(
			pid,
			alice,
			id,
			async (_messages, turn) => {
				await turn.checkpoint({ type: 'paused', reason: 'context_limit' });
				return [text('Reached the context limit.')];
			},
			{ acknowledgeUncertain: true },
		);
		expect(reviewed.continuation?.status).toBe('paused');
		await expect(service.resume(pid, alice, id, answer('Done'))).resolves.toMatchObject({
			messages: expect.arrayContaining([expect.objectContaining({ parts: [text('Done')] })]),
		});
	});

	it('preserves a newer unresolved write when a stale task dismissal loses the race', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		await service.send(pid, alice, id, 'Run the report', async (_messages, turn) => {
			await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
			return [text('Paused')];
		});

		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementationOnce(async (key, body, options) => {
			await new ConversationService(bucket).resume(pid, alice, id, async (_messages, turn) => {
				await turn.checkpoint({ type: 'tool_started', id: 'job', name: 'run_job' });
				return [text('Check the job outcome.')];
			});
			return put(key, body, options);
		});
		await service.dismissContinuation(pid, alice, id).catch((error: unknown) => {
			expect(error).toBeInstanceOf(ConflictError);
		});
		const saved = await service.get(pid, alice, id);
		expect(messageText(saved.messages.at(-1)!)).toBe('Check the job outcome.');
		expect(saved.continuation).toMatchObject({
			status: 'needs_review',
			unresolved_calls: [{ name: 'run_job' }],
		});
	});

	it('offers a review for stored paused tasks that still have unresolved calls', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const created = await service.create(pid, alice);
		const paused = {
			status: 'paused',
			reason: 'context_limit',
			task: 'deploy',
			observations: [],
			unresolved_calls: [{ id: 'turn:c1', name: 'run_job' }],
		};
		await bucket.put(
			paths.conversation(pid, alice, created.id),
			JSON.stringify({ ...created, continuation: paused }),
		);

		expect((await service.get(pid, alice, created.id)).continuation).toEqual({
			...paused,
			status: 'needs_review',
		});
	});

	it('settles the displayed tool activity when a runner disappears mid-call', async () => {
		let now = Date.now();
		const service = new ConversationService(new MemoryBucket(), () => now, {
			leaseDurationMs: 60_000,
		});
		const { id } = await service.create(pid, alice);
		const held = heldTurn();
		const stale = service.send(pid, alice, id, 'deploy', held.complete);
		const turn = await held.entered;
		await turn.saveParts([
			{ type: 'dynamic-tool', toolName: 'run_job', toolCallId: 'c1', state: 'input-available' },
		]);
		await turn.checkpoint({ type: 'tool_started', id: 'c1', name: 'run_job' });
		now += 61_000;
		const recovered = await service.get(pid, alice, id);
		held.release.resolve([text('late answer')]);
		await expect(stale).rejects.toBeInstanceOf(PreconditionFailedError);
		expect(recovered.pending).toBeUndefined();
		expect(recovered.continuation).toMatchObject({
			status: 'needs_review',
			unresolved_calls: [{ name: 'run_job' }],
		});
		expect(recovered.messages.at(-1)?.parts).toMatchObject([
			{ type: 'dynamic-tool', toolCallId: 'c1', state: 'output-error' },
		]);
	});

	it('requires review when a runner disappears between a pause checkpoint and final save', async () => {
		let now = Date.now();
		const service = new ConversationService(new MemoryBucket(), () => now, {
			leaseDurationMs: 60_000,
		});
		const { id } = await service.create(pid, alice);
		const held = heldTurn();
		const stale = service.send(pid, alice, id, 'deploy', held.complete);
		const turn = await held.entered;
		await turn.checkpoint({ type: 'tool_started', id: 'c1', name: 'run_job' });
		await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
		now += 61_000;
		const recovered = await service.get(pid, alice, id);
		held.release.resolve([text('late answer')]);
		await expect(stale).rejects.toBeInstanceOf(PreconditionFailedError);
		expect(recovered.continuation).toMatchObject({
			status: 'needs_review',
			unresolved_calls: [{ name: 'run_job' }],
		});
		expect(recovered.pending).toBeUndefined();
	});

	it('keeps acknowledged uncertain calls listed when the resumed turn fails too', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'deploy', held.complete);
		const context = await held.entered;
		await context.checkpoint({ type: 'tool_started', id: 'c1', name: 'run_job' });
		held.release.reject(new Error('crash'));
		await expect(turn).rejects.toThrow('crash');
		const again = heldTurn();
		const resumed = service.resume(pid, alice, created.id, again.complete, {
			acknowledgeUncertain: true,
		});
		const resumedContext = await again.entered;
		expect(
			(await service.get(pid, alice, created.id)).continuation?.unresolved_calls.map((c) => c.name),
		).toEqual(['run_job']);
		await resumedContext.checkpoint({ type: 'tool_started', id: 'c2', name: 'update_notebook' });
		again.release.reject(new Error('crash again'));
		await expect(resumed).rejects.toThrow('crash again');
		const after = await service.get(pid, alice, created.id);
		expect(after.continuation).toMatchObject({ status: 'needs_review' });
		expect(after.continuation?.unresolved_calls.map((c) => c.name)).toEqual([
			'run_job',
			'update_notebook',
		]);
		// Finishing clears only the acknowledged ones; this turn's own starts still need review.
		const third = heldTurn();
		const finished = service.resume(pid, alice, created.id, third.complete, {
			acknowledgeUncertain: true,
		});
		const thirdContext = await third.entered;
		await thirdContext.checkpoint({ type: 'tool_started', id: 'c3', name: 'delete_notebook' });
		third.release.resolve([text('done')]);
		expect((await finished).continuation?.unresolved_calls.map((c) => c.name)).toEqual([
			'delete_notebook',
		]);
	});

	it('caps tool starts at the per-turn limit even when earlier calls completed', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		for (let index = 0; index < CHAT_LIMITS.toolCallsPerTurn; index++) {
			await context.checkpoint({ type: 'tool_started', id: `c${index}`, name: 'create_notebook' });
			await context.checkpoint({
				type: 'tool_completed',
				id: `c${index}`,
				name: 'create_notebook',
				result: 'ok',
			});
		}
		await expect(
			context.checkpoint({ type: 'tool_started', id: 'extra', name: 'create_notebook' }),
		).rejects.toBeInstanceOf(ResourceExhaustedError);
		held.release.resolve([text('done')]);
		await turn;
	});

	it('serializes concurrent part saves and checkpoints without losing either', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		await Promise.all([
			context.checkpoint({ type: 'tool_started', id: 'a', name: 'get_notebook' }),
			context.saveParts([text('one')]),
			context.checkpoint({ type: 'tool_started', id: 'b', name: 'get_notebook' }),
			context.saveParts([text('one'), text('two')]),
		]);
		const mid = await service.get(pid, alice, created.id);
		expect(mid.continuation?.unresolved_calls.map((call) => call.id)).toHaveLength(2);
		expect(messageText(mid.messages.at(-1)!)).toBe('onetwo');
		held.release.resolve([text('done')]);
		await turn;
	});

	it('keeps the working notebook chosen during a turn', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		const held = heldTurn();
		const turn = service.send(pid, alice, created.id, 'task', held.complete);
		const context = await held.entered;
		const notebook = NotebookId.parse('nb-0123456789abcdef');
		await service.setWorkingNotebook(pid, alice, created.id, notebook);
		await context.saveParts([text('x')]);
		held.release.resolve([text('done')]);
		const saved = await turn;
		expect(saved.working_notebook).toBe(notebook);
		expect(
			(await service.setWorkingNotebook(pid, alice, created.id, null)).working_notebook,
		).toBeUndefined();
	});

	it('enforces the conversation size limits', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await service.create(pid, alice);
		await expect(service.send(pid, alice, created.id, '   ', answer('x'))).rejects.toBeInstanceOf(
			ValidationError,
		);
		await expect(
			service.send(
				pid,
				alice,
				created.id,
				'x'.repeat(CHAT_LIMITS.messageCharacters + 1),
				answer('x'),
			),
		).rejects.toBeInstanceOf(ValidationError);
		for (let index = 0; index < 3; index++)
			await service.send(
				pid,
				alice,
				created.id,
				'q',
				answer('a'.repeat(CHAT_LIMITS.answerCharacters)),
			);
		await expect(service.send(pid, alice, created.id, 'q', answer('a'))).rejects.toThrow(
			/Conversation is full/,
		);
	});

	it('limits conversations per person and frees capacity on delete', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const ids: string[] = [];
		for (let index = 0; index < CHAT_LIMITS.conversationsPerProject; index++)
			ids.push((await service.create(pid, alice)).id);
		await expect(service.create(pid, alice)).rejects.toBeInstanceOf(ResourceExhaustedError);
		expect(await bucket.get(paths.conversation(pid, alice, ids[0]))).not.toBeNull();
		await service.delete(pid, alice, ids[0]);
		expect(await bucket.get(paths.conversation(pid, alice, ids[0]))).toBeNull();
		await expect(service.get(pid, alice, ids[0])).rejects.toBeInstanceOf(NotFoundError);
		const replacement = await service.create(pid, alice);
		expect((await service.list(pid, alice)).map((entry) => entry.id)).toContain(replacement.id);
		await service.delete(pid, alice, replacement.id);
		await expect(service.delete(pid, alice, replacement.id)).rejects.toBeInstanceOf(NotFoundError);
	});

	it('publishes concurrent conversations without losing index entries', async () => {
		const service = new ConversationService(new MemoryBucket());
		const created = await Promise.all(Array.from({ length: 6 }, () => service.create(pid, alice)));
		const listed = await service.list(pid, alice);
		expect(listed.map((entry) => entry.id).sort()).toEqual(created.map((entry) => entry.id).sort());
	});

	it('removes the orphaned head when the index cannot be published', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		for (let index = 0; index < CHAT_LIMITS.conversationsPerProject; index++)
			await service.create(pid, alice);
		const before = (await bucket.list({ prefix: paths.conversationsForOwner(pid, alice) })).objects
			.length;
		await expect(service.create(pid, alice)).rejects.toBeInstanceOf(ResourceExhaustedError);
		const after = (await bucket.list({ prefix: paths.conversationsForOwner(pid, alice) })).objects
			.length;
		expect(after).toBe(before);
	});

	describe('permission decisions', () => {
		async function openCard(service: ConversationService) {
			const created = await service.create(pid, alice);
			const held = heldTurn();
			const turn = service.send(pid, alice, created.id, 'create', held.complete);
			const context = await held.entered;
			const card = permission('call-1');
			await context.saveParts([
				{
					type: 'dynamic-tool',
					toolName: 'create_notebook',
					toolCallId: 'call-1',
					state: 'input-available',
				},
				{ type: 'data-permission', id: card.id, data: card },
			]);
			return { created, turn, context, card, held };
		}

		const review = {
			integration_id: 'intg-0000000000000000',
			source_name: 'team',
			skill_name: 'reports',
			previous_content: 'monthly',
			content: 'quarterly\n',
			expected_revision: '1',
			reason: 'Use fiscal quarters',
			review_id: crypto.randomUUID(),
		};

		it('ignores an ordinary grant with the same request id even on another replica', async () => {
			const bucket = new MemoryBucket();
			const owner = new ConversationService(bucket);
			const replica = new ConversationService(bucket);
			const { created, context, card, held, turn } = await openCard(owner);
			const args = [pid, alice, created.id, card.id] as const;
			expect(await owner.decidePermission(...args, 'always')).toBe('accepted');
			for (const [data, expected] of [
				[{ ...card, kind: 'skill_update' }, 'cancelled'],
				[{ ...card, skill_review: review }, 'cancelled'],
				[{ ...card, kind: 'skill_update', skill_review: review }, undefined],
			] as const) {
				await context.saveParts([{ type: 'data-permission', id: card.id, data }]);
				expect(await replica.decidePermission(...args, 'always')).toBe('rejected');
				expect(await replica.permissionDecision(...args)).toBe(expected);
				expect(await replica.permissionDecision(...args, review)).toBe(expected);
				await expect(
					context.checkpoint({
						type: 'tool_started',
						name: 'propose_skill_update',
						id: card.id,
						skillReview: review,
					}),
				).rejects.toThrow(ConflictError);
			}
			held.release.resolve([text('done')]);
			await turn;
		});

		it('claims only the exact approved diff, once, and releases the claim on completion', async () => {
			const bucket = new MemoryBucket();
			const service = new ConversationService(bucket);
			const { created, context, card, held, turn } = await openCard(service);
			await context.saveParts([
				{
					type: 'data-permission',
					id: card.id,
					data: { ...card, kind: 'skill_update', can_remember: false, skill_review: review },
				},
			]);
			const claim = {
				type: 'tool_started',
				name: 'propose_skill_update',
				id: card.id,
				skillReview: review,
			} as const;
			await expect(context.checkpoint(claim)).rejects.toThrow(ConflictError);
			const approval = { action: 'approve', review_id: review.review_id } as const;
			const args = [pid, alice, created.id, card.id, approval] as const;
			expect(await service.decidePermission(...args)).toBe('rejected');
			const authorize = vi.fn().mockResolvedValue(undefined);
			expect(await service.decidePermission(...args, authorize)).toBe('accepted');
			expect(authorize).toHaveBeenCalledOnce();
			const key = paths.conversation(pid, alice, created.id);
			const saved: unknown = JSON.parse(await (await bucket.get(key))!.text());
			expect(saved).not.toHaveProperty('permission_decisions');
			expect(saved).toMatchObject({ skill_decisions: [{ request_id: card.id, answer: approval }] });
			const replica = new ConversationService(bucket);
			expect(await replica.permissionDecision(pid, alice, created.id, card.id)).toBeUndefined();
			expect(await replica.permissionDecision(pid, alice, created.id, card.id, review)).toEqual(
				approval,
			);
			for (const field of Object.keys(review)) {
				await expect(
					context.checkpoint({ ...claim, skillReview: { ...review, [field]: 'substituted' } }),
				).rejects.toThrow(ConflictError);
			}
			await context.checkpoint(claim);
			await expect(context.checkpoint(claim)).rejects.toThrow(ConflictError);
			await context.checkpoint({
				type: 'tool_completed',
				id: card.id,
				name: claim.name,
				result: 'saved',
			});
			await expect(context.checkpoint(claim)).rejects.toThrow(ConflictError);
			expect(await replica.requestStop(pid, alice, created.id)).toBe(true);
			held.release.resolve([text('done')]);
			await turn;
			expect(await (await bucket.get(key))!.text()).not.toContain('skill_decisions');
		});

		it('accepts one decision per card and exposes it to the turn owner', async () => {
			const bucket = new MemoryBucket();
			const service = new ConversationService(bucket);
			const { created, card, held, turn } = await openCard(service);
			expect(await service.permissionDecision(pid, alice, created.id, card.id)).toBeUndefined();
			expect(await service.decidePermission(pid, alice, created.id, card.id, 'always')).toBe(
				'accepted',
			);
			expect(await service.decidePermission(pid, alice, created.id, card.id, 'always')).toBe(
				'accepted',
			);
			expect(await service.decidePermission(pid, alice, created.id, card.id, 'deny')).toBe(
				'rejected',
			);
			const raw = await bucket.get(paths.conversation(pid, alice, created.id));
			expect(JSON.parse(await raw!.text())).toMatchObject({
				permission_decisions: [{ request_id: card.id, decision: 'always' }],
			});
			expect(await service.permissionDecision(pid, alice, created.id, card.id)).toBe('always');
			held.release.resolve([text('done')]);
			const saved = await turn;
			expect(saved).not.toHaveProperty('permission_decisions');
			expect(await service.permissionDecision(pid, alice, created.id, card.id)).toBe('cancelled');
		});

		it('delivers a decision saved on another replica just before the final poll', async () => {
			const bucket = new MemoryBucket();
			let now = Date.now();
			const owner = new ConversationService(bucket, () => now);
			const replica = new ConversationService(bucket, () => now);
			const { created, card, held, turn } = await openCard(owner);
			const args = [pid, alice, created.id, card.id] as const;
			now = Date.parse(card.expires_at) - 1;
			expect(await replica.decidePermission(...args, 'allow')).toBe('accepted');
			now += 1;
			const decision = await owner.permissionDecision(...args);
			held.release.resolve([text('done')]);
			await turn;
			expect(decision).toBe('allow');
		});

		it('rejects decisions for unknown, closed, other-owner, or expired requests', async () => {
			const bucket = new MemoryBucket();
			let now = Date.now();
			const service = new ConversationService(bucket, () => now);
			const { created, card, context, held, turn } = await openCard(service);
			// A card that has not reached the head yet is still undecided, not cancelled.
			const unseen = crypto.randomUUID();
			expect(await service.permissionDecision(pid, alice, created.id, unseen)).toBeUndefined();
			expect(await service.decidePermission(pid, alice, created.id, unseen, 'allow')).toBe(
				'missing',
			);
			await expect(
				service.decidePermission(pid, bob, created.id, card.id, 'allow'),
			).rejects.toBeInstanceOf(NotFoundError);
			now += 61_000;
			expect(await service.decidePermission(pid, alice, created.id, card.id, 'allow')).toBe(
				'rejected',
			);
			expect(await service.permissionDecision(pid, alice, created.id, card.id)).toBe('expired');
			now -= 61_000;
			await context.saveParts([
				{ type: 'data-permission', id: card.id, data: { ...card, status: 'denied' } },
			]);
			expect(await service.decidePermission(pid, alice, created.id, card.id, 'allow')).toBe(
				'rejected',
			);
			held.release.resolve([text('done')]);
			await turn;
			// Once the turn is over nothing can be waiting on a decision.
			expect(await service.decidePermission(pid, alice, created.id, unseen, 'allow')).toBe(
				'rejected',
			);
			expect(await service.permissionDecision(pid, alice, created.id, unseen)).toBe('cancelled');
		});

		it('does not carry a decision into a later turn', async () => {
			const service = new ConversationService(new MemoryBucket());
			const { created, card, held, turn } = await openCard(service);
			await service.decidePermission(pid, alice, created.id, card.id, 'allow');
			held.release.reject(new Error('crash'));
			await expect(turn).rejects.toThrow('crash');
			const again = heldTurn();
			const nextTurn = service.send(pid, alice, created.id, 'retry', again.complete);
			const context = await again.entered;
			const reused = { ...card, id: crypto.randomUUID() };
			await context.saveParts([{ type: 'data-permission', id: reused.id, data: reused }]);
			expect(await service.permissionDecision(pid, alice, created.id, reused.id)).toBeUndefined();
			expect(await service.permissionDecision(pid, alice, created.id, card.id)).toBe('cancelled');
			again.release.resolve([text('ok')]);
			await nextTurn;
		});
	});

	it('rejects invalid lease durations', () => {
		expect(
			() => new ConversationService(new MemoryBucket(), Date.now, { leaseDurationMs: 1 }),
		).toThrow(ValidationError);
		vi.restoreAllMocks();
	});

	it('retains private selections across replicas and partial reselection, then clears them on completion', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const selections = {
			skills: [{ name: 'analysis', revision: 'v1' }],
			repositories: [{ repository: 'private/repo', ref: 'main' }],
		};
		const paused = await service.send(
			pid,
			alice,
			id,
			'Task',
			async (_, turn) => {
				await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
				return [text('Paused')];
			},
			{ selections },
		);
		expect(paused.continuation).not.toHaveProperty('selections');
		expect(paused.continuation).not.toHaveProperty('origin_message_id');
		const replica = new ConversationService(bucket);
		expect((await replica.get(pid, alice, id)).continuation).not.toHaveProperty('selections');
		const skills = [{ name: 'analysis', revision: 'v2' }];
		await expect(
			replica.resume(
				pid,
				alice,
				id,
				async (_, turn) => {
					expect(turn.selections).toEqual({ ...selections, skills });
					expect(turn.resumeMessageId).toBe(paused.messages[0].id);
					expect(turn.continuation).not.toHaveProperty('selections');
					throw new Error('interrupted');
				},
				{ selections: { skills } },
			),
		).rejects.toThrow('interrupted');
		const done = await service.resume(pid, alice, id, async (_, turn) => {
			expect(turn.selections).toEqual({ ...selections, skills });
			expect(turn.resumeMessageId).toBe(paused.messages[0].id);
			return [text('Done')];
		});
		expect(done.continuation).toBeUndefined();
		const raw = await bucket.get(paths.conversation(pid, alice, id));
		expect(await raw!.text()).not.toContain('private/repo');
	});

	it.each([
		{ name: 'no selections', followup: undefined },
		{
			name: 'other selections',
			followup: {
				skills: [{ name: 'other' }],
				repositories: [{ repository: 'org/other', ref: 'topic' }],
			},
		},
	])('keeps the review task separate from a follow-up with $name', async ({ followup }) => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const original = {
			skills: [{ name: 'analysis', revision: 'v1' }],
			repositories: [{ repository: 'org/original', ref: 'main' }],
		};
		await service.send(
			pid,
			alice,
			id,
			'Task',
			async (_, turn) => {
				await turn.checkpoint({ type: 'tool_started', name: 'create_notebook', id: 'one' });
				return [text('Check')];
			},
			{ selections: original },
		);
		await service.send(
			pid,
			alice,
			id,
			'Inspect',
			async (_, turn) => {
				expect(turn.selections).toEqual(followup);
				expect(turn.resumeMessageId).toBeUndefined();
				expect(turn.review?.task).toBe('Task');
				expect(turn.review).not.toHaveProperty('selections');
				return [text('Done')];
			},
			{ selections: followup },
		);
		const done = await new ConversationService(bucket).resume(
			pid,
			alice,
			id,
			async (messages, turn) => {
				expect(turn.resumeMessageId).toBe(messages[0].id);
				expect(turn.continuation?.task).toBe('Task');
				expect(turn.selections).toEqual(original);
				return [text('Resumed')];
			},
			{ acknowledgeUncertain: true },
		);
		expect(done.continuation).toBeUndefined();
	});

	it.each(['failure', 'lease expiry'])('closes a persisted open card on %s', async (outcome) => {
		let now = Date.now();
		const service = new ConversationService(new MemoryBucket(), () => now, {
			leaseDurationMs: 60_000,
		});
		const { id } = await service.create(pid, alice);
		const card = permission('write');
		await expect(
			service.send(pid, alice, id, 'Task', async (_, turn) => {
				await turn.saveParts([{ type: 'data-permission', id: card.id, data: card }]);
				if (outcome === 'lease expiry') now += 61_000;
				throw new Error('lost stream');
			}),
		).rejects.toThrow('lost stream');
		const saved = await service.get(pid, alice, id);
		expect(saved.messages.at(-1)?.parts).toMatchObject([
			{ type: 'data-permission', data: { status: 'cancelled' } },
		]);
	});
});

it('keeps requested and loaded pins across reload and resume without applying them to follow-ups', async () => {
	const bucket = new MemoryBucket();
	const service = new ConversationService(bucket);
	const { id } = await service.create(pid, alice);
	const skills = [{ name: 'audit', ref: 'project:source:audit', revision: '2' }];
	await service.send(
		pid,
		alice,
		id,
		'Check',
		async (_, turn) => {
			await turn.checkpoint({ type: 'loaded_skills', value: skills, confirm: async () => {} });
			await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
			return [text('Paused')];
		},
		{ selections: { skills } },
	);
	const replica = new ConversationService(bucket);
	const resumed = await replica.resume(pid, alice, id, async () => [text('Done')]);
	expect(resumed.messages[0].metadata.requested_skills).toEqual(skills);
	expect(resumed.messages[1].metadata.loaded_skills).toEqual(skills);
	expect(resumed.messages[2].metadata.requested_skills).toEqual(skills);
	const next = await replica.send(pid, alice, id, 'Next', async () => [text('Done')]);
	expect(next.messages[4].metadata.requested_skills).toBeUndefined();
});

it('keeps pins private across reload and never restores a removed selection on resume', async () => {
	const bucket = new MemoryBucket();
	const service = new ConversationService(bucket);
	const pin = { repository: 'https://github.com/team/repo', ref: 'a'.repeat(40), paths: [] };
	const { id } = await service.create(pid, alice);
	const replace = async (repositories: ChatRepository[]) =>
		service.updateContext(
			pid,
			alice,
			id,
			{ repositories },
			await contextVersion(await service.get(pid, alice, id)),
		);
	await replace([pin]);
	const replica = new ConversationService(bucket);
	expect((await replica.get(pid, alice, id)).repositories).toEqual([pin]);
	expect(await replica.list(pid, alice)).not.toContainEqual(
		expect.objectContaining({ repositories: expect.anything() }),
	);
	await expect(replica.get(pid, bob, id)).rejects.toBeInstanceOf(NotFoundError);
	await replica.send(pid, alice, id, 'Read', async (_, turn) => {
		expect(turn.selections?.repositories).toEqual([pin]);
		await expect(replace([])).rejects.toBeInstanceOf(ConflictError);
		await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
		return [text('Paused')];
	});
	await replace([]);
	await replace([{ ...pin, ref: 'b'.repeat(40) }]);
	await replica.resume(pid, alice, id, async (_, turn) => {
		expect(turn.selections?.repositories).toBeUndefined();
		return [text('Done')];
	});
	const full = Array.from({ length: CHAT_LIMITS.repositories }, (_, i) => ({
		...pin,
		ref: String(i).repeat(40),
	}));
	await replace(full);
	await expect(replace([...full, pin])).rejects.toBeInstanceOf(ValidationError);
});

describe('saved repository selections', () => {
	const repository = 'https://github.com/team/analytics';
	const legacy = { repository: 'team/analytics', ref: 'main' };
	const whole = { repository, ref: 'a'.repeat(40), paths: [] };
	const scoped: ChatRepository = {
		repository,
		ref: 'b'.repeat(40),
		paths: [
			{ type: 'directory', path: 'src' },
			{ type: 'file', path: 'README' },
		],
	};

	it('preserves absent, empty and scoped paths through a pause and reload', async () => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const { id } = await service.create(pid, alice);
		const pins = [whole, scoped];
		await service.updateContext(pid, alice, id, { repositories: pins }, await contextVersion({}));
		const repositories = [legacy, ...pins];
		await service.send(
			pid,
			alice,
			id,
			'Task',
			async (_, turn) => {
				await turn.checkpoint({ type: 'paused', reason: 'tool_limit' });
				return [text('Paused')];
			},
			{ selections: { repositories } },
		);
		const saved = await bucket.get(paths.conversation(pid, alice, id));
		expect(await saved!.json()).toMatchObject({
			repositories: pins,
			continuation: { selections: { repositories } },
		});
		const replica = new ConversationService(bucket);
		await replica.resume(pid, alice, id, async (_, turn) => {
			expect(turn.selections?.repositories).toStrictEqual(repositories);
			return [text('Done')];
		});
		expect((await replica.get(pid, alice, id)).repositories).toEqual(pins);
	});

	it.each([
		{ ref: legacy.ref },
		{ repository },
		{ ...legacy, paths: [] },
		{ ...whole, ref: 'main' },
		{ ...whole, repository: 'https://token@github.com/team/analytics' },
		{ ...whole, paths: null },
		{ ...whole, paths: {} },
		{ ...whole, paths: [{ type: 'file', path: '../private' }] },
		{ ...whole, paths: [{ type: 'file', path: 'src/run', page: 1 }] },
		{
			...whole,
			paths: Array(CHAT_LIMITS.repositoryPaths + 1).fill({ type: 'file', path: 'src/run' }),
		},
	])('refuses to resume a malformed stored selection (%#)', async (item) => {
		const bucket = new MemoryBucket();
		const service = new ConversationService(bucket);
		const chat = await service.create(pid, alice);
		const key = paths.conversation(pid, alice, chat.id);
		const stored = JSON.stringify({
			...chat,
			repositories: [whole],
			continuation: {
				status: 'paused',
				task: 'Read',
				observations: [],
				unresolved_calls: [],
				selections: { repositories: [legacy, item] },
			},
		});
		await bucket.put(key, stored);
		const complete = vi.fn<CompleteTurn>();
		await expect(service.resume(pid, alice, chat.id, complete)).rejects.toMatchObject({
			reason: 'schema_mismatch',
		});
		expect(complete).not.toHaveBeenCalled();
		expect(await (await bucket.get(key))!.text()).toBe(stored);
	});
});
