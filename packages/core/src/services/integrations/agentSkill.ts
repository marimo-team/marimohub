export { MAX_SKILL_BYTES as MAX_AGENT_SKILL_BYTES } from './skillBundle';
import type { SkillBundle } from './skillBundle';
import { parse } from 'yaml';
import type { IntegrationId } from '../../ids';
import { ValidationError } from '../../errors';
import { isRecord } from '../../internal/validation';

export const AGENT_SKILL_NAME = /^[a-z0-9-]{1,64}$/;

export interface AgentSkill {
	name: string;
	content: string;
	description?: string;
}

export interface IntegrationSkill extends AgentSkill, SkillBundle {
	integration: {
		id: IntegrationId;
		name: string;
		scope: 'project' | 'org';
		version: number;
		allowSkillUpdatesFromChat: boolean;
	};
}

export interface DeploymentSkill extends AgentSkill {
	directory: string;
}

export class DuplicateAgentSkillError extends ValidationError {
	override name = 'DuplicateAgentSkillError';
}

export function addAgentSkill<T extends AgentSkill>(
	skills: Map<string, T>,
	skill: T,
	ErrorType: new (message: string) => Error = DuplicateAgentSkillError,
): void {
	if (skills.has(skill.name)) throw new ErrorType(`Duplicate agent skill "${skill.name}".`);
	skills.set(skill.name, skill);
}

export function resolveChatSkills(
	inherited: readonly IntegrationSkill[] = [],
	deployment: readonly DeploymentSkill[] = [],
) {
	const byName = new Map<string, IntegrationSkill | DeploymentSkill>();
	for (const skill of inherited) addAgentSkill(byName, skill);
	for (const skill of deployment) addAgentSkill(byName, skill);
	return byName;
}

export function agentSkillDescription(content: string): string | undefined {
	const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	if (!frontmatter) return undefined;
	try {
		const metadata: unknown = parse(frontmatter[1], { maxAliasCount: 0 });
		return isRecord(metadata) && typeof metadata.description === 'string'
			? metadata.description.slice(0, 2000)
			: undefined;
	} catch {
		return undefined;
	}
}
