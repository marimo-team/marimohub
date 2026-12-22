import { expect, it, vi } from 'vitest';
import { ChatTrace } from './tracing';

it('keeps the original tool grouping by default', () => {
	const trace = new ChatTrace('conversation', false, vi.fn());
	trace.tool('load_agent_skill', 'call', { name: 'analytics' })('complete');
	expect(trace.batch.children[0].attributes).toMatchObject({
		'gen_ai.tool.name': 'load_agent_skill',
		'marimohub.skill.name': 'analytics',
	});
});

it('groups skill and reference loads without exposing paths, bodies or other tool inputs', () => {
	const trace = new ChatTrace('conversation', false, vi.fn(), { splitSkillLoads: true });
	const name = 'a'.repeat(64);
	trace.tool('load_agent_skill', 'first', { name: 'analytics' })('complete');
	trace.tool('create_project', 'second', { name: 'private-project' })('complete');
	trace.tool('load_agent_skill', 'third', { name, path: 'references/private.md' })(
		'complete',
		'private body',
	);

	expect(
		trace.batch.children.map(({ attributes }) => [
			attributes['gen_ai.tool.name'],
			attributes['marimohub.skill.name'],
		]),
	).toEqual([
		['load_agent_skill:analytics', 'analytics'],
		['create_project', undefined],
		[`load_agent_skill:${name}`, name],
	]);
	expect(JSON.stringify(trace.batch)).not.toContain('private');
});

it.for([
	null,
	[],
	{},
	{ name: 42 },
	{ name: '' },
	{ name: '../private' },
	{ name: 'a:b' },
	{ name: 'private note' },
	{ name: 'Analytics' },
	{ name: 'a'.repeat(65) },
])('omits invalid skill metadata for %j in both modes', (args) => {
	for (const splitSkillLoads of [false, true]) {
		const trace = new ChatTrace('conversation', false, vi.fn(), { splitSkillLoads });
		trace.tool('load_agent_skill', 'call', args)('error', 'private result');
		const [span] = trace.batch.children;
		expect(span.failed).toBe(true);
		expect(span.attributes).toEqual({
			'gen_ai.tool.name': 'load_agent_skill',
			'gen_ai.tool.call.id': 'call',
			'marimohub.tool.outcome': 'error',
		});
	}
});

it('keeps ordinary tool names and redacts secrets when content capture is enabled', () => {
	const trace = new ChatTrace('conversation', true, vi.fn(), { splitSkillLoads: true });
	trace.tool('create_project', 'call', { name: 'analytics', password: 'private' })('uncertain', {
		token: 'private',
	});

	const { attributes } = trace.batch.children[0];
	expect(attributes['gen_ai.tool.name']).toBe('create_project');
	expect(attributes).not.toHaveProperty(['marimohub.skill.name']);
	expect(attributes['gen_ai.tool.call.arguments']).toBe(
		JSON.stringify({ name: 'analytics', password: '[Redacted]' }),
	);
	expect(attributes['gen_ai.tool.call.result']).toBe(JSON.stringify({ token: '[Redacted]' }));
});
