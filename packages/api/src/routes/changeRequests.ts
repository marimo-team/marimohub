import { CommitVerificationSchema } from '@marimo-hub/core/source-control-publication';
import { createRoute, z } from '@hono/zod-openapi';
import { PullRequestTextSchema, ProposalId } from '@marimo-hub/core';
import { idempotentCreate } from '../idempotency';
import {
	changeRequestProposalId,
	changeRequestRouteId,
	publishNotebookProposal,
} from './changeRequestPublishing';
import {
	assertProjectRole,
	commonErrors,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	loadAuthorizedNotebookMeta,
	RequiredIdempotencyKeyHeader,
	SessionIdParam,
} from '../shared';

const OpenChangeRequestBody = z
	.object({
		title: PullRequestTextSchema.shape.title.optional().openapi({
			description: 'Change request title. Defaults to the notebook title.',
			example: 'Update revenue dashboard',
		}),
		body: PullRequestTextSchema.shape.body.optional().openapi({
			description: 'Change request description. Defaults to the session and base commit.',
			example: 'Updates the regional revenue analysis.',
		}),
		target_proposal_id: z
			.string()
			.regex(ProposalId.regex)
			.refine(ProposalId.is)
			.optional()
			.openapi({
				description:
					'Published proposal whose existing change request should receive this new proposal. Omit to create a new change request.',
				example: 'prop-7h2k9qm4xz7rp3w8',
			}),
	})
	.openapi('OpenNotebookChangeRequestBody');

const ChangeRequestResponse = z
	.object({
		proposal_id: z.string().regex(ProposalId.regex).refine(ProposalId.is).openapi({
			description:
				'Identifier of the immutable proposal captured from the notebook session and published by this change request.',
			example: 'prop-7h2k9qm4xz7rp3w8',
		}),
		change_request: z.object({
			verification: CommitVerificationSchema.optional(),
			provider: z.string().min(1).openapi({ example: 'github' }),
			number: z.number().int().positive().openapi({ example: 42 }),
			url: z
				.url()
				.refine((value) => value.startsWith('https://'), 'Change request URL must use HTTPS')
				.openapi({ example: 'https://github.com/acme/analytics/pull/42' }),
			head_branch: z.string().min(1).openapi({
				example: 'marimohub/nb-7h2k9qm4xz7rp3w8/prop-7h2k9qm4xz7rp3w8',
			}),
			head_commit: z.string().min(1).openapi({ example: '9e107d9d372bb6826bd81d3542a419d6' }),
		}),
	})
	.openapi('OpenNotebookChangeRequestResult');

const openChangeRequest = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/sessions/{sid}/change-requests',
	operationId: 'notebooks.change-requests.open',
	tags: ['Source control publishing'],
	summary: 'Publish notebook changes to a new or existing change request',
	description:
		'A proposal is an immutable set of notebook changes captured with its exact source revision. This operation captures a proposal from a running persistent editor session and publishes it as a pull request, merge request, or equivalent through the configured source-control provider. Set target_proposal_id to update the change request published by that proposal; omit it to create a new change request. The Idempotency-Key header is required; retry with the same key to resume the same operation. If the error code is PROPOSAL_RETRY_REQUIRED, retry with a new key instead.',
	request: {
		params: SessionIdParam,
		headers: RequiredIdempotencyKeyHeader,
		body: jsonBody(OpenChangeRequestBody),
	},
	responses: {
		201: jsonContent(
			z.object({ success: z.literal(true), data: ChangeRequestResponse }),
			'Change request published',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409, 503),
	},
});

const changeRequestRoutes = createApp();

changeRequestRoutes.openapi(openChangeRequest, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid, sid } = c.req.valid('param');
	const idempotencyKey = c.req.valid('header')['idempotency-key'];
	const request = c.req.valid('json');
	const project = await assertProjectRole(
		deps.services.projects,
		pid,
		user,
		'change-request.publish',
		deps,
	);
	await loadAuthorizedNotebookMeta(deps, project, nid, user, 'change-request.publish');
	const routeId = changeRequestRouteId(pid, nid, sid);
	const data = await idempotentCreate(c, routeId, ChangeRequestResponse.parse, async () => {
		const proposalId = await changeRequestProposalId(user.id, routeId, idempotencyKey);
		return publishNotebookProposal(c, project, nid, sid, proposalId, request);
	});
	return c.json({ success: true, data }, 201);
});

export default changeRequestRoutes;
