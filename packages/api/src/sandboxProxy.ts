import { appJobsEndpoint } from './jobs/appJobsEndpoint';
import { deploymentState, withRequestMemo } from './requestMemo';
/**
 * HTTP and WebSocket proxies share admission checks. Each request keeps its own
 * path and query. The Node relay closes sockets at the returned authorization deadline.
 */
import type { MiddlewareHandler } from 'hono';
import {
	AppPoolService,
	APP_JOB_CREDENTIAL_REFRESH_WINDOW_MS,
	signAppJobCredential,
	LazyMap,
	sessionMode,
	sessionResourceNotebookId,
	NotFoundError,
	ProxyExposure,
	UnavailableError,
	SessionId,
	reconnectSessionSandbox,
	editorPageGrantFromCookies,
	renderEditorPage,
	sessionPersistsEdits,
	sleep as defaultSleep,
	SingleFlight,
	withAbortSignal,
	withDeadline,
	verifyEditorPageGrant,
	verifyProxyToken,
} from '@marimo-hub/core';
import type {
	SessionAdmissionRecord,
	AuthenticatedPrincipal,
	NotebookId,
	ProjectId,
} from '@marimo-hub/core';
import type { ApiDeps, HonoEnv } from './context';
import { errorMetadataChain, logEvent } from './log';
import { SANDBOX_PROXY_PREFIXES } from './proxyRoutes';
import {
	assertSessionPreviewActive,
	authorizationService,
	fail,
	principalDeadline,
	rejectsMcpOnlyCredential,
	resolvePublicBaseUrlFor,
	sessionCaptureCoordinator,
} from './shared';

/** Outcome of routing a `/proxy/<token>/…` request. */
export type ProxyDecision =
	| { kind: 'pass' } // Not a proxy path — let the normal app handle it.
	| {
			kind: 'reject';
			status: 400 | 401 | 403 | 404 | 410 | 503;
			code:
				| 'BAD_REQUEST'
				| 'UNAUTHORIZED'
				| 'USER_SUSPENDED'
				| 'FORBIDDEN'
				| 'NOT_FOUND'
				| 'GONE'
				| 'SERVICE_UNAVAILABLE';
			message: string;
	  }
	| {
			kind: 'forward';
			targetUrl: string;
			sessionId: string;
			projectId?: ProjectId;
			kernelAuthToken?: string;
			appJobCredential?: string;
			appJobsEndpoint?: string;
			authorizationDeadline?: number;
	  };

/** An authorized request for an editor whose sandbox is still starting. */
type Starting = {
	kind: 'starting';
	sessionId: SessionId;
	projectId: ProjectId;
	notebookId: NotebookId;
	authorizationDeadline: number;
	awaitingRecord?: true;
};

type Rejection = Extract<ProxyDecision, { kind: 'reject' }>;
/** A rejection because no session record exists, which a start request may be about to create. */
type MissingSession = Rejection & { missingSession: true };
type Admission = Omit<Extract<ProxyDecision, { kind: 'forward' }>, 'targetUrl'> & {
	originUrl: string;
	proxyPath: 'strip-prefix' | 'preserve-prefix';
	cacheable: boolean;
	assignmentGenerations?: string[];
};
type CachedAdmission = { admission: Admission; expiresAt: number };
type AdmissionCache = LazyMap<string, CachedAdmission>;
type Session = Awaited<ReturnType<ApiDeps['services']['sessions']['getSession']>>;

const ADMISSION_TTL_MS = 5_000;

// Thrown so that neither a rejection nor a starting session enters the admission cache.
class AdmissionRejectedError extends Error {
	constructor(readonly decision: Rejection | Starting) {
		super(decision.kind);
		this.name = 'AdmissionRejectedError';
	}
}

const admissionCache = deploymentState(
	(): AdmissionCache => new LazyMap<string, CachedAdmission>({ maxSize: 10_000 }),
);

function getFreshAdmission(
	cache: AdmissionCache,
	key: string,
	now?: number,
): CachedAdmission | undefined {
	const cached = cache.getIfPresent(key);
	if (cached && cached.expiresAt <= (now ?? Date.now())) {
		cache.delete(key);
		return undefined;
	}
	return cached;
}

function editorPageGrant(request: Request, secret: string) {
	const token = editorPageGrantFromCookies(request.headers.get('cookie'));
	return token ? verifyEditorPageGrant(secret, token) : null;
}

function rejectProxy(
	status: Rejection['status'],
	code: Rejection['code'],
	message: string,
): Rejection {
	return { kind: 'reject', status, code, message };
}

const PROXY_PREFIX = new RegExp(`^${SANDBOX_PROXY_PREFIXES.kernel}/([^/]+)`);
const SURFACE_PROXY_PREFIX = new RegExp(`^${SANDBOX_PROXY_PREFIXES.surface}/([^/]+)/([^/]+)`);

