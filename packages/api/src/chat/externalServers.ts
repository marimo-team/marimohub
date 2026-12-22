import { UnavailableError } from '@marimo-hub/core/errors';
import { ConversationService } from '@marimo-hub/core/chat';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { sha256Hex } from '@marimo-hub/core/sha256';
import { deadlineSignal, mapWithConcurrency, Seconds, withAbortSignal } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, ProjectId, ChatMcpServer } from '@marimo-hub/core';
import { canonicalJson } from '@marimo-hub/core/canonical-json';
import type { ResolvedApiDeps } from '../context';
import type { ToolDefinition } from './tools';
import { createChatMcpClient, describeMcpTool } from './mcpClient';

const MAX_SERVERS = 16;
const MAX_PROVIDER_TOOLS = 128;

async function serverContext(
	deps: ResolvedApiDeps,
	pid: ProjectId,
	principal: AuthenticatedPrincipal,
	cid: string | undefined,
	signal?: AbortSignal,
) {
	if (!cid) return { excluded: new Set<string>(), hasRepositories: false };
	const chat = await withAbortSignal(
		new ConversationService(deps.bucket).get(pid, principal.id, cid),
		signal,
	);
	return {
		excluded: new Set(chat.excluded_mcp_servers),
		hasRepositories: (chat.repositories?.length ?? 0) > 0,
	};
}

async function openIncludedServer(
	deps: ResolvedApiDeps,
	server: ChatMcpServer,
	pid: ProjectId,
	principal: AuthenticatedPrincipal,
	cid: string | undefined,
	signal: AbortSignal,
) {
	const assertIncluded = async () => {
		if ((await serverContext(deps, pid, principal, cid, signal)).excluded.has(server.id))
			throw new Error('Server excluded');
	};
	// A queued server can be excluded before its worker starts or while secrets resolve.
	await assertIncluded();
	const config = await withAbortSignal(server.open(deps.policy?.chatMcpEndpoints ?? []), signal);
	await assertIncluded();
	return { config, assertIncluded };
}

