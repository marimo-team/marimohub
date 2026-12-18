import { describe, expect, it, vi } from 'vitest';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { createTestApi, expectOk, expectError } from '../testing';
import type { SandboxConfig } from '../context';

const sandbox = {
	bucket: { name: 'test', endpoint: '' },
	hostname: 'localhost',
	workdir: '/workspace',
	persistWorkspace: 'source',
	browserRuntimeUrl: 'https://{id}.wasm.example/',
} satisfies SandboxConfig;
async function fixture(enabled = true) {
	const api = createTestApi({
		deps: {
			sandbox: { ...sandbox, browserRuntimeUrl: enabled ? sandbox.browserRuntimeUrl : undefined },
		},
	});
	await api.deps.services.catalog.initialize(ACTOR);
	const project = await api.deps.services.projects.createProject(
		{ name: 'Browser', description: '' },
		ACTOR,
	);
	const notebook = await api.deps.services.notebooks.createNotebook(
		project.id,
		{ title: 'Example', description: '', code: 'original' },
		ACTOR,
	);
	return {
		...api,
		pid: project.id,
		nid: notebook.id,
		path: `/projects/${project.id}/notebooks/${notebook.id}`,
	};
}
describe('browser source', () => {
	it('rechecks edit authorization after the browser loads source', async () => {
		const { bucket, deps, pid, nid, path } = await fixture();
		const editor = uid('browser-editor');
		await deps.services.projects.addMember(pid, { user_id: editor }, 'editor', ACTOR);
		const api = createTestApi({ bucket, userId: editor, deps: { sandbox } });
		const response = await api.request('GET', `${path}/content?editor=browser`);
		await expectOk(response);
		await deps.services.projects.updateMemberRole(pid, editor, 'viewer', ACTOR);
		await expectError(
			await api.request(
				'PATCH',
				path,
				{ code: 'unauthorized' },
				{
					'If-Match': response.headers.get('etag')!,
				},
			),
			403,
		);
		expect(await deps.services.notebooks.getNotebookContent(pid, nid)).toBe('original');
	});
	it.each([{ python_version: '3.12' }, { marimo_version: '0.24.0' }])(
		'rejects pinned runtime %j',
		async (runtime) => {
			const { request, deps, pid } = await fixture();
			const notebook = await deps.services.notebooks.createNotebook(
				pid,
				{
					title: 'Pinned runtime',
					description: '',
					code: 'original',
					runtime,
				},
				ACTOR,
			);
			await expectError(
				await request('GET', `/projects/${pid}/notebooks/${notebook.id}/content?editor=browser`),
				409,
			);
		},
	);

	it('loads authorized source and uses its precondition for normal versioned saves', async () => {
		const { request, path, deps, pid, nid } = await fixture();
		const response = await request('GET', `${path}/content?editor=browser`);
		expect(response.headers.get('cache-control')).toContain('no-store');
		expect(await expectOk(response)).toEqual({ code: 'original', title: 'Example' });
		const etag = response.headers.get('etag')!;
		await expectOk(
			await request('PATCH', path, { code: 'saved in browser' }, { 'If-Match': etag }),
		);
		await expectError(
			await request('PATCH', path, { code: 'stale browser' }, { 'If-Match': etag }),
			412,
		);
		expect(await deps.services.notebooks.getNotebookContent(pid, nid)).toBe('saved in browser');
		expect((await deps.services.notebooks.listVersions(pid, nid)).length).toBeGreaterThan(1);
	});
	it('is disabled unless configured', async () => {
		const { request, path } = await fixture(false);
		await expectError(await request('GET', `${path}/content?editor=browser`), 404);
	});
	it('requires edit authorization', async () => {
		const { bucket, deps, pid, path } = await fixture();
		const viewer = uid('viewer');
		await deps.services.projects.addMember(pid, { user_id: viewer }, 'viewer', ACTOR);
		const api = createTestApi({ bucket, userId: viewer, deps: { sandbox } });
		expect(await expectOk(await api.request('GET', `${path}/content`))).toEqual({
			code: 'original',
		});
		await expectError(await api.request('GET', `${path}/content?editor=browser`), 403);
		const anonymous = createTestApi({
			bucket,
			deps: { authenticator: { authenticate: async () => null } },
		});
		await expectError(await anonymous.request('GET', `${path}/content?editor=browser`), 401);
	});
	it('rejects a persistent editor both during loading and after a browser has loaded', async () => {
		const { request, path, deps, pid, nid } = await fixture();
		const response = await request('GET', `${path}/content?editor=browser`);
		await deps.services.sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			mode: 'edit',
		});
		await expectError(await request('GET', `${path}/content?editor=browser`), 409);
		await expectError(
			await request(
				'PATCH',
				path,
				{ code: 'replacement' },
				{ 'If-Match': response.headers.get('etag')! },
			),
			409,
		);
		expect(await deps.services.notebooks.getNotebookContent(pid, nid)).toBe('original');
	});
	it('does not silently ignore a requested container image', async () => {
		const { request, deps, pid } = await fixture();
		const notebook = await deps.services.notebooks.createNotebook(
			pid,
			{ title: 'Native', description: '', code: 'original', base_image: 'python:custom' },
			ACTOR,
		);
		await expectError(
			await request('GET', `/projects/${pid}/notebooks/${notebook.id}/content?editor=browser`),
			409,
		);
	});
	it('accepts exactly one concurrent save from two tabs on the same revision', async () => {
		const { request, path, deps, pid, nid } = await fixture();
		const tabs = await Promise.all([
			request('GET', `${path}/content?editor=browser`),
			request('GET', `${path}/content?editor=browser`),
		]);
		const [first, second] = tabs.map((response) => response.headers.get('etag'));
		expect(first).toBeTruthy();
		expect(first).toBe(second);
		const versions = await deps.services.notebooks.listVersions(pid, nid);
		const saves = await Promise.all(
			tabs.map(async (tab, index) => {
				const code = `tab ${index}`;
				const response = await request(
					'PATCH',
					path,
					{ code },
					{ 'If-Match': tab.headers.get('etag')! },
				);
				return { code, response };
			}),
		);
		expect(saves.map(({ response }) => response.status).sort((a, b) => a - b)).toEqual([200, 412]);
		const winner = saves.find(({ response }) => response.ok)!;
		const reloaded = await request('GET', `${path}/content?editor=browser`);
		expect(reloaded.headers.get('etag')).toBe(winner.response.headers.get('etag'));
		expect(await expectOk(reloaded, 'notebooks.content')).toMatchObject({ code: winner.code });
		expect(await deps.services.notebooks.listVersions(pid, nid)).toHaveLength(versions.length + 1);
	});

	it('does not let browser editing bypass Git source ownership', async () => {
		const { request, pid } = await fixture();
		const { notebook } = await expectOk(
			await request('POST', `/projects/${pid}/notebooks/git`, {
				title: 'Synced',
				description: '',
				repo: 'org/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			}),
			'notebooks.create-git',
			201,
		);
		await expectError(
			await request('GET', `/projects/${pid}/notebooks/${notebook.id}/content?editor=browser`),
			409,
		);
	});

	it('rejects an unknown editor instead of falling back to a read without a precondition', async () => {
		const { request, path } = await fixture();
		await expectError(await request('GET', `${path}/content?editor=unknown`), 422);
	});

	it('reads source only after an in-flight source write releases its lease', async () => {
		const { request, deps, pid, nid, path } = await fixture();
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const mutation = deps.services.notebooks.workspace.withMutation(pid, nid, {}, async () => {
			entered.resolve();
			await gate.promise;
		});
		await entered.promise;
		const queued = vi.spyOn(deps.services.notebooks.workspace, 'withMutation');
		const read = vi.spyOn(deps.services.notebooks, 'getNotebookContent');
		const response = request('GET', `${path}/content?editor=browser`);
		try {
			await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
			expect(read).not.toHaveBeenCalled();
		} finally {
			gate.resolve();
			await mutation;
		}
		await expectOk(await response);
		expect(read).toHaveBeenCalledOnce();
	});
});
