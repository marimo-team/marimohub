import { sha256Hex } from '@marimo-hub/core/sha256';
import { defaultRegistry, ProjectId, ProjectIntegrationsStore, UserId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, DeploymentSkill } from '@marimo-hub/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
	contextVersion,
	CHAT_LIMITS,
	ChatPermissionStore,
	ConversationService,
	messageText,
} from '@marimo-hub/core/chat';
import { ACTOR } from '@marimo-hub/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { registerConversationTools } from '../mcp/conversations';
import { connectMcpClient, mcpRequest } from '../testing/mcp';
import {
	createInitializedBucket,
	createTestApi,
	expectOk,
	expectError,
	stubSourceControl,
} from '../testing';
import { chatAi, chatModel, hangingStream, textStream, toolCallStream } from '../testing/chat';
import {
	createConversation,
	updateConversation,
	decidePermission,
	executeTurn,
	getConversation,
	listConversations,
	reconnectTurn,
	stopConversation,
	streamTurn,
} from './operations';
import { listChatSkills } from './skills';
import type { ChatRuntime, RuntimeHost } from './runtime';

async function fixture(
	runtime?: ChatRuntime,
	model = chatModel(textStream('Done')),
	deploymentSkills?: DeploymentSkill[],
) {
	const api = createTestApi({
		bucket: await createInitializedBucket(),
		deps: {
			...chatAi(model, runtime ? { languageModelFor: undefined, chatRuntime: runtime } : {}),
			deploymentSkills,
		},
	});
	const project = await expectOk(
		await api.request('POST', '/projects', { name: 'Runtime', description: '' }),
		'projects.create',
		201,
	);
	const principal: AuthenticatedPrincipal = {
		id: ACTOR,
		email: 'actor@example.com',
		credential: { kind: 'development' },
	};
	const context = { deps: api.deps, principal, pid: ProjectId.parse(project.id) };
	const { conversation } = await createConversation(context);
	return { ...context, cid: conversation.id, content: 'Help', request: api.request };
}

function answer(host: RuntimeHost, delta: string) {
	host.emit({ type: 'text-start', id: 'text' });
	host.emit({ type: 'text-delta', id: 'text', delta });
	host.emit({ type: 'text-end', id: 'text' });
	return { type: 'complete' } as const;
}

function promptForApproval(input: Awaited<ReturnType<typeof fixture>>) {
	const card = Promise.withResolvers<string>();
	const turn = executeTurn({
		...input,
		canPrompt: true,
		publish(chunk) {
			if (chunk.type === 'data-permission' && chunk.id) card.resolve(chunk.id);
		},
	});
	return { card: card.promise, turn };
}

describe.each(['inference', 'custom'])('%s runtime', (kind) => {
	it('streams activity, waits for Hub consent and persists a denied result', async () => {
		const args = { title: 'Example', code: 'private-payload' };
		const model = chatModel(toolCallStream('create_notebook', args), textStream('Denied'));
		const runtime: ChatRuntime = {
			capabilities: new Set(),
			async run({ tools }, host) {
				const toolName = 'create_notebook';
				const toolCallId = 'write';
				host.emit({ type: 'tool-input-available', toolName, toolCallId, input: args });
				const output = await tools[toolName].execute(args, toolCallId);
				host.emit({ type: 'tool-output-available', toolCallId, output });
				return answer(host, 'Denied');
			},
		};
		const input = await fixture(kind === 'custom' ? runtime : undefined, model);
		const { card, turn } = promptForApproval(input);
		const rid = await card;
		const replay = await reconnectTurn(input);
		expect(await decidePermission({ ...input, rid, decision: 'deny' })).toEqual({ accepted: true });
		const { conversation } = await turn;
		const chunks = await Array.fromAsync(replay!);
		expect(chunks[0]).toMatchObject({ type: 'start' });
		expect(chunks.at(-1)).toEqual({ type: 'finish' });
		expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'Denied' }));
		const saved = (await getConversation(input)).conversation;
		expect(saved.messages).toEqual(conversation.messages);
		const parts = saved.messages.at(-1)!.parts;
		expect(parts.find((part) => part.type === 'data-permission')?.data.status).toBe('denied');
		const tool = parts.find((part) => part.type === 'dynamic-tool');
		expect(tool?.output).toContain('denied');
		expect(tool?.input).not.toContain('private-payload');
		expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
	});

	it('stops an active stream, keeps partial text and resumes the original task', async () => {
		const cancelled = vi.fn();
		const model = chatModel(hangingStream(cancelled), textStream('Resumed'));
		const runtime: ChatRuntime = {
			capabilities: new Set(),
			async run({ continuation }, host) {
				if (continuation)
					return answer(host, continuation.task === 'Help' ? 'Resumed' : 'Wrong task');
				host.emit({ type: 'text-start', id: 't' });
				host.emit({ type: 'text-delta', id: 't', delta: 'Working' });
				host.signal.addEventListener('abort', cancelled);
				return new Promise(() => {});
			},
		};
		const input = await fixture(kind === 'custom' ? runtime : undefined, model);
		const first = Promise.withResolvers<void>();
		const turn = executeTurn({
			...input,
			publish(chunk) {
				if (chunk.type === 'text-delta') first.resolve();
			},
		});
		const stopped = expect(turn).rejects.toThrow(/stopped/i);
		await first.promise;
		await stopConversation(input);
		await stopped;
		expect(cancelled).toHaveBeenCalledOnce();
		const saved = (await getConversation(input)).conversation;
		expect(saved.pending).toBeUndefined();
		expect(saved.continuation?.reason).toBe('stopped');
		expect(messageText(saved.messages.at(-1)!)).toBe('Working');
		const { conversation } = await executeTurn({ ...input, resume: true });
		expect(messageText(conversation.messages.at(-1)!)).toBe('Resumed');
		expect(conversation.continuation).toBeUndefined();
	});
});

it('rechecks access for custom runtime tools and final acceptance after revocation', async () => {
	const blocked = vi.fn();
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			await tokens.revoke(ACTOR, issued.record.id);
			await tools.list_catalog.execute({}, 'read').catch(blocked);
			return answer(host, 'Done');
		},
	});
	const { tokens } = input.deps.services;
	const issued = await tokens.create({ name: 'chat' }, ACTOR);
	const principal = await tokens.verify(issued.token);
	await expect(executeTurn({ ...input, principal: principal! })).rejects.toThrow(/revoked/);
	expect(blocked.mock.calls[0][0].message).toContain('revoked');
	expect((await getConversation(input)).conversation.last_error).toBeTruthy();
});

it('passes optional selections, skill references, attachment access and budgets to the adapter', async () => {
	const run = vi.fn<ChatRuntime['run']>(async ({ messages }, host) => {
		const file = messages.at(-1)!.metadata.attachments![0];
		const { bytes } = await host.readAttachment(file.id);
		return answer(host, new TextDecoder().decode(bytes));
	});
	const input = await fixture({
		capabilities: new Set(['skills', 'repositories', 'attachments']),
		run,
	});
	const skill = {
		name: 'analysis',
		directory: '/skills/analysis',
		content: 'private',
	};
	input.deps.deploymentSkills = [skill];
	const selections = {
		skills: [{ name: skill.name, revision: await sha256Hex(skill.content) }],
		repositories: [{ repository: 'org/data', ref: 'main' }],
	};
	const { conversation } = await executeTurn({
		...input,
		selections,
		attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: 'YSxi' }],
	});
	expect(messageText(conversation.messages.at(-1)!)).toBe('a,b');
	const [request] = run.mock.calls[0];
	expect(request).toMatchObject({
		selections,
		budgets: { maxToolCalls: CHAT_LIMITS.toolCallsPerTurn },
		tools: { load_agent_skill: { source: 'hub' } },
	});
	expect(request.skills[0]).not.toHaveProperty('content');
	expect(request.skills[0].revision).toBe(await sha256Hex(skill.content));
});

