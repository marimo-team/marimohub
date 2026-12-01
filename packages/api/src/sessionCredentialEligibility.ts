import { isPastAuthorizationDeadline, sessionResourceNotebookId } from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	Project,
	ProjectId,
	Session,
	SessionId,
	UserId,
	WifCredentialsSubject,
} from '@marimo-hub/core';
import type { ApiDeps } from './context';
import { assertSessionPreviewActive, authorizationService } from './shared';

const LIVE_STATUSES: ReadonlySet<Session['status']> = new Set(['starting', 'running']);

export interface SessionCredentialClaims {
	projectId: ProjectId;
	sessionId: SessionId;
	userId: UserId;
	subject: WifCredentialsSubject;
}

/**
 * Re-checks, per fetch, that a session-scoped credential token still speaks for a live session
 * its owner may use. `null` means deny; a missing session or project throws `NotFoundError`.
 */
export async function eligibleCredentialSession(
	deps: ApiDeps,
	claims: SessionCredentialClaims,
	options: {
		session?: (session: Session) => boolean;
		project?: (project: Project) => boolean;
	} = {},
): Promise<{ session: Session; project: Project } | null> {
	const { projectId, sessionId, userId } = claims;
	const session = await deps.services.sessions.getSession(projectId, sessionId);
	if (
		session.user_id !== userId ||
		!LIVE_STATUSES.has(session.status) ||
		isPastAuthorizationDeadline(session, Date.now()) ||
		session.sandbox_reclaimed_at ||
		(options.session && !options.session(session))
	) {
		return null;
	}
	if (await deps.services.identities.isSuspended(userId)) return null;
	const project = await deps.services.projects.getProject(projectId, {
		consistency: 'validated',
	});
	if (options.project && !options.project(project)) return null;
	await assertSessionPreviewActive(deps, projectId, session);
	const notebookLabels = await deps.services.notebooks.getSecurityLabels(
		projectId,
		sessionResourceNotebookId(session),
		{ consistency: 'validated' },
	);
	// Same check the sandbox proxy applies, so a removed member or lost role stops minting.
	const subject: AuthenticatedPrincipal = { id: userId, ...claims.subject };
	const decision = await authorizationService(deps).authorize(subject, 'session.proxy', {
		kind: 'session',
		project,
		session,
		notebookLabels,
	});
	return decision.allowed ? { session, project } : null;
}
