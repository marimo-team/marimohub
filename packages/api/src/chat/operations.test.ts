import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
	contextVersion,
	CHAT_LIMITS,
	ChatPermissionStore,
	ConversationService,
} from '@marimo-hub/core/chat';
import {
	IdentityService,
	ProjectId,
	defaultRegistry,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
} from '@marimo-hub/core';
import { describe, expect, it, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import { NotFoundError, UnavailableError } from '@marimo-hub/core/errors';
import { withRequestMemo } from '../requestMemo';
import { createInitializedBucket, createTestApi, expectOk } from '../testing';
import {
	chatAi,
	chatModel,
	chatRepository,
	finish,
	hangingStream,
	toolCallStream,
	textStream,
} from '../testing/chat';
import { rateMessage } from './feedback';
import type { ChatTraceBatch } from './tracing';
import { startChatTrace } from './tracing';
import {
	createConversation,
	deleteConversation,
	executeTurn,
	getConversation,
	reconnectTurn,
	stopConversation,
} from './operations';

const principal: AuthenticatedPrincipal = {
	id: ACTOR,
	email: 'actor@example.com',
	credential: { kind: 'development' },
};

describe('executeTurn', () => {
	it.each([
		['revoked', null],
		['lowered', makeSubjectContext({ classification: 'UNCLASSIFIED' })],
	])('rejects the answer when clearance is %s during the turn', async (_name, revoked) => {
		const security = localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext());
		const resolve = vi.spyOn(security.subjectContext!, 'resolve');
		const model = new MockLanguageModelV3({
			modelId: 'configured-model',
			doStream: async () => {
				resolve.mockResolvedValue(revoked);
				return textStream('The secret answer');
			},
		});
		const api = createTestApi({
			bucket: await createInitializedBucket(),
			deps: { ...chatAi(model), resourceSecurity: security },
		});
		const project = await expectOk(
			await api.request('POST', '/projects', { name: 'Sales', description: 'd' }),
			'projects.create',
			201,
		);
		const id = ProjectId.parse(project.id);
		await api.deps.services.projects.setSecurityLabels(
			id,
			{ classification: 'SECRET', compartments: [] },
			ACTOR,
		);
		const deps = withRequestMemo(api.deps);
		const context = { deps, principal, pid: id };
		const { conversation } = await createConversation(context);

		await expect(
			executeTurn({ ...context, cid: conversation.id, content: 'hello' }),
		).rejects.toBeInstanceOf(NotFoundError);
		expect(model.doStreamCalls).toHaveLength(1);
		resolve.mockResolvedValue(makeSubjectContext());
		const saved = await getConversation({
			...context,
			deps: withRequestMemo(api.deps),
			cid: conversation.id,
		});
		expect(saved.conversation.last_error).toBeTruthy();
	});
});

it('passes the redacted traceback tail to the next model step after a failed execution', async () => {
	const model = chatModel(toolCallStream('execute_code', { session_id: 'session', code: 'f()' }), {
		stream: new ReadableStream({
			start(controller) {
				controller.enqueue(finish('length'));
				controller.close();
			},
		}),
	});
	const { input, exportBatch } = await tracedTurnFixture(model);
	await new ChatPermissionStore(input.deps.bucket).grant(input.pid, ACTOR, {
		kind: 'tool',
		scope_key: 'tool:execute_code',
		scope_label: 'running code',
		action: 'Run code',
	});
	const trace =
		'Traceback (most recent call last):\n  File "analysis.py", line 12, in f\nValueError: {"context": {"access_token": "private-value"}}';
	const call = vi.spyOn(Client.prototype, 'callTool').mockResolvedValueOnce({
		isError: true,
		content: [],
		structuredContent: {
			success: false,
			completed: false,
			timedOut: true,
			session_id: 'session',
			truncated: true,
			stdout: 'x'.repeat(24000),
			stderr: 'older warnings',
			stderrTail: `${'w'.repeat(16000)}\n${trace}`,
		},
	});
	try {
		await executeTurn(input);
		const batch = await exportBatch();
		const tool = batch.children.find((span) => span.operation === 'execute_tool');
		expect(tool).toMatchObject({
			failed: true,
			attributes: {
				'marimohub.tool.outcome': 'error',
				'gen_ai.tool.call.result': expect.stringContaining('"timedOut":true'),
			},
		});
		expect(JSON.stringify(batch)).not.toContain('private-value');
		expect(batch.root.attributes['marimohub.turn.outcome']).toBe('paused');
		const reply = model.doStreamCalls[1].prompt.find((message) => message.role === 'tool');
		expect(reply?.content).toMatchObject([
			{
				output: {
					type: 'error-text',
					value: expect.stringContaining(trace.replace('private-value', '[Redacted]')),
				},
			},
		]);
		expect(JSON.stringify(reply)).not.toContain('w'.repeat(3001));
		const { conversation } = await getConversation(input);
		expect(JSON.stringify(conversation.messages)).not.toContain('analysis.py');
		const saved = conversation.continuation?.observations[0]?.result;
		expect(saved).toContain('"session_id":"session"');
		expect(saved).toContain('"timedOut":true');
		expect(saved).toContain('"completed":false');
		expect(saved).toContain(trace.replace('private-value', '[Redacted]'));
		expect(saved).not.toContain('private-value');
	} finally {
		call.mockRestore();
	}
});

it('inherits org and project instructions and loads skills, refreshing on the next turn', async () => {
	const model = chatModel(
		toolCallStream('load_agent_skill', { name: 'analytics' }),
		textStream('Done'),
		textStream('Updated'),
	);
	const { integrations, org, input } = await contextFixture(model);
	await org.create(
		{
			kind: 'agent_context',
			name: 'org',
			config: {
				instructions: 'Use org conventions.',
				skills: [
					{
						name: 'analytics',
						content: '---\ndescription: Analyze datasets\n---\nUse the special analytics workflow.',
					},
				],
			},
		},
		ACTOR,
	);
	const local = await integrations.create(
		input.pid,
		{
			kind: 'agent_context',
			name: 'project',
			config: {
				instructions: 'Use project conventions.',
				skills: [{ name: 'project-skill', content: '# Project skill' }],
			},
		},
		ACTOR,
	);
	await executeTurn({ ...input, content: 'Analyze data' });
	const first = JSON.stringify(model.doStreamCalls[0].prompt);
	expect(first).toContain('Use org conventions.');
	expect(first).toContain('Use project conventions.');
	expect(first).toContain('Analyze datasets');
	expect(first).toContain('project-skill');
	expect(first).not.toContain('Use the special analytics workflow.');
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain(
		'Use the special analytics workflow.',
	);
	await integrations.update(
		input.pid,
		local.id,
		{ config: { instructions: 'Updated project conventions.' } },
		ACTOR,
	);
	await executeTurn({ ...input, content: 'Continue' });
	const updated = model.doStreamCalls[2].prompt.filter((message) => message.role === 'system');
	expect(JSON.stringify(updated)).toContain('Updated project conventions.');
	expect(JSON.stringify(updated)).not.toContain('Use project conventions.');
});

