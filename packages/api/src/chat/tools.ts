import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { dynamicTool, jsonSchema } from 'ai';
import type { ToolSet, UIMessageChunk } from 'ai';
import { z } from 'zod';
import { CHAT_LIMITS } from '@marimo-hub/core/chat';
import type { ConversationPermission, TurnContext } from '@marimo-hub/core/chat';
import { NotebookId } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, Project } from '@marimo-hub/core';
import { ForbiddenError } from '@marimo-hub/core/errors';
import type { ResolvedApiDeps } from '../context';
import { DEFAULT_CHAT_CONFIG } from '../context';
import { createMcpServer } from '../mcp/server';
import type { StartRequestContext } from '../mcp/server';
import { withRequestMemo } from '../requestMemo';
import { loadAuthorizedChatProject } from './access';
import { checkPermission } from './permissions/gate';
import { oversizedDetail } from './permissions/policies';
import { workingBranchConsentInput } from '../mcp/workingBranches';
import type { GatedTool } from './permissions/policies';
import { boundedOutput, MODEL_OUTPUT_ITEMS, redactSecrets, redactSecretText } from './toolPreview';

export interface ToolDefinition extends GatedTool {
	description: string;
	inputSchema: Record<string, unknown>;
	readOnly: boolean;
	/** Page size the session sends when the tool pages with `limit` and `cursor`. */
	pageLimit?: { default: number; max: number };
}

export interface ToolSessionState {
	calls: number;
	toolLimit: boolean;
}

export function reserveToolCall(state: ToolSessionState) {
	if (state.calls >= CHAT_LIMITS.toolCallsPerTurn) {
		state.toolLimit = true;
		return {
			code: 'TOOL_LIMIT',
			message: 'The tool call budget for this turn is exhausted. Stop and summarize.',
		};
	}
	// Reserve before awaiting so parallel calls cannot exceed the budget.
	state.calls++;
	return null;
}

export interface BuildToolsInput {
	turn: TurnContext;
	conversationId: string;
	canPrompt: boolean;
	signal: AbortSignal;
	/** Publishes consent cards into the transcript stream. */
	emit(chunk: UIMessageChunk): void;
	/** Called when the model creates a notebook, so the UI can open it beside the chat. */
	onNotebookCreated?(notebookId: NotebookId): Promise<void>;
}

export interface ToolSession {
	definitions: readonly ToolDefinition[];
	readOnlyToolNames: ReadonlySet<string>;
	state: ToolSessionState;
	authorizeCall(signal: AbortSignal): Promise<ResolvedApiDeps>;
	buildTools(input: BuildToolsInput): ToolSet;
	close(): Promise<void>;
}

/** Inputs that pick a project; the model never sees them and the session fills them in. */
const SCOPE_FIELDS: readonly string[] = ['project', 'project_id'];

function scopeFieldsOf(schema: Record<string, unknown>): string[] {
	const properties = z.record(z.string(), z.unknown()).safeParse(schema.properties);
	const names = properties.success ? Object.keys(properties.data) : [];
	return SCOPE_FIELDS.filter((field) => names.includes(field));
}

const LimitSchema = z.looseObject({
	default: z.number().optional(),
	maximum: z.number().optional(),
});

/**
 * Clamp a paged tool's `limit` so boundedOutput never caps the item count; a page cut by the
 * character budget comes back without `next_cursor` instead.
 */
function pageLimitOf(schema: Record<string, unknown>): ToolDefinition['pageLimit'] {
	const properties = z.record(z.string(), z.unknown()).safeParse(schema.properties);
	if (!properties.success || !('cursor' in properties.data)) return undefined;
	const limit = LimitSchema.safeParse(properties.data.limit);
	if (!limit.success) return undefined;
	const max = Math.min(limit.data.maximum ?? MODEL_OUTPUT_ITEMS, MODEL_OUTPUT_ITEMS);
	return { default: Math.min(limit.data.default ?? max, max), max };
}

function modelSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const properties = z.record(z.string(), z.unknown()).safeParse(schema.properties);
	const pageLimit = pageLimitOf(schema);
	const visible = Object.fromEntries(
		Object.entries(properties.success ? properties.data : {})
			.filter(([name]) => !SCOPE_FIELDS.includes(name))
			.map(([name, value]) =>
				name === 'limit' && pageLimit && typeof value === 'object' && value !== null
					? [name, { ...value, default: pageLimit.default, maximum: pageLimit.max }]
					: [name, value],
			),
	);
	return {
		...schema,
		properties: visible,
		required: Array.isArray(schema.required)
			? schema.required.filter((name) => typeof name !== 'string' || !SCOPE_FIELDS.includes(name))
			: [],
	};
}

