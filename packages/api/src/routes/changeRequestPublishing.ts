import {
	ConflictError,
	deriveProposalId,
	computeChangesDigest,
	sourceControlPublishFailure,
	NotFoundError,
	sessionSandbox,
	UnavailableError,
} from '@marimo-hub/core';
import type {
	AuthSubject,
	AuthUser,
	OpenChangeRequestResult,
	SourceControlCommitIdentity,
	ProjectId,
	NotebookId,
	NotebookProposal,
	NotebookProposalRecord,
	Project,
	ProposalId,
	SessionId,
	SourceControlPublisher,
	UserId,
} from '@marimo-hub/core';
import type { VerifiedCommitStore } from '@marimo-hub/core/ports/source-control';
import type { Context } from 'hono';
import { appendAudit, logEvent } from '../log';
import type { ApiDeps, HonoEnv } from '../context';
import { assertProjectRole, loadAuthorizedNotebookMeta, loadAuthorizedNotebook } from '../shared';

interface PrepareProposalInput {
	deps: Pick<ApiDeps, 'compute' | 'sandbox' | 'services' | 'sourceControl' | 'policy'>;
	project: Project;
	notebookId: NotebookId;
	sessionId: SessionId;
	proposalId: ProposalId;
	author: UserId;
	subject: AuthSubject;
	targetProposalId?: ProposalId;
	branchProposalId?: ProposalId;
}

interface PreparedProposal {
	proposal: NotebookProposal;
	publisher?: SourceControlPublisher;
	notebookTitle?: string;
	state: 'new' | 'pending' | 'published';
}

function publisherFor(
	deps: PrepareProposalInput['deps'],
	provider: string,
	projectId: Project['id'],
) {
	const publisher = deps.sourceControl?.getPublisher(provider, projectId);
	if (!publisher) {
		throw new UnavailableError(`Change-request publishing is not configured for ${provider}`);
	}
	return publisher;
}

function assertReusableProposal(record: NotebookProposalRecord, input: PrepareProposalInput): void {
	const { proposal } = record;
	if (
		proposal.proposal_id !== input.proposalId ||
		proposal.notebook_id !== input.notebookId ||
		proposal.session_id !== input.sessionId ||
		proposal.author !== input.author
	) {
		throw new ConflictError('The idempotency key belongs to a different proposal');
	}
}

export function changeRequestRouteId(pid: ProjectId, nid: NotebookId, sid: SessionId) {
	return `POST /projects/${pid}/notebooks/${nid}/sessions/${sid}/change-requests`;
}

export function changeRequestProposalId(actor: UserId, routeId: string, key: string) {
	return deriveProposalId(`${actor}\n${routeId}\n${key}`);
}

export async function findReusableProposal(
	deps: Pick<ApiDeps, 'services'>,
	pid: ProjectId,
	nid: NotebookId,
	proposalId: ProposalId,
) {
	try {
		return await deps.services.proposals.getReusableProposal(pid, nid, proposalId);
	} catch (error) {
		if (error instanceof NotFoundError) return;
		throw error;
	}
}

async function prepareProposal(input: PrepareProposalInput): Promise<PreparedProposal> {
	const reusable = await findReusableProposal(
		input.deps,
		input.project.id,
		input.notebookId,
		input.proposalId,
	);
	if (reusable) {
		assertReusableProposal(reusable, input);
		if (reusable.publication.state === 'published') {
			return { proposal: reusable.proposal, state: 'published' };
		}
	}

	const notebook = await loadAuthorizedNotebook(
		input.deps,
		input.project,
		input.notebookId,
		input.subject,
		'change-request.publish',
	);
	if (reusable) {
		return {
			proposal: reusable.proposal,
			publisher: publisherFor(input.deps, reusable.proposal.source.provider, input.project.id),
			notebookTitle: notebook.meta.title,
			state: 'pending',
		};
	}
	const session = await input.deps.services.sessions.getSession(input.project.id, input.sessionId);
	if (notebook.source.type !== 'git') {
		throw new ConflictError('Only git-synced notebooks can open change requests');
	}
	if (notebook.source.working_branch) {
		throw new ConflictError('Save to the working branch and use its notebook change request');
	}
	if (!session.sandbox_id) throw new ConflictError('The session has no sandbox');
	if (!session.source_version_id) {
		throw new ConflictError('The session has no synced source revision');
	}

	const { revision: sourceRevision, layout } = await input.deps.services.proposals.resolveWorkspace(
		input.deps.sandbox.workdir,
		input.project.id,
		input.notebookId,
		session.source_version_id,
		notebook.source,
	);
	const publisher = publisherFor(input.deps, sourceRevision.provider, input.project.id);
	const { proposal, created, publicationState } =
		await input.deps.services.proposals.captureProposalWithOutcome({
			projectId: input.project.id,
			notebookId: input.notebookId,
			proposalId: input.proposalId,
			session,
			sandbox: sessionSandbox(input.deps.compute, session),
			workdir: layout.workdir,
			gitRoot: layout.gitRoot,
			author: input.author,
			targetProposalId: input.targetProposalId,
			branchProposalId: input.branchProposalId,
			resolvedSourceRevision: sourceRevision,
		});
	return {
		proposal,
		publisher,
		notebookTitle: notebook.meta.title,
		state: created ? 'new' : publicationState,
	};
}

