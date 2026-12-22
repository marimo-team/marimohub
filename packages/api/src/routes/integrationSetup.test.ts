import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createIntegrationId, MAX_INTEGRATIONS_PER_SCOPE, paths } from '@marimo-hub/core';
import { externalTokenGrant } from '@marimo-hub/core/token-grants';
import { localResourceSecurity, makeSubjectContext, uid } from '@marimo-hub/core/testing';
import { createTestApi, expectOk } from '../testing';
import { setupDiscovery } from '../testing/integrationDiscovery';
import { connectMcpClient, mcpPrincipal } from '../testing/mcp';

afterEach(() => vi.restoreAllMocks());

const input = { kind: 'test_catalog', destination: 'data' };
const body = { name: 'analytics', config: { token: 'setup-secret-fixture' } };

async function fixture() {
	const world = await setupDiscovery();
	const { bucket, project, integrations, client } = world;
	const asUser = (userId: typeof mcpPrincipal.id) =>
		createTestApi({ bucket, userId, deps: { integrations } }).request;
	const request = asUser(mcpPrincipal.id);
	const base = `/projects/${project.id}`;
	const path = `${base}/integration-setup`;
	const start = async (actor = request) =>
		expectOk(await actor('POST', path, input), 'integration-setup.start', 201);
	function afterStaging(action: () => Promise<void> | void) {
		const put = bucket.put.bind(bucket);
		const claim = paths.project(project.id).integrationNameClaim(body.name);
		const staged = vi.fn(action);
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			const stored = await put(key, value, options);
			if (key === claim && staged.mock.calls.length === 0) await staged();
			return stored;
		});
		return staged;
	}
	const startMcp = (caller = client) =>
		caller.callTool({
			name: 'start_connection_setup',
			arguments: { project: project.id, kind: input.kind },
		});
	async function managerLink(caller = client) {
		const result = await startMcp(caller);
		const { request_id, setup_url } = z
			.object({ request_id: z.uuid(), setup_url: z.url() })
			.parse(result.structuredContent);
		expect(setup_url).toBe(
			`https://hub.example.com/projects/${project.id}/connection-setup/${request_id}`,
		);
		return request_id;
	}
	return { ...world, asUser, request, base, path, start, startMcp, managerLink, afterStaging };
}

