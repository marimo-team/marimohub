import { describe, expect, it } from 'vitest';
import { personalOAuthForEditor } from './personalOAuth';

const policy = {
	profiles: [
		{
			clientId: 'notebook',
			deviceEndpoint: 'https://issuer.example/device',
			tokenEndpoint: 'https://issuer.example/token',
			resourceOrigin: 'https://catalog.example',
			verificationOrigins: ['https://issuer.example'],
		},
	],
	ownerIngress: false,
};
const editor = {
	mode: 'edit',
	restricted_viewer_credentials: false,
	editor_sandbox_sharing: 'exclusive',
} as const;

describe('personal OAuth editor admission', () => {
	it.each([
		['proxy', false, false, true],
		['proxy', true, false, true],
		['subdomain', false, false, false],
		['subdomain', true, false, true],
		['subdomain', false, true, true],
	] as const)(
		'checks %s, kernel auth %s and owner-only ingress %s',
		(mode, auth, ownerIngress, allowed) => {
			const profiles = personalOAuthForEditor(
				{ ...policy, ownerIngress },
				editor,
				'editor',
				'sso',
				mode,
				auth,
			);
			expect(profiles).toEqual(allowed ? policy.profiles : undefined);
		},
	);

	it.each(['eager', 'on-demand'] as const)(
		'requires owner ingress for a %s secondary surface on a subdomain',
		(start) => {
			const surfaces = { opencode: { start, port: 8081, embed: 'tab' as const } };
			expect(
				personalOAuthForEditor(policy, editor, 'editor', 'sso', 'subdomain', true, surfaces),
			).toBeUndefined();
			expect(
				personalOAuthForEditor(
					{ ...policy, ownerIngress: true },
					editor,
					'editor',
					'sso',
					'subdomain',
					true,
					surfaces,
				),
			).toEqual(policy.profiles);
			expect(
				personalOAuthForEditor(policy, editor, 'editor', 'sso', 'proxy', false, surfaces),
			).toEqual(policy.profiles);
		},
	);

	it('requires positive ownership and a human editor credential', () => {
		for (const session of [
			{ ...editor, mode: 'app' },
			{ ...editor, editor_sandbox_sharing: undefined },
			{ ...editor, editor_sandbox_sharing: 'shared' },
			{ ...editor, restricted_viewer_credentials: true },
			{ ...editor, restricted_viewer_credentials: undefined },
			{ ...editor, origin: { type: 'preview' } as never },
		] as const) {
			expect(
				personalOAuthForEditor(policy, session, 'admin', 'sso', 'proxy', true),
			).toBeUndefined();
		}
		for (const credential of [
			'personal-access-token',
			'external-access-token',
			'service-account',
		] as const) {
			expect(
				personalOAuthForEditor(policy, editor, 'admin', credential, 'proxy', true),
			).toBeUndefined();
		}
		for (const role of ['app-user', 'viewer', null] as const) {
			expect(personalOAuthForEditor(policy, editor, role, 'sso', 'proxy', true)).toBeUndefined();
		}
	});
});
