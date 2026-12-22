import { expect, it, vi } from 'vitest';
import { ChatTrace } from './tracing';

it('keeps skill names local to each load when other tools also take a name', () => {
	const trace = new ChatTrace('conversation', false, vi.fn());
	trace.tool('load_agent_skill', 'first', { name: 'analytics' })('complete');
	trace.tool('create_project', 'second', { name: 'private-project' })('complete');
	trace.tool('load_agent_skill', 'third', { name: 'data-cleaning' })('complete');

	expect(
		trace.batch.children.map(({ attributes }) => [
			attributes['gen_ai.tool.name'],
			attributes['marimohub.skill.name'],
		]),
	).toEqual([
		['load_agent_skill:analytics', 'analytics'],
		['create_project', undefined],
		['load_agent_skill:data-cleaning', 'data-cleaning'],
	]);
	expect(JSON.stringify(trace.batch)).not.toContain('private-project');
});

it.each([undefined, null, 42, '', '../private', 'a:b', 'Private note', 'a'.repeat(65)])(
	'keeps invalid skill name %j out of trace metadata',
	(name) => {
		const trace = new ChatTrace('conversation', false, vi.fn());
		trace.tool('load_agent_skill', 'call', { name })('error', 'private error');
		expect(trace.batch.children[0].attributes).toEqual({
			'gen_ai.tool.name': 'load_agent_skill',
			'gen_ai.tool.call.id': 'call',
			'marimohub.tool.outcome': 'error',
		});
	},
);

it('redacts skill results and ordinary tool secrets with content capture enabled', () => {
	const trace = new ChatTrace('conversation', true, vi.fn());
	const name = 'a'.repeat(64);
	trace.tool('load_agent_skill', 'first', { name })('complete', 'private instructions');
	trace.tool('create_project', 'second', { name, password: 'private' })('error', {
		token: 'private',
	});

	const [skill, project] = trace.batch.children;
	expect(skill.attributes['gen_ai.tool.name']).toBe(`load_agent_skill:${name}`);
	expect(skill.attributes['gen_ai.tool.call.result']).toBe(JSON.stringify('[Skill data omitted]'));
	expect(project.attributes['gen_ai.tool.call.result']).toBe(
		JSON.stringify({ token: '[Redacted]' }),
	);
	expect(JSON.stringify(trace.batch)).not.toContain('private');
});
