import { compareBucketKeys } from '@marimo-hub/core/ports/bucket';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PreconditionFailedError } from '@marimo-hub/core/errors';

const joseMock = vi.hoisted(() => ({
	importPKCS8: vi.fn(),
	sign: vi.fn(),
}));

vi.mock('jose', () => ({
	importPKCS8: joseMock.importPKCS8,
	SignJWT: class MockSignJWT {
		constructor(private readonly payload: unknown) {}

		setProtectedHeader(): this {
			return this;
		}

		setIssuer(): this {
			return this;
		}

		setSubject(): this {
			return this;
		}

		setAudience(): this {
			return this;
		}

		setIssuedAt(): this {
			return this;
		}

		setExpirationTime(): this {
			return this;
		}

		sign(key: unknown): Promise<string> {
			return joseMock.sign({ key, payload: this.payload });
		}
	},
}));

import { bucketContract } from '@marimo-hub/core/testing/contract';
import { GcsStorage, generationParam } from './index';

beforeEach(() => {
	joseMock.importPKCS8.mockReset().mockResolvedValue('mock-private-key');
	joseMock.sign.mockReset().mockResolvedValue('signed-assertion');
});

describe('generationParam', () => {
	it('passes through a numeric generation', () => {
		expect(generationParam('1680000000000000')).toBe('1680000000000000');
	});
	it('coerces a non-numeric (bogus) etag to "1" so it deterministically mismatches', () => {
		expect(generationParam('definitely-not-the-etag')).toBe('1');
		expect(generationParam('')).toBe('1');
	});
});

/**
 * Hermetic contract run: an in-memory `fetch` that speaks just enough of the GCS
 * JSON API (media + multipart upload with `ifGenerationMatch`, media/metadata get,
 * delete, list) to exercise the adapter against the SHARED bucket contract —
 * including the CAS-under-contention cases. The handler does its read-compare-write
 * with NO `await`, so JS run-to-completion makes each request atomic (exactly one
 * concurrent CAS winner), which is what those contract tests assert.
 */
