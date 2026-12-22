import {
	agentSkillDescription,
	composeAuthenticators,
	defaultRegistry,
	OrgIntegrationsStore,
	ProjectId,
	paths,
	ProjectIntegrationsStore,
	UserId,
} from '@marimo-hub/core';
import { ACTOR, localResourceSecurity, makeSubjectContext } from '@marimo-hub/core/testing';
import { UnavailableError } from '@marimo-hub/core/errors';
import { expect, it, vi } from 'vitest';
import { createInitializedBucket, createTestApi, expectError, expectOk } from '../testing';
import { chatAi, chatModel, textStream, toolCallStream } from '../testing/chat';

const deployed = {
	name: 'image',
	description: 'Use image tools',
	content: 'Run the bundled scripts',
	directory: '/opt/private/image',
};
const shared = { name: 'shared', content: 'Follow the org checklist' };
const local = {
	name: 'analytics',
	content: '---\ndescription: Analyze data\n---\nPrivate workflow',
};

const localConfig = { skills: [local], opencode_json: '{"token":"secret-value"}' };

async function fixture({ optIn = false } = {}) {
	const policy = optIn ? { allow_skill_updates_from_chat: true } : {};
	const bucket = await createInitializedBucket();
	const options = { bucket, registry: defaultRegistry() };
	const integrations = new ProjectIntegrationsStore(options);
	const org = new OrgIntegrationsStore(options);
	const model = chatModel(
		toolCallStream('load_agent_skill', { name: shared.name }),
		textStream('Done'),
	);
	const deps = {
		...chatAi(model),
		integrations,
		orgIntegrations: org,
		deploymentSkills: [deployed],
	};
	const {
		request,
		deps: { services },
	} = createTestApi({ bucket, deps });
	const project = await expectOk(
		await request('POST', '/projects', { name: 'Skills', description: '' }),
		'projects.create',
		201,
	);
	const pid = ProjectId.parse(project.id);
	const inherited = await org.create(
		{
			kind: 'agent_context',
			name: 'team',
			config: { ...policy, skills: [shared], instructions: 'Org only' },
		},
		ACTOR,
	);
	const own = await integrations.create(
		pid,
		{
			kind: 'agent_context',
			name: 'local',
			config: { ...localConfig, ...policy },
		},
		ACTOR,
	);
	const path = `/projects/${pid}/chat-skills`;
	const list = async (asUser = request) =>
		(await expectOk(await asUser('GET', path), 'conversations.listSkills')).skills;
	async function runTurn() {
		const base = `/projects/${pid}/conversations`;
		const { conversation } = await expectOk(
			await request('POST', base, {}),
			'conversations.create',
		);
		await expectOk(
			await request('POST', `${base}/${conversation.id}/messages`, { content: 'Help' }),
			'conversations.send',
		);
		return model.doStreamCalls;
	}
	function afterResolution(change: () => void | Promise<unknown>) {
		const resolve = integrations.resolveAgentContext.bind(integrations);
		vi.spyOn(integrations, 'resolveAgentContext').mockImplementationOnce(async (id) => {
			const result = await resolve(id);
			await change();
			return result;
		});
	}
	return {
		bucket,
		deps,
		services,
		model,
		runTurn,
		request,
		pid,
		path,
		inherited,
		own,
		integrations,
		list,
		afterResolution,
	};
}

