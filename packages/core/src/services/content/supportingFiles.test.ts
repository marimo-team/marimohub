import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { NotebookId, ProjectId } from '../../ids';
import { toPublicSource } from '../../schema';
import { workspaceArtifactPaths } from '../../integrations/remoteWorkspace';
import { createServices } from '../index';
import { paths } from '../../paths';
import { ACTOR, setupTestEnv } from '../../testing';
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

	async function track() {
		await env.notebooks.updateNotebook(pid, nid, { versioned_paths: [root] }, ACTOR);
	}

	it('versions empty folder additions once and refuses to drop a folder', async () => {
		await track();
		const initial = (await source()).current_version_id;
		const select = (versioned_paths: string[]) =>
			env.notebooks.updateNotebook(pid, nid, { versioned_paths }, ACTOR);
		await select([root, 'studio']);
		const expanded = (await source()).current_version_id;
		expect(expanded).not.toBe(initial);
		await select(['studio', root]);
		await expect(select([root])).rejects.toThrow('must be retained');
		expect((await source()).current_version_id).toBe(expanded);
		expect(toPublicSource(await source())).toMatchObject({ versioned_paths: [root, 'studio'] });
	});

	it('adopts only eligible files and preserves unpinned files across legacy restores', async () => {
		const { notebooks } = env;
		const legacy = (await source()).current_version_id!;
		expect(await notebooks.workspace.previewVersionedFolder(pid, nid, root)).toEqual({
			versioned_paths: [],
			files: [view],
		});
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
		expect(toPublicSource(await notebooks.getNotebookSource(pid, copy.id))).toMatchObject({
			entry_notebook: 'src/report.py',
			versioned_paths: [root],
		});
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
		await notebooks.updateNotebook(pid, nid, { versioned_paths: ['studio', root] }, ACTOR);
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
			const { instance } = makeFsSandbox({ files: { [view]: 'A' } });
			const supportingFiles = await captureSupportingFiles(
				instance,
				bucket,
				'/workspace',
				token,
				notebooks.workspace.limits,
			);
			await notebooks.commitSession(pid, nid, { code, supportingFiles }, ACTOR, token);
			expect((await version()).workspaceFile(view)).not.toBe(key);
			expect(await read()).toEqual(encode('A'));
		},
	);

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
		const { notebooks, bucket } = env;
		const { instance, fs } = makeFsSandbox({ files: { [view]: 'A', 'tmp/bad\\name': 'ignored' } });
		const token = await notebooks.beginSessionCapture(pid, nid);
		const capture = () =>
			captureSupportingFiles(instance, bucket, '/workspace', token, notebooks.workspace.limits);
		expect(await capture()).toEqual(new Map([[view, encode('A')]]));
		fs.set(`${root}/bad\\name`, encode('B'));
		await expect(capture()).rejects.toThrow(/Unsafe/);
	});

	it('rejects incomplete previews and adoption without hiding any workspace files', async () => {
		const { notebooks, bucket } = env;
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
		await expect(notebooks.workspace.previewVersionedFolder(pid, nid, root)).rejects.toThrow(
			/Invalid workspace listing/,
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
		await notebooks.updateNotebook(pid, id, { versioned_paths: ['studio'] }, ACTOR);
		const before = await notebooks.getNotebookSource(pid, id);
		const commit = (maxFiles: number, maxTotalBytes: number, session?: string) =>
			createServices(bucket, undefined, {
				workspaceLimits: { maxFiles, maxTotalBytes, maxFileBytes: maxTotalBytes },
			}).notebooks.commitSession(
				pid,
				id,
				{ code: 'x', deps: '', supportingFiles: new Map([['studio/a', encode('A')]]), session },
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
			const { notebooks, bucket } = env;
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
					bucket,
					'/workspace',
					await notebooks.beginSessionCapture(pid, nid),
					limits,
				),
			).rejects.toThrow();
			expect(await read()).toEqual(encode('A'));
		},
	);
});
