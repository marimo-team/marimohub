import { ChatUploadsSchema, decodeChatFile } from './attachments';
import type { ChatUpload } from './attachments';
import { truncateChatTitle } from './limits';
import { ulid } from 'ulidx';
import { z } from 'zod';
import type { ProjectIntegrationsService } from '../integrations/contracts';
import type { Bucket } from '../../ports/bucket';
import type { NotebookId, ProjectId, UserId } from '../../ids';
import { paths } from '../../paths';
import { sha256Hex } from '../../internal/sha256';
import { canonicalJson } from '../../internal/canonicalJson';
import { readStored } from '../../schema';
import { deleteByPrefix } from '../catalog/storage';
import { withCasRetry } from '../catalog/cas';
import {
	ConflictError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
	ValidationError,
} from '../../errors';
import {
	CHAT_LIMITS,
	ConversationContinuationSchema,
	MAX_EXCLUDED_MCP_SERVERS,
	ConversationIdSchema,
	ConversationIndexSchema,
	ConversationMessagePartSchema,
	ConversationObservationSchema,
	ConversationSchema,
	ConversationSelectionsSchema,
	StoredConversationSchema,
	conversationRecordLength,
	conversationTextLength,
	integrationSkillRef,
	isPinnedRepository,
	messageText,
	summarizeConversation,
} from './schema';
import type {
	ChatRepository,
	ChatRepositorySelection,
	ChatRating,
	ChatSkillPin,
	FeedbackTarget,
	Conversation,
	ConversationContinuation,
	ConversationMessage,
	ConversationMessagePart,
	ConversationPermission,
	ConversationSelections,
	ConversationSummary,
	ConsentDecision,
	SkillReview,
	StoredConversation,
} from './schema';

export interface ConversationServiceOptions {
	/** How long a claimed turn stays exclusive without a finish (60s–960s). */
	leaseDurationMs?: number;
	/** How often the turn owner re-reads its head for a stop request. */
	stopPollMs?: number;
}

export type TurnCheckpoint =
	| {
			type: 'loaded_skills';
			value: ChatSkillPin[];
			confirm: (skills: ChatSkillPin[]) => Promise<void>;
	  }
	| { type: 'skill_issue'; value: NonNullable<ConversationMessage['metadata']['skill_issue']> }
	| { type: 'tool_started'; id: string; name: string; skillReview?: SkillReview }
	| {
			type: 'tool_completed';
			id: string;
			name: string;
			result: string;
			outcome?: 'known' | 'uncertain';
			savedSkill?: Pick<SkillReview, 'integration_id' | 'expected_revision'> & { revision: string };
	  }
	| { type: 'paused'; reason: 'tool_limit' | 'context_limit' };

/** What a turn runner receives while it owns the claimed turn. */
export interface TurnContext {
	model?: string;
	assistantMessageId: string;
	resumeMessageId?: string;
	selections?: ConversationSelections;
	/** The saved task to continue, when this turn resumes an interrupted one. */
	continuation?: ConversationContinuation;
	/** An interrupted task retained as context without automatically resuming it. */
	review?: ConversationContinuation;
	/** Aborted when the user requests a stop from any replica, or the claim is lost. */
	stopSignal: AbortSignal;
	/** Replace the assistant message's parts. Serialized and fenced by the claim. */
	saveParts(parts: readonly ConversationMessagePart[]): Promise<void>;
	checkpoint(event: TurnCheckpoint): Promise<void>;
}

/**
 * Produces the assistant reply for one turn. Returns the final parts; the
 * service persists them and releases the claim.
 */
export type CompleteTurn = (
	messages: Conversation['messages'],
	turn: TurnContext,
) => Promise<readonly ConversationMessagePart[]>;

/** Thrown by a turn runner when it ends because the user asked it to stop. */
export class ChatTurnStoppedError extends ConflictError {
	constructor(message = 'The response was stopped.') {
		super(message);
		this.name = 'ChatTurnStoppedError';
	}
}

const RELEASED_TURN = {
	pending: undefined,
	permission_decisions: undefined,
	skill_decisions: undefined,
};
const DEFAULT_TITLE = 'New conversation';
const FAILED_MESSAGE =
	'The response stopped before it finished. Review tool activity and continue the saved task.';

interface ResumeOptions {
	resolveModel?: (saved: string | undefined) => string | undefined;
	authorizeRepositories?: (pins: readonly ChatRepositorySelection[]) => Promise<void>;
	selections?: ConversationSelections;
	acknowledgeUncertain?: boolean;
	readOnlyToolNames?: ReadonlySet<string>;
}

export interface ConversationContext {
	repositories?: ChatRepository[];
	excluded_mcp_servers?: string[];
	working_notebook?: NotebookId | null;
}

export function contextVersion(context: ConversationContext) {
	return sha256Hex(
		canonicalJson({
			repositories: context.repositories ?? [],
			excluded_mcp_servers: context.excluded_mcp_servers ?? [],
			working_notebook: context.working_notebook ?? null,
		}),
	);
}

export async function assertContextVersion(
	current: ConversationContext,
	changes: ConversationContext,
	version?: string,
) {
	if (!changes.repositories && !changes.excluded_mcp_servers && version === undefined) return;
	if (version !== (await contextVersion(current)))
		throw new ConflictError('Conversation context changed. Refresh and try again.');
}

