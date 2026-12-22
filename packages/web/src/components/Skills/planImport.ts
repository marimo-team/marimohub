import { exceedsSupportLimit } from '@marimo-hub/core/skill-bundle';
import { MAX_SKILLS, sameSkill, replaceSkill } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';
import { skillErrors } from './skillValidation';
import type { SkillSource } from './discoverSkills';
import { renameSkill } from './frontmatter';

export interface ImportChoice {
	selected?: boolean;
	selectedBeforeRename?: boolean;
	rename?: string;
	replace?: boolean;
}

export function planImport(
	sources: readonly SkillSource[],
	choices: Record<string, ImportChoice>,
	skills: readonly Skill[],
	taken?: ReadonlyMap<string, string>,
) {
	const candidates = sources.map((source) => {
		const choice = choices[source.path] ?? {};
		const name = choice.rename ?? source.name;
		const original = {
			name: source.name,
			content: source.content,
			...(source.files && { files: source.files }),
		};
		const skill = name === source.name ? original : renameSkill(original, name);
		const errors = skillErrors([skill], taken);
		let error = source.error ?? errors['skills[0].content'] ?? errors['skills[0].name'];
		if (/^-|--|-$/.test(name)) error ??= 'Use single hyphens only between letters or digits.';
		if (name !== source.name && skill.content === source.content)
			error ??= 'Cannot safely rename this YAML name.';
		const index = skills.findIndex((item) => item.name === name);
		const unchanged = sameSkill(skills[index], skill);
		const canReplace =
			!error && index !== -1 && !unchanged && skills.filter((s) => s.name === name).length === 1;
		// Renaming another row must not change this row's default selection.
		const unique = !sources.some(
			(other) => other !== source && !other.error && other.name === source.name,
		);
		const selected = !unchanged && (choice.selected ?? (!error && index === -1 && unique));
		return { source, choice, skill, index, unchanged, error, canReplace, selected };
	});
	const next = [...skills];
	let count = 0;
	let blocked = false;
	const rows = candidates.map((candidate) => {
		const { skill, choice, error, index, unchanged, canReplace, selected } = candidate;
		const duplicate = candidates.some(
			(other) =>
				other !== candidate &&
				!other.error &&
				other.skill.name === skill.name &&
				(!selected || other.selected),
		);
		let status: 'New' | 'Unchanged' | 'Conflict' | 'Invalid' = 'New';
		if (error) status = taken?.has(skill.name) && !candidate.source.error ? 'Conflict' : 'Invalid';
		else if (unchanged) status = 'Unchanged';
		else if (index !== -1 || duplicate) status = 'Conflict';
		const selectable = !error && !unchanged && (index < 0 || canReplace);
		let message = error;
		if (!message && !unchanged) {
			if (duplicate) message = 'Multiple sources use this name. Select one or rename.';
			else if (index >= 0 && !canReplace) message = 'Resolve duplicate names in the draft first.';
			else if (canReplace && !choice.replace)
				message = 'Rename this skill or replace the draft and all its files.';
		}
		if (selected) {
			count++;
			if (message || !selectable) blocked = true;
			else if (index < 0) next.push(skill);
			else next[index] = replaceSkill(next[index], skill);
		}
		return {
			source: candidate.source,
			previous: skills[index],
			choice,
			skill,
			status,
			message,
			selectable,
			selected,
			canReplace,
		};
	});
	const overflow = Math.max(0, next.length - MAX_SKILLS);
	const oversized = exceedsSupportLimit(next);
	return {
		rows,
		count,
		overflow,
		oversized,
		next: count && !blocked && !overflow && !oversized ? next : undefined,
	};
}
