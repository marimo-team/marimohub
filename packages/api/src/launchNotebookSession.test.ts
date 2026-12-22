import { expect, it, vi } from 'vitest';
import { bucketStorage, MetadataStorageError } from '@marimo-hub/core/ports/metadata';
import type { NotebookId } from '@marimo-hub/core';
import { sha256Hex } from '@marimo-hub/core/sha256';
import {
	AppPoolService,
	createSandboxId,
	createNotebookId,
	createServices,
	Millis,
	paths,
	SessionId,
	WarmPoolService,
	WarmPoolStore,
} from '@marimo-hub/core';
import {
	serializedEditorPage,
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox,
	uid,
} from '@marimo-hub/core/testing';
import { MemoryBucket } from '@marimo-hub/core/testing/memory-bucket';
import { createInitializedBucket, makeTestDeps, makeTestWif } from './testing';
import { launchNotebookSession } from './launchNotebookSession';
import {
	getEditorSessionState,
	startNotebookSession,
	takeOverNotebookEditor,
} from './routes/sessionStart';

async function fixture(requestedId?: NotebookId) {
	const { instance, calls } = makeFakeSandbox();
	const deps = makeTestDeps(await createInitializedBucket(), {
		compute: fakeComputeFrom(instance),
	});
	deps.sandbox.auth = 'on';
	deps.sandbox.sessionLifetime = {
		maxLifetimeMs: Millis.hours(1),
		idleTimeoutMsByMode: { edit: Millis.hours(1), app: Millis.hours(1) },
		connectionAware: false,
		extensionMs: Millis.of(0),
		snapshotIntervalMs: Millis.of(0),
		sweepIntervalMs: Millis.minutes(1),
	};
	const project = await deps.services.projects.createProject(
		{ name: 'Project', description: '' },
		ACTOR,
	);
	const notebook = await deps.services.notebooks.createNotebook(
		project.id,
		{ title: 'Notebook', description: '', code: 'import marimo' },
		ACTOR,
		requestedId,
	);
	const input = {
		deps,
		pid: project.id,
		nid: notebook.id,
		body: undefined,
		user: { id: ACTOR, email: 'actor@example.com', credential: { kind: 'development' as const } },
		request: {
			method: 'POST',
			path: '/launch',
			hostname: 'localhost',
			appBaseUrl: 'http://localhost',
		},
		lifetime: { maxLifetimeMs: Millis.minutes(5), idleTimeoutMs: Millis.minutes(1) },
	};
	const duringExposure = (work: () => unknown) => {
		const exposure = deps.sandbox.exposure;
		const prepare = exposure.prepare.bind(exposure);
		vi.spyOn(exposure, 'prepare').mockImplementation(async (context) => {
			await work();
			return prepare(context);
		});
	};
	return { input, instance, calls, sessions: deps.services.sessions, duringExposure };
}

function warmPool(deps: ReturnType<typeof makeTestDeps>) {
	return new WarmPoolService(
		new WarmPoolStore(deps.bucket, 'kubernetes'),
		deps.compute,
		deps.services.sessions,
		{
			enabled: true,
			size: 1,
			profiles: [{ key: 'default', resources: {} }],
			creationTimeoutMs: 300_000,
			minimumRemainingMs: 60_000,
		},
	);
}

async function enableSavedPage(input: Awaited<ReturnType<typeof fixture>>['input']) {
	input.deps.sandbox.instantNotebookPreview = true;
	const code = 'import marimo';
	await input.deps.services.notebooks.commitSession(
		input.pid,
		input.nid,
		{ code, page: await serializedEditorPage(code) },
		ACTOR,
	);
}

it.each(['edit', 'app', 'temporary'] as const)(
	'applies host settings to a new %s without leaking editor preferences',
	async (mode) => {
		const { input, calls } = await fixture();
		input.deps.policy.editorSandboxSharing = 'exclusive';
		const preferences = vi.fn(async () => ({
			display: { default_width: 'full' },
			sharing: { html: true },
			ai: { rules: 'overridden' },
		}));
		const launch = () =>
			launchNotebookSession({
				...input,
				body: mode === 'temporary' ? { mode: 'edit', edit_intent: 'temporary' } : { mode },
				hostIntegrations: [
					{ css: '.first {}' },
					{ env: { MARIMO_MANAGE_SCRIPT_METADATA: 'true', XDG_CONFIG_HOME: '/unexpected' } },
					{ editor: { config: preferences } },
					{
						css: '.second {}',
						editor: {
							env: { EDITOR_ONLY: 'active' },
							config: (id: SessionId) => ({ ai: { rules: id } }),
						},
					},
				],
			});
		const first = await launch();
		await first.completion;
		const config = calls.writeFile.filter((file) => file.path.endsWith('/marimo/marimo.toml'));
		expect(config).toHaveLength(1);
		expect(config[0].content).toContain('html = false');
		expect(config[0].content).toContain(
			mode === 'edit' ? 'default_width = "full"' : 'default_width = "medium"',
		);
		expect(calls.setEnvVars).toContainEqual(
			expect.objectContaining({
				MARIMO_MANAGE_SCRIPT_METADATA: 'true',
				XDG_CONFIG_HOME: '/tmp/marimohub-config',
			}),
		);
		expect(calls.writeFile.find((file) => file.path.endsWith('/brand.css'))?.content).toContain(
			'.first {}\n.second {}',
		);
		expect(config[0].content).toContain('custom_css');
		const vars = Object.assign({}, ...calls.setEnvVars);
		expect(vars.EDITOR_ONLY).toBe(mode === 'edit' ? 'active' : undefined);
		if (mode === 'edit') {
			expect(config[0].content).toContain(first.session_id);
			const reuse = await launch();
			await reuse.completion;
			expect(reuse.reused).toBe(true);
			expect(preferences).toHaveBeenCalledOnce();
		} else expect(preferences).not.toHaveBeenCalled();
	},
);

