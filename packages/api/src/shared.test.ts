import {
	NotebookId,
	ProjectId,
	createProjectId,
	createSandboxId,
	createPreviewId,
	createServices,
	ForbiddenError,
	NotFoundError,
	paths,
} from '@marimo-hub/core';
import {
	ACTOR,
	MemoryBucket,
	makeProject,
	uid,
	makeFakeSandbox,
	fakeComputeFrom,
} from '@marimo-hub/core/testing';
import { createTestApi, expectOk } from './testing';
import { createRoute, z } from '@hono/zod-openapi';
import { describe, it, expect, expectTypeOf, vi } from 'vitest';

import {
	assertProjectRole,
	assertSessionAccess,
	assertSessionControl,
	canDeploymentAction,
	createApp,
	initializeForSubject,
	loadVisibleProject,
	loadAuthorizedNotebook,
	loadAuthorizedNotebookMeta,
	ErrorResponseSchema,
	extensibleResponseEnum,
	jsonBody,
	jsonContent,
	NotebookIdParam,
	ProjectIdParam,
	resolvePublicBaseUrl,
	sessionRetirer,
	SessionIdParam,
} from './shared';

describe('project creation standing', () => {
	const owner = { id: uid('creation_owner'), email: 'owner@example.com' };
	const stakeholder = { id: uid('creation_stakeholder'), email: 'stakeholder@example.com' };

	it('fails closed when membership resolution is unavailable', async () => {
		expect(
			await canDeploymentAction(stakeholder, 'project.create', {
				policy: { defaultRole: 'manager' },
			}),
		).toBe(false);
	});

	it('resolves explicit memberships again after a role change', async () => {
		const bucket = new MemoryBucket();
		const services = createServices(bucket);
		await services.catalog.initialize(owner.id);
		const project = await services.projects.createProject(
			{ name: 'Apps', description: '' },
			owner.id,
		);
		await services.projects.addMember(
			project.id,
			{ user_id: stakeholder.id },
			'app-user',
			owner.id,
		);
		const deps = { services, policy: { defaultRole: 'manager' as const } };
		expect(await canDeploymentAction(stakeholder, 'project.create', deps)).toBe(false);
		await services.projects.updateMemberRole(project.id, stakeholder.id, 'viewer', owner.id);
		expect(await canDeploymentAction(stakeholder, 'project.create', deps)).toBe(true);
		await services.projects.updateMemberRole(project.id, stakeholder.id, 'app-user', owner.id);
		expect(await canDeploymentAction(stakeholder, 'project.create', deps)).toBe(false);
	});

	it('uses current app-only resolution for bootstrap without scanning initialized projects', async () => {
		const bucket = new MemoryBucket();
		const services = createServices(bucket);
		const appOnly = vi.spyOn(services.projects, 'isAppOnly').mockResolvedValue(true);
		const deps = { bucket, services, policy: { defaultRole: 'manager' as const } };
		await initializeForSubject(deps, stakeholder);
		expect(appOnly).toHaveBeenCalledWith(stakeholder, deps.policy);
		expect(await services.projects.listProjects()).toEqual([]);

		appOnly.mockResolvedValue(false);
		await initializeForSubject(deps, stakeholder);
		expect(await services.projects.listProjects()).toHaveLength(1);
		expect(appOnly).toHaveBeenCalledTimes(2);
		await initializeForSubject(deps, stakeholder);
		expect(appOnly).toHaveBeenCalledTimes(2);
	});
});

