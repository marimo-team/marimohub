import { useId } from 'react';
import type { components } from '@marimo-hub/client';
import { queryOptions, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData } from '@tanstack/react-query';
import { isTerminalRun } from '@/lib/jobs';
import { canEditProject } from '@/lib/roles';
import type { JobRun, ProjectRole } from '@/types';
import { apiClient, apiData, apiErrorFromResponse, ApiRequestError } from './client';
import { useApiMutation } from './mutation';
import { jobKeys } from './queryKeys';
import { isApiErrorCode, notebookPath } from './request';

const RUNS_POLL_INTERVAL_MS = 5_000;
const IDLE_RUNS_POLL_INTERVAL_MS = 60_000;
const HISTORICAL_RUN_REFRESH_LIMIT = 4;

export type RunInputs = components['schemas']['JobRunTriggerBody'];
export type RunHistory = ReturnType<typeof useJobRunsQuery>;

export function useTriggerJobRun(
	projectId: string,
	notebookId: string,
	opts?: { suppressErrorToast?: boolean },
) {
	const client = useQueryClient();
	// A refresh drops later catalog pages, including any row that just tried to submit.
	const intentKey = (jobId: string) => [
		...jobKeys.runs(projectId, notebookId, jobId),
		'unconfirmed',
	];
	function resetIntent(jobId: string) {
		client.removeQueries({ queryKey: intentKey(jobId), exact: true });
	}
	const mutation = useApiMutation(
		({ jobId, inputs, key }: { jobId: string; inputs?: RunInputs; key: string }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
					params: {
						path: { pid: projectId, nid: notebookId, jid: jobId },
						header: { 'idempotency-key': key },
					},
					body: inputs,
				}),
			),
		({ jobId }) => [jobKeys.runs(projectId, notebookId, jobId), jobKeys.project(projectId)],
		opts,
		{ retry: (count, error) => count === 0 && isApiErrorCode(error, 'NETWORK_ERROR') },
	);
	// A lost or malformed confirmation can follow a successful enqueue.
	async function submit(jobId: string, inputs?: RunInputs) {
		const signature = JSON.stringify(inputs);
		const uncertain = client.getQueryData<{ signature?: string; key: string }>(intentKey(jobId));
		const key =
			uncertain && uncertain.signature === signature ? uncertain.key : crypto.randomUUID();
		try {
			const run = await mutation.mutateAsync({ jobId, inputs, key });
			resetIntent(jobId);
			return run;
		} catch (error) {
			const rejected =
				error instanceof ApiRequestError &&
				error.code !== 'PARSE_ERROR' &&
				error.status !== undefined &&
				error.status >= 400 &&
				error.status < 500 &&
				error.status !== 408;
			if (rejected) resetIntent(jobId);
			else client.setQueryData(intentKey(jobId), { signature, key });
			throw error;
		}
	}
	return {
		submit,
		isPending: mutation.isPending,
		resetIntent,
	};
}

function mergeJobRuns(...groups: JobRun[][]): JobRun[] {
	const runs = new Map<string, JobRun>();
	for (const group of groups) {
		for (const run of group) {
			const current = runs.get(run.run_id);
			// A stale page must not undo a terminal result from a detail request.
			if (!current || (!isTerminalRun(current) && isTerminalRun(run))) runs.set(run.run_id, run);
		}
	}
	return [...runs.values()].sort((a, b) => Date.parse(b.queued_at) - Date.parse(a.queued_at));
}

function jobRunQueryOptions(projectId: string, notebookId: string, jobId: string, runId: string) {
	return queryOptions({
		queryKey: jobKeys.run(projectId, notebookId, jobId, runId),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}', {
					params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
					signal,
				}),
			),
		staleTime: RUNS_POLL_INTERVAL_MS,
	});
}

function lostRunAccess(error: unknown) {
	return (
		error instanceof ApiRequestError &&
		(error.status === 401 || error.status === 403 || error.status === 404)
	);
}