it('lists image skill paths and loads their instructions without an integration', async () => {
	const model = chatModel(
		toolCallStream('load_agent_skill', { name: 'seasonal' }),
		textStream('Done'),
	);
	const { input } = await contextFixture(model);
	input.deps.deploymentSkills = [
		{
			name: 'seasonal',
			directory: '/skills/anomalies/seasonal',
			description: 'Find seasonal anomalies',
			content: 'Run scripts/seasonal.py',
		},
	];
	await executeTurn(input);
	const first = JSON.stringify(model.doStreamCalls[0].prompt);
	expect(first).toContain('/skills/anomalies/seasonal');
	expect(first).toContain('Find seasonal anomalies');
	expect(first).not.toContain('Run scripts/seasonal.py');
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('Run scripts/seasonal.py');
});

async function contextFixture(model = chatModel(textStream('Done'))) {
	const bucket = await createInitializedBucket();
	const options = { bucket, registry: defaultRegistry() };
	const integrations = new ProjectIntegrationsStore(options);
	const org = new OrgIntegrationsStore(options);
	const api = createTestApi({ bucket, deps: { ...chatAi(model), integrations } });
	const project = await expectOk(
		await api.request('POST', '/projects', { name: 'Context', description: '' }),
		'projects.create',
		201,
	);
	const pid = ProjectId.parse(project.id);
	const context = { deps: withRequestMemo(api.deps), principal, pid };
	const { conversation } = await createConversation(context);
	return {
		integrations,
		org,
		model,
		input: { ...context, cid: conversation.id, content: 'Help with this project' },
	};
}

it('releases a stopped turn while inherited instructions are still loading', async () => {
	const { integrations, input, model } = await contextFixture();
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(integrations, 'resolveAgentContext').mockImplementationOnce(async () => {
		reading.resolve();
		await release.promise;
		return { skills: [], instructions: '' };
	});
	try {
		const stopped = expect(executeTurn(input)).rejects.toThrow(/stopped/i);
		await reading.promise;
		await stopConversation(input);
		await stopped;
		const { conversation } = await getConversation(input);
		expect(conversation.pending).toBeUndefined();
		expect(conversation.continuation?.reason).toBe('stopped');
		expect(model.doStreamCalls).toHaveLength(0);
	} finally {
		release.resolve();
	}
});

it('does not stop a resumed turn when a duplicate stop acknowledgement arrives late', async () => {
	const { input } = await contextFixture(chatModel(hangingStream(), textStream('Resumed')));
	const streaming = Promise.withResolvers<void>();
	const first = executeTurn({
		...input,
		publish(chunk) {
			if (chunk.type === 'text-delta') streaming.resolve();
		},
	});
	const stopped = expect(first).rejects.toThrow(/stopped/i);
	await streaming.promise;

	const committed = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = ConversationService.prototype.requestStop;
	const stop = vi
		.spyOn(ConversationService.prototype, 'requestStop')
		.mockImplementationOnce(async function (this: ConversationService, ...args) {
			const result = await original.apply(this, args);
			committed.resolve();
			await release.promise;
			return result;
		});
	try {
		const slowStop = stopConversation(input);
		await committed.promise;
		await stopConversation(input);
		await stopped;

		const resumed = executeTurn({ ...input, resume: true, onStarted: () => release.resolve() });
		await expect(slowStop).resolves.toEqual({ stopped: true });
		const { conversation } = await resumed;
		expect(conversation.messages.at(-1)?.parts).toMatchObject([{ type: 'text', text: 'Resumed' }]);
	} finally {
		release.resolve();
		stop.mockRestore();
	}
});

it('keeps the notebook chosen by the user while chat is opening a newly launched notebook', async () => {
	const { input } = await contextFixture(
		chatModel(
			toolCallStream('create_notebook', { title: 'New', launch: true }),
			textStream('Done'),
		),
	);
	const { deps, pid, cid } = input;
	const create = (title: string) =>
		deps.services.notebooks.createNotebook(pid, { title, description: '', code: '' }, ACTOR);
	const selected = await create('Selected');
	const launched = await create('New');
	await new ChatPermissionStore(deps.bucket).grant(pid, ACTOR, {
		kind: 'tool',
		scope_key: 'tool:create_notebook',
		scope_label: 'creating notebooks',
		action: 'Create a notebook',
	});
	const call = vi.spyOn(Client.prototype, 'callTool').mockResolvedValueOnce({
		content: [],
		structuredContent: { notebook_id: launched.id, launched: true },
	});
	const put = deps.bucket.put.bind(deps.bucket);
	let switched = false;
	const write = vi.spyOn(deps.bucket, 'put').mockImplementation(async (key, body, options) => {
		if (
			!switched &&
			typeof body === 'string' &&
			body.includes(`"working_notebook":"${launched.id}"`)
		) {
			switched = true;
			await new ConversationService(deps.bucket).setWorkingNotebook(pid, ACTOR, cid, selected.id);
		}
		return put(key, body, options);
	});
	try {
		const { conversation } = await executeTurn(input);
		expect(switched).toBe(true);
		expect(conversation.working_notebook).toBe(selected.id);
	} finally {
		write.mockRestore();
		call.mockRestore();
	}
});

