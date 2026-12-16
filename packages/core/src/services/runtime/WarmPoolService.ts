import type { NotebookBridgeRuntime } from '../../ports/notebookBridge';
import { notebookBridgePaths } from './notebookBridgePaths';
import { shellQuote } from './shell';
import { withDeadline } from '../../async';
import { forEachWithConcurrency, mapWithConcurrency } from '../../concurrency';
import { ConflictError, NotFoundError } from '../../errors';
import { createSandboxId } from '../../ids';
import { logOperationalError } from '../../operationalLog';
import { trace } from '@opentelemetry/api';
import { logEvent } from '../../logs';
import { gpuDevices, ProvisionAttempt } from './lifecycleMetrics';
import { noopMetrics } from '../../ports/metrics';
import type { Metrics } from '../../ports/metrics';
import { sameComputeResources } from '../../ports/sandbox';
import type {
	ComputeResources,
	ConnectSandboxOptions,
	SandboxInstance,
	SandboxProvider,
} from '../../ports/sandbox';
import type { SessionService } from './SessionService';
import type { AppPoolStore } from './AppPoolStore';
import { getOrCreateWarmPool, WarmPoolMemberSchema } from './WarmPoolStore';
import type { WarmPoolStore, WarmPoolMember } from './WarmPoolStore';

export const WARM_POOL_MAX_IDLE_MS = 6 * 60 * 60_000;
const LEGACY_WARM_POOL_MAX_IDLE_MS = 30 * 60_000;
const CLAIM_TIMEOUT_MS = 60_000;
const CLAIM_RECONNECT_TIMEOUT_MS = 2_000;
const HEALTH_RECONNECT_TIMEOUT_MS = 5_000;
const REPLACEMENT_CLEANUP_MS = 250;
const PROBE_TIMEOUT_MS = 2_000;
const HEALTH_INTERVAL_MS = 5 * 60_000;
// Other replicas cannot see the in-memory retry delay, so retire members that keep failing.
const MAX_HEALTH_FAILURES = 2;
const MAX_CONCURRENT_CREATIONS = 2;

export interface WarmPoolProfile {
	size?: number;
	key: string;
	name?: string;
	image?: string;
	resources: ComputeResources;
}
export interface WarmPoolConfig {
	preconnect?: boolean;
	enabled: boolean;
	size: number;
	profiles: readonly WarmPoolProfile[];
	creationTimeoutMs: number;
	minimumRemainingMs: number;
	providerLifetimeMs?: number;
}
export interface WarmPoolClaim {
	member: WarmPoolMember;
	profile?: string;
	sandbox: SandboxInstance;
}
export class WarmPoolClaimExpiredError extends ConflictError {
	constructor() {
		super('The warm sandbox claim expired. Retry shortly.');
		this.name = 'WarmPoolClaimExpiredError';
	}
}
class WarmPoolReadinessError extends Error {
	constructor(
		readonly reason:
			| 'reconnect_timeout'
			| 'reconnect_failed'
			| 'command_timeout'
			| 'command_transport_failed'
			| 'command_failed',
		cause?: unknown,
	) {
		super(`Warm sandbox readiness failed: ${reason}`, { cause });
		this.name = 'WarmPoolReadinessError';
	}
}

interface ClaimRequest {
	resources?: ComputeResources;
	profile?: string;
	image?: string;
	userHome?: unknown;
	restoreSnapshotId?: string;
	destination: NonNullable<WarmPoolMember['destination']>;
}

function countsTowardTarget(member: WarmPoolMember): boolean {
	return member.state === 'ready' || member.state === 'creating';
}

export class WarmPoolService {
	private lastCapacityLogAt = -Infinity;
	private nextProfile = 0;
	private readonly healthRetryAt = new Map<string, number>();
	constructor(
		readonly store: WarmPoolStore,
		private readonly compute: SandboxProvider,
		private readonly sessions: Pick<SessionService, 'getSession' | 'markSandboxReclaimed'>,
		readonly config: WarmPoolConfig,
		private readonly metrics: Metrics = noopMetrics,
		private readonly now: () => number = Date.now,
		private readonly appPools?: Pick<AppPoolStore, 'read'>,
		private readonly notebookBridge?: NotebookBridgeRuntime,
	) {}

