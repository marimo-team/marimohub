import { truncateChatTitle } from '@marimo-hub/core/chat/limits';
import { isRecord } from '@marimo-hub/core/validation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { Chat, useChat } from '@ai-sdk/react';
import { APICallError, DefaultChatTransport } from 'ai';
import type { UIMessage } from 'ai';
import type { components, paths } from '@marimo-hub/client';
import { projectPath } from './request';
import type { ChatDraft } from '@/lib/chatFiles';
import { uploadDataUrl } from '@/lib/chatFiles';
import { withBasePath } from '@/lib/basePath';
import { CHAT_UI_THROTTLE_MS, CONVERSATION_POLL_MS } from '@/lib/timing';
import { apiClient, apiData, ApiRequestError } from './client';
import { projectKeys } from './queryKeys';

export type Conversation = components['schemas']['Conversation'];
export type ChatRepository = components['schemas']['ChatRepository'];
export type CreateContext = components['schemas']['CreateConversationContext'];
export type ContextInput = components['schemas']['ConversationContextInput'];
type CreateConversationBody =
	paths['/api/v1/projects/{pid}/conversations']['post']['requestBody']['content']['application/json'];
type UpdateConversationBody =
	paths['/api/v1/projects/{pid}/conversations/{cid}']['patch']['requestBody']['content']['application/json'];
export type AddRepository = components['schemas']['ChatRepositoryInput'];
export type ConversationMessage = Conversation['messages'][number];
export type ConversationPart = ConversationMessage['parts'][number];
export type ConversationPermission = Extract<ConversationPart, { type: 'data-permission' }>['data'];
export type ConversationContinuation = NonNullable<Conversation['continuation']>;
export type ConversationSummary = components['schemas']['ConversationSummary'];
export type ChatSkillPin = NonNullable<ConversationMessage['metadata']['requested_skills']>[number];
export type ChatSkillSummary = components['schemas']['ChatSkillSummary'];
export type ChatPermissionGrant = components['schemas']['ChatPermissionGrant'];
export type PermissionDecision = components['schemas']['ChatPermissionDecision'];

/** Stored parts already use the AI SDK part shapes, so one message type serves both. */
export type ChatUIMessage = UIMessage<
	ConversationMessage['metadata'],
	{ permission: ConversationPermission; 'working-notebook': { notebook_id: string } }
>;

export function conversationKeys(owner: string, pid: string, verified = true) {
	const list = ['conversations', owner, pid] as const;
	return {
		owner,
		verified,
		pid,
		list,
		detail: (cid: string) => [...list, cid] as const,
		permissions: ['chat-permissions', owner, pid] as const,
		mcpCatalog: catalogQuery(pid, 'chat-mcp-servers', owner).queryKey,
	};
}
export type ConversationKeys = ReturnType<typeof conversationKeys>;

export function isTurnPending(conversation: Pick<Conversation, 'pending'> | undefined): boolean {
	return Boolean(conversation?.pending && Date.parse(conversation.pending.expires_at) > Date.now());
}

export function toUIMessages(
	conversation: Pick<Conversation, 'messages' | 'id'>,
	pid: string,
): ChatUIMessage[] {
	return conversation.messages.map(({ parts, ...message }) => ({
		...message,
		parts: [
			...(message.metadata.attachments ?? []).map((file) => ({
				type: 'file' as const,
				filename: file.name,
				mediaType: file.mediaType,
				url: `${projectPath(pid)}/conversations/${conversation.id}/attachments/${file.id}`,
			})),
			...parts.map((part): ChatUIMessage['parts'][number] => {
				if (part.type !== 'dynamic-tool') return part;
				const { type, toolName, toolCallId, input, state } = part;
				const tool = { type, toolName, toolCallId, input };
				switch (state) {
					case 'input-streaming':
					case 'input-available':
						return { ...tool, state };
					case 'output-available':
						return { ...tool, state, output: part.output };
					case 'output-error':
						return { ...tool, state, errorText: part.errorText ?? 'Tool execution failed' };
					default:
						throw new TypeError('Unknown tool state');
				}
			}),
		],
	}));
}

