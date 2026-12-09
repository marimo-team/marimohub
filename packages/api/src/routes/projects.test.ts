import { z } from 'zod';
import { ProjectId } from '@marimo-hub/core/ids';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createProjectId, createServices, paths } from '@marimo-hub/core';
import { ACTOR, MemoryNotifier, queuedBackgroundWork, uid } from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import type { ProjectAlertDispatcher } from '@marimo-hub/core';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	expectPage,
	makeTestWif,
} from '../testing';

describe('Project routes', () => {
	let bucket: MemoryBucket;
	let request: ReturnType<typeof createTestApi>['request'];

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		request = createTestApi({ bucket }).request;
	});

	it('GET /projects seeds the default project in an empty catalog', async () => {
		const res = await request('GET', '/projects');
		expect(await expectPage(res)).toEqual([
			expect.objectContaining({ name: 'My Project', owner: ACTOR }),
		]);
	});

	describe('list filters', () => {
		const create = (name: string, description: string, tags: string[]) =>
			request('POST', '/projects', { name, description, tags });

		it('filters by status, exact tag, and case-insensitive name or description text', async () => {
			const initial = await expectPage(await request('GET', '/projects'), 'projects.list');
			const finance = await expectOk(
				await create('Revenue Review', 'Monthly totals', ['finance']),
				'projects.create',
				201,
			);
			const operations = await expectOk(
				await create('Capacity', 'Quarterly PIPELINE forecast', ['finance-archive']),
				'projects.create',
				201,
			);
			const deleted = await expectOk(
				await create('Retired Revenue', 'Historical totals', ['retired']),
				'projects.create',
				201,
			);
			await expectOk(await request('DELETE', `/projects/${deleted.id}`));

			expect(
				(await expectPage(await request('GET', '/projects?status=deleted'), 'projects.list')).map(
					(p) => p.id,
				),
			).toEqual([deleted.id]);
			const tagged = await expectPage(
				await request('GET', '/projects?tag=finance'),
				'projects.list',
			);
			expect(tagged.map((p) => p.id)).toEqual([finance.id]);
			expect(tagged[0].tags).toEqual(['finance']);
			expect(
				(await expectPage(await request('GET', '/projects?q=pipeline'), 'projects.list')).map(
					(p) => p.id,
				),
			).toEqual([operations.id]);
			expect(
				(await expectPage(await request('GET', '/projects?q=REVENUE'), 'projects.list')).map(
					(p) => p.id,
				),
			).toEqual([finance.id]);
			expect(
				(await expectPage(await request('GET', '/projects'), 'projects.list'))
					.map((p) => p.id)
					.sort((a, b) => a.localeCompare(b)),
			).toEqual(
				[...initial.map((p) => p.id), finance.id, operations.id].sort((a, b) => a.localeCompare(b)),
			);
		});

		it.each(['Dep1', 'dep1/', 'dep1//a', 'a'.repeat(257), 'dep1\n', 'café', 'ａ'])(
			'rejects invalid namespace %j',
			async (namespace) => {
				await expectError(
					await request('GET', `/projects?tag_namespace=${encodeURIComponent(namespace)}`),
					422,
					'VALIDATION_ERROR',
				);
			},
		);

		it('treats an empty namespace as no filter and accepts a 256-character namespace', async () => {
			const all = await expectPage(await request('GET', '/projects'), 'projects.list');
			expect(await expectPage(await request('GET', '/projects?tag_namespace='))).toEqual(all);
			expect(
				await expectPage(await request('GET', `/projects?tag_namespace=${'a'.repeat(256)}`)),
			).toEqual([]);
		});

		it('lists a project with several matching tags once', async () => {
			const project = await expectOk(
				await create('Both', '', ['dep1', 'dep1/a']),
				'projects.create',
				201,
			);
			expect(
				(
					await expectPage(await request('GET', '/projects?tag_namespace=dep1'), 'projects.list')
				).map((p) => p.id),
			).toEqual([project.id]);
		});

		it.each([
			['too many tags', Array.from({ length: 51 }, (_, i) => `t${i}`)],
			['an over-long tag', ['a'.repeat(257)]],
			['an empty tag', ['']],
		])('rejects %s on project and notebook bodies', async (_, tags) => {
			await expectError(await create('Bounded', '', tags), 422, 'VALIDATION_ERROR');
			const project = await expectOk(await create('Bounded', '', []), 'projects.create', 201);
			await expectError(
				await request('PATCH', `/projects/${project.id}`, { tags }),
				422,
				'VALIDATION_ERROR',
			);
			await expectError(
				await request('POST', `/projects/${project.id}/notebooks`, {
					title: 'Bounded',
					description: '',
					code: 'import marimo',
					tags,
				}),
				422,
				'VALIDATION_ERROR',
			);
		});

		it('accepts 50 tags of 256 characters', async () => {
			const tags = Array.from({ length: 50 }, (_, i) => `${i}`.padEnd(256, 'a'));
			const project = await expectOk(await create('Bounded', '', tags), 'projects.create', 201);
			expect(project.tags).toEqual(tags);
		});

		it('matches namespace segments and paginates the intersection of filters', async () => {
			const ids: string[] = [];
			for (const tag of ['dep1', 'dep1/a', 'dep1/a/b']) {
				const p = await expectOk(
					await create('Target', '', [tag, 'shared']),
					'projects.create',
					201,
				);
				ids.push(p.id);
			}
			for (const tag of ['dep10', 'dep1-old', 'Dep1', 'dep1/Team A'])
				await create('Target', '', [tag, 'shared']);
			await create('Other', '', ['dep1', 'shared']);
			await create('Target', '', ['dep1']);
			const query = '/projects?tag_namespace=dep1&tag=shared&q=TARGET&status=active&limit=2';
			const first = await expectOk(await request('GET', query), 'projects.list');
			expect(first.items).toHaveLength(2);
			expect(first.next_cursor).toBeTruthy();
			const second = await expectOk(
				await request(
					'GET',
					`${query}&cursor=${encodeURIComponent(z.string().parse(first.next_cursor))}`,
				),
				'projects.list',
			);
			expect(second.items).toHaveLength(1);
			expect(second.next_cursor).toBeNull();
			expect(
				[...first.items, ...second.items].map((p: any) => p.id).sort((a, b) => a.localeCompare(b)),
			).toEqual(ids.sort((a, b) => a.localeCompare(b)));
		});

		it('ANDs filters and paginates the filtered set', async () => {
			const matching: string[] = [];
			for (let i = 0; i < 3; i++) {
				const project = await expectOk(
					await create(`Match ${i}`, `Search target ${i}`, ['selected']),
					'projects.create',
					201,
				);
				matching.push(project.id);
			}
			await create('Wrong tag', 'Search target', ['other']);
			await create('Wrong text', 'Unrelated', ['selected']);

			const first = await expectOk(
				await request('GET', '/projects?status=active&tag=selected&q=TARGET&limit=2'),
				'projects.list',
			);
			expect(first.items).toHaveLength(2);
			expect(first.next_cursor).toBeTruthy();

			const second = await expectOk(
				await request(
					'GET',
					`/projects?status=active&tag=selected&q=TARGET&limit=2&cursor=${encodeURIComponent(z.string().parse(first.next_cursor))}`,
				),
				'projects.list',
			);
			expect(second.items).toHaveLength(1);
			expect(second.next_cursor).toBeNull();
			const ids = [...first.items, ...second.items].map((project: any) => project.id);
			expect(ids.sort((a, b) => a.localeCompare(b))).toEqual(
				matching.sort((a, b) => a.localeCompare(b)),
			);
		});

		it('falls back to project metadata when a legacy snapshot entry has no tags', async () => {
			const project = await expectOk(
				await create('Legacy', 'Predates snapshot tags', ['legacy']),
				'projects.create',
				201,
			);
			await createServices(bucket).catalog.updateProjectEntry(
				'test.strip',
				ACTOR,
				ProjectId.parse(project.id),
				() => ({
					tags: undefined,
				}),
			);

			const items = await expectPage(await request('GET', '/projects?tag=legacy'), 'projects.list');
			expect(items.map((item) => item.id)).toEqual([project.id]);
			expect(items[0].tags).toEqual(['legacy']);
		});

		it('treats empty search as unfiltered and returns a terminal empty page for misses', async () => {
			await create('Revenue', 'Monthly totals', ['finance']);
			await create('Capacity', 'Quarterly forecast', ['operations']);

			const unfiltered = await expectOk(await request('GET', '/projects'), 'projects.list');
			const emptySearch = await expectOk(await request('GET', '/projects?q='), 'projects.list');
			expect(emptySearch).toEqual(unfiltered);

			for (const query of ['tag=Finance', 'q=missing']) {
				const page = await expectOk(await request('GET', `/projects?${query}`), 'projects.list');
				expect(page).toEqual({ items: [], next_cursor: null });
			}
		});

		it('can combine status, tag, and text filters for deleted projects', async () => {
			const live = await expectOk(
				await create('Live audit', 'Compliance records', ['audit']),
				'projects.create',
				201,
			);
			const deleted = await expectOk(
				await create('Retired audit', 'Compliance records', ['audit']),
				'projects.create',
				201,
			);
			await expectOk(await request('DELETE', `/projects/${deleted.id}`));

			const page = await expectOk(
				await request('GET', '/projects?status=deleted&tag=audit&q=COMPLIANCE'),
				'projects.list',
			);
			expect(page).toEqual({
				items: [expect.objectContaining({ id: deleted.id })],
				next_cursor: null,
			});
			expect(page.items.map((item: any) => item.id)).not.toContain(live.id);
		});

		it.each(['status=unknown', 'limit=0', 'limit=-1', 'limit=1.5', 'limit=nope'])(
			'rejects invalid query parameter %s',
			async (query) => {
				await expectError(await request('GET', `/projects?${query}`), 422, 'VALIDATION_ERROR');
			},
		);

		it('rejects a malformed cursor on a filtered request', async () => {
			await expectError(
				await request('GET', '/projects?tag=finance&cursor=not~base64'),
				400,
				'BAD_REQUEST',
			);
		});
	});

	it('POST /projects creates a project', async () => {
		const res = await request('POST', '/projects', {
			name: 'ML Pipeline',
			description: 'ML notebooks',
		});
		const data = await expectOk(res, 'projects.create', 201);
		expect(data.name).toBe('ML Pipeline');
		expect(data.id).toMatch(/^proj-/);
	});

	it('POST /projects rejects users without restricted project-creation access', async () => {
		const restricted = createTestApi({
			bucket,
			deps: { policy: { projectCreationRestricted: true } },
		});
		await expectError(
			await restricted.request(
				'POST',
				'/projects',
				{ name: 'Denied', description: 'Denied' },
				{ 'Idempotency-Key': 'denied-project' },
			),
			403,
			'FORBIDDEN',
		);
		expect(await expectPage(await restricted.request('GET', '/projects'))).toEqual([]);
		expect((await bucket.list({ prefix: paths.idempotencyPrefix })).objects).toEqual([]);
	});

	it.each([
		['project creator', ['project-creator'], []],
		['group-derived super admin', ['super-admin'], []],
		['static super admin', [], [ACTOR]],
	] as const)('POST /projects allows a restricted %s', async (_name, entitlements, superAdmins) => {
		const allowed = createTestApi({
			bucket,
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: ACTOR,
						email: `${ACTOR}@example.com`,
						entitlements,
					}),
				},
				policy: { projectCreationRestricted: true, superAdmins: [...superAdmins] },
			},
		});
		await expectOk(
			await allowed.request('POST', '/projects', { name: 'Allowed', description: 'Allowed' }),
			201,
		);
	});

	it('POST /projects validates body — name required', async () => {
		const res = await request('POST', '/projects', { description: 'no name' });
		await expectError(res, 422);
	});

	it('clears a federation override while omitted updates preserve it', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'Inherited', description: 'd' }),
			'projects.create',
			201,
		);
		expect(created.federation).toBeUndefined();
		await expectOk(
			await request('PATCH', `/projects/${created.id}`, { federation: { enabled: false } }),
		);
		const renamed = await expectOk(
			await request('PATCH', `/projects/${created.id}`, { name: 'Renamed' }),
			'projects.update',
		);
		expect(renamed.federation).toEqual({ enabled: false });
		await expectOk(await request('PATCH', `/projects/${created.id}`, { federation: null }));
		const reread = await expectOk(await request('GET', `/projects/${created.id}`), 'projects.get');
		expect(reread.federation).toBeUndefined();
	});

	it('`federation: null` clears an override including its target', async () => {
		const created = await expectOk(
			await request('POST', '/projects', {
				name: 'Targeted',
				description: 'd',
				federation: { enabled: true, target: 'data' },
			}),
			'projects.create',
			201,
		);
		expect(created.federation).toEqual({ enabled: true, target: 'data' });
		const cleared = await expectOk(
			await request('PATCH', `/projects/${created.id}`, { federation: null }),
			'projects.update',
		);
		expect(cleared.federation).toBeUndefined();
	});

	it('a non-manager cannot clear the federation override', async () => {
		const created = await expectOk(
			await request('POST', '/projects', {
				name: 'Guarded',
				description: 'd',
				federation: { enabled: false },
			}),
			'projects.create',
			201,
		);
		const bob = uid('user_bob');
		await expectOk(
			await request('POST', `/projects/${created.id}/members`, { user_id: bob, role: 'editor' }),
			201,
		);
		const editor = createTestApi({ bucket, userId: bob }).request;
		await expectError(
			await editor('PATCH', `/projects/${created.id}`, { federation: null }),
			403,
			'FORBIDDEN',
		);
		const reread = await expectOk(await request('GET', `/projects/${created.id}`), 'projects.get');
		expect(reread.federation).toEqual({ enabled: false });
	});

	describe('federation_effective', () => {
		const create = async (api: typeof request, federation?: { enabled: boolean }) =>
			expectOk(
				await api('POST', '/projects', {
					name: 'Fed',
					description: 'd',
					...(federation ? { federation } : {}),
				}),
				'projects.create',
				201,
			);

		it('is unavailable without deployment WIF, even with a stored override', async () => {
			const project = await create(request, { enabled: true });
			expect(project.federation_effective).toEqual({ enabled: false, source: 'unavailable' });
		});

		it('follows the deployment default when the project has no override', async () => {
			const api = createTestApi({ bucket, deps: { wif: makeTestWif({ defaultEnabled: true }) } });
			const project = await create(api.request);
			expect(project.federation_effective).toEqual({ enabled: true, source: 'deployment' });
			const reread = await expectOk(
				await api.request('GET', `/projects/${project.id}`),
				'projects.get',
			);
			expect(reread.federation_effective).toEqual({ enabled: true, source: 'deployment' });
		});

		it('reports a stored override as the project source', async () => {
			const api = createTestApi({ bucket, deps: { wif: makeTestWif({ defaultEnabled: true }) } });
			const project = await create(api.request, { enabled: false });
			expect(project.federation_effective).toEqual({ enabled: false, source: 'project' });
		});
	});

	it('GET /projects/{pid} returns the project', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'P1', description: 'd' }),
			'projects.create',
			201,
		);

		const data = await expectOk(await request('GET', `/projects/${created.id}`), 'projects.get');
		expect(data.name).toBe('P1');
	});

	it('PUT /projects/{pid} updates the project', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'Old', description: 'd' }),
			'projects.create',
			201,
		);

		const data = await expectOk(
			await request('PATCH', `/projects/${created.id}`, { name: 'New' }),
			'projects.update',
		);
		expect(data.name).toBe('New');
	});

	it('PUT /projects/{pid} sets the federation opt-in and returns it', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'P', description: 'd' }),
			'projects.create',
			201,
		);
		expect(created.federation).toBeUndefined();

		const data = await expectOk(
			await request('PATCH', `/projects/${created.id}`, {
				federation: { enabled: true, target: 'data' },
			}),
			'projects.update',
		);
		expect(data.federation).toEqual({ enabled: true, target: 'data' });

		// Persisted: a re-read carries it.
		const reread = await expectOk(await request('GET', `/projects/${created.id}`), 'projects.get');
		expect(reread.federation).toEqual({ enabled: true, target: 'data' });
	});

	it('DELETE /projects/{pid} deletes the project', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'Doomed', description: 'd' }),
			'projects.create',
			201,
		);

		await expectOk(await request('DELETE', `/projects/${created.id}`));

		expect(await expectPage(await request('GET', '/projects'))).toEqual([
			expect.objectContaining({ name: 'My Project' }),
		]);
	});

	it('GET /projects/{pid} 404s for a soft-deleted project', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'Doomed', description: 'd' }),
			'projects.create',
			201,
		);
		await expectOk(await request('DELETE', `/projects/${created.id}`));

		// The bytes linger until GC, but a soft-deleted project reads as gone.
		await expectError(await request('GET', `/projects/${created.id}`), 404, 'NOT_FOUND');
	});

	it('PUT/DELETE return 403 for a non-member', async () => {
		const created = await expectOk(
			await request('POST', '/projects', { name: 'Owned', description: 'd' }),
			'projects.create',
			201,
		);

		// A different authenticated user who is not a member of the project.
		const stranger = createTestApi({ bucket, userId: uid('user_stranger') }).request;

		await expectError(
			await stranger('PATCH', `/projects/${created.id}`, { name: 'Hijacked' }),
			403,
		);
		await expectError(await stranger('DELETE', `/projects/${created.id}`), 403);

		// The project is untouched.
		const data = await expectOk(await request('GET', `/projects/${created.id}`), 'projects.get');
		expect(data.name).toBe('Owned');
	});

	it('GET /projects/{pid} returns 404 for non-existent project', async () => {
		await expectError(await request('GET', `/projects/${createProjectId()}`), 404);
	});

	it('GET /projects/{pid} returns 422 for invalid id format', async () => {
		await expectError(await request('GET', '/projects/invalid-id'), 422);
	});
});

