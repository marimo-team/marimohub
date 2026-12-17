import { z } from 'zod';
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { uid, ACTOR, localResourceSecurity, makeSubjectContext, setupTestEnv } from '../../testing';

import { ConflictError, NotFoundError, PreconditionFailedError } from '../../errors';
import {
	createJobId,
	createNotebookId,
	createRunId,
	createVersionId,
	UserId,
	createProjectId,
} from '../../ids';
import type { ProjectId } from '../../ids';
import { paths } from '../../paths';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';

import type { MemoryBucket } from '../../testing';
import type { CatalogService } from '../catalog/CatalogService';
import type { IdentityService } from '../identity/IdentityService';
import type { NotebookService } from './NotebookService';
import { EventService } from '../catalog/EventService';
import { claimInviteRows, ProjectService } from './ProjectService';
import { listAllKeys } from '../catalog/storage';
import { AppPoolStore } from '../runtime/AppPoolStore';
import { AppPoolService } from '../runtime/AppPoolService';
import { DEFAULT_APP_POOL_POLICY } from '../runtime/AppPoolRouter';
import { SessionService } from '../runtime/SessionService';
import { DeepLinkService } from './DeepLinkService';

const SUBJECT = { id: ACTOR, email: 'actor@example.com' };

function metaReads(get: MockInstance<MemoryBucket['get']>, id: ProjectId) {
	return get.mock.calls.filter(([key]) => key === paths.project(id).meta);
}

function failFinalProjection(catalog: CatalogService, error = new Error('projection failed')) {
	const update = catalog.updateProjectEntry.bind(catalog);
	let failed = false;
	return vi.spyOn(catalog, 'updateProjectEntry').mockImplementation((operation, ...args) => {
		if (!failed && operation !== 'project.access.pending') {
			failed = true;
			return Promise.reject(error);
		}
		return update(operation, ...args);
	});
}

