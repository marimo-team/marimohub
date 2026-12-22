import { asRecord } from '@marimo-hub/core/validation';
import { readToolPreview } from './toolActivityModel';
import type { ChatUIMessage, ConversationMessage, ConversationKeys } from '@/api/conversations';
import type { ChatDraft } from '@/lib/chatFiles';
import { useScopedGeneration } from '@/hooks/useGeneration';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import {
	chatRejection,
	isTurnPending,
	refreshProject,
	useConversation,
	useConversationChat,
	useStopConversation,
} from '@/api/conversations';

type Submission = { cid: string; draft: ChatDraft; previousUserMessageId?: string };
type Recovery = 'retry' | 'restore';
type QueuedMessage = {
	id: string;
	cid: string | null;
	draft: ChatDraft;
	recovery?: Recovery;
	held?: boolean;
};

function startedSetup(message?: ChatUIMessage | ConversationMessage) {
	return (
		message?.role === 'assistant' &&
		message.parts.some((part) => {
			if (
				part.type !== 'dynamic-tool' ||
				part.toolName !== 'start_connection_setup' ||
				part.state !== 'output-available'
			)
				return false;
			const status = asRecord(readToolPreview(part.output))?.status;
			return status === 'pending' || status === 'manager_required';
		})
	);
}

function holdQueue(queue: QueuedMessage[], cid: string) {
	return queue.map((item) => (item.cid === cid && !item.recovery ? { ...item, held: true } : item));
}

function snapshotTime(client: QueryClient, keys: ConversationKeys, cid: string) {
	return client.getQueryState(keys.detail(cid))?.dataUpdatedAt ?? 0;
}

/**
 * Joins the saved record and the live AI SDK session for one conversation. The
 * SDK store is the source of truth while this tab streams; the record takes over
 * once the server has finalized the turn, so a stale snapshot never erases live
 * output or resurrects an already-finished turn.
 */
