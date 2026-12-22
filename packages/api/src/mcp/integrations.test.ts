import { databricksFixture, fetchDatabricks } from '../testing/databricks';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ForbiddenError, UnavailableError, UserId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, Project } from '@marimo-hub/core';
import { ChatPermissionStore } from '@marimo-hub/core/chat';
import { makeTestWif } from '../testing';
import {
	discoveryToolNames,
	setupDiscovery,
	setupLargeDiscovery,
} from '../testing/integrationDiscovery';
import { createApp } from '../shared';
import integrationBrowseRoutes from '../routes/integrationBrowse';
import { connectMcpClient, mcpPrincipal, mcpRequest } from '../testing/mcp';
import { permissionBroker, permissionKey } from '../chat/permissions/broker';
import { openToolSession } from '../chat/tools';
import type { ResolvedApiDeps } from '../context';

afterEach(() => vi.restoreAllMocks());

describe('MCP data discovery', () => {
	it('registers only enabled tool families, all read-only', async () => {
		const { deps, client } = await setupDiscovery();
		const listed = (await client.listTools()).tools.filter((tool) =>
			discoveryToolNames.includes(tool.name),
		);
		expect(listed.map((tool) => tool.name)).toEqual(discoveryToolNames);
		expect(listed.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
		expect(
			listed.filter((tool) => tool.annotations?.openWorldHint).map((tool) => tool.name),
		).toEqual(discoveryToolNames.slice(1));
		for (const [overrides, expected] of [
			[{ integrations: undefined }, []],
			[{ dataBrowser: undefined }, ['list_integrations']],
			[{ dataBrowser: { preview: false } }, discoveryToolNames.slice(0, 5)],
		] as const) {
			const disabled = await connectMcpClient({ ...deps, ...overrides }, mcpPrincipal);
			expect(
				(await disabled.listTools()).tools
					.filter((tool) => discoveryToolNames.includes(tool.name))
					.map((tool) => tool.name),
			).toEqual(expected);
		}
	});

	it('lists paginated metadata, including inherited and shadowed entries, without secrets', async () => {
		const { call, orgIntegrations } = await setupDiscovery();
		const inherited = await orgIntegrations.create(
			{ kind: 'test_catalog', name: 'inherited', config: { token: 'private-org-fixture' } },
			mcpPrincipal.id,
		);
		const shadowed = await orgIntegrations.create(
			{ kind: 'test_catalog', name: 'warehouse', config: { token: 'private-shadow-fixture' } },
			mcpPrincipal.id,
		);
		const items: Record<string, unknown>[] = [];
		let cursor: unknown;
		do {
			const response = await call('list_integrations', { limit: 1, cursor });
			expect(response.isError).not.toBe(true);
			const page = response.structuredContent as {
				items: Record<string, unknown>[];
				next_cursor: string | null;
			};
			expect(page.items).toHaveLength(1);
			items.push(...page.items);
			cursor = page.next_cursor;
		} while (cursor);
		expect(items).toHaveLength(4);
		expect(items.find((item) => item.id === inherited.id)).toEqual({
			capabilities: expect.objectContaining({
				tables: { status: 'check_required', next_action: 'check_connection' },
			}),
			id: inherited.id,
			kind: 'test_catalog',
			name: 'inherited',
			enabled: true,
			current_version: 1,
			created_by: mcpPrincipal.id,
			created_at: inherited.created_at,
			updated_at: inherited.updated_at,
			scope: 'org',
		});
		expect(items).toContainEqual(
			expect.objectContaining({
				id: shadowed.id,
				scope: 'org',
				shadowed: true,
				capabilities: expect.objectContaining({
					tables: {
						status: 'unavailable',
						reason: 'shadowed',
						next_action: 'use_project_connection',
					},
				}),
			}),
		);
		expect(JSON.stringify(items)).not.toMatch(/private-|config|token|access_key/);
		expect(await call('list_namespaces', { integration: inherited.id })).toMatchObject({
			structuredContent: { items: [['sales', 'eu.central']] },
		});
		expect(await call('list_namespaces', { integration: shadowed.id })).toMatchObject({
			isError: true,
			structuredContent: { code: 'NOT_FOUND' },
		});
	});

	it('preserves multipart namespaces, pagination, snippets, and preview audit events', async () => {
		const { call, deps, project, catalog, listNamespaces, listTables, previewRows } =
			await setupDiscovery();
		const audit = vi.spyOn(deps.services.events, 'append');
		expect(
			await call('list_namespaces', {
				project: 'discovery',
				parent: ['sales', 'eu.central'],
				limit: 7,
				cursor: 'cursor',
			}),
		).toMatchObject({ structuredContent: { next_cursor: 'ns-next' } });
		expect(listNamespaces).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				parent: ['sales', 'eu.central'],
				limit: 7,
				cursor: 'cursor',
				query_user: mcpPrincipal.email,
			}),
		);
		const target = { namespace: ['sales', 'eu.central'], table: 'orders' };
		expect(await call('list_tables', { ...target, limit: 3, cursor: 'next' })).toMatchObject({
			structuredContent: { items: ['orders'], next_cursor: 'table-next' },
		});
		expect(listTables).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			target.namespace,
			expect.objectContaining({ limit: 3, cursor: 'next' }),
		);
		expect(await call('get_table_schema', target)).toMatchObject({
			structuredContent: {
				columns: [{ name: 'id', type: 'long', nullable: false }],
				snippet: "load('warehouse', 'sales.eu.central', 'orders')",
			},
		});
		expect(await call('preview_table', { ...target, limit: 2 })).toMatchObject({
			structuredContent: { columns: ['id'], rows: [[1]] },
		});
		expect(previewRows).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			target.namespace,
			'orders',
			expect.objectContaining({
				limit: 2,
				query_user: mcpPrincipal.email,
				signal: expect.any(AbortSignal),
			}),
		);
		expect(audit).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'integration.preview',
				actor: mcpPrincipal.id,
				project_id: project.id,
				integration_id: catalog.id,
				row_limit: 2,
			}),
		);
	});

	it('lists objects and reads metadata and bounded previews through the credential context', async () => {
		const { call, objects, objectBrowser, deps, project } = await setupDiscovery();
		const audit = vi.spyOn(deps.services.events, 'append');
		const target = {
			integration: objects.id,
			bucket: 'lake',
			key: 'daily/file.txt',
			version_id: 'v1',
		};
		expect(
			await call('list_object_buckets', { integration: objects.id, limit: 4, cursor: 'bc' }),
		).toMatchObject({ structuredContent: { items: [{ name: 'lake' }], next_cursor: 'b-next' } });
		expect(
			await call('list_objects', { ...target, prefix: 'daily/', cursor: 'oc', limit: 3 }),
		).toMatchObject({
			structuredContent: { items: [{ key: 'daily/file.txt' }], next_cursor: 'o-next' },
		});
		expect(objectBrowser.listObjects).toHaveBeenCalledWith(
			expect.objectContaining({
				auth: {
					method: 'static',
					access_key_id: 'fixture-access',
					secret_access_key: 'private-object-fixture',
				},
			}),
			expect.objectContaining({
				project_id: project.id,
				user_id: mcpPrincipal.id,
				signal: expect.any(AbortSignal),
			}),
			{ bucket: 'lake', prefix: 'daily/', cursor: 'oc', limit: 3 },
		);
		expect(await call('get_object_metadata', target)).toMatchObject({
			structuredContent: {
				bucket: 'lake',
				key: 'daily/file.txt',
				version_id: 'v1',
				size: 5,
				content_type: 'text/plain',
			},
		});
		const preview = await call('preview_object', { ...target, limit: 2 });
		expect(preview).toMatchObject({
			structuredContent: { kind: 'text', text: 'hello', truncated: false },
		});
		expect(JSON.stringify(preview)).not.toContain('private-object-fixture');
		expect(audit).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'integration.object.preview',
				bucket: 'lake',
				key: 'daily/file.txt',
				version_id: 'v1',
				bytes: 5,
			}),
		);
		expect(objectBrowser.openObject).not.toHaveBeenCalled();
	});

	it('describes image previews without a content URL that MCP tokens cannot fetch', async () => {
		const { call, objects } = await setupDiscovery();
		const response = await call('preview_object', {
			integration: objects.id,
			bucket: 'lake',
			key: 'a b/#file.png',
		});
		expect(response.structuredContent).toEqual({
			kind: 'image',
			content_type: 'image/png',
			size: 5,
		});
	});

	it('resolves an integration by exact name and prefers the unshadowed entry', async () => {
		const { call, orgIntegrations, listNamespaces } = await setupDiscovery();
		await orgIntegrations.create(
			{ kind: 'test_catalog', name: 'warehouse', config: { token: 'private-shadow-fixture' } },
			mcpPrincipal.id,
		);
		expect(await call('list_namespaces', { integration: 'warehouse' })).toMatchObject({
			structuredContent: { items: [['sales', 'eu.central']] },
		});
		expect(listNamespaces).toHaveBeenCalledOnce();
		// Browse receives only the resolved config, so its secret identifies the integration used.
		expect(listNamespaces.mock.calls[0]).toEqual([
			{ token: 'private-catalog-fixture' },
			expect.anything(),
			expect.anything(),
		]);
		expect(
			await call('get_table_schema', {
				integration: 'Warehouse',
				namespace: ['sales'],
				table: 'orders',
			}),
		).toMatchObject({
			isError: true,
			structuredContent: { code: 'NOT_FOUND', message: "Integration 'Warehouse' not found" },
		});
	});

	it('uses federated credentials when an ambient S3 integration requires them', async () => {
		const { deps, integrations, project, call, objectBrowser } = await setupDiscovery();
		const exchange = vi.fn(async () => ({
			accessKeyId: 'federated-id',
			secretAccessKey: 'federated-secret',
		}));
		deps.wif = makeTestWif({ defaultEnabled: true, exchange });
		const ambient = await integrations.create(
			project.id,
			{ kind: 's3', name: 'ambient', config: { bucket: 'lake', auth: { method: 'ambient' } } },
			mcpPrincipal.id,
		);
		expect(await call('list_object_buckets', { integration: ambient.id })).toMatchObject({
			structuredContent: { items: [{ name: 'lake' }] },
		});
		expect(exchange).toHaveBeenCalledOnce();
		expect(objectBrowser.listBuckets).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				federation: expect.objectContaining({ provider: 's3' }),
				allow_server_ambient: expect.objectContaining({ s3: false }),
			}),
			expect.anything(),
		);
	});

	it('allows viewers to list metadata but denies every data browse before provider access', async () => {
		const { deps, project, catalog, objects, listNamespaces, objectBrowser } =
			await setupDiscovery();
		const viewer: AuthenticatedPrincipal = { ...mcpPrincipal, id: UserId.parse('viewer') };
		await deps.services.projects.addMember(
			project.id,
			{ user_id: viewer.id },
			'viewer',
			mcpPrincipal.id,
		);
		const client = await connectMcpClient(deps, viewer);
		expect(
			(await client.callTool({ name: 'list_integrations', arguments: { project: project.id } }))
				.isError,
		).not.toBe(true);
		for (const name of discoveryToolNames.slice(1)) {
			const response = await client.callTool({
				name,
				arguments: {
					project: project.id,
					integration: name.includes('object') ? objects.id : catalog.id,
					namespace: ['sales'],
					table: 'orders',
					bucket: 'lake',
					key: 'file.txt',
				},
			});
			expect(response).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
		}
		expect(listNamespaces).not.toHaveBeenCalled();
		expect(objectBrowser.listBuckets).not.toHaveBeenCalled();
	});

	it('enforces token action and project grants for an otherwise authorized owner', async () => {
		const { deps, project, catalog, listNamespaces } = await setupDiscovery();
		const restricted = await connectMcpClient(deps, {
			...mcpPrincipal,
			credential: {
				kind: 'personal-access-token',
				id: 'restricted',
				grant: { actions: ['project.read', 'integration.read'], projects: [project.id] },
			},
		});
		const listing = await restricted.callTool({
			name: 'list_integrations',
			arguments: { project: project.id },
		});
		expect(listing.structuredContent).toMatchObject({
			items: expect.arrayContaining([
				expect.objectContaining({
					id: catalog.id,
					capabilities: expect.objectContaining({
						tables: {
							status: 'unavailable',
							reason: 'credential_scope',
							next_action: 'request_scope',
						},
					}),
				}),
			]),
		});
		expect(
			await restricted.callTool({
				name: 'get_integration_capabilities',
				arguments: { project: project.id, integration: catalog.id },
			}),
		).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
		expect(
			await restricted.callTool({
				name: 'list_namespaces',
				arguments: { project: project.id, integration: catalog.id },
			}),
		).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
		const other = await deps.services.projects.createProject(
			{ name: 'Other', description: '' },
			mcpPrincipal.id,
		);
		expect(
			(await restricted.callTool({ name: 'list_integrations', arguments: { project: other.id } }))
				.isError,
		).toBe(true);
		expect(listNamespaces).not.toHaveBeenCalled();
	});

	it.each(['id', 'name'])(
		'accepts integration-only token grants with a project %s selector',
		async (selector) => {
			const { deps, project, catalog } = await setupDiscovery();
			const client = await connectMcpClient(deps, {
				...mcpPrincipal,
				credential: {
					kind: 'personal-access-token',
					id: 'integration-only',
					grant: { actions: ['integration.read', 'integration.use'], projects: [project.id] },
				},
			});
			const selected = selector === 'id' ? project.id : project.name;
			expect(
				(await client.callTool({ name: 'list_integrations', arguments: { project: selected } }))
					.isError,
			).not.toBe(true);
			expect(
				await client.callTool({
					name: 'list_namespaces',
					arguments: { project: selected, integration: catalog.id },
				}),
			).toMatchObject({
				structuredContent: { items: [['sales', 'eu.central']] },
			});
		},
	);

	it('rechecks disabled integrations before serving cached metadata', async () => {
		const { call, integrations, project, catalog, listNamespaces } = await setupDiscovery();
		await call('list_namespaces');
		await integrations.update(project.id, catalog.id, { enabled: false }, mcpPrincipal.id);
		expect(await call('get_integration_capabilities')).toMatchObject({
			structuredContent: {
				capabilities: {
					notebook: { status: 'unavailable', reason: 'disabled', next_action: 'enable_connection' },
					tables: { status: 'unavailable', reason: 'disabled', next_action: 'enable_connection' },
				},
			},
		});
		expect(await call('list_namespaces')).toMatchObject({
			isError: true,
			structuredContent: { code: 'VALIDATION_ERROR' },
		});
		expect(listNamespaces).toHaveBeenCalledOnce();
	});

	it('does not resolve integration IDs from another project', async () => {
		const { call, deps, integrations, listNamespaces } = await setupDiscovery();
		const other = await deps.services.projects.createProject(
			{ name: 'Other', description: '' },
			mcpPrincipal.id,
		);
		const foreign = await integrations.create(
			other.id,
			{
				kind: 'test_catalog',
				name: 'foreign',
				config: { token: 'foreign-fixture' },
			},
			mcpPrincipal.id,
		);
		expect(await call('list_namespaces', { integration: foreign.id })).toMatchObject({
			isError: true,
			structuredContent: { code: 'NOT_FOUND' },
		});
		expect(listNamespaces).not.toHaveBeenCalled();
	});

	it('cancels an in-flight preview and forwards cancellation to the provider', async () => {
		const { deps, project, catalog, integrations } = await setupDiscovery();
		const controller = new AbortController();
		const started = Promise.withResolvers<AbortSignal>();
		vi.spyOn(integrations, 'browseTablePreview').mockImplementation(
			async (_pid, _iid, _principal, _session, _namespace, _table, input) => {
				const signal = input.signal!;
				started.resolve(signal);
				return new Promise((_resolve, reject) => {
					signal.addEventListener(
						'abort',
						() => reject(new DOMException('Cancelled', 'AbortError')),
						{ once: true },
					);
				});
			},
		);
		const client = await connectMcpClient(deps, mcpPrincipal, {
			...mcpRequest,
			signal: controller.signal,
		});
		const response = client.callTool({
			name: 'preview_table',
			arguments: {
				project: project.id,
				integration: catalog.id,
				namespace: ['sales'],
				table: 'orders',
			},
		});
		const signal = await started.promise;
		controller.abort();
		expect(await response).toMatchObject({
			isError: true,
			structuredContent: { code: 'REQUEST_CANCELLED' },
		});
		expect(signal.aborted).toBe(true);
	});

	function browseApi(deps: ResolvedApiDeps) {
		const api = createApp();
		api.use('*', async (c, next) => {
			c.set('deps', deps);
			c.set('user', mcpPrincipal);
			await next();
		});
		api.route('/', integrationBrowseRoutes);
		return api;
	}

	it('shares Snowflake visibility and invalidates cached metadata on role changes', async () => {
		const { deps, project, call, integrations, browseFetch } = await setupDiscovery();
		const config = {
			account: 'org-demo',
			user: 'service',
			auth: { method: 'oauth', token: 'private-token' },
			role: 'reader',
		};
		const entry = await integrations.create(
			project.id,
			{ kind: 'snowflake', name: 'snow', config },
			mcpPrincipal.id,
		);
		const integration = entry.id;
		const namespace = ['Sales.DB', 'PUBLIC'];
		const table = 'Item "Details"';
		const columns = [{ name: 'Unit Price', datatype: 'NUMBER(10,2)', nullable: false }];
		browseFetch.mockImplementation(async (url, init) => {
			const path = new URL(url).pathname;
			const resources: Record<string, unknown> = {
				databases: [{ name: namespace[0] }],
				schemas: [{ name: namespace[1] }],
				tables: [{ name: table }],
			};
			const reader = init?.headers?.['X-Snowflake-Role'] === 'READER';
			const listing = resources[path.split('/').at(-1)!];
			const denied = !reader && !listing;
			const body = reader ? (listing ?? { name: table, columns }) : [];
			return {
				ok: !denied,
				status: denied ? 422 : 200,
				headers: { 'content-type': 'application/json' },
				json: async () => body,
			};
		});
		const api = browseApi(deps);
		const path = `/projects/${project.id}/integrations/${integration}/browse`;
		async function compare(
			route: string,
			tool: string,
			args: Record<string, string | string[]> = {},
		) {
			const query = new URLSearchParams();
			for (const [key, value] of Object.entries(args))
				query.set(key, Array.isArray(value) ? value.join('\u001f') : value);
			const response = await api.request(`${path}/${route}?${query}`);
			expect(response.status).toBe(200);
			const { data } = (await response.json()) as { data: unknown };
			expect((await call(tool, { integration, ...args })).structuredContent).toEqual(data);
			expect(JSON.stringify(data)).not.toContain(config.auth.token);
			return data;
		}
		expect((await integrations.browseCapability(project.id, integration)).surfaces).toEqual({
			tables: { available: true, preview: false },
		});
		expect(await compare('namespaces', 'list_namespaces')).toEqual({
			items: [[namespace[0]]],
			next_cursor: null,
		});
		expect(
			await compare('namespaces', 'list_namespaces', { parent: [namespace[0]] }),
		).toMatchObject({ items: [namespace] });
		expect(await compare('tables', 'list_tables', { namespace })).toMatchObject({ items: [table] });
		expect(await compare('schema', 'get_table_schema', { namespace, table })).toMatchObject({
			columns: [{ name: 'Unit Price', type: 'NUMBER(10,2)', nullable: false }],
			snippet: expect.stringContaining('consume credits'),
		});
		await integrations.update(
			project.id,
			integration,
			{ config: { ...config, role: 'restricted' } },
			mcpPrincipal.id,
		);
		expect(await compare('namespaces', 'list_namespaces')).toEqual({
			items: [],
			next_cursor: null,
		});
		expect(await compare('tables', 'list_tables', { namespace })).toEqual({
			items: [],
			next_cursor: null,
		});
		expect(await call('get_table_schema', { integration, namespace, table })).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
		expect(browseFetch).toHaveBeenCalledTimes(7);
	});

	it('invalidates only the denied listing across Data and MCP page sizes and cursors', async () => {
		const { deps, project, catalog, call, listTables } = await setupDiscovery();
		const api = browseApi(deps);
		api.onError((error, c) => {
			if (error instanceof ForbiddenError) return c.body(null, 403);
			throw error;
		});
		const namespace = ['Sales.DB', 'PUBLIC'];
		const pages = [
			{ namespace, limit: 10 },
			{ namespace, limit: 10, cursor: 'table-next' },
		];
		const sibling = { namespace: ['Sales', 'DB.PUBLIC'], limit: 10 };
		const visible = { structuredContent: { items: ['orders'] } };
		for (const page of [...pages, sibling]) {
			expect(await call('list_tables', page)).toMatchObject(visible);
		}
		const url = `/projects/${project.id}/integrations/${catalog.id}/browse/tables?namespace=Sales.DB%1FPUBLIC`;
		expect((await api.request(`${url}&limit=10`)).status).toBe(200);
		expect(listTables).toHaveBeenCalledTimes(3);
		listTables.mockRejectedValue(new ForbiddenError());
		expect((await api.request(`${url}&fresh=true`)).status).toBe(403);
		for (const page of pages) {
			expect(await call('list_tables', page)).toMatchObject({
				isError: true,
				structuredContent: { code: 'FORBIDDEN' },
			});
		}
		expect(await call('list_tables', sibling)).toMatchObject(visible);
	});

	it.each(['success', 'denial'])(
		'ignores a late %s from before a listing was revoked',
		async (outcome) => {
			const { call, listNamespaces } = await setupDiscovery();
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			listNamespaces.mockImplementationOnce(async () => {
				started.resolve();
				await release.promise;
				if (outcome === 'denial') throw new ForbiddenError();
				return { items: [['private']], next_cursor: null };
			});
			const page = { limit: 2, cursor: 'old-page' };
			const pending = call('list_namespaces', page);
			await started.promise;
			listNamespaces.mockRejectedValueOnce(new ForbiddenError());
			expect(await call('list_namespaces')).toMatchObject({
				isError: true,
				structuredContent: { code: 'FORBIDDEN' },
			});
			listNamespaces.mockResolvedValue({ items: [['public']], next_cursor: null });
			const visible = { structuredContent: { items: [['public']] } };
			expect(await call('list_namespaces', page)).toMatchObject(visible);
			release.resolve();
			expect(await pending).toMatchObject({
				isError: true,
				structuredContent: { code: 'FORBIDDEN' },
			});
			expect(await call('list_namespaces', page)).toMatchObject(visible);
			expect(listNamespaces).toHaveBeenCalledTimes(3);
		},
	);

	it('isolates denied listings by user', async () => {
		const { deps, project, catalog, call, listNamespaces } = await setupDiscovery();
		const editor = { ...mcpPrincipal, id: UserId.parse('editor'), email: 'editor@example.com' };
		await deps.services.projects.addMember(
			project.id,
			{ user_id: editor.id },
			'editor',
			mcpPrincipal.id,
		);
		const client = await connectMcpClient(deps, editor);
		const list = () =>
			client.callTool({
				name: 'list_namespaces',
				arguments: { project: project.id, integration: catalog.id, limit: 10 },
			});
		const visible = { structuredContent: { next_cursor: 'ns-next' } };
		expect(await list()).toMatchObject(visible);
		expect(await call('list_namespaces', { limit: 10 })).toMatchObject(visible);
		listNamespaces.mockRejectedValue(new ForbiddenError());
		expect(await call('list_namespaces')).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
		expect(await list()).toMatchObject(visible);
		expect(listNamespaces).toHaveBeenCalledTimes(3);
	});

	it('keeps other cached pages on a transient listing failure', async () => {
		const { call, listNamespaces } = await setupDiscovery();
		await call('list_namespaces', { limit: 10 });
		listNamespaces.mockRejectedValue(new UnavailableError());
		expect(await call('list_namespaces', { cursor: 'later' })).toMatchObject({
			isError: true,
			structuredContent: { code: 'SERVICE_UNAVAILABLE' },
		});
		expect(await call('list_namespaces', { limit: 10 })).toMatchObject({
			structuredContent: { next_cursor: 'ns-next' },
		});
		expect(listNamespaces).toHaveBeenCalledTimes(2);
	});

	it('shares metadata cache and browse budget with HTTP routes', async () => {
		const { deps, project, catalog, call, listNamespaces } = await setupDiscovery();
		const api = browseApi(deps);
		const path = `/projects/${project.id}/integrations/${catalog.id}/browse/namespaces`;
		expect((await api.request(path)).status).toBe(200);
		await call('list_namespaces');
		expect(listNamespaces).toHaveBeenCalledOnce();
		for (let index = 0; index < 19; index++) {
			expect((await call('list_namespaces', { cursor: `c${index}` })).isError).not.toBe(true);
		}
		expect(await call('list_namespaces', { cursor: 'over-budget' })).toMatchObject({
			isError: true,
			structuredContent: { code: 'RESOURCE_EXHAUSTED' },
		});
	});

	it.each([
		['list_namespaces', { limit: 501 }],
		['list_tables', { namespace: [] }],
		['get_table_schema', { namespace: [''], table: 'orders' }],
		['preview_table', { namespace: ['sales'], table: 'orders', limit: 101 }],
		['list_objects', { bucket: 'lake', prefix: 'é'.repeat(513) }],
		['preview_object', { bucket: 'lake', key: 'file', limit: 101 }],
	])('rejects invalid %s inputs before browsing', async (name, args) => {
		const { call, listNamespaces, previewRows, objectBrowser } = await setupDiscovery();
		expect((await call(name, args)).isError).toBe(true);
		expect(listNamespaces).not.toHaveBeenCalled();
		expect(previewRows).not.toHaveBeenCalled();
		expect(objectBrowser.listObjects).not.toHaveBeenCalled();
	});

	async function chatTools(deps: ResolvedApiDeps, project: Project, canPrompt = false) {
		const session = await openToolSession(deps, mcpPrincipal, project, {
			...mcpRequest,
			attachmentContext: { pid: project.id },
		});
		onTestFinished(() => session.close());
		const emit = vi.fn();
		const tools = session.buildTools({
			turn: {
				assistantMessageId: 'assistant',
				stopSignal: new AbortController().signal,
				saveParts: vi.fn(),
				checkpoint: vi.fn(),
			},
			conversationId: 'conversation',
			canPrompt,
			signal: new AbortController().signal,
			emit,
		});
		const call = (name: string, input: Record<string, unknown>) =>
			tools[name].execute(input, `call-${name}`) as Promise<Record<string, unknown>>;
		return { session, emit, call };
	}

	it('requires fresh consent for setup and waits for another turn to resume', async () => {
		const { deps, project } = await setupDiscovery();
		const chat = await chatTools(deps, project, true);
		const pending = chat.call('start_connection_setup', { kind: 'test_catalog' });
		await vi.waitFor(() =>
			expect(chat.emit.mock.calls[0]?.[0].data).toMatchObject({
				status: 'open',
				can_remember: false,
			}),
		);
		const id = chat.emit.mock.calls[0][0].id;
		expect(permissionBroker.decide(permissionKey(project.id, 'conversation', id), 'allow')).toBe(
			true,
		);
		const setup = await pending;
		expect(setup.setup_url).toContain('/connection-setup/');
		const nextTurn = await chatTools(deps, project);
		expect(
			await nextTurn.call('get_connection_setup_status', { request_id: setup.request_id }),
		).toEqual({ request_id: setup.request_id, status: 'pending' });
		expect(await chat.call('list_integrations', {})).toMatchObject({ code: 'WAIT_FOR_USER' });
	});

	it('keeps complete chat pages and cursors for 100 integrations', async () => {
		const { deps, project, call: mcp, objectBrowser } = await setupLargeDiscovery();
		const provider = vi.spyOn(objectBrowser, 'capability');
		const { call, session } = await chatTools(deps, project);
		const tool = session.definitions.find((entry) => entry.name === 'list_integrations')!;
		expect(tool.inputSchema.properties).toMatchObject({ limit: { default: 10, maximum: 10 } });
		const items: unknown[] = [];
		let cursor: unknown;
		do {
			const page = await call('list_integrations', cursor ? { cursor, limit: 100 } : {});
			expect(page).not.toHaveProperty('truncated_paths');
			expect(page.items).toHaveLength(10);
			items.push(...(page.items as unknown[]));
			cursor = page.next_cursor;
		} while (cursor && items.length < 100);
		expect(cursor).toBeNull();
		expect(items).toHaveLength(100);
		expect((await mcp('list_integrations')).structuredContent).toEqual({
			items,
			next_cursor: null,
		});
		expect((await call('list_integrations', { limit: 1 })).items).toHaveLength(1);
		expect(provider).not.toHaveBeenCalled();
	});

	it('makes discovery available to chat without consent and pins it to the current project', async () => {
		const { deps, project, catalog, listNamespaces } = await setupDiscovery();
		const { session, emit, call } = await chatTools(deps, project);
		for (const name of discoveryToolNames) {
			const definition = session.definitions.find((entry) => entry.name === name)!;
			expect(definition.readOnly).toBe(true);
			expect(definition.inputSchema.properties).not.toHaveProperty('project');
			expect(definition.inputSchema.properties).not.toHaveProperty('fresh');
		}
		await call('list_namespaces', { integration: catalog.id });
		expect(listNamespaces).toHaveBeenCalledOnce();
		expect(emit).not.toHaveBeenCalled();
		await expect(call('list_integrations', { project: 'another-project' })).rejects.toThrow(
			/scoped to the current project/,
		);
	});

	it.each(['preview_table', 'profile_table'])(
		'requires fresh Databricks cost consent for %s in MCP and Chat',
		async (name) => {
			const { deps, project, integrations, call, browseFetch } = await setupDiscovery();
			const warehouse = await integrations.create(
				project.id,
				{ ...databricksFixture(), name: 'dbx' },
				mcpPrincipal.id,
			);
			const input = { integration: warehouse.id, namespace: ['main', 'sales'], table: 'orders' };
			const approved = { ...input, allow_warehouse_cost: true };
			expect(await call(name, input)).toMatchObject({
				isError: true,
				structuredContent: { code: 'VALIDATION_ERROR' },
			});
			await new ChatPermissionStore(deps.bucket).grant(project.id, mcpPrincipal.id, {
				kind: 'tool',
				scope_key: `tool:${name}`,
				scope_label: 'read tables',
				action: 'read tables',
			});
			const chat = await chatTools(deps, project);
			expect(await chat.call(name, approved)).toMatchObject({ permission: 'unavailable' });
			expect(chat.emit.mock.calls[0][0].data).toMatchObject({
				can_remember: false,
				details: expect.arrayContaining([
					expect.objectContaining({
						label: 'Databricks cost',
						value: expect.stringMatching(/start.*warehouse.*charges/),
					}),
				]),
			});
			expect(browseFetch).not.toHaveBeenCalled();
			const restricted = await connectMcpClient(deps, {
				...mcpPrincipal,
				credential: {
					kind: 'personal-access-token',
					id: 'restricted',
					grant: { actions: ['integration.read'], projects: [project.id] },
				},
			});
			expect(
				await restricted.callTool({ name, arguments: { project: project.id, ...approved } }),
			).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
			expect(browseFetch).not.toHaveBeenCalled();
			const interactive = await chatTools(deps, project, true);
			async function decide(decision: 'allow' | 'deny') {
				const index = interactive.emit.mock.calls.length;
				const pending = interactive.call(name, approved);
				await vi.waitFor(() =>
					expect(interactive.emit.mock.calls[index]?.[0].data).toMatchObject({
						status: 'open',
						can_remember: false,
					}),
				);
				const id = interactive.emit.mock.calls[index][0].id;
				expect(
					permissionBroker.decide(permissionKey(project.id, 'conversation', id), decision),
				).toBe(true);
				return pending;
			}
			expect(await decide('deny')).toMatchObject({ permission: 'denied' });
			expect(browseFetch).not.toHaveBeenCalled();
			browseFetch.mockImplementation(fetchDatabricks);
			const expected = name === 'profile_table' ? { rows_sampled: 1 } : { rows: [['42']] };
			expect(await decide('allow')).toMatchObject(expected);
			expect(await decide('deny')).toMatchObject({ permission: 'denied' });
			expect(browseFetch).toHaveBeenCalledTimes(2);
			expect((await call(name, approved)).structuredContent).toMatchObject(expected);
			expect(browseFetch).toHaveBeenCalledTimes(4);
			browseFetch.mockResolvedValueOnce({
				ok: true,
				status: 200,
				json: async () => ({ table_type: 'VIEW', full_name: 'main.sales.orders' }),
			});
			expect(await call(name, approved)).toMatchObject({
				isError: true,
				structuredContent: { code: 'VALIDATION_ERROR' },
			});
			expect(browseFetch).toHaveBeenCalledTimes(5);
		},
	);

	it('asks for consent before chat previews rows or objects, and honours a remembered grant', async () => {
		const { deps, project, catalog, objects, previewRows, objectBrowser } = await setupDiscovery();
		const { emit, call } = await chatTools(deps, project);
		const table = { integration: catalog.id, namespace: ['sales'], table: 'orders' };
		expect(await call('preview_table', table)).toMatchObject({ permission: 'unavailable' });
		expect(
			await call('preview_object', { integration: objects.id, bucket: 'lake', key: 'file.txt' }),
		).toMatchObject({ permission: 'unavailable' });
		expect(previewRows).not.toHaveBeenCalled();
		expect(objectBrowser.previewObject).not.toHaveBeenCalled();
		expect(emit.mock.calls.map(([chunk]) => chunk.data)).toEqual([
			expect.objectContaining({
				action: 'Preview table rows',
				status: 'unavailable',
				can_remember: true,
				scope: expect.objectContaining({ key: 'tool:preview_table' }),
			}),
			expect.objectContaining({ action: 'Preview object content', status: 'unavailable' }),
		]);
		await new ChatPermissionStore(deps.bucket).grant(project.id, mcpPrincipal.id, {
			kind: 'tool',
			scope_key: 'tool:preview_table',
			scope_label: 'previewing table rows in this project',
			action: 'Preview table rows',
		});
		expect(await call('preview_table', table)).toMatchObject({ columns: ['id'], rows: [[1]] });
		expect(previewRows).toHaveBeenCalledOnce();
	});

	it('passes a full 50-item page to the chat model so next_cursor stays consistent', async () => {
		const { deps, project, catalog, listTables } = await setupDiscovery();
		const names = Array.from({ length: 50 }, (_, index) => `table_${index}`);
		listTables.mockResolvedValue({ items: names, next_cursor: 'after-50' });
		const { session, call } = await chatTools(deps, project);
		const definition = session.definitions.find((entry) => entry.name === 'list_tables')!;
		expect(definition.inputSchema.properties).toMatchObject({
			limit: { default: 100, maximum: 100 },
		});
		const output = await call('list_tables', {
			integration: catalog.id,
			namespace: ['sales'],
			limit: 50,
		});
		expect(output).toEqual({ items: names, next_cursor: 'after-50' });
		await call('list_tables', { integration: catalog.id, namespace: ['sales'], limit: 500 });
		expect(listTables).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			['sales'],
			expect.objectContaining({ limit: 100 }),
		);
	});
});
