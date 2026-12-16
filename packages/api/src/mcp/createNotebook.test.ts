beforeEach(mockRuntimeCapture);
import { mockRuntimeCapture } from '../testing/runtimeCapture';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import {
	AppPoolService,
	WarmPoolStore,
	WarmPoolService,
	CatalogService,
	BadRequestError,
	ForbiddenError,
	NotFoundError,
	NotebookId,
	SessionId,
	SandboxId,
	UserId,
	bootstrapKernel,
	noopMetrics,
} from '@marimo-hub/core';
import type * as Core from '@marimo-hub/core';
import type { AuthenticatedPrincipal, TokenGrant } from '@marimo-hub/core';
import {
	fakeComputeFrom,
	makeFakeSandbox,
	MemoryBucket,
	localResourceSecurity,
} from '@marimo-hub/core/testing';
import { makeTestDeps } from '../testing';
import { connectMcpClient } from '../testing/mcp';

vi.mock('@marimo-hub/core', async (importOriginal) => ({
	...(await importOriginal<typeof Core>()),
	bootstrapKernel: vi.fn(),
}));

const USER_ID = UserId.parse('oauth-user');
const PRINCIPAL: AuthenticatedPrincipal = {
	id: USER_ID,
	email: 'oauth@example.com',
	credential: { kind: 'personal-access-token', id: 'tok-oauth' },
};

function principalWithGrant(grant: TokenGrant): AuthenticatedPrincipal {
	return {
		...PRINCIPAL,
		credential: { kind: 'personal-access-token', id: 'tok-oauth', grant },
	};
}

async function setup(overrides: Parameters<typeof makeTestDeps>[1] = {}) {
	const bucket = new MemoryBucket();
	await new CatalogService(bucket).initialize(USER_ID);
	const deps = makeTestDeps(bucket, overrides);
	const project = await deps.services.projects.createProject(
		{ name: 'Myles workspace', description: '' },
		USER_ID,
	);
	return { deps, project };
}

async function connect(
	deps: ReturnType<typeof makeTestDeps>,
	principal: AuthenticatedPrincipal = PRINCIPAL,
) {
	return connectMcpClient(deps, principal);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(bootstrapKernel).mockReset();
});

describe('create_notebook MCP tool', () => {
	it('documents inline dependencies on create and update', async () => {
		const { deps } = await setup();
		const client = await connect(deps);

		const tools = await client.listTools();

		const createNotebook = tools.tools.find((tool) => tool.name === 'create_notebook');
		expect(createNotebook?.inputSchema.properties).not.toHaveProperty('deps');
		for (const name of ['create_notebook', 'update_notebook']) {
			const tool = tools.tools.find((tool) => tool.name === name);
			expect(tool?.inputSchema.properties?.code).toMatchObject({
				description: expect.stringContaining('PEP 723'),
			});
		}
	});

	it.each(['create_notebook', 'update_notebook'])(
		'installs inline dependencies supplied through %s at launch',
		async (tool) => {
			vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
			const { instance, calls } = makeFakeSandbox();
			const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
			const client = await connect(deps);
			const code = '# /// script\n# dependencies = ["cowsay==6.1"]\n# ///\nimport marimo';
			let response;
			if (tool === 'create_notebook') {
				response = await client.callTool({
					name: tool,
					arguments: { project: project.id, title: 'Inline dependencies', code, launch: true },
				});
			} else {
				const notebook = await deps.services.notebooks.createNotebook(
					project.id,
					{ title: 'Notebook', description: '', code: 'import marimo' },
					USER_ID,
				);
				const update = await client.callTool({
					name: tool,
					arguments: { project: project.id, notebook: notebook.id, code },
				});
				expect(update.isError).not.toBe(true);
				expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
					code,
				);
				response = await client.callTool({
					name: 'start_session',
					arguments: { project: project.id, notebook: notebook.id, mode: 'edit' },
				});
			}
			expect(response.isError).not.toBe(true);
			const setupCommand = calls.exec.find((command) => command.includes('uv export'))!;
			expect(setupCommand).toContain("uv export --script 'notebook.py'");
			expect(setupCommand).toContain('uv pip install');
			expect(calls.startProcess).toHaveLength(1);
		},
	);

	it('creates a notebook without a session when launch is omitted', async () => {
		const { deps, project } = await setup();
		const client = await connect(deps);

		const response = await client.callTool({
			name: 'create_notebook',
			arguments: {
				project: 'Myles workspace',
				title: 'Analysis',
				code: 'import marimo as mo',
				tags: ['mcp'],
			},
		});

		expect(response).toMatchObject({
			structuredContent: {
				project_id: project.id,
				title: 'Analysis',
				status: 'active',
				launched: false,
			},
		});
		const notebookId = NotebookId.parse(
			(response.structuredContent as { notebook_id: string }).notebook_id,
		);
		expect(await deps.services.notebooks.getNotebookContent(project.id, notebookId)).toBe(
			'import marimo as mo',
		);
		expect(await deps.services.sessions.listActiveByProject(project.id)).toEqual([]);
	});

	it('creates and launches an edit session when launch is true', async () => {
		vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
		const { instance } = makeFakeSandbox();
		const { deps, project } = await setup({
			compute: { ...fakeComputeFrom(instance), proxy: async () => Response.json([]) },
		});
		deps.sandbox = { ...deps.sandbox, hostname: 'sandboxes.example.com' };
		const client = await connect(deps);

		const response = await client.callTool({
			name: 'create_notebook',
			arguments: {
				project: project.id,
				title: 'Live analysis',
				description: 'Created through MCP',
				code: 'print("ready")',
				launch: true,
			},
		});

		expect(response).toMatchObject({
			structuredContent: {
				project_id: project.id,
				title: 'Live analysis',
				launched: true,
				session: {
					project_id: project.id,
					status: 'running',
					mode: 'edit',
					execution: { ready: true, status: 'ready' },
					sandbox_url: expect.any(String),
				},
			},
		});
		const data = response.structuredContent as {
			notebook_id: string;
			session: { notebook_id: string };
		};
		expect(data.session.notebook_id).toBe(data.notebook_id);
	});

	it('rejects creation when the token does not permit notebook writes', async () => {
		const { deps, project } = await setup();
		const principal = principalWithGrant({ actions: ['project.read'], projects: '*' });
		const client = await connect(deps, principal);

		const response = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: 'Denied', code: '' },
		});

		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
		expect(await deps.services.notebooks.listNotebooks(project.id)).toEqual([]);
	});

	it('does not create a notebook when the requested launch is not permitted', async () => {
		const { deps, project } = await setup();
		const principal = principalWithGrant({
			actions: ['project.read', 'notebook.write'],
			projects: '*',
		});
		const client = await connect(deps, principal);

		const response = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: 'No partial create', code: '', launch: true },
		});

		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
		expect(await deps.services.notebooks.listNotebooks(project.id)).toEqual([]);
	});

	it('rejects an empty title before it creates a notebook', async () => {
		const { deps, project } = await setup();
		const client = await connect(deps);

		const response = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: '', code: '' },
		});

		expect(response).toMatchObject({ isError: true });
		expect(await deps.services.notebooks.listNotebooks(project.id)).toEqual([]);
	});
});

