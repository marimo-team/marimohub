import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CatalogService, UserId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import { MemoryBucket, ACTOR, makeFakeCompute } from '@marimo-hub/core/testing';
import { makeTestDeps } from '../testing';
import { createMcpServer, MAX_EXECUTE_CODE_BYTES } from './server';

const PRINCIPAL: AuthenticatedPrincipal = {
	id: UserId.parse('oauth-user'),
	email: 'oauth@example.com',
	credential: { kind: 'personal-access-token', id: 'tok-oauth' },
};

async function connect(deps: ReturnType<typeof makeTestDeps>, principal = PRINCIPAL) {
	const server = createMcpServer(deps, () => principal, {
		requestId: 'request-123',
		method: 'POST',
		path: '/mcp',
		hostname: 'hub.example.com',
		appBaseUrl: 'https://hub.example.com',
	});
	const client = new Client({ name: 'test', version: '1' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await server.connect(serverTransport);
	await client.connect(clientTransport);
	return { client, server };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe('MCP tool boundaries', () => {
	it('filters project namespaces with and without a project selector and returns project tags', async () => {
		const bucket = new MemoryBucket();
		await new CatalogService(bucket).initialize(ACTOR);
		const deps = makeTestDeps(bucket);
		const project = await deps.services.projects.createProject(
			{ name: 'Research', description: '', tags: ['dep1/team'] },
			PRINCIPAL.id,
		);
		await deps.services.projects.createProject(
			{ name: 'Other', description: '', tags: ['dep10'] },
			PRINCIPAL.id,
		);
		const { client, server } = await connect(deps);
		try {
			for (const selector of [undefined, project.id]) {
				const response = await client.callTool({
					name: 'list_catalog',
					arguments: { project: selector, project_tag_namespace: 'dep1', include_sessions: false },
				});
				expect(response.structuredContent).toEqual({
					projects: [{ id: project.id, name: 'Research', tags: ['dep1/team'], notebooks: [] }],
				});
			}
			const miss = await client.callTool({
				name: 'list_catalog',
				arguments: { project: project.id, project_tag_namespace: 'dep10' },
			});
			expect(miss.structuredContent).toEqual({ projects: [] });
			const unfiltered = await client.callTool({
				name: 'list_catalog',
				arguments: { project: project.id, project_tag_namespace: '' },
			});
			expect(unfiltered.structuredContent).toEqual({
				projects: [{ id: project.id, name: 'Research', tags: ['dep1/team'], notebooks: [] }],
			});
			for (const invalid of ['Dep1', 'a/']) {
				const rejected = await client.callTool({
					name: 'list_catalog',
					arguments: { project_tag_namespace: invalid },
				});
				expect(rejected.isError).toBe(true);
			}
			const { tools } = await client.listTools();
			expect(
				tools.find((tool) => tool.name === 'list_catalog')?.inputSchema.properties
					?.project_tag_namespace,
			).toMatchObject({ maxLength: 256, pattern: expect.any(String) });
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('permits stakeholder app launches without exposing authoring tools', async () => {
		const bucket = new MemoryBucket();
		await new CatalogService(bucket).initialize(ACTOR);
		const compute = makeFakeCompute();
		const proxy = vi.spyOn(compute, 'proxy');
		const deps = makeTestDeps(bucket, { compute });
		const project = await deps.services.projects.createProject(
			{ name: 'Apps', description: '' },
			ACTOR,
		);
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{
				title: 'Stakeholder app',
				description: '',
				code: 'SOURCE_ONLY_SENTINEL = 1',
			},
			ACTOR,
		);
		await deps.services.projects.addMember(
			project.id,
			{ user_id: PRINCIPAL.id },
			'app-user',
			ACTOR,
		);
		const { client, server } = await connect(deps);
		try {
			expect(await client.callTool({ name: 'list_catalog', arguments: {} })).toMatchObject({
				structuredContent: { projects: [] },
			});
			const started = await client.callTool({
				name: 'start_session',
				arguments: {
					project: project.name,
					notebook: notebook.title,
					mode: 'app',
					wait_seconds: 0,
				},
			});
			expect(started.isError).not.toBe(true);
			expect(started.structuredContent).toMatchObject({
				mode: 'app',
				notebook_url: `https://hub.example.com/projects/${project.id}/notebooks/${notebook.id}/app`,
			});
			const sessionId = (started.structuredContent as { session_id: string }).session_id;
			for (const tool of [
				{
					name: 'start_session',
					arguments: { project: project.id, notebook: notebook.id, mode: 'edit', wait_seconds: 0 },
				},
				{ name: 'stop_session', arguments: { project: project.id, session_id: sessionId } },
				{
					name: 'execute_code',
					arguments: {
						project: project.id,
						session_id: sessionId,
						code: 'print(open("notebook.py").read())',
					},
				},
				{
					name: 'execute_shell',
					arguments: { project: project.id, session_id: sessionId, command: 'pwd' },
				},
				{
					name: 'create_notebook',
					arguments: { project: project.id, title: 'Forbidden', code: 'pass' },
				},
			]) {
				const response = await client.callTool(tool);
				expect(response.isError).toBe(true);
				expect(proxy).not.toHaveBeenCalled();
			}
		} finally {
			await client.close();
			await server.close();
		}
	});

	it.each([false, true])(
		'never reaches a prior editor kernel after an app-user downgrade (ephemeral: %s)',
		async (ephemeral) => {
			const bucket = new MemoryBucket();
			await new CatalogService(bucket).initialize(ACTOR);
			const compute = makeFakeCompute();
			const proxy = vi.spyOn(compute, 'proxy');
			const deps = makeTestDeps(bucket, { compute });
			const project = await deps.services.projects.createProject(
				{ name: 'Project', description: '' },
				ACTOR,
			);
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{
					title: 'Notebook',
					description: '',
					code: 'print("private")',
				},
				ACTOR,
			);
			await deps.services.projects.addMember(
				project.id,
				{ user_id: PRINCIPAL.id },
				'editor',
				ACTOR,
			);
			const session = await deps.services.sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: PRINCIPAL.id,
				ephemeral,
			});
			await deps.services.sessions.setRunning(
				project.id,
				session.session_id,
				'https://kernel.example',
			);
			proxy.mockImplementation(async (request) =>
				new URL(request.url).pathname === '/api/sessions'
					? Response.json([{ id: 'kernel-one' }])
					: new Response('event: done\ndata: {"success":true}\n\n', {
							headers: { 'Content-Type': 'text/event-stream' },
						}),
			);
			const { client, server } = await connect(deps);
			try {
				const allowed = await client.callTool({
					name: 'execute_code',
					arguments: { project: project.id, session_id: session.session_id, code: '1 + 1' },
				});
				expect(allowed.isError).not.toBe(true);
				expect(proxy).toHaveBeenCalledTimes(2);
				proxy.mockClear();
				await deps.services.projects.updateMemberRole(project.id, PRINCIPAL.id, 'app-user', ACTOR);
				const response = await client.callTool({
					name: 'execute_code',
					arguments: {
						project: project.id,
						session_id: session.session_id,
						code: 'print(open("notebook.py").read())',
					},
				});
				expect(response.isError).toBe(true);
				expect(proxy).not.toHaveBeenCalled();
			} finally {
				await client.close();
				await server.close();
			}
		},
	);

	it.each([false, true])(
		'checks session grants after project admission (ephemeral: %s)',
		async (ephemeral) => {
			const bucket = new MemoryBucket();
			await new CatalogService(bucket).initialize(ACTOR);
			const compute = makeFakeCompute();
			const proxy = vi.spyOn(compute, 'proxy');
			const deps = makeTestDeps(bucket, { compute });
			const project = await deps.services.projects.createProject(
				{ name: 'Project', description: '' },
				ACTOR,
			);
			await deps.services.projects.addMember(
				project.id,
				{ user_id: PRINCIPAL.id },
				'editor',
				ACTOR,
			);
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: 'pass' },
				ACTOR,
			);
			const session = await deps.services.sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: PRINCIPAL.id,
				ephemeral,
			});
			await deps.services.sessions.setRunning(
				project.id,
				session.session_id,
				'https://kernel.example',
			);
			const read = vi.spyOn(deps.services.sessions, 'getSession');
			const stop = vi.spyOn(deps.services.sessions, 'beginTerminating');
			const { client, server } = await connect(deps, {
				...PRINCIPAL,
				credential: {
					...PRINCIPAL.credential,
					grant: { actions: ['project.read'], projects: [project.id] },
				},
			});
			try {
				for (const tool of [
					{
						name: 'execute_code',
						arguments: { project: project.id, session_id: session.session_id, code: '1 + 1' },
					},
					{
						name: 'stop_session',
						arguments: { project: project.id, session_id: session.session_id },
					},
				]) {
					read.mockClear();
					const response = await client.callTool(tool);
					expect(response.isError).toBe(true);
					expect(read).toHaveBeenCalledWith(project.id, session.session_id);
					expect(proxy).not.toHaveBeenCalled();
					expect(stop).not.toHaveBeenCalled();
				}
			} finally {
				await client.close();
				await server.close();
			}
		},
	);

	it('publishes a project-scoped session selector for execute_code', async () => {
		const { client, server } = await connect(makeTestDeps(new MemoryBucket()));

		const tools = await client.listTools();
		await client.close();
		await server.close();

		const executeCode = tools.tools.find((tool) => tool.name === 'execute_code');
		expect(executeCode?.inputSchema).toMatchObject({
			required: ['project', 'session_id', 'code'],
			properties: {
				project: { type: 'string' },
				session_id: { type: 'string' },
				code: { type: 'string' },
			},
		});
		expect(executeCode?.inputSchema.properties).not.toHaveProperty('notebook');
		expect(executeCode?.inputSchema.properties).not.toHaveProperty('kernel_session_id');
	});

	it('describes name and ID resolution in each tool schema', async () => {
		const { client, server } = await connect(makeTestDeps(new MemoryBucket()));

		const tools = await client.listTools();
		await client.close();
		await server.close();

		const properties = Object.fromEntries(
			tools.tools.map((tool) => [
				tool.name,
				tool.inputSchema.properties as Record<string, { description?: string }>,
			]),
		);
		const projectDescription =
			'Project ID or exact project name (case-insensitive). Use an ID if names are duplicated.';
		for (const tool of [
			'list_catalog',
			'create_notebook',
			'get_notebook',
			'update_notebook',
			'delete_notebook',
			'start_session',
			'stop_session',
			'execute_code',
		]) {
			expect(properties[tool]?.project?.description).toBe(projectDescription);
		}
		expect(properties.start_session?.notebook?.description).toBe(
			'Notebook ID or exact notebook title in the project (case-insensitive). Use an ID if titles are duplicated.',
		);
		expect(tools.tools.find((tool) => tool.name === 'stop_session')?.annotations).toMatchObject({
			destructiveHint: true,
			idempotentHint: true,
		});
	});

	it('loads each project catalog and its active sessions concurrently', async () => {
		const bucket = new MemoryBucket();
		await new CatalogService(bucket).initialize(PRINCIPAL.id);
		const deps = makeTestDeps(bucket);
		await deps.services.projects.createProject({ name: 'Project', description: '' }, PRINCIPAL.id);
		let releaseNotebooks!: () => void;
		const notebooksPending = new Promise<void>((resolve) => {
			releaseNotebooks = resolve;
		});
		const listNotebooks = vi
			.spyOn(deps.services.notebooks, 'listNotebooks')
			.mockImplementation(async () => {
				await notebooksPending;
				return [];
			});
		const listActive = vi
			.spyOn(deps.services.sessions, 'listActiveByProject')
			.mockResolvedValue([]);
		const { client, server } = await connect(deps);

		const loading = client.callTool({ name: 'list_catalog', arguments: {} });
		await vi.waitFor(() => expect(listNotebooks).toHaveBeenCalledOnce());
		expect(listActive).toHaveBeenCalledOnce();
		releaseNotebooks();
		await loading;
		await client.close();
		await server.close();
	});

	it('sanitizes unexpected tool errors and logs safe diagnostic metadata', async () => {
		const deps = makeTestDeps(new MemoryBucket());
		vi.spyOn(deps.services.projects, 'listProjects').mockRejectedValue(
			new Error('kernel URL contains secret-routing-token'),
		);
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const { client, server } = await connect(deps);

		const response = await client.callTool({ name: 'list_catalog', arguments: {} });
		await client.close();
		await server.close();

		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: 'INTERNAL_ERROR', message: 'Internal error' },
		});
		expect(JSON.stringify(response)).not.toContain('secret-routing-token');
		const event = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
			.find((entry) => entry.event === 'mcp_tool_error');
		expect(event).toMatchObject({
			request_id: 'request-123',
			user: PRINCIPAL.id,
			tool: 'list_catalog',
			error: { error_name: 'Error' },
		});
		expect(JSON.stringify(event)).not.toContain('secret-routing-token');
	});

	it.each([
		['execute_code', 'code'],
		['execute_shell', 'command'],
	])('rejects %s input over its UTF-8 byte limit before loading a project', async (tool, field) => {
		const deps = makeTestDeps(new MemoryBucket());
		const listProjects = vi.spyOn(deps.services.projects, 'listProjects');
		const { client, server } = await connect(deps);

		const response = await client.callTool({
			name: tool,
			arguments: {
				project: 'My Project',
				session_id: 'sess-00000000000000000000000000',
				[field]: '😀'.repeat(MAX_EXECUTE_CODE_BYTES / 4 + 1),
			},
		});
		await client.close();
		await server.close();

		expect(response.isError).toBe(true);
		expect(JSON.stringify(response)).toContain(
			`Code exceeds the ${MAX_EXECUTE_CODE_BYTES}-byte limit`,
		);
		expect(listProjects).not.toHaveBeenCalled();
	});

	it('bounds kernel discovery and does not execute code after it times out', async () => {
		const bucket = new MemoryBucket();
		await new CatalogService(bucket).initialize(PRINCIPAL.id);
		let discoverySignal: AbortSignal | undefined;
		const proxy = vi.fn(async (request: Request) => {
			discoverySignal = request.signal;
			return new Promise<Response | null>(() => {});
		});
		const deps = makeTestDeps(bucket, {
			compute: {
				create: () => {
					throw new Error('not used');
				},
				proxy,
			},
		});
		const project = await deps.services.projects.createProject(
			{ name: 'Project', description: '' },
			PRINCIPAL.id,
		);
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: 'import marimo as mo' },
			PRINCIPAL.id,
		);
		const created = await deps.services.sessions.createSession({
			project_id: project.id,
			notebook_id: notebook.id,
			user_id: PRINCIPAL.id,
		});
		const session = await deps.services.sessions.setRunning(
			project.id,
			created.session_id,
			'https://kernel.example',
		);
		const { client, server } = await connect(deps);

		const response = await client.callTool({
			name: 'execute_code',
			arguments: {
				project: project.id,
				session_id: session.session_id,
				code: '1 + 1',
				timeout_seconds: 1,
			},
		});
		await client.close();
		await server.close();

		expect(response).toMatchObject({
			isError: true,
			structuredContent: {
				code: 'KERNEL_DISCOVERY_TIMEOUT',
				timedOut: true,
			},
		});
		expect(proxy).toHaveBeenCalledOnce();
		expect(new URL(proxy.mock.calls[0][0].url).pathname).toBe('/api/sessions');
		expect(discoverySignal?.aborted).toBe(true);
	});
});
