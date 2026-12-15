import { describe, it, expect, vi } from 'vitest';
import { MemoryBucket, uid } from '@marimo-hub/core/testing';
import { createServices, DEFAULT_APP_POOL_POLICY } from '@marimo-hub/core';
import type { Authenticator } from '@marimo-hub/core';
import { createApi } from './createApi';
import { expectError, expectOk, makeTestDeps, makeTestWif, stubSourceControl } from './testing';

const authed: Authenticator = {
	authenticate: async () => ({
		id: uid('u'),
		email: 'u@example.com',
		credential: { kind: 'development' },
	}),
};

describe('GET /api/v1/capabilities', () => {
	it.each([undefined, 'notebook', 'app'] as const)(
		'reports project notebook target %s',
		async (projectNotebookTarget) => {
			const deps = makeTestDeps(new MemoryBucket(), {
				authenticator: authed,
				projectNotebookTarget,
			});
			expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
				project_notebook_target: projectNotebookTarget ?? 'notebook',
				viewer_mode: 'static',
				viewer_session_modes: [],
			});
		},
	);

	it('exposes app heartbeat cadence without internal presence or retirement timers', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		const data = await expectOk(
			await createApi(deps).request('/api/v1/capabilities'),
			'capabilities',
		);
		expect(data.app_pool).toEqual({ heartbeat_interval_seconds: 30 });
	});

	it.each([
		[8_000, 2],
		[1_000, 0.25],
		[240_000, 30],
	])(
		'advertises safe heartbeats for a %i ms visit lease',
		async (userLeaseMs, heartbeatSeconds) => {
			const deps = makeTestDeps(new MemoryBucket(), {
				authenticator: authed,
				policy: { appPool: { ...DEFAULT_APP_POOL_POLICY, userLeaseMs } },
			});
			expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
				app_pool: { heartbeat_interval_seconds: heartbeatSeconds },
			});
		},
	);

	it('reports federation available when WIF is configured', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed, wif: makeTestWif() });
		const res = await createApi(deps).request('/api/v1/capabilities');
		expect(await expectOk(res)).toMatchObject({
			federation: { available: true, default_enabled: false },
		});
	});

	it('reports the deployment federation default', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			wif: makeTestWif({ defaultEnabled: true }),
		});
		expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
			federation: { available: true, default_enabled: true },
		});
	});

	it('reports federation unavailable when WIF is not configured', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		const res = await createApi(deps).request('/api/v1/capabilities');
		expect(await expectOk(res)).toMatchObject({
			federation: { available: false, default_enabled: false },
		});
	});

	it('reports the configured viewer mode and its evaluated admission row, defaulting to static', async () => {
		const defaulted = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(
			await expectOk(await createApi(defaulted).request('/api/v1/capabilities')),
		).toMatchObject({ viewer_mode: 'static', viewer_session_modes: [] });

		const configured = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			policy: { viewerMode: 'ephemeral-sandbox' },
		});
		expect(
			await expectOk(await createApi(configured).request('/api/v1/capabilities')),
		).toMatchObject({
			viewer_mode: 'ephemeral-sandbox',
			viewer_session_modes: ['app', 'edit'],
		});

		const apps = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			policy: { viewerMode: 'applications' },
		});
		expect(await expectOk(await createApi(apps).request('/api/v1/capabilities'))).toMatchObject({
			viewer_mode: 'applications',
			viewer_session_modes: ['app'],
		});
	});

	it('reports the configured default role, null when members-only', async () => {
		const membersOnly = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(
			await expectOk(await createApi(membersOnly).request('/api/v1/capabilities')),
		).toMatchObject({ default_role: null });

		const open = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			policy: { defaultRole: 'editor' },
		});
		expect(await expectOk(await createApi(open).request('/api/v1/capabilities'))).toMatchObject({
			default_role: 'editor',
		});
	});

	it('reports configured source-control publisher and reader providers', async () => {
		const none = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(await expectOk(await createApi(none).request('/api/v1/capabilities'))).toMatchObject({
			source_control: {
				preview_providers: [],
				change_request_providers: [],
				sync_providers: [],
				pull_source_providers: [],
			},
		});

		const configured = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			sourceControl: stubSourceControl({
				publisher: { provider: 'github', openChangeRequest: vi.fn() },
				reader: {
					provider: 'github',
					supportsRepository: () => true,
					getBranchHead: vi.fn(),
					fetchWorkspace: vi.fn(),
					fetchGitDirectory: vi.fn(),
				},
			}),
		});
		expect(
			await expectOk(await createApi(configured).request('/api/v1/capabilities')),
		).toMatchObject({
			source_control: {
				preview_providers: [],
				change_request_providers: ['github'],
				sync_providers: ['github'],
				pull_source_providers: ['github'],
			},
		});
	});

	it.each([false, true])('advertises working branches only when enabled (%s)', async (enabled) => {
		const deps = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			sourceControl: {
				...stubSourceControl(),
				workingBranchesEnabled: enabled,
				workingBranchProviders: () => ['github'],
			},
		});
		const data = await expectOk(
			await createApi(deps).request('/api/v1/capabilities'),
			'capabilities',
		);
		if (enabled) expect(data.source_control.working_branch_providers).toEqual(['github']);
		else expect(data.source_control).not.toHaveProperty('working_branch_providers');
	});

	it.each([
		{ previews: undefined, resolveCommit: vi.fn(), expected: [] },
		{ previews: false, resolveCommit: vi.fn(), expected: [] },
		{ previews: true, resolveCommit: undefined, expected: [] },
		{ previews: true, resolveCommit: vi.fn(), expected: ['github'] },
	])(
		'advertises preview providers only for capable GitHub App readers: $expected',
		async ({ previews, resolveCommit, expected }) => {
			const deps = makeTestDeps(new MemoryBucket(), {
				authenticator: authed,
				sourceControl: stubSourceControl({
					reader: {
						provider: 'github',
						previews,
						resolveCommit,
						supportsRepository: () => true,
						getBranchHead: vi.fn(),
						fetchWorkspace: vi.fn(),
					},
				}),
			});
			expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
				source_control: { preview_providers: expected },
			});
		},
	);

	it('reports the role derived from the current OIDC session', async () => {
		const authenticator: Authenticator = {
			authenticate: async () => ({
				credential: { kind: 'development' },
				id: uid('group-user'),
				email: 'group-user@example.com',
				entitlements: ['default-role:editor'],
			}),
		};
		const deps = makeTestDeps(new MemoryBucket(), { authenticator });

		expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
			default_role: 'editor',
		});
	});

	it('reports a group-derived manager without treating them as a super admin', async () => {
		const authenticator: Authenticator = {
			authenticate: async () => ({
				credential: { kind: 'development' },
				id: uid('group-manager'),
				email: 'group-manager@example.com',
				entitlements: ['default-role:manager'],
			}),
		};
		const deps = makeTestDeps(new MemoryBucket(), { authenticator });
		const app = createApi(deps);

		expect(await expectOk(await app.request('/api/v1/capabilities'))).toMatchObject({
			default_role: 'manager',
		});
		expect(await expectOk(await app.request('/api/v1/me'))).toMatchObject({
			is_super_admin: false,
		});
	});

	it('reports the editor sandbox sharing, defaulting to shared', async () => {
		const defaulted = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(
			await expectOk(await createApi(defaulted).request('/api/v1/capabilities')),
		).toMatchObject({ editor_sandbox_sharing: 'shared' });
		const exclusive = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			policy: { editorSandboxSharing: 'exclusive' },
		});
		expect(
			await expectOk(await createApi(exclusive).request('/api/v1/capabilities')),
		).toMatchObject({ editor_sandbox_sharing: 'exclusive' });
	});

	it('reports deployment limits', async () => {
		const deps = makeTestDeps(new MemoryBucket(), {
			authenticator: authed,
			policy: { maxConcurrentSessionsPerUser: 3, maxAppsPerProject: 5 },
		});
		const data = await expectOk(
			await createApi(deps).request('/api/v1/capabilities'),
			'capabilities',
		);
		expect(data.limits).toEqual({
			max_concurrent_sessions_per_user: 3,
			max_apps_per_project: 5,
			max_request_bytes: 10 * 1024 * 1024,
			max_versions_per_notebook: 50,
			default_page_size: 100,
			max_page_size: 500,
		});
	});

	it('reports an unlimited session cap as null', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		const data = await expectOk(
			await createApi(deps).request('/api/v1/capabilities'),
			'capabilities',
		);
		expect(data.limits.max_concurrent_sessions_per_user).toBeNull();
	});

	it('reports the configured sandbox images, empty when none', async () => {
		const none = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(await expectOk(await createApi(none).request('/api/v1/capabilities'))).toMatchObject({
			sandbox_images: [],
		});

		const configured = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		configured.sandbox.images = ['img-a', 'img-b'];
		expect(
			await expectOk(await createApi(configured).request('/api/v1/capabilities')),
		).toMatchObject({ sandbox_images: ['img-a', 'img-b'] });
	});

	it('reports compute profiles and the editor override policy', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		deps.sandbox.computeProfiles = [
			{ name: 'small', resources: { cpu: 1, memoryBytes: 2 * 1024 ** 3 } },
			{ name: 'large', resources: { cpu: 8, gpu: 'A100:2' } },
		];
		deps.sandbox.computeProfileOverride = 'editors';

		expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
			compute_profiles: [
				{ name: 'small', cpu: 1, memory_bytes: 2 * 1024 ** 3 },
				{ name: 'large', cpu: 8, gpu: 'A100:2' },
			],
			compute_profile_override: 'editors',
		});
	});

	it('defaults compute profile capabilities to no profiles and no overrides', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
			compute_profiles: [],
			compute_profile_override: 'none',
		});
	});

	it('reports VS Code and managed OpenCode independently', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { authenticator: authed });
		deps.sandbox.surfaces = {
			vscode: {
				flavor: 'openvscode',
				start: 'on-demand',
				port: 8443,
				settings: {},
				extensionGallery: 'openvsx',
				embed: 'tab',
			},
			opencode: {
				start: 'eager',
				port: 4096,
				embed: 'iframe',
			},
		};
		deps.ai = {
			upstreamBaseUrl: 'https://provider.example/v1',
			upstreamApiKey: 'secret',
			model: 'gpt-test',
			signingSecret: 'signing-secret',
		};

		expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
			surfaces: [
				{ id: 'vscode', flavor: 'openvscode', start: 'on-demand', embed: 'tab' },
				{ id: 'opencode', start: 'eager', embed: 'iframe', managed_ai: true },
			],
		});
	});

	it('requires authentication (not a public endpoint)', async () => {
		const deps = makeTestDeps(new MemoryBucket(), { wif: makeTestWif() });
		const res = await createApi(deps).request('/api/v1/capabilities');
		await expectError(res, 401, 'UNAUTHORIZED');
	});
});