/** Poll even an empty history: scheduled and externally triggered runs can arrive at any time. */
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
	const fetchPage = (cursor: string | null, signal: AbortSignal) =>
		apiData(
			apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
				params: {
					path: { pid: projectId, nid: notebookId, jid: jobId ?? '' },
					query: { limit: 100, ...(cursor ? { cursor } : {}) },
				},
				signal,
			}),
		);
	type RunPage = Awaited<ReturnType<typeof fetchPage>>;
	type RunPoll = RunPage & { observed: JobRun[]; refreshQueue: string[] };
	const historyRuns = () =>
		client
			.getQueryData<InfiniteData<RunPage, string | null>>(historyKey)
			?.pages.map((page) => page.items) ?? [];
	const latest = useQuery({
		queryKey: latestKey,
		queryFn: async ({ signal }): Promise<RunPoll> => {
			const page = await fetchPage(null, signal);
			signal.throwIfAborted();
			if (
				!page.next_cursor ||
				lostRunAccess(client.getQueryState(latestKey)?.error) ||
				lostRunAccess(client.getQueryState(historyKey)?.error)
			) {
				if (client.getQueryData(historyKey) || client.getQueryState(historyKey)?.error) {
					await client.resetQueries({ queryKey: historyKey, exact: true });
					signal.throwIfAborted();
				}
				return { ...page, observed: page.items, refreshQueue: [] };
			}
			const previous = client.getQueryData<RunPoll>(latestKey);
			const observed = mergeJobRuns(page.items, previous?.observed ?? [], ...historyRuns()).map(
				(run) => {
					const detail = client.getQueryData<JobRun>(
						jobKeys.run(projectId, notebookId, jobId ?? '', run.run_id),
					);
					return detail && isTerminalRun(detail) ? detail : run;
				},
			);
			const headIds = new Set(page.items.map((run) => run.run_id));
			const activeIds = new Set<string>();
			for (const run of observed) {
				if (!headIds.has(run.run_id) && !isTerminalRun(run)) activeIds.add(run.run_id);
			}
			// Rotate a bounded batch so large histories cannot create request fan-out.
			const queue = [...new Set([...(previous?.refreshQueue ?? []), ...activeIds])].filter((id) =>
				activeIds.has(id),
			);
			const batch = queue.slice(0, HISTORICAL_RUN_REFRESH_LIMIT);
			const results = await Promise.allSettled(
				batch.map((runId) =>
					client.fetchQuery({
						...jobRunQueryOptions(projectId, notebookId, jobId ?? '', runId),
						retry: false,
					}),
				),
			);
			signal.throwIfAborted();
			const updates = new Map<string, JobRun>();
			for (const result of results) {
				if (result.status === 'fulfilled') updates.set(result.value.run_id, result.value);
			}
			if (
				page.next_cursor &&
				previous?.observed.length &&
				!previous.observed.some((run) => headIds.has(run.run_id)) &&
				client.getQueryData(historyKey)
			) {
				// A burst larger than one page can leave a gap ahead of the old history cursor.
				await client.cancelQueries({ queryKey: historyKey, exact: true });
				signal.throwIfAborted();
				client.setQueryData(historyKey, { pages: [page], pageParams: [null] });
			}
			return {
				...page,
				observed: observed.map((run) => updates.get(run.run_id) ?? run),
				refreshQueue: [...queue.slice(batch.length), ...batch],
			};
		},
		enabled: !!jobId && !consumer,
		refetchInterval: (query) =>
			mergeJobRuns(query.state.data?.observed ?? [], ...historyRuns()).some(
				(run) => !isTerminalRun(run),
			)
				? RUNS_POLL_INTERVAL_MS
				: IDLE_RUNS_POLL_INTERVAL_MS,
	});
	const history = useInfiniteQuery({
		queryKey: historyKey,
		queryFn: ({ pageParam, signal }) => fetchPage(pageParam, signal),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.next_cursor,
		// A filtered 200 can revoke shared runs on any loaded page.
		enabled: !!jobId && consumer,
		staleTime: consumer ? 0 : Infinity,
		refetchInterval: (query) => {
			if (!consumer) return false;
			return query.state.data?.pages.some((page) => page.items.some((run) => !isTerminalRun(run)))
				? RUNS_POLL_INTERVAL_MS
				: IDLE_RUNS_POLL_INTERVAL_MS;
		},
	});
	const primary = consumer ? history : latest;
	const accessDenied = lostRunAccess(latest.error) || lostRunAccess(history.error);
	const waitingForAccess = consumer && !history.isFetchedAfterMount;
	const pages = history.data?.pages;
	const head = consumer ? pages?.[0] : latest.data;
	const visible =
		!!head && !accessDenied && !waitingForAccess && !(consumer && history.isRefetchError);
	const hasNextPage = visible && (pages ? history.hasNextPage : !!head.next_cursor);
	return {
		accessDenied,
		isPending: primary.isPending || waitingForAccess,
		refetch: primary.refetch,
		data: visible
			? mergeJobRuns(
					consumer ? [] : (latest.data?.observed ?? []),
					...(pages?.map((page) => page.items) ?? []),
				)
			: undefined,
		latestRuns: visible ? head.items : undefined,
		isError: latest.isError || history.isError,
		hasNextPage,
		isFetchingNextPage: history.isFetching,
		fetchNextPage: () => {
			if (!jobId || !hasNextPage) return Promise.resolve();
			if (!pages && head) {
				const { items, next_cursor } = head;
				client.setQueryData(historyKey, { pages: [{ items, next_cursor }], pageParams: [null] });
			}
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
			lostRunAccess(query.state.error)
				? false
				: query.state.data && !isTerminalRun(query.state.data)
					? RUNS_POLL_INTERVAL_MS
					: refreshAccess
						? IDLE_RUNS_POLL_INTERVAL_MS
						: false,
	});
}

