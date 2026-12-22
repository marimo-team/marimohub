import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { UIMessageChunk } from 'ai';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import {
	composeAuthenticators,
	MAX_INTEGRATIONS_PER_SCOPE,
	ProjectId,
	AesGcmSecretCodec,
	defaultRegistry,
	OrgIntegrationsStore,
	ProjectIntegrationsStore,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import {
	contextVersion,
	CHAT_LIMITS,
	ConversationService,
	ChatPermissionStore,
} from '@marimo-hub/core/chat';
import type { PermissionDecision, TurnCheckpoint, TurnContext } from '@marimo-hub/core/chat';
import type { SearchIndexer, SearchService } from '@marimo-hub/core/search';
import type { ApiDeps, ResolvedApiDeps } from '../context';
import { withRequestMemo } from '../requestMemo';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	makeTestWif,
} from '../testing';
import { chatAi, chatModel, chatRepository, textStream, toolCallStream } from '../testing/chat';
import type { ChatRuntime } from './runtime';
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
	{ signal = new AbortController().signal, skillToolCount = 0 } = {},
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
	const conversations = new ConversationService(bucket);
	const { id: cid } = await conversations.create(project.id, ACTOR);
	const warnings = await tools.discoverExternal(turn.stopSignal, skillToolCount, cid);
	const built = tools.buildTools({
		turn,
		conversationId: cid,
		canPrompt,
		signal,
		emit: (chunk) => chunks.push(chunk),
	});
	const call = (name: string, input: Record<string, unknown>) =>
		built[name].execute(input, `call-${name}`) as Promise<Record<string, unknown>>;
	const grant = (scope: string) =>
		new ChatPermissionStore(api.deps.bucket).grant(project.id, ACTOR, {
			kind: 'tool',
			scope_key: scope,
			scope_label: scope,
			action: scope,
		});
	return {
		conversations,
		cid,
		api,
		tools,
		built,
		call,
		checkpoints,
		chunks,
		project,
		warnings,
		grant,
	};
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

const approvedUrl = 'https://approved.example/mcp';
const queuedUrl = 'https://queued.example/mcp';
const fullToolList = Array.from({ length: 64 }, (_, i) => `t${i}`);

function remoteTools(names = fullToolList) {
	return names.map((name) => ({ name, inputSchema: { type: 'object' } }));
}

function advertisedTools(servers: { name: string; tools: string[] }[]) {
	return servers.flatMap((server) => server.tools.map((tool) => `mcp__${server.name}__${tool}`));
}

async function catalogFixture(
	runtime?: ChatRuntime,
	model = chatModel(textStream('Done'), textStream('Done')),
) {
	const bucket = await createInitializedBucket();
	const integrations = new ProjectIntegrationsStore({ bucket, registry: defaultRegistry() });
	const deps = {
		...chatAi(model, runtime ? { languageModelFor: undefined, chatRuntime: runtime } : {}),
		integrations,
		sourceControl: chatRepository().sourceControl,
		policy: { chatMcpEndpoints: [approvedUrl, queuedUrl] },
	};
	const {
		request,
		deps: { services },
	} = createTestApi({ bucket, deps });
	const project = await expectOk(
		await request('POST', '/projects', { name: 'Tools', description: '' }),
		'projects.create',
		201,
	);
	const pid = ProjectId.parse(project.id);
	const base = `/projects/${pid}`;
	const path = `${base}/chat-mcp-servers`;
	const addServer = (name: string, tool: string | string[] = 'search', endpoint = approvedUrl) =>
		integrations.create(
			pid,
			{
				name,
				kind: 'mcp_server',
				config: { url: endpoint, allowed_tools: [tool].flat().map((name) => ({ name })) },
			},
			ACTOR,
		);
	const tokenApi = () =>
		createTestApi({
			bucket,
			deps: {
				...deps,
				services,
				authenticator: composeAuthenticators(services.tokens, { authenticate: async () => null }),
			},
		});
	const create = async (body: object = {}) =>
		(await expectOk(await request('POST', `${base}/conversations`, body), 'conversations.create'))
			.conversation.id;
	return {
		request,
		tokenApi,
		tokens: services.tokens,
		bucket,
		integrations,
		model,
		pid,
		base,
		path,
		addServer,
		create,
	};
}

