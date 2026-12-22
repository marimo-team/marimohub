import { expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { Skill } from '@/lib/agentSkills';
import type { SkillDraft } from '@marimo-hub/core/chat/skill-draft';
import type { ChatSkillSummary } from '@/api/conversations';
import { projectKeys } from '@/api/queryKeys';
import { agentContext } from '../../../../core/src/services/integrations/kinds/agentContext';
import { IntegrationRegistry } from '../../../../core/src/services/integrations/registry';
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

async function chooseFirstSkill(user: ReturnType<typeof setupUser>) {
	await user.click(await screen.findByRole('option', { name: /Integration 0/ }));
	await user.click(await screen.findByRole('option', { name: /skill-0/ }));
}

async function openFirstSkill(detail: () => Response | Promise<Response>) {
	const user = setupUser();
	const onSelect = vi.fn();

	stubApi(
		{
			'/api/v1/projects/sales': { your_role: 'manager' },
			'/api/v1/integrations/kinds': [kind],
			'/api/v1/projects/sales/chat-skills/': detail,
			'/api/v1/projects/sales/chat-skills': { skills: skills.slice(0, 2) },
		},
		{ capabilities: { integrations: { available: true } } },
	);
	renderWithClient(
		<SkillPicker pid="sales" transcript={[]} onClose={vi.fn()} onSelect={onSelect} />,
	);
	await chooseFirstSkill(user);
	return { user, onSelect };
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
	stubApi({
		'/api/v1/projects/sales': { your_role: 'manager' },
		'/api/v1/integrations/kinds': [kind],
		'/api/v1/projects/sales/chat-skills': { skills },
	});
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
	const { user, onSelect } = await openFirstSkill(() =>
		jsonOk({ skill: { ...skills[0], content: 'Details' } }),
	);
	expect(await screen.findByText('Details')).toBeVisible();
	expect(onSelect).not.toHaveBeenCalled();
	expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible();
	await user.click(screen.getByRole('button', { name: 'Use skill' }));
	expect(onSelect).toHaveBeenCalledWith(skills[0]);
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
	expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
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
	await chooseFirstSkill(user);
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
	expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
});

it('combines menu and slash pins, removes a chip and restores a failed draft', async () => {
	const { user, writes } = setup({
		route: saved,
		skillResponse: (path) =>
			path.endsWith('/chat-skills')
				? jsonOk({ skills: skills.slice(0, 3) })
				: jsonOk({ skill: { ...skills[0], content: 'Instructions' } }),
		streamResponse: async () => jsonError('VALIDATION_ERROR', 'Skill changed', 422),
	});
	await screen.findByText('Persisted project findings');
	await openSkills(user);
	await chooseFirstSkill(user);
	await user.click(await screen.findByRole('button', { name: 'Use skill' }));
	await user.type(textbox(), 'Review /sk');
	await screen.findByRole('option', { name: /skill-1/ });
	await user.keyboard('{ArrowDown}{Enter}');
	expect(textbox()).toHaveValue('Review ');
	expect(writes).toHaveLength(0);
	await user.type(textbox(), '/');
	await user.click(await screen.findByRole('option', { name: /skill-1/ }));
	await user.click(screen.getByRole('button', { name: 'Remove skill skill-1' }));
	await user.click(screen.getByRole('button', { name: 'Send message' }));
	await screen.findByText('Skill changed');
	expect(textbox()).toHaveValue('Review');
	expect(screen.getAllByRole('button', { name: /Remove skill/ })).toHaveLength(2);
	expect(writes[0].body).toEqual({
		content: 'Review',
		selections: {
			skills: [skills[0], skills[2]].map(({ name, ref, revision }) => ({ name, ref, revision })),
		},
	});
});

it('keeps slash text on failed lookup and allows Escape to send it literally', async () => {
	const { user, writes } = setup({
		route: saved,
		skillResponse: () => jsonError('FORBIDDEN', 'private diagnostics', 403),
	});
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Look at /audit');
	await screen.findByText('Skills are unavailable.');
	await user.keyboard('{Enter}');
	expect(textbox()).toHaveValue('Look at /audit');
	expect(writes).toEqual([]);
	await user.keyboard('{Escape}{Enter}');
	await waitFor(() => expect(writes[0]?.body).toEqual({ content: 'Look at /audit' }));
});

it('prioritizes the exact name, preserves surrounding text and ignores URL paths', async () => {
	const skillResponse = vi.fn(() => jsonOk({ skills: [skills[10], skills[1]] }));
	const { user } = setup({ skillResponse });
	await screen.findByRole('textbox', { name: 'Message the project assistant' });
	await user.type(textbox(), 'See https://example.org/skill-10');
	expect(skillResponse).not.toHaveBeenCalled();
	await user.clear(textbox());
	await user.type(textbox(), 'Review  today');
	(textbox() as HTMLTextAreaElement).setSelectionRange(7, 7);
	await user.keyboard('/skill-1');
	expect(textbox()).toHaveValue('Review /skill-1 today');
	await screen.findByRole('option', { name: /skill-10/ });
	await user.keyboard('{Tab}');
	expect(screen.getByRole('button', { name: 'Remove skill skill-1' })).toBeVisible();
	expect(textbox()).toHaveValue('Review  today');
	await user.keyboard('sales ');
	expect(textbox()).toHaveValue('Review sales  today');
});

