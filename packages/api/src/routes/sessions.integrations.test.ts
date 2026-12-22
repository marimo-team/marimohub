import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	AesGcmSecretCodec,
	createServices,
	currentPublication,
	defaultRegistry,
	INTEGRATIONS_DIR,
	INTEGRATIONS_DIR_ENV,
	OrgIntegrationsStore,
	paths,
	ProjectIntegrationsStore,
	ProxyExposure,
	projectSessionEnv,
} from '@marimo-hub/core';
import type { IntegrationId, NotebookId, ProjectId } from '@marimo-hub/core';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox,
	makeFsSandbox,
	uid,
} from '@marimo-hub/core/testing';
import type { MemoryBucket } from '@marimo-hub/core/testing';
import { mergeSessionEnv } from '../sandboxEnv';
import {
	createInitializedBucket,
	createTestApi,
	expectError,
	expectOk,
	makeTestDeps,
	makeTestWif,
	expectCreatedSession,
} from '../testing';
import { mockRuntimeCapture } from '../testing/runtimeCapture';
import {
	failSandboxContextPublication,
	isSandboxContextCommand,
	readSandboxContexts,
} from '../testing/sandboxContext';
import type { SandboxConfig, WifConfig } from '../context';

const codec = new AesGcmSecretCodec({ kek: 'sBN3HR4/RHc81JkWZ794UoUuUnPEHvt7zvkBjjbTWk0=' });

