import { describe, expect, it, vi } from 'vitest';
import {
	AesGcmSecretCodec,
	createIntegrationId,
	defaultRegistry,
	paths,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
	MAX_INTEGRATIONS_PER_SCOPE,
} from '@marimo-hub/core';
import type { ProjectId, TokenGrant } from '@marimo-hub/core';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

const reader = uid('user_inventory');
const path = '/integrations/inventory';
const operation = 'integrations.inventory.list';
const connection = {
	kind: 'postgres',
	name: 'warehouse',
	config: { host: 'db.internal', database: 'analytics', username: 'svc', password: 'secret-value' },
};

async function nextPage(
	request: ReturnType<typeof createTestApi>['request'],
	cursor: string | null,
) {
	if (!cursor) throw new Error('Expected another inventory page');
	return expectOk(await request('GET', `${path}?cursor=${encodeURIComponent(cursor)}`), operation);
}

async function setup(now?: () => string) {
	const bucket = await createInitializedBucket();
	const codec = new AesGcmSecretCodec({ kek: '/ECMzY/eM7nlHPPNu+OM2wv0lWiFuHUScSJxNmh64N8=' });
	const options = { bucket, codec, registry: defaultRegistry(), now };
	const integrations = new ProjectIntegrationsStore(options);
	const org = new OrgIntegrationsStore(options);
	const api = (grant?: TokenGrant) =>
		createTestApi({
			bucket,
			userId: reader,
			deps: { integrations },
			subject: grant ? { credential: { kind: 'personal-access-token', grant } } : undefined,
		});
	const { request, deps } = api();
	const projects = deps.services.projects;
	async function project(name: string, role?: 'viewer' | 'editor' | 'app-user') {
		const { id } = await projects.createProject({ name, description: '' }, ACTOR);
		if (role) await projects.addMember(id, { user_id: reader }, role, ACTOR);
		return id;
	}
	async function addHeadlessDirectories(count: number, projectId?: ProjectId) {
		const integration = projectId ? paths.project(projectId).integration : paths.orgIntegration;
		for (let i = 0; i < count; i++) {
			await bucket.put(integration(createIntegrationId()).version(1), '{}');
		}
	}
	return {
		bucket,
		integrations,
		org,
		codec,
		request,
		api,
		project,
		projects,
		addHeadlessDirectories,
	};
}

