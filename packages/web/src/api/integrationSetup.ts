import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient, apiData } from './client';
import { useApiMutation, useInvalidate } from './mutation';
import { browseKeys, projectKeys } from './queryKeys';

export function useStartSetup(pid: string, destination: 'data' | 'chat') {
	return useApiMutation((kind: string) =>
		apiData(
			apiClient.POST('/api/v1/projects/{pid}/integration-setup', {
				params: { path: { pid } },
				body: { kind, destination },
			}),
		),
	);
}

export function useConnectionSetup(pid: string, request_id: string, actor: string) {
	const client = useQueryClient();
	const submitting = useRef(false);
	const [saving, setSaving] = useState(false);
	const invalidate = useInvalidate();
	const queryKey = ['integration-setup', actor, pid, request_id];
	const params = { path: { pid, request_id } };
	const query = useQuery({
		queryKey,
		queryFn: () =>
			apiData(apiClient.GET('/api/v1/projects/{pid}/integration-setup/{request_id}', { params })),
		retry: false,
		gcTime: 0,
		enabled: !saving,
		refetchOnMount: 'always',
		staleTime: Infinity,
		refetchOnWindowFocus: 'always',
	});
	async function submit(name: string, config: Record<string, unknown>) {
		await client.cancelQueries({ queryKey });
		const result = await apiData(
			apiClient.POST('/api/v1/projects/{pid}/integration-setup/{request_id}/save', {
				params,
				body: { name, config },
			}),
		);
		client.setQueryData(queryKey, result);
		invalidate(projectKeys.integrations(pid), [...browseKeys.all, pid]);
	}

	async function save(name: string, config: Record<string, unknown>) {
		if (submitting.current) return;
		submitting.current = true;
		setSaving(true);
		await submit(name, config).finally(() => {
			submitting.current = false;
			setSaving(false);
		});
	}
	return { query, save, saving };
}
