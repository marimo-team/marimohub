import { z } from 'zod';
import { toBase64Url } from '../../../internal/base64url';
import { hmacSha256 } from '../../../internal/hmac';
import { signHs256Token, verifyHs256Token } from '../../../internal/hs256';

const Inspection = z.object({
	scope: z.string(),
	bucket: z.string(),
	key: z.string(),
	etag: z.string(),
	columns: z.array(z.object({ name: z.string(), type: z.string() })),
	expires_at: z.number(),
});

async function inspectionSecret(secret: string) {
	return toBase64Url(await hmacSha256(secret, 'marimohub/s3-sql-inspection/v1'));
}

export async function signSqlInspection(secret: string, inspection: z.infer<typeof Inspection>) {
	return signHs256Token(await inspectionSecret(secret), inspection);
}

export async function verifySqlInspection(secret: string, token: string, scope: string) {
	const parsed = Inspection.safeParse(
		await verifyHs256Token(await inspectionSecret(secret), token),
	);
	if (parsed.success && parsed.data.scope === scope && parsed.data.expires_at > Date.now())
		return parsed.data;
	return null;
}
