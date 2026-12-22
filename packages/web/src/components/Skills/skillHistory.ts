import type { IntegrationVersion } from '@marimo-hub/client';
import { replaceSkill } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';

export interface SkillChange {
	record: IntegrationVersion;
	kind: 'Added' | 'Edited' | 'Removed' | 'Snapshot';
	nameReused: boolean;
	newerGap: boolean;
}

export function skillChanges(records: IntegrationVersion[], name: string, hasMore: boolean) {
	const changes: SkillChange[] = [];
	let incomplete = false;
	let nameReused = false;
	for (const [index, record] of records.entries()) {
		const previous = records[index + 1];
		if (!record.skill_index) {
			incomplete = true;
			continue;
		}
		const after = record.skill_index.find((s) => s.name === name);
		if (record.version > 1 && (!previous?.skill_index || previous.version !== record.version - 1)) {
			// Wait for the next page before attributing a change to its boundary version.
			if (!previous && hasMore) continue;
			if (after) changes.push({ record, kind: 'Snapshot', nameReused, newerGap: incomplete });
			incomplete = true;
			continue;
		}
		const before = previous?.skill_index?.find((s) => s.name === name);
		if (before?.digest === after?.digest) continue;
		changes.push({
			record,
			nameReused,
			newerGap: incomplete,
			kind: !after ? 'Removed' : before ? 'Edited' : 'Added',
		});
		if (!after) nameReused = true;
	}
	return { changes, incomplete };
}

export function restoreSkill(skills: readonly Skill[], source: Skill) {
	if (!skills.some((s) => s.name === source.name)) return [...skills, source];
	return skills.map((skill) => (skill.name === source.name ? replaceSkill(skill, source) : skill));
}
