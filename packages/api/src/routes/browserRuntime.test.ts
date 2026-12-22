import { describe, expect, it, vi } from 'vitest';
import { createServices, paths, WORKSPACE_LIMITS } from '@marimo-hub/core';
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
		expect(await expectOk(response)).toMatchObject({
			code: 'original',
			title: 'Example',
			workspace: { entry: 'notebook.py', files: [{ path: 'pyproject.toml' }], directories: [] },
		});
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

async function workspaceFixture() {
	const fixtureApi = await fixture();
	const { app, request, path, deps, pid, nid } = fixtureApi;
	const workspace = deps.services.notebooks.workspace;
	const bytes = (text: string) => new TextEncoder().encode(text);
	const write = (name: string, text: string) => workspace.write(pid, nid, name, bytes(text), ACTOR);
	await write('data/input.bin', 'before');
	await workspace.createDirectory(pid, nid, 'empty');
	const launch = await request('GET', `${path}/content?editor=browser`);
	const { workspace: manifest } = await expectOk(launch, 'notebooks.content');
	if (!manifest) throw new Error('Missing workspace');
	const etag = launch.headers.get('etag')!;
	const save = (
		changes: Record<string, unknown> = {},
		uploads: Uint8Array<ArrayBuffer>[] = [],
		token = etag,
		client = app,
	) => {
		const body = new FormData();
		body.append(
			'manifest',
			JSON.stringify({
				code: 'changed',
				files: [],
				deleted: [],
				directories: [],
				removedDirectories: [],
				revision: manifest.revision,
				...changes,
			}),
		);
		for (const file of uploads) body.append('files', new Blob([file]), 'file');
		return client.request(`/api/v1${path}/workspace/sync`, {
			method: 'PUT',
			body,
			headers: { 'If-Match': token },
		});
	};
	const read = async (name: string) => (await workspace.read(pid, nid, name)).bytes;
	return { ...fixtureApi, save, read, write, manifest, etag };
}