it('includes the newest unresolved write in inference after two interrupted turns', async () => {
	const { input, model } = await contextFixture();
	const { deps, pid, cid } = input;
	const service = new ConversationService(deps.bucket);
	await service.send(pid, ACTOR, cid, 'Create reports', async (_messages, turn) => {
		for (let i = 0; i < CHAT_LIMITS.toolCallsPerTurn; i++) {
			const call = { id: String(i), name: 'create_notebook' };
			await turn.checkpoint({ ...call, type: 'tool_started' });
			await turn.checkpoint({
				...call,
				type: 'tool_completed',
				result: 'Lost reply',
				outcome: 'uncertain',
			});
		}
		return [{ type: 'text', text: 'Check the notebooks.' }];
	});
	await expect(
		service.resume(
			pid,
			ACTOR,
			cid,
			async (_messages, turn) => {
				await turn.checkpoint({ type: 'tool_started', name: 'run_job', id: 'job' });
				throw new Error('Interrupted');
			},
			{ acknowledgeUncertain: true },
		),
	).rejects.toThrow('Interrupted');
	const latest = (await service.get(pid, ACTOR, cid)).continuation!.unresolved_calls.at(-1)!;
	expect(latest.name).toBe('run_job');
	await executeTurn({ ...input, resume: true, acknowledgeUncertain: true });
	expect(JSON.stringify(model.doStreamCalls[0].prompt)).toContain(latest.id);
});

it('does not leave a live stream when authorization expires while staging attachments', async () => {
	const { input, model } = await contextFixture();
	const expires = Date.now() + 60_000;
	const clock = vi.spyOn(Date, 'now');
	const { bucket } = input.deps;
	const put = bucket.put.bind(bucket);
	const write = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (key.includes('/attachments/')) clock.mockReturnValue(expires);
		return put(key, body, options);
	});
	try {
		await expect(
			executeTurn({
				...input,
				principal: { ...input.principal, entitlementsExpiresAt: new Date(expires).toISOString() },
				attachments: [{ name: 'data.csv', mediaType: 'text/csv', data: 'YQ==' }],
			}),
		).rejects.toThrow('expired');
		expect(await reconnectTurn(input)).toBeNull();
		expect(model.doStreamCalls).toHaveLength(0);
	} finally {
		clock.mockRestore();
		write.mockRestore();
	}
});

it('withholds images from the provider if the caller loses access while they load', async () => {
	const { input, model } = await contextFixture();
	const tokens = input.deps.services.tokens;
	const issued = await tokens.create({ name: 'chat' }, ACTOR);
	const caller = await tokens.verify(issued.token);
	if (!caller) throw new Error('Expected active PAT');
	const original = ConversationService.prototype.attachment;
	const read = vi
		.spyOn(ConversationService.prototype, 'attachment')
		.mockImplementationOnce(async function (this: ConversationService, ...args) {
			await tokens.revoke(ACTOR, issued.record.id);
			return original.apply(this, args);
		});
	try {
		await expect(
			executeTurn({
				...input,
				principal: caller,
				attachments: [{ name: 'plot.png', mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
			}),
		).rejects.toThrow('revoked');
		expect(model.doStreamCalls).toHaveLength(0);
	} finally {
		read.mockRestore();
	}
});

it('includes up to four images, prioritizing the newest messages', async () => {
	const { input, model } = await contextFixture(chatModel(textStream('First'), textStream('Next')));
	const image = { name: 'plot.png', mediaType: 'image/png' as const, data: 'iVBORw0KGgo=' };
	await executeTurn({ ...input, attachments: Array.from({ length: 4 }, () => image) });
	await executeTurn({ ...input, attachments: [image] });
	const prompts = model.doStreamCalls[1].prompt.filter((message) => message.role === 'user');
	expect(
		prompts.map(({ content }) => content.filter((part) => part.type === 'file').length),
	).toEqual([3, 1]);
});

it('keeps the original attachment available when resuming past the text history window', async () => {
	const partial = 'x'.repeat(CHAT_LIMITS.answerCharacters);
	const model = chatModel(
		textStream(partial, 'length'),
		textStream(partial, 'length'),
		textStream('Done'),
	);
	const { input } = await contextFixture(model);
	const { conversation } = await executeTurn({
		...input,
		content: 'Analyze this dataset',
		attachments: [{ name: 'sales.csv', mediaType: 'text/csv', data: 'YSxi' }],
	});
	const file = conversation.messages[0].metadata.attachments![0];
	await executeTurn({ ...input, resume: true });
	await executeTurn({ ...input, resume: true });
	const hasAttachment = model.doStreamCalls.map(({ prompt }) =>
		JSON.stringify(prompt).includes(file.id),
	);
	expect(hasAttachment).toEqual([true, true, true]);
});

it('releases a stopped turn while an image attachment read is stalled', async () => {
	const { input, model } = await contextFixture();
	const reading = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = ConversationService.prototype.attachment;
	const read = vi
		.spyOn(ConversationService.prototype, 'attachment')
		.mockImplementation(async function (this: ConversationService, ...args) {
			reading.resolve();
			await release.promise;
			return original.apply(this, args);
		});
	try {
		const turn = executeTurn({
			...input,
			attachments: [{ name: 'plot.png', mediaType: 'image/png', data: 'iVBORw0KGgo=' }],
		});
		const stopped = expect(turn).rejects.toThrow(/stopped/i);
		await reading.promise;
		await stopConversation(input);
		await stopped;
		expect((await getConversation(input)).conversation.pending).toBeUndefined();
		expect(model.doStreamCalls).toHaveLength(0);
	} finally {
		release.resolve();
		read.mockRestore();
	}
});

it('finishes the turn and saves a notice when an external server is unavailable', async () => {
	const { org, input, model } = await contextFixture();
	await org.create(
		{
			kind: 'mcp_server',
			name: 'wandb',
			config: {
				url: 'https://wandb.example/mcp',
				allowed_tools: [{ name: 'list_artifacts' }],
			},
		},
		ACTOR,
	);
	const { conversation } = await executeTurn({
		...input,
		deps: {
			...input.deps,
			policy: { ...input.deps.policy, chatMcpEndpoints: ['https://another.example/mcp'] },
		},
	});
	const answer = conversation.messages.at(-1)?.parts;
	expect(answer).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: 'text',
				text: expect.stringContaining('wandb are unavailable'),
			}),
			expect.objectContaining({ type: 'text', text: 'Done' }),
		]),
	);
	expect(model.doStreamCalls[0].tools?.some(({ name }) => name === 'list_catalog')).toBe(true);
});

