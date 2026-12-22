import { SKILL_REQUIREMENTS } from '@marimo-hub/core/skill-bundle';
import { createRoute, z } from '@hono/zod-openapi';
import { createUIMessageStreamResponse } from 'ai';
import { RepositoryNavigationSchema } from '@marimo-hub/core/ports/source-control';
import { browseChatRepository } from '../chat/repositories';
import { deferOrAwait } from '@marimo-hub/core';
import {
	ChatRatingSchema,
	ChatPermissionGrantSchema,
	ConversationIdSchema,
	ConversationSchema,
	ConversationSummarySchema,
} from '@marimo-hub/core/chat';
import type { ConversationResult } from '../chat/operations';
import {
	createConversation,
	decidePermission,
	deleteConversation,
	dismissContinuation,
	executeTurn,
	getChatAttachment,
	getConversation,
	listChatMcpServers,
	listChatPermissions,
	listConversations,
	reconnectTurn,
	revokeChatPermission,
	stopConversation,
	streamTurn,
	updateConversation,
} from '../chat/operations';
import {
	CreateConversationBody,
	ConversationTarget,
	messageInput,
	resumeInput,
	consentDecision,
	PermissionDecisionBody,
	ResumeConversationBody,
	SendMessageBody,
	StreamTurnBody,
	UpdateConversationBody,
} from '../chat/schemas';
import { getChatSkill, listChatSkills } from '../chat/skills';
import { rateMessage } from '../chat/feedback';
import type { HonoEnv } from '../context';
import {
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	ok,
	ProjectIdParam,
	SESSION_ONLY_SECURITY,
	resolvePublicBaseUrl,
} from '../shared';
import type { Context } from 'hono';

const app = createApp();
const TAGS = ['Conversations'];
const Params = ProjectIdParam.extend({ cid: ConversationIdSchema });
const targetedAction = {
	params: Params,
	body: { required: false, content: { 'application/json': { schema: ConversationTarget } } },
} as const;
const MessageRating = z.object({ rating: ChatRatingSchema.nullable() });
const ConversationContext = z
	.object({
		repositories: ConversationSchema.shape.repositories.unwrap(),
		excluded_mcp_servers: ConversationSchema.shape.excluded_mcp_servers.describe(
			'Omitted without integration.read. An empty array means no exclusions.',
		),
		working_notebook: ConversationSchema.shape.working_notebook.unwrap().nullable(),
	})
	.openapi('ConversationContext');
const ConversationView = ConversationSchema.omit({
	repositories: true,
	excluded_mcp_servers: true,
	working_notebook: true,
})
	.extend({
		context: ConversationContext,
		context_version: z.string(),
	})
	.openapi('Conversation');
const ConversationResponse = z
	.object({
		success: z.literal(true),
		data: z.object({ conversation: ConversationView }),
	})
	.openapi('ConversationResponse');

function okConversation(
	c: Context<HonoEnv>,
	{ conversation, context_version }: ConversationResult,
) {
	const {
		repositories = [],
		excluded_mcp_servers,
		working_notebook = null,
		...rest
	} = conversation;
	return ok(c, {
		conversation: {
			...rest,
			context: { repositories, excluded_mcp_servers, working_notebook },
			context_version,
		},
	});
}

const conversationResponses = {
	200: jsonContent(ConversationResponse, 'Private project conversation'),
	...errorResponses(400, 401, 403, 404, 409, 422, 503),
};

function context(c: Context<HonoEnv>) {
	const deps = c.get('deps');
	return {
		deps,
		principal: c.get('user'),
		signal: c.req.raw.signal,
		appBaseUrl: resolvePublicBaseUrl(c, deps.sandbox.appBaseUrl),
	};
}

const McpServerSummary = z
	.object({
		id: z.string(),
		name: z.string(),
		scope: z.enum(['project', 'org']),
		can_manage: z.boolean(),
		excluded: z.boolean(),
		tools: z.array(z.string()),
		issue: z.string().nullable(),
	})
	.openapi('ChatMcpServerSummary');

const SkillSummary = z
	.object({
		ref: z
			.string()
			.describe('Stable for a skill name and source. Use this value for detail reads.'),
		name: z.string(),
		description: z
			.string()
			.nullable()
			.describe('Null when missing, potentially sensitive, or access.can_read is false.'),
		scope: z.enum(['project', 'org', 'deployment']),
		source: z.discriminatedUnion('kind', [
			z.object({ kind: z.literal('agent_context'), id: z.string(), name: z.string() }),
			z.object({ kind: z.literal('deployment') }),
		]),
		revision: z
			.string()
			.describe(
				'Version shared by all skills in the integration, or a deployment manifest digest.',
			),
		access: z.object({
			can_read: z.boolean().describe('The caller can read the full skill instructions.'),
			can_manage: z.boolean().describe('The caller can manage the source integration.'),
			chat_writable: z
				.boolean()
				.describe(
					'Chat can propose an update to this project skill. Each change requires one-time review.',
				),
		}),
		runtime_warnings: z.array(z.string()).optional(),
		runtime_requirements: z.array(z.enum(['sandbox_directory', ...SKILL_REQUIREMENTS])),
	})
	.openapi('ChatSkillSummary');