it('marks only the changed pin after reload and clears the warning on explicit reselection', async () => {
	const requested = skills.slice(0, 2).map(({ name, revision, ref }) => ({ name, revision, ref }));
	const { user } = setup({
		route: saved,
		skillResponse: () => jsonOk({ skills: [{ ...skills[0], revision: '2' }] }),
		detailResponse: jsonOk({
			conversation: {
				...record,
				continuation: {
					status: 'paused',
					reason: 'interrupted',
					task: 'Review',
					observations: [],
					unresolved_calls: [],
				},
				messages: [
					{
						id: 'ask',
						role: 'user',
						parts: [{ type: 'text', text: 'Review' }],
						metadata: { created_at: record.created_at, requested_skills: requested },
					},
					{
						id: 'issue',
						role: 'assistant',
						parts: [],
						metadata: {
							created_at: record.created_at,
							skill_issue: { reason: 'unavailable', names: ['skill-0'] },
						},
					},
				],
			},
		}),
	});
	expect(await screen.findByRole('alert')).toHaveTextContent('/skill-0');
	expect(screen.queryByRole('button', { name: 'Continue task' })).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Use message as draft' }));
	const stale = screen.getByRole('button', {
		name: 'Remove skill skill-0 (changed or unavailable)',
	});
	expect(screen.getByRole('button', { name: 'Remove skill skill-1' })).toBeVisible();
	await user.click(stale);
	await user.type(textbox(), ' /skill-0');
	await screen.findByRole('option', { name: /skill-0/ });
	await user.keyboard('{Enter}');
	expect(screen.getByRole('button', { name: 'Remove skill skill-0' })).toBeVisible();
});

it('shows a new claim error after the saved transcript returns to a previous skill issue', async () => {
	const { user } = setup({
		route: saved,
		streamResponse: async () => jsonError('CONFLICT', 'Another response is running', 409),
		detailResponse: () =>
			jsonOk({
				conversation: {
					...record,
					messages: [
						...record.messages,
						{
							id: 'old-issue',
							role: 'assistant',
							parts: [],
							metadata: {
								created_at: record.created_at,
								skill_issue: { reason: 'unavailable', names: ['old'] },
							},
						},
					],
				},
			}),
	});
	await screen.findByText(/Changed or unavailable/);
	await user.type(textbox(), 'Try another task{Enter}');
	await screen.findByText('Another response is running');
	await waitFor(() => expect(textbox()).toHaveValue('Try another task'));
	expect(screen.getByText('Another response is running')).toBeVisible();
});
it('preserves the slash token at the skill limit without sending or looking up another skill', async () => {
	const requested = skills.slice(0, 16).map(({ name, ref, revision }) => ({ name, ref, revision }));
	const skillResponse = vi.fn(() => jsonOk({ skills }));
	const { user, writes } = setup({
		route: saved,
		skillResponse,
		detailResponse: jsonOk({
			conversation: {
				...record,
				messages: [
					{
						id: 'ask',
						role: 'user',
						parts: [{ type: 'text', text: 'Review' }],
						metadata: { created_at: record.created_at, requested_skills: requested },
					},
				],
			},
		}),
	});
	await user.click(await screen.findByRole('button', { name: 'Use message as draft' }));
	await user.type(textbox(), ' /skill-16{Enter}');
	expect(textbox()).toHaveValue('Review /skill-16');
	expect(screen.getByText('Remove a skill before adding another.')).toBeVisible();
	expect(skillResponse).not.toHaveBeenCalled();
	expect(writes).toEqual([]);
});

const registry = new IntegrationRegistry();
registry.register(agentContext);
const kind = {
	...registry.describe('agent_context'),
	secret_sources: { inline: true, references: [] },
};
const entry = {
	id: '0',
	name: 'team',
	kind: 'agent_context',
	scope: 'project',
	enabled: true,
	current_version: 1,
	updated_at: '2026-12-01T00:00:00Z',
};
const config = {
	instructions: 'Keep shared settings',
	skills: [{ name: 'skill-0', content: 'Original' }],
};
const button = (name: string) => screen.findByRole('button', { name });