	targetSize(profile: WarmPoolProfile): number {
		return this.config.enabled ? (profile.size ?? this.config.size) : 0;
	}

	async reserve(request: ClaimRequest): Promise<WarmPoolClaim | undefined> {
		if (!this.config.enabled) return;
		const started = this.now();
		const profile = this.config.profiles.find(
			(item) =>
				this.targetSize(item) > 0 &&
				item.name === request.profile &&
				item.image === request.image &&
				(!request.resources || sameComputeResources(item.resources, request.resources)),
		);
		const bypass = request.userHome
			? 'user_home'
			: request.restoreSnapshotId
				? 'snapshot'
				: !profile
					? 'profile_or_image'
					: undefined;
		if (bypass || !this.compute.connectExisting) {
			this.metrics.increment('warm_pool.bypass', 1, { reason: bypass ?? 'unsupported' });
			return;
		}
		let claimed: WarmPoolMember | undefined;
		try {
			claimed = await this.store.mutate((record) => {
				const member = record.pools
					.find((pool) => pool.key === profile!.key)
					?.members.find((item) => item.state === 'ready' && item.ready_until > this.now());
				if (!member) return;
				member.state = 'claimed';
				member.token = crypto.randomUUID();
				member.operation_until = this.now() + CLAIM_TIMEOUT_MS;
				member.destination = request.destination;
				return member;
			});
			if (claimed) {
				const sandbox = this.connect(claimed, profile);
				return { member: claimed, sandbox, profile: profile!.name };
			}
		} catch (error) {
			this.report('claim_failed', error, {
				...(claimed ? { sandbox_id: claimed.sandbox_id } : {}),
				elapsed_ms: this.now() - started,
			});
			if (claimed)
				await this.retire(claimed).catch((cause: unknown) => this.report('retire_failed', cause));
		} finally {
			this.metrics.histogram?.('warm_pool.claim_ms', this.now() - started);
		}
		this.metrics.increment('warm_pool.miss');
	}

	async probe(claim: WarmPoolClaim): Promise<void> {
		const started = this.now();
		try {
			await this.reconnectAndProbe(claim.sandbox, CLAIM_RECONNECT_TIMEOUT_MS);
			if (this.isExpired(claim.member)) throw new WarmPoolClaimExpiredError();
			this.clearClaimDiagnostics(claim.sandbox);
			this.metrics.increment('warm_pool.hit', 1, { profile: claim.profile ?? 'default' });
		} catch (error) {
			this.report('claim_failed', error, {
				sandbox_id: claim.member.sandbox_id,
				elapsed_ms: this.now() - started,
			});
			await this.retire(claim.member).catch((cause: unknown) =>
				this.report('retire_failed', cause),
			);
			this.metrics.increment('warm_pool.miss');
			throw error;
		}
	}

	async handoff(claim: WarmPoolClaim): Promise<void> {
		const destination = claim.member.destination!;
		// The probe can outlive a stop or sandbox replacement after session publication.
		const session = await this.sessions.getSession(destination.project_id, destination.session_id);
		if (
			session.session_id !== destination.session_id ||
			session.project_id !== destination.project_id ||
			session.notebook_id !== destination.notebook_id ||
			session.sandbox_id !== claim.member.sandbox_id ||
			session.status !== 'starting'
		) {
			throw new ConflictError('The warm sandbox session is no longer starting');
		}
		const assigned = await this.store.updateMember(claim.member, 'claimed', (member) => {
			if (this.isExpired(member)) return false;
			member.assigned = true;
		});
		if (!assigned) throw new WarmPoolClaimExpiredError();
		const binding = { session_id: session.session_id, sandbox_id: claim.member.sandbox_id };
		logEvent({ event: 'warm_pool_bound', ...binding });
		trace.getActiveSpan()?.addEvent('warm_pool_bound', binding);
	}

