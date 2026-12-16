import { SANDBOX_STARTUP_PHASES, SESSION_MODES } from '../../constants';
import type { SandboxStartupPhase } from '../../constants';
import { PythonEnvironmentSetupError, ResourceExhaustedError } from '../../errors';
import type { Metrics } from '../../ports/metrics';
import type { Session } from '../../schema';
import { PRESENT_STATUSES, sessionMode } from './sessionState';

export function startupFailure(failure: unknown) {
	let error = failure;
	for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
		if (error.name === 'AbortError') return 'cancelled';
		// Kernel startup wraps provider timeouts in a step-specific error.
		if (
			error.name === 'TimeoutError' ||
			/timed out|startup timeout|deadline exceeded/i.test(error.message)
		)
			return 'timeout';
		error = error.cause;
	}
	return 'failure';
}

export class ProvisionAttempt {
	private readonly started = performance.now();
	private phaseStarted = this.started;
	private phase: SandboxStartupPhase = 'allocating';
	private finished = false;
	constructor(
		private readonly metrics: Metrics | undefined,
		private readonly tags: {
			source: 'user' | 'pool';
			path: 'cold' | 'warm';
			attempt: 'first' | 'retry';
			gpu: boolean;
		},
	) {}
	progress(phase: SandboxStartupPhase) {
		if (this.finished || !SANDBOX_STARTUP_PHASES.includes(phase) || phase === this.phase) return;
		this.recordPhase('success');
		this.phase = phase;
	}
	private recordPhase(outcome: string) {
		const now = performance.now();
		try {
			this.metrics?.histogram?.('sandbox.startup_phase_seconds', (now - this.phaseStarted) / 1000, {
				...this.tags,
				phase: this.phase,
				outcome,
			});
		} catch {}
		this.phaseStarted = now;
	}
	finish(cause: 'none' | 'provider' | 'probe' | 'claim_expired' | 'admission', error?: unknown) {
		if (this.finished) return;
		this.finished = true;
		const outcome = cause === 'none' ? 'success' : startupFailure(error);
		const tags = {
			...this.tags,
			outcome,
			phase: cause === 'none' ? 'none' : this.phase,
			cause:
				outcome === 'timeout' || outcome === 'cancelled'
					? outcome
					: error instanceof ResourceExhaustedError
						? 'capacity'
						: error instanceof PythonEnvironmentSetupError
							? 'setup'
							: cause,
		};
		this.recordPhase(outcome);
		try {
			this.metrics?.increment('sandbox.provision', 1, tags);
			this.metrics?.histogram?.(
				'sandbox.provision_seconds',
				(performance.now() - this.started) / 1000,
				tags,
			);
		} catch {}
	}
}

export function recordStop(
	metrics: Metrics | undefined,
	session: Session,
	reason: 'provider_loss' | 'user' | 'replacement' | 'idle' | 'lifetime' | 'security' | 'reconcile',
	outcome: 'lost' | 'forced' | 'saved' | 'discarded' | 'retained' | 'uncertain',
) {
	const tags = { mode: sessionMode(session), reason, outcome };
	try {
		metrics?.increment('sessions.stop', 1, tags);
		if (outcome !== 'retained' && outcome !== 'uncertain')
			metrics?.histogram?.(
				'sessions.age_at_stop_seconds',
				Math.max(0, Date.now() - Date.parse(session.started_at)) / 1000,
				tags,
			);
	} catch {}
}

export function gpuDevices(gpu?: string) {
	if (!gpu) return 0;
	return Number(/:(\d+)$/.exec(gpu)?.[1] ?? 1);
}

// Publish zeroes too. Both cumulative exporters retain the last value of a series.
export class SessionCapacity {
	private readonly counts = new Map<string, number>();
	add(session: Session, state: Session['status'] | 'unreclaimed') {
		const devices = gpuDevices(session.compute_resources?.gpu);
		const key = [sessionMode(session), state, devices ? 'gpu' : 'cpu'].join('.');
		this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
		if (devices && session.sandbox_id && !session.sandbox_reclaimed_at)
			this.counts.set(`${key}.devices`, (this.counts.get(`${key}.devices`) ?? 0) + devices);
	}
	publish(metrics: Metrics) {
		for (const mode of SESSION_MODES) {
			for (const state of [...PRESENT_STATUSES, 'unreclaimed']) {
				for (const compute of ['cpu', 'gpu']) {
					const key = [mode, state, compute].join('.');
					const tags = { mode, state, compute };
					if (state !== 'unreclaimed')
						metrics.gauge('sessions.active', this.counts.get(key) ?? 0, tags);
					if (compute === 'gpu')
						metrics.gauge('sandbox.gpu_allocated', this.counts.get(`${key}.devices`) ?? 0, tags);
				}
			}
		}
	}
}
