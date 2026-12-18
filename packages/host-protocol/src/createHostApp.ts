import { Hono } from 'hono';
import { requestId } from 'hono/request-id';
import { routePath } from 'hono/route';
import { z } from 'zod';
import type { Context } from 'hono';
import { sha256Hex, sleep } from './async';
import type { HostEvent } from './events';
import type {
	HostAppOptions,
	HostCatalogSnapshot,
	HostNotebookContext,
	HostNotebookRecord,
	HostPlatform,
	HostPrincipal,
	HostRequestContext,
	HostRuntimeDiscovery,
	HostRuntimeHandle,
} from './platform';
import {
	isRecord,
	acceptsEvent,
	CATALOG_KINDS,
	errorResponse,
	HostProblemError,
	mapRuntimeEvent,
	mapRuntimeProblem,
	MAX_BODY_BYTES,
	NOTEBOOK_KINDS,
	parseKinds,
	problemResponse,
	RUNTIME_ROUTES,
	UpstreamProblemError,
} from './protocol';
import type { EventKinds } from './protocol';
import { HostRetries } from './retries';
import type { HostMutationReply, HostRetryAttempt } from './retries';
import { RuntimeCatalogRefreshes } from './runtimeCatalogRefreshes';
import { CatalogStream, eventStream } from './streams';

export type HostAppEnv<P extends HostPrincipal = HostPrincipal> = {
	Variables: { requestId: string; hostPrincipal: P };
};

const ROUTE_METHODS: [RegExp, string[]][] = [
	[/^\/events$/, ['GET']],
	[/^\/notebooks$/, ['POST']],
	[/^\/notebooks\/[^/]+$/, ['PATCH', 'DELETE']],
	[/^\/notebooks\/[^/]+\/events$/, ['GET']],
	[/^\/notebooks\/[^/]+\/(?:open|runtime\/restart)$/, ['POST']],
	...RUNTIME_ROUTES.map(({ path, method }): [RegExp, string[]] => [
		new RegExp(`^/notebooks/[^/]+${path.replaceAll(/:[a-z]+/g, '[^/]+')}$`),
		[method],
	]),
	[/^\/notebooks\/[^/]+\/runtime$/, ['DELETE']],
];

async function bufferHostRequest(request: Request): Promise<Request> {
	if (!request.body) return request;
	const tooLarge = () =>
		HostProblemError.payloadTooLarge('Request body exceeds the host API limit');
	if (
		!request.headers.has('transfer-encoding') &&
		Number(request.headers.get('content-length')) > MAX_BODY_BYTES
	)
		throw tooLarge();

	let size = 0;
	const bounded = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > MAX_BODY_BYTES) throw tooLarge();
				controller.enqueue(chunk);
			},
		}),
		{ signal: request.signal },
	);
	return new Request(request, {
		method: request.method,
		body: await new Response(bounded).arrayBuffer(),
	});
}

function unmatchedRoute(c: Context) {
	// Hono includes the mount prefix in the wildcard match.
	const base = routePath(c).replace(/\/\*$/, '');
	const path = c.req.path.startsWith(base) ? c.req.path.slice(base.length) : c.req.path;
	const methods = [
		...new Set(
			ROUTE_METHODS.filter(([pattern]) => pattern.test(path)).flatMap(([, methods]) => methods),
		),
	];
	if (methods.length === 0) return HostProblemError.notFound('Route not found').toResponse();
	if (methods.includes(c.req.method))
		return HostProblemError.unsupportedOperation(
			'This operation is not implemented by this host',
		).toResponse();
	const response = HostProblemError.methodNotAllowed(
		'Method not allowed for this route',
	).toResponse();
	response.headers.set('Allow', methods.join(', '));
	return response;
}

const NotebookName = z.string().trim().min(1).max(255);
const UpdateNotebook = z
	.strictObject({ name: NotebookName.optional(), path: z.string().optional() })
	.refine((value) => Object.keys(value).length > 0);
const CreateNotebook = z.strictObject({
	project_id: z.string(),
	name: NotebookName,
	path: z.string().optional(),
});
const StartRuntime = z.strictObject({ decisions: z.record(z.string(), z.string()).optional() });
// Permission and runtime changes need not move the catalog version; they are picked up on this cadence.
const CATALOG_REFRESH_MS = 5_000;
// Bearer and notebook access are rechecked on this cadence, or sooner when the catalog moves.
const NOTEBOOK_RECHECK_MS = 30_000;
const CHANGE_CORRELATION_MS = 5 * 60_000;

