import { MAX_WORKSPACE_FILE_BYTES } from '@marimo-hub/core/constants';
import { createRoute, z } from '@hono/zod-openapi';
import {
	APP_HEARTBEAT_INTERVAL_MS,
	DEFAULT_APP_POOL_POLICY,
	DEFAULT_SANDBOX_STARTUP_TIMEOUT_MS,
	isSuperAdmin,
	MAX_REQUEST_BYTES,
	DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
	MAX_VERSIONS,
	Millis,
	PROJECT_ALERT_KINDS,
	viewerSessionModes,
} from '@marimo-hub/core';
import {
	canDeploymentAction,
	CapabilitiesResponseSchema,
	createApp,
	DeploymentInfoResponseSchema,
	errorResponses,
	jsonContent,
	MeResponseSchema,
	ok,
	toComputeResourcesResponse,
	subjectDefaultRole,
} from '../shared';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../pagination';
import { surfaceCapabilities } from './sessionSurfaces';
import { chatAvailable } from '../chat/access';
import { publicMarimoAssetUrl } from '../marimoAssets';

/**
 * System routes: current user (`/api/v1/me`), deployment metadata (`/api/v1/version`),
 * and capability flags (`/api/v1/capabilities`). `version`/`capabilities` skip the
 * auto-init guard (they render before any catalog exists) and expose no secret.
 */
const app = createApp();

const meRoute = createRoute({
	method: 'get',
	path: '/me',
	operationId: 'me',
	tags: ['Auth'],
	summary: 'Get current user info',
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: MeResponseSchema }),
			'Current user information',
		),
		...errorResponses(401),
	},
});

app.openapi(meRoute, async (c) => {
	const deps = c.get('deps');
	const user = c.get('user');
	const logoutUrl = deps.authenticator.logoutUrl?.() ?? null;
	const appOnly = await deps.services.projects.isAppOnly(user, deps.policy);
	return ok(c, {
		id: user.id,
		groups: [...(user.groups ?? [])],
		email: user.email,
		name: user.name ?? null,
		picture_url: user.pictureUrl ?? null,
		logout_url: logoutUrl,
		is_super_admin: isSuperAdmin(user, deps.policy.superAdmins),
		app_only: appOnly,
		can_create_projects: await canDeploymentAction(user, 'project.create', deps, appOnly),
	});
});

const versionRoute = createRoute({
	method: 'get',
	path: '/version',
	operationId: 'version',
	tags: ['System'],
	summary: 'Get the deployment version',
	description:
		'Just the version string. The rest of the build/runtime identity (image, replica, ' +
		'backends, …) is super-admin material on `GET /api/v1/admin/config`.',
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: DeploymentInfoResponseSchema }),
			'Deployment version information',
		),
		...errorResponses(401),
	},
});

app.openapi(versionRoute, (c) => {
	const v = c.get('deps').version;
	return ok(c, { version: v?.version ?? 'dev' });
});

const capabilitiesRoute = createRoute({
	method: 'get',
	path: '/capabilities',
	operationId: 'capabilities',
	tags: ['System'],
	summary: 'Get deployment capability flags',
	responses: {
		200: jsonContent(
			z.object({ success: z.literal(true), data: CapabilitiesResponseSchema }),
			'Deployment capability flags',
		),
		...errorResponses(401),
	},
});

