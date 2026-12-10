import { createRoute, z } from '@hono/zod-openapi';
import {
	deriveProposalId,
	PUBLISH_REQUEST_KEY_PREFIX,
	ConflictError,
	UnavailableError,
	joinUrlPath,
	bearerToken,
	ProjectId,
	SessionId,
	inspectPublishRequest,
	PullRequestTextSchema,
	NotFoundError,
	assertActivePublishSession,
	sessionSandbox,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal } from '@marimo-hub/core';
import { supportsSandboxPublishRequest } from './publishRequestSupport';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { sha256Hex } from '@marimo-hub/core/sha256';
import { publishNotebookProposal, changeRequestProposalId } from './changeRequestPublishing';
import {
	saveWorkingBranch,
	resumeWorkingBranch,
	auditBranchSave,
	openBranchPullRequest,
} from '../workingBranches';
import type { ApiDeps } from '../context';
import {
	fail,
	authorizeNotebookMeta,
	assertProjectRole,
	assertSessionAccess,
	commonErrors,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	resolvePublicBaseUrlFor,
	loadAuthorizedNotebook,
	SessionIdParam,
} from '../shared';

const FileReview = z.object({
	path: z.string(),
	operation: z.enum(['add', 'modify', 'delete']),
	before: z.string().nullable(),
	after: z.string().nullable(),
	sha256: z.string().optional(),
});
const PublishedRequest = z.object({ state: z.literal('published'), pull_request_url: z.url() });
const review = createRoute({
	method: 'get',
	path: '/projects/{pid}/notebooks/{nid}/sessions/{sid}/publish-requests/{publish_request_id}',
	operationId: 'notebooks.publish-requests.get',
	tags: ['Source control publishing'],
	summary: 'Read the proposed PR text, branch, and file changes',
	request: { params: SessionIdParam.extend({ publish_request_id: z.uuid() }) },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.union([
					PublishedRequest,
					z.object({
						state: z.enum(['pending', 'confirmed']),
						title: z.string(),
						body: z.string(),
						repo: z.string(),
						base_branch: z.string(),
						head_branch: z.string(),
						baseline_commit: z.string(),
						working_branch: z.boolean(),
						files: z.array(FileReview),
					}),
				]),
			}),
			'Reviewed changes',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409, 503),
	},
});

export function createSandboxPublishRequestsApp(deps: ApiDeps) {
	const app = new Hono();
	app.use(
		'*',
		bodyLimit({
			maxSize: 512 * 1024,
			onError: (c) => fail(c, 'PAYLOAD_TOO_LARGE', 'PR text exceeds the request size limit', 413),
		}),
	);
	app.post('/projects/:pid/sessions/:sid', async (c) => {
		const { pid, sid } = c.req.param();
		const key = bearerToken(c.req.raw);
		const denied = () => fail(c, 'UNAUTHORIZED', 'Invalid publication request credential', 401);
		if (!ProjectId.is(pid) || !SessionId.is(sid) || !key?.startsWith(PUBLISH_REQUEST_KEY_PREFIX))
			return denied();
		const session = await deps.services.sessions.getSession(pid, sid).catch((error: unknown) => {
			if (error instanceof NotFoundError) return null;
			throw error;
		});
		if (!session || session.publish_request_key_hash !== (await sha256Hex(key))) return denied();
		assertActivePublishSession(session);
		const input = PullRequestTextSchema.safeParse(await c.req.json().catch(() => null));
		if (!input.success) return fail(c, 'BAD_REQUEST', 'Invalid PR title or description', 400);
		const { source } = await deps.services.notebooks.getNotebook(pid, session.notebook_id);
		if (!supportsSandboxPublishRequest(deps, source))
			throw new ConflictError('Personal GitHub publishing is unavailable for this notebook.');
		const { digest } = await inspectPublishRequest(deps, {
			session,
			source,
			sandbox: sessionSandbox(deps.compute, session),
			workdir: deps.sandbox.workdir,
		});
		const id = crypto.randomUUID();
		await deps.services.sessions.replacePublishRequest(session, { id, digest, ...input.data });
		const review_url = joinUrlPath(
			resolvePublicBaseUrlFor(c.req.raw, deps.sandbox.appBaseUrl),
			`/projects/${pid}/notebooks/${session.notebook_id}/sessions/${sid}/publish/${id}`,
		);
		return c.json({ success: true, data: { id, review_url } }, 201);
	});
	return app;
}

