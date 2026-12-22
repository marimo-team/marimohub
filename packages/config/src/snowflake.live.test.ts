import { describe, expect, it } from 'vitest';
import { defaultRegistry } from '@marimo-hub/core';
import { browseContract } from '@marimo-hub/core/testing/browse-contract';
import type { BrowseContractFixture } from '@marimo-hub/core/testing/browse-contract';
import { createGuardedProbe } from './integrationProbe';

function fixture(name: string) {
	const key = `MARIMOHUB_TEST_SNOWFLAKE_${name}`;
	const value = process.env[key];
	if (!value) throw new Error(`Missing ${key}`);
	return value;
}

const live = process.env.MARIMOHUB_TEST_SNOWFLAKE_LIVE === '1';

function connection() {
	return {
		account: fixture('ACCOUNT'),
		auth: { method: 'oauth', token: fixture('TOKEN') },
		user: 'unused',
		database: fixture('DATABASE'),
		role: fixture('ROLE'),
	};
}

it.skipIf(!live)(
	'checks Snowflake OAuth metadata with an allowed and a denied role',
	async () => {
		const definition = defaultRegistry().get('snowflake');
		const probe = createGuardedProbe();
		const config = connection();
		const denied = fixture('DENIED_ROLE');
		const check = (role: string) =>
			definition.testConnection!(definition.configSchema.parse({ ...config, role }), probe);
		expect(await check(config.role)).toMatchObject({
			ok: true,
			details: expect.stringContaining('Configured database visible'),
		});
		expect(await check(denied)).toMatchObject({
			ok: false,
			details: expect.stringMatching(
				/role access could not be verified \(HTTP (400|401|403|422)\)/,
			),
		});
	},
	25_000,
);

describe.skipIf(!live || !process.env.MARIMOHUB_TEST_SNOWFLAKE_FIXTURE)(
	'Snowflake live catalog',
	() => {
		browseContract('Snowflake', () => {
			const definition = defaultRegistry().get('snowflake');
			return {
				browse: definition.browse!,
				config: definition.configSchema.parse(connection()),
				probe: createGuardedProbe({ maxResponseBytes: 1024 * 1024 }),
				setup: async () => JSON.parse(fixture('FIXTURE')) as BrowseContractFixture,
			};
		});
	},
);
