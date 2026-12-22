import { z } from 'zod';
import { ChatAttachmentSchema, CHAT_FILE_COUNT } from './attachments';
import { skillUpdateInput } from '../integrations/skillUpdate';
import { AGENT_SKILL_NAME, MAX_AGENT_SKILL_BYTES } from '../integrations/agentSkill';
import { MAX_INTEGRATIONS_PER_SCOPE } from '../../schema';
import { IntegrationId, NotebookId } from '../../ids';

import { gitHubRepository, GITHUB_ORIGIN } from '../../integrations/gitRepo';
import { isSafeWorkspaceRootPath } from '../../integrations/remoteWorkspace';
import { CHAT_LIMITS } from './limits';
export { CHAT_LIMITS } from './limits';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Provider tool-call ids; checkpoint ids prefix them with a ULID claim id and a colon. */
const TOOL_CALL_ID_CHARACTERS = 128;
const CHECKPOINT_ID_CHARACTERS = 26 + 1 + TOOL_CALL_ID_CHARACTERS;

export const ConversationIdSchema = z.string().regex(ULID);

export const PermissionStatusSchema = z.enum([
	'open',
	'allowed',
	'remembered',
	'denied',
	'expired',
	'cancelled',
	'unavailable',
]);
export type PermissionStatus = z.infer<typeof PermissionStatusSchema>;

export const SkillReviewSchema = skillUpdateInput.extend({
	review_id: z.uuid(),
	source_name: z.string(),
	previous_content: z.string().max(MAX_AGENT_SKILL_BYTES),
});
export type SkillReview = z.infer<typeof SkillReviewSchema>;

/** One consent request for a gated tool call, stored as a `data-permission` part. */
export const ConversationPermissionSchema = z.object({
	id: z.uuid(),
	tool_call_id: z.string().max(TOOL_CALL_ID_CHARACTERS),
	kind: z.string().max(40),
	action: z.string().max(120),
	details: z
		.array(
			z.object({
				label: z.string().max(40),
				value: z.string().max(CHAT_LIMITS.consentDetailCharacters),
			}),
		)
		.max(8),
	scope: z.object({ key: z.string().max(200), label: z.string().max(120) }),
	/** Whether "always allow" is offered; destructive actions ask every time. */
	can_remember: z.boolean(),
	skill_review: SkillReviewSchema.optional(),
	saved_revision: z.string().optional(),
	skill_error: z.enum(['conflict', 'blocked', 'failed']).optional(),
	status: PermissionStatusSchema,
	expires_at: z.iso.datetime(),
});
export type ConversationPermission = z.infer<typeof ConversationPermissionSchema>;

export const PermissionDecisionSchema = z.enum(['allow', 'always', 'deny']);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const SkillReviewDecisionSchema = z.union([
	z.strictObject({ action: z.enum(['approve', 'reject']), review_id: z.uuid() }),
	z.strictObject({
		action: z.literal('edit'),
		review_id: z.uuid(),
		content: skillUpdateInput.shape.content,
	}),
]);
export type ConsentDecision = PermissionDecision | z.infer<typeof SkillReviewDecisionSchema>;

// Parts mirror the AI SDK UI message parts so the client renders stored and
// streamed messages through one code path. Tool input and output hold redacted
// string previews, never the raw payloads the model exchanged.
export const ConversationTextPartSchema = z.object({
	type: z.literal('text'),
	text: z.string().max(CHAT_LIMITS.answerCharacters),
	state: z.enum(['streaming', 'done']).optional(),
});
export type ConversationTextPart = z.infer<typeof ConversationTextPartSchema>;

export const ConversationToolPartSchema = z.object({
	type: z.literal('dynamic-tool'),
	toolName: z.string().max(80),
	toolCallId: z.string().max(TOOL_CALL_ID_CHARACTERS),
	state: z.enum(['input-streaming', 'input-available', 'output-available', 'output-error']),
	input: z.string().max(CHAT_LIMITS.previewCharacters).optional(),
	output: z.string().max(CHAT_LIMITS.previewCharacters).optional(),
	errorText: z.string().max(CHAT_LIMITS.previewCharacters).optional(),
});
export type ConversationToolPart = z.infer<typeof ConversationToolPartSchema>;

