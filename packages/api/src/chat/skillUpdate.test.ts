import {
	composeAuthenticators,
	defaultRegistry,
	IdentityService,
	IntegrationVersionRecordSchema,
	OrgIntegrationsStore,
	paths,
	ProjectId,
	ProjectIntegrationsStore,
	UserId,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal, AuthorizationAction } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import {
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '@marimo-hub/core/errors';
import { expect, it, vi } from 'vitest';
import { withRequestMemo } from '../requestMemo';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { contextVersion, ChatPermissionStore, ConversationService } from '@marimo-hub/core/chat';
import { chatAi, chatModel, chatRepository, toolCallStream, textStream } from '../testing/chat';
import { connectMcpClient, mcpRequest } from '../testing/mcp';
import { registerConversationTools } from '../mcp/conversations';
import { createConversation, deleteConversation, executeTurn } from './operations';
import type { ChatRuntime } from './runtime';
import { loadSkillReference } from './skills';
import {
	authorizeSkillUpdate,
	commitApprovedSkillUpdate,
	proposeSkillUpdateTool,
} from './skillUpdate';
import type { SkillUpdateContext, SkillUpdateProposal } from './skillUpdate';

const principal: AuthenticatedPrincipal = {
	id: UserId.parse('manager'),
	email: 'manager@example.com',
	credential: { kind: 'development' },
};
const sibling = { name: 'other', content: 'Other guide' };
const target = { name: 'review', content: 'Private original' };
const config = {
	allow_skill_updates_from_chat: true,
	instructions: 'Keep this',
	opencode_json: '{ "token": "secret-value" }',
	claude_settings_json: '{"settings":{"nested":true}}',
	skills: [sibling, target],
};

const filesForReview = [
	{ path: 'references/policy.txt', base64: btoa('Private reference') },
	{ path: 'assets/logo', base64: btoa('Private asset') },
	{ path: 'scripts/check.py', base64: btoa('Private script') },
];

async function fixture(files?: typeof filesForReview) {
	const bucket = await createInitializedBucket();
	const options = { bucket, registry: defaultRegistry() };
	const integrations = new ProjectIntegrationsStore(options);
	const org = new OrgIntegrationsStore(options);
	const api = createTestApi({
		bucket,
		deps: { ...chatAi(chatModel()), integrations, orgIntegrations: org },
	});
	const deps = withRequestMemo(api.deps);
	async function project(name: string) {
		const row = await expectOk(
			await api.request('POST', '/projects', { name, description: '' }),
			'projects.create',
			201,
		);
		const pid = ProjectId.parse(row.id);
		await deps.services.projects.addMember(pid, { user_id: principal.id }, 'manager', ACTOR);
		const { conversation } = await createConversation({ deps, pid, principal });
		return { deps, pid, principal, cid: conversation.id };
	}
	const context = await project('Source');
	const { pid } = context;
	const detail = await integrations.create(
		pid,
		{
			kind: 'agent_context',
			name: 'team',
			config: files ? { ...config, skills: [sibling, { ...target, files }] } : config,
		},
		ACTOR,
	);
	const args = {
		integration_id: detail.id,
		skill_name: target.name,
		expected_revision: '1',
		content: '  Private proposed 🚀\r\n',
		reason: 'Private rationale',
	};
	const propose = (overrides: Record<string, unknown> = {}) =>
		proposeSkillUpdateTool.prepare(context, { ...args, ...overrides });
	async function auditUpdates() {
		const events = await deps.services.events.getEvents(new Date().toISOString().slice(0, 10));
		return events.filter((event) => event.event === 'integration.update');
	}
	const read = () => integrations.get(pid, detail.id);
	const downgrade = () =>
		deps.services.projects.updateMemberRole(pid, principal.id, 'editor', ACTOR);
	return {
		auditUpdates,
		bucket,
		context,
		project,
		args,
		propose,
		read,
		downgrade,
		integrations,
		org,
		pid,
		detail,
	};
}

function commit(
	context: SkillUpdateContext,
	proposal: SkillUpdateProposal,
	approval: SkillUpdateProposal | null = proposal,
) {
	return commitApprovedSkillUpdate(context, proposal.id, { consume: async () => approval });
}

it('updates only reviewed content, preserves history, audits metadata and refuses replay', async () => {
	const { context, args, propose, read, detail, integrations, pid, auditUpdates } = await fixture();
	const proposal = await propose();
	expect(proposal).toMatchObject({ ...args, previousContent: target.content });
	expect(await read()).toEqual(detail);
	await expect(commit(context, proposal)).resolves.toEqual({
		integration_id: detail.id,
		skill_name: target.name,
		revision: '2',
	});
	await expect(commit(context, proposal)).rejects.toThrow(ForbiddenError);
	expect(await read()).toEqual({
		...detail,
		updated_at: expect.any(String),
		current_version: 2,
		config: { ...config, skills: [sibling, { ...target, content: args.content }] },
	});
	expect((await integrations.listVersions(pid, detail.id)).items).toMatchObject([
		{ version: 2, created_by: principal.id },
		{ version: 1, created_by: ACTOR },
	]);
	const updates = await auditUpdates();
	expect(updates).toMatchObject([
		{
			actor: principal.id,
			project_id: pid,
			conversation_id: context.cid,
			integration_id: detail.id,
			skill_name: target.name,
			current_version: 2,
		},
	]);
	expect(JSON.stringify(updates)).not.toMatch(/Private|secret-value|provider-secret/);
});

it('requires the exact server-held proposal from the approval gate', async () => {
	const { context, propose, read, detail } = await fixture();
	const proposal = await propose();
	expect(Object.isFrozen(proposal)).toBe(true);
	for (const approval of [
		null,
		{ ...proposal, content: 'different' },
		{ ...proposal, reason: 'different' },
		await propose(),
	]) {
		await expect(commit(context, proposal, approval)).rejects.toThrow(ForbiddenError);
	}
	expect(await read()).toEqual(detail);
});

it('rejects project, actor, conversation and inherited skill substitution', async () => {
	const { context, args, project, propose, org, read, detail } = await fixture();
	const other = await project('Another');
	await expect(proposeSkillUpdateTool.prepare(other, args)).rejects.toThrow(NotFoundError);
	const inherited = await org.create(
		{
			kind: 'agent_context',
			name: 'shared',
			config: { ...config, skills: [{ name: 'org', content: 'Org only' }] },
		},
		ACTOR,
	);
	await expect(
		propose({
			integration_id: inherited.id,
			skill_name: 'org',
		}),
	).rejects.toThrow(NotFoundError);
	const { conversation } = await createConversation(context);
	for (const replacement of [
		other,
		{ ...context, cid: conversation.id },
		{ ...context, principal: { ...principal, id: ACTOR } },
	]) {
		const proposal = await propose();
		await expect(commit(replacement, proposal)).rejects.toThrow(ForbiddenError);
	}
	expect(await read()).toEqual(detail);
});

it('rejects patches, identity overrides, nonexistent skills, stale revisions and invalid content', async () => {
	const { context, propose, read, detail } = await fixture();
	for (const patch of [
		{ config: {} },
		{ actor: ACTOR },
		{ project_id: context.pid },
		{ approved: true },
		{ new_name: 'renamed' },
		{ delete: true },
		{ reason: ' ' },
		{ reason: 'é'.repeat(1001) },
		{ expected_revision: '01' },
		{ expected_revision: 1 },
		{ skill_name: '../review' },
		{ content: '\ud800' },
		{ content: ' ' },
		{ content: 'a\0b' },
		{ content: 'é'.repeat(32769) },
		{ content: target.content },
	]) {
		await expect(propose(patch)).rejects.toThrow(ValidationError);
	}
	await expect(propose({ skill_name: 'missing' })).rejects.toThrow(NotFoundError);
	await expect(propose({ expected_revision: '2' })).rejects.toThrow(PreconditionFailedError);
	expect(await read()).toEqual(detail);
});

it('checks current management rights at proposal and commit despite a warm request memo', async () => {
	const { context, propose, downgrade, read, detail } = await fixture();
	const proposal = await propose();
	await downgrade();
	await expect(commit(context, proposal)).rejects.toThrow(ForbiddenError);
	await expect(propose()).rejects.toThrow(ForbiddenError);
	expect(await read()).toEqual(detail);
});

it.each([
	['opt-out', { config: { ...config, allow_skill_updates_from_chat: false } }, ForbiddenError],
	['disabled integration', { enabled: false }, NotFoundError],
	['removed skill', { config: { ...config, skills: [sibling] } }, NotFoundError],
	['sibling edit', { config: { ...config, instructions: 'Concurrent' } }, PreconditionFailedError],
] as const)('rechecks eligibility after %s', async (_name, change, error) => {
	const { context, integrations, pid, detail, propose, read } = await fixture();
	const proposal = await propose();
	const changed = await integrations.update(pid, detail.id, change, ACTOR);
	await expect(commit(context, proposal)).rejects.toThrow(error);
	await expect(propose()).rejects.toThrow(error);
	expect(await read()).toEqual(changed);
});

it('uses the approved head precondition even if a concurrent edit lands after validation', async () => {
	const { context, integrations, pid, detail, propose, read } = await fixture();
	const proposal = await propose();
	const update = integrations.update.bind(integrations);
	vi.spyOn(integrations, 'update').mockImplementationOnce(async (...args) => {
		await update(pid, detail.id, { config: { ...config, instructions: 'Concurrent' } }, ACTOR);
		return update(...args);
	});
	await expect(commit(context, proposal)).rejects.toThrow(PreconditionFailedError);
	expect((await read()).config).toEqual({ ...config, instructions: 'Concurrent' });
});

it.each(['expiry', 'downgrade'])(
	'blocks a write after %s during the final conversation read',
	async (change) => {
		const { context, bucket, propose, integrations, detail, pid, auditUpdates, downgrade } =
			await fixture();
		const proposal = await propose();
		const expires = Date.now() + 60_000;
		const credential = { ...principal.credential, expiresAt: new Date(expires).toISOString() };
		const key = paths.conversation(pid, principal.id, context.cid);
		const clock = vi.spyOn(Date, 'now');
		const get = bucket.get.bind(bucket);
		let reads = 0;
		vi.spyOn(bucket, 'get').mockImplementation(async (path, options) => {
			const result = await get(path, options);
			if (path === key && ++reads === 2) {
				if (change === 'expiry') clock.mockReturnValue(expires);
				else await downgrade();
			}
			return result;
		});
		const update = vi.spyOn(integrations, 'update');
		try {
			const current = { ...context, principal: { ...principal, credential } };
			await expect(commit(current, proposal)).rejects.toThrow(
				change === 'expiry' ? 'expired' : ForbiddenError,
			);
		} finally {
			clock.mockRestore();
		}
		expect(reads).toBe(2);
		expect(update).not.toHaveBeenCalled();
		expect((await integrations.listVersions(pid, detail.id)).items).toMatchObject([{ version: 1 }]);
		expect(await auditUpdates()).toEqual([]);
	},
);

it.each([
	['integration', { ...config, future_setting: true }],
	['target', { ...config, skills: [sibling, { ...target, tags: ['team'] }] }],
	['sibling', { ...config, skills: [{ ...sibling, metadata: { hidden: true } }, target] }],
] as const)('leaves an unsupported stored %s field and history intact', async (_field, stored) => {
	const { bucket, pid, context, detail, args, propose, auditUpdates } = await fixture();
	const proposal = await propose();
	const keys = paths.project(pid).integration(detail.id);
	const version = keys.version(1);
	const record = IntegrationVersionRecordSchema.parse(await (await bucket.get(version))?.json());
	const body = JSON.stringify({ ...record, config: stored });
	await bucket.put(version, body);
	// The original store caches immutable versions.
	const integrations = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry() });
	const current = { ...context, deps: { ...context.deps, integrations } };
	const head = await bucket.head(keys.head);
	const history = await integrations.listVersions(pid, detail.id);
	await expect(proposeSkillUpdateTool.prepare(current, args)).rejects.toThrow(
		'Invalid chat agent context',
	);
	await expect(commit(current, proposal)).rejects.toThrow('Invalid chat agent context');
	expect(await bucket.head(keys.head)).toEqual(head);
	expect(await (await bucket.get(version))?.text()).toBe(body);
	expect(await bucket.head(keys.version(2))).toBeNull();
	expect(await integrations.listVersions(pid, detail.id)).toEqual(history);
	expect(await auditUpdates()).toEqual([]);
});

