import { emptyDraft } from '@/lib/chatFiles';
import type { ChatDraft } from '@/lib/chatFiles';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
	conversationKeys,
	isTurnPending,
	refreshProject,
	useConversation,
	useConversationChat,
	useStopConversation,
} from '@/api/conversations';

type QueuedMessage = { id: string; cid: string; draft: ChatDraft };

/**
 * Joins the saved record and the live AI SDK session for one conversation. The
 * SDK store is the source of truth while this tab streams; the record takes over
 * once the server has finalized the turn, so a stale snapshot never erases live
 * output or resurrects an already-finished turn.
 */
export function useProjectChatSession(
	pid: string,
	cid: string | null,
	creating: boolean,
	callbacks: {
		onError: (error: Error, draft: ChatDraft) => void;
		onWorkingNotebook?: (notebookId: string) => void;
	},
) {
	const client = useQueryClient();
	const sending = useRef<{ cid: string; draft: ChatDraft } | null>(null);
	const [localTurn, setLocalTurn] = useState<{ cid: string; baseline: number } | null>(null);
	// Each entry remembers its conversation so a history navigation that changes
	// `cid` without `select()` cannot deliver it to the wrong conversation. Entries
	// for other conversations stay queued until their own is selected again; only an
	// explicit `select()` or stop discards them.
	const [queue, setQueue] = useState<QueuedMessage[]>([]);
	const queued = useMemo(() => queue.filter((item) => item.cid === cid), [queue, cid]);
	const [live, setLive] = useState(false);
	const detail = useConversation(pid, cid, {
		pollWhileSending: creating,
		suspendPolling: live,
	});
	const conversation = detail.data?.conversation;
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
			onError: (error, fromCid) => {
				if (fromCid !== cid) return;
				setLocalTurn(null);
				callbacks.onError(
					error,
					sending.current?.cid === fromCid ? sending.current.draft : emptyDraft,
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
	const busy = chat.live || creating || recordPending || awaitingSnapshot;
	const conversationReady = !detail.isError && (!cid || (!detail.isPending && chat.ready));
	const canSend = !busy && conversationReady;
	const canQueue = chat.live && Boolean(cid) && conversationReady;
	const { send: sendMessage } = chat;
	const send = useCallback(
		async (id: string, draft: ChatDraft) => {
			setLocalTurn({
				cid: id,
				baseline: client.getQueryState(conversationKeys.detail(pid, id))?.dataUpdatedAt ?? 0,
			});
			const submission = { cid: id, draft };
			sending.current = submission;
			try {
				return await sendMessage(
					draft.text,
					draft.attachments.map((file) => file.upload),
				);
			} finally {
				if (sending.current === submission) sending.current = null;
			}
		},
		[client, pid, sendMessage],
	);
	const dispatch = useCallback(
		(item: QueuedMessage) => {
			setQueue((current) => current.filter((entry) => entry.id !== item.id));
			void send(item.cid, item.draft);
		},
		[send],
	);
	// onFinish can precede SDK readiness and server finalization; queue dispatch waits for both.
	useEffect(() => {
		const next = queued[0];
		if (canSend && next) dispatch(next);
	}, [canSend, queued, dispatch]);
	return {
		detail,
		ready: chat.ready,
		messages: chat.messages,
		live: chat.live,
		busy,
		canSend,
		canQueue,
		queue: queued,
		clearQueue: () => setQueue([]),
		enqueue: (draft: ChatDraft, forCid: string | null = cid) => {
			if (!forCid) return;
			setQueue((current) => [...current, { id: crypto.randomUUID(), cid: forCid, draft }]);
		},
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
			setQueue([]);
			try {
				await stop.mutateAsync(cid);
			} finally {
				await chat.stop();
				setLocalTurn(null);
			}
		},
	};
}
