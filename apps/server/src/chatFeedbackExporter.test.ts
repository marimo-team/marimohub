import { afterEach, expect, it, vi } from 'vitest';
import { chatFeedbackExporter } from './chatFeedbackExporter';

const destination = {
	weave: true as const,
	url: 'https://example.test/traces/agents/otel/v1/traces',
	headers: { 'wandb-api-key': 'secret' },
	attributes: { 'wandb.entity': 'team', 'wandb.project': 'chat' },
};

afterEach(() => vi.unstubAllGlobals());

it('addresses the exported agent turn and purges a single feedback ID', async () => {
	const id = crypto.randomUUID();
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(Response.json({ id }))
		.mockResolvedValueOnce(Response.json({}));
	vi.stubGlobal('fetch', fetch);
	await expect(chatFeedbackExporter.create(destination, 'trace-id', 'down', 'alice')).resolves.toBe(
		id,
	);
	await chatFeedbackExporter.purge(destination, id);
	const [[createUrl, create], [purgeUrl, purge]] = fetch.mock.calls;
	expect(String(createUrl)).toBe('https://example.test/traces/feedback/create');
	expect(create).toMatchObject({
		redirect: 'error',
		headers: { authorization: `Basic ${Buffer.from('api:secret').toString('base64')}` },
	});
	expect(JSON.parse(String(create?.body))).toMatchObject({
		project_id: 'team/chat',
		creator: 'alice',
		feedback_type: 'wandb.agent_user_feedback',
		weave_ref: 'weave:///team/chat/agent_turn/trace-id',
		scorer_tags: ['👎'],
		payload: { emoji: '👎', scorer_tags: ['👎'] },
	});
	expect(String(purgeUrl)).toBe('https://example.test/traces/feedback/purge');
	expect(JSON.parse(String(purge?.body))).toEqual({
		project_id: 'team/chat',
		query: { $expr: { $eq: [{ $getField: 'id' }, { $literal: id }] } },
	});
});

it.each([
	[
		'forbidden',
		() => new Response('private upstream diagnostic', { status: 403 }),
		/delivery failed/,
	],
	['invalid JSON', () => new Response('{'), SyntaxError],
	['missing ID', () => Response.json({}), /id/],
	['invalid ID', () => Response.json({ id: 'unknown' }), /UUID/i],
	['oversized reply', () => new Response('x'.repeat(65537)), /byte limit/],
] as const)('rejects a %s feedback response', async (_name, response, error) => {
	vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()));
	await expect(chatFeedbackExporter.create(destination, 'trace', 'up', 'alice')).rejects.toThrow(
		error,
	);
});

it('skips HTTP for an unsupported Weave collector path', async () => {
	const fetch = vi.fn();
	vi.stubGlobal('fetch', fetch);
	await expect(
		chatFeedbackExporter.create(
			{ ...destination, url: 'https://example.test/custom' },
			'trace',
			'up',
			'alice',
		),
	).rejects.toThrow('Unsupported Weave endpoint');
	expect(fetch).not.toHaveBeenCalled();
});
