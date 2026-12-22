import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	MAX_WORKSPACE_BYTES,
	MAX_WORKSPACE_FILE_BYTES,
	MAX_WORKSPACE_FILES,
} from '../../constants';
import { ConflictError, ForbiddenError, ResourceExhaustedError } from '../../errors';
import { NotebookId, ProjectId, VersionId } from '../../ids';
import type { UserId } from '../../ids';
import { paths } from '../../paths';
import { WorkspaceMutationClaimSchema } from '../../schema';
import type { Source } from '../../schema';
import { fakeNotebookDetail, makeWorkspaceService, MemoryBucket } from '../../testing';
import type { FakeWorkspaceOwner } from '../../testing';
import {
	WORKSPACE_DIRECTORY_MARKER,
	WORKSPACE_FILE_BYTES_CEILING,
	WORKSPACE_LIMITS,
	workspaceDirectoryMarkerPath,
} from '../../integrations/remoteWorkspace';
import { createServices } from '../index';
import {
	MAX_WORKSPACE_SEARCH_RESULTS,
	WORKSPACE_MUTATION_HEARTBEAT_EVERY,
} from './NotebookWorkspaceService';
import type { NotebookWorkspaceService } from './NotebookWorkspaceService';

const PROJECT_ID = ProjectId.create();
const NOTEBOOK_ID = NotebookId.create();
const ACTOR = 'user-1' as UserId;
const CLAIM_KEY = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceMutationClaim;
const encode = (value: string) => new TextEncoder().encode(value);
const GIT_SOURCE: Source = {
	schema_version: 1,
	type: 'git',
	provider: 'github',
	repo: 'org/repo',
	branch: 'main',
	root_path: '',
	entry_notebook: 'app.py',
	sync_mode: 'push',
	current_version_id: null,
	commit: null,
	last_synced_at: null,
};

class DeleteFailingBucket extends MemoryBucket {
	failDeleteKey: string | null = null;

	override async delete(key: string | string[]): Promise<void> {
		if (typeof key === 'string' && key === this.failDeleteKey) {
			this.failDeleteKey = null;
			throw new Error('delete failed');
		}
		return super.delete(key);
	}
}

class PutFailingBucket extends MemoryBucket {
	failPutKey: string | null = null;

	override async put(...args: Parameters<MemoryBucket['put']>) {
		if (args[0] === this.failPutKey) throw new Error('put failed');
		return super.put(...args);
	}
}

/** Records every lease write and lets a test hijack the lease mid-mutation. */
class ClaimObservingBucket extends MemoryBucket {
	claimWrites: string[] = [];
	stealClaimAfterPuts: number | null = null;
	/** Objects the intruder writes right after taking the lease. */
	intruderWrites: [key: string, value: string][] = [];
	targetPuts = 0;

	override async put(...args: Parameters<MemoryBucket['put']>) {
		const [key, value] = args;
		if (key === CLAIM_KEY) {
			this.claimWrites.push(typeof value === 'string' ? value : new TextDecoder().decode(value));
		} else {
			this.targetPuts++;
			vi.setSystemTime(Date.now() + 1_000);
			if (this.stealClaimAfterPuts !== null && this.targetPuts === this.stealClaimAfterPuts) {
				await super.put(
					CLAIM_KEY,
					JSON.stringify({
						holder: 'intruder',
						expires_at: new Date(Date.now() + 60_000).toISOString(),
					}),
				);
				for (const [intruderKey, intruderValue] of this.intruderWrites) {
					await super.put(intruderKey, intruderValue);
				}
			}
		}
		return super.put(...args);
	}
}

async function readClaim(bucket: MemoryBucket) {
	return WorkspaceMutationClaimSchema.parse(await (await bucket.get(CLAIM_KEY))?.json());
}

