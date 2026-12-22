import { describe, expect, it } from 'vitest';
import { NotebookId, UserId, paths, workspaceSourcePolicy } from '@marimo-hub/core';
import { localResourceSecurity, makeSubjectContext, ACTOR } from '@marimo-hub/core/testing';
import { createInitializedBucket, createTestApi, expectOk, expectError } from '../testing';

async function setup(entryNotebook = 'src/main.py', code = 'print(1)') {
	const bucket = await createInitializedBucket();
	const userId = UserId.parse('reader');
	const { projects, notebooks } = createTestApi({ bucket }).deps.services;
	const source = await projects.createProject({ name: 'Templates', description: '' }, ACTOR);
	const destination = await projects.createProject({ name: 'Analysis', description: '' }, userId);
	await projects.addMember(source.id, { user_id: userId }, 'viewer', ACTOR);
	const notebook = await notebooks.createNotebook(
		source.id,
		{
			title: 'Starter',
			description: 'Original',
			code,
			tags: ['template'],
			entry_notebook: entryNotebook,
			base_image: 'special',
			workspaceFiles: [{ path: 'private.csv', bytes: new Uint8Array([1]) }],
		},
		ACTOR,
	);
	const path = `/projects/${source.id}/notebooks/${notebook.id}/copy`;
	const body = { destination_project_id: destination.id, title: 'My analysis' };
	const { request } = createTestApi({ bucket, userId });
	return {
		bucket,
		request,
		projects,
		notebooks,
		source,
		destination,
		notebook,
		path,
		body,
		userId,
	};
}

