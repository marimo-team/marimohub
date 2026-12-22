import { createRoute, z } from '@hono/zod-openapi';
import { SEARCH_KINDS, SearchRequestSchema } from '@marimo-hub/core/search';
import { commonErrors, createApp, errorResponses, jsonContent } from '../shared';
import { SearchResponse } from '../search/schema';
import { searchWorkspace } from '../search/operations';

const app = createApp();
app.openapi(
	createRoute({
		method: 'get',
		path: '/search',
		operationId: 'search.query',
		tags: ['Search'],
		summary: 'Search accessible projects and resources',
		request: {
			query: SearchRequestSchema.extend({
				limit: z.coerce.number().int().min(1).max(50).default(20),
				kinds: z
					.string()
					.openapi({
						description: `Comma-separated result kinds to include. Values: ${SEARCH_KINDS.join(', ')}.`,
						example: 'notebook,code',
					})
					.transform((s, ctx) => {
						const result = SearchRequestSchema.shape.kinds.safeParse(s.split(','));
						if (!result.success) {
							ctx.addIssue({ code: 'custom', message: 'Invalid search kinds' });
							return z.NEVER;
						}
						return result.data;
					})
					.optional(),
			}),
		},
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: SearchResponse }),
				'Search results and source coverage',
			),
			...commonErrors(),
			...errorResponses(404, 422, 429),
		},
	}),
	async (c) => {
		c.header('Cache-Control', 'no-store');
		const data = await searchWorkspace(
			c.get('deps'),
			c.get('user'),
			c.req.valid('query'),
			c.req.raw.signal,
		);
		return c.json({ success: true as const, data }, 200);
	},
);
export default app;