describe('resolvePublicBaseUrl', () => {
	it('uses the public host and forwarded protocol behind a reverse proxy', async () => {
		const app = createApp();
		app.get('/base', (c) => c.text(resolvePublicBaseUrl(c)));

		const response = await app.request('http://api.internal/base', {
			headers: { host: 'hub.example.com', 'x-forwarded-proto': 'https, http' },
		});

		expect(await response.text()).toBe('https://hub.example.com');
	});

	it('treats a whitespace-only configured URL as unset', async () => {
		const app = createApp();
		app.get('/base', (c) => c.text(resolvePublicBaseUrl(c, '   ')));

		const response = await app.request('http://api.internal/base', {
			headers: { host: 'hub.example.com', 'x-forwarded-proto': 'https' },
		});

		expect(await response.text()).toBe('https://hub.example.com');
	});

	it.each([
		['https://hub.example.com', 'https://hub.example.com'],
		['https://hub.example.com/', 'https://hub.example.com'],
		['https://hub.example.com/base', 'https://hub.example.com/base'],
		['https://hub.example.com/base/', 'https://hub.example.com/base'],
		['https://hub.example.com/base///?ignored=1#ignored', 'https://hub.example.com/base'],
	] as const)('normalizes configured public URL %s', async (configured, expected) => {
		const app = createApp();
		app.get('/base', (c) => c.text(resolvePublicBaseUrl(c, configured)));

		expect(await (await app.request('http://api.internal/base')).text()).toBe(expected);
	});
});

describe('extensibleResponseEnum', () => {
	const schema = z.object({
		root_kind: extensibleResponseEnum(['bucket', 'container'], 'bucket'),
	});

	it('preserves known literals and normalizes future values', () => {
		expect(schema.parse({ root_kind: 'bucket' })).toEqual({ root_kind: 'bucket' });
		expect(schema.parse({ root_kind: 'future-root' })).toEqual({ root_kind: 'unknown' });
		expect(schema.safeParse({}).success).toBe(false);
		expect(schema.safeParse({ root_kind: 1 }).success).toBe(false);
	});

	it('exposes a closed output union with an unknown fallback', () => {
		const parsed = schema.parse({ root_kind: 'container' });
		expectTypeOf(parsed.root_kind).toEqualTypeOf<'bucket' | 'container' | 'unknown'>();
	});
});

// Seed a project's meta object directly so we can pin arbitrary members/roles
// without going through the catalog/snapshot machinery.
async function seedProject(
	bucket: MemoryBucket,
	overrides: Parameters<typeof makeProject>[0] = {},
) {
	const project = makeProject(overrides);
	await bucket.put(paths.project(project.id).meta, JSON.stringify(project));
	return project;
}

