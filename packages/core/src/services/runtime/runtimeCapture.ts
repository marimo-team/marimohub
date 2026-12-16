import { observeRejection, withDeadline } from '../../async';
import { Millis, sleep } from '../../duration';
import { CaptureTelemetry } from '../../internal/captureTelemetry';
import { z } from 'zod';
import { NotFoundError } from '../../errors';
import type { SandboxId } from '../../ids';
import type { SandboxInstance } from '../../ports/sandbox';
import { notebookBridgePaths } from './notebookBridgePaths';
import { shellQuote } from './shell';

const size = z.int().nonnegative();
const artifactSizes = z.object({
	code: size,
	deps: size.optional(),
	session: size.optional(),
	html: size.optional(),
});

export interface RuntimeCheckpoint {
	artifactSizes?: z.infer<typeof artifactSizes>;
	token: string;
	directory: string;
}

// Only the provider can confirm runtime absence.
export class RuntimeMissingError extends NotFoundError {
	override readonly name = 'RuntimeMissingError';
}

export class RuntimeCaptureError extends Error {
	static isBusy(error: unknown): boolean {
		return error instanceof RuntimeCaptureError && error.code === 'CAPTURE_BUSY';
	}

	constructor(
		readonly code: string,
		readonly runtimeState: 'running' | 'unknown' = 'unknown',
	) {
		super(code);
		this.name = 'RuntimeCaptureError';
	}
}

const replySchema = z.object({
	ok: z.boolean(),
	code: z.string().optional(),
	state: z.string().optional(),
	token: z.uuid().optional(),
	generation: z.number().int().nonnegative().optional(),
	checkpoint: z.string().optional(),
	// Older bridges omit this hint. Malformed hints fall back to a directory listing.
	artifact_sizes: artifactSizes.optional().catch(undefined),
	supported: z.boolean().optional(),
});

export class RuntimeCaptureClient {
	private readonly bridgeDirectory: string;
	private pendingStatus?: ReturnType<RuntimeCaptureClient['status']>;

	constructor(
		private readonly sandbox: SandboxInstance,
		readonly sandboxId: SandboxId,
		private readonly telemetry = new CaptureTelemetry(),
	) {
		this.bridgeDirectory = notebookBridgePaths(sandboxId, 'marimo-bridge.py').directory;
	}

	private async transport<T>(
		transport: 'native' | 'exec',
		operation: () => Promise<T>,
	): Promise<T> {
		this.telemetry.histogram('transport_operations', 1, { transport });
		return this.telemetry.time(`transport_${transport}`, async () => {
			try {
				return await operation();
			} catch (cause) {
				if (cause instanceof NotFoundError) throw new RuntimeMissingError(cause.message);
				throw cause;
			}
		});
	}

	private request(request: Record<string, unknown> & { action: string }) {
		return this.telemetry.time(`runtime_${request.action}`, () => this.send(request));
	}

	private async send(request: Record<string, unknown>) {
		let stdout: string | undefined;
		if (this.sandbox.requestLifecycle) {
			stdout = await this.transport('native', () =>
				this.sandbox.requestLifecycle!(`${this.bridgeDirectory}/lifecycle`, request),
			);
		}
		if (stdout === undefined) {
			const path = `${this.bridgeDirectory}/lifecycle_client.py`;
			const client = this.sandbox.resolveProcessPath?.(path) ?? path;
			const result = await this.transport('exec', () =>
				this.sandbox.exec(`python3 ${shellQuote(client)} ${shellQuote(JSON.stringify(request))}`, {
					timeout: 60_000,
					maxOutputBytes: 1024 * 1024,
				}),
			);
			if (!result.success) throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
			stdout = result.stdout;
		}
		let reply;
		try {
			reply = replySchema.parse(JSON.parse(stdout));
		} catch {
			throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
		}
		if (!reply.ok)
			throw new RuntimeCaptureError(
				reply.code ?? 'CAPTURE_UNAVAILABLE',
				reply.state === 'running' ? 'running' : 'unknown',
			);
		return reply;
	}

	prefetchStatus(): void {
		this.pendingStatus ??= this.status();
		observeRejection(this.pendingStatus);
	}

