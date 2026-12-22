import { z } from '@hono/zod-openapi';
import {
	SEARCH_COVERAGE_STATUSES,
	SEARCH_KINDS,
	SearchHitSchema,
	SearchResponseSchema,
} from '@marimo-hub/core/search';
import { extensibleResponseEnum } from '../shared';

// Core schemas predate the OpenAPI extension. Preserve their bounds while
// allowing clients to receive new kinds and coverage statuses.
export const SearchResponse = z
	.object({
		...SearchResponseSchema.shape,
		items: z
			.array(
				z.object({
					...SearchHitSchema.shape,
					kind: extensibleResponseEnum(SEARCH_KINDS, 'notebook'),
				}),
			)
			.max(50),
		coverage: z
			.array(
				z.object({
					...SearchResponseSchema.shape.coverage.element.shape,
					status: extensibleResponseEnum(SEARCH_COVERAGE_STATUSES, 'complete'),
				}),
			)
			.max(100),
	})
	.openapi('SearchResponse');
