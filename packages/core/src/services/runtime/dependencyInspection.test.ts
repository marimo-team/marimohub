import { expect, it } from 'vitest';
import { inspectDependencyFile } from './dependencyInspection';

it.each([
	['unterminated block', '# /// script\n# dependencies = []'],
	['uncommented TOML', '# /// script\ndependencies = []\n# ///'],
	['duplicate blocks', '# /// script\n# ///\n# /// script\n# ///'],
	['non-string dependency', '# /// script\n# dependencies = ["ok", 42]\n# ///'],
])('reports invalid entry metadata for %s', (_, content) => {
	expect(inspectDependencyFile('app.py', 'entry', content)).toEqual({
		path: 'app.py',
		status: 'invalid',
		warnings: [],
	});
});

it.each([
	'project = "not a table"',
	'[project]\ndependencies = "package"',
	'[project',
	'\uFEFF[project]',
])('reports an invalid project manifest for %j', (content) => {
	expect(inspectDependencyFile('pyproject.toml', 'project', content).status).toBe('invalid');
});

it('inspects CRLF script metadata and ignores dependency-like strings in notebook code', () => {
	const code = 'url = "git+https://example.test/private"';
	expect(inspectDependencyFile('app.py', 'entry', code).status).toBe('no_metadata');
	const content = ['# /// script', '#', '# dependencies = ["numpy"]', '# ///', code].join('\r\n');
	expect(inspectDependencyFile('app.py', 'entry', content)).toMatchObject({
		status: 'inspected',
		dependency_count: 1,
		warnings: [],
	});
});

it('warns about Git sources configured through uv without returning the source URL', () => {
	const content =
		'[project]\ndependencies = ["internal"]\n[tool.uv.sources]\ninternal = {git = "https://secret@example.test/repo"}';
	const result = inspectDependencyFile('pyproject.toml', 'project', content);
	expect(result).toMatchObject({
		dependency_count: 1,
		warnings: [expect.stringContaining('credentials')],
	});
	expect(JSON.stringify(result)).not.toContain('secret');
});

it.each([
	'[dependency-groups]\ndev = ["internal @ git+https://example.test/repo"]',
	'[dependency-groups]\ndev = [{ include-group = "shared" }]\nshared = ["internal @ git+ssh://example.test/repo"]',
	'[tool.uv]\ndev-dependencies = ["internal @ git+https://example.test/repo"]',
])('warns when uv resolves a Git dependency from a development group', (groups) => {
	const result = inspectDependencyFile(
		'pyproject.toml',
		'project',
		`[project]\ndependencies = ["packaging"]\n${groups}`,
	);
	expect(result).toMatchObject({
		status: 'inspected',
		dependency_count: 1,
		warnings: [expect.stringContaining('Git')],
	});
});

it('uses the last closing delimiter in the script comment block', () => {
	const content = [
		'# /// script',
		'# description = """',
		'# ///',
		'# still a string"""',
		'# dependencies = ["packaging"]',
		'# ///',
		'# trailing comment',
		'print("ok")',
		'# ///',
	].join('\r\n');
	expect(inspectDependencyFile('app.py', 'entry', content)).toEqual({
		path: 'app.py',
		status: 'inspected',
		dependency_count: 1,
		warnings: [],
	});
});
