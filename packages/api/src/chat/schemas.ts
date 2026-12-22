import { z } from '@hono/zod-openapi';
import {
	ChatRepositorySchema,
	RepositoryPathSchema,
	McpServerIdSchema,
	ChatSkillPinsSchema,
	ChatUploadsSchema,
	CHAT_LIMITS,
	PermissionDecisionSchema,
} from '@marimo-hub/core/chat';
import { withinRepositoryDepth } from '@marimo-hub/core/git-repo';
import { NotebookId } from '@marimo-hub/core';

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
});
export type AddRepository = z.infer<typeof AddRepositorySchema>;

export const CreateConversationBody = z.object({
	add_repository: AddRepositorySchema.optional(),
	exclude_mcp_server: McpServerIdSchema.optional(),
	title: z.string().trim().min(1).max(120).optional(),
});

export const SendMessageBody = z
	.strictObject({
		model: z.string().optional(),
		attachments: ChatUploadsSchema.optional(),
		selections: z.strictObject({ skills: ChatSkillPinsSchema }).optional(),
		content: z.string().trim().max(CHAT_LIMITS.messageCharacters),
	})
	.refine(
		(message) => Boolean(message.content || message.attachments?.length),
		'Enter a message or attach a file',
	);

export const ResumeConversationBody = z.strictObject({
	model: z.string().optional(),
	acknowledge_uncertain: z.boolean().optional(),
});

/** One streamed turn: a new message, or a resume of the saved task. */
export const StreamTurnBody = z.union([
	SendMessageBody.safeExtend({ resume: z.literal(false).optional() }),
	ResumeConversationBody.extend({ resume: z.literal(true) }),
]);

export const UpdateConversationBody = z.union([
	z.strictObject({ add_repository: AddRepositorySchema }),
	z.strictObject({ remove_repository: ChatRepositorySchema }),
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