const catalogResponses = <T extends z.ZodType>(data: T, description: string) => ({
	200: jsonContent(z.object({ success: z.literal(true), data }), description),
	...errorResponses(401, 403, 404, 422, 503),
});

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/chat-repository',
		operationId: 'conversations.browseRepository',
		security: SESSION_ONLY_SECURITY,
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Browse GitHub branches or a pinned directory with the connected account',
		request: {
			params: ProjectIdParam,
			body: jsonBody(
				z.strictObject({
					repository: z.string().min(1).max(256),
					selection: RepositoryNavigationSchema,
				}),
			),
		},
		responses: {
			...errorResponses(400, 409),
			...catalogResponses(
				z.union([
					z.object({
						repository: z.string(),
						branches: z.array(
							z.object({ value: z.string(), label: z.string(), commit: z.string() }),
						),
						next_page: z.number().nullable(),
					}),
					z.object({
						repository: z.string(),
						commit: z.string(),
						path: z.string(),
						entries: z.array(
							z.object({
								name: z.string(),
								type: z.enum(['directory', 'file', 'submodule', 'symlink']),
							}),
						),
						next_page: z.number().nullable(),
						truncated: z.boolean(),
					}),
				]),
				'GitHub repository browser',
			),
		},
	}),
	async (c) => {
		c.header('Cache-Control', 'private, no-store');
		const { repository, selection } = c.req.valid('json');
		return ok(
			c,
			await browseChatRepository({ ...context(c), ...c.req.valid('param') }, repository, selection),
		);
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/chat-mcp-servers',
		operationId: 'conversations.listMcpServers',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Browse allowed MCP tools for a project or private conversation',
		request: { params: ProjectIdParam, query: z.object({ cid: ConversationIdSchema.optional() }) },
		responses: catalogResponses(
			z.object({ can_create: z.boolean(), servers: z.array(McpServerSummary) }),
			'Chat MCP servers and available tool names',
		),
	}),
	async (c) => {
		c.header('Cache-Control', 'private, no-store');
		return ok(
			c,
			await listChatMcpServers({ ...context(c), ...c.req.valid('param'), ...c.req.valid('query') }),
		);
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/chat-skills',
		operationId: 'conversations.listSkills',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'List effective project chat skills without instructions',
		request: { params: ProjectIdParam },
		responses: catalogResponses(
			z.object({ skills: z.array(SkillSummary) }),
			'Available skills and caller access',
		),
	}),
	async (c) => {
		c.header('Cache-Control', 'private, no-store');
		return ok(c, await listChatSkills({ ...context(c), ...c.req.valid('param') }));
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/chat-skills/{ref}',
		operationId: 'conversations.getSkill',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Read the current instructions for one authorized chat skill',
		request: { params: ProjectIdParam.extend({ ref: z.string().min(1).max(128) }) },
		responses: catalogResponses(
			z.object({ skill: SkillSummary.extend({ content: z.string() }) }),
			'Chat skill with instructions',
		),
	}),
	async (c) => {
		c.header('Cache-Control', 'private, no-store');
		return ok(c, await getChatSkill({ ...context(c), ...c.req.valid('param') }));
	},
);

