import { skipToken, useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from './client';
import { browseKeys, projectKeys } from './queryKeys';

const accessKey = (pid: string, iid: string) => ['table-search-access', pid, iid] as const;

export function useTableSearchRevalidation(pid: string, iid: string) {
	return useQuery({ queryKey: accessKey(pid, iid), queryFn: skipToken, gcTime: 0 });
}

function revalidate(client: QueryClient, pid: string, iid: string) {
	// Revalidation must outlive the search field, which disappears when access is withdrawn.
	return client.fetchQuery({
		queryKey: accessKey(pid, iid),
		staleTime: 0,
		retry: false,
		networkMode: 'always',
		queryFn: async () => {
			const capability = browseKeys.capability(pid, iid);
			void client.cancelQueries({ queryKey: capability });
			client.setQueryData(capability, null);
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

export function useTableSearch(pid: string, iid: string, q: string, namespace?: string) {
	return useQuery({
		queryKey: ['table-search', pid, iid, q, namespace],
		queryFn: async ({ client, signal }) => {
			try {
				return await apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/tables/search', {
						params: { path: { pid, iid }, query: { q, namespace } },
						signal,
					}),
				);
			} catch (error) {
				if (
					!signal.aborted &&
					error instanceof ApiRequestError &&
					[403, 404, 409, 410, 422].includes(error.status ?? 0)
				) {
					await revalidate(client, pid, iid);
				}
				throw error;
			}
		},
		// A traversal spends a separate budget and must be explicitly requested.
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		gcTime: 0,
		staleTime: 0,
	});
}
