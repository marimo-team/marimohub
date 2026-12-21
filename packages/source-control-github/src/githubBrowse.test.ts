import { expect, it, vi } from 'vitest';
import { GitHubUserPublisher } from './githubUserPublisher';
import { testPrivateKey } from './testing/fakeGitHub';

const commit = 'a'.repeat(40);
const repository = 'owner/repo';
function publisher(route: (url: URL) => Response) {
	const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
		expect(new Headers(init?.headers).get('authorization')).toBe('Bearer user-token');
		return route(new URL(url));
	});
	const github = new GitHubUserPublisher(
		{ appId: '123', privateKey: testPrivateKey() },
		{ accountId: '1', token: async () => 'user-token' },
		{ fetcher },
	);
	return github.repositoryReader;
}

it('reads later branch pages using the connected account and propagates denial', async () => {
	const github = publisher((url) => {
		expect(url.pathname).toBe('/repos/owner/repo/branches');
		if (url.searchParams.get('page') === '5')
			return Response.json([{ name: 'integration', commit: { sha: commit } }], {
				headers: { Link: '<next>; rel="next"' },
			});
		return Response.json({}, { status: 404 });
	});
	await expect(
		github.browse({ repository, selection: { operation: 'branches', page: 5 } }),
	).resolves.toMatchObject({ branches: [{ value: 'integration', commit }], next_page: 6 });
	await expect(
		github.browse({ repository, selection: { operation: 'branches', page: 6 } }),
	).rejects.toThrow();
});

it('lists one pinned directory and reports the selected dependency files without their contents', async () => {
	const gitDependency = 'internal @ git+https://private-token@example.test/team/repo';
	const project = `[project]\ndependencies = ["${gitDependency}"]`;
	const entry = `# /// script\n# dependencies = ["${gitDependency}"]\n# ///\nprint("private code")`;
	const github = publisher((url) => {
		if (url.pathname === '/repos/owner/repo/branches/integration')
			return Response.json({ commit: { sha: commit } });
		const route = url.pathname.replace('/repos/owner/repo/git/', '');
		if (route === `commits/${commit}`) return Response.json({ tree: { sha: 'root' } });
		if (route === 'trees/root')
			return Response.json({
				tree: [{ path: 'sales', type: 'tree', mode: '040000', sha: 'sales' }],
				truncated: false,
			});
		if (route === 'trees/sales')
			return Response.json({
				tree: [
					{ path: 'pyproject.toml', mode: '100644', size: project.length, sha: 'project' },
					{ path: 'report.py', mode: '100644', size: entry.length, sha: 'entry' },
					{ path: 'link.py', mode: '120000' },
					{ path: 'big.py', mode: '100644', size: 300000 },
					...Array.from({ length: 1000 }, (_, i) => ({ path: `file${i}`, mode: '100644' })),
				],
				truncated: false,
			});
		if (route === 'blobs/project' || route === 'blobs/entry')
			return Response.json({
				encoding: 'base64',
				content: Buffer.from(route === 'blobs/entry' ? entry : project).toString('base64'),
			});
		throw new Error(`Unexpected route: ${route}`);
	});
	const directory = { operation: 'directory', path: 'sales', commit } as const;
	await expect(
		github.browse({
			repository,
			selection: { operation: 'directory', branch: 'integration', path: 'sales', page: 1 },
		}),
	).resolves.toMatchObject({
		commit,
		entries: expect.arrayContaining([
			{ name: 'report.py', type: 'file' },
			{ name: 'link.py', type: 'symlink' },
		]),
		next_page: 2,
		truncated: true,
	});
	await expect(
		github.browse({ repository, selection: { ...directory, page: 34 } }),
	).resolves.toMatchObject({
		entries: expect.arrayContaining([{ name: 'file995', type: 'file' }]),
		next_page: null,
		truncated: true,
	});
	const inspect = (entry_notebook: string) =>
		github.browse({
			repository,
			selection: { operation: 'dependencies', commit, root_path: 'sales', entry_notebook },
		});
	const result = await inspect('report.py');
	expect(result).toMatchObject({
		pyproject: {
			path: 'sales/pyproject.toml',
			status: 'inspected',
			warnings: [expect.stringContaining('credentials')],
		},
		entry: {
			path: 'sales/report.py',
			status: 'inspected',
			warnings: [expect.stringContaining('credentials')],
		},
	});
	expect(JSON.stringify(result)).not.toMatch(/private-token|private code/);
	for (const [name, status] of [
		['link.py', 'unsupported'],
		['big.py', 'too_large'],
		['missing.py', 'missing'],
	]) {
		await expect(inspect(name)).resolves.toMatchObject({ entry: { status } });
	}
});