function managementSetup(
	options: {
		messages?: unknown[];
		repositories?: unknown[];
		role?: string;
		save?: () => Response | Promise<Response>;
		afterSave?: () => Response;
		detail?: { instructions: string; skills: Skill[]; allow_skill_updates_from_chat?: boolean };
		versions?: (url: string) => Response;
		entries?: (typeof entry)[];
		catalog?: ChatSkillSummary[];
		version?: number;
	} = {},
) {
	let role = options.role ?? 'manager';
	const requests: Request[] = [];
	const created = { ...entry, id: '1', name: 'guides' };
	const updated = { ...entry, current_version: 2 };
	const afterSave = () => {
		const creating = requests[0].method === 'POST';
		const target = creating ? created : updated;
		const skill = {
			...skills[0],
			name: 'guide',
			ref: `project:${target.id}:guide`,
			revision: String(target.current_version),
			source: { kind: 'agent_context', id: target.id, name: target.name },
		};
		return jsonOk({ skills: [{ ...skills[0], revision: creating ? '1' : '2' }, skill] });
	};
	const world = setup({
		route: saved,
		projectRole: () => role,
		detailResponse: options.messages
			? () =>
					jsonOk({
						conversation: {
							...record,
							messages: options.messages,
							repositories: options.repositories,
						},
					})
			: undefined,
		skillResponse: (path) =>
			path.endsWith('/chat-skills')
				? requests.length > 0
					? (options.afterSave ?? afterSave)()
					: jsonOk({ skills: options.catalog ?? [skills[0]] })
				: jsonOk({ skill: { ...(options.catalog?.[0] ?? skills[0]), content: 'Original' } }),
		integrationResponse: (request) => {
			if (request.method !== 'GET') {
				requests.push(request);
				return options.save?.() ?? jsonOk(request.method === 'POST' ? created : updated);
			}
			if (request.url.includes('/kinds')) return jsonOk([kind]);
			if (request.url.endsWith('/inherited-settings'))
				return jsonOk({ kind: 'agent_context', skills: [] });
			if (request.url.includes('/versions') && options.versions)
				return options.versions(request.url);
			if (request.url.endsWith('/0'))
				return jsonOk({
					...entry,
					current_version: options.version ?? 1,
					config: options.detail ?? config,
				});
			return jsonOk({
				items: options.entries ?? [
					entry,
					{ ...entry, scope: 'org', name: 'inherited', id: 'org', shadowed: true },
				],
				next_cursor: null,
			});
		},
	});
	return {
		...world,
		requests,
		revoke: () => {
			role = 'editor';
		},
	};
}

async function importGuide() {
	const content = '---\nname: guide\ndescription: Guide\n---\n# Guide';
	const file = Object.defineProperty(new File([content], 'SKILL.md'), 'arrayBuffer', {
		value: async () => new TextEncoder().encode(content).buffer,
	});
	fireEvent.change(await screen.findByLabelText('Skill file'), { target: { files: [file] } });

	return content;
}

it('imports into a new integration and offers one-click use without sending or losing the draft', async () => {
	const { user, writes, requests } = managementSetup();
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Review /skill-0');
	await user.click(await screen.findByRole('option', { name: /skill-0/ }));
	await user.upload(
		screen.getByLabelText('Choose attachments'),
		new File(['a,b'], 'sales.csv', { type: 'text/csv' }),
	);
	await button('Preview sales.csv');
	await openSkills(user);
	await user.click(await button('Import skills'));
	await user.click(await button('New integration'));
	const content = await importGuide();
	await user.click(await button('Import selected (1)'));
	await user.type(await screen.findByLabelText('Integration name'), 'guides');
	expect(screen.getByText(/everyone in this project/)).toBeVisible();
	await user.click(await button('Save skills'));
	const use = await button('Use guide');
	expect(requests).toHaveLength(1);
	expect(requests[0].method).toBe('POST');
	expect(await requests[0].json()).toMatchObject({
		kind: 'agent_context',
		name: 'guides',
		config: { skills: [{ name: 'guide', content }] },
	});
	await waitFor(() => expect(screen.getByRole('textbox', { name: 'Search skills' })).toHaveFocus());
	await user.click(use);
	expect(textbox()).toHaveValue('Review ');
	expect(await button('Remove skill skill-0')).toBeVisible();
	expect(await button('Remove skill guide')).toBeVisible();
	expect(await button('Preview sales.csv')).toBeVisible();
	expect(screen.getByText('Persisted project findings')).toBeVisible();
	expect(writes).toEqual([]);
});

it.each(['conflict', 'denial'] as const)(
	'preserves edits and conversation on %s and cancellation',
	async (reason) => {
		const { user, writes, requests, revoke } = managementSetup({
			save: () => jsonError('PRECONDITION_FAILED', 'Concurrent update', 412),
			afterSave: () => jsonOk({ skills: [skills[0]] }),
		});
		await screen.findByText('Persisted project findings');
		await user.type(textbox(), 'Unsent message');
		await editFirst(user);
		const markdown = await screen.findByLabelText('SKILL.md');
		await user.type(markdown, ' draft');
		if (reason === 'denial') revoke();
		await user.click(await button('Save skills'));
		if (reason === 'denial') {
			expect(await screen.findByText(/Could not confirm permission/)).toBeVisible();
			expect(requests).toHaveLength(0);
		} else {
			expect(await screen.findByText(/changed while you were editing/)).toBeVisible();
			expect(requests[0].headers.get('if-match')).toBe(JSON.stringify(entry.updated_at));
			expect(await requests[0].json()).toMatchObject({
				config: { ...config, skills: [{ name: 'skill-0', content: 'Original draft' }] },
			});
			expect(await button('Save skills')).toBeDisabled();
		}
		expect(markdown).toHaveValue('Original draft');
		await user.click(await button('Cancel'));
		await user.click(await button('Discard changes'));
		await user.click(await button('Close'));
		expect(textbox()).toHaveValue('Unsent message');
		expect(screen.getByText('Persisted project findings')).toBeVisible();
		expect(writes).toEqual([]);
	},
);

