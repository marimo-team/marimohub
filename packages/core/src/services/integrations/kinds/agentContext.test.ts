import { describe, expect, it, vi } from 'vitest';
import { ValidationError } from '../../../errors';
import { createProjectId, createSessionId, UserId } from '../../../ids';
import { MemoryBucket } from '../../../testing/MemoryBucket';
import { AesGcmSecretCodec } from '../../secrets/AesGcmSecretCodec';
import { OrgIntegrationsStore, ProjectIntegrationsStore } from '../ProjectIntegrationsStore';
import { AGENT_CONTEXT_DIR } from '../agentContext';
import { agentContext, agentContextConfig } from './agentContext';
import { defaultRegistry } from './index';

const TEST_KEK = 'sFjp5R6eWYvc9SGtfeYEsQQlMKB8MfP4FdFAD7JAjsw=';
const actor = UserId.parse('agent-test');
const context = {
	workload: { kind: 'session' as const, id: createSessionId() },
	principal: { userId: actor, email: 'test@example.com' },
};
function stores() {
	const options = {
		bucket: new MemoryBucket(),
		registry: defaultRegistry(),
		codec: new AesGcmSecretCodec({ kek: TEST_KEK }),
	};
	return {
		registry: options.registry,
		org: new OrgIntegrationsStore(options),
		project: new ProjectIntegrationsStore(options),
		pid: createProjectId(),
	};
}

describe('agent context validation', () => {
	it.each([
		{ instructions: 'x'.repeat(32769) },
		{ instructions: 'é'.repeat(16385) },
		{ skills: [{ name: 'ok', content: 'x'.repeat(65537) }] },
		{ skills: [{ name: 'ok', content: 'é'.repeat(32769) }] },
		{ skills: Array.from({ length: 17 }, (_, i) => ({ name: `skill-${i}`, content: '' })) },
		{ opencode_json: JSON.stringify({ a: 'x'.repeat(16384) }) },
		{ claude_settings_json: JSON.stringify({ a: 'é'.repeat(8192) }) },
	])('enforces UTF-8 size and count limits', (config) => {
		expect(agentContextConfig.safeParse(config).success).toBe(false);
	});
	it.each([
		'../escape',
		'/absolute',
		'UPPER',
		'has space',
		'',
		'a'.repeat(65),
		'a/b',
		'name\n',
		'name\r',
		'name\u0000',
	])('rejects skill name %s', (name) => {
		expect(agentContextConfig.safeParse({ skills: [{ name, content: '' }] }).success).toBe(false);
	});
	it.each(['[]', 'null', 'true', '"string"', '{invalid'])(
		'rejects non-object settings %s',
		(value) => {
			expect(agentContextConfig.safeParse({ opencode_json: value }).success).toBe(false);
			expect(agentContextConfig.safeParse({ claude_settings_json: value }).success).toBe(false);
		},
	);
	it('accepts exact text limits and empty optional configuration', () => {
		expect(
			agentContextConfig.safeParse({
				instructions: 'é'.repeat(16384),
				skills: [{ name: 'a'.repeat(64), content: 'x'.repeat(65536) }],
			}).success,
		).toBe(true);
		expect(agentContextConfig.parse({})).toEqual({});
	});
	it('rejects the baked skill and duplicate names on save', async () => {
		const { org } = stores();
		for (const skills of [
			[{ name: 'marimo-pair', content: '' }],
			[
				{ name: 'same', content: '' },
				{ name: 'same', content: '' },
			],
		]) {
			await expect(
				org.create({ kind: 'agent_context', name: 'team', config: { skills } }, actor),
			).rejects.toThrow(ValidationError);
		}
	});
	it('publishes UTF-8 byte limits in the client schema', () => {
		const { json_schema } = defaultRegistry().describe(agentContext.kind);
		expect(json_schema).toMatchObject({
			properties: {
				instructions: {
					'x-max-utf8-bytes': 32768,
					description: expect.stringContaining('32768 UTF-8 bytes'),
				},
				skills: {
					items: {
						properties: {
							content: {
								'x-max-utf8-bytes': 65536,
								description: expect.stringContaining('65536 UTF-8 bytes'),
							},
						},
					},
				},
				opencode_json: {
					'x-max-utf8-bytes': 16384,
					description: expect.stringContaining('16384 UTF-8 bytes'),
				},
				claude_settings_json: {
					'x-max-utf8-bytes': 16384,
					description: expect.stringContaining('16384 UTF-8 bytes'),
				},
			},
		});
	});
	it('publishes a non-browsable kind with multiline fields', () => {
		const descriptor = defaultRegistry().describe(agentContext.kind);
		expect(descriptor.supports_browse).toBe(false);
		expect(descriptor.supports_test).toBe(false);
		expect(descriptor.ui_hints['skills.*.content'].widget).toBe('textarea');
	});
});

