import type { ApiDeps } from '@marimo-hub/api';
import type { ChatTraceDestination } from '@marimo-hub/core';
import { readResponseBytes } from '@marimo-hub/core/response-body';
import { z } from 'zod';

async function post(
	destination: ChatTraceDestination,
	operation: 'create' | 'purge',
	fields: Record<string, unknown>,
) {
	const url = new URL(destination.url);
	const suffix = '/agents/otel/v1/traces';
	if (!destination.weave || !url.pathname.endsWith(suffix))
		throw new Error('Unsupported Weave endpoint');
	url.pathname = `${url.pathname.slice(0, -suffix.length)}/feedback/${operation}`;
	url.search = '';
	const signal = AbortSignal.timeout(5000);
	const credentials = Buffer.from(`api:${destination.headers['wandb-api-key']}`).toString('base64');
	const response = await fetch(url, {
		method: 'POST',
		redirect: 'error',
		signal,
		headers: {
			'content-type': 'application/json',
			authorization: `Basic ${credentials}`,
		},
		body: JSON.stringify({ project_id: projectId(destination), ...fields }),
	});
	if (!response.ok) {
		void response.body?.cancel().catch(() => {});
		throw new Error('Weave feedback delivery failed');
	}
	if (operation === 'purge') {
		await response.body?.cancel();
		return;
	}
	return JSON.parse(
		new TextDecoder().decode(await readResponseBytes(response, 65536, signal)),
	) as unknown;
}

function projectId(destination: ChatTraceDestination) {
	return `${destination.attributes['wandb.entity']}/${destination.attributes['wandb.project']}`;
}

export const chatFeedbackExporter: NonNullable<ApiDeps['chatFeedbackExporter']> = {
	async create(destination, traceId, rating, creator) {
		const emoji = rating === 'up' ? '👍' : '👎';
		const reply = await post(destination, 'create', {
			weave_ref: `weave:///${projectId(destination)}/agent_turn/${traceId}`,
			feedback_type: 'wandb.agent_user_feedback',
			scorer_tags: [emoji],
			scorer_tag_reasons: { [emoji]: 'Set by user' },
			scorer_tag_confidences: { [emoji]: 1 },
			payload: { emoji, scorer_tags: [emoji] },
			creator,
		});
		return z.object({ id: z.uuid() }).parse(reply).id;
	},
	async purge(destination, id) {
		await post(destination, 'purge', {
			query: { $expr: { $eq: [{ $getField: 'id' }, { $literal: id }] } },
		});
	},
};
