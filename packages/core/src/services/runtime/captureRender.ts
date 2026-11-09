import { captureRenderSnapshot } from '@marimo-hub/host-protocol/bridge';
import { withDeadline } from '../../async';
import { logOperationalError } from '../../operationalLog';
import type { Metrics } from '../../ports/metrics';
import type { SandboxInstance } from '../../ports/sandbox';
import type { NotebookBridgeTarget } from './notebookBridgePaths';
import { requestRuntimeHost } from './hostBridge';

export const RENDER_CAPTURE_TIMEOUT_MS = 3_000;

export async function captureRuntimeRender(
	sandbox: SandboxInstance,
	notebookId: string,
	notebookPath: string,
	options: { bridge?: NotebookBridgeTarget; metrics?: Metrics },
) {
	const capturedAt = new Date().toISOString();
	let stage = 'host';
	try {
		const reply = await withDeadline(
			(signal) =>
				requestRuntimeHost(
					sandbox,
					{
						method: 'GET',
						path: '/render-snapshot',
						notebookPath: sandbox.resolveProcessPath?.(notebookPath) ?? notebookPath,
					},
					signal,
					options.bridge,
					{ timeoutMs: RENDER_CAPTURE_TIMEOUT_MS },
				),
			{
				timeoutMs: RENDER_CAPTURE_TIMEOUT_MS,
				timeoutError: () => new DOMException('Render capture timed out', 'TimeoutError'),
			},
		);
		stage = 'projection';
		const render = captureRenderSnapshot(reply);
		options.metrics?.increment('render.capture', 1, { outcome: 'success' });
		return { ...render, captured_at: capturedAt };
	} catch (error) {
		options.metrics?.increment('render.capture', 1, {
			outcome: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'failed',
			stage,
		});
		logOperationalError(
			'render_capture_skipped',
			{ operation: 'sandbox.capture_render', notebook_id: notebookId },
			error,
		);
	}
}