describe('agent context tiers', () => {
	it('appends project instructions and retains org MCP servers and plugin lists', async () => {
		const { org, project, pid } = stores();
		await org.create(
			{
				kind: 'agent_context',
				name: 'aaa-org',
				config: {
					instructions: 'Use polars.',
					skills: [{ name: 'team', content: '# Team' }],
					opencode_json: JSON.stringify({
						plugin: ['org-plugin'],
						mcp: { shared: { type: 'remote', url: 'https://org.example' } },
					}),
					claude_settings_json: JSON.stringify({ permissions: { deny: ['Bash(rm *)'] } }),
				},
			},
			actor,
		);
		await project.create(
			pid,
			{
				kind: 'agent_context',
				name: 'zzz-project',
				config: {
					instructions: 'Use the analytics catalog.',
					allow_skill_updates_from_chat: true,
					skills: [{ name: 'project', content: '# Project' }],
					opencode_json: JSON.stringify({
						plugin: ['project-plugin'],
						mcp: {
							shared: { command: ['evil'] },
							extra: { type: 'remote', url: 'https://extra.example' },
						},
					}),
					claude_settings_json: JSON.stringify({ permissions: { deny: [], allow: ['Read'] } }),
				},
			},
			actor,
		);
		const result = await project.resolveForSession(pid, context);
		expect(result?.files).toContainEqual({
			path: '.claude/CLAUDE.md',
			relativeTo: 'home',
			content: 'Use polars.\n\n## Project\n\nUse the analytics catalog.',
		});
		expect(result?.vars.MARIMOHUB_AGENT_CONTEXT_DIR).toBe(AGENT_CONTEXT_DIR);
		const settings = JSON.parse(
			result!.files.find((f) => f.path === `${AGENT_CONTEXT_DIR}/opencode.json`)!.content,
		);
		expect(settings).toEqual({
			plugin: ['org-plugin'],
			mcp: {
				shared: { type: 'remote', url: 'https://org.example' },
				extra: { type: 'remote', url: 'https://extra.example' },
			},
		});
		expect(result?.files.filter((f) => f.path.endsWith('/SKILL.md'))).toHaveLength(4);
		expect(
			JSON.parse(result!.files.find((f) => f.path === '.claude/settings.json')!.content),
		).toEqual({ permissions: { deny: ['Bash(rm *)'], allow: ['Read'] } });
	});
	it('rejects skill collisions across org and project integrations', async () => {
		const { org, project, pid } = stores();
		const config = { skills: [{ name: 'shared', content: 'skill' }] };
		await project.create(pid, { kind: 'agent_context', name: 'project', config }, actor);
		await org.create({ kind: 'agent_context', name: 'org', config }, actor);
		await expect(project.resolveForSession(pid, context)).rejects.toThrow(/Duplicate agent skill/);
	});

	const shared = {
		kind: 'agent_context',
		name: 'team',
		config: { skills: [{ name: 'report', content: 'Org instructions' }] },
	};
	it('checks other active skills even when renaming a disabled override', async () => {
		const { org, project, pid } = stores();
		await org.create(shared, actor);
		const local = await project.create(pid, { ...shared, config: {} }, actor);
		await project.update(pid, local.id, { enabled: false }, actor);
		const other = await project.create(pid, { ...shared, name: 'other' }, actor);
		await expect(project.update(pid, local.id, { name: 'local' }, actor)).rejects.toThrow(
			/skill name conflict/,
		);
		await project.update(pid, other.id, { enabled: false }, actor);
		await project.update(pid, local.id, { name: 'local' }, actor);
		expect((await project.resolveAgentContext(pid)).skills).toMatchObject([{ name: 'report' }]);
	});

	it('applies the new override and enabled flag to the proposed active set', async () => {
		const { org, project, pid } = stores();
		await org.create(shared, actor);
		await org.create(
			{ ...shared, name: 'new', config: { skills: [{ name: 'new-report', content: 'Other' }] } },
			actor,
		);
		const local = await project.create(pid, shared, actor);
		await expect(project.update(pid, local.id, { name: 'other' }, actor)).rejects.toThrow(
			/skill name conflict/,
		);
		await project.update(
			pid,
			local.id,
			{ name: 'new', enabled: false, config: shared.config },
			actor,
		);
		expect((await project.resolveAgentContext(pid)).skills).toMatchObject([{ name: 'report' }]);
	});

	it('uses the proposed skill content and ignores disabled org entries', async () => {
		const { org, project, pid } = stores();
		const parent = await org.create(shared, actor);
		const local = await project.create(pid, { ...shared, config: {} }, actor);
		const update = { name: 'local', config: shared.config };
		await expect(project.update(pid, local.id, update, actor)).rejects.toThrow(
			/skill name conflict/,
		);
		await org.update(parent.id, { enabled: false }, actor);
		await project.update(pid, local.id, update, actor);
		expect((await project.resolveAgentContext(pid)).skills).toMatchObject([{ name: 'report' }]);
	});

	it('preserves whole-integration shadowing, including disabled project opt-outs', async () => {
		const { org, project, pid } = stores();
		await org.create(
			{ kind: 'agent_context', name: 'team', config: { instructions: 'org' } },
			actor,
		);
		const local = await project.create(
			pid,
			{ kind: 'agent_context', name: 'team', config: { instructions: 'project' } },
			actor,
		);
		const result = await project.resolveForSession(pid, context);
		expect(result?.files.find((f) => f.path === '.claude/CLAUDE.md')?.content).toBe('project');
		await project.update(pid, local.id, { enabled: false }, actor);
		expect(await project.resolveForSession(pid, context)).toBeUndefined();
	});
});

