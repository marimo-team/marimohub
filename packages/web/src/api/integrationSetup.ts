import { useRef, useState } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from './client';
import { useApiMutation, useInvalidate } from './mutation';
import { createProjectIntegration, integrationsInvalidations } from './hooks';

export function useStartSetup(pid: string, destination: 'data' | 'chat' | 'mcp') {
	return useApiMutation((kind: string) =>
		apiData(
			apiClient.POST('/api/v1/projects/{pid}/integration-setup', {
				params: { path: { pid } },
				body: { kind, destination },
			}),
		),
	);
}

export function useConnectionSetup(pid: string, actor: string, request_id?: string) {
	const client = useQueryClient();
	const submitting = useRef(false);
	const invalidate = useInvalidate();
	const [result, setResult] = useState<{ saving?: boolean; savedId?: string; failure?: number }>(
		{},
	);
	const queryKey = ['integration-setup', actor, pid, request_id];

	const query = useQuery({
		queryKey,
		queryFn: request_id
			? () =>
					apiData(
						apiClient.GET('/api/v1/projects/{pid}/integration-setup/{request_id}', {
							params: { path: { pid, request_id } },
						}),
					)
			: skipToken,
		retry: false,
		gcTime: 0,
		enabled: !!request_id && !result.saving && !result.savedId,
		refetchOnMount: 'always',
		staleTime: Infinity,
		refetchOnWindowFocus: 'always',
	});
	// Mutation variables outlive the editor. Store only a receipt or HTTP status.
	async function save(kind: string, name: string, config: Record<string, unknown>) {
		if (submitting.current) return;
		submitting.current = true;
		setResult({ saving: true });
		try {
			if (request_id) await client.cancelQueries({ queryKey });
			const detail = await createProjectIntegration(pid, {
				kind,
				name,
				config,
				setup_request_id: request_id,
			});
			if (!detail?.id) throw new Error('Missing integration ID');
			setResult({ savedId: detail.id });
			invalidate(...integrationsInvalidations({ pid }));
		} catch (error) {
			const status = failureStatus(error);
			setResult({ failure: status });
			if (status === 422 || status === 429) submitting.current = false;
		}
	}
	return {
		query,
		save,
		...result,
		failure: query.error ? failureStatus(query.error) : result.failure,
	};
}

function failureStatus(error: unknown) {
	return error instanceof ApiRequestError ? (error.status ?? 0) : 0;
}