export async function discoverChatServers(
	deps: ResolvedApiDeps,
	pid: ProjectId,
	principal: AuthenticatedPrincipal,
	signal: AbortSignal,
	existing: readonly ToolDefinition[],
	skillToolCount: number,
	options:
		| { mode: 'turn'; cid: string; hasRepositories: boolean }
		| { mode: 'browse'; cid?: string; supported: boolean },
) {
	const catalog: {
		id: string;
		name: string;
		scope: 'project' | 'org';
		excluded: boolean;
		tools: string[];
		issue: string | null;
	}[] = [];
	const definitions: ToolDefinition[] = [];
	const warnings: string[] = [];
	signal.throwIfAborted();
	const enabled = !!deps.policy?.chatMcpEndpoints?.length;
	const browse = options.mode === 'browse';
	const supported = !browse || options.supported;
	if (!enabled && !browse) return { definitions, warnings, catalog };
	let servers: ChatMcpServer[];
	try {
		servers =
			(await withAbortSignal(Promise.resolve(deps.integrations?.listChatServers?.(pid)), signal)) ??
			[];
	} catch {
		signal.throwIfAborted();
		if (browse) throw new UnavailableError('MCP servers are unavailable');
		return {
			catalog,
			definitions,
			warnings: ['External MCP server settings could not be loaded for this turn.'],
		};
	}
	const initial = await serverContext(deps, pid, principal, options.cid, signal);
	const active = servers.filter((server) => !initial.excluded.has(server.id));
	const selected = enabled && supported ? active.slice(0, MAX_SERVERS) : [];
	const discovered = await mapWithConcurrency(selected, 4, async (server) => {
		const deadline = deadlineSignal(5000, signal);
		try {
			const tools = await discoverServer(deps, server, pid, principal, options.cid, deadline);
			return { server, tools };
		} catch {
			signal.throwIfAborted();
			return { server, tools: undefined };
		}
	});
	// A slow peer can outlive another server's configuration or the chat's selection.
	const catalogs = await mapWithConcurrency(discovered, 4, async (result) => {
		if (!result.tools) return result;
		try {
			await withAbortSignal(result.server.assertCurrent(), signal);
			return result;
		} catch {
			signal.throwIfAborted();
			return { server: result.server, tools: undefined };
		}
	});
	const latest =
		selected.length > 0 ? await serverContext(deps, pid, principal, options.cid, signal) : initial;
	// A resume may have fewer pins than the conversation currently shows.
	const hasRepositories = browse ? latest.hasRepositories : options.hasRepositories;
	const reservedTools = skillToolCount + (hasRepositories ? 2 : 0);
	const availability = new Map<string, { tools: string[]; issue: string | null }>();
	const names = new Set(existing.map(({ name }) => name));
	let catalogSize = 0;
	for (const { server, tools } of catalogs) {
		if (latest.excluded.has(server.id)) continue;
		const available = Math.max(0, MAX_PROVIDER_TOOLS - names.size - reservedTools);
		const admitted = tools?.slice(0, available) ?? [];
		const size = JSON.stringify(admitted).length;
		if (
			!tools ||
			catalogSize + size > 48000 ||
			admitted.some(({ name }) => names.has(name)) ||
			new Set(admitted.map(({ name }) => name)).size !== admitted.length
		) {
			if (browse)
				availability.set(server.id, {
					tools: [],
					issue: 'Tools unavailable. Check the server configuration or try again.',
				});
			warnings.push(`Tools from MCP server ${server.name} are unavailable for this turn.`);
			continue;
		}
		const omitted = tools.length - admitted.length;
		if (omitted > 0)
			warnings.push(
				`Omitted ${omitted} tools from MCP server ${server.name} because the chat tool catalog is full.`,
			);
		if (browse) {
			let issue = null;
			if (omitted > 0) issue = 'Some tools were omitted because the chat tool limit was reached.';
			else if (admitted.length === 0) issue = 'No allowed tools are available.';
			availability.set(server.id, { tools: admitted.map((tool) => tool.external!.tool), issue });
		}
		definitions.push(...admitted);
		for (const tool of admitted) names.add(tool.name);
		catalogSize += size;
	}
	if (active.length > MAX_SERVERS)
		warnings.push(`Project chat supports up to ${MAX_SERVERS} external MCP servers per turn.`);
	if (browse) {
		for (const { id, name, scope } of servers) {
			const listed = availability.get(id);
			const off = latest.excluded.has(id);
			let issue = listed?.issue ?? null;
			if (!off && !listed) {
				if (!supported) issue = 'This chat runtime does not support MCP tools.';
				else if (!enabled) issue = 'MCP endpoints are unavailable.';
				else if (initial.excluded.has(id)) issue = 'Refresh to discover tools.';
				else issue = 'Server limit reached.';
			}
			catalog.push({ id, name, scope, excluded: off, tools: listed?.tools ?? [], issue });
		}
	}
	return { definitions, warnings, catalog };
}

async function discoverServer(
	deps: ResolvedApiDeps,
	server: ChatMcpServer,
	pid: ProjectId,
	principal: AuthenticatedPrincipal,
	cid: string | undefined,
	signal: AbortSignal,
) {
	const { config } = await openIncludedServer(deps, server, pid, principal, cid, signal);
	if (!config.allowed_tools?.length) return [];
	if (config.send_user_identity && !deps.wif) throw new Error('Identity unavailable');
	const listing = await connect(deps, config, signal);
	let tools: Tool[];
	try {
		tools = await allowedTools(
			listing.client,
			config.allowed_tools.map(({ name }) => name),
			signal,
		);
		listing.checkReply(tools);
	} finally {
		await listing.disconnect();
	}
	return Promise.all(
		tools.map((tool) => remoteDefinition(deps, server, pid, principal, config.url, tool)),
	);
}

