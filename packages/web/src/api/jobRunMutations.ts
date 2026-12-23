import type { components } from '@marimo-hub/client';
import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from './client';
import { useApiMutation } from './mutation';
import { jobKeys } from './queryKeys';
import { isApiErrorCode } from './request';

export type RunInputs = components['schemas']['JobRunTriggerBody'];

export function useTriggerJobRun(
	projectId: string,
	notebookId: string,
	jobId: string,
	opts?: { suppressErrorToast?: boolean },
) {
	const client = useQueryClient();
	// Both pending state and uncertain submissions must survive catalog row remounts.
	const mutationKey = jobKeys.runs(projectId, notebookId, jobId);
	const filter = { mutationKey };
	const pending = useIsMutating(filter);
	const intentKey = [...mutationKey, 'unconfirmed'];
	const resetIntent = () => client.removeQueries({ queryKey: intentKey, exact: true });
	const mutation = useApiMutation(
		({ inputs, key }: { inputs?: RunInputs; key: string }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
					params: {
						path: { pid: projectId, nid: notebookId, jid: jobId },
						header: { 'idempotency-key': key },
					},
					body: inputs,
				}),
			),
		() => [mutationKey, jobKeys.project(projectId)],
		opts,
		{ mutationKey, retry: (count, error) => count === 0 && isApiErrorCode(error, 'NETWORK_ERROR') },
	);
	async function submit(inputs?: RunInputs) {
		const signature = JSON.stringify(inputs ?? null);
		const uncertain = client.getQueryData<{ signature: string; key: string }>(intentKey);
		const key = uncertain?.signature === signature ? uncertain.key : crypto.randomUUID();
		try {
			const run = await mutation.mutateAsync({ inputs, key });
			resetIntent();
			return run;
		} catch (error) {
			const rejected =
				error instanceof ApiRequestError &&
				error.code !== 'PARSE_ERROR' &&
				error.status !== undefined &&
				error.status >= 400 &&
				error.status < 500 &&
				error.status !== 408;
			if (rejected) resetIntent();
			else client.setQueryData(intentKey, { signature, key });
			throw error;
		}
	}
	return {
		submit: (inputs?: RunInputs) => (client.isMutating(filter) ? undefined : submit(inputs)),
		isPending: pending > 0,
	};
}

export function useCancelJobRun(projectId: string, notebookId: string) {
	return useApiMutation(
		({ jobId, runId, graceSeconds }: { jobId: string; runId: string; graceSeconds?: number }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/cancel', {
					body: graceSeconds === undefined ? undefined : { grace_seconds: graceSeconds },
					params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
				}),
			),
		({ jobId, runId }) => [
			jobKeys.runs(projectId, notebookId, jobId),
			jobKeys.run(projectId, notebookId, jobId, runId),
			jobKeys.project(projectId),
		],
		{ suppressErrorToast: true },
	);
}