it('does not report an entry as missing when GitHub truncates its parent directory', async () => {
	const github = publisher((url) =>
		url.pathname.endsWith(`/${commit}`)
			? Response.json({ tree: { sha: 'root' } })
			: Response.json({ tree: [], truncated: true }),
	);
	await expect(
		github.browse({ repository, selection: { operation: 'directory', commit, path: '', page: 1 } }),
	).resolves.toEqual({ commit, path: '', entries: [], next_page: null, truncated: true });
	await expect(
		github.browse({
			repository,
			selection: { operation: 'dependencies', commit, root_path: '', entry_notebook: 'app.py' },
		}),
	).rejects.toThrow('incomplete directory');
});

function repositoryWithFile(path: string, bytes: Buffer, size = bytes.length) {
	return publisher((url) => {
		if (url.pathname.endsWith(`/${commit}`)) return Response.json({ tree: { sha: 'root' } });
		if (url.pathname.endsWith('/trees/root'))
			return Response.json({
				tree: [{ path, mode: '100644', size, sha: 'file' }],
				truncated: false,
			});
		if (url.pathname.endsWith('/blobs/file'))
			return Response.json({ encoding: 'base64', content: bytes.toString('base64') });
		throw new Error(`Unexpected GitHub route: ${url.pathname}`);
	});
}

it('reports a missing nested entry and still inspects the root manifest', async () => {
	const github = repositoryWithFile(
		'pyproject.toml',
		Buffer.from('[project]\ndependencies = ["numpy"]'),
	);
	await expect(
		github.browse({
			repository,
			selection: {
				operation: 'dependencies',
				commit,
				root_path: '',
				entry_notebook: 'missing/app.py',
			},
		}),
	).resolves.toMatchObject({
		pyproject: { status: 'inspected', dependency_count: 1 },
		entry: { status: 'missing', path: 'missing/app.py' },
	});
});

it.each(['../escape', '/absolute', 'a/.GiT/objects'])(
	'rejects unsafe directory %s before fetching a tree',
	async (path) => {
		const route = vi.fn(() => Response.json({}));
		const github = publisher(route);
		await expect(
			github.browse({ repository, selection: { operation: 'directory', commit, path, page: 1 } }),
		).rejects.toThrow('root_path');
		expect(route).not.toHaveBeenCalled();
	},
);

it('rejects invalid UTF-8 instead of reporting valid metadata after lossy decoding', async () => {
	const bytes = Buffer.concat([
		Buffer.from('[project]\ndependencies=["'),
		Buffer.from([255]),
		Buffer.from('"]'),
	]);
	const github = repositoryWithFile('pyproject.toml', bytes);
	await expect(
		github.browse({
			repository,
			selection: { operation: 'dependencies', commit, root_path: '', entry_notebook: 'app.py' },
		}),
	).resolves.toMatchObject({ pyproject: { status: 'invalid' }, entry: { status: 'missing' } });
});

it('rejects inconsistent blob sizes before inspecting contents', async () => {
	const github = repositoryWithFile('app.py', Buffer.from('larger than advertised'), 1);
	await expect(
		github.browse({
			repository,
			selection: { operation: 'dependencies', commit, root_path: '', entry_notebook: 'app.py' },
		}),
	).rejects.toThrow('size differs');
});

it('returns a long directory path once across a full page of names', async () => {
	const parts = Array.from({ length: 7 }, (_, i) => String(i).padEnd(100, 'x'));
	const path = parts.join('/');
	const names = Array.from({ length: 31 }, (_, i) => `entry-${i}.py`);
	const github = publisher((url) => {
		if (url.pathname.endsWith(`/${commit}`)) return Response.json({ tree: { sha: '0' } });
		const depth = Number(url.pathname.split('/').at(-1));
		const tree =
			depth === parts.length
				? names.map((name) => ({ path: name, mode: '100644' }))
				: [{ path: parts[depth], type: 'tree', sha: String(depth + 1) }];
		return Response.json({ tree, truncated: false });
	});
	for (const page of [1, 2]) {
		const result = await github.browse({
			repository,
			selection: { operation: 'directory', path, page, commit },
		});
		expect(result).toEqual({
			commit,
			path,
			entries: names.slice((page - 1) * 30, page * 30).map((name) => ({ name, type: 'file' })),
			next_page: page === 1 ? 2 : null,
			truncated: false,
		});
	}
});

