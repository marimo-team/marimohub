import { describe, expect, it, vi } from 'vitest';
import { ResourceExhaustedError } from '../../errors';
import { createIntegrationId } from '../../ids';
import type { ProjectId } from '../../ids';
import type { AuthenticatedPrincipal } from '../../ports/auth';
import type { IntegrationEntry } from '../../ports/integrations';
import { ACTOR, makeProject, uid } from '../../testing';
import { AuthorizationService } from '../authorization/AuthorizationService';
import { IntegrationInventoryService } from './IntegrationInventoryService';

const principal: AuthenticatedPrincipal = {
	id: ACTOR,
	email: 'actor@example.com',
	credential: { kind: 'development' },
};

function setup(count: number) {
	const projects = Array.from({ length: count }, () => makeProject());
	const entry: IntegrationEntry = {
		id: createIntegrationId(),
		scope: 'org',
		name: 'shared',
		kind: 'postgres',
		enabled: true,
		current_version: 1,
		created_by: ACTOR,
		created_at: projects[0].created_at,
		updated_at: projects[0].updated_at,
	};
	const list = vi.fn(async () => [entry]);
	const findProject = vi.fn(async (id: ProjectId) => projects.find((p) => p.id === id) ?? null);
	const inventory = new IntegrationInventoryService(
		{ accessCandidateIds: async () => projects.map((p) => p.id), findProject },
		{ list },
		new AuthorizationService({}),
	);
	return { projects, list, findProject, inventory, entry };
}

describe('IntegrationInventoryService', () => {
	it('limits authorized projects and supports narrowing beyond the covered set', async () => {
		const { projects, list, inventory } = setup(33);
		const result = await inventory.list(principal);
		expect(result.coverage).toEqual({ partial: true, projects_scanned: 32 });
		expect(list).toHaveBeenCalledTimes(32);
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0].projects).toHaveLength(32);
		const selected = await inventory.list(principal, projects[32].id);
		expect(selected.coverage).toEqual({ partial: false, projects_scanned: 1 });
		expect(selected.rows[0].projects).toMatchObject([{ project_id: projects[32].id }]);
	});

	it('bounds metadata reads even when stale candidates fail current authorization', async () => {
		const { projects, list, findProject, inventory } = setup(129);
		for (const project of projects.slice(0, 128)) {
			project.owner = uid('user_other');
			project.members = [];
		}
		const result = await inventory.list(principal);
		expect(findProject).toHaveBeenCalledTimes(128);
		expect(list).not.toHaveBeenCalled();
		expect(result).toEqual({
			rows: [],
			coverage: { partial: true, projects_scanned: 0 },
			facets: { kinds: [] },
		});
	});

	it('retains only complete project contexts when one list exceeds its head budget', async () => {
		const { projects, list, inventory } = setup(2);
		list.mockRejectedValueOnce(new ResourceExhaustedError());
		const result = await inventory.list(principal);
		expect(list).toHaveBeenCalledWith(projects[0].id, expect.objectContaining({ maxHeads: 500 }));
		expect(result.coverage).toEqual({ partial: true, projects_scanned: 1 });
		expect(result.rows[0].projects).toMatchObject([{ project_id: projects[1].id }]);
		expect(result.facets.kinds).toEqual([{ kind: 'postgres', count: 1 }]);
	});

	it('times out during project authorization without admitting late metadata', async () => {
		vi.useFakeTimers();
		try {
			const { inventory, projects, findProject, list } = setup(1);
			const late = Promise.withResolvers<(typeof projects)[number]>();
			findProject.mockReturnValueOnce(late.promise);
			const pending = inventory.list(principal);
			await vi.advanceTimersByTimeAsync(5000);
			expect(await pending).toEqual({
				rows: [],
				coverage: { partial: true, projects_scanned: 0 },
				facets: { kinds: [] },
			});
			late.resolve(projects[0]);
			await vi.advanceTimersByTimeAsync(0);
			expect(list).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('returns completed projects on deadline and ignores a late result', async () => {
		vi.useFakeTimers();
		try {
			const { projects, list, inventory, entry } = setup(3);
			const late = Promise.withResolvers<IntegrationEntry[]>();
			list.mockResolvedValueOnce([entry]).mockReturnValueOnce(late.promise);
			const pending = inventory.list(principal);
			await vi.advanceTimersByTimeAsync(5000);
			expect(list).toHaveBeenCalledTimes(2);
			const result = await pending;
			late.resolve([entry]);
			await vi.advanceTimersByTimeAsync(0);
			expect(result.rows[0].projects).toMatchObject([{ project_id: projects[0].id }]);
			expect(result.coverage).toEqual({ partial: true, projects_scanned: 1 });
			expect(list).not.toHaveBeenCalledWith(projects[2].id, expect.anything());
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not convert caller cancellation to partial coverage', async () => {
		const { inventory, list } = setup(2);
		const controller = new AbortController();
		list.mockImplementationOnce(async () => {
			controller.abort();
			return [];
		});
		await expect(inventory.list(principal, undefined, controller.signal)).rejects.toMatchObject({
			name: 'AbortError',
		});
		expect(list).toHaveBeenCalledOnce();
	});
});