it('creates a skill in a project integration without replacing its settings or sending', async () => {
	const { user, requests, writes } = managementSetup();
	await screen.findByText('Persisted project findings');
	await openSkills(user);
	await user.click(await button('New skill'));
	const team = await button('team');
	expect(screen.queryByRole('button', { name: 'inherited' })).toBeNull();
	await user.click(team);
	const name = await screen.findByLabelText('Skill name');
	await user.clear(name);
	await user.type(name, 'guide');
	await user.type(screen.getByLabelText('SKILL.md'), 'Keep it short.');
	await user.click(await button('Save skills'));
	await button('Use guide');
	expect(requests[0].method).toBe('PATCH');
	expect(await requests[0].json()).toMatchObject({
		config: {
			...config,
			skills: [
				...config.skills,
				{ name: 'guide', content: expect.stringContaining('Keep it short.') },
			],
		},
	});
	expect(writes).toEqual([]);
});

async function editFirst(user: ReturnType<typeof setupUser>) {
	await openSkills(user);
	await chooseFirstSkill(user);
	await user.click(await button('Edit'));
}

async function saveFirstEdit(user: ReturnType<typeof setupUser>) {
	await editFirst(user);
	await user.type(await screen.findByLabelText('SKILL.md'), ' draft');
	await user.click(await button('Save skills'));
}

const bundledSkill = {
	...config.skills[0],
	files: [{ path: 'references/metrics.md', base64: btoa('Current metrics') }],
};

it.each([true, false])(
	'preserves the bundle and assistant opt-in (%s) on a manual edit',
	async (enabled) => {
		const detail = { ...config, allow_skill_updates_from_chat: enabled, skills: [bundledSkill] };
		const warning = 'Assets are unavailable in project chat.';
		const { user, requests } = managementSetup({
			detail,
			catalog: [{ ...skills[0], runtime_warnings: [warning] }],
		});
		await openSkills(user);
		await chooseFirstSkill(user);
		expect(await screen.findByText(warning)).toBeVisible();
		await user.click(await button('Edit'));
		expect(await screen.findByText('references/metrics.md')).toBeVisible();
		expect(screen.queryByLabelText('Allow skill updates from chat')).toBeNull();
		await user.type(screen.getByLabelText('SKILL.md'), ' draft');
		await user.click(await button('Save skills'));
		await button('Use skill-0');
		expect(await requests[0].json()).toHaveProperty('config', {
			...detail,
			skills: [{ ...bundledSkill, content: 'Original draft' }],
		});
	},
);

it('requires reselection after restoring only a supporting file from Chat history', async () => {
	const before = {
		...bundledSkill,
		files: [{ ...bundledSkill.files[0], base64: btoa('Earlier metrics') }],
	};
	const detail = { ...config, allow_skill_updates_from_chat: true, skills: [bundledSkill] };
	const current = { ...skills[0], revision: '2' };
	const { user, requests, writes } = managementSetup({
		catalog: [current],
		detail,
		version: 2,
		versions: (url) =>
			url.endsWith('/versions/1')
				? jsonOk(
						{ current_version: 2, updated_at: entry.updated_at, selected: { skills: [before] } },
						{ headers: { etag: '"comparison"' } },
					)
				: jsonOk({
						items: [bundledSkill, before].map((skill, index) => ({
							version: 2 - index,
							skill_index: [{ name: skill.name, digest: String(index) }],
							created_by: 'alex',
							created_at: entry.updated_at,
						})),
						next_cursor: null,
					}),
		save: () => jsonOk({ ...entry, current_version: 3 }),
		afterSave: () => jsonOk({ skills: [{ ...current, revision: '3' }] }),
	});
	await pinFirst(user);
	await editFirst(user);
	await user.click(await button('History'));
	await user.click(await screen.findByRole('button', { name: /v2 · Edited/ }));
	expect(await screen.findByText('SKILL.md is unchanged.')).toBeVisible();
	await user.click(await screen.findByRole('button', { name: /v1 · Added/ }));
	await user.click(await button('Preview restore'));
	await user.click(await button('Restore skill'));
	await screen.findByRole('dialog', { name: 'Skills' });
	await user.click(await button('Close'));
	expect(await requests[0].json()).toHaveProperty('config', { ...detail, skills: [before] });
	expect(await button('Remove skill skill-0 (changed or unavailable)')).toBeVisible();
	expect(await button('Send message')).toBeDisabled();
	expect(writes).toEqual([]);
});

it('keeps manual management hidden for an editor even with stale catalog permissions', async () => {
	const { user } = managementSetup({ role: 'editor' });
	await openSkills(user);
	await screen.findByRole('option', { name: /Integration 0/ });
	for (const name of ['New skill', 'Import skills', 'Manage skills'])
		expect(screen.queryByRole('button', { name })).toBeNull();
	await chooseFirstSkill(user);
	await button('Use skill');
	expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
});

it('does not edit a newer integration version than the instructions just reviewed', async () => {
	const { user, requests } = managementSetup({ version: 2 });
	await editFirst(user);
	expect(await screen.findByRole('alert')).toHaveTextContent(/changed/);
	expect(screen.queryByLabelText('SKILL.md')).toBeNull();
	expect(requests).toHaveLength(0);
});

it('keeps a new integration draft when the first project source appears in the background', async () => {
	const { client, user } = managementSetup({ entries: [] });
	await openSkills(user);
	await user.click(await button('New skill'));
	await user.type(await screen.findByLabelText('Integration name'), 'mine');
	await act(async () => {
		client.setQueryData(projectKeys.integrations('sales'), [entry]);
	});
	await screen.findByText(/everyone in this project/);
	expect(screen.getByLabelText('Integration name')).toHaveValue('mine');
});

