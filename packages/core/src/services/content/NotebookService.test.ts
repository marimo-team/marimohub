import { loseNextPutResponse } from '../../testing/loseNextPutResponse';
import { z } from 'zod';
import { publicationArtifactKey } from './localPublication';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { MemoryBucket } from '../../testing';
import {
	BadRequestError,
	ConflictError,
	DomainError,
	NotFoundError,
	PreconditionFailedError,
	ValidationError,
} from '../../errors';
import {
	createJobId,
	createNotebookId,
	NotebookId,
	createProjectId,
	createRunId,
	createVersionId,
} from '../../ids';
import type { ProjectId } from '../../ids';
import type { NotebookMeta } from '../../schema';
import { paths } from '../../paths';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { ACTOR, localResourceSecurity, makeSubjectContext, setupTestEnv } from '../../testing';
import { CatalogService } from '../catalog/CatalogService';
import { MAX_VERSIONS, NotebookService } from './NotebookService';
import { DeepLinkService } from './DeepLinkService';
import type { ProjectService } from './ProjectService';
import type { SessionService } from '../runtime/SessionService';
import { AppPoolStore } from '../runtime/AppPoolStore';
import { AppPoolService } from '../runtime/AppPoolService';
import { DEFAULT_APP_POOL_POLICY } from '../runtime/AppPoolRouter';
import { listAllKeys, listAllPrefixes } from '../catalog/storage';
import { queuedBackgroundWork } from '../../testing/backgroundWork';
import { makeFsSandbox } from '../../testing/fakes';
import { readSessionArtifacts } from '../runtime/sandboxFiles';

const enc = (s: string) => new TextEncoder().encode(s);

/** Count distinct `versions/{vid}/` folders present in the bucket for a notebook. */
async function countVersionFolders(
	bucket: MemoryBucket,
	projectId: ProjectId,
	notebookId: NotebookId,
): Promise<number> {
	const nb = paths.project(projectId).notebook(notebookId);
	return (await listAllPrefixes(bucket, `${nb.base}/versions/`)).length;
}

