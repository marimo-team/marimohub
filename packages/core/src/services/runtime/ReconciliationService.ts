import { recordStop } from './lifecycleMetrics';
import { chunk } from '../../batching';
import type { SessionRetirerDeps, ReclaimOutcome } from './SessionRetirer';
import { WarmPoolStore } from './WarmPoolStore';
import { THUMBNAIL_MAINTENANCE_BUDGET_MS } from './captureThumbnail';
import { z } from 'zod';
import type { Bucket } from '../../ports/bucket';
import { withDeadline } from '../../async';
import { Millis } from '../../duration';
import { mapWithConcurrency } from '../../concurrency';
import type { SandboxId, SessionId } from '../../ids';
import { NotebookId, ProjectId } from '../../ids';
import { NotFoundError } from '../../errors';
import { EtagRecordCache } from '../../etagRecordCache';
import { logOperationalError } from '../../operationalLog';
import { paths } from '../../paths';
import type { SandboxProvider } from '../../ports/sandbox';
import { AppClaimSchema, readStored } from '../../schema';
import type { AppClaim, RunStatus, Session } from '../../schema';
import type { NotebookService } from '../content/NotebookService';
import { isTerminalRunStatus } from '../jobs/runState';
import { RECLAIM_PROVISION_GRACE_MS, SessionRetirer } from './SessionRetirer';
import { AppPoolStore } from './AppPoolStore';
import { SandboxDiagnosticLease } from './SandboxDiagnosticLease';
import { isTerminal } from './sessionState';
import { listAllKeys } from '../catalog/storage';
import type { SessionService } from './SessionService';

/**
 * Default age below which a recordless sandbox is left alone. A cold boot starts
 * before the session record is published, so an in-flight start has a live
 * sandbox and no record yet. This window must cover the boot plus publication.
 */
const DEFAULT_ORPHAN_GRACE_MS = Millis.minutes(15);

/** Bounds one session's provider calls so a hung sandbox cannot stall the whole sweep. */
const RECLAIM_SESSION_BUDGET_MS = Millis.seconds(60);

class ReclaimTimeoutError extends Error {
	override readonly name = 'ReclaimTimeoutError';
	constructor() {
		super('Session reclaim timed out');
	}
}

export const OrphanMarkerSchema = z.object({ first_seen: z.number() });
const CLAIM_CLEANUP_PAGE_SIZE = 100;
const CLAIM_CLEANUP_BUDGET_MS = Millis.seconds(5);

/** A second accounting source: sandboxes held by active job runs (see JobRunService). */
export interface ActiveSandboxSource {
	activeSandboxIds(): Promise<string[]>;
	listActive?(): Promise<readonly { run: { sandbox_id?: string; status: RunStatus } | null }[]>;
	listActiveSnapshot?(): Promise<{
		entries: readonly { run: { sandbox_id?: string; status: RunStatus } | null }[];
		complete: boolean;
	}>;
}

export interface ReconcileResult {
	/** True when provider enumeration is unavailable; terminal reclaim still runs. */
	skipped: boolean;
	/** Terminal records whose sandbox was confirmed destroyed. */
	reclaimed: number;
	unreclaimedTerminal: number;
	oldestUnreclaimedAgeMs: number | null;
	/** Rule 2: live records whose sandbox had vanished, now marked terminated. */
	markedDead: number;
	/** Rule 3: live sandboxes with no record at all, destroyed. */
	orphansReaped: number | null;
	/** Ids of the orphan sandboxes destroyed by Rule 3 — surfaced for audit logging. */
	orphanSandboxIds: string[];
	markedDeadSessions: Session[];
}

/** Reclaims terminal sessions even without provider enumeration, then reconciles live sandboxes. */
export class ReconciliationService {
	private readonly claimIndex = new EtagRecordCache<AppClaim>();
	private readonly claimCursors = new Map<string, string>();
	private claimCleanup: Promise<void> | undefined;
	private readonly retirer: SessionRetirer;
	private readonly diagnosticLeases: SandboxDiagnosticLease;
	/**
	 * Reclaims that outlived their budget keep running (the deadline only stops
	 * waiting), so a later sweep must not start a second capture/destroy for the
	 * same session until the first settles.
	 */
	private readonly timedOutReclaims = new Map<SessionId, Promise<ReclaimOutcome>>();