export const ConversationPermissionPartSchema = z.object({
	type: z.literal('data-permission'),
	id: z.uuid(),
	data: ConversationPermissionSchema,
});
export type ConversationPermissionPart = z.infer<typeof ConversationPermissionPartSchema>;

export const ConversationMessagePartSchema = z.discriminatedUnion('type', [
	ConversationTextPartSchema,
	ConversationToolPartSchema,
	ConversationPermissionPartSchema,
]);
export type ConversationMessagePart = z.infer<typeof ConversationMessagePartSchema>;

export const ChatRatingSchema = z.enum(['up', 'down']);
export type ChatRating = z.infer<typeof ChatRatingSchema>;

export function integrationSkillRef(scope: 'project' | 'org', id: string, name: string) {
	return `${scope}:${id}:${name}`;
}

export const ChatSkillPinSchema = z.strictObject({
	name: z.string().regex(AGENT_SKILL_NAME),
	ref: z.string().min(1).max(200),
	revision: z.string().min(1).max(64),
});
export type ChatSkillPin = z.infer<typeof ChatSkillPinSchema>;
export const ChatSkillPinsSchema = z
	.array(ChatSkillPinSchema)
	.max(CHAT_LIMITS.skillsPerTurn)
	.refine(
		(skills) => new Set(skills.map((skill) => skill.name)).size === skills.length,
		'Select each skill only once',
	);

export const ConversationMessageMetadataSchema = z.object({
	rating: ChatRatingSchema.optional(),
	requested_skills: ChatSkillPinsSchema.optional(),
	loaded_skills: z
		.array(ChatSkillPinSchema)
		.max(CHAT_LIMITS.skillsPerTurn + CHAT_LIMITS.toolCallsPerTurn)
		.optional(),
	skill_issue: z
		.discriminatedUnion('reason', [
			z.object({ reason: z.literal('context_limit') }),
			z.object({
				reason: z.literal('unavailable'),
				names: z.array(ChatSkillPinSchema.shape.name).max(CHAT_LIMITS.skillsPerTurn),
			}),
		])
		.optional(),
	attachments: z.array(ChatAttachmentSchema).max(CHAT_FILE_COUNT).optional(),
	created_at: z.iso.datetime(),
});
export type ConversationMessageMetadata = z.infer<typeof ConversationMessageMetadataSchema>;

export const ConversationMessageSchema = z.object({
	id: z.string().min(1).max(80),
	role: z.enum(['user', 'assistant']),
	metadata: ConversationMessageMetadataSchema,
	parts: z.array(ConversationMessagePartSchema).max(80),
});
export type ConversationMessage = z.infer<typeof ConversationMessageSchema>;

export function messageText(message: Pick<ConversationMessage, 'parts'>): string {
	return message.parts
		.filter((part): part is ConversationTextPart => part.type === 'text')
		.map((part) => part.text)
		.join('');
}
export function messageToolParts(message: Pick<ConversationMessage, 'parts'>) {
	return message.parts.filter((part): part is ConversationToolPart => part.type === 'dynamic-tool');
}
export function conversationTextLength(messages: readonly Pick<ConversationMessage, 'parts'>[]) {
	return messages.reduce((total, message) => total + messageText(message).length, 0);
}
export function conversationRecordLength(messages: readonly ConversationMessage[]) {
	let total = 0;
	for (const message of messages) {
		const { requested_skills, loaded_skills, skill_issue } = message.metadata;
		for (const field of [requested_skills, loaded_skills, skill_issue])
			if (field) total += JSON.stringify(field).length;
		for (const part of message.parts) {
			if (part.type === 'text') total += part.text.length;
			else if (part.type === 'dynamic-tool')
				total +=
					(part.input?.length ?? 0) + (part.output?.length ?? 0) + (part.errorText?.length ?? 0);
			else
				total += part.data.details.reduce(
					(size, detail) => size + detail.label.length + detail.value.length,
					part.data.skill_review ? JSON.stringify(part.data.skill_review).length : 0,
				);
		}
	}
	return total;
}