/** Strip a trailing slash so we can concatenate an origin with a path cleanly. */
function trimTrailingSlash(s: string): string {
	return s.endsWith('/') ? s.slice(0, -1) : s;
}

/**
 * Token, authentication, and suspension checks run on every request.
 * Successful editor admissions expire after 5 s. Stops, role revocations,
 * project deletion, and label changes can take that long to block access.
 * Apps and previews require fresh checks. Suspension uses IdentityService's
 * stale-while-revalidate cache (`ACTIVE_SUSPENSION_FRESH_MS` fresh,
 * `ACTIVE_SUSPENSION_MAX_AGE_MS` maximum age). Session and subject-context
 * deadlines apply even on cache hits.
 */
export async function authorizeProxyRequest(
	request: Request,
	rawDeps: ApiDeps,
	issueJobCredential?: boolean,
): Promise<ProxyDecision>;
export async function authorizeProxyRequest(
	request: Request,
	rawDeps: ApiDeps,
	issueJobCredential: boolean,
	admitStarting: boolean,
): Promise<ProxyDecision | Starting>;
export async function authorizeProxyRequest(
	request: Request,
	rawDeps: ApiDeps,
	issueJobCredential = true,
	admitStarting = false,
): Promise<ProxyDecision | Starting> {
	const url = new URL(request.url);
	const kernelMatch = PROXY_PREFIX.exec(url.pathname);
	const surfaceMatch = SURFACE_PROXY_PREFIX.exec(url.pathname);
	if (!kernelMatch && !surfaceMatch) return { kind: 'pass' };

	// The proxy signing secret travels with the ProxyExposure (subdomain mode has none).
	const exposure = rawDeps.sandbox.exposure;
	const secret = exposure instanceof ProxyExposure ? exposure.signingSecret : undefined;
	if (!secret) {
		// Proxy mode isn't configured (e.g. subdomain deployment) — a `/proxy/*` URL
		// here is not a kernel route; treat it as a normal (likely 404) app path.
		return { kind: 'pass' };
	}

	const deps = withRequestMemo(rawDeps);
	const token = (kernelMatch ?? surfaceMatch)![1];
	const verified = await verifyProxyToken(token, secret);
	if (!verified) {
		return rejectProxy(403, 'FORBIDDEN', 'Invalid sandbox token');
	}
	const { projectId, sessionId } = verified;

	const user = await deps.authenticator.authenticate(request);
	if (!user) {
		return rejectProxy(401, 'UNAUTHORIZED', 'Authentication required');
	}
	if (rejectsMcpOnlyCredential(user)) {
		return rejectProxy(401, 'UNAUTHORIZED', 'MCP tokens cannot access the REST API');
	}

	const surfaceId = surfaceMatch?.[2];
	const cache = admissionCache(deps);
	// Grants, groups, email-based admin policy, and context references can differ
	// between credentials belonging to the same user.
	const key = JSON.stringify([
		projectId,
		sessionId,
		surfaceId,
		user.id,
		user.email,
		user.credential,
		user.entitlements,
		user.groups,
		user.entitlementsExpiresAt,
	]);
	const credentialDeadline = principalDeadline(user);
	const startedAt = Date.now();
	const cached = getFreshAdmission(cache, key, startedAt);
	// A request joining an in-flight load reuses that load's session read.
	const sessionRead =
		cached || cache.hasPending(key)
			? undefined
			: deps.services.sessions.getSession(projectId, sessionId);
	// Suspension can return before this speculative read settles.
	void sessionRead?.catch(() => {});

	// Proxy traffic bypasses the API auth middleware, so both HTTP and WebSocket
	// forwarding enforce suspension here.
	try {
		if (await deps.services.identities.isSuspended(user.id)) {
			return rejectProxy(403, 'USER_SUSPENDED', 'User account is suspended');
		}
	} catch (err) {
		if (err instanceof UnavailableError) {
			return rejectProxy(503, 'SERVICE_UNAVAILABLE', 'Unable to verify account suspension status');
		}
		throw err;
	}

	// Suspension verification can outlast the cached admission.
	const fresh = getFreshAdmission(cache, key);

	let admission: Admission;
	try {
		const load = async () => {
			// Suspension latency must not extend the speculative read's freshness window.
			const freshSessionRead =
				sessionRead && Date.now() < startedAt + ADMISSION_TTL_MS
					? sessionRead
					: deps.services.sessions.getSession(projectId, sessionId);
			const result = await loadAdmission(
				deps,
				user,
				projectId,
				sessionId,
				surfaceId,
				freshSessionRead,
			);
			if (result.kind !== 'forward') throw new AdmissionRejectedError(result);
			return {
				admission: result,
				expiresAt: Math.min(
					startedAt + (result.cacheable ? ADMISSION_TTL_MS : 0),
					credentialDeadline,
				),
			};
		};
		// One disconnected caller must not cancel the shared admission load.
		const loaded = fresh ?? (await withAbortSignal(cache.getOrLoad(key, load), request.signal));
		admission = loaded.admission;
	} catch (error) {
		if (request.signal.aborted) return rejectProxy(400, 'BAD_REQUEST', 'Request cancelled');
		if (!(error instanceof AdmissionRejectedError)) throw error;
		// Callers with different policies share one load, so each applies its own policy here.
		const { decision } = error;
		if (decision.kind === 'starting')
			return admitStarting ? decision : rejectProxy(410, 'GONE', 'Session is no longer running');
		if ('missingSession' in decision) {
			const grant =
				admitStarting && deps.sandbox.instantNotebookPreview === true && !surfaceId
					? await editorPageGrant(request, secret)
					: null;
			// Before admission, the signed grant supplies the session identity for the proxy check.
			if (
				grant?.sessionId === sessionId &&
				grant.projectId === projectId &&
				grant.userId === user.id
			) {
				const access = await authorizeSessionProxy(deps, user, projectId, grant.notebookId, {
					user_id: user.id,
					mode: 'edit',
					ephemeral: false,
				});
				if ('kind' in access) return access;
				const expiresAt = Math.min(grant.expiresAt, access.deadline);
				if (!(Date.now() < expiresAt)) return rejectProxy(404, 'NOT_FOUND', 'Session not found');
				return {
					kind: 'starting',
					sessionId,
					projectId,
					notebookId: grant.notebookId,
					authorizationDeadline: expiresAt,
					awaitingRecord: true,
				};
			}
			return rejectProxy(decision.status, decision.code, decision.message);
		}
		return decision;
	}
	if (!(Date.now() < credentialDeadline)) {
		cache.delete(key);
		return rejectProxy(401, 'UNAUTHORIZED', 'Authentication expired');
	}
	if (
		admission.authorizationDeadline !== undefined &&
		!(Date.now() < admission.authorizationDeadline)
	) {
		cache.delete(key);
		return rejectProxy(410, 'GONE', 'Session authorization has expired');
	}
	const { originUrl, proxyPath, cacheable, assignmentGenerations, ...forward } = admission;
	if (!cacheable) cache.delete(key);
	const upstreamPath =
		surfaceMatch && proxyPath === 'strip-prefix'
			? url.pathname.slice(surfaceMatch[0].length) || '/'
			: url.pathname;
	let appJobAccess = {};
	if (
		issueJobCredential &&
		assignmentGenerations?.length &&
		!surfaceMatch &&
		deps.jobs &&
		['sso', 'development'].includes(user.credential.kind)
	) {
		const endpoint = appJobsEndpoint(deps, request);
		const refreshUntil = Math.min(
			Date.now() + APP_JOB_CREDENTIAL_REFRESH_WINDOW_MS,
			credentialDeadline,
		);
		appJobAccess = {
			appJobsEndpoint: endpoint,
			appJobCredential: await signAppJobCredential(
				{ principal: user, routingToken: token, assignmentGenerations, endpoint, refreshUntil },
				secret,
			),
		};
	}
	return {
		...forward,
		...appJobAccess,
		targetUrl: `${trimTrailingSlash(originUrl)}${upstreamPath}${url.search}`,
	};
}