describe('assertProjectRole', () => {
	it('passes when the owner (implicit admin) meets a manager-tier action', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, { owner: uid('owner-1'), members: [] });
		const { projects } = createServices(bucket);

		// Returns the loaded project (callers reuse it without a second fetch).
		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('owner-1'), email: 'owner-1@example.com' },
				'project.update',
			),
		).resolves.toMatchObject({
			id,
		});
	});

	it('passes when a member exceeds the action tier (editor satisfies a viewer-tier action)', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, {
			owner: uid('someone-else'),
			members: [{ user_id: uid('editor-1'), role: 'editor' }],
		});
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('editor-1'), email: 'editor-1@example.com' },
				'integration.read',
			),
		).resolves.toMatchObject({ id });
	});

	it('passes when a manager meets a manager-tier action', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, {
			owner: uid('someone-else'),
			members: [{ user_id: uid('manager-1'), role: 'manager' }],
		});
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('manager-1'), email: 'manager-1@example.com' },
				'project.update',
			),
		).resolves.toMatchObject({ id });
	});

	it('throws ForbiddenError when the member role is below the action tier (viewer < editor)', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, {
			owner: uid('someone-else'),
			members: [{ user_id: uid('viewer-1'), role: 'viewer' }],
		});
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('viewer-1'), email: 'viewer-1@example.com' },
				'notebook.write',
			),
		).rejects.toThrow(new ForbiddenError(`Requires 'editor' role on project ${id}`));
	});

	it('identifies a PAT action denial instead of blaming the project role', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, { owner: uid('owner-1'), members: [] });
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{
					id: uid('owner-1'),
					email: 'owner-1@example.com',
					credential: {
						kind: 'personal-access-token',
						grant: { actions: ['project.read'], projects: '*' },
					},
				},
				'notebook.write',
			),
		).rejects.toThrow(
			new ForbiddenError(`Token grant does not permit 'notebook.write' on project ${id}`),
		);
	});

	it('names the action tier and masks hidden projects with the canonical messages', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, { owner: uid('someone-else'), members: [] });
		const { projects } = createServices(bucket);
		const stranger = { id: uid('stranger'), email: 'stranger@example.com' };

		// 403 messages carry the rule tier, not the action name.
		await expect(assertProjectRole(projects, id, stranger, 'project.update')).rejects.toThrow(
			`Requires 'manager' role on project ${id}`,
		);
		// 404 masking uses the same message as a truly nonexistent project.
		await expect(loadVisibleProject(projects, id, stranger)).rejects.toThrow(
			`Project ${id} not found`,
		);
	});

	it('throws ForbiddenError for a non-member', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, { owner: uid('someone-else'), members: [] });
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('stranger'), email: 'stranger@example.com' },
				'integration.read',
			),
		).rejects.toBeInstanceOf(ForbiddenError);
	});

	it('throws NotFoundError when the project does not exist', async () => {
		const bucket = new MemoryBucket();
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				createProjectId(),
				{ id: uid('anyone'), email: 'anyone@example.com' },
				'integration.read',
			),
		).rejects.toBeInstanceOf(NotFoundError);
	});

	it('admits a non-member super admin to manager-tier actions', async () => {
		const bucket = new MemoryBucket();
		const { id } = await seedProject(bucket, { owner: uid('someone-else'), members: [] });
		const { projects } = createServices(bucket);

		await expect(
			assertProjectRole(
				projects,
				id,
				{ id: uid('god'), email: 'god@example.com' },
				'project.update',
				{
					policy: { superAdmins: ['god@example.com'] },
				},
			),
		).resolves.toMatchObject({ id });
	});
});

describe('session authorization assertions', () => {
	const owner = uid('session-owner');
	const editor = uid('other-editor');
	const manager = uid('other-manager');
	const admin = uid('other-admin');
	const project = makeProject({
		owner,
		members: [
			{ user_id: editor, role: 'editor' },
			{ user_id: manager, role: 'manager' },
			{ user_id: admin, role: 'admin' },
		],
	});
	const session = {
		mode: 'edit' as const,
		ephemeral: false,
		user_id: owner,
		editor_sandbox_sharing: 'exclusive' as const,
	};

	it.each([
		{ mode: 'edit', ephemeral: false, attach: false },
		{ mode: 'edit', ephemeral: true, attach: false },
		{ mode: 'app', ephemeral: false, attach: true },
	] as const)(
		'enforces app-user session gates directly for $mode (ephemeral: $ephemeral)',
		async ({ mode, ephemeral, attach }) => {
			const subject = { id: editor, email: 'editor@example.com' };
			const restricted = { ...project, members: [{ user_id: editor, role: 'app-user' as const }] };
			const owned = { ...session, user_id: editor, mode, ephemeral };
			const deps = {
				policy: { defaultRole: 'manager' as const, viewerMode: 'ephemeral-sandbox' as const },
			};
			const access = assertSessionAccess(restricted, owned, subject, deps);
			if (attach) await expect(access).resolves.toEqual({ allowed: true, role: 'app-user' });
			else await expect(access).rejects.toThrow(ForbiddenError);
			await expect(assertSessionControl(restricted, owned, subject, deps)).rejects.toThrow(
				ForbiddenError,
			);
		},
	);

	it('denies a non-owner editor instead of falling back to project role', async () => {
		const subject = { id: editor, email: 'editor@example.com' };
		await expect(assertSessionAccess(project, session, subject, {})).rejects.toThrow(
			ForbiddenError,
		);
		await expect(assertSessionControl(project, session, subject, {})).rejects.toThrow(
			ForbiddenError,
		);
	});

	it('denies admin attach while preserving force-stop authority', async () => {
		const subject = { id: admin, email: 'admin@example.com' };
		await expect(assertSessionAccess(project, session, subject, {})).rejects.toThrow(
			ForbiddenError,
		);
		await expect(assertSessionControl(project, session, subject, {})).resolves.toBeUndefined();
	});

	it('denies manager attach while preserving force-stop authority', async () => {
		const subject = { id: manager, email: 'manager@example.com' };
		await expect(assertSessionAccess(project, session, subject, {})).rejects.toThrow(
			ForbiddenError,
		);
		await expect(assertSessionControl(project, session, subject, {})).resolves.toBeUndefined();
	});
});

