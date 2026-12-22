import { sampleIntegrationTable } from '../integrations/discovery';
import { DATA_MAX_BYTES, dataBytes } from '../integrations/bounds';
import { localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import { assert, describe, expect, it, vi } from 'vitest';
import { UserId } from '@marimo-hub/core';
import { setupNotebookSearch } from '../testing/notebookSearch';
import { createTestApi, expectOk, expectError } from '../testing';
import { setupDiscovery } from '../testing/integrationDiscovery';
import { connectMcpClient, mcpPrincipal, mcpRequest } from '../testing/mcp';

const stats = { include_profile: 'only' as const };
const table = { namespace: ['sales'], table: 'orders' };

async function fixture({ enableSearch = true, preview = true, classified = false } = {}) {
	const world = await setupDiscovery();
	const { bucket, project, catalog, integrations, deps } = world;
	const resourceSecurity = localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext());
	const security = classified ? { resourceSecurity } : {};
	const { search, source } = setupNotebookSearch({ ...deps, ...security });
	const base = `/projects/${project.id}/integrations/${catalog.id}/browse`;
	const api = createTestApi({
		bucket,
		userId: mcpPrincipal.id,
		subject: mcpPrincipal,
		deps: {
			integrations,
			...security,
			dataBrowser: { ...deps.dataBrowser!, preview },
			search: enableSearch ? search : undefined,
		},
	});
	const createNotebook = (title: string, code = 'orders = 42') =>
		api.deps.services.notebooks.createNotebook(
			project.id,
			{ title, description: '', code },
			mcpPrincipal.id,
		);
	return {
		createNotebook,
		...world,
		api,
		source,
		search,
		resourceSecurity,
		preview: `${base}/preview`,
		indexer: search.indexer,
		references: `${base}/notebooks?namespace=sales&table=orders`,
	};
}

it('serves rows and statistics from one bounded read and rejects ambiguous modes', async () => {
	const { api, preview, previewRows } = await fixture();
	for (const extra of [{ include_profile: 'invalid' }, { columns: ['id'] }, { sample_rows: 1 }])
		await expectError(await api.request('POST', preview, { ...table, ...extra }), 422);
	expect(previewRows).not.toHaveBeenCalled();
	previewRows.mockResolvedValue({ columns: ['id'], rows: [[1], [2]] });
	expect(
		await expectOk(
			await api.request('POST', preview, { ...table, limit: 1, include_profile: true }),
		),
	).toMatchObject({
		columns: ['id'],
		rows: [[1]],
		profile: { rows_sampled: 1, columns: [{ name: 'id', distinct_count: 1 }] },
	});
	expect(previewRows).toHaveBeenCalledOnce();
	expect(
		await expectOk(
			await api.request('POST', preview, { ...table, limit: 1, include_profile: false }),
		),
	).toEqual({ columns: ['id'], rows: [[1]] });
});

it('bounds the profile response without serializing raw rows', async () => {
	const { api, preview, previewRows } = await fixture();
	previewRows.mockResolvedValueOnce({ columns: ['id'], rows: [['界'.repeat(DATA_MAX_BYTES)]] });
	const data = await expectOk(await api.request('POST', preview, { ...table, ...stats }));
	expect(dataBytes(data)).toBeLessThanOrEqual(DATA_MAX_BYTES);
	previewRows.mockResolvedValueOnce({ columns: ['界'.repeat(DATA_MAX_BYTES)], rows: [] });
	await expectError(await api.request('POST', preview, { ...table, ...stats }), 422);
});

