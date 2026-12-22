import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { apiData, createApiClient } from '@marimo-hub/client';
import type { IntegrationCapabilities } from '@marimo-hub/client';
import {
	DataPreviewService,
	DuckDBWasmDataPreview,
	DataQueryService,
	DataQueryUserError,
	UserId,
} from '@marimo-hub/core';
import { fakeComputeFrom, makeFakeSandbox } from '@marimo-hub/core/testing';
import { createTestApi, makeTestWif } from '../testing';
import { authorizeSessionStart } from '../routes/sessions';
import {
	discoveryToken,
	setupDiscovery,
	setupLargeDiscovery,
} from '../testing/integrationDiscovery';
import { connectMcpClient, mcpPrincipal } from '../testing/mcp';

afterEach(() => vi.restoreAllMocks());

const secrets =
	/private-(?:client|catalog|object|shadow|key|secret|adapter|sql|failure)|fixture-access|issuer\.example/;

type Discovery = Awaited<ReturnType<typeof setupDiscovery>>;

async function clients(world: Discovery, actor = mcpPrincipal) {
	const { bucket, deps, project, integrations, orgIntegrations } = world;
	const { app } = createTestApi({
		bucket,
		userId: actor.id,
		subject: actor,
		compute: deps.compute,
		deps: {
			integrations,
			orgIntegrations,
			dataBrowser: deps.dataBrowser,
			wif: deps.wif,
			sandbox: deps.sandbox,
			policy: deps.policy,
		},
	});
	const rest = createApiClient({
		fetch: async (request) => {
			const response = await app.request(request);
			expect(await response.clone().text()).not.toMatch(secrets);
			return response;
		},
	});
	const mcp = await connectMcpClient(deps, actor);
	const pid = project.id;
	const params = (iid: string) => ({ path: { pid, iid } });
	async function call(name: string, args: Record<string, unknown> = {}) {
		const result = await mcp.callTool({ name, arguments: { project: pid, ...args } });
		expect(JSON.stringify(result)).not.toMatch(secrets);
		return result;
	}
	async function list(query: { limit?: number; cursor?: string } = {}) {
		const page = await apiData(
			rest.GET('/api/v1/projects/{pid}/integrations', { params: { path: { pid }, query } }),
		);
		expect((await call('list_integrations', query)).structuredContent).toEqual(page);
		return page;
	}
	async function check(iid: string) {
		const data = await apiData(
			rest.GET('/api/v1/projects/{pid}/integrations/{iid}/browse', { params: params(iid) }),
		);
		const capabilities: IntegrationCapabilities | undefined = data.capabilities;
		expect(capabilities).toBeDefined();
		expect(
			(await call('get_integration_capabilities', { integration: iid })).structuredContent,
		).toEqual({ capabilities });
		return data;
	}
	async function checkForbidden(iid: string) {
		const denied = await rest.GET('/api/v1/projects/{pid}/integrations/{iid}/browse', {
			params: params(iid),
		});
		expect(denied.response.status).toBe(403);
		expect(await call('get_integration_capabilities', { integration: iid })).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
	}
	async function listForbidden() {
		const denied = await rest.GET('/api/v1/projects/{pid}/integrations', {
			params: { path: { pid } },
		});
		expect(denied.response.status).toBe(403);
		expect(await call('list_integrations')).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
	}
	return { rest, call, check, checkForbidden, list, listForbidden, params, mcp };
}

function createPostgres(world: Discovery) {
	return world.integrations.create(
		world.project.id,
		{
			kind: 'postgres',
			name: 'pg',
			config: {
				host: 'db.internal',
				database: 'analytics',
				username: 'svc',
				password: 'private-secret',
			},
		},
		mcpPrincipal.id,
	);
}

function createSpark(world: Discovery) {
	return world.integrations.create(
		world.project.id,
		{ kind: 'pyspark', name: 'spark', config: { host: 'spark.example' } },
		mcpPrincipal.id,
	);
}

