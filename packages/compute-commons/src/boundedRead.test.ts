import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	collectBoundedOutput,
	readBoundedFile,
	readBoundedStream,
	waitWithSignal,
} from './boundedRead';

function streamOf(chunks: (string | Uint8Array)[], close = true, cancel = vi.fn()) {
	return new ReadableStream<string | Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(chunk);
			if (close) controller.close();
		},
		cancel,
	});
}

const pending = () => new Promise<never>(() => {});

afterEach(() => vi.useRealTimers());

describe('bounded sandbox reads', () => {
	it.each([Number.NaN, Infinity, -Infinity, -1, 0.5])(
		'rejects an invalid byte cap before locking the stream: %s',
		async (budget) => {
			const stream = streamOf(['output']);
			const getReader = vi.spyOn(stream, 'getReader');
			await expect(readBoundedStream(stream, budget, new AbortController().signal)).rejects.toThrow(
				'byte limit',
			);
			expect(getReader).not.toHaveBeenCalled();
		},
	);

	it('cancels on byte overflow before retaining the offending chunk', async () => {
		const cancel = vi.fn();
		const stream = streamOf(['1234', '5'], false, cancel);
		await expect(readBoundedStream(stream, 4, new AbortController().signal)).rejects.toThrow(
			'byte limit',
		);
		expect(cancel).toHaveBeenCalledOnce();
		expect(stream.locked).toBe(false);
	});

	it('cancels an idle transport on deadline', async () => {
		const cancel = vi.fn();
		const stream = new ReadableStream({ cancel });
		await expect(readBoundedStream(stream, 4, AbortSignal.timeout(10))).rejects.toThrow();
		expect(cancel).toHaveBeenCalledOnce();
		expect(stream.locked).toBe(false);
	});

	it('cancels without consuming buffered data when already aborted', async () => {
		const cancel = vi.fn();
		const error = new Error('cancelled before read');
		const stream = streamOf(['data'], false, cancel);
		await expect(readBoundedStream(stream, 4, AbortSignal.abort(error))).rejects.toBe(error);
		expect(cancel).toHaveBeenCalledWith(error);
		expect(stream.locked).toBe(false);
	});

	it.each([
		{ chunks: [], maxBytes: 0, expected: '' },
		{ chunks: ['é'], maxBytes: 2, expected: 'é' },
		{ chunks: [new Uint8Array([0xc3]), new Uint8Array([0xa9])], maxBytes: 2, expected: 'é' },
		{ chunks: [new Uint8Array([0xc3]), 'x'], maxBytes: 2, expected: '\ufffdx' },
	])(
		'preserves text at the exact byte boundary: $expected',
		async ({ chunks, maxBytes, expected }) => {
			expect(
				await readBoundedStream(streamOf(chunks), maxBytes, new AbortController().signal),
			).toBe(expected);
		},
	);

	it.each([
		['é', 1],
		['x', 0],
	] as const)('counts bytes rather than characters: %s', async (chunk, limit) => {
		await expect(
			readBoundedStream(streamOf([chunk]), limit, new AbortController().signal),
		).rejects.toThrow('byte limit');
	});

	it('preserves the overflow error when transport cancellation rejects', async () => {
		const cancel = vi.fn().mockRejectedValue(new Error('disconnect failed'));
		await expect(
			readBoundedStream(streamOf(['xx'], false, cancel), 1, new AbortController().signal),
		).rejects.toThrow('byte limit');
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('propagates a stream failure and releases its lock', async () => {
		const error = new Error('connection reset');
		const stream = new ReadableStream({ start: (controller) => controller.error(error) });
		await expect(readBoundedStream(stream, 4, new AbortController().signal)).rejects.toBe(error);
		expect(stream.locked).toBe(false);
	});

	it.each([
		{ maxBytes: -1, timeoutMs: 100 },
		{ maxBytes: 1.5, timeoutMs: 100 },
		{ maxBytes: Number.NaN, timeoutMs: 100 },
		{ maxBytes: Infinity, timeoutMs: 100 },
		{ maxBytes: 10, timeoutMs: 0 },
		{ maxBytes: 10, timeoutMs: -1 },
		{ maxBytes: 10, timeoutMs: Number.NaN },
		{ maxBytes: 10, timeoutMs: Infinity },
		{ maxBytes: 10, timeoutMs: 2 ** 31 },
		{ maxBytes: Number.MAX_SAFE_INTEGER, timeoutMs: 100 },
		{ maxBytes: 3 * Math.floor(Number.MAX_SAFE_INTEGER / 4) + 1, timeoutMs: 100 },
	])('rejects invalid budgets before starting a command: %j', async (options) => {
		const execute = vi.fn();
		expect(await readBoundedFile('/workspace/file', options, execute)).toMatchObject({
			success: false,
			error: { reason: 'invalid_options' },
		});
		expect(execute).not.toHaveBeenCalled();
	});

	it.each(['', 'YWJj', 'YQ=='])(
		'refuses a successful exec with no end marker (%j)',
		async (stdout) => {
			const result = await readBoundedFile(
				'/workspace/file',
				{ maxBytes: 6, timeoutMs: 100 },
				async () => ({ success: true, stdout, stderr: '' }),
			);
			expect(result).toMatchObject({ success: false, error: { reason: 'incomplete_read' } });
		},
	);

	it.each([0.1, 100.5, 2 ** 31 - 1])('normalizes supported read timeout %s', async (timeoutMs) => {
		const execute = vi.fn(async () => ({ success: true, stdout: '!', stderr: '' }));
		const maxBytes = 3 * Math.floor(Number.MAX_SAFE_INTEGER / 4);
		expect(
			await readBoundedFile('/workspace/file', { maxBytes, timeoutMs }, execute),
		).toMatchObject({ success: true });
		expect(execute).toHaveBeenCalledWith(expect.any(String), {
			maxOutputBytes: 4 * Math.floor(Number.MAX_SAFE_INTEGER / 4) + 1,
			timeout: Math.ceil(timeoutMs),
		});
	});

	it.each([
		{ stdout: btoa('12345'), success: true, stderr: '', maxBytes: 4, reason: 'size_limit' },
		{ stdout: btoa('1234567'), success: true, stderr: '', maxBytes: 4, reason: 'output_limit' },
		{ stdout: '!!!!', success: true, stderr: '', maxBytes: 4, reason: 'invalid_base64' },
		{ stdout: btoa('1234'), success: false, stderr: '', maxBytes: 4, reason: 'exec_failed' },
		{ stdout: btoa('hi'), success: true, stderr: 'x', maxBytes: 2, reason: 'output_limit' },
		{ stdout: btoa('x'), success: true, stderr: '', maxBytes: 0, reason: 'output_limit' },
		{ stdout: '', success: true, stderr: 'warning', maxBytes: 0, reason: 'output_limit' },
		{ stdout: btoa('abc'), success: true, stderr: 'ééé', maxBytes: 4, reason: 'output_limit' },
	])(
		'refuses invalid or failed output within the diagnostic allowance: %j',
		async ({ maxBytes, reason, ...result }) => {
			const execute = vi.fn(async () => ({ ...result, stdout: `${result.stdout}!` }));
			expect(
				await readBoundedFile('/workspace/file', { maxBytes, timeoutMs: 100 }, execute),
			).toMatchObject({
				success: false,
				error: { code: 'READ_FAILED', reason },
			});
			expect(execute).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
				maxOutputBytes: 2048,
				timeout: 100,
			});
		},
	);

	it.each(['', '\u0000\u00ff\u0080x'])(
		'accepts binary content at the exact limit',
		async (content) => {
			const result = await readBoundedFile(
				'/workspace/file',
				{ maxBytes: content.length, timeoutMs: 100 },
				async () => ({ success: true, stdout: `${btoa(content)}!`, stderr: '' }),
			);
			expect(result).toEqual({ success: true, content: btoa(content), encoding: 'base64' });
		},
	);

	it.each([
		['not_found', 'NOT_FOUND'],
		['size_limit', 'READ_FAILED'],
		['not_regular', 'READ_FAILED'],
		['permission_denied', 'READ_FAILED'],
		['io_error', 'READ_FAILED'],
		['invalid_path', 'READ_FAILED'],
		['timeout', 'READ_FAILED'],
	] as const)('preserves the reader failure %s', async (reason, code) => {
		const result = await readBoundedFile(
			'/workspace/file',
			{ maxBytes: 0, timeoutMs: 100 },
			async () => ({
				success: false,
				stdout: '',
				stderr: `MARIMOHUB_BOUNDED_READ:${reason}\n`,
				error: { code: 'COMMAND_FAILED' },
			}),
		);
		expect(result).toMatchObject({
			success: false,
			error: { code, reason, exec_code: 'COMMAND_FAILED', stdout_bytes: 0 },
		});
	});

	it.each([
		['command timed out after 100ms', 'timeout'],
		['Sandbox output exceeded byte limit', 'output_limit'],
		['connection reset', 'exec_failed'],
		['FileNotFoundError: transport socket missing', 'exec_failed'],
		['MARIMOHUB_BOUNDED_READ:not_found', 'exec_failed'],
	] as const)(
		'classifies backend failures without mistaking them for missing files: %s',
		async (stderr, reason) => {
			const result = await readBoundedFile(
				'/workspace/file',
				{ maxBytes: 4, timeoutMs: 100 },
				async () => ({
					success: false,
					stdout: 'é',
					stderr,
					error: { code: 'BACKEND_ERROR' },
				}),
			);
			expect(result).toMatchObject({
				success: false,
				error: { code: 'READ_FAILED', reason, exec_code: 'BACKEND_ERROR', stdout_bytes: 2, stderr },
			});
		},
	);

	it.each([
		'MARIMOHUB_BOUNDED_READ:not_foun',
		'MARIMOHUB_BOUNDED_READ:unknown',
		'MARIMOHUB_BOUNDED_READ:not_found extra',
		'warning\nMARIMOHUB_BOUNDED_READ:not_found',
		'MARIMOHUB_BOUNDED_READ:not_found\nextra',
		'FileNotFoundError: missing transport socket',
	])(
		'does not classify ambiguous command diagnostics as a missing notebook: %s',
		async (stderr) => {
			expect(
				await readBoundedFile('/workspace/file', { maxBytes: 0, timeoutMs: 100 }, async () => ({
					success: false,
					stdout: '',
					stderr,
					error: { code: 'COMMAND_FAILED' },
				})),
			).toMatchObject({ success: false, error: { code: 'READ_FAILED', reason: 'exec_failed' } });
		},
	);

	it('caps stderr diagnostics and never includes file content in failures', async () => {
		const result = await readBoundedFile(
			'/workspace/file',
			{ maxBytes: 4, timeoutMs: 100 },
			async () => ({
				success: false,
				stdout: 'private notebook',
				stderr: 'x'.repeat(4000),
				error: { code: 'SPAWN_FAILED' },
			}),
		);
		expect(result).toMatchObject({
			success: false,
			content: '',
			error: { reason: 'exec_failed', exec_code: 'SPAWN_FAILED', stderr: 'x'.repeat(2048) },
		});
		expect(JSON.stringify(result)).not.toContain('private notebook');
	});

	it.each([
		{ error: new Error('offline'), reason: 'transport_error' },
		{ error: new Error('Sandbox read timed out'), reason: 'timeout' },
		{ error: new Error('Sandbox output exceeded byte limit'), reason: 'output_limit' },
		{ error: new Error('Sandbox SSE wire limit exceeded'), reason: 'output_limit' },
		{ error: new Error('Sandbox SSE frame limit exceeded'), reason: 'output_limit' },
		{ error: null, reason: 'transport_error' },
		{ error: undefined, reason: 'transport_error' },
		{ error: 'connection reset', reason: 'transport_error' },
	])('handles execution rejections: %j', async ({ error, reason }) => {
		expect(
			await readBoundedFile(
				'/workspace/file',
				{ maxBytes: 4, timeoutMs: 100 },
				vi.fn().mockRejectedValue(error),
			),
		).toEqual({
			success: false,
			content: '',
			error: { code: 'READ_FAILED', reason },
		});
	});
});

