import { describe, it, expect } from 'vitest';
import { skillChanges, restoreSkill } from './skillHistory';

const guide = { name: 'guide', content: 'Text' };
const renamed = { ...guide, name: 'renamed' };
function version(n: number, skills = [guide]) {
	return {
		version: n,
		skills,
		created_by: 'user',
		created_at: '2026-10-01T00:00:00Z',
		kind_schema_version: 1,
	};
}

describe('skill history', () => {
	it('does not infer changes or attribution across gaps and page boundaries', () => {
		expect(skillChanges([version(5), version(4)], 'guide', true)).toEqual({
			changes: [],
			incomplete: false,
		});
		const { changes, incomplete } = skillChanges(
			[version(5), version(4), version(2), version(1)],
			'guide',
			false,
		);
		expect(incomplete).toBe(true);
		expect(changes.map((c) => [c.record.version, c.kind])).toEqual([
			[4, 'Snapshot'],
			[1, 'Added'],
		]);
	});
	it('treats renames as removal and addition, marking previous uses of a name', () => {
		const records = [version(3), version(2, [renamed]), version(1)];
		const { changes } = skillChanges(records, 'guide', false);
		expect(changes.map((c) => [c.kind, c.nameReused])).toEqual([
			['Added', false],
			['Removed', false],
			['Added', true],
		]);
		expect(restoreSkill([renamed], guide)).toEqual([renamed, guide]);
	});
});