function makeFakeGcsFetch(): typeof fetch {
	const store = new Map<
		string,
		{
			content: Uint8Array;
			generation: number;
			updated: string;
			contentType?: string;
			metadata?: Record<string, string>;
		}
	>();
	let genCounter = 1000;

	// Locate a byte subsequence (used to carve the media part out of a multipart body).
	const indexOfBytes = (hay: Uint8Array, needle: Uint8Array, from = 0): number => {
		outer: for (let i = from; i <= hay.length - needle.length; i++) {
			for (let j = 0; j < needle.length; j++) {
				if (hay[i + j] !== needle[j]) continue outer;
			}
			return i;
		}
		return -1;
	};

	return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(typeof input === 'string' ? input : input.toString());
		const method = (init?.method ?? 'GET').toUpperCase();
		const q = url.searchParams;
		const isUpload = url.pathname.startsWith('/upload/');
		const oIndex = url.pathname.indexOf('/o/');
		const key = oIndex !== -1 ? decodeURIComponent(url.pathname.slice(oIndex + 3)) : undefined;
		const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
			Response.json(body, {
				status,
				headers: { 'content-type': 'application/json', ...headers },
			});
		// The adapter sends bodies as raw bytes (string or Uint8Array). Normalize.
		const bodyBytes = (): Uint8Array => {
			const b = init?.body;
			if (b instanceof Uint8Array) return b;
			if (typeof b === 'string') return new TextEncoder().encode(b);
			return new Uint8Array(0);
		};
		if (url.pathname === '/upload/session' && method === 'DELETE')
			return new Response(null, { status: 204 });

		// Upload (media or multipart): POST /upload/.../o?name=KEY[&ifGenerationMatch=G]
		if (isUpload && method === 'POST') {
			const name = q.get('name')!;
			const cond = q.get('ifGenerationMatch');
			const existing = store.get(name);
			if (cond !== null) {
				const want = Number(cond);
				const have = existing?.generation ?? 0;
				if (want !== have) return new Response('precondition failed', { status: 412 });
			}
			if (q.get('uploadType') === 'resumable')
				return new Response(null, {
					headers: { location: `${url.origin}/upload/session` },
				});
			// Extract the body (multipart wraps the media between the second blank line
			// and the closing boundary; media is the raw body) — all at the byte level
			// so binary payloads survive.
			let content = bodyBytes();
			let metadata: { contentType?: string; metadata?: Record<string, string> } = {
				contentType: new Headers(init?.headers).get('content-type') ?? undefined,
			};
			if (q.get('uploadType') === 'multipart') {
				const sep = new TextEncoder().encode('\r\n\r\n');
				const first = indexOfBytes(content, sep);
				const jsonEnd = indexOfBytes(
					content,
					new TextEncoder().encode('\r\n--'),
					first + sep.length,
				);
				metadata = JSON.parse(
					new TextDecoder().decode(content.subarray(first + sep.length, jsonEnd)),
				) as typeof metadata;
				const second = first >= 0 ? indexOfBytes(content, sep, first + sep.length) : -1;
				if (second >= 0) {
					let media = content.subarray(second + sep.length);
					// Drop the trailing `\r\n--<boundary>--`.
					const closing = new TextEncoder().encode('\r\n--');
					const closeIdx = indexOfBytes(media, closing);
					if (closeIdx >= 0) media = media.subarray(0, closeIdx);
					content = new Uint8Array(media);
				}
			}
			const generation = ++genCounter;
			const updated = new Date(generation).toISOString();
			store.set(name, { content, generation, updated, ...metadata });
			return json({ name, generation: String(generation), size: String(content.length), updated });
		}

		// List: GET /storage/v1/b/BUCKET/o?prefix=&delimiter=
		if (method === 'GET' && oIndex === -1 && url.pathname.endsWith('/o')) {
			const prefix = q.get('prefix') ?? '';
			const delimiter = q.get('delimiter');
			const limit = Number(q.get('maxResults') ?? 1000);
			const cursor = q.get('pageToken');
			const startOffset = q.get('startOffset');
			const prefixes = new Set<string>();
			const items: { name: string; generation: string; size: string; updated: string }[] = [];
			let emitted = 0;
			let lastConsumed: string | undefined;
			let truncated = false;
			for (const [name, value] of [...store.entries()].sort(([left], [right]) =>
				compareBucketKeys(left, right),
			)) {
				if (!name.startsWith(prefix) || (cursor && compareBucketKeys(name, cursor) <= 0)) continue;
				if (!cursor && startOffset && compareBucketKeys(name, startOffset) < 0) continue;
				if (delimiter) {
					const rest = name.slice(prefix.length);
					const index = rest.indexOf(delimiter);
					if (index !== -1) {
						const delimitedPrefix = prefix + rest.slice(0, index + delimiter.length);
						if (prefixes.has(delimitedPrefix)) {
							lastConsumed = name;
							continue;
						}
						if (emitted === limit) {
							truncated = true;
							break;
						}
						prefixes.add(delimitedPrefix);
						emitted++;
						lastConsumed = name;
						continue;
					}
				}
				if (emitted === limit) {
					truncated = true;
					break;
				}
				items.push({
					name,
					generation: String(value.generation),
					size: String(value.content.length),
					updated: value.updated,
				});
				emitted++;
				lastConsumed = name;
			}
			return json({
				items,
				prefixes: [...prefixes],
				...(truncated ? { nextPageToken: lastConsumed } : {}),
			});
		}

		if (key === undefined) return new Response('not found', { status: 404 });
		const obj = store.get(key);

		if (method === 'GET') {
			if (!obj) return new Response('not found', { status: 404 });
			if (q.get('ifGenerationNotMatch') === String(obj.generation))
				return new Response(null, { status: 304 });
			if (q.get('alt') === 'media') {
				return new Response(new Uint8Array(obj.content), {
					status: 200,
					headers: {
						'x-goog-generation': String(obj.generation),
						'content-length': String(obj.content.length),
						'last-modified': new Date(obj.updated).toUTCString(),
					},
				});
			}
			return json({
				generation: String(obj.generation),
				size: String(obj.content.length),
				updated: obj.updated,
				contentType: obj.contentType,
				metadata: obj.metadata,
			});
		}

		if (method === 'DELETE') {
			if (!obj) return new Response('not found', { status: 404 });
			if (q.has('ifGenerationMatch') && q.get('ifGenerationMatch') !== String(obj.generation))
				return new Response(null, { status: 412 });
			store.delete(key);
			return new Response(null, { status: 204 });
		}

		return new Response('unhandled', { status: 500 });
	};
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
	return new Headers(headers).get(name);
}

