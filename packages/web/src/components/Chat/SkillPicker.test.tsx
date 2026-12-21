import { expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import type { ChatSkillSummary } from '@/api/conversations';
import { projectKeys } from '@/api/queryKeys';
import { stubApi } from '@/test/apiStub';
import { jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';
import {
	deferred,
	installChatPageHooks,
	record,
	saved,
	setup,
	textbox,
} from './ChatPage.testWorld';
import { SkillPicker } from './SkillPicker';

installChatPageHooks();

const skills = Array.from({ length: 120 }, (_, i): ChatSkillSummary => {
	const scope = i < 60 ? 'project' : 'org';
	const id = String(Math.floor(i / 10));
	return {
		ref: `${scope}:${id}:skill-${i}`,
		name: `skill-${i}`,
		description: i === 4 || i === 119 ? 'Compare sales forecasts' : 'Report benchmarks',
		source: { kind: 'agent_context', id, name: `Integration ${id}` },
		scope,
		revision: '1',
		access: { can_read: true, can_manage: scope === 'project', chat_writable: false },
		runtime_requirements: [],
	};
});

async function openSkills(user: ReturnType<typeof setupUser>) {
	const trigger = await screen.findByRole('button', { name: 'Add context' });
	await user.click(trigger);
	await user.click(screen.getByRole('menuitem', { name: 'Skills' }));
	return trigger;
}

async function openFirstSkill(detail: () => Response | Promise<Response>) {
	const user = setupUser();
	const onSelect = vi.fn();
	const onManage = vi.fn();
	stubApi({
		'/api/v1/projects/sales/chat-skills/': detail,
		'/api/v1/projects/sales/chat-skills': { skills: skills.slice(0, 2) },
	});
	renderWithClient(
		<SkillPicker
			pid="sales"
			transcript={[]}
			onClose={vi.fn()}
			onSelect={onSelect}
			onManage={onManage}
		/>,
	);
	await user.click(await screen.findByRole('option', { name: /Integration 0/ }));
	await user.click(screen.getByRole('option', { name: /skill-0/ }));
	return { user, onSelect, onManage };
}

it('searches all sources by name or description and reads only the chosen result', async () => {
	const skillResponse = vi.fn((path: string) =>
		path.endsWith('/chat-skills')
			? jsonOk({ skills })
			: jsonOk({ skill: { ...skills[119], content: 'Instructions for forecasts' } }),
	);
	const { user, writes } = setup({ skillResponse });
	await user.type(
		await screen.findByRole('textbox', { name: 'Message the project assistant' }),
		'Keep me',
	);
	expect(skillResponse).not.toHaveBeenCalled();
	const trigger = await openSkills(user);
	const search = await screen.findByRole('textbox', { name: 'Search skills' });
	expect(screen.getAllByRole('option')).toHaveLength(12);
	expect(screen.getByRole('option', { name: 'Integration 0 Project 10' })).toBeVisible();
	await user.type(search, 'SKILL-119');
	expect(screen.getAllByRole('option')).toHaveLength(1);
	await user.clear(search);
	await user.type(search, 'forecast');
	expect(screen.getAllByRole('option')).toHaveLength(2);
	expect(screen.getByRole('option', { name: /skill-4 Integration 0 · Project/ })).toBeVisible();
	expect(skillResponse).toHaveBeenCalledOnce();
	await user.click(screen.getByRole('option', { name: /skill-119 Integration 11 · Organization/ }));
	expect(await screen.findByText('Instructions for forecasts')).toBeVisible();
	expect(skillResponse).toHaveBeenLastCalledWith(
		'/api/v1/projects/sales/chat-skills/org%3A11%3Askill-119',
	);
	await user.click(screen.getByRole('button', { name: 'Back to results' }));
	expect(screen.getByRole('textbox', { name: 'Search skills' })).toHaveValue('forecast');
	await user.click(screen.getByRole('button', { name: 'Close' }));
	await waitFor(() => expect(trigger).toHaveFocus());
	expect(textbox()).toHaveValue('Keep me');
	expect(writes).toEqual([]);
});

function pendingConversation() {
	const pending = deferred<Response>();
	const { user } = setup({
		route: saved,
		detailResponse: pending.promise,
		skillResponse: () => jsonOk({ skills }),
	});
	return { user, pending };
}

it('keeps keyboard focus and search when a pending conversation opens the empty layout', async () => {
	const { user, pending } = pendingConversation();
	const trigger = await screen.findByRole('button', { name: 'Add context' });
	trigger.focus();
	await user.keyboard('{Enter}');
	expect(screen.getByRole('menuitem', { name: /Open notebook/ })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
	await user.keyboard('{Enter}');
	const search = await screen.findByRole('textbox', { name: 'Search skills' });
	await waitFor(() => expect(search).toHaveFocus());
	await user.keyboard('{ArrowDown}{Enter}');
	expect(await screen.findByRole('button', { name: 'All sources' })).toBeVisible();
	expect(screen.getAllByRole('option')).toHaveLength(10);
	await user.keyboard('{Escape}');
	expect(screen.getAllByRole('option')).toHaveLength(12);
	await user.keyboard('forecast');
	await act(async () => pending.resolve(jsonOk({ conversation: { ...record, messages: [] } })));
	await screen.findByText('What should we build, Ada?');
	expect(screen.getByRole('dialog', { name: 'Skills' })).toBeVisible();
	expect(search).toHaveValue('forecast');
	expect(search).toHaveFocus();
	expect(screen.getAllByRole('option')).toHaveLength(2);
	await user.keyboard('{Escape}{Escape}');
	await waitFor(() => expect(screen.getByRole('button', { name: 'Add context' })).toHaveFocus());
});

it('keeps the picker usable when the conversation fails to load', async () => {
	const { user, pending } = pendingConversation();
	const trigger = await openSkills(user);
	const search = await screen.findByRole('textbox', { name: 'Search skills' });
	await user.type(search, 'skill-119');
	await act(async () => pending.resolve(jsonError('NOT_FOUND', 'Conversation not found', 404)));
	await screen.findByText('Conversation not found');
	expect(search).toHaveFocus();
	expect(screen.getByRole('option', { name: /skill-119/ })).toBeVisible();
	await user.keyboard('{Escape}{Escape}');
	await waitFor(() => expect(trigger).toHaveFocus());
	await user.click(trigger);
	expect(screen.getByRole('menuitem', { name: /Open notebook/ })).toHaveAttribute(
		'aria-disabled',
		'true',
	);
});

function savedLoads(...loads: { name: string; output?: string }[]) {
	return jsonOk({
		conversation: {
			...record,
			messages: [
				{
					id: 'a',
					role: 'assistant',
					metadata: { created_at: record.created_at },
					parts: loads.map(({ name, output }, i) => ({
						type: 'dynamic-tool',
						toolName: 'load_agent_skill',
						toolCallId: String(i),
						state: 'output-available',
						input: JSON.stringify({ name }),
						output,
					})),
				},
			],
		},
	});
}

const limit = { code: 'TOOL_LIMIT', message: 'Tool call budget exhausted.' };

it('excludes rejected loads from recents while keeping the last successful load', async () => {
	const { user } = setup({
		route: saved,
		skillResponse: () => jsonOk({ skills }),
		detailResponse: savedLoads(
			{ name: 'skill-0', output: JSON.stringify('Explain TOOL_LIMIT in the report') },
			{ name: 'skill-1', output: JSON.stringify(limit, null, 2) },
			{ name: 'skill-2', output: '{"code":"TOOL_LIM…' },
			{ name: 'skill-3' },
		),
	});
	await openSkills(user);
	await screen.findByText('Recently used');
	expect(screen.getByRole('option', { name: /skill-0 / })).toBeVisible();
	expect(screen.queryByRole('option', { name: /skill-[123] / })).toBeNull();
	await user.type(screen.getByRole('textbox', { name: 'Search skills' }), 'skill-1');
	expect(screen.getByRole('option', { name: /skill-1 / })).toBeVisible();
});

it('omits the recent section for failed calls and incomplete tool previews', async () => {
	stubApi({ '/api/v1/projects/sales/chat-skills': { skills } });
	const call = {
		type: 'dynamic-tool' as const,
		toolName: 'load_agent_skill',
		input: { name: 'skill-0' },
	};
	renderWithClient(
		<SkillPicker
			pid="sales"
			onClose={vi.fn()}
			transcript={[
				{
					id: 'a',
					role: 'assistant',
					parts: [
						{ ...call, toolCallId: 'limit', state: 'output-available', output: limit },
						{
							...call,
							toolCallId: 'error',
							state: 'output-error',
							errorText: 'Could not load skill',
						},
						{
							...call,
							toolCallId: 'partial',
							state: 'output-available',
							input: '{"name":"skill…',
							output: 'Instructions',
						},
					],
				},
			]}
		/>,
	);
	await screen.findByRole('option', { name: /Integration 0/ });
	expect(screen.queryByText('Recently used')).toBeNull();
});

it('matches recent loads to current skills without requesting restricted instructions', async () => {
	const restricted = {
		...skills[0],
		access: { can_read: false, can_manage: false, chat_writable: false },
	};
	const skillResponse = vi.fn(() => jsonOk({ skills: [restricted] }));
	const { user } = setup({
		route: saved,
		skillResponse,
		detailResponse: savedLoads(
			...['skill-0', 'removed', 'skill-0'].map((name) => ({ name, output: 'done' })),
		),
	});
	await openSkills(user);
	expect(await screen.findByText('Recently used')).toBeVisible();
	expect(screen.getAllByRole('option')).toHaveLength(2);
	expect(screen.queryByText('Report benchmarks')).toBeNull();
	await user.click(screen.getByRole('option', { name: /skill-0/ }));
	expect(screen.getByText(/don’t have permission/)).toBeVisible();
	expect(skillResponse).toHaveBeenCalledOnce();
});

it('shows loading, retry and empty states independently of chat', async () => {
	const pending = deferred<Response>();
	const { user } = setup({
		skillResponse: vi
			.fn()
			.mockReturnValueOnce(pending.promise)
			.mockImplementation(() => jsonOk({ skills: [] })),
	});
	await openSkills(user);
	expect(await screen.findByText('Loading skills…')).toBeVisible();
	pending.resolve(jsonError('UNAVAILABLE', 'private diagnostics'));
	await user.click(await screen.findByRole('button', { name: 'Try again' }));
	expect(await screen.findByText(/No skills are available/)).toBeVisible();
});

it('only invokes the supplied selection callback on an explicit action', async () => {
	const { user, onSelect, onManage } = await openFirstSkill(() =>
		jsonOk({ skill: { ...skills[0], content: 'Details' } }),
	);
	expect(await screen.findByText('Details')).toBeVisible();
	expect(onSelect).not.toHaveBeenCalled();
	expect(screen.getByRole('button', { name: 'Manage integration' })).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Use skill' }));
	expect(onSelect).toHaveBeenCalledWith(skills[0]);
	expect(onManage).not.toHaveBeenCalled();
});

it('restores focus and scroll for both levels and lets the keyboard scroll instructions', async () => {
	const { user } = setup({
		skillResponse: (path) =>
			path.endsWith('/chat-skills')
				? jsonOk({ skills })
				: jsonOk({ skill: { ...skills[119], content: 'Long instructions '.repeat(500) } }),
	});
	await openSkills(user);
	const list = await screen.findByRole('listbox');
	list.scrollTop = 113;
	await user.click(screen.getByRole('option', { name: /Integration 11 Organization/ }));
	await waitFor(() => expect(list.scrollTop).toBe(0));
	list.scrollTop = 240;
	await user.click(screen.getByRole('option', { name: /skill-119/ }));
	const details = await screen.findByRole('region', { name: 'Skills details' });
	await waitFor(() => expect(details).toHaveTextContent('Long instructions'));
	await user.tab();
	expect(details).toHaveFocus();
	await user.keyboard('{Escape}');
	const search = screen.getByRole('textbox', { name: 'Search skills' });
	expect(search).toHaveFocus();
	await waitFor(() => expect(list.scrollTop).toBe(240));
	await user.click(screen.getByRole('button', { name: 'All sources' }));
	expect(search).toHaveFocus();
	await waitFor(() => expect(list.scrollTop).toBe(113));
});

it('handles empty searches, whitespace, and global matches outside the open source', async () => {
	const { user, writes } = setup({ skillResponse: () => jsonOk({ skills }) });
	await openSkills(user);
	await user.click(await screen.findByRole('option', { name: /Integration 0 Project/ }));
	const search = screen.getByRole('textbox', { name: 'Search skills' });
	await user.type(search, ' missing ');
	expect(await screen.findByText('No matches found')).toBeVisible();
	await user.keyboard('{Enter}');
	await user.click(screen.getByRole('button', { name: 'Clear search' }));
	expect(search).toHaveFocus();
	await user.type(search, '  ');
	expect(screen.getAllByRole('option')).toHaveLength(12);
	await user.keyboard('SKILL-119 ');
	expect(screen.getByRole('option', { name: /skill-119/ })).toBeVisible();
	await user.keyboard('{Escape}');
	expect(search).toHaveValue('');
	expect(writes).toEqual([]);
});

it.each([
	['revoked access', () => jsonError('FORBIDDEN', 'private diagnostics', 403)],
	['removed skill', () => jsonError('NOT_FOUND', 'private diagnostics', 404)],
	[
		'changed revision',
		() => jsonOk({ skill: { ...skills[0], revision: '2', content: 'private instructions' } }),
	],
	[
		'different reference',
		() => jsonOk({ skill: { ...skills[1], content: 'private instructions' } }),
	],
] as const)('withholds actions and content after a detail read with %s', async (_, respond) => {
	const pending = deferred<Response>();
	const { user } = await openFirstSkill(() => pending.promise);
	expect(await screen.findByText('Loading instructions…')).toBeVisible();
	pending.resolve(respond());
	expect(await screen.findByRole('alert')).toHaveTextContent('unavailable');
	expect(screen.queryByText(/private/)).toBeNull();
	expect(screen.queryByRole('button', { name: 'Manage integration' })).toBeNull();
	expect(screen.queryByRole('button', { name: 'Use skill' })).toBeNull();
	await user.keyboard('{Escape}');
	expect(screen.getByRole('option', { name: /skill-0/ })).toBeVisible();
});

it('does not retain readable instructions when a catalog refresh removes access', async () => {
	const { client, user } = setup({
		skillResponse: vi
			.fn()
			.mockImplementationOnce(() => jsonOk({ skills: [skills[0]] }))
			.mockImplementationOnce(() =>
				jsonOk({ skill: { ...skills[0], content: 'Previously visible' } }),
			)
			.mockImplementation(() =>
				jsonOk({
					skills: [
						{ ...skills[0], access: { can_read: false, can_manage: false, chat_writable: false } },
					],
				}),
			),
	});
	await openSkills(user);
	await user.click(await screen.findByRole('option', { name: /Integration 0/ }));
	await user.click(screen.getByRole('option', { name: /skill-0/ }));
	expect(await screen.findByText('Previously visible')).toBeVisible();
	const queryKey = [...projectKeys.integrations('sales'), 'chat-skills'];
	await client.invalidateQueries({ queryKey, exact: true });
	expect(await screen.findByText(/don’t have permission/)).toBeVisible();
	expect(screen.queryByText('Previously visible')).toBeNull();
	await waitFor(() =>
		expect(client.getQueriesData({ queryKey })).not.toContainEqual([
			expect.anything(),
			{ skill: expect.objectContaining({ content: 'Previously visible' }) },
		]),
	);
	expect(screen.queryByText('Report benchmarks')).toBeNull();
});

it('ignores a late detail response after opening another skill and uses current manager access', async () => {
	const first = deferred<Response>();
	const second = {
		...skills[1],
		access: { ...skills[1].access, can_manage: false },
		content: 'Current instructions',
	};
	const { user } = await openFirstSkill(
		vi
			.fn()
			.mockReturnValueOnce(first.promise)
			.mockImplementation(() => jsonOk({ skill: second })),
	);
	await screen.findByText('Loading instructions…');
	await user.keyboard('{Escape}');
	await user.click(screen.getByRole('option', { name: /skill-1/ }));
	expect(await screen.findByText('Current instructions')).toBeVisible();
	await act(async () =>
		first.resolve(jsonOk({ skill: { ...skills[0], content: 'Stale instructions' } })),
	);
	expect(screen.queryByText('Stale instructions')).toBeNull();
	expect(screen.getByText('Current instructions')).toBeVisible();
	expect(screen.queryByRole('button', { name: 'Manage integration' })).toBeNull();
});
