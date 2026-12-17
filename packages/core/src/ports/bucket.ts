import { asRecord } from '../internal/validation';
import { checkedByteCount } from '../internal/byteCount';

export interface BucketObject {
	/** Metadata exposed by adapters that retain it; list results can omit these fields. */
	httpMetadata?: BucketPutOptions['httpMetadata'];
	customMetadata?: BucketPutOptions['customMetadata'];
	key: string;
	/**
	 * Non-empty tag that `get`, `head`, and `list` report identically for an unchanged
	 * object and that changes whenever the contents change (content-hash adapters keep
	 * it across identical rewrites). ETag-validated caches rely on it; an adapter that
	 * cannot supply one returns `''`, which disables caching.
	 */
	etag: string;
	size: number;
	uploaded: Date;
}

export interface BucketObjectBody extends BucketObject {
	text(): Promise<string>;
	json(): Promise<unknown>;
	/** Raw bytes of the object — required to round-trip binary files. */
	bytes(): Promise<Uint8Array>;
}

export function parseBucketJson(text: string): unknown {
	return JSON.parse(text);
}

export interface BucketGetOptions {
	/** Opaque ETag from a previous read of this key. Empty tags disable validation. */
	ifNoneMatch?: string;
}

export interface BucketNotModified {
	key: string;
	etag: string;
	notModified: true;
}

export type BucketGetResult = BucketObjectBody | BucketNotModified | null;

export function isNotModified(object: BucketGetResult): object is BucketNotModified {
	return object !== null && 'notModified' in object && object.notModified;
}

export interface BucketListResult {
	objects: BucketObject[];
	/** Whether more objects or delimited prefixes remain after this page. */
	truncated: boolean;
	/** Resume token, present if and only if `truncated` is true. */
	cursor?: string;
	/** Rolled-up prefixes count toward the page's `limit`. */
	delimitedPrefixes: string[];
}

export interface BucketListOptions {
	prefix?: string;
	delimiter?: string;
	/** Opaque resume token from a truncated result. Takes precedence over `startAfter`. */
	cursor?: string;
	/** Positive integer maximum for combined object and delimited-prefix entries in one page. */
	limit?: number;
	/** Exclusive lower bound on object keys. */
	startAfter?: string;
}

export function assertValidBucketListLimit(limit: number | undefined): void {
	if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
		throw new RangeError('Bucket list limit must be a positive integer');
	}
}

export interface BucketPutOptions {
	httpMetadata?: { contentType?: string };
	customMetadata?: Record<string, string>;
	/** Compare-and-swap: only write if the current ETag matches (If-Match). */
	onlyIfEtagMatches?: string;
	/**
	 * Create-if-absent: only write if the key does not exist (If-None-Match: *).
	 * On a losing race the adapter throws PreconditionFailedError.
	 *
	 * Mutually exclusive with `onlyIfEtagMatches`; adapters may treat both-set as
	 * an error.
	 */
	onlyIfNotExists?: boolean;
}

export interface BucketUploadPart {
	size?: number;
	partNumber: number;
	etag: string;
}

export type BucketMultipartOptions = Pick<BucketPutOptions, 'httpMetadata' | 'customMetadata'> & {
	onlyIfEtagMatches?: never;
	onlyIfNotExists?: never;
};

export interface BucketMultipart {
	/** Parts survive unrelated writes to the destination and can resume across requests/processes. */
	isolatedSessions?: true;
	create(key: string, options?: BucketMultipartOptions): Promise<{ uploadId: string }>;
	putPart(
		key: string,
		uploadId: string,
		partNumber: number,
		bytes: Uint8Array,
	): Promise<BucketUploadPart>;
	complete(key: string, uploadId: string, parts: BucketUploadPart[]): Promise<BucketObject>;
	abort(key: string, uploadId: string): Promise<void>;
}

export interface BucketObjectStream extends BucketObject {
	body: ReadableStream<Uint8Array>;
}

export function exactByteCount(size: number): TransformStream<Uint8Array, Uint8Array> {
	const count = checkedByteCount(size);
	return new TransformStream({
		transform(chunk, controller) {
			const ready = count.push(chunk);
			if (ready) controller.enqueue(ready);
		},
		flush(controller) {
			const last = count.finish();
			if (last) controller.enqueue(last);
		},
	});
}

