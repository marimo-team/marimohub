import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY, BUCKET_WRITE_CONCURRENCY } from '../../constants';
import {
	BadRequestError,
	ConflictError,
	NotFoundError,
	ResourceExhaustedError,
} from '../../errors';
import {
	WORKSPACE_BUFFER_LIMIT,
	isWorkspaceDirectoryMarkerPath,
} from '../../integrations/remoteWorkspace';
import type { WorkspaceLimits } from '../../integrations/remoteWorkspace';
import { assertNoFileDirectoryConflicts } from '../../integrations/workspaceFiles';
import {
	cacheDirectoryIndex,
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '../../integrations/workspaceIgnore';
import { sha256Hex } from '../../internal/sha256';
import type { NotebookPaths, VersionPaths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import type { LocalPublicationVersion } from '../../schema';
import { MAX_VERSIONED_FOLDERS, readStored } from '../../schema';
import { workspacePages } from '../catalog/storage';
import { readWorkspaceBytes } from './streamFile';
import type { WorkspaceManifestEntry } from './workspaceManifest';
import { workspaceManifest, WorkspaceManifestSchema } from './workspaceManifest';

export type SupportingFiles = Map<string, Uint8Array>;
type Descriptor = LocalPublicationVersion['supporting'];
export type SupportingTree = Awaited<ReturnType<typeof prepareSupporting>>;

export async function verifySupportingBytes(file: WorkspaceManifestEntry, bytes: Uint8Array) {
	if (bytes.length !== file.size_bytes || (await sha256Hex(bytes)) !== file.sha256)
		throw new ConflictError(`Missing or damaged versioned file: ${file.path}`);
}

export function containsRoot(path: string, roots: readonly string[] = []) {
	return roots.some((root) => root === path || root.startsWith(`${path}/`));
}

export function underRoot(path: string, roots: readonly string[] = []) {
	return roots.some((root) => path === root || path.startsWith(`${root}/`));
}

export function excludedSupportingPath(path: string) {
	return (
		isFolderImportExcludedPath(path) ||
		path.split('/').some((part) => ['__marimo__', 'CACHEDIR.TAG'].includes(part))
	);
}

export function validateRoots(roots: string[], entry: string) {
	const normalized = [...roots].sort();
	if (roots.length === 0 || roots.length > MAX_VERSIONED_FOLDERS)
		throw new BadRequestError(`Choose 1 to ${MAX_VERSIONED_FOLDERS} versioned folders`);
	const seen = new Set<string>();
	for (const root of normalized) {
		validateFolderImportPath(root);
		const lower = root.toLowerCase();
		if (
			root !== root.trim() ||
			excludedSupportingPath(root) ||
			lower === 'pyproject.toml' ||
			underRoot(entry.toLowerCase(), [lower]) ||
			underRoot(lower, [entry.toLowerCase()]) ||
			seen.has(lower)
		)
			throw new BadRequestError(`Invalid versioned folder: ${root}`);
		seen.add(lower);
	}
	assertNoFileDirectoryConflicts(seen);
	return normalized;
}

export function checkSupportingSizes(files: Iterable<{ size: number }>, limits: WorkspaceLimits) {
	let bytes = 0;
	let count = 2;
	for (const { size } of files) {
		bytes += size;
		if (
			!Number.isSafeInteger(size) ||
			size < 0 ||
			++count > limits.maxFiles ||
			size > limits.maxFileBytes ||
			bytes > Math.min(WORKSPACE_BUFFER_LIMIT, limits.maxTotalBytes)
		)
			throw new ResourceExhaustedError(
				'Versioned files exceed workspace limits or the 64 MiB versioned file budget',
			);
	}
}

function validatePaths(paths: string[], roots: string[]) {
	for (const path of paths) {
		validateFolderImportPath(path);
		if (!underRoot(path, roots) || roots.includes(path) || excludedSupportingPath(path))
			throw new BadRequestError(`Invalid versioned file: ${path}`);
	}
	const unique = new Set(paths);
	if (unique.size !== paths.length) throw new ConflictError('Duplicate versioned file');
	assertNoFileDirectoryConflicts(unique);
}

export async function prepareSupporting(
	roots: string[],
	files: SupportingFiles,
	limits: WorkspaceLimits,
) {
	const paths = [...files.keys()].sort();
	validatePaths(paths, roots);
	checkSupportingSizes(
		Array.from(files.values(), (bytes) => ({ size: bytes.length })),
		limits,
	);
	const manifest = JSON.stringify(
		await workspaceManifest(new Map(paths.map((path) => [path, files.get(path)!]))),
	);
	const descriptor = { roots, sha256: await sha256Hex(manifest) };
	return { descriptor, files, manifest };
}

export function sameBytes(a: Uint8Array, b: Uint8Array) {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

// A matching manifest hash does not guarantee that the published objects still exist.
export async function storedSupportingMatches(
	bucket: Bucket,
	version: VersionPaths,
	tree: SupportingTree,
) {
	const objects = Array.from(tree.files, ([path, bytes]) => ({
		key: version.workspaceFile(path),
		bytes,
	}));
	objects.push({ key: version.workspaceManifest, bytes: new TextEncoder().encode(tree.manifest) });
	const matches = await mapWithConcurrency(
		objects,
		BUCKET_SCAN_CONCURRENCY,
		async ({ key, bytes }) => {
			const stored = await bucket.get(key);
			return stored?.size === bytes.length && sameBytes(await stored.bytes(), bytes);
		},
	);
	return matches.every(Boolean);
}

export async function writeSupporting(
	bucket: Bucket,
	version: VersionPaths,
	tree?: SupportingTree,
) {
	if (!tree) return;
	const options = { onlyIfNotExists: true };
	await mapWithConcurrency([...tree.files], BUCKET_WRITE_CONCURRENCY, ([path, bytes]) =>
		bucket.put(version.workspaceFile(path), bytes, options),
	);
	await bucket.put(version.workspaceManifest, tree.manifest, options);
}

export async function readSupportingManifest(
	bucket: Bucket,
	version: VersionPaths,
	descriptor: Descriptor,
) {
	if (!descriptor) return [];
	const object = await bucket.get(version.workspaceManifest);
	if (!object) throw new NotFoundError('Missing versioned file manifest');
	const manifest = await readStored(WorkspaceManifestSchema, object, version.workspaceManifest);
	if ((await sha256Hex(JSON.stringify(manifest))) !== descriptor.sha256)
		throw new ConflictError('Versioned file manifest checksum mismatch');
	validatePaths(
		manifest.map((file) => file.path),
		descriptor.roots,
	);
	return manifest;
}

export async function readSupporting(
	bucket: Bucket,
	version: VersionPaths,
	descriptor: Descriptor,
	limits: WorkspaceLimits,
	replacedRoots: readonly string[] = [],
): Promise<SupportingFiles> {
	if (!descriptor || descriptor.roots.every((root) => replacedRoots.includes(root)))
		return new Map();
	const manifest = (await readSupportingManifest(bucket, version, descriptor)).filter(
		(file) => !underRoot(file.path, replacedRoots),
	);
	checkSupportingSizes(
		manifest.map((file) => ({ size: file.size_bytes })),
		limits,
	);
	return new Map(
		await mapWithConcurrency(manifest, BUCKET_SCAN_CONCURRENCY, async (file) => {
			const object = await readWorkspaceBytes(
				bucket,
				version.workspaceFile(file.path),
				file.size_bytes,
				limits,
			);
			if (!object) throw new ConflictError(`Missing or damaged versioned file: ${file.path}`);
			await verifySupportingBytes(file, object.bytes);
			return [file.path, object.bytes] as const;
		}),
	);
}

export async function previewFolders(
	bucket: Bucket,
	prefix: string,
	roots: string[],
	limits: WorkspaceLimits,
) {
	const candidates = [];
	const tags = cacheDirectoryIndex();
	for await (const page of workspacePages(bucket, prefix)) {
		for (const object of page.objects) {
			const path = object.key.slice(prefix.length);
			tags.add(path);
			if (containsRoot(path, roots)) throw new ConflictError(`Expected a directory at ${path}`);
			if (
				underRoot(path, roots) &&
				!isWorkspaceDirectoryMarkerPath(path) &&
				!excludedSupportingPath(path)
			)
				candidates.push({ path, ...object });
		}
	}
	if (roots.some(tags.contains)) throw new ConflictError('Versioned folder is marked as a cache');
	const selected = candidates.filter((file) => !tags.contains(file.path));
	checkSupportingSizes(selected, limits);
	validatePaths(
		selected.map((file) => file.path),
		roots,
	);
	return selected;
}

async function adoptFolders(
	bucket: Bucket,
	prefix: string,
	roots: string[],
	limits: WorkspaceLimits,
) {
	const selected = await previewFolders(bucket, prefix, roots, limits);
	return new Map(
		await mapWithConcurrency(selected, BUCKET_SCAN_CONCURRENCY, async (file) => {
			const object = await readWorkspaceBytes(bucket, file.key, file.size, limits);
			if (!object || object.object.etag !== file.etag)
				throw new ConflictError(`Workspace file changed: ${file.path}`);
			return [file.path, object.bytes] as const;
		}),
	);
}

// Restore only folders that were tracked at the time. Do not read the current
// bytes being replaced: an intact older version can repair a damaged one.
export async function updateSupporting(
	bucket: Bucket,
	nb: NotebookPaths,
	limits: WorkspaceLimits,
	options: {
		current: LocalPublicationVersion;
		restore?: LocalPublicationVersion;
		prefix: string;
		roots: string[];
		changeFiles?: (files: SupportingFiles) => void;
	},
) {
	const { current, restore, prefix, roots, changeFiles } = options;
	const currentRoots = current.supporting?.roots ?? [];
	if (currentRoots.some((root) => !roots.includes(root)))
		throw new BadRequestError('Existing versioned folders must be retained');
	const files = await readSupporting(
		bucket,
		nb.version(current.version_id),
		current.supporting,
		limits,
		restore?.supporting?.roots,
	);
	if (restore?.supporting) {
		const restored = await readSupporting(
			bucket,
			nb.version(restore.version_id),
			restore.supporting,
			limits,
		);
		for (const [path, bytes] of restored) files.set(path, bytes);
	}
	const added = roots.filter((root) => !currentRoots.includes(root));
	if (added.length > 0) {
		const adopted = await adoptFolders(bucket, prefix, added, limits);
		for (const [path, bytes] of adopted) files.set(path, bytes);
	}
	changeFiles?.(files);
	return prepareSupporting(roots, files, limits);
}
