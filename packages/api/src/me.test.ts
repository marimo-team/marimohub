import { describe, it, expect } from 'vitest';
import type { Authenticator } from '@marimo-hub/core';
import { ACTOR } from '@marimo-hub/core/testing';
import { createTestApi, expectError, expectOk } from './testing';

describe('GET /api/v1/me', () => {
	it('returns the authenticated user with a null logout_url by default', async () => {
		const { request } = createTestApi();
		const res = await request('GET', '/me');
		expect(await expectOk(res)).toEqual({
			id: ACTOR,
			groups: [],
			email: `${ACTOR}@example.com`,
			name: null,
			picture_url: null,
			logout_url: null,
			is_super_admin: false,
			can_create_projects: true,
			app_only: false,
		});
	});

	it('returns optional profile fields and group-derived super-admin status', async () => {
		const authenticator: Authenticator = {
			authenticate: async () => ({
				credential: { kind: 'development' },
				id: ACTOR,
				email: `${ACTOR}@example.com`,
				name: 'Ada',
				pictureUrl: 'https://images.example.com/ada.png',
				entitlements: ['super-admin'],
				groups: ['team-a', 'team-b'],
			}),
		};
		const { request } = createTestApi({ deps: { authenticator } });
		expect(await expectOk(await request('GET', '/me'))).toMatchObject({
			name: 'Ada',
			picture_url: 'https://images.example.com/ada.png',
			groups: ['team-a', 'team-b'],
			is_super_admin: true,
		});
	});

	it('flags a configured super admin', async () => {
		const { request } = createTestApi({ deps: { policy: { superAdmins: [ACTOR] } } });
		expect((await expectOk(await request('GET', '/me'), 'me')).is_super_admin).toBe(true);
	});

	it('reports the effective project-creation capability', async () => {
		const denied = createTestApi({ deps: { policy: { projectCreationRestricted: true } } });
		expect((await expectOk(await denied.request('GET', '/me'), 'me')).can_create_projects).toBe(
			false,
		);

		const authenticator: Authenticator = {
			authenticate: async () => ({
				credential: { kind: 'development' },
				id: ACTOR,
				email: `${ACTOR}@example.com`,
				entitlements: ['project-creator'],
			}),
		};
		const allowed = createTestApi({
			deps: { authenticator, policy: { projectCreationRestricted: true } },
		});
		expect((await expectOk(await allowed.request('GET', '/me'), 'me')).can_create_projects).toBe(
			true,
		);
	});

	it('surfaces the authenticator logout URL when one is provided', async () => {
		const authenticator: Authenticator = {
			authenticate: async () => ({
				id: ACTOR,
				email: `${ACTOR}@example.com`,
				credential: { kind: 'development' },
			}),
			logoutUrl: () => 'https://idp.example/logout',
		};
		const { request } = createTestApi({ deps: { authenticator } });
		const res = await request('GET', '/me');
		expect((await expectOk(res, 'me')).logout_url).toBe('https://idp.example/logout');
	});

	it('requires authentication', async () => {
		const authenticator: Authenticator = { authenticate: async () => null };
		const { request } = createTestApi({ deps: { authenticator } });
		await expectError(await request('GET', '/me'), 401);
	});
});