/** One short-lived HTTPS request. Treat the URL and headers as secrets. */
export interface SignedObjectRequest {
	url: string;
	headers: Record<string, string>;
}

const transferReasons = [
	'command_start',
	'stdin',
	'stdin_timeout',
	'command',
	'source',
	'dns',
	'connect',
	'tls',
	'body',
	'response',
	'http',
	'receipt',
] as const;

// Never attach the originating exception: provider messages can include signed URLs.
export class DirectTransferError extends Error {
	override readonly name = 'DirectTransferError';
	readonly status?: number;
	readonly reason?: (typeof transferReasons)[number];

	constructor(
		readonly operation:
			| 'fingerprint'
			| 'create_multipart'
			| 'sign_upload'
			| 'upload_part'
			| 'list_parts'
			| 'controller_upload'
			| 'verify_part'
			| 'missing_checksum'
			| 'checksum_mismatch'
			| 'complete_multipart'
			| 'sign_download'
			| 'download',
		status?: unknown,
		readonly abortFailed = false,
		reason?: unknown,
	) {
		super(`Direct transfer failed: ${operation}`);
		if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status < 600)
			this.status = status;
		if (status === undefined || this.status !== undefined)
			this.reason = transferReasons.find((value) => value === reason);
	}
}

export async function sandboxTransfer<T>(
	operation: 'fingerprint' | 'upload_part' | 'download',
	run: () => Promise<T>,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		const failure = asRecord(error);
		throw new DirectTransferError(
			operation,
			failure?.status,
			failure?.abortFailed === true,
			failure?.reason,
		);
	}
}

export interface DirectTransfers {
	download(key: string, etag: string): Promise<SignedObjectRequest>;
	/** Stage one part and verify its size and SHA-256 before conditional publication.
	 * An absent ETag means create only. Rejecting send must discard the upload.
	 */
	upload(
		key: string,
		size: number,
		sha256: string,
		etag: string | undefined,
		send: (request: SignedObjectRequest) => Promise<void>,
		// Optional version-pinned reread after an aborted direct transfer.
		// Verify the entire fingerprint again before publishing a new upload.
		readParts?: () => AsyncIterable<Uint8Array>,
	): Promise<BucketObject>;
}

export interface Bucket {
	directTransfers?: DirectTransfers;
	multipart?: BucketMultipart;
	/**
	 * Consume or cancel the returned body. Null means missing, undefined requests a
	 * buffered fallback when the provider cannot supply an exact length.
	 */
	getStream?(key: string): Promise<BucketObjectStream | null | undefined>;
	/**
	 * Consumes chunks incrementally and publishes only after the entire body succeeds.
	 * `size` is the exact byte count; reject shorter or longer streams without publishing.
	 */
	putStream?(
		key: string,
		chunks: AsyncIterable<Uint8Array>,
		size: number,
		options?: BucketPutOptions,
	): Promise<BucketObject>;

	get(key: string): Promise<BucketObjectBody | null>;
	get(key: string, options?: BucketGetOptions): Promise<BucketGetResult>;
	head(key: string): Promise<BucketObject | null>;
	put(key: string, value: string | Uint8Array, options?: BucketPutOptions): Promise<BucketObject>;
	delete(key: string | string[]): Promise<void>;
	list(options?: BucketListOptions): Promise<BucketListResult>;
}

const encoder = new TextEncoder();
const surrogate = /[\uD800-\uDFFF]/;
export function compareBucketKeys(a: string, b: string): number {
	// UTF-16 and UTF-8 sort identically for strings without surrogate code units.
	if (a === b) return 0;
	if (!surrogate.test(a) && !surrogate.test(b)) return a < b ? -1 : 1;
	const x = encoder.encode(a);
	const y = encoder.encode(b);
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		if (x[i] !== y[i]) return x[i] - y[i];
	}
	return x.length - y.length;
}

export function bucketMetadataFingerprint(
	object: Pick<BucketObject, 'httpMetadata' | 'customMetadata'>,
): string {
	return JSON.stringify([
		object.httpMetadata?.contentType ?? null,
		Object.entries(object.customMetadata ?? {}).sort(([left], [right]) =>
			compareBucketKeys(left, right),
		),
	]);
}
