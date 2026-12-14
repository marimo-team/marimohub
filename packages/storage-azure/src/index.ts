import { asRecord, isRecord, isStringRecord } from '@marimo-hub/core/validation';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { DefaultAzureCredential } from '@azure/identity';
import { BlobServiceClient } from '@azure/storage-blob';
import type {
	BlobItem,
	ContainerClient,
	ContainerListBlobFlatSegmentResponse,
	ContainerListBlobHierarchySegmentResponse,
} from '@azure/storage-blob';
import type { TokenCredential } from '@azure/core-auth';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import {
	exactByteCount,
	parseBucketJson,
	assertValidBucketListLimit,
	compareBucketKeys,
} from '@marimo-hub/core/ports/bucket';
import type {
	BucketMultipart,
	Bucket,
	BucketListOptions,
	BucketListResult,
	BucketObject,
	BucketObjectBody,
	BucketGetOptions,
	BucketGetResult,
	BucketPutOptions,
} from '@marimo-hub/core/ports/bucket';

export type AzureStorageConfig =
	| { containerClient: ContainerClient }
	| { container: string; connectionString: string }
	| { container: string; accountUrl: string; credential?: TokenCredential };

function statusCode(err: unknown): number | undefined {
	const status = asRecord(err)?.statusCode;
	return typeof status === 'number' ? status : undefined;
}

function isNotFound(err: unknown): boolean {
	return statusCode(err) === 404;
}

function isPreconditionFailed(err: unknown): boolean {
	return statusCode(err) === 412;
}

// Create-style conditional uploads can report the collision as BlobAlreadyExists.
function isAlreadyExists(err: unknown): boolean {
	return asRecord(err)?.code === 'BlobAlreadyExists';
}

function isUploadOptions(
	value: unknown,
): value is Pick<BucketPutOptions, 'httpMetadata' | 'customMetadata'> {
	return (
		isRecord(value) &&
		(value.httpMetadata === undefined ||
			(isRecord(value.httpMetadata) &&
				(value.httpMetadata.contentType === undefined ||
					typeof value.httpMetadata.contentType === 'string'))) &&
		(value.customMetadata === undefined || isStringRecord(value.customMetadata))
	);
}

// Azure requires all block IDs for a blob to have the same length, including legacy blocks.
const STAGED_BLOCK_PREFIX = 'staged:'; // 7 bytes plus a 36-byte UUID

function parseUploadId(uploadId: string) {
	const value: unknown = JSON.parse(uploadId);
	if (
		!isRecord(value) ||
		typeof value.id !== 'string' ||
		(value.options !== undefined && !isUploadOptions(value.options))
	)
		throw new Error('Invalid Azure upload ID');
	return { id: value.id, options: value.options };
}

function normalizeETag(etag: string | undefined): string {
	return (etag ?? '').replaceAll(/^"|"$/g, '');
}

function conditionETag(etag: string): string {
	const trimmed = etag.trim();
	if (/^(W\/)?"[^"]*"$/.test(trimmed)) return trimmed;
	return `"${trimmed.replaceAll('"', '')}"`;
}

async function streamToBytes(stream: NodeJS.ReadableStream | undefined): Promise<Uint8Array> {
	if (!stream) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream as AsyncIterable<Uint8Array | string>) {
		const bytes =
			typeof chunk === 'string' ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
		chunks.push(bytes);
		size += bytes.length;
	}
	const out = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

function toBucketObject(item: BlobItem): BucketObject {
	return {
		key: item.name,
		etag: normalizeETag(item.properties.etag),
		size: item.properties.contentLength ?? 0,
		uploaded: item.properties.lastModified ?? new Date(),
	};
}

type ListPage = ContainerListBlobFlatSegmentResponse | ContainerListBlobHierarchySegmentResponse;

function pagePrefixes(page: ListPage): string[] {
	return 'blobPrefixes' in page.segment
		? (page.segment.blobPrefixes ?? []).map((prefix) => prefix.name)
		: [];
}

export class AzureStorage implements Bucket {
	private readonly client: ContainerClient;