function applyContext(head: Conversation, context: ConversationContext) {
	const { repositories, excluded_mcp_servers, working_notebook } = context;
	if (repositories) {
		if (
			repositories.length > CHAT_LIMITS.repositories ||
			repositories.some((pin, i) =>
				repositories.slice(0, i).some((other) => sameRepositoryPin(pin, other)),
			)
		)
			throw new ValidationError('Too many or duplicate repository pins');
		head.repositories = repositories.length > 0 ? repositories : undefined;
	}
	if (excluded_mcp_servers) {
		if (
			excluded_mcp_servers.length > MAX_EXCLUDED_MCP_SERVERS ||
			new Set(excluded_mcp_servers).size !== excluded_mcp_servers.length
		)
			throw new ValidationError('Too many or duplicate excluded MCP servers');
		head.excluded_mcp_servers = excluded_mcp_servers.length > 0 ? excluded_mcp_servers : undefined;
	}
	if (working_notebook !== undefined) head.working_notebook = working_notebook ?? undefined;
}

export function sameRepositoryPin(a: ChatRepository, b: ChatRepository) {
	return (
		a.repository === b.repository &&
		a.ref === b.ref &&
		JSON.stringify(a.paths) === JSON.stringify(b.paths)
	);
}

function interruptAssistant(head: StoredConversation) {
	const last = head.messages.at(-1);
	if (last?.role !== 'assistant') return;
	last.parts = last.parts.filter((part) => part.type !== 'text' || part.text.trim());
	if (last.parts.length === 0 && !last.metadata.skill_issue && !last.metadata.loaded_skills?.length)
		head.messages.pop();
	for (const part of last.parts) {
		if (part.type === 'text' && part.state === 'streaming') part.state = 'done';
		if (
			part.type === 'dynamic-tool' &&
			(part.state === 'input-streaming' || part.state === 'input-available')
		) {
			part.state = 'output-error';
			part.errorText = 'The response stopped before a tool result was recorded.';
		}
		if (part.type === 'data-permission' && part.data.status === 'open')
			part.data.status = 'cancelled';
	}
}

function assistantMessage(conversation: Conversation, messageId: string) {
	return conversation.messages.find((item) => item.id === messageId && item.role === 'assistant');
}

function withoutFeedback(head: StoredConversation) {
	return JSON.stringify({
		...head,
		feedback_targets: undefined,
		messages: head.messages.map((message) => ({
			...message,
			metadata: { ...message.metadata, rating: undefined },
		})),
	});
}

function feedbackTarget(head: StoredConversation, expected: FeedbackTarget) {
	return head.feedback_targets?.find(
		(item) => item.traceId === expected.traceId && item.destinationId === expected.destinationId,
	);
}

export class ConversationService {
	private readonly leaseDurationMs: number;
	private readonly stopPollMs: number;
	constructor(
		private readonly bucket: Bucket,
		private readonly now: () => number = Date.now,
		options: ConversationServiceOptions = {},
	) {
		this.leaseDurationMs = options.leaseDurationMs ?? 240_000;
		this.stopPollMs = options.stopPollMs ?? 2000;
		if (
			!Number.isSafeInteger(this.leaseDurationMs) ||
			this.leaseDurationMs < 60_000 ||
			this.leaseDurationMs > 960_000
		)
			throw new ValidationError('Conversation lease must be between 60 and 960 seconds');
	}

	private key(pid: ProjectId, owner: UserId, id: string): string {
		if (!ConversationIdSchema.safeParse(id).success)
			throw new NotFoundError('Conversation not found');
		return paths.conversation(pid, owner, id);
	}

	private indexKey(pid: ProjectId, owner: UserId): string {
		return paths.conversationIndex(pid, owner);
	}

	private live(pending: StoredConversation['pending']): boolean {
		return pending !== undefined && Date.parse(pending.expires_at) > this.now();
	}

	private async read(pid: ProjectId, owner: UserId, id: string) {
		const key = this.key(pid, owner, id);
		const body = await this.bucket.get(key);
		if (!body) throw new NotFoundError('Conversation not found');
		const conversation = await readStored(StoredConversationSchema, body, key);
		if (conversation.deleted_at) throw new NotFoundError('Conversation not found');
		const task = conversation.continuation;
		if (task && !this.live(conversation.pending)) {
			// A pause checkpoint can precede the final write that releases the turn.
			if (conversation.pending || task.status === 'running') {
				Object.assign(conversation, RELEASED_TURN);
				task.status = 'paused';
				task.reason = 'interrupted';
				interruptAssistant(conversation);
			}
			if (task.unresolved_calls.length > 0) task.status = 'needs_review';
		}
		return { key, body, conversation };
	}

	private mutate(
		pid: ProjectId,
		owner: UserId,
		id: string,
		change: (head: StoredConversation) => void | false | Promise<void | false>,
	): Promise<StoredConversation> {
		return withCasRetry(this.bucket, async (cas) => {
			const { key, body, conversation } = await this.read(pid, owner, id);
			if ((await change(conversation)) === false) return conversation;
			const next = StoredConversationSchema.parse(conversation);
			await cas.put(key, JSON.stringify(next), { onlyIfEtagMatches: body.etag });
			return next;
		});
	}

	/** Rewrite the per-user index; `change` returns null to leave it as is. */
	private mutateIndex(
		pid: ProjectId,
		owner: UserId,
		change: (ids: readonly string[]) => Promise<string[] | null> | string[] | null,
	): Promise<void> {
		const key = this.indexKey(pid, owner);
		return withCasRetry(this.bucket, async (cas) => {
			const head = await this.bucket.get(key);
			const ids = head ? (await readStored(ConversationIndexSchema, head, key)).ids : [];
			const next = await change(ids);
			if (next === null) return;
			await cas.put(
				key,
				JSON.stringify({ schema_version: 1, ids: next }),
				head ? { onlyIfEtagMatches: head.etag } : { onlyIfNotExists: true },
			);
		});
	}

