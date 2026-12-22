import { ResourceExhaustedError, UnavailableError, ValidationError } from '../../../errors';
import { KeyedAdmission } from '../../../concurrency';
import type { UserId } from '../../../ids';
import { noopMetrics } from '../../../ports/metrics';
import type { Metrics } from '../../../ports/metrics';
import type { TablePreview } from '../../../ports/integrations';
import type { DuckDBWasmDataPreview } from './DuckDBWasmDataPreview';
import type { SandboxDataPreview } from './SandboxDataPreview';
import type {
	PreviewExecutorStatus,
	PreviewProgramAvailability,
	PreviewPrograms,
} from './programs';
import { DrainableService } from '../DrainableService';

export interface DataPreviewServiceOptions {
	duckdbWasm?: Pick<
		DuckDBWasmDataPreview,
		'available' | 'supports' | 'supportsFeatures' | 'status' | 'check' | 'preview' | 'close'
	>;
	sandbox?: Pick<SandboxDataPreview, 'available' | 'preview' | 'close'>;
	maxConcurrent: number;
	maxConcurrentPerUser: number;
	metrics?: Metrics;
}

export class DataPreviewService extends DrainableService {
	private readonly admission: KeyedAdmission<UserId>;
	private readonly metrics: Metrics;

	constructor(private readonly options: DataPreviewServiceOptions) {
		super();
		this.metrics = options.metrics ?? noopMetrics;
		this.admission = new KeyedAdmission(options.maxConcurrent, options.maxConcurrentPerUser, {
			global: () =>
				new ResourceExhaustedError('The deployment data-preview limit is currently full.'),
			perKey: () => new ResourceExhaustedError('A data preview is already running for this user.'),
		});
	}

	available(programs: PreviewProgramAvailability): boolean {
		return this.availability(programs) === 'ready';
	}

	availability(programs: PreviewProgramAvailability): 'ready' | 'missing' | 'unavailable' {
		const { duckdbWasm, sandbox } = this.options;
		let pending = false;
		if (programs.duckdbWasm && duckdbWasm) {
			if (duckdbWasm.supportsFeatures(programs.duckdbWasm)) return 'ready';
			// DuckDB reports its feature set only after successful preflight.
			pending = !duckdbWasm.available();
		}
		if (programs.python && sandbox) return sandbox.available() ? 'ready' : 'unavailable';
		return pending ? 'unavailable' : 'missing';
	}

	status(): PreviewExecutorStatus[] {
		return [
			...(this.options.duckdbWasm ? [this.options.duckdbWasm.status()] : []),
			...(this.options.sandbox
				? [{ available: this.options.sandbox.available(), runtime: 'sandbox' as const }]
				: []),
		];
	}

	async check(): Promise<void> {
		try {
			await this.options.duckdbWasm?.check();
		} catch {
			if (!this.options.sandbox?.available())
				throw new UnavailableError('No data-preview runtime is available.');
		}
	}

	async preview(
		userId: UserId,
		programs: PreviewPrograms,
		signal?: AbortSignal,
	): Promise<TablePreview> {
		signal?.throwIfAborted();
		if (this.closed) throw new UnavailableError('The data-preview service is closed.');
		return this.track(
			this.admission.run(userId, () => this.executeAvailableProgram(programs, signal)),
		);
	}

	close(): Promise<void> {
		return this.closeOnce(() => this.closeAll());
	}

	private async closeAll(): Promise<void> {
		const duckdbClosing = Promise.resolve().then(() => this.options.duckdbWasm?.close());
		await this.inFlight.drain();
		await Promise.allSettled([duckdbClosing, this.options.sandbox?.close()]);
	}

	private async executeAvailableProgram(
		programs: PreviewPrograms,
		signal?: AbortSignal,
	): Promise<TablePreview> {
		if (programs.duckdbWasm && this.options.duckdbWasm?.supports(programs.duckdbWasm)) {
			this.metrics.increment('data_preview.selected', 1, { executor: 'duckdb_wasm' });
			return this.options.duckdbWasm.preview(programs.duckdbWasm, signal);
		}
		if (programs.python && this.options.sandbox?.available()) {
			this.metrics.increment('data_preview.selected', 1, { executor: 'sandbox' });
			return this.options.sandbox.preview(programs.python, signal);
		}
		throw new ValidationError('This integration does not support row preview on this deployment.');
	}
}