	constructor(config: AzureStorageConfig) {
		const raw = config as Partial<{
			containerClient: ContainerClient;
			container: string;
			connectionString: string;
			accountUrl: string;
			credential: TokenCredential;
		}>;
		const hasClientMode = 'containerClient' in raw;
		const hasConnectionStringMode = 'connectionString' in raw;
		const hasAccountUrlMode = 'accountUrl' in raw;
		if (Number(hasClientMode) + Number(hasConnectionStringMode) + Number(hasAccountUrlMode) !== 1) {
			throw new Error(
				'AzureStorage requires exactly one of containerClient, connectionString, or accountUrl',
			);
		}

		if (hasClientMode) {
			if (!raw.containerClient || 'container' in raw || 'credential' in raw) {
				throw new Error('AzureStorage containerClient mode cannot include account configuration');
			}
			this.client = raw.containerClient;
			return;
		}
		if (!raw.container?.trim()) {
			throw new Error('AzureStorage requires a non-empty container');
		}
		if (hasConnectionStringMode) {
			if (!raw.connectionString?.trim() || 'credential' in raw) {
				throw new Error(
					'AzureStorage connectionString mode requires a non-empty connection string',
				);
			}
			this.client = BlobServiceClient.fromConnectionString(raw.connectionString).getContainerClient(
				raw.container,
			);
			return;
		}
		if (!raw.accountUrl?.trim()) {
			throw new Error('AzureStorage requires a non-empty accountUrl');
		}
		const credential = raw.credential ?? new DefaultAzureCredential();
		this.client = new BlobServiceClient(raw.accountUrl, credential).getContainerClient(
			raw.container,
		);
	}

	readonly multipart: BucketMultipart = {
		create: async (_key, options) => {
			if (options?.onlyIfEtagMatches !== undefined || options?.onlyIfNotExists)
				throw new Error('Multipart conditional writes are not supported');
			return { uploadId: JSON.stringify({ id: crypto.randomUUID(), options }) };
		},
		putPart: async (key, uploadId, partNumber, bytes) => {
			parseUploadId(uploadId);
			const etag = btoa(STAGED_BLOCK_PREFIX + randomUUID());
			await this.client.getBlockBlobClient(key).stageBlock(etag, bytes, bytes.byteLength);
			return { partNumber, etag, size: bytes.byteLength };
		},
		complete: async (key, uploadId, parts) => {
			const { options } = parseUploadId(uploadId);
			const committed = await this.client.getBlockBlobClient(key).commitBlockList(
				parts.map((part) => part.etag),
				{
					blobHTTPHeaders: { blobContentType: options?.httpMetadata?.contentType },
					metadata: options?.customMetadata,
				},
			);
			const etag = normalizeETag(committed.etag);
			if (!etag) throw new Error('Azure did not return the completed object ETag');
			if (
				parts.every(
					(part) => part.size !== undefined && atob(part.etag).startsWith(STAGED_BLOCK_PREFIX),
				)
			) {
				return {
					key,
					etag,
					size: parts.reduce((size, part) => size + part.size!, 0),
					uploaded: committed.lastModified ?? new Date(),
					httpMetadata: options?.httpMetadata,
					customMetadata: options?.customMetadata,
				};
			}
			const object = await this.head(key);
			if (object?.etag === etag) return object;
			throw new Error('Completed Azure object has been replaced');
		},
		// Azure expires uncommitted blocks. Deleting the blob here could destroy an existing object.
		abort: async () => {},
	};

	get(key: string): Promise<BucketObjectBody | null>;
	get(key: string, options?: BucketGetOptions): Promise<BucketGetResult>;
	async get(key: string, options?: BucketGetOptions): Promise<BucketGetResult> {
		try {
			const response = await this.client.getBlobClient(key).download(0, undefined, {
				conditions: options?.ifNoneMatch
					? { ifNoneMatch: conditionETag(options.ifNoneMatch) }
					: undefined,
			});
			const bodyBytes = await streamToBytes(response.readableStreamBody);
			let bodyText: string | undefined;
			const decode = () => (bodyText ??= new TextDecoder().decode(bodyBytes));
			return {
				key,
				etag: normalizeETag(response.etag),
				size: response.contentLength ?? bodyBytes.length,
				uploaded: response.lastModified ?? new Date(),
				httpMetadata: { contentType: response.contentType },
				customMetadata: response.metadata,
				text: async () => decode(),
				json: async () => parseBucketJson(decode()),
				bytes: async () => bodyBytes,
			};
		} catch (err) {
			if (isNotFound(err)) return null;
			if (options?.ifNoneMatch && statusCode(err) === 304) {
				return { key, etag: options.ifNoneMatch, notModified: true };
			}
			throw err;
		}
	}

