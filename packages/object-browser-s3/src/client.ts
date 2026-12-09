import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import type {
	ServiceInputTypes,
	ServiceOutputTypes,
	S3ClientResolvedConfig,
} from '@aws-sdk/client-s3';
import type { Command } from '@smithy/types';

import type {
	ObjectBrowseContext,
	S3ObjectStoreSource,
} from '@marimo-hub/core/ports/object-browser';
import { ObjectBrowseError } from '@marimo-hub/core/ports/object-browser';
import {
	assertPermittedHost,
	createGuardedLookup,
	DEFAULT_OBJECT_BROWSER_LIMITS,
	isAbortError,
} from '@marimo-hub/object-browser-commons';

export { createGuardedLookup } from '@marimo-hub/object-browser-commons';
import type { GuardedHostResolver } from '@marimo-hub/object-browser-commons';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { NodeHttpHandlerOptions } from '@smithy/node-http-handler';

export type { GuardedHostResolver, PinnedAddress } from '@marimo-hub/object-browser-commons';

export type S3Command<I extends ServiceInputTypes, O extends ServiceOutputTypes> = Command<
	ServiceInputTypes,
	I,
	ServiceOutputTypes,
	O,
	S3ClientResolvedConfig
>;

export interface S3ClientLike {
	send<I extends ServiceInputTypes, O extends ServiceOutputTypes>(
		command: S3Command<I, O>,
		options?: { abortSignal?: AbortSignal },
	): Promise<O>;
	destroy(): void;
}

export type S3ClientFactory = (
	source: S3ObjectStoreSource,
	context: ObjectBrowseContext,
) => S3ClientLike;

export function createS3ClientFactory(options: {
	resolveHost: GuardedHostResolver;
	connectionTimeoutMs?: number;
	requestTimeoutMs?: number;
	maxAttempts?: number;
	metadataMaxResponseBytes?: number;
	listMaxResponseBytes?: number;
}): S3ClientFactory {
	return (source, context) => {
		const lookup = createGuardedLookup(options.resolveHost, context.signal);
		const requestHandler = new MetadataCappedNodeHttpHandler(
			options.metadataMaxResponseBytes ?? DEFAULT_OBJECT_BROWSER_LIMITS.metadataMaxResponseBytes,
			options.listMaxResponseBytes ?? DEFAULT_OBJECT_BROWSER_LIMITS.listMaxResponseBytes,
			{
				httpAgent: new HttpAgent({ lookup }),
				httpsAgent: new HttpsAgent({ lookup }),
				...enforcedTimeouts(options),
			},
		);
		const credentials = credentialsFor(source, context);
		const client = new S3Client({
			region: source.region ?? context.federation?.storage.region ?? 'us-east-1',
			endpoint: source.endpoint,
			forcePathStyle: source.path_style,
			maxAttempts: options.maxAttempts ?? 3,
			requestHandler,
			...(source.auth.method === 'anonymous'
				? {
						credentials: { accessKeyId: 'anonymous', secretAccessKey: 'anonymous' },
						signer: {
							async sign(request) {
								return request;
							},
						},
					}
				: credentials
					? { credentials }
					: {}),
		});
		const endpointAllowed = guardEndpoint(source.endpoint, options.resolveHost, context.signal);
		return {
			send: async (command, sendOptions) => {
				await endpointAllowed;
				return client.send(command, sendOptions);
			},
			destroy: () => client.destroy(),
		};
	};
}

class MetadataCappedNodeHttpHandler extends NodeHttpHandler {
	constructor(
		private readonly metadataMaxBytes: number,
		private readonly listMaxBytes: number,
		options: NodeHttpHandlerOptions,
	) {
		super(options);
	}

	override async handle(
		request: Parameters<NodeHttpHandler['handle']>[0],
		options?: Parameters<NodeHttpHandler['handle']>[1],
	) {
		const result = await super.handle(request, options);
		const maxBytes = s3ResponseLimit(request, this.metadataMaxBytes, this.listMaxBytes);
		if (maxBytes !== undefined) {
			const declaredBytes = Number(result.response.headers['content-length']);
			if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
				const body: unknown = result.response.body;
				if (isDestroyable(body)) body.destroy();
				throw responseTooLarge();
			}
			result.response.body = boundedResponseBody(result.response.body, maxBytes);
		}
		return result;
	}
}

export function s3ResponseLimit(
	request: Parameters<NodeHttpHandler['handle']>[0],
	metadataMaxBytes: number,
	listMaxBytes: number,
): number | undefined {
	if (request.method !== 'GET') return undefined;
	const query = request.query ?? {};
	if (
		query['x-id'] === 'ListBuckets' ||
		Object.hasOwn(query, 'list-type') ||
		Object.hasOwn(query, 'versions')
	) {
		return listMaxBytes;
	}
	return Object.hasOwn(query, 'tagging') ? metadataMaxBytes : undefined;
}

