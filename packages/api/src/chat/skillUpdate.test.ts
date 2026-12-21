import {
	defaultRegistry,
	IdentityService,
	IntegrationVersionRecordSchema,
	OrgIntegrationsStore,
	paths,
	ProjectId,
	ProjectIntegrationsStore,
	UserId,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import {
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '@marimo-hub/core/errors';
import { expect, it, vi } from 'vitest';
import { withRequestMemo } from '../requestMemo';
import { createInitializedBucket, createTestApi, expectOk } from '../testing';
import { chatAi, chatModel } from '../testing/chat';
import { createConversation, deleteConversation } from './operations';
import { loadSkillReference } from './skills';
import { commitApprovedSkillUpdate, proposeSkillUpdateTool } from './skillUpdate';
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

async function fixture() {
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
		{ kind: 'agent_context', name: 'team', config },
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