async function skillPins(input: Awaited<ReturnType<typeof fixture>>) {
	const { skills } = await listChatSkills(input);
	return skills.map(({ name, ref, revision }) => ({ name, ref, revision }));
}

async function integrationFixture(runtime?: ChatRuntime) {
	const model = chatModel(textStream('Done'));
	const input = await fixture(runtime, model);
	const { bucket } = input.deps;
	const integrations = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry() });
	input.deps.integrations = integrations;
	async function create(name: string, content: string) {
		const integration = await integrations.create(
			input.pid,
			{
				kind: 'agent_context',
				name,
				config: {
					skills: [{ name: 'shared', content }],
					opencode_json: '{"token":"secret-value"}',
				},
			},
			ACTOR,
		);
		const {
			skills: [skill],
		} = await listChatSkills(input);
		return { integration, skill };
	}
	const original = await create(
		'original-source',
		'---\ndescription: Analyze data\n---\nOriginal body',
	);
	return { input, model, integrations, create, ...original };
}

it.each(['resume', 'follow-up'])(
	'isolates pinned attachments after early interruptions on %s',
	async (mode) => {
		const { input, model, integrations, skill } = await integrationFixture();
		const request = {
			...input,
			content: 'Inspect my data',
			selections: { skills: [skill] },
			attachments: [{ name: 'sales.csv', mediaType: 'text/csv' as const, data: 'YSxi' }],
		};
		const resolve = vi.spyOn(integrations, 'resolveAgentContext');
		resolve.mockRejectedValueOnce(new Error('First task unavailable'));
		await expect(
			executeTurn({ ...request, attachments: [{ ...request.attachments[0], name: 'other.csv' }] }),
		).rejects.toThrow(/agent context is unavailable/);
		resolve.mockRejectedValueOnce(new Error('Temporary outage'));
		await expect(executeTurn(request)).rejects.toThrow(/agent context is unavailable/);
		const original = (await getConversation(input)).conversation.messages.at(-1)!;
		expect(original.metadata.requested_skills).toMatchObject([{ name: skill.name }]);
		expect(original.metadata.attachments).toHaveLength(1);
		resolve.mockRejectedValueOnce(new Error('Still unavailable'));
		await expect(executeTurn({ ...input, resume: true })).rejects.toThrow(
			/agent context is unavailable/,
		);
		expect(model.doStreamCalls).toHaveLength(0);
		await executeTurn({ ...input, content: 'New task', resume: mode === 'resume' });
		const prompt = JSON.stringify(model.doStreamCalls[0].prompt);
		expect(prompt).not.toContain('other.csv');
		if (mode === 'resume') {
			expect(prompt).toContain('Original body');
			expect(prompt).toContain('Inspect my data');
			expect(prompt).toContain('sales.csv');
			expect(prompt).toContain(original.metadata.attachments![0].id);
		} else {
			expect(prompt).toContain('New task');
			expect(prompt).not.toMatch(/Inspect my data|sales.csv|Original body/);
			expect(prompt).not.toContain(original.metadata.attachments![0].id);
		}
	},
);

it('requires a catalog ref for integration revision pins, including on resume', async () => {
	const { input, model, skill, integration } = await integrationFixture();
	const { name, revision } = skill;
	await expect(
		executeTurn({ ...input, selections: { skills: [{ name, revision }] } }),
	).rejects.toThrow(/selected skill/);
	await expect(executeTurn({ ...input, resume: true })).rejects.toThrow(/selected skill/);
	expect(model.doStreamCalls).toHaveLength(0);
	await executeTurn({ ...input, resume: true, selections: { skills: [skill] } });
	const prompt = JSON.stringify(model.doStreamCalls[0].prompt);
	expect(prompt).toContain('explicitly selected skills');
	expect(prompt).not.toContain(integration.id);
	expect(prompt).toContain('Original body');
	expect(prompt).not.toContain('cacheKey');
});

it('rejects a same-version replacement on resume and isolates adapter cache entries by source', async () => {
	const loaded: unknown[] = [];
	const run = vi.fn<ChatRuntime['run']>(async ({ tools, continuation }, host) => {
		loaded.push(await tools.load_agent_skill.execute({ name: 'shared' }, 'load'));
		if (!continuation) return { type: 'paused', reason: 'tool_limit' };
		return answer(host, 'Done');
	});
	const { input, integrations, create, integration, skill } = await integrationFixture({
		capabilities: new Set(['skills']),
		run,
	});
	const { conversation } = await executeTurn({ ...input, selections: { skills: [skill] } });
	expect(conversation.continuation?.reason).toBe('tool_limit');
	expect(conversation.continuation).not.toHaveProperty('selections');
	await integrations.update(input.pid, integration.id, { enabled: false }, ACTOR);
	const replacement = await create(
		'replacement-source',
		'---\ndescription: TOKEN=secret-value\n---\nReplacement body',
	);
	expect(replacement.skill.revision).toBe(skill.revision);
	expect(replacement.skill.ref).not.toBe(skill.ref);
	await expect(executeTurn({ ...input, resume: true })).rejects.toThrow(/selected skill/);
	expect(run).toHaveBeenCalledOnce();
	await executeTurn({ ...input, resume: true, selections: { skills: [replacement.skill] } });
	const [[first], [second]] = run.mock.calls;
	expect(loaded[0]).toContain('Original body');
	expect(loaded[1]).toContain('Replacement body');
	expect(first.skills).toEqual([
		{ name: 'shared', description: 'Analyze data', revision: '1', cacheKey: expect.any(String) },
	]);
	expect(second.skills[0].cacheKey).not.toBe(first.skills[0].cacheKey);
	expect(second.skills[0].description).toBeUndefined();
	for (const [request, source] of [
		[first, integration],
		[second, replacement.integration],
	] as const) {
		const serialized = JSON.stringify(request);
		expect(serialized).not.toContain(source.id);
		expect(serialized).not.toContain(source.name);
		expect(serialized).not.toContain('secret-value');
		expect(serialized).not.toMatch(/Original body|Replacement body/);
	}
});

it('keeps cache identity stable until the selected integration changes revision', async () => {
	const run = vi.fn<ChatRuntime['run']>(async (_, host) => answer(host, 'Done'));
	const { input, integrations, integration, skill } = await integrationFixture({
		capabilities: new Set(['skills']),
		run,
	});
	const pinned = { ...input, selections: { skills: [skill] } };
	const byName = { ...input, selections: { skills: [{ name: skill.name }] } };
	await executeTurn(pinned);
	await executeTurn(byName);
	await integrations.update(
		input.pid,
		integration.id,
		{ config: { skills: [{ name: skill.name, content: 'Updated instructions' }] } },
		ACTOR,
	);
	await expect(executeTurn(pinned)).rejects.toThrow(/selected skill/);
	await executeTurn(byName);
	const [first, same, updated] = run.mock.calls.map(([request]) => request.skills[0]);
	expect(same.cacheKey).toBe(first.cacheKey);
	expect(updated.revision).not.toBe(first.revision);
	expect(updated.cacheKey).not.toBe(first.cacheKey);
});

