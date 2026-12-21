import { vi } from 'vitest';
import {
	defaultRegistry,
	ProjectId,
	ProjectIntegrationsStore,
	OrgIntegrationsStore,
	mintAiSessionToken,
	Seconds,
} from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import { createInitializedBucket, createTestApi, expectOk } from '../../src/testing';
import { chatAi, chatModel } from '../../src/testing/chat';
import { createConversation } from '../../src/chat/operations';
import type { RuntimeInput } from '../../src/chat/runtime';
import type { Fixture } from './runtime';
import { pin, runtime } from './runtime';

export type Call = [string, Record<string, unknown>];

function completion(index: number, call: Call | undefined, answer: string) {
	const delta = call
		? {
				tool_calls: [
					{
						index: 0,
						id: `call_${index}`,
						type: 'function',
						function: { name: call[0], arguments: JSON.stringify(call[1]) },
					},
				],
			}
		: { content: answer };
	const data = [
		{ delta: { role: 'assistant' }, finish_reason: null },
		{ delta, finish_reason: null },
		{ delta: {}, finish_reason: call ? 'tool_calls' : 'stop' },
	]
		.map(
			(choice) =>
				`data: ${JSON.stringify({
					id: 'fixture',
					object: 'chat.completion.chunk',
					model: 'configured-model',
					created: 1,
					choices: [{ index: 0, ...choice }],
				})}\n\n`,
		)
		.join('');
	return new Response(`${data}data: [DONE]\n\n`, {
		headers: { 'content-type': 'text/event-stream' },
	});
}

export async function setup(
	options: {
		script?: (Call | undefined)[];
		answer?: string;
		expired?: boolean;
		weatherUrl?: string;
		budgets?: Partial<RuntimeInput['budgets']>;
		repositories?: RuntimeInput['selections']['repositories'];
	} = {},
) {
	const bucket = await createInitializedBucket();
	const stores = { bucket, registry: defaultRegistry() };
	const integrations = new ProjectIntegrationsStore(stores);
	if (options.weatherUrl)
		await new OrgIntegrationsStore(stores).create(
			{
				kind: 'mcp_server',
				name: 'weather',
				config: { url: options.weatherUrl, allowed_tools: [{ name: 'forecast' }] },
			},
			ACTOR,
		);
	const signingSecret = crypto.randomUUID();
	const requests: string[] = [];
	const upstream = vi.fn(async (request: Request) => {
		const index = requests.push(await request.text()) - 1;
		return completion(index, options.script?.[index], options.answer ?? 'Fixture finished');
	});
	const statuses: number[] = [];
	const onAbort = vi.fn<Fixture['onAbort']>();
	const inspect = vi.fn<Fixture['inspect']>(async () => {});
	const fixture: Fixture = {
		token: '',
		inspect,
		onAbort,
		async proxy(authorization, body, signal) {
			const reply = await api.app.request('/api/ai/v1/chat/completions', {
				method: 'POST',
				headers: { authorization, 'content-type': 'application/json' },
				body,
				signal,
			});
			statuses.push(reply.status);
			return reply;
		},
	};
	const adapter = runtime(fixture);
	const repositories = options.repositories ?? [pin];
	const finished = Promise.withResolvers<void>();
	const api = createTestApi({
		bucket,
		deps: {
			integrations,
			policy: { chatMcpEndpoints: options.weatherUrl ? [options.weatherUrl] : [] },
			...chatAi(chatModel(), {
				languageModel: undefined,
				signingSecret,
				allowedModels: ['configured-model'],
				upstreamFetch: upstream,
				chatRuntime: {
					...adapter,
					async run(input, host) {
						try {
							return await adapter.run(
								{
									...input,
									selections: {
										...input.selections,
										repositories: input.selections.repositories ?? repositories,
									},
									budgets: { ...input.budgets, ...options.budgets },
								},
								host,
							);
						} finally {
							if (host.signal.aborted) finished.resolve();
						}
					},
				},
			}),
		},
	});
	const project = await expectOk(
		await api.request('POST', '/projects', { name: 'Counter demo', description: '' }),
		'projects.create',
		201,
	);
	const context = {
		pid: ProjectId.parse(project.id),
		deps: api.deps,
		principal: {
			id: ACTOR,
			email: 'actor@example.com',
			credential: { kind: 'development' as const },
		},
	};
	const { conversation } = await createConversation(context);
	const input = {
		...context,
		cid: conversation.id,
		content: 'Check the fixture',
	};
	fixture.token = await mintAiSessionToken(
		signingSecret,
		{ projectId: input.pid, sessionId: input.cid, notebookId: 'fixture', userId: ACTOR },
		{ ttlSeconds: Seconds.of(60), now: () => Date.now() - (options.expired ? 120000 : 0) },
	);

	return {
		app: api.app,
		request: api.request,
		input,
		integrations,
		requests,
		statuses,
		upstream,
		inspect,
		onAbort,
		adapter,
		finished: finished.promise,
	};
}