it('never substitutes a prefix for an explicit statistics-only selection', async () => {
	const { api, preview, previewRows, call } = await fixture();
	const names = Array.from({ length: 50 }, (_, i) => `${'界'.repeat(82)}${i}`);
	previewRows.mockResolvedValue({ columns: names, rows: [names.map(() => 'private')] });
	const input = { ...table, columns: [names[49]] };
	const selected = await expectOk(
		await api.request('POST', preview, { ...input, ...stats }),
		'integrations.project.browse.preview',
	);
	expect(selected).toMatchObject({ profile: { truncated: false, columns: [{ name: names[49] }] } });
	expect(JSON.stringify(selected)).not.toContain('private');
	const result = await call('profile_table', input);
	expect(result.structuredContent).toEqual(selected.profile);
	expect(JSON.stringify(result)).not.toContain('private');
	await expectError(
		await api.request('POST', preview, { ...table, ...stats, columns: names }),
		422,
	);
	const oversized = await call('profile_table', { ...table, columns: names });
	expect(oversized.isError).toBe(true);
	expect(JSON.stringify(oversized)).not.toContain('private');
});

it('returns only sample statistics for nested values and empty samples', async () => {
	const { api, previewRows, preview, call } = await fixture();
	previewRows.mockResolvedValue({
		columns: ['obj', 'id'],
		rows: [
			[{ secret: 'hidden' }, 1],
			[['nested'], 1],
			[null, 2],
		],
	});
	const res = await api.request('POST', preview, { ...table, ...stats });
	expect(res.headers.get('cache-control')).toBe('no-store');
	const result = await expectOk(res, 'integrations.project.browse.preview');
	expect(Object.keys(result)).toEqual(['profile']);
	const data = result.profile;
	assert.isDefined(data);
	expect(data).toMatchObject({
		rows_sampled: 3,
		sample_limit: 20,
		columns: [
			{ name: 'obj', null_count: 1, distinct_count: 0, unsupported_count: 2 },
			{ name: 'id', null_count: 0, distinct_count: 2, unsupported_count: 0 },
		],
	});
	expect(JSON.stringify(data)).not.toContain('hidden');
	expect((await call('profile_table', table)).structuredContent).toEqual(data);
	previewRows.mockResolvedValue({ columns: ['id'], rows: [] });
	expect(await expectOk(await api.request('POST', preview, { ...table, ...stats }))).toMatchObject({
		profile: {
			rows_sampled: 0,
			columns: [{ null_count: 0, distinct_count: 0 }],
		},
	});
});

it('checks live notebook access for possible references in metadata mode without reading rows', async () => {
	const { project, api, source, indexer, previewRows, references, catalog, createNotebook } =
		await fixture({
			preview: false,
		});
	const { notebooks } = api.deps.services;
	const visible = await createNotebook('Revenue');
	const hidden = await createNotebook('Confidential');
	await indexer.step(project.id, source, new AbortController().signal);
	await notebooks.setSecurityLabels(
		project.id,
		hidden.id,
		{ classification: 'secret', compartments: [] },
		mcpPrincipal.id,
	);
	const res = await api.request('GET', references);
	expect(res.headers.get('cache-control')).toBe('no-store');
	const data = await expectOk(res, 'integrations.project.browse.notebooks');
	expect(data).toMatchObject({
		integration_binding: 'unverified',
		items: [{ kind: 'code', resource: { notebook_id: visible.id } }],
	});
	expect(JSON.stringify(data)).not.toContain(hidden.id);
	const client = await connectMcpClient(api.deps, mcpPrincipal);
	const reply = await client.callTool({
		name: 'find_notebooks_using_table',
		arguments: { project: project.id, integration: catalog.id, ...table },
	});
	expect(reply.structuredContent).toEqual(data);
	expect(previewRows).not.toHaveBeenCalled();
});

it('handles missing search and rejects invalid sample sizes before upstream access', async () => {
	const { api, getTableSchema, previewRows, references, preview } = await fixture({
		enableSearch: false,
	});
	await expectError(await api.request('GET', references), 404);
	await expectError(await api.request('POST', preview, { ...table, ...stats, limit: 101 }), 422);
	expect(getTableSchema).not.toHaveBeenCalled();
	expect(previewRows).not.toHaveBeenCalled();
});

