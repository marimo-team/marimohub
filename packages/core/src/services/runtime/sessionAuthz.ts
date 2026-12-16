import type { EditorSandboxSharing, Role, SessionMode, ViewerMode } from '../../constants';
import { viewerSessionModes } from '../../constants';
import { roleAtLeast } from '../../authz';
import type { UserId } from '../../ids';
import type { CredentialKind } from '../../ports/auth';
import type { Session } from '../../schema';
import { MODE_POLICY, sessionMode } from './sessionState';

/**
 * The caller as session authorization sees them: their effective role on the
 * project (`null` = none) and the deployment's viewer tier. Computed once per
 * request (via `effectiveRole`) and fed to every `sessionCan` decision.
 */
export interface SessionActor {
	credentialKind?: CredentialKind;
	userId: UserId;
	role: Role | null;
	viewerMode?: ViewerMode;
	editorSandboxSharing?: EditorSandboxSharing;
}

/**
 * `attach` — reach the session's kernel: proxy/WS traffic, keep-alive
 * heartbeats, and seeing `sandbox_url` (in `subdomain` exposure the URL is
 * a bearer capability). `stop` — terminate or restart it.
 */
export type SessionAction = 'attach' | 'stop' | 'surface';

/** The session fields admission decisions read. */
export type SessionAdmissionRecord = Pick<
	Session,
	| 'mode'
	| 'ephemeral'
	| 'isolated_editor'
	| 'user_id'
	| 'editor_sandbox_sharing'
	| 'restricted_viewer_credentials'
	| 'personal_oauth'
>;

/**
 * May the actor START a session of `mode`? Editor+ always; a viewer exactly
 * when the deployment's viewer tier grants the mode (`VIEWER_SESSION_MODES`).
 */
export function canStartSessionMode(
	actor: Pick<SessionActor, 'role' | 'viewerMode'>,
	mode: SessionMode,
): boolean {
	if (actor.role === 'app-user') return mode === 'app';
	if (roleAtLeast(actor.role, 'editor')) return true;
	return actor.role === 'viewer' && viewerSessionModes(actor.viewerMode).includes(mode);
}

/**
 * The one session-permission decision. Everything downstream — the API's
 * throwing gates, the `sandbox_url` projection, and the `can` grants shipped
 * on session responses — is this function applied to (actor, session), so the
 * answers cannot drift between surfaces.
 *
 * Shared editors are reachable by every editor or higher role. Exclusive
 * editors are reachable only by their owner; a manager or admin may force-stop
 * one but may not attach. A viewer fully controls their own throwaway and may
 * attach to a shared app when their viewer tier grants it. Revoked membership
 * cuts access to every session.
 */
export function sessionCan(
	action: SessionAction,
	actor: SessionActor,
	session: SessionAdmissionRecord,
): boolean {
	if (
		action !== 'stop' &&
		session.personal_oauth &&
		!isPersonalOAuthCredential(actor.credentialKind)
	)
		return false;
	if (action === 'surface') {
		if (
			session.isolated_editor ||
			!roleAtLeast(actor.role, 'editor') ||
			sessionMode(session) !== 'edit'
		)
			return false;
		return sessionCan('attach', actor, session);
	}
	if (roleAtLeast(actor.role, 'editor')) {
		if (sessionMode(session) !== 'edit') return true;
		const sharing = session.editor_sandbox_sharing ?? actor.editorSandboxSharing ?? 'shared';
		if (sharing === 'shared') return true;
		if (session.user_id === actor.userId) return true;
		return action === 'stop' && roleAtLeast(actor.role, 'manager');
	}
	if (actor.role === 'app-user') {
		return action === 'attach' && sessionMode(session) === 'app' && !session.ephemeral;
	}
	if (actor.role === null) return false;
	if (session.ephemeral && session.user_id === actor.userId) {
		// The owner may always stop their own throwaway; `attach` additionally
		// requires the tier to still grant the mode, so a VIEWER_MODE downgrade
		// cuts a live viewer kernel immediately instead of waiting out the session.
		return (
			action === 'stop' ||
			((sessionMode(session) !== 'edit' || session.restricted_viewer_credentials === true) &&
				viewerSessionModes(actor.viewerMode).includes(sessionMode(session)))
		);
	}
	if (action === 'stop') return false;
	const mode = sessionMode(session);
	return (
		MODE_POLICY[mode].viewerSession === 'shared' &&
		viewerSessionModes(actor.viewerMode).includes(mode)
	);
}

export function isPersonalOAuthCredential(kind: CredentialKind | undefined): boolean {
	return kind === 'sso' || kind === 'development';
}

/** Both grants at once — the `can` object shipped on every session response. */
export function sessionGrants(
	actor: SessionActor,
	session: SessionAdmissionRecord,
): { attach: boolean; stop: boolean; surface: boolean } {
	return {
		attach: sessionCan('attach', actor, session),
		stop: sessionCan('stop', actor, session),
		surface: sessionCan('surface', actor, session),
	};
}