describe('Project member routes', () => {
	let bucket: MemoryBucket;
	let owner: ReturnType<typeof createTestApi>['request'];
	let pid: string;
	let notifier: MemoryNotifier;
	const bob = uid('user_bob');

	async function projectState() {
		const response = await owner('GET', `/projects/${pid}`);
		return {
			etag: response.headers.get('ETag'),
			project: await expectOk(response, 'projects.get'),
			catalog: await createServices(bucket).catalog.getCurrentSnapshot(),
		};
	}

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		notifier = new MemoryNotifier();
		owner = createTestApi({ bucket, deps: { notifier } }).request; // authed as ACTOR, the project owner
		const created = await expectOk(
			await owner('POST', '/projects', { name: 'Team', description: 'd' }),
			'projects.create',
			201,
		);
		pid = created.id;
	});

	it('owner is admin and the sole initial member', async () => {
		const project = await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get');
		expect(project.your_role).toBe('admin');
		const members = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members).toEqual([{ user_id: ACTOR, role: 'admin' }]);
	});

	it.each(['invalid-json', 'invalid-member-role'] as const)(
		'fails closed on %s despite a matching legacy catalog membership',
		async (corruption) => {
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
				201,
			);
			const member = createTestApi({ bucket, userId: bob }).request;
			await expectOk(await member('GET', `/projects/${pid}`));
			expect(await expectPage(await member('GET', '/projects'))).toHaveLength(1);
			const services = createServices(bucket);
			const project = await services.projects.getProject(ProjectId.parse(pid));
			await services.catalog.updateProjectEntry('test.legacy', ACTOR, project.id, () => ({
				access: undefined,
			}));
			await bucket.put(
				paths.project(project.id).meta,
				corruption === 'invalid-json'
					? '{'
					: JSON.stringify({ ...project, members: [{ user_id: bob, role: 'superuser' }] }),
			);

			for (const path of [`/projects/${pid}`, `/projects/${pid}/members`, '/projects']) {
				await expectError(await member('GET', path), 503, 'SERVICE_UNAVAILABLE');
			}
		},
	);

	it.each([
		{
			attempt: 'demote-owner',
			method: 'PUT',
			selector: ACTOR,
			body: { role: 'viewer' },
			status: 409,
		},
		{ attempt: 'remove-owner', method: 'DELETE', selector: ACTOR, body: undefined, status: 409 },
		{
			attempt: 'promote-admin',
			method: 'PUT',
			selector: bob,
			body: { role: 'admin' },
			status: 422,
		},
		{
			attempt: 'add-admin',
			method: 'POST',
			selector: undefined,
			body: { user_id: uid('user_new'), role: 'admin' },
			status: 422,
		},
		{
			attempt: 'missing-member',
			method: 'DELETE',
			selector: 'user_missing',
			body: undefined,
			status: 404,
		},
	] as const)(
		'rejects $attempt without changing the roster or catalog',
		async ({ method, selector, body, status }) => {
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'manager' }),
				201,
			);
			const manager = createTestApi({ bucket, userId: bob }).request;
			const before = await projectState();
			const path = `/projects/${pid}/members${selector === undefined ? '' : `/${selector}`}`;

			await expectError(await manager(method, path, body), status);

			expect(await projectState()).toEqual(before);
		},
	);

	it.each(['app-user', 'viewer', 'editor'] as const)(
		'does not let an explicit %s manage members through higher defaults',
		async (role) => {
			await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'manager' }));
			await expectOk(await owner('POST', `/projects/${pid}/members`, { user_id: bob, role }), 201);
			const member = createTestApi({
				bucket,
				userId: bob,
				subject: {
					credential: { kind: 'sso' },
					entitlements: ['default-role:manager'],
					groups: ['managers'],
				},
				deps: { policy: { defaultRole: 'manager' } },
			}).request;
			const before = await projectState();
			await expectError(
				await member('POST', `/projects/${pid}/members`, {
					user_id: uid('user_new'),
					role: 'manager',
				}),
				403,
			);
			await expectError(
				await member('PUT', `/projects/${pid}/members/${bob}`, { role: 'manager' }),
				403,
			);
			await expectError(await member('DELETE', `/projects/${pid}/members/${ACTOR}`), 403);
			expect(await projectState()).toEqual(before);
		},
	);

	it('a group-derived default manager can manage a project without membership', async () => {
		const groupManager = uid('user_group_manager');
		const managerRequest = createTestApi({
			bucket,
			userId: groupManager,
			subject: { email: 'group-manager@example.com', entitlements: ['default-role:manager'] },
		}).request;

		const updated = await expectOk(
			await managerRequest('PATCH', `/projects/${pid}`, { name: 'Group managed' }),
			'projects.update',
		);
		expect(updated.name).toBe('Group managed');
		await expectOk(
			await managerRequest('POST', `/projects/${pid}/members`, {
				user_id: bob,
				role: 'viewer',
			}),
			201,
		);
	});

	it('manager updates and deletes projects and manages the member lifecycle', async () => {
		const added = await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'editor' }),
			'projects.members.add',
			201,
		);
		expect(added.members).toEqual(expect.arrayContaining([{ user_id: bob, role: 'editor' }]));

		// Bob now sees his effective role on the project he can read.
		const bobReq = createTestApi({ bucket, userId: bob }).request;
		expect(
			(await expectOk(await bobReq('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('editor');

		const promoted = await expectOk(
			await owner('PUT', `/projects/${pid}/members/${bob}`, { role: 'manager' }),
			'projects.members.update',
		);
		expect(promoted.members).toEqual(expect.arrayContaining([{ user_id: bob, role: 'manager' }]));
		expect(
			(await expectOk(await bobReq('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('manager');
		expect(
			(
				await expectOk(
					await bobReq('PATCH', `/projects/${pid}`, { name: 'Managed' }),
					'projects.update',
				)
			).name,
		).toBe('Managed');
		const charlie = uid('user_charlie');
		await expectOk(
			await bobReq('POST', `/projects/${pid}/members`, { user_id: charlie, role: 'viewer' }),
			201,
		);
		await expectOk(await bobReq('PUT', `/projects/${pid}/members/${charlie}`, { role: 'editor' }));
		await expectOk(await bobReq('DELETE', `/projects/${pid}/members/${charlie}`));

		const doomed = await expectOk(
			await owner('POST', '/projects', { name: 'Manager deletes me', description: 'd' }),
			'projects.create',
			201,
		);
		await expectOk(
			await owner('POST', `/projects/${doomed.id}/members`, { user_id: bob, role: 'manager' }),
			201,
		);
		await expectOk(await bobReq('DELETE', `/projects/${doomed.id}`));
		await expectError(await owner('GET', `/projects/${doomed.id}`), 404);

		await expectOk(await owner('DELETE', `/projects/${pid}/members/${bob}`));
		const members = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members.map((m) => m.user_id)).not.toContain(bob);
	});

	it('reports the exact known user whose role changed', async () => {
		const charlie = uid('user_charlie_role_alert');
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
			201,
		);
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: charlie, role: 'viewer' }),
			201,
		);
		const deliver = vi.fn<ProjectAlertDispatcher['deliver']>(async () => 'delivered' as const);
		const alertsOwner = createTestApi({
			bucket,
			deps: {
				projectAlerts: {
					store: {} as never,
					dispatcher: { deliver, test: vi.fn() },
					maxDestinations: 10,
				},
			},
		}).request;

		await expectOk(
			await alertsOwner('PUT', `/projects/${pid}/members/${charlie}`, { role: 'editor' }),
		);
		await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
		expect(deliver).toHaveBeenCalledWith(
			pid,
			'member.role_changed',
			expect.objectContaining({
				data: expect.objectContaining({ member_user_id: charlie, old_role: 'viewer' }),
			}),
		);
	});

	it('rejects a duplicate member (409)', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
			201,
		);
		await expectError(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'editor' }),
			409,
		);
	});

	it('404 when updating/removing a non-member', async () => {
		await expectError(
			await owner('PUT', `/projects/${pid}/members/${bob}`, { role: 'manager' }),
			404,
		);
		await expectError(await owner('DELETE', `/projects/${pid}/members/${bob}`), 404);
	});

	it('the owner membership is immutable (409)', async () => {
		await expectError(
			await owner('PUT', `/projects/${pid}/members/${ACTOR}`, { role: 'viewer' }),
			409,
		);
		await expectError(await owner('DELETE', `/projects/${pid}/members/${ACTOR}`), 409);
	});

	it('editor cannot update or delete the project or manage members', async () => {
		const charlie = uid('user_charlie');
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'editor' }),
			201,
		);
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: charlie, role: 'viewer' }),
			201,
		);
		const editor = createTestApi({ bucket, userId: bob }).request;

		await expectError(await editor('PATCH', `/projects/${pid}`, { name: 'Hijacked' }), 403);
		await expectError(await editor('DELETE', `/projects/${pid}`), 403);
		await expectError(
			await editor('POST', `/projects/${pid}/members`, {
				user_id: uid('user_dave'),
				role: 'viewer',
			}),
			403,
		);
		await expectError(
			await editor('PUT', `/projects/${pid}/members/${charlie}`, { role: 'editor' }),
			403,
		);
		await expectError(await editor('DELETE', `/projects/${pid}/members/${charlie}`), 403);
	});

	it('a non-member cannot see the project under the members-only default (404)', async () => {
		// The test harness leaves MARIMOHUB_DEFAULT_ROLE unset (`none`), so a
		// non-member gets 404 — the project is hidden, not merely read-only.
		const stranger = createTestApi({ bucket, userId: uid('user_y') }).request;
		await expectError(await stranger('GET', `/projects/${pid}`), 404);
	});

	it('validates the member role enum (422)', async () => {
		await expectError(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'admin' }),
			422,
		);
		await expectError(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'superuser' }),
			422,
		);
	});

	it('rejects promoting an existing member to reserved admin (422)', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'editor' }),
			201,
		);
		await expectError(
			await owner('PUT', `/projects/${pid}/members/${bob}`, { role: 'admin' }),
			422,
		);
	});

	it('preserves a legacy admin until a manager demotes and removes them', async () => {
		const legacy = uid('user_legacy_admin');
		const manager = uid('user_manager');
		const project = await createServices(bucket).projects.getProject(ProjectId.parse(pid));
		await bucket.put(
			paths.project(project.id).meta,
			JSON.stringify({
				...project,
				members: [
					...project.members,
					{ user_id: legacy, role: 'admin' },
					{ user_id: manager, role: 'manager' },
				],
			}),
		);

		const legacyRequest = createTestApi({ bucket, userId: legacy }).request;
		expect(
			(await expectOk(await legacyRequest('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('admin');
		expect(
			(
				await expectOk(
					await legacyRequest('PATCH', `/projects/${pid}`, { name: 'Legacy' }),
					'projects.update',
				)
			).name,
		).toBe('Legacy');

		const managerRequest = createTestApi({ bucket, userId: manager }).request;
		await expectOk(
			await managerRequest('POST', `/projects/${pid}/members`, {
				user_id: uid('user_new_member'),
				role: 'viewer',
			}),
			201,
		);
		let members = await expectOk(
			await managerRequest('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members).toContainEqual({ user_id: legacy, role: 'admin' });

		const demoted = await expectOk(
			await managerRequest('PUT', `/projects/${pid}/members/${legacy}`, { role: 'viewer' }),
			'projects.members.update',
		);
		expect(demoted.members).toContainEqual({ user_id: legacy, role: 'viewer' });
		await expectError(
			await managerRequest('PUT', `/projects/${pid}/members/${legacy}`, { role: 'admin' }),
			422,
		);
		await expectOk(await managerRequest('DELETE', `/projects/${pid}/members/${legacy}`));
		members = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members.some((member) => member.user_id === legacy)).toBe(false);
	});

	it('requires exactly one of user_id and email (422)', async () => {
		await expectError(await owner('POST', `/projects/${pid}/members`, { role: 'editor' }), 422);
		await expectError(
			await owner('POST', `/projects/${pid}/members`, {
				user_id: bob,
				email: 'bob@example.com',
				role: 'editor',
			}),
			422,
		);
	});

	it('adding a known email stores the membership by user id', async () => {
		// Bob logs in once, so his email is in the identity directory.
		await createTestApi({ bucket, userId: bob }).request('GET', '/me');

		const added = await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: `${bob}@example.com`,
				role: 'editor',
			}),
			'projects.members.add',
			201,
		);
		expect(added.members).toEqual(expect.arrayContaining([{ user_id: bob, role: 'editor' }]));
		expect(added.members.some((m: any) => m.email)).toBe(false);
		await vi.waitFor(() => expect(notifier.deliveries).toHaveLength(1));
		expect(notifier.deliveries[0]).toMatchObject({
			kind: 'member.added',
			recipients: [{ userId: bob, email: `${bob}@example.com` }],
			context: { pid, role: 'editor' },
		});
	});

	it('adding an unknown email stores a pending invite that works on first login', async () => {
		const added = await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'Newbie@Example.com',
				role: 'editor',
			}),
			'projects.members.add',
			201,
		);
		// Stored lowercased, as an email row.
		expect(added.members).toEqual(
			expect.arrayContaining([{ email: 'newbie@example.com', role: 'editor' }]),
		);
		await vi.waitFor(() => expect(notifier.deliveries).toHaveLength(1));
		expect(notifier.deliveries[0]).toMatchObject({
			kind: 'member.invited',
			recipients: [{ email: 'newbie@example.com' }],
		});
		expect(notifier.deliveries[0]?.dedupe_key).toMatch(
			/^member\.invited:snap-[0-9a-z]{16}:personal$/,
		);

		// The invitee signs in (stub auth email is `${userId}@example.com`) and is
		// recognized by email: role gates and members-only visibility both pass.
		const newbie = createTestApi({ bucket, userId: uid('newbie') }).request;
		expect(
			(await expectOk(await newbie('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('editor');
		const listed = await expectPage(await newbie('GET', '/projects'), 'projects.list');
		expect(listed.map((p: any) => p.id)).toContain(pid);
	});

	it('claims an invite to the user id after sign-in and the next membership action', async () => {
		const services = createServices(bucket);
		const ownerRequest = createTestApi({
			bucket,
			deps: { services, notifier },
		}).request;
		const inviteeId = uid('claimed_invitee');
		const email = `${inviteeId}@example.com`;

		await expectOk(
			await ownerRequest('POST', `/projects/${pid}/members`, { email, role: 'editor' }),
			201,
		);
		const inviteeRequest = createTestApi({
			bucket,
			userId: inviteeId,
			deps: { services },
		}).request;
		expect(
			(await expectOk(await inviteeRequest('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('editor');
		const pendingMembers = await expectOk(
			await ownerRequest('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(pendingMembers).toContainEqual({ email, role: 'editor' });
		expect(pendingMembers.some((member) => member.user_id === inviteeId)).toBe(false);

		await expectOk(
			await ownerRequest('POST', `/projects/${pid}/members`, {
				user_id: uid('another_member'),
				role: 'viewer',
			}),
			201,
		);
		const members = await expectOk(
			await ownerRequest('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members).toContainEqual({ user_id: inviteeId, role: 'editor' });
		expect(members.some((member) => member.email === email)).toBe(false);
	});

	it('uses a new dedupe key after an invite is removed and added again', async () => {
		const email = 'returning@example.com';
		await expectOk(await owner('POST', `/projects/${pid}/members`, { email, role: 'viewer' }), 201);
		await vi.waitFor(() => expect(notifier.deliveries).toHaveLength(1));
		const firstKey = notifier.deliveries[0]?.dedupe_key;

		await expectOk(await owner('DELETE', `/projects/${pid}/members/${encodeURIComponent(email)}`));
		await expectOk(await owner('POST', `/projects/${pid}/members`, { email, role: 'editor' }), 201);
		await vi.waitFor(() => expect(notifier.deliveries).toHaveLength(2));

		expect(firstKey).toMatch(/^member\.invited:/);
		expect(notifier.deliveries[1]?.dedupe_key).toMatch(/^member\.invited:/);
		expect(notifier.deliveries[1]?.dedupe_key).not.toBe(firstKey);
	});

	it('rate-limits repeated invitations to the same recipient', async () => {
		const email = 'target@example.com';
		const selector = encodeURIComponent(email);
		for (let index = 0; index < 5; index += 1) {
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { email, role: 'viewer' }),
				201,
			);
			await expectOk(await owner('DELETE', `/projects/${pid}/members/${selector}`));
		}

		await expectError(
			await owner('POST', `/projects/${pid}/members`, { email, role: 'viewer' }),
			429,
			'RESOURCE_EXHAUSTED',
		);
		const members = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members.some((member) => member.email === email)).toBe(false);
	});

	it('scopes the recipient notification budget to a project', async () => {
		const email = 'shared-recipient@example.com';
		const selector = encodeURIComponent(email);
		for (let index = 0; index < 5; index += 1) {
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { email, role: 'viewer' }),
				201,
			);
			await expectOk(await owner('DELETE', `/projects/${pid}/members/${selector}`));
		}
		const second = await expectOk(
			await owner('POST', '/projects', { name: 'Second team', description: 'd' }),
			'projects.create',
			201,
		);

		await expectOk(
			await owner('POST', `/projects/${second.id}/members`, { email, role: 'viewer' }),
			201,
		);
	});

	it('does not apply project-alert mutation limits when only personal notifications are on', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
			201,
		);
		for (let index = 0; index < 25; index += 1) {
			await expectOk(
				await owner('PUT', `/projects/${pid}/members/${bob}`, {
					role: index % 2 === 0 ? 'editor' : 'viewer',
				}),
			);
		}
	});

	it('rate-limits repeated additions of a member whose identity has no email', async () => {
		// The target never logs in, so no identity (and no email) exists for them;
		// the recipient budget must fall back to keying by user id.
		const target = uid('user_no_email');
		for (let index = 0; index < 5; index += 1) {
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { user_id: target, role: 'viewer' }),
				201,
			);
			await expectOk(await owner('DELETE', `/projects/${pid}/members/${target}`));
		}

		await expectError(
			await owner('POST', `/projects/${pid}/members`, { user_id: target, role: 'viewer' }),
			429,
			'RESOURCE_EXHAUSTED',
		);
	});

	it('does not fail the member write when notification delivery fails', async () => {
		notifier.failNext();
		const added = await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'offline@example.com',
				role: 'viewer',
			}),
			'projects.members.add',
			201,
		);
		expect(added.members).toContainEqual({ email: 'offline@example.com', role: 'viewer' });
		await vi.waitFor(() => expect(notifier.attempts).toBe(1));
		expect(notifier.deliveries).toHaveLength(0);
	});

	it('updates and removes a pending invite by its URL-encoded email', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'invitee@example.com',
				role: 'viewer',
			}),
			201,
		);
		const selector = encodeURIComponent('invitee@example.com');

		const promoted = await expectOk(
			await owner('PUT', `/projects/${pid}/members/${selector}`, { role: 'editor' }),
			'projects.members.update',
		);
		expect(promoted.members).toEqual(
			expect.arrayContaining([{ email: 'invitee@example.com', role: 'editor' }]),
		);

		await expectOk(await owner('DELETE', `/projects/${pid}/members/${selector}`));
		const members = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(members.some((m) => m.email === 'invitee@example.com')).toBe(false);
	});

	it('rejects a duplicate pending invite (409)', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'dup@example.com',
				role: 'viewer',
			}),
			201,
		);
		await expectError(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'DUP@example.com',
				role: 'editor',
			}),
			409,
		);
	});

	it('rejects adding a user by id when their email already holds a pending invite (409)', async () => {
		// One person must never end up with both an invite row and an id row —
		// revoking one would silently leave the other granting access.
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: `${bob}@example.com`,
				role: 'editor',
			}),
			201,
		);
		// Bob signs in, so his id resolves to that email in the directory.
		await createTestApi({ bucket, userId: bob }).request('GET', '/me');

		await expectError(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
			409,
		);
		// Re-adding the same email (now resolvable to Bob's id) is also a duplicate.
		await expectError(
			await owner('POST', `/projects/${pid}/members`, {
				email: `${bob}@example.com`,
				role: 'viewer',
			}),
			409,
		);
	});

	it('shows pending invites to managers and hides them from lower roles except the invitee', async () => {
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'editor' }),
			201,
		);
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, {
				email: 'secret-invitee@example.com',
				role: 'viewer',
			}),
			201,
		);

		const ownerView = await expectOk(
			await owner('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(ownerView.some((m) => m.email === 'secret-invitee@example.com')).toBe(true);

		// A non-manager member sees only id rows — on the members list AND the detail.
		const bobReq = createTestApi({ bucket, userId: bob }).request;
		const bobView = await expectOk(
			await bobReq('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(bobView.some((m) => m.email !== undefined)).toBe(false);
		const detail = await expectOk(await bobReq('GET', `/projects/${pid}`), 'projects.get');
		expect(detail.members.some((m: any) => m.email !== undefined)).toBe(false);

		const manager = uid('user_manager');
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: manager, role: 'manager' }),
			201,
		);
		const managerReq = createTestApi({ bucket, userId: manager }).request;
		const managerView = await expectOk(
			await managerReq('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(managerView.some((m) => m.email === 'secret-invitee@example.com')).toBe(true);

		// The invitee finds their own row (stub auth email matches the invite).
		const invitee = createTestApi({ bucket, userId: uid('secret-invitee') }).request;
		const inviteeView = await expectOk(
			await invitee('GET', `/projects/${pid}/members`),
			'projects.members.list',
		);
		expect(inviteeView.map((m) => m.email)).toContain('secret-invitee@example.com');
	});
});

