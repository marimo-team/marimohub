import type { SavedSkills } from '@/lib/agentSkills';
import { CHAT_LIMITS } from '@marimo-hub/core/chat/limits';
import { CHAT_FILE_COUNT } from '@marimo-hub/core/chat/attachments';
import { attachmentLimitMessage, emptyDraft, readChatFile } from '@/lib/chatFiles';
import type { ChatDraft } from '@/lib/chatFiles';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
	conversationKeys,
	toUIMessages,
	useConversations,
	useCreateConversation,
	useDeleteConversation,
	useDecidePermission,
	useDismissContinuation,
	useUpdateConversation,
} from '@/api/conversations';
import type {
	AddRepository,
	ChatRepository,
	ChatSkillPin,
	ConversationSummary,
	PermissionDecision,
} from '@/api/conversations';
import { useCapabilitiesQuery, useProjectContentQueries } from '@/api/hooks';
import { lastConversation } from './lastConversation';
import { findToolEntry, messageToolEntries } from './toolActivityModel';
import { useTranscriptScroll } from './useTranscriptScroll';
import { useProjectChatSession } from './useProjectChatSession';

const PANE_WIDTH_KEY = 'marimohub.chat.notebook-pane-width';

function hasDraft({ text, skills, attachments }: ChatDraft) {
	return Boolean(text || skills.length > 0 || attachments.length > 0);
}

function storedPaneWidth(): number {
	try {
		const value = Number(localStorage.getItem(PANE_WIDTH_KEY));
		return Number.isFinite(value) && value >= 30 && value <= 70 ? value : 50;
	} catch {
		return 50;
	}
}

