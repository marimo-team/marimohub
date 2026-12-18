import { z } from 'zod';

export const SchedulingMetadataSchema = z.strictObject({
	labels: z.record(z.string(), z.string()).optional(),
	annotations: z.record(z.string(), z.string()).optional(),
});

export type SchedulingMetadata = z.infer<typeof SchedulingMetadataSchema>;
