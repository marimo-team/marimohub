import { ValidationError } from '../../errors';
import { Millis, Seconds } from '../../duration';
import { toBase64Url } from '../../internal/base64url';
import { signHs256Token, verifyHs256Token } from '../../internal/hs256';
import { hmacSha256 } from '../../internal/hmac';
import { WifCredentialsSubjectSchema } from './containerCredentials';
import type { WifCredentialsSubject } from './containerCredentials';

const TOKEN_USE = 'github-session-token';
const SECRET_DERIVATION_LABEL = 'marimohub/github-session-token/v1';
const DEFAULT_TOKEN_TTL_SECONDS = Seconds.hours(24 * 7);

/** Sandbox variables a `gh`/git credential helper reads to fetch the user's GitHub token. */
export const GITHUB_SESSION_TOKEN_ENV = [
	'MARIMOHUB_GITHUB_TOKEN_URL',
	'MARIMOHUB_GITHUB_TOKEN_AUTH',
] as const;

export interface GithubSessionTokenClaims {
	sessionId: string;
	projectId: string;
	userId: string;
	subject: WifCredentialsSubject;
}

export function githubSessionTokenDeadline(now = Date.now()): string {
	return new Date((Math.floor(now / 1000) + DEFAULT_TOKEN_TTL_SECONDS) * 1000).toISOString();
}

export function validateGithubSessionTokenUrl(value: string): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ValidationError('The GitHub session token endpoint requires an absolute HTTPS URL');
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
		throw new ValidationError(
			'The GitHub session token endpoint requires an HTTPS URL without credentials, query, or fragment',
		);
	}
}

// Domain-separated so a shared hub secret never signs a token another verifier accepts.
async function deriveSecret(keyMaterial: string): Promise<string> {
	return toBase64Url(await hmacSha256(keyMaterial, SECRET_DERIVATION_LABEL));
}

export async function mintGithubSessionToken(
	keyMaterial: string,
	claims: GithubSessionTokenClaims,
	opts: { expiresAt?: string; now?: () => number } = {},
): Promise<string> {
	const now = opts.now ?? (() => Date.now());
	const iat = Millis.toSeconds(Millis.of(now()));
	return signHs256Token(await deriveSecret(keyMaterial), {
		use: TOKEN_USE,
		sub: claims.sessionId,
		project_id: claims.projectId,
		user_id: claims.userId,
		subject: claims.subject,
		iat,
		exp: Math.min(
			iat + DEFAULT_TOKEN_TTL_SECONDS,
			opts.expiresAt ? Math.floor(Date.parse(opts.expiresAt) / 1000) : Infinity,
		),
	});
}

export async function verifyGithubSessionToken(
	keyMaterial: string,
	token: string,
	now: () => number = () => Date.now(),
): Promise<GithubSessionTokenClaims | null> {
	const payload = await verifyHs256Token(await deriveSecret(keyMaterial), token);
	if (!payload || payload.use !== TOKEN_USE) return null;
	if (
		typeof payload.exp !== 'number' ||
		!Number.isFinite(payload.exp) ||
		payload.exp <= Millis.toSeconds(Millis.of(now()))
	) {
		return null;
	}
	const { sub, project_id, user_id } = payload;
	if (typeof sub !== 'string' || typeof project_id !== 'string' || typeof user_id !== 'string') {
		return null;
	}
	const subject = WifCredentialsSubjectSchema.safeParse(payload.subject);
	if (!subject.success) return null;
	return { sessionId: sub, projectId: project_id, userId: user_id, subject: subject.data };
}

export function githubSessionTokenEnv(url: string, token: string): Record<string, string> {
	validateGithubSessionTokenUrl(url);
	const [urlName, authName] = GITHUB_SESSION_TOKEN_ENV;
	return { [urlName]: url, [authName]: token };
}