describe('GET /integrations/inventory', () => {
	it('groups inherited IDs and keeps overrides in authorized projects', async () => {
		const { integrations, org, codec, request, project } = await setup();
		const first = await project('One', 'viewer');
		const second = await project('Two', 'editor');
		const third = await project('Three', 'viewer');
		const hidden = await project('Hidden');
		await project('Apps only', 'app-user');
		const inherited = await org.create(connection, ACTOR);
		const local = await integrations.create(first, connection, ACTOR);
		const other = await integrations.create(second, connection, ACTOR);
		await integrations.create(
			hidden,
			{ kind: 'agent_context', name: 'private', config: { instructions: 'Private' } },
			ACTOR,
		);

		const list = vi.spyOn(integrations, 'list');
		const decrypt = vi.spyOn(codec, 'decrypt');
		const response = await request('GET', path);
		expect(response.headers.get('cache-control')).toContain('no-store');
		const page = await expectOk(response, operation);
		expect(new Set(list.mock.calls.map(([id]) => id))).toEqual(new Set([first, second, third]));
		expect(decrypt).not.toHaveBeenCalled();
		expect(JSON.stringify(page)).not.toMatch(
			/config|db.internal|secret-value|private|Hidden|Apps only/,
		);
		expect(page).toMatchObject({
			total: 3,
			coverage: { partial: false, projects_scanned: 3 },
			next_cursor: null,
		});
		expect(page).not.toHaveProperty('facets');
		expect(page.items).toHaveLength(3);
		expect(page.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: local.id,
					projects: [{ project_id: first, project_name: 'One', shadowed: false }],
				}),
				expect.objectContaining({
					id: other.id,
					projects: [{ project_id: second, project_name: 'Two', shadowed: false }],
				}),
				expect.objectContaining({
					id: inherited.id,
					scope: 'org',
					projects: expect.arrayContaining([
						{ project_id: first, project_name: 'One', shadowed: true },
						{ project_id: second, project_name: 'Two', shadowed: true },
						{ project_id: third, project_name: 'Three', shadowed: false },
					]),
				}),
			]),
		);
	});

	it('accepts integration-only grants and enforces action and project scope on direct navigation', async () => {
		const { api, project, org, integrations } = await setup();
		const included = await project('Included', 'viewer');
		const excluded = await project('Excluded', 'editor');
		await org.create(connection, ACTOR);
		await integrations.create(excluded, { ...connection, name: 'outside' }, ACTOR);
		const list = vi.spyOn(integrations, 'list');
		const scoped = api({ actions: ['integration.read'], projects: [included] });
		const page = await expectOk(await scoped.request('GET', path), operation);
		expect(page.items).toMatchObject([{ projects: [{ project_id: included }] }]);
		expect(page.total).toBe(1);
		await expectError(await scoped.request('GET', `${path}?project_id=${excluded}`), 404);
		const denied = api({ actions: ['project.read'], projects: '*' });
		await expectError(await denied.request('GET', path), 403);
		expect(list).toHaveBeenCalledOnce();
	});

	it('rechecks a revoked role for cursors, direct navigation and project list links', async () => {
		const { projects, project, request, integrations, org } = await setup();
		const id = await project('Revoked', 'viewer');
		await org.create(connection, ACTOR);
		await integrations.create(id, connection, ACTOR);
		const selected = `${path}?project_id=${id}`;
		const page = await expectOk(await request('GET', `${path}?limit=1`), operation);
		await expectOk(await request('GET', selected), operation);
		await projects.removeMember(id, reader, ACTOR);
		const next = await nextPage(request, page.next_cursor);
		expect(next).toEqual({
			items: [],
			total: 0,
			next_cursor: null,
			coverage: { projects_scanned: 0, partial: false },
		});
		await expectError(await request('GET', selected), 404);
		await expectError(await request('GET', `/projects/${id}/integrations`), 403);
	});

	it('rechecks project membership and inheritance after purge and ID reuse', async () => {
		const { projects, project, api, request, integrations, org } = await setup();
		const inherited = await org.create(connection, ACTOR);
		const id = await project('Reporting', 'viewer');
		const local = await integrations.create(id, connection, ACTOR);
		const scoped = api({ actions: ['integration.read'], projects: [id] });
		const inventory = (pid = id) => scoped.request('GET', `${path}?project_id=${pid}`);
		const page = await expectOk(await inventory(), operation);
		expect(page.items.find((row) => row.id === inherited.id)?.projects).toMatchObject([
			{ project_id: id, shadowed: true },
		]);

		await projects.deleteProject(id, ACTOR);
		await expectError(await inventory(), 404);
		const fresh = await project('Reporting', 'viewer');
		await expectError(await inventory(fresh), 404);
		const defaults = await expectOk(await request('GET', `${path}?project_id=${fresh}`), operation);
		expect(defaults.items).toMatchObject([
			{ id: inherited.id, projects: [{ project_id: fresh, shadowed: false }] },
		]);

		await projects.hardDeleteProject(id);
		await projects.createProject({ name: 'Replacement', description: '' }, ACTOR, id);
		await expectError(await inventory(), 404);
		await projects.addMember(id, { user_id: reader }, 'viewer', ACTOR);
		const replacement = await expectOk(await inventory(), operation);
		expect(replacement.items).toMatchObject([
			{
				id: inherited.id,
				projects: [{ project_id: id, project_name: 'Replacement', shadowed: false }],
			},
		]);
		await expectError(await request('GET', `/projects/${id}/integrations/${local.id}`), 404);
	});

	it('keeps a cross-kind override on separate pages of a partial scan', async () => {
		const { project, request, org, integrations, addHeadlessDirectories } = await setup();
		const skipped = await project('Over budget', 'viewer');
		const included = await project('Included', 'viewer');
		const inherited = await org.create(connection, ACTOR);
		const local = await integrations.create(
			included,
			{ kind: 'custom_env', name: connection.name, config: { vars: { MODE: 'fixture' } } },
			ACTOR,
		);
		await addHeadlessDirectories(MAX_INTEGRATIONS_PER_SCOPE + 1, skipped);
		const first = await expectOk(await request('GET', `${path}?limit=1`), operation);
		const last = await nextPage(request, first.next_cursor);
		for (const page of [first, last]) {
			expect(page).toMatchObject({ total: 2, coverage: { partial: true, projects_scanned: 1 } });
			expect(page.items).toHaveLength(1);
		}
		expect(last.next_cursor).toBeNull();
		expect([...first.items, ...last.items]).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: inherited.id,
					projects: [expect.objectContaining({ project_id: included, shadowed: true })],
				}),
				expect.objectContaining({ id: local.id, kind: 'custom_env' }),
			]),
		);
	});

	it('reports partial coverage without counting an over-budget project', async () => {
		const { project, request, org, addHeadlessDirectories } = await setup();
		const skipped = await project('Over budget', 'viewer');
		const included = await project('Included', 'viewer');
		await org.create(connection, ACTOR);
		await addHeadlessDirectories(MAX_INTEGRATIONS_PER_SCOPE + 1, skipped);
		const page = await expectOk(await request('GET', path), operation);
		expect(page.coverage).toEqual({ partial: true, projects_scanned: 1 });
		expect(page.items).toMatchObject([{ projects: [{ project_id: included }] }]);
		expect(page.total).toBe(1);
	});

	it('keeps hidden projects out of counts and cursors for integration-only grants', async () => {
		const { project, api, projects, integrations, org } = await setup();
		const visible = await project('Visible', 'viewer');
		await integrations.create(visible, connection, ACTOR);
		await org.create(connection, ACTOR);
		const token = api({ actions: ['integration.read'], projects: '*' });
		const first = await expectOk(await token.request('GET', `${path}?limit=1`), operation);
		const labeled = await project('Restricted', 'viewer');
		const privateId = await project('Private');
		await projects.setSecurityLabels(
			labeled,
			{ classification: 'SECRET', compartments: [] },
			ACTOR,
		);
		for (const id of [labeled, privateId]) {
			await integrations.create(
				id,
				{ kind: 'agent_context', name: 'hidden', config: { instructions: 'Hidden' } },
				ACTOR,
			);
		}
		const scoped = api({ actions: ['integration.read'], projects: [privateId, labeled, visible] });
		const list = vi.spyOn(integrations, 'list');
		for (const { request } of [token, scoped]) {
			await expectError(await request('GET', '/projects'), 403);
			expect(await expectOk(await request('GET', `${path}?limit=1`), operation)).toEqual(first);
			await expectError(await request('GET', `${path}?project_id=${labeled}`), 404);
			const last = await nextPage(request, first.next_cursor);
			expect(last.items).toMatchObject([{ projects: [{ project_id: visible }] }]);
			expect(last.next_cursor).toBeNull();
			expect(last.total).toBe(2);
		}
		expect(new Set(list.mock.calls.map(([id]) => id))).toEqual(new Set([visible]));
		await projects.removeMember(visible, reader, ACTOR);
		list.mockClear();
		const revoked = await nextPage(scoped.request, first.next_cursor);
		expect(revoked).toMatchObject({
			total: 0,
			items: [],
			coverage: { projects_scanned: 0 },
		});
		expect(list).not.toHaveBeenCalled();
	});

	it('stops at an exhausted organization budget without rescanning it per project', async () => {
		const { bucket, project, request, addHeadlessDirectories } = await setup();
		for (let i = 0; i < 6; i++) await project(`Team ${i}`, 'viewer');
		await addHeadlessDirectories(MAX_INTEGRATIONS_PER_SCOPE + 1);
		const list = vi.spyOn(bucket, 'list');
		const page = await expectOk(await request('GET', path), operation);
		expect(page).toMatchObject({
			items: [],
			total: 0,
			coverage: { partial: true, projects_scanned: 0 },
		});
		expect(
			list.mock.calls.filter(([opts]) => opts?.prefix === paths.orgIntegrationsPrefix),
		).toHaveLength(1);
	});

	it('keeps shadowing consistent during an organization rename and rotation', async () => {
		const { project, request, integrations, org } = await setup();
		const inherited = await org.create(connection, ACTOR);
		for (const name of ['One', 'Two', 'Three', 'Four']) {
			await integrations.create(await project(name, 'viewer'), connection, ACTOR);
		}
		const list = integrations.list.bind(integrations);
		const rotation = Promise.withResolvers<void>();
		vi.spyOn(integrations, 'list')
			.mockImplementation(async (id, options) => {
				await rotation.promise;
				return list(id, options);
			})
			.mockImplementationOnce(async (id, options) => {
				const before = await list(id, options);
				await org.update(
					inherited.id,
					{
						name: 'rotated',
						enabled: false,
						config: { ...connection.config, password: 'rotated-secret' },
					},
					ACTOR,
				);
				rotation.resolve();
				return before;
			});
		const during = await expectOk(await request('GET', path), operation);
		const grouped = during.items.filter((entry) => entry.scope === 'org');
		expect(grouped).toMatchObject([{ id: inherited.id, name: 'warehouse', enabled: true }]);
		expect(grouped[0].projects.map((p) => p.shadowed)).toEqual([true, true, true, true]);

		const after = await expectOk(await request('GET', path), operation);
		const rotated = after.items.filter((entry) => entry.scope === 'org');
		expect(rotated).toMatchObject([{ id: inherited.id, name: 'rotated', enabled: false }]);
		expect(rotated[0].projects.map((p) => p.shadowed)).toEqual([false, false, false, false]);
		expect(JSON.stringify(after)).not.toContain('rotated-secret');
	});

	it('continues past a deleted anchor even after the remaining connection is updated', async () => {
		const { project, request, integrations } = await setup();
		const id = await project('Inventory', 'viewer');
		await integrations.create(id, connection, ACTOR);
		await integrations.create(id, { ...connection, name: 'another' }, ACTOR);
		const first = await expectOk(await request('GET', `${path}?limit=1`), operation);
		const entries = await integrations.list(id);
		const anchor = entries.find((entry) => entry.id === first.items[0].id)!;
		const remaining = entries.find((entry) => entry !== anchor)!;
		await integrations.delete(id, anchor.id, anchor.updated_at);
		await integrations.update(id, remaining.id, { enabled: false }, ACTOR);
		const next = await nextPage(request, first.next_cursor);
		expect(next.items).toMatchObject([{ id: remaining.id, enabled: false }]);
		expect(next.next_cursor).toBeNull();
	});

	it('bounds metadata and summary reads and loads the org tier once for many projects', async () => {
		const { bucket, project, api, org } = await setup();
		const inherited = await org.create(connection, ACTOR);
		for (let i = 0; i < 45; i++) await project(`Team ${i}`, 'viewer');
		const scoped = api({ actions: ['integration.read'], projects: '*' });
		const get = vi.spyOn(bucket, 'get');
		const list = vi.spyOn(bucket, 'list');
		const page = await expectOk(await scoped.request('GET', path), operation);
		expect(page.coverage).toEqual({ partial: true, projects_scanned: 32 });
		expect(page.items).toHaveLength(1);
		expect(page.items[0].projects).toHaveLength(32);
		expect({
			projectReads: get.mock.calls.filter(([key]) => key.endsWith('/project.json')).length,
			orgReads: get.mock.calls.filter(([key]) => key === paths.orgIntegration(inherited.id).head)
				.length,
			orgLists: list.mock.calls.filter(([opts]) => opts?.prefix === paths.orgIntegrationsPrefix)
				.length,
			projectLists: list.mock.calls.filter(
				([opts]) => opts?.prefix?.startsWith('projects/') && opts.prefix.endsWith('/integrations/'),
			).length,
		}).toEqual({ projectReads: 33, orgReads: 1, orgLists: 1, projectLists: 32 });
	});

	it('fails closed on a storage error and retries with fresh summaries on the next request', async () => {
		const { bucket, project, request, org } = await setup();
		await project('One', 'viewer');
		await org.create(connection, ACTOR);
		const list = bucket.list.bind(bucket);
		const failing = vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
			if (options?.prefix === paths.orgIntegrationsPrefix)
				throw new Error('private-storage-detail');
			return list(options);
		});
		const error = await expectError(await request('GET', path), 500, 'INTERNAL_ERROR');
		expect(error.message).not.toContain('private-storage-detail');
		failing.mockRestore();
		const recovered = await expectOk(await request('GET', path), operation);
		expect(recovered).toMatchObject({
			total: 1,
			coverage: { partial: false, projects_scanned: 1 },
		});
	});

	it('rejects malformed cursors before doing inventory work', async () => {
		const { project, integrations, request } = await setup();
		await project('One', 'viewer');
		const list = vi.spyOn(integrations, 'list');
		for (const cursor of ['invalid', btoa(JSON.stringify(['wrong', 'format']))]) {
			await expectError(await request('GET', `${path}?cursor=${encodeURIComponent(cursor)}`), 400);
		}
		expect(list).not.toHaveBeenCalled();
	});

	it('bounds repeated project names without splitting a multibyte character', async () => {
		const { project, request, integrations } = await setup();
		const prefix = 'x'.repeat(252);
		const id = await project(`${prefix}${'🌱'.repeat(250_000)}`, 'viewer');
		for (let i = 0; i < 8; i++) {
			await integrations.create(id, { ...connection, name: `warehouse-${i}` }, ACTOR);
		}
		const response = await request('GET', path);
		const size = (await response.clone().arrayBuffer()).byteLength;
		const page = await expectOk(response, operation);
		expect(size).toBeLessThan(5000);
		expect(page.total).toBe(8);
		expect(page.coverage.partial).toBe(false);
		for (const row of page.items) {
			expect(row.projects).toEqual([
				{ project_id: id, project_name: `${prefix}…`, shadowed: false },
			]);
		}
	});

	it('reserves head reads across scopes on every page, including missing heads', async () => {
		const { bucket, project, request, integrations, org, projects, addHeadlessDirectories } =
			await setup();
		await org.create(connection, ACTOR);
		for (let i = 0; i < 4; i++) {
			const id = await project(`Project ${i}`, 'viewer');
			await integrations.create(id, connection, ACTOR);
			await addHeadlessDirectories(299, id);
		}
		const get = vi.spyOn(bucket, 'get');
		const metadata = vi.spyOn(projects, 'findProject');
		const first = await expectOk(await request('GET', `${path}?limit=1`), operation);
		expect(first.coverage).toEqual({ partial: true, projects_scanned: 3 });
		expect(first.total).toBe(4);
		const headReads = () =>
			get.mock.calls.filter(([key]) => key.endsWith('/integration.json')).length;
		expect(headReads()).toBe(901);
		expect(metadata).toHaveBeenCalledTimes(4);
		const rest = await nextPage(request, first.next_cursor);
		expect(rest.coverage).toEqual(first.coverage);
		expect(rest.items).toHaveLength(3);
		expect(rest.next_cursor).toBeNull();
		expect(headReads()).toBe(1802);
		expect(metadata).toHaveBeenCalledTimes(8);
	});

	it('allows exactly the aggregate budget and preserves an exact 256-byte name', async () => {
		const { bucket, project, request, integrations, org, addHeadlessDirectories } = await setup();
		const name = '🌱'.repeat(64);
		const id = await project(name, 'viewer');
		await org.create(connection, ACTOR);
		await integrations.create(id, connection, ACTOR);
		await addHeadlessDirectories(MAX_INTEGRATIONS_PER_SCOPE - 1);
		await addHeadlessDirectories(MAX_INTEGRATIONS_PER_SCOPE - 1, id);
		const get = vi.spyOn(bucket, 'get');
		const page = await expectOk(await request('GET', `${path}?project_id=${id}`), operation);
		expect(page.coverage).toEqual({ partial: false, projects_scanned: 1 });
		expect(page.items).toHaveLength(2);
		expect(page.items[0].projects[0].project_name).toBe(name);
		expect(get.mock.calls.filter(([key]) => key.endsWith('/integration.json'))).toHaveLength(1000);
	});

	it('pages 600 connections with equal timestamps and repeated names', async () => {
		const { project, request, integrations } = await setup(() => '2026-01-01T00:00:00.000Z');
		const expected = new Set<string>();
		for (let i = 0; i < 30; i++) {
			const id = await project(`Team ${i}`, 'viewer');
			for (let j = 0; j < 20; j++) {
				const entry = await integrations.create(
					id,
					{ ...connection, name: `warehouse-${j}` },
					ACTOR,
				);
				expected.add(entry.id);
			}
		}
		const first = await expectOk(await request('GET', `${path}?limit=999`), operation);
		expect(first.items).toHaveLength(500);
		expect(first.total).toBe(600);
		expect(JSON.stringify(first)).not.toContain('secret-value');
		const last = await nextPage(request, first.next_cursor);
		expect(last.next_cursor).toBeNull();
		expect(last.total).toBe(600);
		expect(new Set([...first.items, ...last.items].map((row) => row.id))).toEqual(expected);
	});
});
