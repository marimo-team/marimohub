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
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '../../integrations/workspaceIgnore';
import { sha256Hex } from '../../internal/sha256';
import type { VersionPaths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import type { LocalPublicationVersion } from '../../schema';
import { readStored } from '../../schema';
import { iterateBucketPages } from '../catalog/storage';
import { readWorkspaceBytes } from './streamFile';
import { workspaceManifest, WorkspaceManifestSchema } from './workspaceManifest';

export type SupportingFiles = Map<string, Uint8Array>;
type Descriptor = LocalPublicationVersion['supporting'];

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
	if (roots.length === 0 || roots.length > 16)
		throw new BadRequestError('Choose 1 to 16 versioned folders');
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

export async function writeSupporting(
	bucket: Bucket,
	version: VersionPaths,
	tree?: Awaited<ReturnType<typeof prepareSupporting>>,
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
): Promise<SupportingFiles> {
	const manifest = await readSupportingManifest(bucket, version, descriptor);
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
			if (!object || (await sha256Hex(object.bytes)) !== file.sha256)
				throw new ConflictError(`Missing or damaged versioned file: ${file.path}`);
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
	const tagged: string[] = [];
	for await (const page of iterateBucketPages(bucket, { prefix })) {
		for (const object of page.objects) {
			const path = object.key.slice(prefix.length);
			if (path === 'CACHEDIR.TAG') throw new ConflictError('Workspace is marked as a cache');
			if (path.endsWith('/CACHEDIR.TAG')) tagged.push(path.slice(0, -'/CACHEDIR.TAG'.length));
			if (roots.some((root) => underRoot(root, [path])))
				throw new ConflictError(`Expected a directory at ${path}`);
			if (
				underRoot(path, roots) &&
				!isWorkspaceDirectoryMarkerPath(path) &&
				!excludedSupportingPath(path)
			)
				candidates.push({ path, ...object });
		}
	}
	if (roots.some((root) => underRoot(root, tagged)))
		throw new ConflictError('Versioned folder is marked as a cache');
	const selected = candidates.filter((file) => !underRoot(file.path, tagged));
	checkSupportingSizes(selected, limits);
	validatePaths(
		selected.map((file) => file.path),
		roots,
	);
	return selected;
}

export async function adoptFolders(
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