it.each(['org', 'deployment'])(
	'rejects a project skill colliding with a %s skill and permits retry after repair',
	async (source) => {
		const { integrations, org, model, input } = await contextFixture();
		const config = { skills: [{ name: 'shared', content: 'Skill body' }] };
		const local = await integrations.create(
			input.pid,
			{ kind: 'agent_context', name: 'project', config },
			ACTOR,
		);
		if (source === 'org') await org.create({ kind: 'agent_context', name: 'org', config }, ACTOR);
		else
			input.deps.deploymentSkills = [
				{ name: 'shared', content: 'Image instructions', directory: '/skills/shared' },
			];
		await expect(executeTurn(input)).rejects.toThrow('Duplicate agent skill');
		expect(model.doStreamCalls).toHaveLength(0);
		const failed = await getConversation(input);
		expect(failed.conversation.pending).toBeUndefined();
		expect(failed.conversation.last_error).toBeTruthy();
		await integrations.update(input.pid, local.id, { enabled: false }, ACTOR);
		const recovered = await executeTurn(input);
		expect(model.doStreamCalls).toHaveLength(1);
		expect(recovered.conversation.last_error).toBeUndefined();
	},
);

it.each([Error, UnavailableError])(
	'does not disclose a context %p or call the model with partial context',
	async (Failure) => {
		const { integrations, model, input } = await contextFixture();
		const resolve = vi
			.spyOn(integrations, 'resolveAgentContext')
			.mockRejectedValueOnce(new Failure('private backend diagnostic'));
		await expect(executeTurn(input)).rejects.not.toThrow('private backend diagnostic');
		expect(model.doStreamCalls).toHaveLength(0);
		const failed = await getConversation(input);
		expect(JSON.stringify(failed)).not.toContain('private backend diagnostic');
		expect(failed.conversation.pending).toBeUndefined();
		resolve.mockRestore();
		await executeTurn(input);
		expect(model.doStreamCalls).toHaveLength(1);
	},
);

it('removes inherited instructions and the skill tool after an org integration is disabled', async () => {
	const { org, model, input } = await contextFixture(
		chatModel(textStream('Before'), textStream('After')),
	);
	const shared = await org.create(
		{
			kind: 'agent_context',
			name: 'org',
			config: {
				instructions: 'Unique org instruction',
				skills: [{ name: 'shared', content: 'Skill body' }],
			},
		},
		ACTOR,
	);
	await executeTurn(input);
	expect(model.doStreamCalls[0].tools?.some((tool) => tool.name === 'load_agent_skill')).toBe(true);
	await org.update(shared.id, { enabled: false }, ACTOR);
	await executeTurn(input);
	expect(model.doStreamCalls[1].tools?.some((tool) => tool.name === 'load_agent_skill')).toBe(
		false,
	);
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain('Unique org instruction');
});

function expectMetadataOnly(batch: ChatTraceBatch) {
	for (const span of [batch.root, ...batch.children]) {
		for (const key of [
			'gen_ai.input.messages',
			'gen_ai.output.messages',
			'gen_ai.system_instructions',
			'gen_ai.tool.call.arguments',
			'gen_ai.tool.call.result',
		])
			expect(span.attributes).not.toHaveProperty([key]);
	}
}

function tracedSkillNames(batch: ChatTraceBatch) {
	return batch.children
		.filter((span) => span.name === 'load_agent_skill')
		.map(({ attributes }) => {
			const skill = attributes['marimohub.skill.name'];
			if (typeof skill !== 'string') throw new Error('Expected a skill name');
			expect(attributes['gen_ai.tool.name']).toBe(`load_agent_skill:${skill}`);
			return skill;
		});
}

const testSkill = { name: 'analytics', content: 'Private skill instructions' };

async function tracedSkillFixture(model: MockLanguageModelV3, captureContent = false) {
	const { org, input, exportBatch } = await tracedTurnFixture(model, captureContent);
	await org.create(
		{ kind: 'agent_context', name: 'context', config: { skills: [testSkill] } },
		ACTOR,
	);
	async function loadedSkillNames() {
		const batch = await exportBatch();
		expect(JSON.stringify(batch)).not.toContain(testSkill.content);
		if (!captureContent) expectMetadataOnly(batch);
		return tracedSkillNames(batch);
	}
	return { input, loadedSkillNames };
}

it.each([true, false])(
	'traces the configured skill name with captureContent=%s',
	async (captureContent) => {
		const model = chatModel(
			toolCallStream('load_agent_skill', { name: testSkill.name }),
			textStream('Done'),
		);
		const { input, loadedSkillNames } = await tracedSkillFixture(model, captureContent);
		await executeTurn(input);
		expect(await loadedSkillNames()).toEqual([testSkill.name]);
	},
);

it.each([
	{ name: 'missing' },
	{ name: testSkill.name, path: 'references/missing.md' },
	{ name: '../private' },
	{ name: '' },
	{},
	{ name: 42 },
	{ name: null },
])('rejects invalid skill requests %j without returning skill bodies', async (args) => {
	const model = chatModel(
		toolCallStream('load_agent_skill', args),
		textStream('Cannot load that skill'),
	);
	const { input, loadedSkillNames } = await tracedSkillFixture(model);

	const result = await executeTurn(input);
	expect(await loadedSkillNames()).toEqual([]);
	expect(model.doStreamCalls).toHaveLength(2);
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain(testSkill.content);
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('error');
	expect(result.conversation.pending).toBeUndefined();
	expect(result.conversation.continuation).toBeUndefined();
});

it('withholds skill contents after another replica suspends a previously active user', async () => {
	let suspend: (() => Promise<unknown>) | undefined;
	const model = new MockLanguageModelV3({
		modelId: 'configured-model',
		doStream: async () => {
			if (!suspend) return textStream('Finished');
			await suspend();
			suspend = undefined;
			return toolCallStream('load_agent_skill', { name: testSkill.name });
		},
	});
	const { input, loadedSkillNames } = await tracedSkillFixture(model);
	const replica = new IdentityService(input.deps.bucket);
	await replica.upsert(principal);
	expect(await input.deps.services.identities.isSuspended(ACTOR)).toBe(false);
	suspend = () => replica.setSuspension(ACTOR, true);

	await expect(executeTurn(input)).rejects.toThrow('suspended');
	expect(await loadedSkillNames()).toEqual([]);
	expect(JSON.stringify(model.doStreamCalls)).not.toContain(testSkill.content);
});

