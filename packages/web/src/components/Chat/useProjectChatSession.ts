import type { ChatDraft } from '@/lib/chatFiles';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
	chatRejection,
	conversationKeys,
	isTurnPending,
	refreshProject,
	useConversation,
	useConversationChat,
	useStopConversation,
} from '@/api/conversations';

type Submission = { cid: string; draft: ChatDraft; previousUserMessageId?: string };
type Recovery = 'retry' | 'restore';
type QueuedMessage = { id: string; cid: string | null; draft: ChatDraft; recovery?: Recovery };

/**
 * Joins the saved record and the live AI SDK session for one conversation. The
 * SDK store is the source of truth while this tab streams; the record takes over
 * once the server has finalized the turn, so a stale snapshot never erases live
 * output or resurrects an already-finished turn.
 */
export function useProjectChatSession(
	pid: string,
	cid: string | null,
	contextPending: boolean,
	callbacks: {
		onRestore: (draft: ChatDraft) => boolean;
		onError: (message: string, assistantId?: string) => void;
		onWorkingNotebook?: (notebookId: string) => void;
	},
) {
	const client = useQueryClient();
	const sending = useRef<Submission | null>(null);
	const [localTurn, setLocalTurn] = useState<{ cid: string; baseline: number } | null>(null);
	// Browser history can change cid without select(). Never dispatch another chat's draft.
	const [queue, setQueue] = useState<QueuedMessage[]>([]);
	const visible = useMemo(() => queue.filter((item) => item.cid === cid), [queue, cid]);
	const queued = visible.filter((item) => !item.recovery);
	const enqueue = useCallback(
		(draft: ChatDraft, forCid: string | null = cid, recovery?: Recovery) => {
			if (!forCid && recovery !== 'restore') return;
			const item = { cid: forCid, draft, id: crypto.randomUUID(), recovery };
			setQueue((current) => [...current, item]);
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
	const detail = useConversation(pid, cid, {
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
	const chat = useConversationChat(
		pid,
		conversation?.id === cid ? conversation : undefined,
		{
			onFinish: (finishedCid) => {
				// Also for a re-attached stream: the record still shows the turn as
				// pending, so hold the live result until a newer snapshot arrives.
				const baseline =
					client.getQueryState(conversationKeys.detail(pid, finishedCid))?.dataUpdatedAt ?? 0;
				setLocalTurn({ cid: finishedCid, baseline });
				void refreshProject(client, pid, finishedCid);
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
	const stop = useStopConversation(pid);
	const busy = chat.live || contextPending || recordPending || awaitingSnapshot;
	const conversationReady = !detail.isError && (!cid || (!detail.isPending && chat.ready));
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
			setLocalTurn({
				cid: id,
				baseline: client.getQueryState(conversationKeys.detail(pid, id))?.dataUpdatedAt ?? 0,
			});
			const submission = { cid: id, draft, previousUserMessageId: lastUserMessageId };
			sending.current = submission;
			try {
				return await sendMessage(draft);
			} finally {
				if (sending.current === submission) sending.current = null;
			}
		},
		[client, pid, sendMessage, lastUserMessageId],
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
	const next = queued[0];
	useEffect(() => {
		if (canSend && next) dispatch(next);
	}, [canSend, next, dispatch]);
	return {
		detail,
		ready: chat.ready,
		messages: chat.messages,
		live: chat.live,
		busy,
		canSend,
		canQueue,
		queue: queued,
		failed: visible.filter((item) => item.recovery),
		retry: dispatch,
		clearQueue: () => setQueue([]),
		// A failed first send has no conversation yet. Keep it with this composer on creation.
		attachDrafts: (id: string) =>
			setQueue((current) =>
				current.map((item) => (item.cid === null ? { ...item, cid: id } : item)),
			),
		enqueue,
		removeQueued: (id: string) => setQueue((current) => current.filter((item) => item.id !== id)),
		send,
		resume(id: string, acknowledgeUncertain: boolean) {
			setLocalTurn({
				cid: id,
				baseline: client.getQueryState(conversationKeys.detail(pid, id))?.dataUpdatedAt ?? 0,
			});
			sending.current = null;
			return chat.resume(acknowledgeUncertain);
		},
		async stop() {
			if (!cid) return;
			setQueue((current) => current.filter((item) => item.recovery));
			try {
				await stop.mutateAsync(cid);
			} finally {
				await chat.stop();
				setLocalTurn(null);
			}
		},
	};
}
