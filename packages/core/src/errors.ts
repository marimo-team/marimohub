/**
 * Domain errors. Each carries the response `code` and HTTP `status` it maps to,
 * so the API's error handler is a single `instanceof DomainError` check instead
 * of a per-type if-ladder, and adding an error never touches the API layer.
 */
export const DOMAIN_ERROR_CODES = [
	'BAD_REQUEST',
	'PRECONDITION_FAILED',
	'NOT_FOUND',
	'HTML_SNAPSHOTS_DISABLED',
	'CONFLICT',
	'APP_ASSIGNMENT_EXPIRED',
	'PREVIEW_NOT_READY',
	'RUN_NOT_FOLLOWABLE',
	'PROPOSAL_RETRY_REQUIRED',
	'IMPORT_RESTART_REQUIRED',
	'EDIT_SESSION_OWNED',
	'EDIT_SESSION_RETIRING',
	'EDIT_SESSION_CHANGED',
	'TAKEOVER_IN_PROGRESS',
	'MOVE_IN_PROGRESS',
	'FORBIDDEN',
	'VALIDATION_ERROR',
	'SYNC_NOT_CONFIGURED',
	'NOT_INITIALIZED',
	'SERVICE_UNAVAILABLE',
	'SESSION_PERSISTENCE_REQUIRED',
	'PYTHON_ENV_SETUP_FAILED',
	'RUNTIME_CAPTURE_SETUP_FAILED',
	'RESOURCE_EXHAUSTED',
	'SURFACE_NOT_ENABLED',
	'SURFACE_UNAVAILABLE',
	'SURFACE_FORBIDDEN',
	'SURFACE_PRIMARY',
	'SURFACE_UNSUPPORTED_PROVIDER',
	'SURFACE_OPEN_INVALID',
] as const;

export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number];

export abstract class DomainError extends Error {
	/** Stable, machine-readable code surfaced in the API error envelope. */
	abstract readonly code: DomainErrorCode;
	/** HTTP status this error maps to. */
	abstract readonly status: 400 | 403 | 404 | 409 | 412 | 422 | 429 | 500 | 503;
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		// Default; concrete subclasses override with their own name. Guarantees a
		// non-`Error` name even if a subclass forgets to set one.
		this.name = 'DomainError';
	}
}

export class SessionPersistenceRequiredError extends DomainError {
	readonly code = 'SESSION_PERSISTENCE_REQUIRED';
	readonly status = 409;
	constructor() {
		super(
			'The session has not been safely stopped. Retry saving, keep it running, or explicitly force stop.',
		);
		this.name = 'SessionPersistenceRequiredError';
	}
}

export class BadRequestError extends DomainError {
	readonly code = 'BAD_REQUEST';
	readonly status = 400;
	constructor(message = 'Bad request') {
		super(message);
		this.name = 'BadRequestError';
	}
}

export class HtmlSnapshotsDisabledError extends DomainError {
	readonly code = 'HTML_SNAPSHOTS_DISABLED';
	readonly status = 403;
	constructor() {
		super('HTML snapshots are disabled on this deployment.');
		this.name = 'HtmlSnapshotsDisabledError';
	}
}

export class PreconditionFailedError extends DomainError {
	readonly code = 'PRECONDITION_FAILED';
	readonly status = 412;
	constructor(message = 'Precondition failed') {
		super(message);
		this.name = 'PreconditionFailedError';
	}
}

export class NotFoundError extends DomainError {
	readonly code: DomainErrorCode = 'NOT_FOUND';
	readonly status: 404 | 409 = 404;
	constructor(message = 'Not found') {
		super(message);
		this.name = 'NotFoundError';
	}
}

/**
 * A notebook fenced by a cross-project move. Clients get a 409 they can tell apart from a
 * deleted notebook, while internal callers that skip unavailable notebooks on
 * `instanceof NotFoundError` (search crawls, schedulers, session reconciliation) keep doing so.
 */
export class MoveInProgressError extends NotFoundError {
	override readonly code = 'MOVE_IN_PROGRESS';
	override readonly status = 409;
	constructor(message = 'The notebook is being moved') {
		super(message);
		this.name = 'MoveInProgressError';
	}
}

