import { compareAfter, takeOrdered } from '../../internal/selection';
import type {
	IndexedSessionRecords,
	MetadataTransactions,
	SessionRecordQuery,
} from '../../ports/metadata';
import { metadataScope } from '../../ports/metadata';
import { SessionCapacity } from './lifecycleMetrics';
import { admissionCaps, assertAdmissionRank, EditorClaimLostError } from './admission';
import type { EditorAdmissionPolicy } from './admission';
import {
	readLocalPublication,
	publishLocalSource,
	PublicationConflictError,
} from '../content/localPublication';
import type { LocalPublicationToken } from '../content/localPublication';
import { withAbortSignal } from '../../async';
import { SingleFlight } from '../../cache';
import { MetadataCache } from '../content/metadataCache';
import type { ReadConsistency } from '../content/metadataCache';
import { SessionIndex, sameSessionReferences } from './SessionIndex';
import type { SessionReference } from './SessionIndex';
import { copyMoveObject } from '../content/moveObjects';
import { readForInspection } from './inspection';
import type { Bucket, BucketObject, BucketObjectBody } from '../../ports/bucket';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { BUCKET_SCAN_CONCURRENCY, MARIMO_PORT, SANDBOX_STARTUP_PHASES } from '../../constants';
import type { EditorSandboxSharing, SandboxStartupPhase, SessionMode } from '../../constants';
import {
	KeyedSerialQueue,
	forEachWithConcurrency,
	mapWithConcurrency,
	prefetchOne,
} from '../../concurrency';
import { Millis, sleep } from '../../duration';
import { EtagRecordCache } from '../../etagRecordCache';
import {
	BadRequestError,
	ResourceExhaustedError,
	ConflictError,
	StartupCompletionExpiredError,
	EditSessionChangedError,
	NotFoundError,
	PreconditionFailedError,
	TakeoverInProgressError,
} from '../../errors';
import {
	putIfAbsent,
	acquireSingletonClaim,
	mutateObject,
	mutateObjectWithOutcome,
	releaseSingletonClaim,
	withCasRetry,
} from '../catalog/cas';
import type { KnownObject, SingletonClaimConfig } from '../catalog/cas';
import { createSessionId, ProjectId, SessionId } from '../../ids';
import type { NotebookId, SandboxId, UserId, VersionId } from '../../ids';
import { paths } from '../../paths';
import { logOperationalError } from '../../operationalLog';
import {
	ProjectSchema,
	NotebookMetaSchema,
	SourceSchema,
	AppClaimSchema,
	EditorClaimSchema,
	parseStored,
	readStored,
	PullRequestTextSchema,
	SessionSchema,
	SessionStartupSchema,
	SessionStartupCompletionSchema,
	VersionPruneCutoffSchema,
} from '../../schema';
import type {
	LocalPublicationVersion,
	EditorClaim,
	Session,
	SessionStopAttempt,
	Source,
	SurfaceState,
} from '../../schema';
import type { SurfaceId } from './surfaces/types';
import { assertValidKernelAuthToken } from './kernelAuth';
import {
	ACTIVE_STATUSES,
	isInactive,
	isTerminal,
	nextStatus,
	PRESENT_STATUSES,
	MODE_POLICY,
	sessionMode,
	sessionModePolicy,
	sessionPersistsEdits,
} from './sessionState';
import { sha256Hex } from '../../internal/sha256';
import { deleteByPrefix, iterateBucketPages, scanBucketRecords } from '../catalog/storage';
import { AppPoolStore } from './AppPoolStore';
import { pullSourceRootPath, sandboxWorkspaceLayout } from './workspaceLayout';

export type KnownSessionStartup = Omit<NonNullable<Session['startup']>, 'phase' | 'observed'> & {
	phase: SandboxStartupPhase;
	observed: SandboxStartupPhase[];
};

export interface SessionStartupStatus {
	session_id: SessionId;
	status: Session['status'];
	status_changed_at: string | null;
	startup: KnownSessionStartup | null;
	error: Session['error'] | null;
}

function phaseIndex(phase: string): number {
	return (SANDBOX_STARTUP_PHASES as readonly string[]).indexOf(phase);
}

function isKnownPhase(phase: string): phase is SandboxStartupPhase {
	return phaseIndex(phase) >= 0;
}

function knownStartup(startup: Session['startup']): KnownSessionStartup | null {
	if (!startup || !isKnownPhase(startup.phase)) return null;
	return { ...startup, phase: startup.phase, observed: startup.observed.filter(isKnownPhase) };
}

function advancesStartup(session: Session, next: Session['startup']): boolean {
	if (!next || next.sandbox_id !== session.sandbox_id) return false;
	const current = session.startup;
	if (!current) return true;
	if (next.attempt !== current.attempt) return next.attempt > current.attempt;
	return (
		next.sandbox_id === current.sandbox_id &&
		Date.parse(next.started_at) >= Date.parse(current.started_at) &&
		phaseIndex(next.phase) > phaseIndex(current.phase)
	);
}

type StartupCompletion = NonNullable<Session['startup_completion']>;

function runningSession(
	session: Session,
	runtime: Omit<StartupCompletion, 'id' | 'sandbox_id'>,
): Session {
	return {
		...session,
		status: 'running',
		...(advancesStartup(session, runtime.startup) ? { startup: runtime.startup } : {}),
		...(runtime.reconnect_reference === undefined
			? {}
			: { reconnect_reference: runtime.reconnect_reference }),
		sandbox_url: runtime.sandbox_url,
		surfaces: {
			...session.surfaces,
			marimo: {
				status: 'ready',
				port: MARIMO_PORT,
				url: runtime.sandbox_url,
				started_at: runtime.ready_at,
			},
		},
		sandbox_origin_url: runtime.sandbox_origin_url,
		used_fallback: runtime.used_fallback,
		...(runtime.expires_at ? { expires_at: runtime.expires_at } : {}),
		...(runtime.sandbox_deadline_at ? { sandbox_deadline_at: runtime.sandbox_deadline_at } : {}),
		...(session.integrations === undefined && runtime.integrations?.length
			? { integrations: runtime.integrations }
			: {}),
	};
}

export interface InitiatorLimits {
	maxNotebooks: number;
	maxGpuNotebooks: number;
}

export function validateAnonymousApp(
	input: Pick<CreateSessionInput, 'mode' | 'initiator_id' | 'anonymous_app' | 'initiatorLimits'>,
): void {
	if (!input.anonymous_app) return;
	const limits = input.initiatorLimits;
	if (
		input.mode !== 'app' ||
		!input.initiator_id ||
		!limits ||
		![limits.maxNotebooks, limits.maxGpuNotebooks].every((n) => Number.isSafeInteger(n) && n >= 0)
	) {
		throw new BadRequestError(
			'Anonymous apps require app mode, an initiator and bounded notebook limits',
		);
	}
}

export interface CreateSessionInput {
	initiatorLimits?: InitiatorLimits;
	initiator_id?: UserId;
	anonymous_app?: true;
	isolated_editor?: true;
	origin?: Session['origin'];
	idle_timeout_ms?: number;
	notebook_id: NotebookId;
	project_id: ProjectId;
	user_id: UserId;
	runtime?: { python_version?: string; marimo_version?: string };
	sandbox_id?: SandboxId;
	kernel_auth_token?: string;
	publish_request_key_hash?: string;
	sandbox_url?: string;
	compute_profile?: string;
	scheduling_metadata?: Session['scheduling_metadata'];
	compute_resources?: Session['compute_resources'];
	compute_from_snapshot?: boolean;
	/** Discard-only session whose edits are never persisted (see SessionSchema). */
	ephemeral?: boolean;
	persistence_mode?: Session['persistence_mode'];
	personal_oauth?: true;
	restricted_viewer_credentials?: boolean;
	/** `edit` (default) or `app` (a shared pool member; see SessionSchema). */
	mode?: SessionMode;
	/** Immutable notebook version used to start this session. */
	source_version_id?: VersionId;
	editor_sandbox_sharing?: EditorSandboxSharing;
	/** Non-extendable expiry of the entitlement credential that authorized the session. */
	authorization_expires_at?: string;
	session_id?: SessionId;
	app_pool?: true;
}

export const SURFACE_START_LEASE_MS = Millis.minutes(3);
const SURFACE_STOP_LEASE_MS = Millis.minutes(3);

const HEARTBEAT_TTL_MS = Millis.minutes(5);
const TERMINAL_RETENTION_MS = Millis.hours(24);

/** The deadline is inclusive: a session is unauthorized AT `authorization_expires_at`. */
export function isPastAuthorizationDeadline(
	session: Pick<Session, 'authorization_expires_at'>,
	now: number,
): boolean {
	return (
		session.authorization_expires_at !== undefined &&
		now >= Date.parse(session.authorization_expires_at)
	);
}

/**
 * A session a caller may attach to instead of starting a new one. A `starting`
 * record older than the heartbeat TTL is a wedged provision the stale reaper
 * has not flipped yet, so handing it out would strand the caller.
 */
export function isReusableSession(
	session: Pick<Session, 'status' | 'sandbox_url' | 'started_at' | 'startup_completion'>,
	now: number,
): boolean {
	return (
		(session.status === 'running' && !!session.sandbox_url) ||
		(session.status === 'starting' &&
			now - Date.parse(session.startup_completion?.ready_at ?? session.started_at) <
				HEARTBEAT_TTL_MS)
	);
}

/** Where a session's marimo runs: a pull source's subtree, else the workdir itself. */
export function sessionWorkspaceDir(source: Source, workdir: string): string {
	return sandboxWorkspaceLayout(workdir, source.type === 'git' ? pullSourceRootPath(source) : '')
		.workdir;
}
const TAKEOVER_REQUEST_TTL_MS = Millis.minutes(5);
const TAKEOVER_DRAIN_LEASE_MS = Millis.minutes(10);
const TAKEOVER_DRAIN_PROGRESS_TIMEOUT_MS = Millis.minutes(30);

// The interval limits writes and leaves time before the reaper TTL.
const HEARTBEAT_PERSIST_INTERVAL_MS = Millis.seconds(60);

/** Sentinel for a session object that vanished between list and read. */
const SKIP = Symbol('missing-session');

export type TakeoverDrainStage = 'capturing' | 'snapshotting' | 'destroying' | 'finalizing';

const TAKEOVER_DRAIN_STAGE_ORDER: Record<TakeoverDrainStage, number> = {
	capturing: 0,
	snapshotting: 1,
	destroying: 2,
	finalizing: 3,
};

// A running session already cleared the cap and cannot be displaced by a new
// starting record whose random id sorts first in the same millisecond.
const runningFirst = (a: Session, b: Session) =>
	Number(a.status !== 'running') - Number(b.status !== 'running');

/**
 * Total order over session records — every replica derives the same queue
 * position from the same records, which is what lets the create route's cap
 * recheck pick one winner instead of every racer rejecting the others.
 */
const byCapOrder = (a: Session, b: Session) =>
	runningFirst(a, b) ||
	a.started_at.localeCompare(b.started_at) ||
	a.session_id.localeCompare(b.session_id);

type ScanScope = Pick<
	SessionRecordQuery,
	'notebookId' | 'userId' | 'initiatorId' | 'unreclaimedOnly'
>;

type CapScope = 'user' | 'project';

/** `owner` fails closed only for invalid records whose raw `user_id` names that user. */
type InvalidRecords = 'skip' | 'throw' | { owner: UserId };

// A torn write usually still contains its owner, so fall back to a pattern match.
function storedUserId(text: string): unknown {
	try {
		const raw: unknown = JSON.parse(text);
		return typeof raw === 'object' && raw !== null && 'user_id' in raw ? raw.user_id : undefined;
	} catch {
		const match = /"user_id"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
		try {
			return match ? JSON.parse(match[1]) : undefined;
		} catch {
			return undefined;
		}
	}
}

function hasUnreclaimedSandbox(session: Session): boolean {
	return !!session.sandbox_id && !session.sandbox_reclaimed_at;
}

type StopEligibility = Pick<
	Session,
	'status' | 'expires_at' | 'last_heartbeat' | 'sandbox_id' | 'reconnect_reference'
>;

export interface SessionStopRequest {
	key?: string;
	requestedBy?: UserId;
	previousId?: string;
	force?: boolean;
	requireWorkspace?: boolean;
	trigger?: SessionStopAttempt['trigger'];
	unreachableEditorGraceMs?: number;
	eligibility?: StopEligibility;
}

function sameStopEligibility(current: Session, observed: StopEligibility): boolean {
	return (
		current.status === observed.status &&
		current.sandbox_id === observed.sandbox_id &&
		current.reconnect_reference === observed.reconnect_reference &&
		current.last_heartbeat === observed.last_heartbeat &&
		current.expires_at === observed.expires_at
	);
}

function needsSessionIndexEntry(session: Session | null): boolean {
	return session !== null && (!isTerminal(session.status) || hasUnreclaimedSandbox(session));
}

function countsTowardCap(session: Session, scope: CapScope): boolean {
	return (
		sessionModePolicy(session).capScope === scope &&
		((ACTIVE_STATUSES as readonly Session['status'][]).includes(session.status) ||
			(!!session.stop && hasUnreclaimedSandbox(session)) ||
			(scope === 'project' && hasUnreclaimedSandbox(session)))
	);
}

class SessionIndexMismatchError extends Error {
	override readonly name = 'SessionIndexMismatchError';
}

export function assertActivePublishSession(session: Session) {
	if (
		session.status !== 'running' ||
		session.ended_reason ||
		!session.sandbox_id ||
		!sessionPersistsEdits(session) ||
		[session.expires_at, session.authorization_expires_at].some(
			(at) => at && Date.parse(at) <= Date.now(),
		)
	)
		throw new ConflictError('A running persistent edit session is required');
}

function assertPublishAttemptIdle(session: Session) {
	const attempt = session.publish_draft?.attempt;
	if (attempt && attempt.until > Date.now())
		throw new ConflictError('A publication attempt is running');
}

const PUBLISH_ATTEMPT_LEASE_MS = 5 * 60_000;

export class SessionService {
	private readonly heartbeats = new SingleFlight<string, Session>();
	private readonly startupReads = new SingleFlight<string, Session>();
	private readonly startupListeners = new Map<string, Set<(session: Session) => void>>();
	private readonly index: SessionIndex;
	private readonly indexMigrationQueue = new KeyedSerialQueue<UserId>();
	private indexRepairCursor: UserId | undefined;
	private readonly validatedRecords: MetadataCache<Session>;
	private readonly editorClaims: MetadataCache<EditorClaim>;