describe('Read visibility (MARIMOHUB_DEFAULT_ROLE)', () => {
	let bucket: MemoryBucket;
	let owner: ReturnType<typeof createTestApi>['request'];
	let pid: string;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		owner = createTestApi({ bucket }).request; // ACTOR owns the project
		const created = await createServices(bucket).projects.createProject(
			{ name: 'Private', description: 'd' },
			ACTOR,
		);
		pid = created.id;
	});

	it('reports inherit when the stored project omits a default', async () => {
		expect(
			(await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get')).default_role,
		).toBe('inherit');
	});

	it('alerts on effective default access changes only', async () => {
		const deliver = vi.fn<ProjectAlertDispatcher['deliver']>(async () => 'delivered' as const);
		const host = queuedBackgroundWork();
		const alertsOwner = createTestApi({
			bucket,
			deps: {
				backgroundWork: host.work,
				projectAlerts: {
					store: {} as never,
					dispatcher: { deliver, test: vi.fn() },
					maxDestinations: 10,
				},
			},
		}).request;

		await expectOk(await alertsOwner('PATCH', `/projects/${pid}`, { default_role: 'inherit' }));
		await expectOk(await alertsOwner('PATCH', `/projects/${pid}`, { name: 'Renamed' }));
		await host.runAll();
		expect(deliver).not.toHaveBeenCalled();

		await expectOk(await alertsOwner('PATCH', `/projects/${pid}`, { default_role: 'none' }));
		await expectOk(await alertsOwner('PATCH', `/projects/${pid}`, { default_role: 'none' }));
		await host.runAll();
		expect(deliver).toHaveBeenCalledExactlyOnceWith(
			pid,
			'project.default_access_changed',
			expect.objectContaining({
				audience: 'broadcast',
				severity: 'warning',
				data: {
					project_id: pid,
					project_name: 'Renamed',
					old_default_role: 'inherit',
					new_default_role: 'none',
					actor_user_id: ACTOR,
				},
			}),
		);
	});

	it('updates project defaults, preserves them on unrelated edits, and restores inheritance', async () => {
		const stranger = createTestApi({
			bucket,
			userId: uid('user_out'),
			deps: { policy: { defaultRole: 'editor' } },
		}).request;
		await expectOk(await stranger('GET', `/projects/${pid}`));
		const restricted = await expectOk(
			await owner('PATCH', `/projects/${pid}`, { default_role: 'none' }),
			'projects.update',
		);
		expect(restricted.default_role).toBe('none');
		expect(restricted.your_role).toBe('admin');
		await expectError(await stranger('GET', `/projects/${pid}`), 404);
		await expectError(await stranger('GET', `/projects/${pid}/notebooks`), 404);
		expect(await expectPage(await stranger('GET', '/projects'))).toEqual([]);
		expect(
			(
				await expectOk(
					await owner('PATCH', `/projects/${pid}`, { name: 'Renamed' }),
					'projects.update',
				)
			).default_role,
		).toBe('none');
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'inherit' }));
		expect(
			(await expectOk(await stranger('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('editor');
		expect(await expectPage(await stranger('GET', '/projects'))).toHaveLength(1);
	});

	it('grants project access in a members-only deployment and keeps explicit membership precedence', async () => {
		const stranger = createTestApi({ bucket, userId: uid('user_out') }).request;
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'editor' }));
		expect(
			(await expectOk(await stranger('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('editor');
		expect(await expectPage(await stranger('GET', '/projects'))).toHaveLength(1);
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: uid('user_out'), role: 'viewer' }),
			201,
		);
		expect(
			(await expectOk(await stranger('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('viewer');
	});

	it.each(['manager', 'editor', 'viewer'] as const)(
		'requires manager authority to change defaults: %s',
		async (role) => {
			const userId = uid('user_member');
			await expectOk(
				await owner('POST', `/projects/${pid}/members`, { user_id: userId, role }),
				201,
			);
			const member = createTestApi({ bucket, userId }).request;
			const response = await member('PATCH', `/projects/${pid}`, { default_role: 'none' });
			if (role === 'manager') {
				expect((await expectOk(response, 'projects.update')).default_role).toBe('none');
			} else {
				await expectError(response, 403);
				expect(
					(await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get')).default_role,
				).toBe('inherit');
			}
		},
	);

	it.each(['admin', 'invalid', '', 'NONE', null, false, 1, [], {}])(
		'rejects invalid default role %j without changing the project',
		async (default_role) => {
			await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'none' }));
			const before = await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get');
			await expectError(
				await owner('PATCH', `/projects/${pid}`, { default_role, name: 'Changed' }),
				422,
			);
			expect(await expectOk(await owner('GET', `/projects/${pid}`))).toEqual(before);
		},
	);

	it('rejects a stale attempt to reopen a project without changing its default or ETag', async () => {
		const staleEtag = (await owner('GET', `/projects/${pid}`)).headers.get('ETag')!;
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'none' }));
		const beforeResponse = await owner('GET', `/projects/${pid}`);
		const currentEtag = beforeResponse.headers.get('ETag');
		const before = await expectOk(beforeResponse, 'projects.get');

		await expectError(
			await owner(
				'PATCH',
				`/projects/${pid}`,
				{ default_role: 'manager' },
				{
					'If-Match': staleEtag,
				},
			),
			412,
			'PRECONDITION_FAILED',
		);
		const after = await owner('GET', `/projects/${pid}`);
		expect(after.headers.get('ETag')).toBe(currentEtag);
		expect(await expectOk(after)).toEqual(before);
	});

	it('lets a default manager restrict access, then rejects their attempt to restore it', async () => {
		const groupManager = uid('user_group_manager');
		const manager = createTestApi({
			bucket,
			userId: groupManager,
			subject: { email: 'group-manager@example.com', entitlements: ['default-role:manager'] },
		}).request;
		const restricted = await expectOk(
			await manager('PATCH', `/projects/${pid}`, { default_role: 'none' }),
			'projects.update',
		);
		expect(restricted.your_role).toBeNull();
		await expectError(await manager('GET', `/projects/${pid}`), 404);
		expect(await expectPage(await manager('GET', '/projects'))).toEqual([]);
		await expectError(await manager('PATCH', `/projects/${pid}`, { default_role: 'inherit' }), 403);
		expect(
			(await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get')).default_role,
		).toBe('none');
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'inherit' }));
		expect(
			(await expectOk(await manager('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('manager');
	});

	it('keeps another project on the deployment default and filters before pagination', async () => {
		const other = await createServices(bucket).projects.createProject(
			{ name: 'Shared', description: '' },
			ACTOR,
		);
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'none' }));
		await createServices(bucket).catalog.updateProjectEntry(
			'test.reorder',
			ACTOR,
			ProjectId.parse(pid),
			() => ({
				created_at: new Date(Date.parse(other.created_at) + 1).toISOString(),
			}),
		);
		expect(await expectPage(await owner('GET', '/projects?limit=1'))).toMatchObject([{ id: pid }]);
		const stranger = createTestApi({
			bucket,
			userId: uid('user_out'),
			deps: { policy: { defaultRole: 'viewer' } },
		}).request;
		await expectError(await stranger('GET', `/projects/${pid}`), 404);
		expect(
			(await expectOk(await stranger('GET', `/projects/${other.id}`), 'projects.get')).your_role,
		).toBe('viewer');
		expect(await expectPage(await stranger('GET', '/projects?limit=1'))).toMatchObject([
			{ id: other.id },
		]);
	});

	it('does not elevate an explicit app-user through a manager project default', async () => {
		const userId = uid('user_app');
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: userId, role: 'app-user' }),
			201,
		);
		await expectOk(await owner('PATCH', `/projects/${pid}`, { default_role: 'manager' }));
		const appUser = createTestApi({ bucket, userId }).request;
		await expectError(await appUser('GET', `/projects/${pid}`), 404);
		await expectError(await appUser('PATCH', `/projects/${pid}`, { default_role: 'inherit' }), 403);
		expect(
			(await expectOk(await owner('GET', `/projects/${pid}`), 'projects.get')).default_role,
		).toBe('manager');
	});

	it('cannot restore a deleted project by changing its default access', async () => {
		await expectOk(await owner('DELETE', `/projects/${pid}`));
		await expectError(await owner('PATCH', `/projects/${pid}`, { default_role: 'manager' }), 404);
		expect(await createServices(bucket).projects.getProject(ProjectId.parse(pid))).toMatchObject({
			status: 'deleted',
		});
	});

	it('none: a non-member cannot see or list the project, but the owner still can', async () => {
		const stranger = createTestApi({ bucket, userId: uid('user_out') }).request;
		await expectError(await stranger('GET', `/projects/${pid}`), 404);
		await expectError(await stranger('GET', `/projects/${pid}/notebooks`), 404);
		expect(await expectPage(await stranger('GET', '/projects'))).toEqual([]);
		expect(await expectPage(await owner('GET', '/projects'))).toHaveLength(1);
	});

	it('none: once added, the member can see and list the project', async () => {
		const bob = uid('user_bob');
		await expectOk(
			await owner('POST', `/projects/${pid}/members`, { user_id: bob, role: 'viewer' }),
			201,
		);
		const bobReq = createTestApi({ bucket, userId: bob }).request;
		expect(
			(await expectOk(await bobReq('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('viewer');
		expect(await expectPage(await bobReq('GET', '/projects'))).toHaveLength(1);
	});

	it('viewer default: every logged-in user can see and list the project read-only', async () => {
		const anyone = createTestApi({
			bucket,
			userId: uid('user_any'),
			deps: { policy: { defaultRole: 'viewer' } },
		}).request;
		expect(
			(await expectOk(await anyone('GET', `/projects/${pid}`), 'projects.get')).your_role,
		).toBe('viewer');
		expect(await expectPage(await anyone('GET', '/projects'))).toHaveLength(1);
	});
});

describe('Super admin (MARIMOHUB_SUPER_ADMINS)', () => {
	let bucket: MemoryBucket;
	let owner: ReturnType<typeof createTestApi>['request'];
	let pid: string;
	const godId = uid('user_god');

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		owner = createTestApi({ bucket }).request; // ACTOR owns the project
		const created = await createServices(bucket).projects.createProject(
			{ name: 'Private', description: 'd' },
			ACTOR,
		);
		pid = created.id;
	});

	function god(superAdmins: string[]) {
		return createTestApi({ bucket, userId: godId, deps: { policy: { superAdmins } } }).request;
	}

	it('a non-member super admin sees, lists, and administers the project', async () => {
		const req = god([godId]);
		expect(await expectPage(await req('GET', '/projects'))).toHaveLength(1);
		expect((await expectOk(await req('GET', `/projects/${pid}`), 'projects.get')).your_role).toBe(
			'admin',
		);
		expect(
			(
				await expectOk(
					await req('PATCH', `/projects/${pid}`, { name: 'Renamed' }),
					'projects.update',
				)
			).name,
		).toBe('Renamed');
		await expectOk(
			await req('POST', `/projects/${pid}/members`, { user_id: uid('user_new'), role: 'editor' }),
			201,
		);
	});

	it('matches by email case-insensitively', async () => {
		// The stub authenticator's email is `${userId}@example.com`.
		const req = god(['USER_GOD@example.com']);
		expect((await expectOk(await req('GET', `/projects/${pid}`), 'projects.get')).your_role).toBe(
			'admin',
		);
	});

	it('still cannot demote or remove the project owner (409)', async () => {
		const req = god([godId]);
		await expectError(
			await req('PUT', `/projects/${pid}/members/${ACTOR}`, { role: 'viewer' }),
			409,
		);
		await expectError(await req('DELETE', `/projects/${pid}/members/${ACTOR}`), 409);
	});

	it('a soft-deleted project stays 404 even for a super admin', async () => {
		const etag = (await owner('GET', `/projects/${pid}`)).headers.get('ETag') ?? '';
		await expectOk(await owner('DELETE', `/projects/${pid}`, undefined, { 'If-Match': etag }));
		await expectError(await god([godId])('GET', `/projects/${pid}`), 404);
	});

	it('an unlisted user gets no elevation', async () => {
		const req = god(['someone-else@example.com']);
		await expectError(await req('GET', `/projects/${pid}`), 404);
	});

	// A caller whose id and login email diverge — the shape a namespace-collision
	// attack needs (the stub authenticator couples them, so build one by hand).
	function reqAs(id: string, email: string, superAdmins: string[]) {
		return createTestApi({
			bucket,
			deps: {
				authenticator: {
					authenticate: async () => ({
						id: uid(id),
						email,
						credential: { kind: 'development' },
					}),
				},
				policy: { superAdmins },
			},
		}).request;
	}

	it('an email entry never elevates a caller whose ID merely equals it', async () => {
		// superAdmins holds an email; the attacker sets their opaque IdP `sub` to
		// that exact string while their real (verified) email is their own.
		const attacker = reqAs('admin@example.com', 'attacker@evil.example', ['admin@example.com']);
		await expectError(await attacker('GET', `/projects/${pid}`), 404);
	});

	it('an id entry never elevates a caller whose email merely echoes it', async () => {
		// superAdmins holds an @-free id; a caller whose email local-part matches it
		// (but whose id does not) gains nothing.
		const attacker = reqAs('stranger_sub', 'user_admin@example.com', ['user_admin']);
		await expectError(await attacker('GET', `/projects/${pid}`), 404);
	});
});

