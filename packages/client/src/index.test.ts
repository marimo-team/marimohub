import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { apiClient, apiData, ApiRequestError, createApiClient } from './index';
import type { components } from './schema';

function jsonResponse(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

function stubFetch(impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
	const fn = vi.fn(impl);
	vi.stubGlobal('fetch', fn);
	return fn;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('shares typed job rules across reads and writes while triggers stay string-valued', () => {
	type Job = components['schemas']['Job'];
	type Create = components['schemas']['JobCreateBody'];
	type Update = components['schemas']['JobUpdateBody'];
	type Trigger = components['schemas']['JobRunTriggerBody'];
	expectTypeOf<Create['parameter_schema']>().toEqualTypeOf<Job['parameter_schema']>();
	type Clearable = 'schedule' | 'parameters' | 'parameter_schema' | 'retry' | 'notifications';
	expectTypeOf<Pick<Update, Clearable>>().toEqualTypeOf<{
		[K in Clearable]?: Create[K] | null;
	}>();
	expectTypeOf<{ parameters: { count: string; publish: string } }>().toExtend<Trigger>();
	expectTypeOf<{ parameters: { count: number; publish: boolean } }>().not.toExtend<Trigger>();
});

it('models project members as exclusive identities with non-admin group roles', () => {
	type Member = components['schemas']['ProjectMember'];
	expectTypeOf<{ user_id: string; role: 'admin' }>().toExtend<Member>();
	expectTypeOf<{ email: string; role: 'admin' }>().toExtend<Member>();
	expectTypeOf<{ group: string; role: 'manager' }>().toExtend<Member>();
	expectTypeOf<{ role: 'viewer' }>().not.toExtend<Member>();
	expectTypeOf<{ group: string; role: 'admin' }>().not.toExtend<Member>();
	expectTypeOf<{ user_id: string; email: string; role: 'viewer' }>().not.toExtend<Member>();
	expectTypeOf<{ user_id: string; group: string; role: 'viewer' }>().not.toExtend<Member>();
	expectTypeOf<{ email: string; group: string; role: 'viewer' }>().not.toExtend<Member>();
	expectTypeOf<{
		user_id: string;
		email: string;
		group: string;
		role: 'viewer';
	}>().not.toExtend<Member>();
});

describe('ApiRequestError', () => {
	it('carries a code and is an Error subclass', () => {
		const err = new ApiRequestError('NOT_FOUND', 'gone');
		expect(err).toBeInstanceOf(Error);
		expect(err.name).toBe('ApiRequestError');
		expect(err.code).toBe('NOT_FOUND');
		expect(err.message).toBe('gone');
	});
});

it('keeps caller cancellation connected after the original Request is collected', () => {
	execFileSync(
		process.execPath,
		[
			'--expose-gc',
			'--input-type=module',
			'-e',
			`
		import assert from 'node:assert/strict';
		import { apiClient } from './index.ts';
		const controller = new AbortController();
		globalThis.fetch = async (_, { signal }) => {
			await new Promise(resolve => setImmediate(resolve));
			globalThis.gc();
			controller.abort();
			assert.equal(signal.reason, controller.signal.reason);
			return new Response(null, { status: 204 });
		};
		await apiClient.GET('/api/v1/me', { signal: controller.signal });
	`,
		],
		{ cwd: import.meta.dirname },
	);
});

describe.each([
	{ nativeAny: true, nativeTimeout: true },
	{ nativeAny: false, nativeTimeout: true },
	{ nativeAny: true, nativeTimeout: false },
	{ nativeAny: false, nativeTimeout: false },
])('apiData (any: $nativeAny, timeout: $nativeTimeout)', ({ nativeAny, nativeTimeout }) => {
	beforeEach(() => {
		if (!nativeTimeout) vi.useFakeTimers();
		if (!nativeAny || !nativeTimeout) {
			vi.stubGlobal(
				'AbortSignal',
				new Proxy(AbortSignal, {
					get(target, property, receiver) {
						if (property === 'any' && !nativeAny) return;
						if (property === 'timeout' && !nativeTimeout) return;
						return Reflect.get(target, property, receiver);
					},
				}),
			);
		}
	});

	it('unwraps the { success, data } envelope on success', async () => {
		stubFetch(async () => jsonResponse({ success: true, data: { id: 'proj-1', name: 'X' } }));

		const data = await apiData(apiClient.GET('/api/v1/me'));
		expect(data).toEqual({ id: 'proj-1', name: 'X' });
	});

	it('serializes the typed path, method, and body', async () => {
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));

		await apiData(
			apiClient.POST('/api/v1/projects', {
				body: { name: 'Example', description: 'Typed request' },
			}),
		);

		const [input, init] = fn.mock.calls[0] ?? [];
		expect(input).toBe('/api/v1/projects');
		expect(init?.method).toBe('POST');
		expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
		expect(init?.body).toBe(JSON.stringify({ name: 'Example', description: 'Typed request' }));
	});

	it('preserves a path prefix in a same-origin custom base URL', async () => {
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));
		const client = createApiClient({ baseUrl: 'http://localhost/marimohub' });

		await apiData(client.GET('/api/v1/me'));

		expect(fn.mock.calls[0]?.[0]).toBe('/marimohub/api/v1/me');
	});

	it('forwards the body even when the Request.body getter is missing (Firefox)', async () => {
		// Firefox never shipped the Request.body stream getter (Bugzilla #1387483);
		// the dispatcher must not rely on it to detect a payload.
		class BodyGetterlessRequest extends Request {
			override get body(): Request['body'] {
				return undefined as unknown as null;
			}
		}
		vi.stubGlobal('Request', BodyGetterlessRequest);
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));

		await apiData(
			apiClient.POST('/api/v1/projects', {
				body: { name: 'Firefox', description: 'No Request.body getter' },
			}),
		);

		const [, init] = fn.mock.calls[0] ?? [];
		expect(init?.body).toBe(
			JSON.stringify({ name: 'Firefox', description: 'No Request.body getter' }),
		);
	});

	it('omits the body for bodyless requests', async () => {
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));

		await apiData(apiClient.GET('/api/v1/me'));

		const [, init] = fn.mock.calls[0] ?? [];
		expect(init?.body).toBeUndefined();
	});

	it('sends a bodyless POST without a body or content type', async () => {
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));

		await apiData(
			apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}/heartbeat', {
				params: { path: { pid: 'p1', nid: 'n1', sid: 's1' } },
			}),
		);

		const [, init] = fn.mock.calls[0] ?? [];
		expect(init?.method).toBe('POST');
		expect(init?.body).toBeUndefined();
		expect(new Headers(init?.headers).get('content-type')).toBeNull();
	});

	it('throws ApiRequestError with server error metadata on { success: false }', async () => {
		stubFetch(async () =>
			jsonResponse(
				{
					success: false,
					error: {
						code: 'FORBIDDEN',
						message: 'nope',
						request_id: 'req-123',
						details: [{ field: 'role', message: 'Insufficient role' }],
					},
				},
				403,
			),
		);

		await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
			name: 'ApiRequestError',
			code: 'FORBIDDEN',
			message: 'nope',
			status: 403,
			requestId: 'req-123',
			details: [{ field: 'role', message: 'Insufficient role' }],
		});
	});

	it('falls back to UNKNOWN / "Request failed" when the error envelope is bare', async () => {
		stubFetch(async () => jsonResponse({ success: false }, 500));

		await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
			code: 'UNKNOWN',
			message: 'Request failed',
		});
	});

	it('throws PARSE_ERROR when the body is not JSON', async () => {
		stubFetch(
			async () =>
				new Response('<html>502 Bad Gateway</html>', {
					status: 502,
					headers: { 'content-type': 'text/html' },
				}),
		);

		const err = (await apiData(apiClient.GET('/api/v1/me')).catch(
			(e: unknown) => e,
		)) as ApiRequestError;
		expect(err).toBeInstanceOf(ApiRequestError);
		expect(err.code).toBe('PARSE_ERROR');
		expect(err.message).toContain('502');
	});

	it('throws NETWORK_ERROR when fetch rejects (no HTTP response)', async () => {
		stubFetch(async () => {
			throw new Error('Failed to fetch');
		});
		await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
			name: 'ApiRequestError',
			code: 'NETWORK_ERROR',
		});
	});

	it('throws NETWORK_ERROR when the request times out', async () => {
		const fn = stubFetch(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () =>
						reject(new DOMException('The operation was aborted', 'AbortError')),
					);
				}),
		);
		const assertion = expect(
			apiData(apiClient.GET('/api/v1/me', { timeout: 5 })),
		).rejects.toMatchObject({
			code: 'NETWORK_ERROR',
		});
		if (!nativeTimeout) await vi.advanceTimersByTimeAsync(5);
		await assertion;
		expect(fn).toHaveBeenCalledOnce();
		expect(fn.mock.calls[0]?.[1]?.signal?.reason).toMatchObject({ name: 'TimeoutError' });
		if (!nativeTimeout) expect(vi.getTimerCount()).toBe(0);
	});

	it.each([true, false])('preserves caller cancellation (already aborted: %s)', async (aborted) => {
		const controller = new AbortController();
		const reason = new DOMException('Cancelled by caller', 'AbortError');
		if (aborted) controller.abort(reason);
		const fn = stubFetch(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					if (signal?.aborted) {
						reject(reason);
						return;
					}
					signal?.addEventListener('abort', () => reject(reason), { once: true });
					controller.abort(reason);
				}),
		);

		await expect(apiClient.GET('/api/v1/me', { signal: controller.signal })).rejects.toBe(reason);
		expect(fn).toHaveBeenCalledOnce();
		expect(fn.mock.calls[0]?.[1]?.signal?.reason).toBe(reason);
		if (!nativeTimeout) expect(vi.getTimerCount()).toBe(0);
	});

	it.each([null, [1, 2], 'plain', 42])(
		'throws PARSE_ERROR for a valid-JSON body that is not an envelope object (%o)',
		async (body) => {
			stubFetch(async () => jsonResponse(body));
			const err = (await apiData(apiClient.GET('/api/v1/me')).catch(
				(e: unknown) => e,
			)) as ApiRequestError;
			expect(err).toBeInstanceOf(ApiRequestError);
			expect(err.code).toBe('PARSE_ERROR');
		},
	);

	it('honors the envelope over the HTTP status (a 2xx { success:false } still throws)', async () => {
		stubFetch(async () =>
			jsonResponse({ success: false, error: { code: 'CONFLICT', message: 'stale' } }, 200),
		);
		await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
			code: 'CONFLICT',
		});
	});

	it('returns undefined data when success is true but data is absent', async () => {
		stubFetch(async () => jsonResponse({ success: true }));
		expect(await apiData(apiClient.GET('/api/v1/me'))).toBeUndefined();
	});

	it('infers response data and rejects invalid paths and bodies', () => {
		expectTypeOf(() => apiData(apiClient.GET('/api/v1/me'))).returns.toEqualTypeOf<
			Promise<components['schemas']['Me']>
		>();

		expectTypeOf(
			// @ts-expect-error The route is not present in the generated schema.
			() => apiClient.GET('/api/v1/missing'),
		).toBeFunction();

		expectTypeOf(() =>
			apiClient.POST('/api/v1/projects', {
				// @ts-expect-error Project creation requires a description.
				body: { name: 'Missing description' },
			}),
		).toBeFunction();
	});
});

