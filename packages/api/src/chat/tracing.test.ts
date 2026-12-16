import { expect, it, vi } from 'vitest';
import { ChatTrace } from './tracing';

it('keeps skill names local to each load when other tools also take a name', () => {
	const trace = new ChatTrace('conversation', false, vi.fn());
	trace.tool('load_agent_skill', 'first', { name: 'analytics' })('complete');
	trace.tool('create_project', 'second', { name: 'Private project' })('complete');
	trace.tool('load_agent_skill', 'third', { name: 'data-cleaning' })('complete');

	expect(trace.batch.children.map((span) => span.attributes['marimohub.skill.name'])).toEqual([
		'analytics',
		undefined,
		'data-cleaning',
	]);
	expect(JSON.stringify(trace.batch)).not.toContain('Private project');
});
