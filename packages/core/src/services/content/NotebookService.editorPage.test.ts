import { describe, expect, it, vi } from 'vitest';
import { createNotebookId } from '../../ids';
import { ACTOR, setupTestEnv } from '../../testing/fixtures';
import { currentPublication } from './localPublication';
import { serializedEditorPage } from '../../testing/editorPage';
import { sha256Hex } from '../../internal/sha256';
import type { EditorPage } from '../runtime/editorPage';
import { MAX_EDITOR_PAGE_BYTES, MAX_EDITOR_PAGE_SESSION_BYTES } from '../runtime/editorPage';

async function setup(hostCode?: string) {
	const env = await setupTestEnv();
	const project = await env.projects.createProject({ name: 'Pages', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: hostCode ?? 'old' },
		ACTOR,
		hostCode === undefined ? undefined : createNotebookId(),
	);
	return {
		...env,
		project,
		notebook,
		save: async (code = 'saved', input: { page?: string; session?: string } = {}) =>
			env.notebooks.commitSession(
				project.id,
				notebook.id,
				{
					code,
					page: 'page' in input ? input.page : await serializedEditorPage(code),
					session: input.session,
				},
				ACTOR,
			),
		read: (hostPage?: EditorPage) => env.notebooks.getEditorPage(project.id, notebook.id, hostPage),
		pageKeys: async () =>
			(await env.bucket.list({ prefix: `projects/${project.id}/` })).objects
				.map((object) => object.key)
				.filter((key) => key.endsWith('/page.json')),
	};
}