it('reads just the pinned regular file from a private repository after the branch moves', async () => {
	let head = commit;
	let revoked = false;
	const routes: string[] = [];
	const github = publisher((url) => {
		const route = url.pathname.replace('/repos/owner/repo/', '');
		routes.push(route);
		if (revoked) return new Response('private error details', { status: 404 });
		switch (route) {
			case 'branches/main':
				return Response.json({ commit: { sha: head } });
			case `git/commits/${commit}`:
				return Response.json({ tree: { sha: 'root' } });
			case 'git/trees/root':
				return Response.json({
					truncated: false,
					tree: [{ path: 'src', mode: '040000', type: 'tree', sha: 'src' }],
				});
			case 'git/trees/src':
				return Response.json({
					truncated: false,
					tree: [
						{ path: 'run', mode: '100755', type: 'blob', size: 3, sha: 'run' },
						{ path: 'link', mode: '120000', type: 'blob', size: 3, sha: 'link' },
						{ path: 'module', mode: '160000', type: 'commit', sha: 'module' },
						{ path: 'big', mode: '100644', type: 'blob', size: 262145, sha: 'big' },
					],
				});
			case 'git/blobs/run':
				return Response.json({ encoding: 'base64', content: 'cnVu' });
			default:
				throw new Error(route);
		}
	});
	const directory = await github.browse({
		repository,
		selection: { operation: 'directory', branch: 'main', page: 1, path: 'src' },
	});
	if (!('commit' in directory)) throw new Error('Expected a directory');
	head = 'b'.repeat(40);
	const read = (path: string) => github.readFile({ repository, commit: directory.commit, path });
	await expect(read('src/run')).resolves.toEqual({ status: 'ok', bytes: Buffer.from('run') });
	for (const [path, status] of [
		['link', 'unsupported'],
		['module', 'unsupported'],
		['big', 'too_large'],
		['absent', 'missing'],
	])
		await expect(read(`src/${path}`)).resolves.toEqual({ status });
	expect(routes.filter((route) => route.includes('blobs/'))).toEqual(['git/blobs/run']);
	expect(routes.filter((route) => route.includes('branches/'))).toEqual(['branches/main']);
	revoked = true;
	await expect(read('src/run')).rejects.toThrow(/^GitHub request failed with status 404$/);
});

it('rejects unpinned and unsafe reads, incomplete trees and oversized blob responses', async () => {
	const route = vi.fn((url: URL) =>
		url.pathname.endsWith(`/${commit}`)
			? Response.json({ tree: { sha: 'root' } })
			: Response.json({ tree: [], truncated: true }),
	);
	const github = publisher(route);
	for (const [ref, path] of [
		['main', 'run'],
		[commit, '../run'],
		[commit, '.Git/config'],
		[commit, ''],
	])
		await expect(github.readFile({ repository, commit: ref, path })).rejects.toThrow();
	expect(route).not.toHaveBeenCalled();
	await expect(github.readFile({ repository, commit, path: 'run' })).rejects.toThrow(
		'incomplete directory',
	);
	const oversized = repositoryWithFile('run', Buffer.alloc(500_000), 5);
	await expect(oversized.readFile({ repository, commit, path: 'run' })).rejects.toThrow(
		'size limit',
	);
});

it('rejects inconsistent Git objects and invalid or partial base64 even with matching sizes', async () => {
	let resolved = commit;
	let blob: Record<string, unknown> = {};
	const github = publisher((url) => {
		if (url.pathname.includes('/commits/'))
			return Response.json({ sha: resolved, tree: { sha: 'root' } });
		if (url.pathname.includes('/trees/'))
			return Response.json({
				tree: [{ path: 'run', type: 'blob', mode: '100644', size: 3, sha: 'file' }],
				truncated: false,
			});
		return Response.json({ sha: 'file', content: 'cnVu\n', encoding: 'base64', ...blob });
	});
	const read = () => github.readFile({ repository, commit, path: 'run' });
	await expect(read()).resolves.toEqual({ status: 'ok', bytes: Buffer.from('run') });
	for (blob of [{ content: 'cn!Vu' }, { truncated: true }, { sha: 'other' }])
		await expect(read()).rejects.toThrow('Invalid GitHub blob');
	blob = {};
	resolved = 'b'.repeat(40);
	await expect(read()).rejects.toThrow('Invalid GitHub commit');
});

it('reads a file inside the deepest directory without descending into a child folder', async () => {
	const github = publisher((url) => {
		if (url.pathname.includes('/commits/')) return Response.json({ tree: { sha: 'root' } });
		if (url.pathname.includes('/trees/'))
			return Response.json({
				truncated: false,
				tree: [
					{ path: 'd', type: 'tree', mode: '040000', sha: 'root' },
					{ path: 'app.py', type: 'blob', mode: '100644', sha: 'file', size: 3 },
				],
			});
		return Response.json({ encoding: 'base64', content: 'cnVu' });
	});
	const path = Array(32).fill('d').join('/');
	const list = (path: string) =>
		github.browse({ repository, selection: { operation: 'directory', commit, path, page: 1 } });
	const read = (path: string) => github.readFile({ repository, commit, path });
	await expect(list(path)).resolves.toMatchObject({ path });
	await expect(read(`${path}/app.py`)).resolves.toMatchObject({ status: 'ok' });
	await expect(list(`${path}/d`)).rejects.toThrow('depth limit');
	await expect(read(`${path}/d/app.py`)).rejects.toThrow('depth limit');
});