it('returns only skill metadata and matches the actual load_agent_skill tool', async () => {
	const { request, path, runTurn, inherited, own, list } = await fixture();
	const skills = await list();
	expect(skills).toEqual([
		{
			name: local.name,
			description: 'Analyze data',
			ref: expect.any(String),
			scope: 'project',
			revision: '1',
			source: { kind: 'agent_context', id: own.id, name: 'local' },
			access: { can_read: true, can_manage: true, chat_writable: false },
			runtime_requirements: [],
		},
		{
			name: shared.name,
			description: null,
			ref: expect.any(String),
			scope: 'org',
			revision: '1',
			source: { kind: 'agent_context', id: inherited.id, name: 'team' },
			access: { can_read: true, can_manage: false, chat_writable: false },
			runtime_requirements: [],
		},
		{
			name: deployed.name,
			description: null,
			ref: expect.any(String),
			scope: 'deployment',
			revision: expect.stringMatching(/^[a-f0-9]{64}$/),
			source: { kind: 'deployment' },
			access: { can_read: false, can_manage: false, chat_writable: false },
			runtime_requirements: ['sandbox_directory'],
		},
	]);
	const { skill } = await expectOk(
		await request('GET', `${path}/${encodeURIComponent(skills[1].ref)}`),
		'conversations.getSkill',
	);
	expect(skill).toEqual({ ...skills[1], content: shared.content });
	const calls = await runTurn();
	const tool = calls[0].tools?.find(({ name }) => name === 'load_agent_skill');
	expect(tool).toMatchObject({
		inputSchema: { properties: { name: { enum: skills.map((s) => s.name) } } },
	});
	expect(JSON.stringify(calls[0].prompt)).not.toContain(inherited.id);
	expect(JSON.stringify(calls[1].prompt)).toContain(skill.content);
});

it('keeps the same chat tools and leaves the opted-in integration unchanged during a turn', async () => {
	async function run(optIn: boolean) {
		const { list, runTurn } = await fixture({ optIn });
		const before = await list();
		const calls = await runTurn();
		expect(await list()).toEqual(before);
		expect(JSON.stringify(calls)).not.toMatch(
			/allow_skill_updates_from_chat|allowSkillUpdatesFromChat|chat_writable|propose_skill_update/,
		);
		return calls[0].tools?.map(({ name }) => name);
	}
	expect(await run(true)).toEqual(await run(false));
});

it('refreshes list and detail eligibility per integration without changing skills or permissions', async () => {
	const { request, pid, own, path, list } = await fixture();
	const [original] = await list();
	for (const enabled of [true, false]) {
		await expectOk(
			await request('PATCH', `/projects/${pid}/integrations/${own.id}`, {
				config: { ...localConfig, allow_skill_updates_from_chat: enabled },
			}),
		);
		const [current] = await list();
		expect(current.access).toEqual({ ...original.access, chat_writable: enabled });
		const { skill } = await expectOk(
			await request('GET', `${path}/${original.ref}`),
			'conversations.getSkill',
		);
		expect(skill).toEqual({ ...current, content: local.content });
	}
});

it('starts a copied integration with chat updates off and leaves the source opted in', async () => {
	const { request, pid, own, list } = await fixture({ optIn: true });
	const target = await expectOk(
		await request('POST', '/projects', { name: 'Destination', description: '' }),
		'projects.create',
		201,
	);
	const copy = await expectOk(
		await request('POST', `/projects/${target.id}/integrations/copy`, {
			source_project_id: pid,
			source_integration_id: own.id,
		}),
		'integrations.project.copy',
		201,
	);
	expect(copy.config.skills).toEqual([local]);
	const { skills } = await expectOk(
		await request('GET', `/projects/${target.id}/chat-skills`),
		'conversations.listSkills',
	);
	expect(skills.find((skill) => skill.scope === 'project')).toMatchObject({
		source: { id: copy.id },
		access: { chat_writable: false },
	});
	expect((await list())[0].access.chat_writable).toBe(true);
});

it('rejects malformed opt-ins without publishing a new revision', async () => {
	const { request, pid, own, list } = await fixture();
	const before = await list();
	for (const value of ['true', 'false', 1, null, [], {}]) {
		await expectError(
			await request('PATCH', `/projects/${pid}/integrations/${own.id}`, {
				config: { skills: [local], allow_skill_updates_from_chat: value },
			}),
			422,
		);
	}
	expect(await list()).toEqual(before);
});