async function addMember(world: Discovery, role: 'viewer' | 'editor' | 'manager') {
	const member = {
		...mcpPrincipal,
		id: UserId.parse('capability-member'),
		email: 'member@example.com',
	};
	await world.deps.services.projects.addMember(
		world.project.id,
		{ user_id: member.id },
		role,
		mcpPrincipal.id,
	);
	return member;
}

function enableFederation(world: Discovery) {
	const exchange = vi.fn(async () => ({
		accessKeyId: 'private-key',
		secretAccessKey: 'private-secret',
	}));
	world.deps.wif = makeTestWif({ defaultEnabled: true, exchange });
	return exchange;
}

async function queryWorld(dataPreview?: DataPreviewService) {
	const execute = vi.fn(async () => ({ columns: ['value'], rows: [[1]], truncated: false }));
	const world = await setupDiscovery(
		new DataQueryService({
			executorFactory: {
				create: async () => ({ runtime: 'worker', execute, terminate: () => {} }),
			},
			maxConcurrent: 1,
			maxConcurrentPerUser: 1,
			maxRows: 10,
			maxBytes: 4096,
			executionTimeoutMs: 1000,
		}),
		dataPreview,
	);
	const sql = await world.integrations.create(
		world.project.id,
		{
			kind: 'duckdb_http',
			name: 'remote',
			config: {
				url: 'https://data.example.com/file.duckdb',
				auth: { method: 'bearer_token', token: 'private-sql-token' },
			},
		},
		mcpPrincipal.id,
	);
	return { ...world, sql, execute };
}

function operations(
	world: Awaited<ReturnType<typeof queryWorld>>,
	client: Awaited<ReturnType<typeof clients>>,
) {
	const { rest, call, params } = client;
	async function compare(
		name: 'preview_table' | 'preview_object' | 'run_query',
		integration: string,
		body: Record<string, unknown>,
		http: {
			response: Response;
			data?: { data: object };
			error?: { error: { code: string; message: string } };
		},
	) {
		const tool = await call(name, { integration, ...body });
		if (http.data) {
			// Separate executions can take different amounts of time.
			const result =
				name === 'run_query'
					? { ...http.data.data, execution_ms: expect.any(Number) }
					: http.data.data;
			expect(tool.structuredContent).toEqual(result);
		} else {
			expect(tool).toMatchObject({
				isError: true,
				structuredContent: { code: http.error?.error.code, message: http.error?.error.message },
			});
		}
		return http.response.status;
	}
	return {
		async preview(iid = world.catalog.id) {
			const body = { namespace: ['sales'], table: 'orders', limit: 3 };
			const http = await rest.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/preview', {
				params: params(iid),
				body,
			});
			return compare('preview_table', iid, body, http);
		},
		async previewObject() {
			const iid = world.objects.id;
			const body = { bucket: 'lake', key: 'file.txt', limit: 5 };
			const http = await rest.POST(
				'/api/v1/projects/{pid}/integrations/{iid}/browse/objects/preview',
				{ params: params(iid), body },
			);
			return compare('preview_object', iid, body, http);
		},
		async query() {
			const iid = world.sql.id;
			const body = { sql: 'SELECT 1' };
			const http = await rest.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/query', {
				params: params(iid),
				body,
			});
			return compare('run_query', iid, body, http);
		},
	};
}

function createTheme(world: Discovery) {
	return world.integrations.create(
		world.project.id,
		{ kind: 'custom_css', name: 'theme', config: { css: 'body { color: red; }' } },
		mcpPrincipal.id,
	);
}

