import { context } from '@opentelemetry/api';
import { InFlightWork } from '@marimo-hub/core';
import type { BackgroundWork, Metrics } from '@marimo-hub/core';

interface Limits {
	concurrency: number;
	perLabelConcurrency: number;
	queueSize: number;
	perLabelQueueSize: number;
}

const DEFAULT_LIMITS: Limits = {
	concurrency: 8,
	perLabelConcurrency: 2,
	queueSize: 128,
	perLabelQueueSize: 32,
};

type ReservedLane = 'teardown' | 'capture';
type Task = { label: string; run: () => Promise<unknown>; waiting?: boolean };

const LONG_LIVED = new Set(['conversation.turn', 'surface.start']);

/** Isolates teardown and save capacity and tracks long-lived work without occupying worker slots. */
export class DeferredWorkQueue implements BackgroundWork {
	private readonly tasks: Task[] = [];
	private readonly active = new Map<string, number>();
	private running = 0;
	private readonly limits: Limits;
	private readonly cleanup?: DeferredWorkQueue;
	private readonly captures?: DeferredWorkQueue;

	constructor(
		private readonly metrics: Metrics,
		limits: Partial<Limits> = {},
		private readonly lane?: ReservedLane,
		private readonly pending = new InFlightWork(),
	) {
		this.limits = { ...DEFAULT_LIMITS, ...limits };
		for (const value of Object.values(this.limits)) {
			if (!Number.isInteger(value) || value < 1)
				throw new RangeError('Queue limits must be positive integers');
		}
		this.record();
		if (!lane) {
			this.cleanup = this.reservedLane('teardown', 16, 256);
			this.captures = this.reservedLane('capture', 8, 512);
		}
	}

	private reservedLane(lane: ReservedLane, concurrency: number, queueSize: number) {
		return new DeferredWorkQueue(
			this.metrics,
			{ concurrency, perLabelConcurrency: concurrency, queueSize, perLabelQueueSize: queueSize },
			lane,
			this.pending,
		);
	}

	defer(label: string, run: () => Promise<unknown>): void | Promise<void> {
		const task = { label, run: context.bind(context.active(), run) };
		if (LONG_LIVED.has(label)) {
			void this.execute(task).catch(() => {});
			return;
		}
		if (label === 'session.stop' && this.cleanup) {
			const overflow = this.cleanup.defer(label, run);
			if (overflow) void overflow.catch(() => {});
			return;
		}
		if (!this.admit(task)) {
			try {
				this.metrics.increment('background.inline_fallback', 1, { label });
			} catch {}
			return this.execute(task);
		}
	}

	tryDefer(label: string, run: () => Promise<unknown>, notBefore?: () => number): boolean {
		const queue = label === 'session.save_capture' && this.captures ? this.captures : this;
		return queue.admit({ label, run: context.bind(context.active(), run) }, notBefore);
	}

	private admit(task: Task, notBefore?: () => number): boolean {
		const delay = notBefore && notBefore() > performance.now();
		if (!delay && this.canStart(task.label)) {
			this.start(task);
			return true;
		}
		if (
			this.tasks.length >= this.limits.queueSize ||
			this.queuedCount(task.label) >= this.limits.perLabelQueueSize
		)
			return false;
		this.tasks.push(task);
		if (delay) {
			task.waiting = true;
			// Delayed tasks count against admission and drain, but never occupy workers.
			void this.pending.track(this.wake(task, notBefore)).catch(() => {});
		}
		this.record(task.label);
		return true;
	}

	private async wake(task: Task, notBefore: () => number) {
		try {
			for (;;) {
				const ms = Math.ceil(notBefore() - performance.now());
				if (!Number.isFinite(ms) || ms <= 0) return;
				await new Promise<void>((resolve) => setTimeout(resolve, ms));
			}
		} finally {
			task.waiting = false;
			this.pump();
		}
	}

	async drain(): Promise<void> {
		await this.pending.drain();
	}

	private canStart(label: string): boolean {
		return (
			this.running < this.limits.concurrency &&
			(this.active.get(label) ?? 0) < this.limits.perLabelConcurrency
		);
	}

	private queuedCount(label: string): number {
		// Each reserved lane serves exactly one task label.
		if (this.lane) return this.tasks.length;
		return this.tasks.filter((task) => task.label === label).length;
	}

	private changeActive(label: string, delta: 1 | -1): void {
		this.running += delta;
		const count = (this.active.get(label) ?? 0) + delta;
		if (count === 0) this.active.delete(label);
		else this.active.set(label, count);
		this.record(label);
	}

	private execute(task: Task, onSettled?: () => void): Promise<void> {
		// Settlement can start queued work, so it belongs inside the tracked promise.
		return this.pending.track(Promise.resolve().then(task.run).finally(onSettled)).then(() => {});
	}

	private start(task: Task): void {
		this.changeActive(task.label, 1);
		void this.execute(task, () => {
			this.changeActive(task.label, -1);
			this.pump();
		}).catch(() => {});
	}

	private pump(): void {
		while (this.running < this.limits.concurrency) {
			const index = this.tasks.findIndex((task) => !task.waiting && this.canStart(task.label));
			if (index === -1) return;
			const [task] = this.tasks.splice(index, 1);
			this.start(task);
		}
	}

	private record(label?: string): void {
		// Telemetry failures must not strand queued work or leak an active slot.
		try {
			const lane = this.lane ? { lane: this.lane } : undefined;
			this.metrics.gauge('background.queue_depth', this.tasks.length, lane);
			this.metrics.gauge('background.running', this.running, lane);
			if (label !== undefined) {
				this.metrics.gauge('background.queue_depth', this.queuedCount(label), { label });
				this.metrics.gauge('background.running', this.active.get(label) ?? 0, { label });
			}
		} catch {}
	}
}
