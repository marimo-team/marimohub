import { describe, expect, it } from 'vitest';
import { mintWifCredentialsToken } from './containerCredentials';
import {
	githubSessionTokenEnv,
	mintGithubSessionToken,
	verifyGithubSessionToken,
} from './githubSessionToken';

const claims = {
	sessionId: 'ses_1',
	projectId: 'proj_1',
	userId: 'user-alice',
	subject: { email: 'alice@example.com', credential: { kind: 'development' as const } },
};

describe('GitHub session tokens', () => {
	it('round-trips claims', async () => {
		const token = await mintGithubSessionToken('key', claims);
		expect(await verifyGithubSessionToken('key', token)).toEqual(claims);
	});

	it('rejects another key, an expired token, and a WIF token signed with the same key', async () => {
		const token = await mintGithubSessionToken('key', claims, {
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		expect(await verifyGithubSessionToken('other', token)).toBeNull();
		expect(await verifyGithubSessionToken('key', token, () => Date.now() + 61_000)).toBeNull();
		expect(
			await verifyGithubSessionToken('key', await mintWifCredentialsToken('key', claims)),
		).toBeNull();
	});

	it('requires an HTTPS endpoint without credentials or query', () => {
		expect(githubSessionTokenEnv('https://hub.example/api/github/v1/token', 't')).toEqual({
			MARIMOHUB_GITHUB_TOKEN_URL: 'https://hub.example/api/github/v1/token',
			MARIMOHUB_GITHUB_TOKEN_AUTH: 't',
		});
		for (const url of ['http://hub.example/t', 'https://u:p@hub.example/t', 'https://h/t?x=1'])
			expect(() => githubSessionTokenEnv(url, 't')).toThrow('HTTPS');
	});
});
