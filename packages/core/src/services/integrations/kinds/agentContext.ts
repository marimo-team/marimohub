import {
	safeBundleInstructions,
	skillFiles,
	exceedsSupportLimit,
	MAX_SKILLS,
} from '../skillBundle';
import { z } from 'zod';
import { ValidationError } from '../../../errors';
import { isRecord } from '../../../internal/validation';
import { defineIntegration } from '../sdk';
import { boundedText } from '../text';
import { AGENT_SKILL_NAME, MAX_AGENT_SKILL_BYTES, addAgentSkill } from '../agentSkill';
import type { AgentSkill } from '../agentSkill';

export function parseAgentJson(value: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		throw new ValidationError('Agent settings must contain a valid JSON object.');
	}
	if (!isRecord(parsed)) throw new ValidationError('Agent settings must contain a JSON object.');
	return parsed;
}

function jsonSettings(description: string) {
	return boundedText(16 * 1024, description).refine((value) => {
		try {
			parseAgentJson(value);
			return true;
		} catch {
			return false;
		}
	}, 'Must contain a valid JSON object');
}

export const agentContextConfig = z.strictObject({
	instructions: boundedText(32 * 1024, 'Shared Markdown instructions for coding agents').optional(),
	skills: z
		.array(
			z
				.strictObject({
					files: skillFiles.optional(),
					name: z
						.string()
						.regex(AGENT_SKILL_NAME)
						.describe('Unique across active skills. The sandbox reserves marimo-pair.'),
					content: boundedText(
						MAX_AGENT_SKILL_BYTES,
						'Complete SKILL.md. The model receives the optional description from YAML frontmatter',
					),
				})
				.refine(
					(skill) => !skill.files || safeBundleInstructions(skill.content),
					'Remove dynamic commands, hooks and tool grants from bundled skills.',
				),
		)
		.max(MAX_SKILLS)
		.refine(
			(skills) => !exceedsSupportLimit(skills),
			'Supporting files exceed 2 MiB per integration.',
		)
		.optional()
		.describe('Up to 16 skills shared with project chat and sandbox agents.'),
	allow_skill_updates_from_chat: z
		.boolean()
		.optional()
		.describe(
			'Let Chat propose edits to existing project skills. Off by default. Each edit needs one-time approval. Managers can draft new skills with this off.',
		),
	opencode_json: jsonSettings(
		'OpenCode JSON configuration; reference custom environment variables for tokens',
	).optional(),
	claude_settings_json: jsonSettings(
		'Claude Code user settings JSON; do not include secrets',
	).optional(),
});

export type AgentContextConfig = z.infer<typeof agentContextConfig>;

export function addContextSkill<T extends AgentSkill>(skills: Map<string, T>, skill: T) {
	if (skill.name === 'marimo-pair')
		throw new ValidationError(
			'The marimo-pair skill is supplied by the sandbox image and cannot be replaced.',
		);
	addAgentSkill(skills, skill);
}

function validateAgentSkills(config: AgentContextConfig) {
	const skills = new Map<string, AgentSkill>();
	for (const skill of config.skills ?? []) addContextSkill(skills, skill);
}

export const agentContext = defineIntegration({
	kind: 'agent_context',
	title: 'Agent context',
	description: 'Share coding instructions, skills, and agent settings with every sandbox.',
	category: 'other',
	brand: { color: '#7C3AED' },
	schemaVersion: 1,
	configSchema: agentContextConfig,
	uiHints: {
		instructions: { order: 1, widget: 'textarea' },
		skills: { order: 2 },
		'skills.*.content': { widget: 'textarea' },
		allow_skill_updates_from_chat: { order: 3 },
		opencode_json: {
			order: 4,
			widget: 'textarea',
			code_language: 'json',
			code_schema: 'opencode',
			file_accept: ['.json'],
		},
		claude_settings_json: {
			order: 5,
			widget: 'textarea',
			code_language: 'json',
			code_schema: 'claude-settings',
			file_accept: ['.json'],
		},
	},
	validate: validateAgentSkills,
	render({ config }) {
		validateAgentSkills(config);
		const { allow_skill_updates_from_chat: _policy, ...agentContext } = config;
		return { agentContext };
	},
});
