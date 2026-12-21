import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import {
	decidePermission,
	executeTurn,
	getConversation,
	stopConversation,
} from '../../src/chat/operations';
import { pin } from './runtime';
import { setup } from './fixture';

it.each([
	{ scenario: 'missing', repositories: [] },
	{ scenario: 'wrong revision', repositories: [{ ...pin, ref: 'main' }] },
	{ scenario: 'wrong repository', repositories: [{ ...pin, repository: 'fixture/other' }] },
	{ scenario: 'extra', repositories: [pin, { repository: 'fixture/other', ref: 'main' }] },
])('rejects $scenario selection before inference', async ({ repositories }) => {
	const { input, upstream } = await setup({ repositories });
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/i);
	expect(upstream).not.toHaveBeenCalled();
	expect((await getConversation(input)).conversation.pending).toBeUndefined();
});

it('honors an exhausted deadline before launching inference', async () => {
	const { input, upstream } = await setup({ budgets: { deadlineMs: Date.now() - 1 } });
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/i);
	expect(upstream).not.toHaveBeenCalled();
});

it('rejects an expired managed token without accepting an answer', async () => {
	const { input, upstream, inspect, statuses } = await setup({ expired: true });
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/i);
	expect(upstream).not.toHaveBeenCalled();
	expect(statuses).toEqual([401]);
	expect(inspect).not.toHaveBeenCalled();
	expect((await getConversation(input)).conversation.pending).toBeUndefined();
});

it('stops during approval and rejects a late allow', async () => {
	const { input, onAbort, finished, upstream } = await setup({
		script: [['hub_create_notebook', { title: 'Pending', code: 'import marimo' }]],
	});
	const card = Promise.withResolvers<string>();
	const turn = executeTurn({
		...input,
		canPrompt: true,
		publish(chunk) {
			if (chunk.type === 'data-permission' && chunk.id) card.resolve(chunk.id);
		},
	});
	const rid = await Promise.race([
		card.promise,
		turn.then(() => {
			throw new Error('Ended without approval');
		}),
	]);
	const stopped = expect(turn).rejects.toThrow(/stopped/i);
	await stopConversation(input);
	await stopped;
	await finished;
	expect(onAbort).toHaveBeenCalledWith(true);
	expect(await decidePermission({ ...input, rid, decision: 'allow' })).toMatchObject({
		accepted: false,
	});
	expect(upstream).toHaveBeenCalledOnce();
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
});

it('discards private files between turns and shows the failed read in Chat', async () => {
	const { input, inspect } = await setup({
		script: [
			['write', { filePath: 'private.txt', content: 'only in turn one' }],
			undefined,
			['read', { filePath: 'private.txt' }],
		],
	});
	let firstFile = '';
	inspect.mockImplementationOnce(async (repo) => {
		firstFile = `${repo}/private.txt`;
		expect(await readFile(firstFile, 'utf8')).toBe('only in turn one');
	});
	const first = await executeTurn(input);
	expect(first.conversation.messages.at(-1)?.parts).toContainEqual(
		expect.objectContaining({ type: 'dynamic-tool', toolName: 'write', state: 'output-available' }),
	);
	await expect(readFile(firstFile)).rejects.toMatchObject({ code: 'ENOENT' });
	const { conversation } = await executeTurn(input);
	expect(conversation.messages.at(-1)?.parts).toContainEqual(
		expect.objectContaining({ type: 'dynamic-tool', toolName: 'read', state: 'output-error' }),
	);
});

it('stops at the provider step ceiling even when OpenCode requests another completion', async () => {
	const { input, upstream, inspect } = await setup({
		script: [['read', { filePath: 'example.py' }]],
		budgets: { maxSteps: 1 },
	});
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/i);
	expect(upstream).toHaveBeenCalledOnce();
	expect(inspect).not.toHaveBeenCalled();
});