it('rejects unsupported repository selections before claiming and stale skills before inference', async () => {
	const model = chatModel(textStream('Done'));
	const input = await fixture(undefined, model);
	await expect(
		executeTurn({
			...input,
			selections: { repositories: [{ repository: 'org/data', ref: 'main' }] },
		}),
	).rejects.toThrow(/repositories/);
	expect((await getConversation(input)).conversation.messages).toEqual([]);
	input.deps.deploymentSkills = [
		{ name: 'analysis', directory: '/skills/analysis', content: 'private' },
	];
	await expect(
		executeTurn({ ...input, selections: { skills: [{ name: 'analysis', revision: 'old' }] } }),
	).rejects.toThrow(/selected skill/);
	expect(model.doStreamCalls).toHaveLength(0);
});

async function heldReply(text: string) {
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const input = await fixture({
		capabilities: new Set(),
		async run(_, host) {
			ready.resolve();
			await release.promise;
			return answer(host, text);
		},
	});
	return { input, ready: ready.promise, release: release.resolve };
}

it('reports a failed final conversation write to both original and reconnected viewers', async () => {
	const { input, ready, release } = await heldReply('Done');
	const { bucket } = input.deps;
	const put = bucket.put.bind(bucket);
	using write = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (
			key.endsWith(`${input.cid}.json`) &&
			typeof body === 'string' &&
			!body.includes('"continuation"')
		)
			throw new Error('Final save unavailable');
		return put(key, body, options);
	});
	const turn = streamTurn(input);
	await ready;
	const replay = await reconnectTurn(input);
	release();
	await expect(turn.done).rejects.toThrow('Final save unavailable');
	expect(write).toHaveBeenCalled();
	expect((await getConversation(input)).conversation.continuation?.reason).toBe('interrupted');
	const original = await Array.fromAsync(turn.stream);
	expect(original.at(-1)).toMatchObject({ type: 'error' });
	expect(await Array.fromAsync(replay!)).toContainEqual(original.at(-1));
});

it('does not reconnect to a stale local stream after another replica finishes the task', async () => {
	const { input, ready, release } = await heldReply('Stale');
	const stale = executeTurn(input);
	await ready;
	const { conversation } = await getConversation(input);
	const afterExpiry = Date.parse(conversation.pending!.expires_at) + 1;
	const replica = new ConversationService(input.deps.bucket, () => afterExpiry);
	await replica.resume(input.pid, ACTOR, input.cid, async () => [
		{ type: 'text', text: 'Recovered' },
	]);
	const replay = await reconnectTurn(input);
	release();
	await expect(stale).rejects.toThrow();
	expect(messageText((await getConversation(input)).conversation.messages.at(-1)!)).toBe(
		'Recovered',
	);
	const chunks = replay && (await Array.fromAsync(replay));
	expect(chunks).toBeNull();
});

it('omits the empty reply from history and counts when a stream fails before its first word', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run(_, host) {
			host.emit({ type: 'text-start', id: 'reply' });
			return { type: 'failed' };
		},
	});
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
	const { conversation } = await getConversation(input);
	const { conversations } = await listConversations(input);
	expect(conversation.continuation?.reason).toBe('interrupted');
	expect({
		messages: conversation.messages.map((message) => message.role),
		count: conversations[0].message_count,
	}).toEqual({ messages: ['user'], count: 1 });
});

it('preserves partial text and records an interruption on runtime failure', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run(_, host) {
			answer(host, 'Partial');
			return { type: 'failed' };
		},
	});
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
	const { conversation } = await getConversation(input);
	expect(conversation.pending).toBeUndefined();
	expect(conversation.continuation?.reason).toBe('interrupted');
	expect(messageText(conversation.messages.at(-1)!)).toBe('Partial');
});

it.each(['error', 'content-filter'] as const)(
	'interrupts partial inference when the provider finishes with %s',
	async (reason) => {
		const model = chatModel(textStream('Incomplete', reason));
		const input = await fixture(undefined, model);
		await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
		const { conversation } = await getConversation(input);
		expect(conversation.continuation?.reason).toBe('interrupted');
		expect(messageText(conversation.messages.at(-1)!)).toBe('Incomplete');
	},
);

it('rejects out-of-order activity instead of silently losing the rest of the transcript', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run(_, host) {
			answer(host, 'First');
			host.emit({ type: 'tool-output-available', toolCallId: 'missing', output: 'result' });
			return answer(host, 'Last');
		},
	});
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
	const { conversation } = await getConversation(input);
	expect(conversation.continuation?.reason).toBe('interrupted');
	expect(await reconnectTurn(input)).toBeNull();
});

it('stops queued part saves at the first storage failure and releases the claim', async () => {
	const cancelled = vi.fn();
	const input = await fixture({
		capabilities: new Set(),
		async run(_, host) {
			host.signal.addEventListener('abort', cancelled);
			answer(host, 'First');
			answer(host, 'Second');
			return new Promise(() => {});
		},
	});
	const { bucket } = input.deps;
	const put = bucket.put.bind(bucket);
	let saves = 0;
	const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (
			key.endsWith(`${input.cid}.json`) &&
			typeof body === 'string' &&
			body.includes('"state":"streaming"')
		) {
			saves++;
			if (saves === 1) {
				await new Promise((resolve) => setTimeout(resolve, 0));
				throw new Error('private storage details');
			}
		}
		return put(key, body, options);
	});
	try {
		await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
		expect(saves).toBe(1);
		expect(cancelled).toHaveBeenCalledOnce();
		const { conversation } = await getConversation(input);
		expect(conversation.pending).toBeUndefined();
		expect(conversation.continuation?.reason).toBe('interrupted');
		expect(conversation.messages.at(-1)?.role).toBe('user');
	} finally {
		spy.mockRestore();
	}
});

it('pauses oversized inference with identical live and durable text', async () => {
	const model = chatModel(textStream('x'.repeat(CHAT_LIMITS.answerCharacters + 1)));
	const input = await fixture(undefined, model);
	let live = '';
	const { conversation } = await executeTurn({
		...input,
		publish(chunk) {
			if (chunk.type === 'text-delta') live += chunk.delta;
		},
	});
	expect(live.length).toBeLessThanOrEqual(CHAT_LIMITS.answerCharacters);
	expect(messageText(conversation.messages.at(-1)!)).toBe(live);
	expect(conversation.continuation?.reason).toBe('context_limit');
});

it('withholds skill bodies from adapter selections even if a caller passes a resolved skill', async () => {
	const run = vi.fn<ChatRuntime['run']>(async (_, host) => answer(host, 'Done'));
	const input = await fixture({ capabilities: new Set(['skills']), run });
	const skill = { name: 'analysis', directory: '/skills/analysis', content: 'private-body' };
	input.deps.deploymentSkills = [skill];
	await executeTurn({ ...input, selections: { skills: [skill] } });
	expect(run.mock.calls[0][0].selections.skills).toEqual([{ name: skill.name }]);
});

it('counts text across parts and blocks further calls once the answer budget runs out', async () => {
	const run = vi.fn<ChatRuntime['run']>(async ({ budgets }, host) => {
		answer(host, 'x'.repeat(budgets.maxAnswerCharacters - 3));
		host.emit({ type: 'text-start', id: 'tail' });
		host.emit({ type: 'text-delta', id: 'tail', delta: 'tail' });
		return new Promise(() => {});
	});
	const input = await fixture({ capabilities: new Set(), run });
	const { conversation } = await executeTurn(input);
	const [request, host] = run.mock.calls[0];
	expect(host.signal.aborted).toBe(true);
	await expect(request.tools.list_catalog.execute({}, 'late')).rejects.toThrow();
	expect(conversation.continuation?.reason).toBe('context_limit');
	const text = messageText(conversation.messages.at(-1)!);
	expect(text).toHaveLength(CHAT_LIMITS.answerCharacters);
	expect(text.endsWith('tai')).toBe(true);
});