function commitCoAuthor(user: AuthUser): SourceControlCommitIdentity {
	const at = user.email.indexOf('@');
	const emailName = at > 0 ? user.email.slice(0, at) : user.email;
	return { name: user.name?.trim() || emailName, email: user.email };
}

export async function publishNotebookProposal(
	c: Context<HonoEnv>,
	project: Project,
	nid: NotebookId,
	sid: SessionId,
	proposalId: ProposalId,
	request: { title?: string; body?: string; target_proposal_id?: ProposalId },
	review?: {
		digest: string;
		branchProposalId: ProposalId;
		verifiedCommits: VerifiedCommitStore;
		check: () => Promise<void>;
	},
) {
	const deps = c.get('deps');
	const user = c.get('user');
	const pid = project.id;
	const { proposal, publisher, notebookTitle, state } = await prepareProposal({
		deps,
		project,
		notebookId: nid,
		sessionId: sid,
		proposalId,
		author: user.id,
		subject: user,
		targetProposalId: request.target_proposal_id,
		branchProposalId: review?.branchProposalId,
	});
	if (review) {
		const record = await deps.services.proposals.getProposal(pid, nid, proposalId);
		if (record.publication.publication_actor?.kind !== 'user')
			throw new ConflictError('Personal GitHub publishing is required');
		if ((await computeChangesDigest(proposal.base_version_id, proposal.changes)) !== review.digest)
			throw new ConflictError('Workspace changed. Review the current changes before publishing.');
	}
	const eventContext = {
		request_id: c.get('requestId') ?? null,
		user_id: user.id,
		project_id: pid,
		notebook_id: nid,
		proposal_id: proposal.proposal_id,
	};
	if (state === 'new') {
		logEvent({
			level: 'info',
			event: 'change_request.captured',
			...eventContext,
			size_bytes: proposal.changes.reduce(
				(total, change) => total + (change.operation === 'delete' ? 0 : change.size_bytes),
				0,
			),
		});
	}
	const publishStartedAt = Date.now();
	let changeRequest: OpenChangeRequestResult;
	try {
		changeRequest = await deps.services.proposals.publishChangeRequest({
			actor: user.id,
			verifiedCommits: review?.verifiedCommits,
			authorize: async () => {
				await review?.check();
				const current = await assertProjectRole(
					deps.services.projects,
					pid,
					user,
					'change-request.publish',
					deps,
				);
				await loadAuthorizedNotebookMeta(deps, current, nid, user, 'change-request.publish');
			},
			projectId: pid,
			notebookId: nid,
			proposalId: proposal.proposal_id,
			publisher,
			title: request.title ?? `Update ${notebookTitle ?? 'notebook'}`,
			body:
				request.body ??
				`Changes proposed from marimohub session ${sid}.\n\nBase commit: ${proposal.source.commit}`,
			coAuthor: commitCoAuthor(user),
		});
	} catch (error) {
		const failure = sourceControlPublishFailure(error);
		if (failure) {
			logEvent({
				level: 'warn',
				event: 'change_request.publish_failed',
				...eventContext,
				provider: failure.provider,
				repo: proposal.source.repo,
				stage: failure.stage,
				condition: failure.condition ?? null,
				status: failure.status ?? null,
				latency_ms: Date.now() - publishStartedAt,
			});
		}
		throw error;
	}
	if (state === 'published') {
		logEvent({
			level: 'info',
			event: 'change_request.reused',
			...eventContext,
			provider: proposal.source.provider,
			repo: proposal.source.repo,
			pr_number: changeRequest.number,
			verification: changeRequest.verification?.status ?? null,
			commit: changeRequest.headCommit,
		});
	} else {
		logEvent({
			level: 'info',
			event: 'change_request.published',
			...eventContext,
			provider: proposal.source.provider,
			repo: proposal.source.repo,
			pr_number: changeRequest.number,
			verification: changeRequest.verification?.status ?? null,
			commit: changeRequest.headCommit,
			latency_ms: Date.now() - publishStartedAt,
		});
	}
	const auditEvent = proposal.target_proposal_id
		? 'notebook.change_request.update'
		: 'notebook.change_request.open';
	await appendAudit(
		deps,
		{
			requestId: c.get('requestId'),
			method: c.req.method,
			path: c.req.path,
			userId: user.id,
		},
		auditEvent,
		() =>
			deps.services.events.append({
				event: auditEvent,
				actor: user.id,
				project_id: pid,
				notebook_id: nid,
				session_id: sid,
				proposal_id: proposal.proposal_id,
				provider: proposal.source.provider,
				change_request_number: changeRequest.number,
			}),
	);
	return {
		proposal_id: proposal.proposal_id,
		change_request: {
			provider: proposal.source.provider,
			number: changeRequest.number,
			url: changeRequest.url,
			head_branch: changeRequest.headBranch,
			head_commit: changeRequest.headCommit,
			verification: changeRequest.verification,
		},
	};
}