	async prepare(
		workdir: string,
		entry: string,
		htmlSnapshots = true,
		options: { background?: boolean } = {},
	): Promise<RuntimeCheckpoint> {
		const pending = this.pendingStatus;
		this.pendingStatus = undefined;
		const status = await (pending ?? this.status());
		if (status.supported === false)
			throw new RuntimeCaptureError(
				'CAPTURE_RUNTIME_UNSUPPORTED',
				status.state === 'running' ? 'running' : 'unknown',
			);
		const token = crypto.randomUUID();
		// Sandbox file APIs use sandbox paths, whereas the local adapter remaps process paths.
		const directory = `${this.bridgeDirectory}/lifecycle/captures/${token}`;
		try {
			const reply = await this.request({
				action: 'prepare',
				token,
				generation: status.generation,
				workdir: this.sandbox.resolveProcessPath?.(workdir) ?? workdir,
				entry,
				...(!htmlSnapshots && { include_html: false }),
				...(options.background && { background: true }),
			});
			if (reply.state !== 'paused' || reply.token !== token || !reply.checkpoint)
				throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
			return { token, directory, artifactSizes: reply.artifact_sizes };
		} catch (cause) {
			// A busy supervisor rejected this token. Only an admitted prepare needs recovery.
			if (cause instanceof RuntimeMissingError || RuntimeCaptureError.isBusy(cause)) throw cause;
			const resumed = await this.resume({ token, directory }).then(
				() => true,
				(error: unknown) => {
					if (error instanceof RuntimeMissingError) throw error;
					return false;
				},
			);
			throw new RuntimeCaptureError(
				cause instanceof RuntimeCaptureError ? cause.code : 'CAPTURE_UNAVAILABLE',
				resumed ? 'running' : 'unknown',
			);
		}
	}

	// Parallel file transfers share one renewal, with no timer left after capture.
	workspaceProgress(token: string, assertOwnership: () => Promise<void>) {
		let next = performance.now() + 15000;
		let pending: Promise<void> | undefined;
		const renew = async () => {
			await assertOwnership();
			const reply = await this.request({ action: 'renew', token });
			if (reply.state !== 'paused' || reply.token !== token)
				throw new RuntimeCaptureError('CAPTURE_EXPIRED');
			next = performance.now() + 15000;
			pending = undefined;
		};
		return () => {
			if (performance.now() < next) return;
			return (pending ??= renew());
		};
	}

	status() {
		return this.request({ action: 'status' });
	}

	// The supervisor atomically journals commit-stop before killing the frozen tree.
	async hasStopReceipt(token: string): Promise<boolean> {
		const result = await this.sandbox.readFileBounded?.(
			`${this.bridgeDirectory}/lifecycle/stop.json`,
			{ maxBytes: 64 * 1024, timeoutMs: 3000 },
		);
		if (!result?.success) return false;
		try {
			const receipt: unknown = JSON.parse(
				result.encoding === 'base64' ? atob(result.content) : result.content,
			);
			return z
				.object({
					state: z.literal('stopped'),
					token: z.literal(token),
					processes: z.record(z.string(), z.unknown()),
				})
				.safeParse(receipt).success;
		} catch {
			return false;
		}
	}

	async waitForResume(): Promise<void> {
		await withDeadline(
			async (signal) => {
				for (let delay = 50; ; delay = Math.min(delay * 2, 500)) {
					try {
						const { state } = await this.status();
						if (state === 'running') return;
						if (state !== 'preparing' && state !== 'paused' && state !== 'resuming')
							throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
					} catch (error) {
						// Recovery can also report contention on a status request.
						if (!RuntimeCaptureError.isBusy(error)) throw error;
					}
					await sleep(delay, signal);
				}
			},
			{
				timeoutMs: Millis.seconds(10),
				timeoutError: () => new RuntimeCaptureError('CAPTURE_BUSY'),
			},
		);
	}

	async resume(checkpoint: RuntimeCheckpoint): Promise<void> {
		try {
			const reply = await this.request({ action: 'abort', token: checkpoint.token });
			if (reply.state !== 'running') throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
		} catch (cause) {
			if (cause instanceof RuntimeMissingError) throw cause;
			if ((await this.status()).state !== 'running') throw cause;
		}
	}

	async commitStop(checkpoint: RuntimeCheckpoint): Promise<void> {
		const reply = await this.request({ action: 'commit-stop', token: checkpoint.token });
		if (reply.state !== 'stopped' || reply.token !== checkpoint.token)
			throw new RuntimeCaptureError('CAPTURE_UNAVAILABLE');
	}
}
