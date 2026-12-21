import type { SkillReview } from '@marimo-hub/core/chat';
import {
	agentSkillDescription,
	DuplicateAgentSkillError,
	resolveChatSkills,
	withAbortSignal,
} from '@marimo-hub/core';
import type { IntegrationSkill, DeploymentSkill } from '@marimo-hub/core';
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
import type { SkillReference, SkillSelection } from './runtime';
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

function chatSkillRef(skill: IntegrationSkill | DeploymentSkill) {
	return 'integration' in skill
		? `${skill.integration.scope}:${skill.integration.id}:${skill.name}`
		: `deployment:${skill.name}`;
}

async function chatSkillRevision(skill: IntegrationSkill | DeploymentSkill) {
	return 'integration' in skill ? String(skill.integration.version) : sha256Hex(skill.content);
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
			ref: chatSkillRef(skill),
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

export function applySkillUpdate(
	skills: ReturnType<typeof resolveChatSkills>,
	review: SkillReview,
	revision: string,
) {
	for (const [name, skill] of skills) {
		if (
			!('integration' in skill) ||
			skill.integration.scope !== 'project' ||
			skill.integration.id !== review.integration_id
		)
			continue;
		skills.set(name, {
			...skill,
			integration: { ...skill.integration, version: Number(revision) },
			...(name === review.skill_name
				? { content: review.content, description: agentSkillDescription(review.content) }
				: {}),
		});
	}
}

export async function runtimeSkillReferences(
	skills: ReturnType<typeof resolveChatSkills>,
	selections: readonly SkillSelection[] = [],
): Promise<SkillReference[]> {
	const references = await Promise.all(
		Array.from(skills.values(), async (skill) => {
			const revision = await chatSkillRevision(skill);
			return {
				name: skill.name,
				description: summaryDescription(skill.description) ?? undefined,
				directory: 'directory' in skill ? skill.directory : undefined,
				revision,
				cacheKey: await sha256Hex(JSON.stringify([chatSkillRef(skill), revision])),
			};
		}),
	);
	if (selections.length === 0) return references;
	const revisions = new Map(references.map(({ name, revision }) => [name, revision]));
	for (const { name, ref, revision } of selections) {
		const skill = skills.get(name);
		// Integration versions are local to one source. Deployment revisions hash the body.
		const needsRef = skill && 'integration' in skill && revision !== undefined;
		if (
			!skill ||
			((needsRef || ref !== undefined) && ref !== chatSkillRef(skill)) ||
			(revision !== undefined && revision !== revisions.get(name))
		)
			throw new ValidationError('A selected skill is unavailable or has changed. Select it again.');
	}
	return references;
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
		revision: await chatSkillRevision(skill),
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
