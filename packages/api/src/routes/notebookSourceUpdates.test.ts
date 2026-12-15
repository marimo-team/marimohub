import { expect, it } from 'vitest';
import { createInitializedBucket, createTestApi } from '../testing';
import type { WorkspaceLimits } from '@marimo-hub/core/remote-workspace';
import { createServices, WORKSPACE_LIMITS } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';

async function fixture(limits: Partial<WorkspaceLimits> = {}) {
	const bucket = await createInitializedBucket();
	const services = createServices(bucket, undefined, {
		workspaceLimits: { ...WORKSPACE_LIMITS, ...limits },
	});
	const { app, request } = createTestApi({ bucket, deps: { services } });
	const project = await services.projects.createProject(
		{ name: 'Example', description: '' },
		ACTOR,
	);
	const notebook = await services.notebooks.createNotebook(
		project.id,
		{ title: 'Notebook', description: '', code: '# ok' },
		ACTOR,
	);
	const path = `/projects/${project.id}/notebooks/${notebook.id}`;
	const file = (name: string) => `${path}/workspace/files?path=${encodeURIComponent(name)}`;
	const put = (name: string, body: Uint8Array<ArrayBuffer>) =>
		app.request(`/api/v1${file(name)}`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/octet-stream' },
			body,
		});
	const get = async (name: string) => {
		const res = await request('GET', file(name));
		expect(res.status).toBe(200);
		return new Uint8Array(await res.arrayBuffer());
	};
	const patch = (code: string, deps?: string) => request('PATCH', path, { code, deps });
	return { put, get, patch };
}

const utf8 = (s: string) => new TextEncoder().encode(s);

it('preserves UTF-8 BOM in notebook uploads', async () => {
	const { put, get } = await fixture();
	const bytes = utf8('\uFEFF# hello');
	expect((await put('notebook.py', bytes)).ok).toBe(true);
	expect(await get('notebook.py')).toEqual(bytes);
});

it('rejects invalid source bytes before replacing the notebook', async () => {
	const { put, get } = await fixture();
	expect((await put('notebook.py', new Uint8Array([0xc3, 0x28]))).status).toBe(400);
	expect(await get('notebook.py')).toEqual(utf8('# ok'));
});

it('does not rewrite pyproject.toml on a code-only update', async () => {
	const { put, get, patch } = await fixture();
	const bytes = utf8('\uFEFF[project]\n');
	expect((await put('pyproject.toml', bytes)).ok).toBe(true);
	expect(await get('pyproject.toml')).toEqual(bytes);
	expect((await patch('# changed')).ok).toBe(true);
	expect(await get('pyproject.toml')).toEqual(bytes);
});

it.each(['file', 'workspace'])('applies the %s byte limit to code updates', async (limit) => {
	const { put, get, patch } = await fixture(
		limit === 'file' ? { maxFileBytes: 10 } : { maxTotalBytes: 16 },
	);
	if (limit === 'workspace') expect((await put('data.csv', utf8('123456'))).ok).toBe(true);
	const code = '# 12345678';
	expect((await patch(code)).ok).toBe(true);
	const bigger = `${code}9`;
	const control = await put('notebook.py', utf8(bigger));
	expect([413, 429]).toContain(control.status);
	const update = await patch(bigger);
	expect.soft([413, 429]).toContain(update.status);
	expect(await get('notebook.py')).toEqual(utf8(code));
});

it('keeps quoted and literal percent filenames distinct', async () => {
	const { put, get } = await fixture();
	const quoted = 'data"sheet.csv';
	const literal = 'data%22sheet.csv';
	expect((await put(quoted, utf8('first'))).ok).toBe(true);
	expect((await put(literal, utf8('second'))).ok).toBe(true);
	expect(await get(quoted)).toEqual(utf8('first'));
	expect(await get(literal)).toEqual(utf8('second'));
});

it('counts the proposed code and dependencies together in UTF-8 bytes', async () => {
	const { get, patch } = await fixture({ maxTotalBytes: 10 });
	expect((await patch('# 123456', '#a')).ok).toBe(true);
	expect((await patch('# 1', '# π123')).ok).toBe(true);
	expect((await patch('# 1', '# π1234')).status).toBe(429);
	expect(await get('notebook.py')).toEqual(utf8('# 1'));
	expect(await get('pyproject.toml')).toEqual(utf8('# π123'));
});