const MAX_DIAGNOSTIC_CHARACTERS = 3000;

function toolFailure(data: Record<string, unknown>, stderr: unknown): Error {
	const code = typeof data.code === 'string' ? data.code : 'TOOL_FAILED';
	const message = typeof data.message === 'string' ? data.message : 'The tool failed.';
	const detail =
		typeof stderr === 'string' && stderr.trim()
			? stderr
			: Array.isArray(data.content)
				? data.content.filter((text) => typeof text === 'string').join('\n')
				: '';
	const diagnostic = redactSecretText(detail.trimEnd());
	const tail =
		diagnostic.length > MAX_DIAGNOSTIC_CHARACTERS
			? `[Earlier output omitted]\n${diagnostic.slice(-MAX_DIAGNOSTIC_CHARACTERS)}`
			: diagnostic;
	return new Error([`${code}: ${redactSecretText(message)}`, tail].filter(Boolean).join('\n'));
}

function executionFailureObservation(output: Record<string, unknown>, failure: Error): string {
	const metadata = redactSecrets({
		project_id: output.project_id,
		notebook_id: output.notebook_id,
		session_id: output.session_id,
		kernel_session_id: output.kernel_session_id,
		completed: output.completed,
		success: output.success,
		timedOut: output.timedOut,
		truncated: output.truncated,
	});
	return `${JSON.stringify(metadata)}\n${failure.message}`;
}

/**
 * Connect an in-process MCP server for the principal. Chat gets exactly the
 * tools the hub exposes to any MCP client, under the same authorization, with
 * consent cards added in front of every mutating call.
 */
