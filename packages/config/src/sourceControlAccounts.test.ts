import { describe, expect, it } from 'vitest';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { makeSourceControlAccounts } from './sourceControlAccounts';
const configured = {
	MARIMOHUB_SOURCE_CONTROL_GITHUB_PUBLISH_ACTOR: 'user',
	MARIMOHUB_SOURCE_CONTROL_GITHUB_CLIENT_ID: 'client',
	MARIMOHUB_SOURCE_CONTROL_GITHUB_CLIENT_SECRET: 'secret',
	MARIMOHUB_SOURCE_CONTROL_GITHUB_APP_ID: '123',
	MARIMOHUB_SOURCE_CONTROL_GITHUB_APP_PRIVATE_KEY: 'configured-private-key',
	MARIMOHUB_APP_BASE_URL: 'https://hub.example',
	MARIMOHUB_SECRETS_KEK: '0123456789abcdef1032547698badcfeffeeddccbbaa99887766554433221100',
};
describe('personal source-control configuration', () => {
	it('preserves defaults and rejects unsupported combinations at startup', () => {
		expect(makeSourceControlAccounts({}, new MemoryBucket())).toEqual({
			githubPublishActor: 'app',
		});
		expect(() =>
			makeSourceControlAccounts(
				{ MARIMOHUB_SOURCE_CONTROL_GITHUB_PUBLISH_ACTOR: 'user' },
				new MemoryBucket(),
			),
		).toThrow('CLIENT_ID');
		expect(() =>
			makeSourceControlAccounts({ ...configured, MARIMOHUB_SECRETS_KEK: '' }, new MemoryBucket()),
		).toThrow('KEK');
	});
	it.each([
		'http://hub.example',
		'https://hub.example/path',
		'https://user:pass@hub.example',
		'https://hub.example?return=foreign',
	])('rejects unsafe callback origin %s', (base) => {
		expect(() =>
			makeSourceControlAccounts(
				{ ...configured, MARIMOHUB_APP_BASE_URL: base },
				new MemoryBucket(),
			),
		).toThrow('HTTPS origin');
	});
	it('requires github.com and retains management when switching back to App mode', () => {
		expect(() =>
			makeSourceControlAccounts(
				{ ...configured, MARIMOHUB_SOURCE_CONTROL_GITHUB_SERVER_URL: 'https://enterprise.example' },
				new MemoryBucket(),
			),
		).toThrow('github.com');
		expect(
			makeSourceControlAccounts(
				{ ...configured, MARIMOHUB_SOURCE_CONTROL_GITHUB_PUBLISH_ACTOR: 'app' },
				new MemoryBucket(),
			).githubAccounts,
		).toBeDefined();
		expect(
			makeSourceControlAccounts(configured, new MemoryBucket()).githubAccounts?.redirectUri,
		).toBe('https://hub.example/api/v1/me/github/callback');
	});
	describe('GitHub user token delivery', () => {
		const endpointConfig = {
			...configured,
			MARIMOHUB_SOURCE_CONTROL_GITHUB_USER_TOKEN_DELIVERY: 'endpoint',
			MARIMOHUB_AUTH_SESSION_SECRET: 'session-secret',
		};
		it('allows loopback HTTP for OAuth when token delivery is off', () => {
			const config = { ...configured, MARIMOHUB_APP_BASE_URL: 'http://localhost:3000' };
			expect(
				makeSourceControlAccounts(config, new MemoryBucket()).githubAccounts?.redirectUri,
			).toBe('http://localhost:3000/api/v1/me/github/callback');
		});
		it('is off by default', () => {
			expect(
				makeSourceControlAccounts(configured, new MemoryBucket(), 'exclusive').githubTokenEndpoint,
			).toBeUndefined();
		});
		it('signs with the hub session secret for endpoint delivery', () => {
			expect(
				makeSourceControlAccounts(endpointConfig, new MemoryBucket(), 'exclusive')
					.githubTokenEndpoint,
			).toEqual({ keyMaterial: 'session-secret' });
		});
		it.each([
			[{ MARIMOHUB_SOURCE_CONTROL_GITHUB_PUBLISH_ACTOR: 'app' }, 'exclusive', 'personal GitHub'],
			[{}, 'shared', 'exclusive editor sandboxes'],
			[{ MARIMOHUB_APP_BASE_URL: 'http://localhost:3000' }, 'exclusive', 'HTTPS origin'],
			[{ MARIMOHUB_AUTH_SESSION_SECRET: '   ' }, 'exclusive', 'MARIMOHUB_AUTH_SESSION_SECRET'],
			[
				{ MARIMOHUB_SOURCE_CONTROL_GITHUB_USER_TOKEN_DELIVERY: 'yes' },
				'exclusive',
				'off, endpoint',
			],
		] as const)('rejects %j with %s sandboxes', (overrides, sharing, message) => {
			expect(() =>
				makeSourceControlAccounts({ ...endpointConfig, ...overrides }, new MemoryBucket(), sharing),
			).toThrow(message);
		});
	});
});
