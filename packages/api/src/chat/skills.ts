import { DuplicateAgentSkillError, resolveChatSkills, withAbortSignal } from '@marimo-hub/core';
import {
	ForbiddenError,
	NotFoundError,
	UnavailableError,
	ValidationError,
} from '@marimo-hub/core/errors';
import { sha256Hex } from '@marimo-hub/core/sha256';
import { withRequestMemo } from '../requestMemo';
import { assertProjectActionOn, authorizationService, canDeploymentAction } from '../shared';
import { authorizeConversation } from './access';
import type { ConversationOperationContext } from './access';
import { redactPreviewText } from './toolPreview';

export async function loadChatAgentContext({
	deps,
	pid,
	signal,
}: Pick<ConversationOperationContext, 'deps' | 'pid' | 'signal'>) {
	if (!deps.integrations) return;
	try {
		return await withAbortSignal(deps.integrations.resolveAgentContext(pid), signal);
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof DuplicateAgentSkillError) throw error;
		// Integration diagnostics can include storage paths and raw configuration fields.
		if (error instanceof ValidationError) throw new ValidationError('Invalid chat agent context');
		throw new UnavailableError('Chat agent context is unavailable', { cause: error });
	}
}

export async function authorizeSkillCatalog(input: ConversationOperationContext) {
	const project = await authorizeConversation(input);
	await assertProjectActionOn(project, input.principal, 'integration.read', input.deps);
	return project;
}

async function authorizedSkills(input: ConversationOperationContext) {
	const { principal } = input;
	let deps = input.deps;
	let project = await authorizeSkillCatalog(input);
	const context = await loadChatAgentContext(input);
	if (context) {
		// The original memo may still hold clearance revoked during integration reads.
		deps = withRequestMemo(deps);
		project = await authorizeSkillCatalog({ ...input, deps });
	}
	const [manage, manageOrg, admin] = await Promise.all([
		authorizationService(deps).authorize(principal, 'integration.manage', {
			kind: 'project',
			project,
		}),
		deps.orgIntegrations !== undefined &&
			canDeploymentAction(principal, 'org-integration.manage', deps),
		canDeploymentAction(principal, 'admin.access', deps),
	]);
	const access = {
		project: { can_read: true, can_manage: manage.allowed },
		org: { can_read: manage.allowed || manageOrg, can_manage: manageOrg },
		deployment: { can_read: admin, can_manage: false },
	};
	const skills = resolveChatSkills(context?.skills, deps.deploymentSkills);
	return Array.from(skills.values(), (skill) => {
		const integration = 'integration' in skill ? skill.integration : undefined;
		const scope = integration?.scope ?? ('deployment' as const);
		return {
			skill,
			integration,
			scope,
			ref: integration ? `${scope}:${integration.id}:${skill.name}` : `deployment:${skill.name}`,
			access: {
				...access[scope],
				chat_writable: manage.allowed && integration?.allowSkillUpdatesFromChat === true,
			},
		};
	});
}

function summaryDescription(description?: string) {
	// Partial redaction can leave values from quoted arguments or assignments behind.
	if (!description || /[=$\\/]|--|(?:^|\s)-\w|\b\w+_\w+\s*:/.test(description)) return null;
	return redactPreviewText(description) === description ? description : null;
}

async function summarize({
	skill,
	integration,
	scope,
	ref,
	access,
}: Awaited<ReturnType<typeof authorizedSkills>>[number]) {
	return {
		ref,
		name: skill.name,
		description: access.can_read ? summaryDescription(skill.description) : null,
		scope,
		source: integration
			? { kind: 'agent_context' as const, id: integration.id, name: integration.name }
			: { kind: 'deployment' as const },
		revision: integration ? String(integration.version) : await sha256Hex(skill.content),
		access,
		runtime_requirements: integration ? [] : ['sandbox_directory' as const],
	};
}

export async function listChatSkills(input: ConversationOperationContext) {
	const entries = await authorizedSkills(input);
	return { skills: await Promise.all(entries.map(summarize)) };
}

export async function getChatSkill(input: ConversationOperationContext & { ref: string }) {
	const entry = (await authorizedSkills(input)).find(({ ref }) => ref === input.ref);
	if (!entry) throw new NotFoundError('Chat skill not found');
	if (!entry.access.can_read) throw new ForbiddenError('Cannot read this chat skill');
	return { skill: { ...(await summarize(entry)), content: entry.skill.content } };
}
