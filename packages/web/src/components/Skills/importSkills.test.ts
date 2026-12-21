import { describe, expect, it, vi } from 'vitest';
import { MAX_SKILL_BYTES, MAX_SKILLS } from '@/lib/agentSkills';
import { discoverSkills } from './discoverSkills';
import { planImport } from './planImport';

function markdown(name = 'report') {
	return `---\nname: ${name} # keep\ndescription: Weekly summary\n---\n# Overview`;
}

function file(path: string, text = markdown()) {
	return Object.defineProperties(new File([text], path.split('/').at(-1)!), {
		webkitRelativePath: { value: path.includes('/') ? path : '' },
		arrayBuffer: { value: vi.fn(async () => new TextEncoder().encode(text).buffer) },
	});
}

describe('skill discovery', () => {
	it.each([
		'SKILL.md',
		'report/SKILL.md',
		'skills/report/SKILL.md',
		'repo/.agents/skills/report/SKILL.md',
		'repo/.claude/skills/report/SKILL.md',
		'plugins/team/analytics/skills/report/SKILL.md',
	])('discovers %s without a manifest', async (path) => {
		expect(await discoverSkills([file(path)])).toEqual({
			sources: [{ path, name: 'report', description: 'Weekly summary', content: markdown() }],
			warnings: [],
		});
	});

	it('scopes custom directories to each plugin and keeps default skills', async () => {
		const paths = [
			'plugins/a/extra/report/SKILL.md',
			'plugins/a/skills/other/SKILL.md',
			'plugins/b/custom/SKILL.md',
			'plugins/c/SKILL.md',
		];
		const unrelated = [
			'plugins/b/extra/report/SKILL.md',
			'plugins/a/hooks/settings.json',
			'plugins/a/.mcp.json',
			'plugins/a/skills/other/reference.md',
			'plugins/a/.env',
		].map((p) => file(p));
		const result = await discoverSkills([
			file(
				'plugins/a/.claude-plugin/plugin.json',
				JSON.stringify({ skills: ['./extra/', './skills'], hooks: './hooks/settings.json' }),
			),
			file('plugins/b/.claude-plugin/plugin.json', JSON.stringify({ skills: './custom' })),
			file('plugins/c/.claude-plugin/plugin.json', JSON.stringify({ skills: '.' })),
			...paths.map((p) => file(p)),
			file('plugins/a/skills/other/scripts/run.py', 'print(1)'),
			...unrelated,
		]);
		expect(result.sources.map((s) => s.path)).toEqual(paths);
		expect(result.sources[1].files).toEqual([{ path: 'scripts/run.py', base64: btoa('print(1)') }]);
		expect(result.warnings).toEqual([]);
		for (const other of unrelated) expect(other.arrayBuffer).not.toHaveBeenCalled();
	});

	it('rejects escaping paths and reports malformed manifests without losing standard skills', async () => {
		const outside = file('plugins/b/private/SKILL.md');
		const result = await discoverSkills([
			file(
				'plugins/a/.claude-plugin/plugin.json',
				JSON.stringify({
					skills: ['./../b/private', '/private', 'https://example.com', './a\\b', 42],
				}),
			),
			file('plugins/b/.claude-plugin/plugin.json', '{'),
			outside,
			file('plugins/b/skills/report/SKILL.md'),
		]);
		expect(outside.arrayBuffer).not.toHaveBeenCalled();
		expect(result.warnings).toHaveLength(2);
		expect(result.sources).toHaveLength(1);
		await expect(discoverSkills([file('a/../SKILL.md')])).rejects.toThrow(/Unsafe/);
	});

	it.each(['no metadata', '---\nname: [\n---\n', '---\nname: report\ndescription: []\n---\n'])(
		'marks malformed metadata invalid (%s)',
		async (content) => {
			const { sources } = await discoverSkills([file('SKILL.md', content)]);
			expect(planImport(sources, {}, []).rows[0]).toMatchObject({
				status: 'Invalid',
				selectable: false,
			});
		},
	);

	it('rejects excessive traversal, aggregate bytes and oversized files without truncation', async () => {
		await expect(discoverSkills(Array<File>(10001))).rejects.toThrow(/10,000/);
		await expect(discoverSkills([file(`${'dir/'.repeat(33)}SKILL.md`)])).rejects.toThrow(/deeply/);
		const large = file('SKILL.md', 'é'.repeat(MAX_SKILL_BYTES / 2 + 1));
		expect((await discoverSkills([large])).sources[0].error).toMatch(/64 KiB/);
		expect(large.arrayBuffer).not.toHaveBeenCalled();
		const batch = Array.from({ length: 65 }, (_, i) =>
			file(`skills/s${String(i).padStart(2, '0')}/SKILL.md`, markdown().padEnd(MAX_SKILL_BYTES)),
		);
		await expect(discoverSkills(batch)).rejects.toThrow(/4 MiB/);
		expect(batch.at(-1)?.arrayBuffer).not.toHaveBeenCalled();
	});
});

