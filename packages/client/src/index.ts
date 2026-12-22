/**
 * Typed requests backed by the generated OpenAPI schema.
 * Regenerate it with `pnpm --filter @marimo-hub/client generate`.
 */
import createClient from 'openapi-fetch';
import type { ClientOptions, Middleware } from 'openapi-fetch';
export type { paths, components, operations } from './schema';
import type { components, paths } from './schema';

/** Convenience aliases for the domain response schemas. */
export type Project = components['schemas']['Project'];
export type ProjectFederation = components['schemas']['ProjectFederation'];
export type Capabilities = components['schemas']['Capabilities'];
export type SnapshotProjectEntry = components['schemas']['SnapshotProjectEntry'];
export type SnapshotNotebookEntry = components['schemas']['SnapshotNotebookEntry'];
export type NotebookMeta = components['schemas']['NotebookMeta'];
export type NotebookDetail = components['schemas']['NotebookDetail'];
export type WorkspaceAccess = components['schemas']['WorkspaceAccess'];
export type WorkspaceItem = components['schemas']['WorkspaceItem'];
export type WorkspaceOperation =
	WorkspaceAccess['protected_paths'][number]['denied_operations'][number];
/** Result of creating a git-synced notebook: the notebook plus its sync credentials. */
export type GitNotebookCreateResult = components['schemas']['GitNotebookCreateResult'];
/** A freshly minted sync URL + write-once token (from creation or rotation). */
export type SyncToken = components['schemas']['SyncToken'];
export type Session = components['schemas']['Session'];
/** An integration kind's catalog card and config form schema. */
export type IntegrationKind = components['schemas']['IntegrationKind'];
/** A project integration list item without config. */
export type IntegrationEntry = components['schemas']['IntegrationEntry'];
/** An integration with its current, redacted config. */
export type IntegrationDetail = components['schemas']['IntegrationDetail'];
/** Metadata for one immutable config revision. */
export type IntegrationVersion = components['schemas']['IntegrationVersion'];
/** Result of an integration connectivity probe. */
export type IntegrationTestResult = components['schemas']['IntegrationTestResult'];
export type IntegrationCapabilities = components['schemas']['IntegrationCapabilities'];
export type IntegrationOperation = components['schemas']['IntegrationOperation'];
export type IntegrationBrowseCapability = components['schemas']['IntegrationBrowseCapability'];
export type IntegrationBrowseNamespacePage =
	components['schemas']['IntegrationBrowseNamespacePage'];
export type IntegrationBrowseTablePage = components['schemas']['IntegrationBrowseTablePage'];
export type IntegrationTableSchema = components['schemas']['IntegrationTableSchema'];
export type IntegrationTablePreview = components['schemas']['IntegrationTablePreview'];
export type IntegrationObjectBucket = components['schemas']['IntegrationObjectBucket'];
export type IntegrationObjectEntry = components['schemas']['IntegrationObjectEntry'];
export type IntegrationObjectDetail = components['schemas']['IntegrationObjectDetail'];
export type IntegrationObjectVersion = components['schemas']['IntegrationObjectVersion'];
export type IntegrationObjectPreview = components['schemas']['IntegrationObjectPreview'];
/** A single saved notebook revision (was `Version`). */
export type NotebookVersion = components['schemas']['NotebookVersion'];
/** Read-only deployment metadata from `GET /api/v1/version`. */
export type DeploymentInfo = components['schemas']['DeploymentInfo'];
export type User = components['schemas']['Me'];
/** A resolved user identity ({ id, email, name }) from `GET /api/v1/users`. */
export type ResolvedUser = components['schemas']['User'];
/** A personal access token's metadata (never the secret). */
export type ApiToken = components['schemas']['ApiToken'];
/** The create response: metadata plus the one-time plaintext `token`. */
export type ApiTokenCreated = components['schemas']['ApiTokenCreated'];
export type AuditLogEntry = components['schemas']['AuditLogEntry'];
export type AuditLogPage = components['schemas']['AuditLogPage'];
/** A directory entry from the super-admin `GET /api/v1/admin/users`. */
export type AdminUser = components['schemas']['AdminUser'];
/** Redacted deployment configuration from the super-admin `GET /api/v1/admin/config`. */
export type DeploymentConfig = components['schemas']['DeploymentConfig'];
export type SandboxStartupReport = components['schemas']['SandboxStartupReport'];

export type ApiError = components['schemas']['ErrorResponse']['error'];
export type ServerErrorCode = ApiError['code'];
export type ApiRequestErrorCode = ServerErrorCode | 'NETWORK_ERROR' | 'PARSE_ERROR' | 'UNKNOWN';