export function useProjectChatController(pid: string) {
	const [projectQuery, notebooksQuery] = useProjectContentQueries(pid, {});
	const project = projectQuery.data;
	const { data: capabilities } = useCapabilitiesQuery();
	const client = useQueryClient();
	const [params, setParams] = useSearchParams();
	const cid = params.get('conversation');
	// The page redirects once capabilities report chat unavailable; until they
	// load, the list request would be a guaranteed 404 on such deployments.
	const list = useConversations(pid, { enabled: capabilities?.chat.available === true });
	const create = useCreateConversation(pid);
	const remove = useDeleteConversation(pid);
	const decide = useDecidePermission(pid);
	const update = useUpdateConversation(pid);
	const dismiss = useDismissContinuation(pid);
	const [messageDraft, setMessage] = useState<ChatDraft & { review?: ReadonlySet<ChatSkillPin> }>(
		emptyDraft,
	);
	const { text: draft, attachments, skills } = messageDraft;
	const setDraft = (text: string) => setMessage((current) => ({ ...current, text }));

	const [reading, setReading] = useState(false);
	const fileRead = useRef<symbol | null>(null);
	const clearDraft = () => {
		fileRead.current = null;
		setReading(false);
		setMessage(emptyDraft);
	};
	const restoreDraft = (message: ChatDraft) => {
		if (!fileRead.current) setMessage((current) => (hasDraft(current) ? current : message));
	};
	const [error, setMessageError] = useState<{ message: string; assistantId?: string } | null>(null);
	const setError = (message: string | null, assistantId?: string) =>
		setMessageError(message ? { message, assistantId } : null);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [permissionsOpen, setPermissionsOpen] = useState(false);
	const [deleting, setDeleting] = useState<ConversationSummary | null>(null);
	const [paneWidth, setPaneWidthState] = useState(storedPaneWidth);
	const mounted = useRef(true);
	const activeCid = useRef(cid);
	useLayoutEffect(() => {
		if (activeCid.current !== cid) {
			clearDraft();
			setError(null);
			activeCid.current = cid;
		}
	}, [cid]);
	useLayoutEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);
	const setPaneWidth = (width: number) => {
		setPaneWidthState(width);
		try {
			localStorage.setItem(PANE_WIDTH_KEY, String(width));
		} catch {
			// Storage can be blocked; the width then lasts for this page only.
		}
	};
	const setParam = (key: string, value: string | null, replace = false) => {
		const next = new URLSearchParams(params);
		if (value === null) next.delete(key);
		else next.set(key, value);
		setParams(next, { replace });
	};
	const draftOccupied = reading || hasDraft(messageDraft);
	const chat = useProjectChatSession(pid, cid, create.isPending || update.isPending, {
		draftOccupied,
		onRestore: restoreDraft,
		onError: setError,
		onWorkingNotebook: () => {
			if (cid) void client.invalidateQueries({ queryKey: conversationKeys.detail(pid, cid) });
			if (params.get('notebook') === '0') setParam('notebook', null, true);
		},
	});
	const { detail, messages, queue, busy, canSend, canQueue } = chat;
	const conversation = detail.data?.conversation;
	const inspect = params.get('inspect');
	// Until the live session has seeded its store, the saved record is the transcript.
	const transcript =
		messages.length > 0 || !conversation ? messages : toUIMessages(conversation, pid);
	const inspected = inspect ? findToolEntry(transcript, inspect) : undefined;
	// Only call it missing once the session is ready; a stale link must not flash
	// "not found" while the conversation is still loading.
	const inspectMissing = Boolean(
		inspect && cid && conversation?.id === cid && chat.ready && !inspected,
	);
	const setInspect = (toolCallId: string | null) =>
		setParam('inspect', toolCallId === inspect ? null : toolCallId);
	const paneOpen =
		Boolean(cid) &&
		(params.get('notebook') === '1' ||
			(params.get('notebook') !== '0' && Boolean(conversation?.working_notebook)));
	const setPaneOpen = (open: boolean) => setParam('notebook', open ? '1' : '0');
	const scroll = useTranscriptScroll(cid, params.get('message'));
	const alignTranscript = scroll.align;
	const composer = useRef<HTMLTextAreaElement>(null);
	const restored = useRef(false);
	useEffect(() => {
		if (restored.current) return;
		restored.current = true;
		if (cid) return;
		const remembered = lastConversation.recall(pid);
		if (remembered) setParams({ conversation: remembered }, { replace: true });
	}, [cid, pid, setParams]);
	useEffect(() => {
		lastConversation.remember(pid, detail.isError ? null : cid);
	}, [pid, cid, detail.isError]);
	useEffect(() => {
		alignTranscript();
	}, [cid, messages, busy, alignTranscript]);
	const last = messages.at(-1);
	const skillIssue = last?.metadata?.skill_issue;
	const latestAssistant = messages.findLast((message) => message.role === 'assistant');
	const latestTools = latestAssistant ? messageToolEntries(latestAssistant) : [];
	const latestWriting = Boolean(
		latestAssistant?.parts.some((part) => part.type === 'text' && part.text.trim()),
	);
	const conversations = list.data?.conversations ?? [];
	const home = !cid || (chat.ready && messages.length === 0 && !busy);
	// Reselecting a skill replaces its pin, clearing review for that selection only.
	const review = skills.filter((pin) => messageDraft.review?.has(pin));
	const canSubmit = review.length === 0 && !reading && (canSend || canQueue);
	const addFiles = async (files: File[]) => {
		if (files.length === 0 || fileRead.current) return;
		if (files.length + attachments.length > CHAT_FILE_COUNT) {
			setError(attachmentLimitMessage);
			return;
		}
		const request = Symbol('attachment read');
		fileRead.current = request;
		setReading(true);
		setError(null);
		try {
			const loaded = await Promise.all(files.map(readChatFile));
			if (fileRead.current === request)
				setMessage((current) => ({ ...current, attachments: [...current.attachments, ...loaded] }));
		} catch (cause) {
			if (fileRead.current === request) report(cause, 'Could not read the attachment.');
		} finally {
			if (fileRead.current === request) {
				fileRead.current = null;
				setReading(false);
			}
		}
	};
	const select = (id: string | null) => {
		if (id !== null && id === cid) return;
		setParams(id ? { conversation: id } : {});
		setError(null);
		clearDraft();
		chat.clearQueue();
	};
	const report = (cause: unknown, fallback: string) => {
		if (mounted.current && activeCid.current === cid)
			setError(cause instanceof Error ? cause.message : fallback);
	};
	const stopTurn = async () => {
		if (!cid) return;
		try {
			await chat.stop();
		} catch (cause) {
			report(cause, 'Could not stop the response.');
		}
	};
	const submit = async () => {
		const message = { text: draft.trim(), attachments, skills };
		if ((!message.text && attachments.length === 0) || !canSubmit || fileRead.current) return;
		clearDraft();
		setError(null);
		if (!canSend) {
			chat.enqueue(message);
			return;
		}
		scroll.follow();
		if (cid) {
			await chat.send(cid, message);
			return;
		}
		try {
			const created = await create.mutateAsync(
				message.text || attachments.map((file) => file.upload.name).join(', '),
			);
			if (!mounted.current || activeCid.current !== cid) return;
			// The new conversation's session mounts on the next render; the queue
			// delivers the message once it is ready.
			chat.enqueue(message, created.conversation.id);
			activeCid.current = created.conversation.id;
			setParams({ conversation: created.conversation.id }, { replace: true });
		} catch (cause) {
			if (mounted.current && activeCid.current === cid) {
				restoreDraft(message);
				setError(cause instanceof Error ? cause.message : 'Unable to send your message.');
			}
		}
	};
	const resume = async (acknowledgeUncertain: boolean) => {
		if (!cid) return false;
		setError(null);
		try {
			return await chat.resume(cid, acknowledgeUncertain);
		} catch (cause) {
			report(cause, 'Could not continue this task.');
			return false;
		}
	};
	const dismissTask = async () => {
		if (!cid) return;
		try {
			await dismiss.mutateAsync(cid);
		} catch (cause) {
			report(cause, 'Could not dismiss the task.');
		}
	};
	const showNotebook = async (notebookId: string) => {
		if (!cid) return;
		try {
			await update.mutateAsync({ cid, working_notebook: notebookId });
		} catch (cause) {
			report(cause, 'Could not open the notebook.');
			return;
		}
		if (!mounted.current || activeCid.current !== cid) return;
		const next = new URLSearchParams(params);
		next.set('notebook', '1');
		next.delete('inspect');
		setParams(next);
	};
	const setWorkingNotebook = async (notebookId: string | null) => {
		if (!cid) return;
		try {
			await update.mutateAsync({ cid, working_notebook: notebookId });
		} catch (cause) {
			report(cause, 'Could not open the notebook.');
			throw cause;
		}
	};
	const createWithContext = async (
		input: { add_repository: AddRepository } | { exclude_mcp_server: string },
	) => {
		const { conversation } = await create.mutateAsync(input);
		if (!mounted.current || activeCid.current !== cid) return;
		activeCid.current = conversation.id;
		setParams({ conversation: conversation.id }, { replace: true });
	};
	const addRepository = async (pin: AddRepository) => {
		if (cid) await update.mutateAsync({ cid, add_repository: pin });
		else await createWithContext({ add_repository: pin });
	};
	const removeRepository = async (pin: ChatRepository) => {
		if (!cid) return;
		try {
			await update.mutateAsync({ cid, remove_repository: pin });
		} catch {
			report(undefined, 'Could not remove the repository.');
		}
	};
	const setMcpExcluded = async (id: string, excluded: boolean) => {
		if (cid) await update.mutateAsync({ cid, mcp_server: { id, excluded } });
		else if (excluded) await createWithContext({ exclude_mcp_server: id });
	};
	const openPane = async () => {
		if (cid) {
			const next = new URLSearchParams(params);
			next.delete('inspect');
			next.set('notebook', paneOpen && !inspect ? '0' : '1');
			setParams(next);
			return;
		}
		try {
			const created = await create.mutateAsync('Notebook chat');
			if (!mounted.current || activeCid.current !== cid) return;
			activeCid.current = created.conversation.id;
			setParams({ conversation: created.conversation.id, notebook: '1' });
		} catch (cause) {
			report(cause, 'Could not create conversation.');
		}
	};
	const deleteSelected = async () => {
		if (!deleting) return;
		try {
			await remove.mutateAsync(deleting.id);
			if (!mounted.current) return;
			if (activeCid.current === deleting.id) select(null);
		} catch (cause) {
			report(cause, 'Could not delete conversation.');
		} finally {
			if (mounted.current) setDeleting(null);
		}
	};
	return {
		project,
		notebooks: notebooksQuery.data,
		capabilities,
		cid,
		list,
		detail,
		conversation,
		conversations,
		messages,
		queue,
		busy,
		canSend,
		canQueue,
		canSubmit,
		home,
		live: chat.live,
		latestTools,
		latestWriting,
		draft,
		setDraft,
		skills,
		review,
		skillsSaved: (saved: SavedSkills, refs: ReadonlySet<string>) => {
			setMessage((current) => {
				const review = new Set<ChatSkillPin>();
				const skills = current.skills.map((pin) => {
					if (!current.review?.has(pin)) {
						if (!refs.has(pin.ref)) return pin;
						if (pin.revision === saved.baseline && saved.unchanged.has(pin.name))
							return { ...pin, revision: saved.revision };
					}
					review.add(pin);
					return pin;
				});
				return { ...current, skills, review };
			});
		},
		addSkill: ({ name, ref, revision }: ChatSkillPin) => {
			const selected = skills.find((skill) => skill.name === name);
			if (!selected && skills.length >= CHAT_LIMITS.skillsPerTurn) {
				setError(`Select up to ${CHAT_LIMITS.skillsPerTurn} skills per message.`);
				return;
			}
			if (selected && (selected.ref !== ref || selected.revision === revision)) {
				setError('Remove the selected skill before selecting it again.');
				return;
			}
			setError(null);
			setMessage((current) => ({
				...current,
				skills: selected
					? current.skills.map((skill) => (skill.ref === ref ? { name, ref, revision } : skill))
					: [...current.skills, { name, ref, revision }],
			}));
			requestAnimationFrame(() => composer.current?.focus());
		},
		removeSkill: (ref: string) => {
			setError(null);
			setMessage((current) => ({
				...current,
				skills: current.skills.filter((skill) => skill.ref !== ref),
			}));
		},
		attachments,
		reading,
		addFiles,
		removeFile: (index: number) =>
			setMessage((current) => ({
				...current,
				attachments: current.attachments.filter((_, i) => i !== index),
			})),
		skillIssue,
		error:
			review.length > 0
				? 'Remove or reselect changed skills before sending.'
				: skillIssue && error?.assistantId === last?.id
					? null
					: (error?.message ?? (skillIssue ? null : conversation?.last_error)),
		composer,
		transcript,
		scroll,
		historyOpen,
		setHistoryOpen,
		permissionsOpen,
		setPermissionsOpen,
		deleting,
		setDeleting,
		deleteSelected,
		removing: remove.isPending,
		inspect,
		inspected,
		inspectMissing,
		setInspect,
		showNotebook,
		inspectPermalink: cid
			? `/projects/${encodeURIComponent(pid)}/chat?conversation=${encodeURIComponent(cid)}&inspect=${encodeURIComponent(inspect ?? '')}`
			: '',
		paneOpen,
		setPaneOpen,
		paneWidth,
		setPaneWidth,
		openPane,
		setMcpExcluded,
		addRepository,
		removeRepository,
		repositoryBusy: busy || update.isPending || create.isPending || Boolean(cid && !conversation),
		setWorkingNotebook,
		creating: create.isPending,
		failed: chat.failed,
		draftOccupied,
		restore: (item: (typeof chat.failed)[number]) => {
			if (item.recovery !== 'restore' || item.cid !== cid || draftOccupied || fileRead.current)
				return;
			chat.removeQueued(item.id);
			setMessage(item.draft);
			setError(null);
			composer.current?.focus();
		},
		retry: (item: (typeof chat.failed)[number]) => {
			if (item.recovery !== 'retry' || !canSend || item.cid !== cid) return;
			setError(null);
			chat.retry(item);
		},
		removeQueued: chat.removeQueued,
		select,
		stopTurn,
		submit,
		resume,
		dismissTask,
		pickPrompt: (prompt: string, pins?: ChatSkillPin[]) => {
			setMessage((current) => ({ ...current, text: prompt, skills: pins ?? current.skills }));
			composer.current?.focus();
		},
		decidePermission: (rid: string, decision: PermissionDecision) => {
			if (!cid) return Promise.resolve({ accepted: false });
			return decide.mutateAsync({ cid, rid, decision });
		},
	};
}