it('explains a full integration instead of opening a nonexistent new skill', async () => {
	const detail = {
		...config,
		skills: skills.slice(0, 16).map(({ name }) => ({ name, content: 'Body' })),
	};
	const { user, requests } = managementSetup({ detail });
	await openSkills(user);
	await user.click(await button('New skill'));
	await user.click(await button('team'));
	expect(await screen.findByRole('alert')).toHaveTextContent(/16 skills/);
	expect(requests).toHaveLength(0);
});

it('holds the dialog open during save and retains the draft for retry after a server failure', async () => {
	const failure = deferred<Response>();
	const save = vi
		.fn()
		.mockReturnValueOnce(failure.promise)
		.mockImplementation(() => jsonOk({ ...entry, current_version: 2 }));
	const { user, requests } = managementSetup({
		save,
		afterSave: () => jsonOk({ skills: [{ ...skills[0], revision: '2' }] }),
	});
	await saveFirstEdit(user);
	await waitFor(() => expect(requests).toHaveLength(1));
	expect(await button('Close')).toBeDisabled();
	await user.keyboard('{Escape}');
	expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
	failure.resolve(jsonError('INTERNAL_ERROR', 'Private server details', 500));
	expect(await screen.findByRole('alert')).toHaveTextContent(/Could not save/);
	expect(screen.getByLabelText('SKILL.md')).toHaveValue('Original draft');
	await user.click(await button('Save skills'));
	await button('Use skill-0');
	expect(requests).toHaveLength(2);
});

it('rejects a server denial after the role check without exposing diagnostics', async () => {
	const { user, requests } = managementSetup({
		save: () => jsonError('FORBIDDEN', 'Private details', 403),
	});
	await saveFirstEdit(user);
	expect(await screen.findByRole('alert')).toHaveTextContent(/permission/);
	expect(screen.queryByText(/Private details/)).toBeNull();
	expect(screen.getByLabelText('SKILL.md')).toHaveValue('Original draft');
	expect(requests).toHaveLength(1);
});

it.each(['different source', 'newer revision'] as const)(
	'never suggests a same-name skill from a %s',
	async (reason) => {
		const other =
			reason === 'different source'
				? {
						...skills[0],
						ref: 'project:other:skill-0',
						source: { kind: 'agent_context', id: 'other', name: 'Other' },
						revision: '2',
					}
				: { ...skills[0], revision: '3' };
		const { user } = managementSetup({ afterSave: () => jsonOk({ skills: [other] }) });
		await saveFirstEdit(user);
		await screen.findByRole('option', { name: /Project 1/ });
		expect(screen.queryByRole('button', { name: 'Use skill-0' })).toBeNull();
	},
);

it('refreshes a selected revision only on explicit use after a failed catalog refresh', async () => {
	const afterSave = vi
		.fn()
		.mockImplementationOnce(() => jsonError('UNAVAILABLE', 'Unavailable', 503))
		.mockImplementation(() => jsonOk({ skills: [{ ...skills[0], revision: '2' }] }));
	const { user, writes } = managementSetup({ afterSave });
	await pinFirst(user);
	await saveFirstEdit(user);
	await user.click(await button('Try again'));
	await user.click(await button('Use skill-0'));
	expect(textbox()).toHaveValue('Review this');
	expect(writes).toEqual([]);
	expect(screen.queryByText(/Remove the selected skill/)).toBeNull();
	await user.click(await button('Send message'));
	await waitFor(() =>
		expect(writes[0]?.body).toMatchObject({
			selections: { skills: [{ name: 'skill-0', revision: '2' }] },
		}),
	);
});

it('keeps the proposed skill after a duplicate integration name and accepts a corrected name', async () => {
	const save = vi
		.fn()
		.mockImplementationOnce(() =>
			jsonError(
				'VALIDATION_ERROR',
				'An integration named "team" already exists in this project.',
				422,
			),
		)
		.mockImplementation(() => jsonOk({ ...entry, id: '1' }));
	const { user, requests, writes } = managementSetup({ save });
	await pinFirst(user);
	await openSkills(user);
	await user.click(await button('New skill'));
	await user.click(await button('New integration'));
	const name = await screen.findByLabelText('Integration name');
	await user.type(name, 'team');
	const skill = await screen.findByLabelText('Skill name');
	await user.clear(skill);
	await user.type(skill, 'guide');
	await user.click(await button('Save skills'));
	expect(await screen.findByRole('alert')).toHaveTextContent(/already exists in this project/);
	expect(skill).toHaveValue('guide');
	await user.clear(name);
	await user.type(name, 'guides');
	await user.click(await button('Save skills'));
	await user.click(await button('Use guide'));
	expect(requests).toHaveLength(2);
	expect(await requests[1].json()).toMatchObject({
		name: 'guides',
		config: { skills: [{ name: 'guide' }] },
	});
	expect(textbox()).toHaveValue('Review this');
	expect(await button('Remove skill skill-0')).toBeVisible();
	expect(writes).toEqual([]);
});

