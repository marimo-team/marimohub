import { decodeUtf8PreservingBom } from '../text';
import { BadRequestError, ResourceExhaustedError } from '../errors';
import type { NotebookPaths } from '../paths';
import type { Source } from '../schema';
import {
	normalizeWorkspaceFilePath,
	workspaceSourcePolicy,
	WORKSPACE_BUFFER_LIMIT,
} from './remoteWorkspace';

export function* parentDirectories(path: string) {
	for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1))
		yield path.slice(0, slash);
}

export function assertTextSource(path: string, bytes: Uint8Array): string {
	try {
		return decodeUtf8PreservingBom(bytes, { fatal: true });
	} catch {
		throw new BadRequestError(`${path} must contain valid UTF-8 text`);
	}
}

export function assertSourceBufferLimit(codeBytes: number, depsBytes: number) {
	if (Math.max(codeBytes, depsBytes) > WORKSPACE_BUFFER_LIMIT)
		throw new ResourceExhaustedError('Source files may not exceed 64 MiB');
}

export function assertNoFileDirectoryConflicts(paths: ReadonlySet<string>) {
	for (const path of paths) {
		for (const parent of parentDirectories(path)) {
			if (paths.has(parent)) throw new BadRequestError(`File conflicts with directory: ${path}`);
		}
	}
}

export function resolveNotebookWorkspace(nb: NotebookPaths, source: Source, generation?: string) {
	const local = nb.workspaceAt(generation);
	const workspace =
		source.type === 'local'
			? local
			: source.current_version_id && nb.version(source.current_version_id);
	const entry = workspaceSourcePolicy(source).entryNotebook;
	const published =
		source.type === 'local' && source.publication
			? nb.version(source.current_version_id)
			: undefined;
	const publishedFiles = new Map<string, string>();
	if (published) {
		publishedFiles.set(entry, published.code);
		publishedFiles.set('pyproject.toml', published.deps);
	}
	return {
		prefix: workspace?.workspacePrefix ?? null,
		codeKey: published?.code ?? workspace?.workspaceFile(entry),
		localDepsKey: published?.deps ?? local.workspaceFile('pyproject.toml'),
		publishedFiles,
	};
}

const WORKSPACE_MIME_TYPES: Readonly<Record<string, string>> = {
	'.avif': 'image/avif',
	'.csv': 'text/csv',
	'.gif': 'image/gif',
	'.html': 'text/html',
	'.jpeg': 'image/jpeg',
	'.jpg': 'image/jpeg',
	'.json': 'application/json',
	'.md': 'text/markdown',
	'.png': 'image/png',
	'.py': 'text/x-python',
	'.svg': 'image/svg+xml',
	'.toml': 'application/toml',
	'.tsv': 'text/tab-separated-values',
	'.txt': 'text/plain',
	'.webp': 'image/webp',
	'.yaml': 'application/yaml',
	'.yml': 'application/yaml',
};

export function normalizeWorkspacePathInput(path: string): string {
	if (path.startsWith('//')) {
		return normalizeWorkspaceFilePath(path);
	}
	return normalizeWorkspaceFilePath(path.replace(/^\//, ''));
}

export function normalizeWorkspaceDirectoryInput(path: string): string {
	if (path === '' || path === '/') return '';
	if (path.startsWith('//') || path.endsWith('//')) {
		return normalizeWorkspaceFilePath(path);
	}
	return normalizeWorkspaceFilePath(path.replaceAll(/^\/|\/$/g, ''));
}

export function workspacePathName(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

export function workspaceMimeType(path: string): string {
	const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
	return WORKSPACE_MIME_TYPES[extension] ?? 'application/octet-stream';
}
