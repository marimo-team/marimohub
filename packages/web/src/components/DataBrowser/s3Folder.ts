import { apiClient, apiData } from '@/api/client';
import { MAX_S3_FILES, s3SqlFormat } from './s3Sql';
import type { S3SqlFormat } from './s3Sql';
import type { IntegrationObjectEntry } from '@/types';

const MAX_PAGES = 16;
const MAX_ENTRIES = 512;

export interface S3Folder {
	projectId: string;
	integrationId: string;
	bucket: string;
	prefix: string;
}

export interface FolderListing {
	format: S3SqlFormat;
	files: IntegrationObjectEntry[];
	excluded: number;
	truncated?: string;
}

export async function listS3Folder(
	{ projectId, integrationId, bucket, prefix }: S3Folder,
	format: FolderListing['format'],
	signal: AbortSignal,
): Promise<FolderListing> {
	if (!prefix.endsWith('/') || prefix === '/') throw new Error('Choose a folder inside a bucket.');
	const pending = [prefix];
	const seen = new Set<string>();
	const result: FolderListing = { format, files: [], excluded: 0 };
	let pages = 0;
	for (const folder of pending) {
		let cursor: string | undefined;
		do {
			signal.throwIfAborted();
			if (pages >= MAX_PAGES || seen.size >= MAX_ENTRIES) {
				return { ...result, truncated: `Reached ${MAX_PAGES} pages or ${MAX_ENTRIES} entries.` };
			}
			const limit = Math.min(100, MAX_ENTRIES - seen.size);
			const page = await apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects', {
					params: {
						path: { pid: projectId, iid: integrationId },
						query: { bucket, prefix: folder, cursor, limit, fresh: 'true' },
					},
					signal,
				}),
			);
			signal.throwIfAborted();
			pages++;
			if (page.items.length > limit) throw new Error('Listing exceeded the requested page size.');
			for (const entry of page.items) {
				const { key, kind } = entry;
				if (
					!key.startsWith(folder) ||
					(kind === 'prefix' && (key === folder || !key.endsWith('/')))
				)
					throw new Error('Listing returned an unexpected path.');
				const identity = `${kind}:${key}`;
				if (seen.has(identity)) throw new Error('Duplicate paths. Refresh the listing.');
				seen.add(identity);
				if (kind === 'prefix') pending.push(key);
				else if (s3SqlFormat(key) === format) {
					result.files.push(entry);
					if (result.files.length > MAX_S3_FILES)
						return { ...result, truncated: `More than ${MAX_S3_FILES} matches.` };
				} else result.excluded++;
			}
			cursor = page.next_cursor ?? undefined;
		} while (cursor !== undefined);
	}
	return result;
}
