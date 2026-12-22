import { expect, it, vi } from 'vitest';

vi.mock('yaml', () => {
	throw new Error('Shared skill helpers must load without the editor’s YAML parser');
});

it('checks skill lists and compares bundle changes without loading YAML', async () => {
	const { compareSkills, isSkillList } = await import('./agentSkills');
	const skill = { name: 'report', content: 'Weekly summary' };
	const file = { path: 'references/data.md', base64: 'YQ==' };
	expect(isSkillList([skill])).toBe(true);
	expect(isSkillList([skill, null])).toBe(false);
	expect(compareSkills([skill], [{ ...skill, files: [file] }]).changed).toEqual(
		new Set(['report']),
	);
});
