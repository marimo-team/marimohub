import type { SkillBundle as Skill, SkillFile } from '@marimo-hub/core/skill-bundle';
import {
	safeBundleInstructions,
	exceedsSupportLimit,
	MAX_SKILLS,
	MAX_SKILL_BYTES,
} from '@marimo-hub/core/skill-bundle';
import { isRecord } from '@marimo-hub/core/validation';

export type { Skill };
export { MAX_SKILLS, MAX_SKILL_BYTES };

export function fileChanges(before: SkillFile[] = [], after: SkillFile[] = []) {
	const previous = new Map(before.map((file) => [file.path, file.base64]));
	const changes = new Map<string, 'Added' | 'Changed' | 'Removed'>();
	for (const { path, base64 } of after) {
		if (!previous.has(path)) changes.set(path, 'Added');
		else if (previous.get(path) !== base64) changes.set(path, 'Changed');
		previous.delete(path);
	}
	for (const path of previous.keys()) changes.set(path, 'Removed');
	return changes;
}

export function sameSkill(a?: Skill, b?: Skill) {
	return a?.content === b?.content && fileChanges(a?.files, b?.files).size === 0;
}

export function replaceSkill({ files: _files, ...metadata }: Skill, source: Skill) {
	return { ...metadata, ...source };
}

export interface SavedSkills {
	integrationId: string;
	revision: string;
	changed: ReadonlySet<string>;
	baseline?: string;
	unchanged: ReadonlySet<string>;
}

export function compareSkills(previous: readonly Skill[], next: readonly Skill[]) {
	const original = new Map(previous.map((skill) => [skill.name, skill]));
	const unchanged = new Set<string>();
	const changed = new Set<string>();
	for (const skill of next) {
		if (sameSkill(original.get(skill.name), skill)) unchanged.add(skill.name);
		else changed.add(skill.name);
	}
	return { changed, unchanged };
}

export function isSkillList(value: unknown): value is Skill[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item: unknown) =>
				isRecord(item) && typeof item.name === 'string' && typeof item.content === 'string',
		)
	);
}

// Integration names are lowercase, so this owner cannot alias an integration.
export const DEPLOYMENT_SKILL_OWNER = 'Deployment';
const MAX_NAME_LENGTH = 64;

export function skillBytes(content: string) {
	return new TextEncoder().encode(content).length;
}

export function skillErrors(skills: readonly Skill[], taken?: ReadonlyMap<string, string>) {
	const errors: Record<string, string> = {};
	if (exceedsSupportLimit(skills)) errors.skills = 'Supporting files exceed 2 MiB per integration.';
	if (skills.length > MAX_SKILLS)
		errors.skills = `Remove skills to stay within the limit of ${MAX_SKILLS}.`;
	skills.forEach(({ name, content, files }, index) => {
		const path = `skills[${index}]`;
		if (name.length > MAX_NAME_LENGTH || !/^[a-z0-9-]+$/.test(name)) {
			errors[`${path}.name`] = `Use 1–${MAX_NAME_LENGTH} lowercase letters, digits or hyphens.`;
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

export function nextSkillName(
	skills: readonly Skill[],
	source?: string,
	taken?: ReadonlyMap<string, string>,
) {
	const base = source ? `${source.slice(0, MAX_NAME_LENGTH - '-copy'.length)}-copy` : 'new-skill';
	let name = base;
	for (let i = 2; taken?.has(name) || skills.some((skill) => skill.name === name); i++) {
		const suffix = `-${i}`;
		name = base.slice(0, MAX_NAME_LENGTH - suffix.length) + suffix;
	}
	return name;
}

export function newSkill(name: string): Skill {
	return { name, content: `---\nname: ${name}\ndescription: ""\n---\n\n` };
}
