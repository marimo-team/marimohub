import { describe, expect, it } from 'vitest';
import { mintWifCredentialsToken, verifyWifCredentialsToken } from './containerCredentials';
import {
	githubTokenEnv,
	mintGitHubTokenCredential,
	verifyGitHubTokenCredential,
} from './githubTokenCredential';

const claims = {
	sessionId: 'ses_1',
	projectId: 'proj_1',
	userId: 'user-alice',
	subject: { email: 'alice@example.com', credential: { kind: 'development' as const } },
};

describe('GitHub token credentials', () => {
	it('round-trips claims', async () => {
		const token = await mintGitHubTokenCredential('key', claims);
		expect(await verifyGitHubTokenCredential('key', token)).toEqual(claims);
	});

	it('rejects another key, an expired token, and a WIF token signed with the same key', async () => {
		const token = await mintGitHubTokenCredential('key', claims, {
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		expect(await verifyGitHubTokenCredential('other', token)).toBeNull();
		expect(await verifyWifCredentialsToken('key', token)).toBeNull();
		expect(await verifyGitHubTokenCredential('key', token, () => Date.now() + 61_000)).toBeNull();
		expect(
			await verifyGitHubTokenCredential('key', await mintWifCredentialsToken('key', claims)),
		).toBeNull();
	});

	it('requires an HTTPS endpoint without credentials or query', () => {
		expect(githubTokenEnv('https://hub.example/api/github/v1/token', 't')).toEqual({
			MARIMOHUB_GITHUB_TOKEN_URL: 'https://hub.example/api/github/v1/token',
			MARIMOHUB_GITHUB_TOKEN_CREDENTIAL: 't',
		});
		for (const url of [
			'http://hub.example/t',
			'https://u:p@hub.example/t',
			'https://h/t?x=1',
			'/relative',
			'https://h/t#fragment',
		])
			expect(() => githubTokenEnv(url, 't')).toThrow('HTTPS');
	});
});
