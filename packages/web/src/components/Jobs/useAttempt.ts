import { ApiRequestError } from '@/api/client';
import { shouldRetryRequest } from '@/api/queryClient';
import { useJobRunQuery } from '@/api/jobRuns';
import type { JobRun } from '@/types';

type Scope = Pick<JobRun, 'project_id' | 'notebook_id'> & { job_id: string | null };

export function sameJob(run: JobRun, scope: Scope) {
	return (
		run.job_id === scope.job_id &&
		run.notebook_id === scope.notebook_id &&
		run.project_id === scope.project_id
	);
}

export function isTransientJobError(error: unknown) {
	return (
		shouldRetryRequest(0, error) ||
		(error instanceof ApiRequestError && (error.status === 408 || error.status === 429))
	);
}

// Retained history can outlive access to a run, even when its status is terminal.
export function useAttempt(scope: Scope, runId?: string | null) {
	const query = useJobRunQuery(
		scope.project_id,
		scope.notebook_id,
		scope.job_id,
		runId ?? null,
		!!runId,
		true,
	);
	const retry =
		query.isError && isTransientJobError(query.error) ? () => void query.refetch() : undefined;
	const run =
		query.isFetchedAfterMount &&
		query.data &&
		query.data.run_id === runId &&
		sameJob(query.data, scope)
			? query.data
			: undefined;
	return {
		run: query.isSuccess ? run : undefined,
		forReview: query.isSuccess || retry ? run : undefined,
		retry,
		refreshing: query.isFetching,
		loading: !!runId && (query.isPending || (!query.isFetchedAfterMount && query.isFetching)),
	};
}
