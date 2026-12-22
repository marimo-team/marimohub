import { draftSkillTool, workflowSchema, prepareDraft } from '@marimo-hub/core/chat/skill-draft';
import { reviewSkillUpdate } from './permissions/skillReview';
import { authorizeSkillUpdate, proposeSkillUpdateTool } from './skillUpdate';
import type { ChatTrace } from './tracing';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RuntimeTool } from './runtime';
import type { UIMessageChunk } from 'ai';
import { z } from 'zod';
import { CHAT_LIMITS } from '@marimo-hub/core/chat';
import type {
	ChatSkillPin,
	ConversationPermission,
	SkillReview,
	TurnContext,
} from '@marimo-hub/core/chat';
import { deadlineSignal, NotebookId, withAbortSignal } from '@marimo-hub/core';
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
import {
	toolPreview,
	boundedOutput,
	MODEL_OUTPUT_ITEMS,
	redactSecrets,
	redactSecretText,
} from './toolPreview';
import { createChatMcpClient, describeMcpTool } from './mcpClient';
import { discoverChatServers } from './externalServers';

interface ToolConnection {
	client: Client;
	disconnect(): Promise<void>;
	checkReply?(reply: unknown): void;
}

export interface ToolDefinition extends GatedTool {
	connectRemote?(
		signal: AbortSignal,
		authorizeCall: ToolSession['authorizeCall'],
		conversationId: string,
	): Promise<ToolConnection>;
	description: string;
	inputSchema: Record<string, unknown>;
	readOnly: boolean;
	/** Page size the session sends when the tool pages with `limit` and `cursor`. */
	pageLimit?: { default: number; max: number };
}

export interface ToolSessionState {
	awaitingConnection?: boolean;
	calls: number;
	toolLimit: boolean;
}

