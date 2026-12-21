import type { IntegrationVersion } from '@marimo-hub/client';
import { sameSkill, replaceSkill } from '@/lib/agentSkills';
import type { Skill } from '@/lib/agentSkills';

export interface SkillChange {
	record: IntegrationVersion;
	kind: 'Added' | 'Edited' | 'Removed' | 'Snapshot';
	before?: Skill;
	after?: Skill;
	nameReused: boolean;
	newerGap: boolean;
}

export function skillChanges(records: IntegrationVersion[], name: string, hasMore: boolean) {
	const changes: SkillChange[] = [];
	let incomplete = false;
	let nameReused = false;
	for (const [index, record] of records.entries()) {
		const previous = records[index + 1];
		if (!record.skills) {
			incomplete = true;
			continue;
		}
		const after = record.skills.find((s) => s.name === name);
		if (record.version > 1 && (!previous?.skills || previous.version !== record.version - 1)) {
			// Wait for the next page before attributing a change to its boundary version.
			if (!previous && hasMore) continue;
			if (after)
				changes.push({ record, kind: 'Snapshot', after, nameReused, newerGap: incomplete });
			incomplete = true;
			continue;
		}
		const before = previous?.skills?.find((s) => s.name === name);
		if (sameSkill(before, after)) continue;
		changes.push({
			record,
			before,
			after,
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