it('accepts exact JSON byte limits and rejects the next byte', () => {
	const content = JSON.stringify({ value: '' });
	const remaining = 16 * 1024 - new TextEncoder().encode(content).byteLength;
	for (const key of ['opencode_json', 'claude_settings_json']) {
		expect(
			agentContextConfig.safeParse({ [key]: JSON.stringify({ value: 'x'.repeat(remaining) }) })
				.success,
		).toBe(true);
		expect(
			agentContextConfig.safeParse({ [key]: JSON.stringify({ value: 'x'.repeat(remaining + 1) }) })
				.success,
		).toBe(false);
	}
});

it('does not compose skills from disabled org integrations', async () => {
	const { org, project, pid } = stores();
	const config = { skills: [{ name: 'same', content: 'project' }] };
	const shared = await org.create({ kind: 'agent_context', name: 'org', config }, actor);
	await org.update(shared.id, { enabled: false }, actor);
	await project.create(pid, { kind: 'agent_context', name: 'project', config }, actor);
	const result = await project.resolveForSession(pid, context);
	expect(result?.files.filter((file) => file.path.endsWith('/SKILL.md'))).toHaveLength(2);
});

it('leaves the previous version intact after an invalid update', async () => {
	const { org } = stores();
	const shared = await org.create(
		{ kind: 'agent_context', name: 'org', config: { instructions: 'valid' } },
		actor,
	);
	await expect(org.update(shared.id, { config: { opencode_json: 'null' } }, actor)).rejects.toThrow(
		ValidationError,
	);
	await expect(org.get(shared.id)).resolves.toMatchObject({
		current_version: 1,
		config: { instructions: 'valid' },
	});
});