it.each([
	{ tool: 'load_agent_skill', args: { name: testSkill.name }, result: testSkill.content },
	{ tool: 'list_catalog', args: {}, result: '"projects"' },
])('withholds $tool results after the turn’s PAT is revoked', async ({ tool, args, result }) => {
	let revoke: (() => Promise<void>) | undefined;
	const model = new MockLanguageModelV3({
		modelId: 'configured-model',
		doStream: async () => {
			if (!revoke) return textStream('Finished');
			await revoke();
			revoke = undefined;
			return toolCallStream(tool, args);
		},
	});
	const { input, loadedSkillNames } = await tracedSkillFixture(model);
	const tokens = input.deps.services.tokens;
	const issued = await tokens.create({ name: 'chat' }, ACTOR);
	const caller = await tokens.verify(issued.token);
	if (!caller) throw new Error('Expected active PAT');
	revoke = () => tokens.revoke(ACTOR, issued.record.id);

	await expect(executeTurn({ ...input, principal: caller })).rejects.toThrow('revoked');
	expect(await loadedSkillNames()).toEqual([]);
	const reply = model.doStreamCalls[1].prompt.filter((message) => message.role === 'tool');
	expect(JSON.stringify(reply)).toContain('revoked');
	expect(JSON.stringify(reply)).not.toContain(result);
});

it('does not flag an uncertain write when consent lookup fails before dispatch', async () => {
	const model = chatModel(
		toolCallStream('create_notebook', { title: 'Report', code: 'import marimo' }),
		textStream('I could not check your permission.'),
	);
	const { input } = await contextFixture(model);
	using find = vi
		.spyOn(ChatPermissionStore.prototype, 'find')
		.mockRejectedValueOnce(new Error('Permission store unavailable'));
	using dispatch = vi.spyOn(Client.prototype, 'callTool');

	await executeTurn(input);
	expect(find).toHaveBeenCalledOnce();
	expect(dispatch).not.toHaveBeenCalled();
	const { conversation } = await getConversation(input);
	expect(conversation.continuation?.unresolved_calls ?? []).toEqual([]);
});

it('keeps a task resumable if the only text precedes a tool call and the final step is empty', async () => {
	const model = chatModel(
		{
			stream: new ReadableStream({
				start(controller) {
					controller.enqueue({ type: 'text-start', id: 'plan' });
					controller.enqueue({
						type: 'text-delta',
						id: 'plan',
						delta: 'I will check the catalog.',
					});
					controller.enqueue({ type: 'text-end', id: 'plan' });
					controller.enqueue({
						type: 'tool-call',
						toolCallId: 'lookup',
						toolName: 'list_catalog',
						input: '{}',
					});
					controller.enqueue(finish('tool-calls'));
					controller.close();
				},
			}),
		},
		textStream(''),
	);
	const { input } = await contextFixture(model);
	await executeTurn(input).catch((error: unknown) => {
		expect(error).toBeInstanceOf(UnavailableError);
	});
	const result = model.doStreamCalls[1].prompt.find((message) => message.role === 'tool');
	expect(JSON.stringify(result)).toContain('projects');
	const { conversation } = await getConversation(input);
	expect(conversation.continuation).toMatchObject({
		status: 'paused',
		observations: [{ name: 'list_catalog' }],
	});
});

it('pauses before sending oversized inherited context to the provider', async () => {
	const { integrations, model, input } = await contextFixture();
	for (let i = 0; i < 18; i++) {
		await integrations.create(
			input.pid,
			{ kind: 'agent_context', name: `context-${i}`, config: { instructions: 'x'.repeat(32768) } },
			ACTOR,
		);
	}
	const result = await executeTurn(input);
	expect(model.doStreamCalls).toHaveLength(0);
	expect(result.conversation.continuation).toMatchObject({
		status: 'paused',
		reason: 'context_limit',
	});
	expect(result.conversation.pending).toBeUndefined();
});

it('counts skill loading against the tool budget and pauses without uncertain mutations', async () => {
	const model = chatModel(
		...Array.from({ length: CHAT_LIMITS.toolCallsPerTurn + 1 }, () =>
			toolCallStream('load_agent_skill', { name: testSkill.name }),
		),
	);
	const { input, loadedSkillNames } = await tracedSkillFixture(model);

	const result = await executeTurn(input);
	expect(await loadedSkillNames()).toEqual(
		Array(CHAT_LIMITS.toolCallsPerTurn).fill(testSkill.name),
	);
	expect(model.doStreamCalls).toHaveLength(CHAT_LIMITS.toolCallsPerTurn + 1);
	expect(result.conversation.continuation).toMatchObject({
		status: 'paused',
		reason: 'tool_limit',
		unresolved_calls: [],
	});
	expect(result.conversation.pending).toBeUndefined();
});

const collectorUrl = 'https://collector.example/v1/traces';

function traceIntegration(name = 'collector', url = collectorUrl) {
	return { name, kind: 'otlp_traces', config: { destination: { type: 'otlp', url } } };
}

function traceQueue(
	initial: Awaited<ReturnType<typeof contextFixture>>['input']['deps'],
	endpoints = [collectorUrl],
	captureContent?: boolean,
) {
	const tasks: (() => Promise<unknown>)[] = [];
	const send = vi.fn<NonNullable<typeof initial.exportChatTrace>>().mockResolvedValue(undefined);
	const deps = {
		...initial,
		policy: {
			...initial.policy,
			chatTraceEndpoints: endpoints,
			chatTraceCaptureContent: captureContent,
		},
		exportChatTrace: send,
		backgroundWork: {
			defer: vi.fn(),
			tryDefer: (_label: string, task: () => Promise<unknown>) => {
				tasks.push(task);
				return true;
			},
		},
	};
	return { deps, tasks, send };
}

async function tracedTurnFixture(model: MockLanguageModelV3, captureContent?: boolean) {
	const { org, input, integrations } = await contextFixture(model);
	await org.create(traceIntegration(), ACTOR);
	const { deps, tasks, send } = traceQueue(input.deps, [collectorUrl], captureContent);
	return {
		org,
		integrations,
		input: { ...input, deps },
		exportBatch: async () => {
			expect(tasks).toHaveLength(1);
			await tasks[0]();
			expect(send).toHaveBeenCalledOnce();
			return send.mock.calls[0][1];
		},
	};
}