describe('skill import plan', () => {
	const source = { path: 'SKILL.md', name: 'report', content: markdown() };
	const existing = { name: 'report', content: 'old' };
	it('requires explicit replacement and skips identical reimports', () => {
		const draft = [existing];
		expect(planImport([source], { 'SKILL.md': { selected: true } }, draft).next).toBeUndefined();
		const result = planImport([source], { 'SKILL.md': { selected: true, replace: true } }, draft);
		expect(result.next).toEqual([{ name: 'report', content: markdown() }]);
		expect(draft[0].content).toBe('old');
		expect(planImport([source], {}, result.next!).rows[0]).toMatchObject({
			status: 'Unchanged',
			selected: false,
		});
	});

	it('never replaces another integration and rewrites only the name on rename', () => {
		const taken = new Map([['report', 'team']]);
		const conflict = planImport(
			[source],
			{ 'SKILL.md': { selected: true, replace: true } },
			[],
			taken,
		);
		expect(conflict.next).toBeUndefined();
		expect(conflict.rows[0]).toMatchObject({ status: 'Conflict', canReplace: false });
		expect(
			planImport([source], { 'SKILL.md': { rename: 'local', selected: true } }, [], taken).next,
		).toEqual([{ name: 'local', content: markdown('"local"') }]);
	});

	it('keeps duplicate sources separate until one is chosen or renamed', () => {
		const pair = [source, { ...source, path: 'second', content: `${markdown()}\nMore` }];
		expect(planImport(pair, {}, []).rows.map((r) => r.status)).toEqual(['Conflict', 'Conflict']);
		const one = { 'SKILL.md': { selected: true } };
		expect(planImport(pair, one, []).next).toHaveLength(1);
		expect(planImport(pair, { ...one, second: { selected: true } }, []).next).toBeUndefined();
		expect(
			planImport(pair, { ...one, second: { selected: true, rename: 'other' } }, []).next,
		).toHaveLength(2);
	});

	it('blocks overflow but permits explicit replacement at capacity and checks bytes after rename', () => {
		const draft = Array.from({ length: MAX_SKILLS }, (_, i) => ({ name: `s${i}`, content: '' }));
		expect(planImport([source], {}, draft)).toMatchObject({ overflow: 1, next: undefined });
		draft[0] = existing;
		expect(
			planImport([source], { 'SKILL.md': { replace: true, selected: true } }, draft).next,
		).toHaveLength(MAX_SKILLS);
		const full = { ...source, content: markdown().padEnd(MAX_SKILL_BYTES) };
		expect(
			planImport([full], { 'SKILL.md': { rename: 'longer-name', selected: true } }, []).rows[0]
				.message,
		).toMatch(/64 KiB/);
	});
});