it('requires integration.use on both endpoints', async () => {
	const { api, bucket, project, integrations, getTableSchema, previewRows, references, preview } =
		await fixture();
	const { request } = createTestApi({
		bucket,
		userId: mcpPrincipal.id,
		subject: {
			credential: {
				kind: 'personal-access-token',
				id: 'limited',
				grant: { actions: ['integration.read'], projects: [project.id] },
			},
		},
		deps: { integrations, dataBrowser: api.deps.dataBrowser, search: api.deps.search },
	});
	await expectError(await request('GET', references), 403);
	await expectError(await request('POST', preview, { ...table, ...stats }), 403);
	expect(getTableSchema).not.toHaveBeenCalled();
	expect(previewRows).not.toHaveBeenCalled();
});

async function editorFixture() {
	const world = await fixture();
	const { api, project, bucket, integrations } = world;
	const editor = UserId.parse('table-editor');
	const { projects } = api.deps.services;
	await projects.addMember(project.id, { user_id: editor }, 'editor', mcpPrincipal.id);
	const member = createTestApi({
		bucket,
		userId: editor,
		deps: { integrations, dataBrowser: api.deps.dataBrowser, search: api.deps.search },
	});
	return { ...world, editor, projects, member };
}

it.each(['profile', 'notebooks'])(
	'withholds an in-flight %s response after an editor is demoted',
	async (operation) => {
		const {
			project,
			projects,
			editor,
			member: { request },
			previewRows,
			getTableSchema,
			references,
			preview,
		} = await editorFixture();
		const demote = () => projects.updateMemberRole(project.id, editor, 'viewer', mcpPrincipal.id);
		if (operation === 'profile') {
			previewRows.mockImplementationOnce(async () => {
				await demote();
				return { columns: ['restricted'], rows: [[42]] };
			});
		} else {
			getTableSchema.mockImplementationOnce(async () => {
				await demote();
				return { columns: [] };
			});
		}
		const res =
			operation === 'profile'
				? await request('POST', preview, { ...table, ...stats })
				: await request('GET', references);
		await expectError(res, 403);
	},
);

it('rejects a profile when the integration is renamed during sampling', async () => {
	const { api, project, catalog, integrations, previewRows, preview } = await fixture();
	previewRows.mockImplementationOnce(async () => {
		await integrations.update(project.id, catalog.id, { name: 'new-warehouse' }, mcpPrincipal.id);
		return { columns: ['old'], rows: [[42]] };
	});
	await expectError(await api.request('POST', preview, { ...table, ...stats }), 409);
});

it('bounds partial profiles by row and column without including excess values', async () => {
	const { api, previewRows, preview } = await fixture();
	const columns = Array.from({ length: 51 }, (_, i) => `field_${i}`);
	previewRows.mockResolvedValue({
		columns,
		rows: [columns, columns.map(() => null), columns.map(() => 'excess')],
	});
	const { profile: data } = await expectOk(
		await api.request('POST', preview, { ...table, ...stats, limit: 2 }),
		'integrations.project.browse.preview',
	);
	assert.isDefined(data);
	expect(data).toMatchObject({ rows_sampled: 2, truncated: true, sample_limit: 2 });
	expect(data.columns).toHaveLength(50);
	expect(data.columns[49]).toEqual({
		name: 'field_49',
		null_count: 1,
		non_null_count: 1,
		distinct_count: 1,
		unsupported_count: 0,
	});
	expect(JSON.stringify(data)).not.toContain('field_50');
	const selected = await expectOk(
		await api.request('POST', preview, { ...table, ...stats, columns: ['field_50'] }),
		'integrations.project.browse.preview',
	);
	expect(selected.profile).toMatchObject({
		rows_sampled: 3,
		truncated: false,
		columns: [{ name: 'field_50', distinct_count: 2 }],
	});
});