it('checks chat access and source permissions again on detail reads', async () => {
	const { bucket, deps, path, list, pid, own } = await fixture({ optIn: true });
	const skills = await list();
	const [project, org, image] = skills.map(({ ref }) => `${path}/${ref}`);
	for (const defaultRole of ['viewer', 'editor'] as const) {
		const member = createTestApi({
			bucket,
			userId: UserId.parse(defaultRole),
			deps: { ...deps, policy: { defaultRole } },
		});
		const catalog = await list(member.request);
		expect(catalog.map((s) => s.access.can_read)).toEqual([true, false, false]);
		expect(catalog.every((s) => !s.access.can_manage && !s.access.chat_writable)).toBe(true);
		await expectError(
			await member.request('PATCH', `/projects/${pid}/integrations/${own.id}`, {
				config: { skills: [local], allow_skill_updates_from_chat: false },
			}),
			403,
		);
		await expectOk(await member.request('GET', project));
		await expectError(await member.request('GET', org), 403);
		await expectError(await member.request('GET', image), 403);
	}
	const root = UserId.parse('root');
	const admin = createTestApi({
		bucket,
		userId: root,
		deps: { ...deps, policy: { superAdmins: [root] } },
	});
	const adminList = await list(admin.request);
	expect(adminList[2].description).toBe(deployed.description);
	expect(adminList.map(({ access }) => access.can_manage)).toEqual([true, true, false]);
	expect(adminList.map(({ access }) => access.chat_writable)).toEqual([true, false, false]);
	const detail = await expectOk(await admin.request('GET', image), 'conversations.getSkill');
	expect(detail.skill.content).toBe(deployed.content);
	expect(JSON.stringify(detail)).not.toContain(deployed.directory);
	const disabled = createTestApi({ bucket });
	const outsider = createTestApi({ bucket, userId: UserId.parse('outsider'), deps });
	const machine = createTestApi({
		bucket,
		deps,
		subject: { credential: { kind: 'service-account' } },
	});
	for (const url of [path, project]) {
		await expectError(await disabled.request('GET', url), 404);
		await expectError(await outsider.request('GET', url), 404);
		await expectError(await machine.request('GET', url), 403);
	}
});

it('keeps references across edits but never redirects them to an override or disabled source', async () => {
	const { integrations, pid, request, own, path, list } = await fixture({ optIn: true });
	const [original, inherited] = await list();
	await integrations.update(
		pid,
		own.id,
		{ config: { skills: [{ ...local, content: 'New body' }] } },
		ACTOR,
	);
	expect((await list())[0]).toMatchObject({ ref: original.ref, revision: '2' });
	const override = await integrations.create(
		pid,
		{ kind: 'agent_context', name: 'team', config: { skills: [shared] } },
		ACTOR,
	);
	const [, replacement] = await list();
	expect(replacement.ref).not.toBe(inherited.ref);
	expect(replacement.access.chat_writable).toBe(false);
	await integrations.update(
		pid,
		override.id,
		{ config: { skills: [shared], allow_skill_updates_from_chat: true } },
		ACTOR,
	);
	expect((await list()).map((s) => s.access.chat_writable)).toEqual([false, true, false]);
	await expectError(await request('GET', `${path}/${inherited.ref}`), 404);
	await integrations.update(pid, override.id, { enabled: false }, ACTOR);
	await expectError(await request('GET', `${path}/${replacement.ref}`), 404);
	expect((await list()).map((s) => s.name)).toEqual([local.name, deployed.name]);
	await expectError(await request('GET', `${path}/${inherited.ref}`), 404);
});

async function integrationFixture(scope: 'project' | 'org') {
	const context = await fixture();
	const { bucket, deps, request, pid, own, inherited } = context;
	const root = UserId.parse('root');
	const org = scope === 'org';
	const write = org
		? createTestApi({ bucket, userId: root, deps: { ...deps, policy: { superAdmins: [root] } } })
				.request
		: request;
	const url = org ? '/org/integrations' : `/projects/${pid}/integrations`;
	return {
		...context,
		write,
		url,
		target: org ? inherited : own,
		name: org ? shared.name : local.name,
	};
}

it.each(['project', 'org'] as const)(
	'rejects a %s create that would shadow a deployment skill and keeps chat usable',
	async (scope) => {
		const { request, write, url, list, runTurn } = await integrationFixture(scope);
		const before = await list();
		const body = {
			kind: 'agent_context',
			name: 'imported',
			config: { skills: [{ name: deployed.name, content: 'Conflicting' }] },
		};
		if (scope === 'org') await expectError(await request('POST', url, body), 403);
		const error = await expectError(await write('POST', url, body), 422, 'VALIDATION_ERROR');
		expect(error.message).toBe(
			'The deployment already provides skill “image”. Use a different skill name.',
		);
		expect(await list()).toEqual(before);
		expect((await runTurn()).length).toBeGreaterThan(0);
	},
);

