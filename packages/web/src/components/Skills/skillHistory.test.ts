import { describe, it, expect } from 'vitest';
import { skillChanges, restoreSkill } from './skillHistory';

const guide = { name: 'guide', content: 'Text' };
const renamed = { ...guide, name: 'renamed' };
function version(n: number, skills = [guide]) {
	return {
		version: n,
		skill_index: skills.map(({ name, content }) => ({ name, digest: content })),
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

it('restores the selected bundle while preserving unrelated metadata', () => {
	const files = [{ path: 'references/help.md', base64: btoa('first') }];
	const bundled = { ...guide, files };
	const current = { ...guide, tag: 'keep' };
	expect(restoreSkill([current, renamed], bundled)).toEqual([{ ...current, files }, renamed]);
	expect(restoreSkill([bundled], guide)).toEqual([guide]);
});

it('does not treat an unreadable revision as a removal', () => {
	const { changes, incomplete } = skillChanges(
		[version(3), { ...version(2), skill_index: null }, version(1)],
		guide.name,
		false,
	);
	expect(incomplete).toBe(true);
	expect(changes.map((c) => [c.kind, c.newerGap])).toEqual([
		['Snapshot', false],
		['Added', true],
	]);
});