function attachmentHeaders(c: Context) {
	return z
		.object({
			identity: z
				.string()
				.min(1)
				.max(128)
				.regex(/^[!-~]+$/)
				.nullable(),
			kind: z
				.string()
				.regex(/^[a-z0-9-]+$/)
				.default('client'),
			name: z.string().max(256).nullable(),
		})
		.parse({
			identity: c.req.header('Marimo-Attachment-Identity') ?? null,
			kind: c.req.header('Marimo-Attachment-Kind'),
			name: c.req.header('Marimo-Attachment-Name') || null,
		});
}

function upstreamKey(principal: HostPrincipal, key: string): string {
	return `${principal.id.length}:${principal.id}:${key}`;
}

function originalRequestId(event: HostEvent, principal: HostPrincipal): HostEvent {
	const { request_id: key, ...data } = event.data;
	if (typeof key !== 'string') return event;
	const prefix = upstreamKey(principal, '');
	return {
		...event,
		data: key.startsWith(prefix) ? { ...data, request_id: key.slice(prefix.length) } : data,
	};
}

function upstreamEventsPath(types: EventKinds, runId: string | undefined): string {
	const query = new URLSearchParams();
	// The host publishes notebook and attachment records itself and tracks runtimes from the stream.
	if (types) {
		const kinds = new Set(
			[...types].filter((kind) => kind !== 'notebook' && kind !== 'attachment'),
		);
		kinds.add('runtime');
		query.set('kinds', [...kinds].join(','));
	}
	if (runId) query.set('run_id', runId);
	const encoded = query.toString();
	return encoded ? `/events?${encoded}` : '/events';
}

function recordId(event: HostEvent, kind: string): string {
	const value = event.data[kind];
	if (!isRecord(value) || typeof value.id !== 'string')
		throw new TypeError(`Invalid ${kind} record`);
	return value.id;
}

function splitDecisions(decisions: Record<string, string> | undefined, prefix: string | undefined) {
	if (!decisions || !prefix) return { platform: decisions, runtime: decisions };
	const platform: Record<string, string> = {};
	const runtime: Record<string, string> = {};
	for (const [id, choice] of Object.entries(decisions)) {
		(id.startsWith(prefix) ? platform : runtime)[id] = choice;
	}
	return { platform, runtime };
}

export function createHostApp<
	P extends HostPrincipal,
	N extends HostNotebookContext,
	R extends HostRuntimeHandle,
	S extends HostCatalogSnapshot,
