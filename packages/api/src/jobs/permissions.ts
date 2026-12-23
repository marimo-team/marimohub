import { ForbiddenError, JobId, NotFoundError, toPublicJobRun } from '@marimo-hub/core';
import type { JobDefinition, JobRun } from '@marimo-hub/core';
import { cachedRead } from '@marimo-hub/core/async';
import {
	isLiveRun,
	isTerminalRunStatus,
	jobCapabilities,
	nextScheduledAt,
	toSharedJobRunSummary,
} from '@marimo-hub/core/jobs';
import type { JobCapabilities } from '@marimo-hub/core/jobs';
import type { z } from 'zod';
import type { ApiDeps } from '../context';
import { assertProjectActionOn, authorizationService, authorizeNotebookMeta } from '../shared';
import type { AuthorizedNotebook } from './operations';
import type { JobResponseSchema } from './schemas';

export function isAccessDenied(error: unknown) {
	return error instanceof ForbiddenError || error instanceof NotFoundError;
}

export async function permits(check: () => Promise<unknown>) {
	try {
		await check();
		return true;
	} catch (error) {
		if (isAccessDenied(error)) return false;
		throw error;
	}
}

function projectJobRun(run: JobRun, capabilities: JobCapabilities) {
	switch (capabilities.history) {
		case 'full':
			return toPublicJobRun(run);
		case 'summary':
			return toSharedJobRunSummary(run);
		case 'none':
			return null;
	}
}

// Resolve against one authorized notebook read. Polls and stream rechecks need fresh decisions.
export async function resolveJobPermissions(deps: ApiDeps, target: AuthorizedNotebook) {
	const { project, notebook, user } = target;
	const authz = authorizationService(deps);
	const resource = {
		kind: 'project' as const,
		project,
		notebookLabels: notebook.security_labels ?? null,
	};
	const editor = await authz.authorize(user, 'notebook.write', resource);
	const trigger = await authz.authorize(user, 'job.trigger', resource);
	const capabilities = (
		job: Pick<JobDefinition, 'consumer_execution' | 'consumer_history'>,
		run?: JobRun,
	) =>
		jobCapabilities({
			userId: user.id,
			editor: editor.allowed,
			triggerAllowed: trigger.allowed,
			job,
			run,
		});
	// Labeled notebooks require the same project and notebook checks as the write route.
	let management: Promise<boolean> | undefined;
	function canManage() {
		if (notebook.security_labels === undefined) return editor.allowed;
		return (management ??= permits(async () => {
			await assertProjectActionOn(project, user, 'notebook.write', deps);
			await authorizeNotebookMeta(deps, project, notebook, user, 'notebook.write');
		}));
	}
	return {
		capabilities,
		canManage,
		// Unfiltered exports and live events can contain both code and diagnostics.
		canReadUnfiltered: async (caps: JobCapabilities) =>
			caps.canReadLogs && (await authz.authorize(user, 'project.read', resource)).allowed,
		visibleRun(job: JobDefinition, run: JobRun) {
			const caps = capabilities(job, run);
			const visible = projectJobRun(run, caps);
			if (!visible) return null;
			return {
				visible,
				caps,
				hasHtml: caps.canReadHtml && (run.output?.html_bytes ?? 0) > 0,
				canLinkLogs: async () =>
					caps.canReadLogs && run.output?.logs_bytes !== undefined && (await canManage()),
			};
		},
	};
}

export async function jobProjection(deps: ApiDeps, target: AuthorizedNotebook, now = Date.now()) {
	const permissions = await resolveJobPermissions(deps, target);
	const { project, notebook } = target;
	const manage = await permissions.canManage();
	const deleting = new Map<JobId, Promise<boolean>>();
	const isDeleting = (id: JobId) =>
		cachedRead(deleting, id, () =>
			deps.services.jobs.isDeleting({
				project_id: project.id,
				notebook_id: notebook.id,
				id,
			}),
		);
	const actions = (caps: JobCapabilities, blocked: boolean) => ({
		trigger: caps.canTrigger && !blocked,
		manage: manage && !blocked,
	});
	return {
		async job(job: z.infer<typeof JobResponseSchema>, { published }: { published?: boolean } = {}) {
			const blocked = published === undefined ? await isDeleting(JobId.parse(job.id)) : !published;
			return {
				...job,
				notebook_title: notebook.title,
				next_scheduled_at: blocked ? undefined : nextScheduledAt(job, now),
				actions: actions(permissions.capabilities(job), blocked),
			};
		},
		async run(job: JobDefinition, run: JobRun, surface: 'rest' | 'app' = 'rest') {
			const access = permissions.visibleRun(job, run);
			if (!access) return null;
			const { visible, caps, hasHtml, canLinkLogs } = access;
			if (surface === 'app') return visible;
			return {
				...visible,
				notebook_title: notebook.title,
				job_name: job.name,
				actions: {
					...actions(caps, await isDeleting(job.id)),
					stop: caps.canStop === true && !isTerminalRunStatus(run.status),
					inspect_output: hasHtml,
					follow:
						caps.canReadHtml &&
						!!deps.jobs?.liveRuns?.signingSecret &&
						!!deps.compute.connectExisting &&
						isLiveRun(run) &&
						(!run.deadline_at || Date.parse(run.deadline_at) > now),
					read_logs: await canLinkLogs(),
				},
			};
		},
	};
}