it.each([
	['edit', true, 'import marimo', true],
	['edit', true, 'other source', false],
	['edit', false, 'import marimo', false],
	['app', true, 'import marimo', false],
] as const)(
	'advertises only a matching host page for an enabled editor (%s, %s, %s)',
	async (mode, enabled, source, expected) => {
		const { input } = await fixture(createNotebookId());
		input.deps.sandbox.instantNotebookPreview = enabled;
		const admission = await launchNotebookSession({
			...input,
			body: { mode },
			hostEditorPage: {
				marimo_version: '0.26.0',
				html: '<html/>',
				source_sha256: await sha256Hex(source),
			},
		});
		await admission.completion;
		expect(admission.savedEditorPage).toBe(expected || undefined);
	},
);

it('signals saved-page availability on host admission before readiness', async () => {
	const { input, instance } = await fixture();
	await enableSavedPage(input);
	const gate = Promise.withResolvers<void>();
	instance.ready = () => gate.promise;
	const admission = await launchNotebookSession(input);
	try {
		expect(admission.savedEditorPage).toBe(true);
	} finally {
		gate.resolve();
		await admission.completion;
	}
});

it.each(['edit', 'app'] as const)(
	'returns the committed %s admission while readiness is pending',
	async (mode) => {
		const { input, instance, sessions } = await fixture();
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		input.deps.metrics = metrics;
		const gate = Promise.withResolvers<void>();
		instance.ready = () => gate.promise;
		const launch = (actor: string) =>
			launchNotebookSession({ ...input, initiatorId: uid(actor), body: { mode } });
		const before = Date.now();
		const first = await launch('first');
		try {
			const stored = await sessions.getSession(input.pid, first.session_id);
			expect(stored).toMatchObject({
				status: 'starting',
				initiator_id: uid('first'),
				admitted_at: expect.any(String),
				idle_timeout_ms: input.lifetime.idleTimeoutMs,
			});
			expect(first.kernel_auth_token).toBeTruthy();
			expect(first.kernel_auth_token).toBe(stored.kernel_auth_token);
			const second = await launch('second');
			expect(second).toMatchObject({ session_id: first.session_id, reused: true });
			await second.completion;
			expect(
				metrics.increment.mock.calls.filter(([name]) => name === 'sessions.start'),
			).toHaveLength(0);
		} finally {
			gate.resolve();
		}
		expect(await first.completion).toMatchObject({
			session_id: first.session_id,
			status: 'running',
		});
		await expect
			.poll(() =>
				metrics.increment.mock.calls
					.filter(([name]) => name === 'sessions.start')
					.map(([, , tags]) => tags.path)
					.sort((a: string, b: string) => a.localeCompare(b)),
			)
			.toEqual(['cold', 'reuse']);
		const running = await sessions.getSession(input.pid, first.session_id);
		expect(running.initiator_id).toBe(uid('first'));
		expect(Date.parse(running.expires_at!)).toBeGreaterThanOrEqual(
			before + input.lifetime.maxLifetimeMs,
		);
		expect(Date.parse(running.expires_at!)).toBeLessThanOrEqual(
			Date.now() + input.lifetime.maxLifetimeMs,
		);
	},
);

async function addEditor(input: Awaited<ReturnType<typeof fixture>>['input']) {
	const user = { ...input.user, id: uid('editor') };
	await input.deps.services.projects.addMember(input.pid, { user_id: user.id }, 'editor', ACTOR);
	return user;
}

