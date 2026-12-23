import type { InfiniteData } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from './client';
import { shouldRetryRequest } from './queryClient';

export function lostJobAccess(error: unknown) {
	return error instanceof ApiRequestError && [401, 403, 404].includes(error.status ?? 0);
}

export function isTransientJobError(error: unknown) {
	return (
		shouldRetryRequest(0, error) ||
		(error instanceof ApiRequestError && (error.status === 408 || error.status === 429))
	);
}

type JobPage = { next_cursor: string | null };

export function nextJobCursor(
	page: JobPage,
	_pages: JobPage[],
	_param: string | null,
	params: (string | null)[],
) {
	return params.includes(page.next_cursor) ? null : page.next_cursor;
}

export function stalledJobPages(data?: InfiniteData<JobPage>) {
	const cursor = data?.pages.at(-1)?.next_cursor;
	return cursor != null && data?.pageParams.includes(cursor) === true;
}

export function fetchJobRun(
	path: { pid: string; nid: string; jid: string; rid: string },
	signal: AbortSignal,
) {
	return apiData(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}', {
			params: { path },
			signal,
		}),
	);
}
