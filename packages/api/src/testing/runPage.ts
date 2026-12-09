import { z } from 'zod';
import { JobRunResponseSchema } from '../jobs/schemas';
export const runPage = z.object({
	items: z.array(JobRunResponseSchema.loose()),
	next_cursor: z.string().nullable(),
});
