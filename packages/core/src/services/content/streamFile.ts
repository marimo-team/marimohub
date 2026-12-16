import { checkedByteCount } from '../../internal/byteCount';
import type {
	Bucket,
	BucketMultipart,
	BucketUploadPart,
	BucketMultipartOptions,
} from '../../ports/bucket';
import { UPLOAD_PART_BYTES } from '../../uploads';
import { ResourceExhaustedError } from '../../errors';
import type { WorkspaceLimits } from '../../integrations/remoteWorkspace';
import { WORKSPACE_BUFFER_LIMIT } from '../../integrations/remoteWorkspace';

export function assertWorkspaceStorage(bucket: Bucket, size: number) {
	if (
		size > WORKSPACE_BUFFER_LIMIT &&
		(!bucket.getStream || !(bucket.putStream || bucket.multipart))
	)
		throw new ResourceExhaustedError('Storage does not support large workspace files');
}

async function* exactChunks(chunks: AsyncIterable<Uint8Array>, size: number, onEnd?: () => void) {
	let remaining = size;
	for await (const chunk of chunks) {
		remaining -= chunk.byteLength;
		if (remaining < 0) throw new Error('File exceeded its declared size');
		if (chunk.byteLength) yield chunk;
	}
	if (remaining !== 0) throw new Error('File ended before its declared size');
	onEnd?.();
}

// A writer that stops after the declared bytes can miss a late checksum or process error.
export async function transferFile<T>(
	chunks: AsyncIterable<Uint8Array>,
	size: number,
	write: (source: AsyncIterable<Uint8Array>) => Promise<T>,
): Promise<T> {
	let complete = false;
	const source = exactChunks(chunks, size, () => {
		complete = true;
	});
	try {
		const result = await write(source);
		if (!complete) throw new Error('Writer returned with an incomplete file transfer');
		return result;
	} finally {
		await source.return();
	}
}

// The consumer must finish each part before advancing. Reuse one buffer across provider calls.
export async function* fileParts(chunks: AsyncIterable<Uint8Array>, size: number) {
	const buffer = new Uint8Array(Math.min(size, UPLOAD_PART_BYTES));
	let used = 0;
	for await (const chunk of exactChunks(chunks, size)) {
		for (let offset = 0; offset < chunk.length; ) {
			const count = Math.min(buffer.length - used, chunk.length - offset);
			buffer.set(chunk.subarray(offset, offset + count), used);
			offset += count;
			used += count;
			if (used === buffer.length) {
				yield buffer;
				used = 0;
			}
		}
	}
	if (used) yield buffer.subarray(0, used);
}

export async function putMultipart(
	upload: BucketMultipart,
	key: string,
	chunks: AsyncIterable<Uint8Array>,
	options?: BucketMultipartOptions,
	onCreate?: (uploadId: string) => Promise<void>,
) {
	const { uploadId } = await upload.create(key, options);
	try {
		await onCreate?.(uploadId);
		const parts: BucketUploadPart[] = [];
		for await (const part of chunks) {
			parts.push(await upload.putPart(key, uploadId, parts.length + 1, part));
		}
		return await upload.complete(key, uploadId, parts);
	} catch (error) {
		await upload.abort(key, uploadId).catch(() => {});
		throw error;
	}
}

export async function collectBytes(chunks: AsyncIterable<Uint8Array>, size: number) {
	const bytes = new Uint8Array(size);
	let offset = 0;
	for await (const chunk of exactChunks(chunks, size)) {
		bytes.set(chunk, offset);
		offset += chunk.length;
	}
	return bytes;
}

export async function putStreamFile(
	bucket: Bucket,
	key: string,
	chunks: AsyncIterable<Uint8Array>,
	size: number,
	options?: BucketMultipartOptions,
) {
	assertWorkspaceStorage(bucket, size);
	if (bucket.putStream && size > 0)
		return transferFile(chunks, size, (source) => bucket.putStream!(key, source, size, options));
	if (bucket.multipart && size > 0)
		return putMultipart(bucket.multipart, key, fileParts(chunks, size), options);
	if (size > UPLOAD_PART_BYTES)
		throw new ResourceExhaustedError('Storage does not support streaming writes');
	return bucket.put(key, await collectBytes(chunks, size), options);
}

// pipeThrough would start a provider read deadline while the client is paused.
export function downloadStream(body: ReadableStream<Uint8Array>, size: number) {
	const reader = body.getReader();
	const count = checkedByteCount(size);
	let cancelled = false;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					while (true) {
						const next = await reader.read();
						if (cancelled) return;
						if (next.done) {
							const last = count.finish();
							if (last) controller.enqueue(last);
							controller.close();
							reader.releaseLock();
							return;
						}
						const ready = count.push(next.value);
						if (ready) {
							controller.enqueue(ready);
							return;
						}
					}
				} catch (error) {
					if (cancelled) return;
					void reader.cancel(error).catch(() => {});
					reader.releaseLock();
					throw error;
				}
			},
			cancel(reason) {
				cancelled = true;
				const pending = reader.cancel(reason);
				reader.releaseLock();
				return pending;
			},
		},
		{ highWaterMark: 0 },
	);
}

export function bufferedStream(bytes: Uint8Array) {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

// A stale LIST or HEAD must not turn a small buffered read into a large GET.
export async function readWorkspaceBytes(
	bucket: Bucket,
	key: string,
	size: number,
	limits: WorkspaceLimits,
) {
	if (limits.maxFileBytes > WORKSPACE_BUFFER_LIMIT && bucket.getStream) {
		const object = await bucket.getStream(key);
		if (object === null) return;
		if (!object) throw new Error('Workspace object lacks a streaming length');
		try {
			if (object.size !== size) throw new Error('Workspace object size changed');
			return { object, bytes: await collectBytes(object.body, size) };
		} finally {
			await object.body.cancel().catch(() => {});
		}
	}
	const object = await bucket.get(key);
	if (!object) return;
	if (object.size !== size) throw new Error('Workspace object size changed');
	const bytes = await object.bytes();
	if (bytes.length !== size) throw new Error('Incomplete workspace object');
	return { object, bytes };
}