// A `satisfies Record<ServerErrorCode, true>` map, not a cast: a server can
// emit codes this client build doesn't know (deploy skew), and the compiler
// forces this list back in sync whenever the generated union grows.
const KNOWN_SERVER_ERROR_CODES = {
	MOVE_IN_PROGRESS: true,
	SESSION_PERSISTENCE_REQUIRED: true,
	BAD_REQUEST: true,
	UNAUTHORIZED: true,
	USER_SUSPENDED: true,
	FORBIDDEN: true,
	NOT_FOUND: true,
	CONFLICT: true,
	APP_ASSIGNMENT_EXPIRED: true,
	PREVIEW_NOT_READY: true,
	PROPOSAL_RETRY_REQUIRED: true,
	IMPORT_RESTART_REQUIRED: true,
	EDIT_SESSION_OWNED: true,
	EDIT_SESSION_RETIRING: true,
	EDIT_SESSION_CHANGED: true,
	TAKEOVER_IN_PROGRESS: true,
	GONE: true,
	PRECONDITION_FAILED: true,
	PAYLOAD_TOO_LARGE: true,
	VALIDATION_ERROR: true,
	SYNC_NOT_CONFIGURED: true,
	RESOURCE_EXHAUSTED: true,
	NOT_INITIALIZED: true,
	NO_HTML_SNAPSHOT: true,
	HTML_SNAPSHOTS_DISABLED: true,
	NO_RUN_OUTPUT: true,
	RUN_NOT_FOLLOWABLE: true,
	SERVICE_UNAVAILABLE: true,
	STREAM_EXPIRED: true,
	RUNTIME_CAPTURE_SETUP_FAILED: true,
	PYTHON_ENV_SETUP_FAILED: true,
	SURFACE_NOT_ENABLED: true,
	SURFACE_UNAVAILABLE: true,
	SURFACE_FORBIDDEN: true,
	SURFACE_PRIMARY: true,
	SURFACE_UNSUPPORTED_PROVIDER: true,
	SURFACE_OPEN_INVALID: true,
	INTERNAL_ERROR: true,
} satisfies Record<ServerErrorCode, true>;

function isServerErrorCode(value: unknown): value is ServerErrorCode {
	return typeof value === 'string' && Object.hasOwn(KNOWN_SERVER_ERROR_CODES, value);
}
function knownServerErrorCode(value: unknown): ApiRequestErrorCode {
	return isServerErrorCode(value) ? value : 'UNKNOWN';
}

export interface ApiResponse<T> {
	success: boolean;
	data?: T;
	error?: ApiError;
}

export class ApiRequestError extends Error {
	readonly code: ApiRequestErrorCode;
	readonly status?: number;
	readonly requestId?: string;
	readonly details?: ApiError['details'];
	readonly retryAfterMs?: number;

	constructor(
		code: ApiRequestErrorCode,
		message: string,
		options: {
			status?: number;
			requestId?: string;
			details?: ApiError['details'];
			retryAfterMs?: number;
		} = {},
	) {
		super(message);
		this.name = 'ApiRequestError';
		this.code = code;
		this.status = options.status;
		this.requestId = options.requestId;
		this.details = options.details;
		this.retryAfterMs = options.retryAfterMs;
	}
}

const DEFAULT_TIMEOUT_MS = 20_000;

type RequestWithTimeout = Request & { timeout?: unknown };

function combineSignals(signals: AbortSignal[]): AbortSignal {
	if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);

	// Older browsers support timeout() but not any().
	const controller = new AbortController();
	const onAbort = () => {
		const aborted = signals.find((signal) => signal.aborted);
		if (!aborted) return;
		for (const signal of signals) {
			signal.removeEventListener('abort', onAbort);
		}
		controller.abort(aborted.reason);
	};
	for (const signal of signals) {
		signal.addEventListener('abort', onAbort, { once: true });
	}
	onAbort();
	return controller.signal;
}

function withTimeout(signal: AbortSignal, timeout: number): AbortSignal {
	if (typeof AbortSignal.timeout === 'function') {
		return combineSignals([signal, AbortSignal.timeout(timeout)]);
	}
	const controller = new AbortController();
	if (signal.aborted) {
		controller.abort(signal.reason);
		return controller.signal;
	}
	const onAbort = () => {
		clearTimeout(timer);
		controller.abort(signal.reason);
	};
	const timer = setTimeout(() => {
		signal.removeEventListener('abort', onAbort);
		controller.abort(new DOMException('The operation timed out', 'TimeoutError'));
	}, timeout);
	signal.addEventListener('abort', onAbort, { once: true });
	return controller.signal;
}

// Node can collect the original Request's signal through AbortSignal.any's weak
// references. Keep it alive for as long as fetch holds the timed signal.
const sourceSignals = new WeakMap<AbortSignal, AbortSignal>();

const timeoutMiddleware: Middleware = {
	onRequest({ request }) {
		const requestedTimeout = (request as RequestWithTimeout).timeout;
		const timeout =
			typeof requestedTimeout === 'number' &&
			Number.isFinite(requestedTimeout) &&
			requestedTimeout > 0
				? requestedTimeout
				: DEFAULT_TIMEOUT_MS;
		const timed = new Request(request, {
			signal: withTimeout(request.signal, timeout),
		});
		sourceSignals.set(timed.signal, request.signal);
		return timed;
	},
};

