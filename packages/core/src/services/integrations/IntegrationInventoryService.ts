import { withDeadline } from '../../async';
import { chunk } from '../../batching';
import { PromiseMemo } from '../../cache';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { ForbiddenError, NotFoundError, ResourceExhaustedError } from '../../errors';
import type { ProjectId } from '../../ids';
import type { AuthenticatedPrincipal } from '../../ports/auth';
import type { IntegrationEntry } from '../../ports/integrations';
import type { Project } from '../../schema';
import { MAX_INTEGRATIONS_PER_SCOPE } from '../../schema';
import { utf8Head } from '../../text';
import { tokenGrantAllowsProject } from '../../tokenGrants';
import type { AuthorizationService } from '../authorization/AuthorizationService';
import type { ProjectService } from '../content/ProjectService';
import type { IntegrationListOptions, ProjectIntegrationsService } from './contracts';

const MAX_CANDIDATES = 128;
const MAX_PROJECTS = 32;
// A targeted scan must fit both a full organization and a full project.
const MAX_HEAD_READS = 2 * MAX_INTEGRATIONS_PER_SCOPE;
const SCAN_TIMEOUT_MS = 5_000;
const PROJECT_NAME_BYTES = 256;

function displayName(name: string): string {
	const prefix = utf8Head(name.slice(0, PROJECT_NAME_BYTES + 1), PROJECT_NAME_BYTES);
	return prefix === name ? name : `${utf8Head(prefix, PROJECT_NAME_BYTES - 3)}…`;
}

function scanOptions(signal: AbortSignal): IntegrationListOptions {
	let remaining = MAX_HEAD_READS;
	return {
		maxHeads: MAX_INTEGRATIONS_PER_SCOPE,
		readMemo: new PromiseMemo(),
		signal,
		reserveHeads(count) {
			if (count > remaining) throw new ResourceExhaustedError();
			remaining -= count;
		},
	};
}

interface InventoryRow extends Pick<
	IntegrationEntry,
	'id' | 'scope' | 'kind' | 'name' | 'enabled' | 'updated_at'
> {
	projects: { project_id: ProjectId; project_name: string; shadowed: boolean }[];
}

export class IntegrationInventoryService {
	constructor(
		private readonly projects: Pick<ProjectService, 'accessCandidateIds' | 'findProject'>,
		private readonly integrations: Pick<ProjectIntegrationsService, 'list'>,
		private readonly authz: AuthorizationService,
	) {}

	private async authorizedProjects(
		principal: AuthenticatedPrincipal,
		projectId: ProjectId | undefined,
		signal: AbortSignal,
	) {
		if (!this.authz.credentialAllowsAction(principal, 'integration.read')) {
			throw new ForbiddenError('Token grant does not permit integration listing');
		}

		// Apply token scope before the scan limit so unrelated memberships cannot crowd out a grant.
		const grant = principal.credential.grant;
		if (projectId && !tokenGrantAllowsProject(grant, projectId)) {
			throw new NotFoundError('Project not found');
		}
		let ids: readonly ProjectId[];
		if (projectId) ids = [projectId];
		else if (grant && grant.projects !== '*') ids = grant.projects;
		else ids = await this.projects.accessCandidateIds(principal, this.authz, MAX_CANDIDATES + 1);

		// One extra authorized project establishes truncation without scanning the rest.
		const allowed: Project[] = [];
		for (const batch of chunk(ids.slice(0, MAX_CANDIDATES), MAX_PROJECTS + 1)) {
			const loaded = await mapWithConcurrency(
				batch,
				BUCKET_SCAN_CONCURRENCY,
				(id) => this.projects.findProject(id, { consistency: 'validated' }),
				{ signal },
			);
			signal.throwIfAborted();
			const candidates = loaded.filter((project) => project !== null);
			const decisions = await this.authz.authorizeMany(
				principal,
				'integration.read',
				candidates.map((project) => ({ kind: 'project', project })),
			);
			allowed.push(...candidates.filter((_, index) => decisions[index].allowed));
			if (allowed.length > MAX_PROJECTS) break;
		}
		if (projectId && allowed.length === 0) throw new NotFoundError('Project not found');

		return {
			projects: allowed.slice(0, MAX_PROJECTS),
			truncated: ids.length > MAX_CANDIDATES || allowed.length > MAX_PROJECTS,
		};
	}

	async list(principal: AuthenticatedPrincipal, projectId?: ProjectId, signal?: AbortSignal) {
		const covered: { project: Project; entries: IntegrationEntry[] }[] = [];
		const scan = async (deadline: AbortSignal) => {
			const { projects, truncated } = await this.authorizedProjects(principal, projectId, deadline);
			const options = scanOptions(deadline);
			// Reserve in project order so storage latency cannot decide which projects fit.
			for (const project of projects) {
				deadline.throwIfAborted();
				try {
					const entries = await this.integrations.list(project.id, options);
					deadline.throwIfAborted();
					covered.push({ project, entries });
				} catch (error) {
					if (!(error instanceof ResourceExhaustedError)) throw error;
				}
			}
			return truncated || covered.length < projects.length;
		};

		const timeout = new Error('Inventory scan timed out');
		const partial = await withDeadline(scan, {
			timeoutMs: SCAN_TIMEOUT_MS,
			timeoutError: () => timeout,
			signal,
		}).catch((error: unknown) => {
			if (error !== timeout) throw error;
			return true;
		});

		const rows = new Map<string, InventoryRow>();
		const kinds = new Map<string, number>();
		for (const { project, entries } of covered) {
			const projectName = displayName(project.name);
			for (const { id, scope, name, kind, enabled, updated_at, shadowed } of entries) {
				const key = scope === 'org' ? id : `${project.id}/${id}`;
				let row = rows.get(key);
				if (!row) {
					row = { id, scope, name, kind, enabled, updated_at, projects: [] };
					rows.set(key, row);
					kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
				}
				row.projects.push({
					project_id: project.id,
					project_name: projectName,
					shadowed: shadowed ?? false,
				});
			}
		}
		return {
			rows: [...rows.values()],
			coverage: {
				partial,
				projects_scanned: covered.length,
			},
			facets: { kinds: Array.from(kinds, ([kind, count]) => ({ kind, count })) },
		};
	}
}