it('keeps an isolated host workspace writable without injecting editor or project credentials', async () => {
	const { input, calls, sessions } = await fixture();
	const resolve = vi.fn(() => ({ key: 'personal', path: '/mnt/home' }));
	const exchange = vi.fn(async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' }));
	input.deps.wif = makeTestWif({ defaultEnabled: true, exchange });
	input.deps.sandbox.userHome = { resolve };
	const preferences = vi.fn(() => ({ display: { default_width: 'full' } }));
	const request = {
		...input,
		isolatedEditor: true,
		initiatorId: uid('first'),
		hostIntegrations: [{ editor: { config: preferences, env: { PERSONAL: 'secret' } } }],
	};
	const first = await launchNotebookSession(request);
	await first.completion;
	const stored = await sessions.getSession(input.pid, first.session_id);
	expect(stored).toMatchObject({
		isolated_editor: true,
		initiator_id: uid('first'),
		editor_sandbox_sharing: 'exclusive',
		restricted_viewer_credentials: true,
	});
	expect(stored.ephemeral).toBeFalsy();
	expect(stored.publish_request_key_hash).toBeUndefined();
	expect(exchange).not.toHaveBeenCalled();
	expect(resolve).not.toHaveBeenCalled();
	expect(preferences).not.toHaveBeenCalled();
	expect(Object.assign({}, ...calls.setEnvVars)).not.toHaveProperty('PERSONAL');
	await expect(
		launchNotebookSession({ ...request, initiatorId: uid('second') }),
	).rejects.toMatchObject({ status: 403 });
	await expect(launchNotebookSession(input)).rejects.toMatchObject({ status: 403 });
	const reused = await launchNotebookSession(request);
	expect(reused).toMatchObject({ session_id: first.session_id, reused: true });
	await reused.completion;
});

it('does not reuse an ordinary editor when an isolated host workspace is requested', async () => {
	const { input, sessions } = await fixture();
	const request = { ...input, initiatorId: uid('first') };
	const first = await launchNotebookSession(request);
	await first.completion;
	await expect(launchNotebookSession({ ...request, isolatedEditor: true })).rejects.toMatchObject({
		status: 403,
	});
	expect((await sessions.getSession(input.pid, first.session_id)).status).toBe('running');
});

it('rejects a different initiator even if its launch loses the editor claim race', async () => {
	const { input, sessions } = await fixture();
	const request = { ...input, isolatedEditor: true, initiatorId: uid('first') };
	const winner = await launchNotebookSession(request);
	await winner.completion;
	// Both launches saw an empty notebook before the winning claim was written.
	vi.spyOn(sessions, 'findReusableEditor').mockResolvedValueOnce({ sharing: 'exclusive' });
	await expect(
		launchNotebookSession({ ...request, initiatorId: uid('second') }),
	).rejects.toMatchObject({ status: 403 });
	expect(await sessions.getEditorClaim(input.pid, input.nid)).toMatchObject({
		session_id: winner.session_id,
	});
	expect((await sessions.getSession(input.pid, winner.session_id)).status).toBe('running');
});

it('prevents another project editor from taking over an isolated host session', async () => {
	const { input, sessions } = await fixture();
	const user = await addEditor(input);
	const editor = await launchNotebookSession({
		...input,
		isolatedEditor: true,
		initiatorId: uid('first'),
	});
	await editor.completion;
	const state = await getEditorSessionState(input.deps, user, input.pid, input.nid);
	expect(state.can_take_over).toBe(false);
	await expect(
		takeOverNotebookEditor({
			...input,
			user,
			body: {
				takeover_id: 'denied',
				expected_holder_session_id: editor.session_id,
				expected_activity: 'unknown',
				acknowledge_disruption: true,
			},
		}),
	).rejects.toMatchObject({ status: 409 });
	expect((await sessions.getEditorClaim(input.pid, input.nid))?.transfer).toBeUndefined();
	expect((await sessions.getSession(input.pid, editor.session_id)).status).toBe('running');
});

it('cannot use a pending replacement to turn another notebook into an isolated editor', async () => {
	const { input, sessions } = await fixture();
	const user = await addEditor(input);
	input.deps.policy.editorSandboxSharing = 'exclusive';
	const editor = await launchNotebookSession({ ...input, user });
	await editor.completion;
	await sessions.reserveTakeover(input.pid, input.nid, {
		takeoverId: 'replacement',
		requestedBy: ACTOR,
		expectedHolder: editor.session_id,
		expectedActivity: 'idle',
	});
	await sessions.setTakeoverPhase(input.pid, input.nid, 'replacement', 'ready');
	await expect(
		launchNotebookSession({ ...input, isolatedEditor: true, initiatorId: uid('first') }),
	).rejects.toMatchObject({ status: 409 });
	expect(
		(await sessions.getEditorClaim(input.pid, input.nid))?.transfer?.replacement_session_id,
	).toBeUndefined();
});

it('rejects incompatible isolated launches before starting compute', async () => {
	const { input, sessions } = await fixture();
	const isolated = { ...input, isolatedEditor: true };
	await expect(launchNotebookSession(isolated)).rejects.toMatchObject({ status: 400 });
	for (const body of [{ mode: 'app' }, { edit_intent: 'temporary' }] as const) {
		await expect(
			launchNotebookSession({ ...isolated, body, initiatorId: uid('first') }),
		).rejects.toMatchObject({ status: 400 });
	}
	await expect(
		launchNotebookSession({
			...isolated,
			initiatorId: uid('first'),
			body: { mode: 'edit', surfaces: ['opencode'] },
		}),
	).rejects.toMatchObject({ status: 403 });
	const user = await addEditor(input);
	await expect(
		launchNotebookSession({ ...isolated, user, initiatorId: user.id }),
	).rejects.toMatchObject({ status: 403 });
	expect(await sessions.listSessions()).toHaveLength(0);
});

it.each(['edit', 'app'] as const)(
	'provisions the host-selected %s profile from its allowlist',
	async (mode) => {
		const { input, sessions } = await fixture();
		const standard = { name: 'cpu', resources: { cpu: 4 } };
		const resources = { cpu: 8 };
		const name = `${mode}-large`;
		input.deps.sandbox.computeProfiles = [standard, { name: 'edit-large', resources }];
		input.deps.sandbox.appComputeProfiles = [standard, { name: 'app-large', resources }];
		for (const invalid of ['', mode === 'edit' ? 'app-large' : 'edit-large']) {
			await expect(
				launchNotebookSession({ ...input, body: { mode }, hostComputeProfile: invalid }),
			).rejects.toMatchObject({ status: 400, message: 'Unknown host compute profile' });
		}
		const accepted = await launchNotebookSession({
			...input,
			body: { mode },
			hostComputeProfile: name,
		});
		await accepted.completion;
		expect(await sessions.getSession(input.pid, accepted.session_id)).toMatchObject({
			compute_profile: name,
			compute_resources: { cpu: 8 },
		});
	},
);

it('allows an editor to launch with the default profile and reserves host selection for the owner', async () => {
	const { input, sessions } = await fixture();
	const user = await addEditor(input);
	input.deps.sandbox.computeProfiles = [{ name: 'cpu', resources: { cpu: 2 } }];
	await expect(
		launchNotebookSession({ ...input, user, hostComputeProfile: 'cpu' }),
	).rejects.toMatchObject({ status: 403 });
	expect(await sessions.listSessions()).toHaveLength(0);
	const launch = await launchNotebookSession({ ...input, user });
	await launch.completion;
	expect(await sessions.getSession(input.pid, launch.session_id)).toMatchObject({
		compute_profile: 'cpu',
	});
});

it('rejects unauthorized starts before returning a session', async () => {
	const { input, sessions } = await fixture();
	await expect(
		launchNotebookSession({ ...input, user: { ...input.user, id: uid('outsider') } }),
	).rejects.toThrow();
	expect(await sessions.listSessions()).toHaveLength(0);
});

it.each([
	{ kind: 'personal-access-token' as const, mcpResource: 'https://hub.test/mcp' },
	{ kind: 'development' as const, expiresAt: '2020-01-01T00:00:00Z' },
])('rejects ineligible credentials before allocating a session', async (credential) => {
	const { input, sessions } = await fixture();
	await expect(
		launchNotebookSession({ ...input, user: { ...input.user, credential } }),
	).rejects.toThrow();
	expect(await sessions.listSessions()).toHaveLength(0);
});

it('leaves catalog initialization to a human when a service account attempts a launch', async () => {
	const { input } = await fixture();
	const bucket = new MemoryBucket();
	await expect(
		launchNotebookSession({
			...input,
			deps: makeTestDeps(bucket),
			lifetime: undefined,
			user: { ...input.user, credential: { kind: 'service-account' } },
		}),
	).rejects.toThrow();
	expect(await bucket.head(paths.catalog)).toBeNull();
});

it('rejects a suspended owner before allocating a session', async () => {
	const { input, sessions } = await fixture();
	await input.deps.services.identities.upsert(input.user);
	expect(await input.deps.services.identities.isSuspended(input.user.id)).toBe(false);
	await createServices(input.deps.bucket).identities.setSuspension(input.user.id, true);
	const prepare = vi.spyOn(input.deps.sandbox.exposure, 'prepare');
	await expect(launchNotebookSession(input)).rejects.toThrow('suspended');
	expect(prepare).not.toHaveBeenCalled();
	expect(await sessions.listSessions()).toHaveLength(0);
});

it('rechecks project membership before handing off a prepared session', async () => {
	const { input, duringExposure } = await fixture();
	const editor = { ...input.user, id: uid('member'), email: 'member@example.com' };
	const projects = createServices(input.deps.bucket).projects;
	await projects.addMember(input.pid, { user_id: editor.id }, 'editor', ACTOR);
	duringExposure(() => projects.removeMember(input.pid, editor.id, ACTOR));
	await expect(launchNotebookSession({ ...input, user: editor })).rejects.toThrow();
});

it('rejects a PAT revoked while preparing exposure', async () => {
	const { input, duringExposure } = await fixture();
	const { tokens } = input.deps.services;
	const { record } = await tokens.create({ name: 'launch' }, ACTOR);
	duringExposure(() => tokens.revoke(ACTOR, record.id));
	await expect(
		launchNotebookSession({
			...input,
			user: { ...input.user, credential: { kind: 'personal-access-token', id: record.id } },
		}),
	).rejects.toThrow('revoked');
});

it('finishes provisioning after the host disconnects during a launch', async () => {
	const { input, duringExposure } = await fixture();
	const controller = new AbortController();
	duringExposure(() => controller.abort());
	const accepted = await launchNotebookSession({
		...input,
		request: { ...input.request, signal: controller.signal },
	});
	await expect(accepted.completion).resolves.toMatchObject({ status: 'running' });
});

it('withholds credentials from a concurrent caller until exposure preparation succeeds', async () => {
	const { input } = await fixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(input.deps.sandbox.exposure, 'prepare').mockImplementation(async () => {
		entered.resolve();
		await release.promise;
		throw new Error('exposure failed');
	});
	const first = launchNotebookSession(input);
	await entered.promise;
	try {
		await expect(launchNotebookSession(input)).rejects.toThrow('admission is still in progress');
	} finally {
		release.resolve();
	}
	await expect(first).rejects.toThrow('exposure failed');
});

it('reports provisioning failure on the accepted session', async () => {
	const { input, sessions, instance } = await fixture();
	const gate = Promise.withResolvers<void>();
	instance.ready = () => gate.promise;
	const accepted = await launchNotebookSession(input);
	gate.reject(new Error('readiness failed'));
	await expect(accepted.completion).rejects.toThrow();
	expect(await sessions.getSession(input.pid, accepted.session_id)).toMatchObject({
		status: 'failed',
	});
});

it('rejects lifetimes the deployment cannot enforce', async () => {
	const { input, sessions } = await fixture();
	const launchWith = (maxLifetimeMs: number) =>
		launchNotebookSession({
			...input,
			lifetime: { ...input.lifetime, maxLifetimeMs: Millis.of(maxLifetimeMs) },
		});
	await expect(launchWith(Number.NaN)).rejects.toThrow('whole milliseconds');
	await expect(launchWith(Millis.hours(2))).rejects.toThrow('deployment limit');
	input.deps.sandbox.sessionLifetime!.connectionAware = true;
	await expect(launchNotebookSession(input)).rejects.toThrow('connection-aware');
	expect(await sessions.listSessions()).toHaveLength(0);
});

it('reuses a running session started by the HTTP path without an admission receipt', async () => {
	const { input, sessions } = await fixture();
	const first = await startNotebookSession(input);
	const original = await sessions.getSession(input.pid, SessionId.parse(first.session_id));
	const accepted = await launchNotebookSession({
		...input,
		lifetime: { ...input.lifetime, maxLifetimeMs: Millis.minutes(2) },
	});
	expect(accepted).toMatchObject({ session_id: first.session_id, reused: true });
	const session = await sessions.getSession(input.pid, accepted.session_id);
	expect(session.admitted_at).toBeUndefined();
	await accepted.completion;
	expect(original.expires_at).toBeTruthy();
	expect(session.expires_at).toBe(original.expires_at);
});

it.each(['session.attach', 'session.proxy'] as const)(
	'withholds the kernel token without %s',
	async (excluded) => {
		const { input, sessions } = await fixture();
		await enableSavedPage(input);
		const actions = (
			['session.start', 'project.read', 'session.proxy', 'session.attach'] as const
		).filter((action) => action !== excluded);
		const { record } = await input.deps.services.tokens.create(
			{ name: 'launch', grant: { projects: [input.pid], actions } },
			ACTOR,
		);
		const accepted = await launchNotebookSession({
			...input,
			user: {
				...input.user,
				credential: {
					kind: 'personal-access-token',
					id: record.id,
					grant: { projects: [input.pid], actions },
				},
			},
		});
		expect(accepted.kernel_auth_token).toBeUndefined();
		expect(accepted.savedEditorPage).toBeUndefined();
		expect(
			(await sessions.getSession(input.pid, accepted.session_id)).kernel_auth_token,
		).toBeTruthy();
		await accepted.completion;
	},
);

it('recovers the original deadline after the launch owner loses the completion write', async () => {
	const { input, sessions } = await fixture();
	vi.spyOn(sessions, 'completeStartup').mockRejectedValueOnce(new Error('owner unavailable'));
	const accepted = await launchNotebookSession(input);
	await expect(accepted.completion).rejects.toThrow('owner unavailable');
	const { startup_completion } = await sessions.getSession(input.pid, accepted.session_id);
	expect(startup_completion?.expires_at).toBeTruthy();

	const replica = { ...input.deps, services: createServices(input.deps.bucket) };
	const resumed = await launchNotebookSession({ ...input, deps: replica, lifetime: undefined });
	await resumed.completion;
	expect(resumed).toMatchObject({ session_id: accepted.session_id, reused: true });
	expect(await replica.services.sessions.getSession(input.pid, resumed.session_id)).toMatchObject({
		status: 'running',
		expires_at: startup_completion!.expires_at,
		idle_timeout_ms: input.lifetime.idleTimeoutMs,
	});
});

it.each(['app', 'edit', 'isolated'] as const)(
	'checks initiator capacity before boot and annotates only a new %s allocation',
	async (mode) => {
		const { input } = await fixture();
		const create = vi.spyOn(input.deps.compute, 'create');
		const request = {
			...input,
			body: { mode: mode === 'isolated' ? ('edit' as const) : mode },
			isolatedEditor: mode === 'isolated',
			initiatorId: uid('operator'),
			initiatorLimits: { maxNotebooks: 1, maxGpuNotebooks: 1 },
			sandboxAnnotations: (id: SessionId) => ({ 'example.org/session': id }),
		};
		const first = await launchNotebookSession(request);
		await first.completion;
		expect(create).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ annotations: { 'example.org/session': first.session_id } }),
		);
		const reuse = await launchNotebookSession(request);
		expect(reuse.reused).toBe(true);
		await reuse.completion;
		const other = await input.deps.services.notebooks.createNotebook(
			input.pid,
			{ title: 'Other', description: '', code: 'import marimo' },
			ACTOR,
		);
		create.mockClear();
		await expect(launchNotebookSession({ ...request, nid: other.id })).rejects.toMatchObject({
			status: 429,
		});
		expect(create).not.toHaveBeenCalled();
	},
);