async function authorizeSessionProxy(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	projectId: ProjectId,
	notebookId: NotebookId,
	session: SessionAdmissionRecord | Session,
	surfaceId?: string,
) {
	const projectRead = deps.services.projects.getProject(projectId, { consistency: 'validated' });
	// Handle notebook failures even when a project failure returns before this read settles.
	const notebookRead = (async () => {
		if ('session_id' in session) await assertSessionPreviewActive(deps, projectId, session);
		return deps.services.notebooks.getSecurityLabels(projectId, notebookId, {
			consistency: 'validated',
		});
	})().then(
		(value) => ({ status: 'fulfilled' as const, value }),
		(reason: unknown) => ({ status: 'rejected' as const, reason }),
	);
	let project;
	try {
		project = await projectRead;
	} catch {
		// A session whose project is gone is unreachable, like a missing session.
		return rejectProxy(404, 'NOT_FOUND', 'Session not found');
	}
	// Storage outages must not look like missing notebooks.
	const notebookResult = await notebookRead;
	if (notebookResult.status === 'rejected') {
		if (notebookResult.reason instanceof NotFoundError) {
			return rejectProxy(404, 'NOT_FOUND', 'Session not found');
		}
		return rejectProxy(503, 'SERVICE_UNAVAILABLE', 'Session authorization could not be verified');
	}
	const notebookLabels = notebookResult.value;
	// Hide resource existence for lifecycle, label, and credential denials.
	const decision = await authorizationService(deps).authorize(
		user,
		surfaceId ? 'session.surface' : 'session.proxy',
		{ kind: 'session', project, session, notebookLabels },
	);
	if (!decision.allowed) {
		if (
			decision.category === 'lifecycle' ||
			decision.category === 'constraint' ||
			decision.category === 'credential-resource'
		) {
			return rejectProxy(404, 'NOT_FOUND', 'Session not found');
		}
		return rejectProxy(
			403,
			'FORBIDDEN',
			surfaceId
				? 'Not authorized to use this session surface'
				: 'Not authorized to attach this session',
		);
	}

	const contextDeadline = decision.subjectContextExpiresAt;
	return {
		deadline: Math.min(
			principalDeadline(user),
			contextDeadline === undefined ? Infinity : Date.parse(contextDeadline),
		),
	};
}