it.each(['project', 'org'] as const)(
	'keeps chat available when a %s restore conflicts with a deployment skill',
	async (scope) => {
		const {
			deps,
			request,
			write,
			url: base,
			target,
			name,
			list,
			runTurn,
		} = await integrationFixture(scope);
		const url = `${base}/${target.id}`;
		const removed = await expectOk(
			await write('PATCH', url, { config: { skills: [] } }),
			`integrations.${scope}.update`,
		);
		deps.deploymentSkills.push({ ...deployed, name });
		const history = await expectOk(
			await write('GET', `${url}/versions/1`),
			`integrations.${scope}.compare`,
		);
		const body = {
			config: { skills: history.selected.skills },
			change_note: 'Restored skill from v1',
		};
		const headers = { 'if-match': JSON.stringify(removed.updated_at) };
		if (scope === 'org') await expectError(await request('PATCH', url, body, headers), 403);
		const error = await expectError(
			await write('PATCH', url, body, headers),
			422,
			'VALIDATION_ERROR',
		);
		expect(error.message).toContain('deployment');
		expect(error.message).not.toContain(deployed.directory);
		expect(error.message).not.toContain(deployed.content);
		expect(
			(await list()).filter((skill) => skill.name === name).map((skill) => skill.scope),
		).toEqual(['deployment']);
		const detail = await expectOk(await write('GET', url), `integrations.${scope}.get`);
		expect(detail.current_version).toBe(removed.current_version);
		expect((await runTurn()).length).toBeGreaterThan(0);
	},
);

it('rejects deployment name conflicts before returning a partial catalog or detail', async () => {
	const { request, path, integrations, pid, own, list } = await fixture();
	const skills = await list();
	await integrations.update(
		pid,
		own.id,
		{ config: { skills: [{ name: deployed.name, content: 'Conflicting' }] } },
		ACTOR,
	);
	for (const url of [path, `${path}/${skills[1].ref}`]) {
		const error = await expectError(await request('GET', url), 422, 'VALIDATION_ERROR');
		expect(error.message).toContain('Duplicate agent skill');
	}
});

it.each(['project', 'org'])(
	'rechecks %s skill access when a manager is demoted during resolution',
	async (scope) => {
		const { bucket, deps, request, pid, path, afterResolution, list } = await fixture({
			optIn: true,
		});
		const userId = UserId.parse('manager');
		const members = `/projects/${pid}/members`;
		await expectOk(await request('POST', members, { user_id: userId, role: 'manager' }), 201);
		const member = createTestApi({ bucket, deps, userId }).request;
		const [project, org] = await list(member);
		expect(project.access.chat_writable).toBe(true);
		expect(org.access.can_read).toBe(true);
		const detail = `${path}/${scope === 'project' ? project.ref : org.ref}`;
		afterResolution(async () =>
			expectOk(await request('PUT', `${members}/${userId}`, { role: 'editor' })),
		);
		if (scope === 'project') {
			const { skill } = await expectOk(await member('GET', detail), 'conversations.getSkill');
			expect(skill.access).toEqual({ can_read: true, can_manage: false, chat_writable: false });
		} else {
			await expectError(await member('GET', detail), 403);
		}
		await expectOk(await request('DELETE', `${members}/${userId}`));
		await expectError(await member('GET', detail), 404);
	},
);

