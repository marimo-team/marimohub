import { expect, it } from 'vitest';
import { createInitializedBucket, createTestApi } from '../testing';
import { createServices, NotebookId, paths, WORKSPACE_LIMITS } from '@marimo-hub/core';
import type { WorkspaceLimits } from '@marimo-hub/core/remote-workspace';
import { ACTOR } from '@marimo-hub/core/testing';

async function fixture(limits: Partial<WorkspaceLimits> = {}) {
	const bucket = await createInitializedBucket();
	const services = createServices(bucket, undefined, {
		workspaceLimits: { ...WORKSPACE_LIMITS, ...limits },
	});
	const { request } = createTestApi({ bucket, deps: { services } });
	const { id: pid } = await services.projects.createProject(
		{ name: 'Test', description: '' },
		ACTOR,
	);
	const path = `/projects/${pid}/notebooks`;
	const create = (code: string, deps: string) =>
		request('POST', path, { title: 'Example', description: '', code, deps });
	return { bucket, services, pid, path, create, request };
}

it.each([
	{ kind: 'file', limits: { maxFileBytes: 4 }, code: '# ππ', deps: '' },
	{ kind: 'total', limits: { maxTotalBytes: 6 }, code: '# 12', deps: '#ab' },
	{ kind: 'file count', limits: { maxFiles: 1 }, code: '', deps: '' },
])(
	'enforces the workspace $kind limit before publishing a new notebook',
	async ({ limits, code, deps }) => {
		const { create, path, request } = await fixture(limits);
		const response = await create(code, deps);
		expect.soft([413, 429]).toContain(response.status);
		const listing = await request('GET', path);
		expect(listing.status).toBe(200);
		expect(await listing.json()).toMatchObject({ data: { items: [] } });
	},
);

it('allows a notebook whose two source files exactly fill the workspace', async () => {
	const { create } = await fixture({ maxFileBytes: 4, maxTotalBytes: 7, maxFiles: 2 });
	expect((await create('# π', '#ab')).status).toBe(201);
});

it.each(['code', 'deps', 'meta'] as const)(
	'does not publish a staged import missing version %s',
	async (part) => {
		const { services, pid, bucket, path, request } = await fixture();
		const nid = NotebookId.parse('nb_import');
		const { notebooks } = services;
		await notebooks.stageImportNotebook(
			pid,
			nid,
			{ title: 'Imported', description: '', code: '# ok' },
			ACTOR,
		);
		const source = await notebooks.getNotebookSource(pid, nid);
		if (source.type !== 'local') throw new Error('Expected local notebook');
		await bucket.delete(paths.project(pid).notebook(nid).version(source.current_version_id)[part]);
		await expect
			.soft(notebooks.publishImportNotebook(pid, nid, ACTOR))
			.rejects.toThrow(/incomplete/i);
		const listing = await request('GET', path);
		expect(listing.status).toBe(200);
		expect(await listing.json()).toMatchObject({ data: { items: [] } });
	},
);

it('quotes punctuation in the download filename', async () => {
	const { services, pid, path, request } = await fixture();
	const notebook = await services.notebooks.createNotebook(
		pid,
		{ title: 'New', description: '', code: '' },
		ACTOR,
	);
	const name = "O'Brien (1)*.csv";
	await services.notebooks.workspace.write(pid, notebook.id, name, new Uint8Array([42]), ACTOR);
	const response = await request(
		'GET',
		`${path}/${notebook.id}/workspace/files?path=${encodeURIComponent(name)}`,
	);
	expect(response.status).toBe(200);
	expect(response.headers.get('content-disposition')).toContain(
		"filename*=UTF-8''O%27Brien%20%281%29%2A.csv",
	);
});
