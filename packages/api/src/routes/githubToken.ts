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
	verifyGitHubTokenCredential,
} from '@marimo-hub/core';
import type { Session } from '@marimo-hub/core';
import type { HonoEnv } from '../context';
import { errorMetadata, logEvent } from '../log';
import { authorizeSessionCredential } from '../sessionCredentialEligibility';
import { fail } from '../shared';

export const GITHUB_TOKEN_PREFIX = '/api/github/v1';
export const GITHUB_TOKEN_PATH = `${GITHUB_TOKEN_PREFIX}/token`;

export function sessionMayHoldGitHubToken(
	session: Pick<
		Session,
		'mode' | 'editor_sandbox_sharing' | 'ephemeral' | 'restricted_viewer_credentials'
	>,
): boolean {
	return (
		sessionMode(session) === 'edit' &&
		session.editor_sandbox_sharing === 'exclusive' &&
		!session.ephemeral &&
		!session.restricted_viewer_credentials
	);
}

export function createGitHubTokenRoute(): Hono<HonoEnv> {
	const app = new Hono<HonoEnv>();

	app.get('/token', async (c) => {
		const deps = c.get('deps');
		const endpoint = deps.githubTokenEndpoint;
		const accounts = deps.githubAccounts;
		if (!endpoint || !accounts) {
			return fail(c, 'NOT_FOUND', 'GitHub token delivery is disabled', 404);
		}
		c.header('Cache-Control', 'no-store');

		const credential = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
		const claims = credential
			? await verifyGitHubTokenCredential(endpoint.keyMaterial, credential)
			: null;
		if (
			!claims ||
			!ProjectId.is(claims.projectId) ||
			!SessionId.is(claims.sessionId) ||
			!UserId.is(claims.userId)
		) {
			return fail(c, 'UNAUTHORIZED', 'Invalid or expired GitHub token credential', 401);
		}
		const { projectId, sessionId, userId } = claims;
		const denied = () => fail(c, 'FORBIDDEN', 'Session is not eligible for a GitHub token', 403);

		let phase: 'eligibility' | 'token' = 'eligibility';
		try {
			const eligible = await authorizeSessionCredential(
				deps,
				{ projectId, sessionId, userId, subject: claims.subject },
				{ sessionAllowed: sessionMayHoldGitHubToken },
			);
			if (!eligible) return denied();

			phase = 'token';
			const { token, expiresAt } = await accounts.accessTokenWithExpiry(userId);
			return c.json({
				success: true,
				data: { token, expires_at: new Date(expiresAt).toISOString() },
			});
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
				event: phase === 'token' ? 'github_token_failed' : 'github_token_eligibility_failed',
				project_id: projectId,
				session_id: sessionId,
				...errorMetadata(err),
			});
			return fail(c, 'SERVICE_UNAVAILABLE', 'Could not obtain a GitHub token. Retry later.', 503, {
				retryAfterSeconds: err instanceof UnavailableError ? err.retryAfterSeconds : undefined,
			});
		}
	});

	return app;
}
