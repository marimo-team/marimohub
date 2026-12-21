import { safeSupportPath } from './skillBundle';
import { agentSkillDescription } from './agentSkill';
import type { IntegrationSkill } from './agentSkill';
import { ValidationError } from '../../errors';
import { isRecord } from '../../internal/validation';
import type { IntegrationVersionPin, SessionRender } from '../../ports/integrations';
import type { RenderedIntegration } from './bundle';
import { addContextSkill, agentContextConfig, parseAgentJson } from './kinds/agentContext';

export const AGENT_CONTEXT_DIR = '/tmp/marimohub-integrations/agent-context';
export const AGENT_HOME_FILES_MANIFEST = `${AGENT_CONTEXT_DIR}/home-files.json`;
export { AGENT_CONTEXT_DIR_ENV } from '../runtime/sandboxEnvironment';

export function assertAgentHomePath(path: string): void {
	if (path === '.claude/CLAUDE.md' || path === '.claude/settings.json') return;
	const match = /^\.(?:agents|claude)\/skills\/([a-z0-9-]{1,64})\/(.+)$/.exec(path);
	if (
		match &&
		match[1] !== 'marimo-pair' &&
		(match[2] === 'SKILL.md' || (safeSupportPath(match[2]) && !match[2].startsWith('scripts/')))
	)
		return;
	throw new ValidationError('Agent context file is outside the allowed home paths.');
}

/** Higher-priority MCP servers are atomic: lower tiers cannot add commands or headers to them. */
export function mergeAgentSettings(
	lower: Record<string, unknown>,
	higher: Record<string, unknown>,
): Record<string, unknown> {
	return Object.fromEntries(
		[...new Set([...Object.keys(lower), ...Object.keys(higher)])].map((key) => {
			if (!Object.hasOwn(higher, key)) return [key, lower[key]];
			const low = lower[key];
			const high = higher[key];
			if (isRecord(low) && isRecord(high)) {
				return [key, key === 'mcp' ? { ...low, ...high } : mergeAgentSettings(low, high)];
			}
			return [key, high];
		}),
	);
}

export interface AgentContextSource extends IntegrationVersionPin {
	scope: 'org' | 'project';
	config: unknown;
}

export function resolveAgentContext(sources: readonly AgentContextSource[]) {
	const instructions = { org: [] as string[], project: [] as string[] };
	const skills = new Map<string, IntegrationSkill>();
	let opencode: Record<string, unknown> = {};
	let claude: Record<string, unknown> | undefined;
	// Project settings enter first; org settings have final precedence regardless of instance name.
	for (const item of [...sources].sort(
		(a, b) => Number(a.scope === 'org') - Number(b.scope === 'org') || a.name.localeCompare(b.name),
	)) {
		if (item.kind !== 'agent_context')
			throw new ValidationError('Only agent_context can render agent context.');
		const config = agentContextConfig.parse(item.config);
		const { id, version, name, scope } = item;
		const integration = {
			id,
			version,
			name,
			scope,
			allowSkillUpdatesFromChat:
				scope === 'project' && config.allow_skill_updates_from_chat === true,
		};
		for (const skill of config.skills ?? []) {
			addContextSkill(skills, {
				...skill,
				integration,
				description: agentSkillDescription(skill.content),
			});
		}
		if (config.instructions) instructions[scope].push(config.instructions);
		if (config.opencode_json)
			opencode = mergeAgentSettings(opencode, parseAgentJson(config.opencode_json));
		if (config.claude_settings_json)
			claude = mergeAgentSettings(claude ?? {}, parseAgentJson(config.claude_settings_json));
	}
	const org = instructions.org.join('\n\n');
	const project = instructions.project.join('\n\n');
	const content = org && project ? `${org}\n\n## Project\n\n${project}` : org || project;
	return {
		instructions: content,
		skills: [...skills.values()],
		opencode,
		claude,
	};
}

export function composeAgentContext(rendered: RenderedIntegration[]): SessionRender['files'] {
	const sources = rendered
		.filter((item) => item.output.agentContext !== undefined)
		.map(({ output, scope = 'project', ...pin }) => ({
			...pin,
			scope,
			config: output.agentContext,
		}));
	if (sources.length === 0) return [];
	const { instructions: content, skills, opencode, claude } = resolveAgentContext(sources);
	const files: SessionRender['files'] = [];
	for (const skill of skills) {
		for (const dir of ['.agents', '.claude']) {
			files.push({
				path: `${dir}/skills/${skill.name}/SKILL.md`,
				content: skill.content,
				relativeTo: 'home',
			});
			for (const file of skill.files ?? []) {
				if (file.path.startsWith('scripts/')) continue;
				files.push({
					path: `${dir}/skills/${skill.name}/${file.path}`,
					content: file.base64,
					relativeTo: 'home',
				});
			}
		}
	}
	if (content) files.push({ path: '.claude/CLAUDE.md', content, relativeTo: 'home' });
	if (claude)
		files.push({
			path: '.claude/settings.json',
			content: JSON.stringify(claude, null, 2),
			relativeTo: 'home',
		});
	for (const file of files) assertAgentHomePath(file.path);
	files.push({ path: `${AGENT_CONTEXT_DIR}/AGENTS.md`, content });
	files.push({
		path: `${AGENT_CONTEXT_DIR}/opencode.json`,
		content: JSON.stringify(opencode, null, 2),
	});
	return files;
}