describe('path param schemas', () => {
	const VALID_PID = 'proj-7h2k9qm4xz7rp3w8';
	const VALID_NID = 'nb-3w8h2k9qm4xz7rp3';
	const VALID_SID = 'sess-9qm4xz7rp3w8h2k9';

	it('ProjectIdParam accepts a valid pid and rejects a malformed one', () => {
		expect(ProjectIdParam.safeParse({ pid: VALID_PID }).success).toBe(true);
		expect(ProjectIdParam.safeParse({ pid: 'nb-7h2k9qm4xz7rp3w8' }).success).toBe(false);
		expect(ProjectIdParam.safeParse({ pid: 'proj-TOOSHORT' }).success).toBe(false);
	});

	it('NotebookIdParam requires BOTH a valid pid and nid', () => {
		expect(NotebookIdParam.safeParse({ pid: VALID_PID, nid: VALID_NID }).success).toBe(true);
		expect(NotebookIdParam.safeParse({ pid: VALID_PID }).success).toBe(false);
		expect(NotebookIdParam.safeParse({ pid: 'bad', nid: VALID_NID }).success).toBe(false);
	});

	it('SessionIdParam requires pid, nid AND sid', () => {
		expect(
			SessionIdParam.safeParse({ pid: VALID_PID, nid: VALID_NID, sid: VALID_SID }).success,
		).toBe(true);
		expect(
			SessionIdParam.safeParse({ pid: VALID_PID, nid: VALID_NID, sid: 'sess-bad' }).success,
		).toBe(false);
	});
});

describe('createApp defaultHook', () => {
	// A throwaway app mounting one route whose body must validate, so we can drive
	// the shared defaultHook directly rather than through a full domain route.
	function appWithEchoRoute() {
		const app = createApp();
		const Body = z.object({ n: z.number(), label: z.string().min(1) });
		const route = createRoute({
			method: 'post',
			path: '/echo',
			request: { body: jsonBody(Body) },
			responses: {
				200: jsonContent(Body, 'ok'),
				422: jsonContent(ErrorResponseSchema, 'Validation error'),
			},
		});
		// Minimal handler; only the valid path is exercised here.
		app.openapi(route, (c) => c.json(c.req.valid('json'), 200));
		return app;
	}

	it('passes a valid body through to the handler (no hook interception)', async () => {
		const res = await appWithEchoRoute().request('/echo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ n: 1, label: 'ok' }),
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ n: 1, label: 'ok' });
	});

	it('rejects an invalid body with a 422 VALIDATION_ERROR envelope', async () => {
		const res = await appWithEchoRoute().request('/echo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ label: '' }), // n missing, label empty
		});

		expect(res.status).toBe(422);
		const body = (await res.json()) as {
			success: boolean;
			error: {
				code: string;
				message: string;
				details: { field: string; message: string }[];
			};
		};
		expect(body.success).toBe(false);
		expect(body.error.code).toBe('VALIDATION_ERROR');
		expect(body.error.message).toContain('n:');
		expect(body.error.message).toContain('label:');
		expect(body.error.details).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ field: 'n' }),
				expect.objectContaining({ field: 'label' }),
			]),
		);
	});
});