it('refuses a commit if the conversation disappears during integration reads', async () => {
	const { context, integrations, propose, read, detail } = await fixture();
	const proposal = await propose();
	const get = integrations.get.bind(integrations);
	vi.spyOn(integrations, 'get').mockImplementationOnce(async (...args) => {
		const result = await get(...args);
		await deleteConversation(context);
		return result;
	});
	await expect(commit(context, proposal)).rejects.toThrow(NotFoundError);
	await expect(propose()).rejects.toThrow(NotFoundError);
	expect(await read()).toEqual(detail);
});

it('rechecks suspension by another replica during resolution and consumes the failed approval', async () => {
	const { bucket, context, integrations, propose, read, detail } = await fixture();
	const replica = new IdentityService(bucket);
	await replica.upsert(principal);
	const proposal = await propose();
	const resolve = integrations.resolveAgentContext.bind(integrations);
	vi.spyOn(integrations, 'resolveAgentContext').mockImplementationOnce(async (pid) => {
		const result = await resolve(pid);
		await replica.setSuspension(principal.id, true);
		return result;
	});
	await expect(commit(context, proposal)).rejects.toThrow('suspended');
	await expect(propose()).rejects.toThrow('suspended');
	await replica.setSuspension(principal.id, false);
	await expect(commit(context, proposal)).rejects.toThrow(ForbiddenError);
	expect(await read()).toEqual(detail);
});

