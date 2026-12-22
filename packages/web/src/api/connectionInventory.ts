import type { components } from '@marimo-hub/client';
import { useQuery } from '@tanstack/react-query';
import { apiClient, apiData } from './client';
import { listAllCursorPages } from './hooks';
import { integrationKeys } from './queryKeys';

type Row = components['schemas']['IntegrationInventoryRow'];

export const connectionStatuses = [
	'Enabled',
	'Inherited',
	'Project override',
	'Blocked by disabled override',
	'Disabled at source',
] as const;

type Status = (typeof connectionStatuses)[number];

function overrideKey(projectId: string, name: string) {
	return `${projectId}/${name}`;
}

export type ProjectOverrides = Record<string, boolean | undefined>;

export function projectOverride(locals: ProjectOverrides, projectId: string, name: string) {
	const enabled = locals[overrideKey(projectId, name)];
	if (enabled === undefined) return;
	return enabled ? 'Project override' : 'Blocked by disabled override';
}

function summarize(rows: Row[]) {
	// Overrides match by name within a project, even across kinds and cursor pages.
	const locals: ProjectOverrides = {};
	const overrides = new Set<string>();
	for (const row of rows) {
		for (const project of row.projects) {
			const key = overrideKey(project.project_id, row.name);
			if (row.scope === 'project') locals[key] = row.enabled;
			else if (project.shadowed) overrides.add(key);
		}
	}

	const connections = rows.map(({ id, name, kind, scope, enabled, updated_at, projects }) => ({
		id,
		name,
		kind,
		scope,
		enabled,
		updated_at,
		projects: projects.map(({ project_id, project_name, shadowed }) => {
			const key = overrideKey(project_id, name);
			if (scope === 'org' && !shadowed && locals[key] !== undefined)
				throw new Error('Inventory changed during pagination');
			let status: Status;
			if (!enabled) status = 'Disabled at source';
			else if (scope === 'project') status = overrides.has(key) ? 'Project override' : 'Enabled';
			else if (!shadowed) status = 'Inherited';
			else status = projectOverride(locals, project_id, name) ?? 'Project override';
			return { id: project_id, name: project_name, status, shadowed };
		}),
	}));
	return { connections, locals };
}

export type Connection = ReturnType<typeof summarize>['connections'][number];

// Org edits can change the effective status of every project.
export const inventoryKey = [...integrationKeys.org(), 'inventory'] as const;

export function useConnectionInventory(enabled: boolean, projectId?: string) {
	return useQuery({
		queryKey: [...inventoryKey, projectId],
		enabled,
		staleTime: 0,
		queryFn: async ({ signal }) => {
			let partial = false;
			let total: number | undefined;
			let scanned: number | undefined;
			const rows = await listAllCursorPages<Row>(async (cursor) => {
				const page = await apiData(
					apiClient.GET('/api/v1/integrations/inventory', {
						params: { query: { project_id: projectId, limit: 500, cursor } },
						signal,
					}),
				);
				// Each page rechecks access, so a role change can invalidate earlier results.
				if (
					total !== undefined &&
					(total !== page.total || scanned !== page.coverage.projects_scanned)
				) {
					throw new Error('Inventory changed during pagination');
				}
				total = page.total;
				scanned = page.coverage.projects_scanned;
				if (page.coverage.partial) partial = true;
				return page;
			}, 'Inventory cursor did not advance');
			if (rows.length !== total) throw new Error('Incomplete inventory');
			return { ...summarize(rows), partial, scanned };
		},
	});
}
