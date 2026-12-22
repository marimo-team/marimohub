import { exceedsSupportLimit, safeBundleInstructions } from '@marimo-hub/core/skill-bundle';
import {
	DEPLOYMENT_SKILL_OWNER,
	MAX_SKILL_NAME_LENGTH,
	MAX_SKILLS,
	MAX_SKILL_BYTES,
	skillBytes,
} from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';

export function skillErrors(skills: readonly Skill[], taken?: ReadonlyMap<string, string>) {
	const errors: Record<string, string> = {};
	if (exceedsSupportLimit(skills)) errors.skills = 'Supporting files exceed 2 MiB per integration.';
	if (skills.length > MAX_SKILLS)
		errors.skills = `Remove skills to stay within the limit of ${MAX_SKILLS}.`;
	skills.forEach(({ name, content, files }, index) => {
		const path = `skills[${index}]`;
		if (name.length > MAX_SKILL_NAME_LENGTH || !/^[a-z0-9-]+$/.test(name)) {
			errors[`${path}.name`] =
				`Use 1–${MAX_SKILL_NAME_LENGTH} lowercase letters, digits or hyphens.`;
		} else if (name === 'marimo-pair') {
			errors[`${path}.name`] = 'marimo-pair is reserved by the sandbox.';
		} else if (taken?.get(name) === DEPLOYMENT_SKILL_OWNER) {
			errors[`${path}.name`] = 'The deployment already provides this skill. Choose another name.';
		} else if (taken?.has(name)) {
			errors[`${path}.name`] = `The “${taken.get(name)}” integration already uses this skill name.`;
		} else if (skills.some((other, i) => i !== index && other.name === name)) {
			errors[`${path}.name`] = 'Another skill already uses this name.';
		}
		if (files && !safeBundleInstructions(content))
			errors[`${path}.content`] =
				'Check the YAML and remove dynamic commands, hooks and tool grants from bundled skills.';
		if (skillBytes(content) > MAX_SKILL_BYTES) {
			errors[`${path}.content`] =
				`SKILL.md exceeds ${MAX_SKILL_BYTES / 1024} KiB (${MAX_SKILL_BYTES.toLocaleString()} UTF-8 bytes).`;
		}
	});
	return errors;
}