function streamUrl(pid: string, cid: string): string {
	return withBasePath(
		`/api/v1/projects/${encodeURIComponent(pid)}/conversations/${encodeURIComponent(cid)}/stream`,
	);
}

// ChatPage validates the owner on focus before re-enabling private queries.
function privateChatQuery(keys: ConversationKeys, enabled = true) {
	return {
		enabled: keys.verified && enabled,
		refetchOnWindowFocus: false,
		staleTime: 0,
		gcTime: 0,
	};
}

export type ChatMcpServer = components['schemas']['ChatMcpServerSummary'];
function mcpCatalogKey(keys: ConversationKeys, cid: string | null) {
	return [...keys.mcpCatalog, cid] as const;
}
export function useChatMcpServers(keys: ConversationKeys, cid: string | null) {
	const { pid } = keys;
	const client = useQueryClient();
	const queryKey = mcpCatalogKey(keys, cid);
	const catalog = useQuery({
		queryKey,
		...privateChatQuery(keys),
		retry: false,
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/chat-mcp-servers', {
					params: { path: { pid }, query: { cid: cid ?? undefined } },
					signal,
				}),
			),
	});
	// Unlike refetch(), invalidation respects a disabled observer even if a save just finished.
	return { catalog, refresh: () => client.invalidateQueries({ queryKey }) };
}

function catalogQuery(pid: string, ...parts: (string | boolean | null)[]) {
	return {
		queryKey: [...projectKeys.integrations(pid), ...parts] as const,
		staleTime: 0,
		gcTime: 0,
	};
}

export function useChatSkills(pid: string, options: { enabled?: boolean } = {}) {
	return useQuery({
		...catalogQuery(pid, 'chat-skills'),
		enabled: options.enabled ?? true,
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/chat-skills', {
					params: { path: { pid } },
					signal,
				}),
			),
	});
}

export function useChatSkill(pid: string, { ref, revision, access }: ChatSkillSummary) {
	return useQuery({
		...catalogQuery(pid, 'chat-skills', ref, revision, access.can_read),
		enabled: access.can_read,
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/chat-skills/{ref}', {
					params: { path: { pid, ref } },
					signal,
				}),
			),
	});
}

export function useConversations(keys: ConversationKeys, options: { enabled?: boolean } = {}) {
	const { pid } = keys;
	return useQuery({
		queryKey: keys.list,
		...privateChatQuery(keys, options.enabled),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/conversations', {
					params: { path: { pid } },
					signal,
				}),
			),
	});
}

export function useConversation(
	keys: ConversationKeys,
	cid: string | null,
	options: { pollWhileSending?: boolean; suspendPolling?: boolean } = {},
) {
	const { pid } = keys;
	return useQuery({
		queryKey: keys.detail(cid ?? ''),
		...privateChatQuery(keys, Boolean(cid)),
		queryFn: ({ signal }) => {
			if (!cid) throw new Error('Select a conversation first');
			return apiData(
				apiClient.GET('/api/v1/projects/{pid}/conversations/{cid}', {
					params: { path: { pid, cid } },
					signal,
				}),
			);
		},
		// While a turn runs elsewhere (another tab, another replica) the saved record
		// is the only view of progress, so poll it; a live stream in this tab supersedes it.
		refetchInterval: (query) => {
			if (options.suspendPolling) return false;
			return options.pollWhileSending || isTurnPending(query.state.data?.conversation)
				? CONVERSATION_POLL_MS
				: false;
		},
	});
}

/** A finished turn may have changed anything in the project; refresh what this pid owns. */
export async function refreshProject(client: QueryClient, keys: ConversationKeys, cid: string) {
	const { pid } = keys;
	await Promise.all([
		client.invalidateQueries({
			predicate: ({ queryKey }) =>
				queryKey[0] !== 'conversations' &&
				queryKey.some(
					(part) =>
						part === pid ||
						(typeof part === 'object' &&
							part !== null &&
							'projectId' in part &&
							part.projectId === pid),
				),
		}),
		client.invalidateQueries({ queryKey: projectKeys.list() }),
		client.invalidateQueries({ queryKey: keys.list, exact: true }),
		client.invalidateQueries({ queryKey: keys.detail(cid), exact: true }),
	]);
}