describe('session MCP tools', () => {
	it.each([
		{ name: 'start_session', mode: 'edit' },
		{ name: 'start_session', mode: 'app' },
		{ name: 'create_notebook', mode: 'edit' },
	])(
		'cancels the $name response while preserving $mode startup for reuse',
		async ({ name, mode }) => {
			const controller = new AbortController();
			const portReady = Promise.withResolvers<void>();
			const { instance, calls } = makeFakeSandbox();
			const waitForPort = vi.fn(() => portReady.promise);
			const startProcess = instance.startProcess;
			vi.spyOn(instance, 'startProcess').mockImplementation(async (...args) => ({
				...(await startProcess(...args)),
				waitForPort,
			}));
			const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: '' },
				USER_ID,
			);
			const heartbeat = vi.spyOn(deps.services.sessions, 'heartbeat');
			const client = await connectMcpClient(deps, PRINCIPAL, {
				method: 'POST',
				path: '/mcp',
				hostname: 'hub.example.com',
				appBaseUrl: 'https://hub.example.com',
				signal: controller.signal,
			});
			const otherClient = await connect(deps);
			vi.useFakeTimers();
			let response: unknown;
			let sessionId: SessionId | undefined;
			const pending = client
				.callTool({
					name,
					arguments: {
						project: project.id,
						notebook: notebook.id,
						title: 'Launched',
						code: '',
						launch: true,
						...(name === 'start_session' ? { mode } : {}),
					},
				})
				.then((result) => {
					response = result;
				});
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(waitForPort).toHaveBeenCalledOnce();
				const starting = await deps.services.sessions.listSessions();
				expect(starting).toHaveLength(1);
				expect(starting[0]).toMatchObject({ status: 'starting', sandbox_id: expect.any(String) });
				sessionId = starting[0].session_id;
				if (mode === 'app') {
					expect(
						await otherClient.callTool({
							name: 'start_session',
							arguments: {
								project: project.id,
								notebook: notebook.id,
								mode,
								wait_seconds: 0,
							},
						}),
					).toMatchObject({
						structuredContent: { session_id: sessionId, status: 'starting', reused: true },
					});
				}
				controller.abort();
				await vi.advanceTimersByTimeAsync(0);
				expect(response).toMatchObject({
					isError: true,
					structuredContent: { code: 'REQUEST_CANCELLED' },
				});
				expect(await deps.services.sessions.getSession(project.id, sessionId)).toMatchObject({
					status: 'starting',
					sandbox_id: starting[0].sandbox_id,
				});
			} finally {
				portReady.resolve();
				await vi.advanceTimersByTimeAsync(0);
				await pending;
				vi.useRealTimers();
			}
			expect(bootstrapKernel).not.toHaveBeenCalled();
			expect(heartbeat).not.toHaveBeenCalled();
			const running = await deps.services.sessions.getSession(project.id, sessionId);
			expect(running.status).toBe('running');
			expect(calls.destroy).toBe(0);
			vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
			expect(
				await otherClient.callTool({
					name: 'start_session',
					arguments: {
						project: project.id,
						notebook: running.notebook_id,
						mode,
						wait_seconds: 0,
					},
				}),
			).toMatchObject({
				structuredContent: { session_id: sessionId, status: 'running', reused: true },
			});
			expect(waitForPort).toHaveBeenCalledOnce();
			expect(await deps.services.sessions.listSessions()).toHaveLength(1);
		},
	);

	it.each(['start_session', 'create_notebook'])(
		'aborts kernel bootstrap when the %s caller disconnects',
		async (name) => {
			const controller = new AbortController();
			const { instance } = makeFakeSandbox();
			const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: '' },
				USER_ID,
			);
			const heartbeat = vi.spyOn(deps.services.sessions, 'heartbeat');
			vi.mocked(bootstrapKernel).mockImplementation(() => new Promise(() => {}));
			const client = await connectMcpClient(deps, PRINCIPAL, {
				method: 'POST',
				path: '/mcp',
				hostname: 'hub.example.com',
				appBaseUrl: 'https://hub.example.com',
				signal: controller.signal,
			});
			vi.useFakeTimers();
			try {
				const pending = client.callTool({
					name,
					arguments: {
						project: project.id,
						notebook: notebook.id,
						title: 'Launched',
						code: '',
						launch: true,
					},
				});
				await vi.advanceTimersByTimeAsync(0);
				expect(bootstrapKernel).toHaveBeenCalledOnce();
				const heartbeats = heartbeat.mock.calls.length;
				controller.abort();
				expect(await pending).toMatchObject({
					isError: true,
					structuredContent: { code: 'REQUEST_CANCELLED' },
				});
				expect(vi.mocked(bootstrapKernel).mock.calls[0][1].signal?.aborted).toBe(true);
				await vi.advanceTimersByTimeAsync(60_000);
				expect(heartbeat).toHaveBeenCalledTimes(heartbeats);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('starts, saves, and idempotently stops a session without thumbnail work', async () => {
		const { instance, calls } = makeFakeSandbox({
			files: {
				'/workspace/notebook.py': 'import marimo as mo # saved',
				'/workspace/__marimo__/notebook.html': '<html>saved output</html>',
			},
		});
		const { deps, project } = await setup({
			compute: { ...fakeComputeFrom(instance), proxy: async () => Response.json([]) },
		});
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: 'import marimo as mo' },
			USER_ID,
		);
		const client = await connect(deps);

		const prepare = vi.spyOn(deps.services.notebooks.thumbnails, 'prepare');
		const started = await client.callTool({
			name: 'start_session',
			arguments: { project: project.name, notebook: notebook.title, wait_seconds: 0 },
		});
		const sessionId = SessionId.parse(
			(started.structuredContent as { session_id: string }).session_id,
		);
		expect(started).toMatchObject({ structuredContent: { status: 'running', mode: 'edit' } });
		expect(prepare).not.toHaveBeenCalled();

		const stopped = await client.callTool({
			name: 'stop_session',
			arguments: { project: project.id, session_id: sessionId },
		});
		expect(stopped).toMatchObject({
			structuredContent: {
				project_id: project.id,
				notebook_id: notebook.id,
				session_id: sessionId,
				status: 'terminated',
			},
		});

		const stoppedAgain = await client.callTool({
			name: 'stop_session',
			arguments: { project: project.id, session_id: sessionId },
		});

		expect(stoppedAgain).toMatchObject({
			structuredContent: { session_id: sessionId, status: 'terminated' },
		});
		expect(calls.destroy).toBe(1);
		expect(prepare).not.toHaveBeenCalled();
		expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
			'import marimo as mo # saved',
		);
		expect(
			(await deps.services.sessions.getEditorClaim(project.id, notebook.id))?.session_id,
		).toBeNull();
	});

	it('does not stop a session when the token omits session.stop', async () => {
		const { instance, calls } = makeFakeSandbox();
		const { deps, project } = await setup({
			compute: { ...fakeComputeFrom(instance), proxy: async () => Response.json([]) },
		});
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: 'import marimo as mo' },
			USER_ID,
		);
		const unrestricted = await connect(deps);
		const started = await unrestricted.callTool({
			name: 'start_session',
			arguments: { project: project.id, notebook: notebook.id, wait_seconds: 0 },
		});
		const sessionId = SessionId.parse(
			(started.structuredContent as { session_id: string }).session_id,
		);

		const principal = principalWithGrant({
			actions: ['project.read', 'session.attach'],
			projects: '*',
		});
		const restricted = await connect(deps, principal);
		const response = await restricted.callTool({
			name: 'stop_session',
			arguments: { project: project.id, session_id: sessionId },
		});

		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: 'FORBIDDEN' },
		});
		expect((await deps.services.sessions.getSession(project.id, sessionId)).status).toBe('running');
		expect(calls.destroy).toBe(0);
	});
});

