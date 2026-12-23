import { z } from 'zod';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { bearerToken, toPublicJobRun } from '@marimo-hub/core';
import type { ApiDeps, HonoEnv } from '../context';
import { fail } from '../shared';

const diagnosticBody = z.strictObject({ summary: z.string() });

export function createJobExecutionApp(deps: ApiDeps) {
	const app = new Hono<HonoEnv>();
	app.use('*', bodyLimit({ maxSize: 16 * 1024 }));
	app.post('/:operation', async (c) => {
		c.header('Cache-Control', 'no-store');
		const token = bearerToken(c.req.raw);
		if (!token) return fail(c, 'UNAUTHORIZED', 'Run credential required', 401);
		const runs = deps.services.jobRuns;
		const run = await runs.authenticateExecution(token);
		const respond = (result: typeof run) => c.json({ success: true, data: toPublicJobRun(result) });
		const readBody = () => c.req.json<unknown>().catch(() => null);
		switch (c.req.param('operation')) {
			case 'get_run':
				return respond(run);
			case 'patch_metadata':
				return respond(await runs.patchMetadata(run, await readBody()));
			case 'set_diagnostic_summary': {
				const body = diagnosticBody.safeParse(await readBody());
				if (!body.success) return fail(c, 'BAD_REQUEST', 'Invalid diagnostic summary request', 400);
				return respond(await runs.setDiagnosticSummary(run, body.data.summary));
			}
			case 'acknowledge_stop':
				return respond(await runs.acknowledgeStop(run));
			default:
				return fail(c, 'NOT_FOUND', 'Unknown run operation', 404);
		}
	});
	return app;
}
