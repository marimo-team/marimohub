import { describe, expect, it, vi } from 'vitest';
import { NotebookId, UserId } from '@marimo-hub/core';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import { thumbnailPng } from '@marimo-hub/core/testing/thumbnail';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';

async function listTemplates(api: ReturnType<typeof createTestApi>, query = '') {
	const path = query ? `/notebook-templates?${query}` : '/notebook-templates';
	return expectOk(await api.request('GET', path), 'notebooks.templates');
}

function copyBody(destination: string) {
	return { title: 'Personal copy', destination_project_id: destination, from_template: true };
}

async function setup() {
	const bucket = await createInitializedBucket();
	const { request, deps } = createTestApi({ bucket });
	const { projects, notebooks } = deps.services;
	const userId = UserId.parse('analyst');
	const reader = createTestApi({ bucket, userId });
	const source = await projects.createProject({ name: 'Starters', description: '' }, ACTOR);
	const destination = await projects.createProject({ name: 'Analysis', description: '' }, userId);
	await projects.addMember(source.id, { user_id: userId }, 'viewer', ACTOR);
	const input = { title: 'Forecast', description: 'Quarterly revenue', code: 'print(1)' };
	const notebook = await notebooks.createNotebook(source.id, input, ACTOR);
	const path = `/projects/${source.id}/notebooks/${notebook.id}`;
	const mark = async (is_template: boolean) =>
		expectOk(await request('PATCH', path, { is_template }), 'notebooks.update');
	return {
		bucket,
		request,
		reader,
		userId,
		projects,
		notebooks,
		source,
		destination,
		input,
		notebook,
		path,
		mark,
	};
}