describe('NotebookWorkspaceService', () => {
	let bucket: MemoryBucket;
	let owner: FakeWorkspaceOwner;
	let service: NotebookWorkspaceService;

	beforeEach(() => {
		bucket = new MemoryBucket();
		({ service, owner } = makeWorkspaceService(bucket));
	});

	it('plans replacements using the final size, freeing space before growing files', async () => {
		const { service } = makeWorkspaceService(bucket, undefined, {
			maxFileBytes: 8,
			maxTotalBytes: 9,
			maxFiles: 2,
		});
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		await bucket.put(nb.workspaceFile('a'), 'a');
		await bucket.put(nb.workspaceFile('b'), '12345678');
		const grow = new File(['12345678'], 'a');
		const shrink = new File(['b'], 'b');
		const plan = (...files: File[]) => service.planUploads(PROJECT_ID, NOTEBOOK_ID, files);
		expect((await plan(grow, shrink)).map((file) => file.name)).toEqual(['b', 'a']);
		await expect(plan(grow, new File(['bb'], 'b'))).rejects.toThrow('exceeds 9 bytes');
		await expect(plan(shrink, new File([], 'c'))).rejects.toThrow('exceeds 2 files');
		await expect(plan(new File([], 'a/data'))).rejects.toThrow(ConflictError);
	});

	it('rejects file and directory conflicts, including an empty directory marker', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('data')), '');
		const plan = (...paths: string[]) =>
			service.planUploads(
				PROJECT_ID,
				NOTEBOOK_ID,
				paths.map((path) => new File([], path)),
			);
		await expect(plan('data')).rejects.toThrow(ConflictError);
		await expect(plan('other/a.csv', 'other')).rejects.toThrow(ConflictError);
		await expect(plan('a', 'a')).rejects.toThrow(ConflictError);
	});

	it('validates source text but does not buffer data files when planning uploads', async () => {
		const binary = new Uint8Array([0xc3, 0x28]);
		const data = new File([binary], 'data.bin');
		const read = vi.spyOn(data, 'arrayBuffer');
		await expect(
			service.planUploads(PROJECT_ID, NOTEBOOK_ID, [data, new File([binary], 'notebook.py')]),
		).rejects.toThrow('UTF-8');
		expect(read).not.toHaveBeenCalled();
	});

	it('stops listing at the result limit but follows cursors for rare matches', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		const files = Array.from(
			{ length: MAX_WORKSPACE_SEARCH_RESULTS + 5 },
			(_, i) => `file-${String(i).padStart(3, '0')}.csv`,
		);
		for (const file of files) await bucket.put(nb.workspaceFile(file), 'x');
		const list = bucket.list.bind(bucket);
		const pages = vi
			.spyOn(bucket, 'list')
			.mockImplementation((options) => list({ ...options, limit: 101 }));
		const matches = await service.search(PROJECT_ID, NOTEBOOK_ID, '.csv');
		expect(matches.map((item) => item.path)).toEqual(files.slice(0, MAX_WORKSPACE_SEARCH_RESULTS));
		expect(pages).toHaveBeenCalledTimes(2);
		pages.mockClear();
		const last = files.at(-1)!;
		expect(await service.search(PROJECT_ID, NOTEBOOK_ID, last)).toMatchObject([{ path: last }]);
		expect(pages).toHaveBeenCalledTimes(3);
	});

	it('keeps published files and their parent directories distinct even without workspace mirrors', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		const id = VersionId.create();
		const upload = await service.startUpload(
			PROJECT_ID,
			NOTEBOOK_ID,
			{ path: 'src', size: 0 },
			ACTOR,
		);
		owner.detail = fakeNotebookDetail({
			schema_version: 1,
			type: 'local',
			entry_notebook: 'src/main.py',
			current_version_id: id,
			publication: { generation: crypto.randomUUID(), versions: [] },
		});
		await bucket.put(nb.version(id).code, 'print(1)');
		await bucket.put(nb.version(id).deps, '');
		for (const path of ['src', 'src/main.py/data', 'pyproject.toml/data']) {
			await expect(
				service.planUploads(PROJECT_ID, NOTEBOOK_ID, [new File([], path)]),
			).rejects.toThrow(ConflictError);
			await expect(
				service.write(PROJECT_ID, NOTEBOOK_ID, path, encode('x'), ACTOR),
			).rejects.toThrow(ConflictError);
		}
		await expect(service.completeUpload(PROJECT_ID, NOTEBOOK_ID, upload.id, ACTOR)).rejects.toThrow(
			ConflictError,
		);
		await expect(
			service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'src/main.py/folder'),
		).rejects.toThrow(ConflictError);
		await expect(
			service.copy(PROJECT_ID, NOTEBOOK_ID, 'src/main.py', 'pyproject.toml/copy'),
		).rejects.toThrow(ConflictError);
		expect((await bucket.list({ prefix: nb.workspacePrefix })).objects).toEqual([]);
	});

	it('can stat the listed parent of a published entry without a workspace mirror', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		const id = VersionId.create();
		owner.detail = fakeNotebookDetail({
			schema_version: 1,
			type: 'local',
			entry_notebook: 'src/main.py',
			current_version_id: id,
			publication: { generation: crypto.randomUUID(), versions: [{ version_id: id }] },
		});
		await bucket.put(nb.version(id).code, 'print(1)');
		await bucket.put(nb.version(id).deps, '');
		const { items } = await service.list(PROJECT_ID, NOTEBOOK_ID);
		const directory = { kind: 'directory', path: 'src' };
		expect(items).toContainEqual(expect.objectContaining(directory));
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'src')).resolves.toMatchObject(directory);
	});

	it('counts published sizes once across pages with a stale mirror and a missing mirror', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		const id = VersionId.create();
		const published = makeWorkspaceService(
			bucket,
			{
				schema_version: 1,
				type: 'local',
				current_version_id: id,
				publication: { generation: crypto.randomUUID(), versions: [] },
			},
			{ maxFiles: 4, maxFileBytes: 7, maxTotalBytes: 7 },
		).service;
		await bucket.put(nb.version(id).code, 'abc');
		await bucket.put(nb.version(id).deps, 'de');
		await bucket.put(nb.workspaceFile('notebook.py'), 'stale mirror');
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('data')), '');
		await bucket.put(nb.workspaceFile('other.py'), 'f');
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, 'list').mockImplementation((options) => list({ ...options, limit: 1 }));
		const head = vi.spyOn(bucket, 'head');
		expect(await published.search(PROJECT_ID, NOTEBOOK_ID, '.py')).toMatchObject([
			{ path: 'notebook.py', size: 3 },
			{ path: 'other.py', size: 1 },
		]);
		expect(head.mock.calls.filter(([key]) => key === nb.version(id).code)).toHaveLength(1);
		const write = (text: string) =>
			published.write(PROJECT_ID, NOTEBOOK_ID, 'new.txt', encode(text), ACTOR);
		await write('g');
		await expect(write('gh')).rejects.toThrow('Workspace exceeds 7 bytes');
	});

	it('lists files and synthetic directories without exposing directory markers', async () => {
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		await bucket.put(nb.workspaceFile('notebook.py'), 'print(1)');
		await bucket.put(nb.workspaceFile('data/cars.csv'), 'a,b');
		await service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'empty');

		const root = await service.list(PROJECT_ID, NOTEBOOK_ID);
		expect(root.items.map((item) => [item.path, item.kind])).toEqual([
			['notebook.py', 'file'],
			['data', 'directory'],
			['empty', 'directory'],
		]);
		expect((await service.list(PROJECT_ID, NOTEBOOK_ID, 'data')).items[0]?.path).toBe(
			'data/cars.csv',
		);
		expect((await service.search(PROJECT_ID, NOTEBOOK_ID, 'empty'))[0]).toMatchObject({
			path: 'empty',
			kind: 'directory',
		});
		const keys = (await bucket.list({ prefix: nb.workspacePrefix })).objects.map(
			(object) => object.key,
		);
		expect(keys).toContain(nb.workspaceFile(`empty/${WORKSPACE_DIRECTORY_MARKER}`));
		expect(keys.every((key) => !key.endsWith('/'))).toBe(true);
		expect((await service.list(PROJECT_ID, NOTEBOOK_ID, 'empty')).items).toEqual([]);
	});

	it('rejects direct access to internal directory marker paths', async () => {
		for (const path of [WORKSPACE_DIRECTORY_MARKER, `data/${WORKSPACE_DIRECTORY_MARKER}`]) {
			await expect(service.read(PROJECT_ID, NOTEBOOK_ID, path)).rejects.toThrow('Reserved');
			await expect(
				service.write(PROJECT_ID, NOTEBOOK_ID, path, encode('poison'), ACTOR),
			).rejects.toThrow('Reserved');
		}
	});

	it('writes, copies, moves, searches, and recursively deletes auxiliary files', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'data/a.txt', encode('hello'), ACTOR, true);
		await service.copy(PROJECT_ID, NOTEBOOK_ID, 'data', 'copy');
		await service.move(PROJECT_ID, NOTEBOOK_ID, 'copy/a.txt', 'copy/b.txt');

		expect(
			new TextDecoder().decode((await service.read(PROJECT_ID, NOTEBOOK_ID, 'copy/b.txt')).bytes),
		).toBe('hello');
		expect(
			(await service.search(PROJECT_ID, NOTEBOOK_ID, 'b.txt')).map((item) => item.path),
		).toEqual(['copy/b.txt']);

		await service.delete(PROJECT_ID, NOTEBOOK_ID, 'copy');
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'copy')).rejects.toThrow('not found');
	});

	it('reads, edits, uploads, and deletes files in the moved workspace generation', async () => {
		const { projects, notebooks, catalog, moves } = createServices(bucket);
		await catalog.initialize(ACTOR);
		const from = await projects.createProject({ name: 'Source', description: '' }, ACTOR);
		const to = await projects.createProject({ name: 'Destination', description: '' }, ACTOR);
		const notebook = await notebooks.createNotebook(
			from.id,
			{
				title: 'Moved notebook',
				description: '',
				code: 'print(1)',
				workspaceFiles: [{ path: 'data/values.csv', bytes: encode('original') }],
			},
			ACTOR,
		);
		const nid = notebook.id;
		await moves.move({
			source: from.id,
			destination: to.id,
			notebookId: nid,
			actor: ACTOR,
			expectedVersion: notebook.updated_at,
			authorize: async () => {},
		});
		const legacy = paths.project(to.id).notebook(nid);
		await bucket.put(legacy.workspaceFile('data/values.csv'), 'obsolete');
		await bucket.put(legacy.workspaceFile('data/deleted.csv'), 'obsolete');

		const workspace = notebooks.workspace;
		expect((await workspace.list(to.id, nid, 'data')).items.map((item) => item.path)).toEqual([
			'data/values.csv',
		]);
		expect((await workspace.read(to.id, nid, 'data/values.csv')).bytes).toEqual(encode('original'));
		await workspace.write(to.id, nid, 'data/values.csv', encode('edited'), ACTOR);
		await workspace.copy(to.id, nid, 'data', 'copy');
		expect((await workspace.read(to.id, nid, 'copy/values.csv')).bytes).toEqual(encode('edited'));
		expect(await workspace.search(to.id, nid, 'deleted.csv')).toEqual([]);
		await workspace.delete(to.id, nid, 'data');
		await expect(workspace.stat(to.id, nid, 'data')).rejects.toThrow('not found');

		const upload = await workspace.startUpload(to.id, nid, { path: 'upload.txt', size: 3 }, ACTOR);
		await workspace.putUploadPart(to.id, nid, upload.id, 1, encode('new'), ACTOR);
		await workspace.completeUpload(to.id, nid, upload.id, ACTOR);
		expect((await workspace.read(to.id, nid, 'upload.txt')).bytes).toEqual(encode('new'));
		expect(await bucket.head(legacy.workspaceFile('upload.txt'))).toBeNull();
		expect(await (await bucket.get(legacy.workspaceFile('data/values.csv')))!.text()).toBe(
			'obsolete',
		);
	});

	describe('published local source files', () => {
		async function setup() {
			const { catalog, projects, notebooks } = createServices(bucket, undefined, {
				workspaceLimits: { maxFiles: 10, maxFileBytes: 10, maxTotalBytes: 10 },
			});
			await catalog.initialize(ACTOR);
			const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
			const notebook = await notebooks.createNotebook(
				project.id,
				{ title: 'N', description: '', code: 'x' },
				ACTOR,
			);
			return { pid: project.id, nid: notebook.id, notebooks, workspace: notebooks.workspace };
		}

		it('lists the remaining published files without restarting storage pagination', async () => {
			const { workspace, pid, nid } = await setup();
			let page = await workspace.list(pid, nid, '', undefined, 1);
			while (page.items.length === 0 && page.cursor)
				page = await workspace.list(pid, nid, '', page.cursor, 1);
			expect(page.items).toMatchObject([{ path: 'notebook.py' }]);
			expect(page.cursor).toBeDefined();
			const list = vi.spyOn(bucket, 'list');
			const last = await workspace.list(pid, nid, '', page.cursor, 1);
			expect(last.items).toMatchObject([{ path: 'pyproject.toml' }]);
			expect(last.cursor).toBeUndefined();
			expect(list).not.toHaveBeenCalled();
		});

		it('copies the current contents of an edited notebook source file', async () => {
			const { workspace, pid, nid } = await setup();
			await workspace.write(pid, nid, 'notebook.py', encode('edit'), ACTOR);
			const source = await workspace.read(pid, nid, 'notebook.py');

			await workspace.copy(pid, nid, 'notebook.py', 'backup.py');

			expect((await workspace.read(pid, nid, 'backup.py')).bytes).toEqual(source.bytes);
		});

		it.each([false, true])(
			'reserves the published session when admitting files (mirror: %s)',
			async (mirror) => {
				const { notebooks, workspace, pid, nid } = await setup();
				await notebooks.commitSession(pid, nid, { code: 'x', deps: '', session: '1234' }, ACTOR);
				if (mirror)
					await bucket.put(
						paths.project(pid).notebook(nid).workspaceFile('__marimo__/session/notebook.py.json'),
						'1',
					);
				await expect(
					workspace.planUploads(pid, nid, [new File(['123456'], 'data')]),
				).rejects.toThrow('exceeds 10 bytes');
				await expect(workspace.write(pid, nid, 'data', encode('123456'), ACTOR)).rejects.toThrow(
					'exceeds 10 bytes',
				);
				await expect(workspace.write(pid, nid, '__marimo__', encode('x'), ACTOR)).rejects.toThrow(
					ConflictError,
				);
				const path = '__marimo__/session/notebook.py.json';
				await expect(workspace.createDirectory(pid, nid, path)).rejects.toThrow(ConflictError);
				await workspace.write(pid, nid, path, encode('1'), ACTOR);
				await workspace.write(pid, nid, 'data', encode('12345'), ACTOR);
				expect((await workspace.read(pid, nid, 'data')).bytes).toEqual(encode('12345'));
			},
		);

		it('counts the published source size when admitting a completed upload', async () => {
			const { workspace, pid, nid } = await setup();
			await workspace.write(pid, nid, 'notebook.py', encode('12345678'), ACTOR);
			const upload = await workspace.startUpload(pid, nid, { path: 'data.txt', size: 3 }, ACTOR);
			await workspace.putUploadPart(pid, nid, upload.id, 1, encode('abc'), ACTOR);

			await expect(workspace.completeUpload(pid, nid, upload.id, ACTOR)).rejects.toThrow(
				ResourceExhaustedError,
			);
		});
	});

	it('keeps whitespace-containing paths distinct from protected source paths', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'notebook.py', encode('source'), ACTOR);
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'notebook.py ', encode('auxiliary'), ACTOR, true);

		expect(
			new TextDecoder().decode((await service.read(PROJECT_ID, NOTEBOOK_ID, 'notebook.py ')).bytes),
		).toBe('auxiliary');
		expect(
			new TextDecoder().decode((await service.read(PROJECT_ID, NOTEBOOK_ID, 'notebook.py')).bytes),
		).toBe('source');

		await service.delete(PROJECT_ID, NOTEBOOK_ID, 'notebook.py ');
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'notebook.py')).toBeDefined();
	});

	it('routes source edits through the owner and protects their anchor paths', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'notebook.py', encode('print(2)'), ACTOR);
		expect(owner.saved).toEqual([
			{
				projectId: PROJECT_ID,
				notebookId: NOTEBOOK_ID,
				path: 'notebook.py',
				content: 'print(2)',
				actor: ACTOR,
			},
		]);
		await expect(service.move(PROJECT_ID, NOTEBOOK_ID, 'notebook.py', 'main.py')).rejects.toThrow(
			ForbiddenError,
		);
		await expect(service.delete(PROJECT_ID, NOTEBOOK_ID, 'pyproject.toml')).rejects.toThrow(
			ForbiddenError,
		);
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'replacement.toml', encode('x = 1'), ACTOR, true);
		await expect(
			service.move(PROJECT_ID, NOTEBOOK_ID, 'replacement.toml', '/pyproject.toml'),
		).rejects.toThrow(ForbiddenError);
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'replacement.toml')).toBeDefined();
	});

	it('protects only root anchors and permits copying them', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'notebook.py', encode('print(1)'), ACTOR);
		await service.write(
			PROJECT_ID,
			NOTEBOOK_ID,
			'nested/notebook.py',
			encode('print(2)'),
			ACTOR,
			true,
		);

		await expect(
			service.copy(PROJECT_ID, NOTEBOOK_ID, 'notebook.py', 'backup.py'),
		).resolves.toEqual(expect.objectContaining({ path: 'backup.py' }));
		await expect(
			service.move(PROJECT_ID, NOTEBOOK_ID, 'nested/notebook.py', 'nested/main.py'),
		).resolves.toEqual(expect.objectContaining({ path: 'nested/main.py' }));
		await service.delete(PROJECT_ID, NOTEBOOK_ID, 'nested/main.py');
	});

	it('refuses protected root anchors as copy and directory targets', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'backup.py', encode('print(1)'), ACTOR, true);
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'deps.toml', encode('x = 1'), ACTOR, true);

		await expect(service.copy(PROJECT_ID, NOTEBOOK_ID, 'backup.py', 'notebook.py')).rejects.toThrow(
			ForbiddenError,
		);
		await expect(
			service.copy(PROJECT_ID, NOTEBOOK_ID, 'deps.toml', '/pyproject.toml'),
		).rejects.toThrow(ForbiddenError);
		await expect(
			service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'pyproject.toml'),
		).rejects.toThrow(ForbiddenError);
		await expect(service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'notebook.py')).rejects.toThrow(
			ForbiddenError,
		);
		expect(owner.saved).toEqual([]);
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'notebook.py')).rejects.toThrow('not found');
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'pyproject.toml')).rejects.toThrow(
			'not found',
		);

		await expect(
			service.copy(PROJECT_ID, NOTEBOOK_ID, 'backup.py', 'nested/notebook.py'),
		).resolves.toEqual(expect.objectContaining({ path: 'nested/notebook.py' }));
		await expect(
			service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'tools/pyproject.toml'),
		).resolves.toEqual(expect.objectContaining({ kind: 'directory' }));
	});

	it('serves the current git version but rejects every mutation', async () => {
		const versionId = VersionId.create();
		owner.detail = fakeNotebookDetail({
			...GIT_SOURCE,
			current_version_id: versionId,
			commit: 'abc',
			last_synced_at: new Date().toISOString(),
		});
		const version = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).version(versionId);
		await bucket.put(version.workspaceFile('app.py'), 'print(1)');

		expect((await service.list(PROJECT_ID, NOTEBOOK_ID)).items[0]?.path).toBe('app.py');
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'app.py', encode('print(2)'), ACTOR),
		).rejects.toThrow('read-only');
	});

	it('treats an unsynced git workspace as empty', async () => {
		owner.detail = fakeNotebookDetail(GIT_SOURCE);

		expect(await service.list(PROJECT_ID, NOTEBOOK_ID)).toEqual({ items: [] });
		expect(await service.search(PROJECT_ID, NOTEBOOK_ID, 'app')).toEqual([]);
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'app.py')).rejects.toThrow('not found');
		await expect(service.read(PROJECT_ID, NOTEBOOK_ID, 'app.py')).rejects.toThrow('not found');
	});

	it('rejects traversal paths', async () => {
		for (const path of ['../secret', '/data/../../secret', '//server/share', 'data/a\0b']) {
			await expect(service.read(PROJECT_ID, NOTEBOOK_ID, path)).rejects.toThrow(
				'Invalid workspace file path',
			);
		}
	});

	it('paginates directory entries and rejects create and copy collisions', async () => {
		for (const name of ['a.txt', 'b.txt', 'c.txt']) {
			await service.write(PROJECT_ID, NOTEBOOK_ID, name, encode(name), ACTOR, true);
		}

		const first = await service.list(PROJECT_ID, NOTEBOOK_ID, '/', undefined, 2);
		expect(first.items.map((item) => item.name)).toEqual(['a.txt', 'b.txt']);
		expect(first.cursor).toBeTruthy();
		expect(
			(await service.list(PROJECT_ID, NOTEBOOK_ID, '/', first.cursor, 2)).items.map(
				(item) => item.name,
			),
		).toEqual(['c.txt']);
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'a.txt', encode('again'), ACTOR, true),
		).rejects.toThrow('already exists');
		await expect(service.copy(PROJECT_ID, NOTEBOOK_ID, 'a.txt', 'b.txt')).rejects.toThrow(
			'already exists',
		);
	});

	it('rejects file-directory collisions and files below non-directories', async () => {
		await service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'data');
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'data', encode('file'), ACTOR, true),
		).rejects.toThrow('already exists');

		await service.write(PROJECT_ID, NOTEBOOK_ID, 'archive', encode('file'), ACTOR, true);
		await expect(service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'archive')).rejects.toThrow(
			'already exists',
		);
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'archive/nested.txt', encode('x'), ACTOR, true),
		).rejects.toThrow('not a directory');
		await expect(
			service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'archive/nested'),
		).rejects.toThrow('not a directory');
	});

	it('serializes file-directory collisions across service instances', async () => {
		const other = makeWorkspaceService(bucket).service;

		const results = await Promise.allSettled([
			service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'shared'),
			other.write(PROJECT_ID, NOTEBOOK_ID, 'shared', encode('file'), ACTOR, true),
		]);

		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		const fileExists = (await bucket.get(nb.workspaceFile('shared'))) !== null;
		const markerExists =
			(await bucket.get(nb.workspaceFile(workspaceDirectoryMarkerPath('shared')))) !== null;
		expect(fileExists).not.toBe(markerExists);
	});

	it.each([
		[
			'an expired lease',
			() => ({ holder: 'stale', expires_at: new Date(Date.now() - 1).toISOString() }),
		],
		['a legacy expired lease', () => ({ holder: `${VersionId.create()}:${Date.now() - 1}` })],
		['a legacy lease without a readable expiry', () => ({ holder: 'legacy-without-expiry' })],
		['a corrupt body', () => ({ unexpected: true })],
	])('recovers a workspace whose previous mutation claim is %s', async (_label, body) => {
		await bucket.put(CLAIM_KEY, JSON.stringify(body()));

		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'recovered.txt', encode('ok'), ACTOR, true),
		).resolves.toEqual(expect.objectContaining({ path: 'recovered.txt' }));
		expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
	});

	it.each([
		[
			'a live lease',
			() => ({ holder: 'busy', expires_at: new Date(Date.now() + 60_000).toISOString() }),
		],
		['a live legacy lease', () => ({ holder: `${VersionId.create()}:${Date.now() + 60_000}` })],
	])('waits on %s and then gives up with a conflict', async (_label, body) => {
		vi.useFakeTimers();
		try {
			const claim = body();
			await bucket.put(CLAIM_KEY, JSON.stringify(claim));
			const outcome = service
				.write(PROJECT_ID, NOTEBOOK_ID, 'blocked.txt', encode('no'), ACTOR, true)
				.then(
					() => 'written',
					(error: unknown) => error,
				);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(await outcome).toBeInstanceOf(ConflictError);
			expect(await (await bucket.get(CLAIM_KEY))!.json()).toEqual(claim);
			await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'blocked.txt')).rejects.toThrow(
				'not found',
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('re-checks mutability once the lease is held and releases it on rejection', async () => {
		const assertMutable = vi.fn(async () => {
			expect((await readClaim(bucket)).holder).not.toBeNull();
			throw new ConflictError('session started');
		});

		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'late.txt', encode('x'), ACTOR, true, {
				assertMutable,
			}),
		).rejects.toThrow('session started');
		expect(assertMutable).toHaveBeenCalledOnce();
		expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'late.txt')).rejects.toThrow('not found');
	});

	it.each([false, true])(
		'renews before mutation only after a mutability check (check: %s)',
		async (check) => {
			const put = vi.spyOn(bucket, 'put');
			const assertMutable = check ? vi.fn(async () => {}) : undefined;
			await service.withMutation(PROJECT_ID, NOTEBOOK_ID, { assertMutable }, async () => {
				expect(put.mock.calls.filter(([key]) => key === CLAIM_KEY)).toHaveLength(check ? 2 : 1);
				expect((await readClaim(bucket)).holder).not.toBeNull();
			});
			if (assertMutable) expect(assertMutable).toHaveBeenCalledOnce();
			expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
		},
	);

	it('threads the lease ETag through heartbeat and release', async () => {
		const get = vi.spyOn(bucket, 'get');
		await service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async (lease) => {
			await lease.heartbeat();
		});
		expect(get.mock.calls.filter(([key]) => key === CLAIM_KEY)).toHaveLength(1);
		expect((await readClaim(bucket)).holder).toBeNull();
	});

	it('defers release while a concurrent acquirer waits for its CAS', async () => {
		const release = Promise.withResolvers<void>();
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (
				key === CLAIM_KEY &&
				WorkspaceMutationClaimSchema.parse(JSON.parse(String(value))).holder === null
			)
				await release.promise;
			return put(key, value, options);
		});
		let pendingRelease: Promise<void> | undefined;
		expect(
			await service.withMutation(
				PROJECT_ID,
				NOTEBOOK_ID,
				{
					deferRelease: (pending) => {
						pendingRelease = pending;
					},
				},
				async () => 'published',
			),
		).toBe('published');
		expect((await readClaim(bucket)).holder).not.toBeNull();
		const mutation = vi.fn(async () => 'next');
		const next = service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, mutation);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(mutation).not.toHaveBeenCalled();
		release.resolve();
		await pendingRelease;
		expect(await next).toBe('next');
		expect((await readClaim(bucket)).holder).toBeNull();
	});

	it('renews with a stale ETag after the same holder updates its claim', async () => {
		await service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async (lease) => {
			const acquired = await readClaim(bucket);
			const staleExpiresAt = new Date(Date.now() + 60_000).toISOString();
			await bucket.put(CLAIM_KEY, JSON.stringify({ ...acquired, expires_at: staleExpiresAt }));
			const get = vi.spyOn(bucket, 'get');
			await lease.heartbeat();
			expect(get.mock.calls.filter(([key]) => key === CLAIM_KEY)).toHaveLength(1);
			const renewed = await readClaim(bucket);
			expect(renewed.holder).toBe(acquired.holder);
			expect(Date.parse(renewed.expires_at!)).toBeGreaterThan(Date.parse(staleExpiresAt));
		});
		expect((await readClaim(bucket)).holder).toBeNull();
	});

	it('does not release a successor after its deferred release loses the ETag race', async () => {
		const release = Promise.withResolvers<void>();
		const releasing = Promise.withResolvers<void>();
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (
				key === CLAIM_KEY &&
				WorkspaceMutationClaimSchema.parse(JSON.parse(String(value))).holder === null
			) {
				releasing.resolve();
				await release.promise;
			}
			return put(key, value, options);
		});
		let pendingRelease: Promise<void> | undefined;
		await service.withMutation(
			PROJECT_ID,
			NOTEBOOK_ID,
			{
				deferRelease: (pending) => {
					pendingRelease = pending;
				},
			},
			async (lease) => {
				await lease.heartbeat();
			},
		);
		await releasing.promise;
		const successor = {
			holder: VersionId.create(),
			expires_at: new Date(Date.now() + 60_000).toISOString(),
		};
		try {
			await put(CLAIM_KEY, JSON.stringify(successor));
		} finally {
			release.resolve();
		}
		await pendingRelease;
		expect(await readClaim(bucket)).toEqual(successor);
	});

	it('releases a fresh lease after mutation failure and allows a retry', async () => {
		await expect(
			service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async () => {
				throw new Error('mutation failed');
			}),
		).rejects.toThrow('mutation failed');
		expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
		await expect(
			service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async () => 'retried'),
		).resolves.toBe('retried');
	});

	it('renews the lease while the session check waits', async () => {
		vi.useFakeTimers();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const mutation = vi.fn(async () => {});
			const work = service.withMutation(
				PROJECT_ID,
				NOTEBOOK_ID,
				{
					assertMutable: async () => {
						entered.resolve();
						await release.promise;
					},
				},
				mutation,
			);
			await entered.promise;
			const acquired = await readClaim(bucket);
			await vi.advanceTimersByTimeAsync(3 * 60_000);
			const renewed = await readClaim(bucket);
			expect(renewed.holder).toBe(acquired.holder);
			expect(Date.parse(renewed.expires_at!)).toBeGreaterThan(Date.now());
			release.resolve();
			await work;
			expect(mutation).toHaveBeenCalledOnce();
			expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
		} finally {
			release.resolve();
			vi.useRealTimers();
		}
	});

	it('shares a pending heartbeat and refuses further renewals after it fails', async () => {
		await expect(
			service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async (lease) => {
				const renewal = Promise.withResolvers<never>();
				const put = vi.spyOn(bucket, 'put').mockImplementationOnce(() => renewal.promise);
				try {
					const first = lease.heartbeat();
					const second = lease.heartbeat();
					const outcomes = Promise.allSettled([first, second]);
					renewal.reject(new Error('renewal failed'));
					expect(await outcomes).toEqual([
						{ status: 'rejected', reason: expect.objectContaining({ message: 'renewal failed' }) },
						{ status: 'rejected', reason: expect.objectContaining({ message: 'renewal failed' }) },
					]);
					await expect(lease.heartbeat()).rejects.toThrow('Workspace mutation lease was lost');
					expect(put).toHaveBeenCalledOnce();
				} finally {
					put.mockRestore();
				}
			}),
		).rejects.toThrow('Workspace mutation lease was lost');
		expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
	});

	it('reports a renewal failure that arrives while the completed mutation is cleaning up', async () => {
		vi.useFakeTimers();
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const renewal = Promise.withResolvers<never>();
		const work = service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async () => {
			entered.resolve();
			await finish.promise;
			return 'completed';
		});
		const rejected = expect(work).rejects.toThrow('Workspace mutation lease was lost');
		await entered.promise;
		const put = vi.spyOn(bucket, 'put').mockImplementationOnce(() => renewal.promise);
		try {
			await vi.advanceTimersByTimeAsync(40_000);
			expect(put).toHaveBeenCalledOnce();
			finish.resolve();
			await vi.advanceTimersByTimeAsync(0);
			renewal.reject(new Error('renewal write failed'));
			await rejected;
			expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
			expect(vi.getTimerCount()).toBe(0);
			await expect(
				service.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async () => 'retry'),
			).resolves.toBe('retry');
		} finally {
			finish.resolve();
			renewal.reject(new Error('test cleanup'));
			put.mockRestore();
			vi.useRealTimers();
		}
	});

	it('does not run a mutation after its session check outlives a stolen lease', async () => {
		vi.useFakeTimers();
		try {
			const other = makeWorkspaceService(bucket).service;
			const mutation = vi.fn(async () => {});
			await expect(
				service.withMutation(
					PROJECT_ID,
					NOTEBOOK_ID,
					{
						assertMutable: async () => {
							vi.setSystemTime(Date.now() + 3 * 60_000);
							await other.withMutation(PROJECT_ID, NOTEBOOK_ID, {}, async () => {});
						},
					},
					mutation,
				),
			).rejects.toThrow('Workspace mutation lease was lost');
			expect(mutation).not.toHaveBeenCalled();
			expect(await readClaim(bucket)).toEqual({ holder: null, expires_at: null });
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['copy', 'createDirectory'] as const)(
		'does not create children below a file written by a new lease holder during %s',
		async (operation) => {
			vi.useFakeTimers();
			try {
				const other = makeWorkspaceService(bucket).service;
				const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
				await bucket.put(nb.workspaceFile('source/data'), 'original');
				const prefix = `${nb.workspaceFile('target')}/`;
				const list = bucket.list.bind(bucket);
				const spy = vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
					const page = await list(options);
					if (options?.prefix === prefix) {
						spy.mockRestore();
						vi.setSystemTime(Date.now() + 3 * 60_000);
						await other.write(PROJECT_ID, NOTEBOOK_ID, 'target', encode('new'), ACTOR, true);
					}
					return page;
				});

				const result =
					operation === 'copy'
						? service.copy(PROJECT_ID, NOTEBOOK_ID, 'source', 'target')
						: service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'target');
				await expect.soft(result).rejects.toThrow(ConflictError);
				expect((await bucket.list({ prefix })).objects).toEqual([]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('renews the lease while copying and deleting many objects', async () => {
		vi.useFakeTimers();
		try {
			const observing = new ClaimObservingBucket();
			service = makeWorkspaceService(observing).service;
			const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
			for (let index = 0; index < WORKSPACE_MUTATION_HEARTBEAT_EVERY + 1; index++) {
				await observing.put(nb.workspaceFile(`source/${index}.txt`), 'x');
			}
			observing.claimWrites = [];

			await service.copy(PROJECT_ID, NOTEBOOK_ID, 'source', 'target');
			const claims = observing.claimWrites.map((body) =>
				WorkspaceMutationClaimSchema.parse(JSON.parse(body)),
			);
			expect(claims.map((claim) => claim.holder !== null)).toEqual([true, true, false]);
			const [acquired, renewed] = claims;
			expect(Date.parse(renewed?.expires_at ?? '')).toBeGreaterThan(
				Date.parse(acquired?.expires_at ?? ''),
			);
			expect(renewed?.holder).toBe(acquired?.holder);

			observing.claimWrites = [];
			await service.delete(PROJECT_ID, NOTEBOOK_ID, 'target');
			expect(observing.claimWrites).toHaveLength(4);
			expect((await service.list(PROJECT_ID, NOTEBOOK_ID)).items.map((item) => item.path)).toEqual([
				'source',
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('leaves a partial copy in place when the lease is taken over', async () => {
		vi.useFakeTimers();
		try {
			const observing = new ClaimObservingBucket();
			service = makeWorkspaceService(observing).service;
			const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
			for (let index = 0; index < WORKSPACE_MUTATION_HEARTBEAT_EVERY + 1; index++) {
				await observing.put(nb.workspaceFile(`source/${index}.txt`), 'x');
			}
			observing.targetPuts = 0;
			observing.stealClaimAfterPuts = WORKSPACE_MUTATION_HEARTBEAT_EVERY;
			// The new holder overwrites one key the interrupted copy already wrote
			// and adds one of its own; a blind rollback would delete both.
			observing.intruderWrites = [
				[nb.workspaceFile('target/0.txt'), 'intruder'],
				[nb.workspaceFile('target/own.txt'), 'intruder'],
			];

			const copy = service.copy(PROJECT_ID, NOTEBOOK_ID, 'source', 'target');
			await expect(copy).rejects.toThrow(ConflictError);
			await expect(copy).rejects.toThrow('may be partial');
			expect((await readClaim(observing)).holder).toBe('intruder');
			for (const path of ['target/0.txt', 'target/own.txt']) {
				const { bytes } = await service.read(PROJECT_ID, NOTEBOOK_ID, path);
				expect(new TextDecoder().decode(bytes)).toBe('intruder');
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['file', 'directory'])(
		'keeps new source writes after a lease takeover during a %s move',
		async (kind) => {
			const observing = new ClaimObservingBucket();
			const { service } = makeWorkspaceService(observing);
			const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
			const source = nb.workspaceFile(kind === 'file' ? 'source' : 'source/data');
			await observing.put(source, 'original');
			observing.targetPuts = 0;
			observing.stealClaimAfterPuts = 1;
			observing.intruderWrites = [[source, 'new']];
			await expect(service.move(PROJECT_ID, NOTEBOOK_ID, 'source', 'target')).rejects.toThrow(
				ConflictError,
			);
			expect(await (await observing.get(source))?.text()).toBe('new');
			expect((await readClaim(observing)).holder).toBe('intruder');
		},
	);

	it('does not lose a concurrent child write during a directory move', async () => {
		const other = makeWorkspaceService(bucket).service;
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'source/original.txt', encode('a'), ACTOR, true);

		await Promise.all([
			service.move(PROJECT_ID, NOTEBOOK_ID, 'source', 'target'),
			other.write(PROJECT_ID, NOTEBOOK_ID, 'source/concurrent.txt', encode('b'), ACTOR, true),
		]);

		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'target/original.txt')).toBeDefined();
		const locations = await Promise.all([
			service.read(PROJECT_ID, NOTEBOOK_ID, 'source/concurrent.txt').then(
				() => true,
				() => false,
			),
			service.read(PROJECT_ID, NOTEBOOK_ID, 'target/concurrent.txt').then(
				() => true,
				() => false,
			),
		]);
		expect(locations.filter(Boolean)).toHaveLength(1);
	});

	it('copies explicit empty directories without exposing their markers', async () => {
		await service.createDirectory(PROJECT_ID, NOTEBOOK_ID, 'empty');
		expect(await service.copy(PROJECT_ID, NOTEBOOK_ID, 'empty', 'empty-copy')).toEqual({
			path: 'empty-copy',
			name: 'empty-copy',
			kind: 'directory',
		});
		expect(
			(await service.list(PROJECT_ID, NOTEBOOK_ID)).items.map((item) => item.path).sort(),
		).toEqual(['empty', 'empty-copy'].sort());
		expect((await service.list(PROJECT_ID, NOTEBOOK_ID, 'empty-copy')).items).toEqual([]);
		await expect(service.read(PROJECT_ID, NOTEBOOK_ID, 'empty-copy')).rejects.toThrow('not found');
	});

	it('rejects recursive copies and leaves the source unchanged', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'data/a.txt', encode('a'), ACTOR, true);

		await expect(service.copy(PROJECT_ID, NOTEBOOK_ID, 'data', 'data/copy')).rejects.toThrow(
			'into itself',
		);
		await expect(service.copy(PROJECT_ID, NOTEBOOK_ID, 'data', 'data')).rejects.toThrow(
			'into itself',
		);
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'data/a.txt')).toBeDefined();
	});

	it('deletes an exact directory prefix without touching a similarly named sibling', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'data/a.txt', encode('a'), ACTOR, true);
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'database/b.txt', encode('b'), ACTOR, true);

		await service.delete(PROJECT_ID, NOTEBOOK_ID, 'data');
		await expect(service.read(PROJECT_ID, NOTEBOOK_ID, 'data/a.txt')).rejects.toThrow('not found');
		expect(
			new TextDecoder().decode(
				(await service.read(PROJECT_ID, NOTEBOOK_ID, 'database/b.txt')).bytes,
			),
		).toBe('b');
	});

	it('rolls back partial directory copies when a destination write fails', async () => {
		const failingBucket = new PutFailingBucket();
		service = makeWorkspaceService(failingBucket).service;
		const nb = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID);
		await failingBucket.put(nb.workspaceFile('source/a.txt'), 'a');
		await failingBucket.put(nb.workspaceFile('source/b.txt'), 'b');
		failingBucket.failPutKey = nb.workspaceFile('target/b.txt');

		await expect(service.copy(PROJECT_ID, NOTEBOOK_ID, 'source', 'target')).rejects.toThrow(
			'put failed',
		);
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'source/a.txt')).toBeDefined();
		await expect(service.stat(PROJECT_ID, NOTEBOOK_ID, 'target')).rejects.toThrow('not found');
	});

	describe.each(['notebook.py', 'pyproject.toml'])('UTF-8 writes to %s', (path) => {
		it.each([
			{ name: 'BOM, CRLF, and Unicode', content: '\ufeff# café α 🐍\r\n' },
			{ name: 'plain UTF-8', content: '# café α 🐍\r\n' },
			{ name: 'BOM only', content: '\ufeff' },
			{ name: 'empty source', content: '' },
			{ name: 'repeated and embedded BOMs', content: '\ufeff\ufeff# a\ufeffb\n' },
		])('preserves $name', async ({ content }) => {
			await service.write(PROJECT_ID, NOTEBOOK_ID, path, encode(content), ACTOR);

			expect(owner.saved).toEqual([
				{ projectId: PROJECT_ID, notebookId: NOTEBOOK_ID, path, content, actor: ACTOR },
			]);
			expect((await service.read(PROJECT_ID, NOTEBOOK_ID, path)).bytes).toEqual(encode(content));
		});

		it.each([
			{ name: 'invalid continuation', bytes: [0xc3, 0x28] },
			{ name: 'BOM before invalid continuation', bytes: [0xef, 0xbb, 0xbf, 0xc3, 0x28] },
			{ name: 'truncated BOM', bytes: [0xef, 0xbb] },
		])('rejects $name without changing the file', async ({ bytes }) => {
			const key = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceFile(path);
			await bucket.put(key, 'original');
			await expect(
				service.write(PROJECT_ID, NOTEBOOK_ID, path, Uint8Array.from(bytes), ACTOR),
			).rejects.toThrow('valid UTF-8');
			expect(owner.saved).toEqual([]);
			expect(await (await bucket.get(key))!.bytes()).toEqual(encode('original'));
		});
	});

	it('enforces per-file, total-byte, and file-count limits', async () => {
		await expect(
			service.write(
				PROJECT_ID,
				NOTEBOOK_ID,
				'too-large.bin',
				new Uint8Array(MAX_WORKSPACE_FILE_BYTES + 1),
				ACTOR,
			),
		).rejects.toThrow(`${MAX_WORKSPACE_FILE_BYTES} bytes`);

		const fullFile = new Uint8Array(MAX_WORKSPACE_FILE_BYTES);
		for (let index = 0; index < MAX_WORKSPACE_BYTES / MAX_WORKSPACE_FILE_BYTES; index++) {
			await bucket.put(
				paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceFile(`large-${index}.bin`),
				fullFile,
			);
		}
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'one-too-many.bin', new Uint8Array(1), ACTOR),
		).rejects.toThrow(`${MAX_WORKSPACE_BYTES} bytes`);

		bucket = new MemoryBucket();
		service = makeWorkspaceService(bucket).service;
		const prefix = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspacePrefix;
		await Promise.all(
			Array.from({ length: MAX_WORKSPACE_FILES }, (_, index) =>
				bucket.put(`${prefix}file-${index}.txt`, new Uint8Array()),
			),
		);
		await expect(
			service.write(PROJECT_ID, NOTEBOOK_ID, 'overflow.txt', new Uint8Array(), ACTOR),
		).rejects.toThrow(`${MAX_WORKSPACE_FILES} files`);
	});

	it('preserves the copied destination when a move cannot delete its source', async () => {
		const failingBucket = new DeleteFailingBucket();
		service = makeWorkspaceService(failingBucket).service;
		const sourceKey = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceFile('source.txt');
		await failingBucket.put(sourceKey, 'keep me');
		failingBucket.failDeleteKey = sourceKey;

		await expect(
			service.move(PROJECT_ID, NOTEBOOK_ID, 'source.txt', 'destination.txt'),
		).rejects.toThrow('delete failed');
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'source.txt')).toBeDefined();
		expect(await service.read(PROJECT_ID, NOTEBOOK_ID, 'destination.txt')).toBeDefined();
	});

	it('preserves the destination when a rejected source deletion completes later', async () => {
		const sourceKey = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceFile('source.txt');
		await bucket.put(sourceKey, 'keep me');
		const originalDelete = bucket.delete.bind(bucket);
		let finishRemoteDelete!: () => Promise<void>;
		vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
			if (keys === sourceKey) {
				finishRemoteDelete = () => originalDelete(keys);
				throw new Error('delete response timed out');
			}
			await originalDelete(keys);
		});

		await expect(
			service.move(PROJECT_ID, NOTEBOOK_ID, 'source.txt', 'destination.txt'),
		).rejects.toThrow('delete response timed out');
		expect(await bucket.head(sourceKey)).not.toBeNull();
		await finishRemoteDelete();
		expect(await bucket.head(sourceKey)).toBeNull();
		expect(
			new TextDecoder().decode(
				(await service.read(PROJECT_ID, NOTEBOOK_ID, 'destination.txt')).bytes,
			),
		).toBe('keep me');
	});

	it('preserves every destination file when a directory move only deletes part of its source', async () => {
		const prefix = paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspacePrefix;
		const names = Array.from(
			{ length: WORKSPACE_MUTATION_HEARTBEAT_EVERY + 1 },
			(_, index) => `file-${String(index).padStart(3, '0')}.txt`,
		);
		for (const name of names) await bucket.put(`${prefix}source/${name}`, name);
		const originalDelete = bucket.delete.bind(bucket);
		let sourceBatches = 0;
		vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
			if (
				Array.isArray(keys) &&
				keys.some((key) => key.startsWith(`${prefix}source/`)) &&
				++sourceBatches === 2
			) {
				throw new Error('delete failed');
			}
			await originalDelete(keys);
		});

		await expect(service.move(PROJECT_ID, NOTEBOOK_ID, 'source', 'target')).rejects.toThrow(
			'delete failed',
		);
		expect(await bucket.head(`${prefix}source/${names[0]}`)).toBeNull();
		for (const name of names) {
			expect(await (await bucket.get(`${prefix}target/${name}`))?.text()).toBe(name);
		}
	});

	it('does not report the search root as a result of a scoped search', async () => {
		await service.write(PROJECT_ID, NOTEBOOK_ID, 'data/cars.csv', encode('a,b'), ACTOR);

		const results = await service.search(PROJECT_ID, NOTEBOOK_ID, 'data', 'data');

		expect(results.map((item) => item.path)).toEqual(['data/cars.csv']);
	});
});