	private async liveIds(pid: ProjectId, owner: UserId, ids: readonly string[]) {
		const live = await Promise.all(
			ids.map(async (id) => {
				try {
					await this.read(pid, owner, id);
					return id;
				} catch (error) {
					if (error instanceof NotFoundError) return null;
					throw error;
				}
			}),
		);
		return live.filter((id): id is string => id !== null);
	}

	async list(pid: ProjectId, owner: UserId): Promise<ConversationSummary[]> {
		const key = this.indexKey(pid, owner);
		const index = await this.bucket.get(key);
		const ids = index ? (await readStored(ConversationIndexSchema, index, key)).ids : [];
		const entries = await Promise.all(
			ids.map(async (id) => {
				try {
					return summarizeConversation(
						ConversationSchema.parse((await this.read(pid, owner, id)).conversation),
					);
				} catch (error) {
					if (error instanceof NotFoundError) return null;
					throw error;
				}
			}),
		);
		return entries
			.filter((entry): entry is ConversationSummary => entry !== null)
			.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
	}

	async get(pid: ProjectId, owner: UserId, id: string): Promise<Conversation> {
		return ConversationSchema.parse((await this.read(pid, owner, id)).conversation);
	}

	async create(
		pid: ProjectId,
		owner: UserId,
		title?: string,
		context: ConversationContext = {},
	): Promise<Conversation> {
		const trimmed = (title ?? DEFAULT_TITLE).trim();
		if (trimmed.length === 0 || trimmed.length > 120)
			throw new ValidationError('Title must contain 1–120 characters');
		const timestamp = new Date(this.now()).toISOString();
		const conversation: Conversation = {
			schema_version: 1,
			id: ulid(),
			title: trimmed,
			created_at: timestamp,
			updated_at: timestamp,
			messages: [],
		};
		applyContext(conversation, context);
		ConversationSchema.parse(conversation);
		const key = this.key(pid, owner, conversation.id);
		const indexKey = this.indexKey(pid, owner);
		try {
			await this.bucket.put(
				key,
				JSON.stringify({ ...conversation, auto_title: title === undefined }),
				{ onlyIfNotExists: true },
			);
			await this.mutateIndex(pid, owner, async (stale) => {
				const ids = await this.liveIds(pid, owner, stale);
				if (ids.length >= CHAT_LIMITS.conversationsPerProject)
					throw new ResourceExhaustedError(
						`Project conversation limit reached (${CHAT_LIMITS.conversationsPerProject} per person)`,
					);
				return [...ids, conversation.id];
			});
			return conversation;
		} catch (error) {
			// A lost PUT response may still have committed the head or published the
			// ID; check the index before cleaning up the orphan.
			let published: boolean;
			try {
				const head = await this.bucket.get(indexKey);
				published = head
					? (await readStored(ConversationIndexSchema, head, indexKey)).ids.includes(
							conversation.id,
						)
					: false;
			} catch {
				throw error;
			}
			if (published) return this.get(pid, owner, conversation.id);
			await this.bucket.delete(key);
			throw error;
		}
	}

	async delete(pid: ProjectId, owner: UserId, id: string): Promise<void> {
		const key = this.key(pid, owner, id);
		const body = await this.bucket.get(key);
		if (!body) throw new NotFoundError('Conversation not found');
		const conversation = await readStored(StoredConversationSchema, body, key);
		if (!conversation.deleted_at) {
			if (this.live(conversation.pending))
				throw new ConflictError('Wait for the active response before deleting this conversation');
			try {
				await this.bucket.put(
					key,
					JSON.stringify({ ...conversation, deleted_at: new Date(this.now()).toISOString() }),
					{ onlyIfEtagMatches: body.etag },
				);
			} catch (error) {
				if (error instanceof PreconditionFailedError)
					throw new ConflictError('Conversation changed; refresh and retry');
				throw error;
			}
		}
		await this.mutateIndex(pid, owner, (ids) =>
			ids.includes(id) ? ids.filter((entry) => entry !== id) : null,
		);
		await deleteByPrefix(this.bucket, paths.conversationAttachments(pid, owner, id));
		await this.bucket.delete(key);
	}

	async attachment(pid: ProjectId, owner: UserId, id: string, fileId: string) {
		const { conversation } = await this.read(pid, owner, id);
		const file = conversation.messages
			.flatMap((message) => message.metadata.attachments ?? [])
			.find((item) => item.id === fileId);
		if (!file) throw new NotFoundError('Attachment not found');
		const body = await this.bucket.get(paths.conversationAttachments(pid, owner, id) + file.id);
		if (!body) throw new NotFoundError('Attachment not found');
		return { file, bytes: await body.bytes() };
	}

	async rateMessage(
		pid: ProjectId,
		owner: UserId,
		cid: string,
		messageId: string,
		rating: ChatRating | null,
	) {
		const head = await this.mutate(pid, owner, cid, (conversation) => {
			const message = assistantMessage(conversation, messageId);
			if (!message) throw new NotFoundError('Assistant message not found');
			if (this.live(conversation.pending) && message === conversation.messages.at(-1))
				throw new ConflictError('Wait for this response to finish');
			message.metadata.rating = rating ?? undefined;
		});
		return {
			targets: head.feedback_targets?.filter((target) => target.messageId === messageId) ?? [],
		};
	}

	async recordTraceExport(pid: ProjectId, owner: UserId, cid: string, target: FeedbackTarget) {
		let rating: ChatRating | undefined;
		await this.mutate(pid, owner, cid, (conversation) => {
			const reply = assistantMessage(conversation, target.messageId);
			if (!reply || feedbackTarget(conversation, target)) {
				rating = undefined;
				return false;
			}
			rating = reply.metadata.rating;
			(conversation.feedback_targets ??= []).push(target);
		});
		return rating;
	}