it('claims once across concurrent submissions and rejects replay even with another name', async () => {
	const { request, start, path, integrations, bucket, project } = await fixture();
	const { request_id } = await start();
	const url = `${path}/${request_id}`;
	const create = vi.spyOn(integrations, 'create');
	const responses = await Promise.all(
		['first', 'second'].map(async (name) => request('POST', `${url}/save`, { ...body, name })),
	);
	expect(responses.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
	expect(create).toHaveBeenCalledOnce();
	const saved = await expectOk(
		responses.find((r) => r.status === 201)!,
		'integration-setup.save',
		201,
	);
	expect(saved).toMatchObject({
		status: 'completed',
		integration_id: expect.any(String),
		request_id,
	});
	expect(await expectOk(await request('GET', url), 'integration-setup.get')).toEqual(saved);
	expect(JSON.stringify(saved)).not.toContain(body.config.token);
	expect(
		await (await bucket.get(paths.integrationSetup(project.id, mcpPrincipal.id)))?.text(),
	).not.toContain(body.config.token);
	expect((await request('POST', `${url}/save`, body)).status).toBe(409);
});

it('binds the actor and project and rechecks manager and read access', async () => {
	const { request, path, start, base, asUser, client, deps, project, startMcp } = await fixture();
	const member = uid('setup-manager');
	const other = asUser(member);
	await expectOk(
		await request('POST', `${base}/members`, { user_id: member, role: 'manager' }),
		201,
	);
	const { request_id } = await start(other);
	const url = `${path}/${request_id}`;
	expect((await request('GET', url)).status).toBe(404);
	expect((await request('POST', `${url}/save`, body)).status).toBe(404);
	const second = await deps.services.projects.createProject(
		{ name: 'Second', description: '' },
		member,
	);
	expect((await other('GET', url.replace(project.id, second.id))).status).toBe(404);
	await expectOk(await request('PUT', `${base}/members/${member}`, { role: 'editor' }));
	expect((await other('POST', `${url}/save`, body)).status).toBe(403);
	const message = (await start(other)).manager_request;
	expect(message).toContain(project.id);
	expect(message).not.toContain(request_id);
	const restricted = await connectMcpClient(deps, {
		...mcpPrincipal,
		id: member,
		credential: { kind: 'external-access-token', grant: externalTokenGrant(['marimohub:read'])! },
	});
	const result = await startMcp(restricted);
	expect(result.structuredContent).toEqual({
		status: 'manager_required',
		manager_request: message,
	});
	await expectOk(await request('DELETE', `${base}/members/${member}`));
	expect((await other('GET', url)).status).toBe(403);
	expect((await other('POST', `${url}/save`, body)).status).toBe(403);
	expect(
		(
			await client.callTool({
				name: 'get_connection_setup_status',
				arguments: { project: project.id, request_id },
			})
		).isError,
	).toBe(true);
});

it('rejects expired requests, unsupported kinds, injected destinations and kind changes', async () => {
	const { request, path, start } = await fixture();
	for (const extra of [
		{ destination: 'https://example.org' },
		{ kind: 'agent_context' },
		{ config: body.config },
	]) {
		expect((await request('POST', path, { ...input, ...extra })).status).toBe(422);
	}
	const setup = await start();
	const url = `${path}/${setup.request_id}`;
	expect((await request('POST', `${url}/save`, { ...body, kind: 'postgres' })).status).toBe(422);
	vi.spyOn(Date, 'now').mockReturnValue(Date.parse(setup.expires_at));
	expect((await request('GET', url)).status).toBe(404);
	expect((await request('POST', `${url}/save`, body)).status).toBe(404);
});

it('returns only a setup URL and safe status through MCP and never replays uncertain writes', async () => {
	const { request, client, project, path, integrations, managerLink, start } = await fixture();
	const request_id = await managerLink();
	const url = `${path}/${request_id}/save`;
	const saved = await expectOk(await request('POST', url, body), 'integration-setup.save', 201);
	const response = await client.callTool({
		name: 'get_connection_setup_status',
		arguments: { project: project.id, request_id },
	});
	expect(response.structuredContent).toEqual({
		request_id,
		integration_id: saved.integration_id,
		status: 'completed',
	});
	expect(JSON.stringify(response)).not.toContain(body.config.token);
	const next = await start();
	const save = `${path}/${next.request_id}/save`;
	const create = vi
		.spyOn(integrations, 'create')
		.mockRejectedValueOnce(new Error(body.config.token));
	expect(await (await request('POST', save, body)).text()).not.toContain(body.config.token);
	expect((await request('POST', save, body)).status).toBe(409);
	expect(create).toHaveBeenCalledOnce();
});

it('keeps a claimed save across expiry and pruning by another tab', async () => {
	const { request, path, start, afterStaging, integrations } = await fixture();
	const setup = await start();
	const url = `${path}/${setup.request_id}`;
	const create = vi.spyOn(integrations, 'create');
	const staged = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	afterStaging(() => {
		staged.resolve();
		return resume.promise;
	});
	const saving = request('POST', `${url}/save`, body);
	await staged.promise;
	vi.spyOn(Date, 'now').mockReturnValue(Date.parse(setup.expires_at) + 1);
	try {
		await start();
		expect((await request('POST', `${url}/save`, body)).status).toBe(409);
		expect(await expectOk(await request('GET', url), 'integration-setup.get')).toMatchObject({
			status: 'saving',
		});
	} finally {
		resume.resolve();
	}
	const result = await expectOk(await saving, 'integration-setup.save', 201);
	expect(result).toMatchObject({ status: 'completed', integration_id: expect.any(String) });
	expect(await expectOk(await request('GET', url), 'integration-setup.get')).toEqual(result);
	expect(create).toHaveBeenCalledOnce();
});

it.each(['role', 'suspension', 'clearance', 'clearance lookup'] as const)(
	'checks delayed %s loss before publishing a staged connection',
	async (loss) => {
		const { request, start, bucket, project, path, base, integrations, deps, afterStaging } =
			await fixture();
		const member = uid('delayed-manager');
		await expectOk(
			await request('POST', `${base}/members`, { user_id: member, role: 'manager' }),
			201,
		);
		const resourceSecurity = localResourceSecurity(
			['UNCLASSIFIED', 'SECRET'],
			makeSubjectContext(),
		);
		const api = createTestApi({ bucket, userId: member, deps: { integrations, resourceSecurity } });
		const classified = loss === 'clearance' || loss === 'clearance lookup';
		if (classified)
			await api.deps.services.projects.setSecurityLabels(
				project.id,
				{ classification: 'SECRET', compartments: [] },
				mcpPrincipal.id,
			);
		const setup = await start(api.request);
		const revoked = afterStaging(async () => {
			if (loss === 'role')
				await expectOk(await request('PUT', `${base}/members/${member}`, { role: 'editor' }));
			else if (loss === 'suspension') await deps.services.identities.setSuspension(member, true);
			else {
				const resolve = vi.spyOn(resourceSecurity.subjectContext!, 'resolve');
				if (loss === 'clearance') resolve.mockResolvedValue(null);
				else resolve.mockRejectedValue(new Error('Clearance resolver unavailable'));
			}
		});
		const save = await api.request('POST', `${path}/${setup.request_id}/save`, body);
		expect(revoked).toHaveBeenCalledOnce();
		expect(save.status).toBe(classified ? 404 : 403);
		expect(await integrations.list(project.id)).not.toContainEqual(
			expect.objectContaining({ name: body.name }),
		);
		await expect(
			integrations.create(project.id, { ...body, kind: input.kind }, mcpPrincipal.id),
		).resolves.toMatchObject({ name: body.name });
	},
);

it.each(['transient', 'lost acknowledgement', 'unavailable'] as const)(
	'returns the published ID on %s receipt failure and never repeats creation',
	async (mode) => {
		const { request, start, path, bucket, project, integrations } = await fixture();
		const setup = await start();
		const url = `${path}/${setup.request_id}`;
		const key = paths.integrationSetup(project.id, mcpPrincipal.id);
		const put = bucket.put.bind(bucket);
		const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
		let failures = 0;
		vi.spyOn(bucket, 'put').mockImplementation(async (k, value, options) => {
			if (
				k === key &&
				typeof value === 'string' &&
				value.includes('"completed"') &&
				(!failures || mode === 'unavailable')
			) {
				failures++;
				if (mode === 'lost acknowledgement') await put(k, value, options);
				throw new Error(body.config.token);
			}
			return put(k, value, options);
		});
		const saved = await expectOk(
			await request('POST', `${url}/save`, body),
			'integration-setup.save',
			201,
		);
		expect(failures).toBeGreaterThan(0);
		const actual = (await integrations.list(project.id)).filter((item) => item.name === body.name);
		expect(actual).toHaveLength(1);
		expect(saved).toMatchObject({ status: 'completed', integration_id: actual[0].id });
		const status = await expectOk(await request('GET', url), 'integration-setup.get');
		expect(status).toMatchObject({ status: 'completed', integration_id: saved.integration_id });
		expect((await request('POST', `${url}/save`, { ...body, name: 'replayed' })).status).toBe(409);
		expect(JSON.stringify(logs.mock.calls)).not.toContain(body.config.token);
	},
);

it('accepts a corrected draft after safe validation failures and redacts rejected input', async () => {
	const { request, start, path, project, client } = await fixture();
	const setup = await start();
	const save = `${path}/${setup.request_id}/save`;
	for (const draft of [
		{ ...body, name: 'warehouse' },
		{ ...body, config: { token: { value: body.config.token } } },
	]) {
		const response = await request('POST', save, draft);
		expect(response.status).toBe(422);
		expect(await response.text()).not.toContain(body.config.token);
	}
	const rejected = await client.callTool({
		name: 'start_connection_setup',
		arguments: { project: project.id, kind: input.kind, config: body.config },
	});
	expect(rejected.isError).toBe(true);
	expect(JSON.stringify(rejected)).not.toContain(body.config.token);
	await expectOk(await request('POST', save, body), 'integration-setup.save', 201);
});

it('shares the request limit across HTTP and MCP without evicting live requests', async () => {
	const { request, start, path, startMcp } = await fixture();
	const first = await start();
	for (let i = 1; i < 32; i++) await start();
	expect((await request('POST', path, input)).status).toBe(429);
	expect(await startMcp()).toMatchObject({
		isError: true,
		structuredContent: { code: 'RESOURCE_EXHAUSTED' },
	});
	await expectOk(await request('GET', `${path}/${first.request_id}`), 'integration-setup.get');
});

it.each(['read', 'run', 'edit'])(
	'hands a manager with %s scope a link without granting save access',
	async (scope) => {
		const { bucket, deps, managerLink, integrations, request, path } = await fixture();
		const credential = {
			kind: 'external-access-token' as const,
			grant: externalTokenGrant([`marimohub:${scope}`])!,
		};
		const client = await connectMcpClient(deps, { ...mcpPrincipal, credential });
		const request_id = await managerLink(client);
		const scoped = createTestApi({
			bucket,
			userId: mcpPrincipal.id,
			subject: { credential },
			deps: { integrations },
		});
		const url = `${path}/${request_id}/save`;
		expect((await scoped.request('POST', url, body)).status).toBe(403);
		await expectOk(await request('POST', url, body), 'integration-setup.save', 201);
	},
);

it('requires both project scope and integration.read for the MCP handoff', async () => {
	const { project, deps, startMcp, bucket } = await fixture();
	const other = await deps.services.projects.createProject(
		{ name: 'Other', description: '' },
		mcpPrincipal.id,
	);
	for (const [action, pid] of [
		['project.read', project.id],
		['integration.read', other.id],
	] as const) {
		const client = await connectMcpClient(deps, {
			...mcpPrincipal,
			credential: {
				kind: 'personal-access-token',
				id: 'limited',
				grant: { actions: [action], projects: [pid] },
			},
		});
		expect((await startMcp(client)).isError).toBe(true);
	}
	expect(await bucket.get(paths.integrationSetup(project.id, mcpPrincipal.id))).toBeNull();
});

it('reports capacity before publication and accepts the same draft once a slot opens', async () => {
	const { bucket, project, catalog, integrations, request, path, start } = await fixture();
	const scope = paths.project(project.id);
	const head = z
		.record(z.string(), z.unknown())
		.parse(await (await bucket.get(scope.integration(catalog.id).head))!.json());
	const existing = await integrations.list(project.id);
	for (let i = existing.length; i < MAX_INTEGRATIONS_PER_SCOPE; i++) {
		const id = createIntegrationId();
		await bucket.put(
			scope.integration(id).head,
			JSON.stringify({ ...head, id, name: `item-${i}` }),
		);
	}
	const setup = await start();
	const url = `${path}/${setup.request_id}`;
	const save = await request('POST', `${url}/save`, body);
	expect(save.status).toBe(429);
	expect(await save.text()).not.toContain(body.config.token);
	expect(await expectOk(await request('GET', url), 'integration-setup.get')).toMatchObject({
		status: 'pending',
	});
	await integrations.delete(project.id, catalog.id);
	await expectOk(await request('POST', `${url}/save`, body), 'integration-setup.save', 201);
});
