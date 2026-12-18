import { createServer, IncomingMessage } from 'node:http';
import type { RequestListener, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { S3Client } from '@aws-sdk/client-s3';
import type { GetObjectCommandOutput } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { S3Storage } from './index';
import type { S3StorageConfig } from './index';

const defaults = {
	bucket: 'test-bucket',
	region: 'us-east-1',
	forcePathStyle: true,
	credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
};
const shortTimeout = { ...defaults, requestTimeoutMs: 500 };

const timeoutError = { name: 'TimeoutError' };
const neverResolves = () => new Promise<never>(() => {});

async function expectLateBodyClosed(response: PromiseWithResolvers<object>) {
	const stream = new PassThrough();
	const consumed = new Promise<Uint8Array>((_resolve, reject) => stream.once('error', reject));
	const settled = expect(consumed).rejects.toMatchObject(timeoutError);
	response.resolve({
		ContentLength: 1,
		Body: Object.assign(stream, { transformToByteArray: () => consumed }),
	});
	await settled;
	expect(stream.destroyed).toBe(true);
}

function stallBody(response: ServerResponse, checksum = false) {
	if (checksum) response.setHeader('x-amz-checksum-crc32', 'AAAAAA==');
	response.writeHead(200, { 'Content-Length': '100' });
	response.write('x');
}

async function localBucket(handler: RequestListener, options: S3StorageConfig = shortTimeout) {
	const server = createServer(handler);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing server address');
	return new S3Storage({ ...options, endpoint: `http://127.0.0.1:${address.port}` });
}

function mockDownload(size: number, options: S3StorageConfig = defaults, headerDelayMs = 0) {
	const cancel = vi.fn();
	let source!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			source = controller;
		},
		cancel,
	});
	const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
		if (headerDelayMs) await new Promise((resolve) => setTimeout(resolve, headerDelayMs));
		return { ContentLength: size, Body: { transformToWebStream: () => body } };
	});
	const opening = new S3Storage(options).getStream('file');
	return { source, cancel, send, opening };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('S3 request deadlines', () => {
	it.each(['headers', 'body'])('bounds retries for stalled catalog %s', async (phase) => {
		vi.useFakeTimers();
		const send = vi
			.spyOn(S3Client.prototype, 'send')
			.mockImplementation(async () =>
				phase === 'headers'
					? neverResolves()
					: { ContentLength: 128, Body: { transformToByteArray: neverResolves } },
			);
		const pending = expect(
			new S3Storage(defaults).get('_system/catalog.json'),
		).rejects.toMatchObject(timeoutError);
		await vi.advanceTimersByTimeAsync(5_000);
		await pending;
		expect(send).toHaveBeenCalledTimes(2);
		for (const [, options] of send.mock.calls) {
			expect(options).toMatchObject({ abortSignal: { aborted: true } });
		}
		expect(vi.getTimerCount()).toBe(0);
	});

	it('preserves the conditional GET on retry and discards a late first response', async () => {
		vi.useFakeTimers();
		const late = Promise.withResolvers<object>();
		const send = vi
			.spyOn(S3Client.prototype, 'send')
			.mockImplementationOnce(() => late.promise)
			.mockRejectedValueOnce({ $metadata: { httpStatusCode: 304 } });
		const pending = new S3Storage(defaults).get('_system/catalog.json', { ifNoneMatch: 'current' });
		await vi.advanceTimersByTimeAsync(2_200);
		await expect(pending).resolves.toMatchObject({ notModified: true, etag: 'current' });
		expect(send).toHaveBeenCalledTimes(2);
		for (const [command] of send.mock.calls)
			expect(command.input).toMatchObject({ IfNoneMatch: '"current"' });
		await expectLateBodyClosed(late);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('does not start a retry when the remaining budget cannot cover backoff', async () => {
		vi.useFakeTimers();
		const failure = Object.assign(new Error('reset'), { code: 'ECONNRESET' });
		const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 480));
			throw failure;
		});
		const pending = expect(new S3Storage(shortTimeout).head('key')).rejects.toBe(failure);
		await vi.advanceTimersByTimeAsync(500);
		await pending;
		expect(send).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		{ code: 'RequestTimeout', retry: true },
		{ code: 'InvalidRequest', retry: false },
	])('handles HTTP 400 $code on a catalog GET', async ({ code, retry }) => {
		let reads = 0;
		const bucket = await localBucket((_request, response) => {
			if (++reads === 1) {
				response.writeHead(400, { 'Content-Type': 'application/xml' });
				response.end(`<Error><Code>${code}</Code></Error>`);
			} else {
				response.end('{}');
			}
		}, defaults);
		const pending = bucket.get('_system/catalog.json');
		if (retry) expect(await (await pending)!.text()).toBe('{}');
		else await expect(pending).rejects.toMatchObject({ name: code });
		expect(reads).toBe(retry ? 2 : 1);
	});

	it.each([400, 403, 412])('does not retry a permanent HTTP %i error', async (status) => {
		const failure = { $metadata: { httpStatusCode: status } };
		const send = vi.spyOn(S3Client.prototype, 'send').mockRejectedValue(failure);
		await expect(new S3Storage(defaults).list()).rejects.toBe(failure);
		expect(send).toHaveBeenCalledOnce();
	});

	it.each(['get', 'getStream'] as const)(
		'bounds %s header retries within one minute',
		async (method) => {
			vi.useFakeTimers();
			const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(neverResolves);
			const pending = expect(new S3Storage(defaults)[method]('data.bin')).rejects.toMatchObject(
				timeoutError,
			);
			await vi.advanceTimersByTimeAsync(59_999);
			expect(send).toHaveBeenCalledTimes(2);
			expect(send.mock.calls[1][1]).toMatchObject({ abortSignal: { aborted: false } });
			await vi.advanceTimersByTimeAsync(1);
			await pending;
			expect(send.mock.calls[1][1]).toMatchObject({ abortSignal: { aborted: true } });
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each([1, 3])(
		'rejects a buffered body of %i bytes for a two-byte file without restarting',
		async (length) => {
			const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
				ContentLength: 2,
				Body: { transformToByteArray: async () => new Uint8Array(length) },
			}));
			await expect(new S3Storage(defaults).get('file')).rejects.toThrow(/length/i);
			expect(send).toHaveBeenCalledOnce();
		},
	);

	it('aborts stalled metadata with no advertised size without replaying an unknown body', async () => {
		vi.useFakeTimers();
		const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
			Body: { transformToByteArray: neverResolves },
		}));
		const pending = expect(
			new S3Storage(defaults).get('_system/snapshots/a.json'),
		).rejects.toMatchObject(timeoutError);
		await vi.advanceTimersByTimeAsync(5_000);
		await pending;
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][1]).toMatchObject({ abortSignal: { aborted: true } });
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([1, 2])(
		'queues a second stream until cancellation (maxSockets=%i)',
		async (maxSockets) => {
			vi.useFakeTimers();
			const source = new PassThrough();
			const send = vi
				.spyOn(S3Client.prototype, 'send')
				.mockImplementationOnce(async () => ({ ContentLength: 2, Body: source }))
				.mockImplementationOnce(async () => ({
					ContentLength: 1,
					Body: { transformToWebStream: () => new Response('x').body },
				}));
			const bucket = new S3Storage({ ...shortTimeout, maxSockets });
			const first = await bucket.getStream('first');
			const reader = first!.body.getReader();
			const waiting = reader.read();
			source.write('a');
			await waiting;
			const next = bucket.getStream('next');
			await vi.advanceTimersByTimeAsync(1_000);
			expect(send).toHaveBeenCalledOnce();
			const inFlight = reader.read();
			await reader.cancel();
			await expect(inFlight).resolves.toMatchObject({ done: true });
			expect(await new Response((await next)!.body).text()).toBe('x');
			expect(send).toHaveBeenCalledTimes(2);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it('retries a transient list failure and preserves pagination', async () => {
		vi.useFakeTimers();
		const send = vi
			.spyOn(S3Client.prototype, 'send')
			.mockRejectedValueOnce({ $metadata: { httpStatusCode: 503 } })
			.mockImplementationOnce(async () => ({ Contents: [{ Key: 'next' }] }));
		const pending = new S3Storage(defaults).list({ cursor: 'page' });
		await vi.advanceTimersByTimeAsync(500);
		await expect(pending).resolves.toMatchObject({ objects: [{ key: 'next' }] });
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[1][0].input).toMatchObject({ ContinuationToken: 'page' });
	});

	it('starts each metadata deadline when a connection is available', async () => {
		vi.useFakeTimers();
		const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return {};
		});
		const bucket = new S3Storage({ ...defaults, maxSockets: 2 });
		const pending = Promise.all(
			Array.from({ length: 200 }, (_, index) => bucket.head(String(index))),
		);
		await vi.advanceTimersByTimeAsync(10_000);
		await expect(pending).resolves.toHaveLength(200);
		expect(send).toHaveBeenCalledTimes(200);
	});

	it('finishes a 5 GiB stream at 512 KiB/s without restarting', async () => {
		vi.useFakeTimers();
		const size = 5 * 1024 ** 3;
		const chunk = new Uint8Array(20 * 1024 ** 2);
		const { source, send, opening } = mockDownload(size);
		const reader = (await opening)!.body.getReader();
		for (let sent = 0; sent < size; sent += chunk.byteLength) {
			const pending = reader.read();
			await vi.advanceTimersByTimeAsync(40_000);
			source.enqueue(chunk);
			if (sent + chunk.byteLength === size) source.close();
			expect((await pending).value).toBe(chunk);
		}
		expect((await reader.read()).done).toBe(true);
		expect(send).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it('keeps a progressing stream alive and cancels only after a full idle interval', async () => {
		vi.useFakeTimers();
		const { source, send, cancel, opening } = mockDownload(5 * 1024 ** 3);
		const reader = (await opening)!.body.getReader();
		const chunk = new Uint8Array(1024 * 1024);
		for (let i = 0; i < 4; i++) {
			const pending = reader.read();
			await vi.advanceTimersByTimeAsync(40_000);
			source.enqueue(chunk);
			expect((await pending).value).toBe(chunk);
		}
		const stalled = expect(reader.read()).rejects.toMatchObject(timeoutError);
		await vi.advanceTimersByTimeAsync(59_999);
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await stalled;
		expect(cancel).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledOnce();
	});

	it.each(['_system/snapshots/large.json', 'workspace/data.json'])(
		'resets the buffered read timer for %s',
		async (key) => {
			vi.useFakeTimers();
			const source = new PassThrough();
			const chunk = Buffer.alloc(128 * 1024, 1);
			const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
				ContentLength: 3 * chunk.length,
				Body: Object.assign(source, {
					transformToByteArray: () =>
						new Promise<Uint8Array>((resolve, reject) => {
							const chunks: Uint8Array[] = [];
							source.on('data', (bytes: Uint8Array) => chunks.push(bytes));
							source.once('end', () => resolve(Buffer.concat(chunks)));
							source.once('error', reject);
						}),
				}),
			}));
			const pending = new S3Storage(defaults).get(key);
			for (let i = 0; i < 3; i++) {
				await vi.advanceTimersByTimeAsync(40_000);
				source.write(chunk);
			}
			source.end();
			await vi.advanceTimersByTimeAsync(0);
			expect(await (await pending)!.bytes()).toHaveLength(3 * chunk.length);
			expect(send).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each(['PUT', 'UploadPart'])(
		'aborts a stalled %s error body and releases the slot',
		async (operation) => {
			const original = IncomingMessage.prototype.setTimeout;
			const timeout = vi
				.spyOn(IncomingMessage.prototype, 'setTimeout')
				.mockImplementation(function (this: IncomingMessage, _ms, callback) {
					return original.call(this, 100, callback);
				});
			const disconnected = Promise.withResolvers<void>();
			let writes = 0;
			const bucket = await localBucket(
				(request, response) => {
					if (request.method === 'HEAD') {
						response.end();
						return;
					}
					writes++;
					request.socket.once('close', () => disconnected.resolve());
					request.resume();
					request.once('end', () => {
						response.writeHead(503, { 'Content-Type': 'application/xml' });
						response.write('<Error><Code>SlowDown</Code>');
					});
				},
				{ ...defaults, maxSockets: 1 },
			);
			const bytes = new Uint8Array(512 * 1024);
			const pending =
				operation === 'PUT'
					? bucket.put('file', bytes)
					: bucket.multipart.putPart('file', 'upload', 1, bytes);
			const next = bucket.head('next');
			await expect(pending).rejects.toMatchObject(timeoutError);
			await disconnected.promise;
			await expect(next).resolves.toMatchObject({ key: 'next' });
			expect(timeout).toHaveBeenCalledWith(60_000, expect.any(Function));
			expect(writes).toBe(1);
		},
	);

	it.each([
		[
			'conditional PUT',
			(bucket: S3Storage) => bucket.put('key', '{}', { onlyIfEtagMatches: 'old' }),
		],
		[
			'create-if-absent PUT',
			(bucket: S3Storage) => bucket.put('key', '{}', { onlyIfNotExists: true }),
		],
		[
			'multipart completion',
			(bucket: S3Storage) =>
				bucket.multipart.complete('key', 'upload', [{ partNumber: 1, etag: 'part' }]),
		],
	] as const)('does not replay a %s when its response is lost', async (_, write) => {
		let writes = 0;
		const bucket = await localBucket((request) => {
			writes++;
			request.resume();
			request.once('end', () => request.socket.destroy());
		}, defaults);
		await expect(write(bucket)).rejects.toMatchObject({ code: 'ECONNRESET' });
		expect(writes).toBe(1);
	});

	it.each(['get', 'getStream', 'head', 'put', 'delete', 'batchDelete', 'list'] as const)(
		'aborts a stalled %s request and allows a later request',
		async (operation) => {
			vi.useFakeTimers();
			const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(neverResolves);
			const bucket = new S3Storage(shortTimeout);
			const operations = {
				get: () => bucket.get('key'),
				getStream: () => bucket.getStream('key'),
				head: () => bucket.head('key'),
				put: () => bucket.put('key', 'value'),
				delete: () => bucket.delete('key'),
				batchDelete: () => bucket.delete(['key']),
				list: () => bucket.list(),
			};
			const rejected = expect(operations[operation]()).rejects.toMatchObject(timeoutError);
			await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs);
			await rejected;
			const options = send.mock.calls[0][1] as { abortSignal: AbortSignal };
			expect(options.abortSignal.aborted).toBe(true);
			send.mockImplementation(async () => ({}));
			await expect(bucket.head('key')).resolves.toMatchObject({ key: 'key' });
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each([
		{ action: 'cancel', checksum: true },
		{ action: 'cancel', checksum: false },
		{ action: 'timeout', checksum: true },
		{ action: 'timeout', checksum: false },
	])(
		'closes a streaming GET on $action and reuses the slot (checksum=$checksum)',
		async ({ action, checksum }) => {
			const disconnected = Promise.withResolvers<void>();
			const bucket = await localBucket(
				(request, response) => {
					if (request.url?.includes('/next')) {
						response.end('next');
						return;
					}
					request.socket.once('close', () => disconnected.resolve());
					stallBody(response, checksum);
				},
				{ ...shortTimeout, maxSockets: 1 },
			);
			const stream = await bucket.getStream('file');
			const reader = stream!.body.getReader();
			expect(new TextDecoder().decode((await reader.read()).value)).toBe('x');
			if (action === 'cancel') await reader.cancel();
			else await expect(reader.read()).rejects.toMatchObject(timeoutError);
			await disconnected.promise;
			const next = await bucket.getStream('next');
			expect(await new Response(next!.body).text()).toBe('next');
		},
	);

	it('delivers the full object when the client pauses longer than the S3 deadline', async () => {
		const bytes = Buffer.alloc(1024 * 1024, 42);
		const bucket = await localBucket((_request, response) => response.end(bytes));
		const stream = await bucket.getStream('file');
		const chunks: Uint8Array[] = [];
		for await (const chunk of stream!.body) {
			chunks.push(chunk);
			if (chunks.length === 1) await delay(shortTimeout.requestTimeoutMs + 100);
		}
		expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
	});

	it('charges opening and successive reads to one budget, excluding downstream pauses', async () => {
		vi.useFakeTimers();
		const { source, cancel, opening } = mockDownload(2, shortTimeout, 100);
		await vi.advanceTimersByTimeAsync(100);
		const reader = (await opening)!.body.getReader();
		const first = reader.read();
		await vi.advanceTimersByTimeAsync(200);
		source.enqueue(Uint8Array.of(1));
		expect((await first).value).toEqual(Uint8Array.of(1));
		await vi.advanceTimersByTimeAsync(1000);
		expect(cancel).not.toHaveBeenCalled();

		const stalled = expect(reader.read()).rejects.toMatchObject(timeoutError);
		await vi.advanceTimersByTimeAsync(199);
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(cancel).toHaveBeenCalledOnce();
		await stalled;
		expect(vi.getTimerCount()).toBe(0);
	});

	it('keeps the deadline active while consuming the body', async () => {
		vi.useFakeTimers();
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({
			Body: { transformToByteArray: neverResolves },
		}));
		const rejected = expect(new S3Storage(shortTimeout).get('key')).rejects.toMatchObject(
			timeoutError,
		);
		await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs);
		await rejected;
	});

	it('destroys a body returned after the request deadline', async () => {
		vi.useFakeTimers();
		const response = Promise.withResolvers<object>();
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(() => response.promise);
		const rejected = expect(new S3Storage(shortTimeout).get('key')).rejects.toMatchObject(
			timeoutError,
		);
		await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs);
		await rejected;
		await expectLateBodyClosed(response);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(['transport', 'body'] as const)(
		'preserves %s failures and clears the deadline',
		async (phase) => {
			vi.useFakeTimers();
			const failure = new Error('connection reset');
			const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
				if (phase === 'transport') throw failure;
				return {
					Body: {
						transformToByteArray: async () => {
							throw failure;
						},
					},
				};
			});
			await expect(new S3Storage(shortTimeout).get('key')).rejects.toBe(failure);
			const options = send.mock.calls[0][1] as { abortSignal: AbortSignal };
			await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs * 2);
			expect(options.abortSignal.aborted).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it.each(['resolve', 'reject'] as const)(
		'ignores a late %s after timeout without affecting the next request',
		async (outcome) => {
			vi.useFakeTimers();
			const old = Promise.withResolvers<object>();
			const next = Promise.withResolvers<object>();
			const send = vi
				.spyOn(S3Client.prototype, 'send')
				.mockImplementationOnce(() => old.promise)
				.mockImplementationOnce(() => next.promise);
			const bucket = new S3Storage(shortTimeout);
			const first = expect(bucket.head('old')).rejects.toMatchObject(timeoutError);
			await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs);
			await first;
			const pending = bucket.head('next');
			await vi.advanceTimersByTimeAsync(0);
			if (outcome === 'resolve') old.resolve({});
			else old.reject(new Error('late rejection'));
			await vi.advanceTimersByTimeAsync(0);
			const options = send.mock.calls[1][1] as { abortSignal: AbortSignal };
			expect(options.abortSignal.aborted).toBe(false);
			next.resolve({});
			await expect(pending).resolves.toMatchObject({ key: 'next' });
			await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs);
			expect(options.abortSignal.aborted).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it('gives the next wave its own deadline and stops scheduling after timeout', async () => {
		vi.useFakeTimers();
		let started = 0;
		const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(
			() =>
				new Promise((resolve) => {
					if (++started <= 4) setTimeout(() => resolve({}), 400);
				}),
		);
		const keys = Array.from({ length: 8001 }, (_, index) => `key-${index}`);
		const rejected = expect(new S3Storage(shortTimeout).delete(keys)).rejects.toMatchObject(
			timeoutError,
		);
		await vi.advanceTimersByTimeAsync(400);
		expect(send).toHaveBeenCalledTimes(8);
		await vi.advanceTimersByTimeAsync(shortTimeout.requestTimeoutMs - 1);
		const options = send.mock.calls[4][1] as { abortSignal: AbortSignal };
		expect(options.abortSignal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await rejected;
		expect(options.abortSignal.aborted).toBe(true);
		expect(send).toHaveBeenCalledTimes(8);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([false, true])('closes the transport when stalled after headers=%s', async (headers) => {
		const disconnected = Promise.withResolvers<void>();
		const bucket = await localBucket((request, response) => {
			request.socket.once('close', () => disconnected.resolve());
			if (headers) stallBody(response);
		});
		await expect(bucket.get('key')).rejects.toMatchObject(timeoutError);
		await disconnected.promise;
	});

	it('settles checksum body consumers when repeated reads time out', async () => {
		const consumers: Promise<Uint8Array>[] = [];
		const send = S3Client.prototype.send;
		vi.spyOn(S3Client.prototype, 'send').mockImplementation(async function (
			this: S3Client,
			...args
		) {
			const output = (await Reflect.apply(send, this, args)) as GetObjectCommandOutput;
			if (output.Body) {
				const transform = output.Body.transformToByteArray.bind(output.Body);
				output.Body.transformToByteArray = () => {
					const pending = transform();
					consumers.push(pending);
					return pending;
				};
			}
			return output;
		});
		const bucket = await localBucket((_request, response) => stallBody(response, true));
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(bucket.get('key')).rejects.toMatchObject(timeoutError);
			await expect(consumers[attempt]).rejects.toMatchObject(timeoutError);
		}
		expect(consumers).toHaveLength(3);
	});

	it.each([0, -1, 0.5, Number.NaN, Infinity, 2_147_483_648])(
		'rejects invalid timeout %s',
		(requestTimeoutMs) => {
			expect(() => new S3Storage({ ...shortTimeout, requestTimeoutMs })).toThrow(RangeError);
		},
	);
});
