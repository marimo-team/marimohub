beforeEach(mockRuntimeCapture);
import { mockRuntimeCapture } from '../testing/runtimeCapture';
import { RuntimeCaptureClient } from '@marimo-hub/core/runtime-capture';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Mock } from 'vitest';
import {
	BadRequestError,
	UnavailableError,
	ResourceExhaustedError,
	mintWifCredentialsToken,
	createSessionId,
	AppPoolService,
	ConflictError,
	NotFoundError,
	SessionRetirer,
	SessionLifecycleService,
	SandboxProvisioner,
	createNotebookId,
	createProjectId,
	createSandboxId,
	createServices,
	KERNEL_AUTH_TOKEN_FILE,
	KERNEL_AUTH_TOKEN_PATTERN,
	Millis,
	ProxyExposure,
	sandboxContextPath,
	paths,
	WarmPoolService,
	WarmPoolStore,
} from '@marimo-hub/core';
import type {
	NotebookId,
	ProjectId,
	SandboxInstance,
	Session,
	SessionId,
	WifCredentialsTokenClaims,
} from '@marimo-hub/core';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeCompute,
	makeFakeSandbox,
	makeSession,
	MemoryNotifier,
	RecordingBucket,
	uid,
} from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { queuedBackgroundWork } from '@marimo-hub/core/testing/background-work';
import type { ApiDeps } from '../context';
import {
	failSandboxContextPublication,
	isSandboxContextCommand,
	readSandboxContexts,
} from '../testing/sandboxContext';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	expectPage,
	stubSourceControl,
	makeTestWif,
} from '../testing';
import { captureLogEvents } from '../testing/logs';
import type { TestApiOptions, TestWifOptions } from '../testing';
import { makeFakeSnapshotCompute } from '../testing/snapshotCompute';

const STRANGER = uid('user_stranger');
const MANAGER = uid('user_manager');
type ApiSession = Session & {
	can: { attach: boolean; stop: boolean; surfaces?: { vscode: boolean; opencode: boolean } };
	reused?: boolean;
};

type EditorState = {
	sharing: 'shared' | 'exclusive';
	holder: null | {
		session_id: string;
		user_id: string;
		activity: { state: 'active' | 'idle' | 'unknown' | 'starting' };
	};
	can_take_over: boolean;
};