it('rejects an old approval after disabling and re-enabling without a config version change', async () => {
	const { context, pid, integrations, detail, propose, read } = await fixture();
	const proposal = await propose();
	await integrations.update(pid, detail.id, { enabled: false }, ACTOR);
	const restored = await integrations.update(pid, detail.id, { enabled: true }, ACTOR);
	expect(restored.current_version).toBe(detail.current_version);
	await expect(commit(context, proposal)).rejects.toThrow(PreconditionFailedError);
	expect(await read()).toEqual(restored);
});

it('keeps the winning edit and removes the losing history entry after a head CAS race', async () => {
	const { bucket, context, integrations, pid, detail, propose, read, auditUpdates } =
		await fixture();
	const loser = await propose();
	const winner = await propose({ content: 'é'.repeat(32768) });
	const put = bucket.put.bind(bucket);
	let raced = false;
	vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (!raced && key.endsWith('/integration.json') && options?.onlyIfEtagMatches) {
			raced = true;
			await commit(context, winner);
		}
		return put(key, body, options);
	});
	await expect(commit(context, loser)).rejects.toThrow(PreconditionFailedError);
	expect(raced).toBe(true);
	expect((await read()).config.skills).toEqual([sibling, { ...target, content: winner.content }]);
	expect(
		(await integrations.listVersions(pid, detail.id)).items.map((item) => item.version),
	).toEqual([3, 1]);
	expect(await auditUpdates()).toMatchObject([{ current_version: 3 }]);
});

it('fails closed for expired credentials, machine accounts and disabled chat', async () => {
	const { context, propose, args, read, detail } = await fixture();
	for (const [changed, error] of [
		[
			{ principal: { ...principal, entitlementsExpiresAt: new Date(0).toISOString() } },
			ForbiddenError,
		],
		[{ principal: { ...principal, credential: { kind: 'service-account' } } }, ForbiddenError],
		[{ deps: { ...context.deps, ai: undefined } }, NotFoundError],
	] as const) {
		const proposal = await propose();
		const current = { ...context, ...changed };
		await expect(proposeSkillUpdateTool.prepare(current, args)).rejects.toThrow(error);
		await expect(commit(current, proposal)).rejects.toThrow(error);
	}
	expect(await read()).toEqual(detail);
});

it('does not write after cancellation while waiting for approval', async () => {
	const { context, propose, read, detail } = await fixture();
	const controller = new AbortController();
	const proposal = await propose();
	const result = commit({ ...context, signal: controller.signal }, proposal);
	controller.abort(new Error('Turn stopped'));
	await expect(result).rejects.toThrow('Turn stopped');
	expect(await read()).toEqual(detail);
});

it('rejects a new collision with a deployment skill even when the integration is unchanged', async () => {
	const { context, args, propose, read, detail } = await fixture();
	const proposal = await propose();
	const changed = {
		...context,
		deps: { ...context.deps, deploymentSkills: [{ ...target, directory: '/opt/skills/review' }] },
	};
	await expect(proposeSkillUpdateTool.prepare(changed, args)).rejects.toThrow(
		'Duplicate agent skill',
	);
	await expect(commit(changed, proposal)).rejects.toThrow('Duplicate agent skill');
	expect(await read()).toEqual(detail);
});

async function interactiveReview({
	permissionTimeoutSeconds = 300,
	reload = false,
	select = false,
	pause = false,
	pinned = false,
	rules = '',
} = {}) {
	const setup = await fixture(select ? filesForReview : undefined);
	const { bucket, context, integrations, pid, args } = setup;
	const content = `${'x'.repeat(65530)} END\r\n`;
	const model = chatModel(
		toolCallStream('propose_skill_update', { ...args, content }),
		...(reload ? [toolCallStream('load_agent_skill', { name: target.name })] : []),
		...(select
			? [toolCallStream('load_agent_skill', { name: target.name, path: filesForReview[0].path })]
			: []),
		...(pinned ? [toolCallStream('read_repository_file', { index: 0, path: 'app.py' })] : []),
		textStream('Done', pause ? 'length' : 'stop'),
		...(select ? [textStream('Follow-up')] : []),
	);
	const { ai } = chatAi(model);
	const repository = chatRepository();
	const { tokens } = context.deps.services;
	const { request } = createTestApi({
		bucket,
		deps: {
			ai: { ...ai!, rules, chat: { ...ai!.chat!, permissionTimeoutSeconds } },
			integrations,
			sourceControl: repository.sourceControl,
			authenticator: composeAuthenticators(tokens, {
				authenticate: async () => ({ ...principal, credential: { kind: 'sso' } }),
			}),
		},
	});
	const path = `/projects/${pid}/conversations/${context.cid}`;
	await new ChatPermissionStore(bucket).grant(pid, principal.id, {
		kind: 'skill_update',
		scope_key: 'propose_skill_update',
		scope_label: 'project',
		action: 'Update skill',
	});
	const pins = [target, sibling].map(({ name }) => ({
		name,
		ref: `project:${args.integration_id}:${name}`,
		revision: '1',
	}));
	if (pinned)
		await expectOk(
			await request('PATCH', path, {
				context_version: await contextVersion({}),
				context: { repositories: [repository.addRepository] },
			}),
			'conversations.update',
		);
	const stream = request('POST', `${path}/stream`, {
		content: 'Update review',
		skills: select ? pins.map(({ ref, revision }) => ({ ref, revision })) : undefined,
	});
	async function card(previous?: string) {
		return vi.waitFor(
			async () => {
				const { conversation } = await expectOk(await request('GET', path), 'conversations.get');
				const part = conversation.messages
					.at(-1)
					?.parts.find((part) => part.type === 'data-permission');
				if (
					part?.type !== 'data-permission' ||
					!part.data.skill_review ||
					part.data.skill_review.review_id === previous
				)
					throw new Error('No fresh review');
				return { ...part.data, skill_review: part.data.skill_review };
			},
			{ timeout: 3000 },
		);
	}
	const first = await card();
	expect(first.can_remember).toBe(false);
	expect(first.skill_review).toMatchObject({
		content,
		previous_content: target.content,
		source_name: 'team',
	});
	const permission = `${path}/permissions/${first.id}`;
	const post = (body: unknown, token?: string) =>
		request('POST', permission, body, token ? { authorization: `Bearer ${token}` } : undefined);
	const issueToken = (...actions: AuthorizationAction[]) =>
		tokens.create(
			{ name: 'answer', grant: { actions: ['project.read', ...actions], projects: [pid] } },
			principal.id,
		);
	const answer = async (body: unknown, token?: string) =>
		expectOk(await post(body, token), 'conversations.permissions.decide');
	return {
		...setup,
		pins,
		repository,
		get: (token: string, suffix = '') =>
			request('GET', path + suffix, undefined, { authorization: `Bearer ${token}` }),
		clearNotebook: (token: string) =>
			request(
				'PATCH',
				path,
				{ context: { working_notebook: null } },
				{ authorization: `Bearer ${token}` },
			),
		resume: () => request('POST', `${path}/resume`, {}),
		followUp: () => request('POST', `${path}/messages`, { content: 'Continue' }),
		model,
		stream,
		card,
		answer,
		first,
		post,
		issueToken,

		stop: () => request('POST', `${path}/stop`),
		conversation: () => new ConversationService(bucket).get(pid, principal.id, context.cid),
		async approve() {
			expect(
				await answer({
					type: 'skill_update',
					decision: 'approve',
					review_id: first.skill_review.review_id,
				}),
			).toEqual({
				accepted: true,
			});
			return (await stream).text();
		},
	};
}