describe('untrusted selections', () => {
	it('isolates unreadable files, invalid UTF-8 and binary data from usable siblings', async () => {
		const failed = file('skills/failed/SKILL.md');
		vi.mocked(failed.arrayBuffer).mockRejectedValue(new Error('permission denied'));
		const bytes = file('skills/bytes/SKILL.md');
		vi.mocked(bytes.arrayBuffer).mockResolvedValue(new Uint8Array([255]).buffer);
		const { sources } = await discoverSkills([
			failed,
			bytes,
			file('skills/binary/SKILL.md', `${markdown()}\0`),
			file('skills/good/SKILL.md'),
		]);
		expect(sources.filter((s) => s.error)).toHaveLength(3);
		expect(planImport(sources, {}, []).next).toEqual([{ name: 'report', content: markdown() }]);
	});

	it('warns for missing custom directories even alongside valid paths', async () => {
		const result = await discoverSkills([
			file(
				'plugin/.claude-plugin/plugin.json',
				'{"skills":["./missing","./missing/","./absent","./local"]}',
			),
			file('plugin/local/SKILL.md'),
		]);
		expect(result.warnings).toEqual([
			expect.stringContaining('plugin/missing and one other directory'),
		]);
		expect(result.sources).toHaveLength(1);
	});

	it('fails closed on duplicate paths, excess candidates or too many manifests', async () => {
		const same = file('SKILL.md');
		await expect(discoverSkills([same, same])).rejects.toThrow(/Duplicate/);
		expect(same.arrayBuffer).not.toHaveBeenCalled();
		await expect(
			discoverSkills(Array.from({ length: 129 }, (_, i) => file(`skills/s${i}/SKILL.md`))),
		).rejects.toThrow(/128/);
		await expect(
			discoverSkills(
				Array.from({ length: 65 }, (_, i) =>
					file(`plugins/p${i}/.claude-plugin/plugin.json`, '{}'),
				),
			),
		).rejects.toThrow(/64/);
	});
});

describe('single-skill plugins', () => {
	it('finds a single-skill plugin alongside standard plugins without scanning sibling folders', async () => {
		const ignored = file('plugins/analytics/examples/SKILL.md');
		const result = await discoverSkills([
			file('plugins/analytics/SKILL.md', markdown('analytics')),
			file('plugins/analytics/.claude-plugin/plugin.json', '{"name":"analytics"}'),
			file('plugins/reports/skills/report/SKILL.md'),
			ignored,
		]);
		expect(result.sources.map((s) => s.name)).toEqual(['analytics', 'report']);
		expect(result.warnings).toEqual([]);
		expect(ignored.arrayBuffer).not.toHaveBeenCalled();
	});

	it.each(['project', 'plugins/project'])(
		'skips %s/SKILL.md when the plugin declares skills or has a skills directory',
		async (root) => {
			for (const [manifest, child] of [
				['{"skills":[]}', 'README.md'],
				['{"skills":"./custom"}', 'custom/SKILL.md'],
				['{}', 'skills/README.md'],
				['{}', 'skills/report/SKILL.md'],
			]) {
				const fallback = file(`${root}/SKILL.md`, markdown('fallback'));
				const { sources } = await discoverSkills([
					fallback,
					file(`${root}/.claude-plugin/plugin.json`, manifest),
					file(`${root}/${child}`),
				]);
				expect(fallback.arrayBuffer).not.toHaveBeenCalled();
				expect(sources.map((s) => s.name)).toEqual(child.endsWith('SKILL.md') ? ['report'] : []);
			}
		},
	);
});

