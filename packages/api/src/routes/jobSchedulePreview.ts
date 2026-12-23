import { createRoute, z } from '@hono/zod-openapi';
import { JOB_PREVIEW_LIMIT, previewJobSchedule } from '@marimo-hub/core/jobs';
import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { authorizeJobNotebook } from '../jobs/operations';
import { JobScheduleSchema } from '../jobs/schemas';
import {
	commonErrors,
	createApp,
	errorResponses,
	jsonBody,
	jsonContent,
	NotebookIdParam,
} from '../shared';

const preview = createRoute({
	method: 'post',
	path: '/projects/{pid}/notebooks/{nid}/jobs/preview-schedule',
	operationId: 'jobs.previewSchedule',
	tags: ['Jobs'],
	summary: 'Preview the next five occurrences of a notebook schedule',
	description:
		'Returns UTC instants strictly after the server evaluation time. Does not save a job or predict queue admission, overlap handling or catch-up.',
	request: { params: NotebookIdParam, body: jsonBody(JobScheduleSchema) },
	responses: {
		200: jsonContent(
			z.object({
				success: z.literal(true),
				data: z.object({
					evaluated_at: utcTimestamp(),
					occurrences: z.array(utcTimestamp()).max(JOB_PREVIEW_LIMIT),
				}),
			}),
			'Upcoming occurrences, empty if the schedule never matches',
		),
		...commonErrors(),
		...errorResponses(403, 404, 422),
	},
});

const app = createApp();

app.openapi(preview, async (c) => {
	const { pid, nid } = c.req.valid('param');
	await authorizeJobNotebook(c.get('deps'), c.get('user'), pid, nid, 'notebook.write');
	return c.json({ success: true, data: previewJobSchedule(c.req.valid('json'), Date.now()) }, 200);
});

export default app;