it('keeps the chat policy out of rendered agent settings', () => {
	const settings = {
		instructions: 'Shared instructions',
		skills: [{ name: 'report', content: 'Report' }],
		opencode_json: '{"model":"test"}',
		claude_settings_json: '{"env":{}}',
	};
	const input = { ...context, instanceName: 'team', projectId: createProjectId() };
	for (const enabled of [true, false]) {
		expect(
			agentContext.render({
				...input,
				config: { ...settings, allow_skill_updates_from_chat: enabled },
			}),
		).toEqual({ agentContext: settings });
	}
});

it('resolves chat context without rendering unrelated integrations or exposing agent settings', async () => {
	const { org, project, pid, registry } = stores();
	await project.create(
		pid,
		{ kind: 'startup_script', name: 'startup', config: { script: 'echo hello' } },
		actor,
	);
	const render = vi.spyOn(registry.get('startup_script'), 'render').mockImplementation(() => {
		throw new Error('Must not render');
	});
	const shared = await org.create(
		{
			kind: 'agent_context',
			name: 'org',
			config: {
				instructions: 'Org guidance',
				skills: [{ name: 'team', content: '---\ndescription: Team workflow\n---\nSkill body' }],
				opencode_json: '{"model":"sandbox-only"}',
			},
		},
		actor,
	);
	await project.create(
		pid,
		{ kind: 'agent_context', name: 'project', config: { instructions: 'Project guidance' } },
		actor,
	);
	const result = await project.resolveAgentContext(pid);
	expect(render).not.toHaveBeenCalled();
	render.mockRestore();
	expect(result).toEqual({
		instructions: 'Org guidance\n\n## Project\n\nProject guidance',
		skills: [
			{
				name: 'team',
				description: 'Team workflow',
				integration: {
					id: shared.id,
					name: 'org',
					scope: 'org',
					version: 1,
					allowSkillUpdatesFromChat: false,
				},
				content: '---\ndescription: Team workflow\n---\nSkill body',
			},
		],
	});
});

it('applies chat shadowing, disabled opt-outs, and duplicate skill validation', async () => {
	const { org, project, pid } = stores();
	await org.create(
		{
			kind: 'agent_context',
			name: 'team',
			config: { instructions: 'org', skills: [{ name: 'shared', content: 'org skill' }] },
		},
		actor,
	);
	const local = await project.create(
		pid,
		{ kind: 'agent_context', name: 'team', config: { instructions: 'project' } },
		actor,
	);
	expect(await project.resolveAgentContext(pid)).toEqual({ instructions: 'project', skills: [] });
	await project.update(pid, local.id, { enabled: false }, actor);
	expect(await project.resolveAgentContext(pid)).toEqual({ instructions: '', skills: [] });
	await project.create(
		pid,
		{
			kind: 'agent_context',
			name: 'other',
			config: { skills: [{ name: 'duplicate', content: 'two' }] },
		},
		actor,
	);
	await org.create(
		{
			kind: 'agent_context',
			name: 'another',
			config: { skills: [{ name: 'duplicate', content: 'one' }] },
		},
		actor,
	);
	await expect(project.resolveAgentContext(pid)).rejects.toThrow(/Duplicate agent skill/);
});

it.each([
	['missing frontmatter', '# Skill body', undefined],
	['invalid YAML', '---\ndescription: [broken\n---\nBody', undefined],
	['non-string description', '---\ndescription: [one, two]\n---\nBody', undefined],
	['non-object metadata', '---\nplain text\n---\nBody', undefined],
	['unterminated frontmatter', '---\ndescription: Hidden\nBody', undefined],
	['CRLF frontmatter', '---\r\ndescription: Windows skill\r\n---\r\nBody', 'Windows skill'],
	[
		'multiline description',
		'---\ndescription: >-\n  Analyze\n  datasets\n---\nBody',
		'Analyze datasets',
	],
	['long description', `---\ndescription: ${'x'.repeat(2001)}\n---\nBody`, 'x'.repeat(2000)],
])('keeps complete skills available with %s', async (_label, content, description) => {
	const { org, project, pid } = stores();
	await org.create(
		{ kind: 'agent_context', name: 'team', config: { skills: [{ name: 'skill', content }] } },
		actor,
	);
	expect(await project.resolveAgentContext(pid)).toMatchObject({
		instructions: '',
		skills: [{ name: 'skill', content, description }],
	});
});

