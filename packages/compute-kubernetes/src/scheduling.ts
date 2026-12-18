import { z } from 'zod';
import { remainingAnnotationBytes, validateAnnotationKey } from '@marimo-hub/compute-commons';
import { BadRequestError } from '@marimo-hub/core/errors';
import type { SandboxProvider } from '@marimo-hub/core/ports/sandbox';
import { reservedPodAnnotations, reservedPodLabels } from './podMetadata';
import { validateLabels } from './shared';
import type { KubernetesConfig } from './shared';

const choices = z.record(z.string(), z.array(z.string()).min(1));
const policySchema = z.strictObject({
	labels: choices.optional(),
	annotations: choices.optional(),
});
const kinds = policySchema.keyof().options;
const reserved = new Set<string>([...reservedPodLabels, ...reservedPodAnnotations]);

export function schedulingValidator(
	raw: string,
	{ extraLabels, podTemplate }: Pick<KubernetesConfig, 'extraLabels' | 'podTemplate'>,
): NonNullable<SandboxProvider['validateSchedulingMetadata']> {
	const policy = policySchema.parse(JSON.parse(raw));
	let remaining = remainingAnnotationBytes(
		Object.entries(podTemplate?.metadata?.annotations ?? {}),
	);
	let count = 0;
	for (const kind of kinds) {
		for (const [key, values] of Object.entries(policy[kind] ?? {})) {
			if (++count > 32) throw new Error('At most 32 scheduling keys are allowed');
			validateAnnotationKey(key);
			if (
				reserved.has(key) ||
				/^(hub\.marimo\.io|marimohub\.io)\//.test(key) ||
				Object.hasOwn(podTemplate?.metadata?.[kind] ?? {}, key) ||
				(kind === 'labels' && Object.hasOwn(extraLabels ?? {}, key))
			) {
				throw new Error(`Reserved or deployment-controlled scheduling key "${key}"`);
			}
			if (kind === 'labels') {
				for (const value of values) validateLabels({ [key]: value });
				continue;
			}
			const maxBytes = values.reduce((max, value) => Math.max(max, Buffer.byteLength(value)), 0);
			if (maxBytes > 1024) throw new Error(`Scheduling annotation "${key}" exceeds 1024 bytes`);
			remaining -= Buffer.byteLength(key) + maxBytes;
		}
	}
	// Reserve space for both sandbox IDs and the full notebook ID when its label is hashed.
	if (policy.annotations && remaining < 1024)
		throw new Error('Scheduling annotations leave too little room for Pod identity');
	return (metadata) => {
		for (const kind of kinds) {
			const approved = policy[kind];
			for (const [key, value] of Object.entries(metadata[kind] ?? {})) {
				if (!approved || !Object.hasOwn(approved, key) || !approved[key].includes(value))
					throw new BadRequestError(`Unapproved scheduling key or value in ${kind}: ${key}`);
			}
		}
	};
}