function refreshConversation(client: QueryClient, keys: ConversationKeys, cid?: string) {
	if (cid) void client.invalidateQueries({ queryKey: keys.detail(cid), exact: true });
	void client.invalidateQueries({ queryKey: keys.list, exact: true });
}

type BrowseBody =
	paths['/api/v1/projects/{pid}/chat-repository']['post']['requestBody']['content']['application/json'];

export function browseRepository(pid: string, body: BrowseBody, signal: AbortSignal) {
	return apiData(
		apiClient.POST('/api/v1/projects/{pid}/chat-repository', {
			params: { path: { pid } },
			body,
			signal,
		}),
	);
}

export function useCreateConversation(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async (input: string | CreateConversationBody) => {
			const result = await apiData(
				apiClient.POST('/api/v1/projects/{pid}/conversations', {
					params: { path: { pid } },
					body: typeof input === 'string' ? { title: truncateChatTitle(input) } : input,
				}),
			);
			client.setQueryData(keys.detail(result.conversation.id), result);
			return result;
		},
		onSuccess: () => refreshConversation(client, keys),
	});
}

export function useDeleteConversation(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: (cid: string) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/conversations/{cid}', {
					params: { path: { pid, cid } },
				}),
			),
		onSuccess: async (_result, cid) => {
			client.removeQueries({ queryKey: keys.detail(cid), exact: true });
			await client.invalidateQueries({ queryKey: keys.list, exact: true });
		},
	});
}

type ConversationTarget = { cid: string; lastMessageId: string };

export function useStopConversation(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({ cid, lastMessageId }: ConversationTarget) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/conversations/{cid}/stop', {
					params: { path: { pid, cid } },
					body: { expected_last_message_id: lastMessageId },
				}),
			),
		onSuccess: (_result, { cid }) => refreshConversation(client, keys, cid),
	});
}

export type ChatRating = NonNullable<ConversationMessage['metadata']['rating']>;

export function useRateMessage(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		mutationFn: ({ cid, mid, rating }: { cid: string; mid: string; rating: ChatRating | null }) =>
			apiData(
				apiClient.PUT('/api/v1/projects/{pid}/conversations/{cid}/messages/{mid}/rating', {
					params: { path: { pid, cid, mid } },
					body: { rating },
				}),
			),
		onSuccess: (_result, { cid }) =>
			client.invalidateQueries({ queryKey: keys.detail(cid), exact: true }),
	});
}

export function useUpdateConversation(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({ cid, ...body }: { cid: string } & UpdateConversationBody) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/conversations/{cid}', {
					params: { path: { pid, cid } },
					body,
				}),
			),
		onError: async (error, input) => {
			if (error instanceof ApiRequestError && error.status === 409) {
				await Promise.all([
					client.invalidateQueries({ queryKey: keys.list }),
					client.invalidateQueries({
						queryKey: mcpCatalogKey(keys, input.cid),
					}),
				]);
			}
		},
		onSuccess: async (result, input) => {
			const queryKey = keys.detail(input.cid);
			await client.cancelQueries({ queryKey, exact: true });
			client.setQueryData(queryKey, result);
		},
	});
}

export function useDismissContinuation(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: ({ cid, lastMessageId }: ConversationTarget) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/conversations/{cid}/continuation/dismiss', {
					params: { path: { pid, cid } },
					body: { expected_last_message_id: lastMessageId },
				}),
			),
		onError: (_error, { cid }) => refreshConversation(client, keys, cid),
		onSuccess: (result, { cid }) => {
			client.setQueryData(keys.detail(cid), result);
			refreshConversation(client, keys);
		},
	});
}

export function useDecidePermission(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		mutationFn: (input: { cid: string; rid: string; decision: PermissionDecision }) => {
			const { cid, rid, decision } = input;
			const params = { path: { pid, cid, rid } };
			const path = '/api/v1/projects/{pid}/conversations/{cid}/permissions/{rid}';
			return apiData(apiClient.POST(path, { params, body: decision }));
		},
		onSuccess: (_result, input) => {
			refreshConversation(client, keys, input.cid);
			if (input.decision.decision === 'always')
				void client.invalidateQueries({ queryKey: keys.permissions, exact: true });
		},
	});
}

