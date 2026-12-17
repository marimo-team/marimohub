import { sha256Hex } from '../../internal/sha256';
import { DirectTransferError } from '../../ports/bucket';
import type { Bucket } from '../../ports/bucket';
import type { SandboxInstance } from '../../ports/sandbox';
import { fileParts, putMultipart, transferFile } from '../content/streamFile';
import type { openWorkspaceCaptureIndex } from './workspaceCaptureIndex';

export async function captureStream(
	bucket: Bucket,
	sandbox: SandboxInstance,
	index: Awaited<ReturnType<typeof openWorkspaceCaptureIndex>>,
	key: string,
	path: string,
	size: number,
	progress?: () => Promise<void> | void,
) {
	await progress?.();
	const previous = index.previous(key);
	const existing = index.existing.get(key);
	async function* read() {
		for await (const chunk of sandbox.readFileStream!(path, size)) {
			await progress?.();
			yield chunk;
		}
	}
	async function* readParts() {
		yield* fileParts(read(), size);
		await progress?.();
	}
	const files = sandbox.directFiles;
	if (bucket.directTransfers && files && (!existing || existing.etag)) {
		const { version, sha256 } = await files.fingerprint(path, size).catch(() => {
			throw new DirectTransferError('fingerprint');
		});
		if (!version || !/^[0-9a-f]{64}$/.test(sha256)) throw new DirectTransferError('fingerprint');
		await progress?.();
		if (previous?.kind === 'file' && previous.size_bytes === size && previous.sha256 === sha256) {
			index.retain(key);
			return;
		}
		const object = await bucket.directTransfers.upload(
			key,
			size,
			sha256,
			existing?.etag,
			async (request) => {
				await progress?.();
				await files.upload(path, size, version, request);
				await progress?.();
			},
			sandbox.readFileStream ? readParts : undefined,
		);
		index.record(key, object, sha256);
		return;
	}

	// Web Crypto has no streaming SHA-256. Hash fixed-size parts so transport
	// chunk boundaries never affect comparisons and memory stays bounded.
	const hashes: string[] = [];
	async function* parts(copy = false) {
		hashes.length = 0;
		for await (const part of readParts()) {
			hashes.push(await sha256Hex(part));
			// fileParts reuses one buffer. A streaming adapter can retain chunks for read-ahead.
			yield copy ? Uint8Array.from(part) : part;
		}
	}
	const digest = () => sha256Hex(hashes.join(''));
	if (previous?.kind === 'blocks' && previous.size_bytes === size) {
		for await (const _part of parts()) {
			// Drain through EOF before trusting the fingerprint.
		}
		if ((await digest()) === previous.sha256) {
			index.retain(key);
			return;
		}
	}

	// A changed stream needs a second read. Record the bytes actually sent.
	const object = bucket.putStream
		? await transferFile(parts(true), size, (source) =>
				bucket.putStream!(key, source, size, index.condition(key)),
			)
		: await putMultipart(bucket.multipart!, key, parts());
	index.record(key, object, await digest(), 'blocks');
}
