import type { FetchInfiniteQueryOptions, QueryKey } from '@tanstack/react-query';
import { useInfiniteQuery } from '@tanstack/react-query';
import type { components, operations } from '@marimo-hub/client';
import type { JobRun } from '@/types';
import { apiClient, apiData, ApiRequestError } from './client';
import { jobKeys } from './queryKeys';

type Filters<Operation extends 'projects.runs.list' | 'projects.jobs.list'> = Omit<
	NonNullable<operations[Operation]['parameters']['query']>,
	'cursor' | 'limit'
>;
type RunFilters = Filters<'projects.runs.list'>;
type JobFilters = Filters<'projects.jobs.list'>;
type Page = components['schemas']['JobPage'] | components['schemas']['ProjectRunPage'];
export type RunTarget = Pick<JobRun, 'notebook_id' | 'job_id' | 'run_id'>;

export const projectJobsKey = (pid: string) => [...jobKeys.all, 'project', pid] as const;

export function isListUnavailable(error: Error | null) {
	return error instanceof ApiRequestError && [401, 403, 404].includes(error.status ?? 0);
}

const MAX_PAGES_PER_LOAD = 3;

async function scan<T extends Page>(
	start: string | null,
	load: (cursor: string | undefined) => Promise<T>,
	target?: RunTarget,
) {
	let cursor = start;
	const visited = new Set<string | null>();
	const items: T['items'][number][] = [];
	let missing = target;
	do {
		visited.add(cursor);
		const page = await load(cursor ?? undefined);
		items.push(...page.items);
		cursor = page.next_cursor;
		if (cursor !== null && visited.has(cursor)) throw new Error('Pagination did not advance.');
		if (target && page.items.some((item) => 'run_id' in item && item.run_id === target.run_id))
			missing = undefined;
		if (!missing && items.length > 0) break;
	} while (cursor !== null && visited.size < MAX_PAGES_PER_LOAD);
	return { items, next_cursor: cursor, displaced: cursor === null ? undefined : missing };
}

function useProjectPages<T extends Page>(
	queryKey: QueryKey,
	load: (cursor: string | null, signal: AbortSignal) => Promise<T>,
) {
	const options = {
		queryKey,
		// Refetch only the first batch. maxPages would also evict rows during Load more.
		pages: 1,
		initialPageParam: null,
		queryFn: ({ pageParam, signal }) => load(pageParam, signal),
		getNextPageParam: (page, _pages, _param, params) =>
			params.includes(page.next_cursor) ? null : page.next_cursor,
	} satisfies FetchInfiniteQueryOptions<T, Error, T, QueryKey, string | null>;
	const query = useInfiniteQuery(options);
	const stalled = !query.hasNextPage && query.data?.pages.at(-1)?.next_cursor != null;
	return {
		...query,
		error: query.error ?? (stalled ? new Error('Pagination did not advance.') : null),
		items: query.data?.pages.flatMap<T['items'][number]>((page) => page.items) ?? [],
	};
}

async function readSelectedRun(
	pid: string,
	target: RunTarget,
	status: RunFilters['status'],
	signal: AbortSignal,
) {
	try {
		const run = await apiData(
			apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}', {
				params: { path: { pid, nid: target.notebook_id, jid: target.job_id, rid: target.run_id } },
				signal,
			}),
		);
		// The actor and tags are immutable for this attempt. Its status can change between reads.
		if (
			!status ||
			(status === 'active'
				? ['queued', 'provisioning', 'running'].includes(run.status)
				: status === run.status)
		)
			return run;
	} catch (error) {
		if (!(error instanceof ApiRequestError && (error.status === 403 || error.status === 404)))
			throw error;
	}
}

export function useProjectRuns(
	pid: string,
	filters: RunFilters,
	entryKey: string,
	selected?: RunTarget,
) {
	const key = [...projectJobsKey(pid), 'runs', filters, entryKey];
	const query = useProjectPages(key, async (start, signal) => {
		const target = start === null ? selected : undefined;
		const { items, next_cursor, displaced } = await scan(
			start,
			(cursor) =>
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/runs', {
						params: { path: { pid }, query: { ...filters, cursor } },
						signal,
					}),
				),
			target,
		);
		const retained = displaced
			? await readSelectedRun(pid, displaced, filters.status, signal)
			: undefined;
		return { items, next_cursor, retained };
	});
	const retained = query.data?.pages[0].retained;
	if (
		retained &&
		retained.run_id === selected?.run_id &&
		query.hasNextPage &&
		!query.items.some((run) => run.run_id === retained.run_id)
	) {
		return { ...query, items: [...query.items, retained] };
	}
	return query;
}

export function useProjectJobs(pid: string, filters: JobFilters) {
	return useProjectPages([...projectJobsKey(pid), 'jobs', filters], (start, signal) =>
		scan(start, (cursor) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/jobs', {
					params: { path: { pid }, query: { ...filters, cursor } },
					signal,
				}),
			),
		),
	);
}