async function loadAdmission(
	deps: ApiDeps,
	user: AuthenticatedPrincipal,
	projectId: ProjectId,
	sessionId: SessionId,
	surfaceId: string | undefined,
	sessionRead: Promise<Session>,
): Promise<Admission | Rejection | Starting> {
	let session;
	try {
		session = await sessionRead;
	} catch (error) {
		const rejection = rejectProxy(404, 'NOT_FOUND', 'Session not found');
		if (!(error instanceof NotFoundError)) return rejection;
		const missing: MissingSession = { ...rejection, missingSession: true };
		return missing;
	}

	// Decided by deployment and session alone, never by the caller: concurrent callers share
	// this result.
	const starting =
		deps.sandbox.instantNotebookPreview === true &&
		!surfaceId &&
		session.status === 'starting' &&
		sessionMode(session) === 'edit' &&
		// A temporary editor starts from the revision chosen at its admission, which a save
		// by the persistent editor can leave behind the notebook's current page.
		!session.ephemeral &&
		!session.origin;
	if (session.status !== 'running' && !starting) {
		return rejectProxy(410, 'GONE', 'Session is no longer running');
	}
	const authorizationDeadline =
		session.authorization_expires_at === undefined
			? Infinity
			: Date.parse(session.authorization_expires_at);
	if (!(Date.now() < authorizationDeadline)) {
		return rejectProxy(410, 'GONE', 'Session authorization has expired');
	}

	const surfaceState = surfaceId ? session.surfaces?.[surfaceId] : undefined;
	const originUrl = surfaceId
		? surfaceState?.status === 'ready'
			? surfaceState.origin_url
			: undefined
		: session.sandbox_origin_url;
	if (!originUrl && !starting) {
		// Running but no origin recorded — the session was provisioned under a
		// different exposure mode. Not reachable via the proxy.
		return rejectProxy(
			503,
			'SERVICE_UNAVAILABLE',
			surfaceId
				? 'Session surface is not reachable via the proxy'
				: 'Session is not reachable via the proxy',
		);
	}

	const access = await authorizeSessionProxy(
		deps,
		user,
		projectId,
		sessionResourceNotebookId(session),
		session,
		surfaceId,
	);
	if ('kind' in access) return access;

	const effectiveDeadline = Math.min(authorizationDeadline, access.deadline);

	if (starting || !originUrl)
		return {
			kind: 'starting',
			sessionId,
			projectId: session.project_id,
			notebookId: sessionResourceNotebookId(session),
			authorizationDeadline: effectiveDeadline,
		};

	let assignmentGenerations: string[] | undefined;
	if (sessionMode(session) === 'app') {
		try {
			const view = await new AppPoolService(
				deps.bucket,
				deps.services.sessions,
				deps.policy.appPool,
				deps.metrics,
			).view(projectId, session.notebook_id);
			const allowed = view.canAccess(user.id, sessionId, !session.app_pool);
			if (!session.preview)
				assignmentGenerations = view.activeAssignmentGenerations(user.id, sessionId);
			if (!allowed) {
				return rejectProxy(410, 'GONE', 'The app assignment expired. Open the app again.');
			}
		} catch {
			return rejectProxy(503, 'SERVICE_UNAVAILABLE', 'Session authorization could not be verified');
		}
	}
	// Legacy records without proxy_path use the configured VS Code flavor.
	const proxyPath =
		surfaceState?.proxy_path ??
		(surfaceId === 'vscode' && deps.sandbox.surfaces?.vscode?.flavor === 'openvscode'
			? 'preserve-prefix'
			: 'strip-prefix');
	return {
		kind: 'forward',
		originUrl,
		proxyPath,
		assignmentGenerations,
		cacheable: sessionMode(session) !== 'app' && session.origin?.type !== 'preview',
		sessionId,
		projectId: session.project_id,
		...(!surfaceId && session.kernel_auth_token
			? { kernelAuthToken: session.kernel_auth_token }
			: {}),
		...(effectiveDeadline !== Infinity ? { authorizationDeadline: effectiveDeadline } : {}),
	};
}