app.openapi(capabilitiesRoute, (c) => {
	const deps = c.get('deps');
	const previewReader = deps.sourceControl?.getReader('github');
	return ok(c, {
		support: { reports: deps.supportReports ?? false },
		project_notebook_target: deps.projectNotebookTarget ?? 'notebook',
		workspace_limits: {
			single_put_max_bytes: Math.min(
				MAX_WORKSPACE_FILE_BYTES,
				deps.services.notebooks.workspace.limits.maxFileBytes,
			),
			max_file_bytes: deps.services.notebooks.workspace.limits.maxFileBytes,
			max_total_bytes: deps.services.notebooks.workspace.limits.maxTotalBytes,
			max_files: deps.services.notebooks.workspace.limits.maxFiles,
		},
		federation: {
			available: Boolean(deps.wif),
			default_enabled: deps.wif?.defaultEnabled ?? false,
		},
		integrations: { available: Boolean(deps.integrations) },
		source_control: {
			...(deps.githubAccounts
				? {
						github_account_management: true,
						github_publish_actor: deps.githubPublishActor ?? 'app',
					}
				: {}),
			...(deps.sourceControl?.workingBranchesEnabled
				? { working_branch_providers: [...(deps.sourceControl.workingBranchProviders?.() ?? [])] }
				: {}),
			preview_providers: previewReader?.previews && previewReader.resolveCommit ? ['github'] : [],
			change_request_providers: [...(deps.sourceControl?.publisherProviders() ?? [])],
			sync_providers: [...(deps.sourceControl?.readerProviders() ?? [])],
			pull_source_providers: [...(deps.sourceControl?.pullSourceProviders() ?? [])],
		},
		project_alerts: {
			available: Boolean(deps.projectAlerts),
			destination_types: deps.projectAlerts
				? (['slack', 'webhook'] satisfies ('slack' | 'webhook')[])
				: [],
			selectable_kinds: deps.projectAlerts
				? PROJECT_ALERT_KINDS.filter((kind) => deps.jobs || !kind.startsWith('job.'))
				: [],
			max_destinations: deps.projectAlerts?.maxDestinations ?? 10,
		},
		jobs: deps.jobs
			? {
					available: true,
					max_per_notebook: deps.jobs.maxPerNotebook ?? null,
					max_queued_runs_per_job: deps.jobs.maxQueuedRunsPerJob ?? DEFAULT_MAX_QUEUED_RUNS_PER_JOB,
					default_timeout_seconds: Millis.toSeconds(deps.jobs.defaultTimeoutMs),
					max_timeout_seconds: Millis.toSeconds(deps.jobs.maxTimeoutMs),
					run_retention_days: deps.jobs.runRetentionMs / Millis.days(1),
				}
			: {
					available: false,
					max_per_notebook: null,
					max_queued_runs_per_job: null,
					default_timeout_seconds: null,
					max_timeout_seconds: null,
					run_retention_days: null,
				},
		mcp: {
			available: Boolean(deps.mcp),
			manual_tokens: deps.mcp?.manualTokens ?? false,
			url: deps.mcp ? `${deps.mcp.publicBaseUrl}/mcp` : null,
		},
		search: {
			available: Boolean(deps.search),
			semantic: deps.search?.service.supportsSemantic ?? false,
			kinds: [
				...new Set(deps.search?.service.sources.flatMap((source) => [...source.kinds]) ?? []),
			],
		},
		chat: { available: chatAvailable(deps) },
		data_browser: {
			available: Boolean(deps.dataBrowser),
			preview: deps.dataBrowser?.preview ?? false,
			query: deps.dataBrowser?.query ?? false,
			ai_query: Boolean(deps.dataBrowser?.query && deps.ai?.generateSql),
		},
		viewer_mode: deps.policy.viewerMode,
		...(deps.sandbox.captureRenders &&
		deps.sandbox.exposure?.mode === 'proxy' &&
		deps.sandbox.fastRenderModuleUrl?.startsWith('/') &&
		!deps.sandbox.fastRenderModuleUrl.startsWith('//') &&
		!deps.sandbox.fastRenderModuleUrl.includes('\\')
			? { fast_render: { module_url: deps.sandbox.fastRenderModuleUrl } }
			: {}),
		viewer_session_modes: [...viewerSessionModes(deps.policy.viewerMode)],
		app_pool: {
			heartbeat_interval_seconds:
				Math.min(
					APP_HEARTBEAT_INTERVAL_MS,
					(deps.policy.appPool?.userLeaseMs ?? DEFAULT_APP_POOL_POLICY.userLeaseMs) / 4,
				) / 1000,
		},
		editor_sandbox_sharing: deps.policy.editorSandboxSharing,
		default_role: subjectDefaultRole(c.get('user'), deps.policy),
		project_groups: { available: deps.policy.groupsCarried ?? false },
		limits: {
			max_concurrent_sessions_per_user: deps.policy.maxConcurrentSessionsPerUser ?? null,
			max_apps_per_project: deps.policy.maxAppsPerProject ?? null,
			max_request_bytes: MAX_REQUEST_BYTES,
			max_versions_per_notebook: MAX_VERSIONS,
			default_page_size: DEFAULT_PAGE_SIZE,
			max_page_size: MAX_PAGE_SIZE,
		},
		sandbox_images: deps.sandbox.images ?? [],
		marimo_asset_url: publicMarimoAssetUrl(deps.sandbox.assetUrl),
		sandbox_startup_timeout_seconds: Millis.toSeconds(
			deps.sandbox.startupTimeoutMs ?? DEFAULT_SANDBOX_STARTUP_TIMEOUT_MS,
		),
		compute_profiles: (deps.sandbox.computeProfiles ?? []).map((profile) => ({
			name: profile.name,
			...toComputeResourcesResponse(profile.resources),
		})),
		compute_profile_override: deps.sandbox.computeProfileOverride ?? 'none',
		app_compute_profiles: deps.sandbox.appComputeProfiles?.map((profile) => ({
			name: profile.name,
			...toComputeResourcesResponse(profile.resources),
		})),
		surfaces: surfaceCapabilities(deps),
	});
});

export default app;