async function anonymousAppFixture() {
	const { input, sessions } = await fixture();
	const owner = {
		...input,
		initiatorId: uid('owner'),
		initiatorLimits: { maxNotebooks: 1, maxGpuNotebooks: 0 },
	};
	const app = { ...owner, body: { mode: 'app' as const }, anonymousApp: true };
	const other = await input.deps.services.notebooks.createNotebook(
		input.pid,
		{ title: 'Private', description: '', code: 'import marimo' },
		ACTOR,
	);
	return { app, editor: { ...owner, nid: other.id }, sessions };
}

it('keeps anonymous apps within their own limit while the owner starts a private editor', async () => {
	const { app, editor, sessions } = await anonymousAppFixture();
	const first = await launchNotebookSession(app);
	await first.completion;
	const reused = await launchNotebookSession({
		...app,
		anonymousApp: false,
		initiatorId: uid('viewer'),
	});
	await reused.completion;
	expect(reused.session_id).toBe(first.session_id);
	expect(await sessions.getSession(app.pid, first.session_id)).toMatchObject({
		user_id: ACTOR,
		initiator_id: app.initiatorId,
		anonymous_app: true,
	});
	const create = vi.spyOn(app.deps.compute, 'create');
	await expect(launchNotebookSession({ ...app, nid: editor.nid })).rejects.toMatchObject({
		status: 429,
		limit: 'initiator',
	});
	expect(create).not.toHaveBeenCalled();
	const pool = warmPool(app.deps);
	const reserve = vi.spyOn(pool, 'reserve');
	const deps = { ...app.deps, warmPool: pool };
	await expect(launchNotebookSession({ ...app, deps, nid: editor.nid })).rejects.toMatchObject({
		status: 429,
	});
	expect(reserve).not.toHaveBeenCalled();
	const accepted = await launchNotebookSession({ ...editor, deps });
	await accepted.completion;
	expect(reserve).toHaveBeenCalledOnce();
	await expect(launchNotebookSession({ ...editor, nid: app.nid })).rejects.toMatchObject({
		status: 429,
	});
});

