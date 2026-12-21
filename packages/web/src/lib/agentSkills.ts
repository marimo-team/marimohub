import { isRecord } from '@marimo-hub/core/validation';

export interface Skill {
	name: string;
	content: string;
}

export interface SavedSkills {
	integrationId: string;
	revision: string;
	changed: ReadonlySet<string>;
	baseline?: string;
	unchanged: ReadonlySet<string>;
}

export function compareSkills(previous: readonly Skill[], next: readonly Skill[]) {
	const original = new Map(previous.map(({ name, content }) => [name, content]));
	const unchanged = new Set<string>();
	const changed = new Set<string>();
	for (const { name, content } of next) {
		if (original.get(name) === content) unchanged.add(name);
		else changed.add(name);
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
export const MAX_SKILLS = 16;
export const MAX_SKILL_BYTES = 64 * 1024;

export function skillBytes(content: string) {
	return new TextEncoder().encode(content).length;
}

export function skillErrors(skills: readonly Skill[], taken?: ReadonlyMap<string, string>) {
	const errors: Record<string, string> = {};
	if (skills.length > MAX_SKILLS)
		errors.skills = `Remove skills to stay within the limit of ${MAX_SKILLS}.`;
	skills.forEach(({ name, content }, index) => {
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
