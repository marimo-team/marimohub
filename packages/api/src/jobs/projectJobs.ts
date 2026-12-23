import { z } from '@hono/zod-openapi';
import {
	BadRequestError,
	MAX_JOB_NAME_LENGTH,
	NotebookId,
	SnapshotId,
	toPublicJobDefinition,
} from '@marimo-hub/core';
import type { AuthenticatedPrincipal, ProjectId } from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import {
	DEFAULT_PAGE_SIZE,
	MAX_PAGE_SIZE,
	PaginationQuery,
	decodeCursor,
	encodeCursor,
} from '../pagination';
import { mapVisibleJobs, projectJobAccess } from './operations';

export const ProjectJobListQuery = PaginationQuery.extend({
	notebook_id: z.string().regex(NotebookId.regex).refine(NotebookId.is).optional(),
	q: z
		.string()
		.trim()
		.max(MAX_JOB_NAME_LENGTH)
		.optional()
		.describe('Case-insensitive substring of the job name.'),
}).strict();

function scanPosition(scope: string, cursor?: string) {
	const decoded = decodeCursor(cursor);
	if (!decoded) return;
	const [snapshotId, notebook, job, extra] = decoded[1].split('.');
	const notebookIndex = Number(notebook);
	const jobIndex = Number(job);
	if (
		decoded[0] !== scope ||
		!SnapshotId.is(snapshotId) ||
		extra !== undefined ||
		!/^\d+$/.test(notebook) ||
		!/^\d+$/.test(job) ||
		!Number.isSafeInteger(notebookIndex) ||
		!Number.isSafeInteger(jobIndex) ||
		(notebookIndex === 0 && jobIndex === 0)
	) {
		throw new BadRequestError('Invalid pagination cursor');
	}
	return { snapshotId, notebookIndex, jobIndex };
}

export async function listProjectJobs(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
	query: z.infer<typeof ProjectJobListQuery>,
) {
	const access = await projectJobAccess(deps, user, pid);
	const q = query.q?.toLowerCase() ?? '';
	const scope = encodeURIComponent(JSON.stringify([pid, query.notebook_id, q]));
	const page = await deps.services.jobs.scanProjectJobsPage(
		pid,
		Math.min(query.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
		{
			onlyNotebook: query.notebook_id,
			position: scanPosition(scope, query.cursor),
			canRead: access.canRead,
		},
	);
	const items = await mapVisibleJobs(page.items, async (candidate) => {
		const projection = await access.projection(candidate.notebookId);
		const job = await deps.services.jobs.getIndexedJob(candidate);
		if (!job || !job.name.toLowerCase().includes(q)) return null;
		return projection.job(toPublicJobDefinition(job), { published: true });
	});
	return {
		items,
		next_cursor: page.next
			? encodeCursor(
					scope,
					[page.next.snapshotId, page.next.notebookIndex, page.next.jobIndex].join('.'),
				)
			: null,
	};
}