	async releaseUnused(claim: WarmPoolClaim): Promise<boolean> {
		return this.store.updateMember(claim.member, 'claimed', (member) => {
			if (member.assigned || this.isExpired(member)) return false;
			member.state = 'ready';
			member.token = crypto.randomUUID();
			delete member.destination;
		});
	}

	async retireForReplacement(claim: WarmPoolClaim): Promise<void> {
		const { member } = claim;
		// A failed probe may already have retired the member. Only a durable
		// retirement lets the session transfer cleanup responsibility to maintenance.
		if (!(await this.retire(member))) {
			const current = await this.store.getMember(member.sandbox_id);
			if (!current) return;
			if (current.token !== member.token || current.state !== 'retiring')
				throw new ConflictError('The warm sandbox claim changed before replacement');
		}
		try {
			await this.cleanup(member, undefined, REPLACEMENT_CLEANUP_MS);
		} catch (error) {
			this.report('cleanup_failed', error, { sandbox_id: member.sandbox_id });
		}
	}

	async abandon(claim: WarmPoolClaim): Promise<void> {
		await this.retire(claim.member, true);
		await this.cleanup(claim.member);
	}

	async sweep(): Promise<void> {
		const desired = new Map(
			this.config.profiles.map((profile) => [profile.key, this.targetSize(profile)] as const),
		);
		const snapshot = await this.store.mutate((record) => {
			for (const pool of record.pools) {
				const target = desired.get(pool.key) ?? 0;
				let excess = pool.members.filter(countsTowardTarget).length - target;
				for (const member of pool.members) {
					if (excess > 0 && countsTowardTarget(member)) {
						member.state = 'retiring';
						excess--;
					} else if (
						target > 0 &&
						member.state === 'ready' &&
						member.ready_until === member.created_at + LEGACY_WARM_POOL_MAX_IDLE_MS
					) {
						member.ready_until = Math.max(member.ready_until, this.readyUntil(member.created_at));
					}
				}
			}
			return record;
		});
		const assigned: WarmPoolMember[] = [];
		let changed = false;
		for (const pool of snapshot.pools) {
			for (const member of pool.members) {
				try {
					if (member.state !== 'ready') changed = true;
					if (member.state === 'claimed') {
						if (member.assigned) {
							assigned.push(member);
							continue;
						}
						const destination = member.destination!;
						const session = await this.claimSession(member);
						if (session?.sandbox_id === member.sandbox_id) {
							// A visible session owns teardown, even when the publisher died before handoff.
							if (!session.sandbox_reclaimed_at) continue;
							// Its releaser may still return an unassigned sandbox until the claim expires.
							if (member.operation_until > this.now()) continue;
							await this.retire(member);
							await this.cleanup(member);
							continue;
						}
						const app = await this.appPools?.read(destination.project_id, destination.notebook_id);
						if (
							app?.members.some(
								(reservation) =>
									reservation.sandbox_id === member.sandbox_id &&
									reservation.session_id === destination.session_id &&
									reservation.state === 'starting' &&
									reservation.operation_expires_at > this.now(),
							)
						)
							continue;
						if (member.operation_until > this.now()) continue;
						await this.retire(member);
					} else if (member.state === 'creating') {
						if (member.operation_until > this.now()) continue;
						await this.retire(member);
					} else if (member.state === 'ready') {
						if (!desired.get(pool.key) || member.ready_until <= this.now()) {
							changed = true;
							await this.retire(member);
						} else if (
							this.now() - member.checked_at >= HEALTH_INTERVAL_MS &&
							this.now() >= (this.healthRetryAt.get(member.sandbox_id) ?? 0)
						) {
							changed = true;
							try {
								let sandbox: SandboxInstance;
								try {
									sandbox = this.connect(member);
								} catch (error) {
									throw new WarmPoolReadinessError('reconnect_failed', error);
								}
								await this.reconnectAndProbe(sandbox, HEALTH_RECONNECT_TIMEOUT_MS);
								const reference = this.readReference(sandbox);
								await this.store.updateMember(member, 'ready', (current) => {
									current.checked_at = this.now();
									delete current.health_failures;
									if (reference !== undefined) current.reconnect_reference = reference;
								});
								continue;
							} catch (error) {
								this.report('health_failed', error, { sandbox_id: member.sandbox_id });
								const cause = error instanceof WarmPoolReadinessError ? error.cause : error;
								if (
									error instanceof WarmPoolReadinessError &&
									error.reason !== 'command_failed' &&
									!(cause instanceof NotFoundError)
								) {
									let retiring = false;
									await this.store.updateMember(member, 'ready', (current) => {
										current.health_failures = (current.health_failures ?? 0) + 1;
										if (current.health_failures >= MAX_HEALTH_FAILURES) current.state = 'retiring';
										retiring = current.state === 'retiring';
									});
									if (!retiring) {
										this.healthRetryAt.set(member.sandbox_id, this.now() + HEALTH_INTERVAL_MS);
										continue;
									}
								} else await this.retire(member);
							}
						} else continue;
					}
					await this.cleanup(member);
				} catch (error) {
					this.report('cleanup_failed', error);
				}
			}
		}
		await this.pruneAssigned(assigned);
		const needsFill =
			this.config.enabled &&
			(changed ||
				this.config.profiles.some((profile) => {
					const pool = snapshot.pools.find((item) => item.key === profile.key);
					return (
						(!pool || pool.retry_at <= this.now()) &&
						(pool?.members.filter(countsTowardTarget).length ?? 0) < this.targetSize(profile)
					);
				}));
		if (needsFill) {
			changed = true;
			const reservations = await this.reserveCreations();
			await mapWithConcurrency(
				reservations,
				MAX_CONCURRENT_CREATIONS,
				({ profile, member, retry }) => this.fill(profile, member, retry),
			);
		}
		const current = changed ? await this.store.read() : snapshot;
		const retained = new Set<string>(
			current.pools.flatMap((pool) => pool.members.map((member) => member.sandbox_id)),
		);
		for (const id of this.healthRetryAt.keys())
			if (!retained.has(id)) this.healthRetryAt.delete(id);
		if (this.now() - this.lastCapacityLogAt >= 60_000) {
			this.lastCapacityLogAt = this.now();
			for (const profile of this.config.profiles) {
				const members = current.pools.find((pool) => pool.key === profile.key)?.members ?? [];
				if (!this.config.enabled && members.length === 0) continue;
				logEvent({
					event: 'warm_pool_capacity',
					profile: profile.name ?? 'default',
					image: profile.image,
					ready: members.filter((member) => member.state === 'ready').length,
					creating: members.filter((member) => member.state === 'creating').length,
					target: this.targetSize(profile),
				});
			}
		}
		for (const state of ['ready', 'creating'] as const) {
			const devices = this.config.profiles.reduce((sum, profile) => {
				const pool = current.pools.find((item) => item.key === profile.key);
				return (
					sum +
					gpuDevices(profile.resources?.gpu) *
						(pool?.members.filter((member) => member.state === state).length ?? 0)
				);
			}, 0);
			this.metrics.gauge('warm_pool.gpu_allocated', devices, { state });
			this.metrics.gauge(
				`warm_pool.${state}`,
				current.pools.flatMap((pool) => pool.members).filter((member) => member.state === state)
					.length,
			);
		}
	}