	constructor(
		private readonly sessions: SessionService,
		private readonly notebooks: NotebookService,
		private readonly compute: SandboxProvider,
		private readonly bucket: Bucket,
		private readonly persistWorkspace: 'source' | 'workspace',
		private readonly workdir?: string,
		/**
		 * Sandboxes owned by active job runs. A job sandbox has no session record,
		 * so without this Rule 3 would reap every run longer than the grace window.
		 */
		private readonly jobRuns?: ActiveSandboxSource,
		private readonly retirementOptions?: Pick<
			SessionRetirerDeps,
			| 'captureEditorPages'
			| 'editorPageBridgeLauncher'
			| 'requireWorkspaceOnStop'
			| 'beforeEditorExpiry'
			| 'automaticThumbnails'
			| 'thumbnailDeadline'
			| 'backgroundWork'
			| 'metrics'
		>,
	) {
		this.diagnosticLeases = new SandboxDiagnosticLease(bucket);
		this.retirer = new SessionRetirer({
			sessions,
			notebooks,
			compute,
			bucket,
			persistWorkspace,
			workdir,
			...retirementOptions,
		});
	}

	/** Call after stopping reconciliation; deadline expiry does not cancel sandbox work. */
	async drain(): Promise<void> {
		await Promise.allSettled(this.timedOutReclaims.values());
	}

	async reclaimTerminalSessions(
		thumbnailDeadlineAt?: number,
	): Promise<
		Pick<ReconcileResult, 'reclaimed' | 'unreclaimedTerminal' | 'oldestUnreclaimedAgeMs'>
	> {
		let reclaimed = 0;
		let unreclaimedTerminal = 0;
		let oldestUnreclaimedAgeMs: number | null = null;
		const sessions = await this.sessions.listSessions();
		const candidates = sessions.filter(
			(session) =>
				session.sandbox_id &&
				!session.sandbox_reclaimed_at &&
				(isTerminal(session.status) || session.status === 'terminating'),
		);
		await mapWithConcurrency(candidates, 8, async (session) => {
			try {
				let outcome: ReclaimOutcome;
				if (this.timedOutReclaims.has(session.session_id)) {
					outcome = { reclaimed: false, reason: 'timeout' };
				} else {
					const attempt = this.retirer.reclaim(session, { thumbnailDeadlineAt, requireIdle: true });
					outcome = await withDeadline(attempt, {
						timeoutMs: RECLAIM_SESSION_BUDGET_MS,
						timeoutError: () => new ReclaimTimeoutError(),
					}).catch((error: unknown): ReclaimOutcome => {
						if (!(error instanceof ReclaimTimeoutError)) throw error;
						logOperationalError(
							'session_reclaim_timeout',
							{ operation: 'session.reclaim', session_id: session.session_id },
							error,
						);
						this.timedOutReclaims.set(session.session_id, attempt);
						const settle = () => this.timedOutReclaims.delete(session.session_id);
						void attempt.then(settle, settle);
						return { reclaimed: false, reason: 'timeout' };
					});
				}
				if (outcome.reclaimed) {
					if (!session.sandbox_reclaimed_at) reclaimed++;
					return;
				}
			} catch (error) {
				logOperationalError(
					'session_reclaim_failed',
					{ operation: 'session.reclaim', session_id: session.session_id },
					error,
				);
			}
			if (session.sandbox_reclaimed_at) return;
			unreclaimedTerminal++;
			oldestUnreclaimedAgeMs = Math.max(
				oldestUnreclaimedAgeMs ?? 0,
				Date.now() - Date.parse(session.last_heartbeat),
			);
		});
		await this.releaseReclaimedClaims();
		return { reclaimed, unreclaimedTerminal, oldestUnreclaimedAgeMs };
	}

	private async releaseReclaimedClaims(): Promise<void> {
		if (this.claimCleanup) return;
		const deadline = Date.now() + CLAIM_CLEANUP_BUDGET_MS;
		const pending = Promise.all(
			['_system/editors/', '_system/apps/'].map((prefix) =>
				this.releaseClaimPage(prefix, deadline).catch((error: unknown) => {
					logOperationalError('reclaimed_claim_scan_failed', { prefix }, error);
				}),
			),
		).then(() => {});
		this.claimCleanup = pending;
		void pending.finally(() => {
			this.claimCleanup = undefined;
		});
		// Timed-out I/O retains the guard until it settles; later ticks still reclaim sandboxes.
		await withDeadline(pending, {
			timeoutMs: CLAIM_CLEANUP_BUDGET_MS,
			timeoutError: () => new Error('Claim cleanup timed out'),
		}).catch((error: unknown) => logOperationalError('reclaimed_claim_scan_failed', {}, error));
	}

