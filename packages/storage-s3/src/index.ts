/**
 * S3-compatible `Bucket` adapter (AWS S3, MinIO, Tigris, Ceph, R2-via-S3).
 *
 * The single hard requirement (development_docs/architecture.md §3.1) is strong
 * read-after-write consistency PLUS conditional writes. The catalog
 * compare-and-swap in `CatalogService.mutateSnapshot` passes
 * `onlyIfEtagMatches`; this adapter maps it to S3's `If-Match` precondition and
 * converts a 412 into `PreconditionFailedError` — the exact contract the R2 and
 * in-memory adapters honor. Verify support on a target store with
 * `verifyConditionalWrites()` (run at boot by apps/server).
 */
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { sleep } from '@marimo-hub/core/duration';
import { logEvent } from '@marimo-hub/core/logs';
import { chunk } from '@marimo-hub/core/batching';
import { Semaphore, settleAllOrThrow } from '@marimo-hub/core/concurrency';
import { asRecord } from '@marimo-hub/core/validation';
import { tryClassifyMetadataKey } from '@marimo-hub/core/storage/metadata-keys';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Agent as HttpAgent, IncomingMessage } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import {
	CreateMultipartUploadCommand,
	ListPartsCommand,
	UploadPartCommand,
	CompleteMultipartUploadCommand,
	AbortMultipartUploadCommand,
	DeleteObjectCommand,
	DeleteObjectsCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import type {
	CreateMultipartUploadCommandInput,
	GetObjectCommandOutput,
	HeadObjectCommandOutput,
	UploadPartCommandInput,
	CompleteMultipartUploadCommandInput,
	PutObjectCommandInput,
} from '@aws-sdk/client-s3';
import { assertTimerDelay, withDeadline, withAbortSignal, onAbort } from '@marimo-hub/core/async';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import {
	DirectTransferError,
	exactByteCount,
	parseBucketJson,
	assertValidBucketListLimit,
} from '@marimo-hub/core/ports/bucket';
import type {
	BucketMultipart,
	DirectTransfers,
	SignedObjectRequest,
	Bucket,
	BucketListOptions,
	BucketListResult,
	BucketObject,
	BucketObjectBody,
	BucketObjectStream,
	BucketGetOptions,
	BucketGetResult,
	BucketPutOptions,
} from '@marimo-hub/core/ports/bucket';

export interface S3StorageConfig {
	directTransfers?: boolean;
	/** Bucket name. */
	bucket: string;
	/** Endpoint URL for non-AWS stores (MinIO/Tigris/R2-via-S3). Omit for AWS. */
	endpoint?: string;
	/** Region; defaults to `auto` (works for most S3-compatibles). */
	region?: string;
	credentials?: {
		accessKeyId: string;
		secretAccessKey: string;
	};
	/** `true` for MinIO/Ceph and most non-AWS stores. */
	forcePathStyle?: boolean;
	/** Override the total budget per request, excluding queueing and downstream pauses. */
	requestTimeoutMs?: number;
	/** Maximum connections per origin; defaults to 256. */
	maxSockets?: number;
}

/** S3 returns ETags wrapped in double quotes; the `Bucket` port stores them bare. */
export function stripETag(etag: string | undefined): string {
	return etag ? etag.replaceAll(/^"+|"+$/g, '') : '';
}

function utf8ByteLength(value: string): number {
	return new TextEncoder().encode(value).length;
}

function httpStatus(err: unknown): number | undefined {
	const status = asRecord(asRecord(err)?.$metadata)?.httpStatusCode;
	return typeof status === 'number' ? status : undefined;
}

function isNotFound(err: unknown): boolean {
	const name = asRecord(err)?.name;
	return name === 'NoSuchKey' || name === 'NotFound' || httpStatus(err) === 404;
}

function isNoSuchUpload(error: unknown) {
	return asRecord(error)?.name === 'NoSuchUpload' && httpStatus(error) === 404;
}

function isPreconditionFailed(err: unknown): boolean {
	const name = asRecord(err)?.name;
	return name === 'PreconditionFailed' || httpStatus(err) === 412;
}

function isConditionalRequestConflict(err: unknown): boolean {
	return asRecord(err)?.name === 'ConditionalRequestConflict';
}

const IDLE_MS = 60_000;
// 5 GiB at 512 KiB/s takes 10,240 seconds. Leave room for setup and jitter.
const TRANSFER_MS = 3 * 60 * 60 * 1000;
const READ_LIMITS = {
	metadata: { attemptMs: 2_000, totalMs: 5_000 },
	file: { attemptMs: 30_000, totalMs: 60_000 },
};
const SMALL_OBJECT_BYTES = 256 * 1024;

function bucketObject(
	key: string,
	res: GetObjectCommandOutput | HeadObjectCommandOutput,
	size = res.ContentLength ?? 0,
): BucketObject {
	return {
		key,
		etag: stripETag(res.ETag),
		size,
		uploaded: res.LastModified ?? new Date(),
		httpMetadata: { contentType: res.ContentType },
		customMetadata: res.Metadata,
	};
}

const TRANSIENT_READ_ERRORS = new Set([
	'RequestTimeout',
	'RequestTimeoutException',
	'TimeoutError',
	'SlowDown',
]);

function transientReadError(error: unknown) {
	const record = asRecord(error);
	// S3 can report a transient request timeout as HTTP 400.
	if (TRANSIENT_READ_ERRORS.has(String(record?.name))) return true;
	const status = httpStatus(error);
	if (status !== undefined) return [408, 429, 500, 502, 503, 504].includes(status);
	return ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(
		String(record?.code),
	);
}

function requestTimeoutError() {
	return new DOMException('S3 request timed out', 'TimeoutError');
}

async function consumeBody(body: GetObjectCommandOutput['Body'], signal: AbortSignal) {
	if (!body) return new Uint8Array(0);
	const pending = body.transformToByteArray();
	// Checksum wrappers can outlive an aborted socket without forwarding its error.
	using _abort = onAbort(signal, () => {
		if ('destroy' in body)
			body.destroy(signal.reason instanceof Error ? signal.reason : requestTimeoutError());
	});
	return await withAbortSignal(pending, signal);
}

async function consumeTransfer(
	body: GetObjectCommandOutput['Body'],
	controller: AbortController,
	idleMs: number,
) {
	const timer = setTimeout(() => controller.abort(requestTimeoutError()), idleMs);
	const progress = (chunk: Uint8Array) => {
		if (chunk.byteLength) timer.refresh();
	};
	try {
		const pending = consumeBody(body, controller.signal);
		if (body instanceof Readable) body.on('data', progress);
		return await pending;
	} finally {
		clearTimeout(timer);
		if (body instanceof Readable) body.off('data', progress);
	}
}

function timedBody(body: ReadableStream<Uint8Array>, budgetMs: number) {
	let remainingMs = budgetMs;
	const reader = body.getReader();
	let cancelled = false;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const start = performance.now();
				try {
					if (remainingMs <= 0) throw requestTimeoutError();
					const next = await withDeadline(reader.read(), {
						timeoutMs: Math.min(IDLE_MS, Math.ceil(remainingMs)),
						timeoutError: requestTimeoutError,
					});
					remainingMs -= performance.now() - start;
					if (cancelled) return;
					if (next.done) {
						reader.releaseLock();
						controller.close();
					} else {
						controller.enqueue(next.value);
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
		// Do not start a timed read until the downstream consumer requests data.
		{ highWaterMark: 0 },
	);
}

type Upload = { Bucket: string; Key: string; UploadId: string };

function canReplay(error: DirectTransferError) {
	if (error.abortFailed) return false;
	if (error.operation === 'missing_checksum') return true;
	return (
		error.operation === 'upload_part' &&
		error.status === undefined &&
		error.reason !== undefined &&
		[
			'command_start',
			'stdin',
			'stdin_timeout',
			'dns',
			'connect',
			'tls',
			'body',
			'response',
		].includes(error.reason)
	);
}

export class S3Storage implements Bucket {
	readonly directTransfers?: DirectTransfers;
	private readonly client: S3Client;
	private readonly uploads: S3Client;
	private readonly slots: Semaphore;
	private readonly streamSlots: Semaphore;
	private readonly singleSocket: boolean;
	private readonly transferTimeoutMs: number;
	private readonly bucket: string;
	private readonly requestTimeoutMs: number;

	constructor(config: S3StorageConfig) {
		this.bucket = config.bucket;
		this.requestTimeoutMs = config.requestTimeoutMs ?? IDLE_MS;
		this.transferTimeoutMs = config.requestTimeoutMs ?? TRANSFER_MS;
		assertTimerDelay(this.requestTimeoutMs);
		if (this.requestTimeoutMs === 0) throw new RangeError('requestTimeoutMs must be positive');
		const maxSockets = config.maxSockets ?? 256;
		if (!Number.isSafeInteger(maxSockets) || maxSockets < 1) {
			throw new RangeError('maxSockets must be a positive safe integer');
		}
		this.slots = new Semaphore(maxSockets);
		// A workspace move can need HEAD and multipart writes while its source is open.
		this.streamSlots = new Semaphore(Math.max(1, maxSockets - 1));
		this.singleSocket = maxSockets === 1;
		const clientConfig = {
			// Only the adapter can distinguish safe read retries from uncertain writes.
			maxAttempts: 1,
			region: config.region ?? 'auto',
			endpoint: config.endpoint || undefined,
			credentials: config.credentials,
			forcePathStyle: config.forcePathStyle ?? false,
			requestHandler: {
				httpAgent: new HttpAgent({ keepAlive: true, maxSockets }),
				httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets }),
				connectionTimeout: Math.min(5_000, this.requestTimeoutMs),
			},
		};
		this.client = new S3Client(clientConfig);
		// Share the agents, but never run a socket idle timer during download backpressure.
		this.uploads = new S3Client({
			...clientConfig,
			requestHandler: { ...clientConfig.requestHandler, socketTimeout: IDLE_MS },
		});
		// Smithy can clear its deferred socket timer as soon as headers arrive.
		this.uploads.middlewareStack.add(
			(next) => async (args) => {
				const result = await next(args);
				const body = asRecord(result.response)?.body;
				if (body instanceof IncomingMessage && !body.complete) {
					body.setTimeout(IDLE_MS, () => body.destroy(requestTimeoutError()));
				}
				return result;
			},
			{ name: 'uploadResponseIdleTimeout', step: 'deserialize', priority: 'low' },
		);
		if (config.directTransfers) {
			this.directTransfers = {
				download: (key, etag) => {
					const IfMatch = `"${etag}"`;
					const command = new GetObjectCommand({ Bucket: this.bucket, Key: key, IfMatch });
					return this.sign(command, { 'if-match': IfMatch }).catch(() => {
						throw new DirectTransferError('sign_download');
					});
				},
				upload: this.directUpload,
			};
		}
	}

	private async sign(
		command: GetObjectCommand | UploadPartCommand,
		headers: Record<string, string>,
	) {
		const required = Object.keys(headers);
		const options = { expiresIn: 120 };
		const url = await this.request(() =>
			command instanceof GetObjectCommand
				? getSignedUrl(this.client, command, options)
				: getSignedUrl(this.client, command, { ...options, unhoistableHeaders: new Set(required) }),
		);
		const parsed = new URL(url);
		const signed = parsed.searchParams.get('X-Amz-SignedHeaders')?.split(';');
		if (
			parsed.protocol !== 'https:' ||
			parsed.username ||
			parsed.password ||
			!required.every((header) => signed?.includes(header))
		) {
			throw new Error('Cannot safely sign S3 request');
		}
		return { url, headers };
	}

	private readonly directUpload: DirectTransfers['upload'] = async (
		key,
		size,
		sha256,
		etag,
		send,
		readParts,
	) => {
		const file = { key, size, sha256, etag };
		const signed = await this.startUpload(key);
		try {
			return await this.verifiedUpload(file, signed, { send });
		} catch (error) {
			if (!readParts || !(error instanceof DirectTransferError) || !canReplay(error)) throw error;
			// An in-flight PUT may race the abort. Even an empty listing leaves a usable capability.
			const gone = await this.listPart(signed).then(() => false, isNoSuchUpload);
			if (!gone) throw new DirectTransferError(error.operation, error.status, true, error.reason);
			logEvent(
				{
					level: 'warn',
					event: 'workspace_upload_fallback',
					workspace_reason: error.operation,
					workspace_transfer_reason: error.reason,
				},
				{ channel: 'warn' },
			);
			return this.verifiedUpload(file, await this.startUpload(key), {
				readParts,
				signedId: signed.UploadId,
			});
		}
	};

	private async startUpload(key: string): Promise<Upload> {
		const target = { Bucket: this.bucket, Key: key };
		try {
			const UploadId = await this.createMultipart({ ...target, ChecksumAlgorithm: 'SHA256' });
			return { ...target, UploadId };
		} catch (error) {
			throw new DirectTransferError('create_multipart', httpStatus(error));
		}
	}

	private listPart(upload: Upload) {
		return this.readMetadata((abortSignal) =>
			this.client.send(new ListPartsCommand({ ...upload, MaxParts: 1 }), { abortSignal }),
		);
	}

	private async verifiedUpload(
		file: { key: string; size: number; sha256: string; etag?: string },
		upload: Upload,
		source:
			| { send: (request: SignedObjectRequest) => Promise<void> }
			| { readParts: () => AsyncIterable<Uint8Array>; signedId: string },
	): Promise<BucketObject> {
		const { key, size, sha256, etag } = file;
		let operation: DirectTransferError['operation'] = 'create_multipart';
		try {
			let parts;
			if ('send' in source) {
				operation = 'sign_upload';
				const checksum = Buffer.from(sha256, 'hex').toString('base64');
				const command = new UploadPartCommand({
					...upload,
					PartNumber: 1,
					ContentLength: size,
					ChecksumSHA256: checksum,
				});
				const request = await this.sign(command, {
					'content-length': String(size),
					'x-amz-checksum-sha256': checksum,
				});
				operation = 'upload_part';
				await source.send(request);
				operation = 'list_parts';
				const { Parts, IsTruncated } = await this.listPart(upload);
				operation = 'verify_part';
				const part = Parts?.[0];
				if (
					IsTruncated ||
					Parts?.length !== 1 ||
					!part?.ETag ||
					part.PartNumber !== 1 ||
					part.Size !== size
				)
					throw new Error('S3 upload verification failed');
				if (part.ChecksumSHA256 !== checksum) {
					operation = part.ChecksumSHA256 === undefined ? 'missing_checksum' : 'checksum_mismatch';
					throw new Error('S3 upload verification failed');
				}
				parts = [{ PartNumber: 1, ETag: part.ETag, ChecksumSHA256: checksum }];
			} else {
				if (source.signedId === upload.UploadId) throw new Error('S3 reused a signed upload ID');
				operation = 'controller_upload';
				parts = await this.controllerParts(upload, size, sha256, source.readParts);
			}
			operation = 'complete_multipart';
			const completed = await this.completeMultipart({
				...upload,
				...(etag ? { IfMatch: `"${etag}"` } : { IfNoneMatch: '*' }),
				MultipartUpload: { Parts: parts },
			});
			return { key, size, etag: completed.etag, uploaded: new Date() };
		} catch (error) {
			const failure = error instanceof DirectTransferError ? error : undefined;
			let abortFailed = failure?.abortFailed ?? false;
			await this.abortUpload(upload).catch((err: unknown) => {
				if (!isNoSuchUpload(err)) abortFailed = true;
			});
			if (
				operation === 'complete_multipart' &&
				(isPreconditionFailed(error) || isConditionalRequestConflict(error))
			)
				throw Object.assign(new PreconditionFailedError('S3 workspace object changed'), {
					abortFailed,
				});
			throw new DirectTransferError(
				operation === 'controller_upload' && failure?.operation === 'checksum_mismatch'
					? failure.operation
					: operation,
				operation === 'upload_part' ? asRecord(error)?.status : httpStatus(error),
				abortFailed,
				operation === 'upload_part' && failure?.operation === operation
					? failure.reason
					: undefined,
			);
		}
	}

	private async controllerParts(
		upload: Upload,
		size: number,
		sha256: string,
		readParts: () => AsyncIterable<Uint8Array>,
	) {
		const parts: { PartNumber: number; ETag: string; ChecksumSHA256: string }[] = [];
		const hash = createHash('sha256');
		let received = 0;
		for await (const bytes of readParts()) {
			received += bytes.byteLength;
			if (!bytes.byteLength || received > size || parts.length >= 10000)
				throw new Error('Invalid controller part');
			hash.update(bytes);
			const ChecksumSHA256 = createHash('sha256').update(bytes).digest('base64');
			const PartNumber = parts.length + 1;
			const ETag = await this.uploadPart({ ...upload, PartNumber, Body: bytes, ChecksumSHA256 });
			parts.push({ PartNumber, ETag, ChecksumSHA256 });
		}
		if (received !== size || hash.digest('hex') !== sha256) {
			throw new DirectTransferError('checksum_mismatch');
		}
		return parts;
	}

	private request<T>(
		work: (signal: AbortSignal) => Promise<T>,
		timeoutMs = this.requestTimeoutMs,
	): Promise<T> {
		return this.slots.run(() =>
			withDeadline(work, { timeoutMs, timeoutError: requestTimeoutError }),
		);
	}

	private readMetadata<T>(work: (signal: AbortSignal) => Promise<T>) {
		return this.slots.run(() => this.readWithRetry('metadata', work));
	}

	private async readWithRetry<T>(
		kind: keyof typeof READ_LIMITS,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const { attemptMs, totalMs } = READ_LIMITS[kind];
		const deadline = performance.now() + Math.min(this.requestTimeoutMs, totalMs);
		const attempt = () => {
			const remaining = Math.ceil(deadline - performance.now());
			if (remaining <= 0) throw requestTimeoutError();
			return withDeadline(work, {
				timeoutMs: Math.min(attemptMs, remaining),
				timeoutError: requestTimeoutError,
			});
		};
		try {
			return await attempt();
		} catch (error) {
			const backoff = 50 + Math.floor(Math.random() * 150);
			if (!transientReadError(error) || performance.now() + backoff >= deadline) throw error;
			await sleep(backoff);
			return attempt();
		}
	}

	private async createMultipart(input: CreateMultipartUploadCommandInput) {
		const { UploadId } = await this.request((abortSignal) =>
			this.client.send(new CreateMultipartUploadCommand(input), { abortSignal }),
		);
		if (!UploadId) throw new Error('S3 did not return an upload ID');
		return UploadId;
	}

	private async uploadPart(input: UploadPartCommandInput) {
		const { ETag, ChecksumSHA256 } = await this.request(
			(abortSignal) => this.uploads.send(new UploadPartCommand(input), { abortSignal }),
			this.transferTimeoutMs,
		);
		if (!ETag) throw new Error('S3 did not return a part ETag');
		if (input.ChecksumSHA256 !== undefined && ChecksumSHA256 !== input.ChecksumSHA256)
			throw new Error('Invalid controller receipt');
		return ETag;
	}

	private async completeMultipart(input: CompleteMultipartUploadCommandInput) {
		const { ETag, VersionId } = await this.request((abortSignal) =>
			this.client.send(new CompleteMultipartUploadCommand(input), { abortSignal }),
		);
		const etag = stripETag(ETag);
		if (!etag) throw new Error('S3 did not return the completed object ETag');
		return { etag, versionId: VersionId };
	}

	private abortUpload(upload: Upload) {
		return this.request((abortSignal) =>
			this.client.send(new AbortMultipartUploadCommand(upload), { abortSignal }),
		);
	}

	readonly multipart: BucketMultipart = {
		isolatedSessions: true,
		create: async (key, options) => {
			if (options?.onlyIfEtagMatches !== undefined || options?.onlyIfNotExists)
				throw new Error('Multipart conditional writes are not supported');
			const uploadId = await this.createMultipart({
				Bucket: this.bucket,
				Key: key,
				ContentType: options?.httpMetadata?.contentType,
				Metadata: options?.customMetadata,
			});
			return { uploadId };
		},
		putPart: async (key, uploadId, partNumber, bytes) => {
			const etag = await this.uploadPart({
				Bucket: this.bucket,
				Key: key,
				UploadId: uploadId,
				PartNumber: partNumber,
				Body: bytes,
			});
			return { partNumber, etag, size: bytes.byteLength };
		},
		complete: async (key, uploadId, parts) => {
			const { etag, versionId } = await this.completeMultipart({
				Bucket: this.bucket,
				Key: key,
				UploadId: uploadId,
				MultipartUpload: {
					Parts: parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })),
				},
			});
			if (parts.every((part) => part.size !== undefined)) {
				return {
					key,
					etag,
					size: parts.reduce((size, part) => size + part.size!, 0),
					uploaded: new Date(),
				};
			}
			// Receipts issued before part sizes were recorded need a version-checked HEAD.
			const object = await this.readHead(key, versionId);
			if (object?.etag === etag) return object;
			throw new Error('Completed S3 object has been replaced');
		},
		abort: async (key, uploadId) => {
			try {
				await this.abortUpload({ Bucket: this.bucket, Key: key, UploadId: uploadId });
			} catch (error) {
				if (!isNotFound(error)) throw error;
			}
		},
	};

	private getObject(key: string, abortSignal: AbortSignal, options?: BucketGetOptions) {
		return this.client.send(
			new GetObjectCommand({
				Bucket: this.bucket,
				Key: key,
				...(options?.ifNoneMatch ? { IfNoneMatch: `"${options.ifNoneMatch}"` } : {}),
			}),
			{ abortSignal },
		);
	}

	private async download(key: string, total: AbortSignal, options?: BucketGetOptions) {
		const metadata = tryClassifyMetadataKey(key) === 'metadata';
		const controller = new AbortController();
		using _abort = onAbort(total, () => controller.abort(total.reason));
		const { res, bytes } = await this.readWithRetry(
			metadata ? 'metadata' : 'file',
			async (attempt) => {
				const signal = AbortSignal.any([attempt, controller.signal]);
				const res = await this.getObject(key, signal, options);
				const small =
					metadata && res.ContentLength !== undefined && res.ContentLength <= SMALL_OBJECT_BYTES;
				return {
					res,
					bytes: small || signal.aborted ? await consumeBody(res.Body, signal) : undefined,
				};
			},
		);
		// Keep file bodies and large manifests outside the retry loop.
		const idleMs =
			metadata && res.ContentLength === undefined ? READ_LIMITS.metadata.totalMs : IDLE_MS;
		return { res, bodyBytes: bytes ?? (await consumeTransfer(res.Body, controller, idleMs)) };
	}

	get(key: string): Promise<BucketObjectBody | null>;
	get(key: string, options?: BucketGetOptions): Promise<BucketGetResult>;
	async get(key: string, options?: BucketGetOptions): Promise<BucketGetResult> {
		try {
			const { res, bodyBytes } = await this.request(
				(signal) => this.download(key, signal, options),
				this.transferTimeoutMs,
			);
			if (res.ContentLength !== undefined && res.ContentLength !== bodyBytes.byteLength) {
				throw new Error('S3 response length does not match Content-Length');
			}
			let bodyText: string | undefined;
			const decode = () => (bodyText ??= new TextDecoder().decode(bodyBytes));
			return {
				...bucketObject(key, res, bodyBytes.byteLength),
				text: async () => decode(),
				json: async () => parseBucketJson(decode()),
				bytes: async () => bodyBytes,
			};
		} catch (err) {
			if (isNotFound(err)) return null;
			if (options?.ifNoneMatch && httpStatus(err) === 304) {
				return { key, etag: options.ifNoneMatch, notModified: true };
			}
			throw err;
		}
	}

	async getStream(key: string): Promise<BucketObjectStream | null | undefined> {
		await this.streamSlots.acquire();
		await this.slots.acquire();
		let openBody: Readable | undefined;
		try {
			const start = performance.now();
			const opened = await this.readWithRetry('file', async (signal) => {
				const res = await this.getObject(key, signal);
				const { Body: source, ContentLength: size } = res;
				if (source && size !== undefined && !signal.aborted) return { res, source, size };
				if (source instanceof Readable) source.destroy();
				else if (source) await source.transformToWebStream().cancel();
			});
			if (!opened) return;
			const { res, source, size } = opened;
			const body =
				source instanceof Readable
					? Readable.toWeb(source, { strategy: { highWaterMark: 1 } })
					: source.transformToWebStream();
			if (!(body instanceof ReadableStream)) throw new TypeError('Expected a web stream');
			if (source instanceof Readable && !source.closed) openBody = source;
			const remainingMs = this.transferTimeoutMs - (performance.now() - start);
			return {
				...bucketObject(key, res, size),
				body: timedBody(body.pipeThrough(exactByteCount(size)), remainingMs),
			};
		} catch (error) {
			if (isNotFound(error)) return null;
			throw error;
		} finally {
			// Even with one socket, queue other streams until close. Nested HEAD or PUT
			// requests need to reach the transport timeout instead of deadlocking.
			if (!openBody || this.singleSocket) this.slots.release();
			if (openBody) {
				openBody.once('close', () => {
					this.streamSlots.release();
					if (!this.singleSocket) this.slots.release();
				});
			} else {
				this.streamSlots.release();
			}
		}
	}

	head(key: string): Promise<BucketObject | null> {
		return this.readHead(key);
	}

	private async readHead(key: string, versionId?: string): Promise<BucketObject | null> {
		try {
			const res = await this.readMetadata((abortSignal) =>
				this.client.send(
					new HeadObjectCommand({ Bucket: this.bucket, Key: key, VersionId: versionId }),
					{ abortSignal },
				),
			);
			return bucketObject(key, res);
		} catch (err) {
			if (isNotFound(err)) return null;
			throw err;
		}
	}

	async put(
		key: string,
		value: string | Uint8Array,
		options?: BucketPutOptions,
	): Promise<BucketObject> {
		const size = typeof value === 'string' ? utf8ByteLength(value) : value.length;
		const input: PutObjectCommandInput = {
			Bucket: this.bucket,
			Key: key,
			Body: value,
			ContentType: options?.httpMetadata?.contentType,
			Metadata: options?.customMetadata,
		};
		if (options?.onlyIfEtagMatches !== undefined) {
			// Conditional write (compare-and-swap). S3 expects the quoted ETag.
			input.IfMatch = `"${options.onlyIfEtagMatches}"`;
		} else if (options?.onlyIfNotExists) {
			// Create-if-absent. S3 supports `If-None-Match: '*'` (rejects with 412
			// if the key already exists), which `isPreconditionFailed` maps below.
			input.IfNoneMatch = '*';
		}
		const matchesEtag = options?.onlyIfEtagMatches !== undefined;
		const conditional = matchesEtag || options?.onlyIfNotExists === true;

		try {
			const res = await this.request(
				(abortSignal) => this.uploads.send(new PutObjectCommand(input), { abortSignal }),
				size <= SMALL_OBJECT_BYTES ? this.requestTimeoutMs : this.transferTimeoutMs,
			);
			return {
				key,
				etag: stripETag(res.ETag),
				size,
				uploaded: new Date(),
			};
		} catch (err) {
			if (isPreconditionFailed(err)) {
				const message = options?.onlyIfNotExists
					? `Key "${key}" already exists`
					: matchesEtag
						? `ETag mismatch for key "${key}"`
						: `Precondition not met for key "${key}"`;
				throw new PreconditionFailedError(message);
			}
			if (conditional && isConditionalRequestConflict(err)) {
				throw new PreconditionFailedError(`Conditional request conflict for key "${key}"`);
			}
			if (matchesEtag && isNotFound(err)) {
				throw new PreconditionFailedError(`Key "${key}" does not exist`);
			}
			throw err;
		}
	}

	async delete(key: string | string[]): Promise<void> {
		if (Array.isArray(key)) {
			// Quiet mode still reports per-key errors on HTTP 200. Drain in-flight
			// requests before rejecting so a retry cannot race our own deletes.
			let failures = 0;
			let code: string | undefined;
			for (const wave of chunk(chunk(key, 1000), 4)) {
				const responses = await settleAllOrThrow(
					wave.map((batch) =>
						this.request((abortSignal) =>
							this.client.send(
								new DeleteObjectsCommand({
									Bucket: this.bucket,
									Delete: { Quiet: true, Objects: batch.map((Key) => ({ Key })) },
								}),
								{ abortSignal },
							),
						),
					),
				);
				for (const { Errors } of responses) {
					failures += Errors?.length ?? 0;
					code ??= Errors?.[0]?.Code;
				}
			}
			if (failures > 0) {
				const reason =
					code && ['AccessDenied', 'SlowDown', 'InternalError', 'ServiceUnavailable'].includes(code)
						? code
						: 'unknown';
				throw new Error(`S3 batch delete failed for ${failures} object(s): ${reason}`);
			}
			return;
		}
		await this.request((abortSignal) =>
			this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal }),
		);
	}

	async list(options?: BucketListOptions): Promise<BucketListResult> {
		assertValidBucketListLimit(options?.limit);
		const res = await this.readMetadata((abortSignal) =>
			this.client.send(
				new ListObjectsV2Command({
					Bucket: this.bucket,
					Prefix: options?.prefix,
					Delimiter: options?.delimiter,
					MaxKeys: options?.limit,
					StartAfter: options?.cursor ? undefined : options?.startAfter,
					ContinuationToken: options?.cursor,
				}),
				{ abortSignal },
			),
		);

		return {
			objects: (res.Contents ?? [])
				.filter((o): o is typeof o & { Key: string } => Boolean(o.Key))
				.map((o) => ({
					key: o.Key,
					etag: stripETag(o.ETag),
					size: o.Size ?? 0,
					uploaded: o.LastModified ?? new Date(),
				})),
			truncated: res.IsTruncated ?? false,
			cursor: res.IsTruncated ? res.NextContinuationToken : undefined,
			delimitedPrefixes: (res.CommonPrefixes ?? []).map((p) => p.Prefix).filter(Boolean),
		};
	}

	/**
	 * Boot self-check: confirms the store honors conditional writes (`If-Match`).
	 *
	 * Two probes. (1) A single wrong-ETag put must be rejected — catches a store
	 * that ignores `If-Match` entirely. (2) A small CONTENTION probe: several
	 * conditional puts from the same base ETag fired concurrently must yield AT
	 * MOST one winner. A single-shot check cannot prove atomicity — a store that
	 * implements `If-Match` as a non-atomic check-then-set sails through (1) but
	 * lets multiple racers win here, which is exactly the lost-update bug that
	 * corrupts the catalog under real write contention. This is a fast sanity
	 * gate, NOT a substitute for the adapter conformance suite
	 * (`@marimo-hub/core/testing/contract`) run against the real store.
	 */
	async verifyConditionalWrites(): Promise<void> {
		const probeKey = '_system/.cas-probe';

		// (1) Single-shot: a wrong-ETag conditional put must be rejected.
		await this.put(probeKey, 'v1');
		let rejected = false;
		try {
			await this.put(probeKey, 'v2', { onlyIfEtagMatches: 'this-etag-is-wrong' });
		} catch (err) {
			if (!(err instanceof PreconditionFailedError)) {
				await this.delete(probeKey).catch(() => {});
				throw err;
			}
			rejected = true;
		}
		if (!rejected) {
			await this.delete(probeKey).catch(() => {});
			throw new Error(
				'S3 target does NOT enforce conditional writes (If-Match): a put with a wrong ETag was accepted. ' +
					'The catalog compare-and-swap protocol is unsafe on this store. Use AWS S3, R2, or a recent MinIO.',
			);
		}

		// (2) Contention probe: concurrent If-Match puts from one base ETag.
		const seed = await this.put(probeKey, 'v3');
		const N = 8;
		const results = await Promise.allSettled(
			Array.from({ length: N }, (_, i) =>
				this.put(probeKey, `r${i}`, { onlyIfEtagMatches: seed.etag }),
			),
		);
		await this.delete(probeKey).catch(() => {});

		// Surface a non-precondition failure (network/permissions) rather than
		// misreporting it as a consistency problem.
		for (const r of results) {
			if (r.status === 'rejected' && !(r.reason instanceof PreconditionFailedError)) throw r.reason;
		}
		const winners = results.filter((r) => r.status === 'fulfilled').length;
		if (winners > 1) {
			throw new Error(
				`S3 target does NOT apply conditional writes atomically: ${winners} concurrent If-Match puts ` +
					'from the same ETag were accepted (expected at most 1). The catalog compare-and-swap protocol ' +
					'is unsafe on this store — it permits lost updates under write contention. Use AWS S3, R2, or a recent MinIO.',
			);
		}
	}
}
