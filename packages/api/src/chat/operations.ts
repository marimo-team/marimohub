import { createUIMessageStream } from 'ai';
import type { UIMessageChunk } from 'ai';
import {
	ChatPermissionStore,
	assertContextVersion,
	contextVersion,
	sameRepositoryPin,
	ChatTurnStoppedError,
	ConversationService,
	isPinnedRepository,
} from '@marimo-hub/core/chat';
import type {
	ChatRepository,
	ConversationContext,
	ChatRepositorySelection,
	ChatUpload,
	Conversation,
	ConsentDecision,
	TurnContext,
} from '@marimo-hub/core/chat';
import { isRecord } from '@marimo-hub/core/validation';
import {
	aiModelChoices,
	deadlineSignal,
	resolveChatSkills,
	withAbortSignal,
} from '@marimo-hub/core';
import type { Project } from '@marimo-hub/core';
import { DomainError, UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import { DEFAULT_CHAT_CONFIG } from '../context';
import type { AiProxyConfig, ApiDeps } from '../context';
import { logEvent } from '../log';
import { withRequestMemo } from '../requestMemo';
import { loadAuthorizedNotebookMeta } from '../shared';
import {
	chatIntegrationManagement,
	authorizeChatCatalog,
	authorizeConversation,
	chatPrincipalDeadline,
} from './access';
import type { ConversationOperationContext } from './access';
import { registerLiveTurn, stopLiveTurn, subscribeLiveTurn } from './liveTurns';
import { permissionBroker, permissionKey } from './permissions/broker';
import { skillToolDefinitions } from './permissions/skillReview';
import {
	skillHistoryAccess,
	filterSkillHistory,
	withoutSkillReview,
	loadChatAgentContext,
	skillToolCount,
} from './skills';
import { authorizeSkillUpdate, proposeSkillUpdateTool } from './skillUpdate';
import { discoverChatServers } from './externalServers';
import { openToolSession } from './tools';
import { startChatTrace } from './tracing';
import type { ChatTrace } from './tracing';
import { INFERENCE_CAPABILITIES, inferenceRuntime } from './inference';
import { requireCapability } from './runtime';
import type { ChatSelections } from './runtime';
import { AddRepositorySchema } from './schemas';
import type { ContextInput, CreateConversationBody, UpdateConversationBody } from './schemas';
import { checkRepositoryAccess, verifyRepository } from './repositories';
import { runTurn } from './turn';

export { assertConversationPrincipal, chatAvailable } from './access';
export type { ConversationOperationContext } from './access';

const CONTEXT_NOTEBOOKS = 30;
const STREAM_FAILURE =
	'The response could not complete. Check tool activity before retrying; completed changes remain saved.';

function conversations(deps: ApiDeps, leaseDurationMs?: number): ConversationService {
	return new ConversationService(deps.bucket, Date.now, leaseDurationMs ? { leaseDurationMs } : {});
}

function chatModels({ model, allowedModels, languageModelFor, chatRuntime }: AiProxyConfig) {
	if (chatRuntime || !languageModelFor) return;
	const ids = aiModelChoices(model, allowedModels ?? []);
	const choices = ids.length > 1 ? ids : undefined;
	return {
		choices,
		select(id?: string) {
			return id && choices?.includes(id) ? id : choices?.[0];
		},
		get: (id = model) => languageModelFor(id),
	};
}

export async function listConversations(input: ConversationOperationContext) {
	await authorizeConversation(input);
	return {
		conversations: await conversations(input.deps).list(input.pid, input.principal.id),
		models: chatModels(input.deps.ai!)?.choices,
	};
}

export interface ConversationResult {
	conversation: Conversation;
	context_version: string;
}

async function conversationResult(
	input: ConversationOperationContext,
	conversation: Conversation,
): Promise<ConversationResult> {
	const hasReviews = conversation.messages.some(({ parts }) =>
		parts.some(
			(part) =>
				(part.type === 'data-permission' && part.data.skill_review) ||
				(part.type === 'dynamic-tool' && part.toolName === proposeSkillUpdateTool.name),
		),
	);
	const context_version = await contextVersion(conversation);
	const access = await skillHistoryAccess(input, hasReviews);
	const messages =
		access.catalog && (!hasReviews || access.reviews)
			? conversation.messages
			: conversation.messages.map((message) => filterSkillHistory(message, access));
	return {
		context_version,
		conversation: {
			...conversation,
			messages,
			excluded_mcp_servers: access.catalog ? (conversation.excluded_mcp_servers ?? []) : undefined,
		},
	};
}

export async function getConversation(input: ConversationOperationContext & { cid: string }) {
	await authorizeConversation(input);
	return conversationResult(
		input,
		await conversations(input.deps).get(input.pid, input.principal.id, input.cid),
	);
}

export async function getChatAttachment(
	input: ConversationOperationContext & { cid: string; fileId: string },
) {
	await authorizeConversation(input);
	return conversations(input.deps).attachment(
		input.pid,
		input.principal.id,
		input.cid,
		input.fileId,
	);
}

function openChatSession(
	{ deps, principal, pid, cid, appBaseUrl }: ConversationOperationContext & { cid?: string },
	project: Project,
	signal: AbortSignal,
	method: 'GET' | 'POST',
) {
	return openToolSession(deps, principal, project, {
		attachmentContext: { pid, cid },
		method,
		path:
			method === 'GET'
				? `/projects/${pid}/chat-mcp-servers`
				: `/projects/${pid}/conversations/${cid}/messages`,
		hostname: appBaseUrl ? new URL(appBaseUrl).hostname : 'localhost',
		appBaseUrl: appBaseUrl ?? '',
		signal,
	});
}

export async function listChatMcpServers(input: ConversationOperationContext & { cid?: string }) {
	const { deps, principal, pid, cid } = input;
	const project = await authorizeChatCatalog(input);
	const signal = input.signal ?? new AbortController().signal;
	const session = await openChatSession(input, project, signal, 'GET');
	try {
		const context = await loadChatAgentContext(input);
		const supported = (deps.ai?.chatRuntime?.capabilities ?? INFERENCE_CAPABILITIES).has(
			'externalTools',
		);
		const skills = resolveChatSkills(context?.skills, deps.deploymentSkills);
		// The picker previews a streaming turn, which can request approval.
		const skillTools = await skillToolDefinitions(deps, principal, project, context?.skills);
		const { catalog } = await discoverChatServers(
			deps,
			pid,
			principal,
			signal,
			session.definitions,
			skillToolCount(skills, skillTools),
			{ mode: 'browse', cid, supported },
		);
		const fresh = withRequestMemo(deps);
		const current = await authorizeChatCatalog({ ...input, deps: fresh });
		const manage = await chatIntegrationManagement(fresh, principal, current);
		return {
			can_create: !!deps.integrations && manage.project,
			servers: catalog.map((server) => ({
				...server,
				can_manage: manage[server.scope],
			})),
		};
	} finally {
		await session.close();
	}
}

function authorizeContext(input: ConversationOperationContext, context?: ContextInput) {
	return context?.excluded_mcp_servers ? authorizeChatCatalog(input) : authorizeConversation(input);
}

async function authorizedContext(
	input: ConversationOperationContext,
	context: ContextInput,
	current?: Conversation,
): Promise<ConversationContext> {
	const { repositories, working_notebook, excluded_mcp_servers } = context;
	const pins: ChatRepository[] = [];
	for (const pin of repositories ?? []) {
		const retained = current?.repositories?.find((existing) => sameRepositoryPin(existing, pin));
		if (retained) pins.push(retained);
		else {
			const selection = AddRepositorySchema.safeParse(pin);
			if (!selection.success)
				throw new ValidationError('Provide a directory page for each new repository path');
			pins.push(await verifyRepository(input, selection.data));
		}
	}
	const fresh = { ...input, deps: withRequestMemo(input.deps) };
	const project = await authorizeContext(fresh, context);
	if (working_notebook)
		await loadAuthorizedNotebookMeta(
			fresh.deps,
			project,
			working_notebook,
			input.principal,
			'project.read',
		);
	return { repositories: repositories ? pins : undefined, excluded_mcp_servers, working_notebook };
}

export async function createConversation(
	input: ConversationOperationContext & CreateConversationBody,
) {
	await authorizeContext(input, input.context);
	const context = input.context && (await authorizedContext(input, input.context));
	const conversation = await conversations(input.deps).create(
		input.pid,
		input.principal.id,
		input.title,
		context,
	);
	return conversationResult(input, conversation);
}

export async function deleteConversation(input: ConversationOperationContext & { cid: string }) {
	await authorizeConversation(input);
	await conversations(input.deps).delete(input.pid, input.principal.id, input.cid);
	return { deleted: true as const };
}

export async function updateConversation(
	input: ConversationOperationContext & { cid: string } & UpdateConversationBody,
) {
	const { pid, principal, cid, context, context_version } = input;
	await authorizeContext(input, context);
	const service = conversations(input.deps);
	const current = await service.get(pid, principal.id, cid);
	await assertContextVersion(current, context, context_version);
	const changes = await authorizedContext(input, context, current);
	return conversationResult(
		input,
		await service.updateContext(
			pid,
			principal.id,
			cid,
			changes,
			context_version,
			input.deps.integrations,
		),
	);
}

type ConversationAction = ConversationOperationContext & {
	cid: string;
	expected_last_message_id?: string;
};

export async function dismissContinuation(input: ConversationAction) {
	await authorizeConversation(input);
	return conversationResult(
		input,
		await conversations(input.deps).dismissContinuation(
			input.pid,
			input.principal.id,
			input.cid,
			input.expected_last_message_id,
		),
	);
}

/** Stop the running turn wherever it runs: locally at once, elsewhere through the claim flag. */
export async function stopConversation(input: ConversationAction) {
	await authorizeConversation(input);
	const durable = await conversations(input.deps).requestStop(
		input.pid,
		input.principal.id,
		input.cid,
		{
			expectedLastMessageId: input.expected_last_message_id,
			stopLocal: (assistantId) => stopLiveTurn(input.pid, assistantId, new ChatTurnStoppedError()),
		},
	);
	return { stopped: durable };
}

const DECISION_RETRY = { attempts: 10, delayMs: 200 };

/**
 * Answer a consent card. The card streams to the client slightly before it is
 * written to the head, so a fast click can arrive first; wait briefly for the
 * card to land before calling the request closed.
 */
export async function decidePermission(
	input: ConversationOperationContext & { cid: string; rid: string; decision: ConsentDecision },
) {
	await authorizeConversation(input);
	const service = conversations(input.deps);
	let outcome: Awaited<ReturnType<ConversationService['decidePermission']>> = 'missing';
	for (let attempt = 0; attempt < DECISION_RETRY.attempts; attempt++) {
		outcome = await service.decidePermission(
			input.pid,
			input.principal.id,
			input.cid,
			input.rid,
			input.decision,
			() => authorizeSkillUpdate(input),
		);
		if (outcome !== 'missing') break;
		input.signal?.throwIfAborted();
		await input.deps.sleep(DECISION_RETRY.delayMs);
	}
	const accepted = outcome === 'accepted';
	if (accepted) {
		const { pid, cid, rid, decision } = input;
		const key = typeof decision === 'object' ? decision.review_id : rid;
		permissionBroker.decide(permissionKey(pid, cid, key), decision);
	}
	return { accepted, ...(accepted ? {} : { reason: 'closed' as const }) };
}

export async function listChatPermissions(input: ConversationOperationContext) {
	await authorizeConversation(input);
	return {
		grants: await new ChatPermissionStore(input.deps.bucket).list(input.pid, input.principal.id),
	};
}

export async function revokeChatPermission(
	input: ConversationOperationContext & { grant_id: string },
) {
	await authorizeConversation(input);
	return {
		removed: await new ChatPermissionStore(input.deps.bucket).revoke(
			input.pid,
			input.principal.id,
			input.grant_id,
		),
	};
}

export interface TurnInput extends ConversationOperationContext {
	cid: string;
	content?: string;
	model?: string;
	attachments?: ChatUpload[];
	selections?: ChatSelections;
	resume?: boolean;
	acknowledgeUncertain?: boolean;
	/** Whether the caller can show consent cards and wait for answers. */
	canPrompt?: boolean;
	/** Receives the live chunk stream for the requesting client. */
	publish?(chunk: UIMessageChunk): void;
	/** Called once the turn is claimed and the model starts. */
	onStarted?(): void;
	/** Keep the turn running when the request signal aborts (streaming clients reconnect). */
	detachClient?: boolean;
}

function streamErrorText(error: unknown): string {
	return error instanceof DomainError ? error.message : STREAM_FAILURE;
}

/**
 * Run one turn end to end: authorize, open the tool session, claim the turn,
 * stream the model, and release the claim. Tool access is re-authorized on every
 * call and the whole turn is re-authorized before the answer is accepted.
 */
export async function executeTurn(input: TurnInput): Promise<ConversationResult> {
	const { deps, principal, pid, cid } = input;
	const selections = input.selections ?? {};
	const project = selections.skills?.length
		? await authorizeChatCatalog(input)
		: await authorizeConversation(input);
	const ai = deps.ai!;
	const models = chatModels(ai);
	const capabilities = ai.chatRuntime?.capabilities ?? INFERENCE_CAPABILITIES;
	if (selections.repositories?.length) {
		requireCapability(capabilities, 'repositories');
		if (!ai.chatRuntime)
			throw new ValidationError('Select pinned repositories on the conversation');
	}
	if (selections.skills?.length) requireCapability(capabilities, 'skills');
	if (input.attachments?.length) requireCapability(capabilities, 'attachments');
	const chat = ai.chat ?? DEFAULT_CHAT_CONFIG;
	const taskTimeoutMs = chat.taskTimeoutSeconds * 1000;
	const service = conversations(deps, Math.min(960_000, Math.max(60_000, taskTimeoutMs + 60_000)));
	const controller = new AbortController();
	let replay: ReturnType<typeof registerLiveTurn> | undefined;
	let trace: ChatTrace | undefined;
	let outcome: Parameters<ChatTrace['finish']>[0] = 'error';
	const session = await openChatSession(input, project, controller.signal, 'POST');
	try {
		const complete = async (messages: Conversation['messages'], turn: TurnContext) => {
			const deadline = Math.max(
				0,
				Math.min(taskTimeoutMs, chatPrincipalDeadline(principal) - Date.now()),
			);
			const deadlineMs = Date.now() + deadline;
			const live = registerLiveTurn(pid, turn.assistantMessageId, controller);
			replay = live;
			input.onStarted?.();
			const onClientAbort = () =>
				controller.abort(new UnavailableError('The request was cancelled'));
			const timer = setTimeout(
				() => controller.abort(new UnavailableError('The response timed out. Please retry.')),
				deadline,
			);
			if (!input.detachClient) {
				input.signal?.addEventListener('abort', onClientAbort, { once: true });
				if (input.signal?.aborted) onClientAbort();
			}
			const signal = AbortSignal.any([controller.signal, turn.stopSignal]);
			try {
				trace = await startChatTrace(deps, pid, cid, principal.id, turn.assistantMessageId);
				trace?.turnInput(input.resume ? turn.continuation?.task : input.content);
				signal.throwIfAborted();
				const notebooks = await withAbortSignal(
					deps.services.notebooks.listNotebooks(pid, {
						subject: principal,
						policy: deps.policy,
						resourceSecurity: deps.resourceSecurity,
					}),
					signal,
				);
				const current = await withAbortSignal(service.get(pid, principal.id, cid), signal);
				const context = JSON.stringify({
					project: { name: project.name, description: project.description.slice(0, 2000) },
					working_notebook: current.working_notebook ?? null,
					notebooks: notebooks
						.slice(0, CONTEXT_NOTEBOOKS)
						.map((n) => ({ id: n.id, title: n.title.slice(0, 200), status: n.status })),
					notebook_count: notebooks.length,
					notebooks_has_more: notebooks.length > CONTEXT_NOTEBOOKS,
				});
				const publish = (chunk: UIMessageChunk) => {
					live.publish(chunk);
					input.publish?.(chunk);
				};
				let parts: Awaited<ReturnType<typeof runTurn>>;
				try {
					const agentContext = await loadChatAgentContext({ deps, pid, signal });
					if (turn.selections?.skills?.length)
						await authorizeChatCatalog({ ...input, deps: withRequestMemo(deps), signal });
					parts = await runTurn({
						principal,
						pid,
						deps,
						runtime:
							ai.chatRuntime ??
							inferenceRuntime({
								model: models!.get(turn.model),
								providerOptions: ai.chatProviderOptions,
								trace: { project_id: pid, conversation_id: cid },
								telemetry: trace,
							}),
						deadlineMs,
						context,
						agentContext,
						authorizeSkillLoad: async (explicit, signal) => {
							if (!explicit) return (await skillHistoryAccess({ ...input, signal })).catalog;
							await authorizeChatCatalog({ ...input, deps: withRequestMemo(deps), signal });
							return true;
						},
						readAttachment: (id) => service.attachment(pid, principal.id, cid, id),
						messages,
						turn,
						session,
						signal,
						createdAt: new Date().toISOString(),
						publish,
						toolContext: {
							telemetry: trace,
							conversationId: cid,
							canPrompt: input.canPrompt ?? false,
							...(input.canPrompt
								? await skillToolDefinitions(deps, principal, project, agentContext?.skills)
								: {}),
							onNotebookCreated: async (notebookId) => {
								const selected = await service.selectCreatedNotebook(
									pid,
									principal.id,
									cid,
									turn.assistantMessageId,
									notebookId,
								);
								if (!selected) return;
								publish({
									type: 'data-working-notebook',
									data: { notebook_id: notebookId },
									transient: true,
								});
							},
						},
					});
				} catch (error) {
					if (!(error instanceof ChatTurnStoppedError))
						logEvent({
							level: 'warn',
							event: 'chat_turn_failed',
							project_id: pid,
							conversation_id: cid,
							error_name: error instanceof Error ? error.name : typeof error,
							aborted: controller.signal.aborted,
						});
					if (error instanceof DomainError) throw error;
					if (controller.signal.aborted && controller.signal.reason instanceof Error)
						throw controller.signal.reason;
					throw new UnavailableError(STREAM_FAILURE);
				}
				// A fresh memo observes revocations since the turn began.
				await authorizeConversation({ ...input, deps: withRequestMemo(deps), signal });
				return parts;
			} catch (error) {
				if (turn.stopSignal.aborted || controller.signal.reason instanceof ChatTurnStoppedError)
					outcome = 'stopped';
				else if (controller.signal.aborted)
					outcome = input.signal?.aborted && !input.detachClient ? 'stopped' : 'timeout';
				throw error;
			} finally {
				clearTimeout(timer);
				input.signal?.removeEventListener('abort', onClientAbort);
				controller.abort();
			}
		};
		const authorizeRepositories = async (pins: readonly ChatRepositorySelection[]) => {
			requireCapability(capabilities, 'repositories');
			const signal = deadlineSignal(taskTimeoutMs, input.signal);
			for (const pin of pins) {
				if (isPinnedRepository(pin))
					await checkRepositoryAccess({ ...input, deps: withRequestMemo(deps), signal }, pin);
				else if (!ai.chatRuntime)
					throw new ValidationError('Select pinned repositories on the conversation');
			}
		};
		const options = {
			resolveModel: (saved?: string) => models?.select(input.model ?? saved),
			selections,
			readOnlyToolNames: session.readOnlyToolNames,
			authorizeRepositories,
		};
		const conversation = input.resume
			? await service.resume(pid, principal.id, cid, complete, {
					...options,
					acknowledgeUncertain: input.acknowledgeUncertain,
				})
			: await service.send(pid, principal.id, cid, input.content ?? '', complete, {
					...options,
					attachments: input.attachments,
				});
		trace?.turnOutput(conversation.messages.at(-1));
		outcome = conversation.continuation ? 'paused' : 'complete';
		return await conversationResult(
			input.detachClient ? { ...input, signal: undefined } : input,
			conversation,
		);
	} catch (error) {
		// Subscribers must see failures from the final durable write as well as the runtime.
		replay?.publish({ type: 'error', errorText: streamErrorText(error) });
		throw error;
	} finally {
		replay?.publish({ type: 'finish' });
		replay?.release();
		trace?.finish(outcome);
		await session.close();
	}
}

/**
 * Run a turn as a UI message stream. The turn keeps running after the client
 * disconnects; `started` rejects with the claim error when it never begins, so
 * the route can answer with a normal error envelope instead of an SSE body.
 */
export function streamTurn(input: Omit<TurnInput, 'publish' | 'onStarted' | 'detachClient'>) {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<{ conversation: Conversation }>();
	const stream = createUIMessageStream({
		execute: async ({ writer }) => {
			try {
				const result = await executeTurn({
					...input,
					canPrompt: true,
					detachClient: true,
					onStarted: () => started.resolve(),
					publish: (chunk) => writer.write(chunk),
				});
				writer.write({ type: 'finish' });
				done.resolve(result);
			} catch (error) {
				started.reject(error);
				done.reject(error);
				throw error;
			}
		},
		onError: streamErrorText,
	});
	done.promise.catch(() => {});
	return { stream: filterSkillStream(input, stream), started: started.promise, done: done.promise };
}

/** Re-attach to the turn running here for this conversation, or null when none runs here. */
export async function reconnectTurn(input: ConversationOperationContext & { cid: string }) {
	await authorizeConversation(input);
	const head = await conversations(input.deps).get(input.pid, input.principal.id, input.cid);
	const last = head.messages.at(-1);
	if (!head.pending || last?.role !== 'assistant') return null;
	const stream = subscribeLiveTurn(input.pid, last.id);
	return stream && filterSkillStream(input, stream);
}

function filterSkillStream(
	input: ConversationOperationContext,
	stream: ReadableStream<UIMessageChunk>,
) {
	return stream.pipeThrough(
		new TransformStream<UIMessageChunk, UIMessageChunk>({
			async transform(chunk, controller) {
				if (
					chunk.type === 'message-metadata' &&
					isRecord(chunk.messageMetadata) &&
					'loaded_skills' in chunk.messageMetadata &&
					!(await skillHistoryAccess(input)).catalog
				)
					return;
				if (
					chunk.type === 'data-permission' &&
					isRecord(chunk.data) &&
					chunk.data.skill_review &&
					!(await skillHistoryAccess(input, true)).reviews
				)
					return controller.enqueue({ ...chunk, data: withoutSkillReview(chunk.data) });
				if (
					(chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') &&
					chunk.toolName === proposeSkillUpdateTool.name &&
					!(await skillHistoryAccess(input, true)).reviews
				)
					return controller.enqueue({ ...chunk, input: '[Redacted or omitted]' });
				controller.enqueue(chunk);
			},
		}),
	);
}