	private async claimSession(member: WarmPoolMember) {
		const { project_id, session_id } = member.destination!;
		try {
			return await this.sessions.getSession(project_id, session_id);
		} catch (error) {
			if (!(error instanceof NotFoundError)) throw error;
		}
	}

	private async pruneAssigned(assigned: WarmPoolMember[]) {
		// Assigned claims remain in the pool record for the entire session lifetime.
		const reclaimed = new Map<string, string>();
		await forEachWithConcurrency(assigned, 4, async (member) => {
			try {
				const session = await this.claimSession(member);
				// Assignment follows publication. Retention only removes reclaimed sessions.
				if (!session || (session.sandbox_id === member.sandbox_id && session.sandbox_reclaimed_at))
					reclaimed.set(member.sandbox_id, member.token);
			} catch (error) {
				this.report('cleanup_failed', error);
			}
		});
		if (reclaimed.size === 0) return;
		await this.store
			.mutate((record) => {
				for (const pool of record.pools) {
					pool.members = pool.members.filter(
						(member) =>
							member.state !== 'claimed' ||
							!member.assigned ||
							reclaimed.get(member.sandbox_id) !== member.token,
					);
				}
			})
			.catch((error: unknown) => this.report('cleanup_failed', error));
	}

	private async reserveCreations() {
		const { profiles } = this.config;
		const start = this.nextProfile;
		const result = await this.store.mutate((record) => {
			const reservations: { profile: WarmPoolProfile; member: WarmPoolMember; retry: boolean }[] =
				[];
			// A previous maintenance owner may still be booting its reservations.
			let remaining = MAX_CONCURRENT_CREATIONS;
			for (const pool of record.pools) {
				remaining -= pool.members.filter((member) => member.state === 'creating').length;
			}
			let next = start;
			let skipped = 0;
			while (remaining > 0 && skipped < profiles.length) {
				const profile = profiles[next];
				skipped++;
				next = (next + 1) % profiles.length;
				const target = this.targetSize(profile);
				if (!target) continue;
				const pool = getOrCreateWarmPool(record, profile.key);
				if (pool.retry_at > this.now() || pool.members.filter(countsTowardTarget).length >= target)
					continue;
				skipped = 0;
				remaining--;
				const now = this.now();
				const member: WarmPoolMember = {
					sandbox_id: createSandboxId(),
					state: 'creating',
					token: crypto.randomUUID(),
					created_at: now,
					checked_at: 0,
					assigned: false,
					operation_until: now + this.config.creationTimeoutMs,
					ready_until: this.readyUntil(now),
				};
				pool.members.push(member);
				reservations.push({ profile, member, retry: pool.failures > 0 });
			}
			return { reservations, next };
		});
		// Advance only after the reservation CAS succeeds.
		this.nextProfile = result.next;
		return result.reservations;
	}