describe('Project ETag / If-Match concurrency', () => {
	let bucket: MemoryBucket;
	let request: ReturnType<typeof createTestApi>['request'];

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		request = createTestApi({ bucket }).request;
	});

	const makeProject = async () =>
		expectOk(
			await request('POST', '/projects', { name: 'P', description: 'd' }),
			'projects.create',
			201,
		);

	it('GET returns a strong ETag of the resource version', async () => {
		const created = await makeProject();
		const res = await request('GET', `/projects/${created.id}`);
		expect(res.status).toBe(200);
		expect(res.headers.get('ETag')).toBe(`"${created.updated_at}"`);
	});

	it('PUT with a matching If-Match succeeds; a stale one is rejected (412)', async () => {
		const created = await makeProject();
		const etag = (await request('GET', `/projects/${created.id}`)).headers.get('ETag')!;

		await expectError(
			await request('PATCH', `/projects/${created.id}`, { name: 'X' }, { 'If-Match': '"stale"' }),
			412,
			'PRECONDITION_FAILED',
		);

		const ok = await expectOk(
			await request('PATCH', `/projects/${created.id}`, { name: 'New' }, { 'If-Match': etag }),
			'projects.update',
		);
		expect(ok.name).toBe('New');
	});

	it('DELETE rejects a stale If-Match (412) but works without a precondition', async () => {
		const created = await makeProject();
		await expectError(
			await request('DELETE', `/projects/${created.id}`, undefined, { 'If-Match': '"stale"' }),
			412,
			'PRECONDITION_FAILED',
		);
		await expectOk(await request('DELETE', `/projects/${created.id}`));
	});
});

