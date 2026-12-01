import { isPastAuthorizationDeadline, sessionResourceNotebookId } from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	Project,
	ProjectId,
	Session,
	SessionId,
	UserId,
	SessionCredentialSubject,
} from '@marimo-hub/core';
import type { ApiDeps } from './context';
import { assertSessionPreviewActive, authorizationService } from './shared';

const LIVE_STATUSES: ReadonlySet<Session['status']> = new Set(['starting', 'running']);

interface SessionCredentialClaims {
	projectId: ProjectId;
	sessionId: SessionId;
	userId: UserId;
	subject: SessionCredentialSubject;
}

export async function authorizeSessionCredential(
	deps: ApiDeps,
	claims: SessionCredentialClaims,
	options: {
		sessionAllowed?: (session: Session) => boolean;
		projectAllowed?: (project: Project) => boolean;
	} = {},
): Promise<boolean> {
	const { projectId, sessionId, userId } = claims;
	const session = await deps.services.sessions.getSession(projectId, sessionId);
	if (
		session.user_id !== userId ||
		!LIVE_STATUSES.has(session.status) ||
		isPastAuthorizationDeadline(session, Date.now()) ||
		session.sandbox_reclaimed_at ||
		(options.sessionAllowed && !options.sessionAllowed(session))
	) {
		return false;
	}
	if (await deps.services.identities.isSuspended(userId)) return false;
	const project = await deps.services.projects.getProject(projectId, {
		consistency: 'validated',
	});
	if (options.projectAllowed && !options.projectAllowed(project)) return false;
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
	return decision.allowed;
}
