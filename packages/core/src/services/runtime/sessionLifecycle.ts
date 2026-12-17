import type { BackgroundWork } from '../../ports/backgroundWork';
import type { Metrics } from '../../ports/metrics';
import type { EditorPageCaptureConfig } from './editorPage';
import { NotFoundError } from '../../errors';
import { logOperationalError } from '../../operationalLog';
import { AppPoolStore } from './AppPoolStore';
import { expireAppPresence, appOccupancy } from './AppPoolRouter';
import { THUMBNAIL_MAINTENANCE_BUDGET_MS } from './captureThumbnail';
import type { Bucket } from '../../ports/bucket';
import type { SessionMode } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { Millis } from '../../duration';
import type { NotebookId, SessionId } from '../../ids';
import type { SandboxProvider } from '../../ports/sandbox';
import { reconnectSessionSandbox, sessionSandbox } from './sessionSandbox';
import { createSlidingWindowBudget } from '../../rateLimit';
import type { Session } from '../../schema';
import type { NotebookService } from '../content/NotebookService';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import type { SessionRetirerDeps } from './SessionRetirer';
import { isLivePersistingEditor, SessionRetirer } from './SessionRetirer';
import { isTerminal, sessionMode, sessionModePolicy, sessionPersistsEdits } from './sessionState';
import { isPastAuthorizationDeadline } from './SessionService';
import type { SessionService } from './SessionService';
import { localKernelBasePath } from './sandboxExposure';
import { kernelActiveConnections } from './kernelActiveConnections';
import type { ConnectionProbe } from './kernelActiveConnections';

const SESSION_SWEEP_CONCURRENCY = 8;
/** Cadence for informational connection counts; reap decisions always probe immediately. */
const CONNECTION_COUNT_REFRESH_MS = Millis.minutes(5);

export interface SessionLifecycleConfig extends EditorPageCaptureConfig {
	backgroundWork?: BackgroundWork;
	metrics?: Metrics;
	/** Reap after a stale heartbeat and no connections. */
	idleTimeoutMsByMode: Record<SessionMode, number>;
	/** Periodic save cadence for live sessions; 0 disables snapshots. */
	snapshotIntervalMs: number;
	/** How far `expires_at` slides when editors are still connected at the deadline. */
	extensionMs: number;
	/** Consult the kernel before a lifetime/idle teardown; off = reap on schedule. */
	connectionAware: boolean;
	persistWorkspace: 'source' | 'workspace';
	requireWorkspaceOnStop?: boolean;
	beforeEditorExpiry?: SessionRetirerDeps['beforeEditorExpiry'];
	automaticThumbnails?: boolean;
	thumbnailDeadline?: () => number | undefined;
	workdir?: string;
}

export interface SweepResult {
	/** Sessions saved by the periodic snapshot floor. */
	snapshotted: number;
	/** Deadlines slid forward because editors were still connected. */
	extended: number;
	/** Live sessions reaped at their `expires_at` deadline. */
	reapedExpired: number;
	/** Live sessions reaped as idle (no editors + stale heartbeat). */
	reapedIdle: number;
	/** Terminal records whose lingering sandbox was destroyed (saved first for `expired`). */
	reclaimed: number;
}

/**
 * Record-driven session lifecycle sweep: graceful lifetime teardown, idle
 * reaping, connection-aware deadline extension, and the periodic snapshot floor.
 *
 * Unlike `ReconciliationService` this needs no provider enumeration
 * (`listActive`) — it drives entirely off session records, so it works on
 * backends that cannot map provider sandboxes back to sessions (CoreWeave).
 * There, the provider's own `maxLifetimeSeconds` is only a hard backstop
 * (2× the session TTL) against sandboxes this sweep can no longer see.
 */
export class SessionLifecycleService {
	private readonly capture: SessionCaptureCoordinator;
	private readonly retirer: SessionRetirer;
	private readonly connectionProbeBudget = createSlidingWindowBudget<SessionId>({
		limit: 1,
		windowMs: CONNECTION_COUNT_REFRESH_MS,
	});