export class ConflictError extends DomainError {
	readonly code = 'CONFLICT';
	readonly status = 409;
	constructor(message = 'Conflict', options?: ErrorOptions) {
		super(message, options);
		this.name = 'ConflictError';
	}
}

/** A prepared startup receipt passed one of its deadlines before the session ran. */
export class StartupCompletionExpiredError extends ConflictError {
	constructor() {
		super('The prepared runtime has expired');
		this.name = 'StartupCompletionExpiredError';
	}
}

export class AppAssignmentExpiredError extends DomainError {
	readonly code = 'APP_ASSIGNMENT_EXPIRED';
	readonly status = 409;
	constructor() {
		super('The app assignment expired. Open the app again.');
		this.name = 'AppAssignmentExpiredError';
	}
}

export class ProposalRetryRequiredError extends DomainError {
	readonly code = 'PROPOSAL_RETRY_REQUIRED';
	readonly status = 409;
	constructor(message = 'The proposal cannot be resumed; retry with a new idempotency key') {
		super(message);
		this.name = 'ProposalRetryRequiredError';
	}
}

export class ImportRestartRequiredError extends DomainError {
	readonly code = 'IMPORT_RESTART_REQUIRED';
	readonly status = 409;
	constructor(message: string) {
		super(message);
		this.name = 'ImportRestartRequiredError';
	}
}

export class EditSessionOwnedError extends DomainError {
	readonly code = 'EDIT_SESSION_OWNED';
	readonly status = 409;
	constructor(message = 'Another editor owns the persistent editing session') {
		super(message);
		this.name = 'EditSessionOwnedError';
	}
}

export class EditSessionRetiringError extends DomainError {
	readonly code = 'EDIT_SESSION_RETIRING';
	readonly status = 409;
	constructor(
		message = 'The previous editor session is still shutting down. If editing stays blocked, ask an administrator to check the session in Admin → Runtime.',
	) {
		super(message);
		this.name = 'EditSessionRetiringError';
	}
}

export class EditSessionChangedError extends DomainError {
	readonly code = 'EDIT_SESSION_CHANGED';
	readonly status = 409;
	constructor(message = 'The editing session changed; refresh before taking over') {
		super(message);
		this.name = 'EditSessionChangedError';
	}
}

export class TakeoverInProgressError extends DomainError {
	readonly code = 'TAKEOVER_IN_PROGRESS';
	readonly status = 409;
	constructor(message = 'An editing-session takeover is already in progress') {
		super(message);
		this.name = 'TakeoverInProgressError';
	}
}

export class ForbiddenError extends DomainError {
	readonly code = 'FORBIDDEN';
	readonly status = 403;
	constructor(message = 'Forbidden') {
		super(message);
		this.name = 'ForbiddenError';
	}
}

/**
 * A value failed a domain-level validation rule (e.g. a malformed or reserved
 * secret name) — distinct from a 400 malformed request in that the request was
 * well-formed but semantically rejected. Maps to HTTP 422.
 */
export class ValidationError extends DomainError {
	readonly code = 'VALIDATION_ERROR';
	readonly status = 422;
	constructor(message = 'Validation failed') {
		super(message);
		this.name = 'ValidationError';
	}
}

/**
 * Server-initiated sync was requested but no configured reader covers the
 * source's provider — the deployment can still receive pushes for it.
 */
export class SyncNotConfiguredError extends DomainError {
	readonly code = 'SYNC_NOT_CONFIGURED';
	readonly status = 409;
	constructor(message = 'Server-initiated sync is not configured for this source') {
		super(message);
		this.name = 'SyncNotConfiguredError';
	}
}

/** Storage exists but the catalog/snapshot has not been initialized yet. */
export class NotInitializedError extends DomainError {
	readonly code = 'NOT_INITIALIZED';
	readonly status = 409;
	constructor(message = 'Not initialized') {
		super(message);
		this.name = 'NotInitializedError';
	}
}

/** An external dependency (compute/storage) is unavailable — transient. */
export class UnavailableError extends DomainError {
	readonly code = 'SERVICE_UNAVAILABLE';
	readonly status = 503;
	declare readonly retryAfterSeconds?: number;
	constructor(
		message = 'Service unavailable',
		options?: ErrorOptions & { retryAfterSeconds?: number },
	) {
		super(message, options);
		this.name = 'UnavailableError';
		if (options?.retryAfterSeconds !== undefined)
			this.retryAfterSeconds = options.retryAfterSeconds;
	}
}

