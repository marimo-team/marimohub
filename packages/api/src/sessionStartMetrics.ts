import {
	DEFAULT_SANDBOX_STARTUP_TIMEOUT_MS,
	ResourceExhaustedError,
	deferOrAwait,
	noopMetrics,
	startupFailure,
} from '@marimo-hub/core';
import type { Session } from '@marimo-hub/core';
import type { NotebookSessionLaunch, SessionCreateResult } from './routes/sessions';

export class SessionStartMetrics {
	private readonly started: number;
	private readonly mode;
	private admitted = false;
	private readyAt?: number;
	failureBeforeRedaction?: 'failure' | 'cancelled' | 'timeout';
	path: 'cold' | 'warm' | 'reuse' | 'none' = 'none';
	reused?: Session;
	constructor(private readonly input: NotebookSessionLaunch) {
		this.started = input.hostStart?.startedAt ?? performance.now();
		this.mode = input.body?.mode ?? 'edit';
	}
	kernelReady() {
		this.readyAt = performance.now();
	}

	admit(replacing = false, reason: 'new' | 'reuse' = 'new') {
		if (this.admitted) return;
		this.admitted = true;
		const replace = replacing || this.input.hostStart?.replacing;
		try {
			this.input.deps.metrics?.increment('sessions.admission', 1, {
				mode: this.mode,
				decision: replace ? 'replace' : 'allow',
				reason: replace ? 'replacement' : reason,
			});
		} catch {}
	}
	private finish(outcome: 'success' | 'failure' | 'timeout' | 'cancelled' | 'denied') {
		const tags = { mode: this.mode, path: this.path };
		const { metrics } = this.input.deps;
		try {
			metrics?.increment('sessions.start', 1, { ...tags, outcome });
			if (outcome === 'success')
				metrics?.histogram?.(
					'sessions.ready_seconds',
					((this.readyAt ?? performance.now()) - this.started) / 1000,
					tags,
				);
		} catch {}
	}
	failed(error: unknown) {
		const outcome = this.failureBeforeRedaction ?? startupFailure(error);
		const denied =
			!this.admitted &&
			outcome === 'failure' &&
			(error instanceof ResourceExhaustedError ||
				(error instanceof Error &&
					'status' in error &&
					typeof error.status === 'number' &&
					error.status >= 400 &&
					error.status < 500));
		if (denied) {
			const reason = error instanceof ResourceExhaustedError ? error.limit : 'policy';
			try {
				this.input.deps.metrics?.increment('sessions.admission', 1, {
					mode: this.mode,
					decision: 'deny',
					reason,
				});
			} catch {}
		}
		this.finish(denied ? 'denied' : outcome);
	}
	completed(result: SessionCreateResult) {
		const { deps, hostStart, hostComputeProfile } = this.input;
		if (result.reused) {
			// The host may use reuse as a lookup before stopping and relaunching on different compute.
			if (hostStart?.replaceOnProfileMismatch && result.compute_profile !== hostComputeProfile)
				return;
			this.path = 'reuse';
			this.admit(false, 'reuse');
		}
		if (result.status !== 'starting' || !this.reused) {
			this.finish(result.status === 'running' ? 'success' : 'failure');
			return;
		}
		if (!deps.metrics || deps.metrics === noopMetrics) return;
		const initial = this.reused;
		const deadline =
			performance.now() + (deps.sandbox.startupTimeoutMs || DEFAULT_SANDBOX_STARTUP_TIMEOUT_MS);
		void deferOrAwait(
			deps.backgroundWork,
			'session.observe_start',
			async () => {
				try {
					let current = initial;
					while (current.status === 'starting' && performance.now() < deadline)
						current = await deps.services.sessions.waitForStartup(
							current,
							deadline - performance.now(),
						);
					this.finish(
						current.status === 'running'
							? 'success'
							: current.status === 'starting'
								? 'timeout'
								: 'failure',
					);
				} catch (error) {
					this.finish(startupFailure(error));
				}
			},
			deps.metrics,
		);
	}
}