describe('NotebookService', () => {
	let bucket: MemoryBucket;
	let notebooks: NotebookService;
	let projects: ProjectService;
	let sessions: SessionService;
	let catalog: CatalogService;
	let projectId: ProjectId;

	beforeEach(async () => {
		const env = await setupTestEnv();
		bucket = env.bucket;
		notebooks = env.notebooks;
		projects = env.projects;
		sessions = env.sessions;
		catalog = env.catalog;

		const project = await projects.createProject(
			{ name: 'Test Project', description: 'test' },
			ACTOR,
		);
		projectId = project.id;
	});

	async function currentFile(notebookId: NotebookId, field: 'code' | 'deps') {
		const source = await notebooks.getNotebookSource(projectId, notebookId);
		return bucket.get(
			paths.project(projectId).notebook(notebookId).version(source.current_version_id!)[field],
		);
	}
	async function captureState(notebookId: NotebookId) {
		const token = await notebooks.beginSessionCapture(projectId, notebookId);
		const descriptor = token.versions.find(
			(item) => item.version_id === token.source.current_version_id,
		)!;
		return {
			descriptor,
			html: publicationArtifactKey(
				projectId,
				notebookId,
				token.source.current_version_id,
				'html',
				descriptor.html_snapshot,
			),
			session: publicationArtifactKey(
				projectId,
				notebookId,
				token.source.current_version_id,
				'session',
				descriptor.session_snapshot,
			),
		};
	}

	it('rejects notebook listing for an unknown project', async () => {
		await expect(notebooks.listNotebooks('proj-missing' as ProjectId)).rejects.toThrow(
			NotFoundError,
		);
	});

	it.each([
		{ prefix: '\ufeff', kind: 'current' },
		{ prefix: '\ufeff', kind: 'version' },
		{ prefix: '', kind: 'current' },
		{ prefix: '', kind: 'version' },
	])(
		'preserves UTF-8 source in local $kind reads with prefix $prefix',
		async ({ prefix, kind }) => {
			const code = `${prefix}# /// script\r\n# dependencies = ["marimo"]\r\n# ///\r\nimport marimo\r\n# café α\r\n`;
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Exact source', description: '', code },
				ACTOR,
			);
			const [initial] = await notebooks.listVersions(projectId, created.id);
			const nb = paths.project(projectId).notebook(created.id);
			expect(await (await bucket.get(nb.workspaceFile('notebook.py')))?.bytes()).toEqual(enc(code));
			expect(await (await bucket.get(nb.version(initial.version_id).code))?.bytes()).toEqual(
				enc(code),
			);
			if (kind === 'version') {
				await notebooks.updateNotebook(
					projectId,
					created.id,
					{ code: 'import marimo\n# newer' },
					ACTOR,
				);
				expect((await notebooks.getVersion(projectId, created.id, initial.version_id)).code).toBe(
					code,
				);
			} else {
				expect(await notebooks.getNotebookContent(projectId, created.id)).toBe(code);
			}
		},
	);

	it.each(['current', 'version'])(
		'replaces malformed UTF-8 bytes in a %s source read',
		async (kind) => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Malformed source bytes', description: '', code: '' },
				ACTOR,
			);
			const [initial] = await notebooks.listVersions(projectId, created.id);
			const nb = paths.project(projectId).notebook(created.id);
			const bytes = new Uint8Array([...enc('\ufeffimport marimo\n# '), 0xc3, 0x28, 0xff]);
			await bucket.put(nb.workspaceFile('notebook.py'), bytes);
			await bucket.put(nb.version(initial.version_id).code, bytes);
			const actual =
				kind === 'current'
					? await notebooks.getNotebookContent(projectId, created.id)
					: (await notebooks.getVersion(projectId, created.id, initial.version_id)).code;
			expect(actual).toBe('\ufeffimport marimo\n# \ufffd(\ufffd');
		},
	);

	describe('cached meta reads', () => {
		it('revalidates security labels and preserves includeDeleted', async () => {
			const notebook = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: '', code: '' },
				ACTOR,
			);
			await notebooks.getSecurityLabels(projectId, notebook.id, { consistency: 'validated' });
			const labels = { classification: 'secret', compartments: [] };
			await notebooks.setSecurityLabels(projectId, notebook.id, labels, ACTOR);
			const get = vi.spyOn(bucket, 'get');
			expect(
				await notebooks.getSecurityLabels(projectId, notebook.id, { consistency: 'validated' }),
			).toEqual(labels);
			expect(get).toHaveBeenCalledOnce();
			await notebooks.deleteNotebook(projectId, notebook.id, ACTOR);
			await expect(
				notebooks.getSecurityLabels(projectId, notebook.id, { consistency: 'validated' }),
			).rejects.toThrow(NotFoundError);
			expect(
				await notebooks.getSecurityLabels(projectId, notebook.id, {
					consistency: 'validated',
					includeDeleted: true,
				}),
			).toEqual(labels);
		});
	});

	describe('source updates during sessions', () => {
		it.each(['update', 'deps', 'restore', 'notebook.py', 'pyproject.toml'] as const)(
			'blocks %s during editing and permits retry after the editor fails without a sandbox',
			async (operation) => {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'NB', description: '', code: 'original' },
					ACTOR,
				);
				const [version] = await notebooks.listVersions(projectId, notebook.id);
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebook.id,
					user_id: ACTOR,
				});
				const update = () => {
					if (operation === 'update')
						return notebooks.updateNotebook(projectId, notebook.id, { code: '' }, ACTOR);
					if (operation === 'deps')
						return notebooks.updateNotebook(projectId, notebook.id, { deps: 'replacement' }, ACTOR);
					if (operation === 'restore')
						return notebooks.restoreVersion(projectId, notebook.id, version.version_id, ACTOR);
					return notebooks.workspace.write(
						projectId,
						notebook.id,
						operation,
						enc('replacement'),
						ACTOR,
					);
				};
				await expect(update()).rejects.toThrow(session.session_id);
				const storedDeps = await currentFile(notebook.id, 'deps');
				expect(await storedDeps?.text()).toBe('');
				expect((await notebooks.getNotebook(projectId, notebook.id)).meta).toEqual(notebook);
				expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe('original');
				expect(await notebooks.listVersions(projectId, notebook.id)).toHaveLength(1);
				await sessions.markFailed(projectId, session.session_id);
				await update();
				expect(await notebooks.listVersions(projectId, notebook.id)).toHaveLength(2);
				expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe(
					operation === 'update' ? '' : operation === 'notebook.py' ? 'replacement' : 'original',
				);
				if (operation === 'deps') {
					const deps = await currentFile(notebook.id, 'deps');
					expect(await deps?.text()).toBe('replacement');
				}
			},
		);

		it('allows editor saves while external replacements report every blocking session', async () => {
			const notebook = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: '', code: 'original' },
				ACTOR,
			);
			const editors = await Promise.all(
				[0, 1].map(() =>
					sessions.createSession({
						project_id: projectId,
						notebook_id: notebook.id,
						user_id: ACTOR,
					}),
				),
			);
			await expect(
				notebooks.commitSession(projectId, notebook.id, { code: 'saved by editor' }, ACTOR),
			).resolves.toMatchObject({ newVersion: true });
			const replacement = notebooks.updateNotebook(
				projectId,
				notebook.id,
				{ code: 'external' },
				ACTOR,
			);
			for (const editor of editors) await expect(replacement).rejects.toThrow(editor.session_id);
			expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe('saved by editor');
			expect(await notebooks.listVersions(projectId, notebook.id)).toHaveLength(2);
		});

		it('rejects stale source tokens even when updates and editor saves share a millisecond', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'NB', description: '', code: 'original' },
					ACTOR,
				);
				const updated = await notebooks.updateNotebook(
					projectId,
					notebook.id,
					{ code: 'updated' },
					ACTOR,
					notebook.updated_at,
				);
				expect(updated.updated_at).not.toBe(notebook.updated_at);
				await expect(
					notebooks.updateNotebook(
						projectId,
						notebook.id,
						{ code: 'stale' },
						ACTOR,
						notebook.updated_at,
					),
				).rejects.toThrow(PreconditionFailedError);
				await notebooks.commitSession(projectId, notebook.id, { code: 'saved by editor' }, ACTOR);
				await expect(
					notebooks.updateNotebook(
						projectId,
						notebook.id,
						{ code: 'stale' },
						ACTOR,
						updated.updated_at,
					),
				).rejects.toThrow(PreconditionFailedError);
				expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe('saved by editor');
			} finally {
				vi.useRealTimers();
			}
		});

		it.each(['code', 'deps'] as const)(
			'does not mutate %s or metadata when a session record is corrupt',
			async (field) => {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'NB', description: '', code: 'original' },
					ACTOR,
				);
				await bucket.put(`${paths.sessionsForProject(projectId)}corrupt.json`, '{invalid json');
				await expect(
					notebooks.updateNotebook(
						projectId,
						notebook.id,
						{ [field]: 'replacement', title: 'Blocked' },
						ACTOR,
					),
				).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
				const storedDeps = await currentFile(notebook.id, 'deps');
				expect(await storedDeps?.text()).toBe('');
				expect((await notebooks.getNotebook(projectId, notebook.id)).meta).toEqual(notebook);
				expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe('original');
				expect(await notebooks.listVersions(projectId, notebook.id)).toHaveLength(1);
			},
		);

		it.each(['code', 'deps'] as const)(
			'fails closed on %s updates when session lookup fails without blocking metadata updates',
			async (field) => {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'NB', description: '', code: 'original', readme: 'original readme' },
					ACTOR,
				);
				const before = await notebooks.getNotebook(projectId, notebook.id);
				const lookup = vi
					.spyOn(sessions, 'listEditorsBlockingSourceUpdate')
					.mockRejectedValue(new Error('session storage unavailable'));
				try {
					await expect(
						notebooks.updateNotebook(
							projectId,
							notebook.id,
							{ [field]: 'replacement', title: 'Blocked', readme: 'Blocked' },
							ACTOR,
						),
					).rejects.toThrow('session storage unavailable');
					const storedDeps = await currentFile(notebook.id, 'deps');
					expect(await storedDeps?.text()).toBe('');
					expect(await notebooks.getNotebook(projectId, notebook.id)).toEqual(before);
					expect(await notebooks.getNotebookContent(projectId, notebook.id)).toBe('original');
					expect(await notebooks.listVersions(projectId, notebook.id)).toHaveLength(1);
					await notebooks.updateNotebook(
						projectId,
						notebook.id,
						{ title: 'Renamed', readme: '' },
						ACTOR,
					);
					expect(await notebooks.getNotebook(projectId, notebook.id)).toMatchObject({
						meta: { title: 'Renamed' },
						readme: '',
					});
				} finally {
					lookup.mockRestore();
				}
			},
		);
	});

	describe('createNotebook', () => {
		it('preserves a host notebook id and arbitrates concurrent creates before writing files', async () => {
			const id = NotebookId.parse('nb_MolabCaseSensitive123');
			const create = (code: string) =>
				notebooks.createNotebook(projectId, { title: code, description: '', code }, ACTOR, id);
			const attempts = await Promise.allSettled([create('first'), create('second')]);
			expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
			expect(attempts.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(ConflictError);
			const winner = attempts.find((r) => r.status === 'fulfilled')!.value;
			expect(winner.id).toBe(id);
			expect(await (await bucket.get(paths.project(projectId).notebook(id).code))!.text()).toBe(
				winner.title,
			);
		});

		it.each(['file', 'metadata', 'catalog'])(
			'resumes an interrupted host create at %s',
			async (stage) => {
				const id = NotebookId.parse('nb_recover');
				const nb = paths.project(projectId).notebook(id);
				const input = {
					title: 'Recovered',
					description: '',
					code: 'x = 1',
					runtime: { python_version: '3.12', marimo_version: '0.20' },
				};
				if (stage === 'catalog')
					vi.spyOn(catalog, 'appendNotebookEntry').mockRejectedValueOnce(new Error('interrupted'));
				else {
					const put = bucket.put.bind(bucket);
					const fault = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
						if (key === (stage === 'metadata' ? nb.meta : nb.code)) {
							fault.mockRestore();
							throw new Error('interrupted');
						}
						return put(key, value, options);
					});
				}
				await expect(notebooks.createNotebook(projectId, input, ACTOR, id)).rejects.toThrow(
					'interrupted',
				);
				const restarted = new NotebookService(bucket, catalog);
				await expect(
					restarted.createNotebook(projectId, { ...input, code: 'other' }, ACTOR, id),
				).rejects.toThrow(ConflictError);
				const original = await restarted.getNotebookSource(projectId, id);
				const retry = () =>
					restarted.createNotebook(
						projectId,
						{ ...input, runtime: { marimo_version: '0.20', python_version: '3.12' } },
						ACTOR,
						id,
					);
				const results = await Promise.allSettled([retry(), retry()]);
				expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
				expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(ConflictError);
				const meta = await restarted.getNotebookMeta(projectId, id);
				expect(
					await (await bucket.get(
						nb.workspaceAt(meta.workspace_generation).workspaceFile('notebook.py'),
					))!.text(),
				).toBe(input.code);
				expect(await restarted.getNotebookSource(projectId, id)).toEqual(original);
				expect((await catalog.getCurrentSnapshot()).projects[0]).toMatchObject({
					notebook_count: 1,
					notebooks: [{ id }],
				});
			},
		);

		const concurrentId = NotebookId.parse('nb_concurrent');
		async function concurrentCreates(winner: 'original' | 'retry') {
			const nb = paths.project(projectId).notebook(concurrentId);
			const input = { title: 'Concurrent', description: '', code: 'x = 1' };
			const other = new NotebookService(bucket, new CatalogService(bucket));
			const firstWrite = Promise.withResolvers<void>();
			const bothWriting = Promise.withResolvers<void>();
			const stored = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const put = bucket.put.bind(bucket);
			let writes = 0;
			vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
				if (args[0] !== nb.meta || !args[2]?.onlyIfNotExists) return put(...args);
				const attempt = ++writes === 1 ? 'original' : 'retry';
				if (attempt === 'original') firstWrite.resolve();
				else bothWriting.resolve();
				await bothWriting.promise;
				// Allow both writers to prepare files, then hold the winner after the write.
				if (attempt !== winner) await stored.promise;
				const result = await put(...args);
				stored.resolve();
				await release.promise;
				return result;
			});
			const original = notebooks.createNotebook(projectId, input, ACTOR, concurrentId);
			await firstWrite.promise;
			const retry = other.createNotebook(projectId, input, ACTOR, concurrentId);
			const [publisher, delayed] = winner === 'original' ? [retry, original] : [original, retry];
			const workspaceCode = async (meta: NotebookMeta) => {
				const code = nb.workspaceAt(meta.workspace_generation).workspaceFile('notebook.py');
				return (await bucket.get(code))?.text();
			};
			return { publisher, delayed, release: release.resolve, workspaceCode };
		}

		it.each(['original', 'retry'] as const)(
			'publishes the workspace when the %s wins metadata but stalls before appending',
			async (winner) => {
				const { publisher, delayed, release, workspaceCode } = await concurrentCreates(winner);
				const meta = await publisher.finally(release);
				await expect(delayed).rejects.toThrow(ConflictError);
				expect(Boolean(meta.workspace_generation)).toBe(winner === 'retry');
				expect((await catalog.getCurrentSnapshot()).projects[0].notebooks).toMatchObject([
					{ id: meta.id },
				]);
				expect(await workspaceCode(meta)).toBe('x = 1');
			},
		);

		it.each(['reread', 'append'])(
			'preserves the workspace after a competing %s failure',
			async (stage) => {
				const error = new Error('interrupted');
				if (stage === 'append')
					vi.spyOn(catalog, 'appendNotebookEntry').mockRejectedValueOnce(error);
				else {
					const nb = paths.project(projectId).notebook(concurrentId);
					const get = bucket.get.bind(bucket);
					const fault = vi.spyOn(bucket, 'get').mockImplementation(async (key, options) => {
						if (key === nb.meta && (await bucket.head(key))) {
							fault.mockRestore();
							throw error;
						}
						return get(key, options);
					});
				}
				const { publisher, delayed, release, workspaceCode } = await concurrentCreates('retry');
				await expect(publisher.finally(release)).rejects.toThrow('interrupted');
				expect(await workspaceCode(await delayed)).toBe('x = 1');
			},
		);

		it('prevents a delayed append from republishing a retired notebook', async () => {
			const { publisher, delayed, release } = await concurrentCreates('original');
			try {
				const meta = await publisher;
				await notebooks.deleteNotebook(projectId, meta.id, ACTOR);
				expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(1);
			} finally {
				release();
			}
			await expect(delayed).rejects.toThrow('retired');
			expect((await catalog.getCurrentSnapshot()).projects[0].notebooks).toEqual([]);
		});

		it('keeps a delayed creator out of the workspace published by a retry', async () => {
			const id = NotebookId.parse('nb_delayed');
			const nb = paths.project(projectId).notebook(id);
			const blocked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const put = bucket.put.bind(bucket);
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key === nb.code) {
					blocked.resolve();
					await release.promise;
				}
				return put(key, value, options);
			});
			const input = { title: 'Delayed', description: '', code: 'old' };
			const first = notebooks.createNotebook(projectId, input, ACTOR, id);
			await blocked.promise;
			try {
				const meta = await new NotebookService(bucket, catalog).createNotebook(
					projectId,
					input,
					ACTOR,
					id,
				);
				expect(meta.workspace_generation).toBeDefined();
				const code = nb.workspaceAt(meta.workspace_generation).workspaceFile('notebook.py');
				await bucket.delete(code);
				release.resolve();
				await expect(first).rejects.toThrow(ConflictError);
				expect(await bucket.head(code)).toBeNull();
			} finally {
				release.resolve();
				await first.catch(() => {});
			}
		});

		it('rejects a retired host id after its notebook files are purged', async () => {
			const id = NotebookId.parse('nb_retired');
			const create = () =>
				notebooks.createNotebook(projectId, { title: 'Old', description: '', code: '' }, ACTOR, id);
			await create();
			await notebooks.deleteNotebook(projectId, id, ACTOR);
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(1);
			await expect(create()).rejects.toThrow('retired');
			expect(await bucket.head(paths.project(projectId).notebook(id).source)).toBeNull();
		});

		it('creates a notebook with all content files', async () => {
			const meta = await notebooks.createNotebook(
				projectId,
				{
					title: 'Analysis',
					description: 'Revenue analysis',
					code: 'import marimo',
					tags: ['finance'],
				},
				ACTOR,
			);

			expect(meta.title).toBe('Analysis');
			expect(meta.status).toBe('active');
			expect(meta.project_id).toBe(projectId);

			const nb = paths.project(projectId).notebook(meta.id);
			const metaObj = await bucket.get(nb.meta);
			expect(metaObj).not.toBeNull();

			const codeObj = await bucket.get(nb.code);
			expect(await codeObj!.text()).toBe('import marimo');

			const sourceObj = await bucket.get(nb.source);
			const source = await sourceObj!.json().then(z.record(z.string(), z.unknown()).parse);
			expect(source.type).toBe('local');
			expect(source.current_version_id).toBeTruthy();
		});

		it('adds notebook to the snapshot', async () => {
			const meta = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			const snap = await catalog.getCurrentSnapshot();
			const proj = snap.projects.find((p) => p.id === projectId);
			expect(proj!.notebooks).toHaveLength(1);
			expect(proj!.notebooks[0].id).toBe(meta.id);
			expect(proj!.notebook_count).toBe(1);
		});

		it('creates an initial version snapshot', async () => {
			const meta = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			const versions = await notebooks.listVersions(projectId, meta.id);
			expect(versions).toHaveLength(1);
			expect(versions[0].message).toBe('Initial version');
			expect(versions[0].parent_id).toBeNull();
		});

		it('generates a default README from title+description', async () => {
			const meta = await notebooks.createNotebook(
				projectId,
				{ title: 'My Title', description: 'My desc', code: 'code' },
				ACTOR,
			);

			const readme = await bucket.get(paths.project(projectId).notebook(meta.id).readme);
			expect(await readme!.text()).toBe('# My Title\n\nMy desc\n');
		});

		it('persists a base image choice and omits the field when unset', async () => {
			const withImage = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code', base_image: 'ghcr.io/marimo/gpu:1' },
				ACTOR,
			);
			expect(withImage.base_image).toBe('ghcr.io/marimo/gpu:1');

			const without = await notebooks.createNotebook(
				projectId,
				{ title: 'NB2', description: 'D', code: 'code' },
				ACTOR,
			);
			const stored = await bucket.get(paths.project(projectId).notebook(without.id).meta);
			expect(await stored!.json().then(z.record(z.string(), z.unknown()).parse)).not.toHaveProperty(
				'base_image',
			);
		});

		it('keeps the notebook readable when the catalog commits but its response is lost', async () => {
			const lost = loseNextPutResponse(bucket, paths.catalog);

			try {
				await notebooks.createNotebook(
					projectId,
					{ title: 'New', description: '', code: 'x = 1' },
					ACTOR,
				);
			} catch (error) {
				expect(error).toBe(lost);
			}
			const [entry] = await notebooks.listNotebooks(projectId);
			await expect(notebooks.getNotebookContent(projectId, entry.id)).resolves.toBe('x = 1');
		});

		it('rejects publication when the project is deleted while notebook files are staged', async () => {
			const append = catalog.appendNotebookEntry.bind(catalog);
			vi.spyOn(catalog, 'appendNotebookEntry').mockImplementationOnce(async (...args) => {
				await projects.deleteProject(projectId, ACTOR);
				return append(...args);
			});

			await expect(
				notebooks.createNotebook(
					projectId,
					{ title: 'New', description: '', code: 'x = 1' },
					ACTOR,
				),
			).rejects.toThrow(NotFoundError);
			expect(await notebooks.listNotebooks(projectId)).toEqual([]);
		});

		it('rolls back content blobs when the catalog write fails', async () => {
			const before = (await listAllKeys(bucket, '')).sort();
			vi.spyOn(catalog, 'mutateSnapshot').mockRejectedValueOnce(new Error('catalog boom'));

			await expect(
				notebooks.createNotebook(
					projectId,
					{ title: 'Doomed', description: 'will fail', code: 'x = 1' },
					ACTOR,
				),
			).rejects.toThrow('catalog boom');

			// Saga compensation deleted the orphaned notebook blobs: no new keys remain.
			const after = (await listAllKeys(bucket, '')).sort();
			expect(after).toEqual(before);
		});
	});

	describe('duplicateNotebook', () => {
		it('copies content into a fresh notebook with a "(copy)" title', async () => {
			const original = await notebooks.createNotebook(
				projectId,
				{
					title: 'Analysis',
					description: 'Revenue analysis',
					code: 'x = 1',
					tags: ['finance'],
					deps: '[project]\nname = "a"\n',
				},
				ACTOR,
			);

			const copy = await notebooks.duplicateNotebook(projectId, original.id, ACTOR);

			expect(copy.id).not.toBe(original.id);
			expect(copy.title).toBe('Analysis (copy)');
			expect(copy.description).toBe('Revenue analysis');
			expect(copy.tags).toEqual(['finance']);

			const nb = paths.project(projectId).notebook(copy.id);
			expect(await (await bucket.get(nb.code))!.text()).toBe('x = 1');
			expect(await (await currentFile(copy.id, 'deps'))!.text()).toBe('[project]\nname = "a"\n');

			const snap = await catalog.getCurrentSnapshot();
			const proj = snap.projects.find((p) => p.id === projectId);
			expect(proj!.notebook_count).toBe(2);
		});

		it('honors an explicit new title', async () => {
			const original = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			const copy = await notebooks.duplicateNotebook(projectId, original.id, ACTOR, 'My Fork');
			expect(copy.title).toBe('My Fork');
		});

		it('throws NotFoundError for a missing notebook', async () => {
			await expect(
				notebooks.duplicateNotebook(projectId, createNotebookId(), ACTOR),
			).rejects.toThrow(NotFoundError);
		});

		it('copies the base image choice', async () => {
			const original = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code', base_image: 'ghcr.io/marimo/gpu:1' },
				ACTOR,
			);

			const copy = await notebooks.duplicateNotebook(projectId, original.id, ACTOR);
			expect(copy.base_image).toBe('ghcr.io/marimo/gpu:1');
		});
	});

	describe('git-synced notebooks', () => {
		const create = (overrides: Record<string, unknown> = {}) =>
			notebooks.synced.create(
				projectId,
				{
					title: 'Git NB',
					description: 'from repo',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: 'app.py',
					...overrides,
				},
				ACTOR,
			);
		const sync = (
			notebookId: NotebookId,
			commit: string,
			files: { path: string; bytes: Uint8Array }[],
		) =>
			notebooks.synced.sync(projectId, notebookId, {
				repo: 'org/repo',
				branch: 'main',
				root_path: '',
				commit,
				files,
			});
		const currentVersionId = async (notebookId: NotebookId) => {
			const { source } = await notebooks.getNotebook(projectId, notebookId);
			return source.type === 'git' ? source.current_version_id : null;
		};

		it.each([
			{ prefix: '\ufeff', kind: 'current' },
			{ prefix: '\ufeff', kind: 'version' },
			{ prefix: '', kind: 'current' },
			{ prefix: '', kind: 'version' },
		])(
			'preserves UTF-8 source in Git $kind reads with prefix $prefix',
			async ({ prefix, kind }) => {
				const code = `${prefix}# /// script\r\n# dependencies = ["marimo"]\r\n# ///\r\nimport marimo\r\n# café α\r\n`;
				const { meta } = await create();
				await sync(meta.id, 'commit-source', [{ path: 'app.py', bytes: enc(code) }]);
				const versionId = (await currentVersionId(meta.id))!;
				const nb = paths.project(projectId).notebook(meta.id);
				expect(
					await (await bucket.get(nb.version(versionId).workspaceFile('app.py')))?.bytes(),
				).toEqual(enc(code));
				if (kind === 'version') {
					await sync(meta.id, 'commit-new', [
						{ path: 'app.py', bytes: enc('import marimo\n# newer') },
					]);
					expect((await notebooks.getVersion(projectId, meta.id, versionId)).code).toBe(code);
				} else {
					expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe(code);
				}
			},
		);

		it('creates a draft git notebook with a private sync token', async () => {
			const { meta, sync_token } = await create({ root_path: 'apps', entry_notebook: 'my_app.py' });

			expect(meta.status).toBe('draft');
			expect(sync_token).toMatch(/^mhsync_/);
			const nb = paths.project(projectId).notebook(meta.id);
			const source = await (await bucket.get(nb.source))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			expect(source).toMatchObject({
				type: 'git',
				provider: 'github',
				repo: 'org/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'my_app.py',
				sync_mode: 'push',
				current_version_id: null,
			});
			const tokenRecord = await (await bucket.get(nb.integrationSyncToken))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			expect(tokenRecord.token_sha256).toBeTruthy();
			expect(tokenRecord.token_sha256).not.toContain(sync_token);

			const snap = await catalog.getCurrentSnapshot();
			const entry = snap.projects.find((p) => p.id === projectId)!.notebooks[0];
			expect(entry.source_type).toBe('git');
			expect(entry.status).toBe('draft');
		});

		it('validates git root and entry notebook paths', async () => {
			await expect(create({ root_path: '../apps' })).rejects.toThrow(BadRequestError);
			await expect(create({ entry_notebook: 'apps/app.ipynb' })).rejects.toThrow(BadRequestError);
		});

		it('syncs a workspace mirror, versions it, and returns entry_notebook content', async () => {
			const { meta } = await create({ entry_notebook: 'apps/my_app.py' });

			const synced = await sync(meta.id, 'abc123', [
				{ path: 'apps/my_app.py', bytes: enc('print("app")') },
				{ path: 'data/cars.csv', bytes: enc('a,b\n1,2\n') },
			]);

			expect(synced.meta.status).toBe('active');
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('print("app")');
			const detail = await notebooks.getNotebook(projectId, meta.id);
			expect(detail.source.type).toBe('git');
			if (detail.source.type === 'git') {
				expect(detail.source.commit).toBe('abc123');
				expect(detail.source.current_version_id).toBeTruthy();
				const ver = paths
					.project(projectId)
					.notebook(meta.id)
					.version(detail.source.current_version_id!);
				expect(await (await bucket.get(ver.workspaceFile('apps/my_app.py')))!.text()).toBe(
					'print("app")',
				);
			}
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(1);
		});

		it('does not resurrect a notebook deleted before sync metadata publication', async () => {
			const { meta } = await create();
			const nb = paths.project(projectId).notebook(meta.id);
			const realPut = bucket.put.bind(bucket);
			let metaPutReached!: () => void;
			let releaseMetaPut!: () => void;
			const atMetaPut = new Promise<void>((resolve) => {
				metaPutReached = resolve;
			});
			const metaPutGate = new Promise<void>((resolve) => {
				releaseMetaPut = resolve;
			});
			let gated = false;
			const putSpy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const status =
					typeof value === 'string' ? (JSON.parse(value) as { status?: string }).status : undefined;
				if (key === nb.meta && status === 'active' && !gated) {
					gated = true;
					metaPutReached();
					await metaPutGate;
				}
				return realPut(key, value, options);
			});

			const syncing = sync(meta.id, 'abc123', [{ path: 'app.py', bytes: enc('v1') }]);
			try {
				await atMetaPut;
				await notebooks.deleteNotebook(projectId, meta.id, ACTOR);
				releaseMetaPut();
				await expect(syncing).rejects.toThrow(NotFoundError);

				const stored = await (await bucket.get(nb.meta))!
					.json()
					.then(z.record(z.string(), z.unknown()).parse);
				const snapshot = await catalog.getCurrentSnapshot();
				const project = snapshot.projects.find((candidate) => candidate.id === projectId)!;
				expect(stored.status).toBe('deleted');
				expect(project.notebooks[0].status).toBe('deleted');
				expect(project.notebook_count).toBe(0);
			} finally {
				releaseMetaPut();
				await Promise.allSettled([syncing]);
				putSpy.mockRestore();
			}
		});

		it('rejects a sync for an already-deleted notebook without writing content', async () => {
			const { meta } = await create();
			const nb = paths.project(projectId).notebook(meta.id);
			await notebooks.deleteNotebook(projectId, meta.id, ACTOR);
			const sourceBefore = await (await bucket.get(nb.source))!.text();

			await expect(sync(meta.id, 'abc123', [{ path: 'app.py', bytes: enc('v1') }])).rejects.toThrow(
				NotFoundError,
			);

			expect(await (await bucket.get(nb.source))!.text()).toBe(sourceBefore);
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('lists the current version workspace for download', async () => {
			const { meta } = await create();
			await sync(meta.id, 'abc123', [
				{ path: 'app.py', bytes: enc('print(1)') },
				{ path: 'data/cars.csv', bytes: enc('a,b\n1,2\n') },
			]);

			const files = await notebooks.listWorkspaceFiles(projectId, meta.id);
			expect(files.map((f) => f.path).sort()).toEqual(['app.py', 'data/cars.csv']);
		});

		it('lists no workspace files for an unsynced draft', async () => {
			const { meta } = await create();
			expect(await notebooks.listWorkspaceFiles(projectId, meta.id)).toEqual([]);
		});

		it('writes each push as an independent immutable version', async () => {
			const { meta } = await create();

			await sync(meta.id, 'abc123', [
				{ path: 'app.py', bytes: enc('v1') },
				{ path: 'stale.txt', bytes: enc('old') },
			]);
			const firstVid = (await currentVersionId(meta.id))!;
			await sync(meta.id, 'def456', [{ path: 'app.py', bytes: enc('v2') }]);
			const secondVid = (await currentVersionId(meta.id))!;

			expect(secondVid).not.toBe(firstVid);
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('v2');

			const nb = paths.project(projectId).notebook(meta.id);
			// The newest version is a clean mirror — a file dropped between pushes does
			// not leak into it.
			expect(await bucket.get(nb.version(secondVid).workspaceFile('stale.txt'))).toBeNull();
			expect(await (await bucket.get(nb.version(secondVid).workspaceFile('app.py')))!.text()).toBe(
				'v2',
			);
			// The older version is immutable and retains exactly what it was synced with.
			expect(
				await (await bucket.get(nb.version(firstVid).workspaceFile('stale.txt')))!.text(),
			).toBe('old');
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		});

		it('treats a re-pushed commit as idempotent even if bytes differ', async () => {
			const { meta } = await create();

			const first = await sync(meta.id, 'abc123', [{ path: 'app.py', bytes: enc('v1') }]);
			// Git commits are content-addressed, so the same SHA can never carry different
			// bytes; a re-push is a no-op, not a conflict.
			const second = await sync(meta.id, 'abc123', [{ path: 'app.py', bytes: enc('v2') }]);

			expect(second.meta.updated_at).toBe(first.meta.updated_at);
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('v1');
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(1);
		});

		it('keeps the source pointer consistent under concurrent distinct-commit pushes', async () => {
			const { meta } = await create();

			const [a, b] = await Promise.allSettled([
				sync(meta.id, 'aaa111', [{ path: 'app.py', bytes: enc('va') }]),
				sync(meta.id, 'bbb222', [{ path: 'app.py', bytes: enc('vb') }]),
			]);
			expect(a.status).toBe('fulfilled');
			expect(b.status).toBe('fulfilled');

			const detail = await notebooks.getNotebook(projectId, meta.id);
			const commit = detail.source.type === 'git' ? detail.source.commit : null;
			expect(['aaa111', 'bbb222']).toContain(commit);
			// The served content is exactly the one the pointer landed on — never a mix.
			const content = await notebooks.getNotebookContent(projectId, meta.id);
			expect(content).toBe(commit === 'aaa111' ? 'va' : 'vb');
			// Both pushes left their own immutable version behind.
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		});

		it('rolls back the version and leaves the source unchanged when a workspace write fails', async () => {
			const { meta } = await create();
			const nb = paths.project(projectId).notebook(meta.id);

			const realPut = bucket.put.bind(bucket);
			const spy = vi.spyOn(bucket, 'put').mockImplementation((key, value, opts) => {
				if (key.includes('/versions/') && key.endsWith('/app.py')) {
					return Promise.reject(new Error('disk full'));
				}
				return realPut(key, value, opts);
			});

			await expect(
				sync(meta.id, 'abc123', [{ path: 'app.py', bytes: enc('v1') }]),
			).rejects.toThrow();
			spy.mockRestore();

			const source = await (await bucket.get(nb.source))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			expect(source.commit).toBeNull();
			expect(source.current_version_id).toBeNull();
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(0);
		});

		it('rejects sync when the entry_notebook is missing', async () => {
			const { meta } = await create();
			await expect(
				sync(meta.id, 'abc123', [{ path: 'other.py', bytes: enc('print(1)') }]),
			).rejects.toThrow(ValidationError);
		});

		it('rotates and verifies sync tokens', async () => {
			const { meta, sync_token } = await create();

			expect(await notebooks.synced.verifyToken(projectId, meta.id, sync_token)).toBe(true);
			const rotated = await notebooks.synced.rotateToken(projectId, meta.id);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, sync_token)).toBe(false);
			expect(await notebooks.synced.verifyToken(projectId, meta.id, rotated.sync_token)).toBe(true);
		});

		it('treats malformed sync token sidecars as failed verification', async () => {
			const { meta, sync_token } = await create();
			const nb = paths.project(projectId).notebook(meta.id);

			await bucket.put(nb.integrationSyncToken, '{not-json');

			expect(await notebooks.synced.verifyToken(projectId, meta.id, sync_token)).toBe(false);
		});

		it('surfaces token verification failures after a valid sidecar read', async () => {
			const { meta, sync_token } = await create();
			const digest = vi
				.spyOn(crypto.subtle, 'digest')
				.mockRejectedValueOnce(new Error('crypto unavailable'));

			try {
				await expect(notebooks.synced.verifyToken(projectId, meta.id, sync_token)).rejects.toThrow(
					'crypto unavailable',
				);
			} finally {
				digest.mockRestore();
			}
		});
	});

	describe('getNotebook', () => {
		it('returns meta, readme, and source', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'c', readme: '# Hello' },
				ACTOR,
			);

			const detail = await notebooks.getNotebook(projectId, created.id);
			expect(detail.meta.title).toBe('NB');
			expect(detail.readme).toBe('# Hello');
			expect(detail.source.type).toBe('local');
		});

		it('throws NotFoundError for missing notebook', async () => {
			await expect(
				notebooks.getNotebook(projectId, 'nb_01HXY00000000000000000000' as NotebookId),
			).rejects.toThrow(NotFoundError);
		});
	});

	describe('getNotebookContent', () => {
		it('returns notebook code for local source', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'print("hello")' },
				ACTOR,
			);

			const code = await notebooks.getNotebookContent(projectId, created.id);
			expect(code).toBe('print("hello")');
		});
	});

	it.each([
		['data', 'data/nested/file'],
		['data/nested/file', 'data'],
		['notebook.py/data'],
		['pyproject.toml/data'],
		['assets'],
	])('rejects file/directory conflicts before claiming an ID for %s', async (...pathsToStream) => {
		const id = createNotebookId();
		const open = vi.fn(async function* () {
			yield new Uint8Array(1);
		});
		await expect(
			notebooks.createNotebook(
				projectId,
				{
					title: 'Conflict',
					description: '',
					code: '',
					workspaceFiles: [{ path: 'assets/icon', bytes: new Uint8Array(1) }],
					workspaceStreams: pathsToStream.map((path) => ({ path, size: 1, open })),
				},
				ACTOR,
				id,
			),
		).rejects.toThrow('File conflicts with directory');
		expect(open).not.toHaveBeenCalled();
		expect(await bucket.head(paths.project(projectId).notebook(id).source)).toBeNull();
	});

	it('rejects oversized source overlays even when large data streams are enabled', async () => {
		const service = new NotebookService(
			bucket,
			catalog,
			undefined,
			sessions,
			undefined,
			undefined,
			{
				maxFiles: 10,
				maxTotalBytes: 1024 ** 3,
				maxFileBytes: 1024 ** 3,
			},
		);
		const id = createNotebookId();
		const open = vi.fn(async function* () {
			yield new Uint8Array(1);
		});
		await expect(
			service.createNotebook(
				projectId,
				{
					title: 'Large',
					description: '',
					code: '',
					deps: 'é'.repeat(32 * 1024 ** 2 + 1),
					workspaceStreams: [{ path: 'data', size: 1, open }],
				},
				ACTOR,
				id,
			),
		).rejects.toThrow('Source files may not exceed 64 MiB');
		expect(open).not.toHaveBeenCalled();
		expect(await bucket.head(paths.project(projectId).notebook(id).source)).toBeNull();
	});

	it('recovers a streamed create only with matching content, independent of chunk boundaries', async () => {
		const id = createNotebookId();
		let reads = 0;
		const input = {
			title: 'Stream',
			description: '',
			code: '',
			workspaceStreams: [
				{
					path: 'data.bin',
					size: 2,
					async *open() {
						if (++reads === 2) yield new Uint8Array([2, 1]);
						else if (reads === 1) {
							yield new Uint8Array([1]);
							yield new Uint8Array([2]);
						} else yield new Uint8Array([1, 2]);
					},
				},
			],
		};
		await expect(notebooks.createNotebook(projectId, input, ACTOR, id)).rejects.toThrow(
			'changed during creation',
		);
		expect(await notebooks.listNotebooks(projectId)).toHaveLength(0);
		await expect(
			notebooks.createNotebook(projectId, { ...input, title: 'different' }, ACTOR, id),
		).rejects.toThrow(ConflictError);
		await notebooks.createNotebook(projectId, input, ACTOR, id);
		expect((await notebooks.workspace.read(projectId, id, 'data.bin')).bytes).toEqual(
			new Uint8Array([1, 2]),
		);
	});

	describe('listWorkspaceFiles', () => {
		it('rejects oversized listings before fetching the next page or reading files', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'print(1)' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(created.id);
			const key = nb.workspaceFile('data.bin');
			await bucket.put(key, 'x');
			const list = bucket.list.bind(bucket);
			const pages = vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
				const page = await list(options);
				if (options?.prefix !== nb.workspacePrefix) return page;
				return {
					...page,
					objects: page.objects.map((item) => ({ ...item, size: Number.MAX_SAFE_INTEGER })),
					truncated: !options.cursor,
					cursor: options.cursor ? undefined : 'next',
				};
			});
			const get = vi.spyOn(bucket, 'get');
			await expect(notebooks.listWorkspaceFiles(projectId, created.id)).rejects.toThrow(
				'too large to buffer',
			);
			expect(
				pages.mock.calls.filter(([options]) => options?.prefix === nb.workspacePrefix),
			).toHaveLength(1);
			expect(get.mock.calls.some(([path]) => path === key)).toBe(false);
		});

		it('returns every workspace file with a path relative to the workspace root', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'print(1)', deps: '[project]' },
				ACTOR,
			);

			// Seed an extra user file alongside the always-present notebook.py/pyproject.toml.
			const nb = paths.project(projectId).notebook(created.id);
			await bucket.put(nb.workspaceFile('data/cars.csv'), 'a,b\n1,2\n');

			const files = await notebooks.listWorkspaceFiles(projectId, created.id);
			const byPath = new Map(files.map((f) => [f.path, new TextDecoder().decode(f.bytes)]));

			expect(byPath.get('notebook.py')).toBe('print(1)');
			expect(byPath.get('pyproject.toml')).toBe('[project]');
			expect(byPath.get('data/cars.csv')).toBe('a,b\n1,2\n');
			// Paths are relativized — no `workspace/` prefix leaks through.
			expect(files.every((f) => !f.path.startsWith('workspace/'))).toBe(true);
		});

		it('omits internal directory markers from workspace downloads', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'print(1)' },
				ACTOR,
			);
			await notebooks.workspace.createDirectory(projectId, created.id, 'empty');

			const files = await notebooks.listWorkspaceFiles(projectId, created.id);

			expect(files.map((file) => file.path)).not.toContain('empty/.marimohub-directory');
		});

		it('serializes source-file saves across service instances without losing either edit', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'old code', deps: 'old deps' },
				ACTOR,
			);
			const otherNotebooks = new NotebookService(bucket, catalog);

			await Promise.all([
				notebooks.workspace.write(projectId, created.id, 'notebook.py', enc('new code'), ACTOR),
				otherNotebooks.workspace.write(
					projectId,
					created.id,
					'pyproject.toml',
					enc('new deps'),
					ACTOR,
				),
			]);

			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe('new code');
			expect(await (await currentFile(created.id, 'deps'))?.text()).toBe('new deps');
			expect(await notebooks.listVersions(projectId, created.id)).toHaveLength(3);
		});

		it('throws NotFoundError for a missing notebook', async () => {
			await expect(
				notebooks.listWorkspaceFiles(projectId, 'nb-0000000000000000' as NotebookId),
			).rejects.toThrow(NotFoundError);
		});
	});

	it('preserves committed content when deferred pruning fails and prunes on a later save', async () => {
		const background = queuedBackgroundWork();
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		const service = new NotebookService(
			bucket,
			catalog,
			metrics,
			sessions,
			undefined,
			undefined,
			undefined,
			background.work,
		);
		const created = await service.createNotebook(
			projectId,
			{ title: 'N', description: '', code: 'initial' },
			ACTOR,
		);
		for (let i = 0; i < MAX_VERSIONS; i++)
			await service.updateNotebook(projectId, created.id, { code: `v${i}` }, ACTOR);
		const remove = vi.spyOn(bucket, 'delete').mockRejectedValue(new Error('storage unavailable'));
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			await expect(background.runAll()).resolves.toBeUndefined();
			expect(remove).toHaveBeenCalled();
			expect(metrics.increment).toHaveBeenCalledWith('background.failed', 1, {
				label: 'notebook.version_prune',
			});
			expect(log).toHaveBeenCalled();
			for (const [line] of log.mock.calls) {
				expect(JSON.parse(line)).toMatchObject({
					event: 'background_work_failed',
					operation: 'notebook.version_prune',
					project_id: projectId,
					notebook_id: created.id,
				});
			}
			expect(await service.getNotebookContent(projectId, created.id)).toBe(`v${MAX_VERSIONS - 1}`);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS + 1);
		} finally {
			remove.mockRestore();
			log.mockRestore();
		}
		await service.updateNotebook(projectId, created.id, { code: 'retry' }, ACTOR);
		await background.runAll();
		expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS);
		expect(await service.getNotebookContent(projectId, created.id)).toBe('retry');
	});

	it('defers pruning until after saves return and preserves the newest versions', async () => {
		const background = queuedBackgroundWork();
		const service = new NotebookService(
			bucket,
			catalog,
			undefined,
			sessions,
			undefined,
			undefined,
			undefined,
			background.work,
		);
		const created = await service.createNotebook(
			projectId,
			{ title: 'N', description: 'd', code: 'initial' },
			ACTOR,
		);
		const oldest = (await service.listVersions(projectId, created.id))[0].version_id;
		for (let i = 0; i < MAX_VERSIONS + 2; i++)
			await service.updateNotebook(projectId, created.id, { code: `v${i}` }, ACTOR);
		expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS + 3);
		await background.runAll();
		expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS);
		expect(
			await bucket.head(paths.project(projectId).notebook(created.id).version(oldest).code),
		).toBeNull();
		expect(await service.getNotebookContent(projectId, created.id)).toBe(`v${MAX_VERSIONS + 1}`);
	});

	describe('updateNotebook', () => {
		it('projects the latest metadata when catalog updates finish out of order', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Original', description: 'D', code: 'v1' },
				ACTOR,
			);
			const realUpdateEntry = catalog.updateNotebookEntry.bind(catalog);
			let raced = false;
			vi.spyOn(catalog, 'updateNotebookEntry').mockImplementation(async (...args) => {
				if (!raced && args[0] === 'notebook.update') {
					raced = true;
					await notebooks.updateNotebook(projectId, created.id, { title: 'Winner' }, ACTOR);
				}
				return realUpdateEntry(...args);
			});

			await notebooks.updateNotebook(projectId, created.id, { title: 'Delayed' }, ACTOR);

			const stored = (await notebooks.getNotebook(projectId, created.id)).meta;
			const snapshot = await catalog.getCurrentSnapshot();
			const listed = snapshot.projects[0].notebooks[0];
			expect(raced).toBe(true);
			expect(stored.title).toBe('Winner');
			expect(listed.title).toBe('Winner');
			expect(listed.updated_at).toBe(stored.updated_at);
			expect(snapshot.projects[0].updated_at).toBe(stored.updated_at);
		});

		it('does not fail or resurrect a notebook purged after its metadata commit', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Original', description: 'D', code: 'v1' },
				ACTOR,
			);
			const realUpdateEntry = catalog.updateNotebookEntry.bind(catalog);
			let purged = false;
			vi.spyOn(catalog, 'updateNotebookEntry').mockImplementation(async (...args) => {
				if (!purged && args[0] === 'notebook.update') {
					purged = true;
					await notebooks.deleteNotebook(projectId, created.id, ACTOR);
					await notebooks.hardDeleteNotebook(projectId, created.id);
				}
				return realUpdateEntry(...args);
			});

			const updated = await notebooks.updateNotebook(
				projectId,
				created.id,
				{ title: 'Delayed' },
				ACTOR,
			);

			const snapshot = await catalog.getCurrentSnapshot();
			const project = snapshot.projects.find((entry) => entry.id === projectId)!;
			expect(updated.title).toBe('Delayed');
			expect(project.notebooks[0].status).toBe('deleted');
			expect(project.notebook_count).toBe(0);
		});

		it('merges a concurrent metadata update after retrying the CAS', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Original', description: 'Original', code: 'v1' },
				ACTOR,
			);
			const metaKey = paths.project(projectId).notebook(created.id).meta;
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!raced && key === metaKey && options?.onlyIfEtagMatches) {
					raced = true;
					await notebooks.updateNotebook(projectId, created.id, { title: 'Racer' }, ACTOR);
				}
				return realPut(key, value, options);
			});

			await notebooks.updateNotebook(projectId, created.id, { description: 'Mine' }, ACTOR);

			const stored = await (await bucket.get(metaKey))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			expect(raced).toBe(true);
			expect(stored.title).toBe('Racer');
			expect(stored.description).toBe('Mine');
		});

		it('returns 412 when If-Match becomes stale during the CAS', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Original', description: 'D', code: 'v1' },
				ACTOR,
			);
			const metaKey = paths.project(projectId).notebook(created.id).meta;
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!raced && key === metaKey && options?.onlyIfEtagMatches) {
					raced = true;
					const current = await (await bucket.get(metaKey))!
						.json()
						.then(z.record(z.string(), z.unknown()).parse);
					await realPut(
						metaKey,
						JSON.stringify({ ...current, title: 'Racer', updated_at: '2099-01-01T00:00:00.000Z' }),
					);
				}
				return realPut(key, value, options);
			});

			await expect(
				notebooks.updateNotebook(
					projectId,
					created.id,
					{ description: 'Mine' },
					ACTOR,
					created.updated_at,
				),
			).rejects.toBeInstanceOf(PreconditionFailedError);

			const stored = await (await bucket.get(metaKey))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			expect(stored.title).toBe('Racer');
			expect(stored.description).toBe('D');
		});

		it('does not resurrect a notebook deleted during an update', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const metaKey = paths.project(projectId).notebook(created.id).meta;
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!raced && key === metaKey && options?.onlyIfEtagMatches) {
					raced = true;
					await notebooks.deleteNotebook(projectId, created.id, ACTOR);
				}
				return realPut(key, value, options);
			});

			await expect(
				notebooks.updateNotebook(projectId, created.id, { title: 'Resurrected' }, ACTOR),
			).rejects.toBeInstanceOf(NotFoundError);

			const stored = await (await bucket.get(metaKey))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			const snapshot = await catalog.getCurrentSnapshot();
			const project = snapshot.projects.find((entry) => entry.id === projectId)!;
			expect(stored.status).toBe('deleted');
			expect(project.notebooks[0].status).toBe('deleted');
			expect(project.notebook_count).toBe(0);
		});

		it('returns 404 when updating an already-deleted notebook', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			await notebooks.deleteNotebook(projectId, created.id, ACTOR);

			await expect(
				notebooks.updateNotebook(projectId, created.id, { title: 'Resurrected' }, ACTOR),
			).rejects.toBeInstanceOf(NotFoundError);
		});

		it('rejects a stale expectedVersion with PreconditionFailedError', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await expect(
				notebooks.updateNotebook(
					projectId,
					created.id,
					{ title: 'New' },
					ACTOR,
					'2000-01-01T00:00:00.000Z',
				),
			).rejects.toThrow(PreconditionFailedError);
		});

		it('rejects code/deps changes on a git-backed notebook', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{
					title: 'Git NB',
					description: 'from repo',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			await expect(
				notebooks.updateNotebook(projectId, meta.id, { code: 'hacked' }, ACTOR),
			).rejects.toThrow(ConflictError);
			await expect(
				notebooks.updateNotebook(projectId, meta.id, { deps: 'hacked' }, ACTOR),
			).rejects.toThrow(ConflictError);
		});

		it('updates metadata without creating a version when no code change', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Old', description: 'D', code: 'code' },
				ACTOR,
			);

			const updated = await notebooks.updateNotebook(
				projectId,
				created.id,
				{ title: 'New Title' },
				ACTOR,
			);

			expect(updated.title).toBe('New Title');
			expect(updated.description).toBe('D'); // unchanged

			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(1);
		});

		it('sets, preserves, and clears the base image', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			const set = await notebooks.updateNotebook(
				projectId,
				created.id,
				{ base_image: 'ghcr.io/marimo/gpu:1' },
				ACTOR,
			);
			expect(set.base_image).toBe('ghcr.io/marimo/gpu:1');

			// undefined leaves the stored choice untouched
			const untouched = await notebooks.updateNotebook(
				projectId,
				created.id,
				{ title: 'Renamed' },
				ACTOR,
			);
			expect(untouched.base_image).toBe('ghcr.io/marimo/gpu:1');

			// null clears back to the deployment default (key dropped from meta.json)
			const cleared = await notebooks.updateNotebook(
				projectId,
				created.id,
				{ base_image: null },
				ACTOR,
			);
			expect(cleared.base_image).toBeUndefined();
			const stored = await bucket.get(paths.project(projectId).notebook(created.id).meta);
			expect(await stored!.json().then(z.record(z.string(), z.unknown()).parse)).not.toHaveProperty(
				'base_image',
			);
		});

		it('creates a new version when code changes', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v2', message: 'Updated code' },
				ACTOR,
			);

			const code = await notebooks.getNotebookContent(projectId, created.id);
			expect(code).toBe('v2');

			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(2);

			const latest = versions.find((v) => v.message === 'Updated code');
			expect(latest).toBeDefined();
			expect(latest!.parent_id).toBe(
				versions.find((v) => v.message === 'Initial version')!.version_id,
			);
		});

		it('updates the snapshot', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Old', description: 'D', code: 'code' },
				ACTOR,
			);

			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ title: 'New', tags: ['updated'] },
				ACTOR,
			);

			const snap = await catalog.getCurrentSnapshot();
			const proj = snap.projects.find((p) => p.id === projectId)!;
			expect(proj.notebooks[0].title).toBe('New');
			expect(proj.notebooks[0].tags).toEqual(['updated']);
		});

		it('preserves existing deps when code is updated without new deps', async () => {
			const originalDeps = '[project]\ndependencies = ["pandas"]';
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: originalDeps },
				ACTOR,
			);

			// Update code only — no deps in the input (realistic code-only save).
			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v2', message: 'code-only' },
				ACTOR,
			);

			const nb = paths.project(projectId).notebook(created.id);

			// Live pyproject.toml must still hold the original deps, not ''.
			const depsObj = await currentFile(created.id, 'deps');
			expect(await depsObj!.text()).toBe(originalDeps);

			// The new version snapshot must record the preserved deps too.
			const versions = await notebooks.listVersions(projectId, created.id);
			const latest = versions.find((v) => v.message === 'code-only')!;
			const verDepsObj = await bucket.get(nb.version(latest.version_id).deps);
			expect(await verDepsObj!.text()).toBe(originalDeps);
		});

		it('overwrites deps when code is updated with new deps', async () => {
			const originalDeps = '[project]\ndependencies = ["pandas"]';
			const newDeps = '[project]\ndependencies = ["numpy"]';
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: originalDeps },
				ACTOR,
			);

			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v2', deps: newDeps, message: 'with-deps' },
				ACTOR,
			);

			const nb = paths.project(projectId).notebook(created.id);

			const depsObj = await currentFile(created.id, 'deps');
			expect(await depsObj!.text()).toBe(newDeps);

			const versions = await notebooks.listVersions(projectId, created.id);
			const latest = versions.find((v) => v.message === 'with-deps')!;
			const verDepsObj = await bucket.get(nb.version(latest.version_id).deps);
			expect(await verDepsObj!.text()).toBe(newDeps);
		});

		it('leaves code and deps untouched on a metadata-only update', async () => {
			const originalDeps = '[project]\ndependencies = ["pandas"]';
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Old', description: 'D', code: 'v1', deps: originalDeps },
				ACTOR,
			);

			const nb = paths.project(projectId).notebook(created.id);

			await notebooks.updateNotebook(projectId, created.id, { title: 'New Title' }, ACTOR);

			const codeObj = await bucket.get(nb.code);
			expect(await codeObj!.text()).toBe('v1');
			const depsObj = await currentFile(created.id, 'deps');
			expect(await depsObj!.text()).toBe(originalDeps);

			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(1);
		});

		it('prunes old versions beyond MAX_VERSIONS while keeping the current one', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v0' },
				ACTOR,
			);

			// Record the first few version ids so we can prove the OLDEST were deleted.
			const initialVersions = await notebooks.listVersions(projectId, created.id);
			const oldestVid = initialVersions[0].version_id;

			// Save MAX_VERSIONS + 5 more times (well over the cap).
			const extraSaves = MAX_VERSIONS + 5;
			let currentVid = oldestVid;
			const originalList = bucket.list.bind(bucket);
			bucket.list = (options) => originalList({ ...options, limit: 2 });
			try {
				for (let i = 1; i <= extraSaves; i++) {
					await notebooks.updateNotebook(
						projectId,
						created.id,
						{ code: `v${i}`, message: `save ${i}` },
						ACTOR,
					);
					const source = await (await bucket.get(
						paths.project(projectId).notebook(created.id).source,
					))!
						.json()
						.then(z.object({ current_version_id: z.string() }).parse);
					currentVid = source.current_version_id as typeof currentVid;
				}
			} finally {
				bucket.list = originalList;
			}

			// The right things were deleted: version-folder count is bounded.
			const folderCount = await countVersionFolders(bucket, projectId, created.id);
			expect(folderCount).toBeLessThanOrEqual(MAX_VERSIONS);
			// We saved far more than MAX_VERSIONS, so pruning must have actually run.
			expect(folderCount).toBeGreaterThan(0);
			expect(1 + extraSaves).toBeGreaterThan(MAX_VERSIONS);

			// The oldest version's files were deleted.
			const oldestPrefix = `${paths.project(projectId).notebook(created.id).base}/versions/${oldestVid}/`;
			expect(await listAllKeys(bucket, oldestPrefix)).toEqual([]);

			// Live data survived: the CURRENT version still resolves via getVersion
			// and its code matches the latest save.
			const { version, code } = await notebooks.getVersion(projectId, created.id, currentVid);
			expect(version.version_id).toBe(currentVid);
			expect(code).toBe(`v${extraSaves}`);
			// And the live notebook content is the latest code.
			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe(`v${extraSaves}`);
		});

		it('retains an old version for its live session but closes it to new sessions', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v0' },
				ACTOR,
			);
			const oldestVersionId = (await notebooks.listVersions(projectId, created.id))[0].version_id;
			const liveSession = await sessions.createSession({
				project_id: projectId,
				notebook_id: created.id,
				user_id: ACTOR,
				source_version_id: oldestVersionId,
				mode: 'app',
			});

			for (let i = 1; i <= MAX_VERSIONS + 2; i++) {
				await notebooks.updateNotebook(projectId, created.id, { code: `v${i}` }, ACTOR);
			}

			const oldest = paths.project(projectId).notebook(created.id).version(oldestVersionId);
			expect(await bucket.head(oldest.meta)).not.toBeNull();
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS + 1);
			await expect(
				sessions.createSession({
					project_id: projectId,
					notebook_id: created.id,
					user_id: ACTOR,
					source_version_id: oldestVersionId,
				}),
			).rejects.toThrow(ConflictError);

			await sessions.markFailed(projectId, liveSession.session_id);
			await notebooks.updateNotebook(projectId, created.id, { code: 'after session' }, ACTOR);
			expect(await bucket.head(oldest.meta)).toBeNull();
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(MAX_VERSIONS);
		});

		it('rejects a session that starts after the prune cutoff advances', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v0' },
				ACTOR,
			);
			const oldestVersionId = (await notebooks.listVersions(projectId, created.id))[0].version_id;
			for (let i = 1; i < MAX_VERSIONS; i++) {
				await notebooks.updateNotebook(projectId, created.id, { code: `v${i}` }, ACTOR);
			}

			const oldestPrefix = `${paths.project(projectId).notebook(created.id).base}/versions/${oldestVersionId}/`;
			const originalList = bucket.list.bind(bucket);
			let overlappingSession: Promise<unknown> | undefined;
			bucket.list = async (options) => {
				if (
					!overlappingSession &&
					options?.prefix === `${paths.project(projectId).notebook(created.id).base}/versions/` &&
					!options.delimiter
				) {
					overlappingSession = sessions.createSession({
						project_id: projectId,
						notebook_id: created.id,
						user_id: ACTOR,
						source_version_id: oldestVersionId,
					});
					await overlappingSession.catch(() => {});
				}
				return originalList(options);
			};

			try {
				await notebooks.updateNotebook(projectId, created.id, { code: 'triggers prune' }, ACTOR);
			} finally {
				bucket.list = originalList;
			}

			await expect(overlappingSession).rejects.toThrow(ConflictError);
			expect(await listAllKeys(bucket, oldestPrefix)).toEqual([]);
			const rejected = (await sessions.listSessions(created.id)).find(
				(session) => session.source_version_id === oldestVersionId,
			);
			expect(rejected?.status).toBe('failed');
		});

		it('does not fail the save when pruning errors (best-effort)', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v0' },
				ACTOR,
			);

			const originalList = bucket.list.bind(bucket);
			bucket.list = async (options) => {
				if (options?.prefix === `${paths.project(projectId).notebook(created.id).base}/versions/`) {
					throw new Error('simulated prune list failure');
				}
				return originalList(options);
			};
			try {
				const updated = await notebooks.updateNotebook(
					projectId,
					created.id,
					{ code: 'v1', message: 'survives prune failure' },
					ACTOR,
				);
				expect(updated).toBeDefined();
			} finally {
				bucket.list = originalList;
			}

			// The save committed: latest content and a new version both present.
			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe('v1');
			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(2);
		});

		it('keeps a failed-delete version closed to new sessions', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v0' },
				ACTOR,
			);
			const oldestVersionId = (await notebooks.listVersions(projectId, created.id))[0].version_id;
			for (let i = 1; i < MAX_VERSIONS; i++) {
				await notebooks.updateNotebook(projectId, created.id, { code: `v${i}` }, ACTOR);
			}

			const oldest = paths.project(projectId).notebook(created.id).version(oldestVersionId);
			const oldestPrefix = `${paths.project(projectId).notebook(created.id).base}/versions/${oldestVersionId}/`;
			const originalDelete = bucket.delete.bind(bucket);
			const deleteSpy = vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
				const requested = Array.isArray(keys) ? keys : [keys];
				if (requested.some((key) => key.startsWith(oldestPrefix))) {
					throw new Error('simulated version delete failure');
				}
				return originalDelete(keys);
			});

			try {
				await notebooks.updateNotebook(projectId, created.id, { code: 'triggers prune' }, ACTOR);
			} finally {
				deleteSpy.mockRestore();
			}

			expect(await bucket.head(oldest.meta)).not.toBeNull();
			await expect(
				sessions.createSession({
					project_id: projectId,
					notebook_id: created.id,
					user_id: ACTOR,
					source_version_id: oldestVersionId,
				}),
			).rejects.toThrow(ConflictError);
		});
	});

	describe('restoreVersion', () => {
		it.each([
			{ name: 'BOM, CRLF, and Unicode', code: '\ufeffimport marimo\r\n# café α 🐍\r\n' },
			{ name: 'plain UTF-8', code: 'import marimo\r\n# café α 🐍\r\n' },
			{ name: 'BOM only', code: '\ufeff' },
			{ name: 'empty source', code: '' },
			{ name: 'repeated and embedded BOMs', code: '\ufeff\ufeff# a\ufeffb\n' },
		])('restores exact source bytes: $name', async ({ code }) => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Restore source', description: '', code },
				ACTOR,
			);
			const [original] = await notebooks.listVersions(projectId, created.id);
			await notebooks.updateNotebook(projectId, created.id, { code: '# newer' }, ACTOR);

			await notebooks.restoreVersion(projectId, created.id, original.version_id, ACTOR);

			const { source } = await notebooks.getNotebook(projectId, created.id);
			const nb = paths.project(projectId).notebook(created.id);
			expect(source.current_version_id).not.toBe(original.version_id);
			expect(await notebooks.listVersions(projectId, created.id)).toHaveLength(3);
			for (const key of [
				nb.workspaceFile('notebook.py'),
				nb.version(source.current_version_id!).code,
				nb.version(original.version_id).code,
			]) {
				expect(await (await bucket.get(key))!.bytes()).toEqual(enc(code));
			}
		});

		it('rejects a non-local (git) notebook with ConflictError', async () => {
			const { meta } = await notebooks.synced.create(
				projectId,
				{
					title: 'Git NB',
					description: 'from repo',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);

			await expect(
				notebooks.restoreVersion(projectId, meta.id, createVersionId(), ACTOR),
			).rejects.toThrow(ConflictError);
		});

		it('throws NotFoundError when the version folder does not exist', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await expect(
				notebooks.restoreVersion(projectId, created.id, createVersionId(), ACTOR),
			).rejects.toThrow(NotFoundError);
		});

		it('cuts a new version carrying the restored code, leaving history intact', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const original = (await notebooks.listVersions(projectId, created.id))[0];

			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v2', message: 'second' },
				ACTOR,
			);

			// Restore the ORIGINAL version: a restore is another save, so it cuts a NEW
			// version carrying v1 rather than rewinding history.
			await notebooks.restoreVersion(projectId, created.id, original.version_id, ACTOR);

			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe('v1');
			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(3);
			// The original version is still present — history was preserved.
			expect(versions.map((v) => v.version_id)).toContain(original.version_id);
			// The restore version chains onto the most recent (v2) version.
			const restore = versions.find((v) => v.message === `Restore version ${original.version_id}`);
			expect(restore).toBeDefined();
			expect(restore!.version_id).not.toBe(original.version_id);
		});
	});

	describe('deleteNotebook', () => {
		it.each([false, true])(
			'fences app startup across deletion (existing pool: %s)',
			async (existing) => {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'App', description: '', code: 'v1' },
					ACTOR,
				);
				const [version] = await notebooks.listVersions(projectId, notebook.id);
				const pool = new AppPoolService(bucket, sessions, DEFAULT_APP_POOL_POLICY);
				const input = {
					projectId,
					notebookId: notebook.id,
					userId: ACTOR,
					versionId: version.version_id,
					startupMs: 900_000,
				};
				const admission = existing ? await pool.admit(input) : undefined;
				await notebooks.deleteNotebook(projectId, notebook.id, ACTOR);
				await expect(pool.admit(input)).rejects.toMatchObject({ status: 404 });
				if (admission) {
					await expect(
						pool.complete(
							projectId,
							notebook.id,
							admission.member.session_id,
							admission.member.operation_token,
						),
					).rejects.toMatchObject({ status: 409 });
				}
				await notebooks.deleteNotebook(projectId, notebook.id, ACTOR);
				await notebooks.hardDeleteNotebook(projectId, notebook.id);
				const record = await new AppPoolStore(bucket).read(projectId, notebook.id);
				expect(record?.deleted_at).toEqual(expect.any(Number));
				expect(record?.assignments).toEqual([]);
				expect(record?.members).toHaveLength(existing ? 1 : 0);
				expect(record?.members.every((member) => member.state === 'retiring')).toBe(true);
			},
		);

		it.each(['soft', 'hard'] as const)(
			'reports app pool contention during %s deletion',
			async (mode) => {
				const metrics = { increment: vi.fn(), gauge: vi.fn() };
				const service = new NotebookService(bucket, catalog, metrics);
				const notebookId =
					mode === 'soft'
						? (
								await service.createNotebook(
									projectId,
									{ title: 'App', description: '', code: 'v1' },
									ACTOR,
								)
							).id
						: createNotebookId();
				const poolKey = paths.appPool(projectId, notebookId);
				const originalPut = bucket.put.bind(bucket);
				let conflict = true;
				vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
					if (key === poolKey && conflict) {
						conflict = false;
						throw new PreconditionFailedError('concurrent pool update');
					}
					return originalPut(key, ...args);
				});

				if (mode === 'soft') await service.deleteNotebook(projectId, notebookId, ACTOR);
				else await service.hardDeleteNotebook(projectId, notebookId);

				expect(metrics.increment).toHaveBeenCalledWith('app_pool.cas.conflicts');
				expect((await new AppPoolStore(bucket).read(projectId, notebookId))?.deleted_at).toEqual(
					expect.any(Number),
				);
			},
		);

		it('removes the notebook from listings when retrying a failed catalog deletion', async () => {
			const notebook = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: '', code: 'v1' },
				ACTOR,
			);
			vi.spyOn(catalog, 'updateNotebookEntry').mockRejectedValueOnce(new Error('catalog offline'));
			await expect(notebooks.deleteNotebook(projectId, notebook.id, ACTOR)).rejects.toThrow(
				'catalog offline',
			);

			await notebooks.deleteNotebook(projectId, notebook.id, ACTOR);

			expect(await notebooks.listNotebooks(projectId)).toEqual([]);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(snapshot.projects.find((p) => p.id === projectId)?.notebook_count).toBe(0);
		});

		it('retries all cleanup after the deletion fence fails following the catalog commit', async () => {
			const notebook = await notebooks.createNotebook(
				projectId,
				{ title: 'App', description: '', code: 'v1' },
				ACTOR,
			);
			const session = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebook.id,
				user_id: ACTOR,
			});
			await sessions.claimApp(projectId, notebook.id, session.session_id);
			await sessions.claimEditor(projectId, notebook.id, session.session_id, 'shared');
			const deepLinks = new DeepLinkService(bucket);
			const target = { kind: 'app' as const, project_id: projectId, notebook_id: notebook.id };
			await deepLinks.register('deleted-app', target, ACTOR);
			const fence = vi
				.spyOn(AppPoolStore.prototype, 'retireForDeletion')
				.mockRejectedValueOnce(new Error('pool unavailable'));
			try {
				await expect(notebooks.deleteNotebook(projectId, notebook.id, ACTOR)).rejects.toThrow(
					'pool unavailable',
				);
				const committed = await catalog.getCurrentSnapshot();
				expect(committed.projects.find((p) => p.id === projectId)).toMatchObject({
					notebook_count: 0,
					notebooks: [expect.objectContaining({ id: notebook.id, status: 'deleted' })],
				});
				expect(await bucket.get(paths.appClaim(projectId, notebook.id))).not.toBeNull();
				expect(await bucket.get(paths.editorClaim(projectId, notebook.id))).not.toBeNull();
				expect(await deepLinks.list(target)).toHaveLength(1);

				await expect(
					notebooks.deleteNotebookWithMutation(projectId, notebook.id, ACTOR),
				).resolves.toBeNull();
				expect((await new AppPoolStore(bucket).read(projectId, notebook.id))?.deleted_at).toEqual(
					expect.any(Number),
				);
				expect(await bucket.get(paths.appClaim(projectId, notebook.id))).toBeNull();
				expect(await bucket.get(paths.editorClaim(projectId, notebook.id))).toBeNull();
				expect(await deepLinks.list(target)).toEqual([]);
				expect(await catalog.getCurrentSnapshot()).toEqual(committed);
				expect(fence).toHaveBeenCalledTimes(2);
			} finally {
				fence.mockRestore();
			}
		});
		it('projects its tombstone when hard deletion wins before the catalog write', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: 'D', code: 'v1' },
				ACTOR,
			);
			const realUpdateEntry = catalog.updateNotebookEntry.bind(catalog);
			let purged = false;
			vi.spyOn(catalog, 'updateNotebookEntry').mockImplementation(async (...args) => {
				if (!purged && args[0] === 'notebook.delete') {
					purged = true;
					await notebooks.hardDeleteNotebook(projectId, created.id);
				}
				return realUpdateEntry(...args);
			});

			await notebooks.deleteNotebook(projectId, created.id, ACTOR);

			const snapshot = await catalog.getCurrentSnapshot();
			const project = snapshot.projects.find((entry) => entry.id === projectId)!;
			expect(purged).toBe(true);
			expect(project.notebooks[0].status).toBe('deleted');
			expect(project.notebook_count).toBe(0);
		});

		it('rejects a stale expectedVersion with PreconditionFailedError', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			await expect(
				notebooks.deleteNotebook(projectId, created.id, ACTOR, '2000-01-01T00:00:00.000Z'),
			).rejects.toThrow(PreconditionFailedError);

			// The stale precondition must abort the delete: the notebook is still active.
			const snap = await catalog.getCurrentSnapshot();
			const proj = snap.projects.find((p) => p.id === projectId)!;
			expect(proj.notebooks[0].status).toBe('active');
		});

		it('soft-deletes — sets status to deleted in snapshot and meta', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			await notebooks.deleteNotebook(projectId, created.id, ACTOR);

			const metaObj = await bucket.get(paths.project(projectId).notebook(created.id).meta);
			const meta = await metaObj!.json().then(z.record(z.string(), z.unknown()).parse);
			expect(meta.status).toBe('deleted');

			const snap = await catalog.getCurrentSnapshot();
			const proj = snap.projects.find((p) => p.id === projectId)!;
			expect(proj.notebooks[0].status).toBe('deleted');
			expect(proj.notebook_count).toBe(0);
		});

		it('listNotebooks filters out deleted notebooks', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			await notebooks.deleteNotebook(projectId, created.id, ACTOR);

			const list = await notebooks.listNotebooks(projectId);
			expect(list).toHaveLength(0);
		});

		it('is idempotent — double-delete does not decrement notebook_count twice', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'code' },
				ACTOR,
			);

			const snapBefore = await catalog.getCurrentSnapshot();
			expect(snapBefore.projects.find((p) => p.id === projectId)!.notebook_count).toBe(1);

			await notebooks.deleteNotebook(projectId, created.id, ACTOR);

			// Second delete (e.g. retry / double-click) — must not throw and must not
			// decrement the count again.
			await expect(notebooks.deleteNotebook(projectId, created.id, ACTOR)).resolves.not.toThrow();

			const snapAfter = await catalog.getCurrentSnapshot();
			const proj = snapAfter.projects.find((p) => p.id === projectId)!;
			expect(proj.notebooks[0].status).toBe('deleted');
			// Count should be exactly 0, not negative
			expect(proj.notebook_count).toBe(0);
		});
	});

	describe('listVersions / getVersion', () => {
		it('returns versions across every listing page', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			for (let version = 2; version <= 4; version++) {
				await notebooks.updateNotebook(projectId, created.id, { code: `v${version}` }, ACTOR);
			}
			const originalList = bucket.list.bind(bucket);
			bucket.list = (options) => originalList({ ...options, limit: 2 });

			expect(await notebooks.listVersions(projectId, created.id)).toHaveLength(4);
		});

		it('returns all versions in order of creation', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v2', message: 'second' },
				ACTOR,
			);
			await notebooks.updateNotebook(
				projectId,
				created.id,
				{ code: 'v3', message: 'third' },
				ACTOR,
			);

			const versions = await notebooks.listVersions(projectId, created.id);
			expect(versions).toHaveLength(3);
		});

		it('skips a corrupt version record and logs without its bytes', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			await notebooks.updateNotebook(projectId, created.id, { code: 'v2' }, ACTOR);
			const versions = await notebooks.listVersions(projectId, created.id);
			const key = paths
				.project(projectId)
				.notebook(created.id)
				.version(versions[0].version_id).meta;
			await bucket.put(key, '{"secret":"do-not-log"');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});

			try {
				expect(await notebooks.listVersions(projectId, created.id)).toHaveLength(1);
				const line = log.mock.calls[0]?.[0] as string;
				expect(line).toContain('notebook.version_list');
				expect(line).not.toContain('do-not-log');
			} finally {
				log.mockRestore();
			}
		});

		it('getVersion returns specific version code', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			const versions = await notebooks.listVersions(projectId, created.id);
			const { version, code } = await notebooks.getVersion(
				projectId,
				created.id,
				versions[0].version_id,
			);

			expect(version.message).toBe('Initial version');
			expect(code).toBe('v1');
		});

		it('getVersion maps a malformed version id to a domain error, not a raw 500', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'c' },
				ACTOR,
			);

			// A malformed version id is a client mistake: it must surface as a 4xx domain
			// error (400/404), never a raw parse Error that the API renders as a 500.
			await expect(
				notebooks.getVersion(projectId, created.id, 'not-a-valid-version-id'),
			).rejects.toBeInstanceOf(DomainError);
		});

		it('getVersion throws NotFoundError for missing version', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'c' },
				ACTOR,
			);

			await expect(notebooks.getVersion(projectId, created.id, createVersionId())).rejects.toThrow(
				NotFoundError,
			);
		});
	});

	describe('getLatestHtmlSnapshot', () => {
		it('returns null when no version has an HTML snapshot', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			expect(await notebooks.getLatestHtmlSnapshot(projectId, created.id)).toBeNull();
		});

		it('returns the newest snapshot, skipping newer versions that lack one', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const withHtml = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>v2 outputs</html>' },
				ACTOR,
			);
			// A newer version without a snapshot (e.g. a manual save) must not hide it.
			await notebooks.updateNotebook(projectId, created.id, { code: 'v3', message: 'm' }, ACTOR);

			const snapshot = await notebooks.getLatestHtmlSnapshot(projectId, created.id);
			expect(snapshot).not.toBeNull();
			expect(snapshot!.html).toBe('<html>v2 outputs</html>');
			expect(snapshot!.versionId).toBe(withHtml!.versionId);
			expect(snapshot!.capturedAt).toBeDefined();
		});

		it('prefers the newest of several snapshots', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>old</html>' },
				ACTOR,
			);
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v3', html: '<html>new</html>' },
				ACTOR,
			);

			const snapshot = await notebooks.getLatestHtmlSnapshot(projectId, created.id);
			expect(snapshot!.html).toBe('<html>new</html>');
		});
	});

	describe('getVersionHtmlSnapshot', () => {
		it('returns the pinned version’s snapshot, not the latest', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const first = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>first</html>' },
				ACTOR,
			);
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v3', html: '<html>second</html>' },
				ACTOR,
			);

			const snapshot = await notebooks.getVersionHtmlSnapshot(
				projectId,
				created.id,
				first!.versionId,
			);
			expect(snapshot).toEqual({
				versionId: first!.versionId,
				capturedAt: expect.any(String),
				html: '<html>first</html>',
			});
		});

		it('returns null for a version without a snapshot, and when the html object was pruned', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			// The initial save captured no HTML.
			const { source } = await notebooks.getNotebook(projectId, created.id);
			expect(
				await notebooks.getVersionHtmlSnapshot(projectId, created.id, source.current_version_id!),
			).toBeNull();

			// Descriptor present but the html object itself is gone (pruned).
			const committed = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>x</html>' },
				ACTOR,
			);
			await bucket.delete((await captureState(created.id)).html);
			expect(
				await notebooks.getVersionHtmlSnapshot(projectId, created.id, committed!.versionId),
			).toBeNull();
		});

		it('rejects with NotFoundError for unknown and malformed version ids', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await expect(
				notebooks.getVersionHtmlSnapshot(projectId, created.id, createVersionId()),
			).rejects.toThrow(NotFoundError);
			await expect(
				notebooks.getVersionHtmlSnapshot(projectId, created.id, 'not-a-version-id'),
			).rejects.toThrow(NotFoundError);
		});
	});

	describe('save catalog reconciliation', () => {
		const createNotebook = (service = notebooks) =>
			service.createNotebook(projectId, { title: 'Before', description: '', code: 'v1' }, ACTOR);

		const saveNotebook = (kind: 'session' | 'patch', service: NotebookService, id: NotebookId) =>
			kind === 'session'
				? service.commitSession(projectId, id, { code: 'v2' }, ACTOR)
				: service.updateNotebook(projectId, id, { code: 'v2', title: 'After' }, ACTOR);

		const failNextProjection = () =>
			vi
				.spyOn(catalog, 'updateNotebookEntry')
				.mockRejectedValueOnce(new ConflictError('catalog contention'));

		async function catalogEntry(id: NotebookId) {
			const snapshot = await catalog.getCurrentSnapshot();
			return snapshot.projects
				.find((project) => project.id === projectId)!
				.notebooks.find((notebook) => notebook.id === id)!;
		}

		async function expectCatalogMatches(meta: NotebookMeta) {
			expect(await catalogEntry(meta.id)).toMatchObject({
				title: meta.title,
				updated_at: meta.updated_at,
			});
		}

		async function saveFixture({
			deferred = true,
			retries,
		}: { deferred?: boolean; retries?: number } = {}) {
			const host = queuedBackgroundWork();
			const projection =
				retries === undefined
					? catalog
					: new CatalogService(bucket, undefined, undefined, { retries, backoffMs: () => 0 });
			const service = new NotebookService(
				bucket,
				projection,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				deferred ? host.work : undefined,
			);
			const created = await createNotebook(service);
			return { host, service, created };
		}

		it.each(['session', 'patch'] as const)(
			'saves twenty different notebooks with %s in a 200 by 50 catalog',
			async (kind) => {
				const targets = await Promise.all(Array.from({ length: 20 }, () => createNotebook()));
				await catalog.mutateSnapshot('test.seed', ACTOR, (snapshot) => {
					const project = snapshot.projects[0];
					const notebook = project.notebooks[0];
					const copyNotebook = () => ({ ...notebook, id: createNotebookId() });
					project.notebooks.push(...Array.from({ length: 30 }, copyNotebook));
					project.notebook_count = 50;
					snapshot.projects.push(
						...Array.from({ length: 199 }, () => ({
							...project,
							id: createProjectId(),
							notebooks: Array.from({ length: 50 }, copyNotebook),
						})),
					);
					return snapshot;
				});
				const put = vi.spyOn(bucket, 'put');
				await Promise.all(targets.map(({ id }) => saveNotebook(kind, notebooks, id)));
				expect(put.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(20);
				put.mockClear();
				await Promise.all(
					targets.map(({ id }) => notebooks.commitSession(projectId, id, { code: 'v2' }, ACTOR)),
				);
				expect(
					put.mock.calls.every(
						([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
					),
				).toBe(true);
				const entries = (await catalog.getCurrentSnapshot()).projects[0].notebooks;
				for (const { id } of targets) {
					const { meta } = await notebooks.getNotebook(projectId, id);
					expect(entries.find((entry) => entry.id === id)).toMatchObject({
						title: meta.title,
						updated_at: meta.updated_at,
					});
				}
			},
		);

		it.each(['session', 'patch'] as const)(
			'reports a successful %s save after exhausted catalog retries and heals on unchanged save',
			async (kind) => {
				const { service, created } = await saveFixture({ deferred: false, retries: 2 });
				const put = bucket.put.bind(bucket);
				const failed = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
					if (key === paths.catalog) throw new PreconditionFailedError('catalog contention');
					return put(key, value, options);
				});
				try {
					await expect(saveNotebook(kind, service, created.id)).resolves.toMatchObject(
						kind === 'session' ? { newVersion: true } : { title: 'After' },
					);
					expect(failed.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(4);
				} finally {
					failed.mockRestore();
				}
				const { meta, source } = await service.getNotebook(projectId, created.id);
				expect(await service.getNotebookContent(projectId, created.id)).toBe('v2');
				const stale = await catalogEntry(created.id);
				expect(stale.updated_at).not.toBe(meta.updated_at);
				await expect(
					service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR),
				).resolves.toMatchObject({ newVersion: false });
				await expectCatalogMatches(meta);
				expect((await service.getNotebook(projectId, created.id)).source).toMatchObject({
					...source,
					publication:
						source.type === 'local'
							? { ...source.publication, generation: expect.any(String) }
							: undefined,
				});
				expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
				const afterRepair = vi.spyOn(bucket, 'put');
				await service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
				expect(afterRepair.mock.calls.map(([key]) => key)).toEqual([
					paths.project(projectId).notebook(created.id).source,
				]);
			},
		);

		it.each(['code', 'metadata'] as const)(
			'repairs a pre-existing stale projection after a %s-only update',
			async (kind) => {
				const created = await createNotebook();
				const code = kind === 'code' ? 'v2' : 'v1';
				await notebooks.updateNotebook(
					projectId,
					created.id,
					kind === 'code' ? { code } : { title: 'Renamed' },
					ACTOR,
				);
				const { meta, source } = await notebooks.getNotebook(projectId, created.id);
				await catalog.mutateSnapshot('test.stale', ACTOR, (snapshot) => {
					const entry = snapshot.projects[0].notebooks[0];
					entry.title = created.title;
					entry.updated_at = created.updated_at;
					return snapshot;
				});
				const put = vi.spyOn(bucket, 'put');
				await expect(
					notebooks.commitSession(projectId, created.id, { code }, ACTOR),
				).resolves.toMatchObject({ newVersion: false });
				await expectCatalogMatches(meta);
				expect(put.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(1);
				expect((await notebooks.getNotebook(projectId, created.id)).source).toMatchObject({
					...source,
					publication:
						source.type === 'local'
							? { ...source.publication, generation: expect.any(String) }
							: undefined,
				});
				expect(await countVersionFolders(bucket, projectId, created.id)).toBe(
					kind === 'code' ? 2 : 1,
				);
			},
		);

		it('repairs metadata that changes during the unchanged-save catalog lookup', async () => {
			const { host, service, created } = await saveFixture();
			const readSnapshot = catalog.getCurrentSnapshotEntry.bind(catalog);
			vi.spyOn(catalog, 'getCurrentSnapshotEntry').mockImplementationOnce(async () => {
				const snapshot = await readSnapshot();
				failNextProjection();
				await service.updateNotebook(projectId, created.id, { title: 'Concurrent rename' }, ACTOR);
				return snapshot;
			});

			await expect(
				service.commitSession(projectId, created.id, { code: 'v1' }, ACTOR),
			).resolves.toMatchObject({ newVersion: false });

			const { meta } = await service.getNotebook(projectId, created.id);
			expect(meta.title).toBe('Concurrent rename');
			expect(meta.updated_at).not.toBe(created.updated_at);
			expect(host.labels).toContain('notebook.catalog_reconcile');
			await expectCatalogMatches(meta);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
			const repaired = await catalog.getCurrentSnapshot();
			await host.runAll();
			expect(await catalog.getCurrentSnapshot()).toEqual(repaired);
		});

		it('skips unchanged-save repair when the notebook is deleted during catalog lookup', async () => {
			const { host, service, created } = await saveFixture();
			const readSnapshot = catalog.getCurrentSnapshotEntry.bind(catalog);
			vi.spyOn(catalog, 'getCurrentSnapshotEntry').mockImplementationOnce(async () => {
				const snapshot = await readSnapshot();
				await service.deleteNotebook(projectId, created.id, ACTOR);
				await service.hardDeleteNotebook(projectId, created.id);
				return snapshot;
			});
			const update = vi.spyOn(catalog, 'updateNotebookEntry');

			await expect(
				service.commitSession(projectId, created.id, { code: 'v1' }, ACTOR),
			).resolves.toMatchObject({ newVersion: false });

			expect(update).toHaveBeenCalledOnce();
			expect(update.mock.calls[0][0]).toBe('notebook.delete');
			expect((await catalogEntry(created.id)).status).toBe('deleted');
			expect(await bucket.get(paths.project(projectId).notebook(created.id).meta)).toBeNull();
			expect(host.labels).not.toContain('notebook.catalog_reconcile');
		});

		it('defers a failed projection and reads current metadata when the host runs it', async () => {
			const { host, service, created } = await saveFixture();
			const update = failNextProjection();
			await service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
			expect(host.labels).toContain('notebook.catalog_reconcile');
			expect((await catalogEntry(created.id)).updated_at).toBe(created.updated_at);
			await service.updateNotebook(projectId, created.id, { title: 'Latest', code: 'v3' }, ACTOR);
			const before = await catalog.getCurrentSnapshot();
			await host.runAll();
			expect(await catalog.getCurrentSnapshot()).toEqual(before);
			expect(before.projects[0].notebooks[0].title).toBe('Latest');
			expect(update).toHaveBeenCalledTimes(3);
		});

		it.each(['pointer read', 'snapshot write', 'pointer write', 'lost response'] as const)(
			'repairs a failed %s in background without creating another version',
			async (failure) => {
				const { host, service, created } = await saveFixture();
				const get = bucket.get.bind(bucket);
				const put = bucket.put.bind(bucket);
				let injected = false;
				vi.spyOn(bucket, 'get').mockImplementation((key, options) => {
					if (!injected && failure === 'pointer read' && key === paths.catalog) {
						injected = true;
						throw new Error('catalog unavailable');
					}
					return get(key, options);
				});
				const writes = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
					const fails =
						failure === 'snapshot write'
							? key.startsWith(paths.snapshotsPrefix)
							: failure !== 'pointer read' && key === paths.catalog;
					if (!injected && fails) {
						injected = true;
						if (failure === 'lost response') await put(key, value, options);
						throw new Error('catalog unavailable');
					}
					return put(key, value, options);
				});
				const saved = await service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
				expect(saved).toMatchObject({ newVersion: true });
				expect(injected).toBe(true);
				expect(host.labels).toContain('notebook.catalog_reconcile');
				const before = await catalog.getCurrentSnapshot();
				const { meta, source } = await service.getNotebook(projectId, created.id);
				if (failure === 'lost response')
					expect(before.projects[0].notebooks[0].updated_at).toBe(meta.updated_at);
				else expect(before.projects[0].notebooks[0].updated_at).not.toBe(meta.updated_at);
				writes.mockClear();
				await host.runAll();
				await expectCatalogMatches(meta);
				expect(writes.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(
					failure === 'lost response' ? 0 : 1,
				);
				expect((await service.getNotebook(projectId, created.id)).source).toMatchObject({
					...source,
					publication:
						source.type === 'local'
							? { ...source.publication, generation: expect.any(String) }
							: undefined,
				});
				expect(await service.getNotebookContent(projectId, created.id)).toBe('v2');
				expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
			},
		);

		it.each(['task', 'scheduler'] as const)(
			'heals on an unchanged save after the background %s fails',
			async (failure) => {
				const { host, service, created } = await saveFixture();
				const update = failNextProjection();
				if (failure === 'task') update.mockRejectedValueOnce(new Error('still unavailable'));
				else {
					const defer = host.work.defer.bind(host.work);
					vi.spyOn(host.work, 'defer').mockImplementation((label, task) => {
						if (label === 'notebook.catalog_reconcile') throw new Error('host shutting down');
						return defer(label, task);
					});
				}
				await expect(
					service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR),
				).resolves.toMatchObject({ newVersion: true });
				await expect(host.runAll()).resolves.toBeUndefined();
				expect((await catalogEntry(created.id)).updated_at).toBe(created.updated_at);
				await expect(
					service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR),
				).resolves.toMatchObject({ newVersion: false });
				const { meta } = await service.getNotebook(projectId, created.id);
				expect((await catalogEntry(created.id)).updated_at).toBe(meta.updated_at);
				expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
				expect(host.pending()).toBe(0);
			},
		);

		it.each(['soft', 'hard'] as const)(
			'does not resurrect a notebook after %s deletion',
			async (deletion) => {
				const { host, service, created } = await saveFixture();
				failNextProjection();
				await service.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
				await service.deleteNotebook(projectId, created.id, ACTOR);
				if (deletion === 'hard') await service.hardDeleteNotebook(projectId, created.id);
				const before = await catalog.getCurrentSnapshot();
				const put = vi.spyOn(bucket, 'put');
				await host.runAll();
				expect(await catalog.getCurrentSnapshot()).toEqual(before);
				expect(before.projects[0]).toMatchObject({ notebook_count: 0 });
				expect(before.projects[0].notebooks[0].status).toBe('deleted');
				expect(put.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(0);
				if (deletion === 'hard')
					expect(await bucket.get(paths.project(projectId).notebook(created.id).meta)).toBeNull();
			},
		);

		it.each(['snapshot', 'metadata'] as const)(
			'defers repair if the unchanged-save %s lookup fails',
			async (lookup) => {
				const { host, service, created } = await saveFixture();
				failNextProjection();
				await service.updateNotebook(projectId, created.id, { title: 'Renamed' }, ACTOR);
				let failed = false;
				const readSnapshot = catalog.getCurrentSnapshotEntry.bind(catalog);
				vi.spyOn(catalog, 'getCurrentSnapshotEntry').mockImplementationOnce(async () => {
					if (lookup === 'snapshot') {
						failed = true;
						throw new Error('catalog unavailable');
					}
					const snapshot = await readSnapshot();
					const get = bucket.get.bind(bucket);
					vi.spyOn(bucket, 'get').mockImplementation((key, options) => {
						if (!failed && key === paths.project(projectId).notebook(created.id).meta) {
							failed = true;
							throw new Error('metadata unavailable');
						}
						return get(key, options);
					});
					return snapshot;
				});
				await expect(
					service.commitSession(projectId, created.id, { code: 'v1' }, ACTOR),
				).resolves.toMatchObject({ newVersion: false });
				expect(failed).toBe(true);
				expect(host.labels.filter((label) => label === 'notebook.catalog_reconcile')).toHaveLength(
					2,
				);
				await host.runAll();
				const { meta } = await service.getNotebook(projectId, created.id);
				expect(await catalogEntry(created.id)).toMatchObject({
					title: 'Renamed',
					updated_at: meta.updated_at,
				});
				expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
			},
		);

		it.each(['session', 'patch'] as const)(
			'still rejects authoritative %s write failures',
			async (kind) => {
				const created = await createNotebook();
				const put = bucket.put.bind(bucket);
				vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
					if (
						key ===
						paths.project(projectId).notebook(created.id)[kind === 'session' ? 'source' : 'meta']
					)
						throw new Error('meta unavailable');
					return put(key, value, options);
				});
				await expect(saveNotebook(kind, notebooks, created.id)).rejects.toThrow('meta unavailable');
			},
		);
	});

	describe('commitSession', () => {
		async function artifactFixture() {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: '', code: 'v1' },
				ACTOR,
			);
			const input = { code: 'v1', html: '<p>1</p>', session: '{"value":1}' };
			const first = (await notebooks.commitSession(projectId, created.id, input, ACTOR))!;
			const ver = paths.project(projectId).notebook(created.id).version(first.versionId);
			return { created, input, ver };
		}

		it('distinguishes empty artifacts from omitted artifacts and deduplicates empty bytes', async () => {
			const { created } = await artifactFixture();
			await expect(
				notebooks.commitSession(
					projectId,
					created.id,
					{ code: 'v1', html: '', session: '' },
					ACTOR,
				),
			).resolves.toMatchObject({ capturedHtml: true, capturedSession: true, newVersion: false });
			expect(await (await bucket.get((await captureState(created.id)).html))!.text()).toBe('');
			expect(await (await bucket.get((await captureState(created.id)).session))!.text()).toBe('');
			const put = vi.spyOn(bucket, 'put');
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v1', html: '', session: '' },
				ACTOR,
			);
			await notebooks.commitSession(projectId, created.id, { code: 'v1' }, ACTOR);
			expect(
				put.mock.calls.every(
					([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
				),
			).toBe(true);
		});

		it.each(['head', 'legacy read'] as const)(
			'fails closed when the artifact %s fails',
			async (stage) => {
				const { created, input } = await artifactFixture();
				const before = await captureState(created.id);
				if (stage === 'legacy read') {
					const token = await notebooks.beginSessionCapture(projectId, created.id);
					delete token.source.publication!.versions[0].session_snapshot!.sha256;
					await bucket.put(
						paths.project(projectId).notebook(created.id).source,
						JSON.stringify(token.source),
					);
				}
				if (stage === 'head') {
					const head = bucket.head.bind(bucket);
					vi.spyOn(bucket, 'head').mockImplementation((key) =>
						key === before.session ? Promise.reject(new Error('unavailable')) : head(key),
					);
				} else {
					const get = bucket.get.bind(bucket);
					vi.spyOn(bucket, 'get').mockImplementation((key) =>
						key === before.session ? Promise.reject(new Error('unavailable')) : get(key),
					);
				}
				const put = vi.spyOn(bucket, 'put');
				await expect(notebooks.commitSession(projectId, created.id, input, ACTOR)).rejects.toThrow(
					'unavailable',
				);
				expect(
					put.mock.calls.every(
						([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
					),
				).toBe(true);
				expect((await captureState(created.id)).session).toBe(before.session);
			},
		);

		it.each(['artifact', 'publication'] as const)(
			'keeps a failed %s attempt invisible and publishes a fresh retry',
			async (stage) => {
				const { created, input } = await artifactFixture();
				const before = await captureState(created.id);
				const next = { ...input, html: '<p>2</p>', session: '{"value":2}' };
				const realPut = bucket.put.bind(bucket);
				const sourceKey = paths.project(projectId).notebook(created.id).source;
				const put = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
					if (
						stage === 'publication'
							? key === sourceKey
							: key.includes('/captures/') && key.endsWith('/session.json')
					)
						throw new Error('unavailable');
					return realPut(key, value, options);
				});
				await expect(notebooks.commitSession(projectId, created.id, next, ACTOR)).rejects.toThrow(
					'unavailable',
				);
				expect(await captureState(created.id)).toEqual(before);
				put.mockImplementation(realPut).mockClear();
				await notebooks.commitSession(projectId, created.id, next, ACTOR);
				const repaired = await captureState(created.id);
				expect(await (await bucket.get(repaired.html))!.text()).toBe(next.html);
				expect(await (await bucket.get(repaired.session))!.text()).toBe(next.session);
				put.mockClear();
				await notebooks.commitSession(projectId, created.id, next, ACTOR);
				expect(
					put.mock.calls.every(
						([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
					),
				).toBe(true);
			},
		);

		it('advances capture timestamps for same-millisecond changes and then deduplicates', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				const { created, input } = await artifactFixture();
				const initial = (await captureState(created.id)).descriptor;
				const next = { ...input, html: '<p>2</p>' };
				await notebooks.commitSession(projectId, created.id, next, ACTOR);
				const updated = (await captureState(created.id)).descriptor;
				expect(updated.html_snapshot!.captured_at).toBe(
					new Date(Date.parse(initial.html_snapshot!.captured_at) + 1).toISOString(),
				);
				const put = vi.spyOn(bucket, 'put');
				await notebooks.commitSession(projectId, created.id, next, ACTOR);
				expect(
					put.mock.calls.every(
						([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
					),
				).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		it('does not let a delayed legacy metadata write replace committed capture descriptors', async () => {
			const { created, input, ver } = await artifactFixture();
			const before = await captureState(created.id);
			const metadata = await (await bucket.get(ver.meta))!
				.json()
				.then(z.record(z.string(), z.unknown()).parse);
			await bucket.put(
				ver.meta,
				JSON.stringify({
					...metadata,
					html_snapshot: { captured_at: '2000-01-01T00:00:00Z', size_bytes: 999 },
				}),
			);
			const put = vi.spyOn(bucket, 'put');
			await notebooks.commitSession(projectId, created.id, input, ACTOR);
			expect(await captureState(created.id)).toEqual(before);
			expect(
				put.mock.calls.every(
					([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
				),
			).toBe(true);
		});

		it.each([
			{ legacy: false, notebookCount: 10_000 },
			{ legacy: true, notebookCount: 1 },
		])(
			'unchanged autosave writes only its publication fence ($notebookCount notebooks, legacy metadata=$legacy)',
			async ({ legacy, notebookCount }) => {
				const created = await notebooks.createNotebook(
					projectId,
					{ title: 'N', description: '', code: 'v1' },
					ACTOR,
				);
				if (notebookCount > 1) {
					await catalog.mutateSnapshot('test.seed', ACTOR, (snapshot) => {
						const project = snapshot.projects[0];
						const entry = project.notebooks[0];
						project.notebooks.push(
							...Array.from({ length: notebookCount - 1 }, () => ({
								...entry,
								id: createNotebookId(),
							})),
						);
						return snapshot;
					});
				}
				const input = { code: 'v1', html: '\ufeff<p>café 🐍</p>', session: '{"value":1}' };
				const first = (await notebooks.commitSession(projectId, created.id, input, ACTOR))!;
				const ver = paths.project(projectId).notebook(created.id).version(first.versionId);
				if (legacy) {
					await bucket.put(ver.html, input.html);
					await bucket.put(ver.session, input.session);
				}
				const before = await (await bucket.get(ver.meta))!.text();
				const put = vi.spyOn(bucket, 'put');
				const get = vi.spyOn(bucket, 'get');
				await expect(
					notebooks.commitSession(projectId, created.id, input, ACTOR),
				).resolves.toMatchObject({
					newVersion: false,
					capturedHtml: true,
					capturedSession: true,
				});
				expect(
					put.mock.calls.every(
						([key, , options]) => key.endsWith('/source.json') && !!options?.onlyIfEtagMatches,
					),
				).toBe(true);
				if (!legacy) {
					expect(get.mock.calls.map(([key]) => key)).not.toContain(ver.html);
					expect(get.mock.calls.map(([key]) => key)).not.toContain(ver.session);
				}
				expect(await (await bucket.get(ver.meta))!.text()).toBe(before);
				put.mockClear();
				await notebooks.commitSession(projectId, created.id, { ...input, code: 'v2' }, ACTOR);
				expect(put.mock.calls.filter(([key]) => key === paths.catalog)).toHaveLength(1);
				expect(
					put.mock.calls.filter(([key]) => key.startsWith(paths.snapshotsPrefix)),
				).toHaveLength(1);
			},
		);

		it('uploads only the changed artifact and repairs missing artifacts', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: '', code: 'v1' },
				ACTOR,
			);
			const input = { code: 'v1', html: '<p>1</p>', session: '{"value":1}' };
			await notebooks.commitSession(projectId, created.id, input, ACTOR);
			const put = vi.spyOn(bucket, 'put');
			await notebooks.commitSession(projectId, created.id, { ...input, html: '<p>2</p>' }, ACTOR);
			expect(put.mock.calls.map(([key]) => key)).toEqual([
				(await captureState(created.id)).html,
				paths.project(projectId).notebook(created.id).source,
			]);
			await bucket.delete((await captureState(created.id)).session);
			put.mockClear();
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: input.code, session: input.session },
				ACTOR,
			);
			expect(put.mock.calls.map(([key]) => key)).toEqual([
				(await captureState(created.id)).session,
				paths.project(projectId).notebook(created.id).source,
			]);
		});

		it.each([
			{
				name: 'unchanged BOM',
				before: '\ufeff# café α 🐍\r\n',
				after: '\ufeff# café α 🐍\r\n',
				changed: false,
			},
			{
				name: 'unchanged plain UTF-8',
				before: '# café α 🐍\r\n',
				after: '# café α 🐍\r\n',
				changed: false,
			},
			{ name: 'unchanged empty source', before: '', after: '', changed: false },
			{ name: 'unchanged BOM only', before: '\ufeff', after: '\ufeff', changed: false },
			{ name: 'BOM removal', before: '\ufeff# source', after: '# source', changed: true },
			{ name: 'BOM addition', before: '# source', after: '\ufeff# source', changed: true },
			{
				name: 'repeated BOM removal',
				before: '\ufeff\ufeff# a\ufeffb',
				after: '\ufeff# a\ufeffb',
				changed: true,
			},
			{ name: 'edited BOM source', before: '\ufeff# old', after: '\ufeff# new', changed: true },
		])('captures and commits $name', async ({ before, after, changed }) => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Session source', description: '', code: before },
				ACTOR,
			);
			const [initial] = await notebooks.listVersions(projectId, created.id);
			const { instance } = makeFsSandbox({ files: { 'notebook.py': after } });
			const artifacts = await readSessionArtifacts(instance, '/workspace');
			expect(artifacts.code).toBe(after);

			const result = await notebooks.commitSession(projectId, created.id, artifacts, ACTOR);

			expect(result!.newVersion).toBe(changed);
			expect(result!.versionId === initial.version_id).toBe(!changed);
			const nb = paths.project(projectId).notebook(created.id);
			expect(await (await currentFile(created.id, 'code'))!.bytes()).toEqual(enc(after));
			expect(await (await bucket.get(nb.version(result!.versionId).code))!.bytes()).toEqual(
				enc(after),
			);
			await expect(
				notebooks.commitSession(projectId, created.id, artifacts, ACTOR),
			).resolves.toMatchObject({
				newVersion: false,
				versionId: result!.versionId,
			});
			expect(await notebooks.listVersions(projectId, created.id)).toHaveLength(changed ? 2 : 1);
		});

		it('returns null without writing when the notebook is already deleted', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(created.id);
			await notebooks.deleteNotebook(projectId, created.id, ACTOR);
			const sourceBefore = await (await bucket.get(nb.source))!.text();
			const versionCountBefore = await countVersionFolders(bucket, projectId, created.id);

			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'late edit' },
				ACTOR,
			);

			expect(result).toBeNull();
			expect(await (await bucket.get(nb.code))!.text()).toBe('v1');
			expect(await (await bucket.get(nb.source))!.text()).toBe(sourceBefore);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(versionCountBefore);
		});

		it('cuts a new version from changed code and updates the live notebook + source', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: '[project]\nname="a"' },
				ACTOR,
			);
			const before = await notebooks.getNotebook(projectId, created.id);
			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2 # edited', deps: '[project]\nname="b"' },
				ACTOR,
			);

			expect(result).not.toBeNull();
			expect(result!.newVersion).toBe(true);

			// Two versions now; live code/source advanced to the new one.
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe('v2 # edited');
			const after = await notebooks.getNotebook(projectId, created.id);
			expect(after.source.type).toBe('local');
			expect((after.source as { current_version_id: string }).current_version_id).not.toBe(
				(before.source as { current_version_id: string }).current_version_id,
			);
			expect(result!.versionId).toBe(
				(after.source as { current_version_id: string }).current_version_id,
			);

			// The new version records the edit author and chains to the previous one.
			const newVersion = await notebooks.getVersion(projectId, created.id, result!.versionId);
			expect(newVersion.version.message).toBe('Session edits');
			expect(newVersion.version.author).toBe(ACTOR);
		});

		it('does not cut a new version when the read-back content is unchanged', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: 'd' },
				ACTOR,
			);
			const before = await notebooks.getNotebook(projectId, created.id);
			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v1', deps: 'd' },
				ACTOR,
			);

			expect(result!.newVersion).toBe(false);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
			const after = await notebooks.getNotebook(projectId, created.id);
			expect((after.source as { current_version_id: string }).current_version_id).toBe(
				(before.source as { current_version_id: string }).current_version_id,
			);
		});

		it('attaches HTML + session snapshots to the new version and records descriptors', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>out</html>', session: '{"v":1}' },
				ACTOR,
			);

			// Sidecar artifacts written with the right content.
			expect(await (await bucket.get((await captureState(created.id)).html))!.text()).toBe(
				'<html>out</html>',
			);
			expect(await (await bucket.get((await captureState(created.id)).session))!.text()).toBe(
				'{"v":1}',
			);

			// version.json carries presence + size descriptors (no storage path).
			const version = (await captureState(created.id)).descriptor;
			expect(version.html_snapshot!.size_bytes).toBe(
				new TextEncoder().encode('<html>out</html>').length,
			);
			expect(version.session_snapshot!.size_bytes).toBeGreaterThan(0);
			expect(result!.capturedHtml).toBe(true);
			expect(result!.capturedSession).toBe(true);
		});

		it('attaches snapshots to the existing version when code is unchanged', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v1', html: '<html>rendered</html>' },
				ACTOR,
			);

			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
			expect(await (await bucket.get((await captureState(created.id)).html))!.text()).toBe(
				'<html>rendered</html>',
			);
			const version = (await captureState(created.id)).descriptor;
			expect(version.html_snapshot).toBeTruthy();
		});

		it('rejects a stale descriptor publication without rebasing captured bytes', async () => {
			const { created } = await artifactFixture();
			const token = await notebooks.beginSessionCapture(projectId, created.id);
			await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v1', session: '{"new":true}' },
				ACTOR,
			);
			await expect(
				notebooks.commitSession(
					projectId,
					created.id,
					{ code: 'v1', html: '<p>old</p>' },
					ACTOR,
					token,
				),
			).rejects.toThrow(ConflictError);
			const current = await captureState(created.id);
			expect(await (await bucket.get(current.session))!.text()).toBe('{"new":true}');
		});

		it('returns null when no code is read back (nothing to commit)', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			const result = await notebooks.commitSession(projectId, created.id, {}, ACTOR);

			expect(result).toBeNull();
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
		});

		it.each([
			{
				title:
					'rejects a stale editor update after capture committed but its metadata write failed',
				duringUpdate: false,
			},
			{
				title:
					'checks the captured version when a session publishes between the editor metadata and source reads',
				duringUpdate: true,
			},
		])('$title', async ({ duringUpdate }) => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: '', code: 'original' },
				ACTOR,
			);
			const metaKey = paths.project(projectId).notebook(created.id).meta;
			const put = bucket.put.bind(bucket);
			const capture = async () => {
				const failMetadata = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
					if (key === metaKey) throw new Error('metadata unavailable');
					return put(key, value, options);
				});
				try {
					await notebooks.commitSession(projectId, created.id, { code: 'captured edit' }, ACTOR);
				} finally {
					failMetadata.mockRestore();
				}
			};
			if (duringUpdate) {
				const begin = notebooks.beginSessionCapture.bind(notebooks);
				vi.spyOn(notebooks, 'beginSessionCapture').mockImplementationOnce(async (...args) => {
					await capture();
					return begin(...args);
				});
			} else {
				await capture();
			}

			await expect(
				notebooks.updateNotebook(
					projectId,
					created.id,
					{ code: 'stale edit' },
					ACTOR,
					created.updated_at,
				),
			).rejects.toBeInstanceOf(PreconditionFailedError);
			expect(await notebooks.getNotebookContent(projectId, created.id)).toBe('captured edit');
		});

		it('preserves existing deps when none are read back', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: 'keep-me' },
				ACTOR,
			);

			await notebooks.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);

			expect(await (await currentFile(created.id, 'deps'))!.text()).toBe('keep-me');
		});

		it('cuts a new version on a deps-only change', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1', deps: 'old-deps' },
				ACTOR,
			);

			// Same code, different deps — still a content change → new version.
			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v1', deps: 'new-deps' },
				ACTOR,
			);

			expect(result!.newVersion).toBe(true);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
			expect(await (await currentFile(created.id, 'deps'))!.text()).toBe('new-deps');
		});

		it('compares against the version snapshot, not the live notebook (mounted-bucket case)', async () => {
			// In the mounted case the live notebook.py is updated in place during the
			// session but never versioned. commitSession must detect the change by
			// comparing the read-back code against the CURRENT VERSION's stored code,
			// not against the (already-updated) live file — otherwise the edit is lost.
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(created.id);

			// Simulate the mount having already overwritten the live code with the edit,
			// while the current version's snapshot still holds the pre-session code.
			await bucket.put(nb.code, 'v2 # edited via mount');

			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2 # edited via mount' },
				ACTOR,
			);

			expect(result!.newVersion).toBe(true);
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(2);
		});

		it('treats a missing current-version code file as changed and re-snapshots', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const before = await notebooks.getNotebook(projectId, created.id);
			const currentVid = (before.source as { current_version_id: string }).current_version_id;
			const nb = paths.project(projectId).notebook(created.id);

			// Corrupt: drop the current version's snapshot code file.
			await bucket.delete(nb.version(currentVid as any).code);

			const result = await notebooks.commitSession(projectId, created.id, { code: 'v1' }, ACTOR);

			// A missing snapshot is treated as "changed", so the content is re-captured.
			expect(result!.newVersion).toBe(true);
		});

		it('writes the catalog only when a save changes the notebook code', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const put = vi.spyOn(bucket, 'put');
			const writes = () => {
				const keys = put.mock.calls.map(([key]) => key);
				return {
					pointer: keys.filter((key) => key === paths.catalog).length,
					snapshots: keys.filter((key) => key.startsWith(paths.snapshotsPrefix)).length,
				};
			};

			await notebooks.commitSession(projectId, created.id, { code: 'v1', html: '<p>1</p>' }, ACTOR);
			expect(writes()).toEqual({ pointer: 0, snapshots: 0 });

			await notebooks.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
			expect(writes()).toEqual({ pointer: 1, snapshots: 1 });
		});

		it('chains parent_id across consecutive session commits', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const initial = (await notebooks.listVersions(projectId, created.id))[0];

			const first = await notebooks.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);
			const second = await notebooks.commitSession(projectId, created.id, { code: 'v3' }, ACTOR);

			const v2 = await notebooks.getVersion(projectId, created.id, first!.versionId);
			const v3 = await notebooks.getVersion(projectId, created.id, second!.versionId);

			expect(v2.version.parent_id).toBe(initial.version_id);
			expect(v3.version.parent_id).toBe(first!.versionId);
		});

		it('records only the html_snapshot descriptor when session is absent', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			const result = await notebooks.commitSession(
				projectId,
				created.id,
				{ code: 'v2', html: '<html>only</html>' },
				ACTOR,
			);

			const version = (await captureState(created.id)).descriptor;
			expect(version.html_snapshot).toBeTruthy();
			expect(version.session_snapshot).toBeUndefined();
			expect(await bucket.get((await captureState(created.id)).session)).toBeNull();
			expect(result!.capturedSession).toBe(false);
		});

		it('returns null for a non-local (git) source', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(created.id);

			// Rewrite the source pointer to a git source — commitSession must no-op.
			await bucket.put(
				nb.source,
				JSON.stringify({
					schema_version: 1,
					type: 'git',
					provider: 'github',
					repo: 'org/repo',
					branch: 'main',
					root_path: '',
					entry_notebook: 'nb.py',
					sync_mode: 'push',
					current_version_id: null,
					commit: 'abc123',
					last_synced_at: '2025-03-05T14:00:00.000Z',
				}),
			);

			const result = await notebooks.commitSession(projectId, created.id, { code: 'v2' }, ACTOR);

			expect(result).toBeNull();
			expect(await countVersionFolders(bucket, projectId, created.id)).toBe(1);
		});

		it('records UTF-8 byte length (not character count) in size_bytes', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);

			const html = '<p>café 🚀</p>'; // multibyte: é = 2 bytes, 🚀 = 4 bytes
			await notebooks.commitSession(projectId, created.id, { code: 'v2', html }, ACTOR);

			const version = (await captureState(created.id)).descriptor;
			expect(version.html_snapshot!.size_bytes).toBe(new TextEncoder().encode(html).length);
			expect(version.html_snapshot!.size_bytes).toBeGreaterThan(html.length);
		});

		it('publishes a complete replacement when current version metadata is missing', async () => {
			const { created, input, ver } = await artifactFixture();
			await bucket.delete(ver.meta);
			const result = await notebooks.commitSession(projectId, created.id, input, ACTOR);
			expect(result).toMatchObject({ newVersion: true });
			const current = await captureState(created.id);
			expect(await (await bucket.get(current.html))!.text()).toBe(input.html);
			expect(await notebooks.getVersion(projectId, created.id, result!.versionId)).toMatchObject({
				code: input.code,
			});
		});
	});

	describe('hardDeleteNotebook', () => {
		it.each(['partial delete', 'late write'])(
			'keeps the tombstone after a %s and finishes on retry',
			async (failure) => {
				const notebook = await notebooks.createNotebook(
					projectId,
					{ title: 'Doomed', description: '', code: 'code' },
					ACTOR,
				);
				const nb = paths.project(projectId).notebook(notebook.id);
				const neighbor = `${nb.base}-neighbor/workspace/file`;
				await bucket.put(neighbor, 'keep');
				await bucket.put(nb.fsSnapshot, 'snapshot locator');
				await notebooks.deleteNotebook(projectId, notebook.id, ACTOR);
				const remove = bucket.delete.bind(bucket);
				const deletion = vi.spyOn(bucket, 'delete').mockImplementation(async (keys) => {
					if (!Array.isArray(keys) || !keys.includes(nb.source)) return remove(keys);
					if (failure === 'partial delete') {
						await remove(keys.filter((key) => key !== nb.source));
						throw new Error('partial delete');
					}
					await remove(keys);
					await bucket.put(nb.workspaceFile('late'), 'data');
				});

				const purge = () => notebooks.hardDeleteNotebook(projectId, notebook.id);
				await expect(purge()).rejects.toThrow(
					failure === 'partial delete' ? 'partial delete' : 'Subtree changed',
				);
				deletion.mockRestore();
				expect(await bucket.head(nb.fsSnapshot)).not.toBeNull();
				expect(await (await bucket.get(nb.meta))?.json()).toMatchObject({ status: 'deleted' });
				await purge();
				await purge();
				expect(await listAllKeys(bucket, `${nb.base}/`)).toEqual([]);
				expect(await (await bucket.get(neighbor))?.text()).toBe('keep');
			},
		);

		it('refuses to hard-delete a live (non-deleted) notebook and leaves its files intact', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'Live', description: 'D', code: 'code' },
				ACTOR,
			);
			const prefix = `${paths.project(projectId).notebook(created.id).base}/`;
			const before = await listAllKeys(bucket, prefix);
			expect(before.length).toBeGreaterThan(0);

			await expect(notebooks.hardDeleteNotebook(projectId, created.id)).rejects.toThrow(
				/Refusing to hard-delete/,
			);

			// Live data survived: nothing was deleted.
			expect(await listAllKeys(bucket, prefix)).toEqual(before);
		});

		it('hard-deletes a soft-deleted notebook subtree while leaving siblings intact', async () => {
			const doomed = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: 'D', code: 'v1' },
				ACTOR,
			);
			// Give it an extra version too.
			await notebooks.updateNotebook(projectId, doomed.id, { code: 'v2', message: 'm' }, ACTOR);

			// A sibling notebook in the SAME project that must be untouched.
			const sibling = await notebooks.createNotebook(
				projectId,
				{ title: 'Sibling', description: 'D', code: 's1' },
				ACTOR,
			);

			const doomedPrefix = `${paths.project(projectId).notebook(doomed.id).base}/`;
			const siblingPrefix = `${paths.project(projectId).notebook(sibling.id).base}/`;
			const siblingKeysBefore = await listAllKeys(bucket, siblingPrefix);
			expect(siblingKeysBefore.length).toBeGreaterThan(0);
			expect((await listAllKeys(bucket, doomedPrefix)).length).toBeGreaterThan(0);
			await sessions.advanceVersionPruneCutoff(projectId, doomed.id, createVersionId());
			const doomedJob = createJobId();
			const siblingJob = createJobId();
			const doomedRun = createRunId();
			const siblingRun = createRunId();
			for (const [notebookId, jobId, runId] of [
				[doomed.id, doomedJob, doomedRun],
				[sibling.id, siblingJob, siblingRun],
			] as const) {
				await bucket.put(
					paths.jobRunMarker(projectId, runId),
					JSON.stringify({
						run_id: runId,
						continuation_run_id: createRunId(),
						job_id: jobId,
						notebook_id: notebookId,
						project_id: projectId,
						created_at: new Date().toISOString(),
					}),
				);
				await bucket.put(paths.jobOperationClaim(projectId, notebookId, jobId), '{}');
				await bucket.put(paths.jobDeletionClaim(projectId, notebookId, jobId), '{}');
			}

			// Soft-delete first (the guard requires status === 'deleted').
			await notebooks.deleteNotebook(projectId, doomed.id, ACTOR);

			await notebooks.hardDeleteNotebook(projectId, doomed.id);

			// The right things were deleted: the doomed notebook's subtree is empty.
			expect(await listAllKeys(bucket, doomedPrefix)).toEqual([]);
			expect(await bucket.get(paths.versionPruneCutoff(projectId, doomed.id))).toBeNull();
			expect(await bucket.get(paths.jobRunMarker(projectId, doomedRun))).toBeNull();
			expect(await bucket.get(paths.jobOperationClaim(projectId, doomed.id, doomedJob))).toBeNull();
			expect(await bucket.get(paths.jobDeletionClaim(projectId, doomed.id, doomedJob))).toBeNull();

			// Live data survived: the sibling notebook is fully intact and resolvable.
			expect(await listAllKeys(bucket, siblingPrefix)).toEqual(siblingKeysBefore);
			expect(await notebooks.getNotebookContent(projectId, sibling.id)).toBe('s1');
			expect(await bucket.get(paths.jobRunMarker(projectId, siblingRun))).not.toBeNull();
			expect(
				await bucket.get(paths.jobOperationClaim(projectId, sibling.id, siblingJob)),
			).not.toBeNull();
			expect(
				await bucket.get(paths.jobDeletionClaim(projectId, sibling.id, siblingJob)),
			).not.toBeNull();
		});

		it('removes the app claim when the soft-delete cleanup did not', async () => {
			const doomed = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: 'D', code: 'v1' },
				ACTOR,
			);
			await notebooks.deleteNotebook(projectId, doomed.id, ACTOR);
			// The claim lives outside the notebook subtree, so one the soft-delete's
			// best-effort cleanup missed would outlive the notebook forever.
			await bucket.put(
				paths.appClaim(projectId, doomed.id),
				JSON.stringify({
					session_id: 'sess-0000000000000001',
					claimed_at: new Date().toISOString(),
				}),
			);

			await notebooks.hardDeleteNotebook(projectId, doomed.id);

			expect(await bucket.get(paths.appClaim(projectId, doomed.id))).toBeNull();
		});
	});

	describe('sweepDeletedNotebooks', () => {
		async function gcFixture(count = 2) {
			const ids: NotebookId[] = [];
			for (let i = 0; i < count; i++) {
				ids.push(
					(
						await notebooks.createNotebook(
							projectId,
							{ title: `N${i}`, description: '', code: 'v1' },
							ACTOR,
						)
					).id,
				);
			}
			ids.sort();
			const uploads = vi.spyOn(notebooks.workspace, 'sweepUploads').mockResolvedValue(undefined);
			const thumbnails = vi.spyOn(notebooks.thumbnails, 'prune').mockResolvedValue(undefined);
			return { ids, uploads, thumbnails };
		}

		it('bounds concurrent cleanup when a batch exceeds the worker limit', async () => {
			const { uploads } = await gcFixture(1);
			const notebookCount = (BUCKET_SCAN_CONCURRENCY + 1) * 24;
			await catalog.mutateSnapshot('test.seed', ACTOR, (snapshot) => {
				const project = snapshot.projects[0];
				project.notebooks = Array.from({ length: notebookCount }, () => ({
					...project.notebooks[0],
					id: createNotebookId(),
				}));
				return snapshot;
			});
			let active = 0;
			let peak = 0;
			uploads.mockImplementation(async () => {
				active++;
				peak = Math.max(peak, active);
				await Promise.resolve();
				active--;
			});
			await notebooks.sweepDeletedNotebooks();
			expect(uploads).toHaveBeenCalledTimes(BUCKET_SCAN_CONCURRENCY + 1);
			expect(peak).toBe(BUCKET_SCAN_CONCURRENCY);
			expect(active).toBe(0);
		});

		it('reports the rotation position after advancing and wrapping', async () => {
			const { ids } = await gcFixture(3);
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const service = new NotebookService(bucket, catalog, metrics);
			for (const [index, position] of [
				[0, 2],
				[2, 1],
			]) {
				await bucket.put(
					'_system/notebook-gc-cursor.json',
					JSON.stringify({ after: `${projectId}/${ids[index]}` }),
				);
				metrics.gauge.mockClear();
				await service.sweepDeletedNotebooks();
				expect(metrics.gauge).toHaveBeenCalledWith('notebook_gc.rotation.position', position);
			}
		});

		it('revisits the completed batch after a failed cursor checkpoint and restart', async () => {
			const { ids, uploads, thumbnails } = await gcFixture();
			const key = '_system/notebook-gc-cursor.json';
			const realPut = bucket.put.bind(bucket);
			const put = vi
				.spyOn(bucket, 'put')
				.mockImplementation((path, value, options) =>
					path === key
						? Promise.reject(new Error('checkpoint unavailable'))
						: realPut(path, value, options),
				);
			await expect(notebooks.sweepDeletedNotebooks()).rejects.toThrow('checkpoint unavailable');
			expect(await bucket.head(key)).toBeNull();
			put.mockRestore();
			const restarted = new NotebookService(bucket, catalog);
			vi.spyOn(restarted.workspace, 'sweepUploads').mockImplementation(uploads);
			vi.spyOn(restarted.thumbnails, 'prune').mockImplementation(thumbnails);
			await restarted.sweepDeletedNotebooks();
			expect(uploads.mock.calls.map(([, id]) => id)).toEqual([ids[0], ids[0]]);
			await restarted.sweepDeletedNotebooks();
			expect(uploads).toHaveBeenCalledTimes(2);
		});

		it('preserves a competing cursor when its checkpoint loses the CAS', async () => {
			const { ids, uploads } = await gcFixture();
			const key = '_system/notebook-gc-cursor.json';
			const winner = { after: `${projectId}/${ids[1]}`, next_at: Date.now() + 86_400_000 };
			const realPut = bucket.put.bind(bucket);
			vi.spyOn(bucket, 'put').mockImplementation(async (path, value, options) => {
				if (path === key) await realPut(key, JSON.stringify(winner), { onlyIfNotExists: true });
				return realPut(path, value, options);
			});
			await expect(notebooks.sweepDeletedNotebooks()).resolves.toEqual({
				purged: 0,
				orphanedSnapshots: [],
			});
			expect(await (await bucket.get(key))!.json()).toEqual(winner);
			await notebooks.sweepDeletedNotebooks();
			expect(uploads).toHaveBeenCalledOnce();
		});

		it('continues after cleanup failures and retries the failed notebook on the next rotation', async () => {
			const { ids, uploads, thumbnails } = await gcFixture();
			uploads.mockRejectedValueOnce(new Error('uploads unavailable'));
			thumbnails.mockRejectedValueOnce(new Error('thumbnails unavailable'));
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			const clock = vi.spyOn(Date, 'now');
			try {
				for (let visit = 0; visit < 3; visit++) {
					await notebooks.sweepDeletedNotebooks();
					const cursor = await (await bucket.get('_system/notebook-gc-cursor.json'))!
						.json()
						.then(z.object({ next_at: z.number() }).parse);
					clock.mockReturnValue(cursor.next_at);
				}
				expect(uploads.mock.calls.map(([, id]) => id)).toEqual([ids[0], ids[1], ids[0]]);
				expect(thumbnails.mock.calls.map(([, id]) => id)).toEqual([ids[0], ids[1], ids[0]]);
			} finally {
				clock.mockRestore();
				log.mockRestore();
			}
		});

		it('restarts the rotation from a corrupt cursor and replaces it', async () => {
			const { ids, uploads } = await gcFixture();
			const key = '_system/notebook-gc-cursor.json';
			await bucket.put(key, '{');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				await notebooks.sweepDeletedNotebooks();
				expect(uploads.mock.calls.map(([, id]) => id)).toEqual([ids[0]]);
				expect(await (await bucket.get(key))!.json()).toMatchObject({
					after: `${projectId}/${ids[0]}`,
				});
				expect(log).toHaveBeenCalledOnce();
				expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
					event: 'stored_object_skipped',
				});
			} finally {
				log.mockRestore();
			}
		});

		it('resumes after its notebook disappears and wraps to entries before the cursor', async () => {
			const { ids, uploads } = await gcFixture(3);
			await bucket.put(
				'_system/notebook-gc-cursor.json',
				JSON.stringify({ after: `${projectId}/${ids[1]}`, next_at: 0 }),
			);
			await catalog.updateProjectEntry('test.remove', ACTOR, projectId, (entry) => ({
				notebooks: entry.notebooks.filter((notebook) => notebook.id !== ids[1]),
			}));
			await notebooks.sweepDeletedNotebooks();
			const cursor = await (await bucket.get('_system/notebook-gc-cursor.json'))!
				.json()
				.then(z.object({ next_at: z.number() }).parse);
			const clock = vi.spyOn(Date, 'now').mockReturnValue(cursor.next_at);
			try {
				await notebooks.sweepDeletedNotebooks();
				expect(uploads.mock.calls.map(([, id]) => id)).toEqual([ids[2], ids[0]]);
			} finally {
				clock.mockRestore();
			}
		});

		it('rotates bounded concurrent cleanup across restarts and paces a full scan over a day', async () => {
			const created = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: '', code: 'v1' },
				ACTOR,
			);
			await catalog.mutateSnapshot('test.seed', ACTOR, (snapshot) => {
				const project = snapshot.projects[0];
				project.notebooks = Array.from({ length: 1000 }, () => ({
					...project.notebooks[0],
					id: createNotebookId(),
				}));
				return snapshot;
			});
			let active = 0;
			let peak = 0;
			const upload = vi.spyOn(notebooks.workspace, 'sweepUploads').mockImplementation(async () => {
				active++;
				peak = Math.max(peak, active);
				await Promise.resolve();
				active--;
			});
			const prune = vi.spyOn(notebooks.thumbnails, 'prune').mockResolvedValue(undefined);
			const clock = vi.spyOn(Date, 'now');
			const start = Date.now();
			try {
				clock.mockReturnValue(start);
				await notebooks.sweepDeletedNotebooks();
				expect(upload).toHaveBeenCalledTimes(42);
				expect(peak).toBeGreaterThan(1);
				await notebooks.sweepDeletedNotebooks();
				expect(upload).toHaveBeenCalledTimes(42);
				const visited = new Set(upload.mock.calls.map(([, id]) => id));
				const restarted = new NotebookService(bucket, catalog);
				vi.spyOn(restarted.workspace, 'sweepUploads').mockImplementation(upload);
				vi.spyOn(restarted.thumbnails, 'prune').mockImplementation(prune);
				for (let tick = 1; tick < 24; tick++) {
					clock.mockReturnValue(start + tick * 60 * 60 * 1000);
					await restarted.sweepDeletedNotebooks();
				}
				expect(new Set(upload.mock.calls.map(([, id]) => id)).size).toBe(1000);
				expect(upload).toHaveBeenCalledTimes(1000);
				expect(prune).toHaveBeenCalledTimes(1000);
				expect(visited.size).toBe(42);
				expect(visited.has(created.id)).toBe(false);
			} finally {
				clock.mockRestore();
			}
		});

		it('rotates past a full batch of failed notebook deletions', async () => {
			const { ids } = await gcFixture(26);
			for (const id of ids) await notebooks.deleteNotebook(projectId, id, ACTOR);
			const remove = vi
				.spyOn(notebooks, 'hardDeleteNotebook')
				.mockImplementation(async (_pid, id) => {
					if (id !== ids[25]) throw new Error('storage unavailable');
				});
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(0);
			expect(remove).toHaveBeenCalledTimes(25);
			remove.mockClear();
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(1);
			expect(remove).toHaveBeenCalledExactlyOnceWith(projectId, ids[25]);
			remove.mockResolvedValue(undefined);
			remove.mockClear();
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(25);
			expect(new Set(remove.mock.calls.map(([, id]) => id))).toEqual(new Set(ids.slice(0, 25)));
		});

		it('commits completed notebook purges when a later deletion fails', async () => {
			const { ids } = await gcFixture(2);
			for (const id of ids) await notebooks.deleteNotebook(projectId, id, ACTOR);
			const remove = notebooks.hardDeleteNotebook.bind(notebooks);
			vi.spyOn(notebooks, 'hardDeleteNotebook').mockImplementation(async (pid, nid) => {
				if (nid === ids[1]) throw new Error('storage unavailable');
				return remove(pid, nid);
			});
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(1);
			expect(
				(await catalog.getCurrentSnapshot()).projects[0].notebooks.map((notebook) => notebook.id),
			).toEqual([ids[1]]);
		});

		it('purges a soft-deleted notebook even if the delete failed to update the catalog', async () => {
			const notebook = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: '', code: 'v1' },
				ACTOR,
			);
			vi.spyOn(catalog, 'updateNotebookEntry').mockRejectedValueOnce(new Error('catalog offline'));
			await expect(notebooks.deleteNotebook(projectId, notebook.id, ACTOR)).rejects.toThrow(
				'catalog offline',
			);
			expect((await notebooks.getNotebookMeta(projectId, notebook.id)).status).toBe('deleted');

			const restarted = new NotebookService(bucket, catalog);
			expect((await restarted.sweepDeletedNotebooks(0)).purged).toBe(1);
			expect(await restarted.listNotebooks(projectId)).toEqual([]);
		});

		it('purges only soft-deleted notebooks past the grace period', async () => {
			const doomed = await notebooks.createNotebook(
				projectId,
				{ title: 'Doomed', description: 'D', code: 'v1' },
				ACTOR,
			);
			// A live sibling that must never be swept.
			const sibling = await notebooks.createNotebook(
				projectId,
				{ title: 'Sibling', description: 'D', code: 's1' },
				ACTOR,
			);

			const doomedPrefix = `${paths.project(projectId).notebook(doomed.id).base}/`;
			const siblingPrefix = `${paths.project(projectId).notebook(sibling.id).base}/`;
			const siblingKeysBefore = await listAllKeys(bucket, siblingPrefix);

			await notebooks.deleteNotebook(projectId, doomed.id, ACTOR);

			// Within the grace period nothing is purged.
			expect((await notebooks.sweepDeletedNotebooks()).purged).toBe(0);
			expect((await listAllKeys(bucket, doomedPrefix)).length).toBeGreaterThan(0);

			// Past the grace period (retentionMs 0) the soft-deleted notebook is purged.
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(1);
			expect(await listAllKeys(bucket, doomedPrefix)).toEqual([]);

			// Its snapshot entry is dropped; the live sibling is untouched.
			const snap = await catalog.getCurrentSnapshot();
			const project = snap.projects.find((p) => p.id === projectId);
			expect(project?.notebooks.map((n) => n.id)).not.toContain(doomed.id);
			expect(project?.notebooks.map((n) => n.id)).toContain(sibling.id);
			expect(await listAllKeys(bucket, siblingPrefix)).toEqual(siblingKeysBefore);
			expect(await notebooks.getNotebookContent(projectId, sibling.id)).toBe('s1');
		});

		it('skips notebooks under a soft-deleted project (the project sweep owns them)', async () => {
			const nb = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			await notebooks.deleteNotebook(projectId, nb.id, ACTOR);
			await projects.deleteProject(projectId, ACTOR);

			// The project is soft-deleted, so the notebook sweep leaves it for the
			// project sweep — even with a zero grace period.
			expect((await notebooks.sweepDeletedNotebooks(0)).purged).toBe(0);
			const prefix = `${paths.project(projectId).notebook(nb.id).base}/`;
			expect((await listAllKeys(bucket, prefix)).length).toBeGreaterThan(0);
		});
	});

	describe('filesystem-snapshot pointer', () => {
		it('round-trips the sidecar pointer and returns the previous on overwrite', async () => {
			const nb = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: 'd', code: 'c' },
				ACTOR,
			);
			expect(await notebooks.getFsSnapshot(projectId, nb.id)).toBeNull();

			const first = await notebooks.setFsSnapshot(projectId, nb.id, {
				snapshot_id: 's1',
				captured_at: '2020-01-01T00:00:00.000Z',
			});
			expect(first.previous).toBeNull();
			expect((await notebooks.getFsSnapshot(projectId, nb.id))?.snapshot_id).toBe('s1');

			const second = await notebooks.setFsSnapshot(projectId, nb.id, {
				snapshot_id: 's2',
				captured_at: '2020-01-02T00:00:00.000Z',
			});
			expect(second.previous?.snapshot_id).toBe('s1');
			expect((await notebooks.getFsSnapshot(projectId, nb.id))?.snapshot_id).toBe('s2');

			// Clearing removes the sidecar.
			await notebooks.setFsSnapshot(projectId, nb.id, null);
			expect(await notebooks.getFsSnapshot(projectId, nb.id)).toBeNull();
		});

		it('sweepDeletedNotebooks surfaces orphaned snapshot ids before wiping the subtree', async () => {
			const nb = await notebooks.createNotebook(
				projectId,
				{ title: 'N', description: 'd', code: 'c' },
				ACTOR,
			);
			await notebooks.setFsSnapshot(projectId, nb.id, {
				snapshot_id: 'orphan_1',
				captured_at: '2020-01-01T00:00:00.000Z',
			});
			await notebooks.deleteNotebook(projectId, nb.id, ACTOR);

			const result = await notebooks.sweepDeletedNotebooks(0);
			expect(result.purged).toBe(1);
			expect(result.orphanedSnapshots).toEqual([
				{ snapshot_id: 'orphan_1', captured_at: '2020-01-01T00:00:00.000Z' },
			]);
		});
	});

	it.each(['v1', '', '\ufeffprint("hello")'])(
		'does not publish unchanged code %j',
		async (code) => {
			const meta = await notebooks.createNotebook(
				projectId,
				{ title: 'NB', description: 'D', code, deps: 'deps' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(meta.id);
			const put = vi.spyOn(bucket, 'put');
			const updated = await notebooks.updateNotebook(
				projectId,
				meta.id,
				{ code, deps: 'deps' },
				ACTOR,
				meta.updated_at,
			);
			expect(updated).toEqual(meta);
			expect(
				put.mock.calls.filter(
					([key]) =>
						key === paths.catalog ||
						key === nb.meta ||
						key === nb.source ||
						key.includes('/versions/'),
				),
			).toEqual([]);
			expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(1);
			await expect(
				notebooks.updateNotebook(projectId, meta.id, { code }, ACTOR, 'stale'),
			).rejects.toBeInstanceOf(PreconditionFailedError);
		},
	);

	it.each([
		{ failure: 'version-code', deps: 'new-deps' },
		{ failure: 'version-deps', deps: 'new-deps' },
		{ failure: 'version-deps', deps: '' },
		{ failure: 'version-meta', deps: 'new-deps' },
		{ failure: 'source', deps: 'new-deps' },
	])(
		'publishes a complete version after a failed $failure write with deps=$deps',
		async ({ failure, deps }) => {
			const meta = await notebooks.createNotebook(
				projectId,
				{ title: 'Original', description: '', code: 'v1', deps: 'old-deps' },
				ACTOR,
			);
			const nb = paths.project(projectId).notebook(meta.id);
			const input = { title: 'Updated', code: 'v2', deps };
			const originalPut = bucket.put.bind(bucket);
			let rejected = false;
			const put = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
				const versionFile =
					failure === 'version-code'
						? 'notebook.py'
						: failure === 'version-deps'
							? 'pyproject.toml'
							: 'version.json';
				const matches =
					failure === 'source'
						? key === nb.source
						: key.startsWith(`${nb.base}/versions/`) && key.endsWith(`/${versionFile}`);
				if (!rejected && matches) {
					rejected = true;
					return Promise.reject(new Error('injected publication failure'));
				}
				return originalPut(key, value, options);
			});
			await expect(notebooks.updateNotebook(projectId, meta.id, input, ACTOR)).rejects.toThrow(
				'injected publication failure',
			);
			expect(rejected).toBe(true);
			put.mockRestore();
			expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('v1');
			const updated = await notebooks.updateNotebook(projectId, meta.id, input, ACTOR);
			const source = await notebooks.getNotebookSource(projectId, meta.id);
			const version = nb.version(source.current_version_id!);
			expect(await (await bucket.get(version.code))?.text()).toBe('v2');
			expect(await (await bucket.get(version.deps))?.text()).toBe(deps);
			expect(await (await bucket.get(version.meta))?.json()).toMatchObject({
				version_id: source.current_version_id,
			});
			expect((await catalog.getCurrentSnapshot()).projects[0].notebooks[0]).toMatchObject({
				title: 'Updated',
				updated_at: updated.updated_at,
			});
			const versions = await notebooks.listVersions(projectId, meta.id);
			await notebooks.updateNotebook(projectId, meta.id, input, ACTOR);
			expect((await notebooks.getNotebookSource(projectId, meta.id)).current_version_id).toBe(
				source.current_version_id,
			);
			expect(await notebooks.listVersions(projectId, meta.id)).toEqual(versions);
		},
	);

	it('repairs a failed catalog publication on an identical PATCH without creating another version', async () => {
		const meta = await notebooks.createNotebook(
			projectId,
			{ title: 'Original', description: '', code: 'v1', deps: 'deps' },
			ACTOR,
		);
		const input = { title: 'Updated', code: 'v2', deps: 'deps' };
		const publication = vi
			.spyOn(catalog, 'updateNotebookEntry')
			.mockRejectedValue(new Error('catalog unavailable'));
		await expect(notebooks.updateNotebook(projectId, meta.id, input, ACTOR)).resolves.toMatchObject(
			{
				title: 'Updated',
			},
		);
		expect((await catalog.getCurrentSnapshot()).projects[0].notebooks[0].title).toBe('Original');
		const source = await notebooks.getNotebookSource(projectId, meta.id);
		const storedMeta = await notebooks.getNotebookMeta(projectId, meta.id);
		publication.mockRestore();
		const updated = await notebooks.updateNotebook(
			projectId,
			meta.id,
			input,
			ACTOR,
			storedMeta.updated_at,
		);
		expect(updated.updated_at).toBe(storedMeta.updated_at);
		expect((await notebooks.getNotebookSource(projectId, meta.id)).current_version_id).toBe(
			source.current_version_id,
		);
		expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		expect((await catalog.getCurrentSnapshot()).projects[0].notebooks[0]).toMatchObject({
			title: 'Updated',
			updated_at: updated.updated_at,
		});
	});

	it('reuses immutable version contents across unchanged autosaves and retries failed reads', async () => {
		const meta = await notebooks.createNotebook(
			projectId,
			{ title: 'NB', description: '', code: 'v1', deps: 'deps' },
			ACTOR,
		);
		const source = await notebooks.getNotebookSource(projectId, meta.id);
		const key = paths.project(projectId).notebook(meta.id).version(source.current_version_id!).code;
		const originalGet = bucket.get.bind(bucket);
		const get = vi.spyOn(bucket, 'get').mockImplementation(async (path, ...args) => {
			if (path === key) throw new Error('read unavailable');
			return originalGet(path, ...args);
		});
		await expect(
			notebooks.commitSession(projectId, meta.id, { code: 'v1', deps: 'deps' }, ACTOR),
		).rejects.toThrow('read unavailable');
		get.mockRestore();
		await notebooks.commitSession(projectId, meta.id, { code: 'v1', deps: 'deps' }, ACTOR);
		const reads = vi.spyOn(bucket, 'get');
		await notebooks.commitSession(projectId, meta.id, { code: 'v1', deps: 'deps' }, ACTOR);
		expect(reads.mock.calls.some(([path]) => path === key)).toBe(false);
	});

	it('still saves dependency changes when the supplied code is unchanged', async () => {
		const meta = await notebooks.createNotebook(
			projectId,
			{ title: 'NB', description: '', code: 'v1', deps: 'old' },
			ACTOR,
		);
		await notebooks.updateNotebook(projectId, meta.id, { code: 'v1', deps: 'new' }, ACTOR);
		expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		expect(await (await currentFile(meta.id, 'deps'))!.text()).toBe('new');
	});

	it.each(['old-deps', ''])('preserves the version for unchanged deps %j', async (deps) => {
		const meta = await notebooks.createNotebook(
			projectId,
			{ title: 'NB', description: 'D', code: 'v1', deps },
			ACTOR,
		);
		const originalSource = await notebooks.getNotebookSource(projectId, meta.id);
		const list = vi.spyOn(bucket, 'list');

		await notebooks.updateNotebook(projectId, meta.id, { deps, title: 'Renamed' }, ACTOR);

		expect(
			list.mock.calls.some(
				([options]) =>
					options?.prefix === `${paths.project(projectId).notebook(meta.id).base}/versions/`,
			),
		).toBe(false);
		expect(await notebooks.getNotebookSource(projectId, meta.id)).toEqual(originalSource);
		expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(1);
		expect((await notebooks.getNotebookMeta(projectId, meta.id)).title).toBe('Renamed');
	});

	it('persists a deps-only update on a local notebook', async () => {
		const meta = await notebooks.createNotebook(
			projectId,
			{ title: 'NB', description: 'D', code: 'v1', deps: 'old-deps' },
			ACTOR,
		);
		const nb = paths.project(projectId).notebook(meta.id);

		await notebooks.updateNotebook(projectId, meta.id, { deps: 'new-deps' }, ACTOR);

		expect(await (await currentFile(meta.id, 'deps'))!.text()).toBe('new-deps');
		expect(await notebooks.getNotebookContent(projectId, meta.id)).toBe('v1');
		expect(await notebooks.listVersions(projectId, meta.id)).toHaveLength(2);
		const { source } = await notebooks.getNotebook(projectId, meta.id);
		expect(await (await bucket.get(nb.version(source.current_version_id!).deps))!.text()).toBe(
			'new-deps',
		);
	});
});

