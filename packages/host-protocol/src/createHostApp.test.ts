import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { parseEvents, streamEventSchema } from './testFixtures';
import { createHostApp } from './createHostApp';
import type { HostEvent, HostReply } from './events';
import { MemoryHostRetryStore } from './memoryRetryStore';
import type {
	HostCatalogSnapshot,
	HostNotebookContext,
	HostNotebookRecord,
	HostPlatform,
	HostRuntimeHandle,
} from './platform';
import {
	HostProblemError,
	MAX_BODY_BYTES,
	OPERATIONS,
	RUNTIME_OPERATIONS,
	RUNTIME_ROUTES,
} from './protocol';

interface Principal {
	id: string;
}
interface Notebook extends HostNotebookContext {
	stored: { id: string; project_id: string; name: string; modified_at: string };
}
interface Runtime extends HostRuntimeHandle {
	started: number;
}
interface Snapshot extends HostCatalogSnapshot {
	projectIds: string[];
}

const PREFIX = '/hub/host';
const POLL_INTERVAL_MS = 10;
const DECISION_PREFIX = 'fake:';

/** A minimal in-memory platform: two users, one project, no sandboxes. */
function fakePlatform() {
	const projects = new Map([['p1', { id: 'p1', name: 'Project' }]]);
	const notebooks = new Map([
		[
			'p1/n1',
			{ id: 'p1/n1', project_id: 'p1', name: 'Notebook', modified_at: '2026-01-01T00:00:00Z' },
		],
	]);
	const writers = new Set(['alice']);
	const running = new Map<string, Runtime>();
	let version = 0;
	let runtimeCount = 0;
	const reply = (status: number, body?: unknown, events?: HostEvent[]): HostReply => ({
		status,
		body,
		events,
		notebook: { id: 'local', operations: [] },
	});
	type Platform = HostPlatform<Principal, Notebook, Runtime, Snapshot>;
	const ready: HostEvent = { event: 'ready', id: '1', data: {} };
	const callRuntime = vi.fn<Platform['callRuntime']>(async (_principal, _runtime, request) =>
		request.method === 'GET' ? reply(200, undefined, [ready]) : reply(200, {}),
	);
	const ensureRuntime = vi.fn<Platform['ensureRuntime']>(async (_principal, notebook) => {
		let runtime = running.get(notebook.record.id);
		if (!runtime) {
			runtime = {
				notebookId: notebook.record.id,
				projectId: notebook.record.project_id,
				key: `rt-${++runtimeCount}`,
				started: Date.now(),
			};
			running.set(notebook.record.id, runtime);
		}
		return runtime;
	});
	function record(principal: Principal, stored: Notebook['stored']): HostNotebookRecord {
		return {
			id: stored.id,
			project_id: stored.project_id,
			path: null,
			name: stored.name,
			modified_at: stored.modified_at,
			operations: writers.has(principal.id) ? ['notebook.update', ...RUNTIME_OPERATIONS] : [],
		};
	}
	const platform: Platform = {
		retries: new MemoryHostRetryStore(),
		decisionPrefix: DECISION_PREFIX,
		async authenticate(request) {
			const token = request.headers.get('Authorization')?.replace(/^Bearer /, '');
			if (!token || !['alice', 'bob'].includes(token))
				throw HostProblemError.unauthorized('Unknown token');
			return { id: token };
		},
		async catalog(principal) {
			const events: HostEvent[] = [{ event: 'host', data: { host: { operations: OPERATIONS } } }];
			for (const project of projects.values()) {
				events.push({
					event: 'project',
					data: {
						project: {
							...project,
							root: null,
							status: 'indexed',
							message: null,
							operations: writers.has(principal.id) ? ['notebook.create'] : [],
						},
					},
				});
			}
			for (const stored of notebooks.values())
				events.push({ event: 'notebook', data: { notebook: record(principal, stored) } });
			return { events, projectIds: [...projects.keys()] };
		},
		async catalogVersion() {
			return String(version);
		},
		async runtimes(principal, snapshot, visible) {
			return [...running.values()]
				.filter((runtime) => snapshot.projectIds.includes(runtime.projectId))
				.map((runtime) => ({
					notebookId: runtime.notebookId,
					projectId: runtime.projectId,
					key: runtime.key,
					authorized: visible.has(runtime.notebookId) && writers.has(principal.id),
					connect: async () => runtime,
				}));
		},
		async resolveNotebook(principal, id) {
			const stored = notebooks.get(id);
			if (!stored) throw HostProblemError.notFound('Notebook not found');
			return { stored, record: record(principal, stored) };
		},
		async createNotebook(principal, input) {
			if (!projects.has(input.project_id)) throw HostProblemError.notFound('Project not found');
			if (!writers.has(principal.id)) throw HostProblemError.forbidden('Read-only principal');
			return {
				async commit(attempt) {
					await attempt.dispatch();
					const stored = {
						id: `${input.project_id}/n${notebooks.size + 1}`,
						project_id: input.project_id,
						name: input.name,
						modified_at: new Date().toISOString(),
					};
					notebooks.set(stored.id, stored);
					version++;
					return record(principal, stored);
				},
			};
		},
		async updateNotebook(principal, notebook, input) {
			if (!writers.has(principal.id)) throw HostProblemError.forbidden('Read-only principal');
			if (input.name === undefined) throw HostProblemError.invalidRequest('name is required');
			const name = input.name;
			return {
				async commit(attempt) {
					await attempt.dispatch();
					notebook.stored.name = name;
					version++;
					return record(principal, notebook.stored);
				},
			};
		},
		ensureRuntime,
		async existingRuntime(_principal, notebook) {
			const runtime = running.get(notebook.record.id);
			if (!runtime) throw HostProblemError.noRuntime('No runtime');
			return runtime;
		},
		async runtimeByKey(_principal, notebook, key) {
			const runtime = running.get(notebook.record.id);
			if (runtime?.key !== key) throw HostProblemError.noRuntime('Runtime gone');
			return runtime;
		},
		callRuntime,
	};
	const runtimes = vi.spyOn(platform, 'runtimes');
	const resolveNotebook = vi.spyOn(platform, 'resolveNotebook');
	const onError = vi.fn();
	const app = new Hono().route(
		PREFIX,
		createHostApp(platform, { realm: 'fake', onError, pollIntervalMs: POLL_INTERVAL_MS }),
	);
	const request = (
		method: string,
		path: string,
		options: {
			body?: unknown;
			key?: string;
			as?: string | null;
			headers?: Record<string, string>;
			signal?: AbortSignal;
		} = {},
	) =>
		app.request(`${PREFIX}${path}`, {
			method,
			headers: {
				...(options.as === null ? {} : { Authorization: `Bearer ${options.as ?? 'alice'}` }),
				...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
				...(options.key ? { 'Idempotency-Key': options.key } : {}),
				...options.headers,
			},
			...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
			signal: options.signal,
		});
	return {
		app,
		platform,
		request,
		writers,
		running,
		callRuntime,
		ensureRuntime,
		reply,
		runtimes,
		resolveNotebook,
		onError,
	};
}