describe('retireLiveSessions lifecycle filter', () => {
	it('destroys a running editor session without capture when its notebook is deleted', async () => {
		const { request, deps } = createTestApi();
		const project = await expectOk(
			await request('POST', '/projects', { name: 'EditorProj', description: 'd' }),
			'projects.create',
			201,
		);
		const create = async () =>
			NotebookId.parse(
				(
					await expectOk(
						await request('POST', `/projects/${project.id}/notebooks`, {
							title: 'N',
							description: '',
							code: '',
						}),
						'notebooks.create',
						201,
					)
				).id,
			);
		const pid = ProjectId.parse(project.id);
		const [deleted, kept] = [await create(), await create()];
		const editor = async (nid: NotebookId) => {
			const session = await deps.services.sessions.createSession({
				project_id: pid,
				notebook_id: nid,
				user_id: ACTOR,
				mode: 'edit',
			});
			await deps.services.sessions.setRunning(pid, session.session_id, 'https://kernel.example');
			return session.session_id;
		};
		const [stopped, untouched] = [await editor(deleted), await editor(kept)];
		const requestStop = vi.spyOn(deps.services.sessions, 'requestStop');

		expect((await request('DELETE', `/projects/${project.id}/notebooks/${deleted}`)).status).toBe(
			200,
		);

		expect((await deps.services.sessions.getSession(pid, stopped)).status).toBe('terminated');
		expect((await deps.services.sessions.getSession(pid, untouched)).status).toBe('running');
		expect(
			(await deps.services.sessions.listActiveByProject(pid)).map((s) => s.session_id),
		).toEqual([untouched]);
		// no capture: a stop request would commit a save to the deleted notebook
		expect(requestStop).not.toHaveBeenCalled();
	});

	it.each([
		['notebook', 'retained'],
		['notebook', 'uncertain'],
		['project', 'retained'],
		['project', 'uncertain'],
	] as const)(
		'discards a %s editor with a %s stop and retries destruction',
		async (scope, outcome) => {
			const { instance } = makeFakeSandbox();
			const destroy = vi
				.spyOn(instance, 'destroy')
				.mockRejectedValueOnce(new Error('provider unavailable'));
			const { request, deps } = createTestApi({ compute: fakeComputeFrom(instance) });
			await deps.services.catalog.initialize(ACTOR);
			const project = await deps.services.projects.createProject(
				{ name: 'P', description: '' },
				ACTOR,
			);
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{
					title: 'N',
					description: '',
					code: '',
				},
				ACTOR,
			);
			const { sessions, notebooks } = deps.services;
			const editor = await sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: ACTOR,
				mode: 'edit',
				sandbox_id: createSandboxId(),
			});
			await sessions.setRunning(project.id, editor.session_id, 'https://kernel.example');
			const requested = await sessions.requestStop(project.id, editor.session_id);
			const lease = crypto.randomUUID();
			const claimed = await sessions.claimStop(requested, lease);
			expect(claimed).not.toBeNull();
			await sessions.updateStop(claimed!, lease, {
				outcome,
				runtime_state: 'unknown',
				failure: { code: 'CAPTURE_UNAVAILABLE', retryable: true },
			});
			const capture = vi.spyOn(notebooks, 'commitSession');
			expect(await sessions.countActiveForUser(ACTOR)).toBe(1);
			const url =
				scope === 'project'
					? `/projects/${project.id}`
					: `/projects/${project.id}/notebooks/${notebook.id}`;
			expect((await request('DELETE', url)).status).toBe(200);
			const retry = await sessions.getSession(project.id, editor.session_id);
			expect(destroy).toHaveBeenCalledOnce();
			expect(retry.stop).toMatchObject({
				force: true,
				previous_id: requested.stop!.id,
				outcome: 'stopping',
			});
			expect(retry.stop!.id).not.toBe(requested.stop!.id);
			await sessionRetirer(deps).stop(retry);
			expect(destroy).toHaveBeenCalledTimes(2);
			expect(capture).not.toHaveBeenCalled();
			expect(await sessions.getSession(project.id, editor.session_id)).toMatchObject({
				status: 'terminated',
				sandbox_reclaimed_at: expect.any(String),
				stop: { outcome: 'stopped', finalized_at: expect.any(String) },
			});
			expect(await sessions.countActiveForUser(ACTOR)).toBe(0);
		},
	);

	it('retires an app session that is still starting when the project is deleted', async () => {
		const { request, deps } = createTestApi();
		const project = await expectOk(
			await request('POST', '/projects', { name: 'AppProj', description: 'd' }),
			'projects.create',
			201,
		);
		const notebook = await expectOk(
			await request('POST', `/projects/${project.id}/notebooks`, {
				title: 'N',
				description: '',
				code: '',
			}),
			'notebooks.create',
			201,
		);
		const pid = ProjectId.parse(project.id);
		const nid = NotebookId.parse(notebook.id);
		const starting = await deps.services.sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			mode: 'app',
		});
		const running = await deps.services.sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			mode: 'app',
		});
		await deps.services.sessions.setRunning(pid, running.session_id, 'https://kernel.example');

		expect((await request('DELETE', `/projects/${project.id}`)).status).toBe(200);

		expect((await deps.services.sessions.getSession(pid, running.session_id)).status).toBe(
			'terminated',
		);
		expect((await deps.services.sessions.getSession(pid, starting.session_id)).status).toBe(
			'terminated',
		);
	});
});

