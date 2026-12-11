import { Millis } from '../../duration';
import { NotebookId, ProjectId, SessionId, UserId } from '../../ids';
import { signHs256Token, verifyHs256Token } from '../../internal/hs256';

/**
 * A start request announces its editor URL as soon as it is authorized, before it creates
 * the session record that the proxy normally authorizes against. The grant carries that
 * authorization to the proxy for the short time until the record exists.
 */
export interface EditorPageGrant {
	projectId: ProjectId;
	notebookId: NotebookId;
	sessionId: SessionId;
	userId: UserId;
}

export const EDITOR_PAGE_GRANT_COOKIE = 'mhub_editor_page';
/** Session records appear within seconds. A longer grant would outlive a revoked role. */
export const EDITOR_PAGE_GRANT_TTL_SECONDS = 60;
// Other tokens signed with the same secret must not pass as grants.
const AUDIENCE = 'editor-page';

export async function signEditorPageGrant(
	secret: string,
	grant: EditorPageGrant & { authorizationExpiresAt?: string },
	now: () => number = Date.now,
): Promise<string> {
	const maxExpiry = now() + EDITOR_PAGE_GRANT_TTL_SECONDS * 1000;
	const expiresAt =
		grant.authorizationExpiresAt === undefined
			? maxExpiry
			: Math.min(maxExpiry, Date.parse(grant.authorizationExpiresAt));
	return signHs256Token(secret, {
		aud: AUDIENCE,
		sub: grant.sessionId,
		project_id: grant.projectId,
		notebook_id: grant.notebookId,
		user_id: grant.userId,
		exp: Millis.toSeconds(Millis.of(expiresAt)),
	});
}

/** The grant and its expiry in epoch milliseconds, or null for a forged, foreign, or expired token. */
export async function verifyEditorPageGrant(
	secret: string,
	token: string,
	now: () => number = Date.now,
): Promise<(EditorPageGrant & { expiresAt: number }) | null> {
	const payload = await verifyHs256Token(secret, token);
	if (!payload || payload.aud !== AUDIENCE) return null;
	const { sub, project_id, notebook_id, user_id, exp } = payload;
	if (
		typeof exp !== 'number' ||
		exp * 1000 <= now() ||
		typeof sub !== 'string' ||
		typeof project_id !== 'string' ||
		typeof notebook_id !== 'string' ||
		typeof user_id !== 'string'
	)
		return null;
	if (!SessionId.is(sub) || !ProjectId.is(project_id) || !NotebookId.is(notebook_id)) return null;
	return {
		sessionId: sub,
		projectId: project_id,
		notebookId: notebook_id,
		userId: UserId.parse(user_id),
		expiresAt: exp * 1000,
	};
}

/**
 * The `Set-Cookie` value that returns the grant on requests below `editorUrl` only.
 * HttpOnly keeps it from page scripts, which run notebook-authored code.
 */
export function editorPageGrantCookie(editorUrl: string, token: string): string {
	const url = new URL(editorUrl);
	const path = url.pathname.replace(/\/+$/, '') || '/';
	const secure = url.protocol === 'https:' ? '; Secure' : '';
	return `${EDITOR_PAGE_GRANT_COOKIE}=${token}; Path=${path}; Max-Age=${EDITOR_PAGE_GRANT_TTL_SECONDS}; HttpOnly; SameSite=Strict${secure}`;
}

/** The grant token from a request's `Cookie` header, if it carries one. */
export function editorPageGrantFromCookies(header: string | null): string | undefined {
	for (const part of header?.split(';') ?? []) {
		const [name, ...value] = part.trim().split('=');
		if (name === EDITOR_PAGE_GRANT_COOKIE) return value.join('=');
	}
}
