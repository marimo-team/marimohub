import { z } from '@hono/zod-openapi';
import {
	ChatRepositorySchema,
	ConversationMessageSchema,
	RepositoryPathSchema,
	McpServerIdSchema,
	ChatSkillPinSchema,
	ChatSkillPinsSchema,
	SkillReviewDecisionSchema,
	MAX_EXCLUDED_MCP_SERVERS,
	ChatUploadsSchema,
	CHAT_LIMITS,
	PermissionDecisionSchema,
} from '@marimo-hub/core/chat';
import { withinRepositoryDepth } from '@marimo-hub/core/git-repo';
import { NotebookId, IntegrationId } from '@marimo-hub/core';

export const AddRepositorySchema = ChatRepositorySchema.extend({
	paths: z
		.array(
			RepositoryPathSchema.extend({
				page: z.number().int().min(1).max(CHAT_LIMITS.repositoryDirectoryPages),
			}),
		)
		.max(CHAT_LIMITS.repositoryPaths)
		.refine(
			(paths) => paths.every((item) => withinRepositoryDepth(item.path, item.type)),
			'Repository path exceeds the browsing depth limit',
		),
}).openapi('ChatRepositoryInput');
export type AddRepository = z.infer<typeof AddRepositorySchema>;

const RepositoryPin = ChatRepositorySchema.clone().openapi('ChatRepository');
const WorkingNotebook = z
	.string()
	.regex(NotebookId.regex)
	.transform(NotebookId.parse)
	.nullable()
	.describe('Notebook shown beside the conversation. Null closes the pane.');
const Exclusions = z
	.array(McpServerIdSchema)
	.refine((ids) => new Set(ids).size === ids.length, 'Duplicate excluded MCP server');

export const CreateContext = z
	.strictObject({
		repositories: z.array(AddRepositorySchema).max(CHAT_LIMITS.repositories).optional(),
		excluded_mcp_servers: Exclusions.max(MAX_EXCLUDED_MCP_SERVERS).optional(),
		working_notebook: WorkingNotebook.optional(),
	})
	.openapi('CreateConversationContext');

const ContextInput = z
	.strictObject({
		...CreateContext.shape,
		repositories: z
			.array(z.union([AddRepositorySchema, RepositoryPin]))
			.max(CHAT_LIMITS.repositories)
			.optional(),
		// One more ID lets a full collection reclaim deleted entries during replacement.
		excluded_mcp_servers: Exclusions.max(MAX_EXCLUDED_MCP_SERVERS + 1).optional(),
	})
	.openapi('ConversationContextInput');
export type ContextInput = z.infer<typeof ContextInput>;

export const CreateConversationBody = z.strictObject({
	context: CreateContext.optional(),
	title: z.string().trim().min(1).max(120).optional(),
});

export type CreateConversationBody = z.infer<typeof CreateConversationBody>;

export const UpdateConversationBody = z
	.strictObject({
		context: ContextInput.refine(
			(value) => Object.keys(value).length > 0,
			'Provide a context change',
		),
		context_version: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional()
			.describe(
				'Required when replacing repositories or excluded_mcp_servers. Copy from the conversation you edited.',
			),
	})
	.refine(
		({ context, context_version }) =>
			context_version !== undefined || (!context.repositories && !context.excluded_mcp_servers),
		'Include context_version when replacing a collection',
	);

export type UpdateConversationBody = z.infer<typeof UpdateConversationBody>;

const SkillReference = ChatSkillPinSchema.omit({ name: true }).openapi('ChatSkillReference');

// Keep the original name even when a skill disappeared. The runtime checks the
// complete ref and revision against the effective catalog before loading it.
function skillName(ref: string) {
	const parts = ref.split(':');
	if (parts.length === 2 && parts[0] === 'deployment') return parts[1];
	if (
		parts.length === 3 &&
		(parts[0] === 'project' || parts[0] === 'org') &&
		IntegrationId.regex.test(parts[1])
	)
		return parts[2];
	return '';
}

export const MessageFields = z.strictObject({
	model: z.string().optional(),
	skills: z
		.array(SkillReference)
		.max(CHAT_LIMITS.skillsPerTurn)
		.transform((skills) => skills.map((pin) => ({ ...pin, name: skillName(pin.ref) })))
		.pipe(ChatSkillPinsSchema)
		.optional(),
	content: z.string().trim().max(CHAT_LIMITS.messageCharacters),
});

export const SendMessageBody = MessageFields.extend({
	attachments: ChatUploadsSchema.optional(),
}).refine(
	(message) => Boolean(message.content || message.attachments?.length),
	'Enter a message or attach a file',
);

export const ConversationTarget = z.strictObject({
	expected_last_message_id: ConversationMessageSchema.shape.id
		.describe('Apply only if this is still the last message in the conversation.')
		.optional(),
});

export const ResumeConversationBody = z.strictObject({
	model: z.string().optional(),
	acknowledge_uncertain: z.boolean().optional(),
});

export function messageInput({
	model,
	content,
	skills,
	attachments,
}: z.infer<typeof SendMessageBody>) {
	return {
		model,
		content,
		attachments,
		selections: skills?.length ? { skills } : undefined,
	};
}

export function resumeInput({
	model,
	acknowledge_uncertain,
}: z.infer<typeof ResumeConversationBody>) {
	return { model, resume: true, acknowledgeUncertain: acknowledge_uncertain };
}

export const StreamTurnBody = z.union([
	SendMessageBody.safeExtend({ resume: z.literal(false).optional() }),
	ResumeConversationBody.extend({ resume: z.literal(true) }),
]);

export const ToolDecision = z.strictObject({
	type: z.literal('tool'),
	decision: PermissionDecisionSchema,
});
const [answer, edit] = SkillReviewDecisionSchema.options;
const skillReview = { type: z.literal('skill_update'), review_id: answer.shape.review_id };
export const PermissionDecisionBody = z
	.discriminatedUnion('type', [
		ToolDecision.openapi('ChatToolDecision'),
		z.discriminatedUnion('decision', [
			z
				.strictObject({ ...skillReview, decision: answer.shape.action })
				.openapi('ChatSkillDecision'),
			z
				.strictObject({ ...skillReview, decision: edit.shape.action, content: edit.shape.content })
				.openapi('ChatSkillEdit'),
		]),
	])
	.openapi('ChatPermissionDecision');

export function consentDecision(body: z.infer<typeof PermissionDecisionBody>) {
	if (body.type === 'tool') return body.decision;
	const { review_id, decision: action } = body;
	return action === 'edit' ? { action, review_id, content: body.content } : { action, review_id };
}