bucketContract(
	'GcsStorage (in-memory fetch)',
	() => new GcsStorage({ bucket: 'test', fetchImpl: makeFakeGcsFetch() }),
	{ metadata: true },
);

describe('GcsStorage auth and request mapping', () => {
	it('sends a bearer token when accessToken is configured', async () => {
		const calls: RequestInit[] = [];
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			calls.push(init ?? {});
			return json({ items: [] });
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 'static-token', fetchImpl });

		await bucket.list();

		expect(headerValue(calls[0]?.headers, 'authorization')).toBe('Bearer static-token');
	});

	it('honors getToken rotation without falling back to the static token', async () => {
		const calls: RequestInit[] = [];
		const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			calls.push(init ?? {});
			return json({ items: [] });
		});
		const getToken = vi
			.fn(async (): Promise<string | undefined> => undefined)
			.mockResolvedValueOnce('first')
			.mockResolvedValueOnce('rotated');
		const bucket = new GcsStorage({
			bucket: 'test',
			accessToken: 'static-token',
			getToken,
			fetchImpl,
		});

		await bucket.list();
		await bucket.list();
		await bucket.list();

		expect(calls.map((r) => headerValue(r.headers, 'authorization'))).toEqual([
			'Bearer first',
			'Bearer rotated',
			null,
		]);
	});

	it('throws early for malformed service account configuration', () => {
		expect(() => new GcsStorage({ bucket: 'test', serviceAccountKey: '{not-json' })).toThrow();
		expect(
			() =>
				new GcsStorage({
					bucket: 'test',
					serviceAccountKey: JSON.stringify({ client_email: 'x' }),
				}),
		).toThrow(/Invalid GCS service account key/);
	});

	it('shares one service-account token exchange per refresh window', async () => {
		using now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		const tokenRequests: RequestInit[] = [];
		const storageRequests: RequestInit[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url === 'https://auth.example/token') {
				tokenRequests.push(init ?? {});
				return json({ access_token: `token-${tokenRequests.length}`, expires_in: 3600 });
			}
			storageRequests.push(init ?? {});
			return json({ items: [] });
		});
		const bucket = new GcsStorage({
			bucket: 'test',
			serviceAccountKey: {
				client_email: 'sa@example.com',
				private_key: 'line1\\nline2',
				token_uri: 'https://auth.example/token',
			},
			fetchImpl,
		});

		await Promise.all([bucket.list(), bucket.list()]);
		now.mockReturnValue(Date.now() + (3600 - 60) * 1000 - 1);
		await bucket.list();

		expect(joseMock.importPKCS8).toHaveBeenCalledExactlyOnceWith('line1\nline2', 'RS256');
		expect(joseMock.sign).toHaveBeenCalledOnce();
		expect(tokenRequests).toHaveLength(1);
		expect(headerValue(tokenRequests[0]?.headers, 'content-type')).toBe(
			'application/x-www-form-urlencoded',
		);
		expect(String(tokenRequests[0]?.body)).toContain('assertion=signed-assertion');
		now.mockReturnValue(Date.now() + 1);
		await Promise.all([bucket.list(), bucket.list()]);
		expect(tokenRequests).toHaveLength(2);
		expect(storageRequests.map((r) => headerValue(r.headers, 'authorization'))).toEqual([
			'Bearer token-1',
			'Bearer token-1',
			'Bearer token-1',
			'Bearer token-2',
			'Bearer token-2',
		]);
	});

	it('allows retry after a failed service-account token exchange', async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
			String(input) === 'https://auth.example/token'
				? new Response('bad credentials', { status: 400 })
				: json({ items: [] }),
		);
		const bucket = new GcsStorage({
			bucket: 'test',
			serviceAccountKey: {
				client_email: 'sa@example.com',
				private_key: 'key',
				token_uri: 'https://auth.example/token',
			},
			fetchImpl,
		});

		await expect(bucket.list()).rejects.toThrow(/GCS token exchange failed: 400 bad credentials/);
		fetchImpl.mockResolvedValueOnce(json({ access_token: 'retry', expires_in: 3600 }));
		await expect(bucket.list()).resolves.toMatchObject({ objects: [] });
	});

	it('rejects a malformed service-account token response', async () => {
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) =>
			String(input) === 'https://auth.example/token'
				? json({ expires_in: 3600 })
				: json({ items: [] }),
		);
		const bucket = new GcsStorage({
			bucket: 'test',
			serviceAccountKey: {
				client_email: 'sa@example.com',
				private_key: 'key',
				token_uri: 'https://auth.example/token',
			},
			fetchImpl,
		});

		await expect(bucket.list()).rejects.toThrow(/malformed response/);
	});

	it('uses multipart upload when custom metadata is present', async () => {
		let uploadUrl: URL | undefined;
		let uploadInit: RequestInit | undefined;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			uploadUrl = new URL(String(input));
			uploadInit = init;
			return json({
				name: 'notebook.py',
				generation: '123',
				size: '8',
				updated: '2025-03-05T14:00:00.000Z',
			});
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });

		const result = await bucket.put('notebook.py', 'print(1)', {
			httpMetadata: { contentType: 'text/x-python' },
			customMetadata: { source: 'git', revision: 'abc123' },
		});

		expect(result.etag).toBe('123');
		expect(uploadUrl?.pathname).toBe('/upload/storage/v1/b/test/o');
		expect(uploadUrl?.searchParams.get('name')).toBe('notebook.py');
		expect(uploadUrl?.searchParams.get('uploadType')).toBe('multipart');
		expect(headerValue(uploadInit?.headers, 'content-type')).toContain('multipart/related');
		const bodyText = new TextDecoder().decode(uploadInit?.body as Uint8Array);
		expect(bodyText).toContain('"metadata":{"source":"git","revision":"abc123"}');
		expect(bodyText).toContain('Content-Type: text/x-python');
		expect(bodyText).toContain('print(1)');
	});

	it.each([
		{ generation: undefined, ifNoneMatch: undefined },
		{ generation: '', ifNoneMatch: undefined },
		{ generation: undefined, ifNoneMatch: '123' },
		{ generation: '', ifNoneMatch: '123' },
	])('rejects a media body without a CAS token ($generation, $ifNoneMatch)', async (test) => {
		const urls: URL[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			urls.push(url);
			if (url.searchParams.get('alt') === 'media') {
				return new Response('payload', {
					status: 200,
					headers: test.generation === undefined ? {} : { 'x-goog-generation': test.generation },
				});
			}
			return json({ generation: '456', size: '7' });
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });

		await expect(bucket.get('dir/notebook.py', { ifNoneMatch: test.ifNoneMatch })).rejects.toThrow(
			'GCS get failed for "dir/notebook.py": missing x-goog-generation header',
		);
		expect(urls).toHaveLength(1);
		expect(urls[0].searchParams.get('alt')).toBe('media');
		expect(urls[0].searchParams.get('ifGenerationNotMatch')).toBe(test.ifNoneMatch ?? null);
	});

	it('maps list pagination and delimiter parameters', async () => {
		let seenUrl: URL | undefined;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			seenUrl = new URL(String(input));
			return json({
				items: [
					{
						name: 'runs/a.py',
						generation: '101',
						size: '9',
						updated: '2025-03-05T14:00:00.000Z',
					},
					{ generation: 'ignored' },
				],
				prefixes: ['runs/sub/'],
				nextPageToken: 'next-page',
			});
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });

		const result = await bucket.list({
			prefix: 'runs/',
			delimiter: '/',
			limit: 25,
			cursor: 'cursor-1',
			startAfter: 'runs/a.ipynb',
		});

		expect(seenUrl?.searchParams.get('prefix')).toBe('runs/');
		expect(seenUrl?.searchParams.get('delimiter')).toBe('/');
		expect(seenUrl?.searchParams.get('maxResults')).toBe('25');
		expect(seenUrl?.searchParams.get('pageToken')).toBe('cursor-1');
		expect(seenUrl?.searchParams.get('startOffset')).toBeNull();
		expect(result).toMatchObject({
			objects: [{ key: 'runs/a.py', etag: '101', size: 9 }],
			truncated: true,
			cursor: 'next-page',
			delimitedPrefixes: ['runs/sub/'],
		});
	});

	it('preserves a recreated generation after losing a successful delete response', async () => {
		const transport = makeFakeGcsFetch();
		const writer = new GcsStorage({ bucket: 'test', fetchImpl: transport });
		await writer.put('data', 'old');
		let responseLost = false;
		const bucket = new GcsStorage({
			bucket: 'test',
			fetchImpl: async (input, init) => {
				const response = await transport(input, init);
				if (init?.method === 'DELETE' && response.ok && !responseLost) {
					responseLost = true;
					await writer.put('data', 'replacement', { onlyIfNotExists: true });
					throw new TypeError('Connection closed before the response arrived');
				}
				return response;
			},
		});

		await Promise.allSettled([bucket.delete('data')]);
		expect(responseLost).toBe(true);
		expect(await (await writer.get('data'))?.text()).toBe('replacement');
	});

	it('treats delete 404s as success across batches', async () => {
		const deletes: string[] = [];
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === 'DELETE') {
				deletes.push(new URL(String(input)).pathname);
				return new Response('not found', { status: 404 });
			}
			return json({});
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });

		await expect(
			bucket.delete(Array.from({ length: 101 }, (_, i) => `k-${i}`)),
		).resolves.toBeUndefined();

		expect(deletes).toHaveLength(101);
		expect(deletes[0]).toBe('/storage/v1/b/test/o/k-0');
		expect(deletes[100]).toBe('/storage/v1/b/test/o/k-100');
	});
});