it('does not dispatch an already cancelled profile to the provider', async () => {
	const { api, project, catalog, previewRows } = await fixture();
	const signal = AbortSignal.abort(new Error('Stopped'));
	await expect(
		sampleIntegrationTable(
			{
				deps: api.deps,
				user: mcpPrincipal,
				pid: project.id,
				iid: catalog.id,
				signal,
				request: mcpRequest,
			},
			{ ...table, ...stats, limit: 20 },
		),
	).rejects.toThrow('Stopped');
	expect(previewRows).not.toHaveBeenCalled();
});

const secret = { classification: 'SECRET', compartments: [] };
const changes = ['lowered', 'revoked', 'unavailable'] as const;

function clearanceChange(security: ReturnType<typeof localResourceSecurity>) {
	const resolve = vi.spyOn(security.subjectContext!, 'resolve');
	return (change: (typeof changes)[number]) => {
		if (change === 'unavailable') resolve.mockRejectedValue(new Error('Lookup failed'));
		else
			resolve.mockResolvedValue(
				change === 'revoked' ? null : makeSubjectContext({ classification: 'UNCLASSIFIED' }),
			);
	};
}

describe.each(changes)('clearance %s during a request', (change) => {
	it.each(['profile', 'preview'] as const)('withholds %s after sampling', async (operation) => {
		const world = await fixture({ classified: true });
		const { api, resourceSecurity, project, previewRows } = world;
		await api.deps.services.projects.setSecurityLabels(project.id, secret, mcpPrincipal.id);
		const changeClearance = clearanceChange(resourceSecurity);
		previewRows.mockImplementationOnce(async () => {
			changeClearance(change);
			return { columns: ['restricted'], rows: [[42]] };
		});
		await expectError(
			await api.request(
				'POST',
				world.preview,
				operation === 'profile' ? { ...table, ...stats } : table,
			),
			404,
		);
		expect(previewRows).toHaveBeenCalledOnce();
	});

	it('uses the clearance at the end of metadata loading for mixed classifications', async () => {
		const { api, project, resourceSecurity, createNotebook, indexer, source, references } =
			await fixture({ classified: true });
		const { notebooks, projects } = api.deps.services;
		await projects.setSecurityLabels(
			project.id,
			{ classification: 'UNCLASSIFIED', compartments: [] },
			mcpPrincipal.id,
		);
		const restricted = await createNotebook('Restricted forecast', 'orders = "secret forecast"');
		await notebooks.setSecurityLabels(project.id, restricted.id, secret, mcpPrincipal.id);
		const publicReport = await createNotebook('Public report');
		await indexer.step(project.id, source, new AbortController().signal);

		const changeClearance = clearanceChange(resourceSecurity);
		const get = notebooks.getNotebookMeta.bind(notebooks);
		let loaded = 0;
		vi.spyOn(notebooks, 'getNotebookMeta').mockImplementation(async (...args) => {
			const meta = await get(...args);
			if (++loaded === 2) changeClearance(change);
			return meta;
		});

		const res = await api.request('GET', references);
		expect(loaded).toBe(2);
		if (change !== 'lowered') {
			await expectError(res, 404);
			return;
		}
		const data = await expectOk(res, 'integrations.project.browse.notebooks');
		expect(data).toMatchObject({
			items: [{ resource: { notebook_id: publicReport.id } }],
			partial: true,
		});
		const payload = JSON.stringify(data);
		expect(payload).not.toContain(restricted.id);
		expect(payload).not.toContain('Restricted forecast');
		expect(payload).not.toContain('secret forecast');
	});

	it.each(['project', 'notebook'])(
		'rechecks %s clearance after search returns matches',
		async (scope) => {
			const {
				api,
				resourceSecurity,
				project,
				search,
				source,
				indexer,
				references,
				createNotebook,
			} = await fixture({
				classified: true,
			});
			const { notebooks, projects } = api.deps.services;
			const notebook = await createNotebook('Private');
			await createNotebook('Public');
			if (scope === 'project')
				await projects.setSecurityLabels(project.id, secret, mcpPrincipal.id);
			else await notebooks.setSecurityLabels(project.id, notebook.id, secret, mcpPrincipal.id);
			await indexer.step(project.id, source, new AbortController().signal);
			const changeClearance = clearanceChange(resourceSecurity);
			const original = search.service.search.bind(search.service);
			vi.spyOn(search.service, 'search').mockImplementationOnce(async (...args) => {
				const results = await original(...args);
				expect(results.items).toHaveLength(2);
				changeClearance(change);
				return results;
			});
			const res = await api.request('GET', references);
			if (scope === 'project') await expectError(res, 404);
			else
				expect(await expectOk(res)).toMatchObject({ items: [{ title: 'Public' }], partial: true });
		},
	);
});

