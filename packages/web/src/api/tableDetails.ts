import type { components } from '@marimo-hub/client';
import { useQuery } from '@tanstack/react-query';
import type { TableSelection } from '@/lib/integrationBrowse';
import { NAMESPACE_JOINER } from '@/lib/integrationBrowse';
import { browseKeys } from './queryKeys';
import type { TableRequest } from './tableSearch';
import { useTableRequest } from './tableSearch';
import { apiClient, apiData } from './client';
import type { TableSampleInput } from './hooks';
import { useTableSample, useUserQuery } from './hooks';

export type TableProfile = components['schemas']['IntegrationTableProfile'];
export const SAMPLE_ROWS = 20;
export const NOTEBOOK_MATCH_LIMIT = 10;

export interface TableTarget {
	projectId: string;
	integrationId: string;
	selection: TableSelection;
}

export function useTableProfile(pid: string, iid: string, checkAccess: TableRequest) {
	return useTableSample(
		`profile\0${pid}\0${iid}`,
		(body: TableSampleInput, signal) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/profile', {
					params: { path: { pid, iid } },
					body: { ...body, sample_rows: SAMPLE_ROWS },
					signal,
				}),
			),
		checkAccess,
	);
}

export function useTableNotebooks({ projectId: pid, integrationId: iid, selection }: TableTarget) {
	const request = useTableRequest(pid, iid, 'details');
	const user = useUserQuery();
	const matches = useQuery({
		queryKey: browseKeys.tableNotebooks(pid, iid, user.data?.id, selection),
		queryFn: ({ signal }) =>
			request(
				signal,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/notebooks', {
						params: {
							path: { pid, iid },
							query: {
								namespace: selection.namespace.join(NAMESPACE_JOINER),
								table: selection.table,
								limit: NOTEBOOK_MATCH_LIMIT,
							},
						},
						signal,
					}),
				),
			),
		enabled: user.isSuccess,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
	return {
		data: matches.data,
		error: user.error ?? matches.error,
		isPending: user.isPending || (user.isSuccess && matches.isPending),
	};
}