	private readyUntil(createdAt: number): number {
		return (
			createdAt +
			Math.min(
				WARM_POOL_MAX_IDLE_MS,
				this.config.providerLifetimeMs === undefined
					? Infinity
					: this.config.providerLifetimeMs - this.config.minimumRemainingMs,
			)
		);
	}

	private async fill(
		profile: WarmPoolProfile,
		member: WarmPoolMember,
		retry: boolean,
	): Promise<void> {
		const attempt = new ProvisionAttempt(this.metrics, {
			source: 'pool',
			path: 'cold',
			gpu: !!profile.resources?.gpu,
			attempt: retry ? 'retry' : 'first',
		});
		let abandoned = false;
		let booted = false;
		let sandbox: SandboxInstance | undefined;
		try {
			sandbox = this.compute.create(member.sandbox_id, {
				image: profile.image,
				resources: profile.resources,
				computeProfile: profile.name,
				reuse: false,
			});
			const instance = sandbox;
			const boot = (async () => {
				try {
					await instance.ready?.();
					// The first exec to a pod on a newly joined node can take seconds to open its stream.
					const remainingMs = member.operation_until - this.now();
					if (abandoned || remainingMs <= 0) return;
					await this.probeCommand(instance, remainingMs);
					if (this.notebookBridge && !abandoned && !this.isExpired(member)) {
						const { directory, launcher } = notebookBridgePaths(
							member.sandbox_id,
							this.notebookBridge.launcher,
						);
						try {
							await withDeadline(
								instance.writeFiles(
									this.notebookBridge.files.map(({ name, content }) => ({
										path: `${directory}/${name}`,
										content,
									})),
								),
								{
									timeoutMs: 10_000,
									timeoutError: () => new Error('Bridge preparation timed out'),
								},
							);
							if (abandoned || this.isExpired(member)) return;
							const processLauncher = instance.resolveProcessPath?.(launcher) ?? launcher;
							const result = await instance.exec(
								`python ${shellQuote(processLauncher)} --install-only`,
								{
									timeout: 10_000,
									maxOutputBytes: 4096,
								},
							);
							if (!result.success) throw new Error('Notebook bridge preinstallation failed');
						} catch (error) {
							// The kernel launcher retries optional bridge installation.
							this.report('bridge_install_failed', error, { sandbox_id: member.sandbox_id });
						}
					}
				} finally {
					// A provider create may finish after our local deadline; reclaim its late result.
					if (abandoned)
						await this.reclaimCreation(profile, member, instance).catch((error: unknown) =>
							this.report('cleanup_failed', error),
						);
				}
			})();
			await withDeadline(boot, {
				timeoutMs: this.config.creationTimeoutMs,
				timeoutError: () => new Error('Warm sandbox creation timed out'),
			});
			attempt.finish('none');
			booted = true;
			const reference = this.readReference(instance);
			const published = await this.store.updateMember(member, 'creating', (current) => {
				if (this.isExpired(current)) return false;
				current.state = 'ready';
				current.checked_at = this.now();
				if (reference !== undefined) current.reconnect_reference = reference;
				// Readiness bounds provider creation from above; later health checks cannot extend it.
				if (this.config.providerLifetimeMs !== undefined) {
					current.sandbox_deadline_at = current.checked_at + this.config.providerLifetimeMs;
				}
			});
			if (!published) {
				this.metrics.increment('warm_pool.creation_discarded');
				await this.reclaimCreation(profile, member, sandbox).catch((error: unknown) =>
					this.report('cleanup_failed', error),
				);
				return;
			}
			await this.store.mutate((record) => {
				const pool = getOrCreateWarmPool(record, profile.key);
				pool.failures = 0;
				pool.retry_at = 0;
			});
			this.metrics.increment('warm_pool.created');
		} catch (error) {
			abandoned = true;
			attempt.finish('provider', error);
			this.report(booted ? 'publish_failed' : 'create_failed', error);
			if (!booted) {
				await this.store
					.mutate((record) => {
						const pool = getOrCreateWarmPool(record, profile.key);
						pool.failures = Math.min(pool.failures + 1, 10);
						pool.retry_at = this.now() + Math.min(300_000, 5_000 * 2 ** (pool.failures - 1));
					})
					.catch((cause: unknown) => this.report('backoff_failed', cause));
			}
			await this.reclaimCreation(profile, member, sandbox).catch((cause: unknown) =>
				this.report('cleanup_failed', cause),
			);
		}
	}