export const ConversationObservationSchema = z.object({
	id: z.string().min(1).max(CHECKPOINT_ID_CHARACTERS),
	name: z.string().min(1).max(128),
	result: z.string().max(4000),
});
export type ConversationObservation = z.infer<typeof ConversationObservationSchema>;

/**
 * The saved task behind an assistant turn. It lets a paused, stopped, or
 * interrupted turn resume with the tool results it already recorded instead of
 * repeating them.
 */
export const ConversationContinuationSchema = z.object({
	status: z.enum(['running', 'paused', 'needs_review']),
	reason: z.enum(['tool_limit', 'context_limit', 'interrupted', 'stopped', 'failed']).optional(),
	task: z.string().max(CHAT_LIMITS.messageCharacters),
	omitted_observations: z.number().int().nonnegative().optional(),
	observations: z
		.array(ConversationObservationSchema)
		.max(16)
		.refine((items) => items.reduce((total, item) => total + item.result.length, 0) <= 32000),
	/**
	 * Mutating tool calls that started without a saved outcome. A resumed turn
	 * keeps the acknowledged ones from before beside its own until it finishes.
	 */
	unresolved_calls: z
		.array(z.object({ id: z.string().max(CHECKPOINT_ID_CHARACTERS), name: z.string().max(128) }))
		.max(CHAT_LIMITS.toolCallsPerTurn * 2),
});
export type ConversationContinuation = z.infer<typeof ConversationContinuationSchema>;

export const ConversationPendingSchema = z.object({
	id: ConversationIdSchema,
	expires_at: z.iso.datetime(),
	/** Set by `requestStop`; the turn owner polls it so stops work from any replica. */
	stop_requested: z.boolean().optional(),
});

export const RepositoryPathSchema = z.strictObject({
	type: z.enum(['file', 'directory']),
	path: z
		.string()
		.min(1)
		.max(CHAT_LIMITS.repositoryPathCharacters)
		.refine((path) => path === path.trim() && isSafeWorkspaceRootPath(path)),
});
export const ChatRepositorySchema = z.strictObject({
	repository: z
		.string()
		.max(200)
		.refine((value) => gitHubRepository(value, GITHUB_ORIGIN)?.url === value),
	ref: z.string().regex(/^[a-f0-9]{40}$/),
	paths: z.array(RepositoryPathSchema).max(CHAT_LIMITS.repositoryPaths),
});
export type ChatRepository = z.infer<typeof ChatRepositorySchema>;

// An omitted paths field is a legacy reference. Defaulting it to [] would grant whole-tree scope.
const SavedRepositorySchema = z
	.strictObject({
		repository: z.string(),
		ref: z.string(),
		paths: ChatRepositorySchema.shape.paths.optional(),
	})
	.refine((item) => item.paths === undefined || ChatRepositorySchema.safeParse(item).success);

export type ChatRepositorySelection = z.infer<typeof SavedRepositorySchema>;

export function isPinnedRepository(item: ChatRepositorySelection): item is ChatRepository {
	return item.paths !== undefined;
}