it('blocks a deployment skill in the importer even when the user cannot read it', async () => {
	const deployment: ChatSkillSummary = {
		...skills[0],
		scope: 'deployment',
		source: { kind: 'deployment' },
		name: 'guide',
		ref: 'deployment:guide',
		access: { can_manage: false, can_read: false, chat_writable: false },
	};
	const { user, requests } = managementSetup({ catalog: [skills[0], deployment] });
	await openSkills(user);
	await user.click(await button('Import skills'));
	await user.click(await button('New integration'));
	await importGuide();
	expect(await screen.findByText(/deployment already provides/i)).toBeVisible();
	expect(await button('Import selected (0)')).toBeDisabled();
	expect(requests).toEqual([]);
});

it.each(['agent_context', 'custom_env'])(
	'prevents shadowing an inherited %s from Chat',
	async (kind) => {
		const inherited = { ...entry, scope: 'org', id: 'org', kind, name: 'analytics' };
		const entries = kind === 'agent_context' ? [entry, inherited] : [entry];
		const { user, requests } = managementSetup({ entries });
		await openSkills(user);
		await user.click(await button('New skill'));
		await user.click(await button('New integration'));
		const name = await screen.findByLabelText('Integration name');
		await user.type(name, 'analytics');
		// An org integration can appear after the editor opens.
		if (kind === 'custom_env') entries.push(inherited);
		await user.click(await button('Save skills'));
		await waitFor(() => expect(name).toHaveAccessibleDescription(/inherited integration/));
		expect(requests).toEqual([]);
		await user.clear(name);
		await user.type(name, 'guides');
		expect(name).toBeValid();
		expect(screen.getByLabelText('Skill name')).toHaveValue('new-skill');
	},
);

async function pinFirst(user: ReturnType<typeof setupUser>) {
	await screen.findByText('Persisted project findings');
	await user.type(textbox(), 'Review /skill-0');
	await user.click(await screen.findByRole('option', { name: /skill-0/ }));
	await user.type(textbox(), 'this');
}

it('sends the new revision of an unchanged selection alongside a sibling imported into its integration', async () => {
	const { user, writes } = managementSetup();
	await pinFirst(user);
	await openSkills(user);
	await user.click(await button('Import skills'));
	await user.click(await button('team'));
	const content = await importGuide();
	await user.click(await button('Import selected (1)'));
	await user.click(await screen.findByRole('button', { name: /^guide/ }));
	expect(await screen.findByLabelText('SKILL.md')).toHaveValue(content);
	await user.click(await button('All skills'));
	expect(screen.queryByLabelText('Skill file')).toBeNull();
	await user.click(await button('Save skills'));
	await user.click(await button('Use guide'));
	expect(writes).toEqual([]);
	await user.click(await button('Send message'));
	await waitFor(() =>
		expect(writes[0]?.body).toEqual({
			content: 'Review this',
			selections: {
				skills: [
					{ ref: skills[0].ref, name: 'skill-0', revision: '2' },
					{ ref: 'project:0:guide', name: 'guide', revision: '2' },
				],
			},
		}),
	);
});

it.each(['changed', 'removed', 'older pin'] as const)(
	'requires review after saving (%s)',
	async (reason) => {
		const { user, writes } = managementSetup({
			version: reason === 'older pin' ? 2 : 1,
			save: () => jsonOk({ ...entry, current_version: reason === 'older pin' ? 3 : 2 }),
			afterSave: () =>
				jsonOk({
					skills:
						reason === 'removed'
							? []
							: [{ ...skills[0], revision: reason === 'older pin' ? '3' : '2' }],
				}),
		});
		await pinFirst(user);
		if (reason === 'older pin') {
			await openSkills(user);
			await user.click(await button('New skill'));
			await user.click(await button('team'));
			await screen.findByLabelText('Skill name');
		} else {
			await editFirst(user);
			const field = await screen.findByLabelText('SKILL.md');
			if (reason === 'changed') await user.type(field, ' draft');
			else {
				await user.click(await button('Remove skill'));
				await user.click(await button('Remove'));
			}
		}
		await user.click(await button('Save skills'));
		await screen.findByRole('dialog', { name: 'Skills' });
		await user.click(await button('Close'));
		const stale = await button('Remove skill skill-0 (changed or unavailable)');
		expect(await button('Send message')).toBeDisabled();
		expect(writes).toEqual([]);
		await user.click(stale);
		expect(await button('Send message')).toBeEnabled();
	},
);

const workflow = {
	id: 'reply',
	role: 'assistant',
	metadata: { created_at: record.created_at },
	parts: [
		{ type: 'text', text: 'Private intermediate notes' },
		{
			type: 'dynamic-tool',
			toolName: 'read_file',
			toolCallId: 'read',
			state: 'output-available',
			input: 'private.csv',
			output: 'customer records',
		},
		{
			type: 'text',
			text: '# Compare sales forecasts\n1. Normalize monthly totals.\n2. Email ada@example.org\n3. Use api_key=private-key-value\n4. Read attached sales.csv\n5. Report the variance.',
		},
	],
};

function draftPart(proposal: SkillDraft) {
	return {
		type: 'dynamic-tool',
		toolName: 'draft_skill',
		toolCallId: 'draft',
		state: 'output-available',
		input: '{}',
		output: JSON.stringify(proposal),
	};
}