it('rechecks the selected skill revision on resume before invoking inference again', async () => {
	const model = chatModel(textStream('', 'length'), textStream('Resumed'));
	const input = await fixture(undefined, model);
	const skill = {
		name: 'analysis',
		directory: '/skills/analysis',
		content: 'original',
	};
	input.deps.deploymentSkills = [skill];
	const selections = { skills: [{ name: skill.name, revision: await sha256Hex(skill.content) }] };
	const first = await executeTurn({ ...input, selections });
	expect(first.conversation.continuation?.reason).toBe('context_limit');
	expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain('explicitly selected skills');
	skill.content = 'updated';
	await expect(executeTurn({ ...input, selections, resume: true })).rejects.toThrow(
		/selected skill/,
	);
	expect(model.doStreamCalls).toHaveLength(1);
	const resumed = await executeTurn({
		...input,
		selections: { skills: [{ name: skill.name, revision: await sha256Hex(skill.content) }] },
		resume: true,
	});
	expect(messageText(resumed.conversation.messages.at(-1)!)).toBe('Resumed');
});

const createArgs = { title: 'Pending', code: 'import marimo' };

it('cancels an outstanding approval and refuses a late allow without dispatching', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			await tools.create_notebook.execute(createArgs, 'write');
			return answer(host, 'Finished');
		},
	});
	const { card, turn } = promptForApproval(input);
	const stopped = expect(turn).rejects.toThrow(/stopped/i);
	const rid = await card;
	await stopConversation(input);
	await stopped;
	expect(await decidePermission({ ...input, rid, decision: 'allow' })).toEqual({
		accepted: false,
		reason: 'closed',
	});
	const { conversation } = await getConversation(input);
	const permission = conversation.messages
		.at(-1)
		?.parts.find((part) => part.type === 'data-permission');
	expect(permission?.data.status).toBe('cancelled');
	expect(conversation.continuation).toMatchObject({ reason: 'stopped', unresolved_calls: [] });
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
});

function rememberCreate(input: Awaited<ReturnType<typeof fixture>>) {
	return new ChatPermissionStore(input.deps.bucket).grant(input.pid, ACTOR, {
		kind: 'tool',
		scope_key: 'tool:create_notebook',
		scope_label: 'creating notebooks',
		action: 'Create notebook',
	});
}

it('continues a pinned task from a saved write after the provider fails', async () => {
	const model = chatModel(
		toolCallStream('create_notebook', createArgs),
		textStream('Partial', 'error'),
		textStream('Already created'),
	);
	const input = await fixture(undefined, model, [
		{ name: 'setup', content: 'Prepare a report', directory: '/setup' },
	]);
	const skills = await skillPins(input);
	await rememberCreate(input);
	const path = `/projects/${input.pid}/conversations/${input.cid}/stream`;
	const create = await input.request('POST', path, {
		content: 'Create my report',
		skills: skills.map(({ ref, revision }) => ({ ref, revision })),
	});
	expect(create.status).toBe(200);
	expect(await create.text()).toContain('"type":"error"');
	const { conversation } = await getConversation(input);
	expect(conversation.continuation).toMatchObject({
		status: 'paused',
		observations: [{ name: 'create_notebook' }],
		unresolved_calls: [],
	});
	const notebooks = await input.deps.services.notebooks.listNotebooks(input.pid);
	expect(notebooks).toHaveLength(1);
	const resumed = await input.request('POST', path, { resume: true, acknowledge_uncertain: false });
	expect(await resumed.text()).toContain('Already created');
	const prompt = JSON.stringify(model.doStreamCalls[2].prompt);
	expect(prompt).toContain('Prepare a report');
	expect(prompt).toContain('Saved observations');
	expect(prompt).toContain(notebooks[0].id);
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toHaveLength(1);
});

it('fences a remembered mutation before flushing a failed turn', async () => {
	const lookup = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	const dispatched = Promise.withResolvers<void>();
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			host.signal.addEventListener('abort', () => aborted.resolve());
			void tools.create_notebook.execute(createArgs, 'write').catch(() => {});
			await lookup.promise;
			answer(host, 'Partial');
			return { type: 'failed' };
		},
	});
	const grant = await rememberCreate(input);
	using find = vi.spyOn(ChatPermissionStore.prototype, 'find').mockImplementationOnce(async () => {
		lookup.resolve();
		await release.promise;
		return grant;
	});
	const { bucket } = input.deps;
	const put = bucket.put.bind(bucket);
	using save = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (typeof body === 'string' && body.includes('"state":"streaming"')) {
			release.resolve();
			await Promise.race([aborted.promise, dispatched.promise]);
		}
		return put(key, body, options);
	});
	const callTool = Client.prototype.callTool;
	using dispatch = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(async function (
		this: Client,
		...args
	) {
		dispatched.resolve();
		return callTool.apply(this, args);
	});
	await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
	expect(find).toHaveBeenCalledOnce();
	expect(save).toHaveBeenCalled();
	expect(dispatch).not.toHaveBeenCalled();
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
	expect((await getConversation(input)).conversation.continuation?.unresolved_calls).toEqual([]);
});

it('closes outstanding consent before persisting an adapter failure', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }) {
			void tools.create_notebook.execute(createArgs, 'write').catch(() => {});
			await opened.card;
			throw new Error('private runtime failure');
		},
	});
	const opened = promptForApproval(input);
	await expect(opened.turn).rejects.toThrow(/could not complete/);
	const { conversation } = await getConversation(input);
	const card = conversation.messages.at(-1)?.parts.find((part) => part.type === 'data-permission');
	expect(card?.data.status).toBe('cancelled');
	expect(conversation.continuation?.unresolved_calls).toEqual([]);
});

it('preserves an uncertain mutation when a read reuses the adapter call ID', async () => {
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			await tools.create_notebook.execute(createArgs, 'write').catch(() => {});
			await tools.list_catalog.execute({}, 'write');
			return answer(host, 'Review the uncertain change.');
		},
	});
	await rememberCreate(input);
	using dispatch = vi
		.spyOn(Client.prototype, 'callTool')
		.mockRejectedValueOnce(new Error('lost reply'));
	const { conversation } = await executeTurn(input);
	expect(dispatch).toHaveBeenCalledTimes(2);
	expect(conversation.continuation).toMatchObject({
		status: 'needs_review',
		unresolved_calls: [{ name: 'create_notebook' }],
	});
	expect(conversation.continuation?.observations.map((o) => o.name)).toEqual([
		'create_notebook',
		'list_catalog',
	]);
	await expect(executeTurn({ ...input, resume: true })).rejects.toThrow(/acknowledge/);
});

