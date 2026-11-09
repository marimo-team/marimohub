import { Hono } from 'hono';
import {
	errorResponse,
	HostProblemError,
	sse,
	parseKinds,
	acceptsEvent,
	NOTEBOOK_KINDS,
} from './protocol';
import type { ErrorStatus } from './protocol';
import { renderSnapshotEvents } from './renderSnapshot';
import type { RenderSnapshot } from './renderSnapshot';

export interface RenderHostSnapshot {
	notebook: { id: string; project_id: string; name: string; updated_at: string };
	versionId: string;
	render: RenderSnapshot;
}

export interface RenderHostDescription {
	versionId: string;
	capturedAt: string;
	marimoVersion: string;
}

/** A finite, read-only host snapshot. Loading it must never provision compute. */
export function createRenderHostApp(platform: {
	describe(request: Request, id: string): Promise<RenderHostDescription>;
	load(request: Request, id: string): Promise<RenderHostSnapshot>;
	errorStatus?: ErrorStatus;
}) {
	const app = new Hono();
	app.onError((error) => errorResponse(error, platform.errorStatus));
	app.use('*', async (c, next) => {
		c.header('Cache-Control', 'no-store');
		c.header('X-Content-Type-Options', 'nosniff');
		await next();
	});
	app.get('/notebooks/:id', async (c) => {
		const snapshot = await platform.describe(c.req.raw, c.req.param('id'));
		return c.json({
			version_id: snapshot.versionId,
			captured_at: snapshot.capturedAt,
			marimo_version: snapshot.marimoVersion,
			format: 1,
		});
	});
	app.get('/notebooks/:id/events', async (c) => {
		const types = parseKinds(c.req.query('kinds'), NOTEBOOK_KINDS);
		const snapshot = await platform.load(c.req.raw, c.req.param('id'));
		// This stream has no live cursor. A reconnect requests the complete saved snapshot.
		const events = [
			{
				event: 'notebook',
				data: { notebook: { ...snapshot.notebook, path: null, operations: [] } },
			},
			...renderSnapshotEvents(snapshot.render, snapshot.notebook.id),
		];
		return c.body(
			events
				.filter((event) => acceptsEvent(types, event.event))
				.map(sse)
				.join(''),
			200,
			{
				'Content-Type': 'text/event-stream',
				'X-Accel-Buffering': 'no',
			},
		);
	});
	app.all('*', () => {
		throw HostProblemError.unsupportedOperation('Saved renders are read-only');
	});
	return app;
}