const NOTEBOOK_CODE = `# /// script
# dependencies = ["polars"]
# ///
import marimo
app = marimo.App()

@app.cell
def _():
    value = 1
    return (value,)

if __name__ == "__main__":
    app.run()
`;

describe('stored notebook MCP tools', () => {
	it('creates, reads, replaces, and deletes source without a kernel', async () => {
		const { deps, project } = await setup();
		const createSandbox = vi.spyOn(deps.compute, 'create');
		const client = await connect(deps);
		const created = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: 'Round trip', code: NOTEBOOK_CODE, tags: ['keep'] },
		});
		const notebook = NotebookId.parse(
			(created.structuredContent as { notebook_id: string }).notebook_id,
		);
		const read = await client.callTool({
			name: 'get_notebook',
			arguments: { project: project.name.toUpperCase(), notebook: 'ROUND TRIP' },
		});
		expect(read).toMatchObject({
			structuredContent: { code: NOTEBOOK_CODE, notebook_id: notebook, source: { type: 'local' } },
		});
		const updatedCode = NOTEBOOK_CODE.replace('value = 1', 'value = 2');
		const updated = await client.callTool({
			name: 'update_notebook',
			arguments: {
				project: project.id,
				notebook,
				code: updatedCode,
				expected_updated_at: (read.structuredContent as { updated_at: string }).updated_at,
			},
		});
		expect(updated.isError).toBeFalsy();
		const reread = await client.callTool({
			name: 'get_notebook',
			arguments: { project: project.id, notebook },
		});
		expect(reread).toMatchObject({
			structuredContent: { code: updatedCode, title: 'Round trip', tags: ['keep'] },
		});
		expect(await deps.services.notebooks.listVersions(project.id, notebook)).toHaveLength(2);
		const deleted = await client.callTool({
			name: 'delete_notebook',
			arguments: { project: project.id, notebook },
		});
		expect(deleted).toMatchObject({
			structuredContent: { status: 'deleted', notebook_id: notebook },
		});
		const missing = await client.callTool({
			name: 'get_notebook',
			arguments: { project: project.id, notebook },
		});
		expect(missing).toMatchObject({ isError: true, structuredContent: { code: 'NOT_FOUND' } });
		expect(await deps.services.notebooks.listNotebooks(project.id)).toEqual([]);
		expect(createSandbox).not.toHaveBeenCalled();
	});

	it.each(['update_notebook', 'delete_notebook'])(
		'rejects %s without notebook.write',
		async (name) => {
			const { deps, project } = await setup();
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Protected', description: '', code: NOTEBOOK_CODE },
				USER_ID,
			);
			const client = await connect(
				deps,
				principalWithGrant({ actions: ['project.read'], projects: '*' }),
			);
			const response = await client.callTool({
				name,
				arguments: {
					project: project.id,
					notebook: notebook.id,
					...(name === 'update_notebook' ? { code: '' } : {}),
				},
			});
			expect(response).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
			expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
				NOTEBOOK_CODE,
			);
			expect((await deps.services.notebooks.getNotebook(project.id, notebook.id)).meta.status).toBe(
				'active',
			);
		},
	);

	it.each(['update_notebook', 'delete_notebook'])(
		'rejects a stale %s precondition',
		async (name) => {
			const { deps, project } = await setup();
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Protected', description: '', code: NOTEBOOK_CODE },
				USER_ID,
			);
			const client = await connect(deps);
			const response = await client.callTool({
				name,
				arguments: {
					project: project.id,
					notebook: notebook.id,
					expected_updated_at: '2000-01-01T00:00:00.000Z',
					...(name === 'update_notebook' ? { code: '' } : {}),
				},
			});
			expect(response).toMatchObject({
				isError: true,
				structuredContent: { code: 'PRECONDITION_FAILED' },
			});
			expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
				NOTEBOOK_CODE,
			);
			expect((await deps.services.notebooks.getNotebook(project.id, notebook.id)).meta.status).toBe(
				'active',
			);
		},
	);

	it('rejects source replacement during an edit session but allows metadata edits', async () => {
		const { deps, project } = await setup();
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Editing', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const session = await deps.services.sessions.createSession({
			project_id: project.id,
			notebook_id: notebook.id,
			user_id: USER_ID,
		});
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'update_notebook',
			arguments: { project: project.id, notebook: notebook.id, code: '' },
		});
		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: 'CONFLICT', message: expect.stringContaining(session.session_id) },
		});
		expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
			NOTEBOOK_CODE,
		);
		const metadata = await client.callTool({
			name: 'update_notebook',
			arguments: { project: project.id, notebook: notebook.id, title: 'Renamed' },
		});
		expect(metadata).toMatchObject({ structuredContent: { title: 'Renamed' } });
	});

	it.each(['get_notebook', 'update_notebook', 'delete_notebook'])(
		'rejects ambiguous titles in %s',
		async (name) => {
			const { deps, project } = await setup();
			for (let i = 0; i < 2; i++)
				await deps.services.notebooks.createNotebook(
					project.id,
					{ title: 'Duplicate', description: '', code: '' },
					USER_ID,
				);
			const client = await connect(deps);
			const response = await client.callTool({
				name,
				arguments: {
					project: project.id,
					notebook: 'Duplicate',
					...(name === 'update_notebook' ? { code: '' } : {}),
				},
			});
			expect(response).toMatchObject({
				isError: true,
				structuredContent: { code: 'BAD_REQUEST', message: expect.stringContaining('ambiguous') },
			});
			expect(await deps.services.notebooks.listNotebooks(project.id)).toHaveLength(2);
		},
	);
});

