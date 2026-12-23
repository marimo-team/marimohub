import type { components } from '@marimo-hub/client';
import { queryOptions, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';
import { isTerminalRun } from '@/lib/jobs';
import { canEditProject } from '@/lib/roles';
import type { JobRun, ProjectRole } from '@/types';
import { apiClient, apiData } from './client';
import { fetchJobRun, lostJobAccess, nextJobCursor, stalledJobPages } from './jobQueries';
import { jobKeys } from './queryKeys';

const RUNS_POLL_INTERVAL_MS = 5_000;
const IDLE_RUNS_POLL_INTERVAL_MS = 60_000;
const HISTORICAL_RUN_REFRESH_LIMIT = 4;

export type RunHistory = ReturnType<typeof useJobRunsQuery>;

type RunPage = components['schemas']['JobRunPage'];
type RunPoll = RunPage & { observed: JobRun[]; refreshQueue: string[] };
type JobPath = { pid: string; nid: string; jid: string };

function mergeJobRuns(pages: RunPage[] = [], ...newer: JobRun[][]) {
	const runs = new Map<string, JobRun>();
	for (const group of [...newer, ...pages.map((page) => page.items)]) {
		for (const run of group) {
			const current = runs.get(run.run_id);
			// A stale page must not undo a terminal result from a detail request.
			if (!current || (!isTerminalRun(current) && isTerminalRun(run))) runs.set(run.run_id, run);
		}
	}
	return runs;
}

function jobRunQueryOptions(projectId: string, notebookId: string, jobId: string, runId: string) {
	return queryOptions({
		queryKey: jobKeys.run(projectId, notebookId, jobId, runId),
		queryFn: ({ signal }) =>
			fetchJobRun({ pid: projectId, nid: notebookId, jid: jobId, rid: runId }, signal),
		staleTime: RUNS_POLL_INTERVAL_MS,
	});
}

function fetchPage(path: JobPath, cursor: string | null, signal: AbortSignal) {
	return apiData(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
			params: { path, query: { limit: 100, cursor: cursor ?? undefined } },
			signal,
		}),
	);
}

function firstPage({ items, next_cursor }: RunPage): InfiniteData<RunPage> {
	return { pages: [{ items, next_cursor }], pageParams: [null] };
}

function pollInterval(runs: Iterable<JobRun>) {
	for (const run of runs) {
		if (!isTerminalRun(run)) return RUNS_POLL_INTERVAL_MS;
	}
	return IDLE_RUNS_POLL_INTERVAL_MS;
}

async function refreshOlderRuns(
	client: QueryClient,
	{ pid, nid, jid }: JobPath,
	headIds: Set<string>,
	runs: Map<string, JobRun>,
	previousQueue: string[],
) {
	const active = new Set<string>();
	for (const [id, run] of runs) {
		const detail = client.getQueryData<JobRun>(jobKeys.run(pid, nid, jid, id));
		if (detail && isTerminalRun(detail)) runs.set(id, detail);
		else if (!headIds.has(id) && !isTerminalRun(run)) active.add(id);
	}
	// Rotate the batch so slow runs cannot starve later attempts.
	const queue = [...new Set([...previousQueue, ...active])].filter((id) => active.has(id));
	const batch = queue.splice(0, HISTORICAL_RUN_REFRESH_LIMIT);
	const results = await Promise.allSettled(
		batch.map((id) =>
			client.fetchQuery({
				...jobRunQueryOptions(pid, nid, jid, id),
				retry: false,
			}),
		),
	);
	for (const result of results) {
		if (result.status === 'fulfilled' && runs.has(result.value.run_id))
			runs.set(result.value.run_id, result.value);
	}
	return {
		observed: [...runs.values()],
		refreshQueue: [...queue, ...batch],
	};
}

