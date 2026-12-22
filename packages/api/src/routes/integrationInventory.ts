import { createRoute, z } from '@hono/zod-openapi';
import {
	BadRequestError,
	IntegrationId,
	IntegrationInventoryService,
	ProjectId,
} from '@marimo-hub/core';
import { utcTimestamp } from '@marimo-hub/core/string-formats';
import { requireIntegrations } from '../integrations/browse';
import { PaginationQuery, decodeCursor, paginate } from '../pagination';
import {
	authorizationService,
	commonErrors,
	createApp,
	errorResponses,
	jsonContent,
} from '../shared';

const ProjectIdSchema = z.string().regex(ProjectId.regex);

const InventoryRow = z
	.object({
		id: z.string().regex(IntegrationId.regex),
		scope: z.enum(['project', 'org']),
		kind: z.string(),
		name: z.string(),
		enabled: z.boolean(),
		updated_at: utcTimestamp(),
		projects: z.array(
			z.object({
				project_id: ProjectIdSchema,
				project_name: z.string().openapi({
					description:
						'Display name limited to 256 UTF-8 bytes, including a final ellipsis when shortened. Use project_id for navigation.',
				}),
				shadowed: z.boolean(),
			}),
		),
	})
	.openapi('IntegrationInventoryRow');

const InventoryPage = z
	.object({
		items: z.array(InventoryRow),
		next_cursor: z.string().nullable(),
		total: z.number().int().nonnegative(),
		coverage: z.object({
			partial: z.boolean(),
			projects_scanned: z.number().int().nonnegative(),
		}),
		facets: z.object({
			kinds: z.array(z.object({ kind: z.string(), count: z.number().int().positive() })),
		}),
	})
	.openapi('IntegrationInventoryPage');

const app = createApp();
app.openapi(
	createRoute({
		method: 'get',
		path: '/integrations/inventory',
		operationId: 'integrations.inventory.list',
		tags: ['Integrations'],
		summary: 'List connections across accessible projects',
		description:
			'Each page rechecks integration.read and token scope. Organization connections count once across authorized projects. Totals and kind counts span all pages of the current scan. If a read limit or deadline makes coverage partial, only fully scanned projects contribute. Use project_id to narrow the scan.',
		request: {
			query: PaginationQuery.extend({
				project_id: ProjectIdSchema.transform(ProjectId.parse).optional(),
			}),
		},
		responses: {
			200: jsonContent(
				z.object({ success: z.literal(true), data: InventoryPage }),
				'Connection summaries',
			),
			...commonErrors(),
			...errorResponses(400, 403, 404),
		},
	}),
	async (c) => {
		const deps = c.get('deps');
		const query = c.req.valid('query');
		const after = decodeCursor(query.cursor);
		if (after && (!IntegrationId.is(after[0]) || (after[1] !== 'org' && !ProjectId.is(after[1])))) {
			throw new BadRequestError('Invalid inventory cursor');
		}
		const inventory = new IntegrationInventoryService(
			deps.services.projects,
			requireIntegrations(deps),
			authorizationService(deps),
		);
		const { rows, coverage, facets } = await inventory.list(
			c.get('user'),
			query.project_id,
			c.req.raw.signal,
		);
		const page = paginate(rows, query, {
			// A rotation must not move an unseen connection ahead of the cursor.
			key: (row) => row.id,
			tiebreak: (row) => (row.scope === 'org' ? 'org' : row.projects[0].project_id),
		});
		c.header('Cache-Control', 'private, no-store');
		return c.json(
			{ success: true as const, data: { ...page, total: rows.length, coverage, facets } },
			200,
		);
	},
);

export default app;