app.openapi(
	createRoute({
		method: 'put',
		path: '/projects/{pid}/conversations/{cid}/messages/{mid}/rating',
		operationId: 'conversations.rateMessage',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Set or clear your rating on an assistant reply',
		request: {
			params: Params.extend({ mid: z.string().min(1).max(80) }),
			body: jsonBody(MessageRating),
		},
		responses: {
			200: jsonContent(
				z.object({
					success: z.literal(true),
					data: MessageRating,
				}),
				'Saved rating',
			),
			...errorResponses(400, 401, 403, 404, 409, 422),
		},
	}),
	async (c) =>
		ok(c, await rateMessage({ ...context(c), ...c.req.valid('param'), ...c.req.valid('json') })),
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/conversations/{cid}/attachments/{fileId}',
		operationId: 'conversations.attachment',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Read a private conversation attachment',
		request: { params: Params.extend({ fileId: z.uuid() }) },
		responses: {
			200: {
				description: 'Attachment bytes',
				content: {
					'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) },
				},
			},
			...errorResponses(401, 403, 404),
		},
	}),
	async (c) => {
		const { file, bytes } = await getChatAttachment({ ...context(c), ...c.req.valid('param') });
		return new Response(new Uint8Array(bytes), {
			headers: {
				'Content-Type': file.mediaType,
				'X-Content-Type-Options': 'nosniff',
				'Cache-Control': 'private, no-store',
				'Content-Disposition': file.mediaType.startsWith('image/') ? 'inline' : 'attachment',
			},
		});
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/conversations',
		operationId: 'conversations.list',
		tags: TAGS,
		summary: 'List your conversations in a project',
		request: { params: ProjectIdParam },
		responses: {
			200: jsonContent(
				z.object({
					success: z.literal(true),
					data: z.object({
						conversations: z.array(
							ConversationSummarySchema.clone().openapi('ConversationSummary'),
						),
						models: z
							.array(z.string())
							.optional()
							.describe('Selectable chat models, default first.'),
					}),
				}),
				'Private project conversations, newest first',
			),
			...errorResponses(401, 403, 404),
		},
	}),
	async (c) => ok(c, await listConversations({ ...context(c), ...c.req.valid('param') })),
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations',
		operationId: 'conversations.create',
		tags: TAGS,
		summary: 'Start a private conversation',
		request: { params: ProjectIdParam, body: jsonBody(CreateConversationBody) },
		responses: conversationResponses,
	}),
	async (c) =>
		okConversation(
			c,
			await createConversation({
				...context(c),
				...c.req.valid('param'),
				...c.req.valid('json'),
			}),
		),
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/conversations/{cid}',
		operationId: 'conversations.get',
		tags: TAGS,
		summary: 'Read a conversation',
		request: { params: Params },
		responses: conversationResponses,
	}),
	async (c) => okConversation(c, await getConversation({ ...context(c), ...c.req.valid('param') })),
);

app.openapi(
	createRoute({
		method: 'patch',
		path: '/projects/{pid}/conversations/{cid}',
		operationId: 'conversations.update',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Update the working notebook, repository pins or MCP server access',
		request: { params: Params, body: jsonBody(UpdateConversationBody) },
		responses: conversationResponses,
	}),
	async (c) =>
		okConversation(
			c,
			await updateConversation({
				...context(c),
				...c.req.valid('param'),
				...c.req.valid('json'),
			}),
		),
);

app.openapi(
	createRoute({
		method: 'delete',
		path: '/projects/{pid}/conversations/{cid}',
		operationId: 'conversations.delete',
		'x-cli-destructive': true,
		tags: TAGS,
		summary: 'Delete a conversation',
		request: { params: Params },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: z.object({ deleted: z.literal(true) }) }),
				'Conversation deleted',
			),
			...errorResponses(401, 403, 404, 409),
		},
	}),
	async (c) => ok(c, await deleteConversation({ ...context(c), ...c.req.valid('param') })),
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/messages',
		operationId: 'conversations.send',
		tags: TAGS,
		summary: 'Send a message and wait for the reply',
		description:
			'Runs one assistant turn and returns the saved conversation. Mutating tools that need consent are skipped on this endpoint; use the web UI to approve them.',
		request: { params: Params, body: jsonBody(SendMessageBody) },
		responses: conversationResponses,
	}),
	async (c) =>
		okConversation(
			c,
			await executeTurn({
				...context(c),
				...c.req.valid('param'),
				...messageInput(c.req.valid('json')),
			}),
		),
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/resume',
		operationId: 'conversations.resume',
		tags: TAGS,
		summary: 'Continue an interrupted task and wait for the reply',
		request: { params: Params, body: jsonBody(ResumeConversationBody) },
		responses: conversationResponses,
	}),
	async (c) =>
		okConversation(
			c,
			await executeTurn({
				...context(c),
				...c.req.valid('param'),
				...resumeInput(c.req.valid('json')),
			}),
		),
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/stream',
		operationId: 'conversations.stream',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Send a message and stream the reply',
		description:
			'Runs one turn and streams the assistant reply as an AI SDK UI message stream (server-sent events). The turn keeps running if the client disconnects; reconnect with GET …/stream or reload the conversation.',
		request: { params: Params, body: jsonBody(StreamTurnBody) },
		responses: {
			200: {
				description: 'UI message stream for the assistant reply',
				content: { 'text/event-stream': { schema: z.string() } },
			},
			...errorResponses(400, 401, 403, 404, 409, 422, 503),
		},
	}),
	async (c) => {
		const body = c.req.valid('json');
		const deps = c.get('deps');
		const params = c.req.valid('param');
		const turn = streamTurn({
			...context(c),
			...params,
			...(body.resume ? resumeInput(body) : messageInput(body)),
		});
		// The turn reports its own failures to the client stream.
		void deferOrAwait(
			deps.backgroundWork,
			'conversation.turn',
			() => turn.done.catch(() => {}),
			deps.metrics,
			{ project_id: params.pid, conversation_id: params.cid },
		);
		await turn.started;
		return createUIMessageStreamResponse({ stream: turn.stream });
	},
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/conversations/{cid}/stream',
		operationId: 'conversations.reconnect',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Re-attach to the running reply',
		description:
			'Replays the chunks streamed so far for the turn running on this instance and follows it live. Responds 204 when no turn runs here; the saved conversation then carries the progress.',
		request: { params: Params },
		responses: {
			200: {
				description: 'UI message stream for the running reply',
				content: { 'text/event-stream': { schema: z.string() } },
			},
			204: { description: 'No reply is streaming on this instance' },
			...errorResponses(401, 403, 404),
		},
	}),
	async (c) => {
		const stream = await reconnectTurn({ ...context(c), ...c.req.valid('param') });
		if (!stream) return c.body(null, 204);
		return createUIMessageStreamResponse({ stream });
	},
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/stop',
		operationId: 'conversations.stop',
		tags: TAGS,
		summary: 'Stop the running reply',
		description:
			'Requests a stop on any instance. Completed results stay saved. Returns stopped=false if no turn is running, the expected message has changed, or a skill update is already publishing. In the latter case, the stop prevents further work but may not cancel that update.',
		request: targetedAction,
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: z.object({ stopped: z.boolean() }) }),
				'Stop request outcome',
			),
			...errorResponses(400, 401, 403, 404, 422),
		},
	}),
	async (c) =>
		ok(
			c,
			await stopConversation({ ...context(c), ...c.req.valid('param'), ...c.req.valid('json') }),
		),
);

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/continuation/dismiss',
		operationId: 'conversations.dismiss',
		tags: TAGS,
		summary: 'Discard the saved task without continuing it',
		request: targetedAction,
		responses: conversationResponses,
	}),
	async (c) =>
		okConversation(
			c,
			await dismissContinuation({ ...context(c), ...c.req.valid('param'), ...c.req.valid('json') }),
		),
);

