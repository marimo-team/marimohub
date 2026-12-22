import { queryOptions, useQuery } from '@tanstack/react-query';
import type { operations } from '@marimo-hub/client';
import { apiClient, apiData, apiDataWithResponse, ApiRequestError } from './client';
import { integrationsListKey, useIntegrationMutation } from './hooks';
import type { IntegrationsScope } from './hooks';

export function lostHistoryAccess(error: unknown) {
	return error instanceof ApiRequestError && [401, 403, 404].includes(error.status ?? 0);
}

export function integrationComparisonOptions(
	scope: IntegrationsScope,
	iid: string,
	version: number,
	etag: string,
) {
	return queryOptions({
		queryKey: [...integrationsListKey(scope), 'comparison', iid, version, etag],
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: 'always',
		refetchOnMount: 'always',
		queryFn: async ({ signal }) => {
			const { data, response } = await apiDataWithResponse(
				scope === 'org'
					? apiClient.GET('/api/v1/org/integrations/{iid}/versions/{version}', {
							params: { path: { iid, version } },
							signal,
						})
					: apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/versions/{version}', {
							params: { path: { pid: scope.pid, iid, version } },
							signal,
						}),
			);
			const comparisonTag = response.headers.get('etag');
			if (!comparisonTag) throw new Error('Missing comparison ETag');
			return { ...data, comparisonTag };
		},
	});
}

export function useIntegrationComparison(
	scope: IntegrationsScope,
	iid: string,
	version: number,
	etag: string,
) {
	return useQuery(integrationComparisonOptions(scope, iid, version, etag));
}

export type CredentialChoices =
	operations['integrations.project.restore']['requestBody']['content']['application/json']['credentials'];

export function useRestoreIntegration(scope: IntegrationsScope) {
	return useIntegrationMutation(
		scope,
		({
			id: iid,
			version,
			etag,
			credentials,
			confirmed,
		}: {
			id: string;
			version: number;
			etag: string;
			credentials: CredentialChoices;
			confirmed: boolean;
		}) => {
			const header = { 'if-match': etag };
			if (scope === 'org') {
				if (!confirmed) throw new Error('Review project impact before restoring.');
				return apiData(
					apiClient.POST('/api/v1/org/integrations/{iid}/versions/{version}/restore', {
						params: { path: { iid, version }, header },
						body: { credentials, confirm_impact: confirmed },
					}),
				);
			}
			return apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/versions/{version}/restore', {
					params: { path: { pid: scope.pid, iid, version }, header },
					body: { credentials },
				}),
			);
		},
		{ suppressErrorToast: true },
	);
}
