import { z } from 'zod';
import { isOnlineScope, matchPersonalOAuthProfile } from '../personalOAuth';
import { envSegment } from '../sdk';
import type { RenderInput, RenderOutput } from '../sdk';
import { INTEGRATIONS_DIR } from '../bundle';
import { httpUrlField } from './common';

export const PERSONAL_HTTPS_ENDPOINT = /^https:\/\/[^\\?#\s]+$/;
const endpoint = httpUrlField().regex(
	PERSONAL_HTTPS_ENDPOINT,
	'Use an HTTPS endpoint without a query string or fragment',
);
const parameter = z.string().trim().min(1).max(2048);

export const deviceAuthorization = z.strictObject({
	method: z.literal('oauth2_device_code'),
	device_authorization_endpoint: endpoint,
	token_endpoint: endpoint,
	client_id: parameter,
	scope: parameter
		.refine(isOnlineScope, {
			error: 'Personal sign-in uses short-lived access tokens',
		})
		.optional(),
	resource: parameter.optional(),
	audience: parameter.optional(),
});

export const PERSONAL_SIGN_IN_REASON =
	'Personal sign-in requires an interactive, exclusive editor sandbox.';

export function personalVerificationOrigins(
	profiles: RenderInput<unknown>['personalOAuth'],
	auth: z.infer<typeof deviceAuthorization>,
	resourceUrl: string,
) {
	return profiles === '*'
		? '*'
		: matchPersonalOAuthProfile(profiles, {
				clientId: auth.client_id,
				deviceEndpoint: auth.device_authorization_endpoint,
				tokenEndpoint: auth.token_endpoint,
				resourceOrigin: new URL(resourceUrl).origin,
				scope: auth.scope,
				resource: auth.resource,
				audience: auth.audience,
			})?.verificationOrigins;
}

export function renderPersonalConnection(
	kind: 'iceberg_rest' | 'pyspark',
	input: Pick<RenderInput<unknown>, 'instanceName' | 'personalOAuth' | 'workload'>,
	auth: z.infer<typeof deviceAuthorization>,
	resourceUrl: string,
	connection: Record<string, unknown>,
): RenderOutput {
	const verificationOrigins = personalVerificationOrigins(input.personalOAuth, auth, resourceUrl);
	if (!verificationOrigins || input.workload.kind !== 'session') {
		return {
			warnings: [
				`Integration "${input.instanceName}" is unavailable. ${PERSONAL_SIGN_IN_REASON} The deployment must allow the provider and destination.`,
			],
		};
	}
	const path = `personal-oauth/${kind}/${input.instanceName}.json`;
	return {
		env: {
			[`MARIMOHUB_${kind.toUpperCase()}_${envSegment(input.instanceName)}_PERSONAL_OAUTH`]: `${INTEGRATIONS_DIR}/${path}`,
		},
		files: [
			{
				path,
				content: JSON.stringify({
					kind,
					name: input.instanceName,
					session_id: input.workload.id,
					auth,
					connection,
					verification_origins: verificationOrigins,
				}),
			},
		],
		manifestExtra: { auth_method: auth.method },
	};
}