describe('MCP session execution readiness', () => {
	it('claims a warm sandbox through start_session', async () => {
		vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
		const { instance } = makeFakeSandbox();
		const { deps, project } = await setup({
			compute: { ...fakeComputeFrom(instance), connectExisting: () => instance },
		});
		deps.warmPool = new WarmPoolService(
			new WarmPoolStore(deps.bucket, 'kubernetes'),
			deps.compute,
			deps.services.sessions,
			{
				enabled: true,
				size: 1,
				profiles: [{ key: 'default', resources: {} }],
				creationTimeoutMs: 300_000,
				minimumRemainingMs: 60_000,
			},
		);
		await deps.warmPool.sweep();
		const warm = (await deps.warmPool.store.read()).pools[0].members[0];
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Warm', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'start_session',
			arguments: { project: project.id, notebook: notebook.id, wait_seconds: 0 },
		});
		expect(response).toMatchObject({ structuredContent: { status: 'running' } });
		const data = response.structuredContent as { session_id: string };
		const session = await deps.services.sessions.getSession(
			project.id,
			SessionId.parse(data.session_id),
		);
		expect(session.sandbox_id).toBe(warm.sandbox_id);
	});

	it.each([
		{ ready: false, status: 'initializing' as const },
		{ ready: false, status: 'awaiting_client' as const },
		{ ready: false, status: 'unavailable' as const },
		{ ready: true, status: 'ready' as const },
	])('reports $status independently of sandbox status', async ({ ready, status }) => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const diagnostics = {
			stage: 'discovery' as const,
			reason: 'runtime_not_found' as const,
			processes_scanned: 4,
			port_matches: 1,
		};
		vi.mocked(bootstrapKernel).mockResolvedValue({ status, diagnostics });
		const { instance } = makeFakeSandbox();
		Object.defineProperty(instance, 'reconnectReference', { value: 'mcp-reference' });
		const compute = fakeComputeFrom(instance);
		const reconnect = vi.spyOn(compute, 'connectExisting');
		const proxy = vi.fn(async () => Response.json([]));
		const { deps, project } = await setup({ compute: { ...compute, proxy } });
		deps.sandbox.notebookBridge = {
			launcher: 'custom bridge.py',
			files: [{ name: 'custom bridge.py', content: 'bridge' }],
		};
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'start_session',
			arguments: { project: project.id, notebook: notebook.id, wait_seconds: 0 },
		});
		expect(response).toMatchObject({
			structuredContent: {
				status: 'running',
				execution: { ready, status, next_step: expect.any(String) },
			},
		});
		expect(bootstrapKernel).toHaveBeenCalledWith(
			instance,
			expect.objectContaining({ inspectOnly: true }),
		);
		expect(proxy).not.toHaveBeenCalled();
		expect(reconnect).toHaveBeenCalledWith(expect.any(String), {
			owner: { projectId: project.id, userId: USER_ID },
			reconnectReference: 'mcp-reference',
		});
		const data = response.structuredContent as {
			execution: unknown;
			notebook_url: string;
			session_id: string;
		};
		const bootstrapLogs = log.mock.calls
			.map(([line]) => JSON.parse(String(line)) as { event: string; sandbox_id: string })
			.filter((entry) => entry.event === 'mcp_kernel_bootstrap');
		expect(bootstrapLogs).toEqual([
			expect.objectContaining({
				project_id: project.id,
				notebook_id: notebook.id,
				session_id: data.session_id,
				sandbox_id: expect.any(String),
				inspect_only: true,
				wait_seconds: 0,
				outcome: status,
				bootstrap: diagnostics,
			}),
		]);
		expect(bootstrapKernel).toHaveBeenCalledWith(
			instance,
			expect.objectContaining({
				bridge: { sandboxId: bootstrapLogs[0].sandbox_id, launcher: 'custom bridge.py' },
			}),
		);
		expect(data.execution).not.toHaveProperty('diagnostics');
		if (!ready) {
			expect(data.execution).toMatchObject({
				next_step: expect.stringContaining(
					status === 'awaiting_client' ? data.notebook_url : 'start_session',
				),
			});
			const execution = await client.callTool({
				name: 'execute_code',
				arguments: {
					project: project.id,
					session_id: data.session_id,
					code: '1 + 1',
				},
			});
			expect(execution).toMatchObject({
				isError: true,
				structuredContent: {
					code: 'NO_KERNEL_SESSION',
					notebook_url: data.notebook_url,
				},
			});
		}
	});

	it('shares the wait deadline between polling and bootstrap', async () => {
		const { instance } = makeFakeSandbox();
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		const { deps, project } = await setup({ compute: fakeComputeFrom(instance), metrics });
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const session = await deps.services.sessions.createSession({
			project_id: project.id,
			notebook_id: notebook.id,
			user_id: USER_ID,
			sandbox_id: SandboxId.create(),
		});
		const client = await connect(deps);
		vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
		vi.useFakeTimers();
		try {
			const pending = client.callTool({
				name: 'start_session',
				arguments: { project: project.id, notebook: notebook.id, wait_seconds: 5 },
			});
			await vi.advanceTimersByTimeAsync(2_500);
			await deps.services.sessions.setRunning(
				project.id,
				session.session_id,
				'https://kernel.example',
			);
			await vi.advanceTimersByTimeAsync(1_500);
			expect(await pending).toMatchObject({ structuredContent: { execution: { ready: true } } });
			expect(metrics.histogram).toHaveBeenCalledWith('sessions.ready_seconds', expect.any(Number), {
				mode: 'edit',
				path: 'reuse',
			});
			expect(bootstrapKernel).toHaveBeenCalledWith(
				instance,
				expect.objectContaining({ timeoutMs: 1_000, inspectOnly: false }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	async function pendingSession(mode: 'edit' | 'app', expiresAt?: string) {
		const { instance } = makeFakeSandbox();
		const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const source = (await deps.services.notebooks.getNotebook(project.id, notebook.id)).source;
		const admission =
			mode === 'app'
				? await new AppPoolService(deps.bucket, deps.services.sessions).admit({
						projectId: project.id,
						notebookId: notebook.id,
						userId: USER_ID,
						versionId: source.current_version_id!,
						startupMs: 900_000,
					})
				: undefined;
		await deps.services.sessions.createSession({
			...(admission ? { session_id: admission.member.session_id, app_pool: true as const } : {}),
			project_id: project.id,
			notebook_id: notebook.id,
			user_id: USER_ID,
			sandbox_id: admission?.member.sandbox_id ?? SandboxId.create(),
			mode,
			authorization_expires_at: expiresAt,
		});

		return { deps, project, notebook };
	}

	it.each(['edit', 'app'] as const)(
		'bounds a stalled %s startup poll by wait_seconds',
		async (mode) => {
			const { deps, project, notebook } = await pendingSession(mode);
			const client = await connect(deps);
			vi.useFakeTimers();
			try {
				const pending = client.callTool({
					name: 'start_session',
					arguments: { project: project.id, notebook: notebook.id, mode, wait_seconds: 5 },
				});
				await vi.advanceTimersByTimeAsync(1);
				const read = vi
					.spyOn(deps.services.sessions, 'getSession')
					.mockImplementation(() => new Promise(() => {}));
				await vi.advanceTimersByTimeAsync(4_999);
				expect(await pending).toMatchObject({
					structuredContent: {
						status: 'starting',
						execution: { status: mode === 'app' ? 'app_mode' : 'starting', ready: false },
					},
				});
				expect(read).toHaveBeenCalledOnce();
				expect(bootstrapKernel).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('does not read the session after the last poll sleep consumes the wait budget', async () => {
		const { deps, project, notebook } = await pendingSession('edit');
		deps.metrics = noopMetrics;
		const client = await connect(deps);
		vi.useFakeTimers();
		try {
			const pending = client.callTool({
				name: 'start_session',
				arguments: { project: project.id, notebook: notebook.id, wait_seconds: 1 },
			});
			await vi.advanceTimersByTimeAsync(1);
			const read = vi.spyOn(deps.services.sessions, 'getSession');
			await vi.advanceTimersByTimeAsync(999);
			expect(await pending).toMatchObject({ structuredContent: { status: 'starting' } });
			expect(read).not.toHaveBeenCalled();
			expect(bootstrapKernel).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		{ mode: 'app' as const, expiry: 'session' },
		{ mode: 'app' as const, expiry: 'credential' },
		{ mode: 'edit' as const, expiry: 'credential' },
	])('aborts a stalled $mode poll at $expiry expiry', async ({ mode, expiry }) => {
		const expiresAt = new Date(Date.now() + 2_500).toISOString();
		const { deps, project, notebook } = await pendingSession(
			mode,
			expiry === 'session' ? expiresAt : undefined,
		);
		const client = await connect(
			deps,
			expiry === 'credential'
				? { ...PRINCIPAL, credential: { ...PRINCIPAL.credential, expiresAt } }
				: PRINCIPAL,
		);
		vi.useFakeTimers();
		try {
			const pending = client.callTool({
				name: 'start_session',
				arguments: { project: project.id, notebook: notebook.id, mode, wait_seconds: 5 },
			});
			await vi.advanceTimersByTimeAsync(1);
			const read = vi
				.spyOn(deps.services.sessions, 'getSession')
				.mockImplementation(() => new Promise(() => {}));
			await vi.advanceTimersByTimeAsync(2_499);
			expect(await pending).toMatchObject({
				isError: true,
				structuredContent: {
					code: 'BAD_REQUEST',
					message: 'Session authorization has expired',
				},
			});
			expect(read).toHaveBeenCalledOnce();
			expect(bootstrapKernel).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(['starting', 'forbidden'] as const)(
		'does not probe execution readiness when %s',
		async (status) => {
			const { instance } = makeFakeSandbox();
			const proxy = vi.fn(async () => Response.json([{ id: 'kernel-1' }]));
			const { deps, project } = await setup({ compute: { ...fakeComputeFrom(instance), proxy } });
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
				USER_ID,
			);
			const session = await deps.services.sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: USER_ID,
			});
			if (status === 'forbidden')
				await deps.services.sessions.setRunning(
					project.id,
					session.session_id,
					'https://kernel.example',
				);
			const client = await connect(
				deps,
				principalWithGrant({ actions: ['project.read', 'session.start'], projects: '*' }),
			);
			const response = await client.callTool({
				name: 'start_session',
				arguments: { project: project.id, notebook: notebook.id, wait_seconds: 0 },
			});
			expect(response).toMatchObject({
				structuredContent: {
					session_id: session.session_id,
					reused: true,
					execution: { ready: false, status },
				},
			});
			expect(proxy).not.toHaveBeenCalled();
			expect(bootstrapKernel).not.toHaveBeenCalled();
		},
	);

	it.each(['waiting', 'bootstrapping'] as const)(
		'returns an authorization error when credentials expire while %s',
		async (phase) => {
			const { instance } = makeFakeSandbox();
			const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
				USER_ID,
			);
			const session = await deps.services.sessions.createSession({
				project_id: project.id,
				notebook_id: notebook.id,
				user_id: USER_ID,
				sandbox_id: SandboxId.create(),
			});
			if (phase === 'bootstrapping') {
				await deps.services.sessions.setRunning(
					project.id,
					session.session_id,
					'https://kernel.example',
				);
				vi.mocked(bootstrapKernel).mockImplementation(() => new Promise(() => {}));
			}
			const client = await connect(deps, {
				...PRINCIPAL,
				credential: {
					...PRINCIPAL.credential,
					expiresAt: new Date(Date.now() + 1_000).toISOString(),
				},
			});
			vi.useFakeTimers();
			try {
				const pending = client.callTool({
					name: 'start_session',
					arguments: { project: project.id, notebook: notebook.id, wait_seconds: 5 },
				});
				await vi.advanceTimersByTimeAsync(1_000);
				expect(await pending).toMatchObject({
					isError: true,
					structuredContent: { code: 'BAD_REQUEST', message: 'Session authorization has expired' },
				});
				expect(bootstrapKernel).toHaveBeenCalledTimes(phase === 'waiting' ? 0 : 1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([
		new ForbiddenError('Not authorized'),
		new NotFoundError('Session not found'),
		new BadRequestError('Session authorization has expired'),
	])('propagates authorization failures during bootstrap: $code', async (error) => {
		vi.mocked(bootstrapKernel).mockRejectedValue(error);
		const { instance } = makeFakeSandbox();
		const { deps, project } = await setup({ compute: fakeComputeFrom(instance) });
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: 'Created', code: NOTEBOOK_CODE, launch: true },
		});
		expect(response).toMatchObject({
			isError: true,
			structuredContent: { code: error.code, message: error.message },
		});
	});

	it.each(['reported', 'thrown'])(
		'returns notebook and session details for a %s bootstrap failure',
		async (failure) => {
			if (failure === 'reported')
				vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'unavailable' });
			else vi.mocked(bootstrapKernel).mockRejectedValue(new Error('secret kernel URL'));
			const { instance } = makeFakeSandbox();
			const { deps, project } = await setup({
				compute: {
					...fakeComputeFrom(instance),
					proxy: async () => {
						throw new Error('secret kernel URL');
					},
				},
			});
			vi.spyOn(console, 'log').mockImplementation(() => {});
			const client = await connect(deps);
			const response = await client.callTool({
				name: 'create_notebook',
				arguments: { project: project.id, title: 'Created', code: NOTEBOOK_CODE, launch: true },
			});
			expect(response).toMatchObject({
				structuredContent: {
					notebook_id: expect.any(String),
					launched: true,
					session: { status: 'running', execution: { ready: false, status: 'unavailable' } },
				},
			});
			expect(JSON.stringify(response)).not.toContain('secret kernel URL');
			expect(await deps.services.notebooks.listNotebooks(project.id)).toHaveLength(1);
		},
	);

	it('does not probe app sessions for scratchpad execution', async () => {
		const { instance } = makeFakeSandbox();
		const proxy = vi.fn(async () => Response.json([]));
		const { deps, project } = await setup({ compute: { ...fakeComputeFrom(instance), proxy } });
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'App', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'start_session',
			arguments: { project: project.id, notebook: notebook.id, mode: 'app', wait_seconds: 0 },
		});
		expect(response).toMatchObject({
			structuredContent: { execution: { ready: false, status: 'app_mode' } },
		});
		expect(proxy).not.toHaveBeenCalled();
	});
});

describe('stored notebook access boundaries', () => {
	it.each(['get_notebook', 'update_notebook', 'delete_notebook'])(
		'hides restricted notebooks from %s',
		async (name) => {
			const { deps, project } = await setup({
				resourceSecurity: localResourceSecurity(['UNCLASSIFIED', 'SECRET']),
			});
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{ title: 'Secret', description: '', code: NOTEBOOK_CODE },
				USER_ID,
			);
			await deps.services.notebooks.setSecurityLabels(
				project.id,
				notebook.id,
				{ classification: 'SECRET', compartments: ['restricted'] },
				USER_ID,
			);
			const client = await connect(deps);
			const response = await client.callTool({
				name,
				arguments: {
					project: project.id,
					notebook: notebook.id,
					...(name === 'update_notebook' ? { code: '' } : {}),
				},
			});
			expect(response).toMatchObject({ isError: true, structuredContent: { code: 'NOT_FOUND' } });
			expect(JSON.stringify(response)).not.toContain(NOTEBOOK_CODE);
			expect(await deps.services.notebooks.getNotebookContent(project.id, notebook.id)).toBe(
				NOTEBOOK_CODE,
			);
			expect((await deps.services.notebooks.getNotebook(project.id, notebook.id)).meta.status).toBe(
				'active',
			);
		},
	);

	it('rejects remote source replacement without changing its metadata', async () => {
		const { deps, project } = await setup();
		const { meta } = await deps.services.notebooks.synced.create(
			project.id,
			{
				title: 'Remote',
				description: '',
				repo: 'org/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			},
			USER_ID,
		);
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'update_notebook',
			arguments: { project: project.id, notebook: meta.id, title: 'Changed', code: NOTEBOOK_CODE },
		});
		expect(response).toMatchObject({ isError: true, structuredContent: { code: 'CONFLICT' } });
		expect((await deps.services.notebooks.getNotebook(project.id, meta.id)).meta.title).toBe(
			'Remote',
		);
	});

	it.each([
		{},
		{ message: 'No source supplied' },
		{ expected_updated_at: '2000-01-01T00:00:00.000Z' },
	])('rejects an update without changed fields: %j', async (input) => {
		const { deps, project } = await setup();
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'update_notebook',
			arguments: { project: project.id, notebook: notebook.id, ...input },
		});
		expect(response).toMatchObject({ isError: true, structuredContent: { code: 'BAD_REQUEST' } });
		expect(await deps.services.notebooks.listVersions(project.id, notebook.id)).toHaveLength(1);
	});

	it('preserves the started session when bootstrap times out', async () => {
		vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'initializing' });
		const { instance } = makeFakeSandbox();
		let discoverySignal: AbortSignal | undefined;
		const proxy = vi.fn(async (request: Request) => {
			discoverySignal = request.signal;
			return new Promise<Response | null>(() => {});
		});
		const { deps, project } = await setup({ compute: { ...fakeComputeFrom(instance), proxy } });
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{ title: 'Notebook', description: '', code: NOTEBOOK_CODE },
			USER_ID,
		);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const client = await connect(deps);
		const response = await client.callTool({
			name: 'start_session',
			arguments: { project: project.id, notebook: notebook.id, wait_seconds: 0 },
		});
		expect(response).toMatchObject({
			structuredContent: {
				session_id: expect.any(String),
				status: 'running',
				execution: { ready: false, status: 'initializing' },
			},
		});
		expect(discoverySignal).toBeUndefined();
		expect(await deps.services.sessions.listActiveByProject(project.id)).toHaveLength(1);
	}, 10_000);
});