describe('generated REST client and MCP integration capabilities', () => {
	it('omits capabilities for non-data integrations in REST and MCP', async () => {
		const world = await setupDiscovery();
		const css = await createTheme(world);
		const { list, call, rest, params } = await clients(world);
		const item = (await list()).items.find((entry) => entry.id === css.id);
		expect(item).toBeDefined();
		expect(item).not.toHaveProperty('capabilities');
		expect(
			await apiData(
				rest.GET('/api/v1/projects/{pid}/integrations/{iid}/browse', { params: params(css.id) }),
			),
		).toEqual({ surfaces: {} });
		expect(
			(await call('get_integration_capabilities', { integration: css.id })).structuredContent,
		).toEqual({});
	});

	it('distinguishes S3 kind support from deployed adapters and live operations', async () => {
		const world = await setupDiscovery();
		world.deps.dataBrowser!.query = true;
		const { rest, check } = await clients(world);
		const kinds = await apiData(rest.GET('/api/v1/integrations/kinds'));
		expect(kinds.find((kind) => kind.kind === 's3')).toMatchObject({
			supports_sql: false,
			data_support: { sql: true, objects: true },
		});
		const available = { status: 'available' };
		const unsupported = { status: 'unavailable', reason: 'unsupported' };
		expect((await check(world.objects.id)).capabilities).toMatchObject({
			notebook: available,
			tables: unsupported,
			table_preview: unsupported,
			objects: available,
			object_preview: available,
			object_download: available,
			object_write: { status: 'unavailable', reason: 'connection_restricted' },
			sql: { status: 'unavailable', reason: 'missing_adapter' },
		});
	});

	it('rechecks preview and query permissions on the same clients after each demotion', async () => {
		const world = await queryWorld();
		const member = await addMember(world, 'manager');
		const projects = world.deps.services.projects;
		const pid = world.project.id;
		const client = await clients(world, member);
		const actions = operations(world, client);
		expect((await client.check(world.sql.id)).capabilities?.sql).toEqual({ status: 'available' });
		expect(await actions.query()).toBe(200);
		await projects.updateMemberRole(pid, member.id, 'editor', mcpPrincipal.id);
		expect(await actions.query()).toBe(403);
		expect((await client.check(world.sql.id)).capabilities?.sql).toMatchObject({
			reason: 'permission_denied',
		});
		expect((await client.check(world.catalog.id)).capabilities?.table_preview).toEqual({
			status: 'available',
		});
		expect(await actions.preview()).toBe(200);
		expect(await actions.previewObject()).toBe(200);
		await projects.updateMemberRole(pid, member.id, 'viewer', mcpPrincipal.id);
		expect(await actions.preview()).toBe(403);
		expect(await actions.previewObject()).toBe(403);
		expect(world.objectBrowser.previewObject).toHaveBeenCalledTimes(2);
		expect(await actions.query()).toBe(403);
		const page = await client.list();
		expect(
			page.items.find((item) => item.id === world.catalog.id)?.capabilities?.table_preview,
		).toMatchObject({ reason: 'permission_denied' });
		await client.checkForbidden(world.catalog.id);
		expect(world.execute).toHaveBeenCalledTimes(2);
		expect(world.previewRows).toHaveBeenCalledTimes(2);
	});

	it('defers personal authentication checks to the selected connection', async () => {
		const world = await setupDiscovery();
		const { integrations, project, deps } = world;
		const profile = {
			clientId: 'private-client',
			deviceEndpoint: 'https://issuer.example/device',
			tokenEndpoint: 'https://issuer.example/token',
			resourceOrigin: 'https://data.example',
			verificationOrigins: ['https://issuer.example'],
		};
		const spark = await integrations.create(
			project.id,
			{
				kind: 'pyspark',
				name: 'spark',
				config: {
					host: 'data.example',
					port: 443,
					auth: {
						method: 'oauth2_device_code',
						client_id: profile.clientId,
						device_authorization_endpoint: profile.deviceEndpoint,
						token_endpoint: profile.tokenEndpoint,
					},
				},
			},
			mcpPrincipal.id,
		);
		const { list } = await clients(world);
		const page = await list();
		expect(JSON.stringify(page)).not.toContain('oauth2_device_code');
		expect(page.items.find((entry) => entry.id === spark.id)?.capabilities?.notebook).toEqual({
			status: 'check_required',
			next_action: 'check_connection',
		});
		const notebook = async () => {
			const { check } = await clients(world);
			return (await check(spark.id)).capabilities?.notebook;
		};
		expect(await notebook()).toEqual({
			status: 'unavailable',
			reason: 'personal_sign_in_off',
			next_action: 'enable_personal_sign_in',
		});
		deps.sandbox.personalOAuth = { profiles: [profile], ownerIngress: true };
		expect(await notebook()).toMatchObject({ reason: 'personal_sign_in_off' });
		deps.policy.editorSandboxSharing = 'exclusive';
		deps.sandbox.personalOAuth.ownerIngress = false;
		deps.sandbox.auth = 'off';
		expect(await notebook()).toMatchObject({ reason: 'personal_sign_in_off' });
		for (const mismatch of [
			{ clientId: 'other' },
			{ resourceOrigin: 'https://other.example' },
			{ tokenEndpoint: 'https://other.example/token' },
		]) {
			deps.sandbox.personalOAuth = { profiles: [{ ...profile, ...mismatch }], ownerIngress: true };
			expect(await notebook()).toMatchObject({
				reason: 'personal_sign_in_unapproved',
				next_action: 'approve_provider',
			});
		}
		for (const profiles of [[profile], '*' as const]) {
			deps.sandbox.personalOAuth = { profiles, ownerIngress: true };
			expect(await notebook()).toEqual({
				status: 'unavailable',
				reason: 'personal_sign_in',
				next_action: 'open_exclusive_editor',
			});
		}
		const pat = await clients(world, {
			...mcpPrincipal,
			credential: { kind: 'personal-access-token', id: 'unscoped' },
		});
		expect((await pat.check(spark.id)).capabilities?.notebook).toMatchObject({
			reason: 'interactive_login_required',
			next_action: 'sign_in',
		});
	});

	it('checks SQL for a manager scoped to read and manage without granting browse access', async () => {
		const world = await queryWorld();
		const exchange = enableFederation(world);
		const provider = vi.spyOn(world.objectBrowser, 'capability');
		const member = await addMember(world, 'manager');
		const client = await clients(
			world,
			await discoveryToken(world, ['integration.read', 'integration.manage'], member),
		);
		const page = await client.list();
		expect(page.items.find((item) => item.id === world.sql.id)?.capabilities?.sql).toEqual({
			status: 'check_required',
			next_action: 'check_connection',
		});
		const live = await client.check(world.sql.id);
		expect(live.capabilities?.sql).toEqual({ status: 'available' });
		expect(live.surfaces.query).toMatchObject({ available: true });
		expect(
			await client.call('get_integration_capabilities', {
				project: world.project.name,
				integration: world.sql.name,
			}),
		).toMatchObject({ structuredContent: { capabilities: live.capabilities } });
		for (const [entry, op] of [
			[world.objects, 'objects'],
			[world.catalog, 'tables'],
		] as const) {
			const result = await client.check(entry.id);
			expect(result.surfaces).not.toHaveProperty(op);
			expect(result.surfaces).not.toHaveProperty('personal_sign_in');
			expect(result.capabilities?.[op]).toMatchObject({ reason: 'credential_scope' });
		}
		const actions = operations(world, client);
		expect(await actions.query()).toBe(200);
		expect(await actions.preview()).toBe(403);
		expect(await actions.previewObject()).toBe(403);
		expect(provider).not.toHaveBeenCalled();
		expect(exchange).not.toHaveBeenCalled();
		expect(world.previewRows).not.toHaveBeenCalled();
		await world.deps.services.projects.updateMemberRole(
			world.project.id,
			member.id,
			'editor',
			mcpPrincipal.id,
		);
		await client.checkForbidden(world.sql.id);
		expect(await actions.query()).toBe(403);
		expect(world.execute).toHaveBeenCalledTimes(2);
	});

	it.each([true, false])(
		'injects PostgreSQL for an editor without integration.use (integration.read=%s)',
		async (read) => {
			const world = await setupDiscovery();
			const { deps, project } = world;
			const pg = await createPostgres(world);
			const spark = await createSpark(world);
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: '' },
				mcpPrincipal.id,
			);
			const editor = await addMember(world, 'editor');
			const sandbox = makeFakeSandbox();
			deps.compute = fakeComputeFrom(sandbox.instance);
			const actor = await discoveryToken(
				world,
				read ? ['session.start', 'integration.read'] : ['session.start'],
				editor,
			);
			const client = await clients(world, actor);
			const session = await apiData(
				client.rest.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions', {
					params: { path: { pid: project.id, nid: notebook.id } },
					body: { mode: 'edit' },
				}),
			);
			expect(session.integrations).toContainEqual(expect.objectContaining({ id: pg.id }));
			expect(Object.assign({}, ...sandbox.calls.setEnvVars).MARIMOHUB_PG_PG_URL).toContain(
				'db.internal',
			);
			await client.checkForbidden(pg.id);
			if (!read) return client.listForbidden();
			const page = await client.list();
			const listed = page.items.find((entry) => entry.id === pg.id)?.capabilities;
			expect(listed?.notebook).toEqual({ status: 'available' });
			expect(listed?.tables).toMatchObject({ reason: 'credential_scope' });
			expect(page.items.find((entry) => entry.id === spark.id)?.capabilities?.notebook).toEqual({
				status: 'check_required',
				next_action: 'open_editor',
			});
		},
	);

	it('only returns inherited driver requirements to callers with browse and notebook access', async () => {
		const world = await setupDiscovery();
		const { id } = await world.orgIntegrations.create(
			{
				kind: 'sqlserver',
				name: 'shared-sqlserver',
				config: {
					host: 'db.internal',
					database: 'sales',
					username: 'svc',
					password: 'private-secret',
					driver: { name: 'pymssql' },
				},
			},
			mcpPrincipal.id,
		);
		const editor = await clients(
			world,
			await discoveryToken(world, ['integration.use', 'session.start']),
		);
		expect((await editor.check(id)).surfaces.notebook_requirements).toEqual([
			'sqlalchemy>=2',
			'pymssql>=2.3',
		]);
		const manager = await clients(
			world,
			await discoveryToken(world, ['integration.manage', 'session.start']),
		);
		expect((await manager.check(id)).surfaces).not.toHaveProperty('notebook_requirements');
		const browser = await clients(world, await discoveryToken(world, ['integration.use']));
		expect((await browser.check(id)).surfaces).not.toHaveProperty('notebook_requirements');
		const reader = await clients(world, await discoveryToken(world, ['integration.read']));
		await reader.checkForbidden(id);

		await world.orgIntegrations.update(id, { enabled: false }, mcpPrincipal.id);
		const disabled = await editor.check(id);
		expect(disabled.capabilities?.notebook).toMatchObject({ reason: 'disabled' });
		expect(disabled.surfaces).not.toHaveProperty('notebook_requirements');
	});

	it('keeps listing separate from scoped live checks, preview, and SQL', async () => {
		const world = await queryWorld();
		const pg = await createPostgres(world);
		const browser = await clients(
			world,
			await discoveryToken(world, ['session.start', 'integration.use']),
		);
		await browser.listForbidden();
		expect((await browser.check(pg.id)).capabilities?.notebook).toEqual({ status: 'available' });
		expect(await operations(world, browser).preview()).toBe(200);
		const manager = await clients(
			world,
			await discoveryToken(world, ['session.start', 'integration.manage']),
		);
		await manager.listForbidden();
		const spark = await createSpark(world);
		expect((await manager.check(spark.id)).capabilities?.notebook).toEqual({
			status: 'check_required',
			next_action: 'open_editor',
		});
		const live = await manager.check(pg.id);
		expect(live.capabilities?.notebook).toEqual({ status: 'available' });
		expect(live.capabilities?.tables).toMatchObject({ reason: 'credential_scope' });
		expect((await manager.check(world.sql.id)).capabilities?.sql).toEqual({ status: 'available' });
		expect(await operations(world, manager).query()).toBe(200);
	});

	it('keeps integrations out of an ephemeral viewer editor even when session.start is allowed', async () => {
		const world = await setupDiscovery();
		world.deps.policy.viewerMode = 'ephemeral-sandbox';
		const viewer = await addMember(world, 'viewer');
		const project = await world.deps.services.projects.getProject(world.project.id);
		expect(await authorizeSessionStart(project, viewer, 'edit', world.deps)).toMatchObject({
			restrictedViewerCredentials: true,
		});
		const page = await (await clients(world, viewer)).list();
		expect(
			page.items.find((entry) => entry.id === world.objects.id)?.capabilities?.notebook,
		).toMatchObject({ reason: 'permission_denied' });
	});

	it('requires Python for ambient Iceberg S3 previews even with a healthy DuckDB executor', async () => {
		const execute = vi.fn(async () => ({ columns: [], rows: [] }));
		const duckdbWasm = new DuckDBWasmDataPreview(
			async () => ({
				mode: 'worker',
				features: ['guarded-http', 'iceberg-http', 'vended-s3-routes'],
				initialize: async () => {},
				execute,
				ping: async () => {},
				close: async () => {},
			}),
			{ memoryLimitMb: 64, startupTimeoutMs: 1000, executionTimeoutMs: 1000 },
		);
		const preview = new DataPreviewService({
			duckdbWasm,
			maxConcurrent: 1,
			maxConcurrentPerUser: 1,
		});
		onTestFinished(() => preview.close());
		await preview.check();
		expect(duckdbWasm.available()).toBe(true);
		const world = await queryWorld(preview);
		const { id } = await world.integrations.create(
			world.project.id,
			{
				kind: 'iceberg_rest',
				name: 'iceberg',
				config: {
					uri: 'https://catalog.example/api/catalog',
					auth: { method: 'bearer_token', token: 'private-catalog' },
					storage: { scheme: 's3', region: 'us-east-1', credentials: { method: 'ambient' } },
				},
			},
			mcpPrincipal.id,
		);
		const client = await clients(world);
		const live = await client.check(id);
		expect(live.surfaces.tables).toMatchObject({ available: true, preview: false });
		expect(live.capabilities?.table_preview).toEqual({
			status: 'unavailable',
			reason: 'missing_preview_runtime',
			next_action: 'enable_preview_runtime',
		});
		expect(await operations(world, client).preview(id)).toBe(422);
		expect(execute).not.toHaveBeenCalled();
	});

	it('allows preview but requires separate session and SQL grants for an owner', async () => {
		const world = await queryWorld();
		const scoped = await discoveryToken(world, ['integration.read', 'integration.use']);
		const pg = await createPostgres(world);
		await expect(
			authorizeSessionStart(world.project, scoped, 'edit', world.deps),
		).rejects.toMatchObject({ code: 'FORBIDDEN' });
		const client = await clients(world, scoped);
		const listed = (await client.list()).items.find((item) => item.id === pg.id);
		expect(listed?.capabilities?.notebook).toEqual({
			status: 'unavailable',
			reason: 'credential_scope',
			next_action: 'request_scope',
		});
		expect((await client.check(pg.id)).capabilities?.notebook).toEqual(
			listed?.capabilities?.notebook,
		);
		const editor = await clients(
			world,
			await discoveryToken(world, ['integration.read', 'integration.use', 'session.start']),
		);
		expect((await editor.check(pg.id)).capabilities?.notebook).toEqual({ status: 'available' });
		const actions = operations(world, client);
		expect((await client.check(world.sql.id)).capabilities?.sql).toMatchObject({
			reason: 'credential_scope',
		});
		expect(await actions.query()).toBe(403);
		expect(world.execute).not.toHaveBeenCalled();
		expect(await actions.preview()).toBe(200);
		await world.deps.services.tokens.revoke(scoped.id, scoped.credential.id);
		expect(await actions.preview()).toBe(403);
	});

	it('redacts failed preview and SQL execution on both transports', async () => {
		const world = await queryWorld();
		const actions = operations(world, await clients(world));
		const logs = vi.spyOn(console, 'log').mockImplementation(() => {});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		world.execute.mockRejectedValue(new Error('Rejected token private-sql-token'));
		world.previewRows.mockRejectedValue(
			new Error('private-catalog-fixture', { cause: new Error('private-failure-fixture') }),
		);
		expect(await actions.preview()).toBe(503);
		expect(await actions.query()).toBe(503);
		expect(JSON.stringify([logs.mock.calls, errors.mock.calls])).not.toMatch(secrets);
		expect(world.execute).toHaveBeenCalledTimes(2);
		expect(world.previewRows).toHaveBeenCalledTimes(2);
	});

	it('redacts a bearer credential quoted without its scheme in a SQL error', async () => {
		const world = await queryWorld();
		const actions = operations(world, await clients(world));
		world.execute.mockRejectedValue(new DataQueryUserError('Binder error near private-sql-token'));
		expect(await actions.query()).toBe(422);
		expect(world.execute).toHaveBeenCalledTimes(2);
	});

	it('paginates real connections without looking up credentials, including inherited and shadowed entries', async () => {
		const world = await setupLargeDiscovery();
		const { integrations, objectBrowser } = world;
		const exchange = enableFederation(world);
		const provider = vi.spyOn(objectBrowser, 'capability');
		const lookup = vi.spyOn(integrations, 'browseCapability');
		const { list, rest } = await clients(world);
		const kinds = await apiData(rest.GET('/api/v1/integrations/kinds'));
		expect(kinds.find((k) => k.kind === 'duckdb_http')?.data_support).toMatchObject({
			sql: true,
			notebook: false,
		});
		const page = await list();
		expect(page.items).toHaveLength(100);
		const first = await list({ limit: 50 });
		const second = await list({ limit: 50, cursor: first.next_cursor! });
		expect([...first.items, ...second.items]).toEqual(page.items);
		expect(second.next_cursor).toBeNull();
		expect(page.items.find((item) => item.shadowed)?.capabilities?.tables).toMatchObject({
			reason: 'shadowed',
		});
		expect(provider).not.toHaveBeenCalled();
		expect(lookup).not.toHaveBeenCalled();
		expect(exchange).not.toHaveBeenCalled();
	});

	it('does not offer project credentials to a rejected static connection', async () => {
		const world = await setupDiscovery();
		const exchange = enableFederation(world);
		const capability = world.objectBrowser.capability;
		const provider = vi
			.spyOn(world.objectBrowser, 'capability')
			.mockImplementation(async (source, context) => ({
				...(await capability(source, context)),
				available: false,
			}));
		const { check } = await clients(world);
		const result = await check(world.objects.id);
		expect(result.capabilities?.objects).toMatchObject({ reason: 'connection_restricted' });
		expect(result.surfaces.objects).toMatchObject({ preview: false, download: false });
		expect(provider).toHaveBeenCalledTimes(2);
		expect(exchange).not.toHaveBeenCalled();
	});

	it('keeps lists available with the browser off and exposes no live tools', async () => {
		const world = await setupDiscovery();
		const inherited = await world.orgIntegrations.create(
			{ kind: 'test_catalog', name: 'theme', config: { token: 'private-shadow' } },
			mcpPrincipal.id,
		);
		const css = await createTheme(world);
		await world.integrations.update(world.project.id, css.id, { enabled: false }, mcpPrincipal.id);
		world.deps.dataBrowser = undefined;
		const { list, mcp, rest, params } = await clients(world);
		const page = await list();
		expect(page.items.find((item) => item.id === css.id)).not.toHaveProperty('capabilities');
		expect(page.items.find((item) => item.id === inherited.id)?.capabilities?.tables).toMatchObject(
			{ reason: 'shadowed' },
		);
		expect(
			page.items.find((item) => item.id === world.catalog.id)?.capabilities?.tables,
		).toMatchObject({ reason: 'browser_off' });
		expect((await mcp.listTools()).tools.map((tool) => tool.name)).not.toContain(
			'get_integration_capabilities',
		);
		const live = await rest.GET('/api/v1/projects/{pid}/integrations/{iid}/browse', {
			params: params(world.catalog.id),
		});
		expect(live.response.status).toBe(404);
	});

	it('does not exchange credentials for a disabled S3 integration', async () => {
		const world = await setupDiscovery();
		const exchange = enableFederation(world);
		await world.integrations.update(
			world.project.id,
			world.objects.id,
			{ enabled: false },
			mcpPrincipal.id,
		);
		const { check } = await clients(world);
		expect((await check(world.objects.id)).capabilities?.objects).toMatchObject({
			reason: 'disabled',
		});
		expect(exchange).not.toHaveBeenCalled();
	});

	it('keeps metadata mode closed even if the adapter advertises full access', async () => {
		const world = await setupDiscovery();
		world.deps.dataBrowser!.preview = false;
		const { list, check, rest, params, mcp } = await clients(world);
		const iid = world.objects.id;
		const listed = (await list()).items.find((item) => item.id === iid)!.capabilities;
		const live = await check(iid);
		expect(listed?.object_preview).toMatchObject({ reason: 'metadata_only' });
		expect(live.capabilities?.object_preview).toEqual(listed?.object_preview);
		expect(live.capabilities?.object_download).toEqual(listed?.object_download);
		expect(live.surfaces.objects).toMatchObject({
			available: true,
			preview: false,
			download: false,
			preview_formats: [],
		});
		expect((await mcp.listTools()).tools.map((t) => t.name)).not.toContain('preview_object');
		const preview = await rest.POST(
			'/api/v1/projects/{pid}/integrations/{iid}/browse/objects/preview',
			{ params: params(iid), body: { bucket: 'lake', key: 'file.txt', limit: 5 } },
		);
		expect(preview.response.status).toBe(404);
		const download = await rest.GET(
			'/api/v1/projects/{pid}/integrations/{iid}/browse/objects/content',
			{ params: { ...params(iid), query: { bucket: 'lake', key: 'file.txt' } } },
		);
		expect(download.response.status).toBe(404);
		expect(world.objectBrowser.openObject).not.toHaveBeenCalled();
		expect(world.objectBrowser.previewObject).not.toHaveBeenCalled();
	});

	it('does not dispatch object operations when the API adapter is missing', async () => {
		const world = await setupDiscovery();
		world.deps.dataBrowser = { preview: true };
		const { check, rest, params, mcp } = await clients(world);
		const iid = world.objects.id;
		expect((await check(iid)).capabilities?.objects).toMatchObject({ reason: 'missing_adapter' });
		expect((await mcp.listTools()).tools.map((t) => t.name)).not.toContain('list_object_buckets');
		const result = await rest.GET(
			'/api/v1/projects/{pid}/integrations/{iid}/browse/objects/buckets',
			{ params: params(iid) },
		);
		expect(result.response.status).toBe(404);
		expect(world.objectBrowser.listBuckets).not.toHaveBeenCalled();
	});

	it('keeps adapter-only fields out of the public response', async () => {
		const world = await setupDiscovery();
		const capability = world.objectBrowser.capability;
		vi.spyOn(world.objectBrowser, 'capability').mockImplementation(async (source, context) => ({
			...(await capability(source, context)),
			internal: 'private-adapter-context',
		}));
		const { check } = await clients(world);
		expect((await check(world.objects.id)).capabilities?.objects).toEqual({ status: 'available' });
	});
});