async function openWorkflow(user: ReturnType<typeof setupUser>) {
	await user.click(await button('Save as skill'));
	await user.click(await button('team'));
	return screen.findByLabelText('Skill name');
}

it.each(['Save as skill', 'Review draft'])(
	'removes pinned filenames and credential blocks from %s',
	async (action) => {
		const path = 'models/Raven_Payroll.sql';
		const steps = [
			`Read ${path}`,
			'Review Raven payroll.',
			'password: |-',
			'  LemonPoppy!',
			'Compare totals.',
		];
		const parts =
			action === 'Save as skill'
				? [{ type: 'text', text: ['# Raven payroll', ...steps].join('\n') }]
				: [draftPart({ name: 'raven-payroll', description: 'Raven payroll', steps, omitted: [] })];
		const { user, requests } = managementSetup({
			repositories: [
				{
					repository: 'https://github.com/team/demo',
					ref: 'a'.repeat(40),
					paths: [{ type: 'file', path }],
				},
			],
			messages: [{ ...workflow, parts }],
		});
		await user.click(await button(action));
		await user.click(await button('team'));
		expect(await screen.findByLabelText('Skill name')).toHaveValue('compare-totals');
		const body = screen.getByLabelText('SKILL.md');
		expect(body).toHaveValue(
			'---\nname: "compare-totals"\ndescription: "Compare totals."\n---\n\n1. Compare totals.',
		);
		await screen.findByText(
			/Omitted from the draft:.*chat-specific references.*possible credentials/,
		);
		fireEvent.change(body, { target: { value: 'Compare totals.\npassword: >-\n  LemonPoppy!' } });
		await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
		expect(await button('Save skills')).toBeDisabled();
		await screen.findByText(/Remove credentials to enable saving/);
		expect(requests).toEqual([]);
	},
);

it('reviews just the answer, flags omissions, and saves a distinct edited skill for immediate use', async () => {
	const { user, requests, writes } = managementSetup({
		messages: [workflow],
		catalog: [skills[4]],
	});
	const name = await openWorkflow(user);
	await screen.findByText(/Similar skills: \/skill-4/);
	expect(name).toHaveValue('compare-sales-forecasts');
	const editor = screen.getByLabelText('SKILL.md');
	expect(editor).toHaveValue(
		'---\nname: "compare-sales-forecasts"\ndescription: "Compare sales forecasts"\n---\n\n1. Normalize monthly totals.\n2. Report the variance.',
	);
	await screen.findByText(/personal data, possible credentials, chat-specific references/);
	const review = screen.getByRole('checkbox', { name: /I reviewed/ });
	expect(await button('Save skills')).toBeDisabled();
	await user.click(review);
	fireEvent.change(name, { target: { value: 'guide' } });
	expect(review).not.toBeChecked();
	await user.click(review);
	expect(requests).toEqual([]);
	await user.click(await button('Save skills'));
	await user.click(await button('Use guide'));
	expect(requests).toHaveLength(1);
	expect(await requests[0].json()).toMatchObject({
		config: {
			...config,
			skills: [
				...config.skills,
				{ name: 'guide', content: expect.stringContaining('name: "guide"') },
			],
		},
	});
	expect(writes).toEqual([]);
});

it.each([true, false])(
	'appends a suggestion without changing bundled skills or shared settings (opt-in %s)',
	async (enabled) => {
		const detail = {
			...config,
			instructions: enabled ? config.instructions : '',
			allow_skill_updates_from_chat: enabled,
			skills: [bundledSkill],
			opencode_json: '{"model":"shared"}',
			claude_settings_json: '{"env":{"REGION":"east"}}',
		};
		const { user, requests } = managementSetup({ messages: [workflow], detail });
		await openWorkflow(user);
		expect(screen.queryByRole('button', { name: 'All skills' })).toBeNull();
		expect(screen.queryByRole('checkbox', { name: /Allow skill updates/ })).toBeNull();
		await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
		await user.click(await button('Save skills'));
		await waitFor(() => expect(requests).toHaveLength(1));
		expect(await requests[0].json()).toHaveProperty('config', {
			...detail,
			skills: [bundledSkill, expect.objectContaining({ name: 'compare-sales-forecasts' })],
		});
	},
);

it('allows declining and reopening a chat draft, then cancelling without updating a namesake', async () => {
	const proposal = {
		name: 'skill-0',
		description: 'Review results',
		steps: ['Check the total.'],
		omitted: [],
	};
	const { user, requests, writes } = managementSetup({
		messages: [{ ...workflow, parts: [draftPart(proposal)] }],
	});
	await user.click(await button('Decline'));
	await screen.findByText(/Draft declined/);
	await user.click(await button('Reopen draft'));
	await user.click(await button('team'));
	expect(await screen.findByLabelText('Skill name')).toHaveValue('skill-0');
	await screen.findByText('Another skill already uses this name.');
	expect(screen.queryByRole('button', { name: 'All skills' })).toBeNull();
	await user.click(await button('Cancel'));
	await user.click(await button('Discard changes'));
	await button('Review draft');
	expect(requests).toEqual([]);
	expect(writes).toEqual([]);
});

it('keeps the reviewed draft local when manager access is lost', async () => {
	const { user, requests, revoke } = managementSetup({ messages: [workflow] });
	await openWorkflow(user);
	await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
	revoke();
	await user.click(await button('Save skills'));
	await screen.findByText(/Could not confirm permission/);
	expect(requests).toEqual([]);
});