export function useCancelJobRun(projectId: string, notebookId: string) {
	return useApiMutation(
		({ jobId, runId, graceSeconds }: { jobId: string; runId: string; graceSeconds?: number }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/cancel', {
					body: graceSeconds === undefined ? undefined : { grace_seconds: graceSeconds },
					params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
				}),
			),
		({ jobId, runId }) => [
			jobKeys.runs(projectId, notebookId, jobId),
			jobKeys.run(projectId, notebookId, jobId, runId),
			jobKeys.project(projectId),
		],
		{ suppressErrorToast: true },
	);
}

async function fetchRunArtifact(
	projectId: string,
	notebookId: string,
	jobId: string,
	runId: string,
	artifact: 'html' | 'logs',
	signal: AbortSignal,
): Promise<string | null> {
	const res = await fetch(
		`${notebookPath(projectId, notebookId)}/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}/${artifact}`,
		{ signal, cache: 'no-store' },
	);
	if (res.status === 404) {
		const error = await apiErrorFromResponse(res, 'Run not found');
		if (isApiErrorCode(error, 'NO_RUN_OUTPUT')) return null;
		throw error;
	}
	if (!res.ok)
		throw await apiErrorFromResponse(res, `Failed to load run ${artifact} (HTTP ${res.status})`);
	return res.text();
}

export function useJobRunArtifactQuery(run: JobRun, artifact: 'html' | 'logs') {
	const { project_id, notebook_id, job_id, run_id } = run;
	const key = artifact === 'html' ? jobKeys.runHtml : jobKeys.runLogs;
	// The same run may return a filtered export after a change in role.
	const view = useId();
	return useQuery({
		queryKey: [...key(project_id, notebook_id, job_id, run_id), view],
		queryFn: ({ signal }) =>
			fetchRunArtifact(project_id, notebook_id, job_id, run_id, artifact, signal),
		gcTime: 0,
		staleTime: Infinity,
	});
}

const RUN_FOLLOW_RETRY_MS = 2000;
const RUN_FOLLOW_RENEW_MARGIN_MS = 60_000;

// Each view embeds a short-lived credential. Reopening Output needs a fresh one.
export function useJobRunFollowQuery(run: JobRun) {
	const { project_id: projectId, notebook_id: notebookId, job_id: jobId, run_id: runId } = run;
	const viewId = useId();
	return useQuery({
		queryKey: [...jobKeys.runFollow(projectId, notebookId, jobId, runId), viewId],
		queryFn: async ({ signal }) => {
			try {
				return await apiData(
					apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/follow', {
						signal,
						params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
					}),
				);
			} catch (error) {
				if (isApiErrorCode(error, 'RUN_NOT_FOLLOWABLE')) return null;
				throw error;
			}
		},
		refetchOnMount: 'always',
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		// A new view remounts the frame, so refetch only when the current one must be replaced.
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		refetchInterval: (query) => {
			if (lostRunAccess(query.state.error)) return false;
			const view = query.state.data;
			if (!view) return RUN_FOLLOW_RETRY_MS;
			return Math.max(
				Date.parse(view.expires_at) - Date.now() - RUN_FOLLOW_RENEW_MARGIN_MS,
				RUN_FOLLOW_RETRY_MS,
			);
		},
	});
}