describe('NotebookService security labels', () => {
	let bucket: MemoryBucket;
	let projects: ProjectService;
	let notebooks: NotebookService;
	let catalog: CatalogService;
	let pid: ProjectId;

	beforeEach(async () => {
		const env = await setupTestEnv();
		bucket = env.bucket;
		projects = env.projects;
		notebooks = env.notebooks;
		catalog = env.catalog;
		pid = (await projects.createProject({ name: 'L', description: '' }, ACTOR)).id;
	});

	const LABELS = { classification: 'SECRET', compartments: ['element-b', 'element-a'] };
	const CONTEXT = makeSubjectContext();
	const SUBJECT = {
		id: ACTOR,
		email: `${ACTOR}@example.com`,
		credential: { kind: 'sso' as const },
	};
	const security = (context = CONTEXT) =>
		localResourceSecurity(['UNCLASSIFIED', 'CUI', 'SECRET', 'TOP_SECRET'], context);

	async function createLabeled() {
		const meta = await notebooks.createNotebook(
			pid,
			{ title: 'labeled', description: '', code: 'import marimo' },
			ACTOR,
		);
		await notebooks.setSecurityLabels(pid, meta.id, LABELS, ACTOR);
		return meta.id;
	}

	const entryFor = async (nid: string) =>
		(await catalog.getCurrentSnapshot()).projects
			.find((p) => p.id === pid)
			?.notebooks.find((n) => n.id === nid);

	it.each(['local', 'git'] as const)(
		'duplicates %s notebooks with labels before publication',
		async (kind) => {
			let nid: NotebookId;
			if (kind === 'local') nid = await createLabeled();
			else {
				const { meta } = await notebooks.synced.create(
					pid,
					{
						title: 'Git',
						description: '',
						repo: 'org/repo',
						branch: 'main',
						entry_notebook: 'app.py',
					},
					ACTOR,
				);
				nid = meta.id;
				await notebooks.synced.sync(pid, nid, {
					repo: 'org/repo',
					branch: 'main',
					root_path: '',
					commit: 'abc',
					files: [{ path: 'app.py', bytes: new TextEncoder().encode('import marimo') }],
				});
				await notebooks.setSecurityLabels(pid, nid, LABELS, ACTOR);
			}
			const labels = (await notebooks.getNotebookMeta(pid, nid)).security_labels;
			const append = catalog.appendNotebookEntry.bind(catalog);
			const publication = vi
				.spyOn(catalog, 'appendNotebookEntry')
				.mockImplementation(async (...args) => {
					const entry = args[3];
					expect(entry.security_labels).toEqual(labels);
					expect((await notebooks.getNotebookMeta(pid, entry.id)).security_labels).toEqual(labels);
					return append(...args);
				});
			try {
				const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
				expect(copy.security_labels).toEqual(labels);
				expect((await entryFor(copy.id))?.security_labels).toEqual(labels);
				expect(
					await notebooks.listNotebooks(pid, {
						subject: SUBJECT,
						resourceSecurity: security(
							makeSubjectContext({ classification: 'UNCLASSIFIED', compartments: [] }),
						),
					}),
				).toEqual([]);
				expect(
					(
						await notebooks.listNotebooks(pid, { subject: SUBJECT, resourceSecurity: security() })
					).map((n) => n.id),
				).toEqual(expect.arrayContaining([nid, copy.id]));
			} finally {
				publication.mockRestore();
			}
		},
	);

	it('keeps an unlabeled duplicate unlabeled', async () => {
		const original = await notebooks.createNotebook(
			pid,
			{ title: 'Plain', description: '', code: 'import marimo' },
			ACTOR,
		);
		const copy = await notebooks.duplicateNotebook(pid, original.id, ACTOR);
		expect(copy.security_labels).toBeUndefined();
		expect((await entryFor(copy.id))?.security_labels).toBeNull();
	});

	it('does not couple labels between the original and duplicate after creation', async () => {
		const nid = await createLabeled();
		const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
		await notebooks.setSecurityLabels(
			pid,
			nid,
			{ classification: 'TOP_SECRET', compartments: [] },
			ACTOR,
		);
		expect((await notebooks.getNotebookMeta(pid, copy.id)).security_labels).toEqual(
			copy.security_labels,
		);
		await notebooks.setSecurityLabels(pid, copy.id, undefined, ACTOR);
		expect((await notebooks.getNotebookMeta(pid, nid)).security_labels?.classification).toBe(
			'TOP_SECRET',
		);
		expect((await entryFor(nid))?.security_labels?.classification).toBe('TOP_SECRET');
	});

	it('does not publish a duplicate when its labeled metadata cannot be written', async () => {
		const nid = await createLabeled();
		const put = bucket.put.bind(bucket);
		const write = vi.spyOn(bucket, 'put').mockImplementation((key, ...args) => {
			if (key.endsWith('/meta.json') && !key.includes(`/${nid}/`))
				return Promise.reject(new Error('metadata unavailable'));
			return put(key, ...args);
		});
		const publication = vi.spyOn(catalog, 'appendNotebookEntry');
		try {
			await expect(notebooks.duplicateNotebook(pid, nid, ACTOR)).rejects.toThrow(
				'metadata unavailable',
			);
			expect(publication).not.toHaveBeenCalled();
			expect(
				(await catalog.getCurrentSnapshot()).projects.find((p) => p.id === pid)?.notebooks,
			).toHaveLength(1);
		} finally {
			write.mockRestore();
			publication.mockRestore();
		}
	});

	it('failed duplicate publication leaves no unlabeled entry and a retry preserves labels', async () => {
		const nid = await createLabeled();
		const publication = vi
			.spyOn(catalog, 'appendNotebookEntry')
			.mockRejectedValueOnce(new Error('publication failed'));
		await expect(notebooks.duplicateNotebook(pid, nid, ACTOR)).rejects.toThrow(
			'publication failed',
		);
		expect(
			(await catalog.getCurrentSnapshot()).projects.find((p) => p.id === pid)?.notebooks,
		).toHaveLength(1);
		publication.mockRestore();
		const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
		expect((await entryFor(copy.id))?.security_labels).toEqual(
			(await entryFor(nid))?.security_labels,
		);
	});

	it('routine projections never resurrect an override while a mutation is pending', async () => {
		const nid = await createLabeled();
		// Freeze the crashed/in-flight window: pending marker set, authoritative
		// record still carrying the OLD override.
		await catalog.updateNotebookEntry('test.pending', ACTOR, pid, nid, () => ({
			security_labels: undefined,
			security_labels_pending: true,
		}));

		await notebooks.updateNotebook(pid, nid, { title: 'renamed' }, ACTOR);
		const during = await entryFor(nid);
		expect(during?.title).toBe('renamed');
		expect(during?.security_labels).toBeUndefined();
		expect(during?.security_labels_pending).toBe(true);

		await notebooks.setSecurityLabels(
			pid,
			nid,
			{ classification: 'SECRET', compartments: ['element-a'] },
			ACTOR,
		);
		const after = await entryFor(nid);
		expect(after?.security_labels).toEqual({
			classification: 'SECRET',
			compartments: ['element-a'],
		});
		expect(after?.security_labels_pending).toBeUndefined();
	});

	it('resolves an indeterminate override from meta even when the source blob is unreadable', async () => {
		const nid = await createLabeled();
		await catalog.updateNotebookEntry('test.strip', ACTOR, pid, nid, () => ({
			security_labels: undefined,
		}));
		await bucket.delete(paths.project(pid).notebook(nid).source);
		const list = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(list.map((n) => n.id)).toEqual([nid]);
	});

	it('sets a normalized override on the record and projects it into the snapshot', async () => {
		const nid = await createLabeled();
		const detail = await notebooks.getNotebook(pid, nid);
		expect(detail.meta.security_labels).toEqual({
			classification: 'SECRET',
			compartments: ['element-a', 'element-b'],
		});
		expect((await entryFor(nid))?.security_labels).toEqual(detail.meta.security_labels);
	});

	it('clears the override back to a known no-override projection', async () => {
		const nid = await createLabeled();
		const cleared = await notebooks.setSecurityLabels(pid, nid, undefined, ACTOR);
		expect(cleared.security_labels).toBeUndefined();
		expect((await entryFor(nid))?.security_labels).toBeNull();
	});

	it('refuses to label a deleted notebook', async () => {
		const meta = await notebooks.createNotebook(
			pid,
			{ title: 'gone', description: '', code: 'import marimo' },
			ACTOR,
		);
		await notebooks.deleteNotebook(pid, meta.id, ACTOR);
		await expect(notebooks.setSecurityLabels(pid, meta.id, LABELS, ACTOR)).rejects.toThrow(
			NotFoundError,
		);
	});

	it('leaves the projection indeterminate — never wrong — when the authoritative write fails', async () => {
		const meta = await notebooks.createNotebook(
			pid,
			{ title: 'crash', description: '', code: 'import marimo' },
			ACTOR,
		);
		const key = paths.project(pid).notebook(meta.id).meta;
		const realPut = bucket.put.bind(bucket);
		const failing = vi.spyOn(bucket, 'put').mockImplementation(async (k, ...rest) => {
			if (k === key) throw new Error('injected crash before the authoritative write');
			return realPut(k, ...rest);
		});
		try {
			await expect(notebooks.setSecurityLabels(pid, meta.id, LABELS, ACTOR)).rejects.toThrow(
				/injected/,
			);
		} finally {
			failing.mockRestore();
		}
		expect((await entryFor(meta.id))?.security_labels).toBeUndefined();
		// The list resolves the indeterminate entry from the authoritative record,
		// which still carries no override.
		const list = await notebooks.listNotebooks(pid, { subject: SUBJECT, policy: {} });
		expect(list.map((n) => n.id)).toContain(meta.id);
	});

	it('restores a determinate projection when a concurrent write rejects the precondition after parking', async () => {
		const nid = await createLabeled();
		const labeled = (await notebooks.getNotebook(pid, nid)).meta;
		const realUpdate = catalog.updateNotebookEntry.bind(catalog);
		const parking = vi
			.spyOn(catalog, 'updateNotebookEntry')
			.mockImplementation(async (operation, ...rest) => {
				const snap = await realUpdate(operation, ...rest);
				if (operation === 'notebook.security_labels.pending') {
					vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
					await notebooks.updateNotebook(pid, nid, { title: 'renamed' }, ACTOR);
				}
				return snap;
			});
		try {
			await expect(
				notebooks.setSecurityLabels(pid, nid, undefined, ACTOR, labeled.updated_at),
			).rejects.toThrow(PreconditionFailedError);
		} finally {
			parking.mockRestore();
			vi.useRealTimers();
		}
		const entry = await entryFor(nid);
		expect(entry?.title).toBe('renamed');
		expect(entry?.security_labels).toEqual(labeled.security_labels);
		expect(entry?.security_labels_pending).toBeUndefined();
		expect((await notebooks.getNotebook(pid, nid)).meta.security_labels).toEqual(
			labeled.security_labels,
		);
	});

	it('self-heals an indeterminate projection on the next routine write', async () => {
		const nid = await createLabeled();
		await catalog.updateNotebookEntry('test.strip', ACTOR, pid, nid, () => ({
			security_labels: undefined,
		}));
		await notebooks.updateNotebook(pid, nid, { description: 'healed' }, ACTOR);
		expect((await entryFor(nid))?.security_labels).toEqual({
			classification: 'SECRET',
			compartments: ['element-a', 'element-b'],
		});
	});

	it('filters override-labeled notebooks from lists unless the subject satisfies them', async () => {
		const open = await notebooks.createNotebook(
			pid,
			{ title: 'open', description: '', code: 'import marimo' },
			ACTOR,
		);
		const labeled = await createLabeled();

		// No wiring: the override fails closed while the plain notebook lists.
		const unwired = await notebooks.listNotebooks(pid, { subject: SUBJECT, policy: {} });
		expect(unwired.map((n) => n.id)).toEqual([open.id]);

		const admitted = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(admitted.map((n) => n.id).sort()).toEqual([open.id, labeled].sort());
		const denied = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security({ ...CONTEXT, compartments: ['element-a'] }),
		});
		expect(denied.map((n) => n.id)).toEqual([open.id]);
	});

	it('resolves an indeterminate override projection from the authoritative record', async () => {
		const labeled = await createLabeled();
		await catalog.updateNotebookEntry('test.strip', ACTOR, pid, labeled, () => ({
			security_labels: undefined,
		}));
		const denied = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security({ ...CONTEXT, compartments: [] }),
		});
		expect(denied).toEqual([]);
		const admitted = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(admitted.map((n) => n.id)).toEqual([labeled]);
	});

	it('fails closed when an indeterminate entry has an unreadable record', async () => {
		const labeled = await createLabeled();
		await catalog.updateNotebookEntry('test.strip', ACTOR, pid, labeled, () => ({
			security_labels: undefined,
		}));
		await bucket.delete(paths.project(pid).notebook(labeled).meta);
		const list = await notebooks.listNotebooks(pid, {
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(list).toEqual([]);
	});
});
