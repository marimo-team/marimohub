import { describe, expect, it, vi } from 'vitest';
import { ACTOR, uid } from '@marimo-hub/core/testing';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { createFromEnv } from './index';
import { libraryEnv } from './testdata/serverEnv';

describe('automatic project access summaries', () => {
	it.each([undefined, '', ' \t ', 'old-rollout'])(
		'does not require the retired setting (%j)',
		async (value) => {
			const bucket = new MemoryBucket();
			const { services } = createFromEnv(
				{
					...libraryEnv,
					MARIMOHUB_PROJECT_ACCESS_GENERATION: value,
				},
				undefined,
				{ libraries: { bucket } },
			);
			await services.catalog.initialize(ACTOR);
			const project = await services.projects.createProject(
				{ name: 'Shared', description: '' },
				ACTOR,
			);
			const subject = { id: uid('member'), email: 'member@example.com' };
			await services.projects.addMember(project.id, { user_id: subject.id }, 'viewer', ACTOR);
			const [entry] = (await services.catalog.getCurrentSnapshot()).projects;
			expect(entry.access?.version).toBe(1);

			const get = vi.spyOn(bucket, 'get');
			expect((await services.projects.listProjects({ subject })).map((entry) => entry.id)).toEqual([
				project.id,
			]);
			expect(get.mock.calls.filter(([key]) => key.endsWith('/project.json'))).toHaveLength(0);
		},
	);
});
