import { z } from 'zod';
import {
	ForbiddenError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '../../errors';
import { IntegrationId } from '../../ids';
import { isRecord } from '../../internal/validation';
import type { IntegrationDetail } from '../../ports/integrations';
import { AGENT_SKILL_NAME, MAX_AGENT_SKILL_BYTES } from './agentSkill';
import type { AgentSkill } from './agentSkill';
import { boundedText } from './text';

function nonBlankText(bytes: number, description: string) {
	return boundedText(bytes, description).refine(
		(value) => value.trim().length > 0 && !value.includes('\0') && value.isWellFormed(),
	);
}

export const skillUpdateInput = z.strictObject({
	integration_id: z.string().regex(IntegrationId.regex),
	skill_name: z.string().regex(AGENT_SKILL_NAME),
	expected_revision: z.string().regex(/^[1-9][0-9]{0,15}$/),
	content: nonBlankText(MAX_AGENT_SKILL_BYTES, 'Complete proposed SKILL.md'),
	reason: nonBlankText(2000, 'Reason for the proposed change'),
});

export type SkillUpdateInput = z.infer<typeof skillUpdateInput>;

function isStoredSkill(value: unknown): value is Pick<AgentSkill, 'name' | 'content'> {
	return isRecord(value) && typeof value.name === 'string' && typeof value.content === 'string';
}

export function prepareSkillUpdate(detail: IntegrationDetail, input: SkillUpdateInput) {
	if (
		detail.id !== input.integration_id ||
		detail.scope !== 'project' ||
		detail.kind !== 'agent_context' ||
		!detail.enabled ||
		detail.shadowed
	)
		throw new NotFoundError('Chat skill not found');
	if (detail.config.allow_skill_updates_from_chat !== true)
		throw new ForbiddenError('Chat skill updates are disabled');
	if (String(detail.current_version) !== input.expected_revision)
		throw new PreconditionFailedError('Chat skill revision changed');

	const skills = detail.config.skills;
	if (!Array.isArray(skills) || !skills.every(isStoredSkill))
		throw new ValidationError('Invalid project skills');
	const matches = skills.filter((skill) => skill.name === input.skill_name);
	if (matches.length !== 1) throw new NotFoundError('Chat skill not found');
	const target = matches[0];
	if (target.content === input.content) throw new ValidationError('Skill content is unchanged');
	return {
		previousContent: target.content,
		config: {
			...detail.config,
			skills: skills.map((skill) =>
				skill === target ? { ...skill, content: input.content } : skill,
			),
		},
	};
}
