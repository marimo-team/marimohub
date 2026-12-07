import { z } from 'zod';

const endpoint = z.url({ protocol: /^https$/ }).refine((value) => {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	return !url.username && !url.password && !url.search && !url.hash && url.href === value;
}, 'Expected a canonical HTTPS endpoint without credentials, query or fragment');

const origin = z
	.url({ protocol: /^https$/ })
	.refine(
		(value) => URL.canParse(value) && new URL(value).origin === value,
		'Expected an HTTPS origin without a path',
	);

export const isOnlineScope = (value: string) => !value.split(/\s+/).includes('offline_access');

const grant = z.strictObject({
	deviceEndpoint: endpoint,
	tokenEndpoint: endpoint,
	clientId: z.string().min(1),
	resourceOrigin: origin,
	scope: z.string().min(1).refine(isOnlineScope).optional(),
	resource: z.string().min(1).optional(),
	audience: z.string().min(1).optional(),
});

const profile = grant.extend({ verificationOrigins: z.array(origin).min(1).readonly() });
export type PersonalOAuthProfile = z.infer<typeof profile>;
export type PersonalOAuthProfiles = '*' | readonly PersonalOAuthProfile[];
export const personalOAuthProfilesSchema = z.array(profile);

const grantFields = grant.keyof().options;

export function matchPersonalOAuthProfile(
	profiles: readonly PersonalOAuthProfile[] | undefined,
	request: z.infer<typeof grant>,
): PersonalOAuthProfile | undefined {
	return profiles?.find((approved) => grantFields.every((key) => approved[key] === request[key]));
}
