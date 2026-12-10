import { z } from 'zod';
import { ValidationError } from '../../errors';
import { Millis, Seconds } from '../../duration';
import { toBase64Url } from '../../internal/base64url';
import { signHs256Token, verifyHs256Token } from '../../internal/hs256';
import { hmacSha256 } from '../../internal/hmac';
import { AUTH_ENTITLEMENTS, CREDENTIAL_KINDS, MAX_AUTH_GROUPS } from '../../ports/auth';
import type { AuthenticatedPrincipal } from '../../ports/auth';
import { TokenGrantSchema } from '../../tokenGrants';

const DEFAULT_TOKEN_TTL_SECONDS = Seconds.hours(24 * 7);

export function sessionCredentialDeadline(now = Date.now()): string {
	return new Date((Math.floor(now / 1000) + DEFAULT_TOKEN_TTL_SECONDS) * 1000).toISOString();
}

export function validateSessionCredentialUrl(value: string, endpoint: string): void {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ValidationError(`${endpoint} requires an absolute HTTPS URL`);
	}
	if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
		throw new ValidationError(
			`${endpoint} requires an HTTPS URL without credentials, query, or fragment`,
		);
	}
}

/**
 * The launch principal's authorization inputs that storage cannot reproduce.
 * Project membership is re-read on every fetch; group-derived access is
 * already bounded by the session's authorization deadline.
 */
const SessionCredentialSubjectSchema = z.object({
	email: z.string(),
	groups: z.array(z.string()).max(MAX_AUTH_GROUPS).optional(),
	entitlements: z.array(z.enum(AUTH_ENTITLEMENTS)).optional(),
	credential: z.object({
		kind: z.enum(CREDENTIAL_KINDS),
		id: z.string().optional(),
		grant: TokenGrantSchema.optional(),
		subjectContextRef: z.string().optional(),
	}),
});

export type SessionCredentialSubject = z.infer<typeof SessionCredentialSubjectSchema>;

export function sessionCredentialSubject(
	principal: AuthenticatedPrincipal,
): SessionCredentialSubject {
	const { kind, id, grant, subjectContextRef } = principal.credential;
	return {
		email: principal.email,
		...(principal.groups?.length ? { groups: [...principal.groups] } : {}),
		...(principal.entitlements?.length ? { entitlements: [...principal.entitlements] } : {}),
		credential: {
			kind,
			...(id !== undefined ? { id } : {}),
			...(grant ? { grant } : {}),
			...(subjectContextRef !== undefined ? { subjectContextRef } : {}),
		},
	};
}

export interface SessionCredentialClaims {
	sessionId: string;
	projectId: string;
	userId: string;
	subject: SessionCredentialSubject;
}

export function createSessionCredential({
	use,
	derivationLabel,
}: {
	use: string;
	derivationLabel: string;
}) {
	// Domain-separated so the token can't be confused with any other HMAC over the signing key.
	async function deriveSecret(keyMaterial: string): Promise<string> {
		return toBase64Url(await hmacSha256(keyMaterial, derivationLabel));
	}

	async function mint(
		keyMaterial: string,
		claims: SessionCredentialClaims,
		opts: { ttlSeconds?: Seconds; expiresAt?: string; now?: () => number } = {},
	): Promise<string> {
		const now = opts.now ?? (() => Date.now());
		const iat = Millis.toSeconds(Millis.of(now()));
		const payload = {
			use,
			sub: claims.sessionId,
			project_id: claims.projectId,
			user_id: claims.userId,
			subject: claims.subject,
			iat,
			exp: Math.min(
				iat + (opts.ttlSeconds ?? DEFAULT_TOKEN_TTL_SECONDS),
				opts.expiresAt ? Math.floor(Date.parse(opts.expiresAt) / 1000) : Infinity,
			),
		};
		return signHs256Token(await deriveSecret(keyMaterial), payload);
	}

	async function verify(
		keyMaterial: string,
		token: string,
		now: () => number = () => Date.now(),
	): Promise<SessionCredentialClaims | null> {
		const payload = await verifyHs256Token(await deriveSecret(keyMaterial), token);
		if (!payload) return null;
		if (payload.use !== use) return null;
		// RFC 7519: a token must not be accepted on or after `exp`.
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
		const subject = SessionCredentialSubjectSchema.safeParse(payload.subject);
		if (!subject.success) return null;
		return { sessionId: sub, projectId: project_id, userId: user_id, subject: subject.data };
	}

	return { mint, verify };
}