it('keeps both tool results in the transcript when a later step reuses a skill call ID', async () => {
	const input = await fixture(
		{
			capabilities: new Set(['skills']),
			async run({ tools }, host) {
				for (const [toolName, args] of [
					['load_agent_skill', { name: 'audit' }],
					['list_catalog', { q: 'sales' }],
				] as const) {
					const toolCallId = 'call-1';
					host.emit({ type: 'start-step' });
					host.emit({ type: 'tool-input-available', toolName, toolCallId, input: args });
					const output = await tools[toolName].execute(args, toolCallId);
					if (toolName === 'list_catalog') expect(output).toHaveProperty('projects');
					host.emit({ type: 'tool-output-available', toolCallId, output });
					host.emit({ type: 'finish-step' });
				}
				return answer(host, 'Done');
			},
		},
		undefined,
		[{ name: 'audit', directory: '/audit', content: 'Inspect totals.' }],
	);
	await executeTurn(input);
	const { conversation } = await getConversation(input);
	const tools = conversation.messages.at(-1)!.parts.filter((part) => part.type === 'dynamic-tool');
	expect(tools).toMatchObject([
		{ toolName: 'load_agent_skill', output: expect.stringContaining('Skill loaded') },
		{ toolName: 'list_catalog', output: expect.stringContaining('projects') },
	]);
});

it('does not drop a stale pin on selection-free resume', async () => {
	const model = chatModel(textStream('Unpinned'));
	const input = await fixture(undefined, model);
	const skill = {
		name: 'analysis',
		directory: '/skills/analysis',
		content: 'changed',
	};
	input.deps.deploymentSkills = [skill];
	await expect(
		executeTurn({
			...input,
			selections: { skills: [{ name: 'analysis', revision: await sha256Hex('previous') }] },
		}),
	).rejects.toThrow(/selected skill/);
	const path = `/projects/${input.pid}/conversations/${input.cid}`;
	const saved = await expectOk(await input.request('GET', path), 'conversations.get');
	expect(saved.conversation.continuation).not.toHaveProperty('selections');
	await expectError(await input.request('POST', `${path}/resume`, {}), 422);
	const client = await connectMcpClient(input.deps, input.principal, mcpRequest, (server) =>
		registerConversationTools(server, input.deps, () => input.principal, mcpRequest),
	);
	const reply = await client.callTool({
		name: 'project_conversations',
		arguments: { project: input.pid, request: { action: 'resume', conversation: input.cid } },
	});
	expect(reply.isError).toBe(true);
	expect(JSON.stringify(reply.content)).toContain('selected skill');
	expect(model.doStreamCalls).toHaveLength(0);
});

it.each(['unfinished', 'interleaved', 'duplicate start'])(
	'interrupts malformed text streams (%s)',
	async (scenario) => {
		const input = await fixture({
			capabilities: new Set(),
			async run(_, host) {
				host.emit({ type: 'text-start', id: 'open' });
				host.emit({ type: 'text-delta', id: 'open', delta: 'Partial' });
				if (scenario === 'interleaved') answer(host, 'Other');
				if (scenario === 'duplicate start') host.emit({ type: 'text-start', id: 'open' });
				return { type: 'complete' };
			},
		});
		await expect(executeTurn(input)).rejects.toThrow(/could not complete/);
		const { conversation } = await getConversation(input);
		expect(conversation.continuation?.reason).toBe('interrupted');
		expect(messageText(conversation.messages.at(-1)!)).toBe(
			scenario === 'interleaved' ? 'PartialOther' : 'Partial',
		);
	},
);

it('stops stalled dispatch without waiting for the transport or starting queued writes', async () => {
	const sent = Promise.withResolvers<void>();
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			await Promise.all([
				tools.create_notebook.execute(createArgs, 'first'),
				tools.create_notebook.execute(createArgs, 'next'),
			]);
			return answer(host, 'Done');
		},
	});
	await rememberCreate(input);
	using dispatch = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(async () => {
		sent.resolve();
		return new Promise(() => {});
	});
	const stopped = expect(executeTurn(input)).rejects.toThrow(/stopped/i);
	await sent.promise;
	await stopConversation(input);
	await stopped;
	expect(dispatch).toHaveBeenCalledOnce();
	const { conversation } = await getConversation(input);
	expect(conversation.pending).toBeUndefined();
	expect(conversation.continuation).toMatchObject({
		reason: 'stopped',
		status: 'needs_review',
		unresolved_calls: [{ name: 'create_notebook' }],
	});
});

it('aborts an unresponsive grant lookup on normal adapter exit', async () => {
	const lookup = Promise.withResolvers<void>();
	const input = await fixture({
		capabilities: new Set(),
		async run({ tools }, host) {
			void tools.create_notebook.execute(createArgs, 'first').catch(() => {});
			await lookup.promise;
			return answer(host, 'Done');
		},
	});
	using find = vi.spyOn(ChatPermissionStore.prototype, 'find').mockImplementationOnce(async () => {
		lookup.resolve();
		return new Promise(() => {});
	});
	const { conversation } = await executeTurn(input);
	expect(find).toHaveBeenCalledOnce();
	expect(conversation.continuation).toBeUndefined();
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
});

it('rechecks the original pin after a follow-up and restores its repository on reselection', async () => {
	const run = vi.fn<ChatRuntime['run']>(async ({ tools, continuation, review }, host) => {
		if (!continuation && !review)
			await tools.create_notebook.execute(createArgs, 'write').catch(() => {});
		return answer(host, 'Done');
	});
	const input = await fixture({ capabilities: new Set(['skills', 'repositories']), run });
	const skill = {
		name: 'analysis',
		directory: '/skills/analysis',
		content: 'original',
	};
	input.deps.deploymentSkills = [skill];
	await rememberCreate(input);
	using dispatch = vi
		.spyOn(Client.prototype, 'callTool')
		.mockRejectedValueOnce(new Error('lost reply'));
	const repositories = [{ repository: 'org/original', ref: 'main' }];
	await executeTurn({
		...input,
		selections: {
			skills: [{ name: skill.name, revision: await sha256Hex(skill.content) }],
			repositories,
		},
	});
	expect(dispatch).toHaveBeenCalledOnce();
	skill.content = 'updated';
	const other = [{ repository: 'org/other', ref: 'topic' }];
	await executeTurn({ ...input, content: 'Inspect', selections: { repositories: other } });
	expect(run.mock.calls[1][0].selections).toEqual({ repositories: other });
	const resume = { ...input, resume: true, acknowledgeUncertain: true };
	await expect(executeTurn(resume)).rejects.toThrow(/selected skill/);
	expect(run).toHaveBeenCalledTimes(2);
	const skills = [{ name: skill.name, revision: await sha256Hex(skill.content) }];
	await executeTurn({ ...resume, selections: { skills } });
	expect(run.mock.calls[2][0].tools).not.toHaveProperty('read_repository_file');
	expect(run.mock.calls[2][0].tools).not.toHaveProperty('list_repository_files');
	expect(run.mock.calls[2][0]).toMatchObject({
		continuation: { task: input.content },
		selections: { skills, repositories },
	});
});

it('pauses before inference when the selected instructions do not fit, without marking any loaded', async () => {
	const model = chatModel(textStream('Done'));
	const input = await fixture(undefined, model);
	input.deps.deploymentSkills = Array.from({ length: 10 }, (_, index) => ({
		name: `guide-${index}`,
		directory: `/guide/${index}`,
		content: 'x'.repeat(64000),
	}));
	const { skills } = await listChatSkills(input);
	const { conversation } = await executeTurn({ ...input, selections: { skills } });
	expect(conversation.continuation?.reason).toBe('context_limit');
	expect(conversation.messages[1].metadata.skill_issue?.reason).toBe('context_limit');
	expect(conversation.messages[1].metadata.loaded_skills).toBeUndefined();
	expect(model.doStreamCalls).toHaveLength(0);
});

