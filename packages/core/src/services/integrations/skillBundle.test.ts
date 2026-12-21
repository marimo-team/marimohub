import { expect, it, vi } from 'vitest';
import { agentContextConfig } from './kinds/agentContext';
import { assertAgentHomePath } from './agentContext';
import { skillFiles, MAX_SUPPORT_FILE_BYTES, MAX_SKILL_FILES } from './skillBundle';

const ref = { path: 'references/examples/a.md', base64: btoa('guide') };

it.each([
	'../a',
	'/assets/a',
	'assets/../a',
	'assets/foo/./a',
	'references//x',
	'assets/a\\b',
	'scripts/.env',
	'assets/config.json/',
	'references/CLAUDE.md',
	'assets/sub/SKILL.md',
	'assets/foo\0bar',
	'assets/CON.txt',
	'assets/a/b/c/d/e/f/g',
	`references/${'a'.repeat(65)}`,
	`assets/${'foo/'.repeat(2)}${'a.'.repeat(25)}.`,
])('rejects unsafe entries at both boundaries: %s', (path) => {
	expect(skillFiles.safeParse([{ ...ref, path }]).success).toBe(false);
	expect(() => assertAgentHomePath(`.claude/skills/test/${path}`)).toThrow();
});

it('rejects symlink metadata, binary references, malformed base64 and ambiguous trees', () => {
	for (const files of [
		[{ ...ref, symlink: '../../private' }],
		[{ ...ref, base64: '/w==' }],
		[{ ...ref, base64: 'not base64' }],
		[ref, ref],
		[ref, { ...ref, path: 'references/Examples/A.md' }],
		[ref, { ...ref, path: 'references/examples' }],
	])
		expect(skillFiles.safeParse(files).success).toBe(false);
});

it('bounds file count, decoded bytes per file, bundle and integration', () => {
	const files = Array.from({ length: MAX_SKILL_FILES }, (_, i) => ({
		...ref,
		path: `assets/${i}`,
	}));
	expect(skillFiles.safeParse(files).success).toBe(true);
	expect(skillFiles.safeParse([...files, ref]).success).toBe(false);
	const full = 'a'.repeat(MAX_SUPPORT_FILE_BYTES);
	const pair = files.slice(0, 2).map((file) => ({ ...file, base64: btoa(full) }));
	expect(skillFiles.safeParse([{ ...pair[0], base64: btoa(`${full}a`) }]).success).toBe(false);
	expect(skillFiles.safeParse([{ ...ref, base64: btoa(full) }]).success).toBe(false);
	expect(skillFiles.safeParse([...pair, ref]).success).toBe(false);
	const skills = Array.from({ length: 4 }, (_, i) => ({ name: `s${i}`, content: '', files: pair }));
	expect(agentContextConfig.safeParse({ skills }).success).toBe(true);
	expect(
		agentContextConfig.safeParse({
			skills: [...skills, { name: 'extra', content: '', files: [ref] }],
		}).success,
	).toBe(false);
});

it.each(['!`run`', '---\nhooks: {}\n---\nbody', '---\nallowed-tools: Bash\n---\nbody'])(
	'rejects active instructions in bundles: %s',
	(content) => {
		expect(
			agentContextConfig.safeParse({ skills: [{ name: 'safe', content, files: [ref] }] }).success,
		).toBe(false);
	},
);

it.each(['\uFEFF', '  ', '\n'])('checks prefixed frontmatter for active fields (%j)', (prefix) => {
	const content = `${prefix}---\r\nhooks: {}\r\n---\r\nbody`;
	expect(
		agentContextConfig.safeParse({ skills: [{ name: 'demo', content, files: [ref] }] }).success,
	).toBe(false);
});

it('stops before building prefixes or decoding data for an excessively deep path', () => {
	const path = `assets/${'x/'.repeat(1024)}file`;
	const decode = vi.spyOn(globalThis, 'atob');
	try {
		const result = skillFiles.safeParse([{ path, base64: ref.base64 }]);
		expect(result.success).toBe(false);
		expect(decode).not.toHaveBeenCalled();
	} finally {
		decode.mockRestore();
	}
});
