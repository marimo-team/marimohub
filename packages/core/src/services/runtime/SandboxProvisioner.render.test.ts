import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupTestEnv, ACTOR } from '../../testing/fixtures';
import { makeFakeCompute, makeFsSandbox } from '../../testing/fakes';
import { SandboxProvisioner } from './SandboxProvisioner';
import { requestRuntimeHost } from './hostBridge';
import { RENDER_CAPTURE_TIMEOUT_MS } from './captureRender';
import type { Metrics } from '../../ports/metrics';
import { sha256Hex } from '../../internal/sha256';

vi.mock('./hostBridge', () => ({ requestRuntimeHost: vi.fn() }));
afterEach(() => {
	vi.mocked(requestRuntimeHost).mockReset();
	vi.useRealTimers();
});

async function setup() {
	const env = await setupTestEnv();
	const project = await env.projects.createProject({ name: 'P', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'N', description: '', code: 'old' },
		ACTOR,
	);
	const { instance } = makeFsSandbox({ files: { 'notebook.py': 'saved' } });
	const start = vi.spyOn(instance, 'startProcess');
	const provisioner = new SandboxProvisioner(makeFakeCompute());
	return {
		...env,
		project,
		notebook,
		instance,
		start,
		capture: (opts: { captureRenders?: boolean; persistEdits?: boolean; metrics?: Metrics }) =>
			provisioner.captureSession(
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				notebook.id,
				ACTOR,
				'source',
				'/workspace',
				opts,
			),
	};
}

describe('optional runtime render capture', () => {
	it('performs a read-only host call without starting a process', async () => {
		const env = await setup();
		vi.mocked(requestRuntimeHost).mockResolvedValue({
			status: 200,
			notebook: { id: 'n', operations: [] },
			body: { source_sha256: await sha256Hex('saved'), marimo_version: 'preview' },
			events: [
				{
					event: 'document',
					data: {
						document: {
							notebook_id: 'n',
							order: [],
							app_config: {},
							etag: 'd',
							saved_etag: 'd',
							order_etag: 'o',
							app_config_etag: 'a',
							version: 1,
						},
					},
				},
				{ event: 'ready', data: {} },
			],
		});
		await env.capture({ captureRenders: true });
		expect(requestRuntimeHost).toHaveBeenCalledWith(
			env.instance,
			{ method: 'GET', path: '/render-snapshot', notebookPath: '/workspace/notebook.py' },
			expect.any(AbortSignal),
			undefined,
			{ timeoutMs: RENDER_CAPTURE_TIMEOUT_MS },
		);
		expect(env.start).not.toHaveBeenCalled();
		expect(await env.notebooks.getRenderSnapshot(env.project.id, env.notebook.id)).not.toBeNull();
	});
	it('keeps source saves working when the runtime host is unavailable', async () => {
		const env = await setup();
		vi.mocked(requestRuntimeHost).mockRejectedValue(new Error('host unavailable'));
		await expect(env.capture({ captureRenders: true })).resolves.toBe(true);
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe('saved');
		expect(await env.notebooks.getRenderSnapshot(env.project.id, env.notebook.id)).toBeNull();
	});
	it('reads source while the host hangs and saves at the capture deadline', async () => {
		const env = await setup();
		vi.useFakeTimers();
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		let begin!: () => void;
		const started = new Promise<void>((resolve) => {
			begin = resolve;
		});
		vi.mocked(requestRuntimeHost).mockImplementation(() => {
			begin();
			return new Promise(() => {});
		});
		const read = vi.spyOn(env.instance, 'readFileBounded');
		const capture = env.capture({ captureRenders: true, metrics });
		await started;
		await vi.advanceTimersByTimeAsync(0);
		expect(read).toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(RENDER_CAPTURE_TIMEOUT_MS);
		await expect(capture).resolves.toBe(true);
		expect(vi.mocked(requestRuntimeHost).mock.calls[0][2]?.aborted).toBe(true);
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe('saved');
		expect(metrics.increment).toHaveBeenCalledWith('render.capture', 1, {
			outcome: 'timeout',
			stage: 'host',
		});
	});
	it('counts unavailable hosts without blocking the source save', async () => {
		const env = await setup();
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		vi.mocked(requestRuntimeHost).mockRejectedValue(new Error('incompatible marimo'));
		await env.capture({ captureRenders: true, metrics });
		expect(metrics.increment).toHaveBeenCalledWith('render.capture', 1, {
			outcome: 'failed',
			stage: 'host',
		});
	});
	it.each([{ captureRenders: false }, { captureRenders: true, persistEdits: false }])(
		'does not capture when disabled or ephemeral: %j',
		async (opts) => {
			const env = await setup();
			await env.capture(opts);
			expect(requestRuntimeHost).not.toHaveBeenCalled();
			expect(env.start).not.toHaveBeenCalled();
		},
	);
});