it('releases denied anonymous starts and admits a retry despite a full editor quota', async () => {
	const { app, editor, sessions } = await anonymousAppFixture();
	const accepted = await launchNotebookSession(editor);
	await accepted.completion;
	const create = vi.spyOn(app.deps.compute, 'create');
	await expect(
		launchNotebookSession({
			...app,
			initiatorLimits: { maxNotebooks: 0, maxGpuNotebooks: 0 },
		}),
	).rejects.toMatchObject({ status: 429, limit: 'initiator' });
	expect(create).not.toHaveBeenCalled();
	await sessions.assertInitiatorCapacity(
		{
			project_id: app.pid,
			notebook_id: createNotebookId(),
			initiator_id: app.initiatorId,
			anonymous_app: true,
		},
		app.initiatorLimits,
	);
	const retry = await launchNotebookSession(app);
	expect(retry.reused).toBe(false);
	await retry.completion;
});

it('blocks anonymous replacement but allows reuse at zero capacity', async () => {
	const { app, sessions } = await anonymousAppFixture();
	const existing = await launchNotebookSession({ ...app, anonymousApp: false });
	await existing.completion;
	const denied = { ...app, initiatorLimits: { maxNotebooks: 0, maxGpuNotebooks: 0 } };
	await expect(
		launchNotebookSession({
			...denied,
			body: { mode: 'app', replace_app_session_id: existing.session_id },
		}),
	).rejects.toMatchObject({ status: 400 });
	const reused = await launchNotebookSession(denied);
	await reused.completion;
	expect(reused).toMatchObject({ reused: true, session_id: existing.session_id });
	const session = await sessions.getSession(app.pid, existing.session_id);
	expect(session.status).toBe('running');
	expect(session.anonymous_app).toBeUndefined();
});