describe('chat tool session', () => {
	afterEach(() => vi.restoreAllMocks());

	it('scopes HTTP discovery and model tools to one conversation without changing project integrations', async () => {
		const { request, base, path, model, addServer, create } = await catalogFixture();
		const server = await addServer('research', 'lookup');
		await addServer('blocked', 'lookup', 'https://restricted.example/mcp');
		const remote = mockRemote(
			() => ({
				tools: ['lookup', 'unlisted'].map((name) => ({
					name,
					description: 'secret://private',
					inputSchema: { type: 'object' },
				})),
			}),
			vi.fn(),
		);
		const cid = await create({ context: { excluded_mcp_servers: [server.id] } });
		const other = await create();
		const list = async (id: string) =>
			expectOk(await request('GET', `${path}?cid=${id}`), 'conversations.listMcpServers');
		const scoped = await list(cid);
		expect(scoped.servers).toContainEqual(
			expect.objectContaining({ name: 'research', excluded: true, tools: [] }),
		);
		const send = async (id: string) =>
			expectOk(
				await request('POST', `${base}/conversations/${id}/messages`, { content: 'Help' }),
				'conversations.send',
			);
		await send(cid);
		expect(remote).not.toHaveBeenCalled();
		const adjacent = await list(other);
		expect(adjacent.can_create).toBe(true);
		expect(adjacent.servers).toContainEqual(
			expect.objectContaining({ name: 'research', can_manage: true, tools: ['lookup'] }),
		);
		expect(adjacent.servers).toContainEqual(
			expect.objectContaining({ name: 'blocked', tools: [], issue: expect.any(String) }),
		);
		expect(JSON.stringify(adjacent)).not.toMatch(/example|secret|private|unlisted/);
		await send(other);
		expect(
			model.doStreamCalls.map((call) =>
				call.tools?.filter((t) => t.name.startsWith('mcp__')).map((t) => t.name),
			),
		).toEqual([[], ['mcp__research__lookup']]);
		await expectOk(
			await request('PATCH', `${base}/conversations/${cid}`, {
				context_version: await contextVersion({ excluded_mcp_servers: [server.id] }),
				context: { excluded_mcp_servers: [] },
			}),
			'conversations.update',
		);
		expect((await list(cid)).servers).toEqual(adjacent.servers);
	});

	it('shares the turn budget across rejected repository reads, bundle reads and skill updates', async () => {
		const run = vi.fn<ChatRuntime['run']>();
		const { request, pid, base, create, integrations } = await catalogFixture({
			capabilities: new Set(['skills', 'repositories']),
			run,
		});
		const path = 'references/rules.md';
		await integrations.create(
			pid,
			{
				name: 'guide',
				kind: 'agent_context',
				config: {
					allow_skill_updates_from_chat: true,
					skills: [
						{
							name: 'guide',
							content: 'See rules',
							files: [{ path, base64: btoa('Private rules') }],
						},
					],
				},
			},
			ACTOR,
		);
		const cid = await create({ context: { repositories: [chatRepository().addRepository] } });
		const results: unknown[] = [];
		run.mockImplementation(async ({ tools, budgets }, host) => {
			for (let i = 0; i < budgets.maxToolCalls - 1; i++)
				await tools.read_repository_file.execute({ index: -1, path: 'bad' }, String(i));
			results.push(await tools.load_agent_skill.execute({ name: 'guide', path }, 'reference'));
			results.push(await tools.propose_skill_update.execute({}, 'update'));
			results.push(await tools.draft_skill.execute({}, 'draft'));
			results.push(await tools.read_repository_file.execute({ index: 0, path: 'app.py' }, 'file'));
			results.push(
				await tools.list_repository_files.execute({ index: 0, path: '', page: 1 }, 'list'),
			);
			host.emit({ type: 'text-start', id: 'end' });
			host.emit({ type: 'text-delta', id: 'end', delta: 'Done' });
			host.emit({ type: 'text-end', id: 'end' });
			return { type: 'complete' };
		});
		const stream = await request('POST', `${base}/conversations/${cid}/stream`, {
			content: 'Inspect',
		});
		expect(await stream.text()).not.toContain('Private rules');
		const limit = { code: 'TOOL_LIMIT' };
		expect(results).toMatchObject(['Private rules', limit, limit, limit, limit]);
	});

	it('rebalances a full MCP catalog after changing pins, exclusions and skill opt-in', async () => {
		const { pin, addRepository } = chatRepository();
		const { request, base, path, model, addServer, create, pid, integrations } =
			await catalogFixture();
		const config = {
			instructions: 'Keep the shared context.',
			skills: [{ name: 'metrics', content: 'Use net revenue.' }],
			allow_skill_updates_from_chat: true,
		};
		const guides = await integrations.create(
			pid,
			{ name: 'guides', kind: 'agent_context', config },
			ACTOR,
		);
		const first = await addServer('a', fullToolList);
		for (const name of ['b', 'c']) await addServer(name, fullToolList);
		mockRemote(
			({ cursor }) => ({
				tools: remoteTools(cursor ? fullToolList.slice(32) : fullToolList.slice(0, 32)),
				nextCursor: cursor ? undefined : 'second',
			}),
			vi.fn(),
		);
		const cid = await create({ context: { repositories: [addRepository] } });
		const conversation = `${base}/conversations/${cid}`;
		for (const pinned of [true, false]) {
			if (!pinned) {
				await integrations.update(
					pid,
					guides.id,
					{ config: { ...config, allow_skill_updates_from_chat: false } },
					ACTOR,
				);
				await expectOk(
					await request('PATCH', conversation, {
						context_version: await contextVersion({ repositories: [pin] }),
						context: { excluded_mcp_servers: [first.id] },
					}),
					'conversations.update',
				);
				await expectOk(
					await request('PATCH', conversation, {
						context_version: await contextVersion({
							repositories: [pin],
							excluded_mcp_servers: [first.id],
						}),
						context: { repositories: [] },
					}),
					'conversations.update',
				);
			}
			const { servers } = await expectOk(
				await request('GET', `${path}?cid=${cid}`),
				'conversations.listMcpServers',
			);
			const advertised = advertisedTools(servers);
			const stream = await request('POST', `${conversation}/stream`, { content: 'Help' });
			expect(stream.status).toBe(200);
			await stream.text();
			const names = model.doStreamCalls.at(-1)!.tools!.map((t) => t.name);
			expect(names).toHaveLength(128);
			expect(new Set(names).size).toBe(128);
			expect(names).toEqual(
				expect.arrayContaining(['load_chat_attachment', 'load_agent_skill', 'draft_skill']),
			);
			expect(names.includes('propose_skill_update')).toBe(pinned);
			expect(names.some((name) => name.startsWith('mcp__a__'))).toBe(pinned);
			expect(names.some((name) => name.startsWith('mcp__c__'))).toBe(!pinned);
			expect(names.includes('list_repository_files')).toBe(pinned);
			expect(names.includes('read_repository_file')).toBe(pinned);
			expect(advertised.toSorted()).toEqual(
				names.filter((name) => name.startsWith('mcp__')).toSorted(),
			);
		}
	});

	it('redacts exclusions across reads and writes without changing the authoritative context version', async () => {
		const { request, tokenApi, tokens, pid, base, addServer, create } = await catalogFixture();
		const server = await addServer('research');
		const excluded_mcp_servers = [server.id];
		const cid = await create({ context: { excluded_mcp_servers } });
		const url = `${base}/conversations/${cid}`;
		const { token } = await tokens.create(
			{ name: 'limited', grant: { actions: ['project.read'], projects: [pid] } },
			ACTOR,
		);
		const headers = { authorization: `Bearer ${token}` };
		const limited = tokenApi();
		const original = await expectOk(await request('GET', url), 'conversations.get');
		expect(original.conversation.context.excluded_mcp_servers).toEqual(excluded_mcp_servers);
		for (const response of [
			await limited.request('GET', url, undefined, headers),
			await limited.request('PATCH', url, { context: { working_notebook: null } }, headers),
			await limited.request('POST', `${url}/messages`, { content: 'Hello' }, headers),
			await limited.request('POST', `${url}/continuation/dismiss`, undefined, headers),
		]) {
			const { conversation } = await expectOk(response, 'conversations.get');
			expect(conversation.context).not.toHaveProperty('excluded_mcp_servers');
			expect(JSON.stringify(conversation)).not.toContain(server.id);
			expect(conversation.context_version).toBe(original.conversation.context_version);
		}
		const saved = await expectOk(await request('GET', url), 'conversations.get');
		expect(saved.conversation.context).toEqual(original.conversation.context);
		await expectError(
			await limited.request(
				'POST',
				`${base}/conversations`,
				{ context: { excluded_mcp_servers } },
				headers,
			),
			403,
		);
	});

	it('requires current integration read access and hides management actions from readers', async () => {
		const { tokenApi, tokens, integrations, pid, base, path, addServer, create } =
			await catalogFixture();
		const server = await addServer('research');
		const cid = await create();
		mockRemote(() => ({ tools: [] }), vi.fn());
		const limited = tokenApi();
		for (const read of [false, true]) {
			const { token, record } = await tokens.create(
				{
					name: read ? 'reader' : 'restricted',
					grant: {
						actions: read ? ['project.read', 'integration.read'] : ['project.read'],
						projects: [pid],
					},
				},
				ACTOR,
			);
			const response = await limited.request('GET', path, undefined, {
				authorization: `Bearer ${token}`,
			});
			if (!read) {
				await expectError(response, 403);
				await expectError(
					await limited.request(
						'PATCH',
						`${base}/conversations/${cid}`,
						{
							context_version: await contextVersion({}),
							context: { excluded_mcp_servers: [server.id] },
						},
						{ authorization: `Bearer ${token}` },
					),
					403,
				);
			} else {
				const result = await expectOk(response, 'conversations.listMcpServers');
				expect(result.can_create).toBe(false);
				expect(result.servers.every((s) => !s.can_manage)).toBe(true);
				const scan = integrations.listChatServers.bind(integrations);
				vi.spyOn(integrations, 'listChatServers').mockImplementationOnce(async (project) => {
					const servers = await scan(project);
					await tokens.revoke(ACTOR, record.id);
					return servers;
				});
				await expectError(
					await limited.request('GET', path, undefined, { authorization: `Bearer ${token}` }),
					403,
				);
			}
		}
	});

	it.each(['queued', 'opening'] as const)(
		'does not contact an MCP server excluded while %s',
		async (stage) => {
			const { request, integrations, pid, path, base, addServer, create } = await catalogFixture();
			const cid = await create();
			if (stage === 'queued') for (let i = 0; i < 4; i++) await addServer(`first-${i}`);
			const last = await addServer('last', 'search', queuedUrl);
			const servers = await integrations.listChatServers(pid);
			const target = servers.find((server) => server.id === last.id)!;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const open = target.open;
			const opening = vi.spyOn(target, 'open').mockImplementation(async (endpoints) => {
				const config = await open(endpoints);
				if (stage === 'opening') {
					entered.resolve();
					await release.promise;
				}
				return config;
			});
			vi.spyOn(integrations, 'listChatServers').mockResolvedValueOnce(servers);
			let waiting = 0;
			const remote = mockRemote(async () => {
				if (++waiting === 4) entered.resolve();
				await release.promise;
				return { tools: [{ name: 'search', inputSchema: { type: 'object' } }] };
			}, vi.fn());
			const pending = request('GET', `${path}?cid=${cid}`);
			await entered.promise;
			try {
				await expectOk(
					await request('PATCH', `${base}/conversations/${cid}`, {
						context_version: await contextVersion({}),
						context: { excluded_mcp_servers: [last.id] },
					}),
					'conversations.update',
				);
			} finally {
				release.resolve();
			}
			const result = await expectOk(await pending, 'conversations.listMcpServers');
			expect(result.servers.at(-1)).toMatchObject({ excluded: true, tools: [] });
			expect(remote.mock.calls.map(([url]) => String(url))).not.toContain(queuedUrl);
			expect(opening).toHaveBeenCalledTimes(stage === 'queued' ? 0 : 1);
		},
	);

	it.each(['no skills', 'opted out', 'reader token', 'review enabled', 'pinned review'] as const)(
		'matches new and saved MCP catalogs to the 128-tool streaming limit with %s',
		async (mode) => {
			const bundled = mode !== 'no skills';
			const canDraft = mode !== 'reader token';
			const pinned = mode === 'pinned review';
			const writable = mode === 'review enabled' || pinned;
			const reference = { name: 'forecast', path: 'references/metrics.md' };
			const model = chatModel(
				...(bundled ? [toolCallStream('load_agent_skill', reference)] : []),
				...(pinned
					? [
							toolCallStream('draft_skill', {
								name: 'analyze-variance',
								description: 'Summarize deviations',
								steps: ['Compare totals.'],
							}),
						]
					: []),
				textStream('Done'),
				textStream('Follow-up'),
			);
			const fixture = await catalogFixture(undefined, model);
			const { path, base, pid, integrations, addServer, create } = fixture;
			let request = fixture.request;
			if (mode === 'reader token') {
				const api = fixture.tokenApi();
				const { token } = await fixture.tokens.create(
					{
						name: 'reader',
						grant: { actions: ['project.read', 'integration.read'], projects: [pid] },
					},
					ACTOR,
				);
				request = (method, path, body) =>
					api.request(method, path, body, { authorization: `Bearer ${token}` });
			}
			if (bundled)
				await integrations.create(
					pid,
					{
						kind: 'agent_context',
						name: 'guides',
						config: {
							allow_skill_updates_from_chat: mode !== 'opted out',
							skills: [
								{
									name: reference.name,
									content: 'Read references/metrics.md',
									files: [{ path: reference.path, base64: btoa('Revenue after refunds') }],
								},
							],
						},
					},
					ACTOR,
				);
			for (const name of ['a', 'b']) await addServer(name, fullToolList);
			mockRemote(() => ({ tools: remoteTools() }), vi.fn());
			const excluded = pinned ? await addServer('hidden', fullToolList) : undefined;
			const cid = await create(
				pinned
					? {
							context: {
								repositories: [chatRepository().addRepository],
								excluded_mcp_servers: [excluded!.id],
							},
						}
					: {},
			);
			const browse = async (suffix: string) => {
				const result = await expectOk(
					await request('GET', path + suffix),
					'conversations.listMcpServers',
				);
				return advertisedTools(result.servers);
			};
			const fresh = await browse('');
			const saved = await browse(`?cid=${cid}`);
			const conversation = `${base}/conversations/${cid}`;
			const stream = await request('POST', `${conversation}/stream`, { content: 'Help' });
			expect(stream.status).toBe(200);
			const chunks = await stream.text();
			if (pinned) expect(chunks).toContain('analyze-variance');
			if (bundled)
				expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain('Revenue after refunds');
			for (const call of model.doStreamCalls) {
				const tools = call.tools!.map((tool) => tool.name);
				expect(tools).toHaveLength(128);
				expect(tools).toContain('load_chat_attachment');
				expect(tools.includes('load_agent_skill')).toBe(bundled);
				expect(tools.includes('draft_skill')).toBe(canDraft);
				expect(tools.includes('propose_skill_update')).toBe(writable);
				const external = tools.filter((name) => name.startsWith('mcp__'));
				expect(tools.includes('read_repository_file')).toBe(pinned);
				expect(tools.includes('list_repository_files')).toBe(pinned);
				expect(external.some((name) => name.startsWith('mcp__hidden__'))).toBe(false);
				if (pinned) expect(fresh).toHaveLength(external.length + 2);
				else expect(fresh).toEqual(external);
				expect(saved).toEqual(external);
			}
			await expectOk(
				await request('POST', `${conversation}/messages`, { content: 'Follow up' }),
				'conversations.send',
			);
			const tools = model.doStreamCalls.at(-1)!.tools!.map((tool) => tool.name);
			expect(tools).toHaveLength(128);
			expect(tools).not.toContain('draft_skill');
			expect(tools).not.toContain('propose_skill_update');
			expect(tools.filter((name) => name.startsWith('mcp__'))).toHaveLength(
				saved.length + Number(writable) + Number(canDraft),
			);
		},
	);

	it('retains disabled and shadowed exclusions when reclaiming space at the two-scope limit', async () => {
		const { bucket, request, base, pid, addServer, integrations, create } = await catalogFixture();
		const org = new OrgIntegrationsStore({ bucket, registry: defaultRegistry() });
		const inherited = await org.create(
			{ kind: 'mcp_server', name: 'reports', config: { url: approvedUrl } },
			ACTOR,
		);
		const deleted = await addServer('old');
		const disabled = await addServer('reports');
		const next = await addServer('new');
		const cid = await create();
		const service = new ConversationService(bucket);
		const ids: string[] = [inherited.id, disabled.id, deleted.id];
		while (ids.length < 2 * MAX_INTEGRATIONS_PER_SCOPE)
			ids.push(`intg-${String(ids.length).padStart(16, '0')}`);
		await expectError(
			await request('POST', `${base}/conversations`, {
				context: { excluded_mcp_servers: [...ids, next.id] },
			}),
			422,
		);
		await service.updateContext(
			pid,
			ACTOR,
			cid,
			{ excluded_mcp_servers: ids },
			await contextVersion({}),
		);
		expect((await service.get(pid, ACTOR, cid)).excluded_mcp_servers).toEqual(ids);
		await integrations.delete(pid, deleted.id);
		await integrations.update(pid, disabled.id, { enabled: false }, ACTOR);
		const exclude = async () =>
			request('PATCH', `${base}/conversations/${cid}`, {
				context_version: await contextVersion({ excluded_mcp_servers: ids }),
				context: { excluded_mcp_servers: [...ids, next.id] },
			});
		vi.spyOn(integrations, 'list').mockRejectedValueOnce(new Error('scan failed'));
		await expectError(await exclude(), 500);
		expect((await service.get(pid, ACTOR, cid)).excluded_mcp_servers).toEqual(ids);
		const { conversation } = await expectOk(await exclude(), 'conversations.update');
		expect(conversation.context.excluded_mcp_servers).toEqual([inherited.id, disabled.id, next.id]);
	});

	it('applies the server cap after exclusions and hides private lookup failures', async () => {
		const { request, integrations, path, addServer, create } = await catalogFixture();
		for (let i = 0; i < 17; i++) await addServer(`server-${String(i).padStart(2, '0')}`);
		const list = vi.fn(() => ({ tools: [{ name: 'search', inputSchema: { type: 'object' } }] }));
		mockRemote(list, vi.fn());
		const response = await request('GET', path);
		expect(response.headers.get('cache-control')).toBe('private, no-store');
		const { servers } = await expectOk(response, 'conversations.listMcpServers');
		expect(list).toHaveBeenCalledTimes(16);
		expect(servers.at(-1)).toMatchObject({ tools: [], issue: 'Server limit reached.' });
		const cid = await create({ context: { excluded_mcp_servers: [servers[0].id] } });
		const scoped = await expectOk(
			await request('GET', `${path}?cid=${cid}`),
			'conversations.listMcpServers',
		);
		expect(scoped.servers[0]).toMatchObject({ tools: [], excluded: true });
		expect(scoped.servers.at(-1)).toMatchObject({ tools: ['search'], issue: null });
		expect(list).toHaveBeenCalledTimes(32);
		await expectError(await request('GET', `${path}?cid=00000000000000000000000000`), 404);
		expect(list).toHaveBeenCalledTimes(32);
		vi.spyOn(integrations, 'listChatServers').mockRejectedValueOnce(
			new Error('secret://private-config'),
		);
		const error = await expectError(await request('GET', path), 503);
		expect(JSON.stringify(error)).not.toContain('private-config');
	});

	it.each(['exclude', 'disable', 'no support'] as const)(
		'filters custom runtime discovery when settings change (%s)',
		async (change) => {
			const seen: string[] = [];
			const { request, integrations, pid, base, addServer, create } = await catalogFixture({
				capabilities: new Set(change === 'no support' ? [] : ['externalTools']),
				async run({ tools }, host) {
					seen.push(...Object.keys(tools).filter((key) => tools[key].source === 'external'));
					host.emit({ type: 'text-start', id: 't' });
					host.emit({ type: 'text-delta', id: 't', delta: 'Done' });
					host.emit({ type: 'text-end', id: 't' });
					return { type: 'complete' };
				},
			});
			const server = await addServer('catalog');
			const cid = await create();
			const path = `${base}/conversations/${cid}`;
			const list = vi.fn(async () => {
				if (change === 'exclude')
					await expectOk(
						await request('PATCH', path, {
							context_version: await contextVersion({}),
							context: { excluded_mcp_servers: [server.id] },
						}),
						'conversations.update',
					);
				if (change === 'disable')
					await integrations.update(pid, server.id, { enabled: false }, ACTOR);
				return { tools: [{ name: 'search', inputSchema: { type: 'object' } }] };
			});
			mockRemote(list, vi.fn());
			const send = () => request('POST', `${path}/messages`, { content: 'Help' });
			await expectOk(await send(), 'conversations.send');
			expect(list).toHaveBeenCalledTimes(change === 'no support' ? 0 : 1);
			expect(seen).toEqual([]);
			const result = await expectOk(
				await request('GET', `${base}/chat-mcp-servers?cid=${cid}`),
				'conversations.listMcpServers',
			);
			expect(result.servers.flatMap((s) => s.tools)).toEqual([]);
			if (change === 'no support') expect(result.servers[0].issue).toMatch(/runtime/);
			if (change === 'exclude') expect(result.servers[0].excluded).toBe(true);
			expect(list).toHaveBeenCalledTimes(change === 'no support' ? 0 : 1);
		},
	);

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

	it.each([0, 1, 2, 3])(
		'caps the combined catalog and reports omitted tools with %i skill tools',
		async (skillToolCount) => {
			const url = 'https://tools.example/mcp';
			const options = { bucket: await createInitializedBucket(), registry: defaultRegistry() };
			const org = new OrgIntegrationsStore(options);
			const allowed = fullToolList.map((name) => ({ name }));
			for (const name of ['a', 'b']) {
				await org.create(
					{ kind: 'mcp_server', name, config: { url, allowed_tools: allowed } },
					ACTOR,
				);
			}
			mockRemote(() => ({ tools: remoteTools() }), vi.fn());
			const env = await session(
				{
					integrations: new ProjectIntegrationsStore(options),
					policy: { chatMcpEndpoints: [url] },
				},
				undefined,
				false,
				{ skillToolCount },
			);
			const names = Object.keys(env.built);
			expect(names).toContain('list_catalog');
			expect(names.length + skillToolCount).toBe(128);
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
		await env.conversations.updateContext(
			env.project.id,
			ACTOR,
			env.cid,
			{ excluded_mcp_servers: [created.id] },
			await contextVersion({}),
		);
		await expect(env.call(name, args)).rejects.toThrow('Nothing changed');
		expect(mint).not.toHaveBeenCalled();
		expect(dispatched).not.toHaveBeenCalled();
		await env.conversations.updateContext(
			env.project.id,
			ACTOR,
			env.cid,
			{ excluded_mcp_servers: [] },
			await contextVersion({ excluded_mcp_servers: [created.id] }),
		);
		expect(await env.call(name, args)).toEqual({ content: ['found'] });
		expect(env.tools.state.calls).toBe(2);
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
				expect(permissionBroker.decide(permissionKey(env.project.id, env.cid, id), decision)).toBe(
					true,
				);
				return pending;
			}
			return {
				...env,
				exclude: async () =>
					env.conversations.updateContext(
						env.project.id,
						ACTOR,
						env.cid,
						{ excluded_mcp_servers: [server.id] },
						await contextVersion({}),
					),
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

		it.each(['excluded', 'disabled'])(
			'does not remember a pending approval when the server is %s',
			async (change) => {
				const dispatch = vi.fn();
				const env = await publisher(() => ({ tools: [draft] }), dispatch, { canPrompt: true });
				const result = env.call(name, {});
				await vi.waitFor(() =>
					expect(env.chunks[0]).toMatchObject({
						type: 'data-permission',
						data: { status: 'open' },
					}),
				);
				const { id } = z.object({ id: z.string() }).parse(env.chunks[0]);
				if (change === 'excluded') await env.exclude();
				else await env.setEnabled(false);
				expect(permissionBroker.decide(permissionKey(env.project.id, env.cid, id), 'always')).toBe(
					true,
				);
				await expect(result).resolves.toMatchObject({ permission: 'unavailable' });
				expect(
					await new ChatPermissionStore(env.api.deps.bucket).list(env.project.id, ACTOR),
				).toEqual([]);
				expect(dispatch).not.toHaveBeenCalled();
				expect(env.chunks.at(-1)).toMatchObject({ data: { status: 'unavailable' } });
			},
		);

		it.each(['cancelled', 'disabled', 'excluded'])(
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
					if (change === 'excluded') await env.exclude();
					else await env.setEnabled(false);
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

		it.each([
			'integration disabled',
			'integration re-enabled',
			'project deleted',
			'excluded',
			'grant revoked',
		] as const)(
			'stops before dispatch if access changes during re-discovery: %s',
			async (change) => {
				const list = vi.fn().mockResolvedValue({ tools: [draft] });
				const dispatch = vi.fn().mockResolvedValue({ content: [] });
				const env = await publisher(list, dispatch);
				await env.grant();
				list.mockImplementationOnce(async () => {
					if (change === 'grant revoked') {
						const store = new ChatPermissionStore(env.api.deps.bucket);
						const [grant] = await store.list(env.project.id, ACTOR);
						await store.revoke(env.project.id, ACTOR, grant.id);
					} else if (change === 'excluded') await env.exclude();
					else if (change === 'project deleted')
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

		it('requires new consent on a fresh session after disabling and re-enabling the same server', async () => {
			const dispatch = vi.fn().mockResolvedValue({ content: [] });
			const env = await publisher(() => ({ tools: [draft] }), dispatch);
			await env.grant();
			await env.call(name, {});
			await env.setEnabled(false);
			await env.setEnabled(true);
			const next = await openToolSession(env.api.deps, principal, env.project, {
				method: 'POST',
				path: '/test',
				hostname: 'localhost',
				appBaseUrl: '',
			});
			onTestFinished(() => next.close());
			const signal = new AbortController().signal;
			await next.discoverExternal(signal, 0, env.cid);
			const built = next.buildTools({
				conversationId: env.cid,
				canPrompt: false,
				signal,
				emit: vi.fn(),
				turn: {
					assistantMessageId: 'b',
					stopSignal: signal,
					saveParts: vi.fn(),
					checkpoint: vi.fn(),
				},
			});
			expect(await built[name].execute({}, 'second')).toMatchObject({ permission: 'unavailable' });
			expect(dispatch).toHaveBeenCalledOnce();
		});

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