	private async reclaimCreation(
		profile: WarmPoolProfile,
		member: WarmPoolMember,
		sandbox?: SandboxInstance,
	): Promise<void> {
		await this.store.mutate((record) => {
			const pool = getOrCreateWarmPool(record, profile.key);
			const current = pool.members.find((item) => item.sandbox_id === member.sandbox_id);
			if (!current) pool.members.push({ ...member, state: 'retiring' });
			else if (current.token === member.token && current.state !== 'claimed')
				current.state = 'retiring';
		});
		await this.cleanup(member, sandbox);
	}

	private connect(member: WarmPoolMember, options?: ConnectSandboxOptions): SandboxInstance {
		const reference = member.reconnect_reference;
		return this.compute.connectExisting!(member.sandbox_id, {
			...options,
			...(reference === undefined ? {} : { reconnectReference: reference }),
		});
	}

	private readReference(sandbox: SandboxInstance): string | undefined {
		return WarmPoolMemberSchema.shape.reconnect_reference.parse(sandbox.reconnectReference);
	}

	private isExpired(member: WarmPoolMember): boolean {
		return this.now() >= Math.min(member.operation_until, member.ready_until);
	}

	private async reconnectAndProbe(sandbox: SandboxInstance, timeoutMs: number): Promise<void> {
		// Lazy adapters resolve discovery and transport before the command probe's budget starts.
		await withDeadline(
			async () => {
				try {
					await sandbox.ready?.();
				} catch (error) {
					throw new WarmPoolReadinessError('reconnect_failed', error);
				}
			},
			{
				timeoutMs,
				timeoutError: () => new WarmPoolReadinessError('reconnect_timeout'),
			},
		);
		await this.probeCommand(sandbox);
	}

