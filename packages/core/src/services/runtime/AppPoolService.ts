import { APP_PRESENCE_PERSIST_INTERVAL_MS, BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { mapWithConcurrency } from '../../concurrency';
import { logOperationalError } from '../../operationalLog';
import {
	ConflictError,
	NotFoundError,
	PreconditionFailedError,
	ResourceExhaustedError,
	UnavailableError,
} from '../../errors';
import { createSandboxId, createSessionId } from '../../ids';
import type { NotebookId, ProjectId, SandboxId, SessionId, UserId, VersionId } from '../../ids';
import type { Bucket } from '../../ports/bucket';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { readStored, SourceSchema } from '../../schema';
import type { Session } from '../../schema';
import { paths } from '../../paths';
import { logEvent } from '../../logs';
import { AppPoolStore } from './AppPoolStore';
import {
	DEFAULT_APP_POOL_POLICY,
	emptyAppPool,
	appOccupancyBySession,
	expireAppPresence,
	renewAppVisit,
	routeApp,
	reserveAppReplacement,
	routeAppRetirement,
} from './AppPoolRouter';
import type {
	AppPool,
	AppPoolAssignment,
	AppPoolMember,
	AppPoolPolicy,
	AppVisit,
} from './AppPoolRouter';
import { isPastAuthorizationDeadline } from './SessionService';
import type { SessionService } from './SessionService';
import { isTerminal, sessionMode } from './sessionState';

interface AppPoolRequest {
	projectId: ProjectId;
	notebookId: NotebookId;
	userId: UserId;
	versionId: VersionId;
	startupMs: number;
	readSession?: boolean;
}

export class AppPoolService {
	readonly store: AppPoolStore;
	readonly policy: AppPoolPolicy;

	constructor(
		private readonly bucket: Bucket,
		private readonly sessions: SessionService,
		policy: AppPoolPolicy = DEFAULT_APP_POOL_POLICY,
		private readonly metrics: Metrics = noopMetrics,
		private readonly now: () => number = Date.now,
	) {
		this.store = new AppPoolStore(bucket, metrics);
		this.policy = policy;
	}

	admit(input: AppPoolRequest & { visitId?: string }) {
		const generation = crypto.randomUUID();
		return this.route(input, 'admit', (pool, reservation, now) =>
			routeApp(pool, this.policy, {
				...input,
				visitId: input.visitId ?? 'api',
				generation,
				reservation,
				now,
			}),
		);
	}

	async replace(input: AppPoolRequest & { replacesSessionId: SessionId }) {
		const decision = await this.route(input, 'replace', (pool, reservation, now) =>
			reserveAppReplacement(pool, this.policy, { ...input, reservation, now }),
		);
		return { ...decision, assignment: undefined };
	}

	private async route<
		T extends { kind: 'reuse' | 'reserve'; member: AppPoolMember; assignment?: AppPoolAssignment },
	>(
		input: AppPoolRequest,
		operation: 'admit' | 'replace',
		decide: (
			pool: AppPool,
			reservation: AppPoolMember,
			now: number,
		) => {
			pool: AppPool;
			decision: T | { kind: 'busy' };
		},
	): Promise<T & { session?: Session }> {
		const { known, ...observations } = await this.observePool(input.projectId, input.notebookId);
		const reconciled = structuredClone(known?.value ?? emptyAppPool());
		this.reconcileMembers(reconciled, observations);
		const needsPrune = reconciled.members.some((member) => member.state === 'retiring');
		if (needsPrune) {
			await this.store.mutate(
				input.projectId,
				input.notebookId,
				(pool) => {
					this.reconcileMembers(pool, observations);
					return { pool, value: undefined };
				},
				known,
			);
		}
		const now = this.now();
		const reservation: AppPoolMember = {
			session_id: createSessionId(),
			sandbox_id: createSandboxId(),
			user_id: input.userId,
			source_version_id: input.versionId,
			state: 'starting',
			created_at: now,
			operation_token: crypto.randomUUID(),
			operation_expires_at: now + input.startupMs,
		};
		type Admission = {
			decision: T | { kind: 'busy' };
			newGeneration?: string;
			previous?: AppPoolAssignment;
		};
		let pending: Admission | undefined;
		const { decision, newGeneration, previous } = await this.store
			.mutateBatched<Admission>(
				input.projectId,
				input.notebookId,
				async (pool) => {
					pending = undefined;
					if (pool.deleted_at !== undefined) throw new NotFoundError('App pool was deleted');
					this.reconcileMembers(pool, observations);
					// Reading the head after the pool snapshot fences stale requests on CAS retries.
					await this.assertCommittedVersion(input);
					const routed = decide(pool, reservation, this.now());
					const assignment =
						routed.decision.kind === 'busy' ? undefined : routed.decision.assignment;
					const previous =
						assignment &&
						pool.assignments.find(
							(item) => item.user_id === input.userId && item.visit_id === assignment.visit_id,
						);
					const newGeneration =
						assignment?.generation !== previous?.generation ? assignment?.generation : undefined;
					const value = { decision: routed.decision, newGeneration, previous };
					if (routed.decision.kind === 'reserve' || newGeneration) pending = value;
					return { pool: routed.pool, value };
				},
				needsPrune ? undefined : known,
				0,
			)
			.catch(async (error: unknown) => {
				// The pool CAS may have committed. Only this caller can provision its operation token.
				if (!pending || pending.decision.kind === 'busy') throw error;
				const { member, assignment } = pending.decision;
				const pool = await this.store.read(input.projectId, input.notebookId).catch(() => null);
				if (!pool || pool.deleted_at !== undefined) throw error;
				const current = pool.members.find((item) => item.session_id === member.session_id);
				if (
					!current ||
					current.operation_token !== member.operation_token ||
					current.state !== member.state ||
					(current.state === 'starting' && current.operation_expires_at <= this.now())
				)
					throw error;
				if (assignment) {
					expireAppPresence(pool, this.now());
					const visit = this.findPresenceAssignment(pool, input.userId, member.session_id, {
						visit_id: assignment.visit_id!,
						generation: assignment.generation,
					});
					if (!visit?.visits.length) throw error;
				}
				return pending;
			});
		const sessionRead =
			input.readSession && decision.kind === 'reuse'
				? this.sessions
						.getSession(input.projectId, decision.member.session_id)
						.catch((error: unknown): Session | undefined => {
							if (error instanceof NotFoundError) return;
							throw error;
						})
				: Promise.resolve(undefined);
		const ownsAdmission = decision.kind === 'reserve' || newGeneration !== undefined;
		let session: Session | undefined;
		try {
			// Source and pool heads cannot share a CAS. Validate again before compute or admission.
			const recheck = ownsAdmission || (operation === 'replace' && decision.kind === 'reuse');
			[session] = await Promise.all([
				sessionRead,
				recheck ? this.assertCommittedVersion(input) : undefined,
			]);
		} catch (error) {
			if (decision.kind === 'reserve') {
				await this.releaseReservation(
					input.projectId,
					input.notebookId,
					reservation.session_id,
					reservation.operation_token,
				);
			} else if (newGeneration) {
				await this.store.mutate(input.projectId, input.notebookId, (pool) => {
					const index = pool.assignments.findIndex(
						(item) => item.user_id === input.userId && item.generation === newGeneration,
					);
					if (index !== -1) {
						if (previous) pool.assignments[index] = previous;
						else pool.assignments.splice(index, 1);
					}
					expireAppPresence(pool, this.now());
					return { pool, value: undefined };
				});
			}
			throw error;
		}
		this.metrics.increment('app_pool.admission', 1, { decision: decision.kind, operation });
		logEvent({
			level: 'info',
			event: 'app_pool_admission',
			project_id: input.projectId,
			notebook_id: input.notebookId,
			operation,
			decision: decision.kind,
		});
		if (decision.kind === 'busy') throw new ResourceExhaustedError('App is busy. Retry shortly.');
		return { ...decision, session };
	}

	private async assertCommittedVersion(
		input: Pick<AppPoolRequest, 'projectId' | 'notebookId' | 'versionId'>,
	) {
		const key = paths.project(input.projectId).notebook(input.notebookId).source;
		const object = await this.bucket.get(key);
		if (!object) throw new NotFoundError('Notebook source not found');
		const source = await readStored(SourceSchema, object, key);
		if (source.current_version_id !== input.versionId)
			throw new ConflictError('The app version changed. Retry shortly.');
	}

	async bindWarmSandbox(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
		token: string,
		sandboxId: SandboxId,
	): Promise<void> {
		const bound = await this.store.mutate(projectId, notebookId, (pool) => {
			const member = pool.members.find((item) => item.session_id === sessionId);
			if (
				member?.state !== 'starting' ||
				member.operation_token !== token ||
				member.operation_expires_at <= this.now()
			) {
				return { pool, value: false };
			}
			member.sandbox_id = sandboxId;
			return { pool, value: true };
		});
		if (!bound) throw new ConflictError('The app startup reservation expired. Retry shortly.');
	}

	async complete(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
		token: string,
	): Promise<void> {
		const completed = await this.store.mutate(projectId, notebookId, (pool) => {
			const member = pool.members.find((item) => item.session_id === sessionId);
			const valid =
				member?.state === 'starting' &&
				member.operation_token === token &&
				member.operation_expires_at > this.now();
			if (valid) {
				member.state = member.source_version_id === pool.latest_version_id ? 'ready' : 'draining';
				for (const assignment of pool.assignments.filter((item) => item.session_id === sessionId)) {
					for (const visit of assignment.visits)
						visit.expires_at = Math.min(visit.expires_at, this.now() + this.policy.userLeaseMs);
				}
			}
			return { pool, value: valid };
		});
		if (!completed) throw new ConflictError('The app startup reservation expired. Retry shortly.');
		this.metrics.increment('app_pool.provisioned');
		logEvent({
			level: 'info',
			event: 'app_pool_provisioned',
			project_id: projectId,
			notebook_id: notebookId,
			session_id: sessionId,
		});
	}

	/** Before session publication only. Returns true if the sandbox is safe to reuse. */
	async releaseReservation(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
		token: string,
	): Promise<boolean> {
		return this.store.mutate(projectId, notebookId, (pool) => {
			const member = pool.members.find((item) => item.session_id === sessionId);
			if (
				member?.operation_token !== token ||
				(member.state !== 'starting' && member.state !== 'retiring')
			)
				return { pool, value: false };
			pool.members = pool.members.filter((item) => item !== member);
			pool.assignments = pool.assignments.filter((item) => item.session_id !== sessionId);
			// A sweeper may already be destroying a retiring member.
			return { pool, value: member.state === 'starting' };
		});
	}

	async invalidate(
		projectId: ProjectId,
		notebookId: NotebookId,
		sessionId: SessionId,
	): Promise<void> {
		await this.store.mutate(projectId, notebookId, (pool) => {
			const member = pool.members.find((item) => item.session_id === sessionId);
			if (member) member.state = 'retiring';
			pool.assignments = pool.assignments.filter((item) => item.session_id !== sessionId);
			return { pool, value: undefined };
		});
	}

	async heartbeat(
		projectId: ProjectId,
		notebookId: NotebookId,
		userId: UserId,
		sessionId: SessionId,
		visit?: AppVisit,
	): Promise<boolean> {
		const update = (pool: AppPool) => {
			const now = this.now();
			expireAppPresence(pool, now);
			const member = pool.members.find(
				(item) => item.session_id === sessionId && item.state !== 'retiring',
			);
			if (!member) return { pool, value: false };
			let assignment = this.findPresenceAssignment(pool, userId, sessionId, visit);
			// Old pages have no visit token. They can register only with an adopted legacy member.
			const legacyVisit = member.legacy && !visit;
			if (!assignment && legacyVisit) {
				assignment = {
					visit_id: 'api',
					user_id: userId,
					session_id: sessionId,
					generation: crypto.randomUUID(),
					visits: [],
				};
				pool.assignments.push(assignment);
			}
			if (!assignment) return { pool, value: false };
			const visitId = visit?.visit_id ?? 'api';
			const currentVisit = assignment.visits.find((item) => item.visit_id === visitId);
			if (!currentVisit && !legacyVisit) return { pool, value: false };
			// Skip fresh visits; due renewals are acknowledged only after the batch commits.
			const persistInterval = Math.min(
				APP_PRESENCE_PERSIST_INTERVAL_MS,
				this.policy.userLeaseMs / 2,
			);
			if (
				!currentVisit ||
				currentVisit.expires_at - now <= this.policy.userLeaseMs - persistInterval
			)
				renewAppVisit(assignment, visitId, now + this.policy.userLeaseMs);
			delete member.idle_since;
			return { pool, value: true };
		};
		const known = await this.store.readWithEtag(projectId, notebookId);
		const original = known?.value ?? emptyAppPool();
		const result = update(structuredClone(original));
		if (JSON.stringify(result.pool) === JSON.stringify(original)) return result.value;
		try {
			return await this.store.mutateBatched(
				projectId,
				notebookId,
				update,
				known,
				this.policy.heartbeatBatchMs ?? 1_000,
				true,
			);
		} catch (error) {
			if (error instanceof ConflictError && error.cause instanceof PreconditionFailedError)
				throw new UnavailableError('App presence is busy. Retry shortly.', { cause: error });
			throw error;
		}
	}

	async leave(
		projectId: ProjectId,
		notebookId: NotebookId,
		userId: UserId,
		sessionId: SessionId,
		visit: AppVisit,
	): Promise<void> {
		await this.store.mutate(projectId, notebookId, (pool) => {
			const now = this.now();
			expireAppPresence(pool, now);
			const assignment = this.findPresenceAssignment(pool, userId, sessionId, visit);
			if (assignment?.visits.some((item) => item.visit_id === visit.visit_id)) {
				assignment.visits = assignment.visits.filter((item) => item.visit_id !== visit.visit_id);
				if (assignment.visits.length === 0)
					assignment.grace_until = now + this.policy.reconnectGraceMs;
			}
			return { pool, value: undefined };
		});
	}

	async canAccess(
		projectId: ProjectId,
		notebookId: NotebookId,
		userId: UserId,
		sessionId: SessionId,
		legacy = false,
	): Promise<boolean> {
		return (await this.view(projectId, notebookId)).canAccess(userId, sessionId, legacy);
	}

	private findPresenceAssignment(
		pool: AppPool,
		userId: UserId,
		sessionId: SessionId,
		visit?: AppVisit,
	) {
		return pool.assignments.find(
			(item) =>
				item.user_id === userId &&
				item.session_id === sessionId &&
				item.visit_id === (visit?.visit_id ?? 'api') &&
				(!visit || item.generation === visit.generation),
		);
	}

	async inspect(projectId: ProjectId, notebookId: NotebookId) {
		return [...(await this.view(projectId, notebookId)).members.values()];
	}

	async view(projectId: ProjectId, notebookId: NotebookId) {
		const pool = await this.store.read(projectId, notebookId);
		if (pool) expireAppPresence(pool, this.now());
		const assignments = new Map<UserId, Set<SessionId>>();
		const counts = appOccupancyBySession(pool ?? { assignments: [] });
		for (const assignment of pool?.assignments ?? []) {
			const sessions = assignments.get(assignment.user_id) ?? new Set<SessionId>();
			sessions.add(assignment.session_id);
			assignments.set(assignment.user_id, sessions);
		}
		const members = new Map(
			pool?.members.map((member) => [
				member.session_id,
				{
					session_id: member.session_id,
					state: member.state,
					users: counts.get(member.session_id) ?? 0,
					max_users: this.policy.maxVisitsPerSession ?? null,
				},
			]),
		);
		const legacyMembers = new Set(
			pool?.members
				.filter((member) => member.legacy && member.state !== 'retiring')
				.map((member) => member.session_id),
		);
		return {
			members,
			activeAssignmentGenerations: (userId: UserId, sessionId: SessionId) =>
				pool?.assignments
					.filter(
						(item) =>
							item.user_id === userId &&
							item.session_id === sessionId &&
							item.visits.some((visit) => visit.expires_at > this.now()),
					)
					.map((item) => item.generation) ?? [],
			canAccess: (userId: UserId, sessionId: SessionId, legacy = false) =>
				pool
					? pool.deleted_at === undefined &&
						(legacyMembers.has(sessionId) ||
							assignments.get(userId)?.has(sessionId) === true ||
							(legacy && !members.has(sessionId)))
					: legacy,
		};
	}

	private async observePool(
		projectId: ProjectId,
		notebookId: NotebookId,
		observedSessions?: readonly Session[],
	) {
		const known = await this.store.readWithEtag(projectId, notebookId);
		const pool = known?.value ?? emptyAppPool();
		const absent = new Set<SessionId>();
		// Only an empty pool needs discovery of sessions from legacy writers.
		const candidates =
			observedSessions ??
			(pool.members.length === 0 && pool.assignments.length === 0 && pool.deleted_at === undefined
				? await this.sessions.listActiveByProject(projectId)
				: await mapWithConcurrency(pool.members, BUCKET_SCAN_CONCURRENCY, async (member) => {
						try {
							return await this.sessions.getSession(projectId, member.session_id);
						} catch (error) {
							if (!(error instanceof NotFoundError)) throw error;
							// A starting reservation may publish its session before a CAS retry.
							if (member.state !== 'starting') absent.add(member.session_id);
							return null;
						}
					}));
		const sessions = candidates.filter(
			(session): session is Session =>
				!!session &&
				session.project_id === projectId &&
				session.notebook_id === notebookId &&
				sessionMode(session) === 'app',
		);
		return { known, sessions, absent };
	}

	private reconcileMembers(
		pool: AppPool,
		{ sessions, absent }: { sessions: readonly Session[]; absent: ReadonlySet<SessionId> },
	) {
		for (const member of pool.members) {
			const missing = member.state !== 'starting' && absent.has(member.session_id);
			const expired = member.state === 'starting' && member.operation_expires_at <= this.now();
			if (missing || expired) member.state = 'retiring';
		}
		for (const session of sessions) {
			const member = pool.members.find((item) => item.session_id === session.session_id);
			if (member) {
				if (
					isTerminal(session.status) ||
					session.status === 'terminating' ||
					isPastAuthorizationDeadline(session, this.now())
				)
					member.state = 'retiring';
			} else if (
				(session.status === 'running' || session.status === 'starting') &&
				session.sandbox_id &&
				!session.app_pool
			) {
				pool.members.push({
					session_id: session.session_id,
					sandbox_id: session.sandbox_id,
					user_id: session.user_id,
					source_version_id: session.source_version_id,
					state: pool.deleted_at === undefined ? 'draining' : 'retiring',
					legacy: true,
					created_at: Date.parse(session.started_at),
					operation_token: 'legacy',
					operation_expires_at: 0,
				});
			}
		}
		expireAppPresence(pool, this.now());
	}

	async synchronize(
		projectId: ProjectId,
		notebookId: NotebookId,
		observedSessions?: readonly Session[],
	): Promise<AppPool> {
		const { known, ...observations } = await this.observePool(
			projectId,
			notebookId,
			observedSessions,
		);
		return this.store.mutate(
			projectId,
			notebookId,
			(pool) => {
				this.reconcileMembers(pool, observations);
				return { pool, value: pool };
			},
			known,
		);
	}

	async reconcile(
		projectId: ProjectId,
		notebookId: NotebookId,
		effects: {
			probe: (member: AppPoolMember) => Promise<number | null>;
			retire: (member: AppPoolMember, session: Session | null) => Promise<boolean>;
		},
	): Promise<void> {
		const snapshot = await this.synchronize(projectId, notebookId);
		let changed = false;
		for (const candidate of snapshot.members) {
			try {
				const now = this.now();
				const decision = routeAppRetirement(snapshot, candidate, this.policy, now);
				if (decision === 'retain') continue;
				if (decision === 'probe' && (await effects.probe(candidate)) !== 0) continue;
				const retire = await this.store.mutate(projectId, notebookId, (pool) => {
					expireAppPresence(pool, this.now());
					const member = pool.members.find((item) => item.session_id === candidate.session_id);
					if (!member) return { pool, value: false };
					if (routeAppRetirement(pool, member, this.policy, this.now()) === 'retain')
						return { pool, value: false };
					member.state = 'retiring';
					expireAppPresence(pool, this.now());
					return { pool, value: true };
				});
				if (!retire) continue;
				changed = true;
				let session: Session | null;
				try {
					session = await this.sessions.getSession(projectId, candidate.session_id);
				} catch (error) {
					if (error instanceof NotFoundError) session = null;
					else throw error;
				}
				if (await effects.retire(candidate, session)) {
					await this.store.mutate(projectId, notebookId, (pool) => {
						pool.members = pool.members.filter(
							(member) => member.session_id !== candidate.session_id,
						);
						expireAppPresence(pool, this.now());
						return { pool, value: undefined };
					});
					this.metrics.increment('app_pool.drained');
					logEvent({
						level: 'info',
						event: 'app_pool_drained',
						project_id: projectId,
						notebook_id: notebookId,
						session_id: candidate.session_id,
					});
				}
			} catch (error) {
				logOperationalError(
					'app_pool_cleanup_failed',
					{
						operation: 'app_pool.reconcile',
						project_id: projectId,
						notebook_id: notebookId,
						session_id: candidate.session_id,
					},
					error,
				);
			}
		}

		const pool = changed ? await this.store.read(projectId, notebookId) : snapshot;
		// Object IDs would make one never-evicted series per notebook; the sweep aggregates.
		this.metrics.gauge('app_pool.visits', pool?.assignments.length ?? 0);
	}
}