async function transactionalAppFixture(loseCommitReply = false) {
	const { app: request, editor } = await anonymousAppFixture();
	const { bucket } = request.deps;
	const services = createServices({
		...bucketStorage(bucket),
		transactions: {
			async run(_scopes, work) {
				const result = await work({
					records: bucket,
					sessions: {
						async list() {
							const { objects } = await bucket.list({ prefix: paths.sessionsPrefix });
							const records = await Promise.all(objects.map(({ key }) => bucket.get(key)));
							return { records: records.filter((record) => record !== null) };
						},
					},
				});
				if (loseCommitReply) throw new MetadataStorageError('commit-unknown');
				return result;
			},
		},
	});
	const app = { ...request, deps: { ...request.deps, services } };
	const pool = new AppPoolService(bucket, services.sessions);
	const readPool = () => pool.store.read(app.pid, app.nid);
	const occupySlot = () =>
		services.sessions.createSession({
			project_id: app.pid,
			notebook_id: editor.nid,
			compute_resources: { gpu: app.deps.sandbox.resources?.gpu },
			user_id: ACTOR,
			initiator_id: app.initiatorId,
			initiatorLimits: app.initiatorLimits,
			anonymous_app: true,
			mode: 'app',
			sandbox_id: createSandboxId(),
		});
	return { app, readPool, occupySlot };
}

