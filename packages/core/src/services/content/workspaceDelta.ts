import { BadRequestError, ConflictError, ResourceExhaustedError } from '../../errors';
import {
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '../../integrations/workspaceIgnore';
import {
	assertNoFileDirectoryConflicts,
	assertTextSource,
	parentDirectories,
} from '../../integrations/workspaceFiles';
import { WORKSPACE_LIMITS, workspaceDirectoryMarkerPath } from '../../integrations/remoteWorkspace';
import type { SyncedWorkspaceFile } from '../../integrations/remoteWorkspace';
import type {
	BrowserWorkspaceManifest,
	WorkspaceSyncManifest,
} from '../../integrations/browserWorkspace';

export type WorkspaceDelta = Omit<WorkspaceSyncManifest, 'files'> & {
	files: SyncedWorkspaceFile[];
};

export function planWorkspaceDelta(
	current: BrowserWorkspaceManifest,
	delta: WorkspaceDelta,
	hiddenSnapshot: string | undefined,
	storedFiles: Iterable<string>,
	markers: ReadonlyMap<string, readonly string[]>,
) {
	const visible = new Set(current.files);
	const files = new Set([current.entry, ...visible, ...storedFiles]);
	const directories = new Set(markers.keys());
	const deleted = new Set(delta.deleted);
	const removedDirectories = new Set(delta.removedDirectories);
	const touched = new Set<string>();
	function check(path: string) {
		validateFolderImportPath(path);
		if (path === current.entry || path === hiddenSnapshot || isFolderImportExcludedPath(path))
			throw new BadRequestError(`Reserved workspace path: ${path}`);
		if (touched.has(path)) throw new BadRequestError(`Duplicate workspace change: ${path}`);
		touched.add(path);
	}
	for (const path of delta.deleted) {
		check(path);
		if (path === 'pyproject.toml' || !visible.has(path))
			throw new ConflictError(`Cannot delete workspace file: ${path}`);
		files.delete(path);
	}
	const remove = [...deleted];
	for (const path of delta.removedDirectories) {
		check(path);
		const keys = markers.get(path);
		if (!keys) throw new ConflictError(`Unknown workspace directory: ${path}`);
		directories.delete(path);
		remove.push(...keys);
	}
	touched.clear();
	for (const path of delta.directories) {
		check(path);
		if (removedDirectories.has(path)) throw new BadRequestError('Conflicting directory changes');
		directories.add(path);
	}
	let deps: string | undefined;
	// A new name can alias an existing key on a case-insensitive filesystem.
	const writes: (SyncedWorkspaceFile & { createOnly: boolean })[] = [];
	for (const { path, bytes } of delta.files) {
		check(path);
		if (deleted.has(path)) throw new BadRequestError('Conflicting file changes');
		files.add(path);
		if (path === 'pyproject.toml') deps = assertTextSource(path, bytes);
		else writes.push({ path, bytes, createOnly: !visible.has(path) });
	}
	if (directories.size > WORKSPACE_LIMITS.maxFiles || files.size > WORKSPACE_LIMITS.maxFiles)
		throw new ResourceExhaustedError('Too many entries for browser editing');
	assertNoFileDirectoryConflicts(files);
	for (const directory of directories) {
		for (const prefix of [...parentDirectories(directory), directory]) {
			if (files.has(prefix)) throw new ConflictError(`File conflicts with directory: ${prefix}`);
		}
	}

	for (const path of delta.directories) {
		if (!markers.has(path))
			writes.push({
				path: workspaceDirectoryMarkerPath(path),
				bytes: new Uint8Array(),
				createOnly: true,
			});
	}
	// Filesystem buckets cannot store both a file and its children. Keep all other
	// originals until the writes succeed so a failed rename still has a source.
	const blockers = new Set<string>();
	const destinations = new Set(writes.map(({ path }) => path));
	for (const path of destinations)
		for (const parent of parentDirectories(path)) blockers.add(parent);
	const before: string[] = [];
	const after: string[] = [];
	for (const path of remove) {
		const blocks =
			blockers.has(path) || [...parentDirectories(path)].some((parent) => destinations.has(parent));
		(blocks ? before : after).push(path);
	}
	return { deps, writes, before, after };
}
