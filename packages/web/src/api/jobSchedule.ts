import { skipToken, useQuery } from '@tanstack/react-query';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import type { JobSchedule } from '@/types';
import { jobKeys } from './queryKeys';
import { isApiErrorCode } from './request';
import { apiClient, apiData } from './client';

export function useJobSchedulePreview(pid: string, nid: string, schedule: JobSchedule | undefined) {
	const cron = useDebouncedValue(schedule?.cron ?? '');
	const timezone = useDebouncedValue(schedule?.timezone ?? '');
	const current = cron === schedule?.cron && timezone === schedule.timezone;
	const query = useQuery({
		queryKey: ['jobSchedulePreview', pid, nid, cron, timezone],
		enabled: current,
		retry: false,
		gcTime: 0,
		staleTime: 0,
		queryFn: ({ signal }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/preview-schedule', {
					params: { path: { pid, nid } },
					body: { cron, timezone },
					signal,
				}),
			),
		refetchInterval: ({ state: { data, error, fetchStatus } }) => {
			if (fetchStatus !== 'idle' || error || !data?.occurrences[0]) return false;
			const delay = Date.parse(data.occurrences[0]) - Date.parse(data.evaluated_at);
			// Browser timers overflow beyond 2^31 - 1 ms.
			return delay > 0 ? Math.min(delay, 2 ** 31 - 1) : false;
		},
	});
	const error = current ? query.error : null;
	const invalid = isApiErrorCode(error, 'VALIDATION_ERROR');
	const blocked =
		invalid ||
		isApiErrorCode(error, 'UNAUTHORIZED') ||
		isApiErrorCode(error, 'FORBIDDEN') ||
		isApiErrorCode(error, 'NOT_FOUND');
	return {
		data: current ? query.data : undefined,
		error,
		invalid,
		blocked,
		retry: blocked ? undefined : () => void query.refetch(),
	};
}

export function useSavedJob(pid: string, nid: string, jid?: string) {
	return useQuery({
		queryKey: [...jobKeys.all, 'detail', pid, nid, jid],
		enabled: false,
		gcTime: 0,
		retry: false,
		queryFn: jid
			? ({ signal }) =>
					apiData(
						apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}', {
							params: { path: { pid, nid, jid } },
							signal,
						}),
					)
			: skipToken,
	});
}