describe('ProjectService', () => {
	let bucket: MemoryBucket;
	let projects: ProjectService;
	let notebooks: NotebookService;
	let catalog: CatalogService;
	let identities: IdentityService;

	beforeEach(async () => {
		const env = await setupTestEnv();
		bucket = env.bucket;
		projects = env.projects;
		notebooks = env.notebooks;
		catalog = env.catalog;
		identities = env.identities;
	});

	it.each(['membership', 'project-default'] as const)(
		'keeps app-only classification when an app-user %s is absent from a legacy projection',
		async (kind) => {
			const subject = { id: uid('unprojected'), email: 'unprojected@example.com' };
			const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
			await catalog.updateProjectEntry('test.legacy', ACTOR, project.id, () => ({
				access: undefined,
			}));
			expect(await projects.isAppOnly(subject)).toBe(false);
			await bucket.put(
				paths.project(project.id).meta,
				JSON.stringify({
					...project,
					...(kind === 'membership'
						? { members: [...project.members, { user_id: subject.id, role: 'app-user' }] }
						: { default_role: 'app-user' }),
				}),
			);
			expect(await projects.isAppOnly(subject)).toBe(true);
		},
	);

	it('always re-reads legacy membership and project-default candidates', async () => {
		const subject = { id: uid('legacy'), email: 'legacy@example.com' };
		const project = await projects.createProject({ name: 'Legacy', description: '' }, ACTOR);
		await catalog.updateProjectEntry('test.legacy', ACTOR, project.id, () => ({
			access: undefined,
			member_ids: undefined,
			default_role: undefined,
		}));
		expect(await projects.listProjects({ subject })).toEqual([]);
		await bucket.put(
			paths.project(project.id).meta,
			JSON.stringify({ ...project, default_role: 'viewer' }),
		);
		expect(await projects.listProjects({ subject })).toHaveLength(1);
		await bucket.put(
			paths.project(project.id).meta,
			JSON.stringify({ ...project, members: [{ user_id: subject.id, role: 'app-user' }] }),
		);
		expect(await projects.isAppOnly(subject)).toBe(true);
		expect(await projects.listProjects({ subject })).toEqual([]);
	});

	it.each(['viewer', 'manager', 'app-user'] as const)(
		'uses the authoritative %s default while its projection is pending',
		async (role) => {
			const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
			await projects.updateProject(project.id, { default_role: 'none' }, ACTOR);
			const subject = { id: uid('unprojected'), email: 'unprojected@example.com' };
			failFinalProjection(catalog);
			await expect(
				projects.updateProject(project.id, { default_role: role }, ACTOR),
			).rejects.toThrow('projection failed');
			expect((await projects.getProject(project.id)).default_role).toBe(role);
			expect(await projects.listProjects({ subject, action: 'app.read' })).toMatchObject([
				{ id: project.id },
			]);
			expect(await projects.isAppOnly(subject)).toBe(role === 'app-user');

			await projects.updateProject(project.id, { default_role: role }, ACTOR);
			expect(await projects.listProjects({ subject, action: 'app.read' })).toMatchObject([
				{ id: project.id },
			]);
		},
	);

	it('uses committed default access even when catalog projection fails', async () => {
		const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
		const subject = { id: uid('user_out'), email: 'out@example.com' };
		const policy = { defaultRole: 'manager' as const };
		failFinalProjection(catalog);
		await expect(
			projects.updateProject(project.id, { default_role: 'none' }, ACTOR),
		).rejects.toThrow('projection failed');
		expect((await projects.getProject(project.id)).default_role).toBe('none');
		expect(await projects.listProjects({ subject, policy })).toEqual([]);
		expect(await projects.listProjects({ subject, policy, action: 'app.read' })).toEqual([]);
	});

	it('applies project app-user defaults to app listings and app-only classification', async () => {
		const project = await projects.createProject({ name: 'Apps', description: '' }, ACTOR);
		const subject = { id: uid('user_out'), email: 'out@example.com' };
		await projects.updateProject(project.id, { default_role: 'app-user' }, ACTOR);
		expect(await projects.listProjects({ subject })).toEqual([]);
		expect(await projects.listProjects({ subject, action: 'app.read' })).toMatchObject([
			{ id: project.id },
		]);
		expect(await projects.isAppOnly(subject)).toBe(true);
		await projects.updateProject(project.id, { default_role: 'viewer' }, ACTOR);
		expect(await projects.isAppOnly(subject)).toBe(false);
	});

	it('keeps members-only access when the authoritative write fails', async () => {
		const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
		const restricted = await projects.updateProject(project.id, { default_role: 'none' }, ACTOR);
		const projectKey = paths.project(project.id).meta;
		const realPut = bucket.put.bind(bucket);
		const projection = vi.spyOn(catalog, 'updateProjectEntry');
		vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
			if (key === projectKey) throw new Error('storage unavailable');
			return realPut(key, ...args);
		});

		await expect(
			projects.updateProject(project.id, { default_role: 'manager' }, ACTOR),
		).rejects.toThrow('storage unavailable');
		expect(await projects.getProject(project.id)).toEqual(restricted);
		expect(projection.mock.calls.map(([operation]) => operation)).toEqual([
			'project.access.pending',
		]);
		expect(
			await projects.listProjects({
				subject: { id: uid('user_out'), email: 'out@example.com' },
				policy: { defaultRole: 'manager' },
			}),
		).toEqual([]);
	});

	it('preserves a concurrent membership change when retrying a default-access write', async () => {
		const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
		const member = uid('user_new');
		const realPut = bucket.put.bind(bucket);
		let raced = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (!raced && key === paths.project(project.id).meta && options?.onlyIfEtagMatches) {
				raced = true;
				await projects.addMember(project.id, { user_id: member }, 'viewer', ACTOR);
			}
			return realPut(key, value, options);
		});

		await projects.updateProject(project.id, { default_role: 'none' }, ACTOR);
		const stored = await projects.getProject(project.id);
		expect(raced).toBe(true);
		expect(stored.default_role).toBe('none');
		expect(stored.members).toContainEqual({ user_id: member, role: 'viewer' });
		expect(
			await projects.listProjects({
				subject: { id: member, email: 'new@example.com' },
			}),
		).toMatchObject([{ id: project.id }]);
		expect(
			await projects.listProjects({
				subject: { id: uid('user_out'), email: 'out@example.com' },
				policy: { defaultRole: 'manager' },
			}),
		).toEqual([]);
	});

	it('resolves legacy namespace tags once, after token authorization', async () => {
		const project = await projects.createProject(
			{ name: 'Target', description: '', tags: ['dep1/team', 'shared'] },
			ACTOR,
		);
		await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({ tags: undefined }));
		const get = vi.spyOn(bucket, 'get');
		const entries = await projects.listProjects({
			subject: SUBJECT,
			tagNamespace: 'dep1',
			tag: 'shared',
			q: 'TARGET',
		});
		expect(entries).toEqual([
			expect.objectContaining({ id: project.id, tags: ['dep1/team', 'shared'] }),
		]);
		expect(metaReads(get, project.id)).toHaveLength(1);
		expect(
			await projects.listProjects({
				subject: SUBJECT,
				tagNamespace: 'dep10',
			}),
		).toEqual([]);
		expect(
			await projects.listProjects({
				subject: SUBJECT,
				tagNamespace: 'dep1',
				tag: 'missing',
			}),
		).toEqual([]);
		expect(await projects.listProjects()).toEqual([
			expect.objectContaining({ tags: ['dep1/team', 'shared'] }),
		]);
	});

	it('lists projected tags without reading project metadata', async () => {
		const project = await projects.createProject(
			{ name: 'Projected', description: '', tags: ['dep1/team'] },
			ACTOR,
		);
		const get = vi.spyOn(bucket, 'get');

		for (const filter of [undefined, { subject: SUBJECT }]) {
			expect(await projects.listProjects(filter)).toEqual([
				expect.objectContaining({ id: project.id, tags: ['dep1/team'] }),
			]);
		}
		expect(metaReads(get, project.id)).toHaveLength(0);
	});

	it('stops reading legacy tags after an unrelated project update repairs the projection', async () => {
		const project = await projects.createProject(
			{ name: 'Legacy', description: '', tags: ['dep1/team'] },
			ACTOR,
		);
		await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({ tags: undefined }));
		const get = vi.spyOn(bucket, 'get');
		expect(await projects.listProjects()).toEqual([
			expect.objectContaining({ id: project.id, tags: ['dep1/team'] }),
		]);
		expect(metaReads(get, project.id)).toHaveLength(1);

		await projects.updateProject(project.id, { description: 'Updated' }, ACTOR);
		get.mockClear();
		expect(await projects.listProjects()).toEqual([
			expect.objectContaining({ id: project.id, description: 'Updated', tags: ['dep1/team'] }),
		]);
		expect(metaReads(get, project.id)).toHaveLength(0);
	});

	it('does not read legacy tags for projects excluded by the token grant', async () => {
		const project = await projects.createProject(
			{ name: 'Hidden', description: '', tags: ['dep1/team'] },
			ACTOR,
		);
		await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({ tags: undefined }));
		const get = vi.spyOn(bucket, 'get');
		expect(
			await projects.listProjects({
				subject: {
					...SUBJECT,
					credential: {
						kind: 'personal-access-token',
						id: 'tok',
						grant: { actions: ['project.read'], projects: [createProjectId()] },
					},
				},
				tagNamespace: 'dep1',
			}),
		).toEqual([]);
		expect(metaReads(get, project.id)).toHaveLength(0);
	});

	it('returns empty tags for a visible legacy entry whose head is missing', async () => {
		const project = await projects.createProject({ name: 'Missing', description: '' }, ACTOR);
		await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({ tags: undefined }));
		await bucket.delete(paths.project(project.id).meta);
		expect(await projects.listProjects()).toEqual([expect.objectContaining({ tags: [] })]);
	});

	describe('createProject', () => {
		it('strips control characters from names and rejects control-only names', async () => {
			await expect(
				projects.createProject({ name: 'Forecasts\n\u0000Prod', description: 'D' }, ACTOR),
			).resolves.toMatchObject({ name: 'ForecastsProd' });
			await expect(
				projects.createProject({ name: '\n\u0000\u007f', description: 'D' }, ACTOR),
			).rejects.toThrow(/visible character/);
			await expect(
				projects.createProject({ name: '\u200b\u200d\u202e', description: 'D' }, ACTOR),
			).rejects.toThrow(/visible character/);
		});

		it('creates a project and adds it to the snapshot', async () => {
			const project = await projects.createProject(
				{ name: 'ML Pipeline', description: 'ML notebooks' },
				ACTOR,
			);

			expect(project.name).toBe('ML Pipeline');
			expect(project.owner).toBe(ACTOR);
			expect(project.members).toEqual([{ user_id: ACTOR, role: 'admin' }]);

			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects).toHaveLength(1);
			expect(snap.projects[0].name).toBe('ML Pipeline');
			expect(snap.projects[0].notebook_count).toBe(0);
			// The owner is seeded into the denormalized roster on the snapshot entry.
			expect(snap.projects[0].member_ids).toEqual([ACTOR]);
		});

		it('recovers only the original host project and publishes it once across concurrent retries', async () => {
			const id = createProjectId();
			const input = { name: 'Host project', description: 'Requested' };
			vi.spyOn(catalog, 'mutateSnapshot').mockRejectedValueOnce(new Error('interrupted'));
			await expect(projects.createProject(input, ACTOR, id)).rejects.toThrow('interrupted');
			const restarted = new ProjectService(bucket, catalog);
			const original = await restarted.getProject(id);
			await expect(restarted.createProject(input, uid('different-owner'), id)).rejects.toThrow(
				ConflictError,
			);
			await expect(restarted.createProject({ ...input, name: 'Other' }, ACTOR, id)).rejects.toThrow(
				ConflictError,
			);
			const retry = () => restarted.createProject(input, ACTOR, id);
			const attempts = await Promise.allSettled([retry(), retry()]);
			expect(attempts.filter((r) => r.status === 'fulfilled')).toEqual([
				{ status: 'fulfilled', value: original },
			]);
			expect(attempts.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(ConflictError);
			expect((await catalog.getCurrentSnapshot()).projects).toMatchObject([
				{ id, created_at: original.created_at },
			]);
		});

		it('uses provided tags', async () => {
			const project = await projects.createProject(
				{ name: 'P', description: 'D', tags: ['a', 'b'] },
				ACTOR,
			);
			expect(project.tags).toEqual(['a', 'b']);
		});

		it('defaults tags to empty array', async () => {
			const project = await projects.createProject({ name: 'P', description: 'D' }, ACTOR);
			expect(project.tags).toEqual([]);
		});

		it('keeps the project readable when the catalog commits but its response is lost', async () => {
			const put = bucket.put.bind(bucket);
			const lost = new Error('lost response');
			const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await put(key, value, options);
				if (key === paths.catalog) {
					spy.mockRestore();
					throw lost;
				}
				return result;
			});

			try {
				await projects.createProject({ name: 'New', description: '' }, ACTOR);
			} catch (error) {
				expect(error).toBe(lost);
			}
			const [entry] = await projects.listProjects();
			await expect(projects.getProject(entry.id)).resolves.toMatchObject({ name: 'New' });
		});

		it('rolls back the project blob when the catalog write fails', async () => {
			const before = (await listAllKeys(bucket, '')).sort();
			vi.spyOn(catalog, 'mutateSnapshot').mockRejectedValueOnce(new Error('catalog boom'));

			await expect(
				projects.createProject({ name: 'Doomed', description: 'fail' }, ACTOR),
			).rejects.toThrow('catalog boom');

			// Saga compensation deleted the orphaned project blob: no new keys remain.
			const after = (await listAllKeys(bucket, '')).sort();
			expect(after).toEqual(before);
		});
	});

	describe('getProject', () => {
		it('revalidates local updates even if the catalog projection fails', async () => {
			const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
			await projects.getProject(project.id, { consistency: 'validated' });
			vi.spyOn(catalog, 'updateProjectEntry').mockRejectedValueOnce(new Error('projection failed'));
			await expect(projects.updateProject(project.id, { name: 'New' }, ACTOR)).rejects.toThrow(
				'projection failed',
			);
			const get = vi.spyOn(bucket, 'get');
			expect((await projects.getProject(project.id, { consistency: 'validated' })).name).toBe(
				'New',
			);
			expect(metaReads(get, project.id)).toHaveLength(1);
		});

		it('caches the fetched ETag when a write races with a conditional GET', async () => {
			const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
			await projects.getProject(project.id, { consistency: 'validated' });
			await new ProjectService(bucket, catalog).updateProject(
				project.id,
				{ name: 'Intermediate' },
				ACTOR,
			);
			const originalGet = bucket.get.bind(bucket);
			vi.spyOn(bucket, 'get').mockImplementationOnce(async (key, options) => {
				await new ProjectService(bucket, catalog).updateProject(project.id, { name: 'New' }, ACTOR);
				return originalGet(key, options);
			});
			expect((await projects.getProject(project.id, { consistency: 'validated' })).name).toBe(
				'New',
			);
			const get = vi.spyOn(bucket, 'get').mockClear();
			expect((await projects.getProject(project.id, { consistency: 'validated' })).name).toBe(
				'New',
			);
			expect(metaReads(get, project.id)).toHaveLength(1);
		});

		it('returns the project by id', async () => {
			const created = await projects.createProject({ name: 'Test', description: 'D' }, ACTOR);
			const fetched = await projects.getProject(created.id);
			expect(fetched.id).toBe(created.id);
			expect(fetched.name).toBe('Test');
		});

		it('throws NotFoundError for missing project', async () => {
			await expect(
				projects.getProject('proj_01HXY00000000000000000000' as ProjectId),
			).rejects.toThrow(NotFoundError);
		});
	});

	describe('listProjects', () => {
		it('returns empty list initially', async () => {
			const list = await projects.listProjects();
			expect(list).toEqual([]);
		});

		it('returns all created projects', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.createProject({ name: 'B', description: 'b' }, ACTOR);

			const list = await projects.listProjects();
			expect(list).toHaveLength(2);
			expect(list.map((p) => p.name).sort()).toEqual(['A', 'B']);
		});

		it('never exposes member_ids on the public entry', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const [entry] = await projects.listProjects();
			expect(entry).not.toHaveProperty('member_ids');
		});
	});

	describe('listProjects visibility filter (MARIMOHUB_DEFAULT_ROLE=none)', () => {
		const STRANGER = { id: UserId.parse('user_stranger'), email: 'stranger@example.com' };
		const OWNER = SUBJECT;

		it('returns all projects when a default role is set', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const list = await projects.listProjects({
				subject: STRANGER,
				policy: { defaultRole: 'viewer' },
			});
			expect(list.map((p) => p.name)).toEqual(['A']);
		});

		it('returns all projects when the caller has a default-role entitlement', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const list = await projects.listProjects({
				subject: { ...STRANGER, entitlements: ['default-role:viewer'] },
			});
			expect(list.map((p) => p.name)).toEqual(['A']);
		});

		it('hides projects a caller does not own or belong to when defaultRole is null', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			// Owner sees it; a stranger does not.
			expect(await projects.listProjects({ subject: OWNER })).toHaveLength(1);
			expect(await projects.listProjects({ subject: STRANGER })).toEqual([]);
		});

		it('shows a project once the caller is added as a member', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			const list = await projects.listProjects({ subject: STRANGER });
			expect(list.map((e) => e.id)).toEqual([p.id]);
		});

		it('shows a project to an email member via the denormalized roster', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: STRANGER.email }, 'viewer', ACTOR);
			const list = await projects.listProjects({ subject: STRANGER });
			expect(list.map((e) => e.id)).toEqual([p.id]);
		});

		it('falls back to project.json when the snapshot entry predates member_ids', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			// Simulate an old snapshot entry: strip the denormalized roster.
			await catalog.updateProjectEntry('test.strip', ACTOR, p.id, () => ({
				member_ids: undefined,
			}));
			expect((await catalog.getCurrentSnapshot()).projects[0].member_ids).toBeUndefined();

			// The member is still visible via the project.json fallback.
			const list = await projects.listProjects({ subject: STRANGER });
			expect(list.map((e) => e.id)).toEqual([p.id]);
		});

		describe.each(['member_ids', 'member_emails', 'both'] as const)(
			'legacy snapshot missing %s',
			(missing) => {
				it.each([
					{ role: 'viewer', defaultRole: 'app-user', visible: true, appOnly: false },
					{ role: 'editor', defaultRole: 'app-user', visible: true, appOnly: false },
					{ role: 'viewer', defaultRole: null, visible: true, appOnly: false },
					{ role: 'app-user', defaultRole: 'manager', visible: false, appOnly: true },
					{ role: null, defaultRole: null, visible: false, appOnly: false },
				] as const)(
					'resolves email membership $role with default $defaultRole from the project',
					async ({ role, defaultRole, visible, appOnly }) => {
						const project = await projects.createProject(
							{ name: 'Legacy', description: '' },
							ACTOR,
						);
						if (role) await projects.addMember(project.id, { email: STRANGER.email }, role, ACTOR);
						await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({
							...(missing !== 'member_emails' ? { member_ids: undefined } : {}),
							...(missing !== 'member_ids' ? { member_emails: undefined } : {}),
						}));
						const subject = { ...STRANGER, email: STRANGER.email.toUpperCase() };
						const policy = { defaultRole };

						expect((await projects.listProjects({ subject, policy })).map((p) => p.id)).toEqual(
							visible ? [project.id] : [],
						);
						expect(
							(await projects.listProjects({ subject, policy, action: 'app.read' })).map(
								(p) => p.id,
							),
						).toEqual(role ? [project.id] : []);
						expect(await projects.isAppOnly(subject, policy)).toBe(appOnly);
					},
				);
			},
		);

		describe.each(['id', 'email'] as const)('stale %s membership projection', (kind) => {
			const member = kind === 'id' ? { user_id: STRANGER.id } : { email: STRANGER.email };
			const selector = kind === 'id' ? STRANGER.id : STRANGER.email;

			it('denies a revoked member when the catalog still lists their membership', async () => {
				const project = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
				await projects.updateProject(project.id, { default_role: 'none' }, ACTOR);
				await projects.addMember(project.id, member, 'manager', ACTOR);
				expect(await projects.listProjects({ subject: STRANGER })).toHaveLength(1);
				failFinalProjection(catalog);

				await expect(projects.removeMember(project.id, selector, ACTOR)).rejects.toThrow(
					'projection failed',
				);

				const [entry] = (await catalog.getCurrentSnapshot()).projects;
				expect(entry.access).toBeUndefined();
				expect(entry.access_pending).toHaveLength(1);
				expect((await projects.getProject(project.id)).members).toEqual([
					{ user_id: ACTOR, role: 'admin' },
				]);
				const filter = {
					subject: { ...STRANGER, entitlements: ['default-role:manager'] as const },
					policy: { defaultRole: 'manager' as const },
				};
				expect(await projects.listProjects(filter)).toEqual([]);
				expect(await projects.listProjects({ ...filter, action: 'app.read' })).toEqual([]);
			});

			it.each([
				{ role: 'app-user', defaultRole: 'manager', visible: false, appOnly: true },
				{ role: 'viewer', defaultRole: 'app-user', visible: true, appOnly: false },
				{ role: 'editor', defaultRole: null, visible: true, appOnly: false },
			] as const)(
				'uses authoritative $role membership when projection fails (default $defaultRole)',
				async ({ role, defaultRole, visible, appOnly }) => {
					const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
					failFinalProjection(catalog);
					await expect(projects.addMember(project.id, member, role, ACTOR)).rejects.toThrow(
						'projection failed',
					);
					const [entry] = (await catalog.getCurrentSnapshot()).projects;
					expect(entry.member_ids).not.toContain(STRANGER.id);
					expect(entry.member_emails).not.toContain(STRANGER.email);
					const policy = { defaultRole };

					expect(
						(await projects.listProjects({ subject: STRANGER, policy })).map((p) => p.id),
					).toEqual(visible ? [project.id] : []);
					expect(await projects.isAppOnly(STRANGER, policy)).toBe(appOnly);
					expect(
						await projects.listProjects({ subject: STRANGER, policy, action: 'app.read' }),
					).toHaveLength(1);
				},
			);
		});

		it('reuses one project read for role, legacy tags, and legacy labels within a listing', async () => {
			const project = await projects.createProject(
				{ name: 'P', description: '', tags: ['team'] },
				ACTOR,
			);
			await catalog.updateProjectEntry('test.strip', ACTOR, project.id, () => ({
				tags: undefined,
				security_labels: undefined,
			}));
			const get = vi.spyOn(bucket, 'get');
			expect(
				await projects.listProjects({
					subject: STRANGER,
					policy: { defaultRole: 'viewer' },
					tag: 'team',
					tagNamespace: 'team',
				}),
			).toHaveLength(1);
			expect(metaReads(get, project.id)).toHaveLength(1);
		});

		it('does not cache roles across listing or account requests', async () => {
			const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
			await projects.addMember(project.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			expect(await projects.listProjects({ subject: STRANGER })).toHaveLength(1);
			expect(await projects.isAppOnly(STRANGER)).toBe(false);

			await projects.updateMemberRole(project.id, STRANGER.id, 'app-user', ACTOR);
			expect(await projects.listProjects({ subject: STRANGER })).toEqual([]);
			expect(await projects.isAppOnly(STRANGER)).toBe(true);

			await projects.removeMember(project.id, STRANGER.id, ACTOR);
			expect(await projects.listProjects({ subject: STRANGER, action: 'app.read' })).toEqual([]);
			expect(await projects.isAppOnly(STRANGER)).toBe(false);
		});

		it('ignores a missing legacy project head but propagates storage failures', async () => {
			const project = await projects.createProject({ name: 'P', description: '' }, ACTOR);
			await projects.addMember(project.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			await catalog.updateProjectEntry('test.legacy', ACTOR, project.id, () => ({
				access: undefined,
			}));
			const read = vi.spyOn(projects, 'getProject');
			read.mockRejectedValueOnce(new Error('storage unavailable'));
			await expect(projects.listProjects({ subject: STRANGER })).rejects.toThrow(
				'storage unavailable',
			);
			read.mockRestore();
			await bucket.delete(paths.project(project.id).meta);

			expect(
				await projects.listProjects({ subject: STRANGER, policy: { defaultRole: 'manager' } }),
			).toEqual([]);
			expect(await projects.isAppOnly(STRANGER)).toBe(false);
		});

		it('stops scanning legacy account roles after finding viewer access', async () => {
			for (let index = 0; index <= BUCKET_SCAN_CONCURRENCY; index++) {
				const project = await projects.createProject(
					{ name: `Project ${index}`, description: '' },
					ACTOR,
				);
				await catalog.updateProjectEntry('test.legacy', ACTOR, project.id, () => ({
					access: undefined,
				}));
			}
			const get = vi.spyOn(bucket, 'get');
			expect(await projects.isAppOnly(STRANGER, { defaultRole: 'viewer' })).toBe(false);
			expect(get.mock.calls.filter(([key]) => key.endsWith('/project.json'))).toHaveLength(
				BUCKET_SCAN_CONCURRENCY,
			);
		});

		it('lists an explicitly-requested deleted project through the legacy fallback too', async () => {
			const current = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const legacy = await projects.createProject({ name: 'B', description: 'b' }, ACTOR);
			await projects.addMember(current.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			await projects.addMember(legacy.id, { user_id: STRANGER.id }, 'viewer', ACTOR);
			await projects.deleteProject(current.id, ACTOR);
			await projects.deleteProject(legacy.id, ACTOR);
			await catalog.updateProjectEntry('test.strip', ACTOR, legacy.id, () => ({
				access: undefined,
				member_ids: undefined,
			}));

			// The fallback decides membership only — lifecycle was already applied by
			// the status filter, so a legacy entry must list exactly like a current one.
			const list = await projects.listProjects({ subject: STRANGER, status: 'deleted' });
			expect(list.map((e) => e.id).sort()).toEqual([current.id, legacy.id].sort());
		});

		it('hides the project from a stranger via the project.json deny fallback', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			// Simulate an old snapshot entry (no denormalized roster) so visibility is
			// indeterminate from the snapshot and must fall back to project.json.
			await catalog.updateProjectEntry('test.strip', ACTOR, p.id, () => ({
				member_ids: undefined,
			}));
			expect((await catalog.getCurrentSnapshot()).projects[0].member_ids).toBeUndefined();

			// The stranger is neither owner nor a member, so the deny branch of
			// canSeeProject hides the project entirely.
			const list = await projects.listProjects({ subject: STRANGER });
			expect(list).toEqual([]);
		});

		it('shows every project to a super admin, including legacy entries', async () => {
			const a = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.createProject({ name: 'B', description: 'b' }, ACTOR);
			// A legacy entry (no denormalized roster) must not trip the
			// project.json fallback for a super admin — the fast path covers it.
			await catalog.updateProjectEntry('test.strip', ACTOR, a.id, () => ({
				member_ids: undefined,
			}));

			const policy = { superAdmins: [STRANGER.email] };
			const list = await projects.listProjects({ subject: STRANGER, policy });
			expect(list.map((p) => p.name).sort()).toEqual(['A', 'B']);
		});

		it('does not open god-mode listing on an id/email namespace collision', async () => {
			await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			// An email entry whose value equals the caller's ID must not elevate:
			// the caller's real email is their own, so the fast path stays closed.
			const impostor = { id: UserId.parse('admin@example.com'), email: 'attacker@evil.example' };
			const list = await projects.listProjects({
				subject: impostor,
				policy: { superAdmins: ['admin@example.com'] },
			});
			expect(list).toEqual([]);
		});
	});

	describe('membership', () => {
		const MEMBER = UserId.parse('user_member');

		it('does not resolve or copy an id-only roster', async () => {
			const members = [
				{ user_id: ACTOR, role: 'admin' as const },
				{ user_id: MEMBER, role: 'viewer' as const },
			];
			const resolveByEmail = vi.fn(async () => new Map());

			const result = await claimInviteRows(members, resolveByEmail);

			expect(resolveByEmail).not.toHaveBeenCalled();
			expect(result.members).toBe(members);
			expect(result.claimedRows).toBe(0);
		});

		it('projects the latest roster when catalog updates finish out of order', async () => {
			const project = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const first = UserId.parse('first_member');
			const second = UserId.parse('second_member');
			const realUpdateEntry = catalog.updateProjectEntry.bind(catalog);
			let raced = false;
			vi.spyOn(catalog, 'updateProjectEntry').mockImplementation(async (...args) => {
				if (!raced && args[0] === 'project.members') {
					raced = true;
					await projects.addMember(project.id, { user_id: second }, 'viewer', ACTOR);
				}
				return realUpdateEntry(...args);
			});

			await projects.addMember(project.id, { user_id: first }, 'editor', ACTOR);

			const stored = await projects.getProject(project.id);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(stored.members).toEqual([
				{ user_id: ACTOR, role: 'admin' },
				{ user_id: first, role: 'editor' },
				{ user_id: second, role: 'viewer' },
			]);
			expect(snapshot.projects[0].member_ids).toEqual([ACTOR, first, second]);
		});

		it('detects a duplicate member added by a concurrent writer', async () => {
			const project = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const metaKey = paths.project(project.id).meta;
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!raced && key === metaKey && options?.onlyIfEtagMatches) {
					raced = true;
					await projects.addMember(project.id, { email: 'racer@example.com' }, 'viewer', ACTOR);
				}
				return realPut(key, value, options);
			});

			await expect(
				projects.addMember(project.id, { email: 'racer@example.com' }, 'editor', ACTOR),
			).rejects.toBeInstanceOf(ConflictError);

			const stored = await projects.getProject(project.id);
			expect(stored.members.filter((member) => member.email === 'racer@example.com')).toHaveLength(
				1,
			);
		});

		it('adds a member by user id and denormalizes member_ids', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { user_id: MEMBER }, 'editor', ACTOR);

			const stored = await projects.getProject(p.id);
			expect(stored.members).toContainEqual({ user_id: MEMBER, role: 'editor' });
			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects[0].member_ids).toEqual([ACTOR, MEMBER]);
			expect(snap.projects[0].member_emails).toEqual([]);
		});

		it('adds an email member lowercased and denormalizes member_emails', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			const mutation = await projects.addMemberWithMutation(
				p.id,
				{ email: 'Invitee@Example.COM' },
				'viewer',
				ACTOR,
			);

			const stored = await projects.getProject(p.id);
			expect(stored.members).toContainEqual({ email: 'invitee@example.com', role: 'viewer' });
			const snap = await catalog.getCurrentSnapshot();
			expect(mutation).toMatchObject({ project: stored, mutationId: snap.snapshot_id });
			expect(snap.projects[0].member_emails).toEqual(['invitee@example.com']);
		});

		it('claims a known invite on the next membership write without changing its role', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'editor', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'invitee@example.com', name: 'Invitee' });

			await projects.addMember(p.id, { user_id: UserId.parse('user_other') }, 'viewer', ACTOR);

			const stored = await projects.getProject(p.id);
			expect(stored.members).toContainEqual({ user_id: MEMBER, role: 'editor' });
			expect(stored.members.some((member) => member.email === 'invitee@example.com')).toBe(false);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(snapshot.projects[0].member_ids).toContain(MEMBER);
			expect(snapshot.projects[0].member_emails).toEqual([]);
		});

		it('keeps an invite by email when multiple identities match it', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'shared@example.com' }, 'editor', ACTOR);
			await identities.upsert({
				id: UserId.parse('user_old'),
				email: 'shared@example.com',
				name: 'Old',
			});
			await identities.upsert({
				id: UserId.parse('user_new'),
				email: 'shared@example.com',
				name: 'New',
			});

			const updated = await projects.addMember(
				p.id,
				{ user_id: UserId.parse('user_other') },
				'viewer',
				ACTOR,
			);

			expect(updated.members).toContainEqual({ email: 'shared@example.com', role: 'editor' });
			expect(updated.members.some((member) => member.user_id === UserId.parse('user_new'))).toBe(
				false,
			);
		});

		it('leaves unknown invite emails pending on later membership writes', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'unknown@example.com' }, 'viewer', ACTOR);

			const updated = await projects.addMember(
				p.id,
				{ user_id: UserId.parse('user_other') },
				'editor',
				ACTOR,
			);

			expect(updated.members).toContainEqual({ email: 'unknown@example.com', role: 'viewer' });
		});

		it('does not mutate the project or catalog when invite resolution fails', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'viewer', ACTOR);
			const projectBefore = await projects.getProject(p.id);
			const snapshotBefore = await catalog.getCurrentSnapshot();
			const unavailable = new Error('identity directory unavailable');
			const resolveByEmail = vi.fn(async () => {
				throw unavailable;
			});
			const failingProjects = new ProjectService(bucket, catalog, undefined, resolveByEmail);

			await expect(
				failingProjects.addMember(p.id, { user_id: UserId.parse('user_other') }, 'editor', ACTOR),
			).rejects.toBe(unavailable);

			expect(resolveByEmail).toHaveBeenCalledWith(['invitee@example.com']);
			expect(await projects.getProject(p.id)).toEqual(projectBefore);
			expect(await catalog.getCurrentSnapshot()).toEqual(snapshotBefore);
		});

		it('collapses legacy id and email rows to the higher role', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'legacy@example.com' }, 'manager', ACTOR);
			const key = paths.project(p.id).meta;
			const stored = await projects.getProject(p.id);
			await bucket.put(
				key,
				JSON.stringify({
					...stored,
					members: [...stored.members, { user_id: MEMBER, role: 'viewer' }],
				}),
			);
			await identities.upsert({ id: MEMBER, email: 'legacy@example.com', name: 'Legacy' });

			const updated = await projects.addMember(
				p.id,
				{ user_id: UserId.parse('user_other') },
				'viewer',
				ACTOR,
			);

			expect(updated.members.filter((member) => member.user_id === MEMBER)).toEqual([
				{ user_id: MEMBER, role: 'manager' },
			]);
			expect(updated.members.some((member) => member.email === 'legacy@example.com')).toBe(false);
		});

		it('keeps email selectors valid on the write that claims the invite', async () => {
			const updateProject = await projects.createProject(
				{ name: 'Update', description: 'a' },
				ACTOR,
			);
			await projects.addMember(updateProject.id, { email: 'invitee@example.com' }, 'viewer', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'invitee@example.com', name: 'Invitee' });

			const updated = await projects.updateMemberRole(
				updateProject.id,
				'invitee@example.com',
				'editor',
				ACTOR,
			);
			expect(updated.members).toContainEqual({ user_id: MEMBER, role: 'editor' });

			const removeProject = await projects.createProject(
				{ name: 'Remove', description: 'a' },
				ACTOR,
			);
			await projects.addMember(removeProject.id, { email: 'remove@example.com' }, 'viewer', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'remove@example.com', name: 'Invitee' });

			const removed = await projects.removeMember(removeProject.id, 'remove@example.com', ACTOR);
			expect(removed.members.some((member) => member.user_id === MEMBER)).toBe(false);
			expect(removed.members.some((member) => member.email === 'remove@example.com')).toBe(false);
		});

		it('claims resolvable invites during maintenance and is idempotent', async () => {
			const known = await projects.createProject({ name: 'Known', description: 'a' }, ACTOR);
			const unknown = await projects.createProject({ name: 'Unknown', description: 'a' }, ACTOR);
			await projects.addMember(known.id, { email: 'known@example.com' }, 'viewer', ACTOR);
			await projects.addMember(unknown.id, { email: 'unknown@example.com' }, 'editor', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'known@example.com', name: 'Known' });
			const resolve = vi.spyOn(identities, 'getUniqueByEmails');

			expect(await projects.claimPendingInvites()).toBe(1);
			expect(resolve).toHaveBeenCalledExactlyOnceWith(['known@example.com', 'unknown@example.com']);
			const snapshotAfterClaim = await catalog.getCurrentSnapshot();
			expect(await projects.claimPendingInvites()).toBe(0);
			expect((await catalog.getCurrentSnapshot()).snapshot_id).toBe(snapshotAfterClaim.snapshot_id);
			expect((await projects.getProject(known.id)).members).toContainEqual({
				user_id: MEMBER,
				role: 'viewer',
			});
			expect((await projects.getProject(unknown.id)).members).toContainEqual({
				email: 'unknown@example.com',
				role: 'editor',
			});
		});

		it('leaves a failed maintenance claim pending and recovers on the next sweep', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'editor', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'invitee@example.com', name: 'Invitee' });
			const projectBefore = await projects.getProject(p.id);
			const snapshotBefore = await catalog.getCurrentSnapshot();
			const unavailable = new Error('identity directory unavailable');
			const failingProjects = new ProjectService(bucket, catalog, undefined, async () => {
				throw unavailable;
			});

			await expect(failingProjects.claimPendingInvites()).rejects.toBe(unavailable);
			expect(await projects.getProject(p.id)).toEqual(projectBefore);
			expect(await catalog.getCurrentSnapshot()).toEqual(snapshotBefore);

			expect(await projects.claimPendingInvites()).toBe(1);
			expect((await projects.getProject(p.id)).members).toContainEqual({
				user_id: MEMBER,
				role: 'editor',
			});
		});

		it('repairs the catalog after a claim commits only to project metadata', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'editor', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'invitee@example.com', name: 'Invitee' });
			const projectionFailure = new Error('catalog unavailable');
			failFinalProjection(catalog, projectionFailure);

			await expect(projects.claimPendingInvites()).rejects.toBe(projectionFailure);
			expect((await projects.getProject(p.id)).members).toContainEqual({
				user_id: MEMBER,
				role: 'editor',
			});
			expect((await catalog.getCurrentSnapshot()).projects[0].member_emails).toEqual([
				'invitee@example.com',
			]);

			expect(await projects.claimPendingInvites()).toBe(0);
			const repaired = (await catalog.getCurrentSnapshot()).projects[0];
			expect(repaired.member_ids).toContain(MEMBER);
			expect(repaired.member_emails).toEqual([]);
		});

		it('rejects an id add carrying an email that matches a pending invite (409)', async () => {
			// One person must never hold both an invite row and an id row — removing
			// one would silently leave the other granting access.
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'alice@x.io' }, 'editor', ACTOR);

			await expect(
				projects.addMember(p.id, { user_id: MEMBER, email: 'Alice@X.io' }, 'viewer', ACTOR),
			).rejects.toThrow(/already a member/);
		});

		it('rejects a duplicate member (409) by id and by email regardless of case', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { user_id: MEMBER }, 'editor', ACTOR);
			await projects.addMember(p.id, { email: 'dup@example.com' }, 'viewer', ACTOR);

			await expect(projects.addMember(p.id, { user_id: MEMBER }, 'viewer', ACTOR)).rejects.toThrow(
				/already a member/,
			);
			await expect(
				projects.addMember(p.id, { email: 'DUP@example.com' }, 'editor', ACTOR),
			).rejects.toThrow(/already a member/);
		});

		it('rejects an email re-add when the existing invite is claimed during the write', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'viewer', ACTOR);
			await identities.upsert({ id: MEMBER, email: 'invitee@example.com', name: 'Invitee' });

			await expect(
				projects.addMember(p.id, { email: 'invitee@example.com' }, 'editor', ACTOR),
			).rejects.toThrow(/already a member/);
		});

		it('updates and removes a member by email selector', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await projects.addMember(p.id, { email: 'invitee@example.com' }, 'viewer', ACTOR);

			const updated = await projects.updateMemberRole(p.id, 'Invitee@example.com', 'editor', ACTOR);
			expect(updated.members).toContainEqual({ email: 'invitee@example.com', role: 'editor' });

			const removed = await projects.removeMember(p.id, 'invitee@example.com', ACTOR);
			expect(removed.members.some((m) => m.email === 'invitee@example.com')).toBe(false);
			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects[0].member_emails).toEqual([]);
		});

		it('404s when updating or removing a non-member', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await expect(projects.updateMemberRole(p.id, MEMBER, 'editor', ACTOR)).rejects.toThrow(
				NotFoundError,
			);
			await expect(projects.removeMember(p.id, 'ghost@example.com', ACTOR)).rejects.toThrow(
				NotFoundError,
			);
		});

		it('protects the owner from role change and removal', async () => {
			const p = await projects.createProject({ name: 'A', description: 'a' }, ACTOR);
			await expect(projects.updateMemberRole(p.id, ACTOR, 'viewer', ACTOR)).rejects.toThrow(
				/owner/,
			);
			await expect(projects.removeMember(p.id, ACTOR, ACTOR)).rejects.toThrow(/owner/);
		});
	});

	describe('updateProject', () => {
		it('strips control characters from replacement names', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			await expect(
				projects.updateProject(created.id, { name: 'Safe\r\nName' }, ACTOR),
			).resolves.toMatchObject({ name: 'SafeName' });
		});

		it('uses the CAS read as the authoritative precondition check', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			const metaKey = paths.project(created.id).meta;
			const realGet = bucket.get.bind(bucket);
			const realPut = bucket.put.bind(bucket);
			let metaCommitted = false;
			let readsBeforeCommit = 0;
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (key === metaKey && !metaCommitted) readsBeforeCommit++;
				return realGet(key);
			});
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				const result = await realPut(key, value, options);
				if (key === metaKey && options?.onlyIfEtagMatches) metaCommitted = true;
				return result;
			});

			await projects.updateProject(created.id, { name: 'Updated' }, ACTOR, created.updated_at);

			expect(readsBeforeCommit).toBe(1);
		});

		it('projects the latest metadata when catalog updates finish out of order', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			const realUpdateEntry = catalog.updateProjectEntry.bind(catalog);
			let raced = false;
			vi.spyOn(catalog, 'updateProjectEntry').mockImplementation(async (...args) => {
				if (!raced && args[0] === 'project.update') {
					raced = true;
					await projects.updateProject(created.id, { name: 'Winner' }, ACTOR);
				}
				return realUpdateEntry(...args);
			});

			await projects.updateProject(created.id, { name: 'Delayed' }, ACTOR);

			const stored = await projects.getProject(created.id);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(raced).toBe(true);
			expect(stored.name).toBe('Winner');
			expect(snapshot.projects[0].name).toBe('Winner');
		});

		it('does not fail or resurrect a project purged after its metadata commit', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			const realUpdateEntry = catalog.updateProjectEntry.bind(catalog);
			let purged = false;
			vi.spyOn(catalog, 'updateProjectEntry').mockImplementation(async (...args) => {
				if (!purged && args[0] === 'project.update') {
					purged = true;
					await projects.deleteProject(created.id, ACTOR);
					await projects.hardDeleteProject(created.id);
				}
				return realUpdateEntry(...args);
			});

			const updated = await projects.updateProject(created.id, { name: 'Delayed' }, ACTOR);

			const snapshot = await catalog.getCurrentSnapshot();
			expect(updated.name).toBe('Delayed');
			expect(snapshot.projects).toEqual([]);
		});

		it('returns 412 when If-Match becomes stale during the CAS', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			const metaKey = paths.project(created.id).meta;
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
						JSON.stringify({ ...current, name: 'Racer', updated_at: '2099-01-01T00:00:00.000Z' }),
					);
				}
				return realPut(key, value, options);
			});

			await expect(
				projects.updateProject(created.id, { description: 'Mine' }, ACTOR, created.updated_at),
			).rejects.toBeInstanceOf(PreconditionFailedError);

			const stored = await projects.getProject(created.id);
			expect(stored.name).toBe('Racer');
			expect(stored.description).toBe('D');
		});

		it('does not resurrect a project deleted during an update', async () => {
			const created = await projects.createProject({ name: 'Original', description: 'D' }, ACTOR);
			const metaKey = paths.project(created.id).meta;
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (!raced && key === metaKey && options?.onlyIfEtagMatches) {
					raced = true;
					await projects.deleteProject(created.id, ACTOR);
				}
				return realPut(key, value, options);
			});

			await expect(
				projects.updateProject(created.id, { name: 'Resurrected' }, ACTOR),
			).rejects.toBeInstanceOf(NotFoundError);

			const stored = await projects.getProject(created.id);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(stored.status).toBe('deleted');
			expect(snapshot.projects[0].status).toBe('deleted');
		});

		it('updates name and description', async () => {
			const created = await projects.createProject({ name: 'Old', description: 'old desc' }, ACTOR);

			const updated = await projects.updateProject(
				created.id,
				{ name: 'New', description: 'new desc' },
				ACTOR,
			);

			expect(updated.name).toBe('New');
			expect(updated.description).toBe('new desc');

			// Verify snapshot also updated
			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects[0].name).toBe('New');
		});

		it('partially updates — only changes provided fields', async () => {
			const created = await projects.createProject(
				{ name: 'Keep', description: 'Change me', tags: ['keep'] },
				ACTOR,
			);

			const updated = await projects.updateProject(created.id, { description: 'Changed' }, ACTOR);

			expect(updated.name).toBe('Keep');
			expect(updated.description).toBe('Changed');
			expect(updated.tags).toEqual(['keep']);
		});

		it('persists the federation opt-in and preserves it across unrelated updates', async () => {
			const created = await projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			expect(created.federation).toBeUndefined();

			const enabled = await projects.updateProject(
				created.id,
				{ federation: { enabled: true, target: 'data' } },
				ACTOR,
			);
			expect(enabled.federation).toEqual({ enabled: true, target: 'data' });
			// Round-trips through storage (parses against ProjectSchema).
			expect((await projects.getProject(created.id)).federation).toEqual({
				enabled: true,
				target: 'data',
			});

			// An unrelated update keeps the federation setting (not wiped).
			const renamed = await projects.updateProject(created.id, { name: 'P2' }, ACTOR);
			expect(renamed.federation).toEqual({ enabled: true, target: 'data' });
		});

		it('clears the federation override, including its target, on `null`', async () => {
			const created = await projects.createProject(
				{ name: 'P', description: 'd', federation: { enabled: true, target: 'data' } },
				ACTOR,
			);
			const preserved = await projects.updateProject(created.id, { federation: undefined }, ACTOR);
			expect(preserved.federation).toEqual({ enabled: true, target: 'data' });

			const cleared = await projects.updateProject(created.id, { federation: null }, ACTOR);
			expect(cleared.federation).toBeUndefined();
			expect((await projects.getProject(created.id)).federation).toBeUndefined();
		});

		it('throws NotFoundError for missing project', async () => {
			await expect(
				projects.updateProject('proj_01HXY00000000000000000000' as ProjectId, { name: 'X' }, ACTOR),
			).rejects.toThrow(NotFoundError);
		});

		it('rejects a stale expectedVersion with PreconditionFailedError (If-Match)', async () => {
			const created = await projects.createProject({ name: 'P', description: 'd' }, ACTOR);

			// A precondition that no longer matches the resource's current version.
			await expect(
				projects.updateProject(created.id, { name: 'X' }, ACTOR, 'stale-version-token'),
			).rejects.toThrow(PreconditionFailedError);

			// The rejection must be a no-op: the stored project is untouched.
			expect((await projects.getProject(created.id)).name).toBe('P');

			// The matching version is accepted, proving the guard checks the token
			// rather than rejecting every precondition.
			const ok = await projects.updateProject(created.id, { name: 'X' }, ACTOR, created.updated_at);
			expect(ok.name).toBe('X');
		});
	});

	describe('deleteProject (soft-delete)', () => {
		it('retries interrupted pool cleanup and releases deep links without another catalog commit', async () => {
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const service = new ProjectService(bucket, catalog, metrics);
			const project = await service.createProject({ name: 'App project', description: '' }, ACTOR);
			const notebook = await notebooks.createNotebook(
				project.id,
				{ title: 'App', description: '', code: 'v1' },
				ACTOR,
			);
			const target = { kind: 'app' as const, project_id: project.id, notebook_id: notebook.id };
			const links = new DeepLinkService(bucket);
			await links.register('deleted-project-app', target, ACTOR);
			const fence = vi
				.spyOn(AppPoolStore.prototype, 'retireForDeletion')
				.mockRejectedValueOnce(new Error('pool unavailable'));
			try {
				await expect(service.deleteProject(project.id, ACTOR)).rejects.toThrow('pool unavailable');
				const committed = await catalog.getCurrentSnapshot();
				expect(committed.projects.find((p) => p.id === project.id)?.status).toBe('deleted');
				expect(await links.list(target)).toHaveLength(1);

				const originalPut = bucket.put.bind(bucket);
				let conflict = true;
				vi.spyOn(bucket, 'put').mockImplementation(async (key, ...args) => {
					if (key === paths.appPool(project.id, notebook.id) && conflict) {
						conflict = false;
						throw new PreconditionFailedError('concurrent pool update');
					}
					return originalPut(key, ...args);
				});
				await expect(service.deleteProjectWithMutation(project.id, ACTOR)).resolves.toBeNull();
				expect(await links.list(target)).toEqual([]);
				expect(await catalog.getCurrentSnapshot()).toEqual(committed);
				expect((await new AppPoolStore(bucket).read(project.id, notebook.id))?.deleted_at).toEqual(
					expect.any(Number),
				);
				expect(metrics.increment).toHaveBeenCalledWith('app_pool.cas.conflicts');
			} finally {
				fence.mockRestore();
			}
		});

		it('does not restore an entry when hard deletion wins before the catalog write', async () => {
			const created = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);
			const realUpdateEntry = catalog.updateProjectEntry.bind(catalog);
			let purged = false;
			vi.spyOn(catalog, 'updateProjectEntry').mockImplementation(async (...args) => {
				if (!purged && args[0] === 'project.delete') {
					purged = true;
					await projects.hardDeleteProject(created.id);
				}
				return realUpdateEntry(...args);
			});

			await projects.deleteProject(created.id, ACTOR);

			const snapshot = await catalog.getCurrentSnapshot();
			expect(purged).toBe(true);
			expect(snapshot.projects).toEqual([]);
		});

		it('marks the project deleted but retains its bytes', async () => {
			const created = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);

			await projects.deleteProject(created.id, ACTOR);

			// Snapshot entry is kept, tombstoned, and hidden from listProjects.
			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects).toHaveLength(1);
			expect(snap.projects[0].status).toBe('deleted');
			expect(await projects.listProjects()).toEqual([]);

			// project.json survives, with status flipped to 'deleted'.
			const stored = await projects.getProject(created.id);
			expect(stored.status).toBe('deleted');
			expect(await listAllKeys(bucket, `projects/${created.id}/`)).not.toEqual([]);
		});

		it('hides the deleted project on retry after a failed catalog write', async () => {
			const project = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
			failFinalProjection(catalog);
			await expect(projects.deleteProject(project.id, ACTOR)).rejects.toThrow('projection failed');
			expect((await projects.getProject(project.id)).status).toBe('deleted');

			await projects.deleteProject(project.id, ACTOR);
			expect(await projects.listProjects({ subject: SUBJECT })).toEqual([]);
		});

		it('is idempotent — a repeated delete is a no-op', async () => {
			const created = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);
			await projects.deleteProject(created.id, ACTOR);
			await projects.deleteProject(created.id, ACTOR);

			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects).toHaveLength(1);
			expect(snap.projects[0].status).toBe('deleted');
		});

		it('throws NotFoundError for missing project', async () => {
			await expect(
				projects.deleteProject('proj_01HXY00000000000000000000' as ProjectId, ACTOR),
			).rejects.toThrow(NotFoundError);
		});

		it('rejects a stale expectedVersion with PreconditionFailedError (If-Match)', async () => {
			const created = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);

			await expect(
				projects.deleteProject(created.id, ACTOR, 'stale-version-token'),
			).rejects.toThrow(PreconditionFailedError);

			// The project was NOT deleted: a failed precondition must be a no-op.
			expect((await projects.getProject(created.id)).status).toBe('active');
		});
	});

	describe('hardDeleteProject', () => {
		it.each(['{', '{}'])(
			'purges a project with a malformed snapshot pointer (%s)',
			async (body) => {
				const project = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
				const scope = paths.project(project.id);
				const bad = scope.notebook(createNotebookId()).fsSnapshot;
				const good = scope.notebook(createNotebookId()).fsSnapshot;
				await bucket.put(bad, body);
				await bucket.put(
					good,
					JSON.stringify({ snapshot_id: 'valid', captured_at: project.created_at }),
				);
				await projects.deleteProject(project.id, ACTOR);
				const remove = vi.fn(async () => {});
				const log = vi.spyOn(console, 'error').mockImplementation(() => {});

				expect(await projects.sweepDeletedProjects(0, remove)).toBe(1);
				expect(remove).toHaveBeenCalledExactlyOnceWith('valid');
				expect((await catalog.getCurrentSnapshot()).projects).toEqual([]);
				expect(await listAllKeys(bucket, `projects/${project.id}/`)).toEqual([]);
				expect(log).toHaveBeenCalledOnce();
				expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
					event: 'stored_object_skipped',
					object: bad,
				});
			},
		);

		it.each(['body', 'provider'])(
			'retries snapshot reclamation after a %s failure',
			async (failure) => {
				const project = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
				const pointer = paths.project(project.id).notebook(createNotebookId()).fsSnapshot;
				await bucket.put(
					pointer,
					JSON.stringify({ snapshot_id: 'valid', captured_at: project.created_at }),
				);
				await projects.deleteProject(project.id, ACTOR);
				const remove = vi.fn(async (_snapshotId: string) => {});
				if (failure === 'body') {
					const get = bucket.get.bind(bucket);
					const read = vi.spyOn(bucket, 'get').mockImplementation(async (key, options) => {
						const object = await get(key, options);
						if (key !== pointer || !object || !('json' in object)) return object;
						read.mockRestore();
						const unavailable = async () => {
							throw new Error('unavailable');
						};
						return { ...object, json: unavailable, text: unavailable, bytes: unavailable };
					});
				} else {
					remove.mockRejectedValueOnce(new Error('unavailable'));
				}

				await expect(projects.hardDeleteProject(project.id, Infinity, remove)).rejects.toThrow();
				expect(await bucket.get(pointer)).not.toBeNull();
				expect(await projects.sweepDeletedProjects(0, remove)).toBe(1);
				expect(remove).toHaveBeenLastCalledWith('valid');
			},
		);

		it('rotates past a full batch of failed project deletions', async () => {
			const ids: ProjectId[] = [];
			for (let i = 0; i < 26; i++) {
				const project = await projects.createProject(
					{ name: `Deleted ${i}`, description: '' },
					ACTOR,
				);
				await projects.deleteProject(project.id, ACTOR);
				ids.push(project.id);
			}
			ids.sort();
			const remove = vi.spyOn(projects, 'hardDeleteProject').mockImplementation(async (id) => {
				if (id !== ids[25]) throw new Error('storage unavailable');
				return true;
			});
			expect(await projects.sweepDeletedProjects(0)).toBe(0);
			expect(remove).toHaveBeenCalledTimes(25);
			remove.mockClear();
			expect(await projects.sweepDeletedProjects(0)).toBe(1);
			expect(remove).toHaveBeenCalledExactlyOnceWith(ids[25], 5, undefined);
		});

		it('bounds project object deletion and resumes from objects remaining in storage', async () => {
			const project = await projects.createProject({ name: 'Large', description: '' }, ACTOR);
			await projects.deleteProject(project.id, ACTOR);
			for (let i = 0; i < 450; i++) await bucket.put(`projects/${project.id}/files/${i}`, 'data');
			expect(await projects.hardDeleteProject(project.id, 1)).toBe(false);
			expect((await catalog.getCurrentSnapshot()).projects.map((entry) => entry.id)).toContain(
				project.id,
			);
			expect(await projects.hardDeleteProject(project.id, 1)).toBe(false);
			expect(await projects.hardDeleteProject(project.id, 1)).toBe(true);
			expect((await catalog.getCurrentSnapshot()).projects).toEqual([]);
		});

		it('removes the catalog entry and is idempotent', async () => {
			const project = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
			await projects.deleteProject(project.id, ACTOR);
			await projects.hardDeleteProject(project.id);
			const snapshot = await catalog.getCurrentSnapshot();
			expect(snapshot.projects).toEqual([]);
			await projects.hardDeleteProject(project.id);
			expect((await catalog.getCurrentSnapshot()).snapshot_id).toBe(snapshot.snapshot_id);
		});

		it('leaves failed cleanup discoverable for the next sweep', async () => {
			const project = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
			await projects.deleteProject(project.id, ACTOR);
			vi.spyOn(catalog, 'mutateSnapshot').mockRejectedValueOnce(new Error('catalog unavailable'));
			await expect(projects.hardDeleteProject(project.id)).rejects.toThrow('catalog unavailable');
			expect(await bucket.get(paths.project(project.id).meta)).toBeNull();
			expect((await catalog.getCurrentSnapshot()).projects.map((p) => p.id)).toContain(project.id);
			expect(await projects.sweepDeletedProjects()).toBe(1);
			expect((await catalog.getCurrentSnapshot()).projects).toEqual([]);
		});

		it('preserves retiring sandboxes and deletion fences after their project files are purged', async () => {
			const project = await projects.createProject({ name: 'App project', description: '' }, ACTOR);
			const notebook = await notebooks.createNotebook(
				project.id,
				{ title: 'App', description: '', code: 'v1' },
				ACTOR,
			);
			const emptyNotebook = await notebooks.createNotebook(
				project.id,
				{ title: 'Not yet started', description: '', code: 'v1' },
				ACTOR,
			);
			const [version] = await notebooks.listVersions(project.id, notebook.id);
			const sessions = new SessionService(bucket);
			const pool = new AppPoolService(bucket, sessions, DEFAULT_APP_POOL_POLICY);
			const store = new AppPoolStore(bucket);
			const admission = await pool.admit({
				projectId: project.id,
				notebookId: notebook.id,
				userId: ACTOR,
				versionId: version.version_id,
				startupMs: 900_000,
			});
			await sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: ACTOR,
				mode: 'app',
				session_id: admission.member.session_id,
				sandbox_id: admission.member.sandbox_id,
				app_pool: true,
			});
			await sessions.setRunning(project.id, admission.member.session_id, 'https://sandbox.example');
			await pool.complete(
				project.id,
				notebook.id,
				admission.member.session_id,
				admission.member.operation_token,
			);
			const orphanNotebook = createNotebookId();
			await store.mutate(project.id, orphanNotebook, (record) => {
				record.latest_version_id = version.version_id;
				return { pool: record, value: undefined };
			});
			await projects.deleteProject(project.id, ACTOR);
			await projects.hardDeleteProject(project.id);
			expect(await listAllKeys(bucket, `projects/${project.id}/`)).toEqual([]);
			expect((await sessions.getSession(project.id, admission.member.session_id)).status).toBe(
				'running',
			);
			for (const notebookId of [notebook.id, emptyNotebook.id, orphanNotebook]) {
				expect((await store.read(project.id, notebookId))?.deleted_at).toEqual(expect.any(Number));
			}
			const effects = { probe: vi.fn(async () => 10), retire: vi.fn(async () => false) };
			await pool.reconcile(project.id, notebook.id, effects);
			expect(effects.probe).not.toHaveBeenCalled();
			expect(effects.retire).toHaveBeenCalledWith(
				expect.objectContaining({ session_id: admission.member.session_id, state: 'retiring' }),
				expect.objectContaining({ status: 'running' }),
			);
			expect((await store.read(project.id, notebook.id))?.members).toHaveLength(1);
			effects.retire.mockResolvedValue(true);
			await pool.reconcile(project.id, notebook.id, effects);
			expect(await store.read(project.id, notebook.id)).toMatchObject({
				deleted_at: expect.any(Number),
				members: [],
				assignments: [],
			});
		});

		it('refuses to hard-delete a project that is not soft-deleted', async () => {
			const live = await projects.createProject({ name: 'Live', description: 'D' }, ACTOR);
			await expect(projects.hardDeleteProject(live.id)).rejects.toThrow(/status is "active"/);
			expect(await listAllKeys(bucket, `projects/${live.id}/`)).not.toEqual([]);
		});

		it('removes the entire subtree of a soft-deleted project', async () => {
			const doomed = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);
			const survivor = await projects.createProject({ name: 'Survivor', description: 'D' }, ACTOR);
			const doomedNotebook = await notebooks.createNotebook(
				doomed.id,
				{ title: 'NB', description: 'D', code: 'v1', deps: 'd', readme: '# r' },
				ACTOR,
			);
			const survivorNotebook = await notebooks.createNotebook(
				survivor.id,
				{ title: 'Survivor NB', description: 'D', code: 'v1' },
				ACTOR,
			);
			await bucket.put(
				paths.versionPruneCutoff(doomed.id, doomedNotebook.id),
				JSON.stringify({ cutoff_version_id: createVersionId() }),
			);
			await bucket.put(
				paths.versionPruneCutoff(survivor.id, survivorNotebook.id),
				JSON.stringify({ cutoff_version_id: createVersionId() }),
			);
			const integrationId = 'intg-0000000000000001' as never;
			await bucket.put(
				paths.project(doomed.id).integration(integrationId).head,
				JSON.stringify({ marker: 'doomed integration' }),
			);
			await bucket.put(
				paths.project(doomed.id).integration(integrationId).version(1),
				JSON.stringify({ marker: 'doomed version' }),
			);
			await bucket.put(
				paths.project(doomed.id).integrationNameClaim('prod'),
				JSON.stringify({ integration_id: integrationId }),
			);
			await bucket.put(
				paths.project(survivor.id).integration(integrationId).head,
				JSON.stringify({ marker: 'survivor integration' }),
			);
			const doomedJob = createJobId();
			const survivorJob = createJobId();
			const doomedRun = createRunId();
			const survivorRun = createRunId();
			for (const [projectId, notebookId, jobId, runId] of [
				[doomed.id, doomedNotebook.id, doomedJob, doomedRun],
				[survivor.id, survivorNotebook.id, survivorJob, survivorRun],
			] as const) {
				await bucket.put(paths.jobRunMarker(projectId, runId), '{}');
				await bucket.put(paths.jobOperationClaim(projectId, notebookId, jobId), '{}');
				await bucket.put(paths.jobDeletionClaim(projectId, notebookId, jobId), '{}');
			}

			await projects.deleteProject(doomed.id, ACTOR);
			await projects.hardDeleteProject(doomed.id);

			expect(await listAllKeys(bucket, `projects/${doomed.id}/`)).toEqual([]);
			expect(await bucket.get(`projects/${doomed.id}/project.json`)).toBeNull();
			expect(await listAllKeys(bucket, paths.versionPruneCutoffsForProject(doomed.id))).toEqual([]);
			expect(await listAllKeys(bucket, paths.jobRunMarkersForProject(doomed.id))).toEqual([]);
			expect(await listAllKeys(bucket, paths.jobOperationClaimsForProject(doomed.id))).toEqual([]);
			expect(await listAllKeys(bucket, paths.jobDeletionClaimsForProject(doomed.id))).toEqual([]);
			expect(
				await bucket.get(paths.versionPruneCutoff(survivor.id, survivorNotebook.id)),
			).not.toBeNull();
			expect(
				await bucket.get(paths.project(survivor.id).integration(integrationId).head),
			).not.toBeNull();
			expect(await bucket.get(paths.jobRunMarker(survivor.id, survivorRun))).not.toBeNull();
			expect(
				await bucket.get(paths.jobOperationClaim(survivor.id, survivorNotebook.id, survivorJob)),
			).not.toBeNull();
			expect(
				await bucket.get(paths.jobDeletionClaim(survivor.id, survivorNotebook.id, survivorJob)),
			).not.toBeNull();
		});

		it('removes every app claim, including ones the per-notebook cleanup left behind', async () => {
			const doomed = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);
			const a = await notebooks.createNotebook(
				doomed.id,
				{ title: 'A', description: 'D', code: 'v1' },
				ACTOR,
			);
			const b = await notebooks.createNotebook(
				doomed.id,
				{ title: 'B', description: 'D', code: 'v1' },
				ACTOR,
			);
			const keeper = await projects.createProject({ name: 'Keeper', description: 'D' }, ACTOR);
			const kept = await notebooks.createNotebook(
				keeper.id,
				{ title: 'K', description: 'D', code: 'v1' },
				ACTOR,
			);
			// Claims live under `_system/`, outside the project subtree, and project
			// ids never recur — so no future claimApp would ever self-heal these.
			for (const [pid, nid] of [
				[doomed.id, a.id],
				[doomed.id, b.id],
				[keeper.id, kept.id],
			] as const) {
				await bucket.put(
					paths.appClaim(pid, nid),
					JSON.stringify({
						session_id: 'sess-0000000000000001',
						claimed_at: new Date().toISOString(),
					}),
				);
			}

			await projects.deleteProject(doomed.id, ACTOR);
			await projects.hardDeleteProject(doomed.id);

			expect(await listAllKeys(bucket, paths.appClaimsForProject(doomed.id))).toEqual([]);
			// Another project's claim is untouched.
			expect(await bucket.get(paths.appClaim(keeper.id, kept.id))).not.toBeNull();
		});
	});

	describe('sweepDeletedProjects', () => {
		it('repairs missing metadata and stale active projections', async () => {
			const missing = await projects.createProject({ name: 'Missing', description: '' }, ACTOR);
			const deleted = await projects.createProject({ name: 'Deleted', description: '' }, ACTOR);
			await bucket.delete(paths.project(missing.id).meta);
			await bucket.put(
				paths.project(deleted.id).meta,
				JSON.stringify({ ...deleted, status: 'deleted' }),
			);
			expect(await projects.sweepDeletedProjects(0)).toBe(2);
			expect((await catalog.getCurrentSnapshot()).projects).toEqual([]);
			expect(await projects.sweepDeletedProjects(0)).toBe(0);
		});

		it('purges past a corrupt cursor and replaces it', async () => {
			const doomed = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
			await projects.deleteProject(doomed.id, ACTOR);
			const key = '_system/project-purge-cursor.json';
			await bucket.put(key, 'x'.repeat(5000));
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			expect(await projects.sweepDeletedProjects(0)).toBe(1);
			expect(await (await bucket.get(key))!.json()).toEqual({ after: doomed.id });
			expect(log).toHaveBeenCalledOnce();
			expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
				event: 'stored_object_skipped',
			});
			log.mockRestore();
		});

		it.each(['read', 'json', 'schema'] as const)(
			'preserves a project with a metadata %s failure and purges other stale projects',
			async (failure) => {
				const project = await projects.createProject(
					{ name: 'Unreadable', description: '' },
					ACTOR,
				);
				const doomed = await projects.createProject({ name: 'Doomed', description: '' }, ACTOR);
				await projects.deleteProject(doomed.id, ACTOR);
				const retainedKey = `projects/${project.id}/retained.txt`;
				await bucket.put(retainedKey, 'retained content');
				const log = vi.spyOn(console, 'error').mockImplementation(() => {});
				if (failure === 'read') {
					const get = bucket.get.bind(bucket);
					vi.spyOn(bucket, 'get').mockImplementation((key, options) => {
						if (key === paths.project(project.id).meta) throw new Error('storage unavailable');
						return get(key, options);
					});
				} else {
					await bucket.put(paths.project(project.id).meta, failure === 'json' ? '{invalid' : '{}');
				}

				expect(await projects.sweepDeletedProjects(0)).toBe(1);
				expect((await catalog.getCurrentSnapshot()).projects.map((p) => p.id)).toEqual([
					project.id,
				]);
				expect(await bucket.get(retainedKey)).not.toBeNull();
				expect(await listAllKeys(bucket, `projects/${doomed.id}/`)).toEqual([]);
				expect(log).toHaveBeenCalledOnce();
				expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
					event: 'projects.cleanup_failed',
					operation: 'readMetadata',
					project_id: project.id,
					level: 'error',
				});
			},
		);

		it('purges only soft-deleted projects past the grace period', async () => {
			// Project to be deleted, with a notebook and an extra version.
			const doomed = await projects.createProject({ name: 'Doomed', description: 'D' }, ACTOR);
			const nb = await notebooks.createNotebook(
				doomed.id,
				{ title: 'NB', description: 'D', code: 'v1', deps: 'd', readme: '# r' },
				ACTOR,
			);
			await notebooks.updateNotebook(doomed.id, nb.id, { code: 'v2', message: 'm' }, ACTOR);

			// A SURVIVOR project that must be untouched by the sweep.
			const survivor = await projects.createProject({ name: 'Survivor', description: 'S' }, ACTOR);
			const survivorNb = await notebooks.createNotebook(
				survivor.id,
				{ title: 'Keep', description: 'D', code: 's1', deps: 'sd' },
				ACTOR,
			);

			const doomedPrefix = `projects/${doomed.id}/`;
			const survivorPrefix = `projects/${survivor.id}/`;
			const survivorKeysBefore = await listAllKeys(bucket, survivorPrefix);
			expect(survivorKeysBefore.length).toBeGreaterThan(0);

			await projects.deleteProject(doomed.id, ACTOR);

			// Within the grace period nothing is purged: the bytes still linger.
			expect(await projects.sweepDeletedProjects()).toBe(0);
			expect((await listAllKeys(bucket, doomedPrefix)).length).toBeGreaterThan(0);

			// Past the grace period (retentionMs 0) the soft-deleted project is purged.
			expect(await projects.sweepDeletedProjects(0)).toBe(1);

			// Nothing remains under projects/{pid}/ and the snapshot entry is gone.
			expect(await listAllKeys(bucket, doomedPrefix)).toEqual([]);
			const snap = await catalog.getCurrentSnapshot();
			expect(snap.projects.map((p) => p.id)).not.toContain(doomed.id);

			// Live data survived: the survivor project, its keys, and its notebook
			// content are all intact and untouched.
			expect(await listAllKeys(bucket, survivorPrefix)).toEqual(survivorKeysBefore);
			expect((await projects.listProjects()).map((p) => p.id)).toContain(survivor.id);
			expect(await notebooks.getNotebookContent(survivor.id, survivorNb.id)).toBe('s1');
		});
	});

	describe('update tokens', () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2025-03-05T14:00:00.000Z'));
		});
		afterEach(() => vi.useRealTimers());

		it('rejects a stale If-Match after a same-millisecond project update', async () => {
			const created = await projects.createProject({ name: 'Orig', description: 'D' }, ACTOR);

			const first = await projects.updateProject(
				created.id,
				{ name: 'First' },
				ACTOR,
				created.updated_at,
			);
			expect(first.name).toBe('First');

			await expect(
				projects.updateProject(created.id, { name: 'Second' }, ACTOR, created.updated_at),
			).rejects.toBeInstanceOf(PreconditionFailedError);
			expect((await projects.getProject(created.id)).name).toBe('First');
		});

		it('rejects a stale If-Match after a same-millisecond security-label change', async () => {
			const created = await projects.createProject({ name: 'Orig', description: 'D' }, ACTOR);

			await projects.setSecurityLabels(
				created.id,
				{ classification: 'SECRET', compartments: [] },
				ACTOR,
				created.updated_at,
			);

			await expect(
				projects.setSecurityLabels(created.id, undefined, ACTOR, created.updated_at),
			).rejects.toBeInstanceOf(PreconditionFailedError);
			expect((await projects.getProject(created.id)).security_labels).toEqual({
				classification: 'SECRET',
				compartments: [],
			});
		});

		it('advances updated_at on a same-millisecond member mutation', async () => {
			const created = await projects.createProject({ name: 'Orig', description: 'D' }, ACTOR);

			const after = await projects.addMember(
				created.id,
				{ user_id: uid('user_2') },
				'viewer',
				ACTOR,
			);

			expect(after.updated_at > created.updated_at).toBe(true);
		});
	});
});