	async confirmFeedback(
		pid: ProjectId,
		owner: UserId,
		cid: string,
		expected: FeedbackTarget,
		synced: FeedbackTarget['synced'],
	) {
		let accepted = false;
		await this.mutate(pid, owner, cid, (head) => {
			const target = feedbackTarget(head, expected);
			const rating = head.messages.find((item) => item.id === expected.messageId)?.metadata.rating;
			accepted =
				!!target &&
				!target.obsoleteId &&
				target.synced?.id === expected.synced?.id &&
				rating === synced?.rating;
			if (accepted && target) {
				target.obsoleteId = target.synced?.id;
				target.synced = synced;
			} else if (target && synced) {
				(target.rejectedIds ??= []).push(synced.id);
			}
		});
		return accepted;
	}

	async confirmFeedbackRemoval(
		pid: ProjectId,
		owner: UserId,
		cid: string,
		expected: FeedbackTarget,
		id: string,
	) {
		await this.mutate(pid, owner, cid, (head) => {
			const target = feedbackTarget(head, expected);
			if (!target) return false;
			if (target.obsoleteId === id) target.obsoleteId = undefined;
			else if (target.rejectedIds?.includes(id))
				target.rejectedIds = target.rejectedIds.filter((item) => item !== id);
			else return false;
		});
	}

	async updateContext(
		pid: ProjectId,
		owner: UserId,
		id: string,
		context: ConversationContext,
		version?: string,
		integrations?: Pick<ProjectIntegrationsService, 'list'>,
	): Promise<Conversation> {
		return ConversationSchema.parse(
			await this.mutate(pid, owner, id, async (head) => {
				await assertContextVersion(head, context, version);
				if (context.repositories && this.live(head.pending))
					throw new ConflictError(
						'Wait for the response to finish before changing repository context',
					);
				let exclusions = context.excluded_mcp_servers;
				if (exclusions && exclusions.length > MAX_EXCLUDED_MCP_SERVERS) {
					// The active catalog omits disabled and shadowed servers whose exclusions must survive.
					if (!integrations) throw new ValidationError('Too many excluded MCP servers');
					const existing = new Set<string>((await integrations.list(pid)).map((entry) => entry.id));
					const previous = new Set(head.excluded_mcp_servers);
					if (exclusions.some((id) => !previous.has(id) && !existing.has(id)))
						throw new NotFoundError('MCP server not found');
					exclusions = exclusions.filter((id) => existing.has(id));
				}
				applyContext(head, { ...context, excluded_mcp_servers: exclusions });
				head.updated_at = new Date(this.now()).toISOString();
			}),
		);
	}

	async setWorkingNotebook(pid: ProjectId, owner: UserId, id: string, notebook: NotebookId | null) {
		return this.updateContext(pid, owner, id, { working_notebook: notebook });
	}

	async selectCreatedNotebook(
		pid: ProjectId,
		owner: UserId,
		id: string,
		assistantId: string,
		notebook: NotebookId,
	): Promise<boolean> {
		let selected = false;
		await this.mutate(pid, owner, id, (head) => {
			selected =
				!head.working_notebook &&
				this.live(head.pending) &&
				!head.pending?.stop_requested &&
				head.messages.at(-1)?.id === assistantId;
			if (!selected) return false;
			head.working_notebook = notebook;
			head.updated_at = new Date(this.now()).toISOString();
		});
		return selected;
	}

	/** Drop the saved task without resuming it. Refused while a turn is running. */
	async dismissContinuation(
		pid: ProjectId,
		owner: UserId,
		id: string,
		expectedLastMessageId?: string,
	): Promise<Conversation> {
		let lastMessageId = expectedLastMessageId;
		return ConversationSchema.parse(
			await this.mutate(pid, owner, id, (head) => {
				if (this.live(head.pending))
					throw new ConflictError('Wait for the active response before dismissing the task');
				if (!head.continuation && !head.last_error) return false;
				// A resumed task keeps its origin ID but appends a new turn.
				lastMessageId ??= head.messages.at(-1)?.id;
				if (head.messages.at(-1)?.id !== lastMessageId)
					throw new ConflictError('Conversation changed; refresh and retry');
				head.continuation = undefined;
				head.last_error = undefined;
				head.updated_at = new Date(this.now()).toISOString();
			}),
		);
	}

	/** A stop after a publication claim prevents further work but cannot cancel that write. */
	async requestStop(
		pid: ProjectId,
		owner: UserId,
		id: string,
		options: {
			expectedLastMessageId?: string;
			stopLocal?: (assistantId: string) => void;
		} = {},
	): Promise<boolean> {
		let turnId: string | undefined;
		const head = await this.mutate(pid, owner, id, (head) => {
			if (!this.live(head.pending)) return false;
			if (
				options.expectedLastMessageId !== undefined &&
				head.messages.at(-1)?.id !== options.expectedLastMessageId
			)
				return false;
			turnId ??= head.pending!.id;
			if (turnId !== head.pending!.id) return false;
			head.pending!.stop_requested = true;
		});
		const stopped =
			head.pending?.id === turnId &&
			!!head.pending?.stop_requested &&
			!head.skill_decisions?.some((entry) => entry.publication === 'publishing');
		const last = head.messages.at(-1);
		if (stopped && last?.role === 'assistant') options.stopLocal?.(last.id);
		return stopped;
	}