it.each([
	['list', 'revoked'],
	['detail', 'revoked'],
	['list', 'lowered'],
	['detail', 'lowered'],
	['list', 'unavailable'],
	['detail', 'unavailable'],
])('withholds the %s when clearance is %s during skill resolution', async (route, change) => {
	const { bucket, deps, pid, path, list, afterResolution } = await fixture();
	const resourceSecurity = localResourceSecurity(['UNCLASSIFIED', 'SECRET'], makeSubjectContext());
	const resolve = vi.spyOn(resourceSecurity.subjectContext!, 'resolve');
	const api = createTestApi({ bucket, deps: { ...deps, resourceSecurity } });
	await api.deps.services.projects.setSecurityLabels(
		pid,
		{ classification: 'SECRET', compartments: [] },
		ACTOR,
	);
	const [skill] = await list(api.request);
	const url = route === 'list' ? path : `${path}/${skill.ref}`;
	afterResolution(() => {
		if (change === 'unavailable') resolve.mockRejectedValue(new Error('Clearance lookup failed'));
		else
			resolve.mockResolvedValue(
				change === 'revoked' ? null : makeSubjectContext({ classification: 'UNCLASSIFIED' }),
			);
	});
	await expectError(await api.request('GET', url), 404);
	resolve.mockRestore();
	await expectOk(await api.request('GET', url));
});

it.each(['viewer', 'admin'])('limits org and deployment descriptions for a %s', async (role) => {
	const { bucket, deps, inherited, list } = await fixture();
	const descriptions = [
		'Ordinary description',
		'GITHUB_TOKEN=sample-value',
		'OPENAI_API_KEY=sample-value',
		'$HOME/.config/internal/scripts/run.sh',
		'--token sample-value',
		'Use ${HOME}/private/files',
		'Run with --api-key "two words"',
		'Authorization: Bearer sample-value',
		'Read C:\\private\\data.csv',
		'Run -p sample-value',
		'GITHUB_TOKEN: sample-value',
	];
	const skills = descriptions.map((description, i) => ({
		name: `org-${i}`,
		content: `---\ndescription: ${JSON.stringify(description)}\n---\nPrivate instructions`,
	}));
	await deps.orgIntegrations.update(inherited.id, { config: { skills } }, ACTOR);
	const deploymentSkills = skills.map(({ content }, i) => ({
		name: `image-${i}`,
		directory: deployed.directory,
		description: agentSkillDescription(content),
		content,
	}));
	const canRead = role === 'admin';
	const userId = UserId.parse(role);
	const api = createTestApi({
		bucket,
		userId,
		deps: {
			...deps,
			deploymentSkills,
			policy: canRead ? { superAdmins: [userId] } : { defaultRole: 'viewer' },
		},
	});
	const catalog = await list(api.request);
	const expected = descriptions.map((description, i) => (canRead && i === 0 ? description : null));
	expect(catalog[0].description).toBe('Analyze data');
	for (const scope of ['org', 'deployment']) {
		const entries = catalog.filter((skill) => skill.scope === scope);
		expect(entries).toHaveLength(descriptions.length);
		expect(entries.every((skill) => skill.access.can_read === canRead)).toBe(true);
		expect(entries.map((skill) => skill.description)).toEqual(expected);
	}
	expect(JSON.stringify(catalog)).not.toMatch(
		/sample-value|internal\/scripts|two words|Private instructions/,
	);
});

it('keeps sensitive or malformed frontmatter out of previews and preserves authorized content', async () => {
	const { request, path, integrations, pid, own } = await fixture();
	const content =
		'---\ndescription: "Read /opt/private/image/data.csv with token=private-value at https://internal.example/run"\n---\nInstructions';
	const skills = [
		{ name: local.name, content },
		{ name: 'broken', content: '---\ndescription: [invalid\n---\nDo not use the body as fallback' },
	];
	await integrations.update(pid, own.id, { config: { skills } }, ACTOR);
	const response = await request('GET', path);
	expect(response.headers.get('cache-control')).toContain('no-store');
	const catalog = await expectOk(response, 'conversations.listSkills');
	expect(catalog.skills.slice(0, 2).map((skill) => skill.description)).toEqual([null, null]);
	expect(JSON.stringify(catalog)).not.toMatch(
		/private-value|internal\.example|\/opt\/private|Do not use/,
	);
	const detail = await request('GET', `${path}/${catalog.skills[0].ref}`);
	expect(detail.headers.get('cache-control')).toContain('no-store');
	expect((await expectOk(detail, 'conversations.getSkill')).skill).toEqual({
		...catalog.skills[0],
		content,
	});
});

