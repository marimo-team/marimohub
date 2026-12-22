import { parse } from 'smol-toml';
import { chatAi, chatModel, textStream } from '../testing/chat';
import { DEFAULT_THEME_CONFIG } from '@marimo-hub/core/theme';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AppPoolService, createServices, paths } from '@marimo-hub/core';
import type { NotebookId, ProjectAlertDispatcher, ProjectId } from '@marimo-hub/core';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeCompute,
	makeFakeSandbox,
	makeSession,
	uid,
} from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	expectCreatedSession,
} from '../testing';

const OTHER_EDITOR = uid('user_other');

const enc = (s: string) => new TextEncoder().encode(s);

describe('Session routes (app mode)', () => {
	let bucket: MemoryBucket;
	let owner: ReturnType<typeof createTestApi>['request'];
	let pid: ProjectId;
	let nid: NotebookId;

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		const services = createServices(bucket);
		const project = await services.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
		pid = project.id;
		const notebook = await services.notebooks.createNotebook(
			pid,
			{ title: 'NB', description: 'd', code: 'import marimo as mo' },
			ACTOR,
		);
		nid = notebook.id;
		owner = createTestApi({ bucket, userId: ACTOR, compute: makeFakeCompute() }).request;
	});

	const sessionsPath = (suffix = '', notebookId: NotebookId = nid) =>
		`/projects/${pid}/notebooks/${notebookId}/sessions${suffix}`;

	it('rejects host-only anonymous quota selection over HTTP', async () => {
		await expectError(
			await owner('POST', sessionsPath(), { mode: 'app', anonymousApp: true }),
			422,
			'VALIDATION_ERROR',
		);
	});

	it('starts an app alongside an edit session; stopping one leaves the other', async () => {
		const edit = await expectCreatedSession(await owner('POST', sessionsPath()));
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));

		expect(edit.mode).toBe('edit');
		expect(app.mode).toBe('app');
		expect(app.session_id).not.toBe(edit.session_id);
		expect(app.status).toBe('running');

		await expectOk(await owner('DELETE', sessionsPath(`/${app.session_id}`)), 202);
		const remaining = await expectOk(
			await owner('GET', sessionsPath(`/${edit.session_id}`)),
			'sessions.get',
		);
		expect(remaining.status).toBe('running');
	});

	it('alerts only after a recorded shared app fails provisioning', async () => {
		const deliver = vi.fn<ProjectAlertDispatcher['deliver']>(async () => 'delivered' as const);
		const sandbox = makeFakeSandbox({
			failWaitForPort: new Error('provider detail must stay private'),
		});
		const failing = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(sandbox.instance),
			deps: {
				projectAlerts: {
					store: {} as never,
					dispatcher: { deliver, test: vi.fn() },
					maxDestinations: 10,
				},
			},
		}).request;

		await expectError(
			await failing('POST', sessionsPath(), { mode: 'app' }),
			503,
			'SERVICE_UNAVAILABLE',
		);
		await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
		const notification = vi.mocked(deliver).mock.calls[0]?.[2];
		expect(notification).toMatchObject({
			kind: 'app.start_failed',
			data: {
				project_id: pid,
				notebook_id: nid,
				error_code: 'SERVICE_UNAVAILABLE',
			},
		});
		expect(JSON.stringify(notification)).not.toContain('provider detail must stay private');
	});

	it('stamps source_version_id from the notebook head at create', async () => {
		const services = createServices(bucket);
		const { source } = await services.notebooks.getNotebook(pid, nid);
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		expect(app.source_version_id).toBe(source.current_version_id);

		// A later version cut does not mutate the running session's provenance.
		await services.notebooks.commitSession(pid, nid, { code: 'import marimo  # changed' }, ACTOR);
		const same = await expectOk(
			await owner('GET', sessionsPath(`/${app.session_id}`)),
			'sessions.get',
		);
		expect(same.source_version_id).toBe(source.current_version_id);
	});

	it('does not stamp source_version_id on an edit session for a local notebook', async () => {
		const edit = await expectCreatedSession(await owner('POST', sessionsPath()));
		expect(edit.source_version_id).toBeUndefined();
	});

	it('reserves pool membership and marks it retiring on delete', async () => {
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		const pool = new AppPoolService(bucket, createServices(bucket).sessions);
		expect(await pool.inspect(pid, nid)).toEqual([
			expect.objectContaining({ session_id: app.session_id, state: 'ready', users: 1 }),
		]);

		await expectOk(await owner('DELETE', sessionsPath(`/${app.session_id}`)), 202);
		expect(await pool.inspect(pid, nid)).toEqual([
			expect.objectContaining({ state: 'retiring', users: 0 }),
		]);
	});

	it('repeat app create reuses; a different editor attaches to the same app', async () => {
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));

		const again = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		expect(again.session_id).toBe(app.session_id);
		expect(again.reused).toBe(true);

		const other = createTestApi({
			bucket,
			userId: OTHER_EDITOR,
			compute: makeFakeCompute(),
			deps: { policy: { defaultRole: 'editor' } },
		}).request;
		const attached = await expectCreatedSession(
			await other('POST', sessionsPath(), { mode: 'app' }),
		);
		expect(attached.session_id).toBe(app.session_id);
		expect(attached.reused).toBe(true);
		// Attribution stays with the starter.
		expect(attached.user_id).toBe(ACTOR);
	});

	it('shared app reuse is bounded by the earliest caller credential', async () => {
		const starter = uid('user_group_starter');
		const starterDeadline = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
		const starterApi = createTestApi({
			bucket,
			userId: starter,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: starter,
						email: `${starter}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: starterDeadline,
					}),
				},
			},
		}).request;
		const app = await expectCreatedSession(
			await starterApi('POST', sessionsPath(), { mode: 'app' }),
		);

		const attachingDeadline = new Date(Date.now() + 15 * 60_000).toISOString();
		const attachingApi = createTestApi({
			bucket,
			userId: OTHER_EDITOR,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: OTHER_EDITOR,
						email: `${OTHER_EDITOR}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: attachingDeadline,
					}),
				},
			},
		}).request;

		const attached = await expectCreatedSession(
			await attachingApi('POST', sessionsPath(), { mode: 'app' }),
		);

		expect(attached.session_id).toBe(app.session_id);
		expect(attached.reused).toBe(true);
		expect(
			(await createServices(bucket).sessions.getSession(pid, app.session_id))
				.authorization_expires_at,
		).toBe(attachingDeadline);
	});

	it('new arrivals do not attach to a legacy singleton', async () => {
		// The holder is live for claim purposes (running) but invisible to reuse
		// (no sandbox_url) — the shape a true concurrent-start race produces.
		const winner = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: OTHER_EDITOR,
			status: 'running',
			mode: 'app',
			sandbox_url: undefined,
		});
		await bucket.put(paths.session(pid, winner.session_id), JSON.stringify(winner));
		await bucket.put(
			paths.appClaim(pid, nid),
			JSON.stringify({ session_id: winner.session_id, claimed_at: winner.started_at }),
		);

		const attached = await expectCreatedSession(
			await owner('POST', sessionsPath(), { mode: 'app' }),
		);
		expect(attached.session_id).not.toBe(winner.session_id);
		expect(attached.reused).toBe(false);

		// The legacy sandbox drains independently of the new pool member.
		const services = createServices(bucket);
		expect(await services.sessions.countActiveAppsForProject(pid)).toBe(2);
	});

	it('a new pool member retains its starter credential deadline', async () => {
		const winner = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			status: 'running',
			mode: 'app',
			sandbox_url: undefined,
		});
		await bucket.put(paths.session(pid, winner.session_id), JSON.stringify(winner));
		await bucket.put(
			paths.appClaim(pid, nid),
			JSON.stringify({ session_id: winner.session_id, claimed_at: winner.started_at }),
		);
		const deadline = new Date(Date.now() + 15 * 60_000).toISOString();
		const groupEditor = createTestApi({
			bucket,
			userId: OTHER_EDITOR,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: OTHER_EDITOR,
						email: `${OTHER_EDITOR}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: deadline,
					}),
				},
			},
		}).request;

		const attached = await expectCreatedSession(
			await groupEditor('POST', sessionsPath(), { mode: 'app' }),
		);

		expect(attached.session_id).not.toBe(winner.session_id);
		expect(attached.reused).toBe(false);
		expect(
			(await createServices(bucket).sessions.getSession(pid, attached.session_id))
				.authorization_expires_at,
		).toBe(deadline);
	});

	it('a fenced provision destroys its sandbox instead of publishing readiness', async () => {
		const fake = makeFakeSandbox();
		const pool = new AppPoolService(bucket, createServices(bucket).sessions);
		const instance = {
			...fake.instance,
			startProcess: (async (...args: Parameters<typeof fake.instance.startProcess>) => {
				const [member] = await pool.inspect(pid, nid);
				await pool.invalidate(pid, nid, member.session_id);
				return fake.instance.startProcess(...args);
			}) as typeof fake.instance.startProcess,
		};
		const api = createTestApi({ bucket, userId: ACTOR, compute: fakeComputeFrom(instance) });
		await expectError(await api.request('POST', sessionsPath(), { mode: 'app' }), 409, 'CONFLICT');
		expect(fake.calls.destroy).toBe(1);
		expect(await createServices(bucket).sessions.countActiveAppsForProject(pid)).toBe(0);
	});

	it('an app session never mounts the bucket and launches marimo run', async () => {
		const fake = makeFakeSandbox();
		const api = createTestApi({ bucket, userId: ACTOR, compute: fakeComputeFrom(fake.instance) });
		await expectOk(await api.request('POST', sessionsPath(), { mode: 'app' }));

		expect(fake.calls.mountBucket).toHaveLength(0);
		expect(fake.calls.startProcess[0].cmd).toContain(' --quiet run ');
		expect(fake.calls.startProcess[0].cmd).not.toContain('--convert');
	});

	it.each([
		{
			name: 'an allowlist',
			allowedModels: ['gpt-other', 'gpt-test', 'gpt-other'],
			modelList: '[ "marimohub/gpt-test", "marimohub/gpt-other" ]',
		},
		{ name: 'no allowlist', allowedModels: undefined, modelList: undefined },
		{ name: 'an empty allowlist', allowedModels: [], modelList: '[ "marimohub/gpt-test" ]' },
	])(
		'injects AI config only into edit sessions with $name',
		async ({ allowedModels, modelList }) => {
			const ai = {
				upstreamBaseUrl: 'https://ai.example',
				upstreamApiKey: 'k',
				model: 'gpt-test',
				allowedModels,
				signingSecret: 's'.repeat(32),
			};
			const editFake = makeFakeSandbox();
			const editApi = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(editFake.instance),
				deps: {
					ai,
					theme: { ...DEFAULT_THEME_CONFIG, primary_color: '#7c3aed', notebook_palette: 'full' },
				},
			});
			await expectOk(await editApi.request('POST', sessionsPath()));
			const editConfig = editFake.calls.writeFiles
				.flat()
				.find((file) => file.path === '/tmp/marimohub-config/marimo/marimo.toml');
			expect(editConfig?.content).toContain('default_width = "medium"');
			expect(editConfig?.content).toContain('default_sql_output = "native"');
			expect(editConfig?.content).toContain('[ai]');
			expect(editConfig?.content).toContain('[ai.custom_providers.marimohub]');
			if (modelList === undefined) {
				expect(editConfig?.content).not.toContain('custom_models');
				expect(editConfig?.content).not.toContain('displayed_models');
			} else {
				expect(editConfig?.content).toContain(`custom_models = ${modelList}`);
				expect(editConfig?.content).toContain(`displayed_models = ${modelList}`);
			}

			const runFake = makeFakeSandbox();
			const runApi = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(runFake.instance),
				deps: {
					ai,
					theme: { ...DEFAULT_THEME_CONFIG, primary_color: '#7c3aed', notebook_palette: 'full' },
				},
			});
			await expectOk(await runApi.request('POST', sessionsPath(), { mode: 'app' }));
			const runConfig = runFake.calls.writeFiles
				.flat()
				.find((file) => file.path.endsWith('/marimo/marimo.toml'));
			expect(runConfig).toBeDefined();
			const configText = (content: string | Uint8Array) =>
				typeof content === 'string' ? content : new TextDecoder().decode(content);
			expect(parse(configText(runConfig!.content)).display).toEqual(
				parse(configText(editConfig!.content)).display,
			);
			expect(runConfig!.content).not.toContain('[ai');
			expect(runConfig!.content).not.toContain('file_browser');
			const brandFile = (fake: ReturnType<typeof makeFakeSandbox>) =>
				fake.calls.writeFiles.flat().find((file) => file.path.endsWith('/marimo/brand.css'));
			expect(brandFile(runFake)).toEqual(brandFile(editFake));
			expect(brandFile(runFake)?.content).toContain('--primary: light-dark(');
			expect(runFake.calls.setEnvVars.flatMap(Object.keys)).toContain('XDG_CONFIG_HOME');
		},
	);

	it.each(['light', 'dark', 'user'] as const)(
		'applies the deployment %s color mode to edit and app runtime environments',
		async (color_mode) => {
			for (const mode of ['edit', 'app'] as const) {
				const fake = makeFakeSandbox();
				const api = createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(fake.instance),
					deps: { theme: { ...DEFAULT_THEME_CONFIG, color_mode } },
				});
				await expectOk(await api.request('POST', sessionsPath(), { mode }));
				const vars = Object.assign({}, ...fake.calls.setEnvVars);
				expect(vars.MARIMO_DISPLAY_THEME).toBe(color_mode === 'user' ? undefined : color_mode);
			}
		},
	);

	it.each([
		{ mode: 'edit', notebook_palette: 'off' },
		{ mode: 'app', notebook_palette: 'off' },
		{ mode: 'edit', notebook_palette: 'accents' },
		{ mode: 'app', notebook_palette: 'accents' },
	] as const)(
		'starts $mode sessions with the $notebook_palette palette',
		async ({ mode, notebook_palette }) => {
			const fake = makeFakeSandbox();
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(fake.instance),
				deps: { theme: { ...DEFAULT_THEME_CONFIG, primary_color: '#7c3aed', notebook_palette } },
			});
			await expectOk(await api.request('POST', sessionsPath(), { mode }));
			const files = fake.calls.writeFiles.flat();
			const brand = files.find((file) => file.path.endsWith('/marimo/brand.css'));
			const config = files.find((file) => file.path.endsWith('/marimo/marimo.toml'));
			expect(config).toBeDefined();
			if (notebook_palette === 'off') {
				expect(brand).toBeUndefined();
				expect(config?.content).not.toContain('custom_css');
			} else {
				expect(brand?.content).toContain('--primary: light-dark(');
				expect(brand?.content).not.toContain('--background:');
				expect(brand?.content).not.toContain('--chart-');
				expect(config?.content).toContain('brand.css');
			}
		},
	);

	it.each(['edit', 'app'] as const)(
		'fetches root-relative notebook CSS with the palette off for %s sessions',
		async (mode) => {
			const fake = makeFakeSandbox();
			const fetchCss = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
				new Response(':root { --operator-brand: purple; }', {
					headers: { etag: 'v1', 'content-type': 'text/css' },
				}),
			);
			try {
				const api = createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(fake.instance),
					deps: {
						theme: {
							...DEFAULT_THEME_CONFIG,
							primary_color: '#7c3aed',
							notebook_css: '/brand.css',
						},
						sandbox: {
							bucket: { name: 'test', endpoint: '' },
							hostname: 'localhost',
							workdir: '/workspace',
							persistWorkspace: 'source',
							appBaseUrl: 'https://hub.example.com/team',
						},
					},
				});
				await expectOk(await api.request('POST', sessionsPath(), { mode }));
				expect(fetchCss).toHaveBeenCalledWith(
					'https://hub.example.com/brand.css',
					expect.objectContaining({ redirect: 'error' }),
				);
				const brand = fake.calls.writeFiles
					.flat()
					.find((file) => file.path.endsWith('/marimo/brand.css'));
				expect(brand?.content).not.toContain('--primary:');
				expect(brand?.content).toContain('--operator-brand: purple;');
			} finally {
				fetchCss.mockRestore();
			}
		},
	);

	it.each([
		{ mode: 'edit', notebook_palette: 'off' },
		{ mode: 'app', notebook_palette: 'off' },
		{ mode: 'edit', notebook_palette: 'accents' },
		{ mode: 'app', notebook_palette: 'accents' },
		{ mode: 'edit', notebook_palette: 'full' },
		{ mode: 'app', notebook_palette: 'full' },
	] as const)(
		'blocks $mode startup on CSS failure with palette $notebook_palette and permits retry',
		async ({ mode, notebook_palette }) => {
			const fake = makeFakeSandbox();
			const fetchCss = vi
				.spyOn(globalThis, 'fetch')
				.mockRejectedValueOnce(new Error('private upstream connection details'))
				.mockResolvedValue(
					new Response(':root { --operator-brand: purple; }', {
						headers: { 'content-type': 'text/css' },
					}),
				);
			try {
				const api = createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(fake.instance),
					deps: {
						theme: {
							...DEFAULT_THEME_CONFIG,
							primary_color: '#2741E7',
							notebook_palette,
							notebook_css: 'https://example.com/brand.css',
						},
					},
				});
				const response = await api.request('POST', sessionsPath(), { mode });
				const error = await expectError(response, 503, 'SERVICE_UNAVAILABLE');
				expect(JSON.stringify(error)).not.toContain('private upstream');
				expect(fake.calls.startProcess).toHaveLength(0);
				await expectOk(await api.request('POST', sessionsPath(), { mode }));
				expect(fake.calls.startProcess).toHaveLength(1);
				expect(fetchCss).toHaveBeenCalledTimes(2);
			} finally {
				fetchCss.mockRestore();
			}
		},
	);

	it('shares model choices with the editor while keeping a private chat selection out of its defaults', async () => {
		const claude = 'eu.anthropic.claude-opus-4-7';
		const oss = 'openai.gpt-oss-120b-1:0';
		const fake = makeFakeSandbox();
		const upstreamFetch = vi.fn(async (_request: Request) => Response.json({}));
		const converse = vi.fn(async () => Response.json({}));
		const { request, app } = createTestApi({
			bucket,
			compute: fakeComputeFrom(fake.instance),
			deps: chatAi(chatModel(textStream('Private answer')), {
				model: claude,
				allowedModels: [oss, claude, oss],
				upstreamFetch,
				converse,
			}),
		});
		const path = `/projects/${pid}/conversations`;
		const { models } = await expectOk(await request('GET', path), 'conversations.list');
		expect(models).toEqual([claude, oss]);
		const { conversation } = await expectOk(
			await request('POST', path, {}),
			'conversations.create',
		);
		const reply = await expectOk(
			await request('POST', `${path}/${conversation.id}/messages`, {
				model: oss,
				content: 'Private question',
			}),
			'conversations.send',
		);
		expect(reply.conversation.model).toBe(oss);

		await expectCreatedSession(await request('POST', sessionsPath()));
		const toml = fake.calls.writeFiles
			.flat()
			.find((file) => file.path.endsWith('/marimo/marimo.toml'))?.content;
		expect(toml).toBeTypeOf('string');
		expect(toml).not.toContain('provider-secret');
		expect(toml).not.toContain('signing-secret');
		const ai = parse(String(toml)).ai as {
			models: { displayed_models: string[] };
			custom_providers: { marimohub: { api_key: string } };
		};
		const choices = models!.map((model) => `marimohub/${model}`);
		expect(ai.models).toMatchObject({
			chat_model: choices[0],
			edit_model: choices[0],
			autocomplete_model: choices[0],
			custom_models: choices,
			displayed_models: choices,
		});
		for (const model of ai.models.displayed_models) {
			const response = await app.request('/api/ai/v1/chat/completions', {
				method: 'POST',
				headers: {
					authorization: `Bearer ${ai.custom_providers.marimohub.api_key}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({ model, messages: [] }),
			});
			expect(response.status).toBe(200);
		}
		expect(converse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: claude }));
		expect(upstreamFetch).toHaveBeenCalledOnce();
		expect(await upstreamFetch.mock.calls[0][0].json()).toMatchObject({ model: oss });
	});

	it('starts the editor with notebook defaults when AI token signing fails', async () => {
		const fake = makeFakeSandbox();
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(fake.instance),
			deps: {
				ai: {
					upstreamBaseUrl: 'https://ai.example',
					upstreamApiKey: 'upstream-secret',
					model: 'gpt-test',
					allowedModels: ['gpt-other'],
					signingSecret: '',
				},
			},
		});
		const session = await expectCreatedSession(await api.request('POST', sessionsPath()));
		expect(session.status).toBe('running');
		const config = fake.calls.writeFiles
			.flat()
			.find((file) => file.path === '/tmp/marimohub-config/marimo/marimo.toml');
		expect(config?.content).toContain('default_width = "medium"');
		expect(config?.content).toContain('default_sql_output = "native"');
		expect(config?.content).not.toContain('[ai');
		expect(JSON.stringify(fake.calls.writeFiles)).not.toContain('upstream-secret');
		expect(JSON.stringify(fake.calls.setEnvVars)).not.toContain('upstream-secret');
	});

	describe('viewer admission per MARIMOHUB_VIEWER_MODE', () => {
		const viewerApi = (viewerMode?: 'static' | 'applications' | 'ephemeral-sandbox') =>
			createTestApi({
				bucket,
				userId: uid('user_viewer'),
				compute: makeFakeCompute(),
				deps: { policy: { defaultRole: 'viewer', ...(viewerMode ? { viewerMode } : {}) } },
			}).request;

		it('rejects a viewer’s app request under `static` (and when unset)', async () => {
			await expectError(await viewerApi('static')('POST', sessionsPath(), { mode: 'app' }), 403);
			await expectError(await viewerApi()('POST', sessionsPath(), { mode: 'app' }), 403);
		});

		it('admits a viewer’s app under `applications` and `ephemeral-sandbox` — as the shared singleton, never ephemeral', async () => {
			for (const viewerMode of ['applications', 'ephemeral-sandbox'] as const) {
				const app = await expectCreatedSession(
					await viewerApi(viewerMode)('POST', sessionsPath(), { mode: 'app' }),
				);
				expect(app.mode).toBe('app');
				expect(app.status).toBe('running');
				expect(app.ephemeral).toBeFalsy();
				await expectOk(await owner('DELETE', sessionsPath(`/${app.session_id}`)), 202);
			}
		});

		it('`applications` grants apps only — a viewer’s edit request is still rejected', async () => {
			await expectError(await viewerApi('applications')('POST', sessionsPath()), 403);
			await expectError(
				await viewerApi('applications')('POST', sessionsPath(), { mode: 'edit' }),
				403,
			);
		});

		it('a viewer attaches to the app an editor started, with viewer-shaped grants', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			expect(app.can).toEqual({
				attach: true,
				stop: true,
				surfaces: { vscode: false, opencode: false },
			});

			const attached = await expectCreatedSession(
				await viewerApi('applications')('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(attached.session_id).toBe(app.session_id);
			expect(attached.reused).toBe(true);
			// The response carries the CALLER's evaluated grants, not the starter's.
			expect(attached.can).toEqual({
				attach: true,
				stop: false,
				surfaces: { vscode: false, opencode: false },
			});
		});

		it('a viewer may heartbeat the shared app under `applications`, not under `static`', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			const beat = sessionsPath(`/${app.session_id}/heartbeat`);
			await expectOk(await viewerApi('applications')('POST', sessionsPath(), { mode: 'app' }));
			await expectOk(await viewerApi('applications')('POST', beat));
			await expectError(await viewerApi('static')('POST', beat), 403, 'FORBIDDEN');
		});

		it('a viewer can never stop the shared app', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			await expectError(
				await viewerApi('applications')('DELETE', sessionsPath(`/${app.session_id}`)),
				403,
				'FORBIDDEN',
			);
			await expectError(
				await viewerApi('ephemeral-sandbox')('DELETE', sessionsPath(`/${app.session_id}`)),
				403,
				'FORBIDDEN',
			);
		});

		it('read projections withhold the kernel URL from callers the kernel gates would reject', async () => {
			// In subdomain exposure the URL carries the kernel token, so list/get must
			// not hand it to a viewer who could not reach the kernel.
			const edit = await expectCreatedSession(await owner('POST', sessionsPath()));
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));

			const urlsFor = async (request: ReturnType<typeof createTestApi>['request']) => {
				const page = await expectOk(
					await request('GET', `/projects/${pid}/sessions`),
					'sessions.list',
				);
				return new Map<string, string | undefined>(
					page.items.map((s: any) => [s.session_id, s.sandbox_url]),
				);
			};

			const staticUrls = await urlsFor(viewerApi('static'));
			expect(staticUrls.get(app.session_id)).toBeUndefined();
			expect(staticUrls.get(edit.session_id)).toBeUndefined();

			expect((await urlsFor(viewerApi('applications'))).get(app.session_id)).toBeUndefined();
			await expectOk(await viewerApi('applications')('POST', sessionsPath(), { mode: 'app' }));
			const appsUrls = await urlsFor(viewerApi('applications'));
			expect(appsUrls.get(app.session_id)).toBeTruthy();
			expect(appsUrls.get(edit.session_id)).toBeUndefined();

			const editorUrls = await urlsFor(owner);
			expect(editorUrls.get(app.session_id)).toBeTruthy();
			expect(editorUrls.get(edit.session_id)).toBeTruthy();

			// getSession mirrors the list projection.
			const denied = await expectOk(
				await viewerApi('static')('GET', sessionsPath(`/${app.session_id}`)),
				'sessions.get',
			);
			expect(denied.sandbox_url).toBeUndefined();
			const granted = await expectOk(
				await viewerApi('applications')('GET', sessionsPath(`/${app.session_id}`)),
				'sessions.get',
			);
			expect(granted.sandbox_url).toBeTruthy();
		});

		it('a viewer still sees the URL of their OWN ephemeral session in the list', async () => {
			const viewer = viewerApi('ephemeral-sandbox');
			const own = await expectCreatedSession(await viewer('POST', sessionsPath()));
			const page = await expectOk(
				await viewer('GET', `/projects/${pid}/sessions`),
				'sessions.list',
			);
			const item = page.items.find((s: any) => s.session_id === own.session_id);
			expect(item?.sandbox_url).toBeTruthy();
		});

		it('members-only deployment: membership, not the viewer mode alone, grants app access', async () => {
			// No default role: `applications` must not open apps to arbitrary
			// authenticated users — only to those who hold at least viewer.
			const outsider = createTestApi({
				bucket,
				userId: uid('user_outsider'),
				compute: makeFakeCompute(),
				deps: { policy: { viewerMode: 'applications' } },
			}).request;
			await expectError(await outsider('POST', sessionsPath(), { mode: 'app' }), 403, 'FORBIDDEN');

			const memberId = uid('user_member_viewer');
			await createServices(bucket).projects.addMember(pid, { user_id: memberId }, 'viewer', ACTOR);
			const member = createTestApi({
				bucket,
				userId: memberId,
				compute: makeFakeCompute(),
				deps: { policy: { viewerMode: 'applications' } },
			}).request;
			const app = await expectCreatedSession(await member('POST', sessionsPath(), { mode: 'app' }));
			expect(app.mode).toBe('app');
			expect(app.ephemeral).toBeFalsy();
		});

		it('a viewer may not heartbeat another user’s EDIT session in any viewer mode', async () => {
			const edit = await expectCreatedSession(await owner('POST', sessionsPath()));
			const beat = sessionsPath(`/${edit.session_id}/heartbeat`);
			for (const viewerMode of ['static', 'applications', 'ephemeral-sandbox'] as const) {
				await expectError(await viewerApi(viewerMode)('POST', beat), 403, 'FORBIDDEN');
			}
		});
	});

	it('rejects an unknown mode with a validation error', async () => {
		await expectError(await owner('POST', sessionsPath(), { mode: 'serve' }), 422);
	});

	it('the per-user cap ignores app sessions (edit + app coexist at cap 1)', async () => {
		const capped = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			maxConcurrentSessionsPerUser: 1,
		}).request;
		await expectOk(await capped('POST', sessionsPath()));
		const app = await expectCreatedSession(await capped('POST', sessionsPath(), { mode: 'app' }));
		expect(app.mode).toBe('app');
		// The cap still applies to a second EDIT notebook.
		const services = createServices(bucket);
		const nb2 = await services.notebooks.createNotebook(
			pid,
			{ title: 'NB2', description: 'd', code: 'import marimo' },
			ACTOR,
		);
		await expectError(await capped('POST', sessionsPath('', nb2.id)), 429, 'RESOURCE_EXHAUSTED');
	});

	it('the per-user cap bounds the apps a user has STARTED across projects', async () => {
		// Fanning apps out over freely creatable projects must not escape the
		// per-user cost ceiling.
		const services = createServices(bucket);
		const p2 = await services.projects.createProject({ name: 'P2', description: 'd' }, ACTOR);
		const nb2 = await services.notebooks.createNotebook(
			p2.id,
			{ title: 'NB2', description: 'd', code: 'import marimo' },
			ACTOR,
		);
		const capped = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			maxConcurrentSessionsPerUser: 1,
		}).request;

		const app = await expectCreatedSession(await capped('POST', sessionsPath(), { mode: 'app' }));
		// Attaching to the app the user already started is a reuse, not a new start.
		const attach = await expectCreatedSession(
			await capped('POST', sessionsPath(), { mode: 'app' }),
		);
		expect(attach.session_id).toBe(app.session_id);
		await expectError(
			await capped('POST', `/projects/${p2.id}/notebooks/${nb2.id}/sessions`, { mode: 'app' }),
			429,
			'RESOURCE_EXHAUSTED',
		);
	});

	it('an empty JSON body still gets the error envelope', async () => {
		const api = createTestApi({ bucket, userId: ACTOR, compute: makeFakeCompute() });
		const res = await api.app.request(`/api/v1${sessionsPath()}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '',
		});
		await expectError(res, 400, 'BAD_REQUEST');
	});

	it('deleting the notebook preserves its pool deletion fence', async () => {
		await expectOk(await owner('POST', sessionsPath(), { mode: 'app' }));
		expect(await bucket.get(paths.appPool(pid, nid))).not.toBeNull();

		await expectOk(await owner('DELETE', `/projects/${pid}/notebooks/${nid}`));
		const pool = new AppPoolService(bucket, createServices(bucket).sessions);
		expect(await pool.store.read(pid, nid)).toMatchObject({
			deleted_at: expect.any(Number),
			assignments: [],
			members: [expect.objectContaining({ state: 'retiring' })],
		});
	});

	it('deleting the notebook retires its running app', async () => {
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		await expectOk(await owner('DELETE', `/projects/${pid}/notebooks/${nid}`));
		const services = createServices(bucket);
		expect(await services.sessions.countActiveAppsForProject(pid)).toBe(0);
		const record = await services.sessions.getSession(pid, app.session_id);
		expect(record.status).toBe('terminated');
	});

	it('rejects session create on a soft-deleted notebook — the app claim is not re-leaked', async () => {
		await expectOk(await owner('DELETE', `/projects/${pid}/notebooks/${nid}`));
		await expectError(await owner('POST', sessionsPath()), 404, 'NOT_FOUND');
		await expectError(await owner('POST', sessionsPath(), { mode: 'app' }), 404, 'NOT_FOUND');
		expect(await bucket.get(paths.appClaim(pid, nid))).toBeNull();
	});

	describe('dead-kernel retire on the shared app', () => {
		it('never runs for a caller who could not stop the app (viewer)', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			const viewer = createTestApi({
				bucket,
				userId: uid('user_viewer'),
				compute: makeFakeCompute(),
				deps: {
					policy: { defaultRole: 'viewer', viewerMode: 'applications' },
					kernelProbe: async () => 'dead' as const,
				},
			}).request;

			const attached = await expectCreatedSession(
				await viewer('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(attached.session_id).toBe(app.session_id);
			expect(attached.reused).toBe(true);
			// The shared app was not torn down under everyone else.
			const still = await expectOk(
				await owner('GET', sessionsPath(`/${app.session_id}`)),
				'sessions.get',
			);
			expect(still.status).toBe('running');
		});

		it('still replaces the dead app for a caller who may stop it (editor)', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			const editor = createTestApi({
				bucket,
				userId: OTHER_EDITOR,
				compute: makeFakeCompute(),
				deps: {
					policy: { defaultRole: 'editor' },
					kernelProbe: async () => 'dead' as const,
				},
			}).request;

			await expectError(await editor('POST', sessionsPath(), { mode: 'app' }), 409, 'CONFLICT');
			const fresh = await expectCreatedSession(
				await editor('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(fresh.session_id).not.toBe(app.session_id);
			expect(fresh.reused).toBe(false);
			expect(fresh.status).toBe('running');
		});

		it('keeps a busy app for a caller who may stop it (probe unresponsive)', async () => {
			const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
			const kernelProbe = vi.fn(async () => 'unresponsive' as const);
			const editor = createTestApi({
				bucket,
				userId: OTHER_EDITOR,
				compute: makeFakeCompute(),
				deps: { policy: { defaultRole: 'editor' }, kernelProbe },
			}).request;

			const attached = await expectCreatedSession(
				await editor('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(kernelProbe).toHaveBeenCalled();
			expect(attached.session_id).toBe(app.session_id);
			expect(attached.reused).toBe(true);
			const still = await expectOk(
				await owner('GET', sessionsPath(`/${app.session_id}`)),
				'sessions.get',
			);
			expect(still.status).toBe('running');
		});
	});

	it('records an audit event for the app start; an attach records nothing', async () => {
		const utcDay = () => new Date().toISOString().slice(0, 10);
		// `append` keys events by its own clock, and `getEvents` reads one day's
		// prefix — so a UTC-midnight rollover mid-test would hide them.
		const startedOn = utcDay();
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		await expectOk(await owner('POST', sessionsPath(), { mode: 'app' }));

		const services = createServices(bucket);
		const days = [...new Set([startedOn, utcDay()])];
		const events = (await Promise.all(days.map((d) => services.events.getEvents(d)))).flat();
		const starts = events.filter((e) => e.event === 'app.start');
		expect(starts).toHaveLength(1);
		expect(starts[0]).toMatchObject({ actor: ACTOR, session_id: app.session_id });
	});

	it('withholds the failure reason from callers who may not reach the kernel', async () => {
		// A provision error can name the sandbox host — the very thing the
		// sandbox_url withholding protects — so it rides the same grant.
		const failed = makeSession({
			project_id: pid,
			notebook_id: nid,
			status: 'failed',
			mode: 'app',
			error: { code: 'PROVISION_FAILED', message: 'sandbox-abc.internal unreachable' },
		});
		await bucket.put(paths.session(pid, failed.session_id), JSON.stringify(failed));

		const mine = await expectOk(
			await owner('GET', sessionsPath(`/${failed.session_id}`)),
			'sessions.get',
		);
		expect(mine.error?.code).toBe('PROVISION_FAILED');

		const viewer = createTestApi({
			bucket,
			userId: uid('user_viewer'),
			deps: { policy: { defaultRole: 'viewer' } },
		}).request;
		const theirs = await expectOk(
			await viewer('GET', sessionsPath(`/${failed.session_id}`)),
			'sessions.get',
		);
		expect(theirs.error).toBeUndefined();
	});

	it('delete/heartbeat 404 (never 403) when the project is hidden from the caller', async () => {
		// Members-only deployment: a 403 would confirm the session id exists in a
		// project the caller cannot even see; getSession already answers 404.
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		const outsider = createTestApi({ bucket, userId: uid('user_outsider') }).request;
		await expectError(
			await outsider('DELETE', sessionsPath(`/${app.session_id}`)),
			404,
			'NOT_FOUND',
		);
		await expectError(
			await outsider('POST', sessionsPath(`/${app.session_id}/heartbeat`)),
			404,
			'NOT_FOUND',
		);
	});

	it('caps concurrent apps per project (attach never trips it)', async () => {
		const services = createServices(bucket);
		const nb2 = await services.notebooks.createNotebook(
			pid,
			{ title: 'NB2', description: 'd', code: 'import marimo' },
			ACTOR,
		);
		const capped = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { policy: { maxAppsPerProject: 1 } },
		}).request;

		const app = await expectCreatedSession(await capped('POST', sessionsPath(), { mode: 'app' }));
		// Attaching to the running app is a reuse, never a cap rejection.
		const attach = await expectCreatedSession(
			await capped('POST', sessionsPath(), { mode: 'app' }),
		);
		expect(attach.session_id).toBe(app.session_id);
		// A second notebook's app exceeds the project cap.
		await expectError(
			await capped('POST', sessionsPath('', nb2.id), { mode: 'app' }),
			429,
			'RESOURCE_EXHAUSTED',
		);
	});

	it('deleting an app session cuts no version', async () => {
		const services = createServices(bucket);
		const before = await services.notebooks.listVersions(pid, nid);
		const app = await expectCreatedSession(await owner('POST', sessionsPath(), { mode: 'app' }));
		await expectOk(await owner('DELETE', sessionsPath(`/${app.session_id}`)), 202);
		const after = await services.notebooks.listVersions(pid, nid);
		expect(after).toHaveLength(before.length);
	});

	it('projects a legacy record without mode as edit', async () => {
		const services = createServices(bucket);
		const legacy = await services.sessions.createSession({
			notebook_id: nid,
			project_id: pid,
			user_id: ACTOR,
		});
		const got = await expectOk(
			await owner('GET', sessionsPath(`/${legacy.session_id}`)),
			'sessions.get',
		);
		expect(got.mode).toBe('edit');
	});

	it('starts an app for a git-synced notebook from its synced version', async () => {
		const services = createServices(bucket);
		const { meta } = await services.notebooks.synced.create(
			pid,
			{
				title: 'Git NB',
				description: 'd',
				repo: 'owner/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			},
			ACTOR,
		);
		await services.notebooks.synced.sync(pid, meta.id, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: '',
			commit: 'commit-aaaa',
			files: [{ path: 'app.py', bytes: enc('import marimo') }],
		});

		const app = await expectCreatedSession(
			await owner('POST', sessionsPath('', meta.id), { mode: 'app' }),
		);
		expect(app.mode).toBe('app');
		expect(app.status).toBe('running');
		const { source } = await services.notebooks.getNotebook(pid, meta.id);
		expect(app.source_version_id).toBe(source.current_version_id);
	});

	it('stamps source_version_id on an EDIT session for a git-synced notebook', async () => {
		const services = createServices(bucket);
		const { meta } = await services.notebooks.synced.create(
			pid,
			{
				title: 'Git NB',
				description: 'd',
				repo: 'owner/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			},
			ACTOR,
		);
		const gitNid = meta.id;
		await services.notebooks.synced.sync(pid, gitNid, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: '',
			commit: 'commit-aaaa',
			files: [{ path: 'app.py', bytes: enc('import marimo') }],
		});

		const edit = await expectCreatedSession(await owner('POST', sessionsPath('', gitNid)));
		expect(edit.mode).toBe('edit');
		const { source } = await services.notebooks.getNotebook(pid, gitNid);
		expect(edit.source_version_id).toBe(source.current_version_id);

		// A background push advances the head; the session's provenance stays put.
		await services.notebooks.synced.sync(pid, gitNid, {
			repo: 'owner/repo',
			branch: 'main',
			root_path: '',
			commit: 'commit-bbbb',
			files: [{ path: 'app.py', bytes: enc('import marimo  # updated') }],
		});
		const after = await services.notebooks.getNotebook(pid, gitNid);
		expect(after.source.current_version_id).not.toBe(edit.source_version_id);
		const same = await expectOk(
			await owner('GET', sessionsPath(`/${edit.session_id}`, gitNid)),
			'sessions.get',
		);
		expect(same.source_version_id).toBe(edit.source_version_id);

		// Reopening the notebook attaches to the live session, provenance intact —
		// the reconnect the client's staleness banner fires on.
		const reattached = await expectCreatedSession(await owner('POST', sessionsPath('', gitNid)));
		expect(reattached.reused).toBe(true);
		expect(reattached.session_id).toBe(edit.session_id);
		expect(reattached.source_version_id).toBe(edit.source_version_id);
	});
});
