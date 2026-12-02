import type { TempS3Creds } from '../../ports/credentialBroker';
import type { AWS_CONTAINER_CREDENTIAL_ENV } from '../integrations/environmentName';
import { s3TargetEnv } from './s3CredsEnv';
import { createSessionCredential, validateSessionCredentialUrl } from './sessionCredential';
export {
	sessionCredentialDeadline as wifCredentialsDeadline,
	sessionCredentialSubject as wifCredentialsSubject,
} from './sessionCredential';
export type {
	SessionCredentialClaims as WifCredentialsTokenClaims,
	SessionCredentialSubject as WifCredentialsSubject,
} from './sessionCredential';

export const { mint: mintWifCredentialsToken, verify: verifyWifCredentialsToken } =
	createSessionCredential({
		use: 'wif-container-credentials',
		derivationLabel: 'marimohub/wif-container-credentials-token/v1',
	});
export function validateWifCredentialsUrl(value: string): void {
	validateSessionCredentialUrl(value, 'WIF endpoint delivery');
}

// No static keys: env credentials take precedence over the container provider in SDK chains.
export function containerCredentialsEnv(
	credentialsUrl: string,
	token: string,
	endpoint?: string,
	region?: string,
): Record<string, string> {
	validateWifCredentialsUrl(credentialsUrl);
	const env: Partial<Record<(typeof AWS_CONTAINER_CREDENTIAL_ENV)[number], string>> = {
		AWS_CONTAINER_CREDENTIALS_FULL_URI: credentialsUrl,
		AWS_CONTAINER_AUTHORIZATION_TOKEN: token,
	};
	return { ...env, ...s3TargetEnv(endpoint, region) };
}

// botocore and the JS v3 SDK require every field, `Token` included (empty is valid).
export function toContainerCredentialsResponse(
	creds: TempS3Creds & { expiration: string },
): Record<string, string> {
	return {
		AccessKeyId: creds.accessKeyId,
		SecretAccessKey: creds.secretAccessKey,
		Token: creds.sessionToken ?? '',
		Expiration: creds.expiration,
	};
}