const limitedGrants = [
	['project only', []],
	['read only', ['integration.read']],
	['manage only', ['integration.manage']],
] as const;

it.each(limitedGrants)(
	'checks the answering token (%s) without consuming the browser review',
	async (_, actions) => {
		const { first, post, issueToken, approve, read, detail, auditUpdates, card } =
			await interactiveReview();
		const { token } = await issueToken(...actions);
		const review_id = first.skill_review.review_id;
		for (const decision of [
			{ type: 'skill_update', decision: 'approve', review_id },
			{ type: 'skill_update', decision: 'edit', review_id, content: 'Unapproved replacement' },
			{ type: 'skill_update', decision: 'reject', review_id },
		])
			await expectError(await post(decision, token), 403);
		expect(await card()).toEqual(first);
		expect(await read()).toEqual(detail);
		expect(await approve()).toContain('"saved_revision":"2"');
		expect((await read()).config.skills).toEqual([
			sibling,
			{ ...target, content: first.skill_review.content },
		]);
		expect(await auditUpdates()).toHaveLength(1);
	},
);

it.each(limitedGrants)(
	'protects stored and streaming skill reviews from a %s token',
	async (_, actions) => {
		const { first, get, issueToken, answer, card, stream, clearNotebook, pins } =
			await interactiveReview({ select: actions.length > 0 });
		const { token } = await issueToken(...actions);
		const open = await expectOk(await get(token), 'conversations.get');
		const replay = await get(token, '/stream');
		expect(replay.status).toBe(200);
		const review_id = first.skill_review.review_id;
		await answer({
			type: 'skill_update',
			decision: 'edit',
			review_id,
			content: 'Private replacement',
		});
		const edited = await card(review_id);
		await answer({
			type: 'skill_update',
			decision: 'reject',
			review_id: edited.skill_review.review_id,
		});
		const authorized = await (await stream).text();
		expect(authorized).toContain('Private replacement');
		const closed = await expectOk(await get(token), 'conversations.get');
		const patched = await expectOk(await clearNotebook(token), 'conversations.update');
		const chunks = await replay.text();
		for (const body of [
			JSON.stringify(open),
			chunks,
			JSON.stringify(closed),
			JSON.stringify(patched),
		]) {
			expect(body).not.toMatch(
				/skill_review|Private original|Private replacement|Private rationale|x{100}/,
			);
			expect(body).toContain(first.id);
		}
		expect(chunks).toContain('"status":"denied"');
		const preview = chunks
			.split('\n')
			.find((chunk) => chunk.includes('"type":"tool-input-available"'));
		expect(preview).toContain('"input":"[Redacted or omitted]"');
		expect(closed.conversation.messages[0].metadata.requested_skills).toEqual(
			actions.some((action) => action === 'integration.read') ? pins : undefined,
		);
		expect((await card()).skill_review).toEqual(edited.skill_review);
	},
);

it('keeps review details out of project_conversations tool previews for read-only credentials', async () => {
	const { context, first, issueToken, approve } = await interactiveReview();
	const { deps, pid, cid } = context;
	const { token } = await issueToken('integration.read');
	const caller = await deps.services.tokens.verify(token);
	if (!caller) throw new Error('Expected active PAT');
	const client = await connectMcpClient(deps, caller, mcpRequest, (server) =>
		registerConversationTools(server, deps, () => caller, mcpRequest),
	);
	await approve();
	const reply = await client.callTool({
		name: 'project_conversations',
		arguments: {
			project: pid,
			request: { action: 'get', conversation: cid, include_tool_details: true },
		},
	});
	expect(reply.isError).not.toBe(true);
	const body = JSON.stringify(reply);
	expect(body).toContain(first.id);
	expect(body).not.toMatch(/skill_review|Private original|Private rationale|x{100}/);
});

it('requires the conversation owner even for an answering token with both grants', async () => {
	const { context, get, post, issueToken, first, answer, stream } = await interactiveReview();
	const { token } = await context.deps.services.tokens.create({ name: 'project owner' }, ACTOR);
	const decision = {
		type: 'skill_update',
		decision: 'approve',
		review_id: first.skill_review.review_id,
	};
	await expectError(await get(token), 404);
	await expectError(await get(token, '/stream'), 404);
	await expectError(await post(decision, token), 404);
	const owner = await issueToken('integration.read', 'integration.manage');
	const replay = await get(owner.token, '/stream');
	expect(await answer(decision, owner.token)).toEqual({ accepted: true });
	expect(await replay.text()).toContain(decision.review_id);
	expect(await (await stream).text()).toContain('"saved_revision":"2"');
});