describe('dispatchRequest binary bodies', () => {
	it('forwards an octet-stream request body byte-for-byte', async () => {
		const fn = stubFetch(async () => jsonResponse({ success: true, data: null }));
		const bytes = new Uint8Array([0x00, 0xff, 0x80, 0xfe, 0x41]);

		await apiData(
			apiClient.PUT('/api/v1/projects/{pid}/notebooks/{nid}/workspace/files', {
				params: {
					path: { pid: 'proj-7h2k9qm4xz7rp3w8', nid: 'nb-7h2k9qm4xz7rp3w8' },
					query: { path: 'data/blob.bin' },
				},
				headers: { 'content-type': 'application/octet-stream' },
				// The generated type spells `format: binary` as `string`; the runtime
				// payload is raw bytes.
				body: bytes as unknown as string,
				bodySerializer: (body) => body as unknown as BodyInit,
			}),
		);

		const init = fn.mock.calls[0]?.[1];
		const sent = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
		expect([...sent]).toEqual([...bytes]);
	});
});

describe('Retry-After', () => {
	it('preserves the retry delay on a non-JSON rate limit response from a proxy', async () => {
		stubFetch(
			async () =>
				new Response('Too many requests', { status: 429, headers: { 'Retry-After': '60' } }),
		);

		await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
			status: 429,
			retryAfterMs: 60_000,
		});
	});

	it.each([
		{ header: '15', expected: 15_000 },
		{ header: '0', expected: 0 },
		{ header: 'Tue, 10 Nov 2026 20:00:30 GMT', expected: 30_000 },
		{ header: 'garbage', expected: undefined },
		{ header: '-1', expected: undefined },
		{ header: 'Tue, 10 Nov 2026 19:59:00 GMT', expected: undefined },
	])(
		'preserves valid retry delays and ignores $header when invalid',
		async ({ header, expected }) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date('2026-11-10T20:00:00Z'));
			stubFetch(async () =>
				Response.json(
					{
						success: false,
						error: { code: 'SERVICE_UNAVAILABLE', message: 'Try later' },
					},
					{ status: 503, headers: { 'Retry-After': header } },
				),
			);
			await expect(apiData(apiClient.GET('/api/v1/me'))).rejects.toMatchObject({
				retryAfterMs: expected,
			});
		},
	);
});