it('advertises configured workspace limits from the service', async () => {
	const bucket = new MemoryBucket();
	const workspaceLimits = { maxFileBytes: 1024, maxTotalBytes: 4096, maxFiles: 8 };
	const deps = makeTestDeps(bucket, {
		authenticator: authed,
		services: createServices(bucket, undefined, { workspaceLimits }),
	});
	expect(await expectOk(await createApi(deps).request('/api/v1/capabilities'))).toMatchObject({
		workspace_limits: { max_file_bytes: 1024, max_total_bytes: 4096, max_files: 8 },
	});
	const response = await createApi(deps).request(
		'/api/v1/projects/proj-0000000000000000/notebooks/nb-0000000000000000/workspace/files?path=data',
		{ method: 'PUT', body: new Uint8Array(1025) },
	);
	await expectError(response, 413, 'PAYLOAD_TOO_LARGE');
});

it('keeps direct requests at 25 MiB with a 1 GiB workspace limit', async () => {
	const bucket = new MemoryBucket();
	const workspaceLimits = { maxFileBytes: 1024 ** 3, maxTotalBytes: 1024 ** 3, maxFiles: 15000 };
	const app = createApi(
		makeTestDeps(bucket, {
			authenticator: authed,
			services: createServices(bucket, undefined, { workspaceLimits }),
		}),
	);
	expect(await expectOk(await app.request('/api/v1/capabilities'))).toMatchObject({
		workspace_limits: {
			single_put_max_bytes: 25 * 1024 ** 2,
			max_file_bytes: 1024 ** 3,
			max_total_bytes: 1024 ** 3,
			max_files: 15000,
		},
	});
	await expectError(
		await app.request(
			'/api/v1/projects/proj-0000000000000000/notebooks/nb-0000000000000000/workspace/files?path=data',
			{ method: 'PUT', body: 'x', headers: { 'content-length': String(25 * 1024 ** 2 + 1) } },
		),
		413,
		'PAYLOAD_TOO_LARGE',
	);
});