/** Reads an open stream without cancelling it, so the stream keeps polling. */
function streamText(response: Response) {
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = '';
	return {
		get text() {
			return text;
		},
		async until(needle: string) {
			while (!text.includes(needle)) {
				const chunk = await reader.read();
				if (chunk.done) throw new Error(`Stream ended before ${needle}`);
				text += decoder.decode(chunk.value, { stream: true });
			}
		},
		cancel: () => reader.cancel(),
	};
}

async function readUntilReady(response: Response): Promise<HostEvent[]> {
	expect(response.status).toBe(200);
	expect(response.headers.get('content-type')).toContain('text/event-stream');
	const stream = streamText(response);
	try {
		await stream.until('event: ready\n');
		return parseEvents(stream.text);
	} finally {
		await stream.cancel();
	}
}

function snapshotAttachment(events: HostEvent[], schema: ReturnType<typeof streamEventSchema>) {
	for (const event of events) schema.parse(event);
	expect(events.at(-1)?.event).toBe('ready');
	return events.find((event) => event.event === 'attachment')?.data.attachment;
}

const notebookEvent = streamEventSchema('NotebookStreamEvent');
const catalogEvent = streamEventSchema('CatalogStreamEvent');

describe('generic host app', () => {
	it('executes scratch code, interrupts without a body, and replays the acknowledgement', async () => {
		const { request, callRuntime, reply, ensureRuntime } = fakePlatform();
		callRuntime.mockResolvedValueOnce(reply(202, { id: 'run', notebook_id: 'local' }));
		const executed = await request('POST', '/notebooks/p1%2Fn1/runtime/execute', {
			body: { code: 'print(1)' },
			key: 'scratch',
		});
		expect(executed.status).toBe(202);
		expect(callRuntime.mock.calls.at(-1)![2]).toMatchObject({
			path: '/runtime/execute',
			body: { code: 'print(1)' },
		});
		callRuntime.mockResolvedValueOnce(reply(202, { id: 'kernel', notebook_id: 'local' }));
		const interrupted = await request('POST', '/notebooks/p1%2Fn1/runtime/interrupt', {
			key: 'interrupt',
		});
		expect(interrupted.status).toBe(202);
		expect(await interrupted.json()).toMatchObject({ id: 'rt-1:kernel', notebook_id: 'p1/n1' });
		expect(callRuntime.mock.calls.at(-1)![2]).toMatchObject({
			path: '/runtime/interrupt',
			body: undefined,
		});
		const calls = callRuntime.mock.calls.length;
		expect(
			(await request('POST', '/notebooks/p1%2Fn1/runtime/interrupt', { key: 'interrupt' })).status,
		).toBe(202);
		expect(callRuntime).toHaveBeenCalledTimes(calls);
		expect(ensureRuntime).toHaveBeenCalledOnce();
	});

	it.each([
		['POST', '/runtime/interrupt'],
		['DELETE', '/runtime/runs/run-1'],
	] as const)('does not provision for %s %s without a runtime', async (method, path) => {
		const { request, ensureRuntime, callRuntime } = fakePlatform();
		const response = await request(method, `/notebooks/p1%2Fn1${path}`, { key: 'stop' });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ type: 'urn:marimo:problem:no-runtime' });
		expect(ensureRuntime).not.toHaveBeenCalled();
		expect(callRuntime).not.toHaveBeenCalled();
	});

	it.each(['runtime.run', 'runtime.execute', 'notebook.edit'])(
		'authorizes %s independently',
		async (allowed) => {
			const { request, resolveNotebook, ensureRuntime, callRuntime } = fakePlatform();
			const notebook = await resolveNotebook({ id: 'alice' }, 'p1/n1');
			resolveNotebook.mockResolvedValue({
				...notebook,
				record: { ...notebook.record, operations: [allowed] },
			});
			for (const [operation, path, body] of [
				['runtime.run', '/runtime/runs', { cells: [{ id: 'c1' }] }],
				['runtime.execute', '/runtime/execute', { code: '1' }],
				['notebook.edit', '/edits', { changes: [] }],
			] as const) {
				const response = await request('POST', `/notebooks/p1%2Fn1${path}`, {
					key: operation,
					body,
				});
				expect(response.status).toBe(operation === allowed ? 200 : 403);
			}
			expect(ensureRuntime).toHaveBeenCalledOnce();
			expect(callRuntime).toHaveBeenCalledOnce();
		},
	);

	it('replays an interruption after replacement and rejects changed requests with its key', async () => {
		const { request, running, callRuntime, reply } = fakePlatform();
		await request('PUT', '/notebooks/p1%2Fn1/runtime', { key: 'start', body: {} });
		callRuntime.mockResolvedValueOnce(reply(202, { id: 'kernel', notebook_id: 'local' }));
		const response = await request('POST', '/notebooks/p1%2Fn1/runtime/interrupt', { key: 'stop' });
		const acknowledgement = await response.json();
		running.clear();
		await request('PUT', '/notebooks/p1%2Fn1/runtime', { key: 'replacement', body: {} });
		callRuntime.mockClear();
		const replay = await request('POST', '/notebooks/p1%2Fn1/runtime/interrupt', { key: 'stop' });
		expect(replay.status).toBe(202);
		expect(await replay.json()).toEqual(acknowledgement);
		expect(
			(await request('DELETE', '/notebooks/p1%2Fn1/runtime/runs/r1', { key: 'stop' })).status,
		).toBe(409);
		expect(
			(await request('POST', '/notebooks/p1%2Fn1/runtime/interrupt', { key: 'stop', body: {} }))
				.status,
		).toBe(409);
		expect(callRuntime).not.toHaveBeenCalled();
	});

	it.each(RUNTIME_ROUTES)('reports allowed methods for $operation', async (route) => {
		const { request, ensureRuntime, callRuntime } = fakePlatform();
		const path = route.path.replace(':run', 'run-1').replace(':input', 'input-1');
		const response = await request('GET', `/notebooks/p1%2Fn1${path}`);
		expect(response.status).toBe(405);
		expect(response.headers.get('Allow')?.split(', ')).toEqual(
			route.path === '/runtime' ? ['PUT', 'DELETE'] : [route.method],
		);
		expect(ensureRuntime).not.toHaveBeenCalled();
		expect(callRuntime).not.toHaveBeenCalled();
	});

	it('rejects unknown members in hub-owned requests', async () => {
		const { request, ensureRuntime } = fakePlatform();
		for (const [method, path, body] of [
			['POST', '/notebooks', { project_id: 'p1', name: 'Test', extra: true }],
			['PATCH', '/notebooks/p1%2Fn1', { name: 'Test', extra: true }],
			['PATCH', '/notebooks/p1%2Fn1', {}],
			['PUT', '/notebooks/p1%2Fn1/runtime', { extra: true }],
		] as const) {
			expect((await request(method, path, { body, key: 'invalid' })).status).toBe(400);
		}
		expect(ensureRuntime).not.toHaveBeenCalled();
	});

	it.each([null, 'Bearer invalid'])(
		'rejects %s credentials before reading the body',
		async (authorization) => {
			const { app } = fakePlatform();
			const pull = vi.fn(() => {
				throw new Error('Unauthenticated request body was read');
			});
			const headers = new Headers({ 'Transfer-Encoding': 'chunked' });
			if (authorization) headers.set('Authorization', authorization);
			const init = {
				method: 'POST',
				headers,
				body: new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 }),
				duplex: 'half',
			};
			const response = await app.request(`${PREFIX}/notebooks`, init);
			expect(pull).not.toHaveBeenCalled();
			expect(response.status).toBe(401);
			expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="fake"');
		},
	);

	it('enforces the body limit on authenticated chunked requests', async () => {
		const { request } = fakePlatform();
		const response = await request('POST', '/notebooks', {
			body: 'a'.repeat(MAX_BODY_BYTES + 1),
			headers: { 'Transfer-Encoding': 'chunked' },
		});
		expect(response.status).toBe(413);
	});

	it('answers the route table independently of the mount prefix', async () => {
		const { request } = fakePlatform();
		const unauthorized = await request('GET', '/events', { as: null });
		expect(unauthorized.status).toBe(401);
		expect(unauthorized.headers.get('WWW-Authenticate')).toBe('Bearer realm="fake"');
		expect(await unauthorized.json()).toMatchObject({
			type: 'urn:marimo:problem:unauthorized',
		});
		for (const path of ['/events', '/notebooks/p1%2Fn1/events']) {
			const response = await request('HEAD', path);
			expect(response.status).toBe(405);
			expect(response.headers.get('Allow')).toBe('GET');
		}
		expect((await request('HEAD', '/unknown/events')).status).toBe(404);
		expect((await request('GET', '/nope')).status).toBe(404);
		const wrongMethod = await request('GET', '/notebooks');
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('Allow')).toBe('POST');
		expect((await request('DELETE', '/notebooks/p1%2Fn1')).status).toBe(501);
		expect((await request('POST', '/notebooks/p1%2Fn1/open')).status).toBe(501);
	});

	it('streams the catalog snapshot, honours filters, and resets on reconnection', async () => {
		const { request } = fakePlatform();
		const events = await readUntilReady(await request('GET', '/events'));
		expect(events.map((event) => event.event)).toEqual(['host', 'project', 'notebook', 'ready']);
		expect(events[2].data.notebook).toMatchObject({
			id: 'p1/n1',
			operations: ['notebook.update', ...RUNTIME_OPERATIONS],
		});
		expect(events.at(-1)!.id).toMatch(/^[0-9a-f-]+:1$/);
		const filtered = await readUntilReady(
			await request('GET', '/events?kinds=project', { headers: { 'Last-Event-ID': 'stale' } }),
		);
		expect(filtered.map((event) => event.event)).toEqual(['reset', 'project', 'ready']);
		const readOnly = await readUntilReady(await request('GET', '/events', { as: 'bob' }));
		expect(readOnly[2].data.notebook).toMatchObject({ operations: [] });
		expect((await request('GET', '/events?kinds=bogus')).status).toBe(400);
	});

	it('creates and renames notebooks under Idempotency-Key semantics', async () => {
		const { request, writers } = fakePlatform();
		const body = { project_id: 'p1', name: 'Fresh' };
		expect((await request('POST', '/notebooks', { body })).status).toBe(400);
		const created = await request('POST', '/notebooks', {
			body,
			key: 'k1',
			headers: { 'Transfer-Encoding': 'chunked' },
		});
		expect(created.status).toBe(201);
		const record = (await created.json()) as HostNotebookRecord;
		expect(record).toMatchObject({ id: 'p1/n2', name: 'Fresh', path: null });
		const replay = await request('POST', '/notebooks', { body, key: 'k1' });
		expect(replay.status).toBe(201);
		expect(((await replay.json()) as HostNotebookRecord).id).toBe(record.id);
		const changed = await request('POST', '/notebooks', {
			body: { ...body, name: 'Other' },
			key: 'k1',
		});
		expect(changed.status).toBe(409);
		expect((await request('POST', '/notebooks', { body, key: 'k2', as: 'bob' })).status).toBe(403);
		expect(
			(await request('POST', '/notebooks', { body: { ...body, project_id: 'p9' }, key: 'k3' }))
				.status,
		).toBe(404);

		const renamed = await request('PATCH', `/notebooks/${encodeURIComponent(record.id)}`, {
			body: { name: 'Renamed' },
			key: 'k4',
		});
		expect(renamed.status).toBe(200);
		expect((await renamed.json()) as HostNotebookRecord).toMatchObject({ name: 'Renamed' });
		expect(
			(await request('PATCH', '/notebooks/missing', { body: { name: 'x' }, key: 'k5' })).status,
		).toBe(404);

		// A principal who lost write access cannot replay a stored success.
		writers.delete('alice');
		expect((await request('POST', '/notebooks', { body, key: 'k1' })).status).toBe(403);
	});

	it('does not replay a stored run after the caller loses the operation', async () => {
		const { request, writers, callRuntime } = fakePlatform();
		const run = () =>
			request('POST', '/notebooks/p1%2Fn1/runtime/runs', {
				body: { cells: [{ id: 'c1' }] },
				key: 'run',
			});
		expect((await run()).status).toBe(200);
		const calls = callRuntime.mock.calls.length;
		writers.delete('alice');
		const replay = await run();
		expect(replay.status).toBe(403);
		expect(await replay.json()).toMatchObject({ type: 'urn:marimo:problem:forbidden' });
		expect(callRuntime.mock.calls).toHaveLength(calls);
	});

	it('reports host failures but not requests the client abandoned', async () => {
		const { request, platform, onError } = fakePlatform();
		const catalog = vi.spyOn(platform, 'catalog').mockRejectedValue(new Error('storage down'));
		expect((await request('GET', '/events')).status).toBe(500);
		expect(onError).toHaveBeenCalledOnce();
		const controller = new AbortController();
		catalog.mockImplementation(async () => {
			controller.abort();
			throw new Error('cancelled read');
		});
		expect((await request('GET', '/events', { signal: controller.signal })).status).toBe(500);
		expect(onError).toHaveBeenCalledOnce();
	});

	it('forwards runtime operations with mapped identifiers and scoped retry keys', async () => {
		const { request, callRuntime, ensureRuntime, reply } = fakePlatform();
		const id = encodeURIComponent('p1/n1');
		callRuntime.mockResolvedValueOnce(
			reply(202, { id: 'kernel', notebook_id: 'local', status: 'starting' }),
		);
		const started = await request('PUT', `/notebooks/${id}/runtime`, {
			body: { decisions: { 'fake:editor': 'takeover', upstream: 'yes' } },
			key: 'start',
		});
		expect(started.status).toBe(202);
		expect(await started.json()).toEqual({
			id: 'rt-1:kernel',
			notebook_id: 'p1/n1',
			status: 'starting',
		});
		expect(ensureRuntime.mock.calls[0][2]).toEqual({
			decisions: { 'fake:editor': 'takeover' },
			key: 'start',
		});
		const [, runtime, forwarded] = callRuntime.mock.calls[0];
		expect(runtime.key).toBe('rt-1');
		expect(forwarded).toMatchObject({
			method: 'PUT',
			path: '/runtime',
			body: { decisions: { upstream: 'yes' } },
			headers: { 'Idempotency-Key': '5:alice:start' },
		});
		callRuntime.mockResolvedValueOnce(reply(202, { id: 'run-1', notebook_id: 'local' }));
		const run = await request('POST', `/notebooks/${id}/runtime/runs`, {
			body: { cells: [{ id: 'c1' }] },
			key: 'run',
		});
		expect(await run.json()).toEqual({ id: 'run-1', notebook_id: 'p1/n1' });
		callRuntime.mockResolvedValueOnce(reply(409, { document: { notebook_id: 'local' } }));
		const stale = await request('POST', `/notebooks/${id}/edits`, {
			body: { changes: [] },
			key: 'edit',
			headers: { 'If-Match': 'etag' },
		});
		expect(stale.status).toBe(409);
		expect(stale.headers.get('Content-Type')).toBe('application/problem+json');
		expect(await stale.json()).toEqual({ document: { notebook_id: 'p1/n1' } });
		expect(callRuntime.mock.calls.at(-1)![2].headers).toMatchObject({ 'If-Match': 'etag' });
		expect(
			(await request('POST', `/notebooks/${id}/edits`, { body: {}, key: 'e2', as: 'bob' })).status,
		).toBe(403);
	});

	it('answers no-runtime for interrupts without starting anything', async () => {
		const { request, callRuntime, ensureRuntime, reply } = fakePlatform();
		const response = await request('DELETE', '/notebooks/p1%2Fn1/runtime/runs/r1', { key: 'stop' });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ type: 'urn:marimo:problem:no-runtime' });
		expect(callRuntime).not.toHaveBeenCalled();
		expect(ensureRuntime).not.toHaveBeenCalled();

		callRuntime.mockResolvedValueOnce(reply(202, { id: 'kernel', notebook_id: 'local' }));
		await request('PUT', '/notebooks/p1%2Fn1/runtime', { body: {}, key: 'start' });
		callRuntime.mockResolvedValueOnce(reply(204));
		const stopped = await request('DELETE', '/notebooks/p1%2Fn1/runtime/runs/r1', { key: 'stop2' });
		expect(stopped.status).toBe(204);
		expect(await stopped.text()).toBe('');
	});

	it('serves the notebook stream with the platform record, attachments, and mapped runtime events', async () => {
		const { request, callRuntime, reply } = fakePlatform();
		callRuntime.mockResolvedValueOnce(
			reply(200, undefined, [
				{ event: 'runtime', id: 'u1', data: { runtime: { id: 'kernel', notebook_id: 'local' } } },
				{
					event: 'cell',
					id: 'u2',
					data: { cell: { id: 'c1', notebook_id: 'local' }, request_id: '5:alice:edit' },
				},
				{ event: 'ready', data: {} },
			]),
		);
		const events = await readUntilReady(
			await request('GET', '/notebooks/p1%2Fn1/events', {
				headers: { 'Marimo-Attachment-Name': 'Tests' },
			}),
		);
		expect(events.map((event) => event.event)).toEqual([
			'notebook',
			'attachment',
			'runtime',
			'cell',
			'ready',
		]);
		expect(events[1].data.attachment).toMatchObject({
			notebook_id: 'p1/n1',
			name: 'Tests',
			identity: null,
			kind: 'client',
			created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
		});
		expect(events[2].data.runtime).toEqual({ id: 'rt-1:kernel', notebook_id: 'p1/n1' });
		expect(events[3].data).toEqual({
			cell: { id: 'c1', notebook_id: 'p1/n1' },
			request_id: 'edit',
		});
		expect(callRuntime.mock.calls[0][2]).toMatchObject({ method: 'GET', path: '/events' });
		// Platform-published kinds are served locally; the runtime still reports its runtime records.
		const filtered = await readUntilReady(
			await request('GET', '/notebooks/p1%2Fn1/events?kinds=cell,notebook'),
		);
		expect(filtered.map((event) => event.event)).toEqual(['notebook', 'ready']);
		expect(callRuntime.mock.calls.at(-1)![2]).toMatchObject({
			path: '/events?kinds=cell%2Cruntime',
		});
		expect((await request('GET', '/notebooks/p1%2Fn1/events', { as: 'bob' })).status).toBe(403);
		callRuntime.mockResolvedValueOnce(reply(401, { type: 'x', detail: 'runtime token expired' }));
		const rejected = await request('GET', '/notebooks/p1%2Fn1/events');
		expect(rejected.status).toBe(401);
		expect(rejected.headers.get('WWW-Authenticate')).toBe('Bearer realm="fake"');
		callRuntime
			.mockResolvedValueOnce(reply(200, undefined, [{ event: 'ready', data: {} }]))
			.mockResolvedValueOnce(reply(409, { type: 'x', document: { notebook_id: 'local' } }));
		const failed = await request('GET', '/notebooks/p1%2Fn1/events');
		const text = await failed.text();
		expect(text).toContain('event: effect/httpapi/stream/failure');
		expect(text).toContain('"type":"x"');
		expect(text).toContain('"notebook_id":"p1/n1"');
	});

	it('resumes each batch at the last delivered cursor and stops on an oversized event', async () => {
		const { request, callRuntime, reply } = fakePlatform();
		const failure = reply(413, {
			type: 'urn:marimo:problem:invalid-request',
			status: 413,
			detail: 'A runtime event exceeds 8 MiB. Reduce its output or exclude its kind.',
		});
		const path = '/notebooks/p1%2Fn1/events?kinds=cell&run_id=run-1';
		callRuntime.mockResolvedValueOnce(failure);
		const rejected = await request('GET', path);
		expect(rejected.status).toBe(413);
		expect(await rejected.json()).toEqual(failure.body);
		callRuntime.mockClear();
		callRuntime
			.mockResolvedValueOnce(reply(200, undefined, [{ event: 'ready', id: 'one', data: {} }]))
			.mockResolvedValueOnce(
				reply(200, undefined, [
					{ event: 'ready', id: 'one', data: {} },
					{ event: 'cell', id: 'two', data: { cell: { id: 'a' } } },
					{ event: 'cell', id: 'three', data: { cell: { id: 'b' } } },
				]),
			)
			.mockResolvedValueOnce(
				reply(200, undefined, [
					{ event: 'reset', data: {} },
					{ event: 'cell', data: { cell: { id: 'c' } } },
					{ event: 'ready', id: 'new', data: {} },
				]),
			)
			.mockResolvedValueOnce(failure);
		const response = await request('GET', path);
		const events = parseEvents(await response.text());
		expect(events.map((event) => event.event)).toEqual([
			'ready',
			'cell',
			'cell',
			'reset',
			'cell',
			'ready',
			'effect/httpapi/stream/failure',
		]);
		expect(events.at(-1)?.data).toEqual(failure.body);
		expect(
			callRuntime.mock.calls.map(([, , request]) => request.headers?.['Last-Event-ID']),
		).toEqual([undefined, 'one', 'three', 'new']);
		for (const [, , request] of callRuntime.mock.calls) {
			expect(request.path).toBe('/events?kinds=cell%2Cruntime&run_id=run-1');
		}
	});

	it('lists discovered runtimes in the catalog only for principals who may see them', async () => {
		const { request, callRuntime, reply } = fakePlatform();
		callRuntime.mockResolvedValueOnce(reply(202, { id: 'kernel', notebook_id: 'local' }));
		expect(
			(await request('PUT', '/notebooks/p1%2Fn1/runtime', { body: {}, key: 'start' })).status,
		).toBe(202);
		callRuntime.mockImplementation(async (_principal, _runtime, forwarded) =>
			forwarded.path === '/catalog'
				? reply(200, undefined, [
						{
							event: 'runtime',
							data: { runtime: { id: 'kernel', notebook_id: 'local', status: 'idle' } },
						},
					])
				: reply(200, undefined, []),
		);
		const events = await readUntilReady(await request('GET', '/events?kinds=runtime'));
		expect(events.map((event) => event.event)).toEqual(['runtime', 'ready']);
		expect(events[0].data.runtime).toEqual({
			id: 'rt-1:kernel',
			notebook_id: 'p1/n1',
			status: 'idle',
		});
		expect(events[0].data.request_id).toBeUndefined();
		expect(callRuntime.mock.calls.at(-1)![3]).toBeInstanceOf(AbortSignal);
		const probes = callRuntime.mock.calls.length;
		const hidden = await readUntilReady(
			await request('GET', '/events?kinds=runtime', { as: 'bob' }),
		);
		expect(hidden.map((event) => event.event)).toEqual(['ready']);
		expect(callRuntime.mock.calls).toHaveLength(probes);
	});

	it('discovers runtimes when the catalog is recomputed, not on every tick', async () => {
		const { request, runtimes } = fakePlatform();
		await request('PUT', '/notebooks/p1%2Fn1/runtime', { body: {}, key: 'start' });
		const stream = streamText(await request('GET', '/events?kinds=runtime'));
		try {
			await stream.until('event: ready\n');
			await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS * 5));
			expect(runtimes).toHaveBeenCalledOnce();
			// A catalog move recomputes the snapshot and its runtime discovery.
			await request('PATCH', '/notebooks/p1%2Fn1', { body: { name: 'Moved' }, key: 'rename' });
			await vi.waitFor(() => expect(runtimes).toHaveBeenCalledTimes(2), { timeout: 2_000 });
		} finally {
			await stream.cancel();
		}
	});

	it('rechecks notebook access when the catalog moves rather than on every poll', async () => {
		const { request, callRuntime, resolveNotebook } = fakePlatform();
		const stream = streamText(await request('GET', '/notebooks/p1%2Fn1/events'));
		try {
			await stream.until('event: ready\n');
			const resolved = resolveNotebook.mock.calls.length;
			const polls = callRuntime.mock.calls.length;
			await vi.waitFor(() => expect(callRuntime.mock.calls.length).toBeGreaterThan(polls + 2));
			expect(resolveNotebook.mock.calls).toHaveLength(resolved);
			await request('PATCH', '/notebooks/p1%2Fn1', { body: { name: 'Renamed' }, key: 'rename' });
			await stream.until('"name":"Renamed"');
			expect(resolveNotebook.mock.calls.length).toBeGreaterThan(resolved);
		} finally {
			await stream.cancel();
		}
	});

	it.each([null, 'editor-1'])(
		'decodes notebook and catalog snapshots through ready with attachment identity %s',
		async (identity) => {
			const { request } = fakePlatform();
			const notebook = streamText(
				await request('GET', '/notebooks/p1%2Fn1/events', {
					headers: identity === null ? {} : { 'Marimo-Attachment-Identity': identity },
				}),
			);
			try {
				await notebook.until('event: ready\n');
				const notebookEvents = parseEvents(notebook.text);
				const catalogEvents = await readUntilReady(await request('GET', '/events'));
				const attachment = snapshotAttachment(notebookEvents, notebookEvent);
				expect(attachment).toMatchObject({ identity, notebook_id: 'p1/n1' });
				expect(snapshotAttachment(catalogEvents, catalogEvent)).toEqual(attachment);
			} finally {
				await notebook.cancel();
			}
		},
	);

	it('removes the attachment when the notebook stream fails before its first poll', async () => {
		const { request, platform } = fakePlatform();
		vi.spyOn(platform, 'catalogVersion').mockRejectedValueOnce(new Error('Catalog unavailable'));
		const failed = await request('GET', '/notebooks/p1%2Fn1/events');
		expect(await failed.text()).toContain('event: effect/httpapi/stream/failure');
		const events = await readUntilReady(await request('GET', '/events?kinds=attachment'));
		expect(events.map((event) => event.event)).toEqual(['ready']);
	});

	it('tells catalog subscribers when a notebook stream client disconnects', async () => {
		const { request } = fakePlatform();
		const catalog = streamText(await request('GET', '/events?kinds=attachment'));
		try {
			await catalog.until('event: ready\n');
			const notebook = streamText(await request('GET', '/notebooks/p1%2Fn1/events'));
			await notebook.until('event: ready\n');
			await catalog.until('event: attachment\n');
			const attachment = /"attachment":\{"id":"([^"]+)"/.exec(catalog.text)![1];
			await notebook.cancel();
			await catalog.until('event: attachment.removed\n');
			expect(catalog.text.split('event: attachment.removed\n')[1]).toContain(attachment);
		} finally {
			await catalog.cancel();
		}
	});
});