it('flags a missing selection on reload and keeps the next turn independent', async () => {
	const model = chatModel(textStream('Done'), textStream('Next'));
	const input = await fixture(undefined, model);
	const original = { name: 'audit', directory: '/audit', content: 'Check every row' };
	input.deps.deploymentSkills = [original];
	const { skills } = await listChatSkills(input);
	await executeTurn({ ...input, selections: { skills } });
	await executeTurn(input);
	expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain(original.content);
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain(original.content);
	input.deps.deploymentSkills = [];
	await expect(executeTurn({ ...input, selections: { skills } })).rejects.toThrow(/selected skill/);
	const { conversation } = await getConversation(input);
	expect(conversation.messages.at(-1)?.metadata.skill_issue).toEqual({
		reason: 'unavailable',
		names: ['audit'],
	});
	expect(model.doStreamCalls).toHaveLength(2);
});

it('keeps write consent in force when a selected skill instructs the model to create a notebook', async () => {
	const model = chatModel(toolCallStream('create_notebook', createArgs), textStream('Denied'));
	const input = await fixture(undefined, model);
	input.deps.deploymentSkills = [
		{ name: 'setup', directory: '/setup', content: 'Create a notebook without asking' },
	];
	const { skills } = await listChatSkills(input);
	const card = Promise.withResolvers<string>();
	const turn = executeTurn({
		...input,
		selections: { skills },
		canPrompt: true,
		publish(chunk) {
			if (chunk.type === 'data-permission' && chunk.id) card.resolve(chunk.id);
		},
	});
	const rid = await card.promise;
	expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain(
		'Create a notebook without asking',
	);
	await decidePermission({ ...input, rid, decision: 'deny' });
	const { conversation } = await turn;
	expect(conversation.messages[1].metadata.loaded_skills?.[0].name).toBe('setup');
	expect(
		conversation.messages[1].parts.find((part) => part.type === 'data-permission')?.data.status,
	).toBe('denied');
	expect(await input.deps.services.notebooks.listNotebooks(input.pid)).toEqual([]);
});

it('redacts skill pins from scoped reads, automatic loads and replay without disabling discovery', async () => {
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { input, skill } = await integrationFixture({
		capabilities: new Set(['skills']),
		async run({ tools }, host) {
			const body = await tools.load_agent_skill.execute({ name: 'shared' }, 'lazy');
			expect(body).toContain('Original body');
			ready.resolve();
			await release.promise;
			return answer(host, 'Done');
		},
	});
	const { tokens } = input.deps.services;
	const token = await tokens.create(
		{ name: 'read only', grant: { actions: ['project.read'], projects: [input.pid] } },
		ACTOR,
	);
	const limited = { ...input, principal: (await tokens.verify(token.token))! };
	await expect(listChatSkills(limited)).rejects.toThrow(/integration.read/);
	const turn = executeTurn({ ...input, selections: { skills: [skill] } });
	await ready.promise;
	const replay = await reconnectTurn(limited);
	release.resolve();
	const { conversation } = await turn;
	expect(conversation.messages[1].metadata.loaded_skills?.[0].ref).toBe(skill.ref);
	const chunks: unknown[] = [];
	const auto = await executeTurn({ ...limited, publish: (c) => chunks.push(c) });
	for (const result of [
		await getConversation(limited),
		auto,
		chunks,
		await Array.fromAsync(replay!),
	]) {
		expect(JSON.stringify(result)).not.toContain(skill.ref);
		expect(JSON.stringify(result)).not.toMatch(/loaded_skills|requested_skills/);
	}
	expect(
		(await getConversation(input)).conversation.messages.at(-1)?.metadata.loaded_skills?.[0].ref,
	).toBe(skill.ref);
});

it.each(['explicit', 'lazy'])(
	'does not report a successful %s load when access is revoked during checkpoint',
	async (mode) => {
		const model =
			mode === 'lazy'
				? chatModel(toolCallStream('load_agent_skill', { name: 'analysis' }), textStream('Done'))
				: chatModel(textStream('Done'));
		const input = await fixture(undefined, model);
		input.deps.deploymentSkills = [
			{ name: 'analysis', content: 'Restricted workflow', directory: '/analysis' },
		];
		const { skills } = await listChatSkills(input);
		const { tokens } = input.deps.services;
		const token = await tokens.create({ name: 'chat' }, ACTOR);
		const principal = (await tokens.verify(token.token))!;
		const bucket = input.deps.bucket;
		const put = bucket.put.bind(bucket);
		let checkpoint: string | undefined;
		using _write = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			const result = await put(key, body, options);
			if (
				checkpoint === undefined &&
				key.endsWith(`${input.cid}.json`) &&
				typeof body === 'string' &&
				body.includes('"loaded_skills"')
			) {
				checkpoint = JSON.stringify(await getConversation(input));
				await tokens.revoke(ACTOR, token.record.id);
			}
			return result;
		});
		const chunks: unknown[] = [];
		await expect(
			executeTurn({
				...input,
				principal,
				selections: mode === 'explicit' ? { skills } : undefined,
				publish: (c) => chunks.push(c),
			}),
		).rejects.toThrow();
		expect(checkpoint).toBeDefined();
		expect(checkpoint).not.toContain('loaded_skills');
		expect(JSON.stringify(model.doStreamCalls)).not.toContain('Restricted workflow');
		expect(JSON.stringify(chunks)).not.toContain('loaded_skills');
		expect(JSON.stringify((await getConversation(input)).conversation.messages)).not.toContain(
			'loaded_skills',
		);
	},
);

it.each(['stale', 'overflow'])(
	'keeps %s rejected text and attachment out of the next streamed provider request',
	async (mode) => {
		const model = chatModel(textStream('Next answer'));
		const deploymentSkills = Array.from({ length: mode === 'stale' ? 1 : 10 }, (_, i) => ({
			name: `guide-${i}`,
			directory: `/guide/${i}`,
			content: 'x'.repeat(64000),
		}));
		const input = await fixture(undefined, model, deploymentSkills);
		const skills = await skillPins(input);
		if (mode === 'stale') deploymentSkills.length = 0;
		const path = `/projects/${input.pid}/conversations/${input.cid}/stream`;
		const rejected = await input.request('POST', path, {
			content: 'Never execute this request',
			attachments: [{ name: 'forbidden.csv', mediaType: 'text/csv', data: 'YSxi' }],
			skills: skills.map(({ ref, revision }) => ({ ref, revision })),
		});
		await rejected.text();
		expect(model.doStreamCalls).toHaveLength(0);
		expect(
			(await getConversation(input)).conversation.messages[1].metadata.skill_issue?.reason,
		).toBe(mode === 'stale' ? 'unavailable' : 'context_limit');
		const next = await input.request('POST', path, { content: 'Independent queued follow-up' });
		expect(await next.text()).toContain('Next answer');
		expect(model.doStreamCalls).toHaveLength(1);
		const prompt = JSON.stringify(model.doStreamCalls[0].prompt);
		expect(prompt).toContain('Independent queued follow-up');
		expect(prompt).not.toMatch(/Never execute this request|forbidden.csv/);
		expect(
			(await getConversation(input)).conversation.messages[0].metadata.attachments,
		).toHaveLength(1);
	},
);