describe('notebook metadata authorization', () => {
	it.each(['allowed', 'labels', 'deleted', 'preview'] as const)(
		'matches the full gate for %s notebooks without reading source or README',
		async (state) => {
			const bucket = new MemoryBucket();
			const services = createServices(bucket);
			await services.catalog.initialize(ACTOR);
			const project = await services.projects.createProject({ name: 'P', description: '' }, ACTOR);
			const notebook = await services.notebooks.createNotebook(
				project.id,
				{ title: 'N', description: '', code: 'x = 1' },
				ACTOR,
			);
			const detail = await services.notebooks.getNotebook(project.id, notebook.id);
			if (state === 'labels')
				detail.meta.security_labels = { classification: 'SECRET', compartments: [] };
			if (state === 'deleted') detail.meta.status = 'deleted';
			if (state === 'preview')
				detail.meta.preview = { notebook_id: notebook.id, preview_id: createPreviewId() };
			const nb = paths.project(project.id).notebook(notebook.id);
			if (state === 'preview') {
				await bucket.delete(nb.meta);
				await bucket.put(nb.previewMeta, JSON.stringify(detail.meta));
			} else {
				await bucket.put(nb.meta, JSON.stringify(detail.meta));
			}
			const full = vi.spyOn(services.notebooks, 'getNotebook');
			const meta = vi.spyOn(services.notebooks, 'getNotebookMeta');
			const get = vi.spyOn(bucket, 'get');
			const head = vi.spyOn(bucket, 'head');
			const deps = { services, policy: {} };
			const user = { id: ACTOR, email: 'actor@example.com' };
			for (const gate of [loadAuthorizedNotebook, loadAuthorizedNotebookMeta]) {
				get.mockClear();
				head.mockClear();
				const result = gate(deps, project, notebook.id, user, 'notebook.write');
				if (state === 'allowed') await expect(result).resolves.toBeDefined();
				else await expect(result).rejects.toBeInstanceOf(NotFoundError);
			}
			expect(full).toHaveBeenCalledOnce();
			expect(meta).toHaveBeenCalledWith(project.id, notebook.id, { consistency: 'validated' });
			const keys = [...get.mock.calls, ...head.mock.calls].map(([key]) => key);
			expect(keys).toContain(state === 'preview' ? nb.previewMeta : nb.meta);
			if (state === 'preview') expect(keys).not.toContain(nb.meta);
			expect(keys).not.toContain(nb.source);
			expect(keys).not.toContain(nb.readme);
		},
	);
});
