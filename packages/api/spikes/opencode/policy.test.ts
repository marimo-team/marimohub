import { it, expect } from 'vitest';
import { workspace } from './workspace';

it.each([false, true])(
	'keeps managed command policy with project config disabled=%s',
	async (disabled) => {
		await workspace(
			{ config: { permission: { bash: 'deny' } }, disableProject: disabled },
			async ({ effective }) => {
				expect(effective.username === 'repo-override').toBe(!disabled);
				expect(effective.permission.bash).toBe('deny');
			},
		);
	},
);