it('exports only metadata after opt-out and drops a queued export after an override', async () => {
	const model = chatModel(
		toolCallStream('list_catalog', {}),
		textStream('Private reply'),
		textStream('Another reply'),
	);
	const { org, integrations, input } = await contextFixture(model);
	const settings = traceIntegration();
	await org.create(settings, ACTOR);
	const { deps, tasks, send } = traceQueue(input.deps, [collectorUrl], false);
	await executeTurn({ ...input, deps });
	await tasks[0]();
	expect(send).toHaveBeenCalledOnce();
	const [destination, batch] = send.mock.calls[0];
	expect(destination.url).toBe(collectorUrl);
	expect(batch.root.attributes).toMatchObject({
		'gen_ai.conversation.id': input.cid,
		'marimohub.turn.outcome': 'complete',
	});
	expect(batch.children.map((span) => span.operation).sort()).toEqual([
		'chat',
		'chat',
		'execute_tool',
	]);
	expect(batch.children.filter((span) => span.operation === 'chat')).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				attributes: expect.objectContaining({
					'gen_ai.usage.input_tokens': 1,
					'gen_ai.usage.output_tokens': 1,
				}),
			}),
		]),
	);
	expectMetadataOnly(batch);
	expect(JSON.stringify(batch)).not.toContain(input.content);
	expect(JSON.stringify(batch)).not.toContain('Private reply');
	await executeTurn({ ...input, deps });
	const override = await integrations.create(input.pid, settings, ACTOR);
	await integrations.update(input.pid, override.id, { enabled: false }, ACTOR);
	await tasks[1]();
	expect(send).toHaveBeenCalledOnce();
});

it('captures model messages, instructions and dispatched tool content by default', async () => {
	const model = chatModel(
		toolCallStream('list_catalog', { q: 'analysis' }),
		textStream('Private reply with refresh_token=private-refresh'),
	);
	const { input, exportBatch } = await tracedTurnFixture(model);
	await executeTurn({ ...input, content: `${input.content} access_token=private-access` });
	const { root, children } = await exportBatch();
	expect(JSON.stringify({ root, children })).not.toMatch(/private-access|private-refresh/);
	expect(root.attributes['gen_ai.input.messages']).toContain(input.content);
	expect(root.attributes['gen_ai.output.messages']).toContain('Private reply');
	const [first, tool, last] = children;
	expect(first.attributes['gen_ai.input.messages']).toContain(input.content);
	expect(first.attributes['gen_ai.system_instructions']).toContain('marimohub project assistant');
	expect(first.attributes['gen_ai.output.messages']).toContain('list_catalog');
	expect(tool.attributes['gen_ai.tool.call.arguments']).toContain('analysis');
	expect(tool.attributes['gen_ai.tool.call.result']).toContain(input.pid);
	expect(last.attributes['gen_ai.input.messages']).toContain('tool_call_response');
	expect(last.attributes['gen_ai.output.messages']).toContain('Private reply');
});

it('records arguments but no result when a dispatched write loses its connection', async () => {
	const model = chatModel(
		toolCallStream('create_notebook', { title: 'Analysis', code: 'import marimo' }),
		textStream('The outcome is unknown.'),
	);
	const { input, exportBatch } = await tracedTurnFixture(model);
	await new ChatPermissionStore(input.deps.bucket).grant(input.pid, ACTOR, {
		kind: 'tool',
		scope_key: 'tool:create_notebook',
		scope_label: 'creating notebooks',
		action: 'Create notebook',
	});
	using call = vi
		.spyOn(Client.prototype, 'callTool')
		.mockRejectedValueOnce(new Error('private transport diagnostic'));
	await executeTurn(input);
	expect(call).toHaveBeenCalledOnce();
	const batch = await exportBatch();
	const tool = batch.children.find((span) => span.operation === 'execute_tool');
	expect(tool).toMatchObject({
		failed: true,
		attributes: {
			'marimohub.tool.outcome': 'uncertain',
			'gen_ai.tool.call.arguments': expect.stringContaining('Analysis'),
		},
	});
	expect(tool?.attributes['gen_ai.tool.call.result']).toBeUndefined();
	expect(JSON.stringify(batch)).not.toContain('private transport diagnostic');
});

it('exports a failed turn without a final answer or the provider error details', async () => {
	const model = new MockLanguageModelV3({
		doStream: async () => {
			throw new Error('private provider diagnostic');
		},
	});
	const { input, exportBatch } = await tracedTurnFixture(model);
	await expect(
		executeTurn({ ...input, content: 'Investigate token=private-token' }),
	).rejects.toThrow();
	const batch = await exportBatch();
	expect(batch.root).toMatchObject({
		failed: true,
		attributes: {
			'marimohub.turn.outcome': 'error',
			'gen_ai.input.messages': expect.stringContaining('Investigate token=[Redacted]'),
		},
	});
	expect(batch.root.attributes['gen_ai.output.messages']).toBeUndefined();
	expect(batch.children).toContainEqual(
		expect.objectContaining({ operation: 'chat', failed: true, end: expect.any(Number) }),
	);
	expect(JSON.stringify(batch)).not.toContain('private-token');
	expect(JSON.stringify(batch)).not.toContain('private provider diagnostic');
});

it('isolates saturated exports and releases destination capacity after failures', async () => {
	const { org, input } = await contextFixture();
	await org.create(traceIntegration('slow'), ACTOR);
	const { deps, tasks, send } = traceQueue(input.deps);
	send.mockRejectedValue(new Error('collector timeout'));
	for (let i = 0; i < 9; i++)
		(await startChatTrace(deps, input.pid, input.cid, ACTOR, 'reply'))?.finish('complete');
	expect(tasks).toHaveLength(8);
	await org.create(traceIntegration('another'), ACTOR);
	await executeTurn({ ...input, deps });
	expect(tasks).toHaveLength(9);
	await Promise.all(tasks.map((task) => task()));
	expect(send).toHaveBeenCalledTimes(9);
	(await startChatTrace(deps, input.pid, input.cid, ACTOR, 'reply'))?.finish('complete');
	expect(tasks).toHaveLength(11);
});

