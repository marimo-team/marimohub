import {
	ConflictError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
} from '../../errors';
import type { NotebookId, ProjectId, VersionId } from '../../ids';
import { paths } from '../../paths';
import type { Bucket } from '../../ports/bucket';
import { readStored, SourceSchema, VersionSchema } from '../../schema';
import type {
	LocalSource,
	LocalPublicationVersion,
	PublicationArtifact,
	Version,
} from '../../schema';
import { listAllPrefixes } from '../catalog/storage';
import { mapWithConcurrency } from '../../concurrency';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';

export class PublicationConflictError extends ConflictError {
	constructor(
		message: string,
		readonly reason: 'active_stop' | 'ownership_lost' | 'stale_head' | 'version_pruned',
		readonly stopAttemptId?: string,
	) {
		super(message);
		this.name = 'PublicationConflictError';
	}
}

/** NotebookService's source-head token. Acquire before reading runtime artifacts. */
export interface LocalPublicationToken {
	workspaceGeneration?: string;
	projectId: ProjectId;
	notebookId: NotebookId;
	etag: string;
	source: LocalSource;
	versions: LocalPublicationVersion[];
}

export async function readPublicationSource(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
) {
	const key = paths.project(projectId).notebook(notebookId).source;
	const object = await bucket.get(key);
	if (!object) throw new NotFoundError(`Notebook ${notebookId} source not found`);
	return { source: await readStored(SourceSchema, object, key), etag: object.etag };
}

export async function readLocalPublication(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
	retainLegacyVersions?: ReadonlySet<string>,
): Promise<LocalPublicationToken> {
	const { source, etag } = await readPublicationSource(bucket, projectId, notebookId);
	if (source.type !== 'local')
		throw new ConflictError('Only local notebooks accept session captures');
	return prepareLocalPublication(
		bucket,
		projectId,
		notebookId,
		{ source, etag },
		retainLegacyVersions,
	);
}

export async function prepareLocalPublication(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
	observation: { source: LocalSource; etag: string },
	retainLegacyVersions?: ReadonlySet<string>,
): Promise<LocalPublicationToken> {
	const nb = paths.project(projectId).notebook(notebookId);
	const { source, etag } = observation;
	let versions = source.publication?.versions;
	if (!versions) {
		const prefixes = await listAllPrefixes(bucket, `${nb.base}/versions/`);
		const retainedPrefixes = retainLegacyVersions
			? prefixes.filter((prefix) =>
					retainLegacyVersions.has(prefix.slice(`${nb.base}/versions/`.length, -1)),
				)
			: prefixes;
		const legacy = await mapWithConcurrency(
			retainedPrefixes,
			BUCKET_SCAN_CONCURRENCY,
			async (prefix) => {
				const key = `${prefix}version.json`;
				const object = await bucket.get(key);
				if (!object) return;
				const version = await readStored(VersionSchema, object, key);
				return {
					version_id: version.version_id,
					html_snapshot: version.html_snapshot,
					session_snapshot: version.session_snapshot,
				};
			},
		);
		versions = legacy.filter((version): version is NonNullable<typeof version> => !!version);
		if (versions.length > 1000)
			throw new ResourceExhaustedError(
				'Notebook history exceeds the publication limit; reduce retained history before saving',
			);
		const initialized: LocalSource = {
			...source,
			publication: { generation: crypto.randomUUID(), versions },
		};
		try {
			const written = await bucket.put(nb.source, JSON.stringify(initialized), {
				onlyIfEtagMatches: etag,
			});
			return { projectId, notebookId, etag: written.etag, source: initialized, versions };
		} catch (error) {
			if (!(error instanceof PreconditionFailedError)) throw error;
			const { source: adopted, etag } = await readPublicationSource(bucket, projectId, notebookId);
			if (adopted.type !== 'local' || !adopted.publication)
				throw new ConflictError('Notebook publication initialization changed; retry');
			return {
				projectId,
				notebookId,
				etag,
				source: adopted,
				versions: adopted.publication.versions,
			};
		}
	}
	return { projectId, notebookId, etag, source, versions };
}

export async function publishLocalSource(
	bucket: Bucket,
	token: LocalPublicationToken,
	currentVersion: VersionId,
	versions: LocalPublicationVersion[],
): Promise<LocalSource> {
	if (versions.length > 1000)
		throw new ResourceExhaustedError(
			'Notebook publication history is full; run retention before saving',
		);
	const next: LocalSource = {
		...token.source,
		current_version_id: currentVersion,
		versioned_paths: versions.find((v) => v.version_id === currentVersion)?.supporting?.roots,
		publication: { generation: crypto.randomUUID(), versions },
	};
	try {
		await bucket.put(
			paths.project(token.projectId).notebook(token.notebookId).source,
			JSON.stringify(next),
			{
				onlyIfEtagMatches: token.etag,
			},
		);
	} catch (error) {
		if (error instanceof PreconditionFailedError)
			throw new PublicationConflictError(
				'Notebook publication changed during capture; capture again before retrying',
				'stale_head',
			);
		throw error;
	}
	return next;
}

/** What the publication head records for the version that the source points at. */
export function currentPublication(source: LocalSource): LocalPublicationVersion | undefined {
	return source.publication?.versions.find(
		(version) => version.version_id === source.current_version_id,
	);
}

export function publishedVersion(source: LocalSource, version: Version): Version {
	const publication = source.publication?.versions.find(
		(item) => item.version_id === version.version_id,
	);
	if (!publication) return version;
	const descriptor = (value?: PublicationArtifact) =>
		value && { captured_at: value.captured_at, size_bytes: value.size_bytes };
	return {
		...version,
		html_snapshot: descriptor(publication.html_snapshot),
		session_snapshot: descriptor(publication.session_snapshot),
	};
}

export function publicationArtifactKey(
	projectId: ProjectId,
	notebookId: NotebookId,
	versionId: VersionId,
	field: 'html' | 'session',
	descriptor?: PublicationArtifact,
): string {
	const version = paths.project(projectId).notebook(notebookId).version(versionId);
	return descriptor?.capture_id ? version.capture(descriptor.capture_id)[field] : version[field];
}

/** Every sidecar a published version references. Pages have no legacy, capture-less location. */
export function publicationArtifactKeys(
	projectId: ProjectId,
	notebookId: NotebookId,
	item: LocalPublicationVersion,
): string[] {
	const version = paths.project(projectId).notebook(notebookId).version(item.version_id);
	const keys: string[] = [];
	for (const field of ['html', 'session'] as const) {
		const descriptor = item[`${field}_snapshot`];
		if (descriptor)
			keys.push(publicationArtifactKey(projectId, notebookId, item.version_id, field, descriptor));
	}
	if (item.page_snapshot?.capture_id)
		keys.push(version.capture(item.page_snapshot.capture_id).page);
	return keys;
}
