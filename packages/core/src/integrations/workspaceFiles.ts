import type { NotebookPaths } from '../paths';
import type { Source } from '../schema';
import { normalizeWorkspaceFilePath, workspaceSourcePolicy } from './remoteWorkspace';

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