describe('GcsStorage error propagation and edge cases', () => {
	it('paginates mixed-case and punctuation keys without duplicates or gaps', async () => {
		const bucket = new GcsStorage({ bucket: 'test', fetchImpl: makeFakeGcsFetch() });
		const keys = ['order/a', 'order/A', 'order/_', 'order/-'];
		for (const key of keys) await bucket.put(key, key);

		const seen: string[] = [];
		let cursor: string | undefined;
		do {
			const result = await bucket.list({ prefix: 'order/', limit: 1, cursor });
			seen.push(...result.objects.map((object) => object.key));
			cursor = result.cursor;
		} while (cursor);

		expect(seen).toEqual([...keys].sort());
	});

	it('percent-encodes slashes in the object key path segment', async () => {
		let seenUrl = '';
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			seenUrl = String(input);
			return new Response('payload', {
				status: 200,
				headers: { 'x-goog-generation': '7', 'content-length': '7' },
			});
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await bucket.get('dir/nb.py');
		expect(seenUrl).toContain('/o/dir%2Fnb.py');
	});

	it.each([
		{ items: [{ name: 'a', generation: 42 }] },
		{ items: [{ name: 'a', metadata: { owner: false } }] },
		{ prefixes: [1] },
		{ nextPageToken: {} },
	])('rejects malformed object-list responses %#', async (page) => {
		const bucket = new GcsStorage({ bucket: 'test', fetchImpl: async () => json(page) });
		await expect(bucket.list()).rejects.toThrow('Malformed GCS object list');
	});

	it('list reports truncated=false and no cursor when nextPageToken is absent', async () => {
		const fetchImpl = vi.fn(async () =>
			json({
				items: [{ name: 'a', generation: '1', size: '1', updated: '2025-03-05T14:00:00.000Z' }],
			}),
		);
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		const res = await bucket.list();
		expect(res.truncated).toBe(false);
		expect(res.cursor).toBeUndefined();
	});

	it.each([1, 3])('rejects streaming a two-byte body with declared size %i', async (size) => {
		const bucket = new GcsStorage({
			bucket: 'test',
			fetchImpl: async () =>
				new Response('xy', {
					headers: { 'x-goog-generation': '9', 'content-length': String(size) },
				}),
		});
		const object = await bucket.getStream('key');
		await expect(new Response(object!.body).arrayBuffer()).rejects.toThrow('declared size');
	});

	it('cancels an unsized download before requesting a buffered fallback', async () => {
		const cancel = vi.fn();
		const bucket = new GcsStorage({
			bucket: 'test',
			fetchImpl: async () =>
				new Response(new ReadableStream({ cancel }), { headers: { 'x-goog-generation': '9' } }),
		});
		expect(await bucket.getStream('key')).toBeUndefined();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('get falls back to bodyBytes.length when content-length is missing', async () => {
		const fetchImpl = vi.fn(
			async () => new Response('payload!', { status: 200, headers: { 'x-goog-generation': '9' } }),
		);
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		const body = await bucket.get('k');
		expect(body?.size).toBe(8);
	});

	it('put sends ifGenerationMatch=0 for onlyIfNotExists', async () => {
		let seenUrl: URL | undefined;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			seenUrl = new URL(String(input));
			return json({ name: 'k', generation: '10', size: '1', updated: '2025-03-05T14:00:00.000Z' });
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await bucket.put('k', 'v', { onlyIfNotExists: true });
		expect(seenUrl?.searchParams.get('ifGenerationMatch')).toBe('0');
	});

	it('put coerces a bogus etag to generation 1 for ifGenerationMatch', async () => {
		let seenUrl: URL | undefined;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
			seenUrl = new URL(String(input));
			return json({ name: 'k', generation: '11', size: '1', updated: '2025-03-05T14:00:00.000Z' });
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await bucket.put('k', 'v', { onlyIfEtagMatches: 'not-a-number' });
		expect(seenUrl?.searchParams.get('ifGenerationMatch')).toBe('1');
	});

	it('does not retry an upload on a transient network error', async () => {
		let calls = 0;
		const fetchImpl = vi.fn(async () => {
			calls += 1;
			throw Object.assign(new Error('network down'), { name: 'FetchError' });
		});
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await expect(bucket.put('k', 'v')).rejects.toThrow();
		expect(calls).toBe(1);
	});

	it('get throws on a 500 response', async () => {
		const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }));
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await expect(bucket.get('k')).rejects.toThrow(/GCS get failed/);
	});

	it('head throws on a 403 response', async () => {
		const fetchImpl = vi.fn(async () => new Response('denied', { status: 403 }));
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await expect(bucket.head('k')).rejects.toThrow(/GCS head failed/);
	});

	it('list throws on a 500 response', async () => {
		const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }));
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await expect(bucket.list()).rejects.toThrow(/GCS list failed/);
	});

	it('delete throws on a non-404 error', async () => {
		const fetchImpl = vi.fn(async () => new Response('denied', { status: 403 }));
		const bucket = new GcsStorage({ bucket: 'test', accessToken: 't', fetchImpl });
		await expect(bucket.delete('k')).rejects.toThrow(/GCS delete failed/);
	});

	// SKIP: the adapter reads the whole body via `res.arrayBuffer()` in get(), so
	// "does not buffer an unbounded body" is not expressible against this code.
	it.skip('get does not buffer an unbounded object body into memory', () => {});
});