describe('MCP compute profiles', () => {
	async function profileSetup(override: 'editors' | 'none' = 'editors') {
		const { instance } = makeFakeSandbox();
		const env = await setup({
			compute: { ...fakeComputeFrom(instance), proxy: async () => Response.json([]) },
		});
		env.deps.sandbox = {
			...env.deps.sandbox,
			computeProfiles: [
				{ name: 'small', resources: { cpu: 1 } },
				{ name: 'large', resources: { cpu: 8 } },
			],
			computeProfileOverride: override,
		};
		vi.mocked(bootstrapKernel).mockResolvedValue({ status: 'ready' });
		return { ...env, client: await connect(env.deps) };
	}

	it.each([false, true])('saves the profile when creating with launch=%s', async (launch) => {
		const { deps, project, client } = await profileSetup();
		const response = await client.callTool({
			name: 'create_notebook',
			arguments: {
				project: project.id,
				title: 'Large',
				code: '',
				compute_profile: 'large',
				launch,
			},
		});
		expect(response.isError).not.toBe(true);
		const data = response.structuredContent as {
			notebook_id: string;
			session: { session_id: string };
		};
		const notebook = await deps.services.notebooks.getNotebook(
			project.id,
			NotebookId.parse(data.notebook_id),
		);
		expect(notebook.meta.compute_profile).toBe('large');
		if (launch) {
			const session = await deps.services.sessions.getSession(
				project.id,
				SessionId.parse(data.session.session_id),
			);
			expect(session.compute_profile).toBe('large');
			expect(session.compute_resources).toMatchObject({ cpu: 8 });
		} else {
			expect(await deps.services.sessions.listActiveByProject(project.id)).toEqual([]);
		}
	});

	it.each(['small', 'default'])('normalizes %s on creation', async (compute_profile) => {
		const { deps, project, client } = await profileSetup();
		const response = await client.callTool({
			name: 'create_notebook',
			arguments: { project: project.id, title: 'Default', code: '', compute_profile },
		});
		expect(response.isError).not.toBe(true);
		const data = response.structuredContent as { notebook_id: string };
		const notebook = await deps.services.notebooks.getNotebook(
			project.id,
			NotebookId.parse(data.notebook_id),
		);
		expect(notebook.meta.compute_profile).toBeUndefined();
	});

	it.each([
		{ compute_profile: undefined, stored: 'large', expected: 'large', cpu: 8 },
		{ compute_profile: 'small', stored: 'large', expected: 'small', cpu: 1 },
		{ compute_profile: 'default', stored: 'large', expected: 'small', cpu: 1 },
		{ compute_profile: 'large', stored: 'small', expected: 'large', cpu: 8 },
	])(
		'starts with $compute_profile without changing notebook metadata',
		async ({ compute_profile, stored, expected, cpu }) => {
			const { deps, project, client } = await profileSetup();
			const notebook = await deps.services.notebooks.createNotebook(
				project.id,
				{
					title: 'Notebook',
					description: '',
					code: '',
					compute_profile: stored,
				},
				USER_ID,
			);
			const response = await client.callTool({
				name: 'start_session',
				arguments: { project: project.id, notebook: notebook.id, compute_profile, wait_seconds: 0 },
			});
			expect(response.isError).not.toBe(true);
			const data = response.structuredContent as { session_id: string };
			const session = await deps.services.sessions.getSession(
				project.id,
				SessionId.parse(data.session_id),
			);
			expect(session.compute_profile).toBe(expected);
			expect(session.compute_resources).toMatchObject({ cpu });
			expect(
				(await deps.services.notebooks.getNotebook(project.id, notebook.id)).meta.compute_profile,
			).toBe(stored);
			const reused = await client.callTool({
				name: 'start_session',
				arguments: {
					project: project.id,
					notebook: notebook.id,
					compute_profile: 'large',
					wait_seconds: 0,
				},
			});
			expect(reused).toMatchObject({
				structuredContent: { session_id: session.session_id, reused: true },
			});
			expect(
				(await deps.services.sessions.getSession(project.id, session.session_id)).compute_profile,
			).toBe(expected);
		},
	);

	it.each([
		{ tool: 'create_notebook', override: 'editors', profile: 'missing', code: 'BAD_REQUEST' },
		{ tool: 'create_notebook', override: 'none', profile: 'large', code: 'FORBIDDEN' },
		{ tool: 'start_session', override: 'editors', profile: 'missing', code: 'BAD_REQUEST' },
		{ tool: 'start_session', override: 'none', profile: 'large', code: 'FORBIDDEN' },
	] as const)(
		'rejects $tool with $profile and override=$override',
		async ({ tool, override, profile, code }) => {
			const { deps, project, client } = await profileSetup(override);
			const notebook =
				tool === 'start_session'
					? await deps.services.notebooks.createNotebook(
							project.id,
							{
								title: 'Notebook',
								description: '',
								code: '',
							},
							USER_ID,
						)
					: undefined;
			const response = await client.callTool({
				name: tool,
				arguments:
					tool === 'create_notebook'
						? {
								project: project.id,
								title: 'Invalid',
								code: '',
								compute_profile: profile,
								launch: true,
							}
						: {
								project: project.id,
								notebook: notebook?.id,
								compute_profile: profile,
								wait_seconds: 0,
							},
			});
			expect(response).toMatchObject({ isError: true, structuredContent: { code } });
			expect(await deps.services.sessions.listActiveByProject(project.id)).toEqual([]);
			if (!notebook) expect(await deps.services.notebooks.listNotebooks(project.id)).toEqual([]);
		},
	);

	it('rejects named overrides for shared apps', async () => {
		const { deps, project, client } = await profileSetup();
		const notebook = await deps.services.notebooks.createNotebook(
			project.id,
			{
				title: 'Notebook',
				description: '',
				code: '',
			},
			USER_ID,
		);
		const response = await client.callTool({
			name: 'start_session',
			arguments: {
				project: project.id,
				notebook: notebook.id,
				mode: 'app',
				compute_profile: 'large',
				wait_seconds: 0,
			},
		});
		expect(response).toMatchObject({ isError: true, structuredContent: { code: 'FORBIDDEN' } });
		expect(await deps.services.sessions.listActiveByProject(project.id)).toEqual([]);
	});
});