	constructor(
		private readonly sessions: SessionService,
		private readonly notebooks: NotebookService,
		private readonly compute: SandboxProvider,
		private readonly bucket: Bucket,
		private readonly cfg: SessionLifecycleConfig,
		private readonly probe: ConnectionProbe = kernelActiveConnections,
	) {
		this.capture = new SessionCaptureCoordinator({
			compute,
			bucket,
			notebooks,
			sessions,
			persistWorkspace: cfg.persistWorkspace,
			workdir: cfg.workdir,
			captureEditorPages: cfg.captureEditorPages,
			editorPageBridgeLauncher: cfg.editorPageBridgeLauncher,
			backgroundWork: cfg.backgroundWork,
			metrics: cfg.metrics,
		});
		this.retirer = new SessionRetirer({
			sessions,
			notebooks,
			compute,
			bucket,
			persistWorkspace: cfg.persistWorkspace,
			backgroundWork: cfg.backgroundWork,
			metrics: cfg.metrics,
			automaticThumbnails: cfg.automaticThumbnails,
			captureEditorPages: cfg.captureEditorPages,
			editorPageBridgeLauncher: cfg.editorPageBridgeLauncher,
			thumbnailDeadline: cfg.thumbnailDeadline,
			workdir: cfg.workdir,
			requireWorkspaceOnStop: cfg.requireWorkspaceOnStop,
			beforeEditorExpiry: cfg.beforeEditorExpiry,
			probe,
			connectionAware: cfg.connectionAware,
		});
	}