const permissionParams = Params.extend({ rid: z.uuid() });
const decisionResponses = {
	200: jsonContent(
		z.object({
			success: z.literal(true),
			data: z.object({ accepted: z.boolean(), reason: z.literal('closed').optional() }),
		}),
		'Permission decision outcome',
	),
	...errorResponses(400, 401, 403, 404, 422),
};

app.openapi(
	createRoute({
		method: 'post',
		path: '/projects/{pid}/conversations/{cid}/permissions/{rid}',
		operationId: 'conversations.permissions.decide',
		'x-cli-hidden': true,
		tags: TAGS,
		summary: 'Answer a tool request or review a proposed skill update',
		description:
			'Skill updates require integration.read and integration.manage and the current review_id. An edit requires full replacement content and creates a new diff for approval.',
		request: { params: permissionParams, body: jsonBody(PermissionDecisionBody) },
		responses: decisionResponses,
	}),
	async (c) =>
		ok(
			c,
			await decidePermission({
				...context(c),
				...c.req.valid('param'),
				decision: consentDecision(c.req.valid('json')),
			}),
		),
);

app.openapi(
	createRoute({
		method: 'get',
		path: '/projects/{pid}/chat-permissions',
		operationId: 'chat-permissions.list',
		tags: TAGS,
		summary: 'List remembered tool permissions',
		request: { params: ProjectIdParam },
		responses: {
			200: jsonContent(
				z.object({
					success: z.literal(true),
					data: z.object({
						grants: z
							.array(ChatPermissionGrantSchema.clone().openapi('ChatPermissionGrant'))
							.max(200),
					}),
				}),
				'Remembered permissions',
			),
			...errorResponses(401, 403, 404),
		},
	}),
	async (c) => ok(c, await listChatPermissions({ ...context(c), ...c.req.valid('param') })),
);

app.openapi(
	createRoute({
		method: 'delete',
		path: '/projects/{pid}/chat-permissions/{grant_id}',
		operationId: 'chat-permissions.revoke',
		tags: TAGS,
		summary: 'Forget a remembered tool permission',
		request: { params: ProjectIdParam.extend({ grant_id: z.uuid() }) },
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: z.object({ removed: z.boolean() }) }),
				'Permission removal outcome',
			),
			...errorResponses(400, 401, 403, 404),
		},
	}),
	async (c) => ok(c, await revokeChatPermission({ ...context(c), ...c.req.valid('param') })),
);

export default app;