	private async releaseClaimPage(prefix: string, deadline: number): Promise<void> {
		const page = await this.bucket.list({
			prefix,
			startAfter: this.claimCursors.get(prefix),
			limit: CLAIM_CLEANUP_PAGE_SIZE,
		});
		for (const batch of chunk(page.objects, 8)) {
			if (Date.now() >= deadline) return;
			await mapWithConcurrency(batch, 8, async (listed) => {
				try {
					const match = /^_system\/(editors|apps)\/([^/]+)\/([^/]+)\.json$/.exec(listed.key);
					if (!match || !ProjectId.is(match[2]) || !NotebookId.is(match[3])) return;
					let claim = this.claimIndex.get(listed.key, listed.etag);
					if (!claim) {
						const object = await this.bucket.get(listed.key);
						if (!object) return;
						claim = await readStored(AppClaimSchema, object, listed.key);
						this.claimIndex.set(listed.key, object.etag, claim);
					}
					if (!claim.session_id || Date.now() >= deadline) return;
					const session = await this.sessions
						.getSession(match[2], claim.session_id)
						.catch((error: unknown) => {
							if (error instanceof NotFoundError) return null;
							throw error;
						});
					if (Date.now() >= deadline) return;
					if (session && (!session.sandbox_reclaimed_at || session.notebook_id !== match[3]))
						return;
					// A claim can precede session publication. Fresh recordless claims retain ownership.
					if (!session) {
						const object = await this.bucket.get(listed.key);
						if (!object) return;
						const current = await readStored(AppClaimSchema, object, listed.key);
						if (
							current.session_id !== claim.session_id ||
							Date.now() - Date.parse(current.claimed_at) < DEFAULT_ORPHAN_GRACE_MS ||
							Date.now() >= deadline
						)
							return;
					}
					const holder = session ?? {
						project_id: match[2],
						notebook_id: match[3],
						session_id: claim.session_id,
						mode: match[1] === 'editors' ? ('edit' as const) : ('app' as const),
					};
					if (match[1] === 'editors') await this.sessions.releaseEditorFor(holder);
					else await this.sessions.releaseAppFor(holder);
				} catch (error) {
					logOperationalError('reclaimed_claim_release_failed', { object: listed.key }, error);
				}
			});
			// Revisit deferred claims on wrap so a slow batch cannot starve later claims.
			this.claimCursors.set(prefix, batch[batch.length - 1].key);
			if (Date.now() >= deadline) return;
		}
		if (!page.truncated) this.claimCursors.delete(prefix);
	}

	async reconcile(opts?: { orphanGraceMs?: number }): Promise<ReconcileResult> {
		// Gauges retain their last sample. Publish freshness separately so a
		// failed or incomplete scan cannot keep reporting a historical zero.
		let timestamp = -1;
		try {
			const result = await this.runReconciliation(opts);
			if (result.skipped) timestamp = 0;
			else if (result.orphansReaped !== null) timestamp = Math.floor(Date.now() / 1000);
			return result;
		} finally {
			this.retirementOptions?.metrics?.gauge(
				'sandbox.orphan_discovery_timestamp_seconds',
				timestamp,
			);
		}
	}