export class PythonEnvironmentSetupError extends DomainError {
	readonly code = 'PYTHON_ENV_SETUP_FAILED';
	readonly status = 503;
	constructor(message = 'Failed to prepare the notebook Python environment') {
		super(message);
		this.name = 'PythonEnvironmentSetupError';
	}
}

/** The deployment cannot set up runtime capture; retrying cannot succeed until it is fixed. */
export class RuntimeCaptureSetupError extends DomainError {
	readonly code = 'RUNTIME_CAPTURE_SETUP_FAILED';
	readonly status = 500;
	constructor(missing: string) {
		super(`Runtime capture setup failed: ${missing}`);
		this.name = 'RuntimeCaptureSetupError';
	}
}

/**
 * A per-user / per-resource quota was hit (e.g. the concurrent-session cap).
 * Maps to HTTP 429 — the caller should back off or free a resource and retry.
 */
export class ResourceExhaustedError extends DomainError {
	readonly code = 'RESOURCE_EXHAUSTED';
	readonly status = 429;
	constructor(
		message = 'Resource limit exceeded',
		readonly limit: 'principal' | 'initiator' | 'gpu' | 'project' | 'capacity' = 'capacity',
	) {
		super(message);
		this.name = 'ResourceExhaustedError';
	}
}

export class SurfaceNotEnabledError extends DomainError {
	readonly code = 'SURFACE_NOT_ENABLED';
	readonly status = 409;
	constructor(message = 'The surface is not enabled') {
		super(message);
		this.name = 'SurfaceNotEnabledError';
	}
}

export class SurfaceUnavailableError extends DomainError {
	readonly code = 'SURFACE_UNAVAILABLE';
	readonly status = 409;
	constructor(message = 'The surface is unavailable') {
		super(message);
		this.name = 'SurfaceUnavailableError';
	}
}

export class SurfaceForbiddenError extends DomainError {
	readonly code = 'SURFACE_FORBIDDEN';
	readonly status = 403;
	constructor(message = 'Not authorized to use this session surface') {
		super(message);
		this.name = 'SurfaceForbiddenError';
	}
}

export class SurfacePrimaryError extends DomainError {
	readonly code = 'SURFACE_PRIMARY';
	readonly status = 400;
	constructor(message = 'The primary surface cannot be managed separately') {
		super(message);
		this.name = 'SurfacePrimaryError';
	}
}

export class SurfaceUnsupportedProviderError extends DomainError {
	readonly code = 'SURFACE_UNSUPPORTED_PROVIDER';
	readonly status = 409;
	constructor(message = 'The compute backend cannot expose this surface') {
		super(message);
		this.name = 'SurfaceUnsupportedProviderError';
	}
}

export class SurfaceOpenInvalidError extends DomainError {
	readonly code = 'SURFACE_OPEN_INVALID';
	readonly status = 400;
	constructor(message = 'The surface open path is invalid') {
		super(message);
		this.name = 'SurfaceOpenInvalidError';
	}
}

/**
 * Optimistic-concurrency guard. Throws 412 when an `If-Match` precondition
 * (`expected`, the resource's `updated_at` at read time) no longer matches the
 * resource's `current` version — i.e. it was modified by someone else in between.
 * A no-op when `expected` is undefined (the caller sent no precondition).
 */
export function assertVersionMatch(current: string, expected: string | undefined): void {
	if (expected !== undefined && expected !== current) {
		throw new PreconditionFailedError(
			'Resource was modified since it was last read (If-Match precondition failed)',
		);
	}
}

export class PreviewNotReadyError extends DomainError {
	readonly code = 'PREVIEW_NOT_READY';
	readonly status = 409;
	constructor() {
		super('Preview is not ready');
		this.name = 'PreviewNotReadyError';
	}
}

/** The run is not executing under a marimo host that answers right now; retry while it runs. */
export class RunNotFollowableError extends DomainError {
	readonly code = 'RUN_NOT_FOLLOWABLE';
	readonly status = 409;
	constructor() {
		super('This run cannot be followed right now');
		this.name = 'RunNotFollowableError';
	}
}

export class MetadataTransferError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MetadataTransferError';
	}
}