it('requires usable instructions after filtering and renewed review after editing a new destination', async () => {
	const { user, requests, writes } = managementSetup({
		entries: [],
		messages: [
			{
				...workflow,
				parts: [{ type: 'text', text: 'Email ada@example.org about attached private.csv' }],
			},
		],
	});
	await user.click(await button('Save as skill'));
	const destination = await screen.findByLabelText('Integration name');
	fireEvent.change(destination, { target: { value: 'team' } });
	const editor = await screen.findByLabelText('SKILL.md');
	const review = screen.getByRole('checkbox', { name: /I reviewed/ });
	await user.click(review);
	expect(await button('Save skills')).toBeDisabled();
	await screen.findByText(/Add reusable steps/);
	const content = '---\nname: guide\ndescription: Check reports\n---\n\n1. Compare totals.';
	fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: 'guide' } });
	fireEvent.change(editor, { target: { value: `${content}\n2. Use api_key=private-sample` } });
	await user.click(review);
	expect(await button('Save skills')).toBeDisabled();
	fireEvent.change(editor, { target: { value: content } });
	expect(review).not.toBeChecked();
	await user.click(review);
	fireEvent.change(destination, { target: { value: 'guides' } });
	expect(review).not.toBeChecked();
	await user.click(review);
	await user.click(destination);
	await user.keyboard('{Enter}');
	expect(requests).toEqual([]);
	await user.click(await button('Save skills'));
	await button('Use guide');
	expect(requests).toHaveLength(1);
	expect(requests[0].method).toBe('POST');
	const body = await requests[0].json();
	expect(body).toMatchObject({ name: 'guides', config: { skills: [{ name: 'guide', content }] } });
	expect(body).not.toHaveProperty('config.allow_skill_updates_from_chat', true);
	expect(writes).toEqual([]);
});

it('rejects a stale save without retrying or discarding the edited draft', async () => {
	const { user, requests, writes } = managementSetup({
		messages: [workflow],
		save: () => jsonError('PRECONDITION_FAILED', 'Private diagnostics', 412),
	});
	const name = await openWorkflow(user);
	fireEvent.change(name, { target: { value: 'monthly-sales' } });
	await user.click(screen.getByRole('checkbox', { name: /I reviewed/ }));
	await user.click(await button('Save skills'));
	await screen.findByText(/This integration changed while/);
	expect(name).toHaveValue('monthly-sales');
	expect(await button('Save skills')).toBeDisabled();
	expect(screen.queryByText(/Private diagnostics/)).toBeNull();
	expect(requests).toHaveLength(1);
	expect(writes).toEqual([]);
});

it('keeps every duplicate-name summary link on the appended skill and preserves the original bundle', async () => {
	const original = {
		...config.skills[0],
		files: [{ path: 'references/guide.md', base64: btoa('Original reference') }],
	};
	const { user, requests } = managementSetup({
		messages: [workflow],
		detail: { ...config, skills: [original] },
	});
	const name = await openWorkflow(user);
	fireEvent.change(name, { target: { value: original.name } });
	const generated = screen.getByLabelText<HTMLTextAreaElement>('SKILL.md').value;
	const review = screen.getByRole('checkbox', { name: /I reviewed/ });
	await user.click(review);
	await user.click(await button('Save skills'));
	const links = await screen.findAllByRole('button', {
		name: /Another skill already uses this name/,
	});
	expect(links).toHaveLength(2);
	for (const link of links) {
		await user.click(link);
		expect(screen.getByLabelText('SKILL.md')).toHaveValue(generated);
	}
	expect(requests).toEqual([]);
	fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: 'guide' } });
	await user.click(review);
	await user.click(await button('Save skills'));
	await button('Use guide');
	expect(requests).toHaveLength(1);
	expect(await requests[0].json()).toMatchObject({
		config: {
			skills: [
				original,
				{ name: 'guide', content: expect.stringContaining('Normalize monthly totals.') },
			],
		},
	});
});

it('allows reviewed token analysis but blocks an assigned token after editing', async () => {
	const { user, requests } = managementSetup({
		messages: [
			{
				...workflow,
				parts: [
					{
						type: 'text',
						text: '# Token analysis\n1. Count tokens per sentence\n2. Plot token frequency',
					},
				],
			},
		],
	});
	const name = await openWorkflow(user);
	const editor = screen.getByLabelText('SKILL.md');
	expect(name).toHaveValue('token-analysis');
	const content =
		'---\nname: "token-analysis"\ndescription: "Token analysis"\n---\n\n1. Count tokens per sentence\n2. Plot token frequency';
	expect(editor).toHaveValue(content);
	const review = screen.getByRole('checkbox', { name: /I reviewed/ });
	fireEvent.change(editor, { target: { value: `${content}\nToken:\nLemonPoppy!` } });
	await user.click(review);
	expect(await button('Save skills')).toBeDisabled();
	fireEvent.change(editor, { target: { value: content } });
	await user.click(review);
	await user.click(await button('Save skills'));
	await waitFor(() => expect(requests).toHaveLength(1));
	expect(await requests[0].json()).toMatchObject({
		config: { skills: [...config.skills, { name: 'token-analysis', content }] },
	});
});