>(
	platform: HostPlatform<P, N, R, S>,
	options: HostAppOptions = {},
	extensions?: Hono<HostAppEnv<P>>,
): Hono<HostAppEnv<P>> {
	const app = new Hono<HostAppEnv<P>>();
	const challenge = `Bearer realm="${options.realm ?? 'marimo-host'}"`;
	const pollIntervalMs =
		options.pollIntervalMs !== undefined && options.pollIntervalMs >= 1
			? options.pollIntervalMs
			: 1_000;
	const toResponse = (error: unknown) => errorResponse(error, platform.errorStatus?.bind(platform));
	let retries: HostRetries | undefined;
	const runtimeRefreshes = new RuntimeCatalogRefreshes();
	const attachments = new Map<
		string,
		HostEvent & { data: { attachment: { notebook_id: string } } }
	>();
	const attachmentListeners = new Set<(event: HostEvent, notebookId: string) => void>();
	function publishAttachment(event: HostEvent, notebookId: string) {
		const live = { ...event, id: 'live', data: { ...event.data, time: new Date().toISOString() } };
		for (const listener of attachmentListeners) listener(live, notebookId);
	}
	// Runtime records observed through replies and streams, keyed by notebook ID. Process-local.
	const runtimes = new Map<string, { projectId: string; key: string; event: HostEvent }>();
	const changes = new Map<string, { key: string; principalId: string; expires: number }>();
	function rememberChange(id: string, key: string, principal: P) {
		for (const [notebookId, change] of changes) {
			if (change.expires <= Date.now()) changes.delete(notebookId);
		}
		changes.set(id, {
			key,
			principalId: principal.id,
			expires: Date.now() + CHANGE_CORRELATION_MS,
		});
	}
	const contextOf = (c: Context<HostAppEnv<P>>): HostRequestContext => ({
		request: c.req.raw,
		requestId: c.get('requestId'),
		signal: c.req.raw.signal,
	});

	app.onError((error, c) => {
		const response = toResponse(error);
		// A client that hung up surfaces as an abort; that is not a host failure.
		if (response.status >= 500 && !c.req.raw.signal.aborted) options.onError?.(error, response);
		if (response.status === 401) response.headers.set('WWW-Authenticate', challenge);
		return response;
	});
	app.use('*', requestId());
	app.use('*', async (c: Context<HostAppEnv<P>, '*'>, next) => {
		c.header('Cache-Control', 'no-store');
		const request = c.req.raw;
		const principal = await platform.authenticate(request);
		c.req.raw = await bufferHostRequest(request);
		// Uploads can outlive the credential that authorized the first byte.
		c.set(
			'hostPrincipal',
			c.req.raw === request ? principal : await platform.authenticate(c.req.raw),
		);
		await next();
	});
	app.use('*', async (c: Context<HostAppEnv<P>, '*'>, next) => {
		await platform.onAuthenticated?.(c.get('hostPrincipal'), contextOf(c));
		if (c.req.method === 'HEAD') return unmatchedRoute(c);
		await next();
	});

	async function reauthenticate(c: Context<HostAppEnv<P>>) {
		const current = await platform.authenticate(c.req.raw);
		if (current.id !== c.get('hostPrincipal').id)
			throw HostProblemError.forbidden('The authenticated user changed');
		return current;
	}

	async function mutation(
		c: Context<HostAppEnv<P>>,
		work: (key: string, attempt: HostRetryAttempt) => Promise<HostMutationReply>,
		refreshRun = false,
	) {
		const key = c.req.header('Idempotency-Key');
		if (!key || key.length > 256)
			throw HostProblemError.invalidRequest('Idempotency-Key must contain 1–256 characters');
		const fingerprint = await sha256Hex(
			JSON.stringify([
				c.req.method,
				c.req.path,
				c.req.header('If-Match') ?? '',
				await c.req.text(),
			]),
		);
		const principal = c.get('hostPrincipal');
		const result = await (retries ??= new HostRetries(platform.retries, toResponse)).execute(
			principal.id,
			key,
			fingerprint,
			(attempt) => work(key, attempt),
			refreshRun,
			c.req.raw.signal,
		);
		let body = result.body;
		if (
			result.replayed &&
			result.status < 400 &&
			(c.req.method === 'PATCH' || c.req.path.endsWith('/notebooks')) &&
			body &&
			typeof body === 'object' &&
			'id' in body &&
			typeof body.id === 'string'
		) {
			// A stored receipt carries the operations of its first call; permissions may have changed.
			const { record } = await platform.resolveNotebook(principal, body.id);
			body = { ...body, operations: record.operations };
		}
		if (result.status >= 400) {
			const response = problemResponse(body, result.status);
			if (result.status === 401) response.headers.set('WWW-Authenticate', challenge);
			return response;
		}
		return body === undefined
			? new Response(null, { status: result.status })
			: Response.json(body, { status: result.status });
	}

	function rememberRuntime(events: HostEvent[], runtime: HostRuntimeHandle) {
		for (const raw of events) {
			const event = mapRuntimeEvent(raw, runtime.notebookId, runtime.key);
			if (event.event === 'runtime')
				runtimes.set(runtime.notebookId, { projectId: runtime.projectId, key: runtime.key, event });
			if (event.event === 'runtime.removed') runtimes.delete(runtime.notebookId);
		}
	}

	async function discoverRuntime(principal: P, connect: () => Promise<R>, signal: AbortSignal) {
		const runtime = await connect();
		await runtimeRefreshes.refresh(
			runtime.key,
			async (refreshSignal) => {
				try {
					const reply = await platform.callRuntime(
						principal,
						runtime,
						{ method: 'GET', path: '/catalog' },
						refreshSignal,
						{ keepAlive: false },
					);
					runtimes.delete(runtime.notebookId);
					rememberRuntime(reply.events ?? [], runtime);
				} catch (error) {
					const status = toResponse(error).status;
					if (status !== 503 && status !== 409) throw error;
					runtimes.delete(runtime.notebookId);
				}
			},
			signal,
		);
	}

	async function discoverRuntimes(
		visible: ReadonlySet<string>,
		snapshot: S,
		principal: P,
		signal: AbortSignal,
	) {
		const discovered = await platform.runtimes(principal, snapshot, visible, signal);
		await Promise.all(
			discovered.map(async ({ connect, authorized }) => {
				if (!connect || !authorized) return;
				try {
					await discoverRuntime(principal, connect, signal);
				} catch {
					signal.throwIfAborted();
				}
			}),
		);
		return discovered;
	}

	function appendRuntimes(
		current: HostEvent[],
		discovered: readonly HostRuntimeDiscovery<R>[],
		principal: P,
		prune: boolean,
	) {
		const projects = new Set(
			current
				.filter((event) => event.event === 'project')
				.map((event) => recordId(event, 'project')),
		);
		for (const [notebookId, known] of runtimes) {
			if (!projects.has(known.projectId)) continue;
			const match = discovered.find(
				(entry) => entry.key === known.key && entry.notebookId === notebookId,
			);
			if (!match) {
				if (prune) runtimes.delete(notebookId);
			} else if (match.authorized) current.push(originalRequestId(known.event, principal));
		}
	}

	app.get('/events', async (c) => {
		const types = parseKinds(c.req.query('kinds'), CATALOG_KINDS);
		const requester = c.get('hostPrincipal');
		const host = types?.size === 1 && types.has('host') ? platform.staticHost : undefined;
		async function initialCatalog() {
			await platform.initializeResources?.(requester);
			const catalog = await platform.catalog(requester, c.req.raw.signal);
			return { catalog, version: await platform.catalogVersion(requester) };
		}
		const initial = host ? { host } : await initialCatalog();
		const nextPrincipal = async (signal: AbortSignal) => {
			await sleep(pollIntervalMs, signal);
			return reauthenticate(c);
		};
		return eventStream(
			c.req.raw,
			async (send, signal) => {
				const stream = new CatalogStream(types);
				const reset = c.req.header('Last-Event-ID')
					? send({ event: 'reset', data: {} })
					: undefined;
				if ('host' in initial) {
					await reset;
					await stream.update([{ event: 'host', data: initial }], send, true);
					while (!signal.aborted) await nextPrincipal(signal);
					return;
				}
				let { catalog, version } = initial;
				let principal = requester;
				const pending: { event: HostEvent; notebookId: string }[] = [];
				const listener = (event: HostEvent, notebookId: string) => {
					if (pending.length < 10_000) pending.push({ event, notebookId });
				};
				attachmentListeners.add(listener);
				try {
					await reset;
					let first = true;
					let refreshed = Date.now();
					// Discovery re-authorizes every running session, so it follows the catalog cadence.
					let discovered: HostRuntimeDiscovery<R>[] | undefined;
					while (!signal.aborted) {
						const current = catalog.events.map((event) => ({ ...event, data: { ...event.data } }));
						const ids = new Set(
							current.filter((e) => e.event === 'notebook').map((e) => recordId(e, 'notebook')),
						);
						if (acceptsEvent(types, 'runtime')) {
							const fresh = discovered === undefined;
							discovered ??= await discoverRuntimes(ids, catalog, principal, signal);
							appendRuntimes(current, discovered, principal, fresh);
						}
						for (const attachment of attachments.values()) {
							if (ids.has(attachment.data.attachment.notebook_id)) current.push(attachment);
						}
						for (const event of current) {
							if (event.event !== 'notebook') continue;
							const id = recordId(event, 'notebook');
							const change = changes.get(id);
							if (!first && change?.principalId === requester.id && change.expires > Date.now())
								event.data.request_id = change.key;
							else if (change && change.expires <= Date.now()) changes.delete(id);
						}
						await stream.update(current, send, first);
						for (const change of pending.splice(0)) {
							if (ids.has(change.notebookId)) await stream.change(change.event, send);
						}
						first = false;
						principal = await nextPrincipal(signal);
						const next = await platform.catalogVersion(principal);
						if (next !== version || Date.now() - refreshed >= CATALOG_REFRESH_MS) {
							catalog = await platform.catalog(principal, signal);
							discovered = undefined;
							version = next;
							refreshed = Date.now();
						}
					}
				} finally {
					attachmentListeners.delete(listener);
				}
			},
			toResponse,
		);
	});

	app.use('*', async (c: Context<HostAppEnv<P>, '*'>, next) => {
		await platform.initializeResources?.(c.get('hostPrincipal'));
		await next();
	});

	app.post('/notebooks', async (c) => {
		const principal = c.get('hostPrincipal');
		const input = CreateNotebook.parse(await c.req.json());
		const create = await platform.createNotebook(principal, input, contextOf(c));
		return mutation(c, async (key, attempt) => {
			const record = await create.commit(attempt);
			rememberChange(record.id, key, principal);
			return { status: 201, body: record };
		});
	});

	app.patch('/notebooks/:id', async (c) => {
		const principal = c.get('hostPrincipal');
		const input = UpdateNotebook.parse(await c.req.json());
		const notebook = await platform.resolveNotebook(principal, c.req.param('id'));
		const update = await platform.updateNotebook(
			principal,
			notebook,
			input,
			c.req.header('If-Match'),
			contextOf(c),
		);
		return mutation(c, async (key, attempt) => {
			const record = await update.commit(attempt);
			rememberChange(record.id, key, principal);
			return { status: 200, body: record };
		});
	});

	async function authorizedNotebook(c: Context<HostAppEnv<P>>, operation: string, principal: P) {
		const notebook = await platform.resolveNotebook(principal, c.req.param('id')!);
		if (!notebook.record.operations.includes(operation))
			throw HostProblemError.forbidden('This credential cannot perform the notebook operation');
		return notebook;
	}

	for (const route of RUNTIME_ROUTES) {
		app.on(route.method, `/notebooks/:id${route.path}`, async (c) => {
			const principal = c.get('hostPrincipal');
			const notebook = await authorizedNotebook(c, route.operation, principal);
			const body: unknown =
				route.method === 'DELETE' || route.operation === 'runtime.interrupt'
					? undefined
					: await c.req.json();
			const start = route.operation === 'runtime.start' ? StartRuntime.parse(body) : undefined;
			const decisions = splitDecisions(start?.decisions, platform.decisionPrefix);
			const params = c.req.param() as Record<string, string | undefined>;
			const path = route.path.replace(/:(run|input)\b/, (_match, name: string) =>
				encodeURIComponent(params[name] ?? ''),
			);
			return mutation(
				c,
				async (key, attempt) => {
					const runtime = attempt.sessionId
						? await platform.runtimeByKey(principal, notebook, attempt.sessionId)
						: route.provision
							? await platform.ensureRuntime(
									principal,
									notebook,
									{ decisions: decisions.platform, key },
									contextOf(c),
								)
							: await platform.existingRuntime(principal, notebook);
					await attempt.bindSession(runtime.key);
					// Provisioning or waiting for a retry claim can outlast the original grants.
					const current = await reauthenticate(c);
					await authorizedNotebook(c, route.operation, current);
					const ifMatch = c.req.header('If-Match');
					const reply = await platform.callRuntime(
						current,
						runtime,
						{
							method: route.method,
							redispatchBefore: attempt.redispatchBefore,
							path,
							body: start ? { ...start, decisions: decisions.runtime } : body,
							headers: {
								'Idempotency-Key': upstreamKey(principal, key),
								...(ifMatch ? { 'If-Match': ifMatch } : {}),
							},
						},
						c.req.raw.signal,
						{ keepAlive: true },
					);
					if (reply.status >= 400)
						return {
							status: reply.status,
							body: mapRuntimeProblem(reply.body, runtime.notebookId),
						};
					const kind = route.event;
					const mapped = mapRuntimeEvent(
						{ event: kind, data: { [kind]: reply.body } },
						runtime.notebookId,
						runtime.key,
					);
					if (kind === 'runtime')
						rememberRuntime(
							[
								{
									event: kind,
									data: { runtime: reply.body, request_id: upstreamKey(principal, key) },
								},
							],
							runtime,
						);
					return { status: reply.status, body: mapped.data[kind] };
				},
				route.operation === 'runtime.run' || route.operation === 'runtime.execute',
			);
		});
	}

	app.get('/notebooks/:id/events', async (c) => {
		const types = parseKinds(c.req.query('kinds'), NOTEBOOK_KINDS);
		const runId = c.req.query('run_id');
		if (runId === '') throw HostProblemError.invalidRequest('run_id must not be empty');
		const principal = c.get('hostPrincipal');
		let checked = Date.now();
		const notebook = await authorizedNotebook(c, 'runtime.start', principal);
		const record = notebook.record;
		const metadata = attachmentHeaders(c);
		const runtime = await platform.ensureRuntime(principal, notebook, {}, contextOf(c));
		const path = upstreamEventsPath(types, runId);
		const call = (user: P, headers: Record<string, string>, signal: AbortSignal) =>
			platform.callRuntime(user, runtime, { method: 'GET', path, headers }, signal, {
				keepAlive: true,
			});
		const first = await call(principal, {}, c.req.raw.signal);
		if (first.status !== 200) {
			const response = problemResponse(mapRuntimeProblem(first.body, record.id), first.status);
			if (first.status === 401) response.headers.set('WWW-Authenticate', challenge);
			return response;
		}
		const createdAt = new Date().toISOString();
		const attachment = {
			id: crypto.randomUUID(),
			notebook_id: record.id,
			...metadata,
			created_at: createdAt,
			since: createdAt,
		};
		const attachmentEvent = { event: 'attachment', data: { attachment } };
		return eventStream(
			c.req.raw,
			async (send, signal) => {
				attachments.set(attachment.id, attachmentEvent);
				publishAttachment(attachmentEvent, record.id);
				const pendingAttachments: HostEvent[] = [];
				const listener = (event: HostEvent, notebookId: string) => {
					if (notebookId === record.id && pendingAttachments.length < 10_000)
						pendingAttachments.push(event);
				};
				attachmentListeners.add(listener);
				let latestNotebook: HostNotebookRecord = record;
				let user = principal;
				const recheck = async () => {
					user = await reauthenticate(c);
					latestNotebook = (await authorizedNotebook(c, 'runtime.start', user)).record;
					checked = Date.now();
				};
				let sequence = 0;
				const epoch = crypto.randomUUID();
				const emit = async (event: HostEvent) => {
					// A sandbox read or backpressured write can span the recheck interval.
					if (Date.now() - checked >= NOTEBOOK_RECHECK_MS) await recheck();
					if (acceptsEvent(types, event.event))
						await send({ ...event, ...(event.id ? { id: `${epoch}:${++sequence}` } : {}) });
				};
				const emitSnapshot = async () => {
					const snapshotAttachments = [...attachments.values()].filter(
						(event) => event.data.attachment.notebook_id === record.id,
					);
					// The snapshot includes earlier changes; queue only changes after this boundary.
					pendingAttachments.length = 0;
					await emit({ event: 'notebook', data: { notebook: latestNotebook } });
					for (const event of snapshotAttachments) await emit(event);
				};
				let cursor: string | undefined;
				let batch = first;
				let initial = true;
				try {
					let version = await platform.catalogVersion(user);
					if (Date.now() - checked >= NOTEBOOK_RECHECK_MS) await recheck();
					let previousNotebook = JSON.stringify(latestNotebook);
					if (c.req.header('Last-Event-ID')) await emit({ event: 'reset', data: {} });
					await emitSnapshot();
					while (!signal.aborted) {
						if (batch.status !== 200)
							throw new UpstreamProblemError(
								batch.status,
								mapRuntimeProblem(batch.body, record.id),
							);
						rememberRuntime(batch.events ?? [], { ...runtime, notebookId: record.id });
						for (const raw of batch.events ?? []) {
							if (raw.id) cursor = raw.id;
							if (
								['notebook', 'attachment', 'attachment.removed', 'host', 'project'].includes(
									raw.event,
								)
							)
								continue;
							if (raw.event === 'ready' && !initial) continue;
							if (raw.event === 'reset') {
								initial = true;
								await recheck();
								previousNotebook = JSON.stringify(latestNotebook);
								await emit(raw);
								await emitSnapshot();
								continue;
							}
							await emit(originalRequestId(mapRuntimeEvent(raw, record.id, runtime.key), user));
							if (raw.event === 'ready') initial = false;
						}
						for (const event of pendingAttachments.splice(0)) await emit(event);
						await sleep(100, signal);
						const next = await platform.catalogVersion(user);
						if (next !== version || Date.now() - checked >= NOTEBOOK_RECHECK_MS) {
							version = next;
							await recheck();
						}
						if (JSON.stringify(latestNotebook) !== previousNotebook) {
							previousNotebook = JSON.stringify(latestNotebook);
							await emit({
								event: 'notebook',
								id: 'live',
								data: { notebook: latestNotebook, time: new Date().toISOString() },
							});
						}
						batch = await call(user, cursor ? { 'Last-Event-ID': cursor } : {}, signal);
					}
				} finally {
					attachmentListeners.delete(listener);
					attachments.delete(attachment.id);
					publishAttachment(
						{ event: 'attachment.removed', data: { id: attachment.id } },
						record.id,
					);
				}
			},
			toResponse,
		);
	});

	if (extensions) app.route('/', extensions);
	app.all('*', unmatchedRoute);
	return app;
}