export function useChatPermissions(keys: ConversationKeys) {
	const { pid } = keys;
	return useQuery({
		queryKey: keys.permissions,
		...privateChatQuery(keys),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/chat-permissions', {
					params: { path: { pid } },
					signal,
				}),
			),
	});
}

export function useRevokeChatPermission(keys: ConversationKeys) {
	const client = useQueryClient();
	const { pid } = keys;
	return useMutation({
		mutationFn: (grant_id: string) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/chat-permissions/{grant_id}', {
					params: { path: { pid, grant_id } },
				}),
			),
		onSuccess: () => client.invalidateQueries({ queryKey: keys.permissions }),
	});
}

type TurnBody =
	paths['/api/v1/projects/{pid}/conversations/{cid}/stream']['post']['requestBody']['content']['application/json'];

// The stream route returns a Hub error envelope only before claiming a turn.
// An SSE error or a network failure can follow a completed write.
export function chatRejection(error: Error): string | undefined {
	if (!APICallError.isInstance(error) || !error.responseBody) return;
	try {
		const parsed: unknown = JSON.parse(error.responseBody);
		if (
			isRecord(parsed) &&
			parsed.success === false &&
			isRecord(parsed.error) &&
			typeof parsed.error.code === 'string' &&
			typeof parsed.error.message === 'string'
		)
			return parsed.error.message;
	} catch {
		// A gateway error does not establish whether the turn ran.
	}
}

export interface ConversationChatCallbacks {
	onFinish?: (cid: string, message: ChatUIMessage) => void;
	/** `cid` names the session the error came from; a superseded session may still report. */
	onError?: (error: Error, cid: string, assistantId?: string) => void;
	onWorkingNotebook?: (notebookId: string, cid: string) => void;
}

interface ChatSession {
	cid: string;
	resume: boolean;
	chat: Chat<ChatUIMessage>;
	/** Set by this session's own onError, so a superseded session cannot fail the current one. */
	failed: boolean;
}

function createSession(
	pid: string,
	conversation: Conversation,
	callbacks: RefObject<ConversationChatCallbacks>,
): ChatSession {
	const cid = conversation.id;
	const api = streamUrl(pid, cid);
	const pending = isTurnPending(conversation);
	const seed = toUIMessages(conversation, pid);
	// A reply still in progress is re-streamed from its first chunk on reconnect,
	// so seed without it to avoid a duplicate; when no instance replays it (204),
	// the record poll restores the saved partial.
	const inProgress = pending && seed.at(-1)?.role === 'assistant';
	const session: ChatSession = {
		cid,
		resume: pending,
		failed: false,
		chat: new Chat<ChatUIMessage>({
			id: cid,
			messages: inProgress ? seed.slice(0, -1) : seed,
			transport: new DefaultChatTransport<ChatUIMessage>({
				api,
				prepareSendMessagesRequest: ({ body }) => ({ api, body: body ?? {} }),
				prepareReconnectToStreamRequest: () => ({ api }),
			}),
			onFinish: ({ message }) => callbacks.current.onFinish?.(cid, message),
			onError: (error) => {
				session.failed = true;
				const last = session.chat.messages.at(-1);
				callbacks.current.onError?.(error, cid, last?.role === 'assistant' ? last.id : undefined);
			},
			onData: (part) => {
				if (part.type === 'data-working-notebook')
					callbacks.current.onWorkingNotebook?.(part.data.notebook_id, cid);
			},
		}),
	};
	return session;
}