describe('GcsStorage conditional-write verification', () => {
	it('passes against a store that enforces ifGenerationMatch atomically', async () => {
		const bucket = new GcsStorage({ bucket: 'test', fetchImpl: makeFakeGcsFetch() });

		await expect(bucket.verifyConditionalWrites()).resolves.toBeUndefined();
	});

	it('fails when a store accepts a wrong generation precondition', async () => {
		let generation = 100;
		const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input));
			if (url.pathname.startsWith('/upload/') && init?.method === 'POST') {
				generation += 1;
				return json({
					name: url.searchParams.get('name'),
					generation: String(generation),
					size: '2',
					updated: '2025-03-05T14:00:00.000Z',
				});
			}
			if (init?.method === 'DELETE') return new Response(null, { status: 204 });
			return new Response('not found', { status: 404 });
		});
		const bucket = new GcsStorage({ bucket: 'test', fetchImpl });

		await expect(bucket.verifyConditionalWrites()).rejects.toThrow(
			/GCS target does NOT enforce conditional writes/,
		);
	});
});

// Live contract: runs only against a real GCS bucket (or a fake-gcs-server
// emulator). Set MARIMOHUB_TEST_GCS_BUCKET and either MARIMOHUB_TEST_GCS_TOKEN or
// MARIMOHUB_TEST_GCS_SA_KEY (and MARIMOHUB_TEST_GCS_ENDPOINT for the emulator).
const liveBucket = process.env.MARIMOHUB_TEST_GCS_BUCKET;
if (liveBucket) {
	bucketContract(
		'GcsStorage (live)',
		() =>
			new GcsStorage({
				bucket: liveBucket,
				apiEndpoint: process.env.MARIMOHUB_TEST_GCS_ENDPOINT,
				accessToken: process.env.MARIMOHUB_TEST_GCS_TOKEN,
				serviceAccountKey: process.env.MARIMOHUB_TEST_GCS_SA_KEY,
			}),
		{ metadata: true },
	);
} else {
	describe.skip('GcsStorage live contract', () => {
		it('set MARIMOHUB_TEST_GCS_BUCKET to run against real GCS / an emulator', () => {});
	});
}