it('checks each credential again after an authorized token edits the proposal', async () => {
	const { context, first, post, issueToken, card, answer, stream, read, get } =
		await interactiveReview();
	const { token, record } = await issueToken('integration.read', 'integration.manage');
	expect(JSON.stringify(await expectOk(await get(token), 'conversations.get'))).toContain(
		first.skill_review.review_id,
	);
	const content = 'Include the currency code.';
	const review_id = first.skill_review.review_id;
	expect(
		await answer({ type: 'skill_update', decision: 'edit', review_id, content }, token),
	).toEqual({ accepted: true });
	const edited = await card(review_id);
	const approval = {
		type: 'skill_update',
		decision: 'approve',
		review_id: edited.skill_review.review_id,
	};
	await context.deps.services.tokens.revoke(principal.id, record.id);
	await expectError(await get(token), 401);
	await expectError(await get(token, '/stream'), 401);
	await expectError(await post(approval, token), 401);
	const limited = await issueToken('integration.read');
	await expectError(await post(approval, limited.token), 403);
	expect(await answer(approval)).toEqual({ accepted: true });
	expect(await (await stream).text()).toContain('"saved_revision":"2"');
	expect((await read()).config.skills).toEqual([sibling, { ...target, content }]);
});

it.each(['before answering', 'on decision retry'])(
	'refuses a skill answer after losing management rights %s',
	async (when) => {
		const review = await interactiveReview();
		const { bucket, context, pid, downgrade, first, post } = review;
		if (when === 'before answering') await downgrade();
		else {
			const key = paths.conversation(pid, principal.id, context.cid);
			const put = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (path, body, options) => {
				if (
					!raced &&
					path === key &&
					options?.onlyIfEtagMatches &&
					typeof body === 'string' &&
					body.includes('"skill_decisions"')
				) {
					raced = true;
					await downgrade();
					throw new PreconditionFailedError('CAS lost');
				}
				return put(path, body, options);
			});
		}
		const review_id = first.skill_review.review_id;
		await expectError(await post({ type: 'skill_update', decision: 'approve', review_id }), 403);
		await expectError(
			await post({
				type: 'skill_update',
				decision: 'edit',
				review_id,
				content: 'No longer authorized',
			}),
			403,
		);
		const stored = (await review.conversation()).messages
			.at(-1)
			?.parts.find((part) => part.type === 'data-permission');
		expect(stored?.data).toEqual(first);
		const { token } = await review.issueToken('integration.read', 'integration.manage');
		expect(
			JSON.stringify(await expectOk(await review.get(token), 'conversations.get')),
		).not.toContain('skill_review');
		await expectOk(await review.stop());
		await (await review.stream).text();
		expect(await review.read()).toEqual(review.detail);
		expect(await review.auditUpdates()).toEqual([]);
	},
);

it('keeps ordinary and mixed permission payloads out of a skill review', async () => {
	const { post, answer, first, stream, read, detail } = await interactiveReview();
	const review_id = first.skill_review.review_id;
	const approval = { type: 'skill_update', decision: 'approve', review_id };
	for (const decision of ['allow', 'always', 'deny']) {
		expect(await expectOk(await post({ type: 'tool', decision }))).toEqual({
			accepted: false,
			reason: 'closed',
		});
		expect((await post({ decision })).status).toBe(422);
	}
	for (const mixed of [{ decision: approval }, { ...approval, type: 'tool', decision: 'allow' }]) {
		expect((await post(mixed)).status).toBe(422);
	}
	expect(await answer({ type: 'skill_update', decision: 'reject', review_id })).toEqual({
		accepted: true,
	});
	await (await stream).text();
	expect(await read()).toEqual(detail);
});

it('requires a fresh full diff after edits and applies a remote approval once', async () => {
	const { model, stream, card, answer, first, bucket, pid, context, read, auditUpdates } =
		await interactiveReview();
	const review_id = first.skill_review.review_id;
	expect(
		await answer({ type: 'skill_update', decision: 'approve', review_id: crypto.randomUUID() }),
	).toMatchObject({
		accepted: false,
	});
	const content = `<script>alert(1)</script>\n${'é'.repeat(32000)}\n`;
	expect(await answer({ type: 'skill_update', decision: 'edit', review_id, content })).toEqual({
		accepted: true,
	});
	const edited = await card(review_id);
	expect(edited.skill_review.content).toBe(content);
	expect(await answer({ type: 'skill_update', decision: 'approve', review_id })).toMatchObject({
		accepted: false,
	});
	expect((await read()).current_version).toBe(1);
	const replica = new ConversationService(bucket);
	const approval = { action: 'approve', review_id: edited.skill_review.review_id } as const;
	const authorize = () => authorizeSkillUpdate(context);
	for (let i = 0; i < 2; i++)
		expect(
			await replica.decidePermission(pid, principal.id, context.cid, first.id, approval, authorize),
		).toBe('accepted');
	expect(await (await stream).text()).toContain('"saved_revision":"2"');
	expect((await read()).config.skills).toEqual([sibling, { ...target, content }]);
	expect(await auditUpdates()).toHaveLength(1);
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain('<script>');
});

it.each(['reject', 'stop', 'conflict'])('does not apply the proposal on %s', async (action) => {
	const { stream, answer, first, stop, read, integrations, pid, detail } =
		await interactiveReview();
	if (action === 'stop') await expectOk(await stop());
	else {
		if (action === 'conflict')
			await integrations.update(
				pid,
				detail.id,
				{ config: { ...config, instructions: 'New' } },
				ACTOR,
			);
		expect(
			await answer({
				type: 'skill_update',
				decision: action === 'reject' ? 'reject' : 'approve',
				review_id: first.skill_review.review_id,
			}),
		).toEqual({ accepted: true });
	}
	const chunks = await (await stream).text();
	if (action === 'conflict') expect(chunks).toContain('"skill_error":"conflict"');
	expect((await read()).config.skills).toEqual(config.skills);
});

it('expires unanswered skill cards without writing a version', async () => {
	const { stream, read, answer, first } = await interactiveReview({
		permissionTimeoutSeconds: 0.5,
	});
	expect(await (await stream).text()).toContain('"status":"expired"');
	expect(
		await answer({
			type: 'skill_update',
			decision: 'approve',
			review_id: first.skill_review.review_id,
		}),
	).toMatchObject({ accepted: false });
	expect((await read()).current_version).toBe(1);
});

