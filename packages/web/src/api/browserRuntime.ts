import { apiClient, apiDataWithResponse } from './client';

function savePrecondition(value: string | null): string {
	// The Hub treats a bare wildcard as an unconditional write.
	if (!value || !/^(?:W\/)?"[^"\s]+"$/.test(value))
		throw new Error(
			'Missing or invalid save precondition. Reopen the notebook before saving again.',
		);
	return value;
}

export async function loadBrowserSource(pid: string, nid: string, signal?: AbortSignal) {
	const { data, response } = await apiDataWithResponse(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/content', {
			params: { path: { pid, nid }, query: { editor: 'browser' } },
			signal,
		}),
	);
	return { ...data, revision: savePrecondition(response.headers.get('etag')) };
}

export async function saveBrowserSource(pid: string, nid: string, code: string, revision: string) {
	const { response } = await apiDataWithResponse(
		apiClient.PATCH('/api/v1/projects/{pid}/notebooks/{nid}', {
			params: { path: { pid, nid }, header: { 'if-match': savePrecondition(revision) } },
			body: { code, message: 'Browser editor save' },
		}),
	);
	return savePrecondition(response.headers.get('etag'));
}