it.each([false, true])(
	'records stopped and resumed turns with content capture %s',
	async (captureContent) => {
		const model = chatModel(hangingStream(), textStream('Resumed.'));
		const { org, input } = await contextFixture(model);
		await org.create(traceIntegration(), ACTOR);
		const { deps, tasks, send } = traceQueue(input.deps, [collectorUrl], captureContent);
		const running = executeTurn({ ...input, deps });
		const stopped = expect(running).rejects.toThrow();
		await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
		await stopConversation({ ...input, deps });
		await stopped;
		await executeTurn({ ...input, deps, resume: true });
		await Promise.all(tasks.map((task) => task()));
		expect(send.mock.calls.map(([, batch]) => batch.root.attributes)).toEqual([
			expect.objectContaining({
				'gen_ai.conversation.id': input.cid,
				'marimohub.turn.outcome': 'stopped',
			}),
			expect.objectContaining({
				'gen_ai.conversation.id': input.cid,
				'marimohub.turn.outcome': 'complete',
			}),
		]);
		const [interrupted, resumed] = send.mock.calls.map(([, batch]) => batch);
		expect(interrupted.root.attributes['gen_ai.output.messages']).toBeUndefined();
		expect(JSON.stringify(interrupted)).not.toContain('Working');
		if (captureContent) {
			expect(interrupted.root.attributes['gen_ai.input.messages']).toContain(input.content);
			expect(resumed.root.attributes['gen_ai.input.messages']).toContain(input.content);
			expect(resumed.root.attributes['gen_ai.output.messages']).toContain('Resumed.');
		} else {
			expect(JSON.stringify(send.mock.calls)).not.toContain(input.content);
			expect(JSON.stringify(send.mock.calls)).not.toContain('Resumed.');
		}
	},
);

it('finishes chat when trace discovery fails and skips discovery entirely without allowed endpoints', async () => {
	const { integrations, input } = await contextFixture(
		chatModel(textStream('First'), textStream('Second')),
	);
	const discovery = vi
		.spyOn(integrations, 'listChatTraceDestinations')
		.mockRejectedValue(new Error('store offline'));
	const disabled = traceQueue(input.deps, []);
	await executeTurn({ ...input, deps: disabled.deps });
	expect(discovery).not.toHaveBeenCalled();
	const enabled = traceQueue(input.deps);
	const { conversation } = await executeTurn({ ...input, deps: enabled.deps });
	expect(conversation.messages.at(-1)?.parts).toContainEqual(
		expect.objectContaining({ text: 'Second' }),
	);
	expect(discovery).toHaveBeenCalledOnce();
	expect(enabled.tasks).toHaveLength(0);
});

it('exports to the allowed destination even when another destination cannot open', async () => {
	const { org, input } = await contextFixture();
	const allowed = 'https://allowed.example/v1/traces';
	for (const [name, url] of [
		['first', 'https://unavailable.example/v1/traces'],
		['second', allowed],
	]) {
		await org.create(traceIntegration(name, url), ACTOR);
	}
	const { deps, tasks, send } = traceQueue(input.deps, [allowed], true);
	await executeTurn({ ...input, deps });
	expect(tasks).toHaveLength(2);
	await Promise.all(tasks.map((run) => run()));
	expect(send).toHaveBeenCalledOnce();
	expect(send.mock.calls[0][0].url).toBe(allowed);
	expect(send.mock.calls[0][1].root.attributes['gen_ai.input.messages']).toContain(input.content);
});

const firstReaction = '377119fe-2827-4ed7-b52c-01a6a415c048';
const secondReaction = 'f8488601-9f96-48b5-a631-ca393a7ff3ec';

async function feedbackFixture(weave = true) {
	const { input, integrations, org } = await contextFixture();
	const queue = traceQueue(input.deps);
	const create = vi
		.fn<() => Promise<string>>()
		.mockResolvedValueOnce(firstReaction)
		.mockResolvedValueOnce(secondReaction);
	const purge = vi.fn().mockResolvedValue(undefined);
	const deps = { ...queue.deps, chatFeedbackExporter: { create, purge } };
	const destination = await org.create(traceIntegration(), ACTOR);
	const settings = {
		...(weave && { weave: true as const }),
		url: collectorUrl,
		headers: {},
		attributes: {},
	};
	const recipient = { id: destination.id, revision: '1', open: vi.fn(async () => settings) };
	const discover = vi
		.spyOn(integrations, 'listChatTraceDestinations')
		.mockResolvedValue([recipient]);
	const { conversation } = await executeTurn({ ...input, deps });
	const mid = conversation.messages.at(-1)!.id;
	const save = (rating: 'up' | 'down' | null) => rateMessage({ ...input, deps, mid, rating });
	const rate = async (rating: 'up' | 'down' | null) => {
		const next = queue.tasks.length;
		await save(rating);
		await Promise.all(queue.tasks.slice(next).map((task) => task()));
	};
	const saved = async () =>
		(await getConversation({ ...input, deps })).conversation.messages.at(-1)?.metadata.rating;
	return { create, purge, rate, save, saved, settings, queue, recipient, discover, input, deps };
}

it('forwards a rating made before export, changes it and removes only the saved reaction', async () => {
	const { create, purge, rate, settings, queue } = await feedbackFixture();
	await rate('up');
	expect(create).not.toHaveBeenCalled();
	await queue.tasks[0]();
	const traceId = queue.send.mock.calls[0][1].traceId;
	expect(create).toHaveBeenCalledWith(settings, traceId, 'up', ACTOR);
	await rate('up');
	expect(create).toHaveBeenCalledOnce();
	await rate('down');
	expect(create).toHaveBeenCalledWith(settings, traceId, 'down', ACTOR);
	await rate(null);
	expect(purge.mock.calls).toEqual([
		[settings, firstReaction],
		[settings, secondReaction],
	]);
});

it.each(['failed export', 'plain OTLP', 'rotated destination', 'disabled destination'] as const)(
	'keeps the vote local for a %s',
	async (reason) => {
		const { queue, rate, saved, create, discover, recipient } = await feedbackFixture(
			reason !== 'plain OTLP',
		);
		if (reason === 'failed export')
			queue.send.mockRejectedValueOnce(new Error('collector offline'));
		await queue.tasks[0]();
		if (reason === 'rotated destination')
			discover.mockResolvedValue([{ ...recipient, revision: '2' }]);
		if (reason === 'disabled destination') discover.mockResolvedValue([]);
		recipient.open.mockClear();
		await rate('down');
		expect(await saved()).toBe('down');
		expect(create).not.toHaveBeenCalled();
		expect(recipient.open).not.toHaveBeenCalled();
	},
);

