import { describe, expect, it } from 'vitest';
import { matchPersonalOAuthProfile } from '@marimo-hub/core/personal-oauth';
import { parsePersonalOAuthConfig } from './sandboxAuth';

const profile = {
	clientId: 'notebook',
	deviceEndpoint: 'https://login.example/device',
	tokenEndpoint: 'https://login.example/token',
	resourceOrigin: 'https://gateway.example:8443',
	verificationOrigins: ['https://verify.example'],
	scope: 'tables.read',
};

describe('personal OAuth deployment policy', () => {
	it('defaults to disabled and requires an explicit owner-only ingress assertion', () => {
		expect(parsePersonalOAuthConfig(undefined, undefined)).toBeUndefined();
		expect(parsePersonalOAuthConfig('[]', 'true')).toBeUndefined();
		expect(parsePersonalOAuthConfig('  ', undefined)).toBeUndefined();
		expect(parsePersonalOAuthConfig(' * ', undefined)).toEqual({
			profiles: '*',
			ownerIngress: false,
		});
		for (const malformed of ['"*"', '["*"]', '**', 'null']) {
			expect(() => parsePersonalOAuthConfig(malformed, undefined)).toThrow();
		}
		expect(() => parsePersonalOAuthConfig('*', 'all-users')).toThrow();
		expect(parsePersonalOAuthConfig(JSON.stringify([profile]), undefined)).toEqual({
			profiles: [profile],
			ownerIngress: false,
		});
		expect(parsePersonalOAuthConfig(JSON.stringify([profile]), 'true')?.ownerIngress).toBe(true);
		expect(() => parsePersonalOAuthConfig(undefined, 'all-users')).toThrow();
	});

	it.each([
		{ deviceEndpoint: 'http://login.example/device' },
		{ tokenEndpoint: 'https://user:secret@login.example/token' },
		{ verificationOrigins: ['https://verify.example/insecure'] },
		{ resourceOrigin: 'https://data.example?proxy' },
		{ tokenEndpoint: 'bad url' },
		{ client_secret: 'sensitive' },
		{ scope: 'tables.read offline_access' },
	])('rejects invalid or unexpected profile fields', (overrides) => {
		expect(() =>
			parsePersonalOAuthConfig(JSON.stringify([{ ...profile, ...overrides }]), undefined),
		).toThrow('Expected a JSON array');
	});

	it('checks all fields of one approved grant', () => {
		expect(matchPersonalOAuthProfile([profile], profile)).toEqual(profile);
		for (const substituted of [
			{ clientId: 'other' },
			{ deviceEndpoint: 'https://login.example/device2' },
			{ tokenEndpoint: 'https://login.example/token2' },
			{ resourceOrigin: 'https://gateway.example' },
			{ scope: 'tables.write' },
			{ resource: 'other' },
			{ audience: 'other' },
		]) {
			expect(matchPersonalOAuthProfile([profile], { ...profile, ...substituted })).toBeUndefined();
		}
		expect(matchPersonalOAuthProfile(undefined, profile)).toBeUndefined();
	});
});