it('supports an empty catalog and deployment-only reloads without disclosing directories', async () => {
	const { bucket, path } = await fixture();
	const ai = chatAi(chatModel());
	const empty = createTestApi({ bucket, deps: ai });
	expect(await expectOk(await empty.request('GET', path))).toEqual({ skills: [] });
	await expectError(await empty.request('GET', `${path}/unknown`), 404);
	await expectError(await empty.request('GET', `${path}/${'a'.repeat(129)}`), 422);
	const list = async (content: string, directory: string) => {
		const api = createTestApi({
			bucket,
			deps: { ...ai, deploymentSkills: [{ ...deployed, directory, content }] },
		});
		const { skills } = await expectOk(await api.request('GET', path), 'conversations.listSkills');
		expect(skills).toHaveLength(1);
		expect(JSON.stringify(skills)).not.toContain(directory);
		return skills[0];
	};
	const original = await list(deployed.content, deployed.directory);
	expect(await list(deployed.content, '/moved')).toEqual(original);
	const edited = await list('New body', '/moved');
	expect(edited.ref).toBe(original.ref);
	expect(edited.revision).not.toBe(original.revision);
});

it('does not disclose backend diagnostics or serve partial results during an outage', async () => {
	const { request, integrations, path, list } = await fixture();
	const skills = await list();
	vi.spyOn(integrations, 'resolveAgentContext').mockRejectedValue(
		new UnavailableError('internal storage path /private/config.json'),
	);
	for (const url of [path, `${path}/${skills[0].ref}`]) {
		const error = await expectError(await request('GET', url), 503);
		expect(error.message).not.toContain('/private');
	}
});

it('respects token grants even for a super admin and rechecks revocation on detail reads', async () => {
	const { bucket, deps, services, path, pid, afterResolution } = await fixture({ optIn: true });
	const { tokens } = services;
	const api = createTestApi({
		bucket,
		deps: {
			...deps,
			services,
			policy: { superAdmins: [ACTOR] },
			authenticator: composeAuthenticators(tokens, { authenticate: async () => null }),
		},
	});
	const read = (url: string, token: string) =>
		api.request('GET', url, undefined, { authorization: `Bearer ${token}` });
	await expectError(await api.request('GET', path), 401);
	const limited = await tokens.create(
		{ name: 'project', grant: { actions: ['project.read'], projects: [pid] } },
		ACTOR,
	);
	await expectError(await read(path, limited.token), 403);
	const reader = await tokens.create(
		{ name: 'reader', grant: { actions: ['project.read', 'integration.read'], projects: [pid] } },
		ACTOR,
	);
	const { skills } = await expectOk(await read(path, reader.token), 'conversations.listSkills');
	expect(skills.map((s) => s.access.can_read)).toEqual([true, false, false]);
	expect(skills.every((s) => !s.access.can_manage && !s.access.chat_writable)).toBe(true);
	await expectError(await read(`${path}/${skills[1].ref}`, reader.token), 403);
	afterResolution(() => tokens.revoke(ACTOR, reader.record.id));
	await expectError(await read(`${path}/${skills[0].ref}`, reader.token), 403);
	await expectError(await read(path, reader.token), 401);
});

it('protects pinned messages and still runs automatic skills with a project-only token', async () => {
	const { bucket, deps, services, pid, request, list, model } = await fixture();
	const { tokens } = services;
	const token = await tokens.create(
		{ name: 'project', grant: { actions: ['project.read'], projects: [pid] } },
		ACTOR,
	);
	const limited = createTestApi({
		bucket,
		deps: {
			...deps,
			services,
			authenticator: composeAuthenticators(tokens, { authenticate: async () => null }),
		},
	});
	const headers = { authorization: `Bearer ${token.token}` };
	const base = `/projects/${pid}/conversations`;
	const { conversation } = await expectOk(await request('POST', base, {}), 'conversations.create');
	const url = `${base}/${conversation.id}`;
	const skills = (await list()).map(pin);
	await expectError(
		await limited.request(
			'POST',
			`${url}/stream`,
			{ content: 'Pinned', skills: skills.map(({ ref, revision }) => ({ ref, revision })) },
			headers,
		),
		403,
	);
	const response = await limited.request(
		'POST',
		`${url}/stream`,
		{ content: 'Automatic' },
		headers,
	);
	expect(response.status).toBe(200);
	const stream = await response.text();
	expect(stream).toContain('Done');
	expect(stream).not.toContain('loaded_skills');
	expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain(shared.content);
	const saved = await expectOk(await request('GET', url), 'conversations.get');
	expect(saved.conversation.messages).toHaveLength(2);
	expect(saved.conversation.messages[1].metadata.loaded_skills).toEqual([skills[1]]);
	const read = await expectOk(
		await limited.request('GET', url, undefined, headers),
		'conversations.get',
	);
	expect(read.conversation.messages[1].metadata.loaded_skills).toBeUndefined();
});