export const MAX_EXCLUDED_MCP_SERVERS = 2 * MAX_INTEGRATIONS_PER_SCOPE;
export const McpServerIdSchema = z.string().regex(IntegrationId.regex);
export const ConversationSchema = z.object({
	schema_version: z.literal(1),
	id: ConversationIdSchema,
	title: z.string().max(120),
	created_at: z.iso.datetime(),
	updated_at: z.iso.datetime(),
	messages: z
		.array(ConversationMessageSchema)
		.max(CHAT_LIMITS.messagesPerConversation + 2)
		.refine(
			(messages) => conversationTextLength(messages) <= CHAT_LIMITS.conversationCharacters,
			'Conversation text exceeds the limit',
		),
	pending: ConversationPendingSchema.optional(),
	last_error: z.string().max(400).optional(),
	continuation: ConversationContinuationSchema.optional(),
	repositories: z.array(ChatRepositorySchema).max(CHAT_LIMITS.repositories).optional(),
	excluded_mcp_servers: z.array(McpServerIdSchema).max(MAX_EXCLUDED_MCP_SERVERS).optional(),
	model: z.string().optional(),
	/** The notebook shown beside this conversation, when one is open. */
	working_notebook: z.string().regex(NotebookId.regex).transform(NotebookId.parse).optional(),
});
export type Conversation = z.infer<typeof ConversationSchema>;

export const ConversationSummarySchema = ConversationSchema.omit({
	model: true,
	repositories: true,
	excluded_mcp_servers: true,
	messages: true,
	continuation: true,
}).extend({
	message_count: z.number().int().nonnegative(),
	continuation: ConversationContinuationSchema.pick({ status: true, reason: true }).optional(),
});
export type ConversationSummary = z.infer<typeof ConversationSummarySchema>;

export function summarizeConversation(conversation: Conversation): ConversationSummary {
	const { messages, continuation, ...rest } = conversation;
	return ConversationSummarySchema.parse({
		...rest,
		message_count: messages.length,
		...(continuation
			? { continuation: { status: continuation.status, reason: continuation.reason } }
			: {}),
	});
}

const FeedbackTargetSchema = z.object({
	messageId: z.string(),
	traceId: z.string().regex(/^[0-9a-f]{32}$/),
	destinationId: z.string(),
	revision: z.string(),
	obsoleteId: z.uuid().optional(),
	rejectedIds: z.array(z.uuid()).optional(),
	synced: z.object({ id: z.uuid(), rating: ChatRatingSchema }).optional(),
});
export type FeedbackTarget = z.infer<typeof FeedbackTargetSchema>;

export const ConversationSelectionsSchema = z.object({
	skills: z
		.array(
			z.object({ name: z.string(), ref: z.string().optional(), revision: z.string().optional() }),
		)
		.readonly()
		.optional(),
	repositories: z.array(SavedRepositorySchema).readonly().optional(),
});
export type ConversationSelections = z.infer<typeof ConversationSelectionsSchema>;

const DecisionKey = z.object({ turn_id: ConversationIdSchema, request_id: z.uuid() });

export const StoredConversationSchema = ConversationSchema.extend({
	pending: ConversationPendingSchema.extend({
		loaded_skills: ConversationMessageMetadataSchema.shape.loaded_skills,
	}).optional(),
	continuation: ConversationContinuationSchema.extend({
		origin_message_id: ConversationMessageSchema.shape.id.optional(),
		selections: ConversationSelectionsSchema.optional(),
	}).optional(),
	feedback_targets: z.array(FeedbackTargetSchema).optional(),
	auto_title: z.boolean().optional(),
	/** Consent decisions for the active turn only; cleared on claim and on finish. */
	permission_decisions: z
		.array(DecisionKey.extend({ decision: PermissionDecisionSchema }))
		.max(CHAT_LIMITS.toolCallsPerTurn)
		.optional(),
	skill_decisions: z
		.array(
			DecisionKey.extend({
				answer: SkillReviewDecisionSchema,
				publication: z.enum(['publishing', 'settled']).optional(),
			}),
		)
		.max(CHAT_LIMITS.toolCallsPerTurn)
		.optional(),
	/** Soft-delete fence written before the index and subordinate objects are cleaned up. */
	deleted_at: z.iso.datetime().optional(),
});
export type StoredConversation = z.infer<typeof StoredConversationSchema>;

export const ConversationIndexSchema = z.object({
	schema_version: z.literal(1),
	ids: z.array(ConversationIdSchema).max(CHAT_LIMITS.conversationsPerProject),
});
export type ConversationIndex = z.infer<typeof ConversationIndexSchema>;