function isDestroyable(body: unknown): body is { destroy(): void } {
	return (
		typeof body === 'object' &&
		body !== null &&
		'destroy' in body &&
		typeof body.destroy === 'function'
	);
}

function isPipeable(body: unknown): body is Pick<NodeJS.ReadableStream, 'pipe'> {
	return (
		typeof body === 'object' && body !== null && 'pipe' in body && typeof body.pipe === 'function'
	);
}

function boundedResponseBody(body: unknown, maxBytes: number): unknown {
	if (body === undefined || body === null) return body;
	if (typeof body === 'string') {
		if (Buffer.byteLength(body) > maxBytes) throw responseTooLarge();
		return body;
	}
	if (body instanceof Uint8Array) {
		if (body.byteLength > maxBytes) throw responseTooLarge();
		return body;
	}
	if (body instanceof ArrayBuffer) {
		if (body.byteLength > maxBytes) throw responseTooLarge();
		return body;
	}
	if (body instanceof ReadableStream) {
		let seen = 0;
		return body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					seen += chunk.byteLength;
					if (seen > maxBytes) throw responseTooLarge();
					controller.enqueue(chunk);
				},
			}),
		);
	}
	if (isPipeable(body)) return body.pipe(new BoundedMetadataTransform(maxBytes));
	return body;
}

class BoundedMetadataTransform extends Transform {
	private seen = 0;

	constructor(private readonly maxBytes: number) {
		super();
	}

	_transform(chunk: Buffer | string, encoding: BufferEncoding, callback: TransformCallback): void {
		this.seen += typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding) : chunk.byteLength;
		if (this.seen > this.maxBytes) callback(responseTooLarge());
		else callback(null, chunk);
	}
}

function responseTooLarge(): ObjectBrowseError {
	return new ObjectBrowseError('unavailable', 'The object-store response was too large.');
}

/**
 * The pinned `lookup` is skipped for IP-literal endpoints, so a custom endpoint
 * could otherwise reach any address. Checked once per client, awaited by every
 * command so no request path can skip it.
 */
function guardEndpoint(
	endpoint: string | undefined,
	resolveHost: GuardedHostResolver,
	signal?: AbortSignal,
): Promise<void> {
	if (!endpoint) return Promise.resolve();
	let hostname: string;
	try {
		hostname = new URL(endpoint).hostname;
	} catch {
		return rejected('The object-store endpoint is invalid.');
	}
	const guard = assertPermittedHost(hostname, resolveHost, signal).catch((error: unknown) => {
		if (isAbortError(error) || signal?.aborted) {
			throw new ObjectBrowseError('aborted', 'The request was canceled.');
		}
		throw new ObjectBrowseError(
			'access_denied',
			'The object-store endpoint is not permitted from this deployment.',
		);
	});
	// The first command may be issued well after the check settles.
	guard.catch(() => {});
	return guard;
}

function rejected(message: string): Promise<never> {
	const failure = Promise.reject(new ObjectBrowseError('access_denied', message));
	failure.catch(() => {});
	return failure;
}

export function enforcedTimeouts(options: {
	connectionTimeoutMs?: number;
	requestTimeoutMs?: number;
}) {
	return {
		connectionTimeout: options.connectionTimeoutMs ?? 10_000,
		requestTimeout: options.requestTimeoutMs ?? 30_000,
		throwOnRequestTimeout: true,
	} as const;
}

export function credentialsFor(source: S3ObjectStoreSource, context: ObjectBrowseContext) {
	if (source.auth.method === 'static') {
		return {
			accessKeyId: source.auth.access_key_id,
			secretAccessKey: source.auth.secret_access_key,
			sessionToken: source.auth.session_token,
		};
	}
	if (source.auth.method === 'anonymous') return;
	if (context.federation?.provider === 's3') {
		if (!endpointsMatch(source.endpoint, context.federation.storage.endpoint)) {
			throw new ObjectBrowseError(
				'access_denied',
				'Federated credentials are not valid for this object-store endpoint.',
			);
		}
		return {
			accessKeyId: context.federation.credentials.accessKeyId,
			secretAccessKey: context.federation.credentials.secretAccessKey,
			sessionToken: context.federation.credentials.sessionToken,
		};
	}
	if (!context.allow_server_ambient.s3) {
		throw new ObjectBrowseError(
			'access_denied',
			'Ambient object-store access is not enabled for this integration.',
		);
	}
	return;
}

export function endpointsMatch(left: string | undefined, right: string | undefined): boolean {
	if (left === undefined || right === undefined) return left === right;
	try {
		return new URL(left).origin === new URL(right).origin;
	} catch {
		return false;
	}
}