	private async runReconciliation(opts?: { orphanGraceMs?: number }): Promise<ReconcileResult> {
		const thumbnailDeadlineAt = Date.now() + THUMBNAIL_MAINTENANCE_BUDGET_MS;
		// Reclaim must run even if provider enumeration is unavailable or stalls.
		const reclaim = await this.reclaimTerminalSessions(thumbnailDeadlineAt);
		if (!this.compute.listActive) {
			return {
				skipped: true,
				...reclaim,
				markedDead: 0,
				orphansReaped: null,
				orphanSandboxIds: [],
				markedDeadSessions: [],
			};
		}

		const orphanGraceMs = opts?.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
		const now = Date.now();

		// Snapshot the provider FIRST, then records — so a sandbox created mid-sweep
		// already has its (provision-time) record visible and is never mistaken for
		// an orphan.
		const active = await this.compute.listActive();
		const sessions = await this.sessions.listSessions();
		const readPool = new AppPoolStore(this.bucket).reader();
		const diagnosticSandboxIds = await this.diagnosticLeases.activeSandboxIds(now);

		const activeIds = new Set<string>(active.map((s) => s.id));
		const ownedSandboxIds = new Set<string>(diagnosticSandboxIds);
		for (const s of sessions) {
			if (s.sandbox_id) ownedSandboxIds.add(s.sandbox_id);
		}
		// Read ownership after the provider snapshot to protect reservations made mid-sweep.
		// Incomplete ownership cannot distinguish an active sandbox from an orphan.
		let reapOrphans = true;
		try {
			for (const id of await WarmPoolStore.allOwnedSandboxIds(this.bucket)) ownedSandboxIds.add(id);
		} catch (error) {
			reapOrphans = false;
			logOperationalError(
				'warm_pool_ownership_unavailable',
				{ operation: 'reconciliation.warm_pools' },
				error,
			);
		}

		if (this.jobRuns) {
			try {
				if (this.jobRuns.listActiveSnapshot) {
					const snapshot = await this.jobRuns.listActiveSnapshot();
					if (!snapshot.complete) throw new Error('Active job-run ownership is incomplete');
					if (snapshot.entries.some(({ run }) => run === null)) {
						throw new Error('Active job-run ownership is incomplete');
					}
					for (const { run } of snapshot.entries) {
						if (run?.sandbox_id && !isTerminalRunStatus(run.status)) {
							ownedSandboxIds.add(run.sandbox_id);
						}
					}
				} else if (this.jobRuns.listActive) {
					const activeRuns = await this.jobRuns.listActive();
					if (activeRuns.some(({ run }) => run === null)) {
						throw new Error('Active job-run ownership is incomplete');
					}
					for (const { run } of activeRuns) {
						if (run?.sandbox_id && !isTerminalRunStatus(run.status)) {
							ownedSandboxIds.add(run.sandbox_id);
						}
					}
				} else {
					for (const id of await this.jobRuns.activeSandboxIds()) ownedSandboxIds.add(id);
				}
			} catch (err) {
				reapOrphans = false;
				logOperationalError(
					'job_run_index_unavailable',
					{ operation: 'reconciliation.job_runs.list' },
					err,
				);
			}
		}

		let markedDead = 0;
		let orphansReaped = 0;
		const orphanSandboxIds: string[] = [];
		const markedDeadSessions: Session[] = [];
		let confirmedActive: Promise<Set<string>> | undefined;

		for (const session of sessions) {
			try {
				const sandboxId = session.sandbox_id;
				if (!sandboxId) continue;

				const isLive = session.status === 'running' || session.status === 'starting';

				if (isLive && !activeIds.has(sandboxId)) {
					// Rule 2 — live record, sandbox gone (crashed / idle-timed-out). The
					// kernel URL is dead; mark the record failed (it didn't stop cleanly) so it
					// stops being served and gets reaped on schedule.

					// A fresh `starting` record legitimately has no live sandbox yet: the record
					// is published while the cold boot is still in flight (a warm-claim fallback
					// even writes its replacement sandbox_id before booting it), and a cold
					// provision can take minutes. Failing it here would strand the caller
					// on a terminal record (setRunning no-ops) with a live sandbox behind it,
					// and release the app claim mid-provision. Aged `starting` records still
					// fall through: a provision that died must eventually be marked failed.
					if (
						session.status === 'starting' &&
						now - Date.parse(session.started_at) < RECLAIM_PROVISION_GRACE_MS
					) {
						continue;
					}
					if (session.app_pool && session.status === 'starting') {
						const pool = await readPool(session.project_id, session.notebook_id);
						if (
							pool?.members.some(
								(member) =>
									member.session_id === session.session_id &&
									member.state === 'starting' &&
									member.operation_expires_at > now,
							)
						)
							continue;
					}
					// The sandbox may have started between the provider and session scans.
					confirmedActive ??= this.compute
						.listActive()
						.then((listed) => new Set(listed.map(({ id }) => id)));
					if ((await confirmedActive).has(sandboxId)) continue;
					const failed = await this.sessions.markFailedWithOutcome(
						session.project_id,
						session.session_id,
						undefined,
						undefined,
						session,
					);
					if (failed.transitioned) {
						recordStop(this.retirementOptions?.metrics, session, 'provider_loss', 'lost');
						markedDead++;
						markedDeadSessions.push(session);
						await this.sessions.releaseAppFor(session);
					}
				}
			} catch (error) {
				logOperationalError(
					'session_reconcile_failed',
					{ operation: 'session.reconcile', session_id: session.session_id },
					error,
				);
			}
		}

		// Ids for which we hold (or just wrote) a first-seen marker this pass, so the
		// stale ones (reaped / recorded / vanished) can be pruned below.
		let orphans = 0;
		const pendingUndated = new Set<string>();

		for (const sandbox of active) {
			if (!reapOrphans) break;
			if (ownedSandboxIds.has(sandbox.id)) continue;
			orphans++;

			// Rule 3 — a live sandbox with no record at all is an invisible orphan that
			// leaks billable compute forever. Reap it once past the grace window.
			let ageMs: number;
			if (sandbox.createdAt) {
				ageMs = now - new Date(sandbox.createdAt).getTime();
			} else {
				// The provider gave no creation timestamp, so we can't tell an in-flight
				// provision (record not yet visible) from a leaked orphan on a single
				// snapshot. Anchor the grace to a durable first-seen marker so it's left
				// alone at first sighting but still reaped a bounded time later — never
				// leaking forever, never reaped on sight.
				const firstSeen = await this.firstSeenOrphan(sandbox.id, now);
				pendingUndated.add(sandbox.id);
				ageMs = now - firstSeen;
			}
			if (ageMs < orphanGraceMs) continue;

			try {
				await this.compute.create(sandbox.id).destroy();
				orphansReaped++;
				orphanSandboxIds.push(sandbox.id);
				pendingUndated.delete(sandbox.id);
				await this.bucket.delete(paths.reconcileOrphan(sandbox.id)).catch(() => {});
			} catch {
				// Best-effort: a later sweep will retry.
			}
		}

		if (reapOrphans) {
			await this.pruneOrphanMarkers(pendingUndated);
			this.retirementOptions?.metrics?.gauge('sandbox.orphans', orphans - orphansReaped);
		}

		return {
			skipped: false,
			...reclaim,
			markedDead,
			orphansReaped: reapOrphans ? orphansReaped : null,
			orphanSandboxIds,
			markedDeadSessions,
		};
	}