describe('notebook templates', () => {
	it('lets managers curate templates without granting editors that ability', async () => {
		const { projects, source, reader, path, userId, notebook } = await setup();
		await projects.updateMemberRole(source.id, userId, 'editor', ACTOR);
		await expectError(await reader.request('PATCH', path, { is_template: true }), 403);
		await projects.updateMemberRole(source.id, userId, 'manager', ACTOR);
		const marked = await expectOk(
			await reader.request('PATCH', path, { is_template: true }),
			'notebooks.update',
		);
		expect(marked.is_template).toBe(true);
		const page = await expectOk(
			await reader.request('GET', `/projects/${source.id}/notebooks`),
			'notebooks.list',
		);
		expect(page.items).toMatchObject([{ id: notebook.id, is_template: true }]);
		await projects.updateMemberRole(source.id, userId, 'editor', ACTOR);
		await expectError(await reader.request('PATCH', path, { is_template: false }), 403);
	});

	it('searches by project, title and description and filters permissions before pagination', async () => {
		const { reader, projects, notebooks, input, mark, source, notebook, bucket, userId } =
			await setup();
		await mark(true);
		const other = await notebooks.createNotebook(source.id, { ...input, title: 'Budget' }, ACTOR);
		await notebooks.updateNotebook(source.id, other.id, { is_template: true }, ACTOR);
		const hidden = await projects.createProject({ name: 'Private', description: '' }, ACTOR);
		const secret = await notebooks.createNotebook(hidden.id, input, ACTOR);
		await notebooks.updateNotebook(hidden.id, secret.id, { is_template: true }, ACTOR);
		expect((await listTemplates(reader, 'q=foreCAST')).items).toMatchObject([
			{ id: notebook.id, project_name: source.name, description: input.description },
		]);
		expect((await listTemplates(reader, 'q=quarterly')).items).toHaveLength(2);
		const page = await listTemplates(reader, 'q=starters&limit=1');
		expect(page.items).toHaveLength(1);
		expect(page.next_cursor).toBeTruthy();
		const next = await listTemplates(
			reader,
			`q=starters&limit=1&cursor=${encodeURIComponent(page.next_cursor!)}`,
		);
		expect(next.items[0].id).not.toBe(page.items[0].id);
		expect(next.next_cursor).toBeNull();
		await notebooks.setSecurityLabels(
			source.id,
			other.id,
			{ classification: 'SECRET', compartments: [] },
			ACTOR,
		);
		const restricted = createTestApi({
			bucket,
			userId,
			deps: {
				resourceSecurity: localResourceSecurity(
					['UNCLASSIFIED', 'SECRET'],
					makeSubjectContext({ classification: 'UNCLASSIFIED', compartments: [] }),
				),
			},
		});
		const filtered = await listTemplates(restricted, 'limit=1');
		expect(filtered.items).toMatchObject([{ id: notebook.id }]);
		expect(filtered.next_cursor).toBeNull();
	});

	it('only loads thumbnails for visible page items and tolerates an unreadable thumbnail', async () => {
		const { reader, notebooks, source, input, notebook, mark } = await setup();
		await mark(true);
		const image = await notebooks.thumbnails.setCustom(source.id, notebook.id, thumbnailPng());
		const other = await notebooks.createNotebook(source.id, { ...input, title: 'Budget' }, ACTOR);
		await notebooks.updateNotebook(source.id, other.id, { is_template: true }, ACTOR);
		const metadata = vi.spyOn(reader.deps.services.notebooks.thumbnails, 'metadata');
		const page = await listTemplates(reader, 'limit=1');
		expect(metadata).toHaveBeenCalledExactlyOnceWith(source.id, page.items[0].id);
		const result = await listTemplates(reader, 'q=Forecast');
		expect(result.items).toMatchObject([{ id: notebook.id, thumbnail_revision: image.revision }]);
		metadata.mockRejectedValueOnce(new Error('Unavailable'));
		const fallback = await listTemplates(reader, 'q=Forecast');
		expect(fallback.items[0].id).toBe(notebook.id);
		expect(fallback.items[0]).not.toHaveProperty('thumbnail_revision');
		await notebooks.thumbnails.removeCustom(source.id, notebook.id);
		expect((await listTemplates(reader, 'q=Forecast')).items[0]).not.toHaveProperty(
			'thumbnail_revision',
		);
	});

	it('honors project token scope and removes deleted templates from discovery', async () => {
		const { bucket, reader, request, mark, destination, userId, path } = await setup();
		await mark(true);
		const scoped = createTestApi({
			bucket,
			userId,
			subject: {
				credential: {
					kind: 'personal-access-token',
					grant: { actions: '*', projects: [destination.id] },
				},
			},
		});
		expect((await listTemplates(reader)).items).toHaveLength(1);
		expect((await listTemplates(scoped)).items).toEqual([]);
		await expectOk(await request('DELETE', path), 'notebooks.delete');
		expect((await listTemplates(reader)).items).toEqual([]);
	});

	it('rejects a mixed edit and unauthorized template change atomically', async () => {
		const { projects, reader, source, userId, path, notebook, notebooks } = await setup();
		await projects.updateMemberRole(source.id, userId, 'editor', ACTOR);
		await expectError(
			await reader.request('PATCH', path, { title: 'Changed', is_template: true }),
			403,
		);
		const { meta } = await notebooks.getNotebook(source.id, notebook.id);
		expect(meta.title).toBe(notebook.title);
		expect(meta.is_template).toBeFalsy();
	});

	it('rejects a deleted source and lost destination write access without creating a copy', async () => {
		const { projects, reader, request, mark, userId, path, notebooks } = await setup();
		const target = await projects.createProject({ name: 'Target', description: '' }, ACTOR);
		await projects.addMember(target.id, { user_id: userId }, 'editor', ACTOR);
		await mark(true);
		const body = copyBody(target.id);
		await projects.updateMemberRole(target.id, userId, 'viewer', ACTOR);
		await expectError(await reader.request('POST', `${path}/copy`, body), 403);
		await projects.updateMemberRole(target.id, userId, 'editor', ACTOR);
		await expectOk(await request('DELETE', path), 'notebooks.delete');
		await expectError(await reader.request('POST', `${path}/copy`, body), 404);
		expect(await notebooks.listNotebooks(target.id)).toEqual([]);
	});

	it('replays the original result after an edit and rejects key reuse with a different title', async () => {
		const { request, reader, destination, mark, path, notebooks } = await setup();
		await mark(true);
		const body = copyBody(destination.id);
		const headers = { 'Idempotency-Key': 'retry-template' };
		const copy = async () =>
			expectOk(await reader.request('POST', `${path}/copy`, body, headers), 'notebooks.copy', 201);
		const original = await copy();
		await expectOk(await request('PATCH', path, { code: 'print(2)' }), 'notebooks.update');
		expect(await copy()).toEqual(original);
		await expectError(
			await reader.request('POST', `${path}/copy`, { ...body, title: 'Other' }, headers),
			422,
		);
		expect(await notebooks.listNotebooks(destination.id)).toHaveLength(1);
		expect(await notebooks.getNotebookContent(destination.id, NotebookId.parse(original.id))).toBe(
			'print(1)',
		);
	});

	it('copies current code only, allows the same project and refuses a stale selection', async () => {
		const { reader, request, notebooks, projects, path, source, destination, userId, mark } =
			await setup();
		const body = copyBody(destination.id);
		await mark(true);
		await expectOk(await request('PATCH', path, { code: 'print(2)' }), 'notebooks.update');
		const created = await expectOk(
			await reader.request('POST', `${path}/copy`, body),
			'notebooks.copy',
			201,
		);
		expect(created.is_template).toBeFalsy();
		const nid = NotebookId.parse(created.id);
		await expectOk(await request('PATCH', path, { code: 'print(3)' }), 'notebooks.update');
		expect(await notebooks.getNotebookContent(destination.id, nid)).toBe('print(2)');
		const local = copyBody(source.id);
		await expectError(await reader.request('POST', `${path}/copy`, local), 403);
		await expectOk(await request('POST', `${path}/copy`, local), 'notebooks.copy', 201);
		await mark(false);
		expect((await listTemplates(reader)).items).toEqual([]);
		await expectError(await reader.request('POST', `${path}/copy`, body), 409);
		await mark(true);
		await projects.removeMember(source.id, userId, ACTOR);
		await expectError(await reader.request('POST', `${path}/copy`, body), 404);
		expect(await notebooks.listNotebooks(destination.id)).toHaveLength(1);
	});
});