describe('ProjectService security labels', () => {
	let bucket: MemoryBucket;
	let projects: ProjectService;
	let catalog: CatalogService;

	beforeEach(async () => {
		const env = await setupTestEnv();
		bucket = env.bucket;
		projects = env.projects;
		catalog = env.catalog;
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

	async function recentEvents() {
		const events = new EventService(bucket);
		return (await events.getEvents(new Date().toISOString().slice(0, 10))) as Record<
			string,
			unknown
		>[];
	}

	const entryFor = async (id: string) =>
		(await catalog.getCurrentSnapshot()).projects.find((e) => e.id === id);

	it('routine projections never resurrect labels while a mutation is pending', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		await projects.setSecurityLabels(p.id, LABELS, ACTOR);

		// Freeze the state a crashed (or in-flight) mutation leaves behind: the
		// pending marker is set, the authoritative record still holds the OLD
		// labels — exactly the window a routine projection used to race.
		await catalog.updateProjectEntry('test.pending', ACTOR, p.id, () => ({
			security_labels: undefined,
			security_labels_pending: true,
		}));

		// A routine projection (rename) must keep the entry indeterminate — NOT
		// re-project the stale authoritative labels — and preserve the marker.
		await projects.updateProject(p.id, { name: 'renamed' }, ACTOR);
		const during = await entryFor(p.id);
		expect(during?.name).toBe('renamed');
		expect(during?.security_labels).toBeUndefined();
		expect(during?.security_labels_pending).toBe(true);

		// Only the label mutation's own finalization clears the marker.
		await projects.setSecurityLabels(
			p.id,
			{ classification: 'SECRET', compartments: ['element-a'] },
			ACTOR,
		);
		const after = await entryFor(p.id);
		expect(after?.security_labels).toEqual({
			classification: 'SECRET',
			compartments: ['element-a'],
		});
		expect(after?.security_labels_pending).toBeUndefined();
	});

	it('sets normalized labels on the record and projects them into the snapshot', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		const updated = await projects.setSecurityLabels(p.id, LABELS, ACTOR);
		expect(updated.security_labels).toEqual({
			classification: 'SECRET',
			compartments: ['element-a', 'element-b'],
		});
		expect((await entryFor(p.id))?.security_labels).toEqual(updated.security_labels);
	});

	it('clears labels back to a known-unlabeled projection', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		await projects.setSecurityLabels(p.id, LABELS, ACTOR);
		const cleared = await projects.setSecurityLabels(p.id, undefined, ACTOR);
		expect(cleared.security_labels).toBeUndefined();
		expect((await entryFor(p.id))?.security_labels).toBeNull();
	});

	it('records a durable audit trail with the old and new labels', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		await projects.setSecurityLabels(p.id, LABELS, ACTOR);
		const events = await recentEvents();
		expect(events.find((e) => e.event === 'project.security_labels')).toMatchObject({
			actor: ACTOR,
			previous_labels: null,
			next_labels: { classification: 'SECRET', compartments: ['element-a', 'element-b'] },
		});
		expect(events.some((e) => e.event === 'project.security_labels.pending')).toBe(true);
	});

	it('leaves the projection indeterminate — never wrong — when the authoritative write fails', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		const key = paths.project(p.id).meta;
		const realPut = bucket.put.bind(bucket);
		const failing = vi.spyOn(bucket, 'put').mockImplementation(async (k, ...rest) => {
			if (k === key) throw new Error('injected crash between projection and authoritative write');
			return realPut(k, ...rest);
		});
		try {
			await expect(projects.setSecurityLabels(p.id, LABELS, ACTOR)).rejects.toThrow(/injected/);
		} finally {
			failing.mockRestore();
		}
		// Step 1 parked the projection at indeterminate; the authoritative record
		// still has no labels, so the list resolves it from project.json.
		expect((await entryFor(p.id))?.security_labels).toBeUndefined();
		const list = await projects.listProjects({ subject: SUBJECT });
		expect(list.map((e) => e.id)).toEqual([p.id]);
	});

	it('restores a determinate projection when a concurrent write rejects the precondition after parking', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		const labeled = await projects.setSecurityLabels(p.id, LABELS, ACTOR);
		// Another writer lands after the pre-check (which the parked version
		// passes) and before the CAS callback re-reads the record.
		const realUpdate = catalog.updateProjectEntry.bind(catalog);
		const parking = vi
			.spyOn(catalog, 'updateProjectEntry')
			.mockImplementation(async (operation, ...rest) => {
				const snap = await realUpdate(operation, ...rest);
				if (operation === 'project.security_labels.pending') {
					vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
					await projects.updateProject(p.id, { name: 'renamed' }, ACTOR);
				}
				return snap;
			});
		try {
			await expect(
				projects.setSecurityLabels(p.id, undefined, ACTOR, labeled.updated_at),
			).rejects.toThrow(PreconditionFailedError);
		} finally {
			parking.mockRestore();
			vi.useRealTimers();
		}
		const entry = await entryFor(p.id);
		expect(entry?.name).toBe('renamed');
		expect(entry?.security_labels).toEqual(labeled.security_labels);
		expect(entry?.security_labels_pending).toBeUndefined();
		expect((await projects.getProject(p.id)).security_labels).toEqual(labeled.security_labels);
	});

	it('self-heals an indeterminate projection on the next routine write', async () => {
		const p = await projects.createProject({ name: 'L', description: 'l' }, ACTOR);
		await catalog.updateProjectEntry('test.strip', ACTOR, p.id, () => ({
			security_labels: undefined,
		}));
		await projects.updateProject(p.id, { description: 'healed' }, ACTOR);
		expect((await entryFor(p.id))?.security_labels).toBeNull();
	});

	it('filters labeled projects from lists unless the subject satisfies them', async () => {
		const open = await projects.createProject({ name: 'open', description: '' }, ACTOR);
		const secret = await projects.createProject({ name: 'secret', description: '' }, ACTOR);
		await projects.setSecurityLabels(secret.id, LABELS, ACTOR);

		// No resource-security wiring: the labeled project fails closed.
		const unwired = await projects.listProjects({ subject: SUBJECT });
		expect(unwired.map((e) => e.id)).toEqual([open.id]);

		// A dominating context admits it; an insufficient one does not.
		const admitted = await projects.listProjects({
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(admitted.map((e) => e.id).sort()).toEqual([open.id, secret.id].sort());
		const denied = await projects.listProjects({
			subject: SUBJECT,
			resourceSecurity: security({ ...CONTEXT, classification: 'CUI' }),
		});
		expect(denied.map((e) => e.id)).toEqual([open.id]);
	});

	it('resolves an indeterminate label projection from the authoritative record', async () => {
		const secret = await projects.createProject({ name: 'secret', description: '' }, ACTOR);
		await projects.setSecurityLabels(secret.id, LABELS, ACTOR);
		await catalog.updateProjectEntry('test.strip', ACTOR, secret.id, () => ({
			security_labels: undefined,
		}));

		const denied = await projects.listProjects({
			subject: SUBJECT,
			resourceSecurity: security({ ...CONTEXT, classification: 'CUI' }),
		});
		expect(denied).toEqual([]);
		const admitted = await projects.listProjects({
			subject: SUBJECT,
			resourceSecurity: security(),
		});
		expect(admitted.map((e) => e.id)).toEqual([secret.id]);
	});

	it('gives super admins no automatic label bypass in listings', async () => {
		const secret = await projects.createProject({ name: 'secret', description: '' }, ACTOR);
		await projects.setSecurityLabels(secret.id, LABELS, ACTOR);
		const denied = await projects.listProjects({
			subject: SUBJECT,
			policy: { superAdmins: [ACTOR] },
			resourceSecurity: security({ ...CONTEXT, classification: 'CUI' }),
		});
		expect(denied).toEqual([]);
	});
});