	async assertReadyForMove(
		projectId: ProjectId,
		notebookIds: ReadonlySet<NotebookId>,
	): Promise<void> {
		for (const session of await this.listByProject(projectId)) {
			if (
				notebookIds.has(session.notebook_id) &&
				(!isTerminal(session.status) || (session.sandbox_id && !session.sandbox_reclaimed_at))
			)
				throw new ConflictError('Stop notebook and preview sessions before moving');
		}
	}

	async copyPruneCutoffForMove(
		source: ProjectId,
		destination: ProjectId,
		nid: NotebookId,
	): Promise<void> {
		await copyMoveObject(
			this.bucket,
			paths.versionPruneCutoff(source, nid),
			paths.versionPruneCutoff(destination, nid),
		);
	}

	async finishNotebookMove(
		source: ProjectId,
		nid: NotebookId,
		bucket = this.bucket,
	): Promise<void> {
		await bucket.delete([
			paths.editorClaim(source, nid),
			paths.appClaim(source, nid),
			paths.versionPruneCutoff(source, nid),
		]);
	}

	constructor(
		private readonly bucket: Bucket,
		private readonly metrics: Metrics = noopMetrics,
		private readonly recordCache = new EtagRecordCache<Session>(),
		private readonly indexReady: () => boolean = () => false,
		private readonly sessionRecords?: IndexedSessionRecords,
		private readonly transactions?: MetadataTransactions,
	) {
		this.index = new SessionIndex(bucket);
		this.validatedRecords = new MetadataCache(bucket, undefined, recordCache, metrics, {
			cache: 'session',
			service: 'SessionService',
		});
		this.editorClaims = new MetadataCache(bucket, undefined, undefined, metrics, {
			cache: 'editor_claim',
			service: 'SessionService',
		});
	}

	/**
	 * Compare-and-swap a session record so every status transition is atomic: a
	 * `terminate` that commits can't be clobbered back to `running` by an in-flight
	 * heartbeat — its conditional write fails the ETag check, `apply` re-runs against
	 * the fresh (terminal) state, and no-ops. See `mutateObject` in `./cas`.
	 */
	private async mutate(
		projectId: ProjectId,
		id: SessionId,
		apply: (session: Session) => Session | null,
		known?: KnownObject<Session>,
	): Promise<Session> {
		return (await this.mutateWithEtag(projectId, id, apply, known)).value;
	}

	private async mutateWithEtag(
		projectId: ProjectId,
		id: SessionId,
		apply: (session: Session) => Session | null,
		known?: KnownObject<Session>,
	): Promise<KnownObject<Session>> {
		const { value, etag, written } = await mutateObjectWithOutcome(
			this.bucket,
			paths.session(projectId, id),
			(raw) => parseStored(SessionSchema, raw, paths.session(projectId, id)),
			(session) => {
				const updated = apply(session);
				return updated && updated.status !== session.status
					? { ...updated, status_changed_at: new Date().toISOString() }
					: updated;
			},
			{
				known,
				notFound: () => new NotFoundError(`Session ${id} not found`),
				onConflict: () => this.metrics.increment('sessions.cas.conflict'),
				onExhausted: () => this.metrics.increment('sessions.cas.exhausted'),
			},
		);
		if (written) {
			this.notifyStartup(value);
			await this.removeFinishedIndexEntry(value);
		}
		return { value, etag };
	}

	private notifyStartup(session: Session): void {
		for (const listener of this.startupListeners.get(
			paths.session(session.project_id, session.session_id),
		) ?? [])
			listener(session);
	}

