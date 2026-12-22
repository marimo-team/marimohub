import { MockLanguageModelV3 } from 'ai/test';
import { expect, it, vi } from 'vitest';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { chatAi, textStream } from '../testing/chat';
import { defaultRegistry, OrgIntegrationsStore, ProjectIntegrationsStore } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import type { ApiDeps } from '../context';

async function fixture(overrides: Partial<ApiDeps> = {}) {
	const primary = new MockLanguageModelV3({
		modelId: 'configured-model',
		doStream: async () => textStream('Default answer'),
	});
	const alternate = new MockLanguageModelV3({
		modelId: 'fast',
		doStream: async () => textStream('Fast answer'),
	});
	const languageModelFor = vi.fn((id: string) => (id === 'fast' ? alternate : primary));
	const bucket = await createInitializedBucket();
	const options = { bucket, registry: defaultRegistry() };
	const { request, deps } = createTestApi({
		bucket,
		deps: {
			integrations: new ProjectIntegrationsStore(options),
			...chatAi(languageModelFor, {
				allowedModels: ['fast', 'fast'],
				maxTokens: 512,
			}),
			...overrides,
		},
	});
	const project = await expectOk(
		await request('POST', '/projects', { name: 'Research', description: '' }),
		'projects.create',
		201,
	);
	const path = `/projects/${project.id}/conversations`;
	async function create() {
		const { conversation } = await expectOk(
			await request('POST', path, {}),
			'conversations.create',
		);
		return `${path}/${conversation.id}`;
	}
	const cid = await create();
	return {
		org: new OrgIntegrationsStore(options),
		primary,
		alternate,
		languageModelFor,
		ai: deps.ai!,
		create,
		cid,
		request,
		list: async () => expectOk(await request('GET', path), 'conversations.list'),
		send: async (model?: string, target = cid) =>
			(
				await expectOk(
					await request('POST', `${target}/messages`, { content: 'Hello', model }),
					'conversations.send',
				)
			).conversation,
	};
}

it('lists the default first, remembers each choice independently and rechecks saved ids', async () => {
	const { list, create, send, primary, alternate, ai } = await fixture();
	expect((await list()).models).toEqual(['configured-model', 'fast']);
	expect((await send('fast')).model).toBe('fast');
	expect((await send(undefined, await create())).model).toBe('configured-model');
	expect((await send()).model).toBe('fast');
	expect(alternate.doStreamCalls).toHaveLength(2);
	expect(alternate.doStreamCalls[0].maxOutputTokens).toBe(512);
	ai.allowedModels = ['other'];
	expect((await send()).model).toBe('configured-model');
	expect(primary.doStreamCalls).toHaveLength(2);
});

it('traces the actual stream model and falls back on an unlisted resume request', async () => {
	const url = 'https://collector.example/v1/traces';
	const tasks: (() => Promise<unknown>)[] = [];
	const send = vi.fn<NonNullable<ApiDeps['exportChatTrace']>>().mockResolvedValue(undefined);
	const { org, request, cid, alternate, languageModelFor } = await fixture({
		policy: { chatTraceEndpoints: [url], chatTraceCaptureContent: false },
		exportChatTrace: send,
		backgroundWork: {
			async defer(_, task) {
				await task();
			},
			tryDefer(_, task) {
				tasks.push(task);
				return true;
			},
		},
	});
	await org.create(
		{
			name: 'collector',
			kind: 'otlp_traces',
			config: { destination: { type: 'otlp', url } },
		},
		ACTOR,
	);
	vi.spyOn(alternate, 'doStream').mockResolvedValueOnce(textStream('Partial', 'length'));
	const response = await request('POST', `${cid}/stream`, { content: 'Start', model: 'fast' });
	expect(await response.text()).toContain('Partial');
	const { conversation } = await expectOk(
		await request('POST', `${cid}/resume`, { model: 'unknown' }),
		'conversations.resume',
	);
	expect(conversation.model).toBe('configured-model');
	expect(languageModelFor.mock.calls).toEqual([['fast'], ['configured-model']]);
	for (const task of tasks) await task();
	const calls = send.mock.calls.flatMap(([, batch]) =>
		batch.children.filter((span) => span.operation === 'chat'),
	);
	expect(calls.map(({ attributes }) => attributes['gen_ai.request.model'])).toEqual([
		'fast',
		'configured-model',
	]);
	expect(calls.map(({ attributes }) => attributes['gen_ai.response.model'])).toEqual([
		'fast',
		'configured-model',
	]);
});

it('keeps chat default-only without alternatives even on an unrestricted notebook proxy', async () => {
	const { list, send, ai, languageModelFor, primary } = await fixture();
	ai.allowedModels = ['configured-model'];
	expect((await list()).models).toBeUndefined();
	ai.allowedModels = undefined;
	expect((await list()).models).toBeUndefined();
	expect((await send('fast')).model).toBeUndefined();
	expect(languageModelFor).toHaveBeenCalledExactlyOnceWith('configured-model');
	expect(primary.doStreamCalls).toHaveLength(1);
});

it('keeps chat unavailable when the proxy has no inference resolver or runtime', async () => {
	const { ai, request, cid } = await fixture();
	ai.languageModelFor = undefined;
	await expectError(
		await request('POST', `${cid}/messages`, { content: 'hello', model: 'fast' }),
		404,
	);
});

it('does not advertise or override models for custom runtimes', async () => {
	const { list, send, ai, languageModelFor, primary } = await fixture();
	ai.chatRuntime = {
		capabilities: new Set(),
		async run(_, host) {
			host.emit({ type: 'text-start', id: 't' });
			host.emit({ type: 'text-delta', id: 't', delta: 'Custom answer' });
			host.emit({ type: 'text-end', id: 't' });
			return { type: 'complete' };
		},
	};
	expect((await list()).models).toBeUndefined();
	expect((await send('fast')).messages.at(-1)?.parts).toContainEqual({
		type: 'text',
		text: 'Custom answer',
		state: 'done',
	});
	expect(languageModelFor).not.toHaveBeenCalled();
	expect(primary.doStreamCalls).toHaveLength(0);
});

it('revalidates a saved selection when streaming a resume after removing the allowlist', async () => {
	const { request, cid, send, ai, primary, alternate } = await fixture();
	vi.spyOn(alternate, 'doStream').mockResolvedValueOnce(textStream('Partial', 'length'));
	expect((await send('fast')).continuation).toBeDefined();
	ai.allowedModels = undefined;
	const response = await request('POST', `${cid}/stream`, { resume: true });
	expect(await response.text()).toContain('Default answer');
	const { conversation } = await expectOk(await request('GET', cid), 'conversations.get');
	expect(conversation.model).toBeUndefined();
	expect(primary.doStreamCalls).toHaveLength(1);
	ai.allowedModels = ['fast'];
	expect((await send()).model).toBe('configured-model');
});

it('falls back on an explicit off-list message even when the saved model is still allowed', async () => {
	const { send, primary, languageModelFor } = await fixture();
	await send('fast');
	expect((await send('unauthorized')).model).toBe('configured-model');
	expect(languageModelFor.mock.calls).toEqual([['fast'], ['configured-model']]);
	expect(primary.doStreamCalls).toHaveLength(1);
});
