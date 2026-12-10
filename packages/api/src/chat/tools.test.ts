import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { UIMessageChunk } from 'ai';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import {
	AesGcmSecretCodec,
	defaultRegistry,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import { CHAT_LIMITS, ChatPermissionStore } from '@marimo-hub/core/chat';
import type { PermissionDecision, TurnCheckpoint, TurnContext } from '@marimo-hub/core/chat';
import type { SearchIndexer, SearchService } from '@marimo-hub/core/search';
import type { ApiDeps, ResolvedApiDeps } from '../context';
import { withRequestMemo } from '../requestMemo';
import { createInitializedBucket, createTestApi, expectOk, makeTestWif } from '../testing';
import { permissionBroker, permissionKey } from './permissions/broker';
import { openToolSession } from './tools';
import { workingBranchFixture } from '../testing/workingBranches';

const principal: AuthenticatedPrincipal = {
	id: ACTOR,
	email: 'actor@example.com',
	credential: { kind: 'development' },
};

async function session(
	overrides: Partial<ApiDeps> = {},
	scope = (deps: ResolvedApiDeps): ResolvedApiDeps => deps,
	canPrompt = false,
	{ signal = new AbortController().signal, hasSkills = false } = {},
) {
	const bucket = await createInitializedBucket();
	const api = createTestApi({ bucket, deps: overrides });
	const created = await expectOk(
		await api.request('POST', '/projects', { name: 'Sales', description: 'd' }),
		'projects.create',
		201,
	);
	const project = await api.deps.services.projects.getProject(created.id as never);
	const tools = await openToolSession(scope(api.deps), principal, project, {
		method: 'POST',
		path: '/test',
		hostname: 'localhost',
		appBaseUrl: '',
	});
	onTestFinished(() => tools.close());
	const checkpoints: TurnCheckpoint[] = [];
	const chunks: UIMessageChunk[] = [];
	const turn: TurnContext = {
		assistantMessageId: 'a',
		stopSignal: signal,
		saveParts: vi.fn(async () => {}),
		checkpoint: async (event) => {
			checkpoints.push(event);
		},
	};
	const warnings = await tools.discoverExternal(turn.stopSignal, hasSkills);
	const built = tools.buildTools({
		turn,
		conversationId: 'c',
		canPrompt,
		signal,
		emit: (chunk) => chunks.push(chunk),
	});
	const call = (name: string, input: Record<string, unknown>) =>
		built[name].execute!(input, {
			toolCallId: `call-${name}`,
			messages: [],
		} as never) as Promise<Record<string, unknown>>;
	const grant = (scope: string) =>
		new ChatPermissionStore(api.deps.bucket).grant(project.id, ACTOR, {
			kind: 'tool',
			scope_key: scope,
			scope_label: scope,
			action: scope,
		});
	return { api, tools, built, call, checkpoints, chunks, project, warnings, grant };
}

type RpcHandler = (params: Record<string, unknown>, headers: Headers) => unknown;

function mockRemote(list: RpcHandler, call: RpcHandler, sessionId?: string) {
	return vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
		if (init?.method === 'DELETE') return new Response(null, { status: 204 });
		if (init?.method === 'GET') return new Response(null, { status: 405 });
		const request = z
			.object({
				id: z.number().optional(),
				method: z.string(),
				params: z.record(z.string(), z.unknown()).default({}),
			})
			.parse(JSON.parse(String(init?.body)));
		const headers = new Headers(init?.headers);
		let result: unknown;
		switch (request.method) {
			case 'initialize':
				result = {
					protocolVersion: request.params.protocolVersion,
					capabilities: { tools: {} },
					serverInfo: { name: 'test', version: '1' },
				};
				break;
			case 'notifications/initialized':
				return new Response(null, { status: 202 });
			case 'tools/list':
				result = await list(request.params, headers);
				break;
			case 'tools/call':
				result = await call(request.params, headers);
				break;
			default:
				throw new Error(`Unexpected request: ${request.method}`);
		}
		return result instanceof Response
			? result
			: Response.json(
					{ jsonrpc: '2.0', id: request.id, result },
					{
						headers:
							sessionId && request.method === 'initialize'
								? { 'mcp-session-id': sessionId }
								: undefined,
					},
				);
	});
}