it.each(['initiator', 'gpu'])(
	'releases reservations on repeated transactional %s denials',
	async (limit) => {
		const { app, readPool, occupySlot } = await transactionalAppFixture();
		if (limit === 'gpu') {
			app.initiatorLimits = { maxNotebooks: 2, maxGpuNotebooks: 1 };
			app.deps.sandbox.resources = { gpu: 'A100' };
		}
		const blocker = await occupySlot();
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(launchNotebookSession(app)).rejects.toMatchObject({ status: 429, limit });
			expect(await readPool()).toMatchObject({ members: [], assignments: [] });
		}
		const sessions = app.deps.services.sessions;
		expect(await sessions.listSessions(app.nid)).toEqual([]);
		await sessions.markSandboxReclaimed(
			app.pid,
			blocker.session_id,
			new Date().toISOString(),
			blocker.sandbox_id,
		);
		const accepted = await launchNotebookSession(app);
		await accepted.completion;
	},
);

async function warmAppFixture({ loseCommitReply = false } = {}) {
	const fixture = await transactionalAppFixture(loseCommitReply);
	const { app } = fixture;
	const pool = warmPool(app.deps);
	await pool.sweep();
	return { ...fixture, pool, app: { ...app, deps: { ...app.deps, warmPool: pool } } };
}

it.each(['confirmed', 'failed', 'reply lost'])(
	'fences warm reuse after a quota race (reservation release %s)',
	async (outcome) => {
		const { app, pool, readPool, occupySlot } = await warmAppFixture();
		const [ready] = (await pool.store.read()).pools[0].members;
		const reserve = pool.reserve.bind(pool);
		vi.spyOn(pool, 'reserve').mockImplementationOnce(async (options) => {
			const claim = await reserve(options);
			expect(claim?.member.sandbox_id).toBe(ready.sandbox_id);
			await occupySlot();
			return claim;
		});

		const { bucket } = app.deps;
		const put = bucket.put.bind(bucket);
		const release = vi.spyOn(pool, 'releaseUnused');
		const abandon = vi.spyOn(pool, 'abandon');
		let claimedAtRelease = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			const removing =
				key === paths.appPool(app.pid, app.nid) &&
				typeof body === 'string' &&
				JSON.parse(body).members.length === 0;
			if (removing) {
				claimedAtRelease = (await pool.store.read()).pools[0].members[0]?.state === 'claimed';
				if (outcome === 'failed') throw new Error('reservation write failed');
			}
			const result = await put(key, body, options);
			if (removing && outcome === 'reply lost') throw new Error('reservation response lost');
			return result;
		});
		await expect(launchNotebookSession(app)).rejects.toMatchObject({
			status: 429,
			limit: 'initiator',
		});
		expect(claimedAtRelease).toBe(true);
		const { members } = (await pool.store.read()).pools[0];
		if (outcome === 'confirmed') {
			expect(members).toMatchObject([{ state: 'ready', sandbox_id: ready.sandbox_id }]);
			expect(await readPool()).toMatchObject({ members: [], assignments: [] });
		} else {
			expect(release).not.toHaveBeenCalled();
			expect(abandon).toHaveBeenCalledOnce();
			expect(members).toEqual([]);
		}
	},
);

it('retains the app member for reconciliation if the transaction commit reply is lost', async () => {
	const { app, pool, readPool } = await warmAppFixture({ loseCommitReply: true });
	const release = vi.spyOn(pool, 'releaseUnused');
	await expect(launchNotebookSession(app)).rejects.toMatchObject({ kind: 'commit-unknown' });
	expect(release).not.toHaveBeenCalled();
	const [session] = await app.deps.services.sessions.listSessions(app.nid);
	expect(await readPool()).toMatchObject({
		members: [{ session_id: session.session_id, state: 'retiring' }],
		assignments: [],
	});
});