it.each([
	'remote stop',
	'role downgrade',
	'stop on CAS retry',
	'stop during decision read',
	'downgrade during decision read',
])('rolls back a staged version after a %s before publication', async (change) => {
	const { approve, conversation, context, pid, bucket, detail, read, downgrade, auditUpdates } =
		await interactiveReview();
	const version = paths.project(pid).integration(detail.id).version(2);
	const put = bucket.put.bind(bucket);
	let staged = false;
	let lostRace = false;
	const get = bucket.get.bind(bucket);
	let intercepted = false;
	const replica = new ConversationService(bucket);
	let stopped: boolean | undefined;
	vi.spyOn(bucket, 'get').mockImplementation(async (key, options) => {
		const snapshot = await get(key, options);
		if (staged && !intercepted && key === paths.conversation(pid, principal.id, context.cid)) {
			intercepted = true;
			if (change === 'stop during decision read')
				stopped = await replica.requestStop(pid, principal.id, context.cid);
			if (change === 'downgrade during decision read') await downgrade();
		}
		return snapshot;
	});
	vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (
			!lostRace &&
			change === 'stop on CAS retry' &&
			key === paths.project(pid).integration(detail.id).head &&
			options?.onlyIfEtagMatches
		) {
			lostRace = true;
			stopped = await replica.requestStop(pid, principal.id, context.cid);
			throw new PreconditionFailedError('CAS lost');
		}
		const result = await put(key, body, options);
		if (key === version) {
			staged = true;
			if (change === 'remote stop')
				stopped = await replica.requestStop(pid, principal.id, context.cid);
			else if (change === 'role downgrade') await downgrade();
		}
		return result;
	});
	const chunks = await approve();
	if (change.includes('downgrade')) {
		const outcome = chunks.split('\n').find((chunk) => chunk.includes('"skill_error":"blocked"'));
		expect(outcome).toContain('"status":"unavailable"');
		expect(outcome).not.toContain('skill_review');
	}
	if (change.includes('stop')) expect(stopped).toBe(change !== 'stop on CAS retry');
	expect((await conversation()).continuation?.status).not.toBe('needs_review');
	expect(staged).toBe(true);
	expect(intercepted).toBe(true);
	expect(lostRace).toBe(change === 'stop on CAS retry');
	expect(await read()).toEqual(detail);
	expect(await bucket.head(version)).toBeNull();
	expect(await auditUpdates()).toEqual([]);
});

it('refuses approval payloads that change fields and malformed edits without consuming the card', async () => {
	const { stream, post, first, answer, detail, read } = await interactiveReview();
	const review_id = first.skill_review.review_id;
	for (const decision of [
		{ type: 'skill_update', decision: 'approve' },
		{ type: 'skill_update', decision: 'always', review_id },
		{ type: 'skill_update', decision: 'approve', review_id: 'invalid' },
		{ type: 'skill_update', decision: 'edit', review_id },
		{ type: 'skill_update', decision: 'reject', review_id, content: 'substituted' },
		{ type: 'skill_update', decision: 'approve', review_id, content: 'substituted' },
		{ type: 'skill_update', decision: 'approve', review_id, integration_id: detail.id },
		{ type: 'skill_update', decision: 'edit', review_id, content: 'é'.repeat(32769) },
		{ type: 'skill_update', decision: 'edit', review_id, content: '\0' },
		{ type: 'skill_update', decision: 'edit', review_id, content: '  ' },
	]) {
		expect((await post(decision)).status).toBe(422);
	}
	for (const content of [target.content, first.skill_review.content]) {
		expect(
			await answer({ type: 'skill_update', decision: 'edit', review_id, content }),
		).toMatchObject({ accepted: false });
	}
	expect(await answer({ type: 'skill_update', decision: 'reject', review_id })).toEqual({
		accepted: true,
	});
	await (await stream).text();
	expect(await read()).toEqual(detail);
});

it.each(['stale', 'opted out', 'downgraded'])(
	'handles a %s target on the initial interactive call',
	async (scenario) => {
		const { bucket, pid, context, downgrade, detail, integrations, read, args } = await fixture();
		if (scenario === 'downgraded') await downgrade();
		if (scenario === 'opted out')
			await integrations.update(
				pid,
				detail.id,
				{ config: { ...config, allow_skill_updates_from_chat: false } },
				ACTOR,
			);
		const before = await read();
		const model =
			scenario === 'stale'
				? chatModel(
						toolCallStream('propose_skill_update', { ...args, expected_revision: '9' }),
						textStream('Done'),
					)
				: chatModel(textStream('Done'));
		const { request } = createTestApi({
			bucket,
			userId: principal.id,
			deps: { ...chatAi(model), integrations },
		});
		const stream = await request('POST', `/projects/${pid}/conversations/${context.cid}/stream`, {
			content: 'Update review',
		});
		expect(stream.status).toBe(200);
		const body = await stream.text();
		const names = model.doStreamCalls[0].tools?.map((tool) => tool.name);
		expect(names).toContain('load_agent_skill');
		if (scenario === 'stale') {
			expect(names).toContain('propose_skill_update');
			expect(body).toContain('"skill_error":"conflict"');
			expect(body).not.toContain('"status":"open"');
		} else expect(names).not.toContain('propose_skill_update');
		expect(await read()).toEqual(before);
	},
);