	/**
	 * First-seen epoch (ms) for a timestamp-less orphan: read the durable marker, or
	 * create it at `now` on first sighting. A marker that is absent, corrupt, or dated
	 * in the FUTURE (clock skew / tampering — which would otherwise defer reaping
	 * indefinitely) resets to `now`, so the worst case is one extra grace window —
	 * never an unbounded leak.
	 */
	private async firstSeenOrphan(sandboxId: SandboxId, now: number): Promise<number> {
		const key = paths.reconcileOrphan(sandboxId);
		const existing = await this.bucket.get(key);
		if (existing) {
			try {
				const { first_seen } = await readStored(OrphanMarkerSchema, existing, key);
				// A future timestamp is clock skew across writers, not corruption —
				// silently reset it to now (rewritten below) rather than logging an error.
				if (first_seen <= now) return first_seen;
			} catch (err) {
				logOperationalError(
					'corrupt_orphan_marker_replaced',
					{ operation: 'reconciliation.orphan_marker.read', object: key },
					err,
				);
			}
		}
		await this.bucket.put(key, JSON.stringify({ first_seen: now })).catch((err: unknown) => {
			logOperationalError(
				'orphan_marker_write_failed',
				{ operation: 'reconciliation.orphan_marker.write', object: key },
				err,
			);
		});
		return now;
	}

	/** Drop first-seen markers for orphans that are no longer pending (reaped, recorded, or gone). */
	private async pruneOrphanMarkers(keep: ReadonlySet<string>): Promise<void> {
		const keys = await listAllKeys(this.bucket, paths.reconcileOrphansPrefix).catch(() => []);
		const stale = keys.filter((k) => {
			const id = decodeURIComponent(
				k.slice(paths.reconcileOrphansPrefix.length).replace(/\.json$/, ''),
			);
			return !keep.has(id);
		});
		if (stale.length > 0) await this.bucket.delete(stale).catch(() => {});
	}
}