describe('configured workspace limits', () => {
	it('rejects unsafe library limits before admitting uploads', () => {
		expect(() =>
			makeWorkspaceService(new MemoryBucket(), undefined, {
				...WORKSPACE_LIMITS,
				maxFileBytes: WORKSPACE_FILE_BYTES_CEILING + 1,
			}),
		).toThrow('Workspace maxFileBytes');
	});

	it('snapshots library limits and bounds upload admission at 1 GiB', async () => {
		const limits = {
			...WORKSPACE_LIMITS,
			maxFileBytes: WORKSPACE_FILE_BYTES_CEILING,
			maxTotalBytes: WORKSPACE_FILE_BYTES_CEILING,
		};
		const bucket = new MemoryBucket();
		const { service } = makeWorkspaceService(bucket, undefined, limits);
		await expect(
			service.startUpload(
				PROJECT_ID,
				NOTEBOOK_ID,
				{ path: 'unsupported', size: WORKSPACE_FILE_BYTES_CEILING },
				ACTOR,
			),
		).rejects.toThrow('Storage does not support');
		Object.assign(bucket, { getStream: vi.fn(), putStream: vi.fn() });
		limits.maxFileBytes++;
		await expect(
			service.startUpload(
				PROJECT_ID,
				NOTEBOOK_ID,
				{
					path: 'too-large.bin',
					size: WORKSPACE_FILE_BYTES_CEILING + 1,
				},
				ACTOR,
			),
		).rejects.toThrow(`Workspace upload exceeds ${WORKSPACE_FILE_BYTES_CEILING} bytes`);
		await expect(
			service.startUpload(
				PROJECT_ID,
				NOTEBOOK_ID,
				{
					path: 'maximum.bin',
					size: WORKSPACE_FILE_BYTES_CEILING,
				},
				ACTOR,
			),
		).resolves.toMatchObject({ size: WORKSPACE_FILE_BYTES_CEILING });
		expect(service.limits.maxFileBytes).toBe(WORKSPACE_FILE_BYTES_CEILING);
	});

	it.each([MAX_WORKSPACE_FILE_BYTES, WORKSPACE_FILE_BYTES_CEILING])(
		'rejects excess streamed bytes with maxFileBytes=%i',
		async (maxFileBytes) => {
			const bucket = new MemoryBucket();
			const { service } = makeWorkspaceService(bucket, undefined, {
				...WORKSPACE_LIMITS,
				maxFileBytes,
			});
			Object.assign(bucket, {
				getStream: async (key: string) => ({
					key,
					etag: 'v1',
					uploaded: new Date(),
					size: 1,
					body: new ReadableStream({
						start(controller) {
							controller.enqueue(encode('xx'));
							controller.close();
						},
					}),
				}),
			});
			const file = await service.download(PROJECT_ID, NOTEBOOK_ID, 'file');
			await expect(file.body.getReader().read()).rejects.toThrow('exceeded');
		},
	);

	it('enforces file, total and count caps with replacement accounting', async () => {
		const bucket = new MemoryBucket();
		const { service } = makeWorkspaceService(bucket, undefined, {
			maxFileBytes: 5,
			maxTotalBytes: 7,
			maxFiles: 2,
		});
		const write = (path: string, contents: string) =>
			service.write(PROJECT_ID, NOTEBOOK_ID, path, encode(contents), ACTOR);
		await expect(write('too-big', '123456')).rejects.toThrow('exceeds 5 bytes');
		await write('a', '12345');
		await expect(write('b', '123')).rejects.toThrow('exceeds 7 bytes');
		await write('a', '12');
		await write('b', '12345');
		await expect(write('c', '')).rejects.toThrow('exceeds 2 files');
		expect((await service.read(PROJECT_ID, NOTEBOOK_ID, 'b')).bytes).toEqual(encode('12345'));
		await bucket.put(
			paths.project(PROJECT_ID).notebook(NOTEBOOK_ID).workspaceFile('oversized'),
			'123456',
		);
		await expect(service.read(PROJECT_ID, NOTEBOOK_ID, 'oversized')).rejects.toThrow(
			'exceeds 5 bytes',
		);
	});
});
