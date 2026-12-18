import { z } from 'zod';
import { WORKSPACE_LIMITS } from './remoteWorkspace';
import { MAX_FOLDER_IMPORT_PATH_BYTES } from './workspaceIgnore';

const MAX_SOURCE_BYTES = 2_000_000;
export const BrowserSource = z
	.string()
	.max(MAX_SOURCE_BYTES)
	.refine((code) => new TextEncoder().encode(code).length <= MAX_SOURCE_BYTES);
export const WorkspaceRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const BrowserWorkspacePath = z.string().min(1).max(MAX_FOLDER_IMPORT_PATH_BYTES);
const paths = z.array(BrowserWorkspacePath).max(WORKSPACE_LIMITS.maxFiles);
const workspace = z.object({ revision: WorkspaceRevision, files: paths, directories: paths });

export const BrowserWorkspaceManifest = workspace.extend({ entry: BrowserWorkspacePath });
export const WorkspaceSyncManifest = workspace.extend({
	code: BrowserSource.min(1),
	deleted: paths,
	removedDirectories: paths,
});
export type BrowserWorkspaceManifest = z.infer<typeof BrowserWorkspaceManifest>;
export type WorkspaceSyncManifest = z.infer<typeof WorkspaceSyncManifest>;
