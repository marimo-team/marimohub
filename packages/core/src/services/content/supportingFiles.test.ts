import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { NotebookId, ProjectId } from '../../ids';
import type { SandboxInstance } from '../../ports/sandbox';
import type { LocalPublicationToken } from './localPublication';
import { currentPublication } from './localPublication';
import { workspaceArtifactPaths } from '../../integrations/remoteWorkspace';
import { createServices } from '../index';
import { paths } from '../../paths';
import { ACTOR, setupTestEnv } from '../../testing';
import { PreconditionFailedError } from '../../errors';
import { SourceSchema } from '../../schema';
import { loseNextPutResponse } from '../../testing/loseNextPutResponse';
import { makeFsSandbox } from '../../testing/fakes';
import { captureSupportingFiles } from '../runtime/sandboxFiles';
import { validateRoots } from './supportingFiles';

const encode = (s: string) => new TextEncoder().encode(s);
const view = 'assets/views/dashboard.json';
const root = 'assets/views';
const code = 'import marimo';

describe('versioned supporting files', () => {
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let pid: ProjectId;
	let nid: NotebookId;
	const source = async () => env.notebooks.getNotebookSource(pid, nid);
	const version = async () =>
		paths
			.project(pid)
			.notebook(nid)
			.version((await source()).current_version_id!);
	const read = async (path = view, id = nid) =>
		(await env.notebooks.workspace.read(pid, id, path)).bytes;
	const save = (value: string) =>
		env.notebooks.commitSession(
			pid,
			nid,
			{ code, supportingFiles: new Map([[view, encode(value)]]) },
			ACTOR,
		);
	beforeEach(async () => {
		env = await setupTestEnv();
		pid = (await env.projects.createProject({ name: 'project', description: '' }, ACTOR)).id;
		nid = (
			await env.notebooks.createNotebook(
				pid,
				{
					title: 'dashboard',
					description: '',
					code,
					entry_notebook: 'src/report.py',
					workspaceFiles: [
						{ path: view, bytes: encode('A') },
						{ path: 'assets/data.csv', bytes: encode('data') },
						{ path: `${root}/__pycache__/cache`, bytes: encode('skip') },
						{ path: `${root}/tmp/CACHEDIR.TAG`, bytes: encode('') },
						{ path: `${root}/tmp/data`, bytes: encode('skip') },
					],
				},
				ACTOR,
			)
		).id;
	});

	it.each(
		[
			['.'],
			['../studio'],
			['studio/'],
			['studio', 'studio/nested'],
			['studio', 'STUDIO'],
			['src'],
			['src/report.py/a'],
			['pyproject.toml'],
			['.git'],
			['studio/.Git'],
			['a', 'A/child'],
			['studio/CACHEDIR.TAG'],
			Array.from({ length: 17 }, (_, i) => `views-${i}`),
			['tmp/.venv'],
			['__marimo__'],
			['/absolute'],
		].map((roots) => ({ roots })),
	)('rejects $roots', ({ roots }) => expect(() => validateRoots(roots, 'src/report.py')).toThrow());

	function captureViews(
		instance: SandboxInstance,
		token: LocalPublicationToken,
		studioRoot?: string,
	) {
		return captureSupportingFiles(
			instance,
			'/workspace',
			token,
			env.notebooks.workspace.limits,
			undefined,
			studioRoot
				? {
						code,
						deps: `[tool.marimo-studio]\nnotebook = "src/report.py"\nview_root = "${studioRoot}"`,
					}
				: undefined,
		);
	}

	async function track(supportingRoots = [root]) {
		await env.notebooks.commitSession(
			pid,
			nid,
			{ code, supportingRoots, supportingFiles: new Map([[view, encode('A')]]) },
			ACTOR,
		);
	}

	it.each(['studio', 'studio/notebook'])(
		'refuses to publish over the stored file %s',
		async (file) => {
			const { notebooks } = env;
			await notebooks.workspace.write(pid, nid, file, encode('keep'), ACTOR);
			const token = await notebooks.beginSessionCapture(pid, nid);
			const { instance } = makeFsSandbox({ files: { 'studio/notebook/dashboard/view.toml': '' } });
			const captured = await captureViews(instance, token, 'studio/notebook');
			await expect(
				notebooks.commitSession(pid, nid, { code, ...captured }, ACTOR, token),
			).rejects.toThrow(/conflict/i);
			expect((await source()).current_version_id).toBe(token.source.current_version_id);
			expect(await read(file)).toEqual(encode('keep'));
		},
	);

	it('versions folder additions once and refuses to drop a folder', async () => {
		await track();
		const initial = (await source()).current_version_id;
		await track([root, 'studio']);
		const expanded = (await source()).current_version_id;
		expect(expanded).not.toBe(initial);
		await track(['studio', root]);
		await expect(track([root])).rejects.toThrow('must be retained');
		expect((await source()).current_version_id).toBe(expanded);
		expect(currentPublication(await source())?.supporting?.roots).toEqual([root, 'studio']);
	});

	it('can move the Studio root up a directory and restore just the original folder', async () => {
		await track();
		const { notebooks } = env;
		const before = (await source()).current_version_id!;
		const sibling = 'assets/dashboard/view.toml';
		const { instance } = makeFsSandbox({
			files: { [view]: 'B', [sibling]: 'new', 'assets/data.csv': 'data' },
		});
		const token = await notebooks.beginSessionCapture(pid, nid);
		const captured = await captureViews(instance, token, 'assets');
		await notebooks.commitSession(pid, nid, { code, ...captured }, ACTOR, token);
		expect(currentPublication(await source())?.supporting?.roots).toEqual(['assets']);
		expect(await read()).toEqual(encode('B'));
		await notebooks.restoreVersion(pid, nid, before, ACTOR);
		expect(await read()).toEqual(encode('A'));
		expect(await read(sibling)).toEqual(encode('new'));
		expect(await read('assets/data.csv')).toEqual(encode('data'));
	});

	it('preserves folders introduced later across legacy restores', async () => {
		const { notebooks } = env;
		const legacy = (await source()).current_version_id!;
		await track();
		const a = (await source()).current_version_id!;
		await notebooks.workspace.write(pid, nid, view, encode('B'), ACTOR);
		const b = (await source()).current_version_id!;
		expect(b).not.toBe(a);
		await notebooks.restoreVersion(pid, nid, legacy, ACTOR);
		expect(await read()).toEqual(encode('B'));
		await notebooks.restoreVersion(pid, nid, a, ACTOR);
		expect(await read()).toEqual(encode('A'));
		await notebooks.updateNotebook(pid, nid, { code: 'new' }, ACTOR);
		expect(await read()).toEqual(encode('A'));
		const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
		expect(await read(view, copy.id)).toEqual(encode('A'));
		expect(await read('assets/data.csv', copy.id)).toEqual(encode('data'));
		const copied = await notebooks.getNotebookSource(pid, copy.id);
		expect(copied).toMatchObject({ entry_notebook: 'src/report.py' });
		expect(currentPublication(copied)?.supporting?.roots).toEqual([root]);
	});

	it('publishes offline edits, copies, moves and deletions without falling back to the mirror', async () => {
		await track();
		const { workspace } = env.notebooks;
		const options = { actor: ACTOR };
		const target = `${root}/other.json`;
		await workspace.copy(pid, nid, view, target, options);
		expect(await read(target)).toEqual(encode('A'));
		await workspace.move(pid, nid, view, `${root}/nested/dashboard.json`, options);
		await expect(read()).rejects.toThrow();
		await workspace.delete(pid, nid, `${root}/nested`, options);
		expect((await workspace.list(pid, nid, root)).items.map((item) => item.path)).toEqual([target]);
		await workspace.delete(pid, nid, target, options);
		expect(await workspace.search(pid, nid, 'dashboard')).toEqual([]);
		expect((await workspace.list(pid, nid, root)).items).toEqual([]);
		expect(
			(await env.notebooks.listWorkspaceFiles(pid, nid)).some((file) => file.path.startsWith(root)),
		).toBe(false);
		await expect(
			workspace.write(pid, nid, `${root}/CACHEDIR.TAG`, encode(''), ACTOR),
		).rejects.toThrow();
		await workspace.write(pid, nid, view, encode('C'), ACTOR, true);
		expect(await read()).toEqual(encode('C'));
	});

	async function browserMove() {
		await track();
		const { notebooks } = env;
		await notebooks.workspace.write(pid, nid, 'backup.toml', encode('previous'), ACTOR);
		const detail = await notebooks.getNotebook(pid, nid);
		const { revision } = await notebooks.workspace.manifest(pid, nid, detail);
		return () =>
			notebooks.syncWorkspace(
				pid,
				nid,
				{
					code,
					revision,
					files: [
						{ path: 'backup.toml', bytes: encode('A') },
						{ path: 'assets/data.csv/child', bytes: encode('child') },
					],
					deleted: [view, 'assets/data.csv'],
					directories: [],
					removedDirectories: [],
				},
				ACTOR,
				detail.meta.updated_at,
			);
	}

	it.each(['version', 'source', 'conflict'] as const)(
		'preserves overwritten files and blocking files after a mixed save fails at %s',
		async (failure) => {
			const saveMove = await browserMove();
			const { bucket } = env;
			const nb = paths.project(pid).notebook(nid);
			const put = bucket.put.bind(bucket);
			const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
				if (failure === 'version' ? key.endsWith('/version.json') : key === nb.source) {
					writes.mockRestore();
					if (failure === 'conflict') throw new PreconditionFailedError('lost CAS');
					throw new Error('put failed');
				}
				return put(key, bytes, options);
			});
			await expect(saveMove()).rejects.toThrow(/put failed|publication changed/);
			expect(await read()).toEqual(encode('A'));
			expect(await read('backup.toml')).toEqual(encode('previous'));
			expect(await read('assets/data.csv')).toEqual(encode('data'));
			expect(await bucket.head(nb.workspaceFile('assets/data.csv/child'))).toBeNull();
		},
	);

	it('restores a blocked parent when the new child write loses its acknowledgement', async () => {
		const saveMove = await browserMove();
		const key = paths.project(pid).notebook(nid).workspaceFile('assets/data.csv/child');
		const lost = loseNextPutResponse(env.bucket, key);
		await expect(saveMove()).rejects.toThrow(lost);
		expect(await env.bucket.head(key)).toBeNull();
		expect(await read('assets/data.csv')).toEqual(encode('data'));
		expect(await read('backup.toml')).toEqual(encode('previous'));
	});

	it('keeps a published browser move when the source write acknowledgement is lost', async () => {
		const saveMove = await browserMove();
		loseNextPutResponse(env.bucket, paths.project(pid).notebook(nid).source);
		await saveMove();
		await expect(read()).rejects.toThrow();
		expect(await read('backup.toml')).toEqual(encode('A'));
		expect(await read('assets/data.csv/child')).toEqual(encode('child'));
	});

	it('recognizes a committed browser move when the adapter retries and reports a conflict', async () => {
		const saveMove = await browserMove();
		const nb = paths.project(pid).notebook(nid);
		loseNextPutResponse(env.bucket, nb.source, new PreconditionFailedError('retry lost CAS'));
		await saveMove();
		await expect(read()).rejects.toThrow();
		expect(await read('backup.toml')).toEqual(encode('A'));
		expect(await read('assets/data.csv/child')).toEqual(encode('child'));
		expect(
			(await env.bucket.list({ prefix: `${nb.base}/workspace-generations/` })).objects,
		).toEqual([]);
	});

	it('retries a failed publication fence before restoring a mixed browser move', async () => {
		const saveMove = await browserMove();
		const { bucket } = env;
		const nb = paths.project(pid).notebook(nid);
		const put = bucket.put.bind(bucket);
		let attempts = 0;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			if (key === nb.source && ++attempts <= 2) throw new Error('publication unavailable');
			return put(key, bytes, options);
		});
		await expect(saveMove()).rejects.toThrow('publication unavailable');
		expect(attempts).toBe(3);
		expect(await read()).toEqual(encode('A'));
		expect(await read('backup.toml')).toEqual(encode('previous'));
		expect(await read('assets/data.csv')).toEqual(encode('data'));
		expect((await bucket.list({ prefix: `${nb.base}/workspace-generations/` })).objects).toEqual(
			[],
		);
	});

	it('retains the original files outside the live workspace if publication cannot be confirmed', async () => {
		const saveMove = await browserMove();
		const { bucket } = env;
		const nb = paths.project(pid).notebook(nid);
		const put = bucket.put.bind(bucket);
		let attemptedVersion = '';
		vi.spyOn(bucket, 'put').mockImplementation(async (key, bytes, options) => {
			if (key === nb.source) {
				attemptedVersion ||= SourceSchema.parse(JSON.parse(String(bytes))).current_version_id ?? '';
				throw new Error('publication unavailable');
			}
			return put(key, bytes, options);
		});
		await expect(saveMove()).rejects.toThrow(/Recovery ID/);
		const recovery = nb.workspaceAt(attemptedVersion);
		expect(await (await bucket.get(recovery.workspaceFile('assets/data.csv')))?.text()).toBe(
			'data',
		);
		expect(await (await bucket.get(recovery.workspaceFile('backup.toml')))?.text()).toBe(
			'previous',
		);
	});

	it('refuses a corrupt file even if it has the expected length', async () => {
		await track();
		const { bucket, notebooks } = env;
		await bucket.put((await version()).workspaceFile(view), 'X');
		await expect(read()).rejects.toThrow(/damaged/);
		await expect(notebooks.workspace.download(pid, nid, view)).rejects.toThrow(/damaged/);
		await expect(notebooks.listWorkspaceFiles(pid, nid)).rejects.toThrow(/damaged/);
	});

	it('can replace a damaged current view while retaining folders added later', async () => {
		await track();
		const { bucket, notebooks } = env;
		const first = (await source()).current_version_id!;
		await track(['studio', root]);
		const extra = 'studio/.owners/report.toml';
		await notebooks.workspace.write(pid, nid, extra, encode('owner'), ACTOR);
		await bucket.delete((await version()).workspaceFile(view));
		await notebooks.restoreVersion(pid, nid, first, ACTOR);
		expect(await read()).toEqual(encode('A'));
		expect(await read(extra)).toEqual(encode('owner'));
	});

	it('recovers from a missing current manifest when the older version covers every folder', async () => {
		await track();
		const first = (await source()).current_version_id!;
		await save('B');
		await env.bucket.delete((await version()).workspaceManifest);
		await env.notebooks.restoreVersion(pid, nid, first, ACTOR);
		expect(await read()).toEqual(encode('A'));
	});

	it('rejects a damaged restore target without modifying the current publication', async () => {
		await track();
		const { notebooks, bucket } = env;
		const first = (await source()).current_version_id!;
		const file = (await version()).workspaceFile(view);
		await save('B');
		const before = await source();
		await bucket.put(file, 'X');
		await expect(notebooks.restoreVersion(pid, nid, first, ACTOR)).rejects.toThrow(/damaged/);
		expect(await source()).toEqual(before);
		expect(await read()).toEqual(encode('B'));
	});

	it('paginates only published files, even after deleting a mirrored entry', async () => {
		await track();
		const { workspace } = env.notebooks;
		const expected = ['a', 'b', 'c', 'd'].map((file) => `${root}/${file}`);
		for (const path of expected) await workspace.write(pid, nid, path, encode(path), ACTOR);
		await workspace.delete(pid, nid, view, { actor: ACTOR });
		const paths: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await workspace.list(pid, nid, root, cursor, 1);
			expect(page.items).toHaveLength(1);
			paths.push(page.items[0].path);
			cursor = page.cursor;
		} while (cursor);
		expect(paths).toEqual(expected);
	});

	it('ignores Studio temporary writes and interrupted view operations during discovery and capture', async () => {
		const { notebooks } = env;
		const token = await notebooks.beginSessionCapture(pid, nid);
		const temp = `.marimo-studio-stage-${'a'.repeat(32)}`;
		const { instance, fs } = makeFsSandbox({
			files: {
				[`${root}/${temp}/view.toml`]: 'staged',
				[`${root}/.marimo-studio-aside-${'1'.repeat(32)}/view.toml`]: 'replaced',
				[`${root}/dashboard/.marimo-studio-write-${'2'.repeat(32)}`]: 'partial',
			},
		});
		const capture = () => captureViews(instance, token, root);
		expect(await capture()).toBeUndefined();
		const manifest = `${root}/dashboard/view.toml`;
		const owner = `${root}/.owners/dashboard.toml`;
		fs.set(manifest, encode('view'));
		fs.set(owner, encode('owner'));
		expect((await capture())?.supportingFiles).toEqual(
			new Map([
				[manifest, encode('view')],
				[owner, encode('owner')],
			]),
		);
	});

	it('does not publish a view from a project that changed roots mid-capture', async () => {
		const { notebooks } = env;
		const project = 'src/pyproject.toml';
		const config = (folder: string) =>
			`[tool.marimo-studio]\nnotebook = "report.py"\nview_root = "${folder}"`;
		const { instance, fs } = makeFsSandbox({
			files: { [project]: config('views'), 'src/views/dashboard/view.toml': 'view' },
		});
		const list = instance.listFiles.bind(instance);
		let attempts = 0;
		instance.listFiles = async (...args) => {
			if (++attempts === 2) fs.set(project, encode(config('other')));
			return list(...args);
		};
		const token = await notebooks.beginSessionCapture(pid, nid);
		await expect(
			captureSupportingFiles(instance, '/workspace', token, notebooks.workspace.limits, undefined, {
				code,
			}),
		).rejects.toThrow(/Studio configuration changed/);
	});

	it('rejects discovery when the first Studio view appears between listings', async () => {
		const { notebooks } = env;
		const { instance, fs } = makeFsSandbox();
		const list = instance.listFiles.bind(instance);
		instance.listFiles = async (...args) => {
			const first = await list(...args);
			fs.set(`${root}/dashboard/view.toml`, encode('new'));
			return first;
		};
		const token = await notebooks.beginSessionCapture(pid, nid);
		await expect(captureViews(instance, token, root)).rejects.toThrow(/changed during capture/);
	});

	it.each(['missing file', 'truncated file', 'same-size corruption', 'missing manifest'] as const)(
		'repairs a %s on unchanged capture',
		async (damage) => {
			await track();
			const { bucket, notebooks } = env;
			const token = await notebooks.beginSessionCapture(pid, nid);
			const old = await version();
			const key = old.workspaceFile(view);
			if (damage === 'missing file') await bucket.delete(key);
			if (damage === 'truncated file') await bucket.put(key, '');
			if (damage === 'same-size corruption') await bucket.put(key, 'X');
			if (damage === 'missing manifest') await bucket.delete(old.workspaceManifest);
			const { instance } = makeFsSandbox({
				files: { [view]: 'A', [`${root}/tmp/CACHEDIR.TAG`]: '' },
			});
			const captured = await captureViews(instance, token);
			await notebooks.commitSession(pid, nid, { code, ...captured }, ACTOR, token);
			expect((await version()).workspaceFile(view)).not.toBe(key);
			expect(await read()).toEqual(encode('A'));
		},
	);

	it('refuses a new cache tag that would silently delete a saved view', async () => {
		await track();
		const { notebooks, bucket } = env;
		const nested = `${root}/dashboard/view.toml`;
		await notebooks.workspace.write(pid, nid, nested, encode('saved'), ACTOR);
		const token = await notebooks.beginSessionCapture(pid, nid);
		const { instance } = makeFsSandbox({
			files: { [view]: 'A', [nested]: 'saved', [`${root}/dashboard/CACHEDIR.TAG`]: '' },
		});
		const capture = async () => {
			const captured = await captureViews(instance, token);
			return notebooks.commitSession(pid, nid, { code, ...captured }, ACTOR, token);
		};
		await expect(capture()).rejects.toThrow(/CACHEDIR.TAG/);
		expect(await read(nested)).toEqual(encode('saved'));
		await bucket.delete((await version()).workspaceManifest);
		await expect(capture()).rejects.toThrow(/Missing versioned file manifest/);
		expect((await source()).current_version_id).toBe(token.source.current_version_id);
	});

	it('does not acknowledge reuse when storage verification fails', async () => {
		await track();
		const before = await source();
		const key = (await version()).workspaceFile(view);
		const get = env.bucket.get.bind(env.bucket);
		const failure = vi.spyOn(env.bucket, 'get').mockImplementation(async (path) => {
			if (path === key) throw new Error('read unavailable');
			return get(path);
		});
		await expect(save('A')).rejects.toThrow('read unavailable');
		failure.mockRestore();
		expect(await source()).toEqual(before);
	});

	it('ignores unsupported filenames outside the selected tree', async () => {
		await track();
		const { notebooks } = env;
		const { instance, fs } = makeFsSandbox({ files: { [view]: 'A', 'tmp/bad\\name': 'ignored' } });
		const token = await notebooks.beginSessionCapture(pid, nid);
		const capture = () => captureViews(instance, token);
		expect((await capture())?.supportingFiles).toEqual(new Map([[view, encode('A')]]));
		fs.set(`${root}/bad\\name`, encode('B'));
		await expect(capture()).rejects.toThrow(/Unsafe/);
	});

	it('rejects incomplete workspace listings before publishing a new folder', async () => {
		const { bucket } = env;
		const before = await source();
		const prefix = paths.project(pid).notebook(nid).workspacePrefix;
		const list = bucket.list.bind(bucket);
		const spy = vi
			.spyOn(bucket, 'list')
			.mockImplementation(async (options) =>
				options?.prefix === prefix
					? { objects: [], delimitedPrefixes: [], truncated: true }
					: list(options),
			);
		await expect(track()).rejects.toThrow(/Invalid workspace listing/);
		spy.mockRestore();
		expect(await source()).toEqual(before);
		expect(await read()).toEqual(encode('A'));
	});

	it('budgets the new or inherited session once alongside the selected files', async () => {
		const { bucket, notebooks } = env;
		const id = (
			await notebooks.createNotebook(pid, { title: 'Test', description: '', code: 'x' }, ACTOR)
		).id;
		const before = await notebooks.getNotebookSource(pid, id);
		const commit = (maxFiles: number, maxTotalBytes: number, session?: string) =>
			createServices(bucket, undefined, {
				workspaceLimits: { maxFiles, maxTotalBytes, maxFileBytes: maxTotalBytes },
			}).notebooks.commitSession(
				pid,
				id,
				{
					code: 'x',
					deps: '',
					supportingRoots: ['studio'],
					supportingFiles: new Map([['studio/a', encode('A')]]),
					session,
				},
				ACTOR,
			);
		await expect(commit(3, 4, '{}')).rejects.toThrow('exceeds 3 files');
		await expect(commit(4, 3, '{}')).rejects.toThrow('exceeds 3 bytes');
		expect(await notebooks.getNotebookSource(pid, id)).toEqual(before);
		await commit(4, 4, '{}');
		const saved = await notebooks.getNotebookSource(pid, id);
		await expect(commit(3, 4)).rejects.toThrow('exceeds 3 files');
		await expect(commit(4, 3)).rejects.toThrow('exceeds 3 bytes');
		expect(await notebooks.getNotebookSource(pid, id)).toEqual(saved);
		const mirror = paths
			.project(pid)
			.notebook(id)
			.workspaceFile(workspaceArtifactPaths('notebook.py').session);
		await bucket.put(mirror, '{}');
		await commit(4, 4);
		await expect(commit(4, 4, '[1]')).rejects.toThrow('exceeds 4 bytes');
	});

	it('reuses unchanged versions, fences stale writers and cleans their unreferenced files', async () => {
		await track();
		const { notebooks, bucket } = env;
		const token = await notebooks.beginSessionCapture(pid, nid);
		const before = await version();
		const put = vi.spyOn(bucket, 'put');
		await save('A');
		expect(put.mock.calls.filter(([key]) => key.includes('/versions/'))).toHaveLength(0);
		expect(await bucket.head(before.workspaceFile(view))).not.toBeNull();
		await expect(
			notebooks.commitSession(pid, nid, { code, supportingFiles: new Map() }, ACTOR, token),
		).rejects.toThrow(/changed/);
		await save('B');
		expect(await read()).toEqual(encode('B'));
		const keys = await bucket.list({
			prefix: `${paths.project(pid).notebook(nid).base}/versions/`,
		});
		expect(keys.objects.filter((obj) => obj.key.endsWith('/workspace-manifest.json'))).toHaveLength(
			2,
		);
	});

	it('keeps the complete publication on failed writes and refuses a partial restore', async () => {
		await track();
		const { notebooks, bucket } = env;
		const before = await version();
		const original = bucket.put.bind(bucket);
		const failure = vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
			if (key.endsWith('/workspace-manifest.json')) throw new Error('upload failed');
			return original(key, ...args);
		});
		await expect(save('B')).rejects.toThrow('upload failed');
		failure.mockRestore();
		expect(await read()).toEqual(encode('A'));
		await expect(notebooks.commitSession(pid, nid, { code: 'new' }, ACTOR)).rejects.toThrow(
			/not captured/,
		);
		await bucket.delete(before.workspaceFile(view));
		await expect(notebooks.duplicateNotebook(pid, nid, ACTOR)).rejects.toThrow(/damaged/);
	});

	it.each(['symlink', 'changed', 'unsafe', 'limit', 'tagged', 'partial'] as const)(
		'fails capture on %s input',
		async (reason) => {
			await track();
			const { notebooks } = env;
			const { instance, fs } = makeFsSandbox({ files: { [view]: 'A' } });
			const list = instance.listFiles.bind(instance);
			let attempts = 0;
			instance.listFiles = async (path, options) => {
				if (reason === 'changed' && ++attempts === 2) fs.set(view, encode('B'));
				if (reason === 'unsafe') fs.set(`${root}/../secret`, encode('secret'));
				if (reason === 'tagged') fs.set(`${root}/CACHEDIR.TAG`, encode(''));
				const result = await list(path, options);
				if (result.success && reason === 'symlink') result.files[0].type = 'symlink';
				if (result.success && reason === 'partial') result.files[0].size++;
				return result;
			};
			const limits = {
				...notebooks.workspace.limits,
				...(reason === 'limit' ? { maxFiles: 2 } : {}),
			};
			await expect(
				captureSupportingFiles(
					instance,
					'/workspace',
					await notebooks.beginSessionCapture(pid, nid),
					limits,
				),
			).rejects.toThrow();
			expect(await read()).toEqual(encode('A'));
		},
	);
});
