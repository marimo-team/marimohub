import { z } from 'zod';
import { ValidationError } from '../../../errors';
import { defineIntegration } from '../sdk';
import { zSecret } from '../secretFields';
import { httpsEndpointField, secretHeadersField } from './common';

const weaveEndpoint = 'https://trace.wandb.ai/agents/otel/v1/traces';
export const chatTraceConfig = z.strictObject({
	destination: z.discriminatedUnion('type', [
		z.strictObject({
			type: z.literal('weave'),
			entity: z.string().trim().min(1).max(256).describe('W&B team or user name'),
			project: z.string().trim().min(1).max(256).describe('W&B project for these traces'),
			api_key: zSecret().describe('Forge API key for the destination project'),
			url: httpsEndpointField()
				.default(weaveEndpoint)
				.describe('Weave Agents OTLP traces endpoint'),
		}),
		z.strictObject({
			type: z.literal('otlp'),
			url: httpsEndpointField().describe('Full OTLP/HTTP protobuf traces endpoint'),
			headers: secretHeadersField().optional(),
			resource_attributes: z
				.record(z.string().min(1).max(256), z.string().max(1024))
				.optional()
				.describe('Resource attributes attached to each trace'),
		}),
	]),
});

export function traceDestination({ destination }: z.infer<typeof chatTraceConfig>) {
	const headers =
		destination.type === 'weave'
			? { 'wandb-api-key': destination.api_key }
			: Object.fromEntries((destination.headers ?? []).map(({ name, value }) => [name, value]));
	for (const [name, value] of Object.entries(headers)) {
		if (
			/^(host|connection|content-.*|transfer-encoding|trailer|upgrade|proxy-.*|expect|te)$/i.test(
				name,
			) ||
			/[^\u0020-\u007e]/.test(value)
		)
			throw new ValidationError('Invalid OTLP trace request header.');
	}
	const attributes: Record<string, string> =
		destination.type === 'weave'
			? { 'wandb.entity': destination.entity, 'wandb.project': destination.project }
			: (destination.resource_attributes ?? {});
	return {
		url: destination.url,
		headers,
		attributes,
		...(destination.type === 'weave' && { weave: true as const }),
	};
}

export const chatTraces = defineIntegration({
	kind: 'otlp_traces',
	title: 'OpenTelemetry traces',
	description:
		'Export project chat turns, model calls, and tool executions to Weave or an OTLP collector.',
	category: 'other',
	brand: { color: '#F5A800' },
	schemaVersion: 1,
	configSchema: chatTraceConfig,
	validate: (config) => {
		traceDestination(config);
	},
	render: () => ({}),
});
