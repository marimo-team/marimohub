import { WORKSPACE_LIMITS } from '@marimo-hub/core/remote-workspace';
import {
	BrowserWorkspaceManifest,
	WorkspaceRevision,
	workspaceFileDigest,
} from '@marimo-hub/core/browser-workspace';
import type { WorkspaceSyncManifest } from '@marimo-hub/core/browser-workspace';
import { z } from 'zod';
import type { WorkspaceChanges } from '@marimo-hub/notebook-bridge/browser-host';
import { mapWithConcurrency } from '@marimo-hub/core/concurrency';
import { notebookPath } from './request';
import { apiClient, apiDataWithResponse, apiErrorFromResponse } from './client';

const workspaceSaved = z.object({
	success: z.literal(true),
	data: z.object({ revision: WorkspaceRevision }),
});

function savePrecondition(value: string | null): string {
	// The Hub treats a bare wildcard as an unconditional write.
	if (!value || !/^(?:W\/)?"[^"\s]+"$/.test(value))
		throw new Error(
			'Missing or invalid save precondition. Reopen the notebook before saving again.',
		);
	return value;
}

export async function loadBrowserSource(pid: string, nid: string, signal?: AbortSignal) {
	const snapshot = () =>
		apiDataWithResponse(
			apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/content', {
				params: { path: { pid, nid }, query: { editor: 'browser' } },
				signal,
			}),
		);
	const { data, response } = await snapshot();
	const revision = savePrecondition(response.headers.get('etag'));
	const { workspace, code, title } = data;
	if (!workspace || !BrowserWorkspaceManifest.safeParse(workspace).success)
		throw new Error('Missing or invalid browser workspace manifest');
	let total = 0;
	const files = await mapWithConcurrency(
		workspace.files,
		8,
		async ({ path, size, validator }) => {
			const file = await fetch(
				`${notebookPath(pid, nid)}/workspace/files?${new URLSearchParams({ path })}`,
				{ signal },
			);
			if (!file.ok) throw await apiErrorFromResponse(file, `Could not load workspace file ${path}`);
			if (file.status !== 200) throw new Error(`Incomplete workspace file: ${path}`);
			const bytes = new Uint8Array(await file.arrayBuffer());
			total += bytes.length;
			if (bytes.length > WORKSPACE_LIMITS.maxFileBytes || total > WORKSPACE_LIMITS.maxTotalBytes)
				throw new Error('Workspace exceeds browser file limits');
			const actual = validator.startsWith('sha256:')
				? await workspaceFileDigest(bytes)
				: file.headers.get('etag')?.replace(/^W\//, '');
			if (bytes.length !== size || validator !== actual)
				throw new Error(`Workspace changed while loading ${path}. Reopen the notebook.`);
			return { path, bytes };
		},
		{ signal },
	);
	// Downloads run outside the mutation lease. Never autorun a mix of two revisions.
	if (files.length > 0) {
		const latest = await snapshot();
		if (
			latest.data.workspace?.revision !== workspace.revision ||
			savePrecondition(latest.response.headers.get('etag')) !== revision
		)
			throw new Error('Workspace changed while loading. Reopen the notebook.');
	}
	return {
		code,
		title,
		revision,
		workspaceRevision: workspace.revision,
		workspace: { entry: workspace.entry, directories: workspace.directories, files },
	};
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

export async function saveBrowserWorkspace(
	pid: string,
	nid: string,
	code: string,
	revision: string,
	workspaceRevision: string,
	changes: WorkspaceChanges,
) {
	const body = new FormData();
	body.append(
		'manifest',
		JSON.stringify({
			...changes,
			code,
			revision: workspaceRevision,
			files: changes.files.map((file) => file.path),
		} satisfies WorkspaceSyncManifest),
	);
	for (const { bytes } of changes.files)
		body.append('files', new Blob([Uint8Array.from(bytes)]), 'file');
	const response = await fetch(`${notebookPath(pid, nid)}/workspace/sync`, {
		method: 'PUT',
		headers: { 'If-Match': savePrecondition(revision) },
		body,
	});
	if (!response.ok) throw await apiErrorFromResponse(response, 'Workspace save failed');
	const result = workspaceSaved.safeParse(await response.json());
	if (!result.success)
		throw new Error('Invalid workspace save response. Reopen before saving again.');
	return {
		revision: savePrecondition(response.headers.get('etag')),
		workspaceRevision: result.data.data.revision,
	};
}