it('rejects stale project references across projects and after delete and recreate', async () => {
	const { request, path, pid, integrations, own, list } = await fixture();
	const skills = await list();
	const original = skills[0].ref;
	const other = await expectOk(
		await request('POST', '/projects', { name: 'Other', description: '' }),
		'projects.create',
		201,
	);
	const input = { kind: 'agent_context', name: own.name, config: { skills: [local] } };
	await integrations.create(ProjectId.parse(other.id), input, ACTOR);
	await expectError(await request('GET', `/projects/${other.id}/chat-skills/${original}`), 404);
	await integrations.delete(pid, own.id);
	await integrations.create(pid, input, ACTOR);
	await expectError(await request('GET', `${path}/${original}`), 404);
	expect((await list())[0].ref).not.toBe(original);
});

it('rejects reserved names and recovers after disabling a colliding integration', async () => {
	const { request, pid, path, own, integrations, list, deps, inherited } = await fixture();
	await expectError(
		await request('POST', `/projects/${pid}/integrations`, {
			kind: 'agent_context',
			name: 'reserved',
			config: { skills: [{ name: 'marimo-pair', content: 'Reserved' }] },
		}),
		422,
	);
	await deps.orgIntegrations.update(inherited.id, { enabled: false }, ACTOR);
	await integrations.update(pid, own.id, { config: { skills: [shared] } }, ACTOR);
	await deps.orgIntegrations.update(inherited.id, { enabled: true }, ACTOR);
	const error = await expectError(await request('GET', path), 422);
	expect(error.message).toContain('Duplicate agent skill');
	await integrations.update(pid, own.id, { enabled: false }, ACTOR);
	const skills = await list();
	expect(skills.map((s) => s.name)).toEqual([shared.name, deployed.name]);
});

function pin({ name, ref, revision }: { name: string; ref: string; revision: string }) {
	return { name, ref, revision };
}

it.each(['messages', 'stream'])(
	'loads exact pins on %s and records automatic loads separately',
	async (endpoint) => {
		const { request, pid, list, model } = await fixture();
		const [project, org, image] = (await list()).map(pin);
		const base = `/projects/${pid}/conversations`;
		const { conversation } = await expectOk(
			await request('POST', base, {}),
			'conversations.create',
		);
		const url = `${base}/${conversation.id}`;
		for (const skills of [
			[{ name: project.name, revision: '1' }],
			[
				{ ref: project.ref, revision: '1' },
				{ ref: project.ref, revision: '1' },
			],
			[{ name: project.name, ref: project.ref }],
			Array.from({ length: 17 }, (_, i) => ({ ...project, name: `skill-${i}` })),
			[{ ...project, content: 'Injected' }],
		]) {
			await expectError(
				await request('POST', `${url}/${endpoint}`, { content: 'Check', skills }),
				422,
			);
		}
		const skills = [image, project];
		const response = await request('POST', `${url}/${endpoint}`, {
			content: 'Check',
			skills: skills.map(({ ref, revision }) => ({ ref, revision })),
		});
		expect(response.status).toBe(200);
		const body = await response.text();
		expect(body).not.toContain(shared.content);
		expect(body).not.toContain(deployed.content);
		const { conversation: saved } = await expectOk(await request('GET', url), 'conversations.get');
		expect(saved.messages[0].metadata.requested_skills).toEqual(skills);
		expect(saved.messages[1].metadata.loaded_skills).toEqual([...skills, org]);
		const first = JSON.stringify(model.doStreamCalls[0].prompt);
		expect(first).toContain('Private workflow');
		expect(first).toContain(deployed.content);
		expect(first).not.toContain(shared.content);
		expect(JSON.stringify(model.doStreamCalls[1].prompt)).toContain(shared.content);
	},
);