	async acknowledgeWorkingBranchSave(
		projectId: ProjectId,
		id: SessionId,
		notebookId: NotebookId,
		expected: VersionId,
		version: VersionId,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => {
			if (session.notebook_id !== notebookId)
				throw new ConflictError('Session belongs to another notebook');
			if (session.status !== 'running' && session.status !== 'terminating') return null;
			if (session.working_branch_version_id === version) return null;
			if ((session.working_branch_version_id ?? session.source_version_id) !== expected) {
				throw new ConflictError('Session save baseline changed');
			}
			return { ...session, working_branch_version_id: version };
		});
	}

	async createSession(input: CreateSessionInput): Promise<Session> {
		return (await this.createSessionWithEtag(input)).value;
	}

	// Within each quota, modes share a notebook slot across all unreclaimed allocations.
	async assertInitiatorCapacity(
		input: Pick<
			CreateSessionInput,
			| 'session_id'
			| 'initiator_id'
			| 'anonymous_app'
			| 'project_id'
			| 'notebook_id'
			| 'compute_resources'
		>,
		limits: InitiatorLimits,
	): Promise<void> {
		const initiatorId = input.initiator_id;
		if (!initiatorId) throw new ConflictError('Session initiator required');
		const sessions = await this.scanPrefix(paths.sessionsPrefix, (s) => s, {
			scope: { initiatorId, unreclaimedOnly: true },
			invalidRecords: 'throw',
			filter: (s) =>
				s.initiator_id === initiatorId &&
				s.anonymous_app === input.anonymous_app &&
				s.session_id !== input.session_id &&
				hasUnreclaimedSandbox(s),
		});
		// Another start for this target can be visible before either wins admission.
		const target = JSON.stringify([input.project_id, input.notebook_id]);
		const notebooks = new Set([target]);
		const gpu = new Set<string>();
		for (const s of sessions) {
			const key = JSON.stringify([s.project_id, s.notebook_id]);
			notebooks.add(key);
			if (s.compute_resources?.gpu) gpu.add(key);
		}
		if (notebooks.size > limits.maxNotebooks)
			throw new ResourceExhaustedError(
				`Running notebook limit reached (${limits.maxNotebooks}). Stop another notebook first.`,
				'initiator',
			);
		if (input.compute_resources?.gpu && gpu.add(target).size > limits.maxGpuNotebooks)
			throw new ResourceExhaustedError(
				`GPU notebook limit reached (${limits.maxGpuNotebooks}). Stop another GPU notebook first.`,
				'gpu',
			);
	}

	async createSessionWithEtag(
		input: CreateSessionInput,
		admission?: EditorAdmissionPolicy,
	): Promise<KnownObject<Session>> {
		validateAnonymousApp(input);
		if (this.transactions) {
			const stable = { ...input, session_id: input.session_id ?? createSessionId() };
			return this.transactions.run(
				[
					metadataScope('user', input.user_id),
					...(input.initiatorLimits && input.initiator_id
						? [metadataScope('user', input.initiator_id)]
						: []),
					metadataScope('project', input.project_id),
					metadataScope('notebook', input.project_id, input.notebook_id),
				],
				async (tx) => {
					const owner = new SessionService(
						tx.records,
						this.metrics,
						undefined,
						this.indexReady,
						tx.sessions,
					);
					if (admission) {
						if (input.mode === 'app' || input.ephemeral || input.origin || input.app_pool)
							throw new ConflictError(
								'This admission path requires its existing reservation protocol',
							);
						const projectKey = paths.project(input.project_id).meta;
						const notebookKey = paths.project(input.project_id).notebook(input.notebook_id).meta;
						const projectObject = await tx.records.get(projectKey);
						const notebookObject = await tx.records.get(notebookKey);
						if (!projectObject || !notebookObject)
							throw new NotFoundError('Session target no longer exists');
						const project = await readStored(ProjectSchema, projectObject, projectKey);
						const notebook = await readStored(NotebookMetaSchema, notebookObject, notebookKey);
						if (
							project.status !== 'active' ||
							notebook.status === 'deleted' ||
							notebook.move_id ||
							project.updated_at !== admission.projectUpdatedAt ||
							notebook.updated_at !== admission.notebookUpdatedAt
						)
							throw new ConflictError('Session policy changed; retry admission');
					}
					if (input.initiatorLimits)
						await owner.assertInitiatorCapacity(input, input.initiatorLimits);
					const created = await owner.createSessionWithEtag(stable);
					if (admission) {
						for (const cap of admissionCaps('edit', admission)) {
							if (cap.max && cap.max > 0)
								assertAdmissionRank(
									await owner.listActiveForUser(input.user_id),
									created.value.session_id,
									cap.max,
									cap.message(cap.max),
								);
						}
						const claim = await owner.claimEditor(
							input.project_id,
							input.notebook_id,
							created.value.session_id,
							input.editor_sandbox_sharing ?? 'shared',
							input.isolated_editor ? undefined : input.user_id,
						);
						if (!claim.claimed && claim.claim.session_id)
							throw new EditorClaimLostError(claim.claim.session_id);
						const sourceKey = paths.project(input.project_id).notebook(input.notebook_id).source;
						const sourceObject = await tx.records.get(sourceKey);
						if (!sourceObject) throw new NotFoundError('Notebook source no longer exists');
						const source = await readStored(SourceSchema, sourceObject, sourceKey);
						if (source.type === 'local') {
							if (input.source_version_id && input.source_version_id !== source.current_version_id)
								throw new ConflictError('Notebook source changed; retry admission');
							const token = await readLocalPublication(
								tx.records,
								input.project_id,
								input.notebook_id,
							);
							await publishLocalSource(
								tx.records,
								token,
								source.current_version_id,
								token.versions,
							);
						}
					}
					return created;
				},
			);
		}
		if (input.kernel_auth_token !== undefined) {
			assertValidKernelAuthToken(input.kernel_auth_token);
		}
		const sessionId = input.session_id ?? createSessionId();
		const now = new Date().toISOString();

		const session: Session = {
			...(input.origin ? { origin: input.origin } : {}),
			...(input.idle_timeout_ms ? { idle_timeout_ms: input.idle_timeout_ms } : {}),
			session_id: sessionId,
			notebook_id: input.notebook_id,
			project_id: input.project_id,
			user_id: input.user_id,
			...(input.initiator_id !== undefined && { initiator_id: input.initiator_id }),
			...(input.anonymous_app && { anonymous_app: true as const }),
			...(input.isolated_editor && { isolated_editor: true as const }),
			status: 'starting',
			status_changed_at: now,
			started_at: now,
			last_heartbeat: now,
			...(input.ephemeral ? { ephemeral: true } : {}),
			...(input.persistence_mode && { persistence_mode: input.persistence_mode }),
			...(input.personal_oauth && { personal_oauth: true as const }),
			...(input.restricted_viewer_credentials !== undefined
				? { restricted_viewer_credentials: input.restricted_viewer_credentials }
				: {}),
			...(input.app_pool ? { app_pool: true as const } : {}),
			...(input.mode && input.mode !== 'edit' ? { mode: input.mode } : {}),
			...(input.source_version_id ? { source_version_id: input.source_version_id } : {}),
			...(input.editor_sandbox_sharing
				? { editor_sandbox_sharing: input.editor_sandbox_sharing }
				: {}),
			...(input.authorization_expires_at
				? { authorization_expires_at: input.authorization_expires_at }
				: {}),
			runtime: input.runtime,
			sandbox_id: input.sandbox_id,
			kernel_auth_token: input.kernel_auth_token,
			publish_request_key_hash: input.publish_request_key_hash,
			sandbox_url: input.sandbox_url,
			compute_profile: input.compute_profile,
			scheduling_metadata: input.scheduling_metadata,
			compute_resources: input.compute_resources,
			...(input.compute_from_snapshot ? { compute_from_snapshot: true } : {}),
		};

		const sessionPath = paths.session(input.project_id, sessionId);
		const written = await this.bucket.put(sessionPath, JSON.stringify(session), {
			onlyIfNotExists: true,
		});
		if (input.source_version_id) {
			let cutoff: VersionId | null;
			try {
				cutoff = await this.getVersionPruneCutoff(input.project_id, input.notebook_id);
			} catch (error) {
				await this.failCreatedSession(sessionPath, written.etag, session, {
					code: 'SOURCE_VERSION_CHECK_FAILED',
					message: 'The source version could not be verified',
				});
				throw error;
			}
			if (cutoff && input.source_version_id <= cutoff) {
				await this.failCreatedSession(sessionPath, written.etag, session, {
					code: 'SOURCE_VERSION_PRUNED',
					message: 'The source version is no longer available for a new session',
				});
				throw new ConflictError(
					'The source version is no longer available; reload the notebook and retry',
				);
			}
		}
		try {
			await this.index.register(session, () => this.scanUserIndexReferences(input.user_id));
		} catch (error) {
			this.indexWriteFailed(error);
			await this.failCreatedSession(sessionPath, written.etag, session, {
				code: 'SESSION_INDEX_UNAVAILABLE',
				message: 'Session admission could not be registered',
			});
			throw error;
		}
		return { value: session, etag: written.etag };
	}

	private async failCreatedSession(
		key: string,
		etag: string,
		session: Session,
		error: { code: string; message: string },
	): Promise<void> {
		try {
			const failed: Session = {
				...session,
				status: 'failed',
				status_changed_at: new Date().toISOString(),
				error,
			};
			await this.bucket.put(key, JSON.stringify(failed), {
				onlyIfEtagMatches: etag,
			});
			this.notifyStartup(failed);
		} catch (cause) {
			logOperationalError(
				'session_creation_rejection_failed',
				{ operation: 'session.create.reject', object: key },
				cause,
			);
		}
	}

	private async getVersionPruneCutoff(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<VersionId | null> {
		const key = paths.versionPruneCutoff(projectId, notebookId);
		const object = await this.bucket.get(key);
		if (!object) return null;
		return (await readStored(VersionPruneCutoffSchema, object, key)).cutoff_version_id;
	}

	async advanceVersionPruneCutoff(
		projectId: ProjectId,
		notebookId: NotebookId,
		cutoff: VersionId,
	): Promise<void> {
		const key = paths.versionPruneCutoff(projectId, notebookId);
		await withCasRetry(this.bucket, async (cas) => {
			const existing = await this.bucket.get(key);
			if (!existing) {
				await cas.put(key, JSON.stringify({ cutoff_version_id: cutoff }), {
					onlyIfNotExists: true,
				});
				return;
			}
			const current = (await readStored(VersionPruneCutoffSchema, existing, key)).cutoff_version_id;
			if (current >= cutoff) return;
			await cas.put(key, JSON.stringify({ cutoff_version_id: cutoff }), {
				onlyIfEtagMatches: existing.etag,
			});
		});
	}

	async waitForStartup(
		session: Session,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<Session> {
		if (session.status !== 'starting' || timeoutMs <= 0) return session;
		signal?.throwIfAborted();
		const key = paths.session(session.project_id, session.session_id);
		const completed = Promise.withResolvers<Session>();
		const polling = new AbortController();
		const budget = setTimeout(() => completed.resolve(session), Math.min(timeoutMs, 20_000));
		const listener = (value: Session) => {
			if (value.status !== 'starting') completed.resolve(structuredClone(value));
		};
		const listeners = this.startupListeners.get(key) ?? new Set();
		listeners.add(listener);
		this.startupListeners.set(key, listeners);
		const poll = async () => {
			for (;;) {
				const current = await withAbortSignal(
					this.startupReads.run(key, () => this.getSession(session.project_id, session.session_id)),
					polling.signal,
				);
				if (current.status !== 'starting') return current;
				await sleep(1000, polling.signal);
			}
		};
		const pending = poll();
		try {
			return structuredClone(
				await withAbortSignal(Promise.race([completed.promise, pending]), signal),
			);
		} finally {
			clearTimeout(budget);
			polling.abort();
			await pending.catch(() => {});
			listeners.delete(listener);
			if (listeners.size === 0) {
				this.startupListeners.delete(key);
				this.startupReads.delete(key);
			}
		}
	}

	async getSession(projectId: ProjectId, id: SessionId): Promise<Session> {
		return (await this.getSessionWithEtag(projectId, id)).value;
	}

	async getSessionWithEtag(projectId: ProjectId, id: SessionId): Promise<KnownObject<Session>> {
		const key = paths.session(projectId, id);
		const obj = await this.bucket.get(key);
		if (!obj) {
			throw new NotFoundError(`Session ${id} not found`);
		}

		return { value: await readStored(SessionSchema, obj, key), etag: obj.etag };
	}

	/** Publish runtime details unless the session is stopping or terminal. */
	async setRunning(
		projectId: ProjectId,
		id: SessionId,
		sandboxUrl: string,
		usedFallback?: boolean,
		originUrl?: string,
		expiresAt?: string,
		integrations?: Session['integrations'],
		sandboxDeadlineAt?: string,
		known?: KnownObject<Session>,
		reconnectReference?: string,
		startup?: NonNullable<Session['startup']>,
	): Promise<Session> {
		const reference = SessionSchema.shape.reconnect_reference.parse(reconnectReference);
		const progress = startup === undefined ? undefined : SessionStartupSchema.parse(startup);
		return this.mutate(
			projectId,
			id,
			(session) => {
				if (isTerminal(session.status) || session.status === 'terminating') return null;

				return runningSession(session, {
					ready_at: new Date().toISOString(),
					sandbox_url: sandboxUrl,
					used_fallback: usedFallback,
					sandbox_origin_url: originUrl,
					expires_at: expiresAt,
					integrations,
					sandbox_deadline_at: sandboxDeadlineAt,
					reconnect_reference: reference,
					startup: progress,
				});
			},
			known,
		);
	}

	async recordAdmission(session: KnownObject<Session>): Promise<KnownObject<Session>> {
		return this.mutateWithEtag(
			session.value.project_id,
			session.value.session_id,
			(current) => {
				if (current.status !== 'starting' || current.stop || current.sandbox_reclaimed_at)
					throw new ConflictError('The session is no longer starting');
				return current.admitted_at ? null : { ...current, admitted_at: new Date().toISOString() };
			},
			session,
		);
	}

	async recordStartupCompletion(
		projectId: ProjectId,
		id: SessionId,
		completion: StartupCompletion,
		known?: KnownObject<Session>,
	): Promise<KnownObject<Session>> {
		const receipt = SessionStartupCompletionSchema.parse(completion);
		return this.mutateWithEtag(
			projectId,
			id,
			(session) => {
				if (
					session.status !== 'starting' ||
					session.stop ||
					session.sandbox_reclaimed_at ||
					session.sandbox_id !== receipt.sandbox_id
				)
					throw new ConflictError('The starting runtime is no longer current');
				if (session.startup_completion) {
					if (session.startup_completion.id === receipt.id) return null;
					throw new ConflictError('Runtime completion was already recorded');
				}
				return {
					...session,
					startup_completion: receipt,
					last_heartbeat: receipt.ready_at,
					...(receipt.reconnect_reference
						? { reconnect_reference: receipt.reconnect_reference }
						: {}),
				};
			},
			known?.value.status === 'starting' && !known.value.startup_completion ? known : undefined,
		);
	}

	async completeStartup(
		projectId: ProjectId,
		id: SessionId,
		completionId: string,
		known?: KnownObject<Session>,
	): Promise<Session> {
		return this.mutate(
			projectId,
			id,
			(session) => {
				const receipt = session.startup_completion;
				if (
					!receipt ||
					receipt.id !== completionId ||
					receipt.sandbox_id !== session.sandbox_id ||
					session.sandbox_reclaimed_at ||
					session.stop
				)
					throw new ConflictError('The prepared runtime is no longer current');
				if (session.status === 'running') return null;
				if (session.status !== 'starting')
					throw new ConflictError('The session is no longer starting');
				if (
					[session.authorization_expires_at, receipt.expires_at, receipt.sandbox_deadline_at].some(
						(at) => at !== undefined && Date.parse(at) <= Date.now(),
					)
				)
					throw new StartupCompletionExpiredError();
				return runningSession(session, receipt);
			},
			known?.value.status === 'starting' ? known : undefined,
		);
	}

	async rejectStartupCompletion(
		projectId: ProjectId,
		id: SessionId,
		expected: { sandbox_id: SandboxId; id?: string; status?: 'starting' | 'running' },
		error: { code: string; message: string },
	): Promise<boolean> {
		let rejected = false;
		await this.mutate(projectId, id, (session) => {
			rejected =
				!session.stop &&
				!session.sandbox_reclaimed_at &&
				session.sandbox_id === expected.sandbox_id &&
				(expected.status === undefined || session.status === expected.status) &&
				session.startup_completion?.id === expected.id &&
				(session.status === 'starting' ||
					(expected.id !== undefined && session.status === 'running'));
			if (!rejected) return null;
			return { ...session, status: 'failed', error };
		});
		return rejected;
	}

	/** Slide a live session's graceful-teardown deadline forward (the lifecycle
	 * sweep extends instead of reaping while editors are still connected). Never
	 * revives a terminal/terminating session. */
	async extendExpiry(projectId: ProjectId, id: SessionId, newExpiresAt: string): Promise<Session> {
		return this.mutate(projectId, id, (session) => {
			if (isTerminal(session.status) || session.status === 'terminating') return null;
			if (session.expires_at && Date.parse(session.expires_at) >= Date.parse(newExpiresAt))
				return null;
			return { ...session, expires_at: newExpiresAt };
		});
	}

	/** Apply a credential deadline without ever extending an existing bound. */
	async tightenAuthorizationDeadline(
		projectId: ProjectId,
		id: SessionId,
		deadline: string,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => {
			if (
				session.authorization_expires_at !== undefined &&
				Date.parse(session.authorization_expires_at) <= Date.parse(deadline)
			) {
				return null;
			}
			return { ...session, authorization_expires_at: deadline };
		});
	}

	/** Record when the periodic snapshotter last saved this session. Pure cadence
	 * bookkeeping — never touches status, so it also applies to an `expired` record
	 * whose sandbox is still being snapshotted while editors remain connected. */
	async markSnapshotted(projectId: ProjectId, id: SessionId, at: string): Promise<Session> {
		return this.mutate(projectId, id, (session) => ({ ...session, last_snapshot_at: at }));
	}

	get supportsAtomicMetadata(): boolean {
		return this.transactions !== undefined;
	}

	async commitCapturePublication(
		token: LocalPublicationToken,
		versionId: VersionId,
		versions: LocalPublicationVersion[],
		authority: { session: Session; stopLease?: { attemptId: string; leaseId: string } },
		at: string,
	): Promise<void> {
		if (!this.transactions) throw new Error('Atomic capture requires metadata transactions');
		const { session, stopLease } = authority;
		if (session.project_id !== token.projectId || session.notebook_id !== token.notebookId)
			throw new ConflictError('Capture identity mismatch');
		await this.transactions.run(
			[metadataScope('notebook', token.projectId, token.notebookId)],
			async (tx) => {
				const owner = new SessionService(
					tx.records,
					this.metrics,
					undefined,
					this.indexReady,
					tx.sessions,
				);
				await owner.assertCaptureOwnership(session, stopLease);
				const cutoff = await owner.getVersionPruneCutoff(token.projectId, token.notebookId);
				if (cutoff && versionId <= cutoff)
					throw new PublicationConflictError('Captured version has been pruned', 'version_pruned');
				await publishLocalSource(tx.records, token, versionId, versions);
				await owner.recordDurableCapture(session, at, versionId);
			},
		);
	}

	private publishRequestPrefix(session: Session, id: string) {
		return paths.project(session.project_id).notebook(session.notebook_id).publishRequestPrefix(id);
	}

	verifiedPublishCommits(session: Session, requestId: string) {
		const prefix = this.publishRequestPrefix(session, requestId);
		const key = (sha: string) => `${prefix}verified-commits/${encodeURIComponent(sha)}`;
		return {
			add: async (sha: string) => {
				await putIfAbsent(this.bucket, key(sha), sha);
			},
			has: async (sha: string) => !!(await this.bucket.head(key(sha))),
		};
	}

	async publishRequestText(session: Session, draft: NonNullable<Session['publish_draft']>) {
		const key = this.publishRequestPrefix(session, draft.id) + draft.text_hash;
		const object = await this.bucket.get(key);
		if (!object) throw new NotFoundError('Publish request text has expired');
		return readStored(PullRequestTextSchema, object, key);
	}

	private async preparePublishText(
		session: Session,
		id: string,
		text: { title: string; body: string },
	) {
		const value = JSON.stringify({ title: text.title, body: text.body });
		const hash = await sha256Hex(value);
		const key = this.publishRequestPrefix(session, id) + hash;
		return { hash, write: () => putIfAbsent(this.bucket, key, value) };
	}

	private async mutatePublishDraft(
		session: Session,
		id: string,
		apply: (session: Session) => Session | null,
	) {
		const { project_id: pid, session_id: sid } = session;
		try {
			return await this.mutate(pid, sid, apply);
		} catch (error) {
			// Dismissal or replacement can finish its cleanup before a delayed text write lands.
			if (
				error instanceof NotFoundError ||
				(error instanceof ConflictError &&
					(await this.getSession(pid, sid)).publish_draft?.id !== id)
			)
				await deleteByPrefix(this.bucket, this.publishRequestPrefix(session, id));
			throw error;
		}
	}

	async replacePublishRequest(
		session: Session,
		draft: { id: string; digest: string; title: string; body: string },
	) {
		assertPublishAttemptIdle(session);
		const text = await this.preparePublishText(session, draft.id, draft);
		await text.write();
		let previous: string | undefined;
		await this.mutatePublishDraft(session, draft.id, (current) => {
			assertActivePublishSession(current);
			assertPublishAttemptIdle(current);
			if (current.working_branch_version_id !== session.working_branch_version_id)
				throw new ConflictError('The working branch changed during submission. Submit again.');
			if (current.sandbox_id !== session.sandbox_id) throw new ConflictError('The runtime changed');
			previous = current.publish_draft?.id;
			return {
				...current,
				publish_draft: { id: draft.id, digest: draft.digest, text_hash: text.hash },
			};
		});
		if (previous && previous !== draft.id)
			await deleteByPrefix(this.bucket, this.publishRequestPrefix(session, previous));
	}

	async claimPublishRequest(
		pid: ProjectId,
		sid: SessionId,
		id: string,
		actor: UserId,
		text: { title: string; body: string },
		workingBranch = false,
	) {
		const initial = await this.getSession(pid, sid);
		const payload = await this.preparePublishText(initial, id, text);
		const check = (current: Session) => {
			const draft = current.publish_draft;
			if (draft?.id !== id)
				throw new ConflictError('This publish request was dismissed or replaced');
			if (draft.pull_request_url) return draft;
			assertActivePublishSession(current);
			assertPublishAttemptIdle(current);
			if (draft.reviewer === actor && draft.text_hash !== payload.hash)
				throw new ConflictError(
					'This publish request was already confirmed with different PR text.',
				);
			return draft;
		};
		const existing = check(initial);
		if (existing.pull_request_url) return existing;
		await payload.write();
		const attempt = { id: crypto.randomUUID(), until: Date.now() + PUBLISH_ATTEMPT_LEASE_MS };
		const session = await this.mutatePublishDraft(initial, id, (current) => {
			const draft = check(current);

			if (draft.pull_request_url) return null;
			return {
				...current,
				publish_draft: {
					...draft,
					text_hash: payload.hash,
					reviewer: actor,
					...(workingBranch && { save_reviewer: draft.save_reviewer ?? draft.reviewer ?? actor }),
					attempt,
				},
			};
		});
		return session.publish_draft!;
	}

	async updatePublishAttempt(
		pid: ProjectId,
		sid: SessionId,
		attemptId: string,
		update:
			| 'check'
			| 'release'
			| { saved_commit?: string; save_reviewer: UserId }
			| { pull_request_url: string },
	) {
		const renewUntil = Date.now() + PUBLISH_ATTEMPT_LEASE_MS;
		await this.mutate(pid, sid, (current) => {
			const draft = current.publish_draft;
			if (!draft?.attempt || draft.attempt.id !== attemptId) {
				if (update === 'release' || (typeof update === 'object' && 'pull_request_url' in update))
					return null;
				throw new ConflictError('This publish request was replaced or dismissed');
			}
			if (update === 'check') {
				assertActivePublishSession(current);
				if (draft.attempt.until >= renewUntil) return null;
				return {
					...current,
					publish_draft: {
						...draft,
						attempt: { ...draft.attempt, until: renewUntil },
					},
				};
			}
			if (typeof update === 'object' && 'pull_request_url' in update)
				return { ...current, publish_draft: { ...draft, ...update, attempt: undefined } };
			if (update === 'release')
				return { ...current, publish_draft: { ...draft, attempt: undefined } };
			return { ...current, publish_draft: { ...draft, ...update } };
		});
	}

	async dismissPublishRequest(pid: ProjectId, sid: SessionId, id: string) {
		let dismissed = false;
		const session = await this.mutate(pid, sid, (current) => {
			dismissed = current.publish_draft?.id === id;
			if (!dismissed) return null;
			assertPublishAttemptIdle(current);
			return { ...current, publish_draft: undefined };
		});
		if (dismissed) await deleteByPrefix(this.bucket, this.publishRequestPrefix(session, id));
	}

	async recordCaptureAttempt(session: Session): Promise<void> {
		await this.mutate(session.project_id, session.session_id, (current) => {
			if (current.sandbox_id !== session.sandbox_id || current.sandbox_reclaimed_at) return null;
			return { ...current, last_capture_attempt_at: new Date().toISOString() };
		});
	}

	async recordDurableCapture(session: Session, at: string, versionId: VersionId): Promise<Session> {
		return this.mutate(session.project_id, session.session_id, (current) => {
			if (current.sandbox_id !== session.sandbox_id || current.sandbox_reclaimed_at)
				throw new ConflictError('The captured runtime is no longer current');
			if (current.last_durable_capture && current.last_durable_capture.at > at) return null;
			return {
				...current,
				last_snapshot_at: at,
				last_durable_capture: { at, version_id: versionId },
				save_dirty:
					current.save_dirty?.id === session.save_dirty?.id ? undefined : current.save_dirty,
			};
		});
	}

	async acknowledgeRuntimeSave(
		projectId: ProjectId,
		id: SessionId,
		acknowledgedAt = new Date().toISOString(),
	): Promise<Session> {
		const dirty = { id: crypto.randomUUID(), acknowledged_at: acknowledgedAt };
		return this.mutate(projectId, id, (session) => {
			if (!sessionPersistsEdits(session) || session.sandbox_reclaimed_at) return null;
			return { ...session, save_dirty: dirty };
		});
	}

	/** Clears only the save generation the caller observed, so a newer save stays dirty. */
	async clearSaveDirty(session: Session): Promise<void> {
		if (!session.save_dirty) return;
		await this.mutate(session.project_id, session.session_id, (current) =>
			current.save_dirty?.id === session.save_dirty?.id
				? { ...current, save_dirty: undefined }
				: null,
		);
	}

	async requestStop(
		projectId: ProjectId,
		id: SessionId,
		request: SessionStopRequest = {},
	): Promise<Session> {
		const attemptId = crypto.randomUUID();
		return this.mutate(projectId, id, (current) => {
			if (request.eligibility && !sameStopEligibility(current, request.eligibility)) return null;
			const previous = current.stop;
			// A retained runtime can resume without changing its stop ID.
			if (
				request.trigger === 'reconcile' &&
				request.previousId &&
				((request.requestedBy && !isInactive(current.status)) ||
					previous?.id !== request.previousId)
			)
				return null;
			if (request.unreachableEditorGraceMs !== undefined) {
				if (current.status !== 'expired' || current.sandbox_reclaimed_at || previous) return null;
				// Claim the stop in the same CAS as the grace check so an active probe can reset it.
				const since = current.reclaim_probe_failed_since;
				if (!since) return { ...current, reclaim_probe_failed_since: new Date().toISOString() };
				if (Date.now() - Date.parse(since) < request.unreachableEditorGraceMs) return null;
			}
			const security =
				request.trigger === 'security' &&
				request.force === true &&
				isPastAuthorizationDeadline(current, Date.now());
			if (request.trigger === 'security' && !security)
				throw new ConflictError('Security retirement requires expired authorization');
			if (security && previous?.trigger === 'security' && previous.force) return null;
			if (request.key) {
				const replay = [previous, ...(current.stop_receipts ?? [])].find(
					(stop) => stop?.request_key === request.key,
				);
				if (replay) {
					if (replay.force !== !!request.force || replay.previous_id !== request.previousId)
						throw new ConflictError('The stop request key was already used with different options');
					if (replay.id !== previous?.id)
						throw new ConflictError('This stop attempt has been superseded');
					return null;
				}
			}
			if (current.sandbox_reclaimed_at || previous?.outcome === 'stopped') return null;
			if (!security && previous && !['retained', 'uncertain'].includes(previous.outcome)) {
				if (!request.key && !request.force && !request.previousId) return null;
				throw new ConflictError('A stop attempt is already in progress');
			}
			// Replays remain fenced after their receipt leaves the bounded ring.
			if (!security && previous?.id !== request.previousId)
				throw new ConflictError('The previous stop attempt must be acknowledged before retrying');
			if (!security && previous && !request.key)
				throw new ConflictError('Retry requires a new stop request key');
			const now = new Date().toISOString();
			return {
				...current,
				status: isTerminal(current.status) ? current.status : 'terminating',
				terminating_at: now,
				stop: {
					id: attemptId,
					request_key: request.key,
					requested_by: request.requestedBy,
					previous_id: request.previousId,
					trigger: request.trigger ?? 'interactive',
					force: !!request.force,
					// A retry or a different worker must not weaken the original save requirement.
					...(!request.force && (request.requireWorkspace || previous?.require_workspace)
						? { require_workspace: true as const }
						: {}),
					eligible_heartbeat: current.last_heartbeat,
					eligible_expires_at: current.expires_at,
					requested_at: now,
					updated_at: now,
					outcome: 'pending',
				},
				stop_receipts: previous
					? [...(current.stop_receipts ?? []), previous].slice(-16)
					: current.stop_receipts,
			};
		});
	}

	async finalizeStop(session: Session): Promise<Session> {
		return this.mutate(session.project_id, session.session_id, (current) => {
			if (
				current.stop?.id !== session.stop?.id ||
				current.stop?.outcome !== 'stopped' ||
				current.stop.finalized_at
			)
				return null;
			return { ...current, stop: { ...current.stop, finalized_at: new Date().toISOString() } };
		});
	}

	async claimStop(session: Session, leaseId: string): Promise<Session | null> {
		let acquired = false;
		const updated = await this.mutate(session.project_id, session.session_id, (current) => {
			acquired = false;
			const stop = current.stop;
			if (
				!stop ||
				stop.id !== session.stop?.id ||
				['stopped', 'retained', 'uncertain'].includes(stop.outcome)
			)
				return null;
			if (
				stop.lease_id &&
				stop.lease_id !== leaseId &&
				Date.parse(stop.lease_expires_at ?? '') > Date.now()
			)
				return null;
			acquired = true;
			return {
				...current,
				stop: {
					...stop,
					lease_id: leaseId,
					lease_expires_at: new Date(Date.now() + Millis.minutes(3)).toISOString(),
				},
			};
		});
		return acquired ? updated : null;
	}

	async confirmRetainedRuntimeResumed(session: Session): Promise<Session> {
		return this.mutate(session.project_id, session.session_id, (current) => {
			if (
				current.stop?.id !== session.stop?.id ||
				!current.stop ||
				!['retained', 'uncertain'].includes(current.stop.outcome) ||
				current.sandbox_reclaimed_at
			)
				return null;
			return {
				...current,
				status: isTerminal(current.status) ? current.status : 'running',
				terminating_at: undefined,
				stop: { ...current.stop, runtime_state: 'running' },
			};
		});
	}

	async releaseStopLease(session: Session, leaseId: string): Promise<void> {
		await this.mutate(session.project_id, session.session_id, (current) => {
			if (current.stop?.id !== session.stop?.id || current.stop?.lease_id !== leaseId) return null;
			return {
				...current,
				stop: { ...current.stop, lease_id: undefined, lease_expires_at: undefined },
			};
		});
	}

	async updateStop(
		session: Session,
		leaseId: string,
		update: Partial<
			Pick<
				SessionStopAttempt,
				| 'outcome'
				| 'runtime_token'
				| 'runtime_directory'
				| 'runtime_state'
				| 'failure'
				| 'captured_at'
				| 'version_id'
			>
		>,
		receiptToken?: string,
	): Promise<Session> {
		return this.mutate(session.project_id, session.session_id, (current) => {
			const stop = current.stop;
			if (
				!stop ||
				stop.id !== session.stop?.id ||
				stop.lease_id !== leaseId ||
				Date.parse(stop.lease_expires_at ?? '') <= Date.now()
			)
				throw new ConflictError('The stop attempt lease is no longer owned by this request');
			// A save can arrive while another replica reads the supervisor's journal.
			// Check the capture pair in the same CAS that authorizes cleanup.
			if (
				receiptToken !== undefined &&
				(stop.runtime_token !== receiptToken ||
					stop.outcome !== 'durable' ||
					stop.runtime_state !== 'paused' ||
					!stop.captured_at ||
					!stop.version_id ||
					current.save_dirty ||
					current.last_durable_capture?.at !== stop.captured_at ||
					current.last_durable_capture.version_id !== stop.version_id)
			)
				throw new ConflictError('The stop receipt no longer matches the durable capture');
			const ended = update.outcome && ['stopped', 'retained', 'uncertain'].includes(update.outcome);
			const resumed = ended && update.outcome !== 'stopped' && update.runtime_state === 'running';
			return {
				...current,
				...(resumed
					? {
							status: isTerminal(current.status) ? current.status : ('running' as const),
							terminating_at: undefined,
						}
					: {}),
				stop: {
					...stop,
					...update,
					updated_at: new Date().toISOString(),
					lease_id: ended ? undefined : leaseId,
					lease_expires_at: ended
						? undefined
						: new Date(Date.now() + Millis.minutes(3)).toISOString(),
				},
			};
		});
	}

	async beginSurfaceStart(
		projectId: ProjectId,
		id: SessionId,
		surface: SurfaceId,
		options?: { replaceReady?: { startedAt?: string; url?: string } },
	): Promise<{
		session: Session;
		transitioned: boolean;
		attemptId?: string;
		cleanupExistingProcess?: boolean;
	}> {
		let transitioned = false;
		let cleanupExistingProcess = false;
		const attemptId = crypto.randomUUID();
		const now = Date.now();
		const leaseMs = Number(SURFACE_START_LEASE_MS);
		const session = await this.mutate(projectId, id, (current) => {
			const state = current.surfaces?.[surface];
			const attemptStartedAt = state?.attempt_started_at
				? Date.parse(state.attempt_started_at)
				: Number.NaN;
			const attemptAge = now - attemptStartedAt;
			const expiredAttempt =
				state?.status === 'starting' &&
				(!Number.isFinite(attemptStartedAt) || attemptAge >= leaseMs || attemptAge < -leaseMs);
			const replaceReady =
				state?.status === 'ready' &&
				options?.replaceReady !== undefined &&
				state.started_at === options.replaceReady.startedAt &&
				state.url === options.replaceReady.url;
			const restartable =
				state === undefined ||
				state.status === 'stopped' ||
				state.status === 'failed' ||
				state.status === 'unavailable';
			transitioned =
				current.status === 'running' && (restartable || expiredAttempt || replaceReady);
			if (!transitioned) return null;
			cleanupExistingProcess = state !== undefined && state.status !== 'unavailable';
			return {
				...current,
				surfaces: {
					...current.surfaces,
					[surface]: {
						status: 'starting',
						attempt_id: attemptId,
						attempt_started_at: new Date(now).toISOString(),
					},
				},
			};
		});
		return {
			session,
			transitioned,
			...(transitioned ? { attemptId, cleanupExistingProcess } : {}),
		};
	}

	async setSurfaceStateForAttempt(
		projectId: ProjectId,
		id: SessionId,
		surface: SurfaceId,
		attemptId: string,
		state: SurfaceState,
	): Promise<{ session: Session; transitioned: boolean }> {
		let transitioned = false;
		const session = await this.mutate(projectId, id, (current) => {
			const existing = current.surfaces?.[surface];
			transitioned =
				existing?.status === 'starting' &&
				existing.attempt_id === attemptId &&
				(current.status === 'running' || state.status !== 'ready');
			if (!transitioned) return null;
			return { ...current, surfaces: { ...current.surfaces, [surface]: state } };
		});
		return { session, transitioned };
	}

	async beginSurfaceStop(
		projectId: ProjectId,
		id: SessionId,
		surface: SurfaceId,
	): Promise<{
		session: Session;
		transitioned: boolean;
		attemptId?: string;
		previousStatus?: SurfaceState['status'];
	}> {
		let transitioned = false;
		let previousStatus: SurfaceState['status'] | undefined;
		const attemptId = crypto.randomUUID();
		const session = await this.mutate(projectId, id, (current) => {
			const existing = current.surfaces?.[surface];
			previousStatus = existing?.status;
			const now = Date.now();
			const staleStop =
				current.status === 'running' &&
				existing?.attempt_started_at !== undefined &&
				now - Date.parse(existing.attempt_started_at) >= SURFACE_STOP_LEASE_MS;
			transitioned =
				existing?.status !== 'stopped' && (existing?.status !== 'stopping' || staleStop);
			if (!transitioned) return null;
			const cancelledAttemptId =
				existing?.status === 'starting' ? existing.attempt_id : existing?.cancelled_attempt_id;
			return {
				...current,
				surfaces: {
					...current.surfaces,
					[surface]: {
						status: 'stopping',
						attempt_id: attemptId,
						attempt_started_at: new Date(now).toISOString(),
						...(cancelledAttemptId ? { cancelled_attempt_id: cancelledAttemptId } : {}),
					},
				},
			};
		});
		return {
			session,
			transitioned,
			...(transitioned ? { attemptId, previousStatus } : {}),
		};
	}

	async setSurfaceStateForStopAttempt(
		projectId: ProjectId,
		id: SessionId,
		surface: SurfaceId,
		attemptId: string,
		state: SurfaceState,
	): Promise<{ session: Session; transitioned: boolean }> {
		let transitioned = false;
		const session = await this.mutate(projectId, id, (current) => {
			const existing = current.surfaces?.[surface];
			transitioned = existing?.status === 'stopping' && existing.attempt_id === attemptId;
			if (!transitioned) return null;
			return { ...current, surfaces: { ...current.surfaces, [surface]: state } };
		});
		return { session, transitioned };
	}

	async setSurfaceState(
		projectId: ProjectId,
		id: SessionId,
		surface: SurfaceId,
		state: SurfaceState,
	): Promise<Session> {
		return this.mutate(projectId, id, (current) => {
			if (
				current.status !== 'running' &&
				(state.status === 'starting' || state.status === 'ready')
			) {
				return null;
			}
			return { ...current, surfaces: { ...current.surfaces, [surface]: state } };
		});
	}

	/** Record provider-confirmed sandbox destruction for claim fencing and reconciliation. */
	async markSandboxReclaimed(
		projectId: ProjectId,
		id: SessionId,
		at: string,
		expectedSandboxId?: SandboxId,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => {
			if (expectedSandboxId && session.sandbox_id !== expectedSandboxId) return null;
			const stop = session.stop;
			const stopped = expectedSandboxId && stop && ['retained', 'uncertain'].includes(stop.outcome);
			return {
				...session,
				sandbox_reclaimed_at: at,
				...(stopped
					? {
							stop: {
								...stop,
								outcome: 'stopped' as const,
								runtime_state: 'stopped' as const,
								updated_at: at,
							},
						}
					: {}),
			};
		});
	}

	async relinquishStartingSandbox(
		projectId: ProjectId,
		id: SessionId,
		sandboxId: SandboxId,
	): Promise<boolean> {
		let relinquished = false;
		await this.mutate(projectId, id, (session) => {
			relinquished = session.status === 'starting' && session.sandbox_id === sandboxId;
			if (!relinquished) return null;
			return { ...session, sandbox_reclaimed_at: new Date().toISOString() };
		});
		return relinquished;
	}

	async replaceStartingSandbox(
		projectId: ProjectId,
		id: SessionId,
		expectedSandboxId: SandboxId,
		sandboxId: SandboxId,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => {
			if (session.status !== 'starting' || session.sandbox_id !== expectedSandboxId) {
				throw new ConflictError('The starting session sandbox changed');
			}
			return {
				...session,
				sandbox_id: sandboxId,
				sandbox_reclaimed_at: undefined,
				startup: undefined,
				startup_completion: undefined,
			};
		});
	}

	async markTakeoverCaptureCompleted(
		projectId: ProjectId,
		id: SessionId,
		at: string,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => ({
			...session,
			takeover_capture_completed_at: at,
		}));
	}

	async heartbeat(
		projectId: ProjectId,
		id: SessionId,
		known?: KnownObject<Session>,
	): Promise<Session> {
		const touch = () =>
			this.mutate(
				projectId,
				id,
				(session) => {
					const now = Date.now();
					if (
						session.status !== 'running' ||
						isPastAuthorizationDeadline(session, now) ||
						now - Date.parse(session.last_heartbeat) < HEARTBEAT_PERSIST_INTERVAL_MS
					) {
						return null;
					}
					return { ...session, last_heartbeat: new Date(now).toISOString() };
				},
				known,
			);
		return known?.etag
			? this.heartbeats.run(JSON.stringify([projectId, id, known.etag]), touch)
			: touch();
	}

	/**
	 * Only the caller with `transitioned: true` owns teardown.
	 * Terminal or terminating sessions return unchanged, including after a CAS retry.
	 */
	async beginTerminating(
		projectId: ProjectId,
		id: SessionId,
		attribution?: { reason: 'takeover'; by: UserId },
		known?: KnownObject<Session>,
		eligibility?: StopEligibility,
	): Promise<{ session: Session; transitioned: boolean }> {
		let transitioned = false;
		const session = await this.mutate(
			projectId,
			id,
			(current) => {
				const next =
					eligibility && !sameStopEligibility(current, eligibility)
						? null
						: nextStatus(current.status, 'terminate');
				transitioned = next !== null;
				if (!next) return null;
				const now = new Date().toISOString();
				const surfaces = Object.fromEntries(
					Object.entries(current.surfaces ?? {}).map(([surface, state]) => {
						if (
							surface === 'marimo' ||
							(state.status !== 'starting' &&
								state.status !== 'ready' &&
								state.status !== 'stopping')
						) {
							return [surface, state];
						}
						const cancelledAttemptId =
							state.status === 'starting' ? state.attempt_id : state.cancelled_attempt_id;
						return [
							surface,
							{
								status: 'stopping' as const,
								attempt_id: crypto.randomUUID(),
								attempt_started_at: now,
								...(cancelledAttemptId ? { cancelled_attempt_id: cancelledAttemptId } : {}),
							},
						];
					}),
				);
				return {
					...current,
					status: next,
					terminating_at: now,
					...(current.surfaces ? { surfaces } : {}),
					...(attribution
						? { ended_reason: attribution.reason, ended_by_user_id: attribution.by }
						: {}),
				};
			},
			known,
		);
		return { session, transitioned };
	}

	/** Finish teardown without changing an existing terminal status. */
	async markTerminated(projectId: ProjectId, id: SessionId): Promise<Session> {
		return this.mutate(projectId, id, (session) =>
			isTerminal(session.status) && !session.terminating_at
				? null
				: {
						...session,
						status: isTerminal(session.status) ? session.status : 'terminated',
						terminating_at: undefined,
					},
		);
	}

	/** Convenience: take a session straight to `terminated` (no visible
	 * `terminating` step). For an interactive stop prefer `beginTerminating` then
	 * `markTerminated` so pollers see `Stopping…` during teardown. */
	async terminate(projectId: ProjectId, id: SessionId): Promise<Session> {
		return this.markTerminated(projectId, id);
	}

	/** Mark a session `failed` (provision/runtime error), optionally recording a
	 * sanitized reason for the client. No-op once terminal or already `terminating`
	 * (an explicit stop is not downgraded to a failure). */
	async markFailed(
		projectId: ProjectId,
		id: SessionId,
		error?: { code: string; message: string },
	): Promise<Session> {
		return (await this.markFailedWithOutcome(projectId, id, error)).session;
	}

	async markFailedWithOutcome(
		projectId: ProjectId,
		id: SessionId,
		error?: { code: string; message: string },
		startup?: NonNullable<Session['startup']>,
		observed?: Pick<Session, 'status' | 'sandbox_id'>,
	): Promise<{ session: Session; transitioned: boolean }> {
		const progress = startup === undefined ? undefined : SessionStartupSchema.parse(startup);
		const path = paths.session(projectId, id);
		const result = await mutateObjectWithOutcome<Session>(
			this.bucket,
			path,
			(raw) => parseStored(SessionSchema, raw, path),
			(session) =>
				isTerminal(session.status) ||
				session.status === 'terminating' ||
				(observed &&
					(session.status !== observed.status || session.sandbox_id !== observed.sandbox_id))
					? null
					: {
							...session,
							status: 'failed' as const,
							...(advancesStartup(session, progress) ? { startup: progress } : {}),
							status_changed_at: new Date().toISOString(),
							...(error ? { error } : {}),
						},
			{
				notFound: () => new NotFoundError(`Session ${id} not found`),
				onConflict: () => this.metrics.increment('sessions.cas.conflict'),
				onExhausted: () => this.metrics.increment('sessions.cas.exhausted'),
			},
		);
		if (result.written) {
			this.notifyStartup(result.value);
			await this.removeFinishedIndexEntry(result.value);
		}
		return { session: result.value, transitioned: result.written };
	}

	async recordStartupProgress(
		projectId: ProjectId,
		id: SessionId,
		progress: NonNullable<Session['startup']>,
	): Promise<Session> {
		const next = SessionStartupSchema.parse(progress);
		return this.mutate(projectId, id, (session) => {
			if (session.status !== 'starting' || !advancesStartup(session, next)) return null;
			return { ...session, startup: next };
		});
	}

	async getStartupStatus(projectId: ProjectId, id: SessionId): Promise<SessionStartupStatus> {
		const session = await this.getSession(projectId, id);
		return {
			session_id: id,
			status: session.status,
			status_changed_at: session.status_changed_at ?? null,
			startup: knownStartup(session.startup),
			error: session.error ?? null,
		};
	}

	/** Current snapshots only: storage polling closes missed-notification and reconnect races. */
	async *watchStartupStatus(
		projectId: ProjectId,
		id: SessionId,
		signal?: AbortSignal,
	): AsyncGenerator<SessionStartupStatus> {
		let previous: string | undefined;
		while (true) {
			signal?.throwIfAborted();
			const snapshot = await withAbortSignal(this.getStartupStatus(projectId, id), signal);
			const serialized = JSON.stringify(snapshot);
			if (serialized !== previous) {
				previous = serialized;
				yield snapshot;
			}
			if (snapshot.status !== 'starting') return;
			await sleep(1000, signal);
		}
	}

	private async scanSessions<T>(
		handle: (session: Session, obj: BucketObject, etag: string) => T | Promise<T>,
	): Promise<Awaited<T>[]> {
		return this.scanPrefix(paths.sessionsPrefix, handle);
	}

	/** Project-scoped scans cost O(that project's sessions), not O(all sessions). */
	private scanProject(
		projectId: ProjectId,
		filter: (session: Session) => boolean,
		scope?: ScanScope,
	): Promise<Session[]> {
		return this.scanPrefix(paths.sessionsForProject(projectId), (session) => session, {
			filter,
			scope,
		});
	}

	/**
	 * Each scan lists current ETags and fetches cache misses. Handlers receive
	 * isolated records so caller mutations cannot poison later scans or CAS writes.
	 */
	private async scanPrefix<T>(
		prefix: string,
		handle: (session: Session, obj: BucketObject, etag: string) => T | Promise<T>,
		{
			invalidRecords = 'skip',
			filter = () => true,
			signal,
			scope = {},
		}: {
			invalidRecords?: InvalidRecords;
			filter?: (session: Session, object: BucketObject) => boolean;
			signal?: AbortSignal;
			scope?: ScanScope;
		} = {},
	): Promise<Awaited<T>[]> {
		const matches = (session: Session, object: BucketObject) =>
			(scope.userId === undefined || session.user_id === scope.userId) &&
			(scope.notebookId === undefined || session.notebook_id === scope.notebookId) &&
			filter(session, object);
		const indexed = this.sessionRecords;
		const bucket = this.bucket;
		async function* pages(): AsyncGenerator<(BucketObject | BucketObjectBody)[]> {
			if (!indexed) {
				for await (const page of prefetchOne(iterateBucketPages(bucket, { prefix }, signal)))
					yield page.objects;
				return;
			}
			let cursor: string | undefined;
			do {
				signal?.throwIfAborted();
				const page = await indexed.list({
					projectId:
						prefix === paths.sessionsPrefix
							? undefined
							: ProjectId.parse(prefix.slice(paths.sessionsPrefix.length, -1)),
					...scope,
					limit: 1000,
					cursor,
				});
				yield page.records;
				cursor = page.cursor;
			} while (cursor);
		}
		const results: Awaited<T>[] = [];
		for await (const objects of pages()) {
			const scanned = await mapWithConcurrency(objects, BUCKET_SCAN_CONCURRENCY, async (obj) => {
				signal?.throwIfAborted();
				const cached = this.recordCache.get(obj.key, obj.etag);
				if (cached)
					return matches(cached, obj) ? handle(structuredClone(cached), obj, obj.etag) : SKIP;
				const body = 'bytes' in obj ? obj : await this.bucket.get(obj.key);
				signal?.throwIfAborted();
				if (!body) {
					this.recordCache.delete(obj.key);
					return SKIP;
				}
				// Tolerant scans keep valid records when another record is corrupt.
				let session: Session;
				let text: string | undefined;
				try {
					const raw = await body.text();
					text = raw;
					session = await readStored(
						SessionSchema,
						{ json: async (): Promise<unknown> => JSON.parse(raw) },
						obj.key,
					);
				} catch (err) {
					if (invalidRecords === 'throw') throw err;
					if (invalidRecords !== 'skip') {
						// One user's corrupt record must not block every other user's admission.
						if (text !== undefined && storedUserId(text) === invalidRecords.owner) throw err;
						this.metrics.increment('sessions.index.unattributable');
					}
					logOperationalError(
						'stored_object_skipped',
						{ operation: 'session.scan', object: obj.key },
						err,
					);
					return SKIP;
				}
				this.recordCache.set(obj.key, body.etag, session);
				return matches(session, obj) ? handle(structuredClone(session), obj, body.etag) : SKIP;
			});
			results.push(...scanned.filter((r): r is Awaited<T> => r !== SKIP));
		}
		return results;
	}

	async inspectSessions(): Promise<{ sessions: Session[]; incomplete: boolean }> {
		let incomplete = false;
		const records = await scanBucketRecords(this.bucket, paths.sessionsPrefix, async (object) => {
			const record = await readForInspection(
				this.bucket,
				object.key,
				SessionSchema,
				'session.inspect',
			);
			if (!record || object.key !== paths.session(record.project_id, record.session_id)) {
				incomplete = true;
				return null;
			}
			return record;
		});
		return { sessions: records, incomplete };
	}

	async listSessions(notebookId?: NotebookId): Promise<Session[]> {
		return this.scanPrefix(paths.sessionsPrefix, (session) => session, { scope: { notebookId } });
	}

	async listByProject(projectId: ProjectId, notebookId?: NotebookId): Promise<Session[]> {
		// Cleanup cannot prove reclamation when a session record is unreadable.
		return this.scanPrefix(paths.sessionsForProject(projectId), (session) => session, {
			invalidRecords: 'throw',
			scope: { notebookId },
		});
	}

	/**
	 * List a project's present sessions (`starting`/`running`/`terminating`) —
	 * terminal sessions are excluded. Powers the per-notebook runtime-status
	 * indicators in the notebook table (`terminating` renders as `Stopping…`).
	 *
	 * Scoped to the project's own prefix (`_system/sessions/{pid}/`), so
	 * cost is O(this project's sessions), not O(all sessions deployment-wide).
	 */
	async listActiveByProject(projectId: ProjectId): Promise<Session[]> {
		const present = PRESENT_STATUSES as readonly Session['status'][];
		return this.scanProject(projectId, (s) => present.includes(s.status));
	}

	async listPresentForUser(userId: UserId, projectId: ProjectId): Promise<Session[]> {
		// Until completeness is established, an existing index may omit live sessions.
		const index = this.indexReady() ? await this.index.read(userId) : null;
		const present = PRESENT_STATUSES as readonly Session['status'][];
		const scan = () =>
			this.scanProject(projectId, (session) => present.includes(session.status), { userId });
		if (!index) return scan();
		let records: (Session | null)[];
		try {
			records = await mapWithConcurrency(
				index.entries.filter((entry) => entry.project_id === projectId),
				BUCKET_SCAN_CONCURRENCY,
				(entry) => this.readIndexedSession(userId, entry),
			);
		} catch (error) {
			if (!(error instanceof SessionIndexMismatchError)) throw error;
			logOperationalError(
				'session_index_mismatch',
				{ operation: 'session.list_present', project_id: projectId },
				error,
			);
			return scan();
		}
		// Preserve project LIST order when reuse candidates have equal heartbeats.
		return records
			.filter((session): session is Session => session !== null && present.includes(session.status))
			.sort((a, b) => a.session_id.localeCompare(b.session_id));
	}

	async listEditorsBlockingSourceUpdate(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<Session[]> {
		return this.scanPrefix(paths.sessionsForProject(projectId), (session) => session, {
			invalidRecords: 'throw',
			scope: { notebookId },
			filter: (session) =>
				sessionPersistsEdits(session) &&
				(!isTerminal(session.status) || (!!session.sandbox_id && !session.sandbox_reclaimed_at)),
		});
	}

	async listProtectedVersionIds(
		projectId: ProjectId,
		notebookId: NotebookId,
	): Promise<ReadonlySet<VersionId>> {
		const sessions = await this.listActiveByProject(projectId);
		const pool = await new AppPoolStore(this.bucket).read(projectId, notebookId);
		return new Set([
			...sessions
				.filter((session) => session.notebook_id === notebookId)
				.flatMap((session) =>
					session.working_branch_version_id ? [session.working_branch_version_id] : [],
				),
			...sessions.flatMap((session) =>
				session.notebook_id === notebookId && session.source_version_id
					? [session.source_version_id]
					: [],
			),
			// Reservations protect source before a session exists; retiring members protect it until reclamation.
			...(pool?.members.flatMap((member) =>
				member.source_version_id ? [member.source_version_id] : [],
			) ?? []),
		]);
	}

	/** Legacy app-claim lookup. New app admissions go through AppPoolService. */
	async findReusable(
		projectId: ProjectId,
		notebookId: NotebookId,
		userId: UserId,
		mode: SessionMode = 'edit',
	): Promise<Session | undefined> {
		const now = Date.now();
		const policy = MODE_POLICY[mode];
		const userBlind = policy.reuseScope === 'per-notebook';
		const candidates = await this.scanProject(
			projectId,
			(s) => sessionMode(s) === mode && isReusableSession(s, now),
			{ notebookId, userId: userBlind ? undefined : userId },
		);
		if (policy.sharedApp) return this.claimHolderAmong(projectId, notebookId, candidates);
		return candidates.sort(
			(a, b) => new Date(b.last_heartbeat).getTime() - new Date(a.last_heartbeat).getTime(),
		)[0];
	}

	/** Re-read an editor chosen for reuse; undefined once it can no longer be attached to. */
	async getReusableEditor(
		projectId: ProjectId,
		sessionId: SessionId,
	): Promise<Session | undefined> {
		try {
			const session = await this.getSession(projectId, sessionId);
			return isReusableSession(session, Date.now()) ? session : undefined;
		} catch (err) {
			if (err instanceof NotFoundError) return undefined;
			throw err;
		}
	}

	async findReusableEditor(
		projectId: ProjectId,
		notebookId: NotebookId,
		userId: UserId,
		sharing: EditorSandboxSharing,
		temporary: boolean,
		known?: { claim: EditorClaim | undefined },
	): Promise<{
		session?: Session;
		ownedByOther?: Session;
		takeoverInProgress?: boolean;
		sharing: EditorSandboxSharing;
	}> {
		const initialClaim = temporary
			? known
			: (known ?? { claim: await this.getEditorClaim(projectId, notebookId) });
		if (!temporary) {
			const claim = initialClaim?.claim;
			// The claim is authoritative; unrelated session history cannot change its holder.
			if (claim?.session_id && !claim.transfer) {
				const holder = await this.getLiveEditorHolder(projectId, notebookId, claim.session_id);
				if (!holder || !isReusableSession(holder, Date.now())) return { sharing: claim.sharing };
				return claim.sharing === 'shared' || holder.user_id === userId
					? { sharing: claim.sharing, session: holder }
					: { sharing: claim.sharing, ownedByOther: holder };
			}
		}
		const now = Date.now();
		const reusable = (s: Session) =>
			s.notebook_id === notebookId && sessionMode(s) === 'edit' && isReusableSession(s, now);
		const live = temporary
			? (await this.listPresentForUser(userId, projectId)).filter(reusable)
			: await this.scanProject(projectId, reusable, { notebookId });
		if (temporary) {
			return {
				sharing,
				session: live
					.filter((s) => s.ephemeral && s.user_id === userId)
					.sort((a, b) => b.last_heartbeat.localeCompare(a.last_heartbeat))[0],
			};
		}
		const claim = await this.resolveEditorClaim(projectId, notebookId, known);
		if (!claim?.session_id) {
			const persistent = live.filter((session) => !session.ephemeral);
			if (persistent.length > 1) {
				throw new ConflictError(
					'Multiple legacy persistent editor sessions are active; drain them before continuing',
				);
			}
			if (persistent.length === 1) {
				const legacy = persistent[0];
				const adopted = await this.claimEditor(
					projectId,
					notebookId,
					legacy.session_id,
					legacy.editor_sandbox_sharing ?? sharing,
					legacy.user_id,
				);
				if (adopted.claim.session_id === legacy.session_id) {
					if (adopted.claim.sharing === 'shared' || legacy.user_id === userId) {
						return { sharing: adopted.claim.sharing, session: legacy };
					}
					return { sharing: adopted.claim.sharing, ownedByOther: legacy };
				}
			}
			const mismatched = live.find((session) => session.user_id === userId);
			if (mismatched) return { sharing, session: mismatched };
			return { sharing: claim?.sharing ?? sharing };
		}
		if (claim.transfer) {
			const replacement = claim.transfer.replacement_session_id
				? live.find((session) => session.session_id === claim.transfer?.replacement_session_id)
				: undefined;
			if (claim.transfer.phase === 'ready' && claim.transfer.requested_by === userId) {
				return { sharing: claim.sharing, session: replacement };
			}
			const holder = live.find((s) => s.session_id === claim.session_id);
			return { sharing: claim.sharing, ownedByOther: holder, takeoverInProgress: true };
		}
		const holder = live.find((s) => s.session_id === claim.session_id);
		if (!holder) return { sharing: claim.sharing };
		if (claim.sharing === 'shared' || holder.user_id === userId) {
			return { sharing: claim.sharing, session: holder };
		}
		return { sharing: claim.sharing, ownedByOther: holder };
	}

	/**
	 * The candidate that currently HOLDS the app claim. Heartbeat order is not
	 * authority here: two racers can both be `starting`, and the one that lost
	 * `claimApp` tears its own record down — handing it out as the shared app
	 * strands the attaching caller on a session that will never run. An absent,
	 * free, corrupt, or dangling claim means no live holder, so the caller
	 * correctly starts fresh and steals the stale claim via `acquireSingletonClaim`.
	 */
	private async claimHolderAmong(
		projectId: ProjectId,
		notebookId: NotebookId,
		candidates: Session[],
	): Promise<Session | undefined> {
		const obj = await this.bucket.get(paths.appClaim(projectId, notebookId));
		if (!obj) return undefined;
		let holder: SessionId | null;
		try {
			holder = (await readStored(AppClaimSchema, obj, paths.appClaim(projectId, notebookId)))
				.session_id;
		} catch (err) {
			logOperationalError(
				'stored_object_skipped',
				{
					operation: 'session.app_claim.read',
					object: paths.appClaim(projectId, notebookId),
				},
				err,
			);
			return undefined;
		}
		return holder ? candidates.find((s) => s.session_id === holder) : undefined;
	}

	async countActiveForUser(userId: UserId, capScope: CapScope = 'user'): Promise<number> {
		return (await this.listActiveForUser(userId, capScope)).length;
	}

	/**
	 * Rank this user's sessions across projects: editor slots for `user`, app
	 * sandboxes for `project`. Apps occupy capacity until reclamation completes.
	 */
	async listActiveForUser(
		userId: UserId,
		capScope: CapScope = 'user',
		onSource?: (source: 'scan' | 'index') => void,
	): Promise<Session[]> {
		if (this.indexReady()) return this.listIndexedForUser(userId, capScope, onSource);
		onSource?.('scan');
		return (
			await this.scanPrefix(paths.sessionsPrefix, (s) => s, {
				invalidRecords: { owner: userId },
				filter: (s) => countsTowardCap(s, capScope),
				scope: { userId },
			})
		).sort(byCapOrder);
	}

	private async listIndexedForUser(
		userId: UserId,
		scope: CapScope,
		onSource?: (source: 'scan' | 'index') => void,
	): Promise<Session[]> {
		let index = await this.index.read(userId);
		onSource?.(index ? 'index' : 'scan');
		if (!index) {
			await this.initializeUserIndex(userId);
			index = await this.index.read(userId);
			if (!index) throw new ConflictError('Session index is missing; retry to rebuild it');
		}
		const records = await mapWithConcurrency(index.entries, BUCKET_SCAN_CONCURRENCY, (entry) =>
			this.readIndexedSession(userId, entry),
		);
		if (records.some((session) => !needsSessionIndexEntry(session))) {
			await this.writeIndex(() => this.reconcileUserIndex(userId, []));
		}
		// Rank by index position, not started_at: a session can register after a later
		// start has already checked the cap, and must then rank behind it.
		return records
			.filter((s): s is Session => s !== null && countsTowardCap(s, scope))
			.sort(runningFirst);
	}

	private async writeIndex(write: () => Promise<void>, failOnError = false): Promise<void> {
		try {
			await write();
		} catch (error) {
			this.indexWriteFailed(error);
			if (failOnError) throw error;
		}
	}

	private indexWriteFailed(error: unknown): void {
		this.metrics.increment('sessions.index.write_failed');
		logOperationalError('session_index_write_failed', { operation: 'session.index.write' }, error);
	}

	private async removeFinishedIndexEntry(session: Session): Promise<void> {
		if (needsSessionIndexEntry(session)) return;
		await this.writeIndex(() =>
			this.index.update(session.user_id, async (entries, exists) => {
				// A legacy user without an index has nothing to remove; never recreate a lost index.
				if (!exists) return null;
				const entry = entries.find((entry) => entry.session_id === session.session_id);
				// Fence a reconciliation that may still be adding this retired reference.
				if (!entry) return entries;
				const current = await this.readIndexedSession(session.user_id, entry);
				return needsSessionIndexEntry(current)
					? null
					: entries.filter((entry) => entry.session_id !== session.session_id);
			}),
		);
	}

	private async readIndexedSession(
		userId: UserId,
		entry: SessionReference,
	): Promise<Session | null> {
		const key = paths.session(entry.project_id, entry.session_id);
		const session = await this.validatedRecords.read(
			[key],
			(object) => readStored(SessionSchema, object, key),
			'validated',
		);
		if (
			session &&
			(session.user_id !== userId ||
				session.project_id !== entry.project_id ||
				session.session_id !== entry.session_id)
		)
			throw new SessionIndexMismatchError('Session index reference mismatch');
		return session;
	}

	private async initializeUserIndex(userId: UserId): Promise<void> {
		await this.index.update(userId, async (_current, exists) =>
			exists ? null : this.scanUserIndexReferences(userId),
		);
	}

	private async scanUserIndexReferences(
		userId: UserId,
		signal?: AbortSignal,
	): Promise<SessionReference[]> {
		// Missing does not mean empty; even a sweep snapshot may predate index loss.
		const records = await this.scanPrefix(paths.sessionsPrefix, (session) => session, {
			invalidRecords: { owner: userId },
			signal,
			scope: { userId },
			filter: (session, object) => {
				if (object.key !== paths.session(session.project_id, session.session_id))
					throw new Error('Session index source mismatch');
				// Retired sessions cannot become live again without a new registration.
				return needsSessionIndexEntry(session);
			},
		});
		return this.liveIndexReferences(
			userId,
			records.sort(byCapOrder).map((session) => ({
				session_id: session.session_id,
				project_id: session.project_id,
			})),
			signal,
		);
	}

	async reconcileSessionIndexes(
		records: readonly Session[],
		options: { failOnError?: boolean; maxUsers?: number } = {},
	): Promise<void> {
		const users = new Set<UserId>();
		for (const session of records) users.add(session.user_id);
		const after = this.indexRepairCursor ?? '';
		const selected = takeOrdered(users, options.maxUsers ?? 32, (a, b) =>
			compareAfter(a, b, after),
		);
		if (selected.length === 0) return;
		this.indexRepairCursor = selected.at(-1);
		// Include users with only retired records so their old index entries can be removed.
		const groups = new Map<UserId, Session[]>();
		for (const userId of selected) groups.set(userId, []);
		for (const session of records) {
			const group = groups.get(session.user_id);
			if (group && needsSessionIndexEntry(session)) group.push(session);
		}
		await forEachWithConcurrency(selected, BUCKET_SCAN_CONCURRENCY, (userId) => {
			const scanned = groups
				.get(userId)!
				.sort(byCapOrder)
				.map(({ session_id, project_id }) => ({ session_id, project_id }));
			return this.writeIndex(
				() => this.reconcileUserIndex(userId, scanned, true),
				options.failOnError,
			);
		});
	}

	private async reconcileUserIndex(
		userId: UserId,
		scanned: SessionReference[],
		skipMatchingSnapshot = false,
	): Promise<void> {
		await this.index.update(
			userId,
			async (current, exists) => {
				if (!exists) return this.scanUserIndexReferences(userId);
				if (skipMatchingSnapshot && sameSessionReferences(current, scanned)) return null;
				const entries = new Map([...current, ...scanned].map((entry) => [entry.session_id, entry]));
				// Revalidate inside every CAS attempt; a stale sweep must not undo a registration.
				return this.liveIndexReferences(userId, [...entries.values()]);
			},
			{ skipUnchanged: true, requireExisting: !skipMatchingSnapshot },
		);
	}

	private async liveIndexReferences(
		userId: UserId,
		entries: SessionReference[],
		signal?: AbortSignal,
	): Promise<SessionReference[]> {
		const live = await mapWithConcurrency(entries, BUCKET_SCAN_CONCURRENCY, async (entry) => {
			signal?.throwIfAborted();
			const session = await this.readIndexedSession(userId, entry);
			signal?.throwIfAborted();
			return needsSessionIndexEntry(session) ? entry : null;
		});
		return live.filter((entry) => entry !== null);
	}

	async migrateSessionIndexEntry(key: string, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		const object = await this.bucket.get(key);
		if (!object) return;
		const session = await readStored(SessionSchema, object, key);
		const entry = { project_id: session.project_id, session_id: session.session_id };
		if (key !== paths.session(entry.project_id, entry.session_id))
			throw new Error('Session index source mismatch');
		// Serialize same-user visitors so a missing index needs only one recovery scan.
		await this.indexMigrationQueue.run(session.user_id, async () => {
			signal?.throwIfAborted();
			await this.index.update(
				session.user_id,
				async (entries, exists) => {
					signal?.throwIfAborted();
					const references = exists
						? entries
						: await this.scanUserIndexReferences(session.user_id, signal);
					signal?.throwIfAborted();
					// A stale batch must not undo concurrent index cleanup.
					const current = await this.readIndexedSession(session.user_id, entry);
					signal?.throwIfAborted();
					const others = references.filter((e) => e.session_id !== entry.session_id);
					if (!needsSessionIndexEntry(current)) return others;
					// Keep an existing position; index order ranks cap admission.
					return others.length < references.length
						? references.map((e) => (e.session_id === entry.session_id ? entry : e))
						: [...others, entry];
				},
				{ skipUnchanged: true },
			);
		});
	}

	async rebuildSessionIndex(): Promise<void> {
		const records = await this.scanPrefix(paths.sessionsPrefix, (session) => session, {
			invalidRecords: 'throw',
		});
		await this.reconcileSessionIndexes(records, { failOnError: true, maxUsers: Infinity });
		const users = new Set(records.map((session) => session.user_id));
		const orphanUsers = (await this.index.listUsers()).filter((userId) => !users.has(userId));
		await mapWithConcurrency(orphanUsers, BUCKET_SCAN_CONCURRENCY, (userId) =>
			this.reconcileUserIndex(userId, []),
		);
	}

	/** App capacity remains occupied until sandbox reclamation is confirmed. */
	async countActiveAppsForProject(projectId: ProjectId): Promise<number> {
		return (await this.listActiveAppsForProject(projectId)).length;
	}

	/** The sessions `countActiveAppsForProject` counts, in start order. */
	async listActiveAppsForProject(projectId: ProjectId): Promise<Session[]> {
		const sessions = await this.scanProject(projectId, (session) =>
			countsTowardCap(session, 'project'),
		);
		return sessions.sort(byCapOrder);
	}

	async clearReclaimProbeFailure(session: Session): Promise<void> {
		await this.mutate(session.project_id, session.session_id, (current) =>
			current.status === 'expired' &&
			current.sandbox_id === session.sandbox_id &&
			!current.stop &&
			current.reclaim_probe_failed_since
				? { ...current, reclaim_probe_failed_since: undefined }
				: null,
		);
	}

	/**
	 * Stamp the lifecycle sweep's kernel connection-count probe onto an app
	 * session, so stop/restart confirmations can show "~N connected". Pure
	 * bookkeeping — never touches status.
	 */
	async markConnections(
		projectId: ProjectId,
		id: SessionId,
		activeConnections: number,
		at: string,
	): Promise<Session> {
		return this.mutate(projectId, id, (session) => ({
			...session,
			active_connections: activeConnections,
			connections_checked_at: at,
		}));
	}

	async getEditorClaim(
		projectId: ProjectId,
		notebookId: NotebookId,
		options: { consistency?: ReadConsistency } = {},
	): Promise<EditorClaim | undefined> {
		const key = paths.editorClaim(projectId, notebookId);
		const claim = await this.editorClaims.read(
			[key],
			(object) => readStored(EditorClaimSchema, object, key),
			options.consistency,
		);
		if (!claim) return undefined;
		if (
			claim.transfer?.phase === 'requested' &&
			Date.now() - Date.parse(claim.transfer.requested_at) >= TAKEOVER_REQUEST_TTL_MS
		) {
			await this.cancelRequestedTakeover(projectId, notebookId, claim.transfer.takeover_id);
			const refreshed = await this.bucket.get(key);
			return refreshed ? readStored(EditorClaimSchema, refreshed, key) : undefined;
		}
		return claim;
	}

	private async resolveEditorClaim(
		projectId: ProjectId,
		notebookId: NotebookId,
		known?: { claim: EditorClaim | undefined },
	): Promise<EditorClaim | undefined> {
		// Requested transfers can expire or enter draining while other reads run.
		if (known && known.claim?.transfer?.phase !== 'requested') return known.claim;
		return this.getEditorClaim(projectId, notebookId);
	}

	private editorClaimHolder(
		claim: EditorClaim,
		requestedBy?: UserId,
	): SessionId | null | undefined {
		if (!claim.transfer) return claim.session_id;
		if (claim.transfer.phase !== 'ready' || claim.transfer.requested_by !== requestedBy) {
			throw new TakeoverInProgressError();
		}
		// The displaced holder stays in session_id until takeover completes.
		return claim.transfer.replacement_session_id;
	}

	async isClaimRetiring(
		projectId: ProjectId,
		notebookId: NotebookId,
		requestedBy: UserId,
		known?: { claim: EditorClaim | undefined },
	): Promise<boolean> {
		const claim = await this.resolveEditorClaim(projectId, notebookId, known);
		if (!claim) return false;
		const holder = await this.getLiveEditorHolder(
			projectId,
			notebookId,
			this.editorClaimHolder(claim, requestedBy),
		);
		return !!holder && !isReusableSession(holder, Date.now());
	}

	private async getLiveEditorHolder(
		projectId: ProjectId,
		notebookId: NotebookId,
		holder: SessionId | null | undefined,
	): Promise<Session | undefined> {
		if (!holder) return undefined;
		try {
			const session = await this.getSession(projectId, holder);
			if (
				session.notebook_id !== notebookId ||
				sessionMode(session) !== 'edit' ||
				session.ephemeral
			) {
				return undefined;
			}
			if (isReusableSession(session, Date.now())) return session;
			// Keep ownership until destruction is confirmed or the provider guarantees expiry.
			const retiring =
				!!session.sandbox_id &&
				!session.sandbox_reclaimed_at &&
				(!session.sandbox_deadline_at || Date.now() < Date.parse(session.sandbox_deadline_at)) &&
				(session.status === 'terminating' || isTerminal(session.status));
			return retiring ? session : undefined;
		} catch (err) {
			if (err instanceof NotFoundError) return undefined;
			throw err;
		}
	}

	/** Acquire the single persistent editor claim. A live holder always wins. */
	async claimEditor(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
		sharing: EditorSandboxSharing,
		requestedBy?: UserId,
	): Promise<{ claimed: boolean; claim: EditorClaim }> {
		const key = paths.editorClaim(projectId, notebookId);
		return withCasRetry(
			this.bucket,
			async (cas) => {
				const obj = await this.bucket.get(key);
				const next: EditorClaim = {
					session_id: sessionId,
					sharing,
					claimed_at: new Date().toISOString(),
				};
				if (!obj) {
					await cas.put(key, JSON.stringify(next), { onlyIfNotExists: true });
					return { claimed: true, claim: next };
				}
				const current = await readStored(EditorClaimSchema, obj, key);
				if (current.session_id === sessionId) return { claimed: true, claim: current };
				const holder = this.editorClaimHolder(current, requestedBy);
				if (holder === sessionId) return { claimed: true, claim: current };
				const liveHolder = await this.getLiveEditorHolder(projectId, notebookId, holder);
				if (liveHolder) {
					return { claimed: false, claim: { ...current, session_id: liveHolder.session_id } };
				}
				if (current.transfer) {
					const reservedClaim: EditorClaim = {
						...current,
						transfer: { ...current.transfer, replacement_session_id: sessionId },
					};
					await cas.put(key, JSON.stringify(reservedClaim), {
						onlyIfEtagMatches: obj.etag,
					});
					return { claimed: true, claim: reservedClaim };
				}
				const replacement = { ...current, ...next, transfer: undefined };
				await cas.put(key, JSON.stringify(replacement), {
					onlyIfEtagMatches: obj.etag,
				});
				return { claimed: true, claim: replacement };
			},
			{
				onConflict: () => this.metrics.increment('sessions.editor_claim.conflict'),
				onExhausted: () => this.metrics.increment('sessions.editor_claim.exhausted'),
			},
		);
	}

	async assertStartingEditorClaim(session: Session): Promise<void> {
		const claim = await this.getEditorClaim(session.project_id, session.notebook_id);
		if (!claim || this.editorClaimHolder(claim, session.user_id) !== session.session_id)
			throw new ConflictError('The starting session no longer holds the editor claim');
	}

	async assertCaptureOwnership(
		session: Session,
		stopLease?: { attemptId: string; leaseId: string },
	): Promise<void> {
		const current = await this.getSession(session.project_id, session.session_id);
		const activeStop =
			current.stop && !['retained', 'uncertain', 'stopped'].includes(current.stop.outcome);
		if (
			activeStop &&
			(!stopLease ||
				current.stop?.id !== stopLease.attemptId ||
				current.stop.lease_id !== stopLease.leaseId ||
				Date.parse(current.stop.lease_expires_at ?? '') <= Date.now())
		)
			throw new PublicationConflictError(
				'The session no longer owns notebook capture',
				'active_stop',
				current.stop?.id,
			);
		if (
			current.sandbox_id !== session.sandbox_id ||
			current.sandbox_reclaimed_at ||
			!(await this.ownsEditorClaim(current))
		)
			throw new PublicationConflictError(
				'The session no longer owns notebook capture',
				'ownership_lost',
			);
	}

	async ownsEditorClaim(session: Session): Promise<boolean> {
		const claim = await this.getEditorClaim(session.project_id, session.notebook_id);
		if (claim?.session_id) return claim.session_id === session.session_id;
		if (claim?.transfer || sessionMode(session) !== 'edit' || session.ephemeral) return false;

		// Upgrade compatibility: a lone pre-claim editor remains authoritative.
		// Multiple unreclaimed sandboxes are ambiguous, so none may persist until
		// an operator drains them instead of letting a lifecycle race pick a winner.
		const candidates = await this.scanProject(
			session.project_id,
			(item) =>
				sessionMode(item) === 'edit' &&
				!item.ephemeral &&
				!!item.sandbox_id &&
				!item.sandbox_reclaimed_at &&
				(item.session_id === session.session_id ||
					!isTerminal(item.status) ||
					item.status === 'expired'),
			{ notebookId: session.notebook_id },
		);
		if (candidates.length !== 1 || candidates[0]?.session_id !== session.session_id) {
			if (candidates.length > 1) this.metrics.increment('sessions.editor_claim.legacy_conflict');
			return false;
		}
		const adopted = await this.claimEditor(
			session.project_id,
			session.notebook_id,
			session.session_id,
			session.editor_sandbox_sharing ?? 'shared',
			session.user_id,
		);
		return adopted.claim.session_id === session.session_id;
	}

	async releaseEditorFor(
		session: Pick<Session, 'project_id' | 'notebook_id' | 'session_id' | 'mode' | 'ephemeral'>,
	): Promise<void> {
		if (sessionMode(session) !== 'edit' || session.ephemeral) return;
		const key = paths.editorClaim(session.project_id, session.notebook_id);
		try {
			const obj = await this.bucket.get(key);
			if (!obj) return;
			const claim = await readStored(EditorClaimSchema, obj, key);
			if (claim.session_id !== session.session_id || claim.transfer) return;
			await this.bucket.put(
				key,
				JSON.stringify({ ...claim, session_id: null, claimed_at: new Date().toISOString() }),
				{ onlyIfEtagMatches: obj.etag },
			);
		} catch (err) {
			// A losing CAS means another request changed the claim, so this release
			// must not touch it. Other teardown failures are swallowed but logged.
			if (err instanceof PreconditionFailedError) return;
			this.metrics.increment('sessions.editor_claim.release_error');
			logOperationalError(
				'editor_claim_release_failed',
				{
					operation: 'session.editor_claim.release',
					object: key,
					session_id: session.session_id,
				},
				err,
			);
		}
	}

	async reserveTakeover(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: {
			takeoverId: string;
			requestedBy: UserId;
			expectedHolder: SessionId;
			expectedActivity: 'active' | 'idle' | 'unknown' | 'starting';
		},
	): Promise<EditorClaim> {
		return (await this.reserveTakeoverWithOutcome(projectId, notebookId, input)).value;
	}

	async reserveTakeoverWithOutcome(
		projectId: ProjectId,
		notebookId: NotebookId,
		input: {
			takeoverId: string;
			requestedBy: UserId;
			expectedHolder: SessionId;
			expectedActivity: 'active' | 'idle' | 'unknown' | 'starting';
		},
	): Promise<{ value: EditorClaim; written: boolean }> {
		return mutateObjectWithOutcome(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (claim.transfer?.takeover_id === input.takeoverId) {
					if (
						claim.transfer.requested_by !== input.requestedBy ||
						claim.session_id !== input.expectedHolder ||
						claim.transfer.expected_activity !== input.expectedActivity
					) {
						throw new EditSessionChangedError('The takeover ID was already used for another state');
					}
					return null;
				}
				const abandonedRequested =
					claim.transfer?.phase === 'requested' &&
					Date.now() - Date.parse(claim.transfer.requested_at) >= TAKEOVER_REQUEST_TTL_MS;
				if (claim.transfer && !abandonedRequested) throw new TakeoverInProgressError();
				if (claim.session_id !== input.expectedHolder) throw new EditSessionChangedError();
				return {
					...claim,
					transfer: {
						takeover_id: input.takeoverId,
						requested_by: input.requestedBy,
						expected_activity: input.expectedActivity,
						phase: 'requested' as const,
						requested_at: new Date().toISOString(),
					},
				};
			},
		);
	}

	async setTakeoverPhase(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		phase: 'draining' | 'ready',
		replacementSessionId?: SessionId,
	): Promise<EditorClaim> {
		const value = await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (claim.transfer?.takeover_id !== takeoverId) throw new EditSessionChangedError();
				return {
					...claim,
					transfer: {
						...claim.transfer,
						phase,
						...(phase === 'ready'
							? {
									drain_lease_id: undefined,
									drain_lease_expires_at: undefined,
									drain_lease_stage: undefined,
									drain_lease_progress_deadline_at: undefined,
								}
							: {}),
						...(replacementSessionId ? { replacement_session_id: replacementSessionId } : {}),
					},
				};
			},
		);
		return value;
	}

	async acquireTakeoverDrainLease(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		leaseId: string,
	): Promise<boolean> {
		const claim = await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (claim.transfer?.takeover_id !== takeoverId || claim.transfer.phase !== 'draining') {
					throw new EditSessionChangedError();
				}
				const activeLease =
					claim.transfer.drain_lease_id &&
					claim.transfer.drain_lease_expires_at &&
					Date.parse(claim.transfer.drain_lease_expires_at) > Date.now();
				if (activeLease && claim.transfer.drain_lease_id !== leaseId) return null;
				if (activeLease) return null;
				const now = Date.now();
				return {
					...claim,
					transfer: {
						...claim.transfer,
						drain_lease_id: leaseId,
						drain_lease_expires_at: new Date(now + TAKEOVER_DRAIN_LEASE_MS).toISOString(),
						drain_lease_stage: 'capturing' as const,
						drain_lease_progress_deadline_at: new Date(
							now + TAKEOVER_DRAIN_PROGRESS_TIMEOUT_MS,
						).toISOString(),
					},
				};
			},
		);
		return (
			claim.transfer?.drain_lease_id === leaseId &&
			Date.parse(claim.transfer.drain_lease_expires_at ?? '') > Date.now()
		);
	}

	async renewTakeoverDrainLease(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		leaseId: string,
	): Promise<boolean> {
		const { written } = await mutateObjectWithOutcome(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (claim.transfer?.takeover_id !== takeoverId || claim.transfer.phase !== 'draining') {
					throw new EditSessionChangedError();
				}
				const now = Date.now();
				const expiresAt = Date.parse(claim.transfer.drain_lease_expires_at ?? '');
				const progressDeadline = Date.parse(
					claim.transfer.drain_lease_progress_deadline_at ??
						claim.transfer.drain_lease_expires_at ??
						'',
				);
				if (
					claim.transfer.drain_lease_id !== leaseId ||
					!Number.isFinite(expiresAt) ||
					!Number.isFinite(progressDeadline) ||
					expiresAt <= now ||
					progressDeadline <= now
				) {
					return null;
				}
				return {
					...claim,
					transfer: {
						...claim.transfer,
						drain_lease_expires_at: new Date(
							Math.min(now + TAKEOVER_DRAIN_LEASE_MS, progressDeadline),
						).toISOString(),
					},
				};
			},
		);
		return written;
	}

	async advanceTakeoverDrainLease(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		leaseId: string,
		stage: TakeoverDrainStage,
	): Promise<boolean> {
		const claim = await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (claim.transfer?.takeover_id !== takeoverId || claim.transfer.phase !== 'draining') {
					throw new EditSessionChangedError();
				}
				const now = Date.now();
				const expiresAt = Date.parse(claim.transfer.drain_lease_expires_at ?? '');
				if (
					claim.transfer.drain_lease_id !== leaseId ||
					!Number.isFinite(expiresAt) ||
					expiresAt <= now
				) {
					return null;
				}
				const currentStage = claim.transfer.drain_lease_stage;
				if (
					currentStage &&
					TAKEOVER_DRAIN_STAGE_ORDER[stage] <= TAKEOVER_DRAIN_STAGE_ORDER[currentStage]
				) {
					return null;
				}
				return {
					...claim,
					transfer: {
						...claim.transfer,
						drain_lease_stage: stage,
						drain_lease_expires_at: new Date(now + TAKEOVER_DRAIN_LEASE_MS).toISOString(),
						drain_lease_progress_deadline_at: new Date(
							now + TAKEOVER_DRAIN_PROGRESS_TIMEOUT_MS,
						).toISOString(),
					},
				};
			},
		);
		return (
			claim.transfer?.drain_lease_id === leaseId &&
			claim.transfer.drain_lease_stage === stage &&
			Date.parse(claim.transfer.drain_lease_expires_at ?? '') > Date.now()
		);
	}

	async finishTakeoverDrainLease(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		leaseId: string,
	): Promise<void> {
		await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (
					claim.transfer?.takeover_id !== takeoverId ||
					claim.transfer.phase !== 'draining' ||
					claim.transfer.drain_lease_id !== leaseId
				) {
					throw new EditSessionChangedError();
				}
				return {
					...claim,
					transfer: {
						...claim.transfer,
						phase: 'ready' as const,
						drain_lease_id: undefined,
						drain_lease_expires_at: undefined,
						drain_lease_stage: undefined,
						drain_lease_progress_deadline_at: undefined,
					},
				};
			},
		);
	}

	async releaseTakeoverDrainLease(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		leaseId: string,
	): Promise<void> {
		try {
			await mutateObject(
				this.bucket,
				paths.editorClaim(projectId, notebookId),
				(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
				(claim) => {
					if (
						claim.transfer?.takeover_id !== takeoverId ||
						claim.transfer.drain_lease_id !== leaseId
					) {
						return null;
					}
					return {
						...claim,
						transfer: {
							...claim.transfer,
							drain_lease_id: undefined,
							drain_lease_expires_at: undefined,
							drain_lease_stage: undefined,
							drain_lease_progress_deadline_at: undefined,
						},
					};
				},
			);
		} catch (err) {
			this.metrics.increment('sessions.editor_claim.drain_lease_release_error');
			logOperationalError(
				'editor_claim_release_failed',
				{
					operation: 'session.takeover_drain_lease.release',
					object: paths.editorClaim(projectId, notebookId),
				},
				err,
			);
		}
	}

	async completeTakeover(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
		replacementSessionId: SessionId,
	): Promise<EditorClaim> {
		const value = await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) => {
				if (
					claim.transfer?.takeover_id !== takeoverId ||
					claim.transfer.phase !== 'ready' ||
					claim.transfer.replacement_session_id !== replacementSessionId
				) {
					throw new EditSessionChangedError();
				}
				return {
					...claim,
					session_id: replacementSessionId,
					sharing: 'exclusive' as const,
					claimed_at: new Date().toISOString(),
					transfer: undefined,
				};
			},
		);
		return value;
	}

	async cancelRequestedTakeover(
		projectId: ProjectId,
		notebookId: NotebookId,
		takeoverId: string,
	): Promise<void> {
		await mutateObject(
			this.bucket,
			paths.editorClaim(projectId, notebookId),
			(raw) => parseStored(EditorClaimSchema, raw, paths.editorClaim(projectId, notebookId)),
			(claim) =>
				claim.transfer?.takeover_id === takeoverId && claim.transfer.phase === 'requested'
					? { ...claim, transfer: undefined }
					: null,
		).catch((err: unknown) => {
			logOperationalError(
				'editor_claim_cancel_failed',
				{
					operation: 'session.takeover.cancel',
					object: paths.editorClaim(projectId, notebookId),
				},
				err,
			);
		});
	}

	/** The app-singleton lease over `_system/apps/{pid}/{nid}.json` (see AppClaimSchema). */
	private appClaimConfig(projectId: ProjectId, notebookId: NotebookId): SingletonClaimConfig {
		return {
			bucket: this.bucket,
			key: paths.appClaim(projectId, notebookId),
			serialize: (holder) =>
				JSON.stringify({ session_id: holder, claimed_at: new Date().toISOString() }),
			parseHolder: (raw) =>
				parseStored(AppClaimSchema, raw, paths.appClaim(projectId, notebookId)).session_id,
			isHolderLive: (holder) => this.holdsLiveApp(projectId, notebookId, SessionId.parse(holder)),
			onReleaseError: (err) => {
				this.metrics.increment('sessions.app_claim.release_error');
				logOperationalError(
					'app_claim_release_failed',
					{
						operation: 'session.app_claim.release',
						object: paths.appClaim(projectId, notebookId),
					},
					err,
				);
			},
			retry: {
				onConflict: () => this.metrics.increment('sessions.app_claim.conflict'),
				onExhausted: () => this.metrics.increment('sessions.app_claim.exhausted'),
			},
		};
	}

	/**
	 * Claim the per-notebook app singleton for `sessionId`. Exactly one of N
	 * concurrent "Run as app" sagas wins; a loser gets `{ claimed: false,
	 * holder }` and attaches to the winner via the user-blind reuse path. A
	 * claim whose holder is terminal, absent, or a wedged `starting` record
	 * past the provision window is stale and replaced. Idempotent for the
	 * current holder. (Semantics live in `acquireSingletonClaim`.)
	 */
	async claimApp(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
	): Promise<{ claimed: boolean; holder: SessionId }> {
		const { acquired, holder } = await acquireSingletonClaim(
			this.appClaimConfig(projectId, notebookId),
			sessionId,
		);
		return { claimed: acquired, holder: SessionId.parse(holder) };
	}

	/**
	 * Whether `holder` still owns THIS notebook's app: a singleton-mode session on
	 * `notebookId` that is `running`, or `starting` and fresh. Referential
	 * integrity counts as liveness — a claim naming an edit session or another
	 * notebook's app is invalid, and treating it as live would leave the notebook
	 * permanently unable to run as an app.
	 */
	private async holdsLiveApp(
		projectId: ProjectId,
		notebookId: NotebookId,
		holder: SessionId,
	): Promise<boolean> {
		try {
			const session = await this.getSession(projectId, holder);
			if (session.notebook_id !== notebookId || !sessionModePolicy(session).sharedApp) {
				return false;
			}
			return isReusableSession(session, Date.now());
		} catch (err) {
			if (err instanceof NotFoundError) return false;
			throw err;
		}
	}

	/**
	 * Release the app claim held by `sessionId` — a no-op when someone else holds
	 * it, including one who re-acquired mid-release (the CAS in
	 * `releaseSingletonClaim` loses rather than clobbering them). The object stays,
	 * marked free; `deleteNotebook`/`deleteProject` remove it.
	 */
	async releaseApp(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
	): Promise<void> {
		await releaseSingletonClaim(this.appClaimConfig(projectId, notebookId), sessionId);
	}

	/**
	 * Release the claim a just-retired session may hold — a no-op for
	 * non-singleton modes, so every teardown path can call it unconditionally.
	 */
	async releaseAppFor(
		session: Pick<Session, 'mode' | 'project_id' | 'notebook_id' | 'session_id'>,
	): Promise<void> {
		if (!sessionModePolicy(session).sharedApp) return;
		await this.releaseApp(session.project_id, session.notebook_id, session.session_id);
	}

	async expireStale(): Promise<number> {
		const capacity = new SessionCapacity();
		const now = Date.now();
		const readPool = new AppPoolStore(this.bucket).reader();

		// Scan + expire in bounded-parallel: reads and the per-session conditional
		// PUTs are independent (each keyed by its own ETag), so the reaper pass no
		// longer scales linearly with the session count.
		const results = await this.scanSessions(async (session, obj, etag) => {
			const stopping = !!session.stop && hasUnreclaimedSandbox(session);
			if (isTerminal(session.status) || stopping) {
				capacity.add(session, isTerminal(session.status) ? 'unreclaimed' : session.status);
				return { expired: 0, live: isTerminal(session.status) ? 0 : 1 };
			}
			// Pool reconciliation owns idle and startup expiry for managed apps.
			if (sessionMode(session) === 'app' && session.status !== 'terminating') {
				const pool = await readPool(session.project_id, session.notebook_id);
				if (pool?.members.some((member) => member.session_id === session.session_id)) {
					capacity.add(session, session.status);
					return { expired: 0, live: 1 };
				}
			}

			const stale = now - new Date(session.last_heartbeat).getTime() > HEARTBEAT_TTL_MS;
			if (!stale) {
				capacity.add(session, session.status);
				const isLive = session.status === 'starting' || session.status === 'running';
				return { expired: 0, live: isLive ? 1 : 0 };
			}

			// starting/running → expired; a `terminating` session whose teardown hung
			// past the TTL is forced to terminated. Conditional on the scanned ETag so a
			// concurrent transition wins (the next pass re-checks); no retry loop here.
			const target = nextStatus(session.status, 'expire');
			if (!target) return { expired: 0, live: 0 };
			try {
				await this.bucket.put(
					obj.key,
					JSON.stringify({
						...session,
						status: target,
						status_changed_at: new Date(now).toISOString(),
					}),
					{
						onlyIfEtagMatches: etag,
					},
				);
				capacity.add(session, 'unreclaimed');
				await this.removeFinishedIndexEntry({ ...session, status: target });
				return { expired: 1, live: 0 };
			} catch (err) {
				if (!(err instanceof PreconditionFailedError)) throw err;
				return { expired: 0, live: 0 };
			}
		});

		const expired = results.reduce((sum, r) => sum + r.expired, 0);
		const live = results.reduce((sum, r) => sum + r.live, 0);

		// Terminal records retain capacity claims but are not live sessions.
		this.metrics.gauge('sessions.live', live);
		capacity.publish(this.metrics);
		if (expired > 0) this.metrics.increment('sessions.expired', expired);

		return expired;
	}

	/**
	 * Delete terminal session records (terminated/failed/expired) once they are
	 * older than the retention window. Without this, `_system/sessions/` grows
	 * unbounded — records are only ever status-flipped, never removed — and every
	 * list scan gets slower over time. Retention is measured from `last_heartbeat`,
	 * which is always <= the moment the session went terminal.
	 */
	async reapTerminated(retentionMs = TERMINAL_RETENTION_MS): Promise<number> {
		const now = Date.now();
		const records: Session[] = [];

		const candidates = await this.scanSessions(async (session, obj) => {
			records.push(session);
			if (
				!isTerminal(session.status) ||
				hasUnreclaimedSandbox(session) ||
				now - Date.parse(session.last_heartbeat) <= retentionMs
			)
				return;
			if (session.publish_draft) {
				// Keep the request ID discoverable until all its payloads have been removed.
				await deleteByPrefix(
					this.bucket,
					this.publishRequestPrefix(session, session.publish_draft.id),
				);
			}
			return obj.key;
		});
		const toDelete = candidates.filter((k): k is string => k !== undefined);

		if (toDelete.length > 0) {
			await this.bucket.delete(toDelete);
			this.metrics.increment('sessions.reaped', toDelete.length);
		}

		await this.reconcileSessionIndexes(records);
		return toDelete.length;
	}
}
