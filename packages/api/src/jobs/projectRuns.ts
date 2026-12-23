import type { z } from '@hono/zod-openapi';
import { cachedRead } from '@marimo-hub/core/async';
import { RunTagKeySchema, RunTagValueSchema } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, ProjectId } from '@marimo-hub/core';
import type { ApiDeps } from '../context';
import { mapVisibleJobs, projectJobAccess } from './operations';
import {
	RunListQuery,
	RunListOptionsSchema,
	prepareRunListQuery,
	matchesRunFilter,
} from './runQuery';

const tagFields = {
	tag_key: RunTagKeySchema.optional(),
	tag_value: RunTagValueSchema.optional(),
};
const hasTagPair = (options: { tag_key?: string; tag_value?: string }) =>
	(options.tag_key === undefined) === (options.tag_value === undefined);
const tagPairError = { message: 'tag_key and tag_value must be supplied together' };

export const ProjectRunListQuery = RunListQuery.safeExtend(tagFields)
	.strict()
	.refine(hasTagPair, tagPairError);
export const ProjectRunListBody = RunListOptionsSchema.safeExtend(tagFields)
	.strict()
	.refine(hasTagPair, tagPairError);

export type ProjectRunListOptions = z.infer<typeof ProjectRunListBody>;

export async function listProjectRuns(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	pid: ProjectId,
	query: ProjectRunListOptions,
	surface: 'rest' | 'app' = 'app',
) {
	const access = await projectJobAccess(deps, user, pid);
	const tag =
		query.tag_key === undefined ? undefined : { key: query.tag_key, value: query.tag_value! };
	const { filter, limit, afterRunId, nextCursor } = prepareRunListQuery(query, user.id, [
		pid,
		tag ?? null,
	]);
	const page = await deps.services.jobRuns.listProjectRunsPage(pid, limit, afterRunId, tag);

	const targets = new Map<string, ReturnType<typeof deps.services.jobs.getJob>>();
	const visible = await mapVisibleJobs(page.items, async (run) => {
		const projection = await access.projection(run.notebook_id);
		const job = await cachedRead(targets, `${run.notebook_id}/${run.job_id}`, () =>
			deps.services.jobs.getJob(pid, run.notebook_id, run.job_id),
		);
		return projection.run(job, run, surface);
	});

	return {
		items: visible.filter((run) => matchesRunFilter(run, filter)),
		next_cursor: nextCursor(page.nextRunId),
	};
}
