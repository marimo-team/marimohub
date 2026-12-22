import { describe, expect, it } from 'vitest';
import { inspectSkill, renameSkill } from './frontmatter';
import { nextSkillName } from '@/lib/agentSkills';
import { skillErrors } from './skillValidation';

describe('skill validation', () => {
	it('checks reserved, invalid and duplicate names even when the list is filtered', () => {
		const skills = ['marimo-pair', 'old', 'old', '', 'A!', 'a'.repeat(65), 'a'.repeat(64)].map(
			(name) => ({ name, content: '# Guide' }),
		);
		expect(Object.keys(skillErrors(skills))).toEqual(
			skills.slice(0, 6).map((_, i) => `skills[${i}].name`),
		);
	});

	it('counts UTF-8 bytes and entries inclusively', () => {
		const skills = Array.from({ length: 16 }, (_, i) => ({ name: String(i), content: '' }));
		skills[0].content = 'é'.repeat(32768);
		expect(skillErrors(skills)).toEqual({});
		skills[0].content += 'a';
		skills.push({ name: 'extra', content: '' });
		expect(skillErrors(skills)).toMatchObject({
			skills: expect.stringContaining('16'),
			'skills[0].content': expect.stringContaining('64 KiB'),
		});
	});

	it.each([
		'name: [',
		'hooks: {}',
		'allowed-tools: Read',
		'name: &name report\ndescription: *name',
	])('rejects unsafe bundle frontmatter while preserving manual skills: %s', (yaml) => {
		const skill = { name: 'report', content: `---\n${yaml}\n---\n# Report` };
		const files = [{ path: 'references/data.md', base64: 'YQ==' }];
		expect(skillErrors([skill])).toEqual({});
		expect(skillErrors([{ ...skill, files }])).toEqual({
			'skills[0].content': expect.stringContaining('YAML'),
		});
	});

	it('finds a unique duplicate name within the length limit', () => {
		const name = 'a'.repeat(64);
		const copy = nextSkillName([], name);
		const next = nextSkillName([{ name: copy, content: '' }], name);
		expect(next).not.toBe(copy);
		expect(next).toHaveLength(64);
	});
});

describe('SKILL.md frontmatter', () => {
	it('reads folded descriptions and changes only the matching name token', () => {
		const content =
			'---\r\nname: report # note\r\ndescription: >-\r\n  Weekly\r\n  report\r\n---\r\n# Body';
		const skill = { name: 'report', content };
		expect(inspectSkill(skill)).toMatchObject({ description: 'Weekly report', body: '# Body' });
		expect(renameSkill(skill, 'new').content).toBe(content.replace('report #', '"new" #'));
	});

	it.each([
		'plain Markdown',
		'---\nname: sample',
		'---\nname: [\n---\n',
		'---\nname: other\n---\n',
	])('diagnoses without rewriting %s', (content) => {
		const skill = { name: 'report', content };
		expect(inspectSkill(skill).warning).toBeTruthy();
		expect(renameSkill(skill, 'new').content).toBe(content);
		expect(skillErrors([skill])).toEqual({});
	});
});

it('keeps stricter import rules out of manual editing', () => {
	const name = 'bad--name';
	const skill = {
		name,
		content: `---\nname: ${name}\ndescription: ${'x'.repeat(1025)}\nallowed-tools: Read\n---\n# Example`,
	};
	expect(inspectSkill(skill).warning).toBeUndefined();
	expect(skillErrors([skill])).toEqual({});
	expect(renameSkill(skill, 'manual-').name).toBe('manual-');
});
