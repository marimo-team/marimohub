import { batchByWeight } from '../../batching';
import { KeyedSerialQueue, Semaphore } from '../../concurrency';
import { WORKSPACE_BUFFER_LIMIT } from '../../integrations/remoteWorkspace';
import { runWorkers } from '../../internal/workers';
import type { FileInfo, SandboxInstance } from '../../ports/sandbox';
import { shellQuote } from './shell';

export const WORKSPACE_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_FILES = 256;
const MAX_ARGUMENT_BYTES = 32 * 1024;

// Two commands leave room for lifecycle calls. A third batch can still be draining to storage.
const COMMANDS = 2;
const BATCHES = 3;
const UPLOADS_PER_BATCH = 8;
type BatchReader = Pick<
	SandboxInstance,
	'reconnectReference' | 'readFilesBounded' | 'maxReadBatchFiles'
>;
const captures = new KeyedSerialQueue<string | BatchReader>();
// Keep permits through the last put. At most 32 uploads and 32 MiB of decoded data
// can be live, except one non-streaming file may occupy up to WORKSPACE_BUFFER_LIMIT.
const inflight = new Semaphore(4);
const oversized = new Semaphore(1);

interface CaptureOptions {
	sandbox: BatchReader;
	workingDir: string;
	files: FileInfo[];
	readConcurrency: number;
	read: (batch: FileInfo[], signal: AbortSignal) => Promise<Uint8Array[]>;
	put: (file: FileInfo, bytes: Uint8Array) => Promise<void>;
	progress?: () => Promise<void> | void;
}

function captureBatches({ sandbox, workingDir, files }: CaptureOptions) {
	const encoder = new TextEncoder();
	const maxItems = sandbox.readFilesBounded
		? Math.min(MAX_BATCH_FILES, sandbox.maxReadBatchFiles ?? 16)
		: 1;
	return batchByWeight(files, {
		maxItems,
		maxWeight: MAX_ARGUMENT_BYTES,
		// [] plus outer shell quotes. Each extra comma is cheaper than the
		// two outer quotes charged per path.
		overhead: 4,
		weight: ({ relativePath, size }) => {
			const bytes = encoder.encode(
				shellQuote(JSON.stringify(`${workingDir}/${relativePath}`)),
			).length;
			if (bytes + 4 > MAX_ARGUMENT_BYTES || size > WORKSPACE_BUFFER_LIMIT)
				throw new Error('Workspace file exceeds buffered capture limits');
			return bytes;
		},
	}).flatMap((group) =>
		batchByWeight(group, { maxWeight: WORKSPACE_BATCH_BYTES, weight: (file) => file.size }),
	);
}

export function runWorkspaceCapturePipeline(options: CaptureOptions): Promise<void> {
	const { sandbox, readConcurrency, read, put, progress } = options;
	return captures.run(sandbox.reconnectReference ?? sandbox, async () => {
		const reads = new Semaphore(Math.min(COMMANDS, readConcurrency));
		const stop = new AbortController();
		const { signal } = stop;
		// Cancel admission before siblings drain, including workers in other batches.
		const transfer = async <T>(operation: () => Promise<T>) => {
			try {
				await progress?.();
				signal.throwIfAborted();
				return await operation();
			} catch (cause) {
				stop.abort(cause);
				throw cause;
			}
		};
		const processBatch = async (batch: FileInfo[]) => {
			const bytes = await reads.run(() => transfer(() => read(batch, signal)), signal);
			await runWorkers({
				items: batch,
				concurrency: UPLOADS_PER_BATCH,
				signal,
				onError: 'stop',
				run: (file, i) => transfer(() => put(file, bytes[i])),
			});
		};
		await runWorkers({
			items: captureBatches(options),
			concurrency: BATCHES,
			onError: 'stop',
			signal,
			run: (batch) => {
				const run = () => inflight.run(() => processBatch(batch), signal);
				return batch[0].size > WORKSPACE_BATCH_BYTES ? oversized.run(run, signal) : run();
			},
		});
	});
}