export async function openToolSession(
	deps: ResolvedApiDeps,
	principal: AuthenticatedPrincipal,
	project: Project,
	request: StartRequestContext,
): Promise<ToolSession> {
	const open = new Set<() => Promise<void>>();
	const connect = async (scope: ResolvedApiDeps) => {
		const server = createMcpServer(scope, principal, request);
		const client = new Client({ name: 'marimohub-chat', version: '1' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const disconnect = async () => {
			open.delete(disconnect);
			try {
				await client.close();
			} finally {
				await server.close();
			}
		};
		open.add(disconnect);
		try {
			await server.connect(serverTransport);
			await client.connect(clientTransport);
		} catch (error) {
			await disconnect();
			throw error;
		}
		return { client, disconnect };
	};
	const close = async () => {
		await Promise.allSettled([...open].map((disconnect) => disconnect()));
	};
	try {
		const listing = await connect(deps);
		let exposed: Awaited<ReturnType<Client['listTools']>>['tools'];
		try {
			({ tools: exposed } = await listing.client.listTools());
		} finally {
			await listing.disconnect();
		}
		const definitions: ToolDefinition[] = exposed.map((tool) => ({
			name: tool.name,
			consentInput: workingBranchConsentInput(deps, principal, project.id, tool.name),
			description: tool.description ?? tool.name,
			inputSchema: modelSchema(tool.inputSchema as Record<string, unknown>),
			annotations: tool.annotations,
			readOnly: tool.annotations?.readOnlyHint === true,
			pageLimit: pageLimitOf(tool.inputSchema as Record<string, unknown>),
		}));
		const scopeFields = new Map(
			exposed.map((tool) => [
				tool.name,
				scopeFieldsOf(tool.inputSchema as Record<string, unknown>),
			]),
		);
		const authorizeCall = async (signal: AbortSignal) => {
			const callDeps = withRequestMemo(deps);
			await loadAuthorizedChatProject({ deps: callDeps, principal, pid: project.id, signal });
			return callDeps;
		};
		const state: ToolSessionState = { calls: 0, toolLimit: false };
		const timeoutMs =
			(deps.ai?.chat?.taskTimeoutSeconds ?? DEFAULT_CHAT_CONFIG.taskTimeoutSeconds) * 1000;
		return {
			definitions,
			readOnlyToolNames: new Set(definitions.filter((d) => d.readOnly).map((d) => d.name)),
			state,
			authorizeCall,
			close,
			buildTools({ turn, conversationId, canPrompt, signal, emit, onNotebookCreated }) {
				// Mutating tools run one at a time; read-only tools may overlap.
				let mutations: Promise<unknown> = Promise.resolve();
				const serialize = <T>(task: () => Promise<T>): Promise<T> => {
					const next = mutations.then(task, task);
					mutations = next.catch(() => {});
					return next;
				};
				const run = async (
					definition: ToolDefinition,
					toolCallId: string,
					rawInput: unknown,
				): Promise<Record<string, unknown>> => {
					signal.throwIfAborted();
					const limit = reserveToolCall(state);
					if (limit) return limit;
					const parsed = z.record(z.string(), z.unknown()).safeParse(rawInput ?? {});
					if (!parsed.success) {
						state.calls--;
						return { code: 'INVALID_TOOL_ARGUMENTS', message: 'Tool arguments must be an object' };
					}
					const args = parsed.data;
					const scoped: Record<string, unknown> = { ...args };
					for (const field of scopeFields.get(definition.name) ?? []) {
						const value = args[field];
						if (value !== undefined && value !== project.id && value !== project.name)
							throw new ForbiddenError('Chat tools are scoped to the current project');
						scoped[field] = project.id;
					}
					const { pageLimit } = definition;
					if (pageLimit && scoped.limit === undefined) scoped.limit = pageLimit.default;
					else if (pageLimit && typeof scoped.limit === 'number')
						scoped.limit = Math.min(scoped.limit, pageLimit.max);
					const oversized = oversizedDetail(definition, args);
					if (oversized) {
						state.calls--;
						return {
							code: 'INPUT_TOO_LARGE',
							message: `${oversized.label} exceeds the ${oversized.limit} characters a user can review before approving. Split the change into smaller steps.`,
						};
					}
					// Only a mutating call can leave the project in an unknown state; a
					// read-only call that never returns is simply repeated next time.
					if (!definition.readOnly)
						await turn.checkpoint({ type: 'tool_started', id: toolCallId, name: definition.name });
					const complete = (result: string, outcome: 'known' | 'uncertain') =>
						turn.checkpoint({
							type: 'tool_completed',
							id: toolCallId,
							name: definition.name,
							result: result.slice(0, 4000),
							outcome,
						});
					const decision = await checkPermission(
						{
							deps,
							principal,
							project,
							conversationId,
							toolCallId,
							canPrompt,
							tool: definition,
							signal,
							record: (permission: ConversationPermission) => {
								emit({ type: 'data-permission', id: permission.id, data: permission });
								return Promise.resolve();
							},
						},
						args,
					);
					if (!decision.allowed) {
						state.calls--;
						const output = { permission: decision.status, message: decision.message };
						await complete(JSON.stringify(output), 'known');
						return output;
					}
					const callDeps = await authorizeCall(signal);
					let connection: Awaited<ReturnType<typeof connect>>;
					try {
						connection = await connect(callDeps);
					} catch (error) {
						if (signal.aborted) throw error;
						// Nothing was sent to the server, so the call is known not to have run.
						await complete('The tool server could not be started.', 'known');
						throw new Error('TOOL_FAILED: The tool could not start. Nothing changed.');
					}
					let reply: Awaited<ReturnType<Client['callTool']>>;
					try {
						reply = await connection.client.callTool(
							{ name: definition.name, arguments: scoped },
							undefined,
							{ signal, timeout: timeoutMs },
						);
					} catch (error) {
						if (signal.aborted) throw error;
						// The call may have reached the server; only the server's answer is known.
						await complete(
							'The tool call did not return a result.',
							definition.readOnly ? 'known' : 'uncertain',
						);
						throw new Error(
							'TOOL_FAILED: The tool did not return a result. Inspect the resource before retrying.',
						);
					} finally {
						// The outcome is already settled; a failed teardown must not replace it.
						await connection.disconnect().catch(() => {});
					}
					const content = z.array(z.looseObject({ type: z.string() })).parse(reply.content ?? []);
					const structured = z.record(z.string(), z.unknown()).safeParse(reply.structuredContent);
					const data: Record<string, unknown> = structured.success
						? structured.data
						: {
								content: content
									.filter((block) => block.type === 'text')
									.map((block) => (typeof block.text === 'string' ? block.text : '')),
							};
					const output = boundedOutput(data);
					if (reply.isError) {
						const stderr = data.stderrTail ?? data.stderr;
						const failure = toolFailure(output, stderr);
						const observation = stderr
							? executionFailureObservation(output, failure)
							: JSON.stringify(redactSecrets(output));
						await complete(observation, 'known');
						throw failure;
					}
					await complete(JSON.stringify(redactSecrets(output)), 'known');
					if (definition.name === 'create_notebook' && onNotebookCreated) {
						const created = z.object({ notebook_id: z.string() }).safeParse(output);
						if (created.success && NotebookId.is(created.data.notebook_id))
							await onNotebookCreated(NotebookId.parse(created.data.notebook_id));
					}
					return output;
				};
				return Object.fromEntries(
					definitions.map((definition) => [
						definition.name,
						dynamicTool({
							description: definition.description,
							inputSchema: jsonSchema(definition.inputSchema as Parameters<typeof jsonSchema>[0]),
							execute: (input, { toolCallId }) =>
								definition.readOnly
									? run(definition, toolCallId, input)
									: serialize(() => run(definition, toolCallId, input)),
						}),
					]),
				);
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}