it('requires app mode, attribution and finite limits for anonymous capacity', async () => {
	const { app } = await anonymousAppFixture();
	for (const invalid of [
		{ body: undefined },
		{ initiatorId: undefined },
		{ initiatorLimits: undefined },
		{ initiatorLimits: { maxNotebooks: Infinity, maxGpuNotebooks: 0 } },
		{ initiatorLimits: { maxNotebooks: -1, maxGpuNotebooks: 0 } },
		{ initiatorLimits: { maxNotebooks: 1, maxGpuNotebooks: Number.NaN } },
		{ initiatorLimits: { maxNotebooks: 1, maxGpuNotebooks: 0.5 } },
	]) {
		await expect(launchNotebookSession({ ...app, ...invalid })).rejects.toMatchObject({
			status: 400,
		});
	}
});

it('excludes an intermediate reuse when a host switches compute', async () => {
	const { input } = await fixture();
	input.deps.sandbox.computeProfiles = [
		{ name: 'cpu', resources: { cpu: 1 } },
		{ name: 'gpu', resources: { gpu: 'ANY' } },
	];
	await (
		await launchNotebookSession({ ...input, hostComputeProfile: 'cpu' })
	).completion;
	const metrics = { increment: vi.fn(), gauge: vi.fn() };
	input.deps.metrics = metrics;
	const hostStart = {
		startedAt: performance.now(),
		replaceOnProfileMismatch: true,
		replacing: false,
	};
	const lookup = await launchNotebookSession({ ...input, hostStart, hostComputeProfile: 'gpu' });
	expect((await lookup.completion).compute_profile).toBe('cpu');
	expect(
		metrics.increment.mock.calls.filter(
			([name]) => name === 'sessions.start' || name === 'sessions.admission',
		),
	).toEqual([]);
	await input.deps.services.sessions.markTerminated(input.pid, lookup.session_id);
	await input.deps.services.sessions.releaseEditorFor(
		await input.deps.services.sessions.getSession(input.pid, lookup.session_id),
	);
	await (
		await launchNotebookSession({
			...input,
			hostStart: { ...hostStart, replacing: true },
			hostComputeProfile: 'gpu',
		})
	).completion;
	expect(metrics.increment).toHaveBeenCalledWith('sessions.admission', 1, {
		decision: 'replace',
		reason: 'replacement',
		mode: 'edit',
	});
	expect(metrics.increment).toHaveBeenCalledWith(
		'sandbox.provision',
		1,
		expect.objectContaining({ gpu: true }),
	);
	expect(metrics.increment.mock.calls.filter(([name]) => name === 'sessions.start')).toHaveLength(
		1,
	);
});

it.each(['initiator', 'gpu'] as const)(
	'leaves ready capacity alone at the %s limit',
	async (reason) => {
		const { input } = await fixture();
		const pool = warmPool(input.deps);
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		input.deps.metrics = metrics;
		const reserve = vi.spyOn(pool, 'reserve');
		if (reason === 'gpu') input.deps.sandbox.resources = { gpu: 'A100' };
		await expect(
			launchNotebookSession({
				...input,
				deps: { ...input.deps, warmPool: pool },
				initiatorId: ACTOR,
				initiatorLimits: { maxNotebooks: reason === 'gpu' ? 1 : 0, maxGpuNotebooks: 0 },
			}),
		).rejects.toMatchObject({ status: 429 });
		expect(reserve).not.toHaveBeenCalled();
		expect(metrics.increment).toHaveBeenCalledWith('sessions.admission', 1, {
			mode: 'edit',
			decision: 'deny',
			reason,
		});
		expect(metrics.increment).toHaveBeenCalledWith('sessions.start', 1, {
			mode: 'edit',
			path: 'none',
			outcome: 'denied',
		});
	},
);

it('counts a cancelled launch before admission and a timeout after admission exactly once each', async () => {
	const { input, instance } = await fixture();
	const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
	input.deps.metrics = metrics;
	await expect(
		launchNotebookSession({ ...input, request: { ...input.request, signal: AbortSignal.abort() } }),
	).rejects.toThrow();
	instance.ready = async () => {
		throw new Error('provider timed out: private identifier');
	};
	const receipt = await launchNotebookSession(input);
	await expect(receipt.completion).rejects.toThrow();
	expect(
		metrics.increment.mock.calls
			.filter(([name]) => name === 'sessions.start')
			.map(([, , tags]) => tags.outcome),
	).toEqual(['cancelled', 'timeout']);
	expect(metrics.increment).toHaveBeenCalledWith(
		'sandbox.provision',
		1,
		expect.objectContaining({ phase: 'allocating', cause: 'timeout', outcome: 'timeout' }),
	);
	expect(JSON.stringify(metrics.increment.mock.calls)).not.toContain('private identifier');
	expect(metrics.histogram.mock.calls.some(([name]) => name === 'sessions.ready_seconds')).toBe(
		false,
	);
});