	/**
	 * The consent card for `requestId` on the running turn, or why it cannot be
	 * answered: `missing` (not on the saved head yet, or the turn is over),
	 * `expired` (past its deadline), or `closed` (already settled).
	 */
	private openPermission(
		head: StoredConversation,
		requestId: string,
		poll = false,
	): { permission: ConversationPermission; turnId: string } | 'missing' | 'expired' | 'closed' {
		if (!this.live(head.pending)) return 'missing';
		if (head.pending?.stop_requested) return 'closed';
		const message = head.messages.at(-1);
		if (message?.role !== 'assistant') return 'missing';
		const part = message.parts.find(
			(part) => part.type === 'data-permission' && part.id === requestId,
		);
		if (part?.type !== 'data-permission') {
			// A card from an earlier turn is settled; one not saved anywhere may still be in flight.
			const earlier = head.messages.some((message) =>
				message.parts.some((part) => part.type === 'data-permission' && part.id === requestId),
			);
			return earlier ? 'closed' : 'missing';
		}
		if ((part.data.kind === 'skill_update') !== Boolean(part.data.skill_review)) return 'closed';
		// The deadline closes submissions. A final poll can still collect a saved decision.
		if (
			Date.parse(part.data.expires_at) <= this.now() &&
			!(poll && this.recordedDecision(head, head.pending!.id, requestId, part.data.skill_review))
		)
			return 'expired';
		if (['expired', 'cancelled', 'unavailable', 'denied'].includes(part.data.status))
			return 'closed';
		return { permission: part.data, turnId: head.pending!.id };
	}

	private claimSkillPublication(head: StoredConversation, id: string, review: SkillReview) {
		const open = this.openPermission(head, id);
		if (typeof open === 'string') throw new ConflictError('Skill approval is no longer current');
		const entry = this.recordedSkillDecision(head, open.turnId, id, review);
		if (
			open.permission.status !== 'open' ||
			canonicalJson(open.permission.skill_review) !== canonicalJson(review) ||
			!entry ||
			entry.publication ||
			entry.answer.action !== 'approve'
		)
			throw new ConflictError('Skill approval is no longer current');
		entry.publication = 'publishing';
	}

	private recordedSkillDecision(
		head: StoredConversation,
		turnId: string,
		requestId: string,
		review: SkillReview,
	) {
		// Each edit replaces the diff on the same transcript part.
		return head.skill_decisions?.find(
			(entry) =>
				entry.turn_id === turnId &&
				entry.request_id === requestId &&
				entry.answer.review_id === review.review_id,
		);
	}

	private recordedDecision(
		head: StoredConversation,
		turnId: string,
		requestId: string,
		review?: SkillReview,
	) {
		if (review) return this.recordedSkillDecision(head, turnId, requestId, review)?.answer;
		return head.permission_decisions?.find(
			(entry) => entry.turn_id === turnId && entry.request_id === requestId,
		)?.decision;
	}

	/**
	 * Record a consent decision for a card of the running turn. `missing` means
	 * the card is not on the saved head yet; a caller that just saw it stream may
	 * retry briefly before treating the request as closed.
	 */
	async decidePermission(
		pid: ProjectId,
		owner: UserId,
		id: string,
		requestId: string,
		decision: ConsentDecision,
		authorizeSkillReview?: () => Promise<void>,
	): Promise<'accepted' | 'rejected' | 'missing'> {
		const isSkillReview = typeof decision === 'object';
		let outcome: 'accepted' | 'rejected' | 'missing' = 'rejected';
		await this.mutate(pid, owner, id, async (head) => {
			outcome = 'rejected';
			// A different credential may answer the turn. Recheck it on every CAS attempt.
			if (isSkillReview) {
				if (!authorizeSkillReview) return false;
				await authorizeSkillReview();
			}
			const open = this.openPermission(head, requestId);
			if (open === 'missing') {
				// A turn that is over cannot gain a card; only a live turn is worth a retry.
				outcome = this.live(head.pending) ? 'missing' : 'rejected';
				return false;
			}
			if (typeof open === 'string') return false;
			const review = open.permission.skill_review;
			const existing = this.recordedDecision(head, open.turnId, requestId, review);
			if (isSkillReview) {
				if (!review) return false;
				// A replacement diff can stream before its write has displaced the previous one.
				if (decision.review_id !== review.review_id) {
					if (typeof existing === 'object' && existing.action === 'edit') outcome = 'missing';
					return false;
				}
				if (
					decision.action === 'edit' &&
					(decision.content === review.previous_content || decision.content === review.content)
				)
					return false;
			} else if (review) return false;
			if (existing) {
				outcome = canonicalJson(existing) === canonicalJson(decision) ? 'accepted' : 'rejected';
				return false;
			}
			if (open.permission.status !== 'open') return false;
			const key = { turn_id: open.turnId, request_id: requestId };
			if (!isSkillReview) {
				(head.permission_decisions ??= []).push({ ...key, decision });
			} else {
				head.skill_decisions = [
					...(head.skill_decisions ?? []).filter((entry) => entry.request_id !== requestId),
					{ ...key, answer: decision },
				];
			}
			outcome = 'accepted';
		});
		return outcome;
	}

	/** The turn owner polls this to pick up decisions recorded by any replica. */
	async permissionDecision(
		pid: ProjectId,
		owner: UserId,
		id: string,
		requestId: string,
		expectedReview?: SkillReview,
	): Promise<ConsentDecision | 'expired' | 'cancelled' | undefined> {
		let head: StoredConversation;
		try {
			head = (await this.read(pid, owner, id)).conversation;
		} catch (error) {
			if (error instanceof NotFoundError) return 'cancelled';
			throw error;
		}
		const open = this.openPermission(head, requestId, true);
		// The card streams before the head write lands: no card on a live turn is
		// "no decision yet", not a cancellation.
		if (open === 'missing') return this.live(head.pending) ? undefined : 'cancelled';
		if (open === 'closed') return 'cancelled';
		if (open === 'expired') return 'expired';
		const review = open.permission.skill_review;
		if (expectedReview) {
			if (!review) return 'cancelled';
			if (expectedReview.review_id !== review.review_id) return undefined;
			if (canonicalJson(expectedReview) !== canonicalJson(review)) return 'cancelled';
		} else if (review) return undefined;
		return this.recordedDecision(head, open.turnId, requestId, review);
	}