describe('Session provisioning with integrations', () => {
	let bucket: MemoryBucket;
	let pid: ProjectId;
	let nid: NotebookId;
	const notebookInput = { title: 'NB', description: 'd', code: 'import marimo as mo' };

	beforeEach(async () => {
		bucket = await createInitializedBucket();
		const services = createServices(bucket);
		const project = await services.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
		pid = project.id;
		const notebook = await services.notebooks.createNotebook(pid, notebookInput, ACTOR);
		nid = notebook.id;
	});

	function api(
		store: ProjectIntegrationsStore,
		options: {
			userId?: ReturnType<typeof uid>;
			pat?: boolean;
			ephemeralViewer?: boolean;
			exclusiveEditor?: boolean;
			sandbox?: Partial<SandboxConfig>;
			fake?: Parameters<typeof makeFakeSandbox>[0];
			wif?: WifConfig;
		} = {},
	) {
		const sandbox = makeFakeSandbox(options.fake);
		const { request } = createTestApi({
			bucket,
			userId: options.userId ?? ACTOR,
			subject: options.pat
				? {
						credential: { kind: 'personal-access-token', grant: { actions: '*', projects: [pid] } },
					}
				: undefined,
			compute: fakeComputeFrom(sandbox.instance),
			deps: {
				integrations: store,
				wif: options.wif,
				sandbox: {
					...makeTestDeps(bucket).sandbox,
					appBaseUrl: 'https://hub.example.com',
					...options.sandbox,
				},
				...(options.ephemeralViewer
					? { policy: { defaultRole: 'viewer' as const, viewerMode: 'ephemeral-sandbox' as const } }
					: options.exclusiveEditor
						? {
								policy: {
									defaultRole: 'editor' as const,
									editorSandboxSharing: 'exclusive' as const,
								},
							}
						: {}),
			},
		});
		return { request, calls: sandbox.calls, instance: sandbox.instance };
	}

	function makeStore(withCodec = true) {
		return new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec: withCodec ? codec : undefined,
		});
	}

	async function customEnvApi(config: Record<string, unknown>) {
		const store = makeStore();
		await store.create(pid, { kind: 'custom_env', name: 'marimo-settings', config }, ACTOR);
		return api(store);
	}

	async function codeArtifactStore(method: 'static' | 'ambient' = 'static') {
		const resolve = vi.fn(async () => {
			throw new Error('private-aws-secret');
		});
		const store = new ProjectIntegrationsStore({
			bucket,
			registry: defaultRegistry(),
			codec,
			packageRegistryCredentials: { resolve },
			packageRegistryProbe: { fetch: vi.fn(), connect: vi.fn() },
		});
		await store.create(
			pid,
			{
				kind: 'aws_codeartifact',
				name: 'private',
				config: {
					domain: 'company',
					domain_owner: '123456789012',
					repository: 'python',
					auth:
						method === 'ambient'
							? { method }
							: { method, access_key_id: 'KEY', secret_access_key: 'private-aws-secret' },
				},
			},
			ACTOR,
		);
		return { store, resolve };
	}

	it.each([
		['token exchange', 'Package registry authentication failed.'],
		['WIF unavailable', 'CodeArtifact requires project AWS cloud access.'],
	] as const)(
		'stops session startup with a 503 when CodeArtifact fails: %s',
		async (failure, message) => {
			const { store, resolve } = await codeArtifactStore(
				failure === 'WIF unavailable' ? 'ambient' : 'static',
			);
			const { request, calls } = api(store);
			const error = await expectError(
				await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
				503,
			);
			expect(error.message).toBe(message);
			expect(JSON.stringify(error)).not.toContain('private-aws-secret');
			expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
			expect(calls.startProcess).toHaveLength(0);
			expect(resolve).toHaveBeenCalledTimes(failure === 'token exchange' ? 1 : 0);
		},
	);

	it('does not resolve CodeArtifact credentials for a restricted viewer', async () => {
		const { store, resolve } = await codeArtifactStore();
		const { request, calls } = api(store, {
			userId: uid('user_codeartifact_viewer'),
			ephemeralViewer: true,
		});
		await expectOk(await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`));
		expect(resolve).not.toHaveBeenCalled();
		expect(Object.assign({}, ...calls.setEnvVars).UV_INDEX_PRIVATE_PASSWORD).toBeUndefined();
	});

	it.each(['endpoint', 'mint failure', 'disabled', 'env'] as const)(
		'preserves WIF precedence over ambient S3 keys (%s)',
		async (delivery) => {
			await createServices(bucket).projects.updateProject(
				pid,
				{ federation: { enabled: delivery !== 'disabled' } },
				ACTOR,
			);
			const store = makeStore();
			await store.create(
				pid,
				{
					kind: 's3',
					name: 'lake',
					config: {
						ambient_env: true,
						region: 'us-east-1',
						auth: {
							method: 'static',
							access_key_id: 'integration-ak',
							secret_access_key: 'integration-sk',
							session_token: 'integration-token',
						},
					},
				},
				ACTOR,
			);
			const exchange = vi.fn(async () => ({ accessKeyId: 'wif-ak', secretAccessKey: 'wif-sk' }));
			const wif = makeTestWif({ credentialsEndpoint: delivery !== 'env', exchange });
			// Web Crypto rejects an empty HMAC key, exercising the best-effort mint failure path.
			if (delivery === 'mint failure') wif.credentialsEndpoint!.keyMaterial = '';
			const { request, calls } = api(store, { wif });
			await expectOk(await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`));
			const env = Object.assign({}, ...calls.setEnvVars);
			if (delivery === 'endpoint' || delivery === 'mint failure') {
				for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) {
					expect(env).not.toHaveProperty(key);
				}
			} else {
				expect(env.AWS_ACCESS_KEY_ID).toBe(delivery === 'env' ? 'wif-ak' : 'integration-ak');
			}
			if (delivery === 'endpoint') {
				expect(env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe(
					'https://hub.example.com/api/wif/v1/credentials',
				);
				expect(env.AWS_CONTAINER_AUTHORIZATION_TOKEN).toEqual(expect.any(String));
			} else {
				expect(env).not.toHaveProperty('AWS_CONTAINER_CREDENTIALS_FULL_URI');
				expect(env).not.toHaveProperty('AWS_CONTAINER_AUTHORIZATION_TOKEN');
			}
			// Endpoint mode primes the credential cache at launch, so every successful mint exchanges once.
			expect(exchange).toHaveBeenCalledTimes(delivery === 'env' || delivery === 'endpoint' ? 1 : 0);
		},
	);

	describe.each(['pinned', '*'] as const)('personal OAuth policy %s', (policy) => {
		it.each([
			['persistent exclusive editor through the proxy', 'exclusive', 'proxy', 'edit', true],
			[
				'temporary exclusive editor with kernel auth',
				'exclusive',
				'authenticated',
				'temporary',
				true,
			],
			['exclusive editor behind owner-only ingress', 'exclusive', 'ingress', 'edit', true],
			['unprotected direct editor', 'exclusive', 'direct', 'edit', false],
			['shared editor through the proxy', 'shared', 'proxy', 'edit', false],
			['pooled app on an exclusive deployment', 'exclusive', 'proxy', 'app', false],
			['restricted viewer editor', 'viewer', 'proxy', 'edit', false],
		] as const)(
			'provisions personal sign-in for the correct workload: %s',
			async (_, sharing, exposure, mode, allowed) => {
				const store = makeStore();
				const auth = {
					method: 'oauth2_device_code',
					client_id: 'hub',
					device_authorization_endpoint: 'https://id.example/device',
					token_endpoint: 'https://id.example/token',
				};
				await store.create(
					pid,
					{
						kind: 'iceberg_rest',
						name: 'analytics',
						config: { uri: 'https://data.example/catalog', storage: { scheme: 'catalog' }, auth },
					},
					ACTOR,
				);
				const { request, calls } = api(store, {
					exclusiveEditor: sharing === 'exclusive',
					ephemeralViewer: sharing === 'viewer',
					userId: sharing === 'viewer' ? uid('user_personal_oauth_viewer') : ACTOR,
					sandbox: {
						exposure: exposure === 'proxy' ? new ProxyExposure('test') : undefined,
						auth: exposure === 'authenticated' ? 'on' : 'off',
						personalOAuth: {
							ownerIngress: exposure === 'ingress',
							profiles:
								policy === 'pinned'
									? [
											{
												clientId: auth.client_id,
												deviceEndpoint: auth.device_authorization_endpoint,
												tokenEndpoint: auth.token_endpoint,
												resourceOrigin: 'https://data.example',
												verificationOrigins: ['https://id.example'],
											},
										]
									: '*',
						},
					},
				});
				const session = await expectCreatedSession(
					await request(
						'POST',
						`/projects/${pid}/notebooks/${nid}/sessions`,
						mode === 'temporary' ? { edit_intent: 'temporary' } : { mode },
					),
				);
				const env = Object.assign({}, ...calls.setEnvVars);
				const path = `${INTEGRATIONS_DIR}/personal-oauth/iceberg_rest/analytics.json`;
				const descriptor = calls.writeFile.find((file) => file.path === path);
				if (allowed) {
					expect(env.MARIMOHUB_ICEBERG_REST_ANALYTICS_PERSONAL_OAUTH).toBe(path);
					expect(JSON.parse(String(descriptor?.content))).toMatchObject({
						session_id: session.session_id,
						connection: { uri: 'https://data.example/catalog' },
						verification_origins: policy === 'pinned' ? ['https://id.example'] : '*',
					});
					await vi.waitFor(() =>
						expect(readSandboxContexts(calls)).toContainEqual(
							expect.objectContaining({ personal_oauth_session: session.session_id }),
						),
					);
				} else {
					expect(env.MARIMOHUB_ICEBERG_REST_ANALYTICS_PERSONAL_OAUTH).toBeUndefined();
					expect(descriptor).toBeUndefined();
				}
			},
		);
	});

	it('denies a same-owner PAT reuse and kernel URLs after an interactive personal OAuth launch', async () => {
		const store = makeStore();
		const options = {
			exclusiveEditor: true,
			sandbox: { personalOAuth: { profiles: '*' as const, ownerIngress: true } },
		};
		const url = `/projects/${pid}/notebooks/${nid}/sessions`;
		const { session_id } = await expectCreatedSession(
			await api(store, options).request('POST', url, { mode: 'edit' }),
		);
		const token = api(store, { ...options, pat: true });
		await expectError(await token.request('POST', url, { mode: 'edit' }), 403);
		const view = await expectOk(await token.request('GET', `${url}/${session_id}`), 'sessions.get');
		expect(view.can.attach).toBe(false);
		expect(view.can.surfaces?.vscode).toBe(false);
		expect(view.sandbox_url).toBeUndefined();
		const surface = `${url}/${session_id}/surfaces/opencode`;
		await expectError(await token.request('POST', surface, {}), 403);
		const changed = api(store, {
			...options,
			sandbox: {
				auth: 'on',
				personalOAuth: { profiles: '*', ownerIngress: false },
				surfaces: { opencode: { start: 'on-demand', port: 8081, embed: 'tab' } },
			},
		});
		await expectError(await changed.request('POST', surface, {}), 403, 'SURFACE_FORBIDDEN');
	});

	describe('Studio', () => {
		const view = 'studio/notebook/dashboard/index.html';
		const cache = 'studio/notebook/cache';
		const manifest = 'studio/notebook/dashboard/view.toml';
		const sessionsPath = (id: NotebookId) => `/projects/${pid}/notebooks/${id}/sessions`;
		let store: ProjectIntegrationsStore;
		let studioId: IntegrationId;

		beforeEach(async () => {
			store = makeStore();
			const studio = await store.create(
				pid,
				{ kind: 'marimo_studio', name: 'studio', config: {} },
				ACTOR,
			);
			studioId = studio.id;
		});
		afterEach(() => {
			vi.restoreAllMocks();
		});

		async function start(
			sandbox: Partial<SandboxConfig> = {},
			id = nid,
			mode: 'edit' | 'app' = 'edit',
		) {
			const client = api(store, { sandbox });
			const target = sessionsPath(id);
			const session = await expectCreatedSession(await client.request('POST', target, { mode }));
			return {
				...client,
				session,
				command: client.calls.startProcess[0].cmd,
				stop: `${target}/${session.session_id}?wait=true`,
				view: client.calls.writeFile.find((file) => file.path === `/workspace/${view}`)?.content,
			};
		}

		function prepareCapture(instance: ReturnType<typeof makeFakeSandbox>['instance']) {
			const sandbox = makeFsSandbox({
				files: {
					'notebook.py': notebookInput.code,
					[view]: 'dashboard',
					[manifest]: '',
					[`${cache}/CACHEDIR.TAG`]: '',
					[`${cache}/bundle.js`]: 'cached',
				},
			});
			instance.listFiles = sandbox.instance.listFiles;
			instance.readFileBounded = sandbox.instance.readFileBounded;
			instance.readFile = sandbox.instance.readFile;
			mockRuntimeCapture();
			return sandbox.fs;
		}

		it('automatically versions Studio views and keeps them when Studio is disabled', async () => {
			const editor = await start();
			prepareCapture(editor.instance);
			await store.update(pid, studioId, { enabled: false }, ACTOR);
			await expectOk(await editor.request('DELETE', editor.stop));
			const source = await createServices(bucket).notebooks.getNotebookSource(pid, nid);
			expect(currentPublication(source)?.supporting?.roots).toEqual(['studio/notebook']);
			const app = await start({}, nid, 'app');
			expect(app.view).toEqual(new TextEncoder().encode('dashboard'));
			expect(app.calls.writeFile.some(({ path }) => path.startsWith(`/workspace/${cache}/`))).toBe(
				false,
			);
		});

		it.each(['disabled', 'no view', 'cached', 'staged'] as const)(
			'leaves unrelated folders alone (%s)',
			async (reason) => {
				if (reason === 'disabled') await store.update(pid, studioId, { enabled: false }, ACTOR);
				const editor = await start();
				const fs = prepareCapture(editor.instance);
				if (reason === 'no view' || reason === 'staged') fs.delete(manifest);
				if (reason === 'staged') {
					fs.set(
						`studio/notebook/.marimo-studio-stage-${'a'.repeat(32)}/view.toml`,
						new Uint8Array(),
					);
				}
				if (reason === 'cached') fs.set('studio/notebook/dashboard/CACHEDIR.TAG', new Uint8Array());
				fs.set('studio/another/report/view.toml', new Uint8Array());
				await expectOk(await editor.request('DELETE', editor.stop));
				const { notebooks } = createServices(bucket);
				const source = await notebooks.getNotebookSource(pid, nid);
				expect(currentPublication(source)?.supporting).toBeUndefined();
				expect((await start()).view).toBeUndefined();
			},
		);

		it.each(['src/nested', 'src'])(
			'resolves a matching project in %s from the paused workspace',
			async (directory) => {
				const { notebooks } = createServices(bucket);
				const entry = 'src/nested/report.py';
				const notebook = await notebooks.createNotebook(
					pid,
					{ ...notebookInput, entry_notebook: entry },
					ACTOR,
				);
				const editor = await start({}, notebook.id);
				const fs = prepareCapture(editor.instance);
				const encode = (value: string) => new TextEncoder().encode(value);
				fs.set(entry, encode(notebookInput.code));
				fs.set(
					'pyproject.toml',
					encode(`[tool.marimo-studio]\nnotebook = "${entry}"\nview_root = "other"`),
				);
				fs.set('src/nested/pyproject.toml', encode('[tool.marimo-studio]\nnotebook = "other.py"'));
				fs.set(
					`${directory}/pyproject.toml`,
					encode(
						`[tool.marimo-studio]\nnotebook = "${entry.slice(directory.length + 1)}"\nview_root = "views"`,
					),
				);
				const root = `${directory}/views`;
				fs.set(`${root}/chart/view.toml`, encode('view'));
				fs.set('other/chart/view.toml', encode('other'));
				await expectOk(await editor.request('DELETE', editor.stop));
				const source = await notebooks.getNotebookSource(pid, notebook.id);
				expect(currentPublication(source)?.supporting?.roots).toEqual([root]);
				const app = await start({}, notebook.id, 'app');
				expect(app.calls.writeFile).toContainEqual(
					expect.objectContaining({
						path: `/workspace/${root}/chart/view.toml`,
						content: encode('view'),
					}),
				);
			},
		);

		it('discovers a custom view_root from edits made during the same session', async () => {
			const editor = await start();
			const fs = prepareCapture(editor.instance);
			const code = '# /// script\n# [tool.marimo-studio]\n# view_root = "reports/views"\n# ///\n';
			fs.set('notebook.py', new TextEncoder().encode(code));
			fs.set('reports/views/chart/view.toml', new Uint8Array());
			fs.set('reports/views/.owners/chart.toml', new TextEncoder().encode('owner'));
			await expectOk(await editor.request('DELETE', editor.stop));
			const app = await start({}, nid, 'app');
			expect(app.view).toBeUndefined();
			expect(app.calls.writeFile).toContainEqual(
				expect.objectContaining({
					path: '/workspace/reports/views/.owners/chart.toml',
					content: new TextEncoder().encode('owner'),
				}),
			);
		});

		it('repairs an unchanged Studio view lost from storage before normal stop', async () => {
			const { notebooks } = createServices(bucket);
			const bytes = new TextEncoder().encode('dashboard');
			await notebooks.commitSession(
				pid,
				nid,
				{
					code: notebookInput.code,
					supportingRoots: ['studio/notebook'],
					supportingFiles: new Map([
						[view, bytes],
						[manifest, new Uint8Array()],
					]),
				},
				ACTOR,
			);
			const before = await notebooks.getNotebookSource(pid, nid);
			const editor = await start();
			expect(editor.view).toEqual(bytes);
			prepareCapture(editor.instance);
			const version = paths.project(pid).notebook(nid).version(before.current_version_id!);
			await bucket.delete(version.workspaceFile(view));
			await expectOk(await editor.request('DELETE', editor.stop));
			const after = await notebooks.getNotebookSource(pid, nid);
			expect(after.current_version_id).not.toBe(before.current_version_id);
			expect((await start({}, nid, 'app')).view).toEqual(bytes);
		});

		it('retains the editor on a failed versioned file read even without workspace persistence', async () => {
			const { notebooks } = createServices(bucket);
			const before = await notebooks.getNotebookSource(pid, nid);
			const editor = await start();
			prepareCapture(editor.instance);
			vi.spyOn(editor.instance, 'listFiles').mockRejectedValue(new Error('Listing unavailable'));
			await expectError(
				await editor.request('DELETE', editor.stop),
				409,
				'SESSION_PERSISTENCE_REQUIRED',
			);
			expect(editor.calls.destroy).toBe(0);
			expect((await notebooks.getNotebookSource(pid, nid)).current_version_id).toBe(
				before.current_version_id,
			);
		});

		it('allows retry after disabling an incompatible Studio version', async () => {
			const reason = 'No solution found: marimo-studio requires marimo==0.25.2';
			const failed = api(store, {
				fake: {
					failWaitForPort: new Error('process exited (code 1) before port 2718 was ready.'),
					logs: { stdout: '', stderr: reason },
				},
			});
			const error = await expectError(
				await failed.request('POST', sessionsPath(nid)),
				503,
				'SERVICE_UNAVAILABLE',
			);
			expect(error.message).toContain(reason);
			expect(failed.calls.startProcess).toHaveLength(1);
			expect(failed.calls.destroy).toBeGreaterThan(0);
			const [record] = await createServices(bucket).sessions.listSessions(nid);
			expect(record).toMatchObject({ status: 'failed', error: { message: error.message } });
			await store.update(pid, studioId, { enabled: false }, ACTOR);
			const retry = await start();
			expect(retry.command).not.toMatch(/marimo-studio|--watch/);
		});

		it('reports persistence even if the sandbox context write fails', async () => {
			const { request, instance, calls } = api(store, {
				sandbox: { surfaces: { opencode: { start: 'on-demand', port: 8081, embed: 'tab' } } },
			});
			const failure = failSandboxContextPublication(instance, 'command-throw');

			const session = await expectCreatedSession(await request('POST', sessionsPath(nid)));
			expect(session).toMatchObject({
				status: 'running',
				persistence_mode: 'source',
				integrations: [expect.objectContaining({ kind: 'marimo_studio' })],
			});
			expect(failure.mock.calls.some(([cmd]) => isSandboxContextCommand(cmd))).toBe(true);
			expect(calls.startProcess[0].cmd.match(/--watch/g)).toHaveLength(1);
		});

		it('retains the editor until a required workspace capture succeeds', async () => {
			const sandbox = { persistWorkspace: 'workspace', requireWorkspaceOnStop: true } as const;
			const { request, calls, instance, session, stop } = await start(sandbox);
			const fs = prepareCapture(instance);
			fs.set('other.txt', new TextEncoder().encode('other'));
			const read = instance.readFileBounded!.bind(instance);
			const unavailable = vi
				.spyOn(instance, 'readFileBounded')
				.mockImplementation(async (path, options) => {
					if (path === '/workspace/other.txt') throw new Error('Storage unavailable');
					return read(path, options);
				});
			await expectError(await request('DELETE', stop), 409, 'SESSION_PERSISTENCE_REQUIRED');
			expect(calls.destroy).toBe(0);
			const retained = await createServices(bucket).sessions.getSession(pid, session.session_id);
			expect(retained.stop).toMatchObject({
				outcome: 'retained',
				failure: { code: 'WORKSPACE_CAPTURE_FAILED' },
			});
			unavailable.mockRestore();
			const retry = `${stop}&previous_attempt_id=${retained.stop!.id}`;
			await expectError(await request('DELETE', retry), 409, 'CONFLICT');
			expect(calls.destroy).toBe(0);
			await expectOk(
				await request('DELETE', retry, undefined, { 'Idempotency-Key': 'retry-studio' }),
			);
			expect(calls.destroy).toBe(1);
			const reopened = await start(sandbox);
			expect(reopened.view).toEqual(new TextEncoder().encode('dashboard'));
		});

		it.each([
			{ persistWorkspace: 'source', imported: false, expected: 'source' },
			{ persistWorkspace: 'workspace', imported: false, expected: 'workspace' },
			{ persistWorkspace: 'source', imported: true, expected: 'workspace' },
		] as const)(
			'matches the advertised persistence policy on stop and reopen: %j',
			async ({ persistWorkspace, imported, expected }) => {
				const { notebooks } = createServices(bucket);
				const sandbox = { persistWorkspace };
				if (imported) {
					const folder = await notebooks.createNotebook(
						pid,
						{ ...notebookInput, entry_notebook: 'notebook.py' },
						ACTOR,
					);
					nid = folder.id;
				}
				const { request, calls, instance, session, command, stop } = await start(sandbox);
				expect(command).toContain('--watch');
				expect(command).toContain('marimo-studio[deno]==0.4.2');
				expect(session.persistence_mode).toBe(expected);
				expect(readSandboxContexts(calls)[0].persistence_mode).toBe(expected);
				expect(
					await expectOk(await request('GET', `${sessionsPath(nid)}/${session.session_id}`)),
				).toMatchObject({
					persistence_mode: expected,
				});

				prepareCapture(instance);
				await expectOk(await request('DELETE', stop));
				const restored = await start(sandbox);
				expect(restored.view).toEqual(new TextEncoder().encode('dashboard'));
				expect(
					restored.calls.writeFile.some(({ path }) => path.startsWith(`/workspace/${cache}/`)),
				).toBe(false);

				const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
				const app = await start(sandbox, copy.id, 'app');
				expect(app.view).toEqual(new TextEncoder().encode('dashboard'));
				expect(app.command).not.toContain('--watch');
				expect(readSandboxContexts(app.calls)[0].persistence_mode).toBe('none');
			},
		);
	});

	it('injects integration env + files into the sandbox and pins the audit trail', async () => {
		const store = makeStore();
		await store.create(
			pid,
			{
				kind: 'postgres',
				name: 'prod',
				config: { host: 'db.internal', database: 'db', username: 'u', password: 'pw' },
			},
			ACTOR,
		);
		const { request, calls } = api(store);
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);

		expect(session.integrations).toEqual([
			{ id: expect.stringMatching(/^intg-/), name: 'prod', kind: 'postgres', version: 1 },
		]);

		const env = Object.assign({}, ...calls.setEnvVars);
		expect(env.MARIMOHUB_PG_PROD_URL).toContain('db.internal');
		expect(env[INTEGRATIONS_DIR_ENV]).toBe(INTEGRATIONS_DIR);

		const written = calls.writeFile.map((f) => f.path);
		expect(written).toContain(`${INTEGRATIONS_DIR}/postgres/prod.json`);
		expect(written).toContain(`${INTEGRATIONS_DIR}/manifest.json`);

		// The integration layer merges UNDER the marimo-config layer; folding it in
		// must not drop that layer's fallback vars.
		expect(Object.assign({}, ...calls.setEnvDefaults)).toMatchObject({
			XDG_CACHE_HOME: '/tmp/marimohub-cache',
			XDG_STATE_HOME: '/tmp/marimohub-state',
		});
	});

	it('applies project marimo settings as defaults the image and Hub can override', async () => {
		const { request, calls } = await customEnvApi({
			vars: { MARIMO_SQL_DEFAULT_LIMIT: '50', MY_FLAG: 'on' },
			secrets: [{ name: 'MARIMO_LENS_TOKEN', value: 'lens-token' }],
			secret_bundles: [
				{ name: 'MARIMO_SETTINGS', prefix: 'MARIMO_', value: '{"OUTPUT_MAX_BYTES":1000000}' },
			],
		});
		await expectOk(await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`));
		const forced = Object.assign({}, ...calls.setEnvVars);
		expect(forced).toMatchObject({ MY_FLAG: 'on', XDG_CONFIG_HOME: '/tmp/marimohub-config' });
		expect(Object.keys(forced).filter((name) => name.startsWith('MARIMO_'))).toEqual([]);
		expect(Object.assign({}, ...calls.setEnvDefaults)).toMatchObject({
			MARIMO_SQL_DEFAULT_LIMIT: '50',
			MARIMO_LENS_TOKEN: 'lens-token',
			MARIMO_OUTPUT_MAX_BYTES: '1000000',
		});
	});

	it('keeps a Hub-set marimo variable forced over the project default', () => {
		const env = mergeSessionEnv(projectSessionEnv({ vars: { MARIMO_OUTPUT_MAX_BYTES: '1' } }), {
			vars: { MARIMO_OUTPUT_MAX_BYTES: '2' },
		});
		expect(env.vars).toEqual({ MARIMO_OUTPUT_MAX_BYTES: '2' });
		expect(env.defaults).toEqual({ MARIMO_OUTPUT_MAX_BYTES: '1' });
	});

	it.each(['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', '_MARIMO_DISABLE_AUTH_ON_VIRTUAL_FILES'])(
		'rejects a project variable named %s',
		async (name) => {
			await expect(customEnvApi({ vars: { [name]: '/project' } })).rejects.toThrow(
				`Environment variable name "${name}" is reserved.`,
			);
		},
	);

	it('skips disabled integrations', async () => {
		const store = makeStore();
		const created = await store.create(
			pid,
			{ kind: 'custom_env', name: 'flags', config: { vars: { MY_FLAG: 'on' } } },
			ACTOR,
		);
		await store.update(pid, created.id, { enabled: false }, ACTOR);

		const { request, calls } = api(store);
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);
		expect(session.integrations).toBeUndefined();
		const env = Object.assign({}, ...calls.setEnvVars);
		expect(env.MY_FLAG).toBeUndefined();
	});

	it('does not inject integrations into a viewer ephemeral session', async () => {
		const store = makeStore();
		await store.create(
			pid,
			{ kind: 'custom_env', name: 'flags', config: { vars: { MY_FLAG: 'on' } } },
			ACTOR,
		);
		const { request, calls } = api(store, {
			userId: uid('user_ephemeral_integration_viewer'),
			ephemeralViewer: true,
		});
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);

		expect(session.ephemeral).toBe(true);
		expect(session.integrations).toBeUndefined();
		expect(Object.assign({}, ...calls.setEnvVars).MY_FLAG).toBeUndefined();
		expect(calls.writeFile.map((file) => file.path)).not.toContain(
			`${INTEGRATIONS_DIR}/manifest.json`,
		);
	});

	it('injects integrations into a temporary editor sandbox', async () => {
		const store = makeStore();
		await store.create(
			pid,
			{ kind: 'custom_env', name: 'flags', config: { vars: { MY_FLAG: 'on' } } },
			ACTOR,
		);

		const owner = api(store, { exclusiveEditor: true });
		await expectOk(await owner.request('POST', `/projects/${pid}/notebooks/${nid}/sessions`));

		const { request, calls } = api(store, {
			userId: uid('user_temporary_integration_editor'),
			exclusiveEditor: true,
		});
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`, {
				edit_intent: 'temporary',
			}),
		);

		expect(session.ephemeral).toBe(true);
		expect(session.integrations).toEqual([
			{ id: expect.stringMatching(/^intg-/), name: 'flags', kind: 'custom_env', version: 1 },
		]);
		expect(Object.assign({}, ...calls.setEnvVars).MY_FLAG).toBe('on');
		expect(calls.writeFile.map((file) => file.path)).toContain(`${INTEGRATIONS_DIR}/manifest.json`);
	});

	it.each([
		['MARIMO', 'HUB_SETTING'],
		['MARIMO_', 'VERSION'],
		['_MARIMO_', 'DISABLE_AUTH_ON_VIRTUAL_FILES'],
		['XDG_', 'CONFIG_HOME'],
		['MARIMO_', 'INVALID-NAME'],
	])('rejects session creation when a secret bundle expands to %s%s', async (prefix, key) => {
		const { request, calls } = await customEnvApi({
			vars: { MARIMO_OUTPUT_MAX_BYTES: '1' },
			secret_bundles: [
				{ name: 'SETTINGS', prefix, value: JSON.stringify({ [key]: 'private-value' }) },
			],
		});
		const error = await expectError(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
			422,
		);
		expect(error.message).toBe('Integration "marimo-settings" could not be rendered.');
		expect(calls.setEnvVars).toHaveLength(0);
		expect(calls.startProcess).toHaveLength(0);
	});

	it('fails the session CLOSED when a configured integration cannot render', async () => {
		// Write with a codec, then render through a deployment that cannot decrypt it.
		await makeStore().create(
			pid,
			{
				kind: 'postgres',
				name: 'prod',
				config: { host: 'h', database: 'd', username: 'u', password: 'pw' },
			},
			ACTOR,
		);
		const { request, calls } = api(makeStore(false));
		await expectError(await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`), 422);
		expect(calls.setEnvVars).toHaveLength(0);
		expect(calls.writeFile).toEqual([
			{
				path: expect.stringMatching(/^\/tmp\/marimohub-bridge\/[^/]+\/marimo-bridge\.py$/),
				content: makeTestDeps(bucket).sandbox.notebookBridge!.files[0].content,
			},
		]);
		expect(calls.startProcess).toHaveLength(0);
	});

	it('fails the session CLOSED when an INHERITED org integration cannot render', async () => {
		// The project has no integrations of its own — the broken config comes
		// entirely from the org tier, and its blast radius is every project.
		const org = new OrgIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		await org.create(
			{
				kind: 'postgres',
				name: 'warehouse',
				config: { host: 'h', database: 'd', username: 'u', password: 'pw' },
			},
			ACTOR,
		);
		const { request, calls } = api(makeStore(false));
		await expectError(await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`), 422);
		expect(calls.setEnvVars).toHaveLength(0);
		expect(calls.writeFile).toEqual([
			{
				path: expect.stringMatching(/^\/tmp\/marimohub-bridge\/[^/]+\/marimo-bridge\.py$/),
				content: makeTestDeps(bucket).sandbox.notebookBridge!.files[0].content,
			},
		]);
		expect(calls.startProcess).toHaveLength(0);

		// The per-project escape hatch: a disabled same-name project instance
		// opts this project out of the broken org integration entirely.
		const projectStore = makeStore(false);
		const override = await projectStore.create(
			pid,
			{ kind: 'custom_env', name: 'warehouse', config: { vars: {} } },
			ACTOR,
		);
		await projectStore.update(pid, override.id, { enabled: false }, ACTOR);
		const optedOut = api(makeStore(false));
		const session = await expectCreatedSession(
			await optedOut.request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);
		expect(session.integrations).toBeUndefined();
	});

	it('renders inherited org integrations into the session and pins them', async () => {
		const options = { bucket, registry: defaultRegistry(), codec };
		const org = new OrgIntegrationsStore(options);
		await org.create(
			{ kind: 'custom_env', name: 'org-flags', config: { vars: { ORG_FLAG: 'on' } } },
			ACTOR,
		);
		const store = makeStore();
		await store.create(
			pid,
			{ kind: 'custom_env', name: 'flags', config: { vars: { MY_FLAG: 'on' } } },
			ACTOR,
		);

		const { request, calls } = api(store);
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);
		expect(session.integrations).toEqual([
			{ id: expect.stringMatching(/^intg-/), name: 'flags', kind: 'custom_env', version: 1 },
			{ id: expect.stringMatching(/^intg-/), name: 'org-flags', kind: 'custom_env', version: 1 },
		]);
		const env = Object.assign({}, ...calls.setEnvVars);
		expect(env.ORG_FLAG).toBe('on');
		expect(env.MY_FLAG).toBe('on');
	});

	it('keeps exported files but resolves the destination connection after a notebook move', async () => {
		const { projects, notebooks } = createServices(bucket);
		const target = await projects.createProject({ name: 'Target', description: '' }, ACTOR);
		const store = makeStore();
		const org = new OrgIntegrationsStore({ bucket, registry: defaultRegistry(), codec });
		const config = { host: 'shared.internal', database: 'db', username: 'u', password: 'pw' };
		const inherited = await org.create({ kind: 'postgres', name: 'prod', config }, ACTOR);
		const local = await store.create(
			pid,
			{
				kind: 'postgres',
				name: 'prod',
				config: { ...config, host: 'source.internal' },
			},
			ACTOR,
		);
		const exported = new TextEncoder().encode('retained result');
		await notebooks.workspace.write(pid, nid, 'export.csv', exported, ACTOR);
		const { meta } = await notebooks.getNotebook(pid, nid);
		const { request, calls } = api(store);
		await expectOk(
			await request(
				'POST',
				`/projects/${pid}/notebooks/${nid}/move`,
				{ destination_project_id: target.id },
				{ 'If-Match': `"${meta.updated_at}"` },
			),
			'notebooks.move',
		);

		expect((await notebooks.workspace.read(target.id, nid, 'export.csv')).bytes).toEqual(exported);
		await expectError(await request('GET', `/projects/${target.id}/integrations/${local.id}`), 404);
		const session = await expectCreatedSession(
			await request('POST', `/projects/${target.id}/notebooks/${nid}/sessions`),
		);
		expect(session.integrations).toMatchObject([{ id: inherited.id, version: 1 }]);
		expect(Object.assign({}, ...calls.setEnvVars).MARIMOHUB_PG_PROD_URL).toContain(
			'shared.internal',
		);
		expect(JSON.stringify(calls.setEnvVars)).not.toContain('source.internal');
	});

	it('a same-name project integration overrides the inherited org config', async () => {
		const options = { bucket, registry: defaultRegistry(), codec };
		const org = new OrgIntegrationsStore(options);
		await org.create(
			{ kind: 'custom_env', name: 'flags', config: { vars: { SOURCE: 'org' } } },
			ACTOR,
		);
		const store = makeStore();
		await store.create(
			pid,
			{ kind: 'custom_env', name: 'flags', config: { vars: { SOURCE: 'project' } } },
			ACTOR,
		);

		const { request, calls } = api(store);
		const session = await expectCreatedSession(
			await request('POST', `/projects/${pid}/notebooks/${nid}/sessions`),
		);
		expect(session.integrations).toHaveLength(1);
		expect(Object.assign({}, ...calls.setEnvVars).SOURCE).toBe('project');
	});
});
