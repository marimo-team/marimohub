import { z } from 'zod';
import type { NotebookId, ProjectId } from '../../ids';
import { isSafeWorkspacePath } from '../../integrations/remoteWorkspace';
import { asRecord } from '../../internal/validation';
import { sha256Hex } from '../../internal/sha256';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import type { Bucket, BucketObject } from '../../ports/bucket';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 40_000;
const entry = z.strictObject({
	path: z.string().min(1),
	size_bytes: z.int().nonnegative(),
	etag: z.string().min(1),
	kind: z.enum(['blocks', 'file']),
	sha256: z.hash('sha256'),
});
type Entry = z.infer<typeof entry>;

export const WorkspaceCaptureIndexSchema = z.strictObject({
	version: z.literal(1),
	prefix: z.string(),
	files: z.array(entry).max(MAX_ENTRIES),
	checksum: z.hash('sha256'),
});

function checksum(prefix: string, files: Entry[]) {
	return sha256Hex(JSON.stringify([prefix, files]));
}

// Trust digest bindings only from the controller-owned sidecar outside the mirrored files.
async function readIndex(bucket: Bucket, key: string, prefix: string) {
	const head = await bucket.head(key);
	if (!head || head.size > MAX_BYTES || !head.etag) return { etag: head?.etag };
	const object = await bucket.get(key);
	if (!object || object.size > MAX_BYTES) return { etag: object?.etag };
	const raw = asRecord(await object.json().catch(() => null));
	if (!Array.isArray(raw?.files) || raw.files.length > MAX_ENTRIES) return { etag: object.etag };
	const parsed = WorkspaceCaptureIndexSchema.safeParse(raw);
	if (!parsed.success || parsed.data.prefix !== prefix) return { etag: object.etag };
	const { files, checksum: expected } = parsed.data;
	if (expected !== (await checksum(prefix, files))) return { etag: object.etag };
	const entries = new Map<string, Entry>();
	for (const file of files) {
		const name = prefix + file.path;
		if (entries.has(name) || !isSafeWorkspacePath(file.path)) return { etag: object.etag };
		entries.set(name, file);
	}
	return { etag: object.etag, entries };
}

export async function openWorkspaceCaptureIndex(
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
	generation: string | undefined,
	existing: ReadonlyMap<string, BucketObject>,
) {
	const notebook = paths.project(projectId).notebook(notebookId);
	const key = notebook.workspaceCaptureIndex;
	const prefix = notebook.workspaceAt(generation).workspacePrefix;
	const prior = await readIndex(bucket, key, prefix).catch((cause: unknown) => {
		logOperationalError('workspace_index_read_failed', {}, cause);
		return null;
	});
	const files: Entry[] = [];
	let changed = false;

	function previous(name: string) {
		const file = prior?.entries?.get(name);
		const object = existing.get(name);
		return object?.etag && file?.etag === object.etag && file.size_bytes === object.size
			? file
			: undefined;
	}

	function retain(name: string) {
		const file = previous(name);
		if (file) files.push(file);
	}

	function record(
		name: string,
		object: BucketObject,
		sha256: string,
		kind: Entry['kind'] = 'file',
	) {
		if (!object.etag || object.key !== name || files.length > MAX_ENTRIES) return;
		changed = true;
		files.push({
			path: name.slice(prefix.length),
			size_bytes: object.size,
			etag: object.etag,
			kind,
			sha256,
		});
	}

	function condition(name: string) {
		const object = existing.get(name);
		return object ? { onlyIfEtagMatches: object.etag || undefined } : { onlyIfNotExists: true };
	}

	async function put(name: string, bytes: Uint8Array) {
		const hash = await sha256Hex(bytes);
		const file = previous(name);
		if (file?.kind === 'file' && file.size_bytes === bytes.length && file.sha256 === hash) {
			files.push(file);
			return;
		}
		const written = await bucket.put(name, bytes, condition(name));
		record(name, written, hash);
	}

	async function finish() {
		if (!prior || prior.etag === '' || files.length > MAX_ENTRIES) return;
		if (!changed && files.length === (prior.entries?.size ?? 0)) return;
		// Avoid constructing an unbounded JSON string for very long paths.
		let characters = 0;
		for (const file of files) {
			characters += file.path.length + file.etag.length + file.sha256.length;
			if (characters > MAX_BYTES) return;
		}
		const data = JSON.stringify({
			version: 1,
			prefix,
			files,
			checksum: await checksum(prefix, files),
		});
		if (new TextEncoder().encode(data).length > MAX_BYTES) return;
		// A lost race or failed cache write costs a future upload, never a failed save.
		await bucket
			.put(key, data, prior.etag ? { onlyIfEtagMatches: prior.etag } : { onlyIfNotExists: true })
			.catch((cause: unknown) => logOperationalError('workspace_index_write_failed', {}, cause));
	}

	return { previous, retain, record, put, finish, condition, existing };
}