	async sweep(now = Date.now()): Promise<SweepResult> {
		const thumbnailDeadlineAt = Date.now() + THUMBNAIL_MAINTENANCE_BUDGET_MS;
		const sessions = await this.sessions.listSessions();
		const { snapshotIntervalMs } = this.cfg;
		const captureRetryMs =
			snapshotIntervalMs > 0 ? Math.min(snapshotIntervalMs, Millis.minutes(1)) : Millis.minutes(1);
		try {
			for (const outcome of ['pending', 'retained'] as const) {
				const matching = sessions.filter(
					(session) =>
						session.stop &&
						(outcome === 'retained'
							? ['retained', 'uncertain'].includes(session.stop.outcome)
							: !['stopped', 'retained', 'uncertain'].includes(session.stop.outcome)),
				);
				this.cfg.metrics?.gauge(
					`sessions.stop.${outcome}_age_ms`,
					matching.reduce(
						(oldest, session) => Math.max(oldest, now - Date.parse(session.stop!.requested_at)),
						0,
					),
				);
				this.cfg.metrics?.gauge(`sessions.stop.${outcome}_count`, matching.length);
			}
			let dirtyCount = 0;
			let dirtyAge = 0;
			for (const session of sessions) {
				if (!session.save_dirty || session.sandbox_reclaimed_at) continue;
				dirtyCount++;
				dirtyAge = Math.max(dirtyAge, now - Date.parse(session.save_dirty.acknowledged_at));
			}
			this.cfg.metrics?.gauge('sessions.save.dirty_count', dirtyCount);
			this.cfg.metrics?.gauge('sessions.save.dirty_age_ms', dirtyAge);
		} catch {}

		await this.sessions.reconcileSessionIndexes(sessions);
		const readPool = new AppPoolStore(this.bucket).reader();
		// Candidates: `running` sessions, plus any terminal record still holding a
		// sandbox_id that has not been confirmed destroyed. The `expired` ones are
		// the stale-heartbeat reaper's leak (record flipped, sandbox never touched);
		// `terminated`/`failed` normally had their sandbox destroyed already, so
		// their reclaim is a one-time idempotent confirm-destroy that catches a
		// teardown whose destroy silently failed. `starting` is excluded on purpose:
		// its provision is in flight (a snapshot mid-restore could mirror-delete
		// not-yet-restored workspace files); a wedged provision reaches this sweep
		// once the stale reaper flips it to `expired`.
		const candidates = sessions.filter(
			(s) =>
				s.sandbox_id &&
				((s.status === 'terminating' && !!s.stop) ||
					(s.stop?.outcome === 'stopped' && !s.stop.finalized_at) ||
					s.status === 'running' ||
					(!!s.stop && !s.sandbox_reclaimed_at) ||
					(isTerminal(s.status) && !s.sandbox_reclaimed_at)),
		);
		// Oldest attempts go first so repeated failures cannot monopolize the drain.
		candidates.sort(
			(a, b) =>
				Date.parse(a.last_capture_attempt_at ?? a.save_dirty?.acknowledged_at ?? a.started_at) -
				Date.parse(b.last_capture_attempt_at ?? b.save_dirty?.acknowledged_at ?? b.started_at),
		);
		const liveEditorNotebooks = new Set<NotebookId>(
			sessions.filter(isLivePersistingEditor).map((s) => s.notebook_id),
		);
		const result: SweepResult = {
			snapshotted: 0,
			extended: 0,
			reapedExpired: 0,
			reapedIdle: 0,
			reclaimed: 0,
		};

		await mapWithConcurrency(candidates, SESSION_SWEEP_CONCURRENCY, async (s) => {
			try {
				if (isPastAuthorizationDeadline(s, now)) {
					const requested = await this.retirer.requestStop(s, {
						trigger: 'security',
						force: true,
					});
					if ((await this.retirer.stop(requested)).stop?.outcome === 'stopped')
						result.reapedExpired++;
					return;
				}
				if (s.stop && s.stop.outcome !== 'retained' && s.stop.outcome !== 'uncertain') {
					await this.retirer.stop(s);
					return;
				}
				if (s.stop?.runtime_state === 'unknown') {
					await this.retirer.reconcileRetained(s);
					return;
				}
				const sandbox =
					s.status === 'running'
						? sessionSandbox(this.compute, s, this.cfg.metrics, 'poll')
						: s.status === 'expired' && !isPastAuthorizationDeadline(s, now)
							? reconnectSessionSandbox(this.compute, s, this.cfg.metrics, 'poll')
							: undefined;

				const pool = sessionMode(s) === 'app' ? await readPool(s.project_id, s.notebook_id) : null;
				if (pool) expireAppPresence(pool, now);
				const poolMember = pool?.members.find((member) => member.session_id === s.session_id);
				const hasAppUsers = pool !== null && appOccupancy(pool, s.session_id) > 0;
				const heartbeatStale =
					!hasAppUsers &&
					now - Date.parse(s.last_heartbeat) >
						Math.min(this.cfg.idleTimeoutMsByMode[sessionMode(s)], s.idle_timeout_ms ?? Infinity);
				const pastDeadline = !!s.expires_at && now >= Date.parse(s.expires_at);
				const pastAuthorizationDeadline = isPastAuthorizationDeadline(s, now);

				// Only probe when a reap decision hinges on it (cost control: one exec per
				// near-deadline/stale session per sweep, nothing for healthy ones). Only an
				// `expired` record can still have a live kernel among the terminal ones.
				// Informational counts for apps/shared editors feed the "~N connected"
				// stop-confirm hint, but refresh on the slower cadence below.
				let active: number | null = null;
				let sandboxGone = false;
				const reapCandidate =
					s.status === 'expired' ||
					(s.status === 'running' && (pastDeadline || pastAuthorizationDeadline || heartbeatStale));
				const connectionCountCheck =
					s.status === 'running' &&
					(sessionModePolicy(s).sharedApp ||
						(sessionPersistsEdits(s) && (s.editor_sandbox_sharing ?? 'shared') === 'shared'));
				const connectionCountDue =
					this.cfg.connectionAware &&
					connectionCountCheck &&
					this.connectionProbeBudget.consume(s.session_id, now);
				if (sandbox && this.cfg.connectionAware && (reapCandidate || connectionCountDue)) {
					try {
						active = await this.probe(sandbox, localKernelBasePath(s));
					} catch (error) {
						// A vanished sandbox must not fail the pass: reclaim and idle reaping
						// already handle a missing sandbox.
						if (!(error instanceof NotFoundError)) throw error;
						sandboxGone = true;
					}
					// A null probe is "unknown" — leave the last stamp rather than write a
					// lie. An unchanged count is skipped too: no CAS/ETag churn against
					// heartbeats for the steady state.
					if (connectionCountCheck && active !== null && active !== s.active_connections) {
						await this.sessions
							.markConnections(s.project_id, s.session_id, active, new Date(now).toISOString())
							.catch(() => {});
					}
				}
				const hasEditors = (active ?? 0) > 0;
				if (s.status === 'expired' && hasEditors) {
					await this.sessions.clearReclaimProbeFailure(s);
				}

				if (isTerminal(s.status)) {
					// Editors can still be connected to an `expired` record's kernel —
					// heartbeats travel browser→API while the websocket goes browser→kernel
					// directly, so an API-path outage or a throttled background tab stalls
					// heartbeats without ending the session. Keep the kernel alive for them
					// (the claim-gated snapshot below bounds loss) and reclaim once they
					// disconnect.
					if (!(s.status === 'expired' && hasEditors && !pastAuthorizationDeadline)) {
						const outcome = await this.retirer.reclaim(s, {
							thumbnailDeadlineAt,
							requireIdle: active !== 0,
							sandboxGone,
						});
						// Only `expired` reclaims are counted: for terminated/failed records the
						// confirm-destroy is a routine no-op, not a recovered leak.
						if (outcome.reclaimed && s.status === 'expired') result.reclaimed++;
						return;
					}
					// The takeover replacement can be live while the claim still names this
					// displaced holder, so `ownsEditorClaim` alone cannot stop a stale save.
					if (liveEditorNotebooks.has(s.notebook_id)) return;
				} else {
					// A null probe is "unknown", not "no editors": with a fresh heartbeat,
					// extend at the deadline rather than killing a possibly-live editor on a
					// probe hiccup. Idle reaping already requires the stale heartbeat as
					// corroboration that the kernel is really gone.
					const mayHaveEditors =
						hasEditors ||
						hasAppUsers ||
						(this.cfg.connectionAware && active === null && !sandboxGone && !heartbeatStale);

					if (pastAuthorizationDeadline) {
						if (await this.gracefulTeardown(s, false, thumbnailDeadlineAt)) result.reapedExpired++;
						return;
					}

					if (!poolMember && heartbeatStale && !hasEditors) {
						if (await this.gracefulTeardown(s, true, thumbnailDeadlineAt, sandboxGone))
							result.reapedIdle++;
						return;
					}
					if (pastDeadline) {
						if (mayHaveEditors) {
							// Slide the deadline; the user keeps editing. Falls through to the
							// snapshot so long-lived sessions still hit the durability floor.
							const deadline = new Date(now + this.cfg.extensionMs).toISOString();
							const updated = await this.sessions
								.extendExpiry(s.project_id, s.session_id, deadline)
								.catch((error: unknown) => {
									logOperationalError(
										'session.extension_failed',
										{ session_id: s.session_id },
										error,
									);
								});
							if (updated?.expires_at === deadline) result.extended++;
						} else if (!poolMember) {
							// Pool retirement must CAS-fence admission before teardown.
							if (await this.gracefulTeardown(s, true, thumbnailDeadlineAt, sandboxGone))
								result.reapedExpired++;
							return;
						}
					}
				}

				// Failed captures retain the last confirmed version; provider loss can
				// still lose edits newer than that version.
				// Source-only (`includeWorkspace: false`): a full workspace mirror every
				// interval is too expensive; the mirror still refreshes at teardown.
				const snapshotDueByCadence =
					sessionPersistsEdits(s) &&
					(!s.last_capture_attempt_at ||
						now - Date.parse(s.last_capture_attempt_at) >= captureRetryMs) &&
					(!!s.save_dirty ||
						(snapshotIntervalMs > 0 &&
							now - Date.parse(s.last_snapshot_at ?? s.started_at) >= snapshotIntervalMs));
				const snapshotDue =
					snapshotDueByCadence && (await this.sessions.ownsEditorClaim(s).catch(() => false));
				if (snapshotDue && sandbox && !sandboxGone) {
					const captured = await this.capture.capture(s, sandbox, {
						includeWorkspace: false,
						trigger: 'sweep',
					});
					if (captured.critical.status === 'durable') result.snapshotted++;
					else if (captured.critical.status === 'not_required') {
						await this.sessions.markSnapshotted(
							s.project_id,
							s.session_id,
							new Date(now).toISOString(),
						);
						// Remote sources never publish a capture, so the save intent would otherwise
						// make every sweep capture this session again.
						await this.sessions.clearSaveDirty(s);
					}
				}
			} catch (error) {
				logOperationalError(
					'session_sweep_failed',
					{ operation: 'session_lifecycle.sweep', session_id: s.session_id },
					error,
				);
			}
		});

		return result;
	}