/** Hop-by-hop headers that must not be copied across a proxy (RFC 7230 §6.1). */
const HOP_BY_HOP = new Set([
	'connection',
	'keep-alive',
	'proxy-authenticate',
	'proxy-authorization',
	'te',
	'trailer',
	'transfer-encoding',
	'upgrade',
	'host',
]);

/**
 * Notebook code can read request headers. HTTP and WebSocket proxies strip hub
 * credentials, including Access assertions, service tokens, and cookies.
 * Only the session's kernel token reaches the notebook, plus, for app sessions, the
 * endpoint-bound app-jobs credential that `/api/app-jobs/v1` alone accepts.
 */
export const CREDENTIAL_HEADERS = new Set([
	'cookie',
	'x-mhub-app-jobs-credential',
	'x-mhub-app-jobs-url',
	'authorization',
	'x-goog-iap-jwt-assertion',
	'x-forwarded-email',
	'x-forwarded-user',
	'cf-access-jwt-assertion',
	'cf-access-client-id',
	'cf-access-client-secret',
]);

/** Kernel cookies share the hub origin and can overwrite the caller's hub session. */
export const UNSAFE_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);

export function isCredentialHeader(name: string, additional: readonly string[] = []): boolean {
	const lower = name.toLowerCase();
	return (
		CREDENTIAL_HEADERS.has(lower) || additional.some((header) => header.toLowerCase() === lower)
	);
}

function requestHeaders(
	request: Request,
	targetUrl: string,
	kernelAuthToken?: string,
	credentialHeaders?: readonly string[],
): Headers {
	const out = new Headers();
	request.headers.forEach((value, key) => {
		const k = key.toLowerCase();
		if (!HOP_BY_HOP.has(k) && !isCredentialHeader(k, credentialHeaders)) out.set(key, value);
	});
	// marimo validates a request's Origin against its own host; present the kernel
	// origin so the proxied request reads as same-origin (Host is set by `fetch`).
	out.set('origin', new URL(targetUrl).origin);
	if (kernelAuthToken) out.set('authorization', `Bearer ${kernelAuthToken}`);
	return out;
}

function responseHeaders(headers: Headers): Headers {
	const out = new Headers();
	// The Node entrypoint requests identity upstream and compresses downstream.
	// If an upstream still encodes its body, fetch decodes it but retains these
	// headers; drop them to prevent double decoding or truncation.
	const decoded = headers.has('content-encoding');
	headers.forEach((value, key) => {
		const k = key.toLowerCase();
		if (HOP_BY_HOP.has(k) || UNSAFE_RESPONSE_HEADERS.has(k)) return;
		if (decoded && (k === 'content-encoding' || k === 'content-length')) return;
		out.set(key, value);
	});
	return out;
}

/** Upstream statuses that mean "a gateway between hub and kernel failed", not the kernel itself. */
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/**
 * Stream HTTP responses. The Node entrypoint handles WebSocket upgrades.
 * GET and HEAD retry once after transport errors, such as closed keep-alive
 * connections. Other methods cannot retry because their body stream is consumed.
 */
export async function forwardHttp(
	request: Request,
	targetUrl: string,
	sessionId?: string,
	kernelAuthToken?: string,
	credentialHeaders?: readonly string[],
	appJobs?: { appJobCredential?: string; appJobsEndpoint?: string },
): Promise<Response> {
	const headers = requestHeaders(request, targetUrl, kernelAuthToken, credentialHeaders);
	const init: RequestInit & { duplex?: 'half' } = {
		method: request.method,
		headers,
		redirect: 'manual',
	};
	if (appJobs?.appJobCredential && appJobs.appJobsEndpoint) {
		headers.set('x-mhub-app-jobs-credential', appJobs.appJobCredential);
		headers.set('x-mhub-app-jobs-url', appJobs.appJobsEndpoint);
	}
	const retryable = request.method === 'GET' || request.method === 'HEAD';
	if (!retryable) {
		init.body = request.body;
		// Node's fetch requires this when streaming a request body.
		init.duplex = 'half';
	}
	// The token in the path routes to the session; keep it out of logs. That is
	// also why the error below is logged as metadata, not free-form text — a
	// fetch failure's message/stack can quote the target URL.
	const target = new URL(targetUrl).origin;
	let upstream: Response | undefined;
	const attempts = retryable ? 2 : 1;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			upstream = await fetch(targetUrl, init);
			break;
		} catch (err) {
			logEvent({
				level: 'warn',
				event: 'sandbox_proxy_upstream_error',
				session_id: sessionId ?? null,
				method: request.method,
				target,
				attempt,
				will_retry: attempt < attempts,
				error: errorMetadataChain(err),
			});
		}
	}
	if (!upstream) {
		// Kernel unreachable (e.g. torn down mid-request) — a gateway failure, not a
		// server bug, so don't surface a 500 through the error handler.
		return Response.json(
			{
				success: false,
				error: { code: 'SERVICE_UNAVAILABLE', message: 'Kernel unavailable' },
			},
			{ status: 502 },
		);
	}
	if (GATEWAY_STATUSES.has(upstream.status)) {
		// Passed through verbatim, but a 502/503/504 minted between hub and kernel
		// (e.g. the sandbox-side ingress) is invisible without this line.
		logEvent({
			level: 'warn',
			event: 'sandbox_proxy_upstream_gateway_status',
			session_id: sessionId ?? null,
			method: request.method,
			target,
			status: upstream.status,
		});
	}
	// Lock the body before the upstream Response can be collected and Undici cancels it.
	const body = upstream.body?.pipeThrough(new TransformStream()) ?? null;
	return new Response(body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: responseHeaders(upstream.headers),
	});
}