function editorPollOptions(
	client: QueryClient,
	path: JobPath,
	latestKey: QueryKey,
	historyKey: QueryKey,
) {
	const history = { queryKey: historyKey, exact: true };
	const cached = () => client.getQueryData<InfiniteData<RunPage>>(historyKey);
	async function poll(signal: AbortSignal): Promise<RunPoll> {
		const page = await fetchPage(path, null, signal);
		signal.throwIfAborted();
		const historyError = client.getQueryState(historyKey)?.error;
		if (
			!page.next_cursor ||
			lostJobAccess(client.getQueryState(latestKey)?.error) ||
			lostJobAccess(historyError)
		) {
			if (cached() || historyError) await client.resetQueries(history);
			signal.throwIfAborted();
			return { ...page, observed: page.items, refreshQueue: [] };
		}
		const previous = client.getQueryData<RunPoll>(latestKey);
		const headIds = new Set(page.items.map((run) => run.run_id));
		const runs = mergeJobRuns(cached()?.pages, page.items, previous?.observed ?? []);
		const refreshed = await refreshOlderRuns(
			client,
			path,
			headIds,
			runs,
			previous?.refreshQueue ?? [],
		);
		signal.throwIfAborted();
		// A burst larger than one page leaves a gap ahead of the old history cursor.
		const gap =
			previous?.observed.length && !previous.observed.some((run) => headIds.has(run.run_id));
		const historyData = cached();
		if (historyData && (gap || stalledJobPages(historyData))) {
			await client.cancelQueries(history);
			signal.throwIfAborted();
			client.setQueryData(historyKey, firstPage(page));
		}
		return { ...page, ...refreshed };
	}
	return queryOptions({
		queryKey: latestKey,
		queryFn: ({ signal }) => poll(signal),
		refetchInterval: ({ state }) =>
			pollInterval(mergeJobRuns(cached()?.pages, state.data?.observed ?? []).values()),
	});
}

export function useJobRunsQuery(
	projectId: string,
	notebookId: string,
	jobId: string | null,
	role?: ProjectRole | null,
) {
	const client = useQueryClient();
	const consumer = role !== undefined && !canEditProject(role);
	const runKey = jobKeys.runs(projectId, notebookId, jobId ?? '');
	const latestKey = [...runKey, 'latest', role];
	const historyKey = [...runKey, 'history', role];
	const path = { pid: projectId, nid: notebookId, jid: jobId ?? '' };
	const latest = useQuery({
		...editorPollOptions(client, path, latestKey, historyKey),
		enabled: !!jobId && !consumer,
	});
	// A filtered 200 can revoke shared runs on any loaded page.
	const history = useInfiniteQuery({
		queryKey: historyKey,
		queryFn: ({ pageParam, signal }) => fetchPage(path, pageParam, signal),
		initialPageParam: null as string | null,
		getNextPageParam: nextJobCursor,
		enabled: !!jobId && consumer,
		staleTime: consumer ? 0 : Infinity,
		refetchInterval: ({ state }) =>
			consumer && pollInterval(state.data?.pages.flatMap((page) => page.items) ?? []),
	});
	const primary = consumer ? history : latest;
	const accessDenied = lostJobAccess(latest.error) || lostJobAccess(history.error);
	const waitingForAccess = consumer && !history.isFetchedAfterMount;
	const pages = history.data?.pages;
	const head = consumer ? pages?.[0] : latest.data;
	const visible =
		!!head && !accessDenied && !waitingForAccess && !(consumer && history.isRefetchError);
	const runs = visible
		? mergeJobRuns(pages, consumer ? [] : (latest.data?.observed ?? []))
		: undefined;
	const hasNextPage = visible && (pages ? history.hasNextPage : !!head.next_cursor);
	return {
		accessDenied,
		isPending: primary.isPending || waitingForAccess,
		refetch: primary.refetch,
		data:
			runs && [...runs.values()].sort((a, b) => Date.parse(b.queued_at) - Date.parse(a.queued_at)),
		latestRuns: visible ? head.items : undefined,
		isError: latest.isError || history.isError || stalledJobPages(history.data),
		hasNextPage,
		isFetchingNextPage: history.isFetching,
		fetchNextPage: () => {
			if (!jobId || !hasNextPage) return Promise.resolve();
			if (!pages && head) client.setQueryData(historyKey, firstPage(head));
			return history.fetchNextPage();
		},
	};
}

export function useJobRunQuery(
	projectId: string,
	notebookId: string,
	jobId: string | null,
	runId: string | null,
	enabled: boolean,
	refreshAccess = false,
) {
	return useQuery({
		...jobRunQueryOptions(projectId, notebookId, jobId ?? '', runId ?? ''),
		enabled: enabled && !!jobId && !!runId,
		retry: false,
		staleTime: refreshAccess ? 0 : RUNS_POLL_INTERVAL_MS,
		refetchInterval: (query) =>
			lostJobAccess(query.state.error)
				? false
				: query.state.data && !isTerminalRun(query.state.data)
					? RUNS_POLL_INTERVAL_MS
					: refreshAccess
						? IDLE_RUNS_POLL_INTERVAL_MS
						: false,
	});
}