	async resume(
		pid: ProjectId,
		owner: UserId,
		id: string,
		complete: CompleteTurn,
		options: ResumeOptions = {},
	): Promise<Conversation> {
		return this.send(pid, owner, id, 'Continue the interrupted task.', complete, {
			...options,
			resume: true,
		});
	}

	/**
	 * Run one assistant turn: append the user message, claim the turn with a
	 * lease, let `complete` stream parts into the empty assistant message, then
	 * release the claim. Every head write during the turn is fenced by the claim
	 * id, so a reclaimed or deleted conversation stops a stale runner.
	 */
	async send(
		pid: ProjectId,
		owner: UserId,
		id: string,
		content: string,
		complete: CompleteTurn,
		options: ResumeOptions & { attachments?: ChatUpload[]; resume?: boolean } = {},
	): Promise<Conversation> {
		const uploads = ChatUploadsSchema.parse(options.attachments ?? []);
		const text = content.trim() || uploads.map((file) => file.name).join(', ');
		if (!text || text.length > CHAT_LIMITS.messageCharacters)
			throw new ValidationError(
				`Message must contain 1–${CHAT_LIMITS.messageCharacters} characters`,
			);
		const readOnly = options.readOnlyToolNames ?? new Set<string>();
		const { key, body, conversation: previous } = await this.read(pid, owner, id);
		if (this.live(previous.pending)) throw new ConflictError('A response is already in progress');
		if (options.resume && !previous.continuation)
			throw new ConflictError('There is no interrupted task to resume');
		if (
			options.resume &&
			previous.continuation!.unresolved_calls.length > 0 &&
			!options.acknowledgeUncertain
		)
			throw new ConflictError(
				'A tool may have completed without a saved result. Inspect its resources and acknowledge the uncertainty before resuming.',
			);
		// A new message after an interruption keeps the old task visible to the model
		// without resuming it, unless only read-only calls were left unresolved.
		const review =
			!options.resume &&
			previous.continuation?.unresolved_calls.some(({ name }) => !readOnly.has(name))
				? previous.continuation
				: undefined;
		if (
			conversationTextLength(previous.messages) + text.length + CHAT_LIMITS.answerCharacters >
				CHAT_LIMITS.conversationCharacters ||
			conversationRecordLength(previous.messages) > CHAT_LIMITS.conversationRecordCharacters ||
			previous.messages.length > CHAT_LIMITS.messagesPerConversation
		)
			throw new ValidationError('Conversation is full; start a new conversation');

		const savedTask = options.resume ? previous.continuation : review;
		const savedSelections = options.resume ? savedTask?.selections : undefined;
		const skills = options.selections?.skills ?? savedSelections?.skills;
		// A resume cannot acquire a later pin or restore access to one that was removed.
		const repositories =
			options.selections?.repositories ??
			(options.resume
				? savedSelections?.repositories?.filter(
						(pin) =>
							!isPinnedRepository(pin) ||
							previous.repositories?.some((current) => sameRepositoryPin(current, pin)),
					)
				: previous.repositories);
		const turnSelections =
			skills?.length || repositories?.length
				? ConversationSelectionsSchema.parse({ skills, repositories })
				: undefined;
		// Check the exact selections fenced by the claim's ETag before appending a message.
		if (turnSelections?.repositories?.length)
			await options.authorizeRepositories?.(turnSelections.repositories);
		// Acknowledged uncertain calls stay on the head until this turn ends, so a
		// failure here still leaves them listed for review.
		const carried = new Set(
			options.resume ? previous.continuation!.unresolved_calls.map((call) => call.id) : [],
		);
		const timestamp = new Date(this.now()).toISOString();
		const turnId = ulid();
		const files = uploads.map((upload) => {
			const bytes = decodeChatFile(upload);
			return {
				bytes,
				metadata: {
					id: crypto.randomUUID(),
					name: upload.name,
					mediaType: upload.mediaType,
					size: bytes.length,
				},
			};
		});
		const requested = turnSelections?.skills?.flatMap(({ name, ref, revision }) =>
			ref && revision ? [{ name, ref, revision }] : [],
		);
		const userMessageId = ulid();
		const assistantId = ulid();
		const claimed: StoredConversation = StoredConversationSchema.parse({
			...previous,
			model: options.resolveModel ? options.resolveModel(previous.model) : previous.model,
			title:
				previous.messages.length === 0 && (previous.auto_title ?? previous.title === DEFAULT_TITLE)
					? truncateChatTitle(content.trim()) || 'Chat with attachments'
					: previous.title,
			auto_title: undefined,
			updated_at: timestamp,
			...RELEASED_TURN,
			last_error: undefined,
			continuation: {
				status: 'running',
				// A follow-up reviews the pending task without changing its resume context.
				origin_message_id: savedTask ? savedTask.origin_message_id : userMessageId,
				selections: review ? review.selections : turnSelections,
				task: savedTask?.task ?? text,
				observations: savedTask?.observations ?? [],
				omitted_observations: savedTask?.omitted_observations,
				unresolved_calls: savedTask?.unresolved_calls ?? [],
			},
			messages: [
				...previous.messages,
				{
					id: userMessageId,
					role: 'user',
					metadata: {
						created_at: timestamp,
						...(requested?.length && { requested_skills: requested }),
						...(files.length > 0 && { attachments: files.map((file) => file.metadata) }),
					},
					parts: content.trim() ? [{ type: 'text', text }] : [],
				},
				{ id: assistantId, role: 'assistant', metadata: { created_at: timestamp }, parts: [] },
			],
		} satisfies StoredConversation);
		const staged: string[] = [];
		try {
			for (const file of files) {
				const fileKey = paths.conversationAttachments(pid, owner, id) + file.metadata.id;
				staged.push(fileKey);
				await this.bucket.put(fileKey, file.bytes, { onlyIfNotExists: true });
			}
		} catch (error) {
			// A failed acknowledgement may follow a successful write. Only a collision proves the key belongs to another upload.
			if (error instanceof PreconditionFailedError) staged.pop();
			if (staged.length > 0) await this.bucket.delete(staged);
			throw error;
		}
		let claimMayHaveCommitted = false;
		try {
			let etag: string | undefined = body.etag;
			const newMessages = claimed.messages.slice(previous.messages.length);
			await withCasRetry(
				this.bucket,
				async (cas) => {
					if (etag === undefined) {
						const latest = await this.read(pid, owner, id);
						if (withoutFeedback(latest.conversation) !== withoutFeedback(previous))
							throw new ConflictError('Conversation changed; refresh and retry');
						// Feedback can arrive while uploads are staged. Preserve it without admitting a competing turn.
						claimed.feedback_targets = latest.conversation.feedback_targets;
						claimed.messages = [...latest.conversation.messages, ...newMessages];
						etag = latest.body.etag;
					}
					claimed.pending = {
						id: turnId,
						expires_at: new Date(this.now() + this.leaseDurationMs).toISOString(),
					};
					claimMayHaveCommitted = true;
					await cas.put(key, JSON.stringify(claimed), { onlyIfEtagMatches: etag });
				},
				{
					onConflict: () => {
						etag = undefined;
						claimMayHaveCommitted = false;
					},
				},
			);
		} catch (error) {
			if (!claimMayHaveCommitted && staged.length > 0) await this.bucket.delete(staged);
			throw error;
		}

		const stop = new AbortController();
		// Part saves and checkpoints are read-modify-write cycles on one ETag; run
		// them one at a time so concurrent read-only tools never lose a CAS race.
		let headWrites: Promise<unknown> = Promise.resolve();
		const serialized = <T>(task: () => Promise<T>): Promise<T> => {
			const next = headWrites.then(task, task);
			headWrites = next.then(
				() => {},
				() => {},
			);
			return next;
		};
		const saveTurn = (
			change: (latest: StoredConversation) => StoredConversation,
		): Promise<StoredConversation> =>
			withCasRetry(this.bucket, async (cas) => {
				const current = await this.bucket.get(key);
				if (!current) throw new PreconditionFailedError('Conversation was deleted');
				const latest = await readStored(StoredConversationSchema, current, key);
				// A lapsed lease is no longer ours even if nobody reclaimed it yet.
				if (latest.deleted_at || latest.pending?.id !== turnId || !this.live(latest.pending)) {
					stop.abort(new ChatTurnStoppedError('The turn claim changed.'));
					throw new PreconditionFailedError('Turn claim changed');
				}
				if (latest.pending.stop_requested) stop.abort(new ChatTurnStoppedError());
				const next = StoredConversationSchema.parse(change(latest));
				await cas.put(key, JSON.stringify(next), { onlyIfEtagMatches: current.etag });
				return next;
			});
		let confirmedSkills: ChatSkillPin[] = [];
		const replaceAssistant = (
			latest: StoredConversation,
			update?: (message: ConversationMessage) => ConversationMessage,
		): ConversationMessage[] => {
			const last = latest.messages.at(-1);
			if (last?.id !== assistantId) throw new PreconditionFailedError('Turn claim changed');
			const message = update ? update(last) : last;
			if (confirmedSkills.length > 0) message.metadata.loaded_skills = confirmedSkills;
			return [...latest.messages.slice(0, -1), message];
		};
		const stamp = () => new Date(this.now()).toISOString();
		const validateParts = (parts: readonly ConversationMessagePart[]) => {
			const result = z.array(ConversationMessagePartSchema).max(80).safeParse(parts);
			if (
				!result.success ||
				messageText({ parts: result.data }).length > CHAT_LIMITS.answerCharacters
			)
				throw new ValidationError('Invalid assistant response');
			return result.data;
		};
		const saveParts = (parts: readonly ConversationMessagePart[]) =>
			serialized(async () => {
				const validated = validateParts(parts);
				await saveTurn((latest) => ({
					...latest,
					updated_at: stamp(),
					messages: replaceAssistant(latest, (message) => ({ ...message, parts: validated })),
				}));
			});
		// Completed calls free no budget: the cap is on starts, not on open calls.
		let started = 0;
		const checkpoint = (event: TurnCheckpoint) =>
			serialized(async () => {
				if (event.type === 'loaded_skills') {
					// Keep unconfirmed pins private across the storage await. Only a successful
					// access recheck can publish them on the next assistant save.
					const next = [
						...new Map([...confirmedSkills, ...event.value].map((pin) => [pin.name, pin])).values(),
					];
					if (next.some((pin, index) => pin.revision !== confirmedSkills[index]?.revision)) {
						await saveTurn((latest) => ({
							...latest,
							pending: { ...latest.pending!, loaded_skills: next },
						}));
					}
					await event.confirm(next);
					confirmedSkills = next;
					return;
				}
				if (event.type === 'tool_started') {
					if (started >= CHAT_LIMITS.toolCallsPerTurn)
						throw new ResourceExhaustedError('Tool call limit reached');
					started++;
				}
				await saveTurn((latest) => {
					if (event.type === 'skill_issue') {
						return {
							...latest,
							messages: replaceAssistant(latest, (message) => ({
								...message,
								metadata: {
									...message.metadata,
									skill_issue: event.value,
								},
							})),
						};
					}
					const state = latest.continuation!;
					let next = { ...state };
					if (event.type === 'paused') next = { ...state, status: 'paused', reason: event.reason };
					else if (event.type === 'tool_started') {
						if (event.skillReview) this.claimSkillPublication(latest, event.id, event.skillReview);
						const call = ConversationObservationSchema.omit({ result: true }).parse({
							id: `${turnId}:${event.id}`,
							name: event.name,
						});
						next.unresolved_calls = [
							...state.unresolved_calls.filter((item) => item.id !== call.id),
							call,
						];
					} else {
						const decision = latest.skill_decisions?.find((entry) => entry.request_id === event.id);
						const saved = event.savedSkill;
						// A follow-up may be reviewing a different interrupted task. Its pins stay untouched.
						if (
							saved &&
							decision?.publication === 'publishing' &&
							!review &&
							state.selections?.skills
						) {
							next.selections = {
								...state.selections,
								skills: state.selections.skills.map((pin) =>
									pin.ref === integrationSkillRef('project', saved.integration_id, pin.name) &&
									pin.revision === saved.expected_revision
										? { ...pin, revision: saved.revision }
										: pin,
								),
							};
						}
						if (decision?.publication) decision.publication = 'settled';
						const observation = ConversationObservationSchema.parse({
							id: `${turnId}:${event.id}`,
							name: event.name,
							result: event.result,
						});
						let observations = [
							...state.observations.filter((item) => item.id !== observation.id),
							observation,
						].slice(-16);
						while (observations.reduce((size, item) => size + item.result.length, 0) > 32000)
							observations = observations.slice(1);
						next.observations = observations;
						next.omitted_observations =
							(state.omitted_observations ?? 0) +
							state.observations.filter((item) => item.id !== observation.id).length +
							1 -
							observations.length;
						// A transport failure can follow a committed mutation; its intent stays uncertain.
						if (event.outcome !== 'uncertain')
							next.unresolved_calls = state.unresolved_calls.filter(
								(item) => item.id !== observation.id,
							);
					}
					return { ...latest, continuation: next };
				});
			});
		// Long tool calls produce no head writes, so a stop asked for elsewhere
		// would otherwise wait for the next save. Poll the claim meanwhile.
		const poll = setInterval(() => {
			void this.bucket
				.get(key)
				.then(async (current) => {
					if (stop.signal.aborted) return;
					if (!current) return stop.abort(new ChatTurnStoppedError('The turn claim changed.'));
					const latest = await readStored(StoredConversationSchema, current, key);
					if (latest.deleted_at || latest.pending?.id !== turnId || !this.live(latest.pending))
						stop.abort(new ChatTurnStoppedError('The turn claim changed.'));
					else if (latest.pending.stop_requested) stop.abort(new ChatTurnStoppedError());
				})
				.catch(() => {});
		}, this.stopPollMs);
		try {
			const parts = await complete(claimed.messages.slice(0, -1), {
				model: claimed.model,
				assistantMessageId: assistantId,
				selections: turnSelections,
				...(options.resume
					? {
							continuation: ConversationContinuationSchema.parse(claimed.continuation),
							resumeMessageId: savedTask?.origin_message_id,
						}
					: {}),
				...(review ? { review: ConversationContinuationSchema.parse(review) } : {}),
				stopSignal: stop.signal,
				saveParts,
				checkpoint,
			});
			const finalParts = validateParts(parts);
			const answer = messageText({ parts: finalParts });
			if (!answer.trim() || answer.length > CHAT_LIMITS.answerCharacters)
				throw new ValidationError('Invalid assistant response');
			await headWrites;
			const finished = await serialized(() =>
				saveTurn((latest) => {
					const state = latest.continuation!;
					// The acknowledged calls were reviewed by the user; only this turn's own count.
					const open = state.unresolved_calls.filter((call) => !carried.has(call.id));
					return {
						...latest,
						...RELEASED_TURN,
						updated_at: stamp(),
						continuation:
							open.length > 0
								? {
										...state,
										unresolved_calls: open,
										status: 'needs_review',
										reason: 'interrupted',
									}
								: state.status === 'paused'
									? { ...state, unresolved_calls: open }
									: undefined,
						messages: replaceAssistant(latest, (message) => ({ ...message, parts: finalParts })),
					};
				}),
			);
			return ConversationSchema.parse(finished);
		} catch (error) {
			const stopped = error instanceof ChatTurnStoppedError || stop.signal.aborted;
			try {
				await headWrites;
				await this.mutate(pid, owner, id, (head) => {
					if (head.pending?.id !== turnId) throw new PreconditionFailedError('Turn claim changed');
					Object.assign(head, RELEASED_TURN);
					head.updated_at = stamp();
					if (confirmedSkills.length > 0) head.messages = replaceAssistant(head);
					interruptAssistant(head);
					head.last_error = stopped ? undefined : FAILED_MESSAGE;
					head.continuation = {
						...head.continuation!,
						status: head.continuation!.unresolved_calls.length > 0 ? 'needs_review' : 'paused',
						reason: stopped ? 'stopped' : 'interrupted',
					};
				});
			} catch (cleanupError) {
				// The claim moved on (expired and reclaimed, or deleted); nothing left to release.
				if (
					!(cleanupError instanceof PreconditionFailedError) &&
					!(cleanupError instanceof NotFoundError)
				)
					throw cleanupError;
			}
			throw error;
		} finally {
			clearInterval(poll);
			stop.abort();
		}
	}
}