const FALLBACK_SAVE_CAPTURE_LIMIT = 64;
const MAX_SAVE_CAPTURE_ATTEMPTS = 4;
const SAVE_CAPTURE_RETRY_MS = 100;

const SAVE_QUIET_MS = 500;
const SAVE_MAX_WAIT_MS = 1000;
const saveCaptures = deploymentState(() => ({
	pending: new Map<string, { again: boolean; lastSave: number }>(),
	// Until a successful sample, bound duplicate work on a cold server.
	coalesce: true,
}));

/** Native editor saves, including runtimes mounted under a base URL. */
export function isRuntimeSaveRequest(request: Request, targetUrl: string): boolean {
	if (request.method !== 'POST') return false;
	const path = new URL(targetUrl).pathname;
	return (
		path.endsWith('/api/kernel/save') || /\/api\/marimo\/v1\/notebooks\/[^/]+\/save$/.test(path)
	);
}

/** Records save intent before scheduling asynchronous artifact capture. */
export async function observeRuntimeSave(
	deps: ApiDeps,
	request: Request,
	response: Response,
	decision: Extract<ProxyDecision, { kind: 'forward' }>,
): Promise<void> {
	if (!response.ok || !decision.projectId || !isRuntimeSaveRequest(request, decision.targetUrl))
		return;
	const metric = (name: string) => {
		try {
			deps.metrics?.increment(name);
		} catch {}
	};
	const acknowledgedAt = new Date().toISOString();
	metric('sessions.save.acknowledged');
	const sessionId = SessionId.parse(decision.sessionId);
	const projectId = decision.projectId;
	const { sessions } = deps.services;
	const reportFailure = (phase: 'intent' | 'schedule' | 'capture', error: unknown) => {
		metric('sessions.save.hint_failed');
		logEvent({
			level: phase === 'intent' ? 'error' : 'warn',
			event: `session_save_${phase}_failed`,
			session_id: sessionId,
			error: errorMetadataChain(error),
		});
	};
	try {
		// Persist before admission so a full worker pool or process exit cannot lose intent.
		await sessions.acknowledgeRuntimeSave(projectId, sessionId, acknowledgedAt);
	} catch (error) {
		reportFailure('intent', error);
		return;
	}
	const backgroundWork = deps.backgroundWork;
	if (!backgroundWork) return;
	const captures = saveCaptures(deps);
	const { pending } = captures;
	const existing = pending.get(sessionId);
	if (existing) {
		existing.lastSave = performance.now();
		existing.again = true;
		return;
	}
	if (!backgroundWork.tryDefer && pending.size >= FALLBACK_SAVE_CAPTURE_LIMIT) {
		metric('sessions.save.capture_deferred');
		return;
	}
	const queued = { again: false, lastSave: performance.now() };
	pending.set(sessionId, queued);
	let attempts = 0;
	let failures = 0;
	const release = () => {
		if (pending.get(sessionId) === queued) pending.delete(sessionId);
	};
	const schedulingFailed = (error: unknown) => {
		release();
		reportFailure('schedule', error);
	};
	const getSession = () => sessions.getSession(projectId, sessionId);
	const coordinator = sessionCaptureCoordinator(deps);
	const captureNext = async (): Promise<boolean> => {
		queued.again = false;
		const current = await getSession();
		if (!current.save_dirty || current.status !== 'running' || !sessionPersistsEdits(current))
			return false;
		const sandbox = reconnectSessionSandbox(deps.compute, current, deps.metrics, 'poll');
		if (!sandbox) return false;
		const started = performance.now();
		const { critical } = await coordinator.capture(current, sandbox, {
			includeWorkspace: false,
			trigger: 'save',
		});
		if (critical.status === 'failed' || critical.status === 'uncertain') {
			failures++;
			return critical.retryable;
		}
		if (critical.status !== 'durable') return false;
		captures.coalesce = performance.now() - started >= SAVE_QUIET_MS;
		failures = 0;
		const latest = await getSession();
		return latest.status === 'running' && !!latest.save_dirty;
	};
	const schedule = (delay = 0) => {
		const scheduled = performance.now();
		const waitForQuiet = attempts === 0 && captures.coalesce;
		const notBefore = () =>
			waitForQuiet
				? Math.min(queued.lastSave + SAVE_QUIET_MS, scheduled + SAVE_MAX_WAIT_MS)
				: scheduled + delay;
		const run = async () => {
			let followUp = false;
			try {
				const remaining = Math.ceil(scheduled + delay - performance.now());
				if (delay && remaining > 0) await defaultSleep(remaining);
				try {
					deps.metrics?.histogram?.(
						'sessions.capture.queue_wait_ms',
						performance.now() - scheduled,
					);
				} catch {}
				attempts++;
				followUp = await captureNext();
			} catch (error) {
				reportFailure('capture', error);
				failures++;
				followUp = true;
			}
			// Requeue to share worker capacity. The lifecycle sweep retries exhausted bursts.
			if (attempts < MAX_SAVE_CAPTURE_ATTEMPTS && (followUp || queued.again)) {
				schedule(failures ? SAVE_CAPTURE_RETRY_MS * 2 ** (failures - 1) : 0);
			} else {
				release();
			}
		};
		try {
			const label = 'session.save_capture';
			// Never bypass a saturated host queue by starting captures inline.
			if (!backgroundWork.tryDefer) {
				void Promise.resolve(backgroundWork.defer(label, run)).catch(schedulingFailed);
			} else if (!backgroundWork.tryDefer(label, run, notBefore)) {
				release();
				metric('sessions.save.capture_deferred');
			}
		} catch (error) {
			schedulingFailed(error);
		}
	};
	schedule();
}