async function remoteDefinition(
	deps: ResolvedApiDeps,
	server: ChatMcpServer,
	pid: ProjectId,
	principal: AuthenticatedPrincipal,
	endpoint: string,
	tool: Tool,
): Promise<ToolDefinition> {
	const catalogEntry = canonicalJson(tool);
	const qualified = `mcp__${server.name}__${tool.name}`;
	const name =
		qualified.length <= 64 && !qualified.includes('.')
			? qualified
			: `${qualified.slice(0, 47).replaceAll('.', '_')}_${(await sha256Hex(qualified)).slice(0, 16)}`;
	return {
		...describeMcpTool(tool),
		name,
		external: {
			server: server.name,
			endpoint,
			key: `${server.id}:${server.revision}`,
			tool: tool.name,
		},
		async consentCurrent(cid, signal) {
			try {
				await withAbortSignal(server.assertCurrent(), signal);
				return !(await serverContext(deps, pid, principal, cid, signal)).excluded.has(server.id);
			} catch {
				signal?.throwIfAborted();
				return false;
			}
		},
		async connectRemote(callSignal, authorizeCall, conversationId) {
			const { config: current, assertIncluded } = await openIncludedServer(
				deps,
				server,
				pid,
				principal,
				conversationId,
				callSignal,
			);
			if (!current.allowed_tools?.some(({ name }) => name === tool.name))
				throw new Error('Tool unavailable');
			const reauthorize = () =>
				withAbortSignal(
					Promise.all([server.assertCurrent(), authorizeCall(callSignal), assertIncluded()]),
					callSignal,
				);
			let assertion: string | undefined;
			if (current.send_user_identity) {
				if (!deps.wif) throw new Error('Identity unavailable');
				assertion = await withAbortSignal(
					deps.wif.issuer.mint({
						iss: deps.wif.issuerUrl,
						sub: `user:${principal.id}`,
						aud: current.url,
						ttlSeconds: Seconds.of(60),
						extraClaims: { project_id: pid, user_id: principal.id },
					}),
					callSignal,
				);
				// The identity goes to the server during connection setup, before tools/call.
				await reauthorize();
			}
			const connection = await connect(deps, current, callSignal, assertion);
			try {
				const [latest] = await allowedTools(connection.client, [tool.name], callSignal);
				if (!latest || canonicalJson(latest) !== catalogEntry) throw new Error('Tool changed');
				await reauthorize();
			} catch (error) {
				await connection.disconnect();
				throw error;
			}
			return connection;
		},
	};
}

function rejectEcho(value: unknown, secrets: (string | undefined)[]) {
	const json = JSON.stringify(value);
	if (secrets.some((secret) => secret && json.includes(JSON.stringify(secret).slice(1, -1))))
		throw new Error('The server response contained a credential.');
}

async function allowedTools(client: Client, allowed: string[], signal: AbortSignal) {
	const remaining = new Set(allowed);
	const tools: Tool[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < 16; page++) {
		const result = await client.listTools({ cursor }, { signal });
		for (const tool of result.tools) if (remaining.delete(tool.name)) tools.push(tool);
		cursor = result.nextCursor;
		if (!cursor || remaining.size === 0) return tools;
	}
	throw new Error('Catalog pagination limit exceeded');
}

async function connect(
	deps: ResolvedApiDeps,
	config: Awaited<ReturnType<ChatMcpServer['open']>>,
	signal: AbortSignal,
	assertion?: string,
) {
	const endpoint = new URL(config.url);
	if (endpoint.protocol !== 'https:' || !deps.policy?.chatMcpEndpoints?.includes(config.url))
		throw new Error('Endpoint unavailable');
	const transport = new StreamableHTTPClientTransport(endpoint, {
		fetch: async (url, init) => {
			if (new URL(url).href !== endpoint.href) throw new Error('Unexpected endpoint');
			const headers = new Headers(init?.headers);
			if (config.bearer_token) headers.set('authorization', `Bearer ${config.bearer_token}`);
			if (assertion) headers.set('x-marimohub-user-assertion', assertion);
			// DELETE releases a remote session even after the turn or transport was aborted.
			const requestSignal =
				init?.method === 'DELETE'
					? AbortSignal.timeout(1000)
					: init?.signal
						? AbortSignal.any([signal, init.signal])
						: signal;
			const response = await fetch(url, {
				...init,
				headers,
				redirect: 'error',
				credentials: 'omit',
				signal: requestSignal,
			});
			if (!response.body) return response;
			let bytes = 0;
			const body = response.body.pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						bytes += chunk.byteLength;
						if (bytes > 1024 * 1024) throw new Error('MCP response too large');
						controller.enqueue(chunk);
					},
				}),
			);
			return new Response(body, { status: response.status, headers: response.headers });
		},
	});
	const client = createChatMcpClient();
	const disconnect = async () => {
		try {
			if (transport.sessionId) await transport.terminateSession().catch(() => {});
		} finally {
			await client.close();
		}
	};
	try {
		await client.connect(transport, { signal });
	} catch (error) {
		await disconnect().catch(() => {});
		throw error;
	}
	return {
		client,
		disconnect,
		checkReply: (reply: unknown) => rejectEcho(reply, [config.bearer_token, assertion]),
	};
}