describe('import-only restrictions', () => {
	it.each([
		['hooks', 'hooks: {}'],
		['MCP servers', 'mcpServers: {}'],
		['YAML merge', '<<: {}'],
		['aliased field value', 'metadata: &value ok\nother: *value'],
		['aliased mapping key', 'marker: &key hooks\n*key : {}'],
		['nested alias', 'metadata: {first: &value ok, second: *value}'],
		['tool grant', 'allowed-tools: Bash'],
	])('blocks %s before selection or replacement', async (_, field) => {
		const content = markdown().replace('name:', `${field}\nname:`);
		const { sources } = await discoverSkills([file('SKILL.md', content)]);
		expect(planImport(sources, {}, []).rows[0]).toMatchObject({
			status: 'Invalid',
			selected: false,
			selectable: false,
		});
		expect(
			planImport(sources, { 'SKILL.md': { rename: 'other', selected: true, replace: true } }, [
				{ name: 'other', content: 'old' },
			]).next,
		).toBeUndefined();
	});

	it.each([
		'!`date`',
		'Today: !`date`',
		'line one\r\n!`date`',
		'text\n```!\ndate\ndate\n```',
		'\t!`date`',
		'```!\ndate\n```',
		'  ```!\r\ndate\r\n```',
	])('rejects dynamic context %j', async (body) => {
		const { sources } = await discoverSkills([
			file('SKILL.md', markdown().replace('# Overview', body)),
		]);
		expect(planImport(sources, {}, []).rows[0]).toMatchObject({
			status: 'Invalid',
			selected: false,
			message: expect.stringMatching(/dynamic context/i),
		});
	});

	it('preserves ordinary code, literal punctuation and anchors without aliases', async () => {
		const content = [
			markdown().replace('description:', 'description: &summary'),
			'Use `date` or KEY=!`date`.',
			'```bash',
			'date',
			'```',
		].join('\n');
		const { sources } = await discoverSkills([file('SKILL.md', content)]);
		expect(planImport(sources, {}, []).next).toEqual([{ name: 'report', content }]);
	});

	it.each(['bad--name', '-bad', 'bad-'])(
		'requires repair of %s and validates renames',
		async (name) => {
			const { sources } = await discoverSkills([file('SKILL.md', markdown(name))]);
			expect(planImport(sources, {}, []).rows[0]).toMatchObject({
				status: 'Invalid',
				selected: false,
			});
			const fixed = planImport(
				sources,
				{ 'SKILL.md': { rename: 'good-name', selected: true } },
				[],
			).next;
			expect(fixed).toEqual([{ name: 'good-name', content: markdown('"good-name"') }]);
			const valid = await discoverSkills([file('SKILL.md')]);
			expect(
				planImport(valid.sources, { 'SKILL.md': { rename: name, selected: true } }, []).next,
			).toBeUndefined();
		},
	);

	it('counts Unicode code points and rejects overlong descriptions even after rename', async () => {
		const description = '😀'.repeat(1024);
		const valid = markdown().replace('Weekly summary', description);
		const { sources } = await discoverSkills([
			file('skills/report/SKILL.md', valid),
			file('skills/long/SKILL.md', valid.replace(description, `${description}x`)),
		]);
		const plan = planImport(sources, {}, []);
		expect(plan.rows[0]).toMatchObject({ status: 'Invalid', selected: false });
		expect(plan.next).toEqual([{ name: 'report', content: valid }]);
		expect(
			planImport(sources, { 'skills/long/SKILL.md': { selected: true, rename: 'other' } }, []).next,
		).toBeUndefined();
	});
});

it('previews scoped supporting files, keeps them on rename and flags file-only changes', async () => {
	const { sources } = await discoverSkills([
		file('report/SKILL.md'),
		file('report/references/help.md', 'help'),
		file('report/assets/photo', 'png'),
		file('other/assets/unrelated'),
	]);
	const files = [
		{ path: 'assets/photo', base64: btoa('png') },
		{ path: 'references/help.md', base64: btoa('help') },
	];
	expect(sources[0].files).toEqual(files);
	expect(
		planImport(sources, { 'report/SKILL.md': { selected: true, rename: 'summary' } }, []).next,
	).toEqual([{ name: 'summary', content: markdown('"summary"'), files }]);
	expect(planImport(sources, {}, [{ name: 'report', content: markdown() }]).rows[0].status).toBe(
		'Conflict',
	);
});

it('rejects unsafe or oversized bundles before reading supporting bytes', async () => {
	for (const bad of [file('report/assets/.env'), file('report/assets/huge', 'x'.repeat(262145))]) {
		const { sources } = await discoverSkills([file('report/SKILL.md'), bad]);
		expect(sources[0].error).toBeTruthy();
		expect(bad.arrayBuffer).not.toHaveBeenCalled();
	}
});

it('isolates unreadable, conflicting and over-limit files from valid siblings', async () => {
	const broken = file('skills/broken/assets/broken.dat');
	vi.mocked(broken.arrayBuffer).mockRejectedValue(new Error('read failed'));
	const { sources } = await discoverSkills([
		...['broken', 'binary', 'collision', 'large', 'good'].map((name) =>
			file(`skills/${name}/SKILL.md`, markdown(name)),
		),
		broken,
		file('skills/binary/references/binary.md', '\0'),
		file('skills/collision/assets/Data', 'a'),
		file('skills/collision/assets/data', 'b'),
		file('skills/large/references/long.txt', 'é'.repeat(32769)),
		file('skills/good/assets/empty', ''),
	]);
	expect(sources.map((source) => source.error)).toEqual([
		expect.stringMatching(/binary.md.*NUL/),
		expect.stringContaining('broken.dat'),
		expect.stringMatching(/conflicting/),
		undefined,
		expect.stringMatching(/long.txt.*64 KiB/),
	]);
	expect(planImport(sources, {}, []).next).toEqual([
		{ name: 'good', content: markdown('good'), files: [{ path: 'assets/empty', base64: '' }] },
	]);
});