describe('editor pages', () => {
	const starter = async (source: string): Promise<EditorPage> => ({
		marimo_version: '0.26.0',
		source_sha256: await sha256Hex(source),
		html: '<html>starter</html>',
	});

	it('matches a trusted starter to the exact initial source without reading sidecars', async () => {
		const env = await setup('old');
		const page = await starter('old');
		expect(await env.read()).toBeNull();
		expect(await env.read(await starter('old\n'))).toBeNull();
		const get = vi.spyOn(env.bucket, 'get');
		expect(await env.read(page)).toEqual({ page, session: undefined });
		expect(get.mock.calls.some(([key]) => key.includes('/versions/'))).toBe(false);
	});

	it('rejects malformed and oversized host pages, counting UTF-8 bytes', async () => {
		const env = await setup('old');
		const page = await starter('old');
		expect(await env.read({ ...page, html: '' })).toBeNull();
		expect(await env.read({ ...page, html: 'é'.repeat(MAX_EDITOR_PAGE_BYTES / 2 + 1) })).toBeNull();
	});

	it('tracks the first seed of an empty notebook and retires it on edit', async () => {
		const env = await setup('');
		const page = await starter('seed');
		const update = (code: string) =>
			env.notebooks.updateNotebook(env.project.id, env.notebook.id, { code }, ACTOR);
		expect(await env.read(page)).toBeNull();
		await update('seed');
		expect((await env.read(page))?.page).toEqual(page);
		await env.notebooks.workspace.write(
			env.project.id,
			env.notebook.id,
			'notebook.py',
			new TextEncoder().encode('edited'),
			ACTOR,
		);
		expect(await env.read(page)).toBeNull();
		await update('seed');
		expect(await env.read(page)).toBeNull();
	});

	it('skips ordinary creates and workspaces imported with a host ID', async () => {
		const env = await setup();
		expect(await env.read(await starter('old'))).toBeNull();
		const notebook = await env.notebooks.createNotebook(
			env.project.id,
			{
				title: 'Import',
				description: '',
				code: 'old',
				workspaceFiles: [{ path: 'data.txt', bytes: new Uint8Array() }],
			},
			ACTOR,
			createNotebookId(),
		);
		expect(
			await env.notebooks.getEditorPage(env.project.id, notebook.id, await starter('old')),
		).toBeNull();
	});

	it('retires the starter after a capture even if the page is unavailable', async () => {
		const env = await setup('old');
		const page = await starter('old');
		await env.save('old', { page: undefined });
		expect(await env.read(page)).toBeNull();
		await env.save('old');
		expect((await env.read(page))?.page.html).toBe('<html></html>');
		const [key] = await env.pageKeys();
		await env.bucket.delete(key);
		expect(await env.read(page)).toBeNull();
	});

	it('publishes the page with the version it was captured for', async () => {
		const env = await setup();
		await env.save('saved', { session: '{"version":"1","cells":[]}' });
		expect(await env.read()).toEqual({
			page: {
				marimo_version: '0.26.0',
				source_sha256: await sha256Hex('saved'),
				html: '<html></html>',
			},
			session: { version: '1', cells: [] },
		});
	});

	it('serves the page without outputs when no session was captured', async () => {
		const env = await setup();
		await env.save();
		expect((await env.read())?.session).toBeUndefined();
	});

	it('rejects a page captured for other source', async () => {
		const env = await setup();
		await env.save('saved', { page: await serializedEditorPage('edited meanwhile') });
		expect(await env.read()).toBeNull();
		expect(await env.pageKeys()).toEqual([]);
	});

	it.each([
		['malformed JSON', '{'],
		['an unknown shape', '{"html":"<html></html>"}'],
		['an oversized page', 'x'.repeat(MAX_EDITOR_PAGE_BYTES + 1)],
	])('saves the source and ignores %s', async (_name, page) => {
		const env = await setup();
		const result = await env.save('saved', { page });
		expect(result?.newVersion).toBe(true);
		expect(await env.read()).toBeNull();
	});

	it('uploads an unchanged page once', async () => {
		const env = await setup();
		await env.save();
		const put = vi.spyOn(env.bucket, 'put');
		await env.save();
		expect(put.mock.calls.filter(([key]) => key.endsWith('/page.json'))).toEqual([]);
		expect(await env.pageKeys()).toHaveLength(1);
	});

	it('records when an unchanged page was last captured', async () => {
		const env = await setup();
		await env.save();
		const capturedAt = async () => {
			const { source } = await env.notebooks.getNotebook(env.project.id, env.notebook.id);
			if (source.type !== 'local') throw new Error('expected a local source');
			return currentPublication(source)!.page_snapshot!.captured_at;
		};
		const first = await capturedAt();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await env.save();
		// A later session compares this time with its own start.
		expect((await capturedAt()) > first).toBe(true);
	});

	it('keeps the page when a later save of the same source captures none', async () => {
		const env = await setup();
		await env.save();
		await env.save('saved', { page: undefined });
		expect((await env.read())?.page.html).toBe('<html></html>');
	});

	it('does not carry a page to a new version', async () => {
		const env = await setup();
		await env.save();
		await env.save('edited', { page: undefined });
		expect(await env.read()).toBeNull();
	});

	it('replaces the page and collects the superseded sidecar', async () => {
		const env = await setup();
		await env.save();
		await env.save('saved', { page: await serializedEditorPage('saved', '<html>new</html>') });
		expect((await env.read())?.page.html).toBe('<html>new</html>');
		expect(await env.pageKeys()).toHaveLength(2);
		await env.notebooks.sweepDeletedNotebooks();
		expect(await env.pageKeys()).toHaveLength(1);
		expect((await env.read())?.page.html).toBe('<html>new</html>');
	});

	describe('damaged or missing storage', () => {
		async function saved() {
			const env = await setup();
			await env.save('saved', { session: '{"version":"1","cells":[]}' });
			const [pageKey] = await env.pageKeys();
			return { ...env, pageKey };
		}

		it('reads no page when the sidecar object is gone', async () => {
			const env = await saved();
			await env.bucket.delete(env.pageKey);
			expect(await env.read()).toBeNull();
		});

		it.each([
			['invalid JSON', '{"marimo_version":'],
			['another shape', '{"html":42}'],
			['an empty object', ''],
		])('reads no page when the sidecar holds %s', async (_name, body) => {
			const env = await saved();
			await env.bucket.put(env.pageKey, body);
			expect(await env.read()).toBeNull();
		});

		it('reads no page when the stored object outgrew its descriptor', async () => {
			const env = await saved();
			await env.bucket.put(env.pageKey, 'x'.repeat(MAX_EDITOR_PAGE_BYTES + 1));
			expect(await env.read()).toBeNull();
		});

		it('shows code only when the session object is gone', async () => {
			const env = await saved();
			const sessionKey = (await env.bucket.list({ prefix: `projects/${env.project.id}/` })).objects
				.map((object) => object.key)
				.find((key) => key.endsWith('/session.json'))!;
			await env.bucket.delete(sessionKey);
			const page = await env.read();
			expect(page?.page.html).toBe('<html></html>');
			expect(page?.session).toBeUndefined();
		});

		it('leaves out a session larger than the page can carry', async () => {
			const env = await setup();
			const session = JSON.stringify({
				version: '1',
				cells: ['x'.repeat(MAX_EDITOR_PAGE_SESSION_BYTES)],
			});
			await env.save('saved', { session });
			const get = vi.spyOn(env.bucket, 'get');
			const page = await env.read();
			expect(page?.page.html).toBe('<html></html>');
			expect(page?.session).toBeUndefined();
			// The large object is never downloaded.
			expect(get.mock.calls.filter(([key]) => key.endsWith('/session.json'))).toEqual([]);
		});

		it('propagates a storage failure instead of reporting no page', async () => {
			const env = await saved();
			vi.spyOn(env.bucket, 'get').mockRejectedValue(new Error('storage unavailable'));
			await expect(env.read()).rejects.toThrow('storage unavailable');
		});
	});

	it('saves the source when the page upload fails', async () => {
		const env = await setup();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...rest) => {
			if (key.endsWith('/page.json')) throw new Error('upload failed');
			return put(key, ...rest);
		});
		const result = await env.save();
		expect(result?.newVersion).toBe(true);
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe('saved');
		vi.restoreAllMocks();
		expect(await env.read()).toBeNull();
	});

	it('keeps the previous page when a replacement fails to upload', async () => {
		const env = await setup();
		await env.save();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, ...rest) => {
			if (key.endsWith('/page.json')) throw new Error('upload failed');
			return put(key, ...rest);
		});
		await env.save('saved', { page: await serializedEditorPage('saved', '<html>new</html>') });
		vi.restoreAllMocks();
		expect((await env.read())?.page.html).toBe('<html></html>');
	});

	it('never exposes the page descriptor on a version', async () => {
		const env = await setup();
		const result = await env.save();
		const { version } = await env.notebooks.getVersion(
			env.project.id,
			env.notebook.id,
			result!.versionId,
		);
		expect(version).not.toHaveProperty('page_snapshot');
	});

	it('serves the page of the current version only', async () => {
		const env = await setup();
		await env.save('first');
		await env.save('second', { page: await serializedEditorPage('second', '<html>second</html>') });
		expect((await env.read())?.page.html).toBe('<html>second</html>');
		await env.save('third', { page: undefined });
		expect(await env.read()).toBeNull();
	});

	it('rejects a read for a notebook that does not exist', async () => {
		const env = await setup();
		await expect(
			env.notebooks.getEditorPage(env.project.id, 'nb-missing' as never),
		).rejects.toThrow();
	});

	it('reads no page for a deleted notebook', async () => {
		const env = await setup();
		await env.save();
		await env.notebooks.deleteNotebook(env.project.id, env.notebook.id, ACTOR);
		await expect(env.read()).resolves.toBeNull();
	});

	it.each([
		['invalid JSON', 'not json'],
		['an empty object', '{}'],
		['a null cell', '{"version":"1","cells":[null]}'],
		['another format version', '{"version":"2","cells":[]}'],
		['cells that are not a list', '{"version":"1","cells":{}}'],
		['a list', '[]'],
		['null', 'null'],
	])(
		'shows code only when the saved session is %s, which marimo would refuse to mount',
		async (_name, session) => {
			const env = await setup();
			await env.save('saved', { session });
			const page = await env.read();
			expect(page?.page.html).toBe('<html></html>');
			expect(page?.session).toBeUndefined();
		},
	);

	it('keeps fields of a valid session that it does not know', async () => {
		const env = await setup();
		const session = {
			version: '1',
			metadata: { marimo_version: '0.26.1' },
			cells: [{ id: 'a', code_hash: null, outputs: [], console: [] }],
		};
		await env.save('saved', { session: JSON.stringify(session) });
		expect((await env.read())?.session).toEqual(session);
	});
});
