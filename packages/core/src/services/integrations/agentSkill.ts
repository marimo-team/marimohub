import { parse } from 'yaml';
import { ValidationError } from '../../errors';
import { isRecord } from '../../internal/validation';

export const AGENT_SKILL_NAME = /^[a-z0-9-]{1,64}$/;
export const MAX_AGENT_SKILL_BYTES = 64 * 1024;

export interface AgentSkill {
	name: string;
	content: string;
	description?: string;
}

export interface DeploymentSkill extends AgentSkill {
	directory: string;
}

export function addAgentSkill<T extends AgentSkill>(
	skills: Map<string, T>,
	skill: T,
	ErrorType: new (message: string) => Error = ValidationError,
): void {
	if (skills.has(skill.name)) throw new ErrorType(`Duplicate agent skill "${skill.name}".`);
	skills.set(skill.name, skill);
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