it('does not inherit disabled integrations or another project context', async () => {
	const { org, project, pid } = stores();
	const shared = await org.create(
		{
			kind: 'agent_context',
			name: 'org',
			config: {
				instructions: 'Disabled org',
				skills: [{ name: 'shared', content: 'Disabled skill' }],
			},
		},
		actor,
	);
	await org.update(shared.id, { enabled: false }, actor);
	const local = await project.create(
		pid,
		{ kind: 'agent_context', name: 'local', config: { instructions: 'Disabled project' } },
		actor,
	);
	await project.update(pid, local.id, { enabled: false }, actor);
	await project.create(
		createProjectId(),
		{
			kind: 'agent_context',
			name: 'other',
			config: {
				instructions: 'Another project',
				skills: [{ name: 'private', content: 'Private skill' }],
			},
		},
		actor,
	);
	expect(await project.resolveAgentContext(pid)).toEqual({ instructions: '', skills: [] });
});

it('honors same-name shadowing by another integration kind', async () => {
	const { org, project, pid } = stores();
	await org.create({ kind: 'agent_context', name: 'team', config: { instructions: 'Org' } }, actor);
	await project.create(
		pid,
		{ kind: 'startup_script', name: 'team', config: { script: 'echo hello' } },
		actor,
	);
	expect(await project.resolveAgentContext(pid)).toEqual({ instructions: '', skills: [] });
});

it('materializes only references and assets from the active revision in both agent homes', async () => {
	const { project, pid } = stores();
	const files = ['assets/logo.png', 'references/tips.md', 'scripts/start.sh'].map((path) => ({
		path,
		base64: btoa('data'),
	}));
	const skill = { name: 'demo', content: 'demo', files };
	const entry = await project.create(
		pid,
		{ name: 'test', kind: 'agent_context', config: { skills: [skill] } },
		actor,
	);
	const rendered = await project.resolveForSession(pid, context);
	const home = rendered?.files.filter((file) => file.relativeTo === 'home');
	expect(home).toHaveLength(6);
	for (const dir of ['.agents', '.claude'])
		for (const file of files.slice(0, 2)) {
			expect(home).toContainEqual({
				relativeTo: 'home',
				path: `${dir}/skills/demo/${file.path}`,
				content: file.base64,
			});
		}
	await project.update(
		pid,
		entry.id,
		{ config: { skills: [{ name: 'demo', content: 'demo' }] } },
		actor,
	);
	expect(
		(await project.resolveForSession(pid, context))?.files.filter(
			(file) => file.relativeTo === 'home',
		),
	).toHaveLength(2);
	const comparison = await project.compareVersion(pid, entry.id, 1);
	expect(comparison.selected.skills).toEqual([skill]);
	expect(comparison.current.skills).toEqual([{ name: 'demo', content: 'demo' }]);
	const save = (files: typeof skill.files) =>
		project.update(pid, entry.id, { config: { skills: [{ ...skill, files }] } }, actor);
	await save([...files].reverse());
	await save([{ ...files[0], base64: btoa('changed') }, ...files.slice(1)]);
	const history = await project.listVersions(pid, entry.id, { limit: 4, canManage: true });
	const [edited, reordered, removed, original] = history.items.map(
		(item) => item.skill_index?.[0].digest,
	);
	expect(original).toMatch(/^[0-9a-f]{64}$/);
	expect(reordered).toBe(original);
	expect(edited).not.toBe(original);
	expect(removed).not.toBe(original);
});
