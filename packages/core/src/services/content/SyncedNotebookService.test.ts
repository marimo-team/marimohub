import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { unzipSync } from 'fflate';
import { MAX_WORKSPACE_FILE_BYTES } from '../../constants';
import { PreconditionFailedError } from '../../errors';
import { ACTOR, restoreClock, setupTestEnv, useFakeClock } from '../../testing';
import type { MemoryBucket } from '../../testing';
import { createNotebookId } from '../../ids';
import type { ProjectId } from '../../ids';
import { paths } from '../../paths';
import { noopMetrics } from '../../ports/metrics';
import { MAX_GIT_DIRECTORY_BYTES, MAX_GIT_DIRECTORY_FILES } from '../../ports/sourceControl';
import type { CatalogService } from '../catalog/CatalogService';
import { MAX_VERSIONS } from './NotebookService';
import type { NotebookService } from './NotebookService';
import type { ProjectService } from './ProjectService';
import { SyncedNotebookService } from './SyncedNotebookService';
import { WorkingBranchStore } from './workingBranchRecords';
import type { CreateSyncedNotebookInput } from '../../integrations/syncedSource';
import { MAX_PACKED_WORKSPACE_INPUT_BYTES } from '../../integrations/packedWorkspace';

const enc = (s: string) => new TextEncoder().encode(s);

const CREATE_INPUT: CreateSyncedNotebookInput = {
	title: 'Synced NB',
	description: 'from git',
	repo: 'owner/repo',
	branch: 'main',
	entry_notebook: 'app.py',
	root_path: '',
};

function syncInput(commit: string) {
	return {
		repo: 'owner/repo',
		branch: 'main',
		root_path: '',
		commit,
		files: [{ path: 'app.py', bytes: enc('import marimo') }],
	};
}