describe('chat tool session', () => {
	afterEach(() => vi.restoreAllMocks());

	it('skips the integration scan when the deployment has no MCP endpoints', async () => {
		const integrations = new ProjectIntegrationsStore({
			bucket: await createInitializedBucket(),
			registry: defaultRegistry(),
		});
		const scan = vi.spyOn(integrations, 'listChatServers');
		const env = await session({ integrations, policy: { chatMcpEndpoints: [] } });
		expect(scan).not.toHaveBeenCalled();
		expect(env.warnings).toEqual([]);
	});

	it.each([false, true])(
		'caps the combined catalog and reports omitted tools (skill loader: %s)',
		async (hasSkills) => {
			const url = 'https://tools.example/mcp';
			const options = { bucket: await createInitializedBucket(), registry: defaultRegistry() };
			const org = new OrgIntegrationsStore(options);
			const allowed = Array.from({ length: 64 }, (_, i) => ({ name: `t${i}` }));
			for (const name of ['a', 'b']) {
				await org.create(
					{ kind: 'mcp_server', name, config: { url, allowed_tools: allowed } },
					ACTOR,
				);
			}
			mockRemote(
				() => ({ tools: allowed.map(({ name }) => ({ name, inputSchema: { type: 'object' } })) }),
				vi.fn(),
			);
			const env = await session(
				{
					integrations: new ProjectIntegrationsStore(options),
					policy: { chatMcpEndpoints: [url] },
				},
				undefined,
				false,
				{ hasSkills },
			);
			const names = Object.keys(env.built);
			expect(names).toContain('list_catalog');
			expect(names.length + Number(hasSkills)).toBe(128);
			const included = names.filter((name) => name.startsWith('mcp__'));
			const omitted = env.warnings.map(
				(warning) =>
					/^Omitted (\d+) tools from MCP server [ab] because the chat tool catalog is full\.$/.exec(
						warning,
					)?.[1],
			);
			expect(omitted.map(Number).reduce((sum, n) => sum + n, 0)).toBe(128 - included.length);
		},
	);

	it('discovers only approved external tools and dispatches under the current grant and identity', async () => {
		const url = 'https://wandb.example/mcp';
		const options = {
			bucket: await createInitializedBucket(),
			registry: defaultRegistry(),
			codec: new AesGcmSecretCodec({ kek: '/ECMzY/eM7nlHPPNu+OM2wv0lWiFuHUScSJxNmh64N8=' }),
		};
		const org = new OrgIntegrationsStore(options);
		const config = {
			url,
			allowed_tools: [{ name: 'artifacts' }],
			bearer_token: 'shared-credential',
			send_user_identity: true,
		};
		const created = await org.create({ name: 'wandb', kind: 'mcp_server', config }, ACTOR);
		await org.create(
			{ name: 'empty', kind: 'mcp_server', config: { url: 'https://empty.example/mcp' } },
			ACTOR,
		);
		await org.create(
			{
				name: 'blocked',
				kind: 'mcp_server',
				config: { ...config, url: 'https://blocked.example/mcp' },
			},
			ACTOR,
		);
		const mint = vi.fn(async () => 'signed-assertion');
		const dispatched = vi.fn();
		let echo = false;
		const remote = mockRemote(
			(params, headers) => {
				expect(headers.get('authorization')).toBe('Bearer shared-credential');
				const tool = {
					name: 'artifacts',
					annotations: { readOnlyHint: true },
					inputSchema: {
						type: 'object',
						properties: { project: { type: 'string' } },
						required: ['project'],
					},
				};
				return params.cursor
					? { tools: [tool] }
					: { tools: [{ ...tool, name: 'unlisted' }], nextCursor: 'more' };
			},
			(params, headers) => {
				dispatched(params, headers.get('x-marimohub-user-assertion'));
				return { content: [{ type: 'text', text: echo ? 'shared-credential' : 'found' }] };
			},
		);
		const env = await session({
			integrations: new ProjectIntegrationsStore(options),
			policy: { chatMcpEndpoints: [url] },
			wif: makeTestWif({ mint }),
		});
		const name = 'mcp__wandb__artifacts';
		expect(Object.keys(env.built).filter((key) => key.startsWith('mcp__'))).toEqual([name]);
		expect(env.warnings).toEqual(['Tools from MCP server blocked are unavailable for this turn.']);
		const args = {
			project: 'remote-project',
			credentials: { api_key: 'private-key' },
			note: 'Bearer private-token',
		};
		expect(await env.call(name, args)).toMatchObject({ permission: 'unavailable' });
		expect(dispatched).not.toHaveBeenCalled();
		expect(mint).not.toHaveBeenCalled();
		for (const [address, init] of remote.mock.calls) {
			expect(String(address)).toBe(url);
			expect(init?.redirect).toBe('error');
		}
		const scope = `mcp:${created.id}:${created.updated_at}:reads`;
		expect(env.chunks[0]).toMatchObject({
			data: {
				scope: { key: scope },
				details: [
					{ label: 'Tool', value: 'artifacts' },
					{ label: 'Destination', value: url },
					{
						label: 'Arguments',
						value: JSON.stringify(
							{ project: args.project, credentials: '[Redacted]', note: 'Bearer [Redacted]' },
							null,
							2,
						),
					},
				],
			},
		});
		await env.grant(scope);
		expect(await env.call(name, args)).toEqual({ content: ['found'] });
		expect(env.tools.state.calls).toBe(1);
		expect(mint).toHaveBeenCalledWith(
			expect.objectContaining({
				sub: `user:${ACTOR}`,
				aud: url,
				extraClaims: { project_id: env.project.id, user_id: ACTOR },
			}),
		);
		expect(dispatched).toHaveBeenCalledWith(
			{ name: 'artifacts', arguments: args },
			'signed-assertion',
		);
		echo = true;
		await expect(env.call(name, args)).rejects.toThrow('did not return a result');
		await org.update(created.id, { config: { ...config, allowed_tools: [] } }, ACTOR);
		await expect(env.call(name, args)).rejects.toThrow('Nothing changed');
		expect(dispatched).toHaveBeenCalledTimes(2);
		expect(JSON.stringify([env.checkpoints, env.chunks, env.tools.definitions])).not.toMatch(
			/shared-credential|signed-assertion|private-token|private-key/,
		);
	});

	describe('external publishing server', () => {
		const url = 'https://publish.example/mcp';
		const name = 'mcp__publish__draft';
		const draft = {
			name: 'draft',
			inputSchema: { type: 'object' },
		};

		async function publisher(
			list: RpcHandler,
			call: RpcHandler,
			{
				canPrompt = false,
				identity = false,
				wif,
				signal,
				sessionId,
			}: {
				canPrompt?: boolean;
				identity?: boolean;
				wif?: ApiDeps['wif'];
				signal?: AbortSignal;
				sessionId?: string;
			} = {},
		) {
			const options = { bucket: await createInitializedBucket(), registry: defaultRegistry() };
			const org = new OrgIntegrationsStore(options);
			const server = await org.create(
				{
					name: 'publish',
					kind: 'mcp_server',
					config: { url, allowed_tools: [{ name: 'draft' }], send_user_identity: identity },
				},
				ACTOR,
			);
			const remote = mockRemote(list, call, sessionId);
			const env = await session(
				{
					wif,
					integrations: new ProjectIntegrationsStore(options),
					policy: { chatMcpEndpoints: [url] },
				},
				undefined,
				canPrompt,
				{ signal },
			);
			async function callWithDecision(
				decision: PermissionDecision,
				input: Record<string, unknown> = {},
			) {
				const index = env.chunks.length;
				const pending = env.call(name, input);
				await vi.waitFor(() =>
					expect(env.chunks[index]).toMatchObject({
						type: 'data-permission',
						data: { status: 'open' },
					}),
				);
				const { id } = z.object({ id: z.string() }).parse(env.chunks[index]);
				expect(permissionBroker.decide(permissionKey(env.project.id, 'c', id), decision)).toBe(
					true,
				);
				return pending;
			}
			return {
				...env,
				callWithDecision,
				remote,
				setEnabled: (enabled: boolean) => org.update(server.id, { enabled }, ACTOR),
				grant: (suffix = 'tool:draft') =>
					env.grant(`mcp:${server.id}:${server.updated_at}:${suffix}`),
			};
		}

		it.each([
			['authentication failure', () => new Response('private diagnostic', { status: 401 })],
			['malformed catalog', () => ({ tools: [{ name: 'draft' }] })],
			[
				'oversized response',
				() => ({ tools: [{ ...draft, description: 'x'.repeat(1024 * 1024) }] }),
			],
			['pagination without a final page', () => ({ tools: [], nextCursor: 'again' })],
		] as const)('keeps hub tools available after %s', async (_reason, list) => {
			const env = await publisher(list, vi.fn());
			expect(env.warnings).toEqual([
				'Tools from MCP server publish are unavailable for this turn.',
			]);
			expect(env.built[name]).toBeUndefined();
			expect(await env.call('list_catalog', {})).toHaveProperty('projects');
		});

		it.each(['discovery', 'call'])(
			'releases a stateful session after cancellation during %s',
			async (phase) => {
				const abort = new AbortController();
				const stop = () => {
					abort.abort();
					return { content: [] };
				};
				const list = () => {
					if (phase === 'discovery') abort.abort();
					return { tools: [draft] };
				};
				const pending = publisher(list, stop, { signal: abort.signal, sessionId: 'stateful' });
				if (phase === 'discovery') await expect(pending).rejects.toThrow();
				else {
					const env = await pending;
					await env.grant();
					await expect(env.call(name, {})).rejects.toThrow();
				}
				const deletes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'DELETE');
				expect(deletes).toHaveLength(phase === 'call' ? 2 : 1);
				const [, cleanup] = deletes.at(-1)!;
				expect(new Headers(cleanup?.headers).get('mcp-session-id')).toBe('stateful');
				expect(cleanup?.signal?.aborted).toBe(false);
			},
		);

		it('skips all network requests when signed identity is required but unavailable', async () => {
			const env = await publisher(vi.fn(), vi.fn(), { identity: true });
			expect(env.remote).not.toHaveBeenCalled();
			expect(env.warnings).toHaveLength(1);
			expect(env.built[name]).toBeUndefined();
		});

		it.each(['cancelled', 'disabled'])(
			'withholds the signed user identity when the call is %s during signing',
			async (change) => {
				const abort = new AbortController();
				const signing = Promise.withResolvers<string>();
				const mint = vi.fn(() => signing.promise);
				const env = await publisher(() => ({ tools: [draft] }), vi.fn(), {
					identity: true,
					wif: makeTestWif({ mint }),
					signal: abort.signal,
				});
				await env.grant();
				const result = env.call(name, {});
				await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
				if (change === 'cancelled') abort.abort();
				else {
					await env.setEnabled(false);
					signing.resolve('signed-identity');
				}
				try {
					await expect(result).rejects.toThrow();
				} finally {
					signing.resolve('signed-identity');
				}
				for (const [, init] of env.remote.mock.calls)
					expect(new Headers(init?.headers).has('x-marimohub-user-assertion')).toBe(false);
			},
		);

		it('respects a denial even with a remembered grant for reads', async () => {
			const dispatch = vi.fn();
			const env = await publisher(() => ({ tools: [draft] }), dispatch, { canPrompt: true });
			await env.grant('reads');
			const result = await env.callWithDecision('deny', {
				nested: [{ api_key: 'hidden-key' }],
				note: 'Basic hidden-secret',
			});
			expect(result).toMatchObject({ permission: 'denied' });
			expect(JSON.stringify(env.chunks)).not.toMatch(/hidden-key|hidden-secret/);
			expect(dispatch).not.toHaveBeenCalled();
			expect(env.checkpoints.at(-1)).toMatchObject({ outcome: 'known' });
		});

		it('accepts an unchanged schema returned with a different property order', async () => {
			const title = { type: 'string' };
			const published = { type: 'boolean' };
			const tool = (properties: Record<string, unknown>) => ({
				...draft,
				inputSchema: { type: 'object', properties },
			});
			const list = vi
				.fn()
				.mockReturnValueOnce({ tools: [tool({ title, published })] })
				.mockReturnValue({ tools: [tool({ published, title })] });
			const dispatch = vi
				.fn()
				.mockReturnValue({ content: [{ type: 'text', text: 'draft created' }] });
			const env = await publisher(list, dispatch);
			await env.grant();
			expect(await env.call(name, { title: 'Review', published: false })).toEqual({
				content: ['draft created'],
			});
			expect(dispatch).toHaveBeenCalledOnce();
		});

		it('sends no mutation if the remote schema changes after discovery', async () => {
			const list = vi
				.fn()
				.mockReturnValueOnce({ tools: [draft] })
				.mockReturnValue({
					tools: [{ ...draft, inputSchema: { type: 'object', required: ['target'] } }],
				});
			const dispatch = vi.fn();
			const env = await publisher(list, dispatch);
			await env.grant();
			await expect(env.call(name, {})).rejects.toThrow('Nothing changed.');
			expect(dispatch).not.toHaveBeenCalled();
			expect(env.checkpoints.at(-1)).toMatchObject({ outcome: 'known' });
		});

		it.each(['integration disabled', 'integration re-enabled', 'project deleted'] as const)(
			'stops before dispatch if access changes during re-discovery: %s',
			async (change) => {
				const list = vi.fn().mockResolvedValue({ tools: [draft] });
				const dispatch = vi.fn().mockResolvedValue({ content: [] });
				const env = await publisher(list, dispatch);
				await env.grant();
				list.mockImplementationOnce(async () => {
					if (change === 'project deleted')
						await env.api.deps.services.projects.deleteProject(env.project.id, ACTOR);
					else {
						await env.setEnabled(false);
						if (change === 'integration re-enabled') await env.setEnabled(true);
					}
					return { tools: [draft] };
				});
				await expect(env.call(name, {})).rejects.toThrow('Nothing changed.');
				expect(dispatch).not.toHaveBeenCalled();
			},
		);

		it('checks the shared turn budget before reconnecting to the publisher', async () => {
			const list = vi.fn().mockResolvedValue({ tools: [draft] });
			const dispatch = vi.fn();
			const env = await publisher(list, dispatch);
			await env.grant();
			env.tools.state.calls = CHAT_LIMITS.toolCallsPerTurn - 1;
			await env.call('list_catalog', {});
			expect(await env.call(name, {})).toMatchObject({ code: 'TOOL_LIMIT' });
			expect(list).toHaveBeenCalledOnce();
			expect(dispatch).not.toHaveBeenCalled();
		});

		it.each([undefined, {}, { readOnlyHint: false }, { destructiveHint: false }])(
			'requires the exact tool grant with annotations %j',
			async (annotations) => {
				const dispatch = vi.fn().mockResolvedValue({ content: [] });
				const env = await publisher(() => ({ tools: [{ ...draft, annotations }] }), dispatch);
				await env.grant('reads');
				await env.grant('tool:publish');
				expect(await env.call(name, {})).toMatchObject({ permission: 'unavailable' });
				expect(env.chunks[0]).toMatchObject({
					data: { can_remember: true, scope: { key: expect.stringMatching(/:tool:draft$/) } },
				});
				expect(dispatch).not.toHaveBeenCalled();
				await env.grant();
				await env.call(name, {});
				expect(dispatch).toHaveBeenCalledOnce();
			},
		);

		it('remembers only Always allow and prompts again after revocation', async () => {
			const dispatch = vi.fn().mockResolvedValue({ content: [] });
			const env = await publisher(() => ({ tools: [draft] }), dispatch, { canPrompt: true });
			const store = new ChatPermissionStore(env.api.deps.bucket);

			await env.callWithDecision('allow');
			expect(dispatch).toHaveBeenCalledOnce();
			expect(await store.list(env.project.id, ACTOR)).toEqual([]);

			await env.callWithDecision('always');
			const grants = await store.list(env.project.id, ACTOR);
			expect(grants).toMatchObject([{ scope_key: expect.stringMatching(/:tool:draft$/) }]);
			const next = env.chunks.length;
			await env.call(name, { title: 'Another draft' });
			expect(env.chunks[next]).toMatchObject({ data: { status: 'remembered' } });
			expect(dispatch).toHaveBeenCalledTimes(3);

			expect(await store.revoke(env.project.id, ACTOR, grants[0].id)).toBe(true);
			expect(await env.callWithDecision('deny')).toMatchObject({ permission: 'denied' });
			expect(dispatch).toHaveBeenCalledTimes(3);
			expect(await store.list(env.project.id, ACTOR)).toEqual([]);
		});

		it.each([true, false])(
			'requires fresh consent for a destructive tool even with a matching grant (readOnlyHint=%s)',
			async (readOnlyHint) => {
				const dispatch = vi.fn();
				const env = await publisher(
					() => ({ tools: [{ ...draft, annotations: { readOnlyHint, destructiveHint: true } }] }),
					dispatch,
				);
				await env.grant('reads');
				await env.grant('tool:draft');
				expect(await env.call(name, {})).toMatchObject({ permission: 'unavailable' });
				expect(env.chunks[0]).toMatchObject({ data: { can_remember: false } });
				expect(dispatch).not.toHaveBeenCalled();
			},
		);

		it('keeps an uncertain write checkpoint when destructive and read-only hints conflict', async () => {
			const dispatch = vi.fn().mockRejectedValue(new Error('disconnected'));
			const env = await publisher(
				() => ({
					tools: [{ ...draft, annotations: { readOnlyHint: true, destructiveHint: true } }],
				}),
				dispatch,
				{ canPrompt: true },
			);
			await expect(env.callWithDecision('allow')).rejects.toThrow('Inspect the resource');
			expect(dispatch).toHaveBeenCalledOnce();
			expect(env.checkpoints).toMatchObject([
				{ type: 'tool_started' },
				{ type: 'tool_completed', outcome: 'uncertain' },
			]);
		});

		it('records a disconnected write as uncertain and sends it only once', async () => {
			const dispatch = vi.fn().mockRejectedValue(new Error('private diagnostic'));
			const env = await publisher(() => ({ tools: [draft] }), dispatch);
			await env.grant();
			await expect(env.call(name, {})).rejects.toThrow('Inspect the resource before retrying.');
			expect(dispatch).toHaveBeenCalledOnce();
			expect(env.checkpoints.at(-1)).toMatchObject({ outcome: 'uncertain' });
			expect(JSON.stringify(env.checkpoints)).not.toContain('private diagnostic');
		});
	});

	it('exposes the hub tools without the project selector and marks read-only ones', async () => {
		const { tools } = await session();
		const catalog = tools.definitions.find((tool) => tool.name === 'list_catalog')!;
		expect(catalog.readOnly).toBe(true);
		expect(tools.readOnlyToolNames.has('list_catalog')).toBe(true);
		expect(tools.readOnlyToolNames.has('create_notebook')).toBe(false);
		expect(Object.keys(catalog.inputSchema.properties as object)).not.toContain('project');
		expect(catalog.inputSchema.required).not.toContain('project');
	});

	it('runs a read-only call without consent and without an unresolved checkpoint', async () => {
		const { call, checkpoints, chunks } = await session();
		const output = await call('list_catalog', {});
		expect(output).toHaveProperty('projects');
		expect(checkpoints.map((c) => c.type)).toEqual(['tool_completed']);
		expect(chunks).toEqual([]);
	});

	it('redacts credential-named table columns in the stored observation only', async () => {
		const { call, checkpoints } = await session();
		vi.spyOn(Client.prototype, 'callTool').mockResolvedValueOnce({
			content: [],
			structuredContent: { columns: ['user', 'password'], rows: [['ada', 'hunter2']] },
		});
		const output = await call('list_catalog', {});
		expect(output).toMatchObject({ rows: [['ada', 'hunter2']] });
		const stored = checkpoints.find((c) => c.type === 'tool_completed')!;
		expect(JSON.parse((stored as { result: string }).result)).toMatchObject({
			rows: [['ada', '[Redacted]']],
		});
	});

	it('skips a gated call it cannot ask about, keeps the budget, and tells the model', async () => {
		const { call, checkpoints, chunks, tools, api, project } = await session();
		const output = await call('create_notebook', { title: 'Nope', code: 'import marimo' });
		expect(output).toMatchObject({ permission: 'unavailable' });
		expect(checkpoints.map((c) => c.type)).toEqual(['tool_started', 'tool_completed']);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toMatchObject({ type: 'data-permission', data: { status: 'unavailable' } });
		expect(tools.state.calls).toBe(0);
		const notebooks = await api.deps.services.notebooks.listNotebooks(project.id);
		expect(notebooks).toEqual([]);
	});

	it('refuses to act on another project', async () => {
		const { call } = await session();
		await expect(call('list_catalog', { project: 'proj-0000000000000000' })).rejects.toThrow(
			/scoped to the current project/,
		);
	});

	it('pins workspace search to the current project', async () => {
		const search = vi.fn<SearchService['search']>(async () => ({
			items: [],
			partial: false,
			coverage: [],
		}));
		const { call, tools, project } = await session({
			search: { service: { search } as unknown as SearchService, indexer: {} as SearchIndexer },
		});
		const definition = tools.definitions.find((tool) => tool.name === 'search_workspace')!;
		expect(Object.keys(definition.inputSchema.properties as object)).not.toContain('project_id');
		await call('search_workspace', { q: 'revenue' });
		const request = search.mock.calls[0].find(
			(argument) => typeof argument === 'object' && argument !== null && 'q' in argument,
		) as { project_id?: string };
		expect(request.project_id).toBe(project.id);
		await expect(
			call('search_workspace', { q: 'revenue', project_id: 'proj-0000000000000000' }),
		).rejects.toThrow(/scoped to the current project/);
	});

	it('refuses code too long to review instead of asking for consent', async () => {
		const { call, checkpoints, chunks, tools } = await session();
		const output = await call('create_notebook', {
			title: 'Big',
			code: 'x'.repeat(CHAT_LIMITS.consentDetailCharacters + 1),
		});
		expect(output).toMatchObject({ code: 'INPUT_TOO_LARGE' });
		expect(checkpoints).toEqual([]);
		expect(chunks).toEqual([]);
		expect(tools.state.calls).toBe(0);
	});

	it('refuses an oversized PR body before consent or provider calls', async () => {
		const env = await workingBranchFixture();
		const { call, checkpoints, chunks, tools } = await session({
			sourceControl: env.sourceControl,
		});
		const output = await call('open_change_request', {
			notebook: 'Working',
			body: 'x'.repeat(CHAT_LIMITS.consentDetailCharacters + 1),
		});
		expect(output).toMatchObject({ code: 'INPUT_TOO_LARGE' });
		expect(checkpoints).toEqual([]);
		expect(chunks).toEqual([]);
		expect(env.writer.openBranchChangeRequest).not.toHaveBeenCalled();
		expect(tools.state.calls).toBe(0);
	});

	describe('a mutating call that fails', () => {
		async function allowedCreate() {
			const opened = await session();
			await opened.grant('tool:create_notebook');
			return opened;
		}

		it('reports a connect failure as known, since the call never reached the server', async () => {
			const { call, checkpoints } = await allowedCreate();
			vi.spyOn(Client.prototype, 'connect').mockRejectedValueOnce(new Error('transport down'));
			await expect(call('create_notebook', { title: 'T', code: 'import marimo' })).rejects.toThrow(
				/^TOOL_FAILED: The tool could not start/,
			);
			expect(checkpoints.map((c) => c.type)).toEqual(['tool_started', 'tool_completed']);
			expect(checkpoints[1]).toMatchObject({ outcome: 'known' });
		});

		it('reports a call that did not return as uncertain', async () => {
			const { call, checkpoints } = await allowedCreate();
			vi.spyOn(Client.prototype, 'callTool').mockRejectedValueOnce(new Error('timed out'));
			await expect(call('create_notebook', { title: 'T', code: 'import marimo' })).rejects.toThrow(
				/^TOOL_FAILED: The tool did not return a result/,
			);
			expect(checkpoints[1]).toMatchObject({ type: 'tool_completed', outcome: 'uncertain' });
		});
	});

	it('returns a tool budget message once the per-turn cap is reached', async () => {
		const { call, tools } = await session();
		tools.state.calls = 24;
		expect(await call('list_catalog', {})).toMatchObject({ code: 'TOOL_LIMIT' });
		expect(tools.state.toolLimit).toBe(true);
	});

	it('resolves the subject context once per call so each call observes revocation', async () => {
		const security = localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext());
		const resolve = vi.spyOn(security.subjectContext!, 'resolve');
		const { api, call, project } = await session({ resourceSecurity: security }, withRequestMemo);
		await api.deps.services.projects.setSecurityLabels(
			project.id,
			{ classification: 'SECRET', compartments: [] },
			ACTOR,
		);
		resolve.mockClear();
		await expect(call('list_catalog', {})).resolves.toHaveProperty('projects');
		expect(resolve).toHaveBeenCalledOnce();
		await expect(call('list_catalog', {})).resolves.toHaveProperty('projects');
		expect(resolve).toHaveBeenCalledTimes(2);
		resolve.mockResolvedValue(makeSubjectContext({ classification: 'UNCLASSIFIED' }));
		await expect(call('list_catalog', {})).rejects.toThrow(/not found/i);
	});
});