	// Automatic attempts use fresh eligibility and bounded backoff; retained user intent is not replayed.
	private async gracefulTeardown(
		s: Session,
		captureBeforeDestroy = true,
		thumbnailDeadlineAt?: number,
		sandboxGone = false,
	): Promise<boolean> {
		if (captureBeforeDestroy && sessionPersistsEdits(s)) {
			// Confirmed absence has nothing left to save, so retained failures must not block cleanup.
			if (sandboxGone && s.stop) {
				const requested = await this.retirer.requestStop(s, {
					trigger: 'reconcile',
					key: crypto.randomUUID(),
					previousId: s.stop.id,
				});
				return (await this.retirer.stop(requested)).stop?.outcome === 'stopped';
			}
			if (
				s.stop?.failure?.retryable === false &&
				(!s.last_durable_capture ||
					Date.parse(s.last_durable_capture.at) <= Date.parse(s.stop.updated_at))
			)
				return false;
			const failures = [...(s.stop_receipts ?? []), ...(s.stop ? [s.stop] : [])].reverse();
			const consecutive = failures.findIndex(
				(attempt) => !['idle', 'lifetime'].includes(attempt.trigger),
			);
			const count = consecutive === -1 ? failures.length : consecutive;
			const backoff = Math.min(Millis.hours(1), Millis.minutes(1) * 2 ** Math.min(count, 6));
			if (s.stop && Date.now() - Date.parse(s.stop.updated_at) < backoff) return false;
			const requested = await this.retirer.requestStop(s, {
				eligibility: s,
				trigger: s.expires_at && Date.now() >= Date.parse(s.expires_at) ? 'lifetime' : 'idle',
				...(s.stop ? { key: crypto.randomUUID(), previousId: s.stop.id } : {}),
			});
			return (await this.retirer.stop(requested)).stop?.outcome === 'stopped';
		}
		const claimed = await this.sessions
			.beginTerminating(s.project_id, s.session_id, undefined, undefined, s)
			.catch(() => null);
		if (!claimed?.transitioned) return false;
		await this.retirer.retire(s, {
			captureBeforeDestroy,
			thumbnailDeadlineAt,
			reason: !captureBeforeDestroy
				? 'security'
				: sandboxGone
					? 'provider_loss'
					: s.expires_at && Date.now() >= Date.parse(s.expires_at)
						? 'lifetime'
						: 'idle',
		});
		return !!(await this.sessions.getSession(s.project_id, s.session_id)).sandbox_reclaimed_at;
	}
}