export function reserveToolCall(state: ToolSessionState) {
	if (state.awaitingConnection)
		return {
			code: 'WAIT_FOR_USER',
			message: 'Wait for the user to resume after connection setup.',
		};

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
	telemetry?: ChatTrace;
	turn: TurnContext;
	conversationId: string;
	canPrompt: boolean;
	skillPins?: ReadonlyMap<string, ChatSkillPin>;
	onSkillUpdated?(review: SkillReview, revision: string): Promise<void>;
	canDraftSkill?: boolean;
	fileNames?: string[];
	skillUpdate?: Pick<RuntimeTool, 'description' | 'inputSchema'>;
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
	discoverExternal(
		signal: AbortSignal,
		skillToolCount: number,
		conversationId: string,
		hasRepositories?: boolean,
	): Promise<string[]>;
	authorizeCall(signal: AbortSignal): Promise<ResolvedApiDeps>;
	buildTools(input: BuildToolsInput): Record<string, RuntimeTool>;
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
function pageLimitOf(name: string, schema: Record<string, unknown>): ToolDefinition['pageLimit'] {
	const properties = z.record(z.string(), z.unknown()).safeParse(schema.properties);
	if (!properties.success || !('cursor' in properties.data)) return undefined;
	const limit = LimitSchema.safeParse(properties.data.limit);
	if (!limit.success) return undefined;
	// Eight operation records per connection can exhaust the character budget before the cursor.
	const budget = name === 'list_integrations' ? 10 : MODEL_OUTPUT_ITEMS;
	const max = Math.min(limit.data.maximum ?? budget, budget);
	return { default: Math.min(limit.data.default ?? max, max), max };
}

function modelSchema(
	schema: Record<string, unknown>,
	pageLimit: ToolDefinition['pageLimit'],
): Record<string, unknown> {
	const properties = z.record(z.string(), z.unknown()).safeParse(schema.properties);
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

export async function openToolSession(
	deps: ResolvedApiDeps,
	principal: AuthenticatedPrincipal,
	project: Project,
	request: StartRequestContext,
): Promise<ToolSession> {
	const open = new Set<() => Promise<void>>();
	const connect = async (scope: ResolvedApiDeps) => {
		const server = createMcpServer(scope, () => principal, request);
		const client = createChatMcpClient();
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
		const definitions: ToolDefinition[] = exposed.map((tool) => {
			const pageLimit = pageLimitOf(tool.name, tool.inputSchema);
			return {
				...describeMcpTool(tool),
				consentInput: workingBranchConsentInput(deps, principal, project.id, tool.name),
				inputSchema: modelSchema(tool.inputSchema, pageLimit),
				pageLimit,
			};
		});
		const scopeFields = new Map(
			exposed.map((tool) => [tool.name, scopeFieldsOf(tool.inputSchema)]),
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
			async discoverExternal(signal, skillToolCount, conversationId, hasRepositories = false) {
				const remote = await discoverChatServers(
					deps,
					project.id,
					principal,
					signal,
					definitions,
					skillToolCount,
					{ mode: 'turn', cid: conversationId, hasRepositories },
				);
				definitions.push(...remote.definitions);
				return remote.warnings;
			},
			readOnlyToolNames: new Set(definitions.filter((d) => d.readOnly).map((d) => d.name)),
			state,
			authorizeCall,
			close,
			buildTools({
				skillPins,
				onSkillUpdated,
				skillUpdate,
				canDraftSkill,
				fileNames,
				telemetry,
				turn,
				conversationId,
				canPrompt,
				signal,
				emit,
				onNotebookCreated,
			}) {
				const publishPermission = (data: ConversationPermission) => {
					emit({ type: 'data-permission', id: data.id, data });
				};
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
					// Adapter call IDs can repeat across steps. A later result must never resolve an earlier write.
					const checkpointId = crypto.randomUUID();
					// Only a mutating call can leave the project in an unknown state; a
					// read-only call that never returns is simply repeated next time.
					if (!definition.readOnly)
						await turn.checkpoint({
							type: 'tool_started',
							id: checkpointId,
							name: definition.name,
						});
					const complete = (result: string, outcome: 'known' | 'uncertain') =>
						turn.checkpoint({
							type: 'tool_completed',
							id: checkpointId,
							name: definition.name,
							result: result.slice(0, 4000),
							outcome,
						});
					let opening: Promise<ToolConnection> | undefined;
					let connection: ToolConnection;
					try {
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
								record: async (permission) => publishPermission(permission),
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
						opening = definition.connectRemote
							? definition.connectRemote(
									deadlineSignal(timeoutMs, signal),
									async (signal) => {
										const current = await authorizeCall(signal);
										await decision.revalidate?.(signal);
										return current;
									},
									conversationId,
								)
							: connect(callDeps);
						connection = await withAbortSignal(opening, signal);
						signal.throwIfAborted();
					} catch (error) {
						if (signal.aborted) {
							void opening?.then((late) => late.disconnect()).catch(() => {});
							if (!definition.readOnly)
								await complete('The call was cancelled before dispatch.', 'known');
							throw error;
						}
						if (!opening) {
							if (!definition.readOnly)
								await complete('The permission or access check failed before dispatch.', 'known');
							throw error;
						}
						await complete('The tool server could not be started.', 'known');
						throw new Error('TOOL_FAILED: The tool could not start. Nothing changed.');
					}
					let reply: Awaited<ReturnType<Client['callTool']>>;
					const finishTool = telemetry?.tool(definition.name, toolCallId, scoped);
					try {
						reply = await withAbortSignal(
							connection.client.callTool(
								{ name: definition.external?.tool ?? definition.name, arguments: scoped },
								undefined,
								{ signal, timeout: timeoutMs },
							),
							signal,
						);
						connection.checkReply?.(reply);
					} catch (error) {
						finishTool?.(definition.readOnly ? 'error' : 'uncertain');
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
						await withAbortSignal(connection.disconnect(), signal).catch(() => {});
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
					finishTool?.(reply.isError ? 'error' : 'complete', output);
					if (reply.isError) {
						const stderr = data.stderrTail ?? data.stderr;
						const failure = toolFailure(output, stderr);
						const observation = stderr
							? executionFailureObservation(output, failure)
							: JSON.stringify(redactSecrets(output));
						await complete(observation, 'known');
						throw failure;
					}
					if (!definition.external && definition.name === 'start_connection_setup')
						state.awaitingConnection = true;
					await complete(JSON.stringify(redactSecrets(output)), 'known');
					if (
						!signal.aborted &&
						definition.name === 'create_notebook' &&
						output.launched === true &&
						onNotebookCreated
					) {
						const created = z.object({ notebook_id: z.string() }).safeParse(output);
						if (created.success && NotebookId.is(created.data.notebook_id))
							await onNotebookCreated(NotebookId.parse(created.data.notebook_id));
					}
					return output;
				};
				const tools: Record<string, RuntimeTool> = Object.fromEntries(
					definitions.map((definition) => [
						definition.name,
						{
							source: definition.external ? 'external' : 'hub',
							readOnly: definition.readOnly,
							description: definition.description,
							inputSchema: definition.inputSchema,
							execute: (input, toolCallId) =>
								definition.readOnly
									? run(definition, toolCallId, input)
									: serialize(() => run(definition, toolCallId, input)),
						} satisfies RuntimeTool,
					]),
				);
				if (canPrompt && canDraftSkill) {
					tools[draftSkillTool] = {
						source: 'hub',
						readOnly: true,
						description:
							'When asked to create a skill, draft reusable steps from the successful workflow. Omit private data, credentials, attachments and chat-specific examples. Ask the user to review and save manually. For edits use propose_skill_update only when eligible.',
						inputSchema: z.toJSONSchema(workflowSchema, { target: 'openapi-3.0' }),
						execute: async (input) => {
							signal.throwIfAborted();
							const limit = reserveToolCall(state);
							if (limit) return limit;
							await authorizeSkillUpdate({ deps, principal, pid: project.id, signal });
							const parsed = workflowSchema.safeParse(input);
							if (parsed.success) {
								const draft = prepareDraft(parsed.data, fileNames);
								if (
									draft.steps.length > 0 &&
									toolPreview(draft).length < CHAT_LIMITS.previewCharacters
								)
									return draft;
							}
							return {
								code: 'INVALID_DRAFT',
								message: 'Provide short, general steps without private details.',
							};
						},
					};
				}
				if (canPrompt && skillUpdate && skillPins) {
					tools[proposeSkillUpdateTool.name] = {
						...skillUpdate,
						source: 'hub',
						readOnly: false,
						execute: (input, toolCallId) =>
							serialize(async () => {
								signal.throwIfAborted();
								const limit = reserveToolCall(state);
								if (limit) return limit;
								return reviewSkillUpdate(
									{ deps, principal, pid: project.id, cid: conversationId, signal },
									turn,
									toolCallId,
									input,
									publishPermission,
									skillPins,
									onSkillUpdated,
								);
							}),
					};
				}
				return tools;
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}