describe('collectBoundedOutput', () => {
	it.each([Number.NaN, Infinity, -Infinity, -1, 0.5])(
		'rejects an invalid budget before consuming output: %s',
		async (maxOutputBytes) => {
			const stdout = streamOf(['output']);
			const getReader = vi.spyOn(stdout, 'getReader');
			const wait = vi.fn(async () => 0);
			await expect(
				collectBoundedOutput({ stdout, stderr: streamOf([]), wait }, { maxOutputBytes }),
			).rejects.toThrow('byte limit');
			expect(getReader).not.toHaveBeenCalled();
			expect(wait).not.toHaveBeenCalled();
		},
	);

	it('treats a zero timeout as no deadline', async () => {
		vi.useFakeTimers();
		let finish!: (code: number) => void;
		const result = collectBoundedOutput(
			{
				stdout: streamOf([]),
				stderr: streamOf([]),
				wait: () =>
					new Promise<number>((resolve) => {
						finish = resolve;
					}),
			},
			{ maxOutputBytes: 0, timeout: 0 },
		);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(vi.getTimerCount()).toBe(0);
		finish(0);
		await expect(result).resolves.toEqual({ stdout: '', stderr: '', result: 0 });
	});

	it('accepts combined output exactly at the limit and clears its timer', async () => {
		vi.useFakeTimers();
		const result = await collectBoundedOutput(
			{ stdout: streamOf(['12']), stderr: streamOf(['é']), wait: async () => 0 },
			{ maxOutputBytes: 4, timeout: 100 },
		);
		expect(result).toEqual({ stdout: '12', stderr: 'é', result: 0 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it('shares the byte budget between stdout and stderr and cancels both', async () => {
		const cancel = vi.fn();
		await expect(
			collectBoundedOutput(
				{
					stdout: streamOf(['123'], false, cancel),
					stderr: streamOf(['45'], false, cancel),
					wait: pending,
				},
				{ maxOutputBytes: 4 },
			),
		).rejects.toThrow('byte limit');
		expect(cancel).toHaveBeenCalledTimes(2);
	});

	it('bounds the exit wait even after both streams close', async () => {
		vi.useFakeTimers();
		const result = collectBoundedOutput(
			{ stdout: streamOf([]), stderr: streamOf([]), wait: pending },
			{ maxOutputBytes: 4, timeout: 20 },
		);
		const assertion = expect(result).rejects.toThrow('timed out');
		await vi.advanceTimersByTimeAsync(20);
		await assertion;
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each(['sync', 'async'] as const)(
		'cancels open streams when waiting fails (%s)',
		async (mode) => {
			vi.useFakeTimers();
			const cancel = vi.fn();
			const error = new Error('exit wait failed');
			const wait = () => {
				if (mode === 'sync') throw error;
				return Promise.reject(error);
			};
			await expect(
				collectBoundedOutput(
					{ stdout: streamOf([], false, cancel), stderr: streamOf([], false, cancel), wait },
					{ maxOutputBytes: 4 },
				),
			).rejects.toBe(error);
			expect(cancel).toHaveBeenCalledTimes(2);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it('cancels the sibling stream and aborts the wait when one stream fails', async () => {
		const error = new Error('stdout disconnected');
		const cancel = vi.fn();
		let waitSignal: AbortSignal | undefined;
		await expect(
			collectBoundedOutput(
				{
					stdout: new ReadableStream({ start: (controller) => controller.error(error) }),
					stderr: streamOf([], false, cancel),
					wait: (signal) => {
						waitSignal = signal;
						return pending();
					},
				},
				{ maxOutputBytes: 4 },
			),
		).rejects.toBe(error);
		expect(cancel).toHaveBeenCalledOnce();
		expect(waitSignal?.aborted).toBe(true);
	});
});

describe('waitWithSignal', () => {
	it('prefers an existing abort over an already-resolved result', async () => {
		const error = new Error('already aborted');
		await expect(waitWithSignal(Promise.resolve(0), AbortSignal.abort(error))).rejects.toBe(error);
	});

	it.each(['success', 'failure', 'abort'] as const)(
		'removes the abort listener after %s',
		async (outcome) => {
			const abort = new AbortController();
			const remove = vi.spyOn(abort.signal, 'removeEventListener');
			const error = new Error('failed');
			const promise =
				outcome === 'success'
					? Promise.resolve(1)
					: outcome === 'failure'
						? Promise.reject(error)
						: pending();
			const result = waitWithSignal(promise, abort.signal);
			if (outcome === 'abort') abort.abort(error);
			if (outcome === 'success') await expect(result).resolves.toBe(1);
			else await expect(result).rejects.toBe(error);
			expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
		},
	);
});
