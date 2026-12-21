import { z } from '@hono/zod-openapi';
import {
	McpServerIdSchema,
	ChatSkillPinsSchema,
	ChatUploadsSchema,
	CHAT_LIMITS,
	PermissionDecisionSchema,
} from '@marimo-hub/core/chat';
import { NotebookId } from '@marimo-hub/core';

export const CreateConversationBody = z.object({
	exclude_mcp_server: McpServerIdSchema.optional(),
	title: z.string().trim().min(1).max(120).optional(),
});

export const SendMessageBody = z
	.strictObject({
		attachments: ChatUploadsSchema.optional(),
		selections: z.strictObject({ skills: ChatSkillPinsSchema }).optional(),
		content: z.string().trim().max(CHAT_LIMITS.messageCharacters),
	})
	.refine(
		(message) => Boolean(message.content || message.attachments?.length),
		'Enter a message or attach a file',
	);

export const ResumeConversationBody = z.strictObject({
	acknowledge_uncertain: z.boolean().optional(),
});

/** One streamed turn: a new message, or a resume of the saved task. */
export const StreamTurnBody = z.union([
	SendMessageBody.safeExtend({ resume: z.literal(false).optional() }),
	z.strictObject({ resume: z.literal(true), acknowledge_uncertain: z.boolean().optional() }),
]);

export const UpdateConversationBody = z.union([
	z.strictObject({
		mcp_server: z.strictObject({ id: McpServerIdSchema, excluded: z.boolean() }),
	}),
	z.strictObject({
		working_notebook: z
			.string()
			.regex(NotebookId.regex)
			.transform(NotebookId.parse)
			.nullable()
			.openapi({ description: 'Notebook shown beside the conversation; null closes the pane.' }),
	}),
]);

export const PermissionDecisionBody = z.strictObject({ decision: PermissionDecisionSchema });