	async getStream(key: string) {
		try {
			const response = await this.client.getBlobClient(key).download(0);
			const source = response.readableStreamBody;
			const size = response.contentLength;
			if (!source) return;
			const stream = source instanceof Readable ? source : Readable.from(source);
			if (size === undefined) {
				stream.destroy();
				return;
			}
			const body = Readable.toWeb(stream, { strategy: { highWaterMark: 1 } });
			if (!(body instanceof ReadableStream)) throw new TypeError('Expected a web stream');
			return {
				key,
				etag: normalizeETag(response.etag),
				size,
				uploaded: response.lastModified ?? new Date(),
				httpMetadata: { contentType: response.contentType },
				customMetadata: response.metadata,
				body: body.pipeThrough(exactByteCount(size)),
			};
		} catch (error) {
			if (isNotFound(error)) return null;
			throw error;
		}
	}

	async head(key: string): Promise<BucketObject | null> {
		try {
			const response = await this.client.getBlobClient(key).getProperties();
			return {
				key,
				etag: normalizeETag(response.etag),
				size: response.contentLength ?? 0,
				uploaded: response.lastModified ?? new Date(),
				httpMetadata: { contentType: response.contentType },
				customMetadata: response.metadata,
			};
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
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
		const conditions =
			options?.onlyIfEtagMatches !== undefined
				? { ifMatch: conditionETag(options.onlyIfEtagMatches) }
				: options?.onlyIfNotExists
					? { ifNoneMatch: '*' }
					: undefined;
		try {
			const response = await this.client.getBlockBlobClient(key).uploadData(bytes, {
				conditions,
				blobHTTPHeaders: options?.httpMetadata?.contentType
					? { blobContentType: options.httpMetadata.contentType }
					: undefined,
				metadata: options?.customMetadata,
			});
			return {
				key,
				etag: normalizeETag(response.etag),
				size: bytes.length,
				uploaded: response.lastModified ?? new Date(),
			};
		} catch (err) {
			if (options?.onlyIfNotExists && isAlreadyExists(err)) {
				throw new PreconditionFailedError(`Key "${key}" already exists`);
			}
			if (isPreconditionFailed(err)) {
				const message = options?.onlyIfNotExists
					? `Key "${key}" already exists`
					: options?.onlyIfEtagMatches !== undefined
						? `ETag mismatch for key "${key}"`
						: `Precondition not met for key "${key}"`;
				throw new PreconditionFailedError(message);
			}
			throw err;
		}
	}

	async delete(key: string | string[]): Promise<void> {
		const keys = Array.isArray(key) ? key : [key];
		const failures: unknown[] = [];
		for (let offset = 0; offset < keys.length; offset += 32) {
			const batch = keys.slice(offset, offset + 32);
			const results = await Promise.allSettled(
				batch.map((item) =>
					this.client.getBlobClient(item).deleteIfExists({ deleteSnapshots: 'include' }),
				),
			);
			for (const result of results) {
				if (result.status === 'rejected' && !isNotFound(result.reason)) {
					failures.push(result.reason);
				}
			}
		}
		if (failures.length > 0) {
			throw new AggregateError(failures, `Azure delete failed for ${failures.length} blob(s)`);
		}
	}

	async list(options?: BucketListOptions): Promise<BucketListResult> {
		assertValidBucketListLimit(options?.limit);
		const iterable = options?.delimiter
			? this.client.listBlobsByHierarchy(options.delimiter, { prefix: options.prefix })
			: this.client.listBlobsFlat({ prefix: options?.prefix });
		const binding = JSON.stringify([options?.prefix ?? '', options?.delimiter ?? '']);
		let after = options?.startAfter;
		let serviceCursor: string | undefined;
		let normalize = false;
		if (options?.cursor) {
			try {
				const token: unknown = JSON.parse(Buffer.from(options.cursor, 'base64url').toString());
				if (
					!Array.isArray(token) ||
					(token.length !== 2 && token.length !== 3) ||
					(token.length === 3 && token[2] !== null && typeof token[2] !== 'string') ||
					token[0] !== binding ||
					typeof token[1] !== 'string'
				)
					throw new Error('Invalid cursor');
				after = token[1];
				serviceCursor = typeof token[2] === 'string' ? token[2] : undefined;
				normalize = !serviceCursor;
			} catch {
				throw new Error('Invalid Azure storage cursor');
			}
		}
		const limit = options?.limit ?? 1000;
		type Entry = { key: string; object?: BucketObject };
		const pageEntries = (
			page: ContainerListBlobFlatSegmentResponse | ContainerListBlobHierarchySegmentResponse,
		): Entry[] => [
			...page.segment.blobItems.map((item) => ({ key: item.name, object: toBucketObject(item) })),
			...pagePrefixes(page).map((key) => ({ key })),
		];
		const select = (entries: Entry[]) =>
			entries
				.filter((entry) => after === undefined || compareBucketKeys(entry.key, after) > 0)
				.sort((a, b) => compareBucketKeys(a.key, b.key));
		const result = (entries: Entry[], cursor?: string): BucketListResult => ({
			objects: entries.flatMap((entry) => (entry.object ? [entry.object] : [])),
			delimitedPrefixes: entries.filter((entry) => !entry.object).map((entry) => entry.key),
			truncated: cursor !== undefined,
			cursor,
		});
		const encodeCursor = (key: string, continuation: string | null) =>
			Buffer.from(JSON.stringify([binding, key, continuation])).toString('base64url');

		if (!normalize) {
			for await (const page of iterable.byPage({
				continuationToken: serviceCursor,
				maxPageSize: limit,
			})) {
				const entries = pageEntries(page);
				// Supplementary characters can sort after BMP keys on later service pages.
				if (entries.some(({ key }) => /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(key))) {
					normalize = true;
					break;
				}
				const selected = select(entries);
				if (selected.length > 0 || !page.continuationToken)
					return result(
						selected,
						page.continuationToken
							? encodeCursor(selected.at(-1)!.key, page.continuationToken)
							: undefined,
					);
				serviceCursor = page.continuationToken;
			}
		}
		if (!normalize) return result([]);
		// Once native order diverges, subsequent logical pages must use the sorted
		// scan too: a native continuation could skip supplementary keys already read.
		let entries: Entry[] = [];
		for await (const page of iterable.byPage({
			continuationToken: serviceCursor,
			maxPageSize: 5000,
		})) {
			entries = select([...entries, ...pageEntries(page)]).slice(0, limit + 1);
		}
		const truncated = entries.length > limit;
		const selected = entries.slice(0, limit);
		return result(selected, truncated ? encodeCursor(selected.at(-1)!.key, null) : undefined);
	}

	async verifyConditionalWrites(): Promise<void> {
		const probeKey = `_system/.cas-probe-${randomUUID()}`;
		try {
			await this.put(probeKey, 'v1');
			let rejected = false;
			try {
				await this.put(probeKey, 'v2', { onlyIfEtagMatches: 'this-etag-is-wrong' });
			} catch (err) {
				if (!(err instanceof PreconditionFailedError)) throw err;
				rejected = true;
			}
			if (!rejected) {
				throw new Error(
					'Azure target does NOT enforce conditional writes (If-Match): a put with a wrong ETag was accepted. ' +
						'The catalog compare-and-swap protocol is unsafe on this store.',
				);
			}

			const seed = await this.put(probeKey, 'v3');
			const results = await Promise.allSettled(
				Array.from({ length: 8 }, (_, index) =>
					this.put(probeKey, `r${index}`, { onlyIfEtagMatches: seed.etag }),
				),
			);
			for (const result of results) {
				if (result.status === 'rejected' && !(result.reason instanceof PreconditionFailedError)) {
					throw result.reason;
				}
			}
			const winners = results.filter((result) => result.status === 'fulfilled').length;
			if (winners !== 1) {
				throw new Error(
					`Azure target does NOT apply conditional writes atomically: ${winners} concurrent If-Match puts ` +
						'from the same ETag were accepted (expected exactly 1). The catalog compare-and-swap protocol is unsafe on this store.',
				);
			}
		} finally {
			await this.delete(probeKey).catch(() => {});
		}
	}
}
