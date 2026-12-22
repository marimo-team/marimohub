import { toastError } from '@/lib/errors';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from './client';
import { browseKeys, projectKeys } from './queryKeys';

const accessKey = (pid: string, iid: string) => ['table-search-access', pid, iid] as const;

export function useTableSearchRevalidation(pid: string, iid: string) {
	return useQuery({ queryKey: accessKey(pid, iid), queryFn: skipToken, gcTime: 0 });
}

function revalidateTableAccess(client: QueryClient, pid: string, iid: string) {
	// Revalidation must outlive the search field, which disappears when access is withdrawn.
	return client.fetchQuery({
		queryKey: accessKey(pid, iid),
		staleTime: 0,
		retry: false,
		networkMode: 'always',
		queryFn: async () => {
			const capability = browseKeys.capability(pid, iid);
			void client.cancelQueries({ queryKey: capability });
			client.setQueriesData({ queryKey: capability }, null);
			// Notify mounted observers without resetQueries refetching the old keys.
			const cache = client.getQueryCache();
			for (const query of cache.findAll({ queryKey: [...browseKeys.all, pid, iid] })) {
				if (browseKeys.isCapability(query.queryKey)) continue;
				query.reset();
				cache.remove(query);
			}
			await Promise.all([
				client.invalidateQueries({ queryKey: projectKeys.detail(pid) }),
				client.invalidateQueries({ queryKey: projectKeys.integrations(pid) }),
			]);
			await client.invalidateQueries({ queryKey: capability });
			return null;
		},
	});
}

export type TableRequest = ReturnType<typeof useTableRequest>;

export function useTableRequest(pid: string, iid: string, surface: 'details' | 'search') {
	const client = useQueryClient();
	return async <T>(signal: AbortSignal, request: Promise<T>) => {
		try {
			return await request;
		} catch (error) {
			if (
				!signal.aborted &&
				error instanceof ApiRequestError &&
				[401, 403, 404, 409, 410, 422].includes(error.status ?? 0)
			) {
				// Rechecking access unmounts the tab that would have displayed this error.
				if (surface === 'details') toastError(error);
				await revalidateTableAccess(client, pid, iid);
			}
			throw error;
		}
	};
}

export function useTableSearch(pid: string, iid: string, q: string, namespace?: string[]) {
	const request = useTableRequest(pid, iid, 'search');
	return useQuery({
		queryKey: ['table-search', pid, iid, q, namespace],
		queryFn: ({ signal }) =>
			request(
				signal,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/tables/search', {
						params: { path: { pid, iid }, query: { q, namespace } },
						signal,
					}),
				),
			),
		// A traversal spends a separate budget and must be explicitly requested.
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		gcTime: 0,
		staleTime: 0,
	});
}
