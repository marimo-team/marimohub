import { vi } from 'vitest';
import { AesGcmSecretCodec, SourceControlAccountService } from '@marimo-hub/core';
import type { Bucket } from '@marimo-hub/core/ports/bucket';
import type { SourceControlAccountProvider } from '@marimo-hub/core/ports/source-control-account';

export function makeTestGitHubAccount(bucket: Bucket) {
	const provider: SourceControlAccountProvider = {
		provider: 'github',
		origin: 'https://github.com',
		clientId: 'test',
		authorizationUrl: ({ state }) => `https://github.com/login/oauth/authorize?state=${state}`,
		exchange: vi.fn(async () => ({
			accessToken: 'secret-access',
			refreshToken: 'secret-refresh',
			expiresAt: Date.now() + 3600000,
			refreshExpiresAt: Date.now() + 86400000,
		})),
		refresh: vi.fn(),
		identity: vi.fn(async () => ({ id: '123', login: 'alice' })),
		revoke: vi.fn(async () => {}),
	};
	const accounts = new SourceControlAccountService(
		bucket,
		new AesGcmSecretCodec({
			kek: '0123456789abcdef1032547698badcfeffeeddccbbaa99887766554433221100',
		}),
		provider,
		'https://hub.example/api/v1/me/github/callback',
		() => Date.now(),
	);
	return { accounts, provider };
}
