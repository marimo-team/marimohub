import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import {
	AGENT_SKILL_NAME,
	MAX_AGENT_SKILL_BYTES,
	addAgentSkill,
	agentSkillDescription,
} from '@marimo-hub/core';
import type { DeploymentSkill } from '@marimo-hub/core';
import { ConfigError } from '@marimo-hub/config';

export async function readDeploymentSkills(root: string) {
	if (!isAbsolute(root)) throw new ConfigError('MARIMOHUB_SKILLS_DIR requires an absolute path.');
	const skills = new Map<string, DeploymentSkill>();
	async function discover(directory: string) {
		const entries = await readdir(directory, { withFileTypes: true });
		const manifest = entries.find((entry) => entry.name === 'SKILL.md');
		if (manifest) {
			const name = basename(directory);
			if (!manifest.isFile() || !AGENT_SKILL_NAME.test(name))
				throw new ConfigError(`Invalid deployment skill at ${directory}.`);
			const path = join(directory, manifest.name);
			if ((await stat(path)).size > MAX_AGENT_SKILL_BYTES)
				throw new ConfigError(`Deployment skill exceeds ${MAX_AGENT_SKILL_BYTES} bytes: ${path}`);
			const content = await readFile(path, 'utf8');
			addAgentSkill(
				skills,
				{ name, directory, content, description: agentSkillDescription(content) },
				ConfigError,
			);
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)))
			if (entry.isDirectory() && !entry.name.startsWith('.'))
				await discover(join(directory, entry.name));
	}
	await discover(resolve(root));
	return [...skills.values()];
}