describe('Session routes', () => {
	let bucket: MemoryBucket;
	let owner: ReturnType<typeof createTestApi>['request'];
	let stranger: ReturnType<typeof createTestApi>['request'];
	let pid: ProjectId;
	let nid: NotebookId;

	it('does not repeat atomic editor claims or source publication in the route', async () => {
		const services = createServices({
			artifacts: bucket,
			metadata: bucket,
			logicalBucket: bucket,
			transactions: {
				run: (_scopes, work) =>
					work({
						records: bucket,
						sessions: {
							list: async () => ({
								records: (
									await Promise.all(
										(
											await bucket.list({ prefix: '_system/sessions/' })
										).objects.map((entry) => bucket.get(entry.key)),
									)
								).filter((entry) => entry !== null),
							}),
						},
					}),
			},
		});
		const claim = vi.spyOn(services.sessions, 'claimEditor');
		const fence = vi.spyOn(services.notebooks, 'fenceSessionPublications');
		const put = vi.spyOn(bucket, 'put');
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { services },
		});
		await expectOk(await api.request('POST', `/projects/${pid}/notebooks/${nid}/sessions`));
		// Finalization checks the existing owner without writing another claim.
		expect(claim).not.toHaveBeenCalled();
		expect(fence).not.toHaveBeenCalled();
		expect(
			put.mock.calls.filter(([key]) => key === paths.project(pid).notebook(nid).source),
		).toHaveLength(1);
	});

	beforeEach(async () => {
		bucket = await createInitializedBucket();

		// Seed a project owned by ACTOR and a notebook inside it.
		const services = createServices(bucket);
		const project = await services.projects.createProject(
			{ name: 'Owned', description: 'd' },
			ACTOR,
		);
		pid = project.id as ProjectId;
		const notebook = await services.notebooks.createNotebook(
			pid,
			{ title: 'NB', description: 'd', code: 'import marimo as mo' },
			ACTOR,
		);
		nid = notebook.id as NotebookId;

		// A healthy fake compute backs the owner/stranger apps so provisioning succeeds.
		owner = createTestApi({ bucket, userId: ACTOR, compute: makeFakeCompute() }).request;
		stranger = createTestApi({ bucket, userId: STRANGER, compute: makeFakeCompute() }).request;
	});

	const sessionsPath = (suffix = '') => `/projects/${pid}/notebooks/${nid}/sessions${suffix}`;
	const cappedAppApi = (compute = makeFakeCompute()) =>
		createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: { policy: { maxAppsPerProject: 1, maxConcurrentSessionsPerUser: 1 } },
		});
	const editorSessionPath = (suffix = '') =>
		`/projects/${pid}/notebooks/${nid}/editor-session${suffix}`;
	const sandboxConfig = (overrides: Partial<ApiDeps['sandbox']> = {}): ApiDeps['sandbox'] => ({
		bucket: { name: 'test', endpoint: '' },
		hostname: 'localhost',
		workdir: '/workspace',
		persistWorkspace: 'source',
		...overrides,
	});
	it.each([
		{ setting: 'user' as const, mode: 'edit' as const, enabled: true },
		{ setting: 'none' as const, mode: 'edit' as const, enabled: false },
		{ setting: 'user' as const, mode: 'app' as const, enabled: false },
	])(
		'injects authenticated creator Git identity only for opted-in editors: $setting $mode',
		async ({ setting, mode, enabled }) => {
			const { instance, calls } = makeFakeSandbox();
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				subject: { name: 'Session Creator', email: 'creator@example.com' },
				compute: fakeComputeFrom(instance),
				deps: { sandbox: sandboxConfig({ gitIdentity: setting }) },
			});
			vi.spyOn(api.deps.services.identities, 'get').mockResolvedValue(null);
			await expectOk(await api.request('POST', sessionsPath(), { mode }));
			const identity = calls.setEnvVars.find((vars) => vars.GIT_AUTHOR_EMAIL !== undefined);
			if (enabled)
				expect(identity).toMatchObject({
					GIT_AUTHOR_NAME: 'Session Creator',
					GIT_AUTHOR_EMAIL: 'creator@example.com',
					GIT_COMMITTER_NAME: 'Session Creator',
					GIT_COMMITTER_EMAIL: 'creator@example.com',
				});
			else expect(identity).toBeUndefined();
		},
	);

	const authWorld = () => {
		const { instance, calls } = makeFakeSandbox();
		return {
			calls,
			requestFor: (auth?: 'on' | 'off') =>
				createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(instance),
					deps: { sandbox: sandboxConfig({ auth, appBaseUrl: 'https://hub.example.com' }) },
				}).request,
		};
	};

	const exclusiveApi = (
		userId: ReturnType<typeof uid>,
		compute: ApiDeps['compute'] = makeFakeCompute(),
		extraDeps: Partial<ApiDeps> = {},
	) =>
		createTestApi({
			bucket,
			userId,
			compute,
			deps: {
				...extraDeps,
				policy: {
					editorSandboxSharing: 'exclusive',
					defaultRole: 'editor',
					...extraDeps.policy,
				},
			},
		}).request;

	async function startSession(): Promise<string> {
		const data = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		return data.session_id as string;
	}

	it.each([
		{
			exposure: 'subdomain',
			persistWorkspace: 'source',
			mode: 'edit',
			temporary: false,
			expected: 'source',
		},
		{
			exposure: 'proxy',
			persistWorkspace: 'workspace',
			mode: 'edit',
			temporary: false,
			expected: 'workspace',
		},
		{
			exposure: 'subdomain',
			persistWorkspace: 'workspace',
			mode: 'app',
			temporary: false,
			expected: 'none',
		},
		{
			exposure: 'subdomain',
			persistWorkspace: 'workspace',
			mode: 'edit',
			temporary: true,
			expected: 'none',
		},
	] as const)(
		'publishes sandbox context: %j',
		async ({ exposure, persistWorkspace, mode, temporary, expected }) => {
			const { instance, calls } = makeFakeSandbox();
			const request = exclusiveApi(ACTOR, fakeComputeFrom(instance), {
				sandbox: sandboxConfig({
					appBaseUrl: 'https://hub.example/prefix/',
					auth: 'on',
					exposure: exposure === 'proxy' ? new ProxyExposure('context-test') : undefined,
					persistWorkspace,
				}),
			});
			const data = await expectOk<ApiSession>(
				await request('POST', sessionsPath(), {
					mode,
					...(temporary ? { edit_intent: 'temporary' } : {}),
				}),
			);
			const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
			const path = sandboxContextPath(stored.sandbox_id!);
			const publicUrl = new URL(data.sandbox_url!);
			publicUrl.search = '';
			expect(calls.startProcess[0].cmd).toContain(`--allow-origins='${publicUrl.origin}'`);
			expect(calls.setEnvVars).toContainEqual(
				expect.objectContaining({ MARIMOHUB_CONTEXT_FILE: path }),
			);
			const expectedContext = {
				schema_version: 1,
				public_url: publicUrl.href,
				notebook_url: `https://hub.example/prefix/projects/${pid}/notebooks/${nid}`,
				exposure_mode: exposure,
				persistence_mode: expected,
				session_mode: mode,
			};
			expect(readSandboxContexts(calls)).toEqual([expectedContext]);
			const commands = calls.exec.filter(isSandboxContextCommand);
			if (exposure === 'proxy') {
				const batch = calls.writeFiles.find((files) => files.some((file) => file.path === path))!;
				expect(batch.some((file) => file.path === KERNEL_AUTH_TOKEN_FILE)).toBe(true);
				expect(commands).toEqual([]);
			} else {
				expect(commands).toHaveLength(1);
				expect(commands[0]).not.toContain('access_token');
			}
		},
	);

	it.each([false, true])(
		'waits for URL resolution but not context publication before marking the session running (deferred: %s)',
		async (deferred) => {
			const { instance, calls } = makeFakeSandbox();
			const exposing = Promise.withResolvers<void>();
			const exposed = Promise.withResolvers<void>();
			const publishing = Promise.withResolvers<void>();
			const published = Promise.withResolvers<void>();
			const expose = instance.exposePort;
			vi.spyOn(instance, 'exposePort').mockImplementation(async (...args) => {
				exposing.resolve();
				await exposed.promise;
				return expose(...args);
			});
			const exec = instance.exec;
			vi.spyOn(instance, 'exec').mockImplementation(async (...args) => {
				if (isSandboxContextCommand(args[0])) {
					publishing.resolve();
					await published.promise;
				}
				return exec(...args);
			});
			const background = queuedBackgroundWork();
			const request = exclusiveApi(ACTOR, fakeComputeFrom(instance), {
				backgroundWork: deferred ? background.work : undefined,
			});
			let responded = false;
			const pending = Promise.resolve(request('POST', sessionsPath())).then((response) => {
				responded = true;
				return response;
			});
			const sessions = createServices(bucket).sessions;
			await exposing.promise;
			try {
				const [starting] = await sessions.listSessions(nid);
				expect(starting.status).toBe('starting');
				expect(calls.setEnvVars).toContainEqual(
					expect.objectContaining({
						MARIMOHUB_CONTEXT_FILE: sandboxContextPath(starting.sandbox_id!),
					}),
				);
				expect(readSandboxContexts(calls)).toEqual([]);
				exposed.resolve();
				await publishing.promise;
				await vi.waitFor(async () =>
					expect(await sessions.getSession(pid, starting.session_id)).toMatchObject({
						status: 'running',
					}),
				);
				if (deferred) {
					await vi.waitFor(() => expect(responded).toBe(true));
					expect(background.labels).toContain('session.context_publication');
				} else {
					expect(responded).toBe(false);
				}
			} finally {
				exposed.resolve();
				published.resolve();
				await pending;
				await background.runAll();
			}
			const response = await expectOk<ApiSession>(await pending);
			expect(response.status).toBe('running');
			const contextWrites = calls.exec.filter(isSandboxContextCommand);
			expect(contextWrites).toHaveLength(1);
			const reused = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			expect(reused.session_id).toBe(response.session_id);
			expect(reused.reused).toBe(true);
			expect(calls.exec.filter(isSandboxContextCommand)).toEqual(contextWrites);
		},
	);

	it('keeps a deferred session running when context publication fails after the response', async () => {
		const { instance, calls } = makeFakeSandbox();
		const published = Promise.withResolvers<void>();
		const exec = instance.exec;
		vi.spyOn(instance, 'exec').mockImplementation(async (...args) => {
			if (!isSandboxContextCommand(args[0])) return exec(...args);
			await published.promise;
			throw new Error('transport unavailable');
		});
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const background = queuedBackgroundWork();
		try {
			const request = exclusiveApi(ACTOR, fakeComputeFrom(instance), {
				backgroundWork: background.work,
			});
			const response = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			expect(response.status).toBe('running');
			expect(background.labels).toContain('session.context_publication');
			published.resolve();
			await background.runAll();
			const stored = await createServices(bucket).sessions.getSession(pid, response.session_id);
			expect(stored).toMatchObject({ status: 'running' });
			expect(stored.sandbox_reclaimed_at).toBeUndefined();
			expect(calls.destroy).toBe(0);
			const line = log.mock.calls.find((call) =>
				String(call[0]).includes('sandbox_context_unavailable'),
			)?.[0];
			expect(JSON.parse(String(line))).toMatchObject({
				level: 'warn',
				session_id: response.session_id,
				message: expect.stringContaining('transport unavailable'),
			});
		} finally {
			published.resolve();
			log.mockRestore();
		}
	});

	it('reclaims the sandbox and allows retry after the startup file batch fails', async () => {
		const { instance, calls } = makeFakeSandbox();
		const write = instance.writeFiles;
		const writeSpy = vi.spyOn(instance, 'writeFiles').mockImplementation(async (files) => {
			if (files.some((file) => file.path.startsWith('/tmp/marimohub-context/'))) {
				throw new Error('context write failed');
			}
			await write(files);
		});
		const request = exclusiveApi(ACTOR, fakeComputeFrom(instance), {
			sandbox: sandboxConfig({ exposure: new ProxyExposure('context-failure') }),
		});
		await expectError(await request('POST', sessionsPath()), 503, 'SERVICE_UNAVAILABLE');
		expect(calls.destroy).toBeGreaterThan(0);
		const sessions = await createServices(bucket).sessions.listSessions(nid);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			status: 'failed',
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(sessions[0].sandbox_url).toBeUndefined();
		writeSpy.mockRestore();
		const retried = await expectOk<ApiSession>(await request('POST', sessionsPath()));
		expect(retried.status).toBe('running');
		expect(retried.session_id).not.toBe(sessions[0].session_id);
	});

	it.each(['command-failure', 'command-throw'] as const)(
		'keeps the session running and logs a warning after context %s',
		async (stage) => {
			const { instance, calls } = makeFakeSandbox();
			const execSpy = failSandboxContextPublication(instance, stage);
			const log = vi.spyOn(console, 'log').mockImplementation(() => {});
			try {
				const request = exclusiveApi(ACTOR, fakeComputeFrom(instance));
				const response = await expectOk<ApiSession>(await request('POST', sessionsPath()));
				expect(response.status).toBe('running');
				const stored = await createServices(bucket).sessions.getSession(pid, response.session_id);
				expect(stored.sandbox_reclaimed_at).toBeUndefined();
				expect(stored.sandbox_url).toBeTruthy();
				expect(calls.destroy).toBe(0);
				const line = log.mock.calls.find((call) =>
					String(call[0]).includes('sandbox_context_unavailable'),
				)?.[0];
				expect(JSON.parse(String(line))).toMatchObject({
					level: 'warn',
					project_id: pid,
					session_id: response.session_id,
					sandbox_id: stored.sandbox_id,
					message: expect.stringContaining(
						stage === 'command-throw' ? 'transport unavailable' : 'permission denied',
					),
				});
				const provision = log.mock.calls.find((call) =>
					String(call[0]).includes('"session_provision"'),
				)?.[0];
				expect(JSON.parse(String(provision))).toMatchObject({ sandbox_context: 'unavailable' });
				const reused = await expectOk<ApiSession>(await request('POST', sessionsPath()));
				expect(reused.session_id).toBe(response.session_id);
				expect(reused.reused).toBe(true);
			} finally {
				log.mockRestore();
				execSpy.mockRestore();
			}
		},
	);

	it('logs resolved provisioning context and best-effort integration warnings', async () => {
		const warning =
			'Integration "staging" uses its notebook snippet because "prod" owns automatic discovery.';
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute: makeFakeCompute(),
				deps: {
					sandbox: sandboxConfig({
						images: ['registry.example/marimo:py313'],
						computeProfile: 'gpu',
					}),
					integrations: {
						resolveForSession: async () => ({
							files: [],
							vars: {},
							attachments: [],
							warnings: [warning],
						}),
					} as never,
				},
			}).request;

			const session = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			const line = log.mock.calls.find((call) =>
				String(call[0]).includes('session_provision'),
			)?.[0];
			expect(JSON.parse(String(line))).toMatchObject({
				session_id: session.session_id,
				image: 'registry.example/marimo:py313',
				compute_profile: 'gpu',
				integration_warning_count: 1,
				integration_warnings: [warning],
			});
		} finally {
			log.mockRestore();
		}
	});

	it('overlaps integration resolution with the session write and skips resolution on reuse', async () => {
		const recording = new RecordingBucket(bucket);
		const sessionWrites = () =>
			recording.calls.put.filter(({ key }) => key.startsWith(paths.sessionsForProject(pid))).length;
		const writesAtResolution: number[] = [];
		const releaseRender = Promise.withResolvers<void>();
		const resolveForSession = vi.fn(async () => {
			writesAtResolution.push(sessionWrites());
			await releaseRender.promise;
			return { files: [], vars: {}, attachments: [], warnings: [] };
		});
		const api = createTestApi({
			bucket,
			compute: makeFakeCompute(),
			deps: {
				bucket: recording,
				services: createServices(recording),
				integrations: { resolveForSession } as never,
			},
		});

		const pending = api.request('POST', sessionsPath());
		try {
			await vi.waitFor(() => expect(sessionWrites()).toBeGreaterThan(0));
			expect(writesAtResolution).toEqual([0]);
		} finally {
			releaseRender.resolve();
		}
		const session = await expectOk<ApiSession>(await pending);
		expect(session.status).toBe('running');

		const reused = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
		expect(reused.session_id).toBe(session.session_id);
		expect(reused.reused).toBe(true);
		expect(resolveForSession).toHaveBeenCalledOnce();
	});

	it.each(['integration rendering', 'launch detection'] as const)(
		'continues independent provisioning work while %s is pending',
		async (delayed) => {
			const release = Promise.withResolvers<void>();
			const { instance, calls } = makeFakeSandbox();
			const entryKey = paths
				.project(pid)
				.notebook(nid)
				.version(
					(await createServices(bucket).notebooks.getNotebookSource(pid, nid)).current_version_id!,
				).code;
			const get = bucket.get.bind(bucket);
			let entryReadPending = false;
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (delayed === 'launch detection' && key === entryKey && !entryReadPending) {
					entryReadPending = true;
					await release.promise;
				}
				return get(key);
			});
			const api = createTestApi({
				bucket,
				compute: fakeComputeFrom(instance),
				deps: {
					sandbox: sandboxConfig({
						notebookBridge: {
							launcher: 'marimo-bridge.py',
							files: [{ name: 'marimo-bridge.py', content: 'bridge' }],
						},
					}),
					integrations: {
						resolveForSession: async () => {
							if (delayed === 'integration rendering') await release.promise;
							return {
								files: [],
								vars: { TEST_INTEGRATION: 'ready' },
								attachments: [],
								warnings: [],
							};
						},
					} as never,
				},
			});
			const pending = api.request('POST', sessionsPath());
			try {
				await vi.waitFor(() => {
					if (delayed === 'integration rendering') {
						expect(
							calls.writeFiles.flat().some((file) => file.path.endsWith('/marimo-bridge.py')),
						).toBe(true);
					} else {
						expect(entryReadPending).toBe(true);
						expect(calls.setEnvVars).toContainEqual(
							expect.objectContaining({ TEST_INTEGRATION: 'ready' }),
						);
					}
				});
				expect(calls.startProcess).toEqual([]);
			} finally {
				release.resolve();
			}
			const session = await expectOk<ApiSession>(await pending);
			expect(session.status).toBe('running');
		},
	);

	it.each(['record', 'handle', 'boot'] as const)(
		'handles an early integration failure while %s is pending or fails',
		async (phase) => {
			const { instance, calls } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			const resolveForSession = vi.fn().mockRejectedValue(new Error('secret backend unavailable'));
			const api = createTestApi({
				bucket,
				compute,
				deps: { integrations: { resolveForSession } as never },
			});
			if (phase === 'record') {
				vi.spyOn(api.deps.services.sessions, 'createSessionWithEtag').mockRejectedValue(
					new Error('record failed'),
				);
			} else if (phase === 'handle') {
				vi.spyOn(compute, 'create').mockImplementation(() => {
					throw new Error('handle failed');
				});
			} else {
				const exec = instance.exec.bind(instance);
				vi.spyOn(instance, 'exec').mockImplementationOnce(async (...args) => {
					await new Promise((resolve) => setTimeout(resolve, 0));
					return exec(...args);
				});
			}

			await expectError(await api.request('POST', sessionsPath()), phase === 'boot' ? 503 : 500);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(resolveForSession).toHaveBeenCalledOnce();
			expect(calls.startProcess).toEqual([]);
			// Record and boot failures both follow a speculative cold boot.
			if (phase !== 'handle') expect(calls.destroy).toBeGreaterThan(0);
		},
	);

	it('rejects a capped start before exchanging credentials or reading integration secrets', async () => {
		await createServices(bucket).projects.updateProject(
			pid,
			{ federation: { enabled: true } },
			ACTOR,
		);
		const exchange = vi.fn(async () => ({
			accessKeyId: 'CWAK',
			secretAccessKey: 'sk',
			sessionToken: 'tok',
		}));
		const resolveForSession = vi.fn(async () => ({
			files: [],
			vars: {},
			attachments: [],
			warnings: [],
		}));
		const apiWith = (maxAppsPerProject?: number) => {
			const compute = makeFakeCompute();
			const create = vi.spyOn(compute, 'create');
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					...(maxAppsPerProject ? { policy: { maxAppsPerProject } } : {}),
					integrations: { resolveForSession } as never,
					wif: makeTestWif({
						exchange,
						mint: async () => 'jwt.value',
						audience: 'coreweave-object-storage',
						storage: { endpoint: 'https://cwobject.com', region: 'us-east-1' },
					}),
				},
			});
			return { api, create };
		};
		const capped = apiWith(1);
		const { sessions } = capped.api.deps.services;
		const incumbent = await sessions.createSession({
			project_id: pid,
			notebook_id: createNotebookId(),
			user_id: ACTOR,
			mode: 'app',
		});
		await sessions.setRunning(pid, incumbent.session_id, 'https://sandbox.example');

		await expectError(
			await capped.api.request('POST', sessionsPath(), { mode: 'app' }),
			429,
			'RESOURCE_EXHAUSTED',
		);
		expect(exchange).not.toHaveBeenCalled();
		expect(resolveForSession).not.toHaveBeenCalled();
		expect(capped.create).not.toHaveBeenCalled();

		// The same start without the cap does resolve both, so the assertions above are not vacuous.
		const uncapped = apiWith();
		await expectOk(await uncapped.api.request('POST', sessionsPath(), { mode: 'app' }));
		expect(exchange).toHaveBeenCalledOnce();
		expect(resolveForSession).toHaveBeenCalledOnce();
	});

	it('returns a lost editor claim when env resolution later rejects', async () => {
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		const renderStarted = Promise.withResolvers<void>();
		const failRender = Promise.withResolvers<void>();
		const resolveForSession = vi.fn(async () => {
			renderStarted.resolve();
			await failRender.promise;
			throw new Error('secret backend unavailable');
		});
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: { integrations: { resolveForSession } as never },
		});
		const { sessions } = api.deps.services;
		vi.spyOn(sessions, 'claimEditor').mockImplementationOnce(async () => {
			await renderStarted.promise;
			// A wedged competitor wins while this start's env resolution is still pending.
			const startedAt = new Date(Date.now() - Millis.minutes(6)).toISOString();
			const holder = makeSession({
				project_id: pid,
				notebook_id: nid,
				user_id: STRANGER,
				status: 'starting',
				started_at: startedAt,
				last_heartbeat: startedAt,
			});
			await bucket.put(paths.session(pid, holder.session_id), JSON.stringify(holder));
			const claim = {
				session_id: holder.session_id,
				sharing: 'shared' as const,
				claimed_at: holder.started_at,
			};
			await bucket.put(paths.editorClaim(pid, nid), JSON.stringify(claim));
			return { claimed: false, claim };
		});
		try {
			await expectError(await api.request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			failRender.resolve();
			await vi.waitFor(() => expect(resolveForSession).toHaveBeenCalledOnce());
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(unhandled).not.toHaveBeenCalled();
			expect(create).toHaveBeenCalledOnce();
			expect(
				(await sessions.listSessions(nid)).find(
					(item) => item.sandbox_id === create.mock.calls[0][0],
				)?.sandbox_reclaimed_at,
			).toEqual(expect.any(String));
			expect(await sessions.listActiveForUser(ACTOR)).toEqual([]);
		} finally {
			failRender.resolve();
			process.off('unhandledRejection', unhandled);
		}
	});

	it('publishes and claims the session during boot, then cleans up a failed boot', async () => {
		const fake = makeFakeSandbox();
		const ready = Promise.withResolvers<void>();
		fake.instance.ready = vi.fn(() => ready.promise);
		const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
		const sessions = api.deps.services.sessions;
		const claim = vi.spyOn(sessions, 'claimEditor');
		const request = api.request('POST', sessionsPath());
		await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce());
		const [starting] = await sessions.listSessions(nid);
		expect(starting.status).toBe('starting');
		expect(fake.calls.writeFiles).toEqual([]);
		expect(fake.calls.setEnvVars).toEqual([]);
		ready.reject(new Error('boot failed'));
		await expectError(await request, 503, 'SERVICE_UNAVAILABLE');
		expect(fake.calls.destroy).toBe(1);
		expect(await sessions.getSession(pid, starting.session_id)).toMatchObject({
			status: 'failed',
			sandbox_reclaimed_at: expect.any(String),
		});
		expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
	});

	async function coldWorkspaceFixture() {
		const fake = makeFakeSandbox();
		const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
		api.deps.sandbox.bucket.mountable = false;
		const key = paths.project(pid).notebook(nid).workspaceFile('data.txt');
		await bucket.put(key, 'workspace data');
		return { fake, api, key, sessions: api.deps.services.sessions };
	}

	it('restores auxiliary files from the published move generation when starting an editor', async () => {
		const { api, fake } = await coldWorkspaceFixture();
		const nb = paths.project(pid).notebook(nid);
		const generation = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
		const meta = await api.deps.services.notebooks.getNotebookMeta(pid, nid);
		await bucket.put(nb.meta, JSON.stringify({ ...meta, workspace_generation: generation }));
		await bucket.put(nb.workspaceAt(generation).workspaceFile('active.txt'), 'current');
		await expectOk(await api.request('POST', sessionsPath()));
		const files = fake.calls.writeFiles.flat().map((file) => file.path);
		expect(files).toContain('/workspace/active.txt');
		expect(files).not.toContain('/workspace/data.txt');
	});

	it.each(['edit', 'app'] as const)(
		'rejects %s startup when a move changes the workspace generation before admission',
		async (mode) => {
			const { api, fake } = await coldWorkspaceFixture();
			const nb = paths.project(pid).notebook(nid);
			const { notebooks } = api.deps.services;
			const get = notebooks.getNotebook.bind(notebooks);
			vi.spyOn(notebooks, 'getNotebook').mockImplementationOnce(async (...args) => {
				const notebook = await get(...args);
				await bucket.put(
					nb.meta,
					JSON.stringify({
						...notebook.meta,
						workspace_generation: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
					}),
				);
				return notebook;
			});

			await expectError(await api.request('POST', sessionsPath(), { mode }), 409, 'CONFLICT');
			expect(fake.calls.destroy).toBe(1);
		},
	);

	it.each(['boot', 'admission'] as const)(
		'waits for publication fencing before cold prefetch and for boot before writes (%s first)',
		async (first) => {
			const { fake, api, key, sessions } = await coldWorkspaceFixture();
			const boot = Promise.withResolvers<void>();
			const admitted = Promise.withResolvers<void>();
			fake.instance.ready = () => boot.promise;
			expect(api.deps.warmPool).toBeUndefined();
			const claim = sessions.claimEditor.bind(sessions);
			const claiming = vi.spyOn(sessions, 'claimEditor').mockImplementationOnce(async (...args) => {
				await admitted.promise;
				return claim(...args);
			});
			const get = vi.spyOn(bucket, 'get');
			const request = api.request('POST', sessionsPath());
			try {
				await vi.waitFor(() => expect(claiming).toHaveBeenCalledOnce());
				expect(get.mock.calls.map(([key]) => key)).not.toContain(key);
				expect(claiming).toHaveBeenCalledOnce();
				expect(await sessions.listSessions(nid)).toMatchObject([{ status: 'starting' }]);
				expect(fake.calls.writeFiles).toEqual([]);
				expect(fake.calls.setEnvVars).toEqual([]);
				(first === 'boot' ? boot : admitted).resolve();
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(fake.calls.writeFiles).toEqual([]);
				expect(fake.calls.setEnvVars).toEqual([]);
			} finally {
				boot.resolve();
				admitted.resolve();
			}
			await expectOk(await request);
			expect(get.mock.calls.filter(([fetched]) => fetched === key)).toHaveLength(1);
			expect(fake.calls.writeFiles.flat()).toContainEqual({
				path: '/workspace/data.txt',
				content: new TextEncoder().encode('workspace data'),
			});
		},
	);

	it.each(['get', 'bytes'] as const)(
		'reclaims a cold sandbox after early workspace %s fails without restarting the read',
		async (failure) => {
			const { fake, api, key, sessions } = await coldWorkspaceFixture();
			const boot = Promise.withResolvers<void>();
			const reading = Promise.withResolvers<void>();
			fake.instance.ready = () => boot.promise;
			const get = bucket.get.bind(bucket);
			const reads = vi.spyOn(bucket, 'get').mockImplementation(async (fetched, options) => {
				if (fetched !== key) return get(fetched, options);
				reading.resolve();
				if (failure === 'get') throw new Error('workspace read failed');
				const object = await get(fetched);
				return {
					...object!,
					bytes: async () => {
						throw new Error('workspace read failed');
					},
				};
			});
			const request = api.request('POST', sessionsPath());
			try {
				await reading.promise;
				expect(fake.calls.destroy).toBe(0);
				expect(fake.calls.writeFiles).toEqual([]);
				expect(fake.calls.setEnvVars).toEqual([]);
			} finally {
				boot.resolve();
			}
			await expectError(await request, 503, 'SERVICE_UNAVAILABLE');
			expect(reads.mock.calls.filter(([fetched]) => fetched === key)).toHaveLength(1);
			expect(fake.calls.destroy).toBe(1);
			expect(fake.calls.startProcess).toEqual([]);
			expect(await sessions.listSessions(nid)).toMatchObject([
				{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
			]);
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
		},
	);

	it('does not prefetch a cold workspace before a rejected editor admission', async () => {
		const { fake, api, key, sessions } = await coldWorkspaceFixture();
		const get = vi.spyOn(bucket, 'get');
		vi.spyOn(sessions, 'claimEditor').mockRejectedValueOnce(
			new ResourceExhaustedError('admission rejected'),
		);
		await expectError(await api.request('POST', sessionsPath()), 429, 'RESOURCE_EXHAUSTED');
		expect(get.mock.calls.map(([key]) => key)).not.toContain(key);
		expect(fake.calls.destroy).toBe(1);
		expect(fake.calls.writeFiles).toEqual([]);
	});

	it('settles concurrent admission and preserves cap precedence without booting a rejected sandbox', async () => {
		const fake = makeFakeSandbox();
		const ready = Promise.withResolvers<void>();
		fake.instance.ready = () => ready.promise;
		const editor = Promise.withResolvers<void>();
		const api = createTestApi({
			bucket,
			compute: fakeComputeFrom(fake.instance),
			deps: { policy: { maxConcurrentSessionsPerUser: 1 } },
		});
		const sessions = api.deps.services.sessions;
		vi.spyOn(sessions, 'listActiveForUser').mockRejectedValueOnce(
			new ResourceExhaustedError('cap wins'),
		);
		const claim = vi.spyOn(sessions, 'claimEditor').mockImplementationOnce(async () => {
			await editor.promise;
			return {
				claimed: false,
				claim: {
					session_id: createSessionId(),
					sharing: 'shared',
					claimed_at: new Date().toISOString(),
				},
			};
		});
		const request = api.request('POST', sessionsPath());
		await vi.waitFor(() => expect(claim).toHaveBeenCalledOnce());
		expect(fake.calls.destroy).toBe(0);
		editor.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(fake.calls.destroy).toBe(0);
		ready.resolve();
		const error = await expectError(await request, 429, 'RESOURCE_EXHAUSTED');
		expect(error.message).toBe('cap wins');
		expect(fake.calls.destroy).toBe(0);
		expect(fake.calls.writeFiles).toEqual([]);
		expect(fake.calls.setEnvVars).toEqual([]);
		expect(await sessions.listSessions(nid)).toMatchObject([
			{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
		]);
	});

	it('rejects capped admission without starting deferred sandbox cleanup', async () => {
		const fake = makeFakeSandbox();
		const ready = Promise.withResolvers<void>();
		fake.instance.ready = () => ready.promise;
		const background = queuedBackgroundWork();
		const api = createTestApi({
			bucket,
			compute: fakeComputeFrom(fake.instance),
			deps: {
				backgroundWork: background.work,
				policy: { maxConcurrentSessionsPerUser: 1 },
			},
		});
		const sessions = api.deps.services.sessions;
		vi.spyOn(sessions, 'listActiveForUser').mockRejectedValueOnce(
			new ResourceExhaustedError('cap wins'),
		);
		try {
			await expectError(await api.request('POST', sessionsPath()), 429, 'RESOURCE_EXHAUSTED');
			expect(fake.calls.destroy).toBe(0);
			expect(background.labels).not.toContain('session.cold_boot_cleanup');
			const [rejected] = await sessions.listSessions(nid);
			expect(rejected.status).toBe('failed');
			expect(rejected.sandbox_reclaimed_at).toEqual(expect.any(String));
		} finally {
			ready.resolve();
		}
		await background.runAll();
		expect(fake.calls.destroy).toBe(0);
		expect(await sessions.listSessions(nid)).toMatchObject([
			{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
		]);
	});

	it.each([false, true])(
		'defers lease release only for a draining scheduler (%s)',
		async (drainsOnShutdown) => {
			const release = Promise.withResolvers<void>();
			const releasing = Promise.withResolvers<void>();
			const claimKey = paths.project(pid).notebook(nid).workspaceMutationClaim;
			const put = bucket.put.bind(bucket);
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key === claimKey && String(value).includes('"holder":null')) {
					releasing.resolve();
					await release.promise;
				}
				return put(key, value, options);
			});
			const background = queuedBackgroundWork();
			const api = createTestApi({
				bucket,
				compute: makeFakeCompute(),
				deps: { backgroundWork: background.work, teardownInline: !drainsOnShutdown },
			});
			let finished = false;
			const request = Promise.resolve(api.request('POST', sessionsPath())).then((response) => {
				finished = true;
				return response;
			});
			try {
				await releasing.promise;
				if (drainsOnShutdown) await expectOk(await request);
				else {
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(finished).toBe(false);
				}
			} finally {
				release.resolve();
			}
			if (!drainsOnShutdown) await expectOk(await request);
			await background.runAll();
		},
	);

	it.each([false, true])(
		'finalizes a retained stop only after failed provisioning confirms destruction (destroy fails: %s)',
		async (destroyFails) => {
			const fake = makeFakeSandbox();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(fake.instance, 'exposePort').mockImplementation(async () => {
				entered.resolve();
				await release.promise;
				throw new Error('exposure failed');
			});
			if (destroyFails)
				vi.spyOn(fake.instance, 'destroy').mockRejectedValue(new Error('provider unavailable'));
			const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
			const launch = Promise.resolve(api.request('POST', sessionsPath()));
			await entered.promise;
			const sessions = api.deps.services.sessions;
			const [starting] = await sessions.listSessions(nid);
			vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockRejectedValue(
				new Error('capture unavailable'),
			);
			let retained: Session;
			try {
				await expectError(
					await api.request('DELETE', sessionsPath(`/${starting.session_id}?wait=true`)),
					409,
				);
				retained = await sessions.getSession(pid, starting.session_id);
				expect(retained.stop?.outcome).toBe('retained');
			} finally {
				release.resolve();
			}
			await expectError(await launch, 503);
			const current = await sessions.getSession(pid, starting.session_id);
			if (destroyFails) {
				expect(current.sandbox_reclaimed_at).toBeUndefined();
				expect(current.stop).toEqual(retained.stop);
			} else {
				expect(current).toMatchObject({
					status: 'terminated',
					sandbox_reclaimed_at: expect.any(String),
					stop: {
						id: retained.stop!.id,
						outcome: 'stopped',
						runtime_state: 'stopped',
						finalized_at: expect.any(String),
						failure: retained.stop!.failure,
					},
				});
				expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
			}
		},
	);

	it('destroys a failed cold provision before releasing the editor claim', async () => {
		const fake = makeFakeSandbox();
		vi.spyOn(fake.instance, 'exposePort').mockRejectedValue(new Error('exposure failed'));
		const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
		const sessions = api.deps.services.sessions;
		const order: string[] = [];
		const destroy = fake.instance.destroy.bind(fake.instance);
		vi.spyOn(fake.instance, 'destroy').mockImplementation(async () => {
			order.push('destroy');
			await destroy();
		});
		const release = sessions.releaseEditorFor.bind(sessions);
		const released = vi.spyOn(sessions, 'releaseEditorFor').mockImplementation(async (session) => {
			order.push('release');
			return release(session);
		});
		await expectError(await api.request('POST', sessionsPath()), 503);
		expect(released).toHaveBeenCalledOnce();
		expect(order).toEqual(['destroy', 'release']);
		expect(fake.calls.destroy).toBe(1);
	});

	it.each([false, true])(
		'reclaims a speculative boot after session publication fails (committed: %s)',
		async (committed) => {
			const fake = makeFakeSandbox();
			const boot = Promise.withResolvers<void>();
			const publication = Promise.withResolvers<void>();
			fake.instance.ready = () => boot.promise;
			const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
			const sessions = api.deps.services.sessions;
			const create = sessions.createSessionWithEtag.bind(sessions);
			vi.spyOn(sessions, 'createSessionWithEtag').mockImplementationOnce(async (input) => {
				if (committed) await create(input);
				publication.resolve();
				throw new Error('publication response lost');
			});
			let finished = false;
			const request = Promise.resolve(api.request('POST', sessionsPath())).then((response) => {
				finished = true;
				return response;
			});
			try {
				await publication.promise;
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(finished).toBe(false);
				expect(fake.calls.destroy).toBe(0);
			} finally {
				boot.resolve();
			}
			await expectError(await request, 500);
			expect(fake.calls.destroy).toBe(1);
			expect(fake.calls.writeFiles).toEqual([]);
			expect(fake.calls.setEnvVars).toEqual([]);
			const records = await sessions.listSessions(nid);
			if (committed) expect(records).toMatchObject([{ sandbox_reclaimed_at: expect.any(String) }]);
			else expect(records).toEqual([]);
		},
	);

	it('reads the editor claim before admission and rechecks it after finalization', async () => {
		const api = createTestApi({ bucket, compute: makeFakeCompute() });
		const readClaim = vi.spyOn(api.deps.services.sessions, 'getEditorClaim');

		const session = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));

		expect(session.status).toBe('running');
		expect(readClaim).toHaveBeenCalledTimes(2);
		expect(readClaim).toHaveBeenCalledWith(pid, nid);
	});

	it('rejects a session record whose workspace lease was lost before publication completed', async () => {
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, compute });
		const { sessions } = api.deps.services;
		const createSession = sessions.createSessionWithEtag.bind(sessions);
		vi.spyOn(sessions, 'createSessionWithEtag').mockImplementationOnce(async (input) => {
			const session = await createSession(input);
			await bucket.put(
				paths.project(pid).notebook(nid).workspaceMutationClaim,
				JSON.stringify({
					holder: 'another-writer',
					expires_at: new Date(Date.now() + Millis.minutes(2)).toISOString(),
				}),
			);
			return session;
		});

		const error = await expectError(await api.request('POST', sessionsPath()), 409, 'CONFLICT');

		expect(error.message).toBe('Workspace mutation lease was lost; retry the operation');
		expect(create).toHaveBeenCalledOnce();
		expect(
			(await sessions.listSessions(nid)).find((item) => item.sandbox_id === create.mock.calls[0][0])
				?.sandbox_reclaimed_at,
		).toEqual(expect.any(String));
		expect(await sessions.listSessions(nid)).toMatchObject([{ status: 'failed' }]);
	});

	it.each([
		'none',
		'claim',
		'notebook',
		'project',
		'both',
		'notebook read',
		'project read',
	] as const)('overlaps running rechecks and handles %s failure', async (failure) => {
		const { instance, calls } = makeFakeSandbox();
		const api = createTestApi({ bucket, compute: fakeComputeFrom(instance) });
		const { sessions, notebooks, projects } = api.deps.services;
		let running = false;
		const completeStartup = sessions.completeStartup.bind(sessions);
		vi.spyOn(sessions, 'completeStartup').mockImplementation(async (...args) => {
			const session = await completeStartup(...args);
			running = true;
			return session;
		});
		const started = new Set<string>();
		const releaseClaim = Promise.withResolvers<void>();
		const getClaim = sessions.getEditorClaim.bind(sessions);
		vi.spyOn(sessions, 'getEditorClaim').mockImplementation(async (...args) => {
			if (!running) return getClaim(...args);
			started.add('claim');
			await releaseClaim.promise;
			if (failure === 'claim') {
				return {
					session_id: makeSession().session_id,
					sharing: 'shared',
					claimed_at: new Date().toISOString(),
				};
			}
			return getClaim(...args);
		});
		const getMeta = notebooks.getNotebookMeta.bind(notebooks);
		vi.spyOn(notebooks, 'getNotebookMeta').mockImplementation(async (...args) => {
			const meta = await getMeta(...args);
			if (!running) return meta;
			started.add('notebook');
			if (failure === 'notebook read') throw new Error('notebook read failed');
			return ['claim', 'notebook', 'both'].includes(failure)
				? { ...meta, status: 'deleted' }
				: meta;
		});
		const getProject = projects.getProject.bind(projects);
		vi.spyOn(projects, 'getProject').mockImplementation(async (...args) => {
			const project = await getProject(...args);
			if (!running) return project;
			started.add('project');
			if (failure === 'project read') throw new Error('project read failed');
			return ['claim', 'project', 'both'].includes(failure)
				? { ...project, status: 'deleted' }
				: project;
		});
		const getNotebook = notebooks.getNotebook.bind(notebooks);
		vi.spyOn(notebooks, 'getNotebook').mockImplementation((...args) => {
			expect(running).toBe(false);
			return getNotebook(...args);
		});

		const pending = api.request('POST', sessionsPath());
		try {
			await vi.waitFor(() => expect(started).toEqual(new Set(['claim', 'notebook', 'project'])));
		} finally {
			releaseClaim.resolve();
		}
		const response = await pending;
		if (failure === 'none') {
			expect(await expectOk<ApiSession>(response)).toMatchObject({ status: 'running' });
			expect(calls.destroy).toBe(0);
		} else if (failure.endsWith('read')) {
			await expectError(response, 500);
			expect(calls.destroy).toBe(0);
			expect(await sessions.listSessions(nid)).toMatchObject([
				{ status: 'running', startup_completion: expect.any(Object) },
			]);
		} else {
			const claimLost = failure === 'claim';
			const error = await expectError(
				response,
				claimLost ? 409 : 404,
				claimLost ? 'CONFLICT' : 'NOT_FOUND',
			);
			expect(error.message).toBe(
				claimLost
					? 'The editor claim changed during startup'
					: failure.startsWith('project') || failure === 'both'
						? `Project ${pid} not found`
						: `Notebook ${nid} not found`,
			);
			expect(calls.destroy).toBe(1);
			expect(await sessions.listSessions(nid)).toMatchObject([
				{
					status: 'failed',
					sandbox_reclaimed_at: expect.any(String),
				},
			]);
			expect((await getClaim(pid, nid))?.session_id).toBeNull();
		}
	});

	it.each([
		{ deferred: true, fails: false },
		{ deferred: true, fails: true },
		{ deferred: false, fails: false },
		{ deferred: false, fails: true },
	])('handles a slow app audit store (%j)', async ({ deferred, fails }) => {
		const labels: string[] = [];
		const tasks: Promise<unknown>[] = [];
		const api = createTestApi({
			bucket,
			compute: makeFakeCompute(),
			deps: {
				backgroundWork: deferred
					? {
							defer: (label, task) => {
								labels.push(label);
								tasks.push(task());
							},
						}
					: undefined,
			},
		});
		const { events } = api.deps.services;
		const append = events.append.bind(events);
		const auditStarted = Promise.withResolvers<void>();
		const releaseAudit = Promise.withResolvers<void>();
		vi.spyOn(events, 'append').mockImplementation(async (event) => {
			if (event.event === 'app.start') {
				auditStarted.resolve();
				await releaseAudit.promise;
				if (fails) throw new Error('audit store unavailable');
			}
			return append(event);
		});
		const startedOn = new Date().toISOString().slice(0, 10);
		let responded = false;
		const pending = Promise.resolve(api.request('POST', sessionsPath(), { mode: 'app' })).then(
			(response) => {
				responded = true;
				return response;
			},
		);
		await auditStarted.promise;
		try {
			if (deferred) await vi.waitFor(() => expect(responded).toBe(true));
			else expect(responded).toBe(false);
			expect(new Set(labels)).toEqual(
				new Set(
					deferred
						? ['session.startup_progress', 'audit_append', 'session.context_publication']
						: [],
				),
			);
		} finally {
			releaseAudit.resolve();
			await Promise.all(tasks);
		}
		const session = await expectOk<ApiSession>(await pending);
		expect(session.status).toBe('running');
		const days = [...new Set([startedOn, new Date().toISOString().slice(0, 10)])];
		const starts = (await Promise.all(days.map((day) => events.getEvents(day))))
			.flat()
			.filter((event) => event.event === 'app.start');
		expect(starts).toHaveLength(fails ? 0 : 1);
		if (!fails) expect(starts[0]).toMatchObject({ actor: ACTOR, session_id: session.session_id });
	});

	it('POST /sessions with a non-existent notebook returns 404 and does not provision', async () => {
		// Use a notebook id that was never created in this project.
		const bogusNid = createNotebookId();
		const path = `/projects/${pid}/notebooks/${bogusNid}/sessions`;
		await expectError(await owner('POST', path), 404, 'NOT_FOUND');

		// No session record should have been created.
		const all = await createServices(bucket).sessions.listSessions(bogusNid);
		expect(all).toHaveLength(0);
	});

	it('returns 403 for a caller without a role even when the notebook does not exist', async () => {
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, userId: STRANGER, compute });
		const bogusNid = createNotebookId();

		await expectError(
			await api.request('POST', `/projects/${pid}/notebooks/${bogusNid}/sessions`),
			403,
			'FORBIDDEN',
		);
		expect(create).not.toHaveBeenCalled();
	});

	it('consumes an early notebook read failure while project authorization is pending', async () => {
		const api = createTestApi({ bucket, userId: STRANGER, compute: makeFakeCompute() });
		const project = await api.deps.services.projects.getProject(pid);
		const projectRead = Promise.withResolvers<typeof project>();
		vi.spyOn(api.deps.services.projects, 'getProject').mockReturnValueOnce(projectRead.promise);
		const notebookRead = vi
			.spyOn(api.deps.services.notebooks, 'getNotebook')
			.mockRejectedValueOnce(new Error('notebook storage unavailable'));
		const pending = api.request('POST', sessionsPath());
		try {
			await vi.waitFor(() => expect(notebookRead).toHaveBeenCalledOnce());
		} finally {
			projectRead.resolve(project);
		}
		await expectError(await pending, 403, 'FORBIDDEN');
	});

	it('POST /sessions for an unsynced GitHub notebook returns 409 and does not provision', async () => {
		const services = createServices(bucket);
		const { meta } = await services.notebooks.synced.create(
			pid,
			{
				title: 'GitHub NB',
				description: 'd',
				repo: 'org/repo',
				branch: 'main',
				entry_notebook: 'app.py',
			},
			ACTOR,
		);
		const path = `/projects/${pid}/notebooks/${meta.id}/sessions`;
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, compute, deps: { services } });
		const scan = vi.spyOn(services.sessions, 'findReusableEditor');

		const error = await expectError(await api.request('POST', path), 409, 'CONFLICT');
		expect(error.message).toBe('Synced notebook has not been synced yet');
		expect(scan).not.toHaveBeenCalled();
		expect(create).not.toHaveBeenCalled();
		expect(await services.sessions.listSessions(meta.id)).toHaveLength(0);
	});

	it('preserves surface validation errors when speculative session reads fail', async () => {
		const compute = makeFakeSnapshotCompute();
		const api = createTestApi({ bucket, compute });
		const reuse = vi
			.spyOn(api.deps.services.sessions, 'findReusableEditor')
			.mockRejectedValueOnce(new Error('session scan unavailable'));
		const snapshot = vi
			.spyOn(api.deps.services.notebooks, 'getFsSnapshot')
			.mockRejectedValueOnce(new Error('snapshot storage unavailable'));

		await expectError(
			await api.request('POST', sessionsPath(), { surfaces: ['vscode'] }),
			409,
			'SURFACE_NOT_ENABLED',
		);
		expect(reuse).toHaveBeenCalledOnce();
		expect(snapshot).toHaveBeenCalledOnce();
		expect(await api.deps.services.sessions.listSessions(nid)).toHaveLength(0);
	});

	it.each(['reuse', 'snapshot'] as const)(
		'fails before provisioning when the speculative %s read rejects',
		async (failure) => {
			const compute = makeFakeSnapshotCompute();
			const create = vi.spyOn(compute, 'create');
			const api = createTestApi({ bucket, compute });
			const { sessions, notebooks } = api.deps.services;
			const error = new ConflictError(`${failure} read failed`);
			if (failure === 'reuse') {
				vi.spyOn(sessions, 'findReusableEditor').mockRejectedValueOnce(error);
			} else {
				vi.spyOn(notebooks, 'getFsSnapshot').mockRejectedValueOnce(error);
			}

			const response = await expectError(
				await api.request('POST', sessionsPath()),
				409,
				'CONFLICT',
			);

			expect(response.message).toBe(error.message);
			expect(create).not.toHaveBeenCalled();
			expect(await sessions.listSessions(nid)).toHaveLength(0);
		},
	);

	describe('launch strategy inference', () => {
		const enc = (s: string) => new TextEncoder().encode(s);
		const INLINE_CODE = '# /// script\n# dependencies = ["cowsay==6.1"]\n# ///\nimport cowsay';
		// Nested on purpose: catches a workspace-relative vs repo-relative join bug.
		const ENTRY = 'apps/dash.py';

		async function createSyncedNotebook(
			entryCode: string,
			syncMode: 'push' | 'pull' = 'push',
			rootPath = '',
		): Promise<NotebookId> {
			const services = createServices(bucket);
			const { meta } = await services.notebooks.synced.create(
				pid,
				{
					title: 'GitHub NB',
					description: 'd',
					repo: 'org/repo',
					branch: 'main',
					root_path: rootPath,
					entry_notebook: ENTRY,
					sync_mode: syncMode,
				},
				ACTOR,
			);
			await services.notebooks.synced.sync(pid, meta.id, {
				repo: 'org/repo',
				branch: 'main',
				root_path: rootPath,
				commit: 'commit-aaaa',
				files: [{ path: ENTRY, bytes: enc(entryCode) }],
				...(syncMode === 'pull'
					? { git_files: [{ path: 'HEAD', bytes: enc('ref: refs/heads/main\n') }] }
					: {}),
			});
			return meta.id;
		}

		const entryReads = (spy: { mock: { calls: unknown[][] } }) =>
			spy.mock.calls.filter(([key]) => String(key).endsWith(ENTRY)).length;
		const archiveReads = (spy: { mock: { calls: unknown[][] } }) =>
			spy.mock.calls.filter(([key]) => String(key).endsWith('/workspace.zip')).length;

		async function startSessionApi(notebookId: NotebookId) {
			const sb = makeFakeSandbox();
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(sb.instance),
			}).request;
			return {
				sb,
				post: () => api('POST', `/projects/${pid}/notebooks/${notebookId}/sessions`),
			};
		}

		it('omits sandbox publish credentials when personal GitHub publishing is disabled', async () => {
			const synced = await createSyncedNotebook(INLINE_CODE);
			const { sb, post } = await startSessionApi(synced);
			const { session_id } = await expectOk<ApiSession>(await post());
			expect(
				(await createServices(bucket).sessions.getSession(pid, session_id))
					.publish_request_key_hash,
			).toBeUndefined();
			expect(
				sb.calls.writeFile.some((file) => file.path.startsWith('/tmp/marimohub-publish/')),
			).toBe(false);
		});

		it('installs PEP 723 pins for a git-synced entry notebook that declares them', async () => {
			const synced = await createSyncedNotebook(INLINE_CODE);
			const { sb, post } = await startSessionApi(synced);
			await expectOk<ApiSession>(await post());
			const cmd = sb.calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			expect(cmd).toContain("uv export --script 'apps/dash.py'");
			expect(cmd).toContain('uv pip install');
			// The repo pyproject layer still applies underneath the pins.
			expect(cmd).toContain('uv sync --inexact');
			expect(readSandboxContexts(sb.calls)).toEqual([
				expect.objectContaining({ persistence_mode: 'none' }),
			]);
		});

		it('uses a packed pull workspace and the project-managed env without inline metadata', async () => {
			const synced = await createSyncedNotebook('import marimo', 'pull');
			const get = vi.spyOn(bucket, 'get');
			const { sb, post } = await startSessionApi(synced);
			await expectOk<ApiSession>(await post());
			const extract = sb.calls.exec.find(
				(command) =>
					command.startsWith('python3 ') &&
					command.includes('/workspace/.marimohub-packed-restore/extract.py'),
			)!;
			expect(extract).toMatch(/ 1 ''$/);
			expect(archiveReads(get)).toBe(1);
			// Launch-strategy detection reads the entry once; a canonical fallback would read it again.
			expect(entryReads(get)).toBe(1);
			const setup = sb.calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			expect(setup).not.toContain('uv export');
		});

		it('runs a subtree pull source from the subtree under a sparse checkout', async () => {
			const synced = await createSyncedNotebook('import marimo', 'pull', 'python');
			const { sb, post } = await startSessionApi(synced);
			await expectOk<ApiSession>(await post());
			const extract = sb.calls.exec.find(
				(command) =>
					command.startsWith('python3 ') &&
					command.includes('/workspace/.marimohub-packed-restore/extract.py'),
			)!;
			expect(extract).toMatch(/ '\/workspace' 1 'python'$/);
			const gitCommands = sb.calls.exec.filter((command) => command.includes('safe.directory'));
			expect(gitCommands).toHaveLength(1);
			expect(gitCommands[0]).toContain("git config --global --add safe.directory '/workspace'\n");
			expect(gitCommands[0]).toContain(
				"cd '/workspace' && git -c 'safe.directory=/workspace' sparse-checkout set --cone -- 'python'",
			);
			const setup = sb.calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			expect(setup).toContain("cd '/workspace/python'");
			expect(sb.calls.startProcess[0].options?.cwd).toBe('/workspace/python');
		});

		it('starts secondary surfaces in a subtree pull source', async () => {
			const synced = await createSyncedNotebook('import marimo', 'pull', 'python');
			const sb = makeFakeSandbox();
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(sb.instance, { capabilities: { multiPort: true } }),
				deps: {
					githubPublishActor: 'user',
					sourceControl: {
						...stubSourceControl({ publisher: { provider: 'github', openChangeRequest: vi.fn() } }),
						publicationActor: vi.fn(),
					},
					sandbox: sandboxConfig({
						surfaces: {
							vscode: {
								flavor: 'code-server',
								start: 'eager',
								port: 8443,
								settings: {},
								extensionGallery: 'openvsx',
								embed: 'tab',
							},
						},
					}),
				},
			}).request;

			await expectOk<ApiSession>(
				await request('POST', `/projects/${pid}/notebooks/${synced}/sessions`),
			);

			await vi.waitFor(() => {
				const surface = sb.calls.startProcess.find(({ cmd }) => cmd.includes('code-server'));
				expect(surface?.options?.cwd).toBe('/workspace/python');
				const env = surface!.options!.env!;
				expect(sb.calls.setEnvVars).toContainEqual(
					expect.objectContaining({
						MARIMOHUB_CONTEXT_FILE: env.MARIMOHUB_CONTEXT_FILE,
						MARIMOHUB_PUBLISH_REQUEST_FILE: env.MARIMOHUB_PUBLISH_REQUEST_FILE,
					}),
				);
				expect(sb.calls.writeFile).toContainEqual({
					path: env.MARIMOHUB_PUBLISH_REQUEST_FILE,
					content: expect.stringContaining('"key":"mhub_review_'),
				});
			});
		});

		it('installs inline dependencies for a local edit session', async () => {
			const services = createServices(bucket);
			const local = await services.notebooks.createNotebook(
				pid,
				{ title: 'Local NB', description: 'd', code: INLINE_CODE },
				ACTOR,
			);
			const { sb, post } = await startSessionApi(local.id as NotebookId);
			await expectOk<ApiSession>(await post());
			const setup = sb.calls.exec.find((command) => command.includes('uv export'))!;
			expect(setup).toContain("uv export --script 'notebook.py'");
			expect(setup).toContain('uv pip install');
			expect(setup).not.toContain('uv sync --inexact');
		});

		it('uses the project-managed environment for a local notebook without inline metadata', async () => {
			const { sb, post } = await startSessionApi(nid);
			await expectOk<ApiSession>(await post());
			expect(
				sb.calls.exec.some(
					(command) => command.includes('uv sync --inexact') || command.includes('uv export'),
				),
			).toBe(false);
		});

		it.each([
			{ saved: INLINE_CODE, workspace: 'import marimo', inline: true },
			{ saved: 'import marimo', workspace: INLINE_CODE, inline: false },
		])(
			'uses the saved app source to detect inline dependencies ($inline)',
			async ({ saved, workspace, inline }) => {
				const services = createServices(bucket);
				await services.notebooks.updateNotebook(pid, nid, { code: saved }, ACTOR);
				// The live editor mirror may differ from the version selected for the app.
				await bucket.put(paths.project(pid).notebook(nid).code, workspace);
				const sb = makeFakeSandbox();
				const api = createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(sb.instance),
				}).request;
				await expectOk<ApiSession>(await api('POST', sessionsPath(), { mode: 'app' }));
				const setup = sb.calls.exec.join('\n');
				expect(setup.includes("uv export --script 'notebook.py'")).toBe(inline);
				const writes = sb.calls.writeFile.filter((file) => file.path === '/workspace/notebook.py');
				expect(writes.at(-1)?.content).toEqual(enc(saved));
			},
		);

		it('propagates an inline setup failure and cleans up before starting the kernel', async () => {
			const services = createServices(bucket);
			await services.notebooks.updateNotebook(pid, nid, { code: INLINE_CODE }, ACTOR);
			const { instance, calls } = makeFakeSandbox();
			const baseExec = instance.exec.bind(instance);
			vi.spyOn(instance, 'exec').mockImplementation(async (command, options) => {
				if (!command.includes('uv export --script')) return baseExec(command, options);
				return {
					success: false,
					stdout: '',
					stderr: 'No solution found when resolving dependencies',
					error: { code: 'COMMAND_FAILED' },
				};
			});
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
			}).request;
			const error = await expectError(
				await api('POST', sessionsPath()),
				503,
				'PYTHON_ENV_SETUP_FAILED',
			);
			expect(error.message).toContain('the notebook dependency constraints could not be resolved');
			expect(await services.sessions.listSessions(nid)).toEqual([
				expect.objectContaining({
					status: 'failed',
					error: { code: 'PYTHON_ENV_SETUP_FAILED', message: error.message },
				}),
			]);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBeGreaterThanOrEqual(1);
		});

		it('does not re-read the entry file when reusing an existing session', async () => {
			const synced = await createSyncedNotebook(INLINE_CODE);
			const { post } = await startSessionApi(synced);
			await expectOk<ApiSession>(await post());
			const get = vi.spyOn(bucket, 'get');
			const reused = await expectOk<ApiSession>(await post());
			expect(reused.reused).toBe(true);
			expect(entryReads(get)).toBe(0);
		});

		it('still starts the session with the default strategy when the entry file is unreadable', async () => {
			const synced = await createSyncedNotebook(INLINE_CODE);
			// Simulate a torn read of the immutable workspace (object missing).
			const { objects } = await bucket.list();
			const entryKey = objects.find((o) => o.key.endsWith(ENTRY))!.key;
			await bucket.delete(entryKey);
			const { sb, post } = await startSessionApi(synced);
			await expectOk<ApiSession>(await post());
			const setup = sb.calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			expect(setup).not.toContain('uv export');
		});

		it('rejects an unsynced notebook before reading any entry file', async () => {
			const services = createServices(bucket);
			const { meta } = await services.notebooks.synced.create(
				pid,
				{
					title: 'Unsynced',
					description: 'd',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: ENTRY,
				},
				ACTOR,
			);
			const get = vi.spyOn(bucket, 'get');
			await expectError(
				await owner('POST', `/projects/${pid}/notebooks/${meta.id}/sessions`),
				409,
				'CONFLICT',
			);
			expect(entryReads(get)).toBe(0);
		});
	});

	it('POST /sessions as the owner (editor) creates a running session', async () => {
		const data = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		expect(data.session_id).toMatch(/^sess-/);
		expect(data.status).toBe('running');
		expect(data.project_id).toBe(pid);
		expect(data.notebook_id).toBe(nid);
		// The response exposes who started the session (for the "started by" UI).
		expect(data.user_id).toBe(ACTOR);
		expect(data.reused).toBe(false);
		// A healthy session carries no failure reason.
		expect(data.error).toBeUndefined();
	});

	it.each(['edit', 'app'] as const)(
		'auth on: protects a new %s kernel without exposing its token in commands',
		async (mode) => {
			const { calls, requestFor } = authWorld();
			const request = requestFor('on');

			const data = await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode }));
			const stored = await createServices(bucket).sessions.getSession(
				pid,
				data.session_id as SessionId,
			);
			expect(stored.kernel_auth_token).toMatch(KERNEL_AUTH_TOKEN_PATTERN);
			expect(data).not.toHaveProperty('kernel_auth_token');

			const url = new URL(data.sandbox_url!);
			expect(url.searchParams.get('access_token')).toBe(stored.kernel_auth_token);
			expect(calls.writeFile).toContainEqual({
				path: KERNEL_AUTH_TOKEN_FILE,
				content: stored.kernel_auth_token,
			});
			expect(calls.startProcess[0].cmd).toContain(
				`--token --token-password-file '${KERNEL_AUTH_TOKEN_FILE}'`,
			);
			expect(calls.startProcess[0].cmd).not.toContain(stored.kernel_auth_token!);
			expect(calls.startProcess[0].cmd).toMatch(
				/^\(export MARIMO_SERVER_SESSION_COOKIE_PARTITIONED=true; /,
			);
		},
	);

	it.each([
		{ mode: 'edit', auth: undefined },
		{ mode: 'app', auth: undefined },
		{ mode: 'edit', auth: 'off' },
		{ mode: 'app', auth: 'off' },
	] as const)('auth $auth: starts a tokenless $mode kernel', async ({ mode, auth }) => {
		const { calls, requestFor } = authWorld();
		const request = requestFor(auth);
		const data = await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode }));
		const stored = await createServices(bucket).sessions.getSession(
			pid,
			data.session_id as SessionId,
		);
		expect(stored.kernel_auth_token).toBeUndefined();
		expect(new URL(data.sandbox_url!).searchParams.has('access_token')).toBe(false);
		expect(calls.writeFile.some((file) => file.path === KERNEL_AUTH_TOKEN_FILE)).toBe(false);
		expect(calls.startProcess[0].cmd).toContain('--no-token');
		expect(calls.startProcess[0].cmd).not.toContain('MARIMO_SERVER_SESSION_COOKIE');
		expect(calls.startProcess[0].cmd).not.toContain('--token-password-file');
	});

	it.each([
		{ mode: 'edit', auth: 'on' },
		{ mode: 'app', auth: 'on' },
		{ mode: 'edit', auth: 'off' },
		{ mode: 'app', auth: 'off' },
	] as const)(
		'preserves a running $mode session with auth $auth after configuration changes',
		async ({ mode, auth }) => {
			const { calls, requestFor } = authWorld();
			const created = await expectOk<ApiSession>(
				await requestFor(auth)('POST', sessionsPath(), { mode }),
			);
			const services = createServices(bucket);
			const before = await services.sessions.getSession(pid, created.session_id as SessionId);
			const reused = await expectOk<ApiSession>(
				await requestFor(auth === 'on' ? 'off' : 'on')('POST', sessionsPath(), { mode }),
			);
			expect(reused.session_id).toBe(created.session_id);
			expect(reused.sandbox_url).toBe(created.sandbox_url);
			expect(reused.reused).toBe(true);
			expect(
				(await services.sessions.getSession(pid, created.session_id as SessionId))
					.kernel_auth_token,
			).toBe(before.kernel_auth_token);
			expect(calls.startProcess).toHaveLength(1);
		},
	);

	it.each([
		{ mode: 'edit', before: 'on', after: 'off' },
		{ mode: 'app', before: 'on', after: 'off' },
		{ mode: 'edit', before: 'off', after: 'on' },
		{ mode: 'app', before: 'off', after: 'on' },
		{ mode: 'edit', before: 'on', after: 'on' },
		{ mode: 'app', before: 'on', after: 'on' },
	] as const)(
		'uses auth $after for a new $mode session after stopping auth $before',
		async ({ mode, before, after }) => {
			const { calls, requestFor } = authWorld();
			const original = await expectOk<ApiSession>(
				await requestFor(before)('POST', sessionsPath(), { mode }),
			);
			const services = createServices(bucket);
			const oldSession = await services.sessions.getSession(pid, original.session_id as SessionId);
			const request = requestFor(after);
			await expectOk(await request('DELETE', sessionsPath(`/${original.session_id}`)), 202);
			const next = await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode }));
			expect(next.session_id).not.toBe(original.session_id);
			expect(next.reused).toBe(false);
			const stored = await services.sessions.getSession(pid, next.session_id as SessionId);
			const launch = calls.startProcess.at(-1)!.cmd;
			if (after === 'on') {
				expect(stored.kernel_auth_token).toMatch(KERNEL_AUTH_TOKEN_PATTERN);
				expect(stored.kernel_auth_token).not.toBe(oldSession.kernel_auth_token);
				expect(new URL(next.sandbox_url!).searchParams.get('access_token')).toBe(
					stored.kernel_auth_token,
				);
				expect(launch).toContain('--token-password-file');
			} else {
				expect(stored.kernel_auth_token).toBeUndefined();
				expect(new URL(next.sandbox_url!).searchParams.has('access_token')).toBe(false);
				expect(launch).toContain('--no-token');
			}
		},
	);

	it('uses the configured sandbox startup timeout to bound the kernel port wait', async () => {
		const sb = makeFakeSandbox();
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(sb.instance),
			deps: { sandbox: sandboxConfig({ startupTimeoutMs: Millis.seconds(300) }) },
		}).request;
		await expectOk<ApiSession>(await api('POST', sessionsPath()));
		expect(sb.calls.waitForPortOptions).toHaveLength(1);
		const timeout = sb.calls.waitForPortOptions[0]!.timeout;
		expect(timeout).toBeGreaterThan(299_000);
		expect(timeout).toBeLessThanOrEqual(300_000);
	});

	it('surfaces a startup timeout as a 503 naming the timeout, on the response AND the record', async () => {
		const sb = makeFakeSandbox({
			failWaitForPort: new Error('timed out'),
			logs: { stdout: 'Resolved 42 packages', stderr: '' },
		});
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(sb.instance),
			// 0ms: the fake's instant rejection has already consumed the window, so
			// the provisioner classifies it as a timeout without a real 2-minute wait.
			deps: { sandbox: sandboxConfig({ startupTimeoutMs: Millis.of(0) }) },
		}).request;

		const error = await expectError(await api('POST', sessionsPath()), 503, 'SERVICE_UNAVAILABLE');
		expect(error.message).toContain('startup timeout');
		expect(error.message).toContain('MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS');
		expect(error.message).toContain('Resolved 42 packages');

		// A client polling GET …/sessions/{sid} sees the same reason on the record.
		const [record] = await createServices(bucket).sessions.listSessions(nid);
		expect(record.status).toBe('failed');
		expect(record.error?.message).toContain('startup timeout');
	});

	it('serves the sandbox startup timeout on /capabilities', async () => {
		const defaults = await expectOk<{ sandbox_startup_timeout_seconds: number }>(
			await owner('GET', '/capabilities'),
		);
		expect(defaults.sandbox_startup_timeout_seconds).toBe(120);

		const configured = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { sandbox: sandboxConfig({ startupTimeoutMs: Millis.seconds(300) }) },
		}).request;
		const overridden = await expectOk<{ sandbox_startup_timeout_seconds: number }>(
			await configured('GET', '/capabilities'),
		);
		expect(overridden.sandbox_startup_timeout_seconds).toBe(300);
	});

	it('defaults to one shared edit sandbox across users', async () => {
		const first = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		const sharedOther = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: { policy: { defaultRole: 'editor' } },
		}).request;
		const second = await expectOk<ApiSession>(await sharedOther('POST', sessionsPath()));
		expect(second.session_id).toBe(first.session_id);
		expect(second.reused).toBe(true);
		expect(second.editor_sandbox_sharing).toBe('shared');
		expect(second.can.attach).toBe(true);
	});

	it('uses the configured sharing mode after the previous claim is released', async () => {
		const shared = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		await expectOk(await owner('DELETE', sessionsPath(`/${shared.session_id}`)), 202);

		const services = createServices(bucket);
		expect(await services.sessions.getEditorClaim(pid, nid)).toMatchObject({
			session_id: null,
			sharing: 'shared',
		});

		const exclusive = exclusiveApi(STRANGER);
		const state = await expectOk<EditorState>(await exclusive('GET', editorSessionPath()));
		expect(state).toMatchObject({ sharing: 'exclusive', holder: null });

		const replacement = await expectOk<ApiSession>(await exclusive('POST', sessionsPath()));
		expect(replacement.editor_sandbox_sharing).toBe('exclusive');
		expect(await services.sessions.getEditorClaim(pid, nid)).toMatchObject({
			session_id: replacement.session_id,
			sharing: 'exclusive',
		});
	});

	it('requires an explicit temporary choice when an exclusive session has another owner', async () => {
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(STRANGER);
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		await expectError(await exclusiveOther('POST', sessionsPath()), 409, 'EDIT_SESSION_OWNED');
		const temporary = await expectOk<ApiSession>(
			await exclusiveOther('POST', sessionsPath(), { edit_intent: 'temporary' }),
		);
		expect(temporary.ephemeral).toBe(true);
		expect(temporary.session_id).not.toBe(persistent.session_id);
		expect(temporary.editor_sandbox_sharing).toBe('exclusive');
	});

	it('starts the exclusive editor with a fresh history claim after a corrupt record', async () => {
		const key = paths.project(pid).notebook(nid).agentHistory(ACTOR);
		await bucket.put(key, '{invalid');
		const request = exclusiveApi(ACTOR);
		const session = await expectOk<ApiSession>(await request('POST', sessionsPath()));
		expect(session.status).toBe('running');
		expect(await (await bucket.get(key))!.json()).toMatchObject({
			session: session.session_id,
			entries: {},
		});
	});

	it('restores prior chats for the exclusive editor and leaves a temporary editor’s history alone', async () => {
		const notebook = paths.project(pid).notebook(nid);
		const oldSession = createSessionId();
		const start = async (user: typeof ACTOR, intent?: 'temporary') => {
			const sandbox = makeFakeSandbox();
			const request = exclusiveApi(user, fakeComputeFrom(sandbox.instance));
			const entries = { 'opencode/ses_previous': `chat for ${user}` };
			const key = notebook.agentHistory(user);
			await bucket.put(
				key,
				JSON.stringify({ session: oldSession, workdir: '/workspace', entries }),
			);
			const session = await expectOk<ApiSession>(
				await request('POST', sessionsPath(), { edit_intent: intent }),
			);
			const stored = await (await bucket.get(key))!.json();
			const staged = sandbox.calls.writeFile.some(
				(file) => file.content === JSON.stringify(entries),
			);
			return { stored, staged, session };
		};

		const owner = await start(ACTOR);
		expect(owner.stored).toMatchObject({ session: owner.session.session_id });
		expect(owner.staged).toBe(true);
		const temporary = await start(STRANGER, 'temporary');
		expect(temporary.stored).toMatchObject({ session: oldSession });
		expect(temporary.staged).toBe(false);
	});

	it('provisions persistent and temporary exclusive editors with their own homes', async () => {
		const resolve = vi.fn((user: { email: string }) => ({
			key: user.email,
			path: `/mnt/${user.email}`,
		}));
		const home = { resolve };
		const ownerSandbox = makeFakeSandbox();
		const otherSandbox = makeFakeSandbox();
		const ownerCompute = fakeComputeFrom(ownerSandbox.instance);
		const otherCompute = fakeComputeFrom(otherSandbox.instance);
		const exclusiveOwner = exclusiveApi(ACTOR, ownerCompute, {
			sandbox: sandboxConfig({ userHome: home }),
		});
		const exclusiveOther = exclusiveApi(STRANGER, otherCompute, {
			sandbox: sandboxConfig({ userHome: home }),
		});

		await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		expect(ownerCompute.lastCreateOptions?.userHome).toEqual({
			key: `${ACTOR}@example.com`,
			path: `/mnt/${ACTOR}@example.com`,
		});

		await expectOk<ApiSession>(
			await exclusiveOther('POST', sessionsPath(), { edit_intent: 'temporary' }),
		);
		expect(otherCompute.lastCreateOptions?.userHome).toEqual({
			key: `${STRANGER}@example.com`,
			path: `/mnt/${STRANGER}@example.com`,
		});
		expect(resolve).toHaveBeenCalledTimes(2);
		for (const [sandbox, userId] of [
			[ownerSandbox, ACTOR],
			[otherSandbox, STRANGER],
		] as const) {
			const config = sandbox.calls.writeFiles
				.flat()
				.find((file) => file.path === '/tmp/marimohub-config/marimo/marimo.toml');
			expect(config?.content).toContain('[[file_browser.folders]]');
			expect(config?.content).toContain(`path = "/mnt/${userId}@example.com"`);
			expect(config?.content).toContain('name = "Personal files"');
			expect(config?.content).toContain('default_width = "medium"');
		}
	});

	it('does not provision shared apps with an editor personal home', async () => {
		const compute = makeFakeCompute();
		const resolve = vi.fn(() => ({ key: 'owner@example.com', path: '/mnt/owner@example.com' }));
		const request = exclusiveApi(ACTOR, compute, {
			sandbox: sandboxConfig({ userHome: { resolve } }),
		});

		await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode: 'app' }));
		expect(compute.lastCreateOptions?.userHome).toBeUndefined();
		expect(resolve).not.toHaveBeenCalled();
	});

	it('returns an actionable client error when personal storage cannot resolve the email', async () => {
		const compute = makeFakeCompute();
		const request = exclusiveApi(ACTOR, compute, {
			sandbox: sandboxConfig({
				userHome: {
					resolve() {
						throw new BadRequestError(
							'Your authenticated email cannot be used for personal storage',
						);
					},
				},
			}),
		});

		const error = await expectError(await request('POST', sessionsPath()), 400, 'BAD_REQUEST');
		expect(error.message).toContain('authenticated email cannot be used for personal storage');
		expect(compute.lastCreateOptions).toBeUndefined();
	});

	it('does not restore a filesystem snapshot into a temporary editor sandbox', async () => {
		const exclusiveOwner = exclusiveApi(ACTOR);
		await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		await createServices(bucket).notebooks.setFsSnapshot(pid, nid, {
			snapshot_id: 'snap-other-editor',
			captured_at: '2026-07-01T00:00:00.000Z',
			owner_user_id: STRANGER,
		});
		const compute = makeFakeSnapshotCompute();
		const exclusiveOther = exclusiveApi(STRANGER, compute);

		const data = await expectOk<ApiSession>(
			await exclusiveOther('POST', sessionsPath(), { edit_intent: 'temporary' }),
		);
		expect(data.ephemeral).toBe(true);
		expect(compute.createFromSnapshot).not.toHaveBeenCalled();
		expect(data.compute_from_snapshot).toBeUndefined();
	});

	it.each(['running', 'reclaimed'] as const)(
		'allows startup when a requested takeover expires during the scan of a %s holder',
		async (holderState) => {
			const request = exclusiveApi(ACTOR);
			const persistent = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			const { sessions } = createServices(bucket);
			const claim = await sessions.reserveTakeover(pid, nid, {
				takeoverId: 'scan-expiry',
				requestedBy: STRANGER,
				expectedHolder: persistent.session_id,
				expectedActivity: 'idle',
			});
			if (holderState === 'reclaimed') {
				await sessions.markTerminated(pid, persistent.session_id);
				await sessions.markSandboxReclaimed(pid, persistent.session_id, new Date().toISOString());
			}
			vi.useFakeTimers({ toFake: ['Date'] });
			const list = bucket.list.bind(bucket);
			const scan = vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
				if (options?.prefix === paths.sessionsForProject(pid)) {
					vi.setSystemTime(Date.parse(claim.transfer!.requested_at) + Millis.minutes(5));
				}
				return list(options);
			});
			try {
				vi.setSystemTime(Date.parse(claim.transfer!.requested_at) + Millis.minutes(5) - 1);
				const result = await expectOk<ApiSession>(await request('POST', sessionsPath()));
				expect(result.status).toBe('running');
				if (holderState === 'running') expect(result.session_id).toBe(persistent.session_id);
				else expect(result.session_id).not.toBe(persistent.session_id);
				expect((await sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
			} finally {
				scan.mockRestore();
				vi.useRealTimers();
			}
		},
	);

	it('returns a takeover replacement before retiring the temporary sandbox', async () => {
		const background = queuedBackgroundWork();
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(STRANGER, makeFakeCompute(), {
			backgroundWork: background.work,
		});
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const temporary = await expectOk<ApiSession>(
			await exclusiveOther('POST', sessionsPath(), { edit_intent: 'temporary' }),
		);
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		await expectOk(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'deferred-temporary',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
		);
		const replacement = await expectOk<ApiSession>(await exclusiveOther('POST', sessionsPath()));
		const sessions = createServices(bucket).sessions;
		expect((await sessions.getSession(pid, temporary.session_id)).status).toBe('terminating');
		expect(
			await sessions.ownsEditorClaim(await sessions.getSession(pid, replacement.session_id)),
		).toBe(true);
		expect(background.labels.filter((label) => label === 'session.retire_temporary')).toHaveLength(
			1,
		);
		await background.runAll();
		expect((await sessions.getSession(pid, temporary.session_id)).status).toBe('terminated');
		expect(
			await sessions.ownsEditorClaim(await sessions.getSession(pid, replacement.session_id)),
		).toBe(true);
	});

	it('reports exclusive ownership and completes a warned takeover before replacement', async () => {
		const ownerCompute = makeFakeCompute();
		const otherCompute = makeFakeCompute();
		const notifier = new MemoryNotifier();
		const exclusiveOwner = exclusiveApi(ACTOR, ownerCompute);
		const exclusiveOther = exclusiveApi(STRANGER, otherCompute, {
			policy: { maxConcurrentSessionsPerUser: 1 },
			notifier,
		});
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const temporary = await expectOk<ApiSession>(
			await exclusiveOther('POST', sessionsPath(), { edit_intent: 'temporary' }),
		);
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		expect(state.holder?.user_id).toBe(ACTOR);
		expect(state.can_take_over).toBe(true);
		const takeoverRequest = {
			takeover_id: 'takeover-test-1',
			expected_holder_session_id: persistent.session_id,
			expected_activity: state.holder!.activity.state,
			acknowledge_disruption: true,
		};
		await expectOk(await exclusiveOther('POST', editorSessionPath('/takeover'), takeoverRequest));
		await vi.waitFor(() => expect(notifier.deliveries).toHaveLength(2));
		await expectOk(await exclusiveOther('POST', editorSessionPath('/takeover'), takeoverRequest));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(notifier.attempts).toBe(2);
		const replacement = await expectOk<ApiSession>(await exclusiveOther('POST', sessionsPath()));
		expect(replacement.user_id).toBe(STRANGER);
		expect(replacement.session_id).not.toBe(persistent.session_id);
		const old = await createServices(bucket).sessions.getSession(pid, persistent.session_id);
		expect(old.status).toBe('terminated');
		expect(old.ended_reason).toBe('takeover');
		expect(old.ended_by_user_id).toBe(STRANGER);
		const discarded = await createServices(bucket).sessions.getSession(pid, temporary.session_id);
		expect(discarded.status).toBe('terminated');
		expect(notifier.deliveries[0]).toMatchObject({
			kind: 'session.takeover',
			audience: 'personal',
			title: 'Your editor session was taken over',
			recipients: [{ userId: ACTOR, email: `${ACTOR}@example.com` }],
			context: { pid, nid, takeover_id: 'takeover-test-1' },
			dedupe_key: 'session.takeover:takeover-test-1:personal',
		});
		expect(notifier.deliveries[1]).toMatchObject({
			kind: 'session.takeover',
			audience: 'broadcast',
			recipients: [],
			dedupe_key: 'session.takeover:takeover-test-1:broadcast',
		});
	});

	it('checks the displaced recipient after atomically reserving a takeover', async () => {
		const notifier = new MemoryNotifier();
		const holderApi = exclusiveApi(STRANGER);
		const persistent = await expectOk<ApiSession>(await holderApi('POST', sessionsPath()));
		const services = createServices(bucket);
		const other = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: {
				services,
				notifier,
				policy: { editorSandboxSharing: 'exclusive', defaultRole: 'editor' },
			},
		});
		for (let index = 0; index < 5; index++) {
			await expectOk(
				await other.request('POST', `/projects/${pid}/members`, {
					user_id: STRANGER,
					role: 'editor',
				}),
				201,
			);
			await expectOk(await other.request('DELETE', `/projects/${pid}/members/${STRANGER}`));
		}
		await vi.waitFor(() => expect(notifier.attempts).toBeGreaterThanOrEqual(5));
		const attemptsBeforeTakeover = notifier.attempts;
		const actualClaim = await services.sessions.getEditorClaim(pid, nid);
		vi.spyOn(services.sessions, 'getEditorClaim').mockResolvedValueOnce({
			...actualClaim!,
			session_id: 'sess-stale-observation' as SessionId,
		});

		await expectError(
			await other.request('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-recipient-race',
				expected_holder_session_id: persistent.session_id,
				expected_activity: 'unknown',
				acknowledge_disruption: true,
			}),
			429,
			'RESOURCE_EXHAUSTED',
		);
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(notifier.attempts).toBe(attemptsBeforeTakeover);
	});

	it('persists the reference privately and reconnects editor activity on another replica', async () => {
		const { instance } = makeFakeSandbox();
		Object.defineProperty(instance, 'reconnectReference', { value: 'provider-reference' });
		const started = await expectOk<ApiSession>(
			await exclusiveApi(ACTOR, fakeComputeFrom(instance))('POST', sessionsPath()),
		);
		expect(started.reconnect_reference).toBeUndefined();
		const stored = await createServices(bucket).sessions.getSession(pid, started.session_id);
		expect(stored.reconnect_reference).toBe('provider-reference');
		const activity = makeFakeSandbox();
		activity.instance.exec = vi.fn().mockResolvedValue({ success: true, stdout: '2', stderr: '' });
		const replica = fakeComputeFrom(activity.instance);
		const connect = vi.spyOn(replica, 'connectExisting');
		const create = vi.spyOn(replica, 'create');
		const state = await expectOk<EditorState>(
			await exclusiveApi(STRANGER, replica)('GET', editorSessionPath()),
		);
		expect(state.holder?.activity).toMatchObject({ state: 'active', active_connections: 2 });
		expect(connect).toHaveBeenCalledExactlyOnceWith(stored.sandbox_id, {
			owner: { projectId: pid, userId: ACTOR },
			reconnectReference: 'provider-reference',
		});
		expect(create).not.toHaveBeenCalled();
	});

	it('names the holder as owner when reconnecting to inspect editor activity', async () => {
		const otherCompute = makeFakeCompute();
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(STRANGER, otherCompute);
		await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		expect(otherCompute.lastCreateOptions?.owner).toEqual({ projectId: pid, userId: ACTOR });
	});

	it.each([
		{ age: 0, connections: 0 },
		{ age: 29_999, connections: 2 },
	])(
		'reuses editor activity at age $age ms without compute or writes',
		async ({ age, connections }) => {
			const persistent = await expectOk<ApiSession>(
				await exclusiveApi(ACTOR)('POST', sessionsPath()),
			);
			const now = Date.now();
			const checkedAt = new Date(now - age).toISOString();
			await createServices(bucket).sessions.markConnections(
				pid,
				persistent.session_id,
				connections,
				checkedAt,
			);
			const compute = makeFakeCompute();
			const create = vi.spyOn(compute, 'create').mockImplementation(() => {
				throw new Error('Compute unavailable');
			});
			const put = vi.spyOn(bucket, 'put');
			const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
			try {
				const request = exclusiveApi(STRANGER, compute);
				for (let i = 0; i < 2; i++) {
					const state = await expectOk<EditorState>(await request('GET', editorSessionPath()));
					expect(state.holder?.activity).toEqual({
						state: connections > 0 ? 'active' : 'idle',
						active_connections: connections,
						checked_at: checkedAt,
					});
				}
				expect(create).not.toHaveBeenCalled();
				expect(
					put.mock.calls.filter(([key]) => key === paths.session(pid, persistent.session_id)),
				).toEqual([]);
			} finally {
				clock.mockRestore();
			}
		},
	);

	it.each([30_000, 30_001, -1])('refreshes editor activity at age %i ms', async (age) => {
		const persistent = await expectOk<ApiSession>(
			await exclusiveApi(ACTOR)('POST', sessionsPath()),
		);
		const now = Date.now();
		await createServices(bucket).sessions.markConnections(
			pid,
			persistent.session_id,
			0,
			new Date(now - age).toISOString(),
		);
		const activity = makeFakeSandbox();
		activity.instance.exec = vi.fn().mockResolvedValue({ success: true, stdout: '2', stderr: '' });
		const request = exclusiveApi(STRANGER, fakeComputeFrom(activity.instance));
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
		try {
			const state = await expectOk<EditorState>(await request('GET', editorSessionPath()));
			expect(state.holder?.activity).toMatchObject({ state: 'active', active_connections: 2 });
			expect(activity.instance.exec).toHaveBeenCalledOnce();
			const stored = await createServices(bucket).sessions.getSession(pid, persistent.session_id);
			expect(stored.active_connections).toBe(2);
			expect(Date.parse(stored.connections_checked_at!)).toBeGreaterThanOrEqual(now);
		} finally {
			clock.mockRestore();
		}
	});

	it('checks live activity on takeover even when the displayed idle count is fresh', async () => {
		const persistent = await expectOk<ApiSession>(
			await exclusiveApi(ACTOR)('POST', sessionsPath()),
		);
		const services = createServices(bucket);
		await services.sessions.markConnections(
			pid,
			persistent.session_id,
			0,
			new Date().toISOString(),
		);
		const activity = makeFakeSandbox();
		activity.instance.exec = vi.fn().mockResolvedValue({ success: true, stdout: '1', stderr: '' });
		const request = exclusiveApi(STRANGER, fakeComputeFrom(activity.instance));
		const state = await expectOk<EditorState>(await request('GET', editorSessionPath()));
		expect(state.holder?.activity.state).toBe('idle');
		expect(activity.instance.exec).not.toHaveBeenCalled();
		await expectError(
			await request('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-cached-idle',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
			409,
			'EDIT_SESSION_CHANGED',
		);
		expect(activity.instance.exec).toHaveBeenCalledOnce();
		expect(activity.calls.destroy).toBe(0);
		expect((await services.sessions.getSession(pid, persistent.session_id)).status).toBe('running');
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
	});

	it('reports unknown editor activity when the holder sandbox is gone', async () => {
		const gone = makeFakeSandbox();
		gone.instance.exec = async () => {
			throw new NotFoundError('sandbox gone');
		};
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(gone.instance));
		const session = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		expect(state.holder).toMatchObject({
			session_id: session.session_id,
			activity: { state: 'unknown' },
		});
	});

	it('returns the owner’s editor claim without contacting compute', async () => {
		const { instance } = makeFakeSandbox();
		const compute = fakeComputeFrom(instance);
		const exclusiveOwner = exclusiveApi(ACTOR, compute);
		const session = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const create = vi.spyOn(compute, 'create').mockImplementation(() => {
			throw new Error('Compute unavailable');
		});
		const state = await expectOk<EditorState>(await exclusiveOwner('GET', editorSessionPath()));
		expect(state).toMatchObject({
			holder: { session_id: session.session_id, activity: { state: 'unknown' } },
			can_take_over: false,
		});
		expect(create).not.toHaveBeenCalled();
	});

	it('does not fail a takeover when notification delivery fails', async () => {
		const notifier = new MemoryNotifier();
		notifier.failNext();
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(
			STRANGER,
			makeFakeCompute({ files: { '/workspace/notebook.py': 'import marimo as mo' } }),
			{ notifier },
		);
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));

		await expectOk(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-notify-failure',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
		);
		await vi.waitFor(() => expect(notifier.attempts).toBe(2));
		expect(notifier.deliveries).toHaveLength(1);
		expect(notifier.deliveries[0]?.audience).toBe('broadcast');
	});

	it('renders takeover notifications once and keeps project alerts when identity lookup fails', async () => {
		const notifier = new MemoryNotifier();
		const deliver = vi.fn(async () => 'delivered' as const);
		const services = createServices(bucket);
		const getIdentity = services.identities.get.bind(services.identities);
		const identityLookup = vi
			.spyOn(services.identities, 'get')
			.mockImplementation((userId) =>
				userId === ACTOR
					? Promise.reject(new Error('identity store unavailable'))
					: getIdentity(userId),
			);
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(
			STRANGER,
			makeFakeCompute({ files: { '/workspace/notebook.py': 'import marimo as mo' } }),
			{
				services,
				notifier,
				projectAlerts: {
					store: {} as never,
					dispatcher: { deliver, test: vi.fn() },
					maxDestinations: 10,
				},
			},
		);
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));

		await expectOk(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-identity-failure',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
		);
		await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
		expect(identityLookup.mock.calls.filter(([userId]) => userId === ACTOR)).toHaveLength(1);
		expect(notifier.attempts).toBe(2);
		expect(deliver).toHaveBeenCalledWith(
			pid,
			'session.takeover',
			expect.objectContaining({
				audience: 'broadcast',
				data: expect.objectContaining({ displaced_user_id: ACTOR }),
			}),
		);
	});

	it('does not offer takeover when a claim names a terminal session', async () => {
		const services = createServices(bucket);
		const exclusiveOwner = exclusiveApi(ACTOR);
		const exclusiveOther = exclusiveApi(STRANGER);
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		await services.sessions.terminate(pid, persistent.session_id as SessionId);

		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));

		expect(state.holder).toBeNull();
		expect(state.can_take_over).toBe(false);
	});

	it('keeps the claim protected when the strict takeover save fails', async () => {
		const exclusiveOwner = exclusiveApi(ACTOR);
		const failing = makeFakeSandbox();
		failing.instance.readFile = async () => {
			throw new Error('notebook unavailable');
		};
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(failing.instance));
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-save-failure',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
			503,
			'SERVICE_UNAVAILABLE',
		);
		const old = await createServices(bucket).sessions.getSession(pid, persistent.session_id);
		expect(old.status).toBe('running');
		expect(old.stop?.outcome).toBe('retained');
		expect(failing.calls.destroy).toBe(0);
		expect((await createServices(bucket).sessions.getEditorClaim(pid, nid))?.transfer?.phase).toBe(
			'draining',
		);
	});

	it('keeps a failed shutdown claim protected in draining state', async () => {
		const exclusiveOwner = exclusiveApi(ACTOR);
		const failing = makeFakeSandbox({ files: { '/workspace/notebook.py': 'import marimo as mo' } });
		failing.instance.destroy = async () => {
			throw new Error('destroy unavailable');
		};
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(failing.instance));
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		const state = await expectOk<EditorState>(await exclusiveOther('GET', editorSessionPath()));
		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-destroy-failure',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
			503,
			'SERVICE_UNAVAILABLE',
		);
		const services = createServices(bucket);
		expect((await services.sessions.getSession(pid, persistent.session_id)).status).toBe(
			'terminating',
		);
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer?.phase).toBe('draining');
		await expectError(await exclusiveOther('POST', sessionsPath()), 409, 'TAKEOVER_IN_PROGRESS');
	});

	it('does not adopt a concurrent normal stop as takeover draining', async () => {
		const exclusiveOwner = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { policy: { editorSandboxSharing: 'exclusive', defaultRole: 'editor' } },
		});
		const takeoverSandbox = makeFakeSandbox();
		const exclusiveOther = createTestApi({
			bucket,
			userId: STRANGER,
			compute: fakeComputeFrom(takeoverSandbox.instance),
			deps: { policy: { editorSandboxSharing: 'exclusive', defaultRole: 'editor' } },
		});
		const persistent = await expectOk<ApiSession>(
			await exclusiveOwner.request('POST', sessionsPath()),
		);
		const state = await expectOk<EditorState>(
			await exclusiveOther.request('GET', editorSessionPath()),
		);
		const normalStopServices = createServices(bucket);
		vi.spyOn(exclusiveOther.deps.services.sessions, 'beginTerminating').mockImplementation(
			async () => {
				const stopped = await normalStopServices.sessions.beginTerminating(
					pid,
					persistent.session_id,
				);
				return { session: stopped.session, transitioned: false };
			},
		);

		await expectError(
			await exclusiveOther.request('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-normal-stop-race',
				expected_holder_session_id: persistent.session_id,
				expected_activity: state.holder!.activity.state,
				acknowledge_disruption: true,
			}),
			409,
			'CONFLICT',
		);

		expect(takeoverSandbox.calls.destroy).toBe(0);
		expect((await normalStopServices.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
	});

	it('requires reconfirmation whenever the displayed activity changes', async () => {
		const exclusiveOwner = exclusiveApi(ACTOR);
		const activitySandbox = makeFakeSandbox();
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(activitySandbox.instance));
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-unknown-change',
				expected_holder_session_id: persistent.session_id,
				expected_activity: 'active',
				acknowledge_disruption: true,
			}),
			409,
			'EDIT_SESSION_CHANGED',
		);
		const services = createServices(bucket);
		expect((await services.sessions.getSession(pid, persistent.session_id)).status).toBe('running');
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();

		activitySandbox.instance.exec = async () => ({ success: true, stdout: '0', stderr: '' });
		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-idle-change',
				expected_holder_session_id: persistent.session_id,
				expected_activity: 'active',
				acknowledge_disruption: true,
			}),
			409,
			'EDIT_SESSION_CHANGED',
		);
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
	});

	it.each(['notebook', 'project'] as const)(
		'rejects takeover after the %s is deleted',
		async (target) => {
			const exclusiveOwner = exclusiveApi(ACTOR);
			const exclusiveOther = exclusiveApi(STRANGER);
			const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
			const services = createServices(bucket);
			if (target === 'notebook') await services.notebooks.deleteNotebook(pid, nid, ACTOR);
			else await services.projects.deleteProject(pid, ACTOR);

			await expectError(
				await exclusiveOther('POST', editorSessionPath('/takeover'), {
					takeover_id: `takeover-deleted-${target}`,
					expected_holder_session_id: persistent.session_id,
					expected_activity: 'unknown',
					acknowledge_disruption: true,
				}),
				404,
				'NOT_FOUND',
			);
		},
	);

	it('cancels takeover when membership is revoked during the activity check', async () => {
		const services = createServices(bucket);
		await services.projects.addMember(pid, { user_id: STRANGER }, 'editor', ACTOR);
		const exclusiveOwner = exclusiveApi(ACTOR);
		const activity = makeFakeSandbox();
		activity.instance.exec = async () => {
			await services.projects.removeMember(pid, STRANGER, ACTOR);
			return {
				success: false,
				stdout: '',
				stderr: '',
				error: { code: 'COMMAND_FAILED' },
			};
		};
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(activity.instance), {
			policy: { defaultRole: undefined },
		});
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));

		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-revoked-member',
				expected_holder_session_id: persistent.session_id,
				expected_activity: 'unknown',
				acknowledge_disruption: true,
			}),
			403,
			'FORBIDDEN',
		);

		expect(activity.calls.destroy).toBe(0);
		expect((await services.sessions.getSession(pid, persistent.session_id)).status).toBe('running');
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
	});

	it('does not drain again when another replica reconciles the sandbox first', async () => {
		const services = createServices(bucket);
		const exclusiveOwner = exclusiveApi(ACTOR);
		const activity = makeFakeSandbox();
		const persistent = await expectOk<ApiSession>(await exclusiveOwner('POST', sessionsPath()));
		activity.instance.exec = async () => {
			await services.sessions.markSandboxReclaimed(
				pid,
				persistent.session_id,
				new Date().toISOString(),
			);
			await services.sessions.markTerminated(pid, persistent.session_id);
			return {
				success: false,
				stdout: '',
				stderr: '',
				error: { code: 'COMMAND_FAILED' },
			};
		};
		const exclusiveOther = exclusiveApi(STRANGER, fakeComputeFrom(activity.instance));

		await expectError(
			await exclusiveOther('POST', editorSessionPath('/takeover'), {
				takeover_id: 'takeover-reconciled',
				expected_holder_session_id: persistent.session_id,
				expected_activity: 'unknown',
				acknowledge_disruption: true,
			}),
			409,
			'CONFLICT',
		);

		expect(activity.calls.destroy).toBe(0);
		expect((await services.sessions.getEditorClaim(pid, nid))?.transfer).toBeUndefined();
	});

	it('injects notebook defaults into an edit session without managed AI', async () => {
		const { instance, calls } = makeFakeSandbox();
		const request = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(instance),
		}).request;

		await expectOk<any>(await request('POST', sessionsPath()));

		const config = calls.writeFiles
			.flat()
			.find((file) => file.path === '/tmp/marimohub-config/marimo/marimo.toml');
		expect(config?.content).toContain('default_width = "medium"');
		expect(config?.content).toContain('default_sql_output = "native"');
		expect(config?.content).toContain('[sharing]');
		expect(config?.content).toContain('html = false');
		expect(config?.content).toContain('wasm = false');
		expect(config?.content).toContain('molab = false');
		expect(config?.content).not.toContain('[ai]');
		expect(config?.content).not.toContain('file_browser');
		expect(calls.setEnvVars).toContainEqual(
			expect.objectContaining({ XDG_CONFIG_HOME: '/tmp/marimohub-config' }),
		);
		// Cache/state redirects are fallbacks — an image defining its own wins.
		expect(calls.setEnvDefaults).toContainEqual({
			MARIMO_SERVER_TRANSPORT: 'sse',
			XDG_CACHE_HOME: '/tmp/marimohub-cache',
			XDG_STATE_HOME: '/tmp/marimohub-state',
		});
	});

	it.each(['edit', 'app'] as const)(
		'carries the notebook identity into a new %s sandbox',
		async (mode) => {
			const title = `Example notebook — Δ measurements / ${'x'.repeat(70)}`;
			await createServices(bucket).notebooks.updateNotebook(pid, nid, { title }, ACTOR);
			const compute = makeFakeCompute();
			const request = createTestApi({ bucket, userId: ACTOR, compute }).request;
			await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode }));
			expect(compute.lastCreateOptions?.notebook).toEqual({
				projectId: pid,
				notebookId: nid,
				title,
			});
		},
	);

	describe('base image resolution', () => {
		function imageApi(compute: ReturnType<typeof makeFakeCompute>, images = ['img-a', 'img-b']) {
			return createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					sandbox: sandboxConfig({ images }),
				},
			}).request;
		}

		it('provisions with the default (first) image when the notebook stores no choice', async () => {
			const compute = makeFakeCompute();
			await expectOk<ApiSession>(await imageApi(compute)('POST', sessionsPath()));
			expect(compute.lastCreateOptions).toMatchObject({ image: 'img-a' });
		});

		it('provisions with the stored image when it is still listed', async () => {
			const services = createServices(bucket);
			await services.notebooks.updateNotebook(pid, nid, { base_image: 'img-b' }, ACTOR);

			const compute = makeFakeCompute();
			await expectOk<ApiSession>(await imageApi(compute)('POST', sessionsPath()));
			expect(compute.lastCreateOptions).toMatchObject({ image: 'img-b' });
		});

		it.each([
			['app', 'img-a', 'img-a'],
			['app', undefined, 'img-b'],
			['app', 'unavailable', 'img-b'],
			['edit', 'img-a', 'img-b'],
		] as const)('launches %s with app override %s using %s', async (mode, appImage, expected) => {
			await createServices(bucket).notebooks.updateNotebook(
				pid,
				nid,
				{ base_image: 'img-b', app_base_image: appImage },
				ACTOR,
			);
			const compute = makeFakeCompute();
			await expectOk<ApiSession>(await imageApi(compute)('POST', sessionsPath(), { mode }));
			expect(compute.lastCreateOptions?.image).toBe(expected);
		});

		it('boots the app image even when a shared editor snapshot exists', async () => {
			const notebooks = createServices(bucket).notebooks;
			await notebooks.updateNotebook(pid, nid, { app_base_image: 'img-b' }, ACTOR);
			await notebooks.setFsSnapshot(pid, nid, {
				snapshot_id: 'shared-snapshot',
				captured_at: new Date().toISOString(),
			});
			const compute = makeFakeSnapshotCompute();
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: { sandbox: sandboxConfig({ images: ['img-a', 'img-b'] }) },
			}).request;
			await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode: 'app' }));
			expect(compute.createFromSnapshot).not.toHaveBeenCalled();
		});

		it.each([
			{
				mode: 'edit',
				base: 'retired-base',
				app: 'retired-app',
				images: ['img-a'],
				expected: 'img-a',
				warnings: ['base_image'],
			},
			{
				mode: 'app',
				base: 'img-b',
				app: 'retired-app',
				images: ['img-a', 'img-b'],
				expected: 'img-b',
				warnings: ['app_base_image'],
			},
			{
				mode: 'app',
				base: 'retired-base',
				app: 'retired-app',
				images: ['img-a'],
				expected: 'img-a',
				warnings: ['app_base_image', 'base_image'],
			},
			{
				mode: 'app',
				base: 'retired-base',
				app: 'retired-app',
				images: [],
				expected: undefined,
				warnings: ['app_base_image', 'base_image'],
			},
			{
				mode: 'app',
				base: 'retired-base',
				app: 'img-b',
				images: ['img-a', 'img-b'],
				expected: 'img-b',
				warnings: [],
			},
			{
				mode: 'app',
				base: undefined,
				app: undefined,
				images: [],
				expected: undefined,
				warnings: [],
			},
		])(
			'logs only unavailable choices used by $mode with base $base, app $app and images $images',
			async ({ mode, base, app, images, expected, warnings }) => {
				await createServices(bucket).notebooks.updateNotebook(
					pid,
					nid,
					{ base_image: base, app_base_image: app },
					ACTOR,
				);
				const log = vi.spyOn(console, 'log').mockImplementation(() => {});
				try {
					const compute = makeFakeCompute();
					await expectOk<ApiSession>(
						await imageApi(compute, images)('POST', sessionsPath(), { mode }),
					);
					expect(compute.lastCreateOptions?.image).toBe(expected);
					const events = log.mock.calls
						.map(([line]) => String(line))
						.filter((line) => line.includes('stored_config_fallback'));
					expect(events.map((line) => JSON.parse(line))).toEqual(
						warnings.map((config) =>
							expect.objectContaining({
								level: 'warn',
								config,
								reason: 'selection_unavailable',
								recovered: true,
								project_id: pid,
								notebook_id: nid,
							}),
						),
					);
					expect(events.join('')).not.toContain('retired-');
				} finally {
					log.mockRestore();
				}
			},
		);

		it('passes no image when the deployment configures none', async () => {
			const compute = makeFakeCompute();
			const req = createTestApi({ bucket, userId: ACTOR, compute }).request;
			await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(compute.lastCreateOptions?.image).toBeUndefined();
		});
	});

	it('passes default profile resources and returns the recorded profile name', async () => {
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: {
				sandbox: sandboxConfig({
					resources: { cpu: 0.5, memoryBytes: 512 * 1024 ** 2, gpu: 'T4' },
					computeProfile: 'small',
				}),
			},
		}).request;

		const data = await expectOk<ApiSession>(await request('POST', sessionsPath()));
		expect(compute.lastCreateOptions?.resources).toEqual({
			cpu: 0.5,
			memoryBytes: 512 * 1024 ** 2,
			gpu: 'T4',
		});
		expect(compute.lastCreateOptions?.computeProfile).toBe('small');
		expect(data.compute_profile).toBe('small');
		expect(data.compute_resources).toEqual({
			cpu: 0.5,
			memory_bytes: 512 * 1024 ** 2,
			gpu: 'T4',
		});
		expect(data.compute_from_snapshot).toBeUndefined();
		const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
		expect(stored.compute_profile).toBe('small');
		expect(stored.compute_resources).toEqual({
			cpu: 0.5,
			memory_bytes: 512 * 1024 ** 2,
			gpu: 'T4',
		});
	});

	it.each([
		{ mode: 'edit', choice: undefined, enabled: false, expected: 'editing' },
		{ mode: 'app', choice: undefined, enabled: false, expected: 'app' },
		{ mode: 'edit', choice: 'app', enabled: true, expected: 'app' },
		{ mode: 'app', choice: 'editing', enabled: true, expected: 'editing' },
		{ mode: 'edit', choice: 'missing', enabled: true, expected: 'editing' },
		{ mode: 'app', choice: 'missing', enabled: true, expected: 'app' },
		{ mode: 'edit', choice: 'app', enabled: false, expected: 'editing' },
		{ mode: 'app', choice: 'editing', enabled: false, expected: 'app' },
	])(
		'selects $expected for $mode with override $choice (enabled=$enabled)',
		async ({ mode, choice, enabled, expected }) => {
			await createServices(bucket).notebooks.updateNotebook(
				pid,
				nid,
				{
					compute_profile: mode === 'edit' ? (choice ?? null) : 'editing',
					app_compute_profile: mode === 'app' ? (choice ?? null) : 'editing',
				},
				ACTOR,
			);
			const compute = makeFakeCompute();
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					sandbox: sandboxConfig({
						computeProfiles: [
							{ name: 'editing', resources: { cpu: 2, memoryBytes: 4 * 1024 ** 3 } },
							{ name: 'app', resources: { cpu: 1, memoryBytes: 2 * 1024 ** 3 } },
						],
						appComputeProfiles: [
							{ name: 'app', resources: { cpu: 1, memoryBytes: 2 * 1024 ** 3 } },
							{ name: 'editing', resources: { cpu: 2, memoryBytes: 4 * 1024 ** 3 } },
						],
						computeProfileOverride: enabled ? 'editors' : 'none',
					}),
				},
			}).request;
			const data = await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode }));
			expect(data.compute_profile).toBe(expected);
			expect(compute.lastCreateOptions?.resources).toEqual({
				cpu: expected === 'editing' ? 2 : 1,
				memoryBytes: (expected === 'editing' ? 4 : 2) * 1024 ** 3,
			});
		},
	);

	it.each([
		{ separate: false, appChoice: undefined, expected: 'large', cpu: 8 },
		{ separate: false, appChoice: 'small', expected: 'small', cpu: 1 },
		{ separate: true, appChoice: undefined, expected: 'small', cpu: 2 },
		{ separate: true, appChoice: 'large', expected: 'small', cpu: 2 },
		{ separate: true, appChoice: 'app-large', expected: 'app-large', cpu: 4 },
	])(
		'resolves app profile $appChoice with separate list=$separate',
		async ({ separate, appChoice, expected, cpu }) => {
			await createServices(bucket).notebooks.updateNotebook(
				pid,
				nid,
				{ compute_profile: 'large', app_compute_profile: appChoice },
				ACTOR,
			);
			const compute = makeFakeCompute();
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					sandbox: sandboxConfig({
						computeProfiles: [
							{ name: 'small', resources: { cpu: 1 } },
							{ name: 'large', resources: { cpu: 8 } },
						],
						appComputeProfiles: separate
							? [
									{ name: 'small', resources: { cpu: 2 } },
									{ name: 'app-large', resources: { cpu: 4 } },
								]
							: undefined,
						computeProfileOverride: 'editors',
					}),
				},
			}).request;
			const data = await expectOk<ApiSession>(
				await request('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(data.compute_profile).toBe(expected);
			expect(compute.lastCreateOptions?.resources).toEqual({ cpu });
		},
	);

	it('provisions an editor session with the notebook compute profile override', async () => {
		await createServices(bucket).notebooks.updateNotebook(
			pid,
			nid,
			{ compute_profile: 'large' },
			ACTOR,
		);
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: {
				sandbox: sandboxConfig({
					computeProfiles: [
						{ name: 'small', resources: { cpu: 1 } },
						{ name: 'large', resources: { cpu: 8, memoryBytes: 16 * 1024 ** 3 } },
					],
					computeProfileOverride: 'editors',
				}),
			},
		}).request;

		const data = await expectOk<ApiSession>(await request('POST', sessionsPath()));
		expect(data.compute_profile).toBe('large');
		expect(compute.lastCreateOptions?.resources).toEqual({
			cpu: 8,
			memoryBytes: 16 * 1024 ** 3,
		});
	});

	it('retries once with Default without changing the notebook profile', async () => {
		const services = createServices(bucket);
		await services.notebooks.updateNotebook(pid, nid, { compute_profile: 'large' }, ACTOR);
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: {
				sandbox: sandboxConfig({
					computeProfiles: [
						{ name: 'small', resources: { cpu: 1 } },
						{ name: 'large', resources: { cpu: 8 } },
					],
					computeProfileOverride: 'editors',
				}),
			},
		}).request;

		const data = await expectOk<ApiSession>(
			await request('POST', sessionsPath(), { compute_profile: 'default' }),
		);
		expect(data.compute_profile).toBe('small');
		expect(compute.lastCreateOptions?.resources).toEqual({ cpu: 1 });
		expect((await services.notebooks.getNotebook(pid, nid)).meta.compute_profile).toBe('large');
	});

	it('does not let a shared-app request bypass the notebook profile with Default', async () => {
		const services = createServices(bucket);
		await services.notebooks.updateNotebook(pid, nid, { compute_profile: 'large' }, ACTOR);
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: {
				sandbox: sandboxConfig({
					computeProfiles: [
						{ name: 'small', resources: { cpu: 1 } },
						{ name: 'large', resources: { cpu: 8 } },
					],
					computeProfileOverride: 'editors',
				}),
			},
		}).request;

		const data = await expectOk<ApiSession>(
			await request('POST', sessionsPath(), {
				mode: 'app',
				compute_profile: 'default',
			}),
		);
		expect(data.compute_profile).toBe('large');
		expect(compute.lastCreateOptions?.resources).toEqual({ cpu: 8 });
	});

	it.each([false, true])(
		'restores the snapshot captured while retiring a dead editor (previous snapshot: %s)',
		async (previousSnapshot) => {
			const services = createServices(bucket);
			if (previousSnapshot) {
				await services.notebooks.setFsSnapshot(pid, nid, {
					snapshot_id: 'snap-old',
					captured_at: new Date().toISOString(),
				});
			}
			const compute = makeFakeSnapshotCompute();
			compute.captureSnapshot.mockResolvedValue({ snapshotId: 'snap-retired' });
			const api = createTestApi({
				bucket,
				compute,
				deps: { kernelProbe: async () => 'dead' },
			});
			const first = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			compute.createFromSnapshot.mockClear();

			const replacement = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			const stored = await services.sessions.getSession(pid, replacement.session_id);

			expect(replacement.session_id).not.toBe(first.session_id);
			expect(replacement.compute_from_snapshot).toBe(true);
			expect(compute.createFromSnapshot).toHaveBeenCalledExactlyOnceWith(
				stored.sandbox_id,
				'snap-retired',
				expect.anything(),
			);
		},
	);

	it.each([
		{
			profile: 'small',
			record: { cpu: 1, memory_bytes: 2 * 1024 ** 3 },
			resources: { cpu: 1, memoryBytes: 2 * 1024 ** 3 },
		},
		{ profile: undefined, record: undefined, resources: undefined },
	])(
		'restores a snapshot with captured profile $profile',
		async ({ profile, record, resources }) => {
			const services = createServices(bucket);
			await services.notebooks.updateNotebook(pid, nid, { compute_profile: 'large' }, ACTOR);
			await services.notebooks.setFsSnapshot(pid, nid, {
				snapshot_id: 'snap-old',
				captured_at: '2026-07-01T00:00:00.000Z',
				compute_profile: profile,
				compute_resources: record,
			});
			const compute = makeFakeSnapshotCompute();
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					sandbox: sandboxConfig({
						computeProfiles: [
							{ name: 'small', resources: { cpu: 2, memoryBytes: 4 * 1024 ** 3 } },
							{ name: 'large', resources: { cpu: 8 } },
						],
						computeProfileOverride: 'editors',
					}),
				},
			}).request;

			const data = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			expect(compute.createFromSnapshot).toHaveBeenCalledExactlyOnceWith(
				expect.any(String),
				'snap-old',
				expect.objectContaining({
					notebook: { projectId: pid, notebookId: nid, title: 'NB' },
				}),
			);
			const options = compute.createFromSnapshot.mock.calls[0][2];
			expect(options?.computeProfile).toBe(profile);
			expect(options?.resources).toEqual(resources);
			expect(data.compute_profile).toBe(profile);
			expect(data.compute_resources).toEqual(record);
			expect(data.compute_from_snapshot).toBe(true);
		},
	);

	it('falls back when a stored compute profile is no longer configured', async () => {
		await createServices(bucket).notebooks.updateNotebook(
			pid,
			nid,
			{ compute_profile: 'removed' },
			ACTOR,
		);
		const compute = makeFakeCompute();
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		try {
			const request = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				deps: {
					sandbox: sandboxConfig({
						computeProfiles: [{ name: 'small', resources: { cpu: 1 } }],
						computeProfileOverride: 'editors',
					}),
				},
			}).request;

			const data = await expectOk<ApiSession>(await request('POST', sessionsPath()));
			expect(data.compute_profile).toBe('small');
			expect(compute.lastCreateOptions?.resources).toEqual({ cpu: 1 });
			const line = log.mock.calls.find((call) =>
				String(call[0]).includes('stored_config_fallback'),
			)?.[0] as string;
			expect(JSON.parse(line)).toMatchObject({
				level: 'warn',
				config: 'compute_profile',
				reason: 'selection_unavailable',
				recovered: true,
			});
			expect(line).not.toContain('removed');
		} finally {
			log.mockRestore();
		}
	});

	it('forces a viewer ephemeral edit session onto the default compute profile', async () => {
		await createServices(bucket).notebooks.updateNotebook(
			pid,
			nid,
			{ compute_profile: 'large' },
			ACTOR,
		);
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: STRANGER,
			compute,
			deps: {
				sandbox: sandboxConfig({
					computeProfiles: [
						{ name: 'small', resources: { cpu: 1 } },
						{ name: 'large', resources: { cpu: 8 } },
					],
					computeProfileOverride: 'editors',
				}),
				policy: { defaultRole: 'viewer', viewerMode: 'ephemeral-sandbox' },
			},
		}).request;

		const data = await expectOk<ApiSession>(await request('POST', sessionsPath()));
		expect(data.compute_profile).toBe('small');
		expect(compute.lastCreateOptions?.resources).toEqual({ cpu: 1 });
	});

	it('provisions a viewer-started shared app with the notebook compute profile', async () => {
		await createServices(bucket).notebooks.updateNotebook(
			pid,
			nid,
			{ compute_profile: 'large' },
			ACTOR,
		);
		const compute = makeFakeCompute();
		const request = createTestApi({
			bucket,
			userId: STRANGER,
			compute,
			deps: {
				sandbox: sandboxConfig({
					computeProfiles: [
						{ name: 'small', resources: { cpu: 1 } },
						{ name: 'large', resources: { cpu: 8, memoryBytes: 16 * 1024 ** 3 } },
					],
					computeProfileOverride: 'editors',
				}),
				policy: { defaultRole: 'viewer', viewerMode: 'applications' },
			},
		}).request;

		// The shared app is the notebook's app: it must run the author's profile even
		// though a viewer started it (unlike a viewer's own ephemeral edit kernel).
		const data = await expectOk<ApiSession>(await request('POST', sessionsPath(), { mode: 'app' }));
		expect(data.compute_profile).toBe('large');
		expect(compute.lastCreateOptions?.resources).toEqual({
			cpu: 8,
			memoryBytes: 16 * 1024 ** 3,
		});
	});

	it('POST /sessions stamps expires_at from the session lifetime when configured', async () => {
		const compute = makeFakeCompute();
		const withLifetime = createTestApi({
			bucket,
			userId: ACTOR,
			compute,
			deps: {
				sandbox: {
					bucket: { name: 'test', endpoint: '' },
					hostname: 'localhost',
					workdir: '/workspace',
					persistWorkspace: 'source',
					sessionLifetime: {
						maxLifetimeMs: Millis.hours(4),
						idleTimeoutMsByMode: { edit: Millis.minutes(30), app: Millis.hours(2) },
						snapshotIntervalMs: Millis.minutes(2),
						extensionMs: Millis.minutes(30),
						connectionAware: true,
						sweepIntervalMs: Millis.seconds(60),
					},
				},
			},
		}).request;

		const before = Date.now();
		const data = await expectOk<ApiSession>(await withLifetime('POST', sessionsPath()));
		// Internal field: not in the response, but stamped on the stored record.
		expect(data.expires_at).toBeUndefined();
		const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
		const expiresAt = Date.parse(stored.expires_at!);
		expect(expiresAt).toBeGreaterThanOrEqual(before + 4 * 60 * 60 * 1000);
		expect(expiresAt).toBeLessThan(before + 5 * 60 * 60 * 1000);
		expect(compute.lastCreateOptions?.sessionIdleTimeoutMs).toBe(Millis.minutes(30));

		await expectOk<ApiSession>(await withLifetime('POST', sessionsPath(), { mode: 'app' }));
		expect(compute.lastCreateOptions?.sessionIdleTimeoutMs).toBe(Millis.hours(2));
	});

	it('POST /sessions leaves expires_at unset without a session lifetime (library wiring)', async () => {
		const sid = (await startSession()) as SessionId;
		const stored = await createServices(bucket).sessions.getSession(pid, sid);
		expect(stored.expires_at).toBeUndefined();
	});

	it('persists the entitlement JWT expiry as a separate non-extendable authorization deadline', async () => {
		const authorizationExpiresAt = new Date(Date.now() + Millis.minutes(30)).toISOString();
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: authorizationExpiresAt,
					}),
				},
				sandbox: sandboxConfig({
					sessionLifetime: {
						maxLifetimeMs: Millis.hours(4),
						idleTimeoutMsByMode: { edit: Millis.minutes(30), app: Millis.hours(2) },
						snapshotIntervalMs: Millis.minutes(2),
						extensionMs: Millis.minutes(30),
						connectionAware: true,
						sweepIntervalMs: Millis.seconds(60),
					},
				}),
			},
		}).request;

		const data = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));
		const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);

		expect(stored.authorization_expires_at).toBe(authorizationExpiresAt);
		expect(Date.parse(stored.expires_at!)).toBeGreaterThan(Date.parse(authorizationExpiresAt));
	});

	it.each([undefined, new Date(Date.now() + Millis.minutes(30)).toISOString()])(
		'bounds group-only credentials by expiry: %s',
		async (expiry) => {
			const groupOwner = createTestApi({
				bucket,
				compute: makeFakeCompute(),
				deps: {
					authenticator: {
						authenticate: async () => ({
							id: ACTOR,
							email: `${ACTOR}@example.com`,
							credential: { kind: 'sso' },
							groups: ['team-a'],
							...(expiry ? { entitlementsExpiresAt: expiry } : {}),
						}),
					},
				},
			}).request;
			const response = await groupOwner('POST', sessionsPath());
			if (!expiry) {
				const error = await expectError(response, 403, 'FORBIDDEN');
				expect(error.message).toContain('no credential expiry');
			} else {
				const data = await expectOk<ApiSession>(response);
				const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
				expect(stored.authorization_expires_at).toBe(expiry);
			}
		},
	);

	it('fails closed when an entitlement-bearing authenticator omits its credential expiry', async () => {
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
					}),
				},
			},
		}).request;

		await expectError(await groupEditor('POST', sessionsPath()), 403, 'FORBIDDEN');
		expect(
			(await createServices(bucket).sessions.listSessions()).filter(
				(session) => session.user_id === STRANGER,
			),
		).toHaveLength(0);
	});

	it.each([
		['malformed', 'not-a-timestamp'],
		['expired', new Date(Date.now() - Millis.minutes(1)).toISOString()],
	])('fails closed when an entitlement credential expiry is %s', async (_label, expiry) => {
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: expiry,
					}),
				},
			},
		}).request;

		const error = await expectError(await groupEditor('POST', sessionsPath()), 403, 'FORBIDDEN');
		expect(error.message).toBe('Group authorization has expired; sign in again');
		expect(
			(await createServices(bucket).sessions.listSessions()).filter(
				(session) => session.user_id === STRANGER,
			),
		).toHaveLength(0);
	});

	it('destroys the sandbox when group authorization expires during provisioning', async () => {
		const now = Date.parse('2026-08-04T12:00:00.000Z');
		const deadline = now + Millis.minutes(1);
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
		const { instance, calls } = makeFakeSandbox();
		const exposePort = instance.exposePort.bind(instance);
		instance.exposePort = async (...args) => {
			const exposed = await exposePort(...args);
			nowSpy.mockReturnValue(deadline);
			return exposed;
		};
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: fakeComputeFrom(instance),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: new Date(deadline).toISOString(),
					}),
				},
			},
		}).request;

		try {
			const error = await expectError(await groupEditor('POST', sessionsPath()), 403, 'FORBIDDEN');
			expect(error.message).toBe('Group authorization expired while starting the session');
			expect(calls.destroy).toBe(1);
			const [failed] = (await createServices(bucket).sessions.listSessions()).filter(
				(session) => session.user_id === STRANGER,
			);
			expect(failed).toMatchObject({
				status: 'failed',
				authorization_expires_at: new Date(deadline).toISOString(),
				error: {
					code: 'FORBIDDEN',
					message: 'Group authorization expired while starting the session',
				},
			});
		} finally {
			nowSpy.mockRestore();
		}
	});

	it('destroys a failed start only after its context write settles', async () => {
		const now = Date.parse('2026-08-04T12:00:00.000Z');
		const deadline = now + Millis.minutes(1);
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
		const { instance } = makeFakeSandbox();
		const events: string[] = [];
		const exposePort = instance.exposePort.bind(instance);
		instance.exposePort = async (...args) => {
			const exposed = await exposePort(...args);
			nowSpy.mockReturnValue(deadline);
			return exposed;
		};
		const publishing = Promise.withResolvers<void>();
		const published = Promise.withResolvers<void>();
		const exec = instance.exec.bind(instance);
		vi.spyOn(instance, 'exec').mockImplementation(async (...args) => {
			if (!isSandboxContextCommand(args[0])) return exec(...args);
			events.push('context_started');
			publishing.resolve();
			await published.promise;
			events.push('context_settled');
			throw new Error('transport unavailable');
		});
		const destroy = instance.destroy.bind(instance);
		instance.destroy = async () => {
			events.push('destroy');
			return destroy();
		};
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: fakeComputeFrom(instance),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: new Date(deadline).toISOString(),
					}),
				},
			},
		}).request;

		try {
			const pending = Promise.resolve(groupEditor('POST', sessionsPath()));
			await publishing.promise;
			// Give the failed saga time to reach its sandbox compensation.
			for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
			expect(events).toEqual(['context_started']);
			published.resolve();
			await expectError(await pending, 403, 'FORBIDDEN');
			expect(events).toEqual(['context_started', 'context_settled', 'destroy']);
		} finally {
			published.resolve();
			nowSpy.mockRestore();
		}
	});

	it('POST /sessions as a non-member returns 403', async () => {
		await expectError(await stranger('POST', sessionsPath()), 403, 'FORBIDDEN');
	});

	it("a non-member super admin can start, heartbeat, and stop another user's session", async () => {
		const god = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: { policy: { superAdmins: [STRANGER] } },
		}).request;

		const sid = await startSession(); // started by ACTOR
		const session = await expectOk<ApiSession>(await god('GET', sessionsPath(`/${sid}`)));
		expect(session.can).toEqual({
			attach: true,
			stop: true,
			surfaces: { vscode: true, opencode: true },
		});
		await expectOk(await god('POST', sessionsPath(`/${sid}/heartbeat`)));
		await expectOk(await god('DELETE', sessionsPath(`/${sid}`)), 202);
	});

	it("a manager can stop another user's exclusive session without attaching", async () => {
		await createServices(bucket).projects.addMember(pid, { user_id: MANAGER }, 'manager', ACTOR);
		const ownerExclusive = exclusiveApi(ACTOR);
		const manager = exclusiveApi(MANAGER);
		const session = await expectOk<ApiSession>(await ownerExclusive('POST', sessionsPath()));

		const visible = await expectOk<ApiSession>(
			await manager('GET', sessionsPath(`/${session.session_id}`)),
		);
		expect(visible.can).toEqual({
			attach: false,
			stop: true,
			surfaces: { vscode: false, opencode: false },
		});
		await expectOk(await manager('DELETE', sessionsPath(`/${session.session_id}`)), 202);
	});

	it('derives session capabilities from the PAT action grant', async () => {
		const sid = await startSession();
		const scoped = createTestApi({
			bucket,
			deps: {
				authenticator: {
					authenticate: async () => ({
						id: ACTOR,
						email: `${ACTOR}@example.com`,
						credential: {
							kind: 'personal-access-token',
							grant: {
								actions: ['project.read', 'session.attach'],
								projects: [pid],
							},
						},
					}),
				},
			},
		}).request;

		const session = await expectOk<ApiSession>(await scoped('GET', sessionsPath(`/${sid}`)));
		expect(session.can).toEqual({
			attach: true,
			stop: false,
			surfaces: { vscode: false, opencode: false },
		});
		await expectOk(await scoped('POST', sessionsPath(`/${sid}/heartbeat`)));
		await expectError(await scoped('DELETE', sessionsPath(`/${sid}`)), 403, 'FORBIDDEN');
	});

	it('super admins do not bypass the per-user session cap', async () => {
		const god = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: { policy: { superAdmins: [STRANGER], maxConcurrentSessionsPerUser: 1 } },
		}).request;
		await expectOk(await god('POST', sessionsPath()));
		const second = await createServices(bucket).notebooks.createNotebook(
			pid,
			{ title: 'NB2', description: 'd', code: 'import marimo as mo' },
			ACTOR,
		);
		await expectError(await god('POST', `/projects/${pid}/notebooks/${second.id}/sessions`), 429);
	});

	it('a super admin starts a real persisted session, never an ephemeral one', async () => {
		// Even under a viewer default with ephemeral-sandbox mode — which would
		// stamp a plain viewer's session `ephemeral` — the super admin resolves to
		// `admin`, so their session persists (edits are written back on teardown).
		const god = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				policy: {
					superAdmins: [STRANGER],
					defaultRole: 'viewer',
					viewerMode: 'ephemeral-sandbox',
				},
			},
		}).request;
		const data = await expectOk<ApiSession>(await god('POST', sessionsPath()));
		expect(data.status).toBe('running');
		expect(data.ephemeral).toBeUndefined();
		const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
		expect(stored.ephemeral).toBeFalsy();
	});

	it('DELETE /sessions/{sid} as a non-member returns 404 (no IDOR, no existence oracle)', async () => {
		// 404, not 403: a hidden project's session ids must be indistinguishable
		// from nonexistent ones (matches getSession).
		const sid = await startSession();
		await expectError(await stranger('DELETE', sessionsPath(`/${sid}`)), 404, 'NOT_FOUND');

		// The session must still be terminable by the owner — the denial did not act.
		await expectOk(await owner('DELETE', sessionsPath(`/${sid}`)), 202);
	});

	it('DELETE /sessions/{sid} for a session in a different notebook/project returns 404 (scoping fix)', async () => {
		// A session that lives under a DIFFERENT project/notebook than the URL path.
		const otherServices = createServices(bucket);
		const foreignPid = createProjectId();
		const foreign = await otherServices.sessions.createSession({
			notebook_id: createNotebookId(),
			project_id: foreignPid,
			user_id: ACTOR,
		});

		// Owner of the path's project asks to delete it via the path's pid/nid.
		await expectError(
			await owner('DELETE', sessionsPath(`/${foreign.session_id}`)),
			404,
			'NOT_FOUND',
		);

		// The cross-scope session was NOT terminated (still loadable as starting).
		const stillThere = await otherServices.sessions.getSession(foreignPid, foreign.session_id);
		expect(stillThere.status).toBe('starting');
	});

	it('GET /sessions/{sid} 404s for a session under a DIFFERENT notebook in the same project', async () => {
		// A second notebook in the SAME project, with its own session.
		const otherNb = await createServices(bucket).notebooks.createNotebook(
			pid,
			{ title: 'NB2', description: 'd', code: 'import marimo as mo' },
			ACTOR,
		);
		const otherSession = await createServices(bucket).sessions.createSession({
			notebook_id: otherNb.id,
			project_id: pid,
			user_id: ACTOR,
		});

		// Fetch it through the FIRST notebook's path — project-scoped lookup finds it,
		// but the notebook_id mismatch must keep it out of scope (404).
		await expectError(
			await owner('GET', sessionsPath(`/${otherSession.session_id}`)),
			404,
			'NOT_FOUND',
		);
	});

	it('POST /sessions/{sid}/heartbeat 404s for a session under a DIFFERENT notebook', async () => {
		const otherNb = await createServices(bucket).notebooks.createNotebook(
			pid,
			{ title: 'NB2', description: 'd', code: 'import marimo as mo' },
			ACTOR,
		);
		const otherSession = await createServices(bucket).sessions.createSession({
			notebook_id: otherNb.id,
			project_id: pid,
			user_id: ACTOR,
		});

		await expectError(
			await owner('POST', sessionsPath(`/${otherSession.session_id}/heartbeat`)),
			404,
			'NOT_FOUND',
		);
	});

	it('POST /sessions/{sid}/heartbeat as a non-member returns 404 (no existence oracle)', async () => {
		const sid = await startSession();
		await expectError(await stranger('POST', sessionsPath(`/${sid}/heartbeat`)), 404, 'NOT_FOUND');
	});

	it.each(['project', 'notebook'] as const)(
		'shows %s edits, fresh save preconditions, and deletion immediately across replicas with warm session caches',
		async (resource) => {
			const reader = createTestApi({ bucket, compute: makeFakeCompute() });
			const writer = createTestApi({ bucket, compute: reader.deps.compute });
			const session = await expectOk<ApiSession>(await reader.request('POST', sessionsPath()));
			await expectOk(
				await reader.request('POST', sessionsPath(`/${session.session_id}/heartbeat`)),
			);
			const path =
				resource === 'project' ? `/projects/${pid}` : `/projects/${pid}/notebooks/${nid}`;
			const listPath = resource === 'project' ? '/projects' : `/projects/${pid}/notebooks`;
			const id = resource === 'project' ? pid : nid;
			const edit =
				resource === 'project'
					? { name: 'Renamed', tags: ['updated'] }
					: { title: 'Renamed', tags: ['updated'] };
			const before = await reader.request('GET', path);
			const oldEtag = before.headers.get('ETag')!;
			await expectOk(before);
			await expectOk(await writer.request('PATCH', path, edit));
			const after = await reader.request('GET', path);
			const newEtag = after.headers.get('ETag')!;
			expect(newEtag).not.toBe(oldEtag);
			expect(await expectOk(after)).toMatchObject(resource === 'project' ? edit : { meta: edit });
			expect(await expectPage(await reader.request('GET', listPath))).toContainEqual(
				expect.objectContaining({ id, ...edit }),
			);
			await expectError(
				await reader.request('PATCH', path, { description: 'Next edit' }, { 'If-Match': oldEtag }),
				412,
				'PRECONDITION_FAILED',
			);
			await expectOk(
				await reader.request('PATCH', path, { description: 'Next edit' }, { 'If-Match': newEtag }),
			);
			await expectOk(await writer.request('DELETE', path));
			await expectError(await reader.request('GET', path), 404, 'NOT_FOUND');
			expect(await expectPage(await reader.request('GET', listPath))).not.toContainEqual(
				expect.objectContaining({ id }),
			);
		},
	);

	it('reuses project metadata across heartbeats', async () => {
		const sid = await startSession();
		const recording = new RecordingBucket(bucket);
		const get = vi.spyOn(recording, 'get');
		const api = createTestApi({
			bucket,
			deps: { bucket: recording, services: createServices(recording) },
		});
		await expectOk(await api.request('POST', sessionsPath(`/${sid}/heartbeat`)));
		await expectOk(await api.request('POST', sessionsPath(`/${sid}/heartbeat`)));
		expect(recording.calls.get.filter((key) => key === paths.project(pid).meta)).toHaveLength(2);
		expect(get).toHaveBeenCalledWith(paths.project(pid).meta, { ifNoneMatch: expect.any(String) });
	});

	it.each(['local', 'replica'] as const)(
		'rejects the next heartbeat after %s membership revocation',
		async (writer) => {
			const api = createTestApi({ bucket, userId: STRANGER, compute: makeFakeCompute() });
			await api.deps.services.projects.addMember(pid, { user_id: STRANGER }, 'editor', ACTOR);
			const session = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			const heartbeat = sessionsPath(`/${session.session_id}/heartbeat`);
			await expectOk(await api.request('POST', heartbeat));
			await (writer === 'local' ? api.deps.services : createServices(bucket)).projects.removeMember(
				pid,
				STRANGER,
				ACTOR,
			);
			await expectError(await api.request('POST', heartbeat), 404, 'NOT_FOUND');
			await (writer === 'local' ? api.deps.services : createServices(bucket)).projects.addMember(
				pid,
				{ user_id: STRANGER },
				'editor',
				ACTOR,
			);
			await expectOk(await api.request('POST', heartbeat));
		},
	);

	it('POST /sessions/{sid}/heartbeat happy path as the owner returns 200', async () => {
		const sid = await startSession();
		const data = await expectOk<ApiSession>(await owner('POST', sessionsPath(`/${sid}/heartbeat`)));
		expect(data.session_id).toBe(sid);
		expect(data.status).toBe('running');
	});

	it.each([
		{ wait: false, teardownInline: false },
		{ wait: true, teardownInline: false },
		{ wait: false, teardownInline: true },
	])(
		'DELETE honors completion policy $wait / inline=$teardownInline',
		async ({ wait, teardownInline }) => {
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const tasks: Promise<unknown>[] = [];
			const { instance } = makeFakeSandbox();
			vi.spyOn(instance, 'destroy').mockImplementation(async () => {
				entered.resolve();
				await gate.promise;
			});
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: {
					backgroundWork: {
						defer: (_label, task) => {
							tasks.push(task());
						},
					},
					teardownInline,
				},
			});
			const started = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			let responded = false;
			const response = Promise.resolve(
				api.request('DELETE', sessionsPath(`/${started.session_id}${wait ? '?wait=true' : ''}`)),
			).then((res) => {
				responded = true;
				return res;
			});
			await entered.promise;
			if (!wait && !teardownInline) await expectOk((await response).clone(), 202);
			else expect(responded).toBe(false);
			const stopping = await api.deps.services.sessions.getSession(pid, started.session_id);
			expect(stopping.status).toBe('terminating');
			expect(stopping.sandbox_reclaimed_at).toBeUndefined();
			expect(await api.deps.services.sessions.ownsEditorClaim(stopping)).toBe(true);
			gate.resolve();
			await expectOk(await response, wait ? 200 : 202);
			await Promise.all(tasks);
			const stopped = await api.deps.services.sessions.getSession(pid, started.session_id);
			expect(stopped.status).toBe('terminated');
			expect(stopped.sandbox_reclaimed_at).toBeDefined();
			expect(await api.deps.services.sessions.ownsEditorClaim(stopped)).toBe(false);
		},
	);

	it.each([
		{ teardownInline: false, wait: false },
		{ teardownInline: true, wait: false },
		{ teardownInline: true, wait: true },
	])(
		'isolates committed stop failures except explicit wait: %j',
		async ({ teardownInline, wait }) => {
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const defer = vi.fn();
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: makeFakeCompute(),
				deps: { metrics, teardownInline, ...(teardownInline ? { backgroundWork: { defer } } : {}) },
			});
			const started = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			defer.mockClear();
			const release = vi
				.spyOn(api.deps.services.sessions, 'releaseEditorFor')
				.mockRejectedValueOnce(new Error('storage unavailable'));
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				const response = await api.request(
					'DELETE',
					sessionsPath(`/${started.session_id}${wait ? '?wait=true' : ''}`),
				);
				if (wait) await expectOk(response);
				else {
					await expectOk(response, 202);
				}
				expect(release).toHaveBeenCalledOnce();
				expect(defer).not.toHaveBeenCalled();
				const session = await api.deps.services.sessions.getSession(pid, started.session_id);
				expect(session.status).toBe('terminated');
				expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(
					started.session_id,
				);
			} finally {
				release.mockRestore();
				log.mockRestore();
			}
		},
	);

	it('runs teardown once when two deferred stops race', async () => {
		const background = queuedBackgroundWork();
		const { instance } = makeFakeSandbox();
		const destroy = vi.spyOn(instance, 'destroy');
		try {
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: {
					backgroundWork: background.work,
				},
			});
			const started = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			await background.runAll();
			const replies = await Promise.all(
				[1, 2].map(async () => api.request('DELETE', sessionsPath(`/${started.session_id}`))),
			);
			for (const reply of replies) await expectOk(reply, 202);
			expect((await api.deps.services.sessions.getSession(pid, started.session_id)).status).toBe(
				'terminating',
			);
			expect(destroy).not.toHaveBeenCalled();
			await expectOk(await api.request('DELETE', sessionsPath(`/${started.session_id}?wait=true`)));
			await background.runAll();
			expect(destroy).toHaveBeenCalledOnce();
			expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
		} finally {
			destroy.mockRestore();
		}
	});

	it('retains the editor claim after a deferred destroy fails and releases it only after retry', async () => {
		const background = queuedBackgroundWork();
		const { instance } = makeFakeSandbox();
		const destroy = vi
			.spyOn(instance, 'destroy')
			.mockRejectedValueOnce(new Error('provider unavailable'));
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: {
					backgroundWork: background.work,
				},
			});
			const started = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			await background.runAll();
			await expectOk(await api.request('DELETE', sessionsPath(`/${started.session_id}`)), 202);
			await background.runAll();
			const { sessions } = api.deps.services;
			const failed = await sessions.getSession(pid, started.session_id);
			expect(failed.status).toBe('terminating');
			expect(failed.sandbox_reclaimed_at).toBeUndefined();
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBe(started.session_id);
			expect(destroy).toHaveBeenCalledOnce();
			await expectOk(await api.request('DELETE', sessionsPath(`/${started.session_id}?wait=true`)));
			expect(destroy).toHaveBeenCalledTimes(2);
			expect(
				(await sessions.getSession(pid, started.session_id)).sandbox_reclaimed_at,
			).toBeDefined();
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
		} finally {
			destroy.mockRestore();
			log.mockRestore();
		}
	});

	it('skips thumbnail capture when wait=true reclaims an expired editor', async () => {
		const compute = makeFakeCompute({ files: { '/workspace/notebook.py': 'import marimo as mo' } });
		const api = createTestApi({ bucket, userId: ACTOR, compute });
		const stale = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			status: 'expired',
			sandbox_id: createSandboxId(),
			sandbox_url: 'https://kernel.example',
			started_at: new Date(Date.now() - Millis.hours(1)).toISOString(),
		});
		await bucket.put(paths.session(pid, stale.session_id), JSON.stringify(stale));
		await api.deps.services.sessions.claimEditor(pid, nid, stale.session_id, 'shared');
		const capture = vi.spyOn(SandboxProvisioner.prototype, 'captureSessionResult');
		const prepare = vi.spyOn(api.deps.services.notebooks.thumbnails, 'prepare');
		try {
			await expectOk(await api.request('DELETE', sessionsPath(`/${stale.session_id}?wait=true`)));
			expect(capture).toHaveBeenCalledOnce();
			expect(prepare).not.toHaveBeenCalled();
		} finally {
			capture.mockRestore();
			prepare.mockRestore();
		}
	});

	it('returns pending while another worker owns the durable stop lease', async () => {
		const sid = await startSession();
		const sessions = createServices(bucket).sessions;
		const request = await sessions.requestStop(pid, sid as SessionId);
		await sessions.claimStop(request, crypto.randomUUID());
		await expectOk(await owner('DELETE', sessionsPath(`/${sid}?wait=true`)), 202);
	});

	it.each([true, false])(
		'skips thumbnail rendering on start and restart (deferred=%s)',
		async (deferred) => {
			const background = queuedBackgroundWork();
			const { instance, calls } = makeFakeSandbox({
				files: {
					'/workspace/notebook.py': 'import marimo as mo # saved',
					'/workspace/__marimo__/notebook.html': '<html>saved output</html>',
				},
			});
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: {
					backgroundWork: deferred ? background.work : undefined,
				},
			});
			const prepare = vi.spyOn(api.deps.services.notebooks.thumbnails, 'prepare');
			const claim = vi.spyOn(api.deps.services.notebooks.thumbnails, 'claimAttempt');
			const first = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			await background.runAll();
			expect(prepare).not.toHaveBeenCalled();
			await expectOk(await api.request('DELETE', sessionsPath(`/${first.session_id}?wait=true`)));
			expect(prepare).not.toHaveBeenCalled();
			expect(await api.deps.services.notebooks.getNotebookContent(pid, nid)).toBe(
				'import marimo as mo # saved',
			);
			const replacement = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			expect(replacement.status).toBe('running');
			expect(prepare).not.toHaveBeenCalled();
			await background.runAll();
			expect(prepare).not.toHaveBeenCalled();
			expect(claim).not.toHaveBeenCalled();
			expect(calls.exec.some((command) => command.includes('playwright'))).toBe(false);
		},
	);

	it('DELETE /sessions/{sid} happy path as the owner returns 202', async () => {
		const sid = await startSession();
		await expectOk(await owner('DELETE', sessionsPath(`/${sid}`)), 202);
	});

	it('DELETE /sessions/{sid} cuts a version from the sandbox edits and captures snapshots', async () => {
		const MOUNT = '/workspace';
		// A compute whose sandbox reports the session's edited files + marimo artifacts.
		const editing = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute({
				files: {
					[`${MOUNT}/notebook.py`]: 'import marimo as mo  # edited in kernel',
					[`${MOUNT}/__marimo__/notebook.html`]: '<html>rendered</html>',
					[`${MOUNT}/__marimo__/session/notebook.py.json`]: '{"version":"1"}',
				},
			}),
		}).request;

		const start = await expectOk<ApiSession>(await editing('POST', sessionsPath()));
		await expectOk(await editing('DELETE', sessionsPath(`/${start.session_id}`)), 202);

		// Teardown cut a new version carrying the edit, plus the HTML + session snapshots.
		const services = createServices(bucket);
		const versions = await services.notebooks.listVersions(pid, nid);
		expect(versions).toHaveLength(2);
		expect(await services.notebooks.getNotebookContent(pid, nid)).toBe(
			'import marimo as mo  # edited in kernel',
		);
		const snapshotted = versions.find((v) => v.html_snapshot);
		expect(snapshotted).toBeDefined();
		expect(snapshotted!.session_snapshot).toBeTruthy();
		// The version is attributed to the session's owner.
		expect(snapshotted!.author).toBe(ACTOR);
	});

	it('GET /projects/{pid}/sessions lists active sessions and drops terminated ones', async () => {
		// No active sessions initially.
		expect(await expectPage<any>(await owner('GET', `/projects/${pid}/sessions`))).toEqual([]);

		const sid = await startSession();
		const active = await expectPage<any>(await owner('GET', `/projects/${pid}/sessions`));
		expect(active).toHaveLength(1);
		expect(active[0].session_id).toBe(sid);
		expect(active[0].notebook_id).toBe(nid);
		expect(active[0].status).toBe('running');

		// After shutdown the session is terminal and excluded from the active list.
		await expectOk(await owner('DELETE', sessionsPath(`/${sid}`)), 202);
		expect(await expectPage<any>(await owner('GET', `/projects/${pid}/sessions`))).toEqual([]);
	});

	it('launches with a reserved ingress URL and reports publication time before responding', async () => {
		const fake = makeFakeSandbox();
		const published = Promise.withResolvers<void>();
		const url = 'https://kernel.example';
		fake.instance.prepareExposure = async () => ({ url });
		fake.instance.exposePort = async () => {
			await published.promise;
			return { url };
		};
		fake.instance.drainTimings = () => ({ ingress_publish: 125 });
		const log = captureLogEvents('session_provision');
		const api = createTestApi({ bucket, compute: fakeComputeFrom(fake.instance) });
		let responded = false;
		const pending = Promise.resolve(api.request('POST', sessionsPath())).then((response) => {
			responded = true;
			return response;
		});
		try {
			await vi.waitFor(() => expect(fake.calls.startProcess).toHaveLength(1));
			expect(responded).toBe(false);
		} finally {
			published.resolve();
		}
		try {
			await expectOk(await pending);
			const events = log.events();
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ ingress_publish_ms: 125, success: true });
		} finally {
			log.restore();
		}
	});

	it.each(['admit', 'reject', 'scan-failed'] as const)(
		'waits for a slow cap scan before booting (%s)',
		async (outcome) => {
			const fake = makeFakeSandbox();
			const ready = vi.fn(async () => {});
			fake.instance.ready = ready;
			const api = createTestApi({
				bucket,
				compute: fakeComputeFrom(fake.instance),
				maxConcurrentSessionsPerUser: 1,
			});
			const { sessions } = api.deps.services;
			const scanned = Promise.withResolvers<void>();
			const list = sessions.listActiveForUser.bind(sessions);
			const scan = vi
				.spyOn(sessions, 'listActiveForUser')
				.mockImplementationOnce(async (...args) => {
					expect(ready).not.toHaveBeenCalled();
					await scanned.promise;
					if (outcome === 'reject') throw new ResourceExhaustedError('cap reached');
					if (outcome === 'scan-failed') throw new Error('session scan unavailable');
					return list(...args);
				});
			const request = api.request('POST', sessionsPath());
			try {
				await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
				expect(ready).not.toHaveBeenCalled();
				expect(fake.calls.startProcess).toEqual([]);
			} finally {
				scanned.resolve();
			}
			if (outcome !== 'admit') {
				await expectError(await request, outcome === 'reject' ? 429 : 500);
				expect(fake.calls.destroy).toBe(0);
				expect(await sessions.listSessions(nid)).toMatchObject([
					{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
				]);
			} else {
				await expectOk(await request);
				expect(ready).toHaveBeenCalledOnce();
				expect(fake.calls.destroy).toBe(0);
			}
			expect(scan).toHaveBeenCalledOnce();
		},
	);

	it.each([false, true])(
		'skips thumbnails on interactive Stop (wait=%s) while preserving snapshots',
		async (wait) => {
			const background = queuedBackgroundWork();
			const compute = makeFakeSnapshotCompute();
			compute.captureSnapshot.mockResolvedValue({ snapshotId: 'interactive-stop-snapshot' });
			const api = createTestApi({ bucket, compute, deps: { backgroundWork: background.work } });
			const started = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			await background.runAll();
			const capture = vi.spyOn(SandboxProvisioner.prototype, 'captureSessionResult');
			const thumbnail = vi.spyOn(api.deps.services.notebooks.thumbnails, 'prepare');
			try {
				await expectOk(
					await api.request('DELETE', sessionsPath(`/${started.session_id}?wait=${wait}`)),
					wait ? 200 : 202,
				);
				await background.runAll();
				expect(capture).toHaveBeenCalledOnce();
				expect(thumbnail).not.toHaveBeenCalled();
				expect(compute.captureSnapshot).toHaveBeenCalledOnce();
				expect(await api.deps.services.notebooks.getFsSnapshot(pid, nid)).toMatchObject({
					snapshot_id: 'interactive-stop-snapshot',
				});
			} finally {
				capture.mockRestore();
				thumbnail.mockRestore();
			}
		},
	);

	it.each([false, true])(
		'POST /sessions enforces the per-user cap with migration complete: %s (429)',
		async (migrated) => {
			const services = createServices(bucket);
			if (migrated) {
				while (!(await services.migrations.tick())) {}
			}
			// Cap the owner at 1 concurrent session.
			const compute = makeFakeCompute();
			const create = vi.spyOn(compute, 'create');
			const capped = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				maxConcurrentSessionsPerUser: 1,
				deps: { services },
			}).request;

			// First session succeeds (running, counts toward the cap).
			await expectOk(await capped('POST', sessionsPath()));

			// A DIFFERENT notebook would be a second concurrent sandbox → rejected with 429.
			// (Re-POSTing the SAME notebook would RESUME, not be capped.)
			const otherNb = await createServices(bucket).notebooks.createNotebook(
				pid,
				{ title: 'NB2', description: 'd', code: 'import marimo as mo' },
				ACTOR,
			);
			const otherPath = `/projects/${pid}/notebooks/${otherNb.id}/sessions`;
			const capRes = await capped('POST', otherPath);
			await expectError(capRes, 429, 'RESOURCE_EXHAUSTED');
			// A 429 carries a backoff hint so the client doesn't have to guess.
			expect(capRes.headers.get('Retry-After')).toBe('5');

			expect(create).toHaveBeenCalledOnce();
			expect(await createServices(bucket).sessions.listSessions(nid)).toHaveLength(1);
			expect(
				await createServices(bucket).sessions.listSessions(otherNb.id as NotebookId),
			).toMatchObject([{ status: 'failed', sandbox_reclaimed_at: expect.any(String) }]);
		},
	);

	it.each([
		{ mode: 'edit', missing: 'index' },
		{ mode: 'edit', missing: 'entry' },
		{ mode: 'app', missing: 'index' },
		{ mode: 'app', missing: 'entry' },
	] as const)(
		'handles an active $mode start missing its $missing before cap ranking',
		async ({ missing, mode }) => {
			const services = createServices(bucket);
			while (!(await services.migrations.tick())) {}
			const api = createTestApi({
				bucket,
				compute: makeFakeCompute(),
				maxConcurrentSessionsPerUser: 1,
				deps: { services },
			});
			const list = services.sessions.listActiveForUser.bind(services.sessions);
			vi.spyOn(services.sessions, 'listActiveForUser').mockImplementationOnce(async (...args) => {
				if (missing === 'index') await bucket.delete(paths.sessionIndexForUser(ACTOR));
				else
					await bucket.put(
						paths.sessionIndexForUser(ACTOR),
						JSON.stringify({ user_id: ACTOR, entries: [] }),
					);
				return list(...args);
			});
			if (missing === 'index') {
				await expectOk(await api.request('POST', sessionsPath(), { mode }));
				return;
			}
			await expectError(await api.request('POST', sessionsPath(), { mode }), 409, 'CONFLICT');
			expect(await services.sessions.listSessions(nid)).toMatchObject([
				{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
			]);
			await expectOk(await api.request('POST', sessionsPath(), { mode }));
		},
	);

	it('rejects an unregistered start and reclaims its speculative sandbox', async () => {
		const services = createServices(bucket);
		while (!(await services.migrations.tick())) {}
		const api = createTestApi({ bucket, compute: makeFakeCompute(), deps: { services } });
		const put = bucket.put.bind(bucket);
		const failure = vi.spyOn(bucket, 'put').mockImplementation((key, value, options) => {
			if (key === paths.sessionIndexForUser(ACTOR)) throw new Error('index unavailable');
			return put(key, value, options);
		});
		try {
			await expectError(await api.request('POST', sessionsPath()), 500);
			expect(await services.sessions.listSessions(nid)).toMatchObject([
				{ status: 'failed', sandbox_reclaimed_at: expect.any(String) },
			]);
		} finally {
			failure.mockRestore();
		}
		await expectOk(await api.request('POST', sessionsPath()));
	});

	it.each(['full', 'rejected', 'thrown'] as const)(
		'loads app cap queues concurrently and reports the project cap before a %s user queue',
		async (userResult) => {
			const api = cappedAppApi();
			const { sessions } = api.deps.services;
			const incumbent = await sessions.createSession({
				project_id: pid,
				notebook_id: createNotebookId(),
				user_id: ACTOR,
				mode: 'app',
			});
			await sessions.setRunning(pid, incumbent.session_id, 'https://sandbox.example');
			const listProject = sessions.listActiveAppsForProject.bind(sessions);
			const listUser = sessions.listActiveForUser.bind(sessions);
			const userQueueStarted = Promise.withResolvers<void>();
			const projectQueue = vi
				.spyOn(sessions, 'listActiveAppsForProject')
				// Model a competing start that becomes visible after preflight.
				.mockResolvedValueOnce([])
				.mockImplementationOnce(async (projectId) => {
					await userQueueStarted.promise;
					return listProject(projectId);
				});
			const userQueue = vi
				.spyOn(sessions, 'listActiveForUser')
				.mockImplementationOnce((...args) => {
					userQueueStarted.resolve();
					if (userResult === 'rejected') return Promise.reject(new Error('User scan failed'));
					if (userResult === 'thrown') throw new Error('User scan failed');
					return listUser(...args);
				});

			const error = await expectError(
				await api.request('POST', sessionsPath(), { mode: 'app' }),
				429,
				'RESOURCE_EXHAUSTED',
			);
			expect(error.message).toBe(
				'Concurrent app limit reached for this project (1). Stop an app before starting another.',
			);
			expect(projectQueue).toHaveBeenCalledTimes(2);
			expect(userQueue).toHaveBeenCalledOnce();
		},
	);

	it('preserves project scan errors when the user scan rejects first', async () => {
		const api = cappedAppApi();
		const { sessions } = api.deps.services;
		const userQueueStarted = Promise.withResolvers<void>();
		vi.spyOn(sessions, 'listActiveAppsForProject')
			.mockResolvedValueOnce([])
			.mockImplementationOnce(async () => {
				await userQueueStarted.promise;
				throw new ConflictError('Project scan failed');
			});
		vi.spyOn(sessions, 'listActiveForUser').mockImplementationOnce(async () => {
			userQueueStarted.resolve();
			throw new Error('User scan failed');
		});

		const error = await expectError(
			await api.request('POST', sessionsPath(), { mode: 'app' }),
			409,
			'CONFLICT',
		);
		expect(error.message).toBe('Project scan failed');
	});

	it.each(['project', 'user'] as const)(
		'fails closed when the %s cap recheck fails and allows a retry',
		async (scope) => {
			const compute = makeFakeCompute();
			const provision = vi.spyOn(compute, 'create');
			const api = cappedAppApi(compute);
			const { sessions } = api.deps.services;
			const error = new Error('cap storage unavailable');
			if (scope === 'project') {
				vi.spyOn(sessions, 'listActiveAppsForProject')
					.mockResolvedValueOnce([])
					.mockRejectedValueOnce(error);
			} else {
				vi.spyOn(sessions, 'listActiveForUser').mockRejectedValueOnce(error);
			}

			await expectError(await api.request('POST', sessionsPath(), { mode: 'app' }), 500);
			expect(provision).not.toHaveBeenCalled();
			const rejected = await sessions.listSessions(nid);
			expect(rejected).toHaveLength(1);
			expect(rejected[0].status).toBe('failed');
			expect(rejected[0].sandbox_reclaimed_at).toEqual(expect.any(String));
			expect(await sessions.listActiveAppsForProject(pid)).toEqual([]);
			const retry = await expectOk<ApiSession>(
				await api.request('POST', sessionsPath(), { mode: 'app' }),
			);
			expect(retry.status).toBe('running');
			expect(retry.session_id).not.toBe(rejected[0].session_id);
		},
	);

	it.each([0, -1, undefined])('does not read disabled app cap queues (%s)', async (max) => {
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { policy: { maxAppsPerProject: max, maxConcurrentSessionsPerUser: max } },
		});
		const projectQueue = vi.spyOn(api.deps.services.sessions, 'listActiveAppsForProject');
		const userQueue = vi.spyOn(api.deps.services.sessions, 'listActiveForUser');
		await expectOk(await api.request('POST', sessionsPath(), { mode: 'app' }));
		expect(projectQueue).not.toHaveBeenCalled();
		expect(userQueue).not.toHaveBeenCalled();
	});

	it.each([
		{ start: 'cold', scans: 0 },
		{ start: 'warm', scans: 0 },
	] as const)(
		'scans deployment-wide sessions $scans time(s) for an indexed user on a $start start',
		async ({ start, scans }) => {
			const services = createServices(bucket);
			while (!(await services.migrations.tick())) {}
			const unrelatedProject = createProjectId();
			const unrelated = await services.sessions.createSession({
				project_id: unrelatedProject,
				notebook_id: createNotebookId(),
				user_id: STRANGER,
			});
			const compute = makeFakeCompute();
			let warmPool: WarmPoolService | undefined;
			if (start === 'warm') {
				warmPool = new WarmPoolService(
					new WarmPoolStore(bucket, 'kubernetes'),
					compute,
					services.sessions,
					{
						enabled: true,
						size: 1,
						profiles: [{ key: 'default', resources: {} }],
						creationTimeoutMs: 300_000,
						minimumRemainingMs: 60_000,
					},
				);
				await warmPool.sweep();
			}
			await services.sessions.listActiveForUser(ACTOR);
			const reserve = warmPool && vi.spyOn(warmPool, 'reserve');
			const listSpy = vi.spyOn(bucket, 'list');
			const getSpy = vi.spyOn(bucket, 'get');
			const capped = createTestApi({
				bucket,
				userId: ACTOR,
				compute,
				maxConcurrentSessionsPerUser: 5,
				deps: { warmPool, services },
			}).request;

			await expectOk(await capped('POST', sessionsPath()));

			if (reserve) expect(await reserve.mock.results[0].value).toBeDefined();
			expect(
				listSpy.mock.calls.filter(([options]) => options?.prefix === paths.sessionsPrefix),
			).toHaveLength(scans);
			expect(
				getSpy.mock.calls.filter(
					([key]) => key === paths.session(unrelatedProject, unrelated.session_id),
				),
			).toHaveLength(0);
		},
	);

	it('POST /sessions reuses an existing running session instead of provisioning anew', async () => {
		const first = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		const second = await expectOk<ApiSession>(await owner('POST', sessionsPath()));

		expect(second.session_id).toBe(first.session_id);
		expect(second.sandbox_url).toBe(first.sandbox_url);
		expect(first.reused).toBe(false);
		expect(second.reused).toBe(true);

		const all = await createServices(bucket).sessions.listSessions(nid);
		expect(all).toHaveLength(1);
	});

	it('replaces a reusable session whose earlier group authorization has expired', async () => {
		const now = Date.now();
		let credentialDeadline = now + Millis.minutes(1);
		const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
		const { instance, calls } = makeFakeSandbox();
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: fakeComputeFrom(instance),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: new Date(credentialDeadline).toISOString(),
					}),
				},
			},
		}).request;

		try {
			const first = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));
			credentialDeadline = now + Millis.hours(2);
			nowSpy.mockReturnValue(now + Millis.minutes(1));

			const second = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));

			expect(second.reused).toBe(false);
			expect(second.session_id).not.toBe(first.session_id);
			expect(calls.destroy).toBe(1);
			const sessions = await createServices(bucket).sessions.listSessions(nid);
			expect(sessions.find((session) => session.session_id === first.session_id)?.status).toBe(
				'terminated',
			);
			expect(
				sessions.find((session) => session.session_id === second.session_id)
					?.authorization_expires_at,
			).toBe(new Date(credentialDeadline).toISOString());
		} finally {
			nowSpy.mockRestore();
		}
	});

	it('reused sessions keep the earliest credential deadline', async () => {
		let credentialDeadline = new Date(Date.now() + Millis.hours(2)).toISOString();
		const groupEditor = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: credentialDeadline,
					}),
				},
			},
		}).request;

		const first = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));
		const shorter = new Date(Date.now() + Millis.minutes(30)).toISOString();
		credentialDeadline = shorter;
		const second = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));

		expect(second.session_id).toBe(first.session_id);
		expect(second.reused).toBe(true);
		expect(
			(await createServices(bucket).sessions.getSession(pid, first.session_id))
				.authorization_expires_at,
		).toBe(shorter);

		credentialDeadline = new Date(Date.now() + Millis.hours(3)).toISOString();
		await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));
		expect(
			(await createServices(bucket).sessions.getSession(pid, first.session_id))
				.authorization_expires_at,
		).toBe(shorter);
	});

	it('an editor-claim race applies the attaching credential deadline to the winner', async () => {
		const winner = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			status: 'running',
			sandbox_url: 'http://winner.test',
		});
		await bucket.put(paths.session(pid, winner.session_id), JSON.stringify(winner));
		await bucket.put(
			paths.editorClaim(pid, nid),
			JSON.stringify({
				session_id: winner.session_id,
				sharing: 'shared',
				claimed_at: winner.started_at,
			}),
		);
		const deadline = new Date(Date.now() + Millis.minutes(15)).toISOString();
		const increment = vi.fn();
		const groupApi = createTestApi({
			bucket,
			userId: STRANGER,
			compute: makeFakeCompute(),
			deps: {
				metrics: { increment, gauge: vi.fn() },
				authenticator: {
					authenticate: async () => ({
						credential: { kind: 'development' },
						id: STRANGER,
						email: `${STRANGER}@example.com`,
						entitlements: ['default-role:editor'],
						entitlementsExpiresAt: deadline,
					}),
				},
			},
		});
		// Miss the winner at lookup so the start loses the claim race to it.
		vi.spyOn(groupApi.deps.services.sessions, 'findReusableEditor').mockResolvedValueOnce({
			sharing: 'shared',
		});
		const groupEditor = groupApi.request;

		const attached = await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));

		expect(attached.session_id).toBe(winner.session_id);
		expect(attached.reused).toBe(true);
		expect(increment).toHaveBeenCalledWith('sessions.editor_claim.lost', 1, { phase: 'claim' });
		expect(
			increment.mock.calls.filter(([name]) => name === 'sessions.editor_claim.lost'),
		).toHaveLength(1);
		await expectOk<ApiSession>(await groupEditor('POST', sessionsPath()));
		expect(
			increment.mock.calls.filter(([name]) => name === 'sessions.editor_claim.lost'),
		).toHaveLength(1);
		expect(
			(await createServices(bucket).sessions.getSession(pid, winner.session_id))
				.authorization_expires_at,
		).toBe(deadline);
	});

	it.each(['normal', 'claim-lost'] as const)(
		'revalidates %s editor reuse after a concurrent stop',
		async (reusePath) => {
			const kernelProbe = vi.fn<NonNullable<ApiDeps['kernelProbe']>>();
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: makeFakeCompute(),
				deps: { kernelProbe },
			});
			const first = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			const { sessions } = api.deps.services;
			const stop = () => sessions.beginTerminating(pid, first.session_id);

			if (reusePath === 'normal') {
				kernelProbe.mockImplementationOnce(async () => {
					await stop();
					return 'alive';
				});
			} else {
				vi.spyOn(sessions, 'findReusableEditor').mockResolvedValueOnce({ sharing: 'shared' });
				const claimEditor = sessions.claimEditor.bind(sessions);
				let lostClaim = false;
				vi.spyOn(sessions, 'claimEditor').mockImplementation(async (...args) => {
					const result = await claimEditor(...args);
					lostClaim = !result.claimed;
					return result;
				});
				const getSession = sessions.getSession.bind(sessions);
				vi.spyOn(sessions, 'getSession').mockImplementation(async (...args) => {
					const snapshot = await getSession(...args);
					if (lostClaim && snapshot.session_id === first.session_id) {
						lostClaim = false;
						await stop();
					}
					return snapshot;
				});
			}

			vi.useFakeTimers();
			try {
				const pending = api.request('POST', sessionsPath());
				await vi.advanceTimersByTimeAsync(10_000);
				await expectError(await pending, 409, 'EDIT_SESSION_RETIRING');
			} finally {
				vi.useRealTimers();
			}
			expect((await sessions.getSession(pid, first.session_id)).status).toBe('terminating');
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBe(first.session_id);
		},
	);

	const seedEditorHolder = async (overrides: Partial<Session>) => {
		const holder = makeSession({
			project_id: pid,
			notebook_id: nid,
			sandbox_id: createSandboxId(),
			sandbox_url: 'http://holder.test',
			started_at: new Date().toISOString(),
			last_heartbeat: new Date().toISOString(),
			...overrides,
		});
		await bucket.put(paths.session(pid, holder.session_id), JSON.stringify(holder));
		await bucket.put(
			paths.editorClaim(pid, nid),
			JSON.stringify({
				session_id: holder.session_id,
				sharing: overrides.editor_sandbox_sharing ?? 'shared',
				claimed_at: holder.started_at,
			}),
		);
		return holder;
	};

	async function expiredEditorWithFailedRead(sharing?: Session['editor_sandbox_sharing']) {
		const holder = await seedEditorHolder({
			editor_sandbox_sharing: sharing,
			status: 'expired',
			started_at: new Date(Date.now() - Millis.hours(1)).toISOString(),
		});
		const code = 'print("recovered edits")';
		const { instance, calls } = makeFakeSandbox({ files: { '/workspace/notebook.py': code } });
		const read = vi.spyOn(instance, 'readFile').mockRejectedValue(new Error('read failed'));
		const compute = fakeComputeFrom(instance);
		return { holder, code, read, calls, compute };
	}

	it.each([true, false])(
		'admin reclaims a retained editor after a failed save (save=%s)',
		async (save) => {
			const { holder, code, read, calls, compute } = await expiredEditorWithFailedRead();
			const admin = createTestApi({
				bucket,
				compute,
				userId: MANAGER,
				deps: { policy: { superAdmins: [MANAGER] } },
			});
			const { sessions, notebooks } = admin.deps.services;
			const path = `/admin/runtime/projects/${pid}/sessions/${holder.session_id}/reclaim`;
			for (let attempt = 0; attempt < 2; attempt++) {
				const error = await expectError(await admin.request('POST', path), 409, 'CONFLICT');
				expect(error.message).toContain('Discard and reclaim');
				expect(calls.destroy).toBe(0);
				expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBe(holder.session_id);
			}
			await expectError(await owner('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			const previous = await sessions.getSession(pid, holder.session_id);
			read.mockClear();
			if (save) read.mockRestore();
			expect(await expectOk(await admin.request('POST', path, { save }))).toEqual({
				reclaimed: true,
				saved: save,
			});
			const stopped = await sessions.getSession(pid, holder.session_id);
			expect(stopped.stop).toMatchObject({
				outcome: 'stopped',
				force: !save,
				requested_by: MANAGER,
				previous_id: previous.stop!.id,
			});
			if (save) {
				const source = await notebooks.getNotebookSource(pid, nid);
				expect((await notebooks.getVersion(pid, nid, source.current_version_id!)).code).toBe(code);
			} else expect(read).not.toHaveBeenCalled();
			await expectOk(await admin.request('POST', path, { save }));
			expect(calls.destroy).toBe(1);
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
			expect((await expectOk<ApiSession>(await owner('POST', sessionsPath()))).session_id).not.toBe(
				holder.session_id,
			);
		},
	);

	it.each([
		{ sharing: 'exclusive', role: 'owner', force: false },
		{ sharing: 'exclusive', role: 'owner', force: true },
		{ sharing: 'shared', role: 'editor', force: true },
		{ sharing: 'exclusive', role: 'manager', force: false },
		{ sharing: 'exclusive', role: 'manager', force: true },
	] as const)(
		'recovers a failed expiry save as $role in $sharing mode (force=$force)',
		async ({ sharing, role, force }) => {
			const { holder, code, read, calls, compute } = await expiredEditorWithFailedRead(sharing);
			const api = createTestApi({ bucket, userId: ACTOR, compute });
			const { sessions, notebooks } = api.deps.services;
			const lifecycle = new SessionLifecycleService(
				sessions,
				notebooks,
				compute,
				bucket,
				{
					idleTimeoutMsByMode: { edit: 60000, app: 60000 },
					snapshotIntervalMs: 0,
					extensionMs: 60000,
					connectionAware: true,
					persistWorkspace: 'source',
				},
				async () => 0,
			);
			await lifecycle.sweep();
			const stored = await sessions.getSession(pid, holder.session_id);
			expect(stored).toMatchObject({ status: 'expired', stop: { outcome: 'retained' } });
			expect(calls.destroy).toBe(0);
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBe(holder.session_id);
			expect(await expectPage(await api.request('GET', `/projects/${pid}/sessions`))).toEqual([]);
			const actor = role === 'owner' ? ACTOR : STRANGER;
			if (role !== 'owner')
				await api.deps.services.projects.addMember(pid, { user_id: actor }, role, ACTOR);
			const { request } = createTestApi({ bucket, userId: actor, compute });
			await expectError(await request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			const editor = await expectOk<{ recoverable_session_id: string }>(
				await request('GET', editorSessionPath()),
			);
			expect(editor).toMatchObject({
				recoverable_session_id: holder.session_id,
				holder: null,
				can_take_over: false,
			});
			const path = sessionsPath(`/${editor.recoverable_session_id}`);
			if (!force) read.mockRestore();
			const direct = await expectOk<ApiSession>(await request('GET', path));
			if (sharing === 'exclusive' && role !== 'owner') {
				expect(direct.can).toMatchObject({ stop: true, attach: false });
				expect(direct.sandbox_url).toBeUndefined();
			}
			expect(direct.stop?.id).toBe(stored.stop!.id);
			await expectOk(
				await request(
					'DELETE',
					`${path}?wait=true&force=${force}&previous_attempt_id=${direct.stop!.id}&request_key=${crypto.randomUUID()}`,
				),
			);
			expect((await sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
			expect(await expectOk(await request('GET', editorSessionPath()))).not.toHaveProperty(
				'recoverable_session_id',
			);
			if (!force) {
				const source = await notebooks.getNotebookSource(pid, nid);
				expect((await notebooks.getVersion(pid, nid, source.current_version_id!)).code).toBe(code);
			}
			expect(
				(await expectOk<ApiSession>(await request('POST', sessionsPath()))).session_id,
			).not.toBe(holder.session_id);
		},
	);

	it.each([
		['exclusive', 'editor'],
		['exclusive', 'viewer'],
		['shared', 'viewer'],
	] as const)('denies recovery of another user’s %s editor to a %s', async (sharing, role) => {
		const at = new Date().toISOString();
		const holder = await seedEditorHolder({
			user_id: ACTOR,
			editor_sandbox_sharing: sharing,
			status: 'expired',
			stop: {
				id: crypto.randomUUID(),
				trigger: 'interactive',
				outcome: 'retained',
				force: false,
				requested_at: at,
				updated_at: at,
			},
		});
		const api = createTestApi({ bucket, userId: STRANGER });
		await api.deps.services.projects.addMember(pid, { user_id: STRANGER }, role, ACTOR);
		const state = await api.request('GET', editorSessionPath());
		if (role === 'editor')
			expect(await expectOk(state)).not.toHaveProperty('recoverable_session_id');
		else expect(state.status).toBe(403);
		await expectError(
			await api.request(
				'DELETE',
				sessionsPath(
					`/${holder.session_id}?wait=true&force=true&previous_attempt_id=${holder.stop!.id}&request_key=${crypto.randomUUID()}`,
				),
			),
			403,
			'FORBIDDEN',
		);
		expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(
			holder.session_id,
		);
	});

	it('saves an expired editor and admits its successor after persistent probe failures', async () => {
		const skipped = captureLogEvents('session_reclaim_skipped');
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const start = Date.now();
			const holder = await seedEditorHolder({
				status: 'expired',
				started_at: new Date(start - Millis.minutes(20)).toISOString(),
				authorization_expires_at: new Date(start + Millis.hours(2)).toISOString(),
				sandbox_origin_url: 'http://sandbox',
				sandbox_url: 'https://hub.test/proxy/holder/',
			});
			const code = 'print("unsaved editor changes")';
			const { instance, calls } = makeFakeSandbox({ files: { '/workspace/notebook.py': code } });
			const compute = fakeComputeFrom(instance);
			const api = createTestApi({ bucket, compute });
			const { notebooks, sessions } = api.deps.services;
			let connected = false;
			const exec = instance.exec.bind(instance);
			vi.spyOn(instance, 'exec').mockImplementation((cmd, options) => {
				if (!cmd.includes('/proxy/holder/api/status/connections')) return exec(cmd, options);
				return Promise.resolve(
					connected
						? { success: true, stdout: '1', stderr: '' }
						: {
								success: false,
								stdout: '',
								stderr: 'urllib.error.HTTPError: HTTP Error 403: Forbidden',
								error: { code: 'COMMAND_FAILED' },
							},
				);
			});
			const sweep = (minute: number) => {
				vi.setSystemTime(start + Millis.minutes(minute));
				return new SessionLifecycleService(sessions, notebooks, compute, bucket, {
					idleTimeoutMsByMode: { edit: 60000, app: 60000 },
					snapshotIntervalMs: 0,
					extensionMs: 60000,
					connectionAware: true,
					persistWorkspace: 'source',
				}).sweep();
			};
			expect((await sweep(0)).reclaimed).toBe(0);
			expect(skipped.events()).toContainEqual(
				expect.objectContaining({
					reason: 'kernel_unreachable',
					probe_failure: { reason: 'http_error', http_status: 403 },
				}),
			);
			connected = true;
			expect((await sweep(5)).reclaimed).toBe(0);
			connected = false;
			expect((await sweep(6)).reclaimed).toBe(0);
			expect((await sweep(10)).reclaimed).toBe(0);
			await expectError(await api.request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			expect(calls.destroy).toBe(0);
			expect((await sweep(11)).reclaimed).toBe(1);
			expect(calls.destroy).toBe(1);
			const source = await notebooks.getNotebookSource(pid, nid);
			const version = await notebooks.getVersion(pid, nid, source.current_version_id!);
			expect(version.code).toBe(code);
			const replacement = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			expect(replacement.session_id).not.toBe(holder.session_id);
		} finally {
			skipped.restore();
			vi.useRealTimers();
		}
	});

	it('waits for a deferred stop and restores the snapshot published during the wait', async () => {
		const log = captureLogEvents('session_provision');
		const background = queuedBackgroundWork();
		const capture = Promise.withResolvers<{ snapshotId: string }>();
		const capturing = Promise.withResolvers<void>();
		const compute = makeFakeSnapshotCompute();
		compute.captureSnapshot.mockImplementationOnce(() => {
			capturing.resolve();
			return capture.promise;
		});
		const api = createTestApi({
			bucket,
			compute,
			deps: {
				backgroundWork: background.work,
			},
		});
		await api.deps.services.notebooks.setFsSnapshot(pid, nid, {
			snapshot_id: 'before-stop',
			captured_at: new Date().toISOString(),
		});
		const first = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
		await background.runAll();
		compute.createFromSnapshot.mockClear();
		await expectOk(await api.request('DELETE', sessionsPath(`/${first.session_id}`)), 202);

		vi.useFakeTimers();
		try {
			let responded = false;
			const pending = Promise.resolve(api.request('POST', sessionsPath())).then((response) => {
				responded = true;
				return response;
			});
			await vi.advanceTimersByTimeAsync(0);
			const teardown = background.runAll();
			await capturing.promise;
			await vi.advanceTimersByTimeAsync(500);
			expect(responded).toBe(false);
			expect(compute.createFromSnapshot).not.toHaveBeenCalled();
			expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(
				first.session_id,
			);
			capture.resolve({ snapshotId: 'captured-during-stop' });
			await teardown;
			await vi.advanceTimersByTimeAsync(500);
			const replacement = await expectOk<ApiSession>(await pending);
			expect(replacement.session_id).not.toBe(first.session_id);
			const event = log.events().find((event) => event.session_id === replacement.session_id);
			expect(event).toMatchObject({
				stop_wait_ms: 1000,
				total_ms: 1000,
				auth_reuse_ms: 0,
				success: true,
			});
			expect(compute.createFromSnapshot).toHaveBeenCalledExactlyOnceWith(
				expect.any(String),
				'captured-during-stop',
				expect.anything(),
			);
			await background.runAll();
		} finally {
			capture.resolve({ snapshotId: 'captured-during-stop' });
			vi.useRealTimers();
			log.restore();
		}
	});

	it.each(['absent', 'cleared'] as const)(
		'retries fresh admission when the stopped editor claim becomes %s before waiting',
		async (state) => {
			const holder = await seedEditorHolder({ user_id: ACTOR, status: 'terminating' });
			const compute = makeFakeSnapshotCompute();
			const api = createTestApi({ bucket, compute });
			const { sessions, notebooks } = api.deps.services;
			await notebooks.setFsSnapshot(pid, nid, {
				snapshot_id: 'before-stop',
				captured_at: new Date().toISOString(),
			});
			const isClaimRetiring = sessions.isClaimRetiring.bind(sessions);
			const retiring = vi
				.spyOn(sessions, 'isClaimRetiring')
				.mockImplementationOnce(async (...args) => {
					const result = await isClaimRetiring(...args);
					await notebooks.setFsSnapshot(pid, nid, {
						snapshot_id: 'after-stop',
						captured_at: new Date().toISOString(),
					});
					await sessions.markTerminated(pid, holder.session_id);
					await sessions.markSandboxReclaimed(pid, holder.session_id, new Date().toISOString());
					await sessions.releaseEditorFor(holder);
					if (state === 'absent') await bucket.delete(paths.editorClaim(pid, nid));
					return result;
				});
			try {
				const replacement = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
				expect(replacement.session_id).not.toBe(holder.session_id);
				expect(retiring).toHaveBeenCalledTimes(2);
				expect(compute.createFromSnapshot).toHaveBeenCalledExactlyOnceWith(
					expect.any(String),
					'after-stop',
					expect.anything(),
				);
			} finally {
				retiring.mockRestore();
			}
		},
	);

	it('retries fresh admission when the stopping holder record disappears before the wait', async () => {
		const holder = await seedEditorHolder({ user_id: ACTOR, status: 'terminating' });
		const api = createTestApi({ bucket, compute: makeFakeCompute() });
		const { sessions } = api.deps.services;
		const isClaimRetiring = sessions.isClaimRetiring.bind(sessions);
		const retiring = vi
			.spyOn(sessions, 'isClaimRetiring')
			.mockImplementationOnce(async (...args) => {
				const result = await isClaimRetiring(...args);
				await bucket.delete(paths.session(pid, holder.session_id));
				return result;
			});
		try {
			const replacement = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
			expect(replacement.session_id).not.toBe(holder.session_id);
			expect(retiring).toHaveBeenCalledTimes(2);
		} finally {
			retiring.mockRestore();
		}
	});

	it.each([false, true])(
		'does not retry through a transfer (cleared holder=%s)',
		async (cleared) => {
			const holder = await seedEditorHolder({
				user_id: ACTOR,
				status: 'terminating',
				editor_sandbox_sharing: 'exclusive',
			});
			const compute = makeFakeCompute();
			const create = vi.spyOn(compute, 'create');
			const api = createTestApi({ bucket, compute });
			const { sessions } = api.deps.services;
			const isClaimRetiring = sessions.isClaimRetiring.bind(sessions);
			const retiring = vi
				.spyOn(sessions, 'isClaimRetiring')
				.mockImplementationOnce(async (...args) => {
					const result = await isClaimRetiring(...args);
					const claim = await sessions.reserveTakeover(pid, nid, {
						takeoverId: 'stop-start-race',
						requestedBy: STRANGER,
						expectedHolder: holder.session_id,
						expectedActivity: 'idle',
					});
					if (cleared)
						await bucket.put(
							paths.editorClaim(pid, nid),
							JSON.stringify({ ...claim, session_id: null }),
						);
					return result;
				});
			try {
				await expectError(await api.request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
				expect(retiring).toHaveBeenCalledOnce();
				expect(create).not.toHaveBeenCalled();
				expect((await sessions.getEditorClaim(pid, nid))?.transfer?.takeover_id).toBe(
					'stop-start-race',
				);
			} finally {
				retiring.mockRestore();
				create.mockRestore();
			}
		},
	);

	it('does not recursively retry if fresh admission also sees a retiring editor', async () => {
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, compute });
		const retiring = vi
			.spyOn(api.deps.services.sessions, 'isClaimRetiring')
			.mockResolvedValue(true);
		try {
			await expectError(await api.request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			expect(retiring).toHaveBeenCalledTimes(2);
			expect(create).not.toHaveBeenCalled();
		} finally {
			retiring.mockRestore();
			create.mockRestore();
		}
	});

	it('bounds the same-user stop wait without stealing the claim or provisioning', async () => {
		const holder = await seedEditorHolder({ user_id: ACTOR, status: 'terminating' });
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, compute });
		const log = captureLogEvents('session_provision');
		vi.useFakeTimers();
		try {
			let responded = false;
			const pending = Promise.resolve(api.request('POST', sessionsPath())).then((response) => {
				responded = true;
				return response;
			});
			await vi.advanceTimersByTimeAsync(9_999);
			expect(responded).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await expectError(await pending, 409, 'EDIT_SESSION_RETIRING');
			expect(create).not.toHaveBeenCalled();
			const events = log.events();
			expect(events).toEqual([
				expect.objectContaining({
					stop_wait_ms: 10_000,
					total_ms: 10_000,
					success: false,
					error: 'EditSessionRetiringError',
				}),
			]);
			expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(
				holder.session_id,
			);
		} finally {
			vi.useRealTimers();
			log.restore();
		}
	});

	it('aborts a stop wait without allocating or replacing the editor claim', async () => {
		const holder = await seedEditorHolder({ user_id: ACTOR, status: 'terminating' });
		const compute = makeFakeCompute();
		const create = vi.spyOn(compute, 'create');
		const api = createTestApi({ bucket, compute });
		const abort = new AbortController();
		const log = captureLogEvents('session_provision');
		vi.useFakeTimers();
		try {
			const pending = api.app.request(`/api/v1${sessionsPath()}`, {
				method: 'POST',
				signal: abort.signal,
			});
			await vi.advanceTimersByTimeAsync(250);
			abort.abort();
			expect((await pending).status).not.toBe(200);
			const events = log.events();
			expect(events).toEqual([
				expect.objectContaining({
					stop_wait_ms: 250,
					total_ms: 250,
					success: false,
					error: 'AbortError',
				}),
			]);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(create).not.toHaveBeenCalled();
			expect((await api.deps.services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(
				holder.session_id,
			);
		} finally {
			vi.useRealTimers();
			log.restore();
		}
	});

	it.each([
		{ user_id: STRANGER, status: 'terminating' },
		{ user_id: ACTOR, status: 'terminated' },
	] as const)(
		'does not wait for a holder that is not this user stopping: %j',
		async (overrides) => {
			await seedEditorHolder(overrides);
			vi.useFakeTimers();
			try {
				const api = createTestApi({ bucket, compute: makeFakeCompute() });
				await expectError(await api.request('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each(['deleted', 'owner-changed', 'aborted'] as const)(
		'rechecks admission after waiting for a stop: %s',
		async (change) => {
			const holder = await seedEditorHolder({
				user_id: ACTOR,
				status: 'terminating',
				editor_sandbox_sharing: 'exclusive',
			});
			const compute = makeFakeCompute();
			const create = vi.spyOn(compute, 'create');
			const api = createTestApi({ bucket, compute });
			const abort = new AbortController();
			vi.useFakeTimers();
			try {
				const pending = api.app.request(`/api/v1${sessionsPath()}`, {
					method: 'POST',
					signal: abort.signal,
				});
				await vi.advanceTimersByTimeAsync(0);
				if (change === 'aborted') abort.abort();
				else if (change === 'owner-changed') {
					await seedEditorHolder({
						user_id: STRANGER,
						status: 'running',
						editor_sandbox_sharing: 'exclusive',
					});
				} else {
					await api.deps.services.notebooks.deleteNotebook(pid, nid, ACTOR);
					await api.deps.services.sessions.markTerminated(pid, holder.session_id);
					await api.deps.services.sessions.markSandboxReclaimed(
						pid,
						holder.session_id,
						new Date().toISOString(),
					);
					await api.deps.services.sessions.releaseEditorFor(holder);
				}
				await vi.advanceTimersByTimeAsync(500);
				if (change === 'aborted') expect((await pending).status).not.toBe(200);
				else
					await expectError(
						await pending,
						change === 'deleted' ? 404 : 409,
						change === 'deleted' ? 'NOT_FOUND' : 'EDIT_SESSION_OWNED',
					);
				expect(create).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('does not reuse a wedged starting holder after losing the editor claim', async () => {
		const startedAt = new Date(Date.now() - Millis.minutes(6)).toISOString();
		const holder = await seedEditorHolder({
			user_id: ACTOR,
			status: 'starting',
			sandbox_url: undefined,
			started_at: startedAt,
			last_heartbeat: startedAt,
		});
		const increment = vi.fn();
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { metrics: { increment, gauge: vi.fn() } },
		});
		vi.spyOn(api.deps.services.sessions, 'claimEditor').mockResolvedValueOnce({
			claimed: false,
			claim: { session_id: holder.session_id, sharing: 'shared', claimed_at: startedAt },
		});

		const res = await api.request('POST', sessionsPath());

		await expectError(res, 409, 'EDIT_SESSION_RETIRING');
		expect(increment.mock.calls.filter(([name]) => name === 'sessions.editor_claim.lost')).toEqual([
			['sessions.editor_claim.lost', 1, { phase: 'claim' }],
		]);
	});

	describe('exclusive claim-lost path', () => {
		const exclusive = () => {
			const api = createTestApi({
				bucket,
				userId: ACTOR,
				compute: makeFakeCompute(),
				deps: { policy: { editorSandboxSharing: 'exclusive', defaultRole: 'editor' } },
			});
			vi.spyOn(api.deps.services.sessions, 'findReusableEditor').mockResolvedValueOnce({
				sharing: 'exclusive',
			});
			vi.spyOn(api.deps.services.sessions, 'isClaimRetiring').mockResolvedValueOnce(false);
			return api.request;
		};

		it("answers a retryable conflict while another user's holder shuts down", async () => {
			await seedEditorHolder({
				user_id: STRANGER,
				status: 'terminated',
				editor_sandbox_sharing: 'exclusive',
			});

			await expectError(await exclusive()('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
		});

		it("reports ownership when another user's holder is live", async () => {
			await seedEditorHolder({
				user_id: STRANGER,
				status: 'running',
				editor_sandbox_sharing: 'exclusive',
			});

			await expectError(await exclusive()('POST', sessionsPath()), 409, 'EDIT_SESSION_OWNED');
		});
	});

	it('does not probe or retire a reused editor when tightening authorization fails', async () => {
		const first = await expectOk<ApiSession>(await owner('POST', sessionsPath()));
		const { instance, calls } = makeFakeSandbox();
		const probe = vi.fn(async () => 'dead' as const);
		const api = createTestApi({
			bucket,
			compute: fakeComputeFrom(instance),
			subject: { entitlementsExpiresAt: new Date(Date.now() + Millis.hours(1)).toISOString() },
			deps: { kernelProbe: probe },
		});
		vi.spyOn(api.deps.services.sessions, 'tightenAuthorizationDeadline').mockRejectedValueOnce(
			new ConflictError('authorization update failed'),
		);

		const error = await expectError(await api.request('POST', sessionsPath()), 409, 'CONFLICT');

		expect(error.message).toBe('authorization update failed');
		expect(probe).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(0);
		expect(await api.deps.services.sessions.getSession(pid, first.session_id)).toMatchObject({
			status: 'running',
		});
	});

	it('rejects editor reuse when authorization expires during the kernel probe', async () => {
		const services = createServices(bucket);
		const kernelProbe = vi.fn<NonNullable<ApiDeps['kernelProbe']>>();
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			deps: { services, kernelProbe },
		});
		const first = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
		kernelProbe.mockImplementationOnce(async () => {
			await services.sessions.tightenAuthorizationDeadline(
				pid,
				first.session_id,
				new Date(Date.now() - Millis.seconds(1)).toISOString(),
			);
			return 'alive';
		});

		await expectError(await api.request('POST', sessionsPath()), 409, 'CONFLICT');
	});

	it('Stop reclaims an expired editor and allows a new session', async () => {
		const startedAt = new Date(Date.now() - Millis.minutes(7)).toISOString();
		const stale = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			status: 'expired',
			sandbox_id: createSandboxId(),
			started_at: startedAt,
			last_heartbeat: startedAt,
			surfaces: { marimo: { status: 'ready', port: 2718, started_at: startedAt } },
		});
		await bucket.put(paths.session(pid, stale.session_id), JSON.stringify(stale));
		await bucket.put(
			paths.editorClaim(pid, nid),
			JSON.stringify({ session_id: stale.session_id, sharing: 'shared', claimed_at: startedAt }),
		);
		const post = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute({ files: { '/workspace/notebook.py': 'import marimo as mo' } }),
		}).request;
		const services = createServices(bucket);

		await expectError(await post('POST', sessionsPath()), 409, 'EDIT_SESSION_RETIRING');
		expect((await services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(stale.session_id);

		await expectOk(await post('DELETE', sessionsPath(`/${stale.session_id}`)), 202);
		expect(
			(await services.sessions.getSession(pid, stale.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
		expect((await services.sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
		await expectOk(await post('DELETE', sessionsPath(`/${stale.session_id}`)), 202);

		const started = await expectOk<ApiSession>(await post('POST', sessionsPath()));
		expect(started.session_id).not.toBe(stale.session_id);
		expect(started.reused).not.toBe(true);
		expect((await services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(started.session_id);
	});

	it.each([
		{ invalidationFailed: false, wait: false },
		{ invalidationFailed: false, wait: true },
		{ invalidationFailed: true, wait: false },
		{ invalidationFailed: true, wait: true },
	])('Stop contains reclaim exceptions: %j', async ({ invalidationFailed, wait }) => {
		const stale = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			mode: 'app',
			status: 'expired',
			sandbox_id: createSandboxId(),
		});
		await bucket.put(paths.session(pid, stale.session_id), JSON.stringify(stale));
		const reclaim = vi
			.spyOn(SessionRetirer.prototype, 'stop')
			.mockRejectedValueOnce(new NotFoundError('Session was reaped'));
		const invalidate = vi.spyOn(AppPoolService.prototype, 'invalidate');
		if (invalidationFailed)
			invalidate.mockRejectedValueOnce(new ConflictError('Pool changed concurrently'));
		try {
			const response = await owner(
				'DELETE',
				sessionsPath(`/${stale.session_id}${wait ? '?wait=true' : ''}`),
			);
			if (!wait && !invalidationFailed) await expectOk(response, 202);
			else {
				const error = await expectError(
					response,
					wait ? 404 : 409,
					wait ? 'NOT_FOUND' : 'CONFLICT',
				);
				expect(error.message).toBe(wait ? 'Session was reaped' : 'Pool changed concurrently');
			}
			expect(reclaim).toHaveBeenCalledOnce();
		} finally {
			reclaim.mockRestore();
			invalidate.mockRestore();
		}
	});

	it('Stop keeps an expired claim on destruction failure and retries successfully', async () => {
		const { instance } = makeFakeSandbox({
			files: { '/workspace/notebook.py': 'import marimo as mo' },
		});
		const destroy = vi
			.spyOn(instance, 'destroy')
			.mockRejectedValueOnce(new Error('provider unavailable'));
		const services = createServices(bucket);
		const stale = makeSession({
			project_id: pid,
			notebook_id: nid,
			user_id: ACTOR,
			status: 'expired',
			sandbox_id: createSandboxId(),
			started_at: new Date(Date.now() - Millis.hours(1)).toISOString(),
		});
		await bucket.put(paths.session(pid, stale.session_id), JSON.stringify(stale));
		await services.sessions.claimEditor(pid, nid, stale.session_id, 'shared');
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(instance),
		}).request;
		await expectOk(await api('DELETE', sessionsPath(`/${stale.session_id}?wait=true`)), 202);
		expect((await services.sessions.getEditorClaim(pid, nid))?.session_id).toBe(stale.session_id);
		expect(
			(await services.sessions.getSession(pid, stale.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
		await expectOk(await api('DELETE', sessionsPath(`/${stale.session_id}?wait=true`)));
		expect(destroy).toHaveBeenCalledTimes(2);
		expect((await services.sessions.getEditorClaim(pid, nid))?.session_id).toBeNull();
	});

	it('POST /sessions hammered for one notebook reuses one record and never trips the cap', async () => {
		// Reproduces the refresh-10×-during-start bug: with a cap of 1, opening the
		// same notebook repeatedly must reuse the in-flight/running session rather than
		// piling up `starting` records and 429ing.
		const capped = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute(),
			maxConcurrentSessionsPerUser: 1,
		}).request;

		const ids = new Set<string>();
		for (let i = 0; i < 10; i++) {
			const data = await expectOk<ApiSession>(await capped('POST', sessionsPath()));
			ids.add(data.session_id);
		}
		expect(ids.size).toBe(1); // every refresh resolved to the same session
		expect(await createServices(bucket).sessions.listSessions(nid)).toHaveLength(1);
	});

	describe('dead kernel on reconnect', () => {
		it("reprovisions a fresh sandbox when a reused running session's kernel is dead", async () => {
			const { instance, calls } = makeFakeSandbox();
			const app = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: { kernelProbe: async () => 'dead' as const },
			}).request;

			// First open provisions a sandbox and goes running.
			const first = await expectOk<ApiSession>(await app('POST', sessionsPath()));
			expect(first.status).toBe('running');
			const startProcesses = calls.startProcess.length;

			// Reconnect: the kernel probes `dead`, so the wedged session is retired and a
			// NEW sandbox is provisioned (a new session id) instead of serving a 502.
			const second = await expectOk<ApiSession>(await app('POST', sessionsPath()));
			expect(second.status).toBe('running');
			expect(second.session_id).not.toBe(first.session_id);

			// The old sandbox was torn down and a fresh kernel was started.
			expect(calls.destroy).toBeGreaterThanOrEqual(1);
			expect(calls.startProcess).toHaveLength(startProcesses + 1);

			// The old session is terminated; the fresh one is running.
			const all = await createServices(bucket).sessions.listSessions(nid);
			const byId = new Map(all.map((s) => [s.session_id, s.status]));
			expect(byId.get(first.session_id)).toBe('terminated');
			expect(byId.get(second.session_id)).toBe('running');
		});

		it('does not retire an edit session when the PAT omits session.stop', async () => {
			const { instance, calls } = makeFakeSandbox();
			const probe = vi.fn(async () => 'dead' as const);
			const scoped = createTestApi({
				bucket,
				compute: fakeComputeFrom(instance),
				deps: {
					kernelProbe: probe,
					authenticator: {
						authenticate: async () => ({
							id: ACTOR,
							email: `${ACTOR}@example.com`,
							credential: {
								kind: 'personal-access-token',
								grant: {
									actions: ['project.read', 'session.start'],
									projects: [pid],
								},
							},
						}),
					},
				},
			}).request;

			const first = await expectOk<ApiSession>(await scoped('POST', sessionsPath()));
			const second = await expectOk<ApiSession>(await scoped('POST', sessionsPath()));

			expect(second.session_id).toBe(first.session_id);
			expect(second.reused).toBe(true);
			expect(calls.destroy).toBe(0);
			expect(probe).not.toHaveBeenCalled();
		});

		it('resumes a healthy reused session without reprovisioning (probe alive)', async () => {
			const { instance, calls } = makeFakeSandbox();
			const app = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: { kernelProbe: async () => 'alive' as const },
			}).request;

			const first = await expectOk<ApiSession>(await app('POST', sessionsPath()));
			const startProcesses = calls.startProcess.length;
			const second = await expectOk<ApiSession>(await app('POST', sessionsPath()));

			expect(second.session_id).toBe(first.session_id);
			expect(calls.startProcess).toHaveLength(startProcesses); // no reprovision
			expect(calls.destroy).toBe(0);
		});

		it('reuses rather than retires a session whose kernel is busy (probe unresponsive)', async () => {
			const { instance, calls } = makeFakeSandbox();
			const probe = vi.fn(async () => 'unresponsive' as const);
			const app = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: { kernelProbe: probe },
			}).request;

			const first = await expectOk<ApiSession>(await app('POST', sessionsPath()));
			const startProcesses = calls.startProcess.length;
			const second = await expectOk<ApiSession>(await app('POST', sessionsPath()));

			expect(probe).toHaveBeenCalled();
			expect(second.session_id).toBe(first.session_id);
			expect(second.reused).toBe(true);
			expect(calls.startProcess).toHaveLength(startProcesses);
			expect(calls.destroy).toBe(0);
		});

		it('does not probe (or retire) a reused session that is still starting', async () => {
			const probe = vi.fn(async () => 'dead' as const);
			const app = createTestApi({
				bucket,
				userId: ACTOR,
				compute: makeFakeCompute(),
				deps: { kernelProbe: probe },
			}).request;

			// Seed an in-flight `starting` session (no kernel yet) for this notebook.
			await createServices(bucket).sessions.createSession({
				notebook_id: nid,
				project_id: pid,
				user_id: ACTOR,
			});

			const data = await expectOk<ApiSession>(await app('POST', sessionsPath()));
			expect(data.status).toBe('starting');
			expect(probe).not.toHaveBeenCalled();
		});
	});

	it('GET /sessions/{sid} returns status; DELETE drives it to terminated', async () => {
		const sid = await startSession();

		const running = await expectOk<ApiSession>(await owner('GET', sessionsPath(`/${sid}`)));
		expect(running.status).toBe('running');

		await expectOk(await owner('DELETE', sessionsPath(`/${sid}`)), 202);

		// Teardown finished → terminal, reflected by both the service and GET.
		expect((await createServices(bucket).sessions.getSession(pid, sid as never)).status).toBe(
			'terminated',
		);
		const after = await expectOk<ApiSession>(await owner('GET', sessionsPath(`/${sid}`)));
		expect(after.status).toBe('terminated');
	});

	it('POST /sessions: when provisioning fails, responds with an error and marks the session failed', async () => {
		// Owner app backed by a compute whose sandbox reachability check throws.
		const increment = vi.fn();
		const deliver = vi.fn(async () => 'delivered' as const);
		const failOwner = createTestApi({
			bucket,
			userId: ACTOR,
			compute: makeFakeCompute({ failExec: 'true' }),
			deps: {
				metrics: { increment, gauge: vi.fn() },
				projectAlerts: {
					store: {} as never,
					dispatcher: { deliver, test: vi.fn() },
					maxDestinations: 10,
				},
			},
		}).request;
		const res = await failOwner('POST', sessionsPath());

		// The route re-throws the provisioning error (UnavailableError) → the real
		// onError maps it to 503 SERVICE_UNAVAILABLE, not a success response.
		expect(res.ok).toBe(false);
		await expectError(res, 503, 'SERVICE_UNAVAILABLE');
		expect(
			increment.mock.calls.filter(([name]) => name === 'sessions.editor_claim.lost'),
		).toHaveLength(0);
		// A 503 carries a backoff hint too.
		expect(res.headers.get('Retry-After')).toBe('2');

		// The session that was created before provisioning must end up failed, not
		// stuck in `starting`, AND carry a sanitized reason the client can render.
		const all = await createServices(bucket).sessions.listSessions(nid);
		expect(all).toHaveLength(1);
		expect(all[0].status).toBe('failed');
		expect(all[0].error?.code).toBe('SERVICE_UNAVAILABLE');
		expect(all[0].error?.message).toBeTruthy();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(deliver).not.toHaveBeenCalled();
	});

	it('POST /sessions: provisioning failure self-destroys the partial sandbox', async () => {
		// Hold the sandbox instance so we can assert it was torn down. The reachability
		// check throws, so provisioning fails after the sandbox handle was created.
		const { instance, calls } = makeFakeSandbox({ failExec: 'true' });
		const failOwner = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(instance),
		}).request;

		await expectError(await failOwner('POST', sessionsPath()), 503, 'SERVICE_UNAVAILABLE');

		// SandboxProvisioner.provision destroys its partial sandbox on failure (the
		// saga never compensates the step that threw), and the session is marked failed by the saga compensation.
		expect(calls.destroy).toBeGreaterThanOrEqual(1);
		const all = await createServices(bucket).sessions.listSessions(nid);
		expect(all.every((s) => s.status === 'failed')).toBe(true);
	});

	it('POST /sessions: Python setup failure is specific and stored on the session', async () => {
		await createServices(bucket).notebooks.updateNotebook(
			pid,
			nid,
			{ deps: '[project]\nname = "test"\nversion = "0.1.0"\ndependencies = ["numpy"]\n' },
			ACTOR,
		);
		const { instance: base, calls } = makeFakeSandbox();
		const instance: SandboxInstance = {
			...base,
			async exec(command) {
				if (!command.includes('uv sync')) return base.exec(command);
				calls.exec.push(command);
				return {
					success: false,
					stdout: '',
					stderr: 'failed to remove directory: Permission denied',
					error: { code: 'COMMAND_FAILED' },
				};
			},
		};
		const api = createTestApi({
			bucket,
			userId: ACTOR,
			compute: fakeComputeFrom(instance),
		}).request;

		const error = await expectError(
			await api('POST', sessionsPath()),
			503,
			'PYTHON_ENV_SETUP_FAILED',
		);
		expect(error.message).toContain('does not allow replacing');
		const all = await createServices(bucket).sessions.listSessions(nid);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			status: 'failed',
			error: {
				code: 'PYTHON_ENV_SETUP_FAILED',
				message: expect.stringContaining('does not allow replacing'),
			},
		});
		expect(calls.startProcess).toHaveLength(0);
	});

	describe('viewer mode', () => {
		const VIEWER = uid('user_viewer');
		const OTHER_VIEWER = uid('user_other_viewer');

		/** An app authenticated as `userId` whose deployment grants viewers via the default role. */
		const viewerModeApi = (
			userId: ReturnType<typeof uid>,
			viewerMode?: 'static' | 'ephemeral-sandbox',
			compute = makeFakeCompute(),
		) =>
			createTestApi({
				bucket,
				userId,
				compute,
				deps: { policy: { defaultRole: 'viewer', ...(viewerMode ? { viewerMode } : {}) } },
			}).request;

		it('static (the default): a viewer cannot start a session', async () => {
			const viewer = viewerModeApi(VIEWER);
			await expectError(await viewer('POST', sessionsPath()), 403, 'FORBIDDEN');
			expect(await createServices(bucket).sessions.listSessions(nid)).toHaveLength(0);
		});

		it('ephemeral-sandbox: a viewer gets a running session stamped ephemeral', async () => {
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox');
			const data = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));
			expect(data.status).toBe('running');
			expect(data.ephemeral).toBe(true);
			expect(data.user_id).toBe(VIEWER);

			const stored = await createServices(bucket).sessions.getSession(pid, data.session_id);
			expect(stored.ephemeral).toBe(true);
		});

		it('an editor session stays persisting even in ephemeral-sandbox mode', async () => {
			const editor = viewerModeApi(ACTOR, 'ephemeral-sandbox');
			const data = await expectOk<ApiSession>(await editor('POST', sessionsPath()));
			expect(data.ephemeral).toBeUndefined();
		});

		it('a viewer can heartbeat and stop their OWN ephemeral session; another viewer cannot', async () => {
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox');
			const { session_id: sid } = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));

			await expectOk(await viewer('POST', sessionsPath(`/${sid}/heartbeat`)));

			const other = viewerModeApi(OTHER_VIEWER, 'ephemeral-sandbox');
			await expectError(await other('POST', sessionsPath(`/${sid}/heartbeat`)), 403, 'FORBIDDEN');
			await expectError(await other('DELETE', sessionsPath(`/${sid}`)), 403, 'FORBIDDEN');

			await expectOk(await viewer('DELETE', sessionsPath(`/${sid}`)), 202);
			const stored = await createServices(bucket).sessions.getSession(pid, sid);
			expect(stored.status).toBe('terminated');
		});

		it('never mounts the bucket into an ephemeral sandbox (copy-only)', async () => {
			const { instance, calls } = makeFakeSandbox();
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox', fakeComputeFrom(instance));

			const data = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));
			expect(data.ephemeral).toBe(true);
			expect(calls.mountBucket).toHaveLength(0);
			// Copy-only: the workspace is written in (batched), never mounted.
			expect(calls.writeFiles.flat().length).toBeGreaterThan(0);
		});

		it('revoking the viewer role cuts heartbeat/stop of a live ephemeral session', async () => {
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox');
			const { session_id: sid } = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));

			// Same user, but the deployment no longer grants them any role (e.g. the
			// default role was dropped / membership revoked): ownership alone must
			// not keep the kernel alive.
			const revoked = createTestApi({
				bucket,
				userId: VIEWER,
				compute: makeFakeCompute(),
			}).request;
			// 404, not 403: with no role the project itself is hidden, and a hidden
			// project's session ids read as nonexistent.
			await expectError(await revoked('POST', sessionsPath(`/${sid}/heartbeat`)), 404, 'NOT_FOUND');
			await expectError(await revoked('DELETE', sessionsPath(`/${sid}`)), 404, 'NOT_FOUND');
		});

		it('a role change retires the old-class session instead of reusing it', async () => {
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox');
			const first = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));
			expect(first.ephemeral).toBe(true);

			// Promoted to editor (default role now editor): the ephemeral session must
			// not be reused — its edits would be silently discarded at teardown.
			const editor = createTestApi({
				bucket,
				userId: VIEWER,
				compute: makeFakeCompute(),
				deps: { policy: { defaultRole: 'editor', viewerMode: 'ephemeral-sandbox' } },
			}).request;
			const second = await expectOk<ApiSession>(await editor('POST', sessionsPath()));
			expect(second.reused).toBe(false);
			expect(second.session_id).not.toBe(first.session_id);
			expect(second.ephemeral).toBeUndefined();

			const stored = await createServices(bucket).sessions.getSession(pid, first.session_id);
			expect(stored.status).toBe('terminated');
		});

		it("a viewer cannot stop an editor's (persisting) session", async () => {
			const sid = await startSession();
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox');
			await expectError(await viewer('DELETE', sessionsPath(`/${sid}`)), 403, 'FORBIDDEN');
		});

		it('stopping an ephemeral session persists nothing (no version cut)', async () => {
			// The sandbox holds edits that a persisting teardown WOULD commit.
			const compute = makeFakeCompute({
				files: {
					'/workspace/notebook.py': 'print(2)  # viewer edit',
					'/workspace/__marimo__/notebook.html': '<html>x</html>',
				},
			});
			const viewer = viewerModeApi(VIEWER, 'ephemeral-sandbox', compute);
			const { session_id: sid } = await expectOk<ApiSession>(await viewer('POST', sessionsPath()));

			await expectOk(await viewer('DELETE', sessionsPath(`/${sid}`)), 202);

			expect(await createServices(bucket).notebooks.listVersions(pid, nid)).toHaveLength(1);
		});
	});

	describe('Workload Identity Federation', () => {
		const wifDeps = (
			exchange: NonNullable<TestWifOptions['exchange']>,
			defaultEnabled = false,
		): Partial<ApiDeps> => ({
			wif: makeTestWif({
				defaultEnabled,
				exchange,
				mint: async () => 'jwt.value',
				audience: 'coreweave-object-storage',
				storage: { endpoint: 'https://cwobject.com', region: 'us-east-1' },
			}),
		});

		const goodExchange = async () => ({
			accessKeyId: 'CWAK',
			secretAccessKey: 'sk',
			sessionToken: 'tok',
		});

		/** Opt the seeded project into federation. */
		const enableFederation = () =>
			createServices(bucket).projects.updateProject(pid, { federation: { enabled: true } }, ACTOR);

		it('injects federated S3 creds when WIF is on AND the project opted in', async () => {
			await enableFederation();
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: wifDeps(goodExchange),
			}).request;

			const data = await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(data.status).toBe('running');
			expect(calls.setEnvVars.filter((vars) => 'AWS_ACCESS_KEY_ID' in vars)).toHaveLength(1);
			expect(calls.setEnvVars[0]).toMatchObject({
				AWS_ACCESS_KEY_ID: 'CWAK',
				AWS_SECRET_ACCESS_KEY: 'sk',
				AWS_SESSION_TOKEN: 'tok',
				AWS_ENDPOINT_URL_S3: 'https://cwobject.com',
				AWS_REGION: 'us-east-1',
			});
		});

		it.each([undefined, false] as const)(
			'resolves the deployment default for override %s on the first session',
			async (enabled) => {
				if (enabled !== undefined)
					await createServices(bucket).projects.updateProject(
						pid,
						{ federation: { enabled } },
						ACTOR,
					);
				const { instance, calls } = makeFakeSandbox();
				const deps = wifDeps(goodExchange, true);
				const req = createTestApi({
					bucket,
					userId: ACTOR,
					compute: fakeComputeFrom(instance),
					deps,
				}).request;
				const data = await expectOk<ApiSession>(await req('POST', sessionsPath()));
				expect(data.status).toBe('running');
				expect(calls.setEnvVars.some((vars) => vars.AWS_ACCESS_KEY_ID === 'CWAK')).toBe(
					enabled === undefined,
				);
			},
		);

		it('does NOT inject when WIF is on but the project did not opt in', async () => {
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: wifDeps(goodExchange),
			}).request;

			await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(calls.setEnvVars.flatMap(Object.keys)).not.toContain('AWS_ACCESS_KEY_ID');
		});

		it('still provisions when the credential exchange fails (non-fatal)', async () => {
			await enableFederation();
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
				deps: wifDeps(async () => {
					throw new Error('bucket policy denied');
				}),
			}).request;

			const data = await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(data.status).toBe('running');
			expect(calls.setEnvVars.flatMap(Object.keys)).not.toContain('AWS_ACCESS_KEY_ID');
		});

		it("never injects creds into a viewer's ephemeral session, even when opted in", async () => {
			await enableFederation();
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: uid('user_viewer'),
				compute: fakeComputeFrom(instance),
				deps: {
					...wifDeps(goodExchange),
					policy: { defaultRole: 'viewer', viewerMode: 'ephemeral-sandbox' },
				},
			}).request;

			const data = await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(data.ephemeral).toBe(true);
			expect(calls.setEnvVars.flatMap(Object.keys)).not.toContain('AWS_ACCESS_KEY_ID');
		});

		describe('refreshable credentials endpoint', () => {
			afterEach(() => vi.restoreAllMocks());
			const expiration = new Date(Date.now() + 60 * 60_000).toISOString();
			const endpointApi = async (
				exchange: Mock<NonNullable<TestWifOptions['exchange']>> = vi.fn(async () => ({
					...(await goodExchange()),
					expiration,
				})),
				userId = ACTOR,
				subject?: TestApiOptions['subject'],
			) => {
				await enableFederation();
				const { instance, calls } = makeFakeSandbox();
				const api = createTestApi({
					bucket,
					userId,
					subject,
					compute: fakeComputeFrom(instance),
					deps: {
						sandbox: sandboxConfig({ appBaseUrl: 'https://hub.example.com' }),
						wif: makeTestWif({
							exchange,
							mint: async () => 'jwt.value',
							storage: { region: 'eu-west-1' },
							credentialsEndpoint: true,
						}),
					},
				});
				const session = await expectOk<ApiSession>(await api.request('POST', sessionsPath()));
				// Let the launch prime settle so each test counts only its own exchanges.
				await vi.waitFor(() => expect(exchange).toHaveBeenCalled());
				await new Promise((resolve) => setTimeout(resolve, 0));
				exchange.mockClear();
				const env = calls.setEnvVars.find((vars) => vars.AWS_CONTAINER_CREDENTIALS_FULL_URI)!;
				const signToken = (overrides: Partial<WifCredentialsTokenClaims>) =>
					mintWifCredentialsToken(api.deps.wif!.credentialsEndpoint!.keyMaterial, {
						projectId: pid,
						sessionId: session.session_id,
						userId,
						subject: { email: `${userId}@example.com`, credential: { kind: 'development' } },
						...overrides,
					});
				const fetchCreds = (authorization?: string) => {
					const url = new URL(env.AWS_CONTAINER_CREDENTIALS_FULL_URI);
					return api.app.request(url.pathname, {
						headers: { Authorization: authorization ?? env.AWS_CONTAINER_AUTHORIZATION_TOKEN },
					});
				};
				return { ...api, calls, exchange, fetchCreds, session, env, signToken };
			};

			it('injects the endpoint and a session token instead of static keys', async () => {
				const { calls, env } = await endpointApi();
				expect(new URL(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).pathname).toBe(
					'/api/wif/v1/credentials',
				);
				expect(env.AWS_CONTAINER_AUTHORIZATION_TOKEN).toBeTruthy();
				expect(env.AWS_REGION).toBe('eu-west-1');
				expect(calls.setEnvVars.flatMap(Object.keys)).not.toContain('AWS_ACCESS_KEY_ID');
			});

			it('primes the cache at launch so the first fetch needs no exchange', async () => {
				const { exchange, fetchCreds } = await endpointApi();
				expect((await fetchCreds()).status).toBe(200);
				expect(exchange).not.toHaveBeenCalled();
			});

			it('starts the session even when the launch prime fails', async () => {
				const exchange = vi
					.fn()
					.mockRejectedValueOnce(new Error('broker down'))
					.mockResolvedValue({ accessKeyId: 'AK', secretAccessKey: 'SK', expiration });
				const { fetchCreds, session } = await endpointApi(exchange);
				expect(session.status).toBe('running');
				expect((await fetchCreds()).status).toBe(200);
				expect(exchange).toHaveBeenCalledOnce();
			});

			it('serves container credentials and reuses cached credentials', async () => {
				const { exchange, fetchCreds } = await endpointApi();

				const res = await fetchCreds();
				expect(res.status).toBe(200);
				expect(res.headers.get('Cache-Control')).toBe('no-store');
				expect(await res.json()).toEqual({
					AccessKeyId: 'CWAK',
					SecretAccessKey: 'sk',
					Token: 'tok',
					Expiration: expiration,
				});
				expect((await fetchCreds()).status).toBe(200);
				expect(exchange).not.toHaveBeenCalled();
			});

			it('accepts a Bearer-prefixed token', async () => {
				const { fetchCreds, env } = await endpointApi();
				expect((await fetchCreds(`Bearer ${env.AWS_CONTAINER_AUTHORIZATION_TOKEN}`)).status).toBe(
					200,
				);
			});

			it('serves a session that is still starting', async () => {
				const { fetchCreds, session } = await endpointApi();
				const key = paths.session(pid, session.session_id as SessionId);
				const stored = JSON.parse(await (await bucket.get(key))!.text()) as Record<string, unknown>;
				await bucket.put(key, JSON.stringify({ ...stored, status: 'starting' }));
				expect((await fetchCreds()).status).toBe(200);
			});

			it('rejects a session whose sandbox was reclaimed', async () => {
				const { fetchCreds, session } = await endpointApi();
				await createServices(bucket).sessions.markSandboxReclaimed(
					pid,
					session.session_id as SessionId,
					new Date().toISOString(),
				);
				await expectError(await fetchCreds(), 403, 'FORBIDDEN');
			});

			it('stops minting for a removed member and resumes once re-added', async () => {
				await createServices(bucket).projects.addMember(
					pid,
					{ user_id: STRANGER },
					'editor',
					ACTOR,
				);
				const { fetchCreds, exchange } = await endpointApi(undefined, STRANGER);
				expect((await fetchCreds()).status).toBe(200);
				await createServices(bucket).projects.removeMember(pid, STRANGER, ACTOR);
				await expectError(await fetchCreds(), 403, 'FORBIDDEN');
				await createServices(bucket).projects.addMember(
					pid,
					{ user_id: STRANGER },
					'editor',
					ACTOR,
				);
				expect((await fetchCreds()).status).toBe(200);
				// The deny evicted the cached credentials too.
				expect(exchange).toHaveBeenCalledOnce();
			});

			it.each([undefined, 'invalid', '2020-01-01T00:00:00Z'])(
				'rejects unusable broker expiration: %s',
				async (expiration) => {
					const { fetchCreds } = await endpointApi(
						vi.fn(async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK', expiration })),
					);
					expect((await fetchCreds()).status).toBe(503);
				},
			);

			it.each([false, true])(
				'enforces authorization expiry before the lifecycle sweep (cached: %s)',
				async (cached) => {
					const { fetchCreds, exchange, session } = await endpointApi();
					if (cached) expect((await fetchCreds()).status).toBe(200);
					const deadline = Date.now() + Millis.seconds(10);
					await createServices(bucket).sessions.tightenAuthorizationDeadline(
						pid,
						session.session_id,
						new Date(deadline).toISOString(),
					);
					vi.spyOn(Date, 'now').mockReturnValue(deadline);
					expect((await fetchCreds()).status).toBe(403);
					expect(exchange).not.toHaveBeenCalled();
				},
			);

			it('rejects a suspended owner after a cache hit', async () => {
				const { fetchCreds, exchange, deps } = await endpointApi();
				expect((await fetchCreds()).status).toBe(200);
				await deps.services.identities.setSuspension(ACTOR, true);
				expect((await fetchCreds()).status).toBe(403);
				expect(exchange).not.toHaveBeenCalled();
			});

			it('bounds session authorization by token expiry even when its lifetime is extended', async () => {
				const { request, env, session } = await endpointApi();
				const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
				const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
					exp: number;
					iat: number;
				};
				const services = createServices(bucket);
				const stored = await services.sessions.getSession(pid, session.session_id);
				expect(Date.parse(stored.authorization_expires_at!)).toBe(claims.exp * 1000);
				expect(claims.exp - claims.iat).toBeLessThanOrEqual(7 * 24 * 60 * 60);
				expect(claims.exp - claims.iat).toBeGreaterThan(6 * 24 * 60 * 60);
				const extended = await services.sessions.extendExpiry(
					pid,
					session.session_id,
					new Date((claims.exp + 3600) * 1000).toISOString(),
				);
				expect(extended.authorization_expires_at).toBe(stored.authorization_expires_at);
				await expectOk<ApiSession>(await request('POST', sessionsPath()));
				expect(
					(await services.sessions.getSession(pid, session.session_id)).authorization_expires_at,
				).toBe(stored.authorization_expires_at);
			});

			it('bounds the token and session by an expiring launch credential', async () => {
				const credentialExpiresAt = Date.now() + 2 * 60 * 60_000;
				const { env, session, fetchCreds } = await endpointApi(undefined, ACTOR, {
					credential: {
						kind: 'development',
						expiresAt: new Date(credentialExpiresAt).toISOString(),
					},
				});
				const claims = JSON.parse(
					Buffer.from(env.AWS_CONTAINER_AUTHORIZATION_TOKEN.split('.')[1], 'base64url').toString(),
				) as { exp: number };
				expect(claims.exp * 1000).toBeLessThanOrEqual(credentialExpiresAt);
				const stored = await createServices(bucket).sessions.getSession(pid, session.session_id);
				expect(Date.parse(stored.authorization_expires_at!)).toBeLessThanOrEqual(
					credentialExpiresAt,
				);
				expect((await fetchCreds()).status).toBe(200);
				// The token expires no later than the session deadline, so it is rejected first.
				vi.spyOn(Date, 'now').mockReturnValue(credentialExpiresAt);
				await expectError(await fetchCreds(), 401, 'UNAUTHORIZED');
			});

			it('rejects a missing or forged token', async () => {
				const { fetchCreds } = await endpointApi();
				expect((await fetchCreds('')).status).toBe(401);
				expect((await fetchCreds('a.b.c')).status).toBe(401);
			});

			it.each([false, true])(
				'returns 404 when endpoint delivery is disabled (WIF configured: %s)',
				async (configured) => {
					const { app } = createTestApi({
						bucket,
						deps: { wif: configured ? makeTestWif() : undefined },
					});
					await expectError(await app.request('/api/wif/v1/credentials'), 404, 'NOT_FOUND');
				},
			);

			it.each([{ projectId: 'invalid' }, { sessionId: 'invalid' }, { userId: '' }])(
				'rejects signed tokens with invalid identifiers: %j',
				async (overrides) => {
					const { fetchCreds, exchange, signToken } = await endpointApi();
					const token = await signToken(overrides);
					await expectError(await fetchCreds(token), 401, 'UNAUTHORIZED');
					expect(exchange).not.toHaveBeenCalled();
				},
			);

			it('rejects a valid token bound to a different owner', async () => {
				const { fetchCreds, exchange, signToken } = await endpointApi();
				const token = await signToken({ userId: STRANGER });
				await expectError(await fetchCreds(token), 403, 'FORBIDDEN');
				expect(exchange).not.toHaveBeenCalled();
			});

			it('rejects a valid token for a missing session', async () => {
				const { fetchCreds, exchange, signToken } = await endpointApi();
				const token = await signToken({ sessionId: createSessionId() });
				await expectError(await fetchCreds(token), 403, 'FORBIDDEN');
				expect(exchange).not.toHaveBeenCalled();
			});

			it.each(['session', 'identity', 'project'] as const)(
				'fails closed when the %s read fails despite cached credentials',
				async (source) => {
					const { fetchCreds, exchange, deps } = await endpointApi();
					expect((await fetchCreds()).status).toBe(200);
					const error = new UnavailableError('storage unavailable');
					if (source === 'session')
						vi.spyOn(deps.services.sessions, 'getSession').mockRejectedValueOnce(error);
					if (source === 'identity')
						vi.spyOn(deps.services.identities, 'isSuspended').mockRejectedValueOnce(error);
					if (source === 'project')
						vi.spyOn(deps.services.projects, 'getProject').mockRejectedValueOnce(error);
					await expectError(await fetchCreds(), 503, 'SERVICE_UNAVAILABLE');
					expect((await fetchCreds()).status).toBe(200);
					expect(exchange).not.toHaveBeenCalled();
				},
			);

			it('exchanges fresh credentials after suspension is lifted', async () => {
				const { fetchCreds, exchange, deps } = await endpointApi();
				expect((await fetchCreds()).status).toBe(200);
				await deps.services.identities.setSuspension(ACTOR, true);
				await expectError(await fetchCreds(), 403, 'FORBIDDEN');
				await deps.services.identities.setSuspension(ACTOR, false);
				expect((await fetchCreds()).status).toBe(200);
				expect(exchange).toHaveBeenCalledOnce();
			});

			it('stops serving once the session ends', async () => {
				const { request, fetchCreds, session } = await endpointApi();
				expect((await fetchCreds()).status).toBe(200);
				await expectOk(await request('DELETE', sessionsPath(`/${session.session_id}`)), 202);
				expect((await fetchCreds()).status).toBe(403);
			});

			it('stops serving once the project opts out of federation', async () => {
				const { fetchCreds } = await endpointApi();
				await createServices(bucket).projects.updateProject(
					pid,
					{ federation: { enabled: false } },
					ACTOR,
				);
				expect((await fetchCreds()).status).toBe(403);
			});

			it('reports an exchange failure as unavailable and retries next time', async () => {
				const exchange = vi
					.fn()
					.mockRejectedValueOnce(new Error('prime denied'))
					.mockRejectedValueOnce(new Error('policy denied'))
					.mockResolvedValue({ accessKeyId: 'AK', secretAccessKey: 'SK', expiration });
				const { fetchCreds } = await endpointApi(exchange);
				expect((await fetchCreds()).status).toBe(503);
				expect((await fetchCreds()).status).toBe(200);
			});
		});

		it("never injects the credentials endpoint into a viewer's ephemeral session", async () => {
			await enableFederation();
			const exchange = vi.fn(goodExchange);
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: uid('user_viewer'),
				compute: fakeComputeFrom(instance),
				deps: {
					sandbox: sandboxConfig({ appBaseUrl: 'https://hub.example.com' }),
					wif: makeTestWif({ exchange, credentialsEndpoint: true }),
					policy: { defaultRole: 'viewer', viewerMode: 'ephemeral-sandbox' },
				},
			}).request;

			const data = await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(data.ephemeral).toBe(true);
			expect(
				calls.setEnvVars.flatMap(Object.keys).filter((name) => name.startsWith('AWS_')),
			).toEqual([]);
			expect(exchange).not.toHaveBeenCalled();
		});

		it('does not inject creds when WIF is unconfigured at the deployment', async () => {
			await enableFederation();
			const { instance, calls } = makeFakeSandbox();
			const req = createTestApi({
				bucket,
				userId: ACTOR,
				compute: fakeComputeFrom(instance),
			}).request;

			await expectOk<ApiSession>(await req('POST', sessionsPath()));
			expect(calls.setEnvVars.flatMap(Object.keys)).not.toContain('AWS_ACCESS_KEY_ID');
		});
	});
});
