import { UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import { MAX_REPOSITORY_DIRECTORY_DEPTH } from '@marimo-hub/core/git-repo';
import { inspectDependencyFile } from '@marimo-hub/core/dependency-inspection';
import { MAX_REPOSITORY_FILE_BYTES } from '@marimo-hub/core/ports/source-control';
import type {
	RepositoryFileResult,
	DependencyInspection,
	RepositoryBrowseResult,
	RepositorySelection,
} from '@marimo-hub/core/ports/source-control';
import {
	isSafeWorkspaceRootPath,
	normalizeEntryNotebook,
	normalizeWorkspaceRootPath,
} from '@marimo-hub/core/remote-workspace';
import { readResponseBytes } from '@marimo-hub/source-control-git/http';
import type { GitHubClient } from './githubClient';
import { refPath, validateBranch } from './githubValidation';
import { isRecord, nestedString, responseJson, stringField } from './githubResponses';

const entryTypes = new Map<string, 'directory' | 'file' | 'symlink' | 'submodule'>([
	['040000', 'directory'],
	['100644', 'file'],
	['100755', 'file'],
	['120000', 'symlink'],
	['160000', 'submodule'],
]);

const PAGE_SIZE = 30;
const DIRECTORY_CAP = 1000;

interface Directory {
	items: unknown[];
	truncated: boolean;
}

function findEntry(directory: Directory, name: string, type?: 'tree') {
	const item = directory.items.find(
		(raw): raw is Record<string, unknown> =>
			isRecord(raw) &&
			raw.path === name &&
			(!type || (raw.type === type && (raw.mode === undefined || raw.mode === '040000'))),
	);
	if (!item && directory.truncated)
		throw new UnavailableError('GitHub returned an incomplete directory');
	return item;
}

export async function branchPage(
	client: GitHubClient,
	base: string,
	token: string,
	page: number,
	limit: number,
	signal?: AbortSignal,
) {
	const response = await client.request(`${base}/branches?per_page=${limit}&page=${page}`, token, {
		signal,
	});
	const data = await responseJson(response, signal);
	if (!Array.isArray(data)) throw new UnavailableError('Invalid GitHub branch response');
	return {
		branches: data.map((item) => {
			const name = stringField(item, 'name');
			return { value: name, label: name, commit: nestedString(item, 'commit', 'sha') };
		}),
		next_page: (response.headers.get('link') ?? '').includes('rel="next"') ? page + 1 : null,
	};
}

async function openTree(
	client: GitHubClient,
	base: string,
	token: string,
	revision: string,
	signal?: AbortSignal,
	responseBudget = Infinity,
) {
	if (!/^[a-f0-9]{40}$/i.test(revision)) throw new ValidationError('A full commit SHA is required');
	let remaining = responseBudget;
	async function json(route: string, maxBytes: number): Promise<unknown> {
		const response = await client.request(base + route, token, { signal });
		const bytes = await readResponseBytes(
			response,
			Math.min(remaining, maxBytes),
			'GitHub',
			signal,
		);
		remaining -= bytes.length;
		try {
			return JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			throw new UnavailableError('GitHub returned invalid JSON');
		}
	}
	async function tree(sha: string): Promise<Directory> {
		const data = await json(`/git/trees/${encodeURIComponent(sha)}`, 8 * 1024 * 1024);
		if (
			!isRecord(data) ||
			(data.sha !== undefined && data.sha !== sha) ||
			!Array.isArray(data.tree) ||
			typeof data.truncated !== 'boolean'
		)
			throw new UnavailableError('Invalid GitHub tree');
		return { items: data.tree, truncated: data.truncated };
	}
	async function descend(start: Directory, path: string) {
		let directory = start;
		const segments = path ? path.split('/') : [];
		if (segments.length > MAX_REPOSITORY_DIRECTORY_DEPTH)
			throw new ValidationError('Directory exceeds the browsing depth limit');
		for (const name of segments) {
			const child = findEntry(directory, name, 'tree');
			if (!child) return null;
			directory = await tree(stringField(child, 'sha'));
		}
		return directory;
	}
	const commit = await json(`/git/commits/${revision}`, 1024 * 1024);
	if (!isRecord(commit) || (commit.sha !== undefined && commit.sha !== revision.toLowerCase()))
		throw new UnavailableError('Invalid GitHub commit');
	const rootDirectory = await tree(nestedString(commit, 'tree', 'sha'));
	async function readFile(start: Directory, relative: string): Promise<RepositoryFileResult> {
		const parts = relative.split('/');
		const name = parts.pop()!;
		const parent = await descend(start, parts.join('/'));
		const item = parent && findEntry(parent, name);
		if (!item) return { status: 'missing' };
		if (
			(item.type !== undefined && item.type !== 'blob') ||
			typeof item.mode !== 'string' ||
			entryTypes.get(item.mode) !== 'file'
		)
			return { status: 'unsupported' };
		if (
			typeof item.size !== 'number' ||
			!Number.isSafeInteger(item.size) ||
			item.size < 0 ||
			item.size > MAX_REPOSITORY_FILE_BYTES
		)
			return { status: 'too_large' };
		const blob = await json(
			`/git/blobs/${encodeURIComponent(stringField(item, 'sha'))}`,
			MAX_REPOSITORY_FILE_BYTES * 2,
		);
		if (
			!isRecord(blob) ||
			blob.truncated ||
			(blob.sha !== undefined && blob.sha !== item.sha) ||
			blob.encoding !== 'base64' ||
			typeof blob.content !== 'string'
		)
			throw new UnavailableError('Invalid GitHub blob');
		const content = blob.content.replaceAll(/[\r\n]/g, '');
		const bytes = Buffer.from(content, 'base64');
		if (bytes.toString('base64') !== content) throw new UnavailableError('Invalid GitHub blob');
		if (bytes.length !== item.size)
			throw new UnavailableError('GitHub blob size differs from the tree entry');
		return { status: 'ok', bytes };
	}
	return { rootDirectory, descend, readFile };
}

export async function readGitHubFile(
	client: GitHubClient,
	base: string,
	token: string,
	commit: string,
	path: string,
	signal?: AbortSignal,
) {
	if (!path || !isSafeWorkspaceRootPath(path))
		throw new ValidationError('Invalid repository file path');
	const { rootDirectory, readFile } = await openTree(
		client,
		base,
		token,
		commit,
		signal,
		16 * 1024 * 1024,
	);
	return readFile(rootDirectory, path);
}

export async function browseGitHubRepository(
	client: GitHubClient,
	base: string,
	token: string,
	selection: RepositorySelection,
	signal?: AbortSignal,
): Promise<RepositoryBrowseResult> {
	if (selection.operation === 'branches')
		return branchPage(client, base, token, selection.page, PAGE_SIZE, signal);
	let revision: string;
	if ('branch' in selection) {
		validateBranch(selection.branch);
		const response = await client.request(`${base}/branches/${refPath(selection.branch)}`, token, {
			signal,
		});
		revision = nestedString(await responseJson(response, signal), 'commit', 'sha');
	} else {
		revision = selection.commit;
	}
	const root = normalizeWorkspaceRootPath(
		selection.operation === 'directory' ? selection.path : selection.root_path,
	);
	const { rootDirectory, descend, readFile } = await openTree(
		client,
		base,
		token,
		revision,
		signal,
	);
	const directory = await descend(rootDirectory, root);
	if (!directory) throw new ValidationError('Directory not found');
	if (selection.operation === 'directory') {
		const offset = (selection.page - 1) * PAGE_SIZE;
		const count = Math.min(directory.items.length, DIRECTORY_CAP);
		const entries = directory.items
			.slice(offset, Math.min(offset + PAGE_SIZE, count))
			.map((item) => {
				const mode = stringField(item, 'mode');
				const type = entryTypes.get(mode);
				if (!type) throw new UnavailableError('Invalid GitHub tree entry');
				return { name: stringField(item, 'path'), type };
			});
		return {
			commit: revision,
			entries,
			path: root,
			next_page: offset + PAGE_SIZE < count ? selection.page + 1 : null,
			truncated: directory.truncated || directory.items.length > count,
		};
	}

	async function inspect(
		relative: string,
		kind: 'project' | 'entry',
		rootDirectory: Directory,
	): Promise<DependencyInspection> {
		const path = [root, relative].filter(Boolean).join('/');
		const result = await readFile(rootDirectory, relative);
		if (result.status !== 'ok') return { path, status: result.status, warnings: [] };
		return inspectDependencyFile(path, kind, result.bytes);
	}
	const entry = normalizeEntryNotebook(selection.entry_notebook);
	const [pyproject, notebook] = await Promise.all([
		inspect('pyproject.toml', 'project', directory),
		inspect(entry, 'entry', directory),
	]);
	return { pyproject, entry: notebook };
}