/** Shorter than common proxy idle timeouts. marimo retries its health request 25 times. */
const STARTING_HOLD_MS = 20_000;
const EDITOR_PAGE_READ_TIMEOUT_MS = 2_000;
const STARTING_POLL_MS = 500;

type StartupPoll = 'starting' | 'finished' | 'missing';
const startupPolls = deploymentState(() => new SingleFlight<SessionId, StartupPoll>());

function pollStartup(deps: ApiDeps, starting: Starting): Promise<StartupPoll> {
	return startupPolls(deps).run(starting.sessionId, async () => {
		await (deps.sleep ?? defaultSleep)(STARTING_POLL_MS);
		try {
			// Bound the shared read too, so a stalled store cannot pin future requests to it.
			const session = await withDeadline(
				() => deps.services.sessions.getSession(starting.projectId, starting.sessionId),
				{ timeoutMs: STARTING_HOLD_MS, timeoutError: () => new Error('Startup poll timed out') },
			);
			return session.status === 'starting' ? 'starting' : 'finished';
		} catch (error) {
			return error instanceof NotFoundError ? 'missing' : 'starting';
		}
	});
}

async function waitForSessionStart(
	deps: ApiDeps,
	starting: Starting,
	requestSignal: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + STARTING_HOLD_MS;
	try {
		return await withDeadline(
			async (signal) => {
				while (!signal.aborted && Date.now() < deadline) {
					const state = await pollStartup(deps, starting);
					if (state === 'finished') return true;
					// A grant can arrive before admission creates the session record.
					if (
						state === 'missing' &&
						(!starting.awaitingRecord || Date.now() >= starting.authorizationDeadline)
					)
						return true;
				}
				return false;
			},
			{
				timeoutMs: STARTING_HOLD_MS,
				timeoutError: () => new Error('Startup wait timed out'),
				signal: requestSignal,
			},
		);
	} catch {
		return false;
	}
}

/**
 * Authorize a WebSocket upgrade. A page shown during startup opens its socket at once, so the
 * handshake of a starting session waits like that page's other requests instead of failing.
 */
export async function authorizeProxyUpgrade(
	request: Request,
	deps: ApiDeps,
): Promise<ProxyDecision> {
	const decision = await authorizeProxyRequest(request, deps, true, true);
	if (decision.kind !== 'starting') return decision;
	if (await waitForSessionStart(deps, decision, request.signal))
		return authorizeProxyRequest(request, deps);
	return rejectProxy(503, 'SERVICE_UNAVAILABLE', 'Session is starting');
}