describe('browser workspace sync', () => {
	it('publishes browser edits to versioned folders with the source and restores both together', async () => {
		const { save, read, request, path, deps, pid, nid } = await workspaceFixture();
		const { notebooks } = deps.services;
		const encode = (text: string) => new TextEncoder().encode(text);
		const view = 'studio/views/report.html';
		const removed = 'studio/old.html';
		const added = 'studio/new.html';
		await notebooks.commitSession(
			pid,
			nid,
			{
				code: 'original',
				supportingRoots: ['studio'],
				supportingFiles: new Map([
					[view, encode('A')],
					[removed, encode('old')],
				]),
			},
			ACTOR,
		);
		const version = (await notebooks.getNotebookSource(pid, nid)).current_version_id!;
		const launch = await request('GET', `${path}/content?editor=browser`);
		const { workspace } = await expectOk(launch, 'notebooks.content');
		const etag = launch.headers.get('etag')!;
		expect(workspace!.files).toContainEqual({
			path: view,
			size: 1,
			validator: expect.stringMatching(/^sha256:/),
		});
		await expectError(
			await save(
				{ revision: workspace!.revision, files: ['studio'], deleted: [view, removed] },
				[encode('replace the folder')],
				etag,
			),
			409,
		);
		expect(await read(view)).toEqual(encode('A'));
		const delta = {
			revision: workspace!.revision,
			files: [view, added, 'ordinary.txt'],
			deleted: [removed],
		};
		const saved = await save(delta, [encode('B'), encode('new'), encode('keep')], etag);
		const { revision } = await expectOk(saved, 'notebooks.workspace.sync');
		const next = await expectOk(
			await request('GET', `${path}/content?editor=browser`),
			'notebooks.content',
		);
		expect(next.workspace!.revision).toBe(revision);
		expect(next.code).toBe('changed');
		expect(await read(view)).toEqual(encode('B'));
		expect(await read(added)).toEqual(encode('new'));
		await expect(read(removed)).rejects.toThrow('not found');
		await notebooks.restoreVersion(pid, nid, version, ACTOR);
		expect(await read('notebook.py')).toEqual(encode('original'));
		expect(await read(view)).toEqual(encode('A'));
		expect(await read(removed)).toEqual(encode('old'));
		await expect(read(added)).rejects.toThrow('not found');
		expect(await read('ordinary.txt')).toEqual(encode('keep'));
	});
	it('binds manifest validators to the downloaded object, including published dependencies', async () => {
		const { request, path, manifest, write } = await workspaceFixture();
		const download = (name: string) =>
			request('GET', `${path}/workspace/files?${new URLSearchParams({ path: name })}`);
		expect(manifest.files).toHaveLength(2);
		for (const file of manifest.files) {
			const response = await download(file.path);
			expect(response.headers.get('etag')).toBe(file.validator);
			expect((await response.arrayBuffer()).byteLength).toBe(file.size);
		}
		await write('data/input.bin', 'edited');
		const old = manifest.files.find((file) => file.path === 'data/input.bin')!;
		expect((await download(old.path)).headers.get('etag')).not.toBe(old.validator);
	});
	it('publishes dependencies and code together, binary files, deletes and empty directories', async () => {
		const { save, read, manifest, request, path, etag } = await workspaceFixture();
		expect(manifest.directories).toEqual(['empty']);
		expect(manifest.files.map((file) => file.path)).toContain('data/input.bin');
		const binary = new Uint8Array([0, 255, 13, 10]);
		const deps = new TextEncoder().encode('[project]\nname = "example"');
		const saved = await save(
			{
				files: ['out/é.bin', 'pyproject.toml'],
				deleted: ['data/input.bin'],
				directories: ['other'],
				removedDirectories: ['empty'],
			},
			[binary, deps],
		);
		const { revision } = await expectOk(saved, 'notebooks.workspace.sync');
		expect(revision).not.toBe(manifest.revision);
		expect(saved.headers.get('etag')).not.toBe(etag);
		expect(await read('out/é.bin')).toEqual(binary);
		expect(await read('pyproject.toml')).toEqual(deps);
		const { workspace, code } = await expectOk(
			await request('GET', `${path}/content?editor=browser`),
			'notebooks.content',
		);
		if (!workspace) throw new Error('Missing workspace');
		expect(workspace.directories).toEqual(['other']);
		expect(workspace.revision).toBe(revision);
		expect(workspace.files.map((file) => file.path)).not.toContain('data/input.bin');
		expect(code).toBe('changed');
	});
	it('rejects a file-only conflict even when the notebook ETag is unchanged', async () => {
		const { save, write, read, request, path, etag } = await workspaceFixture();
		await write('data/input.bin', 'someone else');
		expect((await request('GET', path)).headers.get('etag')).toBe(etag);
		await expectError(await save({ deleted: ['data/input.bin'] }), 412);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('someone else');
		expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
	});
	it('rejects stale source before changing data and never accepts a wildcard', async () => {
		const { save, read } = await workspaceFixture();
		await expectError(await save({ deleted: ['data/input.bin'] }, [], '*'), 400);
		await expectError(await save({ deleted: ['data/input.bin'] }, [], '"stale"'), 412);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
	it.each([
		'../outside',
		'/absolute',
		'a//b',
		'a/../b',
		'notebook.py',
		'__pycache__/test',
		'x/.marimohub-directory',
		'.git/hooks/pre-commit',
	])('validates %s before publishing any changes', async (name) => {
		const { save, read } = await workspaceFixture();
		await expectError(
			await save({ files: [name], deleted: ['data/input.bin'] }, [new Uint8Array()]),
			400,
		);
		expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
	it('rejects missing bytes, ambiguous entries and protected deletions', async () => {
		const { save } = await workspaceFixture();
		await expectError(await save({ files: ['new'] }), 400);
		await expectError(
			await save({ files: ['new', 'new'] }, [new Uint8Array(), new Uint8Array()]),
			400,
		);
		await expectError(await save({ files: ['pyproject.toml'] }, [new Uint8Array([255])]), 400);
		await expectError(await save({ deleted: ['pyproject.toml'] }), 409);
		await expectError(await save({ deleted: ['data'] }), 409);
	});
	it('rejects deleted access, a disabled runtime and missing preconditions before publication', async () => {
		const { save, bucket, deps, pid, read, etag } = await workspaceFixture();
		const editor = uid('former-editor');
		await deps.services.projects.addMember(pid, { user_id: editor }, 'editor', ACTOR);
		const user = createTestApi({ bucket, userId: editor, deps: { sandbox } });
		await deps.services.projects.updateMemberRole(pid, editor, 'viewer', ACTOR);
		const change = { deleted: ['data/input.bin'] };
		await expectError(await save(change, [], etag, user.app), 403);
		await expectError(await save(change, [], etag, createTestApi({ bucket }).app), 404);
		await expectError(await save(change, [], ''), 400);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
		expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
	});
	it.each([{ maxFiles: 3 }, { maxFileBytes: 8 }, { maxTotalBytes: 15 }])(
		'checks the final workspace against %j before publishing source',
		async (limits) => {
			const { save, bucket, read, etag } = await workspaceFixture();
			const services = createServices(bucket, undefined, {
				workspaceLimits: { ...WORKSPACE_LIMITS, ...limits },
			});
			const limited = createTestApi({ bucket, deps: { services, sandbox } });
			await expectError(
				await save({ files: ['new'] }, [new Uint8Array(9)], etag, limited.app),
				429,
			);
			expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
			await expect(read('new')).rejects.toThrow('not found');
		},
	);
	it('enforces the browser byte limit before publishing even with a larger deployment quota', async () => {
		const { save, bucket, read, write, request, path } = await workspaceFixture();
		await write('pyproject.toml', '#x');
		// Six bytes of data and two of dependencies fill the remaining eight bytes.
		for (let i = 0; i < 4; i++) await write(`large-${i}`, 'x');
		const list = bucket.list.bind(bucket);
		vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
			const page = await list(options);
			for (const object of page.objects) {
				if (object.key.includes('/large-')) object.size = WORKSPACE_LIMITS.maxFileBytes - 2;
			}
			return page;
		});
		const launch = await request('GET', `${path}/content?editor=browser`);
		const { workspace } = await expectOk(launch, 'notebooks.content');
		const etag = launch.headers.get('etag')!;
		const services = createServices(bucket, undefined, {
			workspaceLimits: { ...WORKSPACE_LIMITS, maxTotalBytes: 2 * WORKSPACE_LIMITS.maxTotalBytes },
		});
		const larger = createTestApi({ bucket, deps: { services, sandbox } });
		const delta = { revision: workspace!.revision, files: ['new', 'pyproject.toml'] };
		const resize = (bytes: number) =>
			save(delta, [new Uint8Array(bytes), new Uint8Array()], etag, larger.app);
		await expectError(await resize(3), 429);
		expect(new TextDecoder().decode(await read('pyproject.toml'))).toBe('#x');
		expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
		await expect(read('new')).rejects.toThrow('not found');
		await expectOk(await resize(2));
	});
	it('accepts a rename within a full quota and refuses a delayed replay', async () => {
		const { save, bucket, etag, read } = await workspaceFixture();
		const services = createServices(bucket, undefined, {
			workspaceLimits: { ...WORKSPACE_LIMITS, maxFiles: 3, maxTotalBytes: 14 },
		});
		const limited = createTestApi({ bucket, deps: { services, sandbox } });
		await expectError(
			await save(
				{ code: 'original', files: ['data/input.bin'] },
				[new Uint8Array(7)],
				etag,
				limited.app,
			),
			429,
		);
		const rename = () =>
			save(
				{ files: ['moved'], deleted: ['data/input.bin'] },
				[new TextEncoder().encode('before')],
				etag,
				limited.app,
			);
		await expectOk(await rename());
		await expectError(await rename(), 412);
		expect(new TextDecoder().decode(await read('moved'))).toBe('before');
	});
	it.each(['shrink', 'delete'])(
		'accounts for a data file %s when source grows at quota',
		async (operation) => {
			const { save, bucket, etag, read } = await workspaceFixture();
			const services = createServices(bucket, undefined, {
				workspaceLimits: { ...WORKSPACE_LIMITS, maxTotalBytes: 14 },
			});
			const limited = createTestApi({ bucket, deps: { services, sandbox } });
			const remove = operation === 'delete';
			const code = remove ? '12345678901234' : '123456789';
			const edits = remove ? { deleted: ['data/input.bin'] } : { files: ['data/input.bin'] };
			const uploads = remove ? [] : [new Uint8Array(5)];
			await expectError(
				await save({ ...edits, code: `${code}!` }, uploads, etag, limited.app),
				429,
			);
			expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
			await expectOk(await save({ ...edits, code }, uploads, etag, limited.app));
			expect(new TextDecoder().decode(await read('notebook.py'))).toBe(code);
			if (remove) await expect(read('data/input.bin')).rejects.toThrow('not found');
			else expect(await read('data/input.bin')).toEqual(uploads[0]);
		},
	);
	it('removes both folder marker formats without deleting children', async () => {
		const { pid, nid, bucket, request, path, save, write, read } = await workspaceFixture();
		const nb = paths.project(pid).notebook(nid);
		await bucket.put(nb.workspaceFile('legacy/'), '');
		await bucket.put(nb.workspaceFile('empty/'), '');
		await write('legacy/keep', 'keep');
		const launch = async () => {
			const { workspace } = await expectOk(
				await request('GET', `${path}/content?editor=browser`),
				'notebooks.content',
			);
			if (!workspace) throw new Error('Missing workspace');
			return workspace;
		};
		const before = await launch();
		const response = await save({
			revision: before.revision,
			removedDirectories: ['legacy', 'empty'],
		});
		await expectOk(response);
		expect((await launch()).directories).toEqual([]);
		expect(before.directories.toSorted()).toEqual(['empty', 'legacy']);
		expect(new TextDecoder().decode(await read('legacy/keep'))).toBe('keep');
	});
	it('detects a competing directory-only change before deleting any file', async () => {
		const { deps, pid, nid, save, read } = await workspaceFixture();
		await deps.services.notebooks.workspace.createDirectory(pid, nid, 'other');
		await expectError(await save({ deleted: ['data/input.bin'] }), 412);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
	it.each([
		{ changes: { files: ['data'] }, status: 400 },
		{ changes: { files: ['empty'] }, status: 409 },
		{ changes: { files: ['data/input.bin'], deleted: ['data/input.bin'] }, status: 400 },
		{ changes: { directories: ['empty'], removedDirectories: ['empty'] }, status: 400 },
		{ changes: { directories: ['data/input.bin/nested'] }, status: 409 },
		{ changes: { removedDirectories: ['missing'] }, status: 409 },
		{ changes: { deleted: ['data/input.bin', 'data/input.bin'] }, status: 400 },
	])('rejects inconsistent operations $changes without mutation', async ({ changes, status }) => {
		const { save, read } = await workspaceFixture();
		await expectError(await save(changes, 'files' in changes ? [new Uint8Array()] : []), status);
		expect(new TextDecoder().decode(await read('notebook.py'))).toBe('original');
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
	it('rejects corrupt multipart bodies and duplicate manifests before parsing changes', async () => {
		const { app, path, etag, manifest, read } = await workspaceFixture();
		const put = (body: FormData | string) =>
			app.request(`/api/v1${path}/workspace/sync`, {
				method: 'PUT',
				headers: { 'If-Match': etag },
				body,
			});
		await expectError(await put('no multipart'), 400);
		const form = new FormData();
		form.append('manifest', '{bad json');
		await expectError(await put(form), 400);
		const value = JSON.stringify({
			code: 'changed',
			revision: manifest.revision,
			files: [],
			deleted: ['data/input.bin'],
			directories: [],
			removedDirectories: [],
		});
		form.set('manifest', value);
		form.append('manifest', value);
		await expectError(await put(form), 400);
		form.set('manifest', value);
		form.append('files', new Blob(['extra']), 'extra');
		await expectError(await put(form), 400);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
	it('rechecks live editor ownership', async () => {
		const { save, deps, pid, nid } = await workspaceFixture();
		await deps.services.sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			mode: 'edit',
		});
		await expectError(await save({ deleted: ['data/input.bin'] }), 409);
	});
	it('allows file-to-directory and directory-to-file changes in one sync', async () => {
		const { save, read } = await workspaceFixture();
		const binary = new Uint8Array([42]);
		const response = await save(
			{
				deleted: ['data/input.bin'],
				removedDirectories: ['empty'],
				files: ['data/input.bin/nested', 'empty'],
			},
			[binary, binary],
		);
		await expectOk(response);
		expect(await read('data/input.bin/nested')).toEqual(binary);
		expect(await read('empty')).toEqual(binary);
	});
	it.each(['data/input.bin', 'notebook.py', 'empty/.marimohub-directory'])(
		'preserves %s when a new key aliases it on case-insensitive storage',
		async (original) => {
			const { save, read, bucket, pid, nid } = await workspaceFixture();
			const alias = original.toUpperCase();
			const workspace = paths.project(pid).notebook(nid);
			const key = workspace.workspaceFile(original);
			const before = await bucket.head(key);
			expect(before).not.toBeNull();
			const put = bucket.put.bind(bucket);
			vi.spyOn(bucket, 'put').mockImplementation((destination, body, options) =>
				put(destination === workspace.workspaceFile(alias) ? key : destination, body, options),
			);
			const deleted = original === 'data/input.bin' ? [original] : [];
			await expectError(
				await save({ code: 'original', files: [alias], deleted }, [new Uint8Array([42])]),
				409,
			);
			expect(await bucket.head(key)).toEqual(before);
			expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
		},
	);
	it('allows case-only renames on case-sensitive storage', async () => {
		const { save, read } = await workspaceFixture();
		const bytes = new Uint8Array([42]);
		await expectOk(await save({ deleted: ['data/input.bin'], files: ['data/Input.bin'] }, [bytes]));
		expect(await read('data/Input.bin')).toEqual(bytes);
		await expect(read('data/input.bin')).rejects.toThrow('not found');
	});
	it('keeps the saved Studio file when a move into the ordinary workspace fails', async () => {
		const { bucket, deps, pid, nid, path, request, save, read } = await workspaceFixture();
		const view = 'studio/report/view.toml';
		const bytes = new TextEncoder().encode('title = "Sales"');
		await deps.services.notebooks.commitSession(
			pid,
			nid,
			{ code: 'original', supportingRoots: ['studio'], supportingFiles: new Map([[view, bytes]]) },
			ACTOR,
		);
		const launch = await request('GET', `${path}/content?editor=browser`);
		const { workspace } = await expectOk(launch, 'notebooks.content');
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			if (key.endsWith('/backup.toml')) throw new Error('Storage unavailable');
			return put(key, body, options);
		});
		const response = await save(
			{ code: 'original', revision: workspace!.revision, files: ['backup.toml'], deleted: [view] },
			[bytes],
			launch.headers.get('etag')!,
		);
		await expectError(response, 500);
		await expect(read('backup.toml')).rejects.toThrow('not found');
		expect(await read(view)).toEqual(bytes);
	});

	it('preserves files without a successful write and reports the partial save', async () => {
		const { save, read, bucket } = await workspaceFixture();
		const put = bucket.put.bind(bucket);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			if (key.endsWith('/new.bin')) throw new Error('Storage unavailable');
			return put(key, body, options);
		});
		await expectError(
			await save({ files: ['new.bin'], deleted: ['data/input.bin'] }, [new Uint8Array([42])]),
			500,
		);
		expect(new TextDecoder().decode(await read('data/input.bin'))).toBe('before');
	});
});