export function useProjectChatSession(
	keys: ConversationKeys,
	cid: string | null,
	contextPending: boolean,
	callbacks: {
		onRestore: (draft: ChatDraft) => boolean;
		onError: (message: string, assistantId?: string) => void;
		onWorkingNotebook?: (notebookId: string) => void;
	},
) {
	const { pid } = keys;
	const client = useQueryClient();
	const sending = useRef<Submission | null>(null);
	const turn = useScopedGeneration(cid);
	const [localTurn, setLocalTurn] = useState<{
		cid: string;
		baseline: number;
		model?: string;
	} | null>(null);
	// Browser history can change cid without select(). Never dispatch another chat's draft.
	const [queue, setQueue] = useState<QueuedMessage[]>([]);
	const visible = useMemo(() => queue.filter((item) => item.cid === cid), [queue, cid]);
	const queued = visible.filter((item) => !item.recovery);
	const enqueue = useCallback(
		(draft: ChatDraft, forCid: string | null = cid, recovery?: Recovery) => {
			if (!forCid && recovery !== 'restore') return;
			const item = { cid: forCid, draft, id: crypto.randomUUID(), recovery };
			setQueue((current) => [
				...current,
				{ ...item, held: !recovery && current.some((entry) => entry.cid === forCid && entry.held) },
			]);
		},
		[cid],
	);
	const recover = useCallback(
		({ draft, cid }: Submission, recovery: Recovery) => {
			if (!callbacks.onRestore(draft)) enqueue(draft, cid, recovery);
		},
		[callbacks, enqueue],
	);
	const interrupted = useRef<(Submission & { assistantId?: string }) | null>(null);
	const [live, setLive] = useState(false);
	const detail = useConversation(keys, cid, {
		pollWhileSending: contextPending,
		suspendPolling: live,
	});
	const conversation = detail.data?.conversation;
	const lastUserMessageId = conversation?.messages.findLast(
		(message) => message.role === 'user',
	)?.id;
	const recordPending = isTurnPending(conversation);
	// A finished stream can precede both the refreshed record and release of its claim.
	const awaitingSnapshot =
		localTurn?.cid === cid && (detail.dataUpdatedAt <= localTurn.baseline || recordPending);
	if (localTurn && !awaitingSnapshot) setLocalTurn(null);
	const chat = useConversationChat(
		pid,
		conversation?.id === cid ? conversation : undefined,
		{
			onFinish: (finishedCid, message) => {
				if (startedSetup(message)) setQueue((current) => holdQueue(current, finishedCid));
				// Also for a re-attached stream: the record still shows the turn as
				// pending, so hold the live result until a newer snapshot arrives.
				const baseline = snapshotTime(client, keys, finishedCid);
				setLocalTurn((turn) => ({
					cid: finishedCid,
					baseline,
					model: turn?.cid === finishedCid ? turn.model : undefined,
				}));
				void refreshProject(client, keys, finishedCid);
			},
			onError: (error, fromCid, assistantId) => {
				if (fromCid !== cid) return;
				const submission = sending.current?.cid === fromCid ? sending.current : null;
				const rejection = chatRejection(error);
				if (submission && rejection) {
					recover(submission, 'retry');
				} else if (submission) {
					interrupted.current = { ...submission, assistantId };
				}
				callbacks.onError(
					rejection ?? (error.message || 'Unable to send your message.'),
					assistantId,
				);
			},
			onWorkingNotebook: (notebookId, fromCid) => {
				if (fromCid === cid) callbacks.onWorkingNotebook?.(notebookId);
			},
		},
		{ hold: awaitingSnapshot },
	);
	useEffect(() => {
		setLive(chat.live);
	}, [chat.live]);
	const stop = useStopConversation(keys);
	const remote = recordPending && (!chat.live || chat.resuming);
	const reply = remote ? conversation?.messages.at(-1) : chat.messages.at(-1);
	const stopId =
		reply?.role === 'assistant' && (recordPending || reply.id !== conversation?.messages.at(-1)?.id)
			? reply.id
			: undefined;
	const waitingStop = useRef<((id?: string) => void) | null>(null);
	useEffect(() => {
		if (stopId || !chat.live) {
			waitingStop.current?.(chat.live ? stopId : undefined);
			waitingStop.current = null;
		}
	}, [stopId, chat.live]);
	useEffect(
		() => () => {
			waitingStop.current?.();
			waitingStop.current = null;
		},
		[cid],
	);
	const busy = chat.live || contextPending || recordPending || awaitingSnapshot;
	const conversationReady =
		keys.verified && !detail.isError && (!cid || (!detail.isPending && chat.ready));
	const canSend = !busy && conversationReady;
	const canQueue = !contextPending && chat.live && Boolean(cid) && conversationReady;
	useEffect(() => {
		const submission = interrupted.current;
		if (!submission || !canSend) return;
		interrupted.current = null;
		if (submission.cid !== cid) return;
		const reply = conversation?.messages.at(-1);
		if (submission.assistantId) {
			if (reply?.id === submission.assistantId && reply.metadata.skill_issue)
				recover(submission, 'restore');
		} else if (lastUserMessageId === submission.previousUserMessageId) {
			// A delayed claim could still arrive. Restoring must never send a second request.
			enqueue(submission.draft, cid, 'restore');
		}
	}, [canSend, conversation, cid, lastUserMessageId, recover, enqueue]);
	const { send: sendMessage } = chat;
	const send = useCallback(
		async (id: string, draft: ChatDraft) => {
			turn.bump();
			setLocalTurn({ cid: id, model: draft.model, baseline: snapshotTime(client, keys, id) });
			const submission = { cid: id, draft, previousUserMessageId: lastUserMessageId };
			sending.current = submission;
			try {
				return await sendMessage(draft);
			} finally {
				if (sending.current === submission) sending.current = null;
			}
		},
		[client, keys, sendMessage, lastUserMessageId, turn],
	);
	const dispatch = useCallback(
		(item: QueuedMessage) => {
			if (!item.cid || item.recovery === 'restore') return;
			setQueue((current) => current.filter((entry) => entry.id !== item.id));
			void send(item.cid, item.draft);
		},
		[send],
	);
	// onFinish can precede SDK readiness and server finalization; queue dispatch waits for both.
	const next = queued[0]?.held ? undefined : queued[0];
	// A disconnected stream may only reveal the handoff in the finalized record.
	if (cid && canSend && next && startedSetup(conversation?.messages.at(-1)))
		setQueue(holdQueue(queue, cid));
	useEffect(() => {
		if (canSend && next) dispatch(next);
	}, [canSend, next, dispatch]);
	return {
		detail,
		ready: chat.ready,
		messages: chat.messages,
		live: chat.live,
		canStop: Boolean(cid) && keys.verified && (chat.live || recordPending),
		busy,
		canSend,
		canQueue,
		queue: queued,
		pendingModel:
			queued.at(-1)?.draft.model ??
			(awaitingSnapshot && !recordPending ? localTurn.model : undefined),
		failed: visible.filter((item) => item.recovery),
		sendQueued: dispatch,
		clearQueue: () => setQueue((current) => current.filter((item) => item.held)),
		// A failed first send has no conversation yet. Keep it with this composer on creation.
		attachDrafts: (id: string) =>
			setQueue((current) =>
				current.map((item) => (item.cid === null ? { ...item, cid: id } : item)),
			),
		enqueue,
		removeQueued: (id: string) => setQueue((current) => current.filter((item) => item.id !== id)),
		send,
		resume(id: string, acknowledgeUncertain: boolean, model?: string) {
			turn.bump();
			setLocalTurn({ cid: id, model, baseline: snapshotTime(client, keys, id) });
			sending.current = null;
			return chat.resume(acknowledgeUncertain, model);
		},
		async stop() {
			if (!cid || waitingStop.current) return;
			const generation = turn.current();
			setQueue((current) => current.filter((item) => item.recovery || item.held));
			// Stop can be pressed before the first stream chunk assigns an assistant ID.
			let lastMessageId = stopId;
			if (!lastMessageId) {
				lastMessageId = await new Promise<string | undefined>((resolve) => {
					waitingStop.current = resolve;
				});
				if (!lastMessageId || !turn.isCurrent(generation)) return;
			}
			try {
				await stop.mutateAsync({ cid, lastMessageId });
			} finally {
				if (turn.isCurrent(generation)) {
					await chat.stop();
					if (turn.isCurrent(generation)) setLocalTurn(null);
				}
			}
		},
	};
}
