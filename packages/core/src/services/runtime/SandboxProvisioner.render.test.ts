import { afterEach, describe, expect, it, vi } from 'vitest';
import { setupTestEnv, ACTOR } from '../../testing/fixtures';
import { makeFakeCompute, makeFsSandbox } from '../../testing/fakes';
import { SandboxProvisioner } from './SandboxProvisioner';
import { requestRuntimeHost } from './hostBridge';
import { sha256Hex } from '../../internal/sha256';

vi.mock('./hostBridge', () => ({ requestRuntimeHost: vi.fn() }));
afterEach(() => vi.mocked(requestRuntimeHost).mockReset());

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
		capture: (opts: { captureRenders?: boolean; persistEdits?: boolean }) =>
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
			undefined,
			undefined,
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
	it('reads the latest source after a slow capture, even when capture fails', async () => {
		const env = await setup();
		vi.mocked(requestRuntimeHost).mockImplementation(async () => {
			await env.instance.writeFiles([{ path: '/workspace/notebook.py', content: 'newer edit' }]);
			throw new Error('capture failed');
		});
		await env.capture({ captureRenders: true });
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'newer edit',
		);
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