describe('POST notebook copy', () => {
	it('creates an independent local notebook from the saved entry file only, once per key', async () => {
		const { request, notebooks, bucket, path, body, source, destination, notebook } = await setup();
		const headers = { 'Idempotency-Key': 'starter-copy' };
		const copy = await expectOk(await request('POST', path, body, headers), 'notebooks.copy', 201);
		expect(copy.id).not.toBe(notebook.id);
		expect(copy).toMatchObject({
			project_id: destination.id,
			title: body.title,
			description: '',
			tags: [],
		});
		expect(copy.base_image).toBeFalsy();
		const nid = NotebookId.parse(copy.id);
		expect(await notebooks.getNotebookContent(destination.id, nid)).toBe('print(1)');
		expect((await notebooks.getNotebook(destination.id, nid)).source.type).toBe('local');
		expect(
			await bucket.get(paths.project(destination.id).notebook(nid).workspaceFile('private.csv')),
		).toBeNull();
		expect(await notebooks.getNotebookContent(source.id, notebook.id)).toBe('print(1)');
		expect(
			await expectOk(await request('POST', path, body, headers), 'notebooks.copy', 201),
		).toEqual(copy);
		expect(await notebooks.listNotebooks(destination.id)).toHaveLength(1);
	});

	it.each(['notes.md', 'docs/report.markdown', 'reports/q3.qmd'])(
		'keeps the entry path and contents of %s',
		async (entry) => {
			const code = '# Report\n';
			const { request, notebooks, destination, path, body } = await setup(entry, code);
			const copy = await expectOk(await request('POST', path, body), 'notebooks.copy', 201);
			const nid = NotebookId.parse(copy.id);
			expect((await notebooks.getNotebook(destination.id, nid)).source).toMatchObject({
				type: 'local',
				entry_notebook: entry,
			});
			expect(await notebooks.getNotebookContent(destination.id, nid)).toBe(code);
		},
	);

	it('offers editor destinations and enforces write access on submission', async () => {
		const { projects, request, path, body, destination, userId } = await setup();
		const other = await projects.createProject({ name: 'Other', description: '' }, ACTOR);
		await projects.addMember(other.id, { user_id: userId }, 'viewer', ACTOR);
		await expectError(
			await request('POST', path, { ...body, destination_project_id: other.id }),
			403,
		);
		await projects.updateMemberRole(other.id, userId, 'editor', ACTOR);
		const page = await expectOk(
			await request('GET', '/projects?editable_only=true&status=active'),
			'projects.list',
		);
		expect(page.items.map((item) => item.id).sort()).toEqual([destination.id, other.id].sort());
		await expectOk(
			await request('POST', path, { ...body, destination_project_id: other.id }),
			'notebooks.copy',
			201,
		);
	});

	it('rejects same-project copies, blank names and callers without source access', async () => {
		const { bucket, source, path, request, body } = await setup();
		await expectError(
			await request('POST', path, { ...body, destination_project_id: source.id }),
			422,
		);
		await expectError(await request('POST', path, { ...body, title: '  ' }), 422);
		const stranger = createTestApi({ bucket, userId: UserId.parse('stranger') });
		await expectError(await stranger.request('POST', path, body), 404);
	});

	it('detaches a Git notebook from its repository and copies only its synced entry file', async () => {
		const { notebooks, source, destination, request, body } = await setup();
		const repo = 'owner/repo';
		const { meta } = await notebooks.synced.create(
			source.id,
			{
				title: 'Git starter',
				description: '',
				repo,
				branch: 'main',
				root_path: '',
				entry_notebook: 'docs/app.md',
			},
			ACTOR,
		);
		const path = `/projects/${source.id}/notebooks/${meta.id}/copy`;
		await expectError(await request('POST', path, body), 404);
		await notebooks.synced.sync(source.id, meta.id, {
			repo,
			branch: 'main',
			root_path: '',
			commit: 'a'.repeat(40),
			files: [{ path: 'docs/app.md', bytes: new TextEncoder().encode('# Starter') }],
		});
		const copy = await expectOk(await request('POST', path, body), 'notebooks.copy', 201);
		const nid = NotebookId.parse(copy.id);
		expect((await notebooks.getNotebook(destination.id, nid)).source).toMatchObject({
			type: 'local',
			entry_notebook: 'docs/app.md',
		});
		expect(await notebooks.getNotebookContent(destination.id, nid)).toBe('# Starter');
	});

	it('keeps a synced Markdown notebook in Markdown format when duplicated in its project', async () => {
		const { bucket, notebooks, source } = await setup();
		const { request } = createTestApi({ bucket, userId: ACTOR });
		const git = { repo: 'owner/repo', branch: 'main', root_path: '' };
		const entry = 'docs/report.md';
		const code = '# Report\n\nQuarterly sales by region.';
		const { meta } = await notebooks.synced.create(
			source.id,
			{ ...git, title: 'Report', description: '', entry_notebook: entry },
			ACTOR,
		);
		await notebooks.synced.sync(source.id, meta.id, {
			...git,
			commit: 'a'.repeat(40),
			files: [{ path: entry, bytes: new TextEncoder().encode(code) }],
		});
		const copy = await expectOk(
			await request('POST', `/projects/${source.id}/notebooks/${meta.id}/duplicate`, {}),
			'notebooks.duplicate',
			201,
		);
		const nid = NotebookId.parse(copy.id);
		expect(await notebooks.getNotebookContent(source.id, nid)).toBe(code);
		const detail = await notebooks.getNotebook(source.id, nid);
		expect(workspaceSourcePolicy(detail.source).entryNotebook).toMatch(/\.md$/);
	});

	it('rechecks both projects for a scoped token even on replay', async () => {
		const { bucket, request, path, body, source, destination, userId } = await setup();
		const headers = { 'Idempotency-Key': 'copy-scoped' };
		await expectOk(await request('POST', path, body, headers), 'notebooks.copy', 201);
		for (const project of [source, destination]) {
			const scoped = createTestApi({
				bucket,
				userId,
				subject: {
					credential: {
						kind: 'personal-access-token',
						grant: { actions: '*', projects: [project.id] },
					},
				},
			});
			await expectError(await scoped.request('POST', path, body, headers), 404);
		}
	});

	it('requires inherited restrictions and preserves notebook overrides from creation', async () => {
		const { bucket, projects, notebooks, source, destination, notebook, path, body, userId } =
			await setup();
		const labels = { classification: 'SECRET', compartments: ['element-a'] };
		const { request } = createTestApi({
			bucket,
			userId,
			deps: {
				resourceSecurity: localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext()),
			},
		});
		await projects.setSecurityLabels(source.id, labels, ACTOR);
		await expectError(await request('POST', path, body), 422);
		await notebooks.setSecurityLabels(source.id, notebook.id, labels, ACTOR);
		const copy = await expectOk(await request('POST', path, body), 'notebooks.copy', 201);
		const detail = await notebooks.getNotebook(destination.id, NotebookId.parse(copy.id));
		expect(detail.meta.security_labels).toEqual(labels);
	});
});
