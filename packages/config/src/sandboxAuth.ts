import { personalOAuthProfilesSchema } from '@marimo-hub/core/personal-oauth';
import { ConfigError } from './errors';
import { parseBool, parseEnumOr } from './env';

export function parseSandboxAuth(raw: string | undefined): 'on' | 'off' {
	return parseEnumOr(
		{ MARIMOHUB_SANDBOX_AUTH: raw },
		'MARIMOHUB_SANDBOX_AUTH',
		['on', 'off'] as const,
		'off',
		{
			docs: 'docs/security.md',
		},
	);
}

export function parsePersonalOAuthConfig(
	rawProfiles: string | undefined,
	rawOwnerIngress: string | undefined,
) {
	const ownerIngress = parseBool(
		{ MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS: rawOwnerIngress },
		'MARIMOHUB_PERSONAL_OAUTH_OWNER_INGRESS',
	);
	const value = rawProfiles?.trim();
	if (!value) return;
	if (value === '*') return { profiles: '*' as const, ownerIngress };
	try {
		const profiles = personalOAuthProfilesSchema.parse(JSON.parse(value));
		return profiles.length > 0 ? { profiles, ownerIngress } : undefined;
	} catch {
		throw new ConfigError(
			'Expected a JSON array of personal OAuth profiles with HTTPS endpoints and origins, or * to trust project managers.',
			{
				variable: 'MARIMOHUB_PERSONAL_OAUTH_PROFILES',
				docs: 'docs/integrations.md',
			},
		);
	}
}