describe('GCS streaming upload', () => {
	it('normalizes a malformed resumable upload location', async () => {
		const fetchImpl = vi.fn<typeof fetch>(
			async () => new Response(null, { headers: { location: 'http://[' } }),
		);
		const bucket = new GcsStorage({ bucket: 'lake', accessToken: 'token', fetchImpl });
		await expect(bucket.putStream('data', (async function* () {})(), 0)).rejects.toMatchObject({
			name: 'Error',
			message: 'GCS returned an invalid upload location',
		});
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it.each([0, 3])('allocates only %i bytes for a small upload', async (size) => {
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				if (init?.method === 'POST')
					return new Response(null, {
						headers: { location: 'https://storage.googleapis.com/upload/session' },
					});
				expect((init!.body as Uint8Array).buffer.byteLength).toBe(size);
				return Response.json({ generation: '42' });
			},
		});
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array(size);
				})(),
				size,
			),
		).resolves.toMatchObject({ size });
	});

	it('sends bounded resumable ranges and commits only after the source ends', async () => {
		const ranges: string[] = [];
		let ended = false;
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				if (init?.method === 'POST')
					return new Response(null, {
						headers: { location: 'https://storage.googleapis.com/upload/session' },
					});
				const headers = new Headers(init?.headers);
				ranges.push(headers.get('content-range')!);
				if (ranges.length === 1) {
					expect(init?.body).toHaveLength(8 * 1024 * 1024);
					return new Response(null, { status: 308, headers: { Range: 'bytes=0-8388607' } });
				}
				expect(ended).toBe(true);
				return Response.json({ generation: '42' });
			},
		});
		const size = 8 * 1024 * 1024 + 3;
		const result = await bucket.putStream(
			'data',
			(async function* () {
				yield new Uint8Array(8 * 1024 * 1024);
				yield new Uint8Array(3);
				ended = true;
			})(),
			size,
		);
		expect(result).toMatchObject({ size, etag: '42' });
		expect(ranges).toEqual([`bytes 0-8388607/${size}`, `bytes 8388608-8388610/${size}`]);
	});

	it('cancels a session without publishing a short source', async () => {
		const methods: string[] = [];
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				methods.push(init!.method!);
				return new Response(null, {
					headers: { location: 'https://storage.googleapis.com/upload/session' },
				});
			},
		});
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array(2);
				})(),
				3,
			),
		).rejects.toThrow('declared size');
		expect(methods).toEqual(['POST', 'DELETE']);
	});
});

