// API hooks load this module at startup. Keep YAML validation in the lazy editor.
import type { SkillBundle as Skill, SkillFile } from '@marimo-hub/core/skill-bundle';
import { isRecord } from '@marimo-hub/core/validation';

export type { Skill };
export { MAX_SKILLS, MAX_SKILL_BYTES } from '@marimo-hub/core/constants';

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
export const MAX_SKILL_NAME_LENGTH = 64;

export function skillBytes(content: string) {
	return new TextEncoder().encode(content).length;
}

export function nextSkillName(
	skills: readonly Skill[],
	source?: string,
	taken?: ReadonlyMap<string, string>,
) {
	const base = source
		? `${source.slice(0, MAX_SKILL_NAME_LENGTH - '-copy'.length)}-copy`
		: 'new-skill';
	let name = base;
	for (let i = 2; taken?.has(name) || skills.some((skill) => skill.name === name); i++) {
		const suffix = `-${i}`;
		name = base.slice(0, MAX_SKILL_NAME_LENGTH - suffix.length) + suffix;
	}
	return name;
}

export function newSkill(name: string): Skill {
	return { name, content: `---\nname: ${name}\ndescription: ""\n---\n\n` };
}