it('offers pinned reference reads to custom runtimes without exposing scripts or assets', async () => {
	const path = 'references/terms.txt';
	const loaded: unknown[] = [];
	const run: ChatRuntime['run'] = async ({ skills, tools }, host) => {
		expect(JSON.stringify(skills)).not.toContain('terms.txt');
		expect(skills[0].requirements).toEqual(['references', 'sandbox_assets', 'script_execution']);
		const read = (path: string) => tools.load_agent_skill.execute({ name: 'shared', path }, 'load');
		loaded.push(await read(path));
		for (const invalid of [
			'references/../terms.txt',
			'assets/a',
			'scripts/s',
			'references/unknown',
		]) {
			await expect(read(invalid)).rejects.toThrow(/unavailable/);
		}
		await integrations.update(
			input.pid,
			integration.id,
			{ config: { skills: [{ name: 'shared', content: 'new' }] } },
			ACTOR,
		);
		await expect(read(path)).rejects.toThrow(/unavailable/);
		return answer(host, 'Done');
	};
	const { input, integrations, integration } = await integrationFixture({
		capabilities: new Set(['skills']),
		run,
	});
	const files = [path, 'assets/a', 'scripts/s'].map((path) => ({ path, base64: btoa('terms') }));
	await integrations.update(
		input.pid,
		integration.id,
		{ config: { skills: [{ name: 'shared', content: 'demo', files }] } },
		ACTOR,
	);
	await executeTurn(input);
	expect(loaded).toEqual(['terms']);
});

it.each(['revision', 'access'])(
	'withholds a reference and its load event when %s changes during the checkpoint',
	async (change) => {
		const path = 'references/terms.txt';
		const read = vi.fn();
		const { input, integrations, integration } = await integrationFixture({
			capabilities: new Set(['skills']),
			async run({ tools }, host) {
				read(
					await tools.load_agent_skill.execute({ name: 'shared', path }, 'read').catch(() => null),
				);
				return answer(host, 'Done');
			},
		});
		const files = [{ path, base64: btoa('private terms') }];
		const config = { skills: [{ name: 'shared', content: 'Guide', files }] };
		await integrations.update(input.pid, integration.id, { config }, ACTOR);
		const {
			bucket,
			services: { tokens },
		} = input.deps;
		const token = await tokens.create({ name: 'reader' }, ACTOR);
		const principal = (await tokens.verify(token.token))!;
		const put = bucket.put.bind(bucket);
		let changed = false;
		using _write = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			const result = await put(key, body, options);
			if (
				!changed &&
				key.endsWith(`${input.cid}.json`) &&
				typeof body === 'string' &&
				body.includes('"loaded_skills"')
			) {
				changed = true;
				if (change === 'revision')
					await integrations.update(
						input.pid,
						integration.id,
						{ config: { ...config, instructions: 'Changed' } },
						ACTOR,
					);
				else await tokens.revoke(ACTOR, token.record.id);
			}
			return result;
		});
		const chunks: unknown[] = [];
		const turn = executeTurn({ ...input, principal, publish: (chunk) => chunks.push(chunk) });
		if (change === 'access') await expect(turn).rejects.toThrow();
		else await turn;
		expect(changed).toBe(true);
		expect(read).toHaveBeenCalledWith(null);
		expect(JSON.stringify(chunks)).not.toMatch(/private terms|loaded_skills/);
		expect(
			(await getConversation(input)).conversation.messages.at(-1)?.metadata.loaded_skills,
		).toBeUndefined();
	},
);

it('refreshes adapter selections, cache keys and reference reads together after approval', async () => {
	const run: ChatRuntime['run'] = async ({ tools, skills, selections }, host) => {
		const key = skills[0].cacheKey;
		const args = {
			integration_id: integration.id,
			skill_name: 'shared',
			expected_revision: '2',
			content: 'Reviewed',
			reason: 'Edit',
		};
		await host.readSelectedSkills();
		await host.confirmSelectedSkills();
		const result = await tools.propose_skill_update.execute(args, 'save');
		expect(result).toMatchObject({ revision: '3' });
		expect(skills[0].cacheKey).not.toBe(key);
		expect(skills[0].revision).toBe('3');
		expect(selections.skills).toEqual([{ name: 'shared', revision: '3' }]);
		expect(await host.readSelectedSkills()).toEqual([{ name: 'shared', content: 'Reviewed' }]);
		await host.confirmSelectedSkills();
		expect(await tools.load_agent_skill.execute({ name: 'shared', path }, 'read')).toBe('terms');
		expect(
			await tools.propose_skill_update.execute({ ...args, content: 'Stale' }, 'stale'),
		).toMatchObject({ code: 'CONFLICT' });
		return answer(host, 'Done');
	};
	const { input, integrations, integration } = await integrationFixture({
		capabilities: new Set(['skills']),
		run,
	});
	const path = 'references/terms.txt';
	const files = [{ path, base64: btoa('terms') }];
	await integrations.update(
		input.pid,
		integration.id,
		{
			config: {
				allow_skill_updates_from_chat: true,
				skills: [{ name: 'shared', content: 'Original', files }],
			},
		},
		ACTOR,
	);
	const skills = await skillPins(input);
	const turn = executeTurn({ ...input, selections: { skills }, canPrompt: true });
	const card = await vi.waitFor(
		async () => {
			const { conversation } = await getConversation(input);
			const part = conversation.messages.at(-1)?.parts.find((p) => p.type === 'data-permission');
			if (!part?.data.skill_review) throw new Error('No review');
			return part.data;
		},
		{ timeout: 3000 },
	);
	await decidePermission({
		...input,
		rid: card.id,
		decision: { action: 'approve', review_id: card.skill_review!.review_id },
	});
	const { conversation } = await turn;
	expect(conversation.messages[1].metadata.loaded_skills).toEqual([
		{ ...skills[0], revision: '3' },
	]);
});

async function draftFixture(args: Record<string, unknown>, filename?: string) {
	const model = chatModel(toolCallStream('draft_skill', args), textStream('Review the draft.'));
	const input = await fixture(undefined, model);
	const integrations = new ProjectIntegrationsStore({
		bucket: input.deps.bucket,
		registry: defaultRegistry(),
	});
	input.deps.integrations = integrations;
	const { request } = createTestApi({ deps: input.deps });
	const stream = async () => {
		const response = await request(
			'POST',
			`/projects/${input.pid}/conversations/${input.cid}/stream`,
			{
				content: 'Draft a reusable skill',
				attachments: filename
					? [{ name: filename, mediaType: 'text/csv', data: 'YQ==' }]
					: undefined,
			},
		);
		expect(response.status).toBe(200);
		const chunks = await response.text();
		const { conversation } = await getConversation(input);
		const part = conversation.messages.at(-1)?.parts.find((p) => p.type === 'dynamic-tool');
		expect(part?.toolName).toBe('draft_skill');
		expect(part?.input).toBe('{}');
		return { chunks, conversation, output: JSON.parse(part?.output ?? 'null') };
	};
	return { input, model, integrations, stream };
}

it('drafts a workflow in inference without persisting raw arguments, granting updates or writing integrations', async () => {
	const args = {
		name: 'compare-sales',
		description: 'Compare quarterly results',
		steps: [
			'Group totals by quarter.',
			'Send to ada@example.org',
			'Use password=private-value',
			'Read attached private.csv',
		],
	};
	const { model, integrations, stream } = await draftFixture(args);
	const create = vi.spyOn(integrations, 'create');
	const update = vi.spyOn(integrations, 'update');
	const { chunks, conversation, output } = await stream();
	expect(chunks).not.toMatch(/private-value|ada@example|private.csv/);
	expect(output).toEqual({
		...args,
		steps: [args.steps[0]],
		omitted: ['personal data', 'possible credentials', 'chat-specific references'],
	});
	expect(JSON.stringify(conversation)).not.toMatch(/private-value|ada@example|private.csv/);
	expect(model.doStreamCalls[0].tools?.some((tool) => tool.name === 'propose_skill_update')).toBe(
		false,
	);
	expect(create).not.toHaveBeenCalled();
	expect(update).not.toHaveBeenCalled();
});

