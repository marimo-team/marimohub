import { expect, it, vi } from 'vitest';
import { DockerCompute } from '@marimo-hub/compute-container/docker';
import { createIntegrationId, createSessionId, SandboxDataPreview } from '@marimo-hub/core';

it.each(['cancel', 'timeout', 'prepare', 'late failure'])(
	'removes a container created after preview %s',
	async (phase) => {
		vi.useFakeTimers();
		try {
			const pending = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			let running = false;
			let inspections = 0;
			const commands: string[] = [];
			const compute = new DockerCompute(
				{},
				{
					async run(args) {
						const command = args[0];
						commands.push(command);
						if (command === 'inspect') {
							if (phase === 'prepare' && ++inspections === 2) {
								started.resolve();
								await pending.promise;
							}
							return { exitCode: running ? 0 : 1, stdout: String(running), stderr: '' };
						}
						if (command === 'run') {
							if (phase !== 'prepare') {
								started.resolve();
								await pending.promise;
							}
							running = true;
							if (phase === 'late failure') throw new Error('Lost creation response');
						}
						if (command === 'rm') running = false;
						return { exitCode: 0, stdout: '', stderr: '' };
					},
				},
			);
			const preview = new SandboxDataPreview(compute, {
				image: 'preview:test',
				startupTimeoutMs: 100,
				executionTimeoutMs: 100,
			});
			const controller = new AbortController();
			const result = preview.preview(
				{
					script: 'print(1)',
					input: {},
					maxRows: 1,
					render: {},
					sessionId: createSessionId(),
					integration: {
						id: createIntegrationId(),
						kind: 'iceberg_rest',
						name: 'lake',
						version: 1,
					},
				},
				controller.signal,
			);
			await started.promise;
			const rejected = expect(result).rejects.toThrow(
				phase === 'timeout' ? /did not start/ : /abort/i,
			);
			if (phase !== 'timeout') controller.abort();
			const closing = preview.close();
			await vi.advanceTimersByTimeAsync(500);
			await rejected;
			await closing;
			pending.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(commands).toContain('run');
			expect(running).toBe(false);
			expect(commands.at(-1)).toBe('rm');
		} finally {
			vi.useRealTimers();
		}
	},
);