it.each(['approve', 'reject'] as const)(
	'keeps selected instructions and pins consistent after %s',
	async (action) => {
		const { first, card, answer, stream, model, conversation, pins, followUp, read, context } =
			await interactiveReview({ select: true });
		const content = 'Reviewed instructions';
		const review_id = first.skill_review.review_id;
		await answer({ type: 'skill_update', decision: 'edit', review_id, content });
		const edited = await card(review_id);
		await answer({
			type: 'skill_update',
			decision: action,
			review_id: edited.skill_review.review_id,
		});
		const approved = action === 'approve';
		expect(await (await stream).text()).toContain(
			approved ? '"saved_revision":"2"' : '"status":"denied"',
		);
		const system = (step: number) =>
			JSON.stringify(model.doStreamCalls[step].prompt.filter(({ role }) => role === 'system'));
		expect(system(0)).toContain(target.content);
		expect(system(1)).toContain(approved ? content : target.content);
		expect(system(1)).not.toContain(approved ? target.content : content);
		expect(system(1)).toContain(sibling.content);
		expect(system(1)).toContain('script_execution');
		expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain('Private reference');
		expect(JSON.stringify(model.doStreamCalls[2].prompt)).toContain('Private reference');
		expect((await read()).config.skills).toEqual([
			sibling,
			{ ...target, content: approved ? content : target.content, files: filesForReview },
		]);
		const { messages } = await conversation();
		expect(JSON.stringify(messages)).not.toContain('Private reference');
		expect(messages[0].metadata.requested_skills).toEqual(pins);
		expect(messages[1].metadata.loaded_skills).toEqual(
			approved ? pins.map((pin) => ({ ...pin, revision: '2' })) : pins,
		);
		expect((await followUp()).status).toBe(200);
		const prompt = JSON.stringify(model.doStreamCalls[3].prompt);
		expect(prompt).toContain('Update review');
		expect(prompt).not.toMatch(
			/Reviewed instructions|Private original|Other guide|Private reference/,
		);
		const run = vi.fn<ChatRuntime['run']>(async (_, host) => {
			host.emit({ type: 'text-start', id: 'reply' });
			host.emit({ type: 'text-delta', id: 'reply', delta: 'Another answer' });
			host.emit({ type: 'text-end', id: 'reply' });
			return { type: 'complete' };
		});
		await executeTurn({
			...context,
			content: 'Unrelated question',
			deps: {
				...context.deps,
				ai: { ...context.deps.ai!, chatRuntime: { capabilities: new Set(['skills']), run } },
			},
		});
		const [input] = run.mock.calls[0];
		expect(JSON.stringify(input)).not.toMatch(
			/skill_review|Private original|Reviewed instructions|Private reference|Private rationale/,
		);
		const permission = input.messages[1].parts.find((part) => part.type === 'data-permission');
		expect(permission?.data).not.toHaveProperty('skill_review');
		expect(permission?.data.status).toBe(approved ? 'allowed' : 'denied');
		expect(permission?.data.saved_revision).toBe(approved ? '2' : undefined);
		const stored = (await conversation()).messages[1].parts.find(
			(part) => part.type === 'data-permission',
		);
		expect(stored?.data.skill_review).toMatchObject({ previous_content: target.content, content });
	},
);

it.each(['approve', 'reject', 'external change'] as const)(
	'resumes a paused selection after %s without rewriting its original request',
	async (outcome) => {
		const {
			first,
			card,
			answer,
			stream,
			model,
			conversation,
			pins,
			resume,
			integrations,
			pid,
			detail,
			repository,
		} = await interactiveReview({ select: true, pause: true, pinned: true });
		const approved = outcome !== 'reject';
		const content = 'Exact reviewed text';
		const review_id = first.skill_review.review_id;
		await answer({ type: 'skill_update', decision: 'edit', review_id, content });
		const edited = await card(review_id);
		await answer({
			type: 'skill_update',
			decision: approved ? 'approve' : 'reject',
			review_id: edited.skill_review.review_id,
		});
		await (await stream).text();
		expect((await conversation()).continuation?.reason).toBe('context_limit');
		expect(JSON.stringify(model.doStreamCalls[3].prompt)).toContain('confidential implementation');
		const snapshot = await conversation();
		expect(snapshot.repositories).toEqual([repository.pin]);
		expect(JSON.stringify(snapshot)).not.toMatch(/confidential implementation|Private reference/);
		vi.spyOn(repository.sourceControl, 'getUserRepositoryReader').mockRejectedValueOnce(
			new Error('Access lost'),
		);
		await expectError(await resume(), 422);
		expect(await conversation()).toEqual(snapshot);
		if (outcome === 'external change') {
			await integrations.update(
				pid,
				detail.id,
				{ config: { ...config, instructions: 'Other edit' } },
				ACTOR,
			);
			expect((await resume()).status).toBe(422);
			expect(model.doStreamCalls).toHaveLength(4);
			expect((await conversation()).messages.at(-1)?.metadata.skill_issue).toEqual({
				reason: 'unavailable',
				names: pins.map((pin) => pin.name),
			});
			return;
		}
		const { conversation: resumed } = await expectOk(await resume(), 'conversations.resume');
		const expected = approved ? pins.map((pin) => ({ ...pin, revision: '2' })) : pins;
		expect(resumed.messages[0].metadata.requested_skills).toEqual(pins);
		expect(resumed.messages[2].metadata.requested_skills).toEqual(expected);
		expect(resumed.messages[3].metadata.loaded_skills).toEqual(expected);
		expect(resumed.continuation).toBeUndefined();
		const prompt = JSON.stringify(model.doStreamCalls[4].prompt);
		expect(prompt).toContain(repository.pin.ref);
		expect(prompt).not.toContain('confidential implementation');
		expect(prompt).toContain(approved ? content : target.content);
		expect(prompt).not.toContain(approved ? target.content : content);
		expect(prompt).not.toContain('Private reference');
	},
);

it('pauses before sending a reviewed replacement that exceeds the remaining prompt budget', async () => {
	const { first, card, answer, stream, model, conversation, pins } = await interactiveReview({
		select: true,
		rules: 'x'.repeat(400_000),
	});
	const review_id = first.skill_review.review_id;
	const content = `line${'\n'.repeat(65_000)}`;
	await answer({ type: 'skill_update', decision: 'edit', review_id, content });
	const edited = await card(review_id);
	await answer({
		type: 'skill_update',
		decision: 'approve',
		review_id: edited.skill_review.review_id,
	});
	expect(await (await stream).text()).toContain('"saved_revision":"2"');
	expect(model.doStreamCalls).toHaveLength(1);
	const saved = await conversation();
	expect(saved.continuation?.reason).toBe('context_limit');
	expect(saved.messages[1].metadata.loaded_skills).toEqual(pins);
	expect(saved.messages[1].metadata.skill_issue).toBeUndefined();
});

it('refuses a proposal based on a newer bundle than the turn loaded', async () => {
	const { bucket, context, integrations, pid, detail, args, read } = await fixture(filesForReview);
	const resolve = integrations.resolveAgentContext.bind(integrations);
	vi.spyOn(integrations, 'resolveAgentContext').mockImplementationOnce(async (id) => {
		const original = await resolve(id);
		await integrations.update(pid, detail.id, { config }, ACTOR);
		return original;
	});
	const model = chatModel(
		toolCallStream('propose_skill_update', { ...args, expected_revision: '2' }),
		textStream('Done'),
	);
	const { ai } = chatAi(model);
	const { request } = createTestApi({
		bucket,
		userId: principal.id,
		deps: { ai: { ...ai!, chat: { ...ai!.chat!, permissionTimeoutSeconds: 0.2 } }, integrations },
	});
	const response = await request('POST', `/projects/${pid}/conversations/${context.cid}/stream`, {
		content: 'Update',
	});
	const chunks = await response.text();
	expect(chunks).not.toContain('"status":"open"');
	expect(chunks).toContain('"skill_error":"conflict"');
	expect((await read()).current_version).toBe(2);
});