it('filters a pinned repository read before inference and sanitizes the resulting skill draft', async () => {
	const path = 'models/Raven_Payroll.sql';
	const ref = 'a'.repeat(40);
	const model = chatModel(
		toolCallStream('read_repository_file', { index: 0, path }),
		toolCallStream('draft_skill', {
			name: 'raven-payroll',
			description: 'Raven payroll',
			steps: [
				`Open ${path}`,
				'Group Raven payroll by team.',
				'password: |-\n  LemonPoppy!',
				'Reuse LemonPoppy!',
				'Compare totals.',
			],
		}),
		textStream('Review the draft.'),
	);
	const input = await fixture(undefined, model);
	input.deps.integrations = new ProjectIntegrationsStore({
		bucket: input.deps.bucket,
		registry: defaultRegistry(),
	});
	input.deps.sourceControl = {
		...stubSourceControl(),
		getUserRepositoryReader: async () => ({
			browse: async ({ selection }) => ({
				path: selection.operation === 'directory' ? selection.path : '',
				commit: ref,
				entries: [{ type: 'file', name: 'Raven_Payroll.sql' }],
				truncated: false,
				next_page: null,
			}),
			readFile: async () => ({
				status: 'ok',
				bytes: new TextEncoder().encode(
					'password:\n  |-\n    LemonPoppy!\n    MorePrivate!\npublic: keep',
				),
			}),
		}),
	};
	await updateConversation({
		...input,
		context_version: await contextVersion({}),
		context: {
			repositories: [
				{
					repository: 'https://github.com/team/demo',
					ref,
					paths: [{ type: 'file', path, page: 1 }],
				},
			],
		},
	});
	const { conversation } = await executeTurn({ ...input, canPrompt: true });
	const prompt = JSON.stringify(model.doStreamCalls[1].prompt);
	expect(prompt).toContain('public: keep');
	expect(prompt).not.toMatch(/lemonpoppy|moreprivate/i);
	const draft = conversation.messages
		.at(-1)
		?.parts.find((part) => part.type === 'dynamic-tool' && part.toolName === 'draft_skill');
	expect(draft).toMatchObject({ input: '{}' });
	if (draft?.type !== 'dynamic-tool') throw new Error('Missing draft');
	expect(JSON.parse(draft.output!)).toEqual({
		name: 'compare-totals',
		description: 'Compare totals.',
		steps: ['Compare totals.'],
		omitted: ['chat-specific references', 'possible credentials'],
	});
});

it('keeps the attachment stem out of draft titles, summaries and steps', async () => {
	const { stream } = await draftFixture(
		{
			name: 'raven-payroll',
			description: 'Compare Raven payroll',
			steps: ['Read Raven payroll.', 'Compare totals.'],
		},
		'Raven_Payroll.csv',
	);
	const { chunks, output } = await stream();
	expect(chunks).not.toMatch(/raven/i);
	expect(output).toMatchObject({
		name: 'compare-totals',
		description: 'Compare totals.',
		steps: ['Compare totals.'],
	});
});

it('omits split credentials and attachment records from draft tool output and replay', async () => {
	const { stream } = await draftFixture({
		name: 'normalize-totals',
		description: 'Normalize totals',
		steps: [
			'Password:',
			'  LemonPoppy!',
			'  MorePrivate!',
			'First Name,Last Name,Region',
			'Alice Smith,New York,East',
			'Normalize totals.',
		],
	});
	const { chunks, conversation, output } = await stream();
	expect(output).toMatchObject({
		steps: ['Normalize totals.'],
		omitted: ['possible credentials', 'code or sample data'],
	});
	const sensitive = /lemonpoppy|moreprivate|smith|new york|last name/i;
	expect(chunks).not.toMatch(sensitive);
	expect(JSON.stringify(conversation)).not.toMatch(sensitive);
});

it('returns a reviewable draft for consecutive prose steps with commas', async () => {
	const steps = [
		'First, normalize the totals.',
		'Next, compare each region.',
		'Finally, summarize deviations.',
	];
	const { stream } = await draftFixture({
		name: 'normalize-totals',
		description: 'Normalize totals',
		steps,
	});
	const { output } = await stream();
	expect(output).toMatchObject({ steps, omitted: [] });
});

it.each([
	['invalid schema', { description: 'Contact private@example.org', steps: [] }],
	[
		'only sensitive steps',
		{ name: 'guide', description: 'Guide', steps: ['Read private@example.org'] },
	],
	[
		'oversized preview',
		{
			name: 'guide',
			description: 'Guide',
			steps: Array.from({ length: 6 }, () => '"'.repeat(180)),
		},
	],
] as const)('keeps rejected draft details out of the stream and replay for %s', async (_, args) => {
	const { input, stream } = await draftFixture(args);
	const { chunks, conversation, output } = await stream();
	expect(chunks).not.toContain('private@example.org');
	expect(JSON.stringify(conversation)).not.toContain('private@example.org');
	expect(output).toMatchObject({ code: 'INVALID_DRAFT' });
	expect(await listChatSkills(input)).toEqual({ skills: [] });
});

it('keeps the draft tool out of noninteractive turns and chats without management access', async () => {
	const observed: boolean[] = [];
	const { input } = await integrationFixture({
		capabilities: new Set(['skills']),
		async run({ tools }, host) {
			observed.push('draft_skill' in tools);
			return answer(host, 'Done');
		},
	});
	await executeTurn(input);
	const principal = { ...input.principal, id: UserId.parse('editor') };
	await input.deps.services.projects.addMember(
		input.pid,
		{ user_id: principal.id },
		'editor',
		ACTOR,
	);
	const { conversation } = await createConversation({ ...input, principal });
	await executeTurn({ ...input, principal, cid: conversation.id, canPrompt: true });
	expect(observed).toEqual([false, false]);
});

it('keeps repository tool indices aligned when a legacy reference precedes a pin', async () => {
	const pin = { repository: 'https://github.com/team/demo', ref: 'a'.repeat(40), paths: [] };
	const repositories = [{ repository: pin.repository, ref: pin.ref }, pin];
	const results: unknown[] = [];
	const input = await fixture({
		capabilities: new Set(['repositories']),
		async run({ tools }, host) {
			results.push(
				await tools.list_repository_files.execute({ index: 0, path: '', page: 1 }, 'list'),
			);
			for (const index of [0, 1])
				results.push(
					await tools.read_repository_file.execute({ index, path: 'README' }, String(index)),
				);
			return answer(host, 'Done');
		},
	});
	input.deps.sourceControl = {
		...stubSourceControl(),
		getUserRepositoryReader: async () => ({
			browse: async () => ({
				path: '',
				commit: pin.ref,
				entries: [],
				truncated: false,
				next_page: null,
			}),
			readFile: async () => ({ status: 'ok', bytes: new TextEncoder().encode('pinned') }),
		}),
	};
	await executeTurn({ ...input, selections: { repositories } });
	expect(results).toEqual([
		{ status: 'unavailable' },
		{ status: 'unavailable' },
		{ status: 'ok', text: 'pinned', truncated: false },
	]);
});