	private clearClaimDiagnostics(sandbox: SandboxInstance): void {
		for (const diagnostic of ['drainTimings', 'drainCounters'] as const) {
			try {
				sandbox[diagnostic]?.();
			} catch (error) {
				logOperationalError(
					'warm_pool_diagnostics_failed',
					{ operation: 'warm_pool.claim', diagnostic },
					error,
				);
			}
		}
	}

	private async probeCommand(
		sandbox: SandboxInstance,
		timeoutMs = PROBE_TIMEOUT_MS,
	): Promise<void> {
		await withDeadline(
			async () => {
				const result = await sandbox
					.exec('true', { timeout: timeoutMs })
					.catch((error: unknown) => {
						throw new WarmPoolReadinessError('command_transport_failed', error);
					});
				if (!result.success) throw new WarmPoolReadinessError('command_failed');
			},
			{
				timeoutMs,
				timeoutError: () => new WarmPoolReadinessError('command_timeout'),
			},
		);
	}

	private retire(member: WarmPoolMember, abandonAssigned = false): Promise<boolean> {
		return this.store.updateMember(member, member.state, (current) => {
			if (current.assigned && !abandonAssigned) return false;
			current.state = 'retiring';
		});
	}

	private async cleanup(
		member: WarmPoolMember,
		sandbox?: SandboxInstance,
		timeoutMs = 60_000,
	): Promise<void> {
		// Re-read: a health check or old sweep must not delete a concurrently claimed member.
		const current = await this.store.getMember(member.sandbox_id);
		if (current?.state !== 'retiring' || current.token !== member.token) return;
		const target = sandbox ?? this.compute.create(member.sandbox_id);
		await withDeadline(
			async (signal) => {
				await target.destroy();
				signal.throwIfAborted();
				if (target.isAbsent && !(await target.isAbsent()))
					throw new Error('Warm sandbox deletion is still pending');
			},
			{ timeoutMs, timeoutError: () => new Error('Warm sandbox cleanup pending') },
		);
		if (current.destination) {
			const { project_id, session_id } = current.destination;
			try {
				const session = await this.sessions.getSession(project_id, session_id);
				if (session.sandbox_id === current.sandbox_id && !session.sandbox_reclaimed_at) {
					await this.sessions.markSandboxReclaimed(
						project_id,
						session_id,
						new Date(this.now()).toISOString(),
						current.sandbox_id,
					);
				}
			} catch (error) {
				if (!(error instanceof NotFoundError)) throw error;
			}
		}
		await this.store.removeMember(current);
	}

	private report(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
		this.metrics.increment(`warm_pool.${event}`);
		const readiness = error instanceof WarmPoolReadinessError ? error : undefined;
		logOperationalError(
			`warm_pool_${event}`,
			{
				operation: `warm_pool.${event}`,
				...fields,
				...(readiness ? { readiness_reason: readiness.reason } : {}),
			},
			readiness?.cause !== undefined ? readiness.cause : error,
		);
	}
}
