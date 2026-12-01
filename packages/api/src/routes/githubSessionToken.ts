import { Hono } from 'hono';
import {
	ConflictError,
	ForbiddenError,
	NotFoundError,
	ProjectId,
	SessionId,
	sessionMode,
	UnavailableError,
	UserId,
	verifyGithubSessionToken,
} from '@marimo-hub/core';
import type { Session } from '@marimo-hub/core';
import type { HonoEnv } from '../context';
import { errorMetadata, logEvent } from '../log';
import { eligibleCredentialSession } from '../sessionCredentialEligibility';
import { fail } from '../shared';

export const GITHUB_SESSION_TOKEN_PREFIX = '/api/github/v1';
export const GITHUB_SESSION_TOKEN_PATH = `${GITHUB_SESSION_TOKEN_PREFIX}/token`;

/** Only the owner's own persistent editor sandbox: nobody else's code or connection shares it. */
export function sessionMayHoldGithubToken(session: Session): boolean {
	return (
		sessionMode(session) === 'edit' &&
		session.editor_sandbox_sharing === 'exclusive' &&
		!session.ephemeral &&
		!session.restricted_viewer_credentials
	);
}

export function createGithubSessionToken(): Hono<HonoEnv> {
	const app = new Hono<HonoEnv>();

	app.get('/token', async (c) => {
		const deps = c.get('deps');
		const endpoint = deps.githubSessionTokens;
		const accounts = deps.githubAccounts;
		if (!endpoint || !accounts) {
			return fail(c, 'NOT_FOUND', 'GitHub session tokens are not enabled', 404);
		}
		c.header('Cache-Control', 'no-store');

		const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
		const claims = token ? await verifyGithubSessionToken(endpoint.keyMaterial, token) : null;
		if (
			!claims ||
			!ProjectId.is(claims.projectId) ||
			!SessionId.is(claims.sessionId) ||
			!UserId.is(claims.userId)
		) {
			return fail(c, 'UNAUTHORIZED', 'Invalid or expired GitHub session token', 401);
		}
		const { projectId, sessionId, userId } = claims;
		const denied = () => fail(c, 'FORBIDDEN', 'Session is not eligible for a GitHub token', 403);

		let phase: 'eligibility' | 'token' = 'eligibility';
		try {
			const eligible = await eligibleCredentialSession(
				deps,
				{ projectId, sessionId, userId, subject: claims.subject },
				{ session: sessionMayHoldGithubToken },
			);
			if (!eligible) return denied();

			phase = 'token';
			const grant = await accounts.accessGrant(userId, await accounts.reference(userId));
			return c.json({ token: grant.token, expires_at: new Date(grant.expiresAt).toISOString() });
		} catch (err) {
			if (err instanceof NotFoundError) return denied();
			if (phase === 'token' && err instanceof ForbiddenError) {
				return fail(
					c,
					'FORBIDDEN',
					'Connect or reconnect your GitHub account in marimohub to use GitHub from this session',
					403,
				);
			}
			const retryable = err instanceof ConflictError || err instanceof UnavailableError;
			logEvent({
				level: retryable ? 'info' : 'warn',
				event:
					phase === 'token'
						? 'github_session_token_failed'
						: 'github_session_token_eligibility_failed',
				project_id: projectId,
				session_id: sessionId,
				...errorMetadata(err),
			});
			return fail(c, 'SERVICE_UNAVAILABLE', 'Could not obtain a GitHub token; retry shortly', 503);
		}
	});

	return app;
}