async function authorizeReview(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	{ pid, nid, sid }: z.infer<typeof SessionIdParam>,
) {
	const project = await assertProjectRole(deps.services.projects, pid, user, 'project.read', deps);
	const notebook = await loadAuthorizedNotebook(deps, project, nid, user, 'project.read');
	const session = await deps.services.sessions.getSession(pid, sid);
	if (session.notebook_id !== nid) throw new NotFoundError('Session not found');
	await assertSessionAccess(project, session, user, deps, notebook.meta.security_labels ?? null);
	const action =
		notebook.source.type === 'git' && notebook.source.working_branch
			? 'working-branch.write'
			: 'change-request.publish';
	await assertProjectRole(deps.services.projects, pid, user, action, deps);
	await authorizeNotebookMeta(deps, project, notebook.meta, user, action);
	return { project, source: notebook.source, session };
}

async function loadPublishRequest(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	params: z.infer<typeof review.request.params>,
) {
	const { project, source, session } = await authorizeReview(deps, user, params);

	const draft = session.publish_draft;
	if (draft?.id !== params.publish_request_id)
		throw new NotFoundError('This publish request was dismissed or replaced');

	if (!draft.pull_request_url) assertActivePublishSession(session);
	const proposalId = await changeRequestProposalId(
		draft.reviewer ?? user.id,
		'publish-request',
		draft.id,
	);
	const branchId = await deriveProposalId(`publish-request/${draft.id}`);
	return { project, source, session, draft, proposalId, branchId };
}

