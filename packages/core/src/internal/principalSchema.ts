import { z } from 'zod';
import { UserId } from '../ids';
import { AUTH_ENTITLEMENTS, CREDENTIAL_KINDS } from '../ports/auth';
import { TokenGrantSchema } from '../tokenGrants';

export const principalSchema = z.looseObject({
	id: z.string().refine(UserId.is),
	email: z.string(),
	name: z.string().optional(),
	pictureUrl: z.string().optional(),
	entitlements: z.array(z.enum(AUTH_ENTITLEMENTS)).optional(),
	groups: z.array(z.string()).optional(),
	entitlementsExpiresAt: z.string().optional(),
	credential: z.looseObject({
		kind: z.enum(CREDENTIAL_KINDS),
		id: z.string().optional(),
		expiresAt: z.string().optional(),
		grant: TokenGrantSchema.optional(),
		oauth: z
			.object({ clientId: z.string(), resource: z.string(), scopes: z.array(z.string()) })
			.optional(),
		mcpResource: z.string().optional(),
		subjectContextRef: z.string().optional(),
	}),
});