const defaultOrigin =
	typeof globalThis.location === 'object' ? globalThis.location.origin : 'http://localhost';
const defaultBaseUrl = defaultOrigin;

async function readRequestBody(request: Request): Promise<string | ArrayBuffer | undefined> {
	if (request.method === 'GET' || request.method === 'HEAD') return undefined;
	// Firefox lacks Request.body; empty payloads must not acquire a text/plain content-type.
	if (request.headers.get('content-type')?.includes('application/json')) {
		return (await request.clone().text()) || undefined;
	}
	const body = await request.clone().arrayBuffer();
	return body.byteLength ? body : undefined;
}

async function dispatchRequest(request: Request): Promise<Response> {
	const url = new URL(request.url);
	const input = url.origin === defaultOrigin ? `${url.pathname}${url.search}${url.hash}` : url.href;

	return globalThis.fetch(input, {
		body: await readRequestBody(request),
		cache: request.cache,
		credentials: request.credentials,
		headers: request.headers,
		integrity: request.integrity,
		keepalive: request.keepalive,
		method: request.method,
		mode: request.mode,
		redirect: request.redirect,
		referrer: request.referrer,
		referrerPolicy: request.referrerPolicy,
		signal: request.signal,
	});
}

export function createApiClient(options: ClientOptions = {}) {
	const { baseUrl = defaultBaseUrl, fetch = dispatchRequest, ...rest } = options;
	const client = createClient<paths>({ ...rest, baseUrl, fetch });
	client.use(timeoutMiddleware);
	return client;
}

export const apiClient = createApiClient();

type FetchResult<T> =
	| { data: T; error?: never; response: Response }
	| { data?: never; error: unknown; response: Response };

export type ApiData<T> = T extends { success: true; data: infer Data }
	? Data
	: T extends { success: true }
		? void
		: never;

export interface ApiDataWithResponse<T> {
	data: ApiData<T>;
	response: Response;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function malformedResponse(response?: Response): ApiRequestError {
	const detail = response ? `Server returned ${response.status} with a ` : '';
	return new ApiRequestError('PARSE_ERROR', `${detail}malformed response envelope`, {
		status: response?.status,
		retryAfterMs: response && retryAfterMs(response),
	});
}

function retryAfterMs(response: Response): number | undefined {
	const header = response.headers.get('Retry-After')?.trim();
	if (!header) return undefined;
	const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
	return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

function unwrapEnvelope<T>(value: T, response: Response): ApiData<T>;
function unwrapEnvelope(value: unknown, response: Response): unknown {
	const { status } = response;
	if (!isRecord(value) || typeof value.success !== 'boolean') {
		throw malformedResponse(response);
	}

	if (!value.success) {
		const error = isRecord(value.error) ? value.error : undefined;
		const details = Array.isArray(error?.details)
			? error.details.filter(
					(detail): detail is { field: string; message: string } =>
						isRecord(detail) &&
						typeof detail.field === 'string' &&
						typeof detail.message === 'string',
				)
			: undefined;
		throw new ApiRequestError(
			knownServerErrorCode(error?.code),
			typeof error?.message === 'string' ? error.message : 'Request failed',
			{
				status,
				requestId: typeof error?.request_id === 'string' ? error.request_id : undefined,
				details,
				retryAfterMs: retryAfterMs(response),
			},
		);
	}

	return value.data;
}

export async function apiDataWithResponse<T>(
	request: Promise<FetchResult<T>>,
): Promise<ApiDataWithResponse<T>> {
	let result: FetchResult<T>;
	try {
		result = await request;
	} catch (err) {
		if (err instanceof SyntaxError) {
			throw malformedResponse();
		}
		throw new ApiRequestError(
			'NETWORK_ERROR',
			err instanceof Error ? err.message : 'Network request failed',
		);
	}

	if (result.error !== undefined) {
		return {
			data: unwrapEnvelope(result.error, result.response),
			response: result.response,
		};
	}

	return {
		data: unwrapEnvelope(result.data, result.response),
		response: result.response,
	};
}

/** Unwrap the API envelope and normalize API, transport, and parse failures. */
export async function apiData<T>(request: Promise<FetchResult<T>>): Promise<ApiData<T>> {
	return (await apiDataWithResponse(request)).data;
}

export async function apiErrorFromResponse(
	response: Response,
	fallbackMessage: string,
): Promise<ApiRequestError> {
	try {
		const body: unknown = await response.clone().json();
		try {
			unwrapEnvelope(body, response);
		} catch (err) {
			if (err instanceof ApiRequestError) return err;
		}
	} catch {
		// Raw-content endpoints and intermediaries may return non-JSON error bodies.
	}
	return new ApiRequestError('UNKNOWN', fallbackMessage, {
		status: response.status,
		retryAfterMs: retryAfterMs(response),
	});
}