const app = createApp();
app.openapi(review, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const params = c.req.valid('param');
	const { source, session, draft, proposalId, branchId } = await loadPublishRequest(
		deps,
		user,
		params,
	);
	c.header('Cache-Control', 'no-store');
	if (draft.pull_request_url)
		return c.json(
			{
				success: true,
				data: { state: 'published' as const, pull_request_url: draft.pull_request_url },
			},
			200,
		);
	if (!supportsSandboxPublishRequest(deps, source))
		throw new ConflictError('Personal GitHub publishing is unavailable for this notebook.');
	const { nid } = params;
	const { revision, files } = await inspectPublishRequest(deps, {
		session,
		source,
		sandbox: sessionSandbox(deps.compute, session),
		workdir: deps.sandbox.workdir,
		proposalId,
	});
	const head = source.working_branch ? revision.branch : `marimohub/${nid}/${branchId}`;
	const base = source.working_branch?.base_branch ?? revision.branch;
	return c.json(
		{
			success: true,
			data: {
				state: draft.reviewer === user.id ? ('confirmed' as const) : ('pending' as const),
				...(await deps.services.sessions.publishRequestText(session, draft)),
				repo: revision.repo,
				base_branch: base,
				head_branch: head,
				baseline_commit: revision.commit,
				working_branch: !!source.working_branch,
				files,
			},
		},
		200,
	);
});
const confirm = createRoute({
	method: 'post',
	path: `${review.path}/confirm`,
	operationId: 'notebooks.publish-requests.confirm',
	tags: review.tags,
	summary: 'Publish the reviewed changes with your connected GitHub account',
	description:
		'Confirmation reserves one publication attempt. A reviewer can retry or another authorized reviewer can take over after the attempt ends. Working notebooks save the reviewed changes before opening or returning their branch PR.',
	request: {
		params: review.request.params,
		body: jsonBody(PullRequestTextSchema),
	},
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: z.object({ pull_request_url: z.url() }) }),
			'Published pull request',
		),
		...commonErrors(),
		...errorResponses(400, 403, 404, 409, 503),
	},
});
app.openapi(confirm, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const params = c.req.valid('param');
	const { pid, nid, sid } = params;
	const { project, source, session, draft, branchId } = await loadPublishRequest(
		deps,
		user,
		params,
	);
	const edits = c.req.valid('json');
	const sessions = deps.services.sessions;
	if (draft.pull_request_url)
		return c.json({ success: true, data: { pull_request_url: draft.pull_request_url } }, 200);
	if (!supportsSandboxPublishRequest(deps, source))
		throw new ConflictError('Personal GitHub publishing is unavailable for this notebook.');
	const actor = await deps.sourceControl?.publicationActor?.('github', user.id);
	if (actor?.kind !== 'user' || actor.userId !== user.id)
		throw new ConflictError('Connect your GitHub account to publish.');
	const claimed = await sessions.claimPublishRequest(
		pid,
		sid,
		draft.id,
		user.id,
		edits,
		!!source.working_branch,
	);
	if (claimed.pull_request_url)
		return c.json({ success: true, data: { pull_request_url: claimed.pull_request_url } }, 200);
	const attemptId = claimed.attempt!.id;
	const check = () => sessions.updatePublishAttempt(pid, sid, attemptId, 'check');
	try {
		let url: string;
		if (source.working_branch) {
			let commit = claimed.saved_commit;
			if (!commit) {
				const owner = claimed.save_reviewer!;
				const action = await deps.services.workingBranches.resolveReviewSave(
					session,
					draft.id,
					owner,
					user.id,
				);
				let save;
				if (action.kind === 'saved') {
					save = action.receipt;
				} else if (action.kind === 'resume') {
					await check();
					save = await resumeWorkingBranch(deps, user, pid, nid, action.id);
				} else {
					if (owner !== user.id) {
						await sessions.updatePublishAttempt(pid, sid, attemptId, { save_reviewer: user.id });
					}
					save = await saveWorkingBranch(deps, user, {
						projectId: pid,
						notebookId: nid,
						sessionId: sid,
						idempotencyKey: draft.id,
						expectedChangesDigest: claimed.digest,
						checkAttempt: check,
					});
				}
				await auditBranchSave(c, save);
				if (save.state === 'conflict' || save.state === 'expired')
					throw new ConflictError(save.error ?? 'Submit a new publish request.');
				if (!save.commit || (save.state !== 'complete' && save.state !== 'no_changes'))
					throw new UnavailableError(save.error ?? 'Save is pending. Retry to finish publishing.');
				commit = save.commit;
				await sessions.updatePublishAttempt(pid, sid, attemptId, {
					saved_commit: commit,
					save_reviewer: save.author,
				});
			}
			const pr = await openBranchPullRequest(
				c,
				pid,
				nid,
				{ ...edits, draft: true, expectedHeadCommit: commit },
				check,
			);
			url = pr.url;
		} else {
			const proposalId = await changeRequestProposalId(user.id, 'publish-request', draft.id);
			const result = await publishNotebookProposal(c, project, nid, sid, proposalId, edits, {
				digest: claimed.digest,
				branchProposalId: branchId,
				verifiedCommits: sessions.verifiedPublishCommits(session, draft.id),
				check,
			});
			url = result.change_request.url;
		}
		await sessions.updatePublishAttempt(pid, sid, attemptId, { pull_request_url: url });
		return c.json({ success: true, data: { pull_request_url: url } }, 200);
	} finally {
		await sessions.updatePublishAttempt(pid, sid, attemptId, 'release');
	}
});

const dismiss = createRoute({
	method: 'delete',
	path: review.path,
	request: review.request,
	operationId: 'notebooks.publish-requests.dismiss',
	tags: review.tags,
	summary: 'Dismiss a publish request',
	responses: {
		200: jsonContent(z.object({ success: z.literal(true), data: z.object({}) }), 'Dismissed'),
		...commonErrors(),
		...errorResponses(403, 404, 409),
	},
});
app.openapi(dismiss, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const { pid, nid, sid, publish_request_id } = c.req.valid('param');
	await authorizeReview(deps, user, { pid, nid, sid });
	await deps.services.sessions.dismissPublishRequest(pid, sid, publish_request_id);
	return c.json({ success: true, data: {} }, 200);
});
export default app;