it('loads the approved edit and refreshes sibling revisions in the same turn', async () => {
	const { first, card, answer, stream, model } = await interactiveReview({ reload: true });
	const review_id = first.skill_review.review_id;
	const content = 'Report quarterly instead of monthly';
	await answer({ type: 'skill_update', decision: 'edit', review_id, content });
	const edited = await card(review_id);
	await answer({
		type: 'skill_update',
		decision: 'approve',
		review_id: edited.skill_review.review_id,
	});
	expect(await (await stream).text()).toContain('"saved_revision":"2"');
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).not.toContain(content);
	expect(JSON.stringify(model.doStreamCalls[2].prompt)).toContain(content);
	const tool = model.doStreamCalls[1].tools?.find((tool) => tool.name === 'propose_skill_update');
	expect(tool?.type).toBe('function');
	if (tool?.type === 'function') {
		for (const { name } of [sibling, target])
			expect(tool.description).toContain(
				JSON.stringify({
					skill_name: name,
					integration_id: first.skill_review.integration_id,
					expected_revision: '2',
				}),
			);
	}
});

it.each([
	['removed', { config: { ...config, skills: [sibling] } }, 'conflict'],
	['disabled', { enabled: false }, 'conflict'],
	['opted out', { config: { ...config, allow_skill_updates_from_chat: false } }, 'blocked'],
] as const)(
	'reports a known outcome when the target is %s during review',
	async (_, change, outcome) => {
		const { approve, conversation, pid, integrations, detail, read, auditUpdates } =
			await interactiveReview();
		await integrations.update(pid, detail.id, change, ACTOR);
		const before = await read();
		expect(await approve()).toContain(`"skill_error":"${outcome}"`);
		expect((await conversation()).continuation?.status).not.toBe('needs_review');
		expect(await read()).toEqual(before);
		expect(await auditUpdates()).toEqual([]);
	},
);

it('does not acknowledge cancellation of an already claimed publication', async () => {
	const { approve, stop, bucket, pid, detail, read, auditUpdates } = await interactiveReview();
	const head = paths.project(pid).integration(detail.id).head;
	const put = bucket.put.bind(bucket);
	let stopped: boolean | undefined;
	vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
		if (key === head && options?.onlyIfEtagMatches)
			stopped = (await expectOk(await stop(), 'conversations.stop')).stopped;
		return put(key, body, options);
	});
	await approve();
	expect(stopped).toBe(false);
	expect((await read()).current_version).toBe(2);
	expect(await auditUpdates()).toHaveLength(1);
});

it.each(['confirmed rollback', 'lost response', 'lost response and readback'])(
	'tracks the actual publication outcome on storage failure (%s)',
	async (failure) => {
		const { approve, conversation, bucket, pid, detail, read } = await interactiveReview();
		const { head, version } = paths.project(pid).integration(detail.id);
		const put = bucket.put.bind(bucket);
		const get = bucket.get.bind(bucket);
		let dispatched = false;
		vi.spyOn(bucket, 'get').mockImplementation(async (key, options) => {
			if (dispatched && key === head && failure === 'lost response and readback')
				throw new Error('Readback failed');
			return get(key, options);
		});
		vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			if (dispatched || key !== head || !options?.onlyIfEtagMatches) return put(key, body, options);
			if (failure !== 'confirmed rollback') await put(key, body, options);
			dispatched = true;
			throw new Error('No response');
		});
		const chunks = await approve();
		expect(dispatched).toBe(true);
		vi.mocked(bucket.get).mockRestore();
		expect((await conversation()).continuation?.status === 'needs_review').toBe(
			failure === 'lost response and readback',
		);
		expect((await read()).current_version).toBe(failure === 'confirmed rollback' ? 1 : 2);
		if (failure === 'confirmed rollback') {
			expect(chunks).toContain('"skill_error":"blocked"');
			expect(await bucket.head(version(2))).toBeNull();
		} else if (failure === 'lost response') expect(chunks).toContain('"saved_revision":"2"');
		else expect(chunks).toContain('"skill_error":"failed"');
	},
);

it('preserves bundled files through approved Markdown edits and rejects active replacements', async () => {
	const { integrations, context, pid, detail, propose, read, args } = await fixture();
	const files = [
		{ path: 'scripts/check.py', base64: btoa('print(1)') },
		{ path: 'assets/empty', base64: '' },
	];
	const bundled = { ...target, files };
	await integrations.update(
		pid,
		detail.id,
		{ config: { ...config, skills: [sibling, bundled] } },
		ACTOR,
	);
	await expect(propose({ expected_revision: '2', files: [] })).rejects.toThrow(ValidationError);
	const unsafe = await propose({ expected_revision: '2', content: '---\nhooks: {}\n---\nRun' });
	await expect(commit(context, unsafe)).rejects.toThrow(ValidationError);
	const accepted = await propose({ expected_revision: '2' });
	expect(JSON.stringify(accepted)).not.toContain('check.py');
	await commit(context, accepted);
	expect((await read()).config).toEqual({
		...config,
		skills: [sibling, { ...bundled, content: args.content }],
	});
});

it('withholds inherited reference bytes after a role change during resolution', async () => {
	const { org, context, integrations, pid, downgrade } = await fixture();
	const path = 'references/private.txt';
	const files = [{ path, base64: btoa('manager-only') }];
	await org.create(
		{
			kind: 'agent_context',
			name: 'shared',
			config: { skills: [{ name: 'org-guide', content: 'Guide', files }] },
		},
		ACTOR,
	);
	const resolved = await integrations.resolveAgentContext(pid);
	const inherited = resolved.skills.find((skill) => skill.name === 'org-guide')!;
	await expect(loadSkillReference(context, inherited, path)).resolves.toBe('manager-only');
	const resolve = integrations.resolveAgentContext.bind(integrations);
	vi.spyOn(integrations, 'resolveAgentContext').mockImplementationOnce(async (id) => {
		const result = await resolve(id);
		await downgrade();
		return result;
	});
	await expect(loadSkillReference(context, inherited, path)).rejects.toThrow(NotFoundError);
});
