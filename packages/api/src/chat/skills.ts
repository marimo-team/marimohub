import {
	referenceText,
	bundleRequirements,
	ASSET_WARNING,
	SCRIPT_WARNING,
} from '@marimo-hub/core/skill-bundle';
import { integrationSkillRef } from '@marimo-hub/core/chat';
import type { ChatSkillPin, ConversationMessage, SkillReview } from '@marimo-hub/core/chat';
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
import { authorizationService, canDeploymentAction } from '../shared';
import {
	chatIntegrationManagement,
	authorizeChatCatalog,
	authorizeConversation,
	chatPrincipalDeadline,
} from './access';
import type { ConversationOperationContext } from './access';
import type { SkillReference, SkillSelection } from './runtime';
import type { BuildToolsInput } from './tools';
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

export async function skillHistoryAccess(
	input: ConversationOperationContext,
	checkReviews = false,
) {
	const deps = withRequestMemo(input.deps);
	const project = await authorizeConversation({ ...input, deps });
	const auth = authorizationService(deps);
	const resource = { kind: 'project', project } as const;
	const catalog = (await auth.authorize(input.principal, 'integration.read', resource)).allowed;
	const reviews =
		checkReviews &&
		catalog &&
		(await auth.authorize(input.principal, 'integration.manage', resource)).allowed;
	chatPrincipalDeadline(input.principal);
	input.signal?.throwIfAborted();
	return { catalog, reviews };
}

export function withoutSkillReview<T extends Record<string, unknown>>(permission: T) {
	const { skill_review: _review, ...data } = permission;
	return { ...data, action: 'Update project skill' };
}

export function filterSkillHistory(
	message: ConversationMessage,
	access: { catalog: boolean; reviews: boolean },
): ConversationMessage {
	const { created_at, rating, attachments } = message.metadata;
	return {
		...message,
		metadata: access.catalog ? message.metadata : { created_at, rating, attachments },
		parts: access.reviews
			? message.parts
			: message.parts.map((part) => {
					// The tool input preview also contains the proposed reason.
					if (part.type === 'dynamic-tool' && part.toolName === 'propose_skill_update')
						return { ...part, input: undefined };
					if (part.type === 'data-permission' && part.data.skill_review)
						return { ...part, data: withoutSkillReview(part.data) };
					return part;
				}),
	};
}

function chatSkillRef(skill: IntegrationSkill | DeploymentSkill) {
	return 'integration' in skill
		? integrationSkillRef(skill.integration.scope, skill.integration.id, skill.name)
		: `deployment:${skill.name}`;
}

async function chatSkillRevision(skill: IntegrationSkill | DeploymentSkill) {
	return 'integration' in skill ? String(skill.integration.version) : sha256Hex(skill.content);
}

async function authorizedSkills(input: ConversationOperationContext) {
	const { principal } = input;
	let deps = input.deps;
	let project = await authorizeChatCatalog(input);
	const context = await loadChatAgentContext(input);
	if (context) {
		// The original memo may still hold clearance revoked during integration reads.
		deps = withRequestMemo(deps);
		project = await authorizeChatCatalog({ ...input, deps });
	}
	const [manage, admin] = await Promise.all([
		chatIntegrationManagement(deps, principal, project),
		canDeploymentAction(principal, 'admin.access', deps),
	]);
	const access = {
		project: { can_read: true, can_manage: manage.project },
		org: { can_read: manage.project || manage.org, can_manage: manage.org },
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
				chat_writable: manage.project && integration?.allowSkillUpdatesFromChat === true,
			},
		};
	});
}

export async function loadSkillReference(
	input: ConversationOperationContext,
	skill: IntegrationSkill | DeploymentSkill,
	path: unknown,
) {
	if ('integration' in skill && typeof path === 'string' && path.startsWith('references/')) {
		const ref = chatSkillRef(skill);
		const entry = (await authorizedSkills(input)).find((item) => item.ref === ref);
		if (entry?.access.can_read && entry.integration?.version === skill.integration.version) {
			const file = skill.files?.find((item) => item.path === path);
			if (file) return referenceText(file.base64);
		}
	}
	throw new NotFoundError('Skill reference unavailable');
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

export function skillToolCount(
	skills: ReturnType<typeof resolveChatSkills>,
	{ canDraftSkill, skillUpdate }: Pick<BuildToolsInput, 'canDraftSkill' | 'skillUpdate'>,
) {
	// Bundle references use the same loader as SKILL.md.
	return Number(skills.size > 0) + Number(!!canDraftSkill) + Number(skillUpdate !== undefined);
}

export async function runtimeSkillReferences(
	skills: ReturnType<typeof resolveChatSkills>,
	selections: readonly SkillSelection[] = [],
) {
	const pins = new Map<string, ChatSkillPin>();
	const references: SkillReference[] = await Promise.all(
		Array.from(skills.values(), async (skill) => {
			const revision = await chatSkillRevision(skill);
			const ref = chatSkillRef(skill);
			pins.set(skill.name, { name: skill.name, ref, revision });
			const requirements = bundleRequirements('integration' in skill ? skill.files : undefined);
			return {
				name: skill.name,
				description: summaryDescription(skill.description) ?? undefined,
				...(requirements.length > 0 ? { requirements } : {}),
				directory: 'directory' in skill ? skill.directory : undefined,
				revision,
				cacheKey: await sha256Hex(JSON.stringify([ref, revision])),
			};
		}),
	);
	const unavailable: string[] = [];

	for (const { name, ref, revision } of selections) {
		const pin = pins.get(name);
		// Integration versions are local to one source. Deployment revisions hash the body.
		const source = skills.get(name);
		const needsRef = source && 'integration' in source && revision !== undefined;
		if (
			!pin ||
			((needsRef || ref !== undefined) && ref !== pin.ref) ||
			(revision !== undefined && revision !== pin.revision)
		)
			unavailable.push(name);
	}
	return { references, pins, unavailable };
}

async function summarize({
	skill,
	integration,
	scope,
	ref,
	access,
}: Awaited<ReturnType<typeof authorizedSkills>>[number]) {
	const requirements = bundleRequirements('integration' in skill ? skill.files : undefined);
	const warnings = [];
	if (requirements.includes('sandbox_assets')) warnings.push(ASSET_WARNING);
	if (requirements.includes('script_execution')) warnings.push(SCRIPT_WARNING);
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
		...(warnings.length > 0 ? { runtime_warnings: warnings } : {}),
		runtime_requirements: integration ? requirements : ['sandbox_directory' as const],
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