it('returns a ranked subset and coverage when multibyte snippets exceed the byte limit', async () => {
	const { api, project, source, indexer, references, search, catalog, createNotebook } =
		await fixture();
	for (let i = 0; i < 10; i++) await createNotebook(`Report ${i}`, `# ${'id 界 '.repeat(100)}`);
	await indexer.step(project.id, source, new AbortController().signal);
	const results = await search.service.search(mcpPrincipal, {
		project_id: project.id,
		q: 'id',
		kinds: ['code'],
		limit: 10,
		mode: 'keyword',
	});
	expect(results.items).toHaveLength(10);
	expect(dataBytes(results)).toBeGreaterThan(DATA_MAX_BYTES);
	const data = await expectOk(
		await api.request('GET', `${references.replace('orders', 'id')}&limit=10`),
		'integrations.project.browse.notebooks',
	);
	expect(dataBytes(data)).toBeLessThanOrEqual(DATA_MAX_BYTES);
	expect(data.partial).toBe(true);
	expect(data.coverage).toEqual(results.coverage);
	expect(data.items.length).toBeGreaterThan(0);
	expect(data.items).toEqual(results.items.slice(0, data.items.length));
	expect(
		dataBytes({ ...data, items: results.items.slice(0, data.items.length + 1) }),
	).toBeGreaterThan(DATA_MAX_BYTES);
	const client = await connectMcpClient(api.deps, mcpPrincipal);
	const reply = await client.callTool({
		name: 'find_notebooks_using_table',
		arguments: {
			project: project.id,
			integration: catalog.id,
			namespace: table.namespace,
			table: 'id',
			limit: 10,
		},
	});
	expect(reply.structuredContent).toEqual(data);
});

it.each(['removed', 'demoted', 'renamed'] as const)(
	'withholds notebook matches when access changes during the metadata read (%s)',
	async (change) => {
		const {
			member,
			editor,
			projects,
			project,
			integrations,
			catalog,
			createNotebook,
			indexer,
			source,
			references,
		} = await editorFixture();
		await createNotebook('Private');
		await indexer.step(project.id, source, new AbortController().signal);
		const { notebooks } = member.deps.services;
		const get = notebooks.getNotebookMeta.bind(notebooks);
		const read = vi.spyOn(notebooks, 'getNotebookMeta').mockImplementationOnce(async (...args) => {
			const meta = await get(...args);
			if (change === 'removed') await projects.removeMember(project.id, editor, mcpPrincipal.id);
			else if (change === 'demoted')
				await projects.updateMemberRole(project.id, editor, 'viewer', mcpPrincipal.id);
			else
				await integrations.update(
					project.id,
					catalog.id,
					{ name: 'new-warehouse' },
					mcpPrincipal.id,
				);
			return meta;
		});
		const res = await member.request('GET', references);
		expect(read).toHaveBeenCalledOnce();
		if (change === 'renamed') await expectError(res, 409);
		else {
			await expectError(res, 403);
			await expectError(await member.request('GET', references), 403);
			expect(read).toHaveBeenCalledOnce();
		}
	},
);