it('withholds selected skills if project access is revoked during resolution', async () => {
	const { bucket, deps, request, pid, list, afterResolution, model } = await fixture();
	const userId = UserId.parse('editor');
	const members = `/projects/${pid}/members`;
	await expectOk(await request('POST', members, { user_id: userId, role: 'editor' }), 201);
	const member = createTestApi({ bucket, deps, userId }).request;
	const skills = (await list(member)).map(pin);
	const base = `/projects/${pid}/conversations`;
	const { conversation } = await expectOk(await member('POST', base, {}), 'conversations.create');
	afterResolution(async () => expectOk(await request('DELETE', `${members}/${userId}`)));
	await expectError(
		await member('POST', `${base}/${conversation.id}/messages`, {
			content: 'Help',
			skills: skills.map(({ ref, revision }) => ({ ref, revision })),
		}),
		404,
	);
	expect(model.doStreamCalls).toHaveLength(0);
});

it('rejects the entire streamed turn when some pins disappear or change and reports only those names', async () => {
	const { request, pid, model, list, integrations, own, deps, inherited } = await fixture();
	const skills = (await list()).map(pin);
	await integrations.update(pid, own.id, { enabled: false }, ACTOR);
	await deps.orgIntegrations.update(
		inherited.id,
		{ config: { skills: [{ ...shared, content: 'Replacement instructions' }] } },
		ACTOR,
	);
	const base = `/projects/${pid}/conversations`;
	const { conversation } = await expectOk(await request('POST', base, {}), 'conversations.create');
	const url = `${base}/${conversation.id}`;
	const response = await request('POST', `${url}/stream`, {
		content: 'Review',
		skills: skills.map(({ ref, revision }) => ({ ref, revision })),
	});
	expect(response.status).toBe(200);
	const stream = await response.text();
	expect(stream).toContain('selected skill');
	expect(stream).not.toContain('Replacement instructions');
	const { conversation: saved } = await expectOk(await request('GET', url), 'conversations.get');
	expect(saved.messages[0].metadata.requested_skills).toEqual(skills);
	expect(saved.messages[1].metadata.skill_issue).toEqual({
		reason: 'unavailable',
		names: [local.name, shared.name],
	});
	expect(saved.messages[1].metadata.loaded_skills).toBeUndefined();
	expect(model.doStreamCalls).toHaveLength(0);
});

it('publishes requirements without file data and deletes bundled version history with its owner', async () => {
	const { pid, own, bucket, request, list } = await fixture();
	const url = `/projects/${pid}/integrations/${own.id}`;
	const files = ['references/notes.md', 'assets/image', 'scripts/check.py'].map((path) => ({
		path,
		base64: btoa('private supporting data'),
	}));
	const skill = { ...local, files };
	const save = (skills: unknown[]) => request('PATCH', url, { config: { skills } });
	await expectError(
		await save([{ ...skill, files: [{ ...files[0], path: 'assets/../private' }] }]),
		422,
	);
	expect((await save([skill])).status).toBe(200);
	const [summary] = await list();
	expect(summary).toMatchObject({
		revision: '2',
		runtime_requirements: ['references', 'sandbox_assets', 'script_execution'],
	});
	expect(summary.runtime_warnings).toHaveLength(2);
	expect(JSON.stringify(summary)).not.toContain(files[0].base64);
	expect(JSON.stringify(summary)).not.toContain(files[0].path);
	expect((await save([local])).status).toBe(200);
	const history = await expectOk(
		await request('GET', `${url}/versions/2`),
		'integrations.project.compare',
	);
	expect(history.current.skills).toEqual([local]);
	expect(history.selected.skills).toEqual([skill]);
	expect((await request('DELETE', url)).ok).toBe(true);
	expect(
		(await bucket.list({ prefix: paths.project(pid).integration(own.id).base })).objects,
	).toHaveLength(0);
});
