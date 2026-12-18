import { z } from 'zod';
import { validateSchedulingMetadata } from './ports/sandbox';
import type { SandboxProvider } from './ports/sandbox';

export const SchedulingMetadataSchema = z.strictObject({
	labels: z.record(z.string(), z.string()).optional(),
	annotations: z.record(z.string(), z.string()).optional(),
});

export type SchedulingMetadata = z.infer<typeof SchedulingMetadataSchema>;

export function resolveSchedulingMetadata(
	provider: SandboxProvider,
	defaults: SchedulingMetadata | undefined,
	overrides: SchedulingMetadata | undefined,
): SchedulingMetadata | undefined {
	if (!defaults && !overrides) return;
	const result: SchedulingMetadata = {};
	for (const kind of ['labels', 'annotations'] as const) {
		const entries = { ...defaults?.[kind], ...overrides?.[kind] };
		if (Object.keys(entries).length > 0) result[kind] = entries;
	}
	if (!result.labels && !result.annotations) return;
	// Operators can revoke values between a metadata update and the next allocation.
	validateSchedulingMetadata(provider, result);
	return result;
}
