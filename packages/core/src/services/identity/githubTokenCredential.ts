import { GITHUB_TOKEN_URL_ENV, GITHUB_TOKEN_CREDENTIAL_ENV } from '../runtime/sandboxEnvironment';
import { createSessionCredential, validateSessionCredentialUrl } from './sessionCredential';
export type { SessionCredentialClaims as GitHubTokenCredentialClaims } from './sessionCredential';

export const { mint: mintGitHubTokenCredential, verify: verifyGitHubTokenCredential } =
	createSessionCredential({
		use: 'github-session-token',
		derivationLabel: 'marimohub/github-session-token/v1',
	});

export function validateGitHubTokenUrl(value: string): void {
	validateSessionCredentialUrl(value, 'GitHub token endpoint');
}

export function githubTokenEnv(url: string, credential: string): Record<string, string> {
	validateGitHubTokenUrl(url);
	return { [GITHUB_TOKEN_URL_ENV]: url, [GITHUB_TOKEN_CREDENTIAL_ENV]: credential };
}