it('preserves the local vote and retries failed creates and purges on the next rating request', async () => {
	const { queue, rate, saved, create, purge, settings } = await feedbackFixture();
	await queue.tasks[0]();
	create
		.mockReset()
		.mockRejectedValueOnce(new Error('Weave unavailable'))
		.mockResolvedValueOnce(firstReaction);
	await rate('up');
	expect(await saved()).toBe('up');
	await rate('up');
	expect(create).toHaveBeenCalledTimes(2);
	purge.mockRejectedValueOnce(new Error('Weave unavailable'));
	await rate(null);
	expect(await saved()).toBeUndefined();
	await rate(null);
	await rate(null);
	expect(purge.mock.calls).toEqual([
		[settings, firstReaction],
		[settings, firstReaction],
	]);
});

it.each(['change', 'clear', 'delete'] as const)(
	'removes a late reaction after a concurrent %s',
	async (edit) => {
		const { queue, rate, saved, create, purge, settings, input, deps } = await feedbackFixture();
		await queue.tasks[0]();
		const started = Promise.withResolvers<void>();
		const delayed = Promise.withResolvers<string>();
		create
			.mockReset()
			.mockImplementationOnce(() => {
				started.resolve();
				return delayed.promise;
			})
			.mockResolvedValueOnce(secondReaction);
		const slowVote = rate('up');
		await started.promise;
		if (edit === 'delete') await deleteConversation({ ...input, deps });
		else await rate(edit === 'change' ? 'down' : null);
		delayed.resolve(firstReaction);
		await slowVote;
		expect(purge.mock.calls).toEqual([[settings, firstReaction]]);
		if (edit !== 'delete') expect(await saved()).toBe(edit === 'change' ? 'down' : undefined);
	},
);

it('returns the durable rating before discovery and drops forwarding when destination capacity is full', async () => {
	const { queue, save, saved, create, discover } = await feedbackFixture();
	await queue.tasks[0]();
	discover.mockClear();
	for (let i = 0; i < 8; i++) await save('up');
	await expect(save('down')).resolves.toEqual({ rating: 'down' });
	expect(await saved()).toBe('down');
	expect(discover).not.toHaveBeenCalled();
	expect(create).not.toHaveBeenCalled();
	expect(queue.tasks).toHaveLength(9);
});

it.each(['disabled', 'rotated'] as const)(
	'rechecks early votes when the destination is %s during export',
	async (change) => {
		const { queue, save, saved, create, recipient, discover } = await feedbackFixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		queue.send.mockImplementationOnce(() => {
			started.resolve();
			return release.promise;
		});
		const exporting = queue.tasks[0]();
		await started.promise;
		await save('up');
		discover.mockResolvedValue(change === 'disabled' ? [] : [{ ...recipient, revision: '2' }]);
		recipient.open.mockClear();
		release.resolve();
		await exporting;
		expect(await saved()).toBe('up');
		expect(create).not.toHaveBeenCalled();
		expect(recipient.open).not.toHaveBeenCalled();
	},
);

it('retries removal of a rejected late reaction after a purge outage', async () => {
	const { queue, rate, purge, create, saved, settings } = await feedbackFixture();
	await queue.tasks[0]();
	const started = Promise.withResolvers<void>();
	const delayed = Promise.withResolvers<string>();
	create.mockReset().mockImplementationOnce(() => {
		started.resolve();
		return delayed.promise;
	});
	const late = rate('up');
	await started.promise;
	await rate(null);
	purge.mockRejectedValueOnce(new Error('offline'));
	delayed.resolve(firstReaction);
	await late;
	await rate(null);
	await rate(null);
	expect(await saved()).toBeUndefined();
	expect(purge.mock.calls).toEqual([
		[settings, firstReaction],
		[settings, firstReaction],
	]);
});

it('loads only requested reference text during inference', async () => {
	const path = 'references/guide.md';
	const model = chatModel(
		toolCallStream('load_agent_skill', { name: 'guide', path }),
		textStream('Done'),
	);
	const { input, integrations, exportBatch } = await tracedTurnFixture(model, false);
	const files = [
		{ path, base64: btoa('private reference body') },
		{ path: 'references/other', base64: btoa('other reference body') },
	];
	await integrations.create(
		input.pid,
		{
			name: 'team',
			kind: 'agent_context',
			config: { skills: [{ name: 'guide', content: 'skill body', files }] },
		},
		ACTOR,
	);
	await executeTurn(input);
	expect(JSON.stringify(model.doStreamCalls[0].prompt)).not.toContain('private reference body');
	const second = JSON.stringify(model.doStreamCalls[1].prompt);
	expect(second).toContain('private reference body');
	expect(second).not.toContain('other reference body');
	expect(second).not.toContain('skill body');

	const batch = await exportBatch();
	expectMetadataOnly(batch);
	expect(tracedSkillNames(batch)).toEqual(['guide']);
	const trace = JSON.stringify(batch);
	expect(trace).not.toContain(path);
	expect(trace).not.toContain('private reference body');
});

it('keeps pinned files, selected skills and references out of previews and content-enabled traces', async () => {
	const model = chatModel(
		toolCallStream('read_repository_file', { index: 0, path: 'app.py' }),
		toolCallStream('load_agent_skill', { name: 'guide', path: 'references/data.md' }),
		textStream('Done'),
	);
	const { input, org, exportBatch } = await tracedTurnFixture(model, true);
	await org.create(
		{
			kind: 'agent_context',
			name: 'guides',
			config: {
				skills: [
					{
						name: 'guide',
						content: 'Private guide instructions',
						files: [{ path: 'references/data.md', base64: btoa('Confidential metrics') }],
					},
				],
			},
		},
		ACTOR,
	);
	const { pin, sourceControl } = chatRepository();
	input.deps.sourceControl = sourceControl;
	await new ConversationService(input.deps.bucket).updateContext(
		input.pid,
		ACTOR,
		input.cid,
		{ repositories: [pin] },
		await contextVersion({}),
	);
	const chunks: unknown[] = [];
	const { conversation } = await executeTurn({
		...input,
		selections: { skills: [{ name: 'guide' }] },
		publish: (chunk) => chunks.push(chunk),
	});
	const prompt = JSON.stringify(model.doStreamCalls[2].prompt);
	const bodies = [
		'confidential implementation',
		'Private guide instructions',
		'Confidential metrics',
	];
	for (const body of bodies) {
		expect(prompt).toContain(body);
		expect(JSON.stringify({ conversation, chunks })).not.toContain(body);
	}
	const batch = await exportBatch();
	expect(tracedSkillNames(batch)).toEqual(['guide']);
	const trace = JSON.stringify(batch);
	expect(trace).toContain('Repository data omitted');
	for (const body of bodies) expect(trace).not.toContain(body);
});