describe('Keyset pagination', () => {
	let request: ReturnType<typeof createTestApi>['request'];

	beforeEach(async () => {
		request = createTestApi({ bucket: await createInitializedBucket() }).request;
	});

	it('pages through projects with a stable cursor and no overlap', async () => {
		const expected = (await expectPage(await request('GET', '/projects'), 'projects.list')).map(
			(p) => p.id,
		);
		for (let i = 0; i < 5; i++) {
			const project = await expectOk(
				await request('POST', '/projects', { name: `P${i}`, description: 'd' }),
				'projects.create',
				201,
			);
			expected.push(project.id);
		}

		const page1 = await expectOk(await request('GET', '/projects?limit=2'), 'projects.list');
		expect(page1.items).toHaveLength(2);
		expect(page1.next_cursor).toBeTruthy();

		const page2 = await expectOk(
			await request(
				'GET',
				`/projects?limit=2&cursor=${encodeURIComponent(z.string().parse(page1.next_cursor))}`,
			),
			'projects.list',
		);
		expect(page2.items).toHaveLength(2);

		const page3 = await expectOk(
			await request(
				'GET',
				`/projects?limit=2&cursor=${encodeURIComponent(z.string().parse(page2.next_cursor))}`,
			),
			'projects.list',
		);
		expect(page3.items).toHaveLength(2);
		expect(page3.next_cursor).toBeNull();

		const ids = [...page1.items, ...page2.items, ...page3.items].map((p: any) => p.id);
		expect(new Set(ids).size).toBe(6);
		expect(new Set(ids)).toEqual(new Set(expected));
	});

	it('rejects a malformed cursor (400)', async () => {
		await expectError(await request('GET', '/projects?cursor=not~base64'), 400);
	});

	describe('Idempotency-Key', () => {
		let bucket: MemoryBucket;
		let request: ReturnType<typeof createTestApi>['request'];
		const body = { name: 'Idem', description: 'd' };

		beforeEach(async () => {
			bucket = await createInitializedBucket();
			request = createTestApi({ bucket }).request;
		});

		it('same key twice creates one project and replays the response', async () => {
			const first = await expectOk(
				await request('POST', '/projects', body, { 'Idempotency-Key': 'key-1' }),
				'projects.create',
				201,
			);
			const second = await expectOk(
				await request('POST', '/projects', body, { 'Idempotency-Key': 'key-1' }),
				'projects.create',
				201,
			);

			expect(second).toEqual(first);
			expect(await expectPage(await request('GET', '/projects?q=Idem'))).toHaveLength(1);
		});

		it('different keys create two projects', async () => {
			await request('POST', '/projects', body, { 'Idempotency-Key': 'key-a' });
			await request('POST', '/projects', body, { 'Idempotency-Key': 'key-b' });

			expect(await expectPage(await request('GET', '/projects?q=Idem'))).toHaveLength(2);
		});

		it('no key preserves today’s behavior (each request creates a project)', async () => {
			await request('POST', '/projects', body);
			await request('POST', '/projects', body);

			expect(await expectPage(await request('GET', '/projects?q=Idem'))).toHaveLength(2);
		});

		it('scopes the key per user: the same key for another user still creates', async () => {
			const mine = await expectOk(
				await request('POST', '/projects', body, { 'Idempotency-Key': 'shared' }),
				'projects.create',
				201,
			);

			const other = createTestApi({ bucket, userId: uid('user_other') }).request;
			const theirs = await expectOk(
				await other('POST', '/projects', body, { 'Idempotency-Key': 'shared' }),
				'projects.create',
				201,
			);

			// The shared key did not dedupe across users — two distinct projects exist,
			// each visible only to its own owner (harness default is members-only).
			expect(theirs.id).not.toBe(mine.id);
			expect(await expectPage(await request('GET', '/projects?q=Idem'))).toHaveLength(1);
			expect(await expectPage(await other('GET', '/projects?q=Idem'))).toHaveLength(1);
		});
	});
});