const STARTING_DOCUMENT =
	'<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2">' +
	'<meta name="color-scheme" content="light dark"><title>Starting notebook</title></head>' +
	'<body style="font:14px system-ui;margin:2rem;opacity:.7">Starting notebook…</body></html>';

/**
 * A frame keeps whatever its navigation returned and never retries it, so a navigation is
 * answered at once: with the saved page, or with a document that asks again until the live
 * editor exists.
 */
function startingDocument(savedPage?: string): Response {
	return new Response(savedPage ?? STARTING_DOCUMENT, {
		status: savedPage ? 200 : 503,
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'private, no-store',
			// The headers marimo sets on its own editor page.
			'referrer-policy': 'strict-origin-when-cross-origin',
			'x-content-type-options': 'nosniff',
			...(savedPage ? {} : { 'retry-after': '2' }),
		},
	});
}

function isNavigation(request: Request): boolean {
	if (request.method !== 'GET') return false;
	const mode = request.headers.get('sec-fetch-mode');
	// Browsers omit fetch metadata on insecure origins. A navigation still asks for HTML first.
	return mode === null
		? /^\s*text\/html\b/.test(request.headers.get('accept') ?? '')
		: mode === 'navigate';
}

async function serveSavedEditorPage(
	deps: ApiDeps,
	request: Request,
	starting: Starting,
	proxyPrefix: string,
): Promise<Response> {
	let html: string | undefined;
	let outcome = 'miss';
	try {
		const saved = await withDeadline(
			() => deps.services.notebooks.getEditorPage(starting.projectId, starting.notebookId),
			{
				timeoutMs: EDITOR_PAGE_READ_TIMEOUT_MS,
				signal: request.signal,
				timeoutError: () => new Error('Saved editor page read timed out'),
			},
		);
		if (!(Date.now() < starting.authorizationDeadline)) return startingDocument();

		// marimo's own route for this session: the deployment prefix, then the proxy prefix.
		const prefix = new URL(resolvePublicBaseUrlFor(request, deps.sandbox.appBaseUrl)).pathname;
		const route = `${trimTrailingSlash(prefix)}${proxyPrefix}`;
		html = saved
			? renderEditorPage(
					saved.page,
					saved.session,
					route,
					deps.sandbox.assetUrl,
					deps.compute.capabilities?.sessionSpecificPaths,
				)
			: undefined;
		if (html) outcome = 'hit';
	} catch (error) {
		outcome = 'error';
		logEvent({
			level: 'warn',
			event: 'editor_page_unavailable',
			session_id: starting.sessionId,
			error: errorMetadataChain(error),
		});
	}
	deps.metrics?.increment('editor_page.served', 1, { outcome });
	return startingDocument(html);
}

/** After the session leaves startup, return undefined so the caller rechecks authorization. */
async function answerStartingSession(
	deps: ApiDeps,
	request: Request,
	starting: Starting,
): Promise<Response | undefined> {
	const url = new URL(request.url);
	const below = url.pathname.replace(PROXY_PREFIX, '');
	if (request.method === 'GET' && below === '') {
		// The page resolves its requests against its own URL, as marimo's redirect ensures.
		// A relative target stays correct behind a deployment prefix the hub never sees.
		return new Response(null, {
			status: 308,
			headers: { location: `${url.pathname.split('/').at(-1)}/${url.search}` },
		});
	}
	if (request.method === 'GET' && below === '/') {
		return serveSavedEditorPage(deps, request, starting, trimTrailingSlash(url.pathname));
	}
	// The saved page is the editor's own document, so a frame opened at a page below it
	// (a mirrored notebook path) has nothing to show yet.
	if (isNavigation(request)) return startingDocument();
	if (await waitForSessionStart(deps, starting, request.signal)) return undefined;
	return Response.json(
		{ success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Session is starting' } },
		{ status: 503, headers: { 'retry-after': '1', 'cache-control': 'no-store' } },
	);
}

export function sandboxProxyMiddleware(deps: ApiDeps): MiddlewareHandler<HonoEnv> {
	return async (c, next) => {
		if (deps.sandbox.exposure?.mode !== 'proxy') return next();
		let decision = await authorizeProxyRequest(c.req.raw, deps, true, true);
		if (decision.kind === 'starting') {
			const response = await answerStartingSession(deps, c.req.raw, decision);
			if (response) return response;
			decision = await authorizeProxyRequest(c.req.raw, deps);
		}
		if (decision.kind === 'pass') return next();
		if (decision.kind === 'reject') {
			return fail(c, decision.code, decision.message, decision.status);
		}
		const response = await forwardHttp(
			c.req.raw,
			decision.targetUrl,
			decision.sessionId,
			decision.kernelAuthToken,
			deps.sandbox.credentialHeaders,
			decision,
		);
		await observeRuntimeSave(deps, c.req.raw, response, decision);
		return response;
	};
}