/** One AI SDK chat session per conversation, seeded from the saved record. */
export function useConversationChat(
	pid: string,
	/** The loaded record for the selected conversation; undefined until it has loaded. */
	conversation: Conversation | undefined,
	callbacks: ConversationChatCallbacks,
	options: {
		/** Keep the live store while the caller waits for a newer snapshot of the record. */
		hold?: boolean;
	} = {},
) {
	const latest = useRef(callbacks);
	useEffect(() => {
		latest.current = callbacks;
	});
	const cid = conversation?.id ?? null;
	const [session, setSession] = useState<ChatSession | null>(null);
	// A session is created when its record first arrives and dropped with the
	// selection. A pending record re-attaches to the live stream; until that
	// settles (replayed, 204, or failed) the caller must not sync the store from
	// the record, or the saved partial comes back beside the replay.
	const [resuming, setResuming] = useState(false);
	const current = useRef<ChatSession | null>(null);
	useEffect(() => {
		if (session && session.cid !== cid) {
			// The server keeps the turn; only this tab's view of it is dropped.
			void session.chat.stop();
			current.current = null;
			setSession(null);
			setResuming(false);
		}
		// StrictMode replays this effect with the same closure; the ref already
		// holds the session the first run created, so do not orphan its resume.
		if (cid && conversation && session?.cid !== cid && current.current?.cid !== cid) {
			const next = createSession(pid, conversation, latest);
			current.current = next;
			setSession(next);
			if (next.resume) {
				setResuming(true);
				void next.chat
					.resumeStream()
					.catch(() => {})
					.finally(() => {
						// A superseded session must not clear the flag for the one now reconnecting.
						if (current.current === next) setResuming(false);
					});
			}
		}
	}, [pid, cid, conversation, session]);
	const active = session?.cid === cid ? session : null;
	const fallback = useMemo(
		() =>
			new Chat<ChatUIMessage>({
				id: 'none',
				messages: [],
				transport: new DefaultChatTransport<ChatUIMessage>({ api: streamUrl(pid, 'none') }),
			}),
		[pid],
	);
	// Re-rendering Markdown for every token is wasteful; batch store updates.
	const helpers = useChat({ chat: active?.chat ?? fallback, throttle: CHAT_UI_THROTTLE_MS });
	const live = helpers.status === 'submitted' || helpers.status === 'streaming';
	// The store is the truth while this tab streams, re-attaches, or waits for the
	// finalized record; otherwise the record takes over so a stale snapshot never
	// erases live output or resurrects a finished turn.
	const { hold = false } = options;
	useEffect(() => {
		if (!active || !conversation || conversation.id !== active.cid) return;
		if (live || resuming || hold) return;
		active.chat.messages = toUIMessages(conversation, pid);
	}, [active, conversation, live, resuming, hold, pid]);
	const client = useQueryClient();
	const savedSkill = helpers.messages
		.at(-1)
		?.parts.findLast((part) => part.type === 'data-permission' && part.data.saved_revision);
	const savedId = savedSkill?.type === 'data-permission' ? savedSkill.data.id : undefined;
	useEffect(() => {
		if (savedId) void client.invalidateQueries({ queryKey: projectKeys.integrations(pid) });
	}, [savedId, client, pid]);
	const { sendMessage } = helpers;
	const send = useCallback(
		async ({ text: content, attachments: filesToSend, skills, model }: ChatDraft) => {
			const attachments = filesToSend.map((file) => file.upload);
			if (active) active.failed = false;
			const files = attachments.map((file) => ({
				type: 'file' as const,
				filename: file.name,
				mediaType: file.mediaType,
				url: uploadDataUrl(file),
			}));
			await sendMessage(
				{
					text: content,
					files,
					...(skills.length > 0 && {
						metadata: { created_at: new Date().toISOString(), requested_skills: skills },
					}),
				},
				{
					body: {
						content,
						model,
						...(skills.length > 0 && {
							skills: skills.map(({ ref, revision }) => ({ ref, revision })),
						}),
						...(attachments.length > 0 && { attachments }),
					} satisfies TurnBody,
				},
			);
			return !(active?.failed ?? false);
		},
		[active, sendMessage],
	);
	const resume = useCallback(
		async (acknowledgeUncertain: boolean, model?: string) => {
			if (active) active.failed = false;
			await sendMessage(
				{ text: 'Continue the interrupted task.' },
				{
					body: {
						resume: true,
						model,
						acknowledge_uncertain: acknowledgeUncertain,
					} satisfies TurnBody,
				},
			);
			return !(active?.failed ?? false);
		},
		[active, sendMessage],
	);
	return { ...helpers, ready: active !== null, live, resuming, send, resume };
}
