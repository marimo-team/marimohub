import { prepareSkillUpdate, resolveChatSkills, skillUpdateInput } from '@marimo-hub/core';
import type { ProjectId, SkillUpdateInput, UserId } from '@marimo-hub/core';
import { ConversationService } from '@marimo-hub/core/chat';
import {
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '@marimo-hub/core/errors';
import { appendAudit } from '../log';
import { withRequestMemo } from '../requestMemo';
import { assertProjectActionOn } from '../shared';
import { chatPrincipalDeadline } from './access';
import type { ConversationOperationContext } from './access';
import { authorizeSkillCatalog, loadChatAgentContext } from './skills';

export type SkillUpdateContext = ConversationOperationContext & { cid: string };

export type SkillUpdateProposal = Readonly<
	SkillUpdateInput & {
		id: string;
		projectId: ProjectId;
		actor: UserId;
		conversationId: string;
		updatedAt: string;
		previousContent: string;
		sourceName: string;
	}
>;

// Object identity binds approval to the exact proposal retained by the waiting turn.
const pending = new WeakSet<SkillUpdateProposal>();

export async function authorizeSkillUpdate(context: ConversationOperationContext) {
	const deps = withRequestMemo(context.deps);
	const project = await authorizeSkillCatalog({ ...context, deps });
	await assertProjectActionOn(project, context.principal, 'integration.manage', deps);
	chatPrincipalDeadline(context.principal);
	context.signal?.throwIfAborted();
}

async function loadSkillEdit(context: SkillUpdateContext, input: SkillUpdateInput) {
	await authorizeSkillUpdate(context);
	const { deps, pid, principal, cid } = context;
	const { integrations } = deps;
	if (!integrations) throw new NotFoundError('Chat skill not found');
	const conversations = new ConversationService(deps.bucket);
	await conversations.get(pid, principal.id, cid);
	const catalog = await loadChatAgentContext(context);
	const skill = resolveChatSkills(catalog?.skills, deps.deploymentSkills).get(input.skill_name);
	if (
		!skill ||
		!('integration' in skill) ||
		skill.integration.scope !== 'project' ||
		skill.integration.id !== input.integration_id
	)
		throw new NotFoundError('Chat skill not found');
	if (!skill.integration.allowSkillUpdatesFromChat)
		throw new ForbiddenError('Chat skill updates are disabled');

	const detail = await integrations.get(pid, skill.integration.id);
	const edit = prepareSkillUpdate(detail, input);
	if (
		detail.current_version !== skill.integration.version ||
		edit.previousContent !== skill.content
	)
		throw new PreconditionFailedError('Chat skill changed');

	// Reauthorize after the last storage read, which can outlive the user's access.
	await conversations.get(pid, principal.id, cid);
	await authorizeSkillUpdate(context);
	return { integrations, detail, ...edit };
}

async function proposeSkillUpdate(
	context: SkillUpdateContext,
	args: unknown,
): Promise<SkillUpdateProposal> {
	const input = skillUpdateInput.safeParse(args);
	if (!input.success) throw new ValidationError('Invalid skill update proposal');
	const { detail, previousContent } = await loadSkillEdit(context, input.data);
	const proposal = Object.freeze({
		...input.data,
		id: crypto.randomUUID(),
		projectId: context.pid,
		actor: context.principal.id,
		conversationId: context.cid,
		updatedAt: detail.updated_at,
		sourceName: detail.name,
		previousContent,
	});
	pending.add(proposal);
	return proposal;
}

export const proposeSkillUpdateTool = {
	name: 'propose_skill_update',
	description: 'Propose replacing one existing project skill for human review.',
	inputSchema: skillUpdateInput,
	prepare: proposeSkillUpdate,
} as const;

export async function commitApprovedSkillUpdate(
	context: SkillUpdateContext,
	proposalId: string,
	gate: {
		consume: (id: string) => Promise<SkillUpdateProposal | null>;
		claimPublication?: () => Promise<void>;
		onUncertain?: () => void;
		expiresAt?: number;
	},
) {
	const proposal = await gate.consume(proposalId);
	const { deps, pid, cid, principal } = context;
	if (
		!proposal ||
		proposal.id !== proposalId ||
		proposal.projectId !== pid ||
		proposal.actor !== principal.id ||
		proposal.conversationId !== cid ||
		!pending.delete(proposal)
	)
		throw new ForbiddenError('An approved skill update is required');

	const { integrations, detail, config, previousContent } = await loadSkillEdit(context, proposal);
	if (detail.updated_at !== proposal.updatedAt || previousContent !== proposal.previousContent)
		throw new PreconditionFailedError('Chat skill changed');
	const assertLive = () => {
		if (gate.expiresAt !== undefined && Date.now() >= gate.expiresAt)
			throw new ForbiddenError('Skill approval has expired');
		context.signal?.throwIfAborted();
		chatPrincipalDeadline(principal);
	};
	assertLive();
	const updated = await integrations.update(
		pid,
		detail.id,
		{ config },
		principal.id,
		proposal.updatedAt,
		{
			beforePublish: async () => {
				await gate.claimPublication?.();
				await authorizeSkillUpdate(context);
				assertLive();
			},
			onUncertain: gate.onUncertain,
		},
	);
	await appendAudit(
		deps,
		{ method: 'CHAT', path: proposeSkillUpdateTool.name, userId: principal.id },
		'integration.update',
		() =>
			deps.services.events.append({
				event: 'integration.update',
				actor: principal.id,
				project_id: pid,
				conversation_id: cid,
				integration_scope: 'project',
				integration_id: updated.id,
				integration_kind: updated.kind,
				integration_name: updated.name,
				skill_name: proposal.skill_name,
				config_changed: true,
				current_version: updated.current_version,
			}),
	);
	return {
		integration_id: updated.id,
		skill_name: proposal.skill_name,
		revision: String(updated.current_version),
	};
}
