import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { JobRun } from '@/types';
import { apiClient, apiData, apiErrorFromResponse } from './client';
import { lostJobAccess } from './jobQueries';
import { jobKeys } from './queryKeys';
import { isApiErrorCode, notebookPath } from './request';

async function fetchRunArtifact(
	{ project_id, notebook_id, job_id, run_id }: JobRun,
	artifact: 'html' | 'logs',
	signal: AbortSignal,
): Promise<string | null> {
	const res = await fetch(
		`${notebookPath(project_id, notebook_id)}/jobs/${encodeURIComponent(job_id)}/runs/${encodeURIComponent(run_id)}/${artifact}`,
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
		queryFn: ({ signal }) => fetchRunArtifact(run, artifact, signal),
		gcTime: 0,
		staleTime: Infinity,
	});
}

const RUN_FOLLOW_RETRY_MS = 2000;
const RUN_FOLLOW_RENEW_MARGIN_MS = 60_000;

// Each view embeds a short-lived credential. Reopening Output needs a fresh one.
export function useJobRunFollowQuery(run: JobRun) {
	const { project_id: pid, notebook_id: nid, job_id: jid, run_id: rid } = run;
	const viewId = useId();
	return useQuery({
		queryKey: [...jobKeys.runFollow(pid, nid, jid, rid), viewId],
		queryFn: async ({ signal }) => {
			try {
				return await apiData(
					apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/follow', {
						signal,
						params: { path: { pid, nid, jid, rid } },
					}),
				);
			} catch (error) {
				if (isApiErrorCode(error, 'RUN_NOT_FOLLOWABLE')) return null;
				throw error;
			}
		},
		refetchOnMount: 'always',
		gcTime: 0,
		staleTime: Infinity,
		// Refetching remounts the live notebook frame.
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		refetchInterval: (query) => {
			if (lostJobAccess(query.state.error)) return false;
			const view = query.state.data;
			if (!view) return RUN_FOLLOW_RETRY_MS;
			return Math.max(
				Date.parse(view.expires_at) - Date.now() - RUN_FOLLOW_RENEW_MARGIN_MS,
				RUN_FOLLOW_RETRY_MS,
			);
		},
	});
}
