import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { NotebookId, ProjectId } from '../../ids';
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
			['tmp/.venv'],
			['__marimo__'],
			['/absolute'],
		].map((roots) => ({ roots })),
	)('rejects $roots', ({ roots }) => expect(() => validateRoots(roots, 'src/report.py')).toThrow());

	async function track() {
		await env.notebooks.updateNotebook(pid, nid, { versioned_paths: [root] }, ACTOR);
	}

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
		expect(await notebooks.getNotebookSource(pid, copy.id)).toMatchObject({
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