describe('SyncedNotebookService', () => {
	let bucket: MemoryBucket;
	let notebooks: NotebookService;
	let projects: ProjectService;
	let catalog: CatalogService;
	let projectId: ProjectId;

	beforeEach(async () => {
		const env = await setupTestEnv();
		bucket = env.bucket;
		notebooks = env.notebooks;
		projects = env.projects;
		catalog = env.catalog;
		const project = await projects.createProject({ name: 'P', description: 'd' }, ACTOR);
		projectId = project.id;
	});

	afterEach(() => {
		restoreClock();
	});

	async function entry(nid: string) {
		const snap = await catalog.getCurrentSnapshot();
		const p = snap.projects.find((pr) => pr.id === projectId);
		return p?.notebooks.find((n) => n.id === nid);
	}

	describe('create', () => {
		it('writes content files and a git catalog entry', async () => {
			const { meta, sync_token } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);

			expect(meta.status).toBe('draft');
			expect(sync_token).toMatch(/^mhsync_/);

			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source.type).toBe('git');

			const e = await entry(meta.id);
			expect(e?.source_type).toBe('git');
			expect(e?.status).toBe('draft');
			expect(e?.title).toBe('Synced NB');

			const p = (await catalog.getCurrentSnapshot()).projects.find((pr) => pr.id === projectId);
			expect(p?.notebook_count).toBe(1);
		});

		it('creates pull sources without a sync-token sidecar', async () => {
			const created = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(created.meta.id);
			expect(created.sync_token).toBeUndefined();
			expect(await bucket.get(nb.integrationSyncToken)).toBeNull();
			expect((await notebooks.getNotebook(projectId, created.meta.id)).source).toMatchObject({
				type: 'git',
				sync_mode: 'pull',
			});
		});

		it('rejects a repo that is neither owner/repo nor a repository URL', async () => {
			for (const repo of ['just-a-name', 'a/b/c', 'https://gitlab.com/only-group']) {
				await expect(
					notebooks.synced.create(projectId, { ...CREATE_INPUT, repo }, ACTOR),
				).rejects.toThrow('repo must be owner/repo');
			}
		});

		it('accepts repository URLs and derives the provider from the host', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://gitlab.example.com/group1/marimo/nb' },
				ACTOR,
			);
			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source).toMatchObject({
				type: 'git',
				provider: 'gitlab',
				repo: 'https://gitlab.example.com/group1/marimo/nb',
			});
		});

		it('maps owner/repo shorthand to gitlab.com when provider is gitlab', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'group/project', provider: 'gitlab' },
				ACTOR,
			);
			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source).toMatchObject({
				provider: 'gitlab',
				repo: 'https://gitlab.com/group/project',
			});
		});

		it('prefers host detection over a contradictory explicit provider', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://gitlab.com/group/project', provider: 'github' },
				ACTOR,
			);
			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source).toMatchObject({ provider: 'gitlab' });
		});

		it('stores a null provider for unrecognized hosts', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://code.my-company.org/team/repo' },
				ACTOR,
			);
			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source).toMatchObject({ provider: null });
		});
	});

	describe('verifyToken / rotateToken', () => {
		it('verifies the minted token and rejects wrong/absent tokens', async () => {
			const { meta, sync_token } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);

			expect(await notebooks.synced.verifyToken(projectId, meta.id, sync_token)).toBe(true);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, 'mhsync_wrong')).toBe(false);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, undefined)).toBe(false);
		});

		it('rotateToken invalidates the previous token', async () => {
			const { meta, sync_token } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const { sync_token: rotated } = await notebooks.synced.rotateToken(projectId, meta.id);

			expect(rotated).not.toBe(sync_token);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, rotated)).toBe(true);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, sync_token)).toBe(false);
		});

		it('does not mint a token for a pull source', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, 'mhsync_any')).toBe(false);
			await expect(notebooks.synced.rotateToken(projectId, meta.id)).rejects.toThrow(
				'Pull-mode sources do not use sync tokens',
			);
		});
	});

	describe('updateSource', () => {
		it('rejects a repo that is neither owner/repo nor a repository URL', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await expect(
				notebooks.synced.updateSource(
					projectId,
					meta.id,
					{
						repo: 'just-a-name',
						branch: 'main',
						root_path: '',
						entry_notebook: 'app.py',
					},
					ACTOR,
				),
			).rejects.toThrow('repo must be owner/repo');
		});

		it('leaves the source unchanged when the notebook is fenced by a move', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const key = paths.project(projectId).notebook(meta.id).meta;
			const stored = await bucket.get(key);
			const current = (await stored!.json()) as Record<string, unknown>;
			await bucket.put(key, JSON.stringify({ ...current, move_id: 'mv_test' }));
			const sourceKey = paths.project(projectId).notebook(meta.id).source;
			const before = await (await bucket.get(sourceKey))!.text();

			await expect(
				notebooks.synced.updateSource(
					projectId,
					meta.id,
					{
						repo: 'new/repo',
						branch: 'release',
						root_path: 'apps',
						entry_notebook: 'dashboard.py',
					},
					ACTOR,
				),
			).rejects.toThrow('is being moved');
			expect(await (await bucket.get(sourceKey))!.text()).toBe(before);
		});

		it('updates an unsynced draft immediately', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'new/repo',
					branch: 'release',
					root_path: 'apps',
					entry_notebook: 'dashboard.py',
				},
				ACTOR,
			);

			expect(source).toMatchObject({
				repo: 'new/repo',
				branch: 'release',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
			});
			expect(source.pending_config).toBeUndefined();
			expect((await notebooks.getNotebook(projectId, meta.id)).meta.status).toBe('draft');
		});

		it('re-derives the provider when an unsynced draft moves to another host', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'https://gitlab.com/group/project',
					branch: 'main',
					root_path: '',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			expect(source).toMatchObject({
				repo: 'https://gitlab.com/group/project',
				provider: 'gitlab',
			});
		});

		it('re-homes a shorthand repo onto the host the source already lives on', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'group/project', provider: 'gitlab' },
				ACTOR,
			);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{ repo: 'team/new', branch: 'main', root_path: '', entry_notebook: 'app.py' },
				ACTOR,
			);

			expect(source).toMatchObject({
				repo: 'https://gitlab.com/team/new',
				provider: 'gitlab',
			});
		});

		it('treats a bare shorthand edit of a URL-form GitHub source as a no-op', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://github.com/owner/repo' },
				ACTOR,
			);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{ repo: 'owner/repo', branch: 'main', root_path: '', entry_notebook: 'app.py' },
				ACTOR,
			);

			expect(source.repo).toBe('https://github.com/owner/repo');
			expect(source.pending_config).toBeUndefined();
		});

		it('keeps an explicit provider across a path-only change on an unrecognized host', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://code.my-company.org/team/old', provider: 'gitlab' },
				ACTOR,
			);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'https://code.my-company.org/team/new',
					branch: 'main',
					root_path: '',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			expect(source).toMatchObject({
				repo: 'https://code.my-company.org/team/new',
				provider: 'gitlab',
			});
		});

		it('stages edits after a sync and keeps serving the active source', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			const before = await notebooks.getNotebook(projectId, meta.id);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'new/repo',
					branch: 'release',
					root_path: 'apps',
					entry_notebook: 'dashboard.py',
				},
				ACTOR,
			);

			expect(source.repo).toBe('owner/repo');
			expect(source.current_version_id).toBe(
				before.source.type === 'git' ? before.source.current_version_id : null,
			);
			expect(source.commit).toBe('commit-aaaa');
			expect(source.pending_config).toEqual({
				repo: 'new/repo',
				branch: 'release',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
			});
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('import marimo');
		});

		it('clears a pending edit when settings are reverted to the active source', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'new/repo',
					branch: 'release',
					root_path: 'apps',
					entry_notebook: 'dashboard.py',
				},
				ACTOR,
			);

			const source = await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'owner/repo',
					branch: 'main',
					root_path: '',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			expect(source.pending_config).toBeUndefined();
			expect(source.repo).toBe('owner/repo');
			expect(source.commit).toBe('commit-aaaa');
		});
	});

	describe('sync', () => {
		it.each(['owner/repo', 'https://git.acme.corp/owner/repo'])(
			'accepts GHES casing differences in %s through CAS retries and source edits',
			async (repo) => {
				const synced = new SyncedNotebookService(bucket, catalog, noopMetrics, {
					repositoryHosts: { 'git.acme.corp': 'github' },
					getNotebook: notebooks.getNotebook.bind(notebooks),
					pruneVersions: async () => {},
				});
				const storedRepo = 'https://git.acme.corp/Owner/Repo';
				const { meta } = await synced.create(
					projectId,
					{ ...CREATE_INPUT, repo: storedRepo },
					ACTOR,
				);
				const sourceKey = paths.project(projectId).notebook(meta.id).source;
				const realPut = bucket.put.bind(bucket);
				let sourceWrites = 0;
				const putSpy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
					if (key === sourceKey && options?.onlyIfEtagMatches && ++sourceWrites === 1) {
						throw new PreconditionFailedError('Concurrent source update');
					}
					return realPut(key, value, options);
				});
				try {
					const result = await synced.sync(projectId, meta.id, {
						...syncInput('commit-aaaa'),
						repo,
					});
					expect(sourceWrites).toBe(2);
					expect(result.versionId).not.toBeNull();
					await synced.updateSource(
						projectId,
						meta.id,
						{ ...CREATE_INPUT, repo, root_path: '' },
						ACTOR,
					);
					const after = await notebooks.getNotebook(projectId, meta.id);
					expect(after.source).toMatchObject({
						repo: storedRepo,
						provider: 'github',
						commit: 'commit-aaaa',
						current_version_id: result.versionId,
					});
					expect(after.source).not.toHaveProperty('pending_config');
				} finally {
					putSpy.mockRestore();
				}
			},
		);

		it.each(['sync', 'settings edit'])(
			'does not revive a stale edit token during a same-millisecond %s',
			async (operation) => {
				useFakeClock(Date.parse('2026-01-01T00:00:00Z'));
				const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
				await notebooks.updateNotebook(projectId, meta.id, { title: 'New title' }, ACTOR);
				if (operation === 'sync') {
					await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
				} else {
					await notebooks.synced.updateSource(
						projectId,
						meta.id,
						{ repo: 'owner/repo', branch: 'next', root_path: '', entry_notebook: 'app.py' },
						ACTOR,
					);
				}
				await expect(
					notebooks.updateNotebook(
						projectId,
						meta.id,
						{ title: 'Stale edit' },
						ACTOR,
						meta.updated_at,
					),
				).rejects.toBeInstanceOf(PreconditionFailedError);
			},
		);

		it('does not roll back a concurrent metadata update token', async () => {
			const clock = useFakeClock(Date.parse('2026-01-01T00:00:00.000Z'));
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const nb = paths.project(projectId).notebook(meta.id);
			const realPut = bucket.put.bind(bucket);
			let sourcePutReached!: () => void;
			let releaseSourcePut!: () => void;
			const atSourcePut = new Promise<void>((resolve) => {
				sourcePutReached = resolve;
			});
			const sourcePutGate = new Promise<void>((resolve) => {
				releaseSourcePut = resolve;
			});
			let gated = false;
			const putSpy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key === nb.source && options?.onlyIfEtagMatches && !gated) {
					gated = true;
					sourcePutReached();
					await sourcePutGate;
				}
				return realPut(key, value, options);
			});

			const syncing = notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			try {
				await atSourcePut;
				clock.set(Date.parse('2026-01-01T00:01:00.000Z'));
				const concurrent = await notebooks.updateNotebook(
					projectId,
					meta.id,
					{ title: 'Concurrent title' },
					ACTOR,
				);
				releaseSourcePut();
				const synced = await syncing;

				expect(synced.meta.updated_at).toBe(concurrent.updated_at);
				await expect(
					notebooks.updateNotebook(
						projectId,
						meta.id,
						{ description: 'stale write' },
						ACTOR,
						meta.updated_at,
					),
				).rejects.toBeInstanceOf(PreconditionFailedError);
			} finally {
				releaseSourcePut();
				await Promise.allSettled([syncing]);
				putSpy.mockRestore();
			}
		});

		it('advances the source to a new version and flips status to active', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);

			const updated = await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			expect(updated.meta.status).toBe('active');
			expect(updated.versionId).not.toBeNull();

			const noop = await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			expect(noop.versionId).toBeNull();

			const nb = await notebooks.getNotebook(projectId, meta.id);
			expect(nb.source.type).toBe('git');
			if (nb.source.type === 'git') {
				expect(nb.source.commit).toBe('commit-aaaa');
				expect(nb.source.current_version_id).not.toBeNull();
			}

			// The cut version records the commit it mirrors (the UI links it).
			const [version] = await notebooks.listVersions(projectId, meta.id);
			expect(version?.commit).toBe('commit-aaaa');
			expect(version?.message).toBe('Sync commit-aaaa');

			const e = await entry(meta.id);
			expect(e?.status).toBe('active');
		});

		it('keeps the synced code readable on retry after losing the source write response', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const { source } = paths.project(projectId).notebook(meta.id);
			const put = bucket.put.bind(bucket);
			const lost = new Error('lost source response');
			const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (key === source) {
					spy.mockRestore();
					throw lost;
				}
				return result;
			});
			const sync = () => notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			await sync().catch((error: unknown) => expect(error).toBe(lost));
			expect((await sync()).meta.status).toBe('active');
			await expect(notebooks.getNotebookContent(projectId, meta.id)).resolves.toBe('import marimo');
		});

		it('does not advance the source when a move fences the notebook mid-sync', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const nb = paths.project(projectId).notebook(meta.id);
			const before = await (await bucket.get(nb.source))!.text();
			const realPut = bucket.put.bind(bucket);
			let fenced = false;
			const put = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!fenced && key.includes('/versions/')) {
					fenced = true;
					const current = (await (await bucket.get(nb.meta))!.json()) as Record<string, unknown>;
					await realPut(nb.meta, JSON.stringify({ ...current, move_id: 'mv_test' }));
				}
				return realPut(key, value, options);
			});

			await expect(
				notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa')),
			).rejects.toThrow('is being moved');
			put.mockRestore();
			expect(fenced).toBe(true);
			expect(await (await bucket.get(nb.source))!.text()).toBe(before);
		});

		it('stores pull-source Git metadata beside the immutable workspace', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			const synced = await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-aaaa'),
				git_files: [
					{ path: 'HEAD', bytes: enc('ref: refs/heads/main\n') },
					{ path: 'objects/pack/pack-a.pack', bytes: enc('pack') },
				],
			});
			const version = paths.project(projectId).notebook(meta.id).version(synced.versionId!);
			expect(await (await bucket.get(version.gitFile('HEAD')))!.text()).toBe(
				'ref: refs/heads/main\n',
			);
			expect(await (await bucket.get(version.gitFile('objects/pack/pack-a.pack')))!.text()).toBe(
				'pack',
			);
			const archive = await (await bucket.get(version.workspaceArchive))!.bytes();
			const packed = unzipSync(archive);
			expect(new TextDecoder().decode(packed['app.py'])).toBe('import marimo');
			expect(new TextDecoder().decode(packed['.git/HEAD'])).toBe('ref: refs/heads/main\n');
		});

		it('keeps the canonical version when the packed archive write fails', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const realPut = bucket.put.bind(bucket);
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const put = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
				if (key.endsWith('/workspace.zip')) throw new Error('archive storage unavailable');
				return realPut(key, value, options);
			});

			try {
				const synced = await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
				const version = paths.project(projectId).notebook(meta.id).version(synced.versionId!);
				expect(await (await bucket.get(version.workspaceFile('app.py')))!.text()).toBe(
					'import marimo',
				);
				expect(await bucket.get(version.workspaceArchive)).toBeNull();
				expect((await notebooks.getNotebook(projectId, meta.id)).meta.status).toBe('active');
			} finally {
				put.mockRestore();
				log.mockRestore();
			}
		});

		it('skips synchronous packing when the combined input exceeds its limit', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const halfPlusOne = new Uint8Array(Math.floor(MAX_PACKED_WORKSPACE_INPUT_BYTES / 2) + 1);
			const synced = await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-aaaa'),
				files: [
					{ path: 'app.py', bytes: halfPlusOne },
					{ path: 'data.bin', bytes: halfPlusOne },
				],
			});
			const version = paths.project(projectId).notebook(meta.id).version(synced.versionId!);

			expect(await bucket.get(version.workspaceArchive)).toBeNull();
			expect((await bucket.get(version.workspaceFile('app.py')))!.size).toBe(
				halfPlusOne.byteLength,
			);
			expect((await bucket.get(version.workspaceFile('data.bin')))!.size).toBe(
				halfPlusOne.byteLength,
			);
		});

		it('writes the digest manifest only for working-branch notebooks', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const ordinary = await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			expect(
				await bucket.get(
					paths.project(projectId).notebook(meta.id).version(ordinary.versionId!).workspaceManifest,
				),
			).toBeNull();

			const nid = createNotebookId();
			const id = 'a'.repeat(64);
			const source = {
				repo: 'owner/repo',
				branch: `marimohub/${projectId}/${nid}`,
				root_path: '',
				entry_notebook: 'app.py',
			};
			await new WorkingBranchStore(bucket).create({
				schema_version: 1,
				id,
				project_id: projectId,
				notebook_id: nid,
				provider: 'github',
				source,
				base_branch: 'main',
				fork_commit: 'commit-aaaa',
				created_by: ACTOR,
				created_at: new Date().toISOString(),
				state: 'ready',
			});
			await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, ...source, sync_mode: 'pull' },
				ACTOR,
				{
					notebookId: nid,
					workingBranch: { id, base_branch: 'main', fork_commit: 'commit-aaaa', created_by: ACTOR },
				},
			);
			const working = await notebooks.synced.sync(projectId, nid, {
				...syncInput('commit-aaaa'),
				branch: source.branch,
				git_files: [{ path: 'HEAD', bytes: enc('ref: refs/heads/main\n') }],
			});
			expect(
				await bucket.get(
					paths.project(projectId).notebook(nid).version(working.versionId!).workspaceManifest,
				),
			).not.toBeNull();
		});

		it.each(['/workspace/app.py'])(
			'removes all version objects when %s fails to write',
			async (failedPath) => {
				const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
				const realPut = bucket.put.bind(bucket);
				const put = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
					if (key.includes('/versions/') && key.endsWith(failedPath)) {
						throw new Error('canonical storage unavailable');
					}
					return realPut(key, value, options);
				});

				try {
					await expect(
						notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa')),
					).rejects.toThrow('canonical storage unavailable');
					const versionsPrefix = `${paths.project(projectId).notebook(meta.id).base}/versions/`;
					expect((await bucket.list({ prefix: versionsPrefix })).objects).toHaveLength(0);
					expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
				} finally {
					put.mockRestore();
				}
			},
		);

		it('rejects a pull sync without Git metadata', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			await expect(
				notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa')),
			).rejects.toThrow('Pull sync did not include Git metadata');
		});

		it('rejects a pull sync with an empty Git metadata set', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			await expect(
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput('commit-aaaa'),
					git_files: [],
				}),
			).rejects.toThrow('Sync archive did not contain any files');
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('rejects pull Git metadata beyond the file-count cap before persistence', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			const empty = new Uint8Array();
			await expect(
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput('commit-aaaa'),
					git_files: Array.from({ length: MAX_GIT_DIRECTORY_FILES + 1 }, (_, index) => ({
						path: `objects/${index}`,
						bytes: empty,
					})),
				}),
			).rejects.toThrow(`${MAX_GIT_DIRECTORY_FILES}-file limit`);
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('rejects an oversized pull Git metadata file before persistence', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			await expect(
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput('commit-aaaa'),
					git_files: [
						{ path: 'objects/large', bytes: new Uint8Array(MAX_WORKSPACE_FILE_BYTES + 1) },
					],
				}),
			).rejects.toThrow(`${MAX_WORKSPACE_FILE_BYTES}-byte limit`);
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('rejects pull Git metadata beyond the cumulative-byte cap before persistence', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, sync_mode: 'pull' },
				ACTOR,
			);
			const part = new Uint8Array(Math.floor(MAX_GIT_DIRECTORY_BYTES / 5) + 1);
			await expect(
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput('commit-aaaa'),
					git_files: Array.from({ length: 5 }, (_, index) => ({
						path: `objects/${index}`,
						bytes: part,
					})),
				}),
			).rejects.toThrow(`${MAX_GIT_DIRECTORY_BYTES}-byte limit`);
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('records a null provider on versions synced from an unrecognized host', async () => {
			const repo = 'https://code.my-company.org/team/repo';
			const { meta } = await notebooks.synced.create(projectId, { ...CREATE_INPUT, repo }, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-aaaa'),
				repo,
			});
			const notebook = await notebooks.getNotebook(projectId, meta.id);
			if (notebook.source.type !== 'git' || !notebook.source.current_version_id) {
				throw new Error('expected synced source');
			}
			const { version } = await notebooks.getVersion(
				projectId,
				meta.id,
				notebook.source.current_version_id,
			);
			expect(version.git_source?.provider).toBeNull();
		});

		it('keeps the current Git version readable after pruning overlaps an in-flight push', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const push = (commit: string) =>
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput(commit),
					files: [{ path: 'app.py', bytes: enc(commit) }],
				});
			const sourceKey = paths.project(projectId).notebook(meta.id).source;
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const put = bucket.put.bind(bucket);
			let paused = false;
			const gate = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!paused && key === sourceKey) {
					paused = true;
					entered.resolve();
					await resume.promise;
				}
				return put(key, value, options);
			});
			const pending = push('delayed');
			try {
				await entered.promise;
				for (let i = 0; i < MAX_VERSIONS; i++) await push(`overlap-${i}`);
			} finally {
				resume.resolve();
				await Promise.allSettled([pending]);
				gate.mockRestore();
			}

			const { source } = await notebooks.getNotebook(projectId, meta.id);
			if (source.type !== 'git') throw new Error('expected synced source');
			await expect(notebooks.getNotebookContent(projectId, meta.id)).resolves.toBe(source.commit);
		});

		it('reads historical code from the entry notebook recorded for that version', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const files = [
				{ path: 'app.py', bytes: enc('original entry') },
				{ path: 'report.py', bytes: enc('other notebook') },
			];
			const first = await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-aaaa'),
				files,
			});
			await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{ ...CREATE_INPUT, root_path: '', entry_notebook: 'report.py' },
				ACTOR,
			);
			await notebooks.synced.sync(projectId, meta.id, { ...syncInput('commit-bbbb'), files });

			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('other notebook');
			const historical = await notebooks.getVersion(projectId, meta.id, first.versionId!);
			expect(historical.version.git_source?.entry_notebook).toBe('app.py');
			expect(historical.code).toBe('original entry');
		});

		it('finishes activation when the first sync committed its source before a metadata failure', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			const nb = paths.project(projectId).notebook(meta.id);
			const put = bucket.put.bind(bucket);
			const failure = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
				if (key === nb.meta) throw new Error('metadata offline');
				return put(key, value, options);
			});
			const input = syncInput('commit-aaaa');
			try {
				await expect(notebooks.synced.sync(projectId, meta.id, input)).rejects.toThrow(
					'metadata offline',
				);
			} finally {
				failure.mockRestore();
			}

			const retry = await notebooks.synced.sync(projectId, meta.id, input);
			expect(retry.versionId).toBeNull();
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(1);
			expect(retry.meta.status).toBe('active');
			expect((await entry(meta.id))?.status).toBe('active');
		});

		it('is a no-op when re-syncing the same commit', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			const before = await notebooks.getNotebook(projectId, meta.id);

			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			const after = await notebooks.getNotebook(projectId, meta.id);

			if (before.source.type === 'git' && after.source.type === 'git') {
				expect(after.source.current_version_id).toBe(before.source.current_version_id);
			}
		});

		it('accepts a bare-path repo header for a URL-stored repo (CI states $CI_PROJECT_PATH)', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{ ...CREATE_INPUT, repo: 'https://gitlab.example.com/group1/marimo/nb' },
				ACTOR,
			);
			const updated = await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-aaaa'),
				repo: 'group1/marimo/nb',
			});
			expect(updated.meta.status).toBe('active');
		});

		it('reports every mismatched source header with received and expected values', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await expect(
				notebooks.synced.sync(projectId, meta.id, {
					...syncInput('commit-bbbb'),
					repo: 'other/repo',
					branch: 'feature',
					root_path: 'apps',
				}),
			).rejects.toThrow(
				'Sync source mismatch: X-Marimohub-Repo received "other/repo", expected "owner/repo"; X-Marimohub-Branch received "feature", expected "main"; X-Marimohub-Root-Path received "apps", expected "". Update the request headers or the notebook\'s sync settings.',
			);
		});

		it('promotes pending settings even when the commit SHA matches the active source', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'new/repo',
					branch: 'release',
					root_path: 'apps',
					entry_notebook: 'dashboard.py',
				},
				ACTOR,
			);

			await notebooks.synced.sync(projectId, meta.id, {
				repo: 'new/repo',
				branch: 'release',
				root_path: 'apps',
				commit: 'commit-aaaa',
				files: [{ path: 'dashboard.py', bytes: enc('print("new")') }],
			});

			const after = await notebooks.getNotebook(projectId, meta.id);
			expect(after.source).toMatchObject({
				type: 'git',
				repo: 'new/repo',
				branch: 'release',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
				commit: 'commit-aaaa',
			});
			if (after.source.type === 'git') {
				expect(after.source.pending_config).toBeUndefined();
			}
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('print("new")');
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		});

		it('re-derives the provider when a pending repo change lands', async () => {
			const { meta } = await notebooks.synced.create(projectId, CREATE_INPUT, ACTOR);
			await notebooks.synced.sync(projectId, meta.id, syncInput('commit-aaaa'));
			await notebooks.synced.updateSource(
				projectId,
				meta.id,
				{
					repo: 'https://gitlab.com/group/project',
					branch: 'main',
					root_path: '',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			await notebooks.synced.sync(projectId, meta.id, {
				...syncInput('commit-bbbb'),
				repo: 'group/project',
			});

			const after = await notebooks.getNotebook(projectId, meta.id);
			expect(after.source).toMatchObject({
				repo: 'https://gitlab.com/group/project',
				provider: 'gitlab',
				commit: 'commit-bbbb',
			});
		});

		// A stale-source push whose commit was already claimed by a concurrent push
		// must lose its CAS and skip, leaving the winner's version as the pointer —
		// its own freshly-written version is a harmless orphan.
		it('leaves the concurrent winner in place when a push already claimed the commit', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const pid = project.id;
			const { meta } = await env.notebooks.synced.create(pid, CREATE_INPUT, ACTOR);

			// First push claims commit A; capture that source as the "stale" read.
			await env.notebooks.synced.sync(pid, meta.id, syncInput('commit-aaaa'));
			const stale = await env.notebooks.getNotebook(pid, meta.id);

			// A concurrent push claims commit B and advances the pointer to its version.
			await env.notebooks.synced.sync(pid, meta.id, syncInput('commit-bbbb'));
			const winner = await env.notebooks.getNotebook(pid, meta.id);
			const winnerVersionId =
				winner.source.type === 'git' ? winner.source.current_version_id : null;

			const versionsBefore = await env.notebooks.listVersions(pid, meta.id);
			let protectedVersionId: string | undefined;

			// Our push also targets commit B, but started from the stale (commit-A) source.
			// Its CAS re-reads the pointer (now commit B) and must no-op rather than clobber.
			const racing = new SyncedNotebookService(env.bucket, env.catalog, noopMetrics, {
				getNotebook: async () => ({ meta: stale.meta, source: stale.source }),
				pruneVersions: async (_projectId, _notebookId, keep) => {
					protectedVersionId = keep;
				},
			});
			await expect(racing.sync(pid, meta.id, syncInput('commit-bbbb'))).resolves.toBeDefined();

			const after = await env.notebooks.getNotebook(pid, meta.id);
			expect(after.source.type).toBe('git');
			if (after.source.type === 'git') {
				expect(after.source.commit).toBe('commit-bbbb');
				expect(after.source.current_version_id).toBe(winnerVersionId);
			}
			expect(protectedVersionId).toBe(winnerVersionId);
			// The losing push's version is left behind as a harmless orphan.
			const versionsAfter = await env.notebooks.listVersions(pid, meta.id);
			expect(versionsAfter).toHaveLength(versionsBefore.length + 1);
		});

		it('rejects an in-flight push when the source settings change before its CAS', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const pid = project.id;
			const { meta } = await env.notebooks.synced.create(pid, CREATE_INPUT, ACTOR);
			await env.notebooks.synced.sync(pid, meta.id, syncInput('commit-aaaa'));
			const stale = await env.notebooks.getNotebook(pid, meta.id);

			await env.notebooks.synced.updateSource(
				pid,
				meta.id,
				{
					repo: 'new/repo',
					branch: 'main',
					root_path: '',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);
			const racing = new SyncedNotebookService(env.bucket, env.catalog, noopMetrics, {
				getNotebook: async () => ({ meta: stale.meta, source: stale.source }),
				pruneVersions: async () => {},
			});

			await expect(racing.sync(pid, meta.id, syncInput('commit-bbbb'))).rejects.toThrow(
				'X-Marimohub-Repo received "owner/repo", expected "new/repo"',
			);
			const after = await env.notebooks.getNotebook(pid, meta.id);
			expect(after.source).toMatchObject({
				type: 'git',
				repo: 'owner/repo',
				commit: 'commit-aaaa',
				pending_config: { repo: 'new/repo' },
			});
			expect(await env.notebooks.listVersions(pid, meta.id)).toHaveLength(1);
			const versionsPrefix = `${paths.project(pid).notebook(meta.id).base}/versions/`;
			const stored = await env.bucket.list({ prefix: versionsPrefix });
			expect(stored.objects.filter(({ key }) => key.endsWith('/workspace.zip'))).toHaveLength(1);
		});
	});

	describe('non-synced (local) notebooks', () => {
		async function createLocal() {
			return notebooks.createNotebook(
				projectId,
				{ title: 'Local', description: 'd', code: 'import marimo' },
				ACTOR,
			);
		}

		it('rotateToken rejects a local (non-git) notebook', async () => {
			const local = await createLocal();
			await expect(notebooks.synced.rotateToken(projectId, local.id)).rejects.toThrow();
		});

		it('updateSource rejects a local (non-git) notebook', async () => {
			const local = await createLocal();
			await expect(
				notebooks.synced.updateSource(
					projectId,
					local.id,
					{
						repo: 'owner/repo',
						branch: 'main',
						root_path: '',
						entry_notebook: 'app.py',
					},
					ACTOR,
				),
			).rejects.toThrow('Notebook is not backed by a synced source');
		});

		it('sync rejects a local (non-git) notebook', async () => {
			const local = await createLocal();
			await expect(
				notebooks.synced.sync(projectId, local.id, syncInput('commit-aaaa')),
			).rejects.toThrow();
		});

		it('verifyToken returns false when no sync-token sidecar exists', async () => {
			const local = await createLocal();
			expect(await notebooks.synced.verifyToken(projectId, local.id, 'mhsync_anything')).toBe(
				false,
			);
		});
	});
});