describe('GCS streaming failure recovery', () => {
	it.each([500, 412])('cancels the session after a mid-stream HTTP %s', async (status) => {
		const methods: string[] = [];
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				methods.push(init!.method!);
				if (init?.method === 'POST')
					return new Response(null, {
						headers: { location: 'https://storage.googleapis.com/upload/session' },
					});
				return new Response(null, { status: init?.method === 'PUT' ? status : 200 });
			},
		});
		const promise = bucket.putStream(
			'data',
			(async function* () {
				yield new Uint8Array(8 * 1024 * 1024);
				yield new Uint8Array(1);
			})(),
			8 * 1024 * 1024 + 1,
		);
		if (status === 412) await expect(promise).rejects.toBeInstanceOf(PreconditionFailedError);
		else await expect(promise).rejects.toThrow('500');
		expect(methods).toEqual(['POST', 'PUT', 'DELETE']);
	});

	it('cancels the session when the source iterator throws', async () => {
		const methods: string[] = [];
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				methods.push(init!.method!);
				return new Response(null, {
					headers: { location: 'https://storage.googleapis.com/upload/session' },
				});
			},
		});
		const failure = new Error('source failed');
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array([1]);
					throw failure;
				})(),
				2,
			),
		).rejects.toBe(failure);
		expect(methods).toEqual(['POST', 'DELETE']);
	});

	it('resends only unacknowledged bytes after partial 308 responses', async () => {
		const size = 8 * 1024 * 1024 + 3;
		const source = Uint8Array.from({ length: size }, (_, index) => index % 251);
		const ranges: string[] = [];
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (_url, init) => {
				if (init?.method === 'POST')
					return new Response(null, {
						headers: { location: 'https://storage.googleapis.com/upload/session' },
					});
				const range = new Headers(init?.headers).get('content-range')!;
				ranges.push(range);
				const [start, end] = range
					.match(/bytes (\d+)-(\d+)/)!
					.slice(1)
					.map(Number);
				expect(Buffer.from(init!.body as Uint8Array).equals(source.subarray(start, end + 1))).toBe(
					true,
				);
				if (ranges.length === 1)
					return new Response(null, { status: 308, headers: { Range: 'bytes=0-4194303' } });
				if (ranges.length === 2)
					return new Response(null, { status: 308, headers: { Range: 'bytes=0-8388607' } });
				if (ranges.length === 3)
					return new Response(null, { status: 308, headers: { Range: 'bytes=0-8388608' } });
				return Response.json({ generation: '42' });
			},
		});
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield source;
				})(),
				size,
			),
		).resolves.toMatchObject({ size });
		expect(ranges).toEqual([
			`bytes 0-8388607/${size}`,
			`bytes 4194304-8388607/${size}`,
			`bytes 8388608-8388610/${size}`,
			`bytes 8388609-8388610/${size}`,
		]);
	});

	it.each([null, 'invalid', 'bytes=0-9999999'])(
		'aborts unusable 308 acknowledgements (%s)',
		async (range) => {
			const methods: string[] = [];
			const bucket = new GcsStorage({
				bucket: 'lake',
				accessToken: 'token',
				fetchImpl: async (_url, init) => {
					methods.push(init!.method!);
					if (init?.method === 'POST')
						return new Response(null, {
							headers: { location: 'https://storage.googleapis.com/upload/session' },
						});
					if (init?.method === 'DELETE') return new Response();
					return new Response(null, {
						status: 308,
						headers: range === null ? {} : { Range: range },
					});
				},
			});
			await expect(
				bucket.putStream(
					'data',
					(async function* () {
						yield new Uint8Array([1]);
					})(),
					1,
				),
			).rejects.toThrow(range === null ? 'no progress' : 'invalid upload range');
			expect(methods.at(-1)).toBe('DELETE');
			expect(methods.filter((method) => method === 'PUT')).toHaveLength(range === null ? 3 : 1);
		},
	);

	it('finalizes empty streams with the zero-byte resumable range', async () => {
		const requests: { url: string; init?: RequestInit }[] = [];
		const bucket = new GcsStorage({
			bucket: 'lake',
			accessToken: 'token',
			fetchImpl: async (url, init) => {
				requests.push({ url: String(url), init });
				if (init?.method === 'POST')
					return new Response(null, {
						headers: { location: 'https://storage.googleapis.com/upload/session' },
					});
				return Response.json({ generation: '42' });
			},
		});
		await expect(
			bucket.putStream(
				'empty',
				(async function* () {
					yield new Uint8Array();
				})(),
				0,
				{ onlyIfNotExists: true },
			),
		).resolves.toMatchObject({ size: 0 });
		expect(requests).toHaveLength(2);
		expect(requests[0].url).toContain('ifGenerationMatch=0');
		expect(new Headers(requests[1].init!.headers).get('content-range')).toBe('bytes */0');
		expect((requests[1].init!.body as Uint8Array).byteLength).toBe(0);
	});
});

it.each([403, 412, 500])('propagates HTTP %s during a conditional GET', async (status) => {
	const fetchImpl = vi.fn(async () => new Response('read failed', { status }));
	const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });
	await expect(bucket.get('key', { ifNoneMatch: '123' })).rejects.toThrow(
		`GCS get failed for "key": ${status}`,
	);
});

it('does not accept an unsolicited 304 for an unconditional GET', async () => {
	const fetchImpl = vi.fn(async () => new Response(null, { status: 304 }));
	const bucket = new GcsStorage({ bucket: 'test', accessToken: 'token', fetchImpl });
	await expect(bucket.get('key')).rejects.toThrow('GCS get failed for "key": 304');
});
