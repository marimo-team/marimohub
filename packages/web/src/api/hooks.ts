import { DEPLOYMENT_SKILL_OWNER, isSkillList } from '@/lib/agentSkills';
import { asRecord } from '@marimo-hub/core/validation';
import type { TableRequest } from './tableSearch';
import type { StopTarget } from './sessionStop';
import { stopSessionSafely } from './sessionStop';
import { retrySessionAdmission } from './sessionRetry';
import { readSessionStart } from './sessionStartupStream';
import type { components, operations } from '@marimo-hub/client';
import type { SandboxStartupSnapshot } from '@marimo-hub/core/ports/sandbox';
import type { MemberSelector } from '@marimo-hub/core/identity-match';
import { MAX_RESOLVED_USERS } from '@marimo-hub/core/constants';
import {
	onlineManager,
	useInfiniteQuery,
	useQueryClient,
	skipToken,
	useQuery,
	useSuspenseQuery,
	infiniteQueryOptions,
	usePrefetchQuery,
	useSuspenseInfiniteQuery,
	useMutation,
	queryOptions,
	keepPreviousData,
} from '@tanstack/react-query';
import type { InfiniteData, QueryClient, QueryFunctionContext } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import {
	apiClient,
	apiData,
	apiDataWithResponse,
	apiErrorFromResponse,
	ApiRequestError,
} from './client';
import { useApiMutation, useInvalidate } from './mutation';
import { isApiErrorCode, isNotFoundError, notebookPath, workspaceArchivePath } from './request';
import { sanitizeFilename, triggerDownload } from '../lib/download';
import { withBasePath } from '../lib/basePath';
import {
	userKeys,
	projectKeys,
	notebookKeys,
	sessionKeys,
	systemKeys,
	integrationKeys,
	browseKeys,
	auditKeys,
	adminKeys,
	jobKeys,
	appKeys,
} from './queryKeys';
import { isTerminalRun } from '../lib/jobs';
import { canEditProject } from '../lib/roles';
import type { AuditLogFilters, CatalogIntegration } from './queryKeys';
import type {
	AssignableProjectRole,
	AdminUser,
	IntegrationBrowseCapability,
	IntegrationEntry,
	JobRun,
	JobCreateBody,
	JobUpdateBody,
	NotebookDetail,
	NotebookEntry,
	NotebookTemplate,
	ResolvedUser,
	ProjectFederation,
	ProjectDefaultRole,
	ProjectRole,
	ProjectAlertKind,
	ProjectListFilters,
	NotebookListFilters,
	SandboxStartupReport,
	PolicySuiteV1,
	PolicySuiteResult,
	TokenGrant,
} from '../types';

/** How often the notebook table re-polls runtime status, in ms. */
const SESSIONS_POLL_INTERVAL_MS = 30_000;
/** Refresh cadence for job history and active run details. */
const RUNS_POLL_INTERVAL_MS = 5_000;
const IDLE_RUNS_POLL_INTERVAL_MS = 60_000;
const HISTORICAL_RUN_REFRESH_LIMIT = 4;

/**
 * Deployment-scoped facts (identity, version, capabilities): fixed for the life
 * of a page load, so they are held fresh forever and a failure is not retried —
 * the dependent UI just renders nothing rather than spamming the endpoint.
 */
const IMMUTABLE_QUERY = { staleTime: Number.POSITIVE_INFINITY, retry: false } as const;

export type { AuditLogFilters } from './queryKeys';

export function useAuditLogsQuery(filters: AuditLogFilters) {
	return useInfiniteQuery({
		queryKey: auditKeys.list(filters),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam }) =>
			apiData(
				apiClient.GET('/api/v1/events', {
					params: {
						query: {
							from: filters.from,
							to: filters.to,
							limit: 50,
							...(pageParam ? { cursor: pageParam } : {}),
							...(filters.event ? { event: filters.event } : {}),
							...(filters.actor ? { actor: filters.actor } : {}),
							...(filters.projectId ? { project_id: filters.projectId } : {}),
						},
					},
				}),
			),
		getNextPageParam: (lastPage) => lastPage.next_cursor,
	});
}

// Auth
export function userQueryOptions() {
	return queryOptions({
		queryKey: userKeys.me(),
		queryFn: () => apiData(apiClient.GET('/api/v1/me')),
		...IMMUTABLE_QUERY,
	});
}

export function useUserQuery() {
	return useQuery(userQueryOptions());
}

// Personal access tokens (self-service, on the account menu)

/** The caller's API tokens, newest first — metadata only, never a secret. */
export function useApiTokensQuery(enabled = true) {
	return useQuery({
		queryKey: userKeys.tokens(),
		queryFn: () => apiData(apiClient.GET('/api/v1/me/tokens')),
		enabled,
	});
}

/** Mint a token. The response's `token` is shown once and never retrievable again. */
export function useCreateApiToken() {
	return useApiMutation(
		(body: { name: string; expires_in_days?: number }) =>
			apiData(apiClient.POST('/api/v1/me/tokens', { body })),
		() => [userKeys.tokens()],
	);
}

export function useCreateScopedToken(kind: 'api' | 'mcp' = 'api') {
	const path = kind === 'mcp' ? '/api/v1/me/tokens/mcp' : '/api/v1/me/tokens/scoped';
	return useApiMutation(
		(body: { name: string; expires_in_days?: number; grant: TokenGrant }) =>
			apiData(apiClient.POST(path, { body })),
		() => [userKeys.tokens()],
	);
}

export function useRevokeApiToken() {
	return useApiMutation(
		(tokenId: string) =>
			apiData(
				apiClient.DELETE('/api/v1/me/tokens/{tokenId}', {
					params: { path: { tokenId } },
				}),
			),
		() => [userKeys.tokens()],
	);
}

export function useApproveCliAuthorization() {
	return useApiMutation(
		(body: {
			callback_uri: string;
			state: string;
			code_challenge: string;
			token_name: string;
			expires_in_days: number;
		}) => apiData(apiClient.POST('/api/v1/me/cli-authorizations', { body })),
		() => [userKeys.tokens()],
	);
}

export function useApproveScopedCliAuthorization() {
	return useApiMutation(
		(body: {
			callback_uri: string;
			state: string;
			code_challenge: string;
			token_name: string;
			expires_in_days: number;
			requested_grant: TokenGrant;
			grant: TokenGrant;
		}) => apiData(apiClient.POST('/api/v1/me/cli-authorizations/scoped', { body })),
		() => [userKeys.tokens()],
	);
}

export function useApproveCliDeviceAuthorization() {
	return useApiMutation(
		(body: { user_code: string; token_name: string; expires_in_days: number }) =>
			apiData(apiClient.POST('/api/v1/me/cli-device-authorizations', { body })),
		() => [userKeys.tokens()],
		{ suppressErrorToast: true },
	);
}

export function useCliDeviceAuthorizationPreview(userCode: string | null) {
	return useQuery({
		queryKey: ['cli-device-authorization', userCode],
		queryFn:
			userCode === null
				? skipToken
				: () =>
						apiData(
							apiClient.GET('/api/v1/me/cli-device-authorizations/{userCode}', {
								params: { path: { userCode } },
							}),
						),
		enabled: userCode !== null,
		retry: false,
	});
}

export function useApproveScopedCliDeviceAuthorization() {
	return useApiMutation(
		(body: { user_code: string; token_name: string; expires_in_days: number; grant: TokenGrant }) =>
			apiData(apiClient.POST('/api/v1/me/cli-device-authorizations/scoped', { body })),
		() => [userKeys.tokens()],
		{ suppressErrorToast: true },
	);
}

export function useOAuthAuthorizationPreview(id: string | null) {
	return useQuery({
		queryKey: ['oauth-authorization', id],
		queryFn:
			id === null
				? skipToken
				: () =>
						apiData(
							apiClient.GET('/api/v1/me/oauth-authorizations/{id}', {
								params: { path: { id } },
							}),
						),
		enabled: id !== null,
		retry: false,
	});
}

export function useApproveOAuthAuthorization() {
	return useApiMutation(
		(input: { id: string; grant: TokenGrant; token_name?: string; expires_in_days: number }) =>
			apiData(
				apiClient.POST('/api/v1/me/oauth-authorizations/{id}/approve', {
					params: { path: { id: input.id } },
					body: {
						grant: input.grant,
						...(input.token_name ? { token_name: input.token_name } : {}),
						expires_in_days: input.expires_in_days,
					},
				}),
			),
		() => [userKeys.tokens()],
	);
}

export function useDenyOAuthAuthorization() {
	return useApiMutation((id: string) =>
		apiData(
			apiClient.POST('/api/v1/me/oauth-authorizations/{id}/deny', {
				params: { path: { id } },
			}),
		),
	);
}

// System

/** Deployment metadata for the footer info popover. */
export function useVersionQuery() {
	return useQuery({
		queryKey: systemKeys.version(),
		queryFn: () => apiData(apiClient.GET('/api/v1/version')),
		...IMMUTABLE_QUERY,
	});
}

export function capabilitiesQueryOptions() {
	return queryOptions({
		queryKey: systemKeys.capabilities(),
		queryFn: () => apiData(apiClient.GET('/api/v1/capabilities')),
		...IMMUTABLE_QUERY,
	});
}

/** Consumers treat failed capability queries as no grants, without an error boundary. */
export function useCapabilitiesQuery(enabled = true) {
	return useQuery({ ...capabilitiesQueryOptions(), enabled });
}

/** A map of user id → resolved identity. Unknown ids are simply absent. */
export type UserDirectory = Record<string, ResolvedUser>;

/**
 * Resolve a set of opaque user ids (notebook `author`, session `user_id`) into
 * `{ id, email, name }` for display. Ids are deduped + sorted so the query key
 * (and cache entry) is stable regardless of input ordering; the query is
 * disabled when there is nothing to resolve. Identities change rarely, so the
 * result is held fresh for a while to avoid re-fetching as rows re-render.
 */
export function useUsersQuery(ids: readonly (string | undefined)[]) {
	const unique = [...new Set(ids.filter(Boolean))].sort();
	return useQuery({
		queryKey: userKeys.resolve(unique),
		queryFn: async ({ signal }): Promise<UserDirectory> => {
			const batches = Array.from(
				{ length: Math.ceil(unique.length / MAX_RESOLVED_USERS) },
				(_, index) => unique.slice(index * MAX_RESOLVED_USERS, (index + 1) * MAX_RESOLVED_USERS),
			);
			const results = await Promise.all(
				batches.map((batch) =>
					apiData(
						apiClient.GET('/api/v1/users', {
							params: { query: { ids: batch.join(',') } },
							signal,
						}),
					),
				),
			);
			return Object.fromEntries(results.flatMap((users) => Object.entries(users)));
		},
		enabled: unique.length > 0,
		staleTime: 5 * 60 * 1000,
	});
}

/**
 * Search the user directory (email/name/id substring) for the add-member
 * picker. Disabled below two characters; previous results are kept while a new
 * query is in flight so the option list doesn't flicker as the user types.
 */
export function useUserSearchQuery(query: string) {
	const q = query.trim();
	return useQuery({
		queryKey: userKeys.search(q),
		queryFn: () => apiData(apiClient.GET('/api/v1/users/search', { params: { query: { q } } })),
		enabled: q.length >= 2,
		staleTime: 30 * 1000,
		placeholderData: keepPreviousData,
	});
}

// Admin (super-admin pages)

export function useAdminRuntimeQuery(paused = false) {
	return useQuery({
		queryKey: adminKeys.runtime(),
		queryFn: () => apiData(apiClient.GET('/api/v1/admin/runtime')),
		staleTime: 30_000,
		refetchInterval: paused ? false : 30_000,
		refetchIntervalInBackground: false,
		refetchOnWindowFocus: !paused,
		refetchOnReconnect: !paused,
	});
}

export function useReclaimRuntimeSession() {
	return useApiMutation(
		({ projectId, sessionId, save }: { projectId: string; sessionId: string; save: boolean }) =>
			apiData(
				apiClient.POST('/api/v1/admin/runtime/projects/{pid}/sessions/{sid}/reclaim', {
					params: { path: { pid: projectId, sid: sessionId } },
					body: { save },
				}),
			),
		() => [adminKeys.runtime()],
		{ suppressErrorToast: true },
	);
}

/** The full user directory (everyone who has signed in at least once), name-sorted. */
export function useAdminUsersQuery() {
	return useSuspenseQuery({
		queryKey: adminKeys.users(),
		queryFn: async () => (await apiData(apiClient.GET('/api/v1/admin/users'))).items,
	});
}

export function useSetUserSuspension() {
	return useApiMutation(
		({ userId, suspended }: { userId: string; suspended: boolean }): Promise<AdminUser> =>
			suspended
				? apiData(
						apiClient.PUT('/api/v1/admin/users/{id}/suspension', {
							params: { path: { id: userId } },
						}),
					)
				: apiData(
						apiClient.DELETE('/api/v1/admin/users/{id}/suspension', {
							params: { path: { id: userId } },
						}),
					),
		() => [adminKeys.users()],
	);
}

/** The deployment's configuration, grouped per the config spec, secrets redacted server-side. */
export function useDeploymentConfigQuery() {
	return useSuspenseQuery({
		queryKey: adminKeys.config(),
		queryFn: () => apiData(apiClient.GET('/api/v1/admin/config')),
	});
}

export interface SandboxStartupTestInput {
	image?: string;
	compute_profile?: string;
	environment_setup_benchmark?: boolean;
}

export function useRunSandboxStartupTest(startupTimeoutSeconds = 120) {
	return useMutation({
		mutationFn: (body: SandboxStartupTestInput): Promise<SandboxStartupReport> =>
			apiData(
				apiClient.POST('/api/v1/admin/debug/sandbox-startup', {
					body,
					timeout:
						startupTimeoutSeconds * 1000 + (body.environment_setup_benchmark ? 570_000 : 60_000),
				}),
			),
		meta: { suppressErrorToast: true },
	});
}

export function usePolicyAnalyzerMetadataQuery() {
	return useSuspenseQuery({
		queryKey: adminKeys.policyAnalyzer(),
		queryFn: () => apiData(apiClient.GET('/api/v1/admin/policy-analyzer/metadata')),
	});
}

export function useEvaluatePolicySuite() {
	return useApiMutation(
		(body: PolicySuiteV1): Promise<PolicySuiteResult> =>
			apiData(apiClient.POST('/api/v1/admin/policy-analyzer/evaluate', { body })),
		() => [auditKeys.all],
		{ suppressErrorToast: true },
	);
}

// Projects
export function projectsQueryOptions(filters: ProjectListFilters = {}) {
	return queryOptions({
		queryKey: projectKeys.filteredList({ ...filters, status: filters.status ?? 'active' }),
		staleTime: 60_000,
		queryFn: () =>
			listAllCursorPages(
				(cursor) =>
					apiData(
						apiClient.GET('/api/v1/projects', {
							params: { query: { ...filters, limit: 500, ...(cursor ? { cursor } : {}) } },
						}),
					),
				'Project listing did not advance; refusing a partial roster.',
			),
		placeholderData: keepPreviousData,
	});
}

export function useProjectsQuery(
	filters: ProjectListFilters = {},
	options: { enabled?: boolean; throwOnError?: boolean } = {},
) {
	return useQuery({
		...projectsQueryOptions(filters),
		enabled: options.enabled,
		throwOnError: options.throwOnError ?? true,
	});
}

export function useProjectRoster(options: Parameters<typeof useProjectsQuery>[1] = {}) {
	return useProjectsQuery({ status: 'active' }, options);
}

export function projectQueryOptions(projectId: string) {
	return queryOptions({
		queryKey: projectKeys.detail(projectId),
		// Full project meta (incl. `federation`), not the snapshot summary the list returns.
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}', {
					params: { path: { pid: projectId } },
				}),
			),
	});
}

export function useProjectQuery(projectId: string) {
	return useSuspenseQuery(projectQueryOptions(projectId));
}

export function useCreateProject() {
	return useApiMutation(
		(body: { name: string; description: string }) =>
			apiData(apiClient.POST('/api/v1/projects', { body })),
		() => [projectKeys.list(), userKeys.me(), appKeys.all],
	);
}

export function useUpdateProject() {
	return useApiMutation(
		// Partial update: callers send only the fields they change.
		({
			projectId,
			...body
		}: {
			projectId: string;
			name?: string;
			description?: string;
			tags?: string[];
			federation?: ProjectFederation | null;
			default_role?: ProjectDefaultRole;
		}) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}', {
					params: { path: { pid: projectId } },
					body,
				}),
			),
		({ projectId, default_role, name }) => [
			projectKeys.list(),
			projectKeys.detail(projectId),
			...(default_role !== undefined
				? [userKeys.me(), appKeys.all]
				: name !== undefined
					? [appKeys.lists(), appKeys.details(projectId)]
					: []),
		],
	);
}

export function useDeleteProject() {
	const client = useQueryClient();
	const invalidate = useInvalidate();
	return useMutation({
		mutationFn: (projectId: string) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}', {
					params: { path: { pid: projectId } },
				}),
			),
		onSuccess: (_data, projectId) => {
			// The source gate grants access immediately from cached project details.
			client.removeQueries({ queryKey: projectKeys.detail(projectId) });
			invalidate(projectKeys.list(), appKeys.all, userKeys.me());
		},
	});
}

export type CreateProjectAlertDestination =
	| { name: string; type: 'slack'; kinds: ProjectAlertKind[]; webhook_url: string }
	| {
			name: string;
			type: 'webhook';
			kinds: ProjectAlertKind[];
			url: string;
			signing_secret: string;
	  };

export function useProjectAlertsQuery(projectId: string, enabled = true) {
	return useQuery({
		queryKey: projectKeys.alerts(projectId),
		queryFn: async () =>
			(
				await apiData(
					apiClient.GET('/api/v1/projects/{pid}/alert-destinations', {
						params: { path: { pid: projectId } },
					}),
				)
			).items,
		enabled,
	});
}

export function useCreateProjectAlert(projectId: string) {
	return useApiMutation(
		(body: CreateProjectAlertDestination) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/alert-destinations', {
					params: { path: { pid: projectId } },
					body,
				}),
			),
		() => [projectKeys.alerts(projectId)],
	);
}

export function useUpdateProjectAlert(projectId: string) {
	return useApiMutation(
		({
			id,
			updatedAt,
			retainedKinds,
			...body
		}: {
			id: string;
			updatedAt: string;
			name?: string;
			kinds?: ProjectAlertKind[];
			retainedKinds?: string[];
			enabled?: boolean;
		} & (
			| { type: 'slack'; webhook_url?: string }
			| { type: 'webhook'; url?: string; signing_secret?: string }
		)) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/alert-destinations/{aid}', {
					params: {
						path: { pid: projectId, aid: id },
						header: { 'if-match': updatedAt },
					},
					body,
					...(retainedKinds?.length && body.kinds
						? {
								bodySerializer: () =>
									JSON.stringify({ ...body, kinds: [...(body.kinds ?? []), ...retainedKinds] }),
							}
						: {}),
				}),
			),
		() => [projectKeys.alerts(projectId)],
	);
}

export function useDeleteProjectAlert(projectId: string) {
	return useApiMutation(
		({ id, updatedAt }: { id: string; updatedAt: string }) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/alert-destinations/{aid}', {
					params: {
						path: { pid: projectId, aid: id },
						header: { 'if-match': updatedAt },
					},
				}),
			),
		() => [projectKeys.alerts(projectId)],
	);
}

export function useTestProjectAlert(projectId: string) {
	return useApiMutation(
		({
			id,
			updatedAt,
			idempotencyKey,
		}: {
			id: string;
			updatedAt: string;
			idempotencyKey: string;
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/alert-destinations/{aid}/test', {
					params: {
						path: { pid: projectId, aid: id },
						header: { 'if-match': updatedAt, 'idempotency-key': idempotencyKey },
					},
				}),
			),
		() => [projectKeys.alerts(projectId)],
	);
}

// Project members
export function useProjectMembersQuery(projectId: string) {
	return useQuery({
		queryKey: projectKeys.members(projectId),
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/members', {
					params: { path: { pid: projectId } },
				}),
			),
	});
}

/** Membership changes can also change the caller’s app-only mode and visible projects. */
const memberKeys = (projectId: string) => [
	projectKeys.members(projectId),
	projectKeys.detail(projectId),
	projectKeys.list(),
	userKeys.me(),
	appKeys.all,
];

export type MemberChoice =
	| { user_id: string; email?: never; group?: never }
	| { email: string; user_id?: never; group?: never }
	| { group: string; user_id?: never; email?: never };

export function useAddMember(projectId: string) {
	return useApiMutation(
		({ role, ...choice }: MemberChoice & { role: AssignableProjectRole }) =>
			apiData(
				choice.group !== undefined
					? apiClient.POST('/api/v1/projects/{pid}/group-members', {
							params: { path: { pid: projectId } },
							body: { group: choice.group, role },
						})
					: apiClient.POST('/api/v1/projects/{pid}/members', {
							params: { path: { pid: projectId } },
							body:
								choice.user_id !== undefined
									? { user_id: choice.user_id, role }
									: { email: choice.email, role },
						}),
			),
		() => memberKeys(projectId),
	);
}

export function useUpdateMemberRole(projectId: string) {
	return useApiMutation(
		({ selector, role }: { selector: MemberSelector; role: AssignableProjectRole }) =>
			apiData(
				typeof selector === 'string'
					? apiClient.PUT('/api/v1/projects/{pid}/members/{uid}', {
							params: { path: { pid: projectId, uid: selector } },
							body: { role },
						})
					: apiClient.PUT('/api/v1/projects/{pid}/group-members', {
							params: { path: { pid: projectId }, query: selector },
							body: { role },
						}),
			),
		() => memberKeys(projectId),
	);
}

export function useRemoveMember(projectId: string) {
	return useApiMutation(
		(selector: MemberSelector) =>
			apiData(
				typeof selector === 'string'
					? apiClient.DELETE('/api/v1/projects/{pid}/members/{uid}', {
							params: { path: { pid: projectId, uid: selector } },
						})
					: apiClient.DELETE('/api/v1/projects/{pid}/group-members', {
							params: { path: { pid: projectId }, query: selector },
						}),
			),
		() => memberKeys(projectId),
	);
}

// Integrations

/** A 404 from the integrations routes means the deployment has them disabled. */
export function isIntegrationsDisabledError(err: unknown): boolean {
	return isApiErrorCode(err, 'NOT_FOUND');
}

/** Static kind catalog, or `null` when integrations are disabled. */
export function useIntegrationKindsQuery(enabled = true) {
	return useQuery({
		queryKey: integrationKeys.kinds(),
		enabled,
		staleTime: Number.POSITIVE_INFINITY,
		retry: false,
		queryFn: async () => {
			try {
				return await apiData(apiClient.GET('/api/v1/integrations/kinds'));
			} catch (err) {
				if (isIntegrationsDisabledError(err)) return null;
				throw err;
			}
		},
	});
}

export type IntegrationsScope = { pid: string } | 'org';

export function integrationsListKey(scope: IntegrationsScope) {
	return scope === 'org' ? integrationKeys.org() : projectKeys.integrations(scope.pid);
}

interface CursorPage<T> {
	items: T[];
	next_cursor: string | null;
}

export async function listAllCursorPages<T>(
	loadPage: (cursor: string | undefined) => Promise<CursorPage<T>>,
	repeatedCursorMessage: string,
): Promise<T[]> {
	const items: T[] = [];
	const followed = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await loadPage(cursor);
		items.push(...page.items);
		cursor = page.next_cursor ?? undefined;
		if (cursor !== undefined) {
			if (followed.has(cursor)) throw new Error(repeatedCursorMessage);
			followed.add(cursor);
		}
	} while (cursor !== undefined);
	return items;
}

async function listAllIntegrations(
	scope: IntegrationsScope,
	signal?: AbortSignal,
): Promise<IntegrationEntry[]> {
	return listAllCursorPages(async (cursor) => {
		const query = { limit: 500, ...(cursor ? { cursor } : {}) };
		return apiData(
			scope === 'org'
				? apiClient.GET('/api/v1/org/integrations', { params: { query }, signal })
				: apiClient.GET('/api/v1/projects/{pid}/integrations', {
						params: { path: { pid: scope.pid }, query },
						signal,
					}),
		);
	}, 'Integration listing did not advance; refusing a partial result.');
}

/**
 * Keys stale after any mutation in the scope. Org changes also invalidate every
 * project's list — inherited entries are embedded there. Browse results are
 * derived from the mutated config (names, capability, snippets), so they go
 * stale too: project-wide for a project mutation, everywhere for an org one
 * (inherited instances are browsable from every project).
 */
export function integrationsInvalidations(scope: IntegrationsScope, integrationId?: string) {
	const detail =
		integrationId === undefined
			? []
			: [
					scope === 'org'
						? integrationKeys.orgDetail(integrationId)
						: projectKeys.integration(scope.pid, integrationId),
				];
	return scope === 'org'
		? [integrationKeys.org(), [...projectKeys.all, 'integrations'], browseKeys.all, ...detail]
		: [projectKeys.integrations(scope.pid), [...browseKeys.all, scope.pid], ...detail];
}

/** Returns `null` when integrations are disabled for this deployment. */
export function useIntegrationsQuery(scope: IntegrationsScope, enabled = true) {
	return useQuery({
		queryKey: integrationsListKey(scope),
		enabled,
		refetchOnMount: scope === 'org' ? 'always' : true,
		retry: (count, err) => !isIntegrationsDisabledError(err) && count < 2,
		queryFn: async () => {
			try {
				return await listAllIntegrations(scope);
			} catch (err) {
				if (isIntegrationsDisabledError(err)) return null;
				throw err;
			}
		},
	});
}

async function integrationDetail(scope: IntegrationsScope, iid: string, signal?: AbortSignal) {
	const result = await apiDataWithResponse(
		scope === 'org'
			? apiClient.GET('/api/v1/org/integrations/{iid}', { params: { path: { iid } }, signal })
			: apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}', {
					params: { path: { pid: scope.pid, iid } },
					signal,
				}),
	);
	return { detail: result.data, etag: result.response.headers.get('etag') ?? undefined };
}

function inheritedSettings(pid: string, iid: string, signal?: AbortSignal) {
	return apiData(
		apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/inherited-settings', {
			params: { path: { pid, iid } },
			signal,
		}),
	);
}

/** Fetches the current config with secret fields redacted. */
export function useIntegrationDetailQuery(scope: IntegrationsScope, integrationId?: string) {
	return useQuery({
		queryKey:
			scope === 'org'
				? integrationKeys.orgDetail(integrationId ?? '')
				: projectKeys.integration(scope.pid, integrationId ?? ''),
		enabled: Boolean(integrationId),
		refetchOnMount: 'always',
		queryFn: () => integrationDetail(scope, integrationId ?? ''),
	});
}

export function integrationVersionsKey(scope: IntegrationsScope, iid: string) {
	return [...integrationsListKey(scope), 'history', iid] as const;
}

export function useIntegrationVersions(scope: IntegrationsScope, iid: string) {
	return useInfiniteQuery({
		queryKey: integrationVersionsKey(scope, iid),
		initialPageParam: undefined as string | undefined,
		gcTime: 0,
		refetchOnWindowFocus: 'always',
		refetchOnMount: 'always',
		retry: false,
		queryFn: ({ pageParam, signal }) => {
			const query = {
				cursor: pageParam,
				limit: 20,
			};
			return apiData(
				scope === 'org'
					? apiClient.GET('/api/v1/org/integrations/{iid}/versions', {
							params: { path: { iid }, query },
							signal,
						})
					: apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/versions', {
							params: { path: { pid: scope.pid, iid }, query },
							signal,
						}),
			);
		},
		getNextPageParam: nextCursor,
	});
}

export function useInheritedSettingsQuery(pid: string, iid: string) {
	return useQuery({
		queryKey: projectKeys.inheritedSettings(pid, iid),
		refetchOnMount: 'always',
		queryFn: () => inheritedSettings(pid, iid),
	});
}

// Cache names only. Apply the proposed override locally so typing never switches query keys.
export function useSkillOwners(
	scope: IntegrationsScope,
	entryId: string | undefined,
	name: string,
	enabled: boolean,
	chat?: { deploymentNames: readonly string[] },
) {
	return useQuery({
		queryKey: [...integrationsListKey(scope), 'skill-owners', entryId],
		enabled,
		staleTime: 0,
		retry: false,
		queryFn: async ({ signal }) => {
			const entries = await listAllIntegrations(scope, signal);
			const owners: { skill: string; integration: string; inherited: boolean }[] = [];
			const inheritedNames = entries.flatMap((entry) =>
				entry.scope === 'org' ? [entry.name] : [],
			);
			if (entries.find((entry) => entry.id === entryId)?.enabled === false)
				return { owners, inheritedNames };
			for (const peer of entries) {
				if (peer.id === entryId || peer.kind !== 'agent_context' || !peer.enabled || peer.shadowed)
					continue;
				const inherited = scope !== 'org' && peer.scope === 'org';
				let skills: unknown;
				if (inherited) {
					const settings = await inheritedSettings(scope.pid, peer.id, signal);
					if (settings.kind === 'agent_context') skills = settings.skills;
				} else {
					skills = (await integrationDetail(scope, peer.id, signal)).detail.config.skills;
				}
				if (isSkillList(skills)) {
					for (const skill of skills)
						owners.push({ skill: skill.name, integration: peer.name, inherited });
				}
			}
			return { owners, inheritedNames };
		},
		select: ({ owners, inheritedNames }) => {
			const taken = new Map<string, string>();
			for (const { skill, integration, inherited } of owners) {
				if (!chat && inherited && integration === name) continue;
				taken.set(skill, integration);
			}
			for (const skill of chat?.deploymentNames ?? []) taken.set(skill, DEPLOYMENT_SKILL_OWNER);
			return { taken, shadowsInherited: !!chat && !entryId && inheritedNames.includes(name) };
		},
	});
}

type CreateBody =
	operations['integrations.project.create']['requestBody']['content']['application/json'];

export function createProjectIntegration(pid: string, body: CreateBody) {
	return apiData(
		apiClient.POST('/api/v1/projects/{pid}/integrations', { params: { path: { pid } }, body }),
	);
}

export function useCreateIntegration(
	scope: IntegrationsScope,
	opts?: { suppressErrorToast?: boolean },
) {
	const invalidate = useInvalidate();
	return useMutation({
		mutationFn: (body: Omit<CreateBody, 'setup_request_id'>) =>
			scope === 'org'
				? apiData(apiClient.POST('/api/v1/org/integrations', { body }))
				: createProjectIntegration(scope.pid, body),
		gcTime: 0,
		meta: opts,
		onSuccess: () => invalidate(...integrationsInvalidations(scope)),
	});
}

export function useIntegrationMutation<T, V extends { id: string }>(
	scope: IntegrationsScope,
	mutationFn: (variables: V) => Promise<T>,
	meta?: { suppressErrorToast?: boolean },
) {
	const client = useQueryClient();
	return useMutation({
		mutationFn,
		meta,
		gcTime: 0,
		onSettled: (_data, error, { id }) => {
			// Reopening after a conflict must load the current version.
			if (error && !isApiErrorCode(error, 'PRECONDITION_FAILED')) return;
			for (const queryKey of integrationsInvalidations(scope, id))
				void client.invalidateQueries({ queryKey });
		},
	});
}

export function useUpdateIntegration(
	scope: IntegrationsScope,
	opts?: { suppressErrorToast?: boolean },
) {
	return useIntegrationMutation(
		scope,
		({
			id,
			etag,
			...body
		}: {
			id: string;
			etag?: string;
			name?: string;
			enabled?: boolean;
			config?: Record<string, unknown>;
			change_note?: string;
		}) =>
			apiData(
				scope === 'org'
					? apiClient.PATCH('/api/v1/org/integrations/{iid}', {
							params: { path: { iid: id }, header: etag ? { 'if-match': etag } : {} },
							body,
						})
					: apiClient.PATCH('/api/v1/projects/{pid}/integrations/{iid}', {
							params: {
								path: { pid: scope.pid, iid: id },
								header: etag ? { 'if-match': etag } : {},
							},
							body,
						}),
			),
		opts,
	);
}

export function useDeleteIntegration(scope: IntegrationsScope) {
	return useIntegrationMutation(scope, ({ id, updated_at }: IntegrationEntry) => {
		const header = { 'if-match': JSON.stringify(updated_at) };
		return apiData(
			scope === 'org'
				? apiClient.DELETE('/api/v1/org/integrations/{iid}', {
						params: { path: { iid: id }, header },
					})
				: apiClient.DELETE('/api/v1/projects/{pid}/integrations/{iid}', {
						params: { path: { pid: scope.pid, iid: id }, header },
					}),
		);
	});
}

/** Copies an integration; the server re-encrypts inline values and preserves references. */
export function useCopyIntegration(projectId: string, opts?: { suppressErrorToast?: boolean }) {
	return useApiMutation(
		(body: { source_project_id: string; source_integration_id: string; name?: string }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/copy', {
					params: { path: { pid: projectId } },
					body,
				}),
			),
		() => [projectKeys.integrations(projectId)],
		opts,
	);
}

/**
 * Non-suspense project list for pickers rendered inside dialogs. Walks every
 * page so a truncated result cannot hide older projects from the picker. The
 * loop is bounded by a cycle guard instead of a page cap: a repeated cursor
 * (the realistic paging bug) fails the query loudly rather than truncating.
 */
export function useProjectPickerQuery(enabled: boolean) {
	return useQuery({
		queryKey: projectKeys.pickerList(),
		enabled,
		queryFn: () =>
			listAllCursorPages(
				(cursor) =>
					apiData(
						apiClient.GET('/api/v1/projects', {
							params: { query: { limit: 500, ...(cursor ? { cursor } : {}) } },
						}),
					),
				'Project listing did not advance; refusing a partial roster.',
			),
	});
}

/** Non-suspense project detail, used to check the caller's role before copying. */
export function useProjectRoleQuery(projectId: string | undefined) {
	return useQuery({
		queryKey: projectKeys.detail(projectId ?? ''),
		enabled: Boolean(projectId),
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}', { params: { path: { pid: projectId ?? '' } } }),
			),
	});
}

type TestRequest = components['schemas']['IntegrationTestRequest'] & { etag?: string };

export function useTestIntegration(scope: IntegrationsScope) {
	// Mutation variables stay cached while the editor is open. Give each probe an
	// opaque key so an offline or overlapping test can only send its own draft.
	const [drafts] = useState(() => new Map<symbol, TestRequest>());
	const probe = useMutation({
		gcTime: 0,
		meta: { suppressErrorToast: true },
		onSettled: (_data, _error, key) => {
			drafts.delete(key);
		},
		mutationFn: (key: symbol) => {
			const request = drafts.get(key);
			if (!request) throw new Error('Test request unavailable');
			const { etag, ...body } = request;
			const header = etag ? { 'if-match': etag } : {};
			return apiData(
				scope === 'org'
					? apiClient.POST('/api/v1/org/integrations/test', { params: { header }, body })
					: apiClient.POST('/api/v1/projects/{pid}/integrations/test', {
							params: { path: { pid: scope.pid }, header },
							body,
						}),
			);
		},
	});
	return {
		...probe,
		mutate(request: TestRequest) {
			const key = Symbol('connection test');
			drafts.set(key, request);
			probe.mutate(key);
		},
	};
}

export function useQueryReadinessQuery(
	scope: IntegrationsScope,
	request: { kind: string; config: Record<string, unknown> },
	enabled = true,
) {
	return useQuery({
		queryKey: ['integration-query-readiness', integrationsListKey(scope), request],
		enabled,
		retry: false,
		queryFn: () =>
			apiData(
				scope === 'org'
					? apiClient.POST('/api/v1/org/integrations/query-readiness', { body: request })
					: apiClient.POST('/api/v1/projects/{pid}/integrations/query-readiness', {
							params: { path: { pid: scope.pid } },
							body: request,
						}),
			),
	});
}

// Data browser (read-only catalog metadata over an integration)

/** Server-side TTLs are 60s (lists) / 300s (schemas); mirror them client-side. */
const BROWSE_LIST_STALE_MS = 60_000;
const BROWSE_SCHEMA_STALE_MS = 300_000;

/**
 * While a refresh round is in flight, browse lookups carry `fresh=true`, which
 * makes the server bypass its own metadata cache (and refresh it). A counter,
 * not a boolean, so overlapping rounds cannot reset each other's flag.
 */
let bypassBrowseCache = 0;
const freshQuery = () => (bypassBrowseCache > 0 ? { fresh: 'true' as const } : {});
const browsePath = (projectId: string, integrationId: string) => ({
	pid: projectId,
	iid: integrationId,
});
const cursorQuery = (cursor: string | null): { cursor?: string } => (cursor ? { cursor } : {});
const nextCursor = (page: { next_cursor: string | null }) => page.next_cursor;

/**
 * Client-side mirror of the server's 30 fresh ops/min/user budget, spent in
 * PAGE fetches — refetching an infinite query re-fetches every retained page.
 * Rolling: repeated refreshes within the window share the allowance instead
 * of resetting it, so mashing Refresh cannot fill the tree with 429s.
 */
const FRESH_BUDGET_PER_MINUTE = 30;
const FRESH_WINDOW_MS = 60_000;
const freshSpend: number[] = [];

/** Test hook: forgets fresh-refresh spend so suites stay order-independent. */
export function resetBrowseRefreshBudgetForTests(): void {
	freshSpend.length = 0;
}

/** Server operations a refetch of this query costs (one per retained page). */
function refetchCost(query: { state: { data?: unknown } }): number {
	const data = asRecord(query.state.data);
	return Array.isArray(data?.pages) ? Math.max(data.pages.length, 1) : 1;
}

/**
 * Refresh the browse view. Mounted queries refetch with `fresh=true` while
 * their page cost fits the remaining rolling budget; overflow uses the server
 * cache. Inactive results are dropped so their next expansion fetches again.
 */
export async function refreshBrowseQueries(queryClient: QueryClient): Promise<void> {
	queryClient.removeQueries({ queryKey: browseKeys.all, type: 'inactive' });
	const active = queryClient.getQueryCache().findAll({ queryKey: browseKeys.all, type: 'active' });

	const now = Date.now();
	while (freshSpend.length > 0 && now - freshSpend[0] >= FRESH_WINDOW_MS) freshSpend.shift();
	let remaining = FRESH_BUDGET_PER_MINUTE - freshSpend.length;
	const freshRound: typeof active = [];
	const overflow: typeof active = [];
	for (const query of active) {
		// Neither operation spends the fresh metadata budget. Drop snippets
		// immediately, even if the new visibility check stalls or fails.
		const notebooks = browseKeys.isTableNotebooks(query.queryKey);
		if (notebooks || browseKeys.isCapability(query.queryKey)) {
			if (notebooks) query.reset();
			overflow.push(query);
			continue;
		}
		const cost = refetchCost(query);
		if (cost <= remaining) {
			remaining -= cost;
			freshRound.push(query);
		} else {
			overflow.push(query);
		}
	}

	bypassBrowseCache += 1;
	try {
		await Promise.all(
			freshRound.map(async (query) => {
				const cost = refetchCost(query);
				await queryClient.refetchQueries({ queryKey: query.queryKey, exact: true });
				const at = Date.now();
				for (let i = 0; i < cost; i++) freshSpend.push(at);
			}),
		);
	} finally {
		bypassBrowseCache -= 1;
	}
	await Promise.all(
		overflow.map((query) => queryClient.refetchQueries({ queryKey: query.queryKey, exact: true })),
	);
}

export function isBrowseAccessError(error: unknown): error is ApiRequestError {
	return (
		error instanceof ApiRequestError && [401, 403, 404, 409, 410, 422].includes(error.status ?? 0)
	);
}

async function guardBrowseAccess<T>(
	{ client, queryKey, signal }: Pick<QueryFunctionContext, 'client' | 'queryKey' | 'signal'>,
	request: Promise<T>,
	onAccessError?: (error: ApiRequestError) => void,
): Promise<T> {
	try {
		return await request;
	} catch (error) {
		// A transient failure on retry must never restore data from before access was denied.
		if (!signal.aborted && isBrowseAccessError(error)) {
			if (onAccessError) onAccessError(error);
			else client.setQueryData(queryKey, null, { updatedAt: 0 });
		}
		throw error;
	}
}

export function useBrowseCapabilityQuery(
	projectId: string,
	integrationId: string,
	enabled = true,
	revision?: string,
) {
	return useQuery<IntegrationBrowseCapability | null>({
		queryKey: [...browseKeys.capability(projectId, integrationId), revision],
		enabled,
		staleTime: BROWSE_LIST_STALE_MS,
		queryFn: (context) =>
			guardBrowseAccess(
				context,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse', {
						params: { path: browsePath(projectId, integrationId) },
						signal: context.signal,
					}),
				),
			),
	});
}

export function useBrowseNamespacesQuery(
	projectId: string,
	integration: CatalogIntegration,
	parent: readonly string[],
	enabled = true,
) {
	return useInfiniteQuery({
		queryKey: browseKeys.namespaces(projectId, integration, parent),
		enabled,
		staleTime: BROWSE_LIST_STALE_MS,
		initialPageParam: null as string | null,
		queryFn: (context) =>
			guardBrowseAccess(
				context,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/namespaces', {
						params: {
							path: browsePath(projectId, integration.id),
							query: {
								...(parent.length > 0 ? { parent: [...parent] } : {}),
								...cursorQuery(context.pageParam),
								...freshQuery(),
							},
						},
						signal: context.signal,
					}),
				),
			),
		getNextPageParam: nextCursor,
	});
}

export function useBrowseTablesQuery(
	projectId: string,
	integration: CatalogIntegration,
	namespace: readonly string[],
	enabled = true,
	onAccessError?: (error: ApiRequestError) => void,
) {
	return useInfiniteQuery({
		queryKey: browseKeys.tables(projectId, integration, namespace),
		enabled,
		staleTime: BROWSE_LIST_STALE_MS,
		initialPageParam: null as string | null,
		queryFn: (context) =>
			guardBrowseAccess(
				context,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/tables', {
						params: {
							path: browsePath(projectId, integration.id),
							query: {
								namespace: [...namespace],
								...cursorQuery(context.pageParam),
								...freshQuery(),
							},
						},
						signal: context.signal,
					}),
				),
				onAccessError,
			),
		getNextPageParam: nextCursor,
	});
}

export function useBrowseTableSchemaQuery(
	projectId: string,
	integration: CatalogIntegration,
	namespace: readonly string[],
	table: string,
	enabled = true,
	onAccessError?: (error: ApiRequestError) => void,
) {
	return useQuery({
		queryKey: browseKeys.schema(projectId, integration, namespace, table),
		enabled,
		staleTime: BROWSE_SCHEMA_STALE_MS,
		queryFn: (context) =>
			guardBrowseAccess(
				context,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/schema', {
						params: {
							path: browsePath(projectId, integration.id),
							query: { namespace: [...namespace], table, ...freshQuery() },
						},
						signal: context.signal,
					}),
				),
				onAccessError,
			),
	});
}

function useAbortableBrowseMutation<TInput, TData>(
	run: (input: TInput, signal: AbortSignal) => Promise<TData>,
	identityKey: string,
	networkMode: 'online' | 'always' = 'online',
) {
	const owner = useRef<{ active?: AbortController } | undefined>(undefined);
	useLayoutEffect(() => {
		owner.current = {};
		return () => {
			owner.current?.active?.abort();
			owner.current = undefined;
		};
	}, [identityKey]);
	return useApiMutation(
		async (input: TInput) => {
			const current = owner.current;
			if (!current) throw new DOMException('Preview canceled', 'AbortError');
			if (!onlineManager.isOnline() || !navigator.onLine)
				throw new Error('You’re offline. Reconnect and load the preview again.');
			current.active?.abort();
			const controller = new AbortController();
			current.active = controller;
			return run(input, controller.signal).finally(() => {
				if (current.active === controller) current.active = undefined;
			});
		},
		undefined,
		{ suppressErrorToast: true },
		{ mutationKey: [identityKey], networkMode, retry: false },
	);
}

export function useBrowseTablePreview(
	projectId: string,
	integrationId: string,
	checkAccess?: TableRequest,
) {
	return useAbortableBrowseMutation(
		(
			body: operations['integrations.project.browse.preview']['requestBody']['content']['application/json'],
			signal,
		) => {
			const request = apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/preview', {
					params: { path: browsePath(projectId, integrationId) },
					body,
					signal,
				}),
			);
			return checkAccess ? checkAccess(signal, request) : request;
		},
		`${projectId}\0${integrationId}`,
		// A paused mutation could start billable compute on reconnect.
		'always',
	);
}

export function useDataQuerySchemaQuery(
	projectId: string,
	integrationId: string,
	revision: string,
	focus?: { namespace: readonly string[]; table: string } | null,
	enabled = true,
) {
	const query = useQuery<components['schemas']['IntegrationQuerySchema']>({
		queryKey: [
			...browseKeys.querySchema(
				projectId,
				integrationId,
				focus?.namespace ?? [],
				focus?.table ?? '',
			),
			revision,
		],
		enabled,
		staleTime: ({ state }) => (state.data?.cacheable === false ? 0 : BROWSE_SCHEMA_STALE_MS),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/query/schema', {
					params: {
						path: browsePath(projectId, integrationId),
						query: focus
							? {
									focus_namespace: [...focus.namespace],
									focus_table: focus.table,
								}
							: {},
					},
					cache: 'no-store',
					signal,
				}),
			),
	});
	// Do not expose a previous observer's private columns while refreshing on mount.
	if (query.data?.cacheable === false && (!query.isFetchedAfterMount || query.isError))
		return { ...query, data: undefined };
	return query;
}

export function useRunDataQuery(projectId: string, integrationId: string) {
	return useApiMutation(
		({ sql, signal }: { sql: string; signal?: AbortSignal }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/query', {
					params: { path: browsePath(projectId, integrationId) },
					body: { sql },
					signal,
				}),
			),
		undefined,
		{ suppressErrorToast: true },
	);
}

export function useGenerateDataQuerySql(projectId: string, integrationId: string) {
	return useApiMutation(
		(body: {
			mode: 'generate' | 'revise';
			instruction: string;
			sql?: string;
			inspection?: string;
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/query/generate', {
					params: { path: browsePath(projectId, integrationId) },
					body,
				}),
			),
		undefined,
		{ suppressErrorToast: true },
	);
}

export function useObjectBucketsQuery(projectId: string, integrationId: string, enabled = true) {
	return useInfiniteQuery({
		queryKey: browseKeys.objectBuckets(projectId, integrationId),
		enabled,
		staleTime: BROWSE_LIST_STALE_MS,
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects/buckets', {
					params: {
						path: browsePath(projectId, integrationId),
						query: { ...cursorQuery(pageParam), ...freshQuery() },
					},
					signal,
				}),
			),
		getNextPageParam: nextCursor,
	});
}

export function useObjectsQuery(
	projectId: string,
	integrationId: string,
	bucket: string,
	prefix: string,
	enabled = true,
) {
	return useInfiniteQuery({
		queryKey: browseKeys.objects(projectId, integrationId, bucket, prefix),
		enabled: enabled && bucket !== '',
		staleTime: BROWSE_LIST_STALE_MS,
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects', {
					params: {
						path: browsePath(projectId, integrationId),
						query: {
							bucket,
							...(prefix ? { prefix } : {}),
							...cursorQuery(pageParam),
							...freshQuery(),
						},
					},
					signal,
				}),
			),
		getNextPageParam: nextCursor,
	});
}

export function useObjectSearchQuery(
	projectId: string,
	integrationId: string,
	bucket: string,
	prefix: string,
	query: string,
) {
	return useInfiniteQuery({
		queryKey: browseKeys.objectSearch(projectId, integrationId, bucket, prefix, query),
		enabled: bucket !== '' && query.trim().length >= 2,
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects/search', {
					params: {
						path: browsePath(projectId, integrationId),
						query: {
							bucket,
							query: query.trim(),
							...(prefix ? { prefix } : {}),
							...cursorQuery(pageParam),
						},
					},
					signal,
				}),
			),
		getNextPageParam: nextCursor,
	});
}

export function useObjectDetailQuery(
	projectId: string,
	integrationId: string,
	bucket: string,
	key: string,
	versionId?: string,
) {
	return useQuery({
		queryKey: browseKeys.objectDetail(projectId, integrationId, bucket, key, versionId),
		enabled: bucket !== '' && key !== '',
		staleTime: BROWSE_LIST_STALE_MS,
		queryFn: (context) =>
			guardBrowseAccess(
				context,
				apiData(
					apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects/head', {
						params: {
							path: browsePath(projectId, integrationId),
							query: {
								bucket,
								key,
								...(versionId ? { version_id: versionId } : {}),
							},
						},
						signal: context.signal,
					}),
				),
			),
	});
}

export function useObjectVersionsQuery(
	projectId: string,
	integrationId: string,
	bucket: string,
	key: string,
	enabled = true,
) {
	return useInfiniteQuery({
		queryKey: browseKeys.objectVersions(projectId, integrationId, bucket, key),
		enabled: enabled && bucket !== '' && key !== '',
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/integrations/{iid}/browse/objects/versions', {
					params: {
						path: browsePath(projectId, integrationId),
						query: {
							bucket,
							key,
							...cursorQuery(pageParam),
						},
					},
					signal,
				}),
			),
		getNextPageParam: nextCursor,
	});
}

export function useObjectPreview(projectId: string, integrationId: string, etag?: string) {
	return useAbortableBrowseMutation(
		(input: { bucket: string; key: string; version_id?: string; limit?: number }, signal) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/integrations/{iid}/browse/objects/preview', {
					params: { path: browsePath(projectId, integrationId) },
					body: input,
					signal,
				}),
			),
		JSON.stringify([projectId, integrationId, etag]),
	);
}

export function objectContentUrl(input: {
	projectId: string;
	integrationId: string;
	bucket: string;
	key: string;
	versionId?: string;
	etag?: string;
	inline?: boolean;
}): string {
	const params = new URLSearchParams({ bucket: input.bucket, key: input.key });
	if (input.versionId) params.set('version_id', input.versionId);
	if (input.etag) params.set('etag', input.etag);
	if (input.inline) params.set('inline', 'true');
	return withBasePath(
		`/api/v1/projects/${encodeURIComponent(input.projectId)}/integrations/${encodeURIComponent(input.integrationId)}/browse/objects/content?${params}`,
	);
}

// Notebooks

// A stable selector keeps the memoised notebook list referentially stable across renders.
function uniqueNotebooks(data: { pages: { items: NotebookEntry[] }[] }): NotebookEntry[] {
	const notebooks = new Map<string, NotebookEntry>();
	for (const page of data.pages) {
		for (const item of page.items) notebooks.set(item.id, item);
	}
	return [...notebooks.values()];
}

export function notebooksQueryOptions(projectId: string, filters: NotebookListFilters) {
	return infiniteQueryOptions({
		queryKey: notebookKeys.filteredList(projectId, filters),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks', {
					params: {
						path: { pid: projectId },
						query: { ...filters, limit: 100, ...(pageParam ? { cursor: pageParam } : {}) },
					},
					signal,
				}),
			),
		getNextPageParam: (page) => page.next_cursor,
		select: uniqueNotebooks,
	});
}

export function useProjectContentQueries(projectId: string, filters: NotebookListFilters) {
	const projectOptions = projectQueryOptions(projectId);
	usePrefetchQuery(projectOptions);
	const notebooks = useSuspenseInfiniteQuery(notebooksQueryOptions(projectId, filters));
	const project = useSuspenseQuery(projectOptions);
	return [project, notebooks] as const;
}

/**
 * Fetch a single notebook's detail (meta + source). Plain `useQuery` (not
 * suspense) so the notebook page can render its shell — and start the kernel —
 * without blocking on metadata; the "created by" line fills in when it arrives.
 */
export function useNotebookQuery(
	projectId: string,
	notebookId: string,
	// Freshness options for consumers that compare against the notebook HEAD
	// (the staleness banners): versions are committed server-side (snapshotter,
	// teardown, git push), which no client-side invalidation ever observes.
	// `refetchIntervalMs` polls for a long-lived view — pass a function when the
	// interval depends on the fetched detail (e.g. poll only git-synced sources);
	// `staleTime: 0` re-reads on mount instead, for a short-lived one that must
	// not trust the shared cache.
	options: {
		refetchIntervalMs?: number | ((notebook: NotebookDetail | undefined) => number | undefined);
		staleTime?: number;
	} = {},
) {
	const { refetchIntervalMs } = options;
	return useQuery({
		queryKey: notebookKeys.detail(projectId, notebookId),
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}', {
					params: { path: { pid: projectId, nid: notebookId } },
				}),
			),
		staleTime: options.staleTime ?? 5 * 60 * 1000,
		refetchInterval:
			typeof refetchIntervalMs === 'function'
				? (query) => refetchIntervalMs(query.state.data)
				: refetchIntervalMs,
	});
}

export function useCreateNotebook(projectId: string) {
	return useApiMutation(
		(body: {
			title: string;
			description: string;
			code: string;
			base_image?: string;
			app_base_image?: string;
			compute_profile?: string;
			app_compute_profile?: string;
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks', {
					params: { path: { pid: projectId } },
					body,
				}),
			),
		() => [notebookKeys.list(projectId)],
	);
}

/**
 * Duplicate a notebook into a fresh local copy in the same project. The server
 * defaults the title to `"<title> (copy)"` when none is given; git-synced
 * notebooks are copied as detached local notebooks.
 */
export function useDuplicateNotebook(projectId: string) {
	return useApiMutation(
		({ notebookId, title }: { notebookId: string; title?: string }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/duplicate', {
					params: { path: { pid: projectId, nid: notebookId } },
					body: title ? { title } : {},
				}),
			),
		() => [notebookKeys.list(projectId)],
	);
}

export function useNotebookTemplates(search: string, enabled: boolean) {
	return useInfiniteQuery({
		queryKey: [...notebookKeys.templates(), search],
		enabled,
		staleTime: 0,
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/notebook-templates', {
					params: { query: { ...cursorQuery(pageParam), limit: 25, q: search || undefined } },
					signal,
				}),
			),
		getNextPageParam: nextCursor,
		throwOnError: false,
		gcTime: 0,
	});
}

function fetchNotebookContent(pid: string, nid: string, signal?: AbortSignal) {
	return apiData(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/content', {
			params: { path: { pid, nid } },
			signal,
		}),
	);
}

export function useTemplatePreview(template: NotebookTemplate | null) {
	return useQuery({
		queryKey: [...notebookKeys.templates(), 'preview', template?.project_id, template?.id],
		queryFn: template
			? ({ signal }) => fetchNotebookContent(template.project_id, template.id, signal)
			: skipToken,
		throwOnError: false,
		gcTime: 0,
	});
}

interface CopyNotebookInput {
	notebookId: string;
	destination: string;
	title: string;
	fromTemplate?: boolean;
	idempotencyKey?: string;
}

export function useCopyNotebook(projectId: string) {
	return useApiMutation(
		({ notebookId, destination, title, fromTemplate, idempotencyKey }: CopyNotebookInput) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/copy', {
					params: { path: { pid: projectId, nid: notebookId } },
					headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
					body: { destination_project_id: destination, title, from_template: fromTemplate },
				}),
			),
		({ destination }) => [notebookKeys.list(destination), projectKeys.list()],
		{ suppressErrorToast: true },
	);
}

export function useCreateSyncedNotebook(projectId: string) {
	const attempt = useRef<{ signature: string; key: string } | undefined>(undefined);
	return useApiMutation(
		(body: {
			title: string;
			description: string;
			repo: string;
			branch?: string;
			root_path?: string;
			entry_notebook: string;
			sync_mode?: 'push' | 'pull';
			fork?: { base_branch: string };
			base_image?: string;
			app_base_image?: string;
			compute_profile?: string;
			app_compute_profile?: string;
		}) => {
			const signature = JSON.stringify([projectId, body]);
			if (attempt.current?.signature !== signature)
				attempt.current = { signature, key: crypto.randomUUID() };
			const key = attempt.current.key;
			return apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/git', {
					params: { path: { pid: projectId } },
					headers: body.fork ? { 'Idempotency-Key': key } : undefined,
					body,
				}),
			).then((data) => {
				if (attempt.current?.key === key) attempt.current = undefined;
				return data;
			});
		},
		() => [notebookKeys.list(projectId)],
	);
}

/** Rotate a synced notebook's sync token, invalidating the old one. */
export function useRotateSyncToken(projectId: string) {
	return useApiMutation(
		(notebookId: string) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sync-token/rotate', {
					params: { path: { pid: projectId, nid: notebookId } },
				}),
			),
		(notebookId) => [notebookKeys.detail(projectId, notebookId)],
	);
}

export function useUpdateGitSource(projectId: string) {
	return useApiMutation(
		({
			notebookId,
			...body
		}: {
			notebookId: string;
			repo: string;
			branch: string;
			root_path: string;
			entry_notebook: string;
		}) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/notebooks/{nid}/source', {
					params: { path: { pid: projectId, nid: notebookId } },
					body,
				}),
			),
		({ notebookId }) => [
			notebookKeys.list(projectId),
			notebookKeys.detail(projectId, notebookId),
			// Drift compares against the configured coordinates, so a settings
			// edit invalidates any cached comparison.
			notebookKeys.sourceDrift(projectId, notebookId),
		],
	);
}

/**
 * Drift between a git-synced notebook and its configured branch head, resolved
 * live via the server-side provider credential. Only enable it when the
 * source's provider is in `capabilities.source_control.sync_providers` and the
 * caller is an editor — the endpoint 403s/409s otherwise.
 */
export function useSourceDriftQuery(projectId: string, notebookId: string, enabled = true) {
	return useQuery({
		queryKey: notebookKeys.sourceDrift(projectId, notebookId),
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/source/drift', {
					params: { path: { pid: projectId, nid: notebookId } },
				}),
			),
		enabled,
		staleTime: 60_000,
		retry: false,
	});
}

/** Server-initiated pull sync: ingest the branch head exactly like a pushed archive. */
export function useSyncNotebookNow(projectId: string) {
	return useApiMutation(
		(notebookId: string) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/source/sync', {
					params: { path: { pid: projectId, nid: notebookId } },
				}),
			),
		(notebookId) => [
			notebookKeys.sourceDrift(projectId, notebookId),
			notebookKeys.versions(projectId, notebookId),
			notebookKeys.detail(projectId, notebookId),
			notebookKeys.list(projectId),
		],
	);
}

export function useUpdateNotebook(projectId: string) {
	return useApiMutation(
		({
			notebookId,
			...body
		}: {
			notebookId: string;
			title?: string;
			is_template?: boolean;
			tags?: string[];
			base_image?: string | null;
			app_base_image?: string | null;
			compute_profile?: string | null;
			app_compute_profile?: string | null;
		}) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/notebooks/{nid}', {
					params: { path: { pid: projectId, nid: notebookId } },
					body,
				}),
			),
		({ notebookId, title, is_template }) => [
			notebookKeys.list(projectId),
			...(is_template === undefined ? [] : [notebookKeys.templates()]),
			notebookKeys.detail(projectId, notebookId),
			...(title === undefined ? [] : [appKeys.lists(), appKeys.detail(projectId, notebookId)]),
		],
	);
}

export function useDeleteNotebook(projectId: string) {
	return useApiMutation(
		(notebookId: string) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/notebooks/{nid}', {
					params: { path: { pid: projectId, nid: notebookId } },
				}),
			),
		() => [notebookKeys.list(projectId), appKeys.lists(), appKeys.details(projectId)],
	);
}

/** Fetch the notebook's current `.py` source and save it as `<title>.py`. */
export function useDownloadNotebookFile(projectId: string) {
	return useMutation({
		mutationFn: async ({ notebookId, title }: { notebookId: string; title: string }) => {
			const { code } = await fetchNotebookContent(projectId, notebookId);
			triggerDownload(`${sanitizeFilename(title)}.py`, new Blob([code], { type: 'text/x-python' }));
		},
	});
}

/** The workspace archive is binary, so it bypasses the JSON client. */
export function useDownloadWorkspace(projectId: string) {
	return useMutation({
		mutationFn: async ({ notebookId, title }: { notebookId: string; title: string }) => {
			const res = await fetch(workspaceArchivePath(projectId, notebookId));
			if (!res.ok) {
				throw new Error(`Failed to download workspace (${res.status})`);
			}
			triggerDownload(`${sanitizeFilename(title)}-workspace.zip`, await res.blob());
		},
	});
}

// Notebook versions

/**
 * A notebook's saved versions, newest first (the API's order). Single page
 * (100) for now — histories longer than that need a "Load more" follow-up.
 */
export function useNotebookVersionsQuery(projectId: string, notebookId: string) {
	return useQuery({
		queryKey: notebookKeys.versions(projectId, notebookId),
		queryFn: async () =>
			(
				await apiData(
					apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/versions', {
						params: { path: { pid: projectId, nid: notebookId } },
					}),
				)
			).items,
	});
}

/** A single version's metadata + code. Versions are immutable, so cache forever. */
export function useNotebookVersionQuery(
	projectId: string,
	notebookId: string,
	versionId: string | null,
) {
	return useQuery({
		queryKey: notebookKeys.version(projectId, notebookId, versionId ?? ''),
		queryFn: () =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/versions/{vid}', {
					params: {
						path: { pid: projectId, nid: notebookId, vid: versionId ?? '' },
					},
				}),
			),
		enabled: !!versionId,
		staleTime: Number.POSITIVE_INFINITY,
	});
}

/** A captured HTML output snapshot, or null when none exists (yet). */
export interface NotebookHtmlSnapshot {
	html: string;
	/** When the snapshot was captured (`X-Marimohub-Captured-At`), for the banner. */
	capturedAt: string | null;
	/** The version it was captured for (`X-Marimohub-Version-Id`), for staleness. */
	versionId: string | null;
}

function htmlSnapshotPath(projectId: string, notebookId: string, versionId?: string): string {
	const base = notebookPath(projectId, notebookId);
	return versionId ? `${base}/versions/${versionId}/html` : `${base}/html`;
}

async function fetchHtmlSnapshot(
	projectId: string,
	notebookId: string,
	versionId?: string,
): Promise<NotebookHtmlSnapshot | null> {
	const res = await fetch(htmlSnapshotPath(projectId, notebookId, versionId));
	if (res.status === 404) {
		const error = await apiErrorFromResponse(
			res,
			versionId ? 'Version not found' : 'Notebook not found',
		);
		if (isApiErrorCode(error, 'NO_HTML_SNAPSHOT')) return null;
		throw error;
	}
	if (!res.ok) {
		throw await apiErrorFromResponse(res, `Failed to load notebook outputs (HTTP ${res.status})`);
	}
	return {
		html: await res.text(),
		capturedAt: res.headers.get('X-Marimohub-Captured-At'),
		versionId: res.headers.get('X-Marimohub-Version-Id'),
	};
}

/**
 * Fetch the latest HTML snapshot (or a specific version's when `versionId` is
 * set); `NO_HTML_SNAPSHOT` is an empty state.
 */
export function useNotebookHtmlQuery(projectId: string, notebookId: string, versionId?: string) {
	return useQuery({
		queryKey: notebookKeys.html(projectId, notebookId, versionId),
		queryFn: () => fetchHtmlSnapshot(projectId, notebookId, versionId),
		// A pinned version's snapshot is immutable; only the latest alias can change.
		// It can be pruned server-side, but keeping the cached copy then is deliberate:
		// a refetch would yank rendered outputs into the empty state mid-view, and the
		// in-memory cache expires with the session anyway.
		staleTime: versionId ? Infinity : 5 * 60 * 1000,
	});
}

/** Download the latest outputs snapshot as a standalone .html file. */
export function useDownloadOutputsHtml(projectId: string) {
	return useMutation({
		mutationFn: async ({ notebookId, title }: { notebookId: string; title: string }) => {
			const snapshot = await fetchHtmlSnapshot(projectId, notebookId);
			if (!snapshot) {
				throw new Error('No outputs have been captured yet — run the notebook first');
			}
			triggerDownload(
				`${sanitizeFilename(title)}.html`,
				new Blob([snapshot.html], { type: 'text/html' }),
			);
		},
	});
}

/**
 * Restore a version as the new current save. The server cuts a NEW version
 * carrying the old code (history stays intact), so this refreshes the version
 * list as well as the notebook itself.
 */
export function useRestoreVersion(projectId: string, notebookId: string) {
	return useApiMutation(
		(versionId: string) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/versions/{vid}/restore', {
					params: {
						path: { pid: projectId, nid: notebookId, vid: versionId },
					},
				}),
			),
		() => [
			notebookKeys.versions(projectId, notebookId),
			notebookKeys.detail(projectId, notebookId),
			notebookKeys.list(projectId),
		],
	);
}

// Jobs

export function useJobsQuery(projectId: string, notebookId: string, enabled = true) {
	return useQuery({
		queryKey: jobKeys.list(projectId, notebookId),
		staleTime: 0,
		queryFn: () =>
			listAllCursorPages(
				(cursor) =>
					apiData(
						apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs', {
							params: {
								path: { pid: projectId, nid: notebookId },
								query: { limit: 100, ...(cursor ? { cursor } : {}) },
							},
						}),
					),
				'Job listing did not advance; refusing a partial result.',
			),
		enabled,
	});
}

export function useJobNotebooksQuery(projectId: string, enabled = true) {
	return useInfiniteQuery({
		queryKey: notebookKeys.jobNavigation(projectId),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks', {
					params: { path: { pid: projectId }, query: { limit: 50, ...cursorQuery(pageParam) } },
					signal,
				}),
			),
		getNextPageParam: nextCursor,
		enabled,
	});
}

export function useCreateJob(projectId: string, notebookId: string) {
	return useApiMutation(
		(body: JobCreateBody) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs', {
					params: { path: { pid: projectId, nid: notebookId } },
					body,
				}),
			),
		() => [jobKeys.list(projectId, notebookId)],
	);
}

export function useUpdateJob(projectId: string, notebookId: string) {
	return useApiMutation(
		({ jobId, updatedAt, ...body }: JobUpdateBody & { jobId: string; updatedAt: string }) =>
			apiData(
				apiClient.PATCH('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}', {
					params: {
						path: { pid: projectId, nid: notebookId, jid: jobId },
						header: { 'if-match': updatedAt },
					},
					body,
				}),
			),
		() => [jobKeys.list(projectId, notebookId)],
	);
}

export function useDeleteJob(projectId: string, notebookId: string) {
	return useApiMutation(
		({ jobId, updatedAt }: { jobId: string; updatedAt: string }) =>
			apiData(
				apiClient.DELETE('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}', {
					params: {
						path: { pid: projectId, nid: notebookId, jid: jobId },
						header: { 'if-match': updatedAt },
					},
				}),
			),
		({ jobId }) => [
			jobKeys.list(projectId, notebookId),
			jobKeys.runs(projectId, notebookId, jobId),
		],
	);
}

export type RunInputs = components['schemas']['JobRunTriggerBody'];
export type RunHistory = ReturnType<typeof useJobRunsQuery>;

export function useTriggerJobRun(
	projectId: string,
	notebookId: string,
	opts?: { suppressErrorToast?: boolean },
) {
	return useApiMutation(
		({ jobId, inputs, key }: { jobId: string; inputs?: RunInputs; key: string }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
					params: {
						path: { pid: projectId, nid: notebookId, jid: jobId },
						header: { 'idempotency-key': key },
					},
					body: inputs,
				}),
			),
		({ jobId }) => [jobKeys.runs(projectId, notebookId, jobId)],
		opts,
		{ retry: (count, error) => count === 0 && isApiErrorCode(error, 'NETWORK_ERROR') },
	);
}

function mergeJobRuns(...groups: JobRun[][]): JobRun[] {
	const runs = new Map<string, JobRun>();
	for (const group of groups) {
		for (const run of group) {
			const current = runs.get(run.run_id);
			// A stale page must not undo a terminal result from a detail request.
			if (!current || (!isTerminalRun(current) && isTerminalRun(run))) runs.set(run.run_id, run);
		}
	}
	return [...runs.values()].sort((a, b) => Date.parse(b.queued_at) - Date.parse(a.queued_at));
}

function jobRunQueryOptions(projectId: string, notebookId: string, jobId: string, runId: string) {
	return queryOptions({
		queryKey: jobKeys.run(projectId, notebookId, jobId, runId),
		queryFn: ({ signal }) =>
			apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}', {
					params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
					signal,
				}),
			),
		staleTime: RUNS_POLL_INTERVAL_MS,
	});
}

function lostRunAccess(error: unknown) {
	return (
		error instanceof ApiRequestError &&
		(error.status === 401 || error.status === 403 || error.status === 404)
	);
}

/** Poll even an empty history: scheduled and externally triggered runs can arrive at any time. */
export function useJobRunsQuery(
	projectId: string,
	notebookId: string,
	jobId: string | null,
	role?: ProjectRole | null,
) {
	const client = useQueryClient();
	const consumer = role !== undefined && !canEditProject(role);
	const runKey = jobKeys.runs(projectId, notebookId, jobId ?? '');
	const latestKey = [...runKey, 'latest', role];
	const historyKey = [...runKey, 'history', role];
	const fetchPage = (cursor: string | null, signal: AbortSignal) =>
		apiData(
			apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs', {
				params: {
					path: { pid: projectId, nid: notebookId, jid: jobId ?? '' },
					query: { limit: 100, ...(cursor ? { cursor } : {}) },
				},
				signal,
			}),
		);
	type RunPage = Awaited<ReturnType<typeof fetchPage>>;
	type RunPoll = RunPage & { observed: JobRun[]; refreshQueue: string[] };
	const historyRuns = () =>
		client
			.getQueryData<InfiniteData<RunPage, string | null>>(historyKey)
			?.pages.map((page) => page.items) ?? [];
	const latest = useQuery({
		queryKey: latestKey,
		queryFn: async ({ signal }): Promise<RunPoll> => {
			const page = await fetchPage(null, signal);
			signal.throwIfAborted();
			if (
				!page.next_cursor ||
				lostRunAccess(client.getQueryState(latestKey)?.error) ||
				lostRunAccess(client.getQueryState(historyKey)?.error)
			) {
				if (client.getQueryData(historyKey) || client.getQueryState(historyKey)?.error) {
					await client.resetQueries({ queryKey: historyKey, exact: true });
					signal.throwIfAborted();
				}
				return { ...page, observed: page.items, refreshQueue: [] };
			}
			const previous = client.getQueryData<RunPoll>(latestKey);
			const observed = mergeJobRuns(page.items, previous?.observed ?? [], ...historyRuns()).map(
				(run) => {
					const detail = client.getQueryData<JobRun>(
						jobKeys.run(projectId, notebookId, jobId ?? '', run.run_id),
					);
					return detail && isTerminalRun(detail) ? detail : run;
				},
			);
			const headIds = new Set(page.items.map((run) => run.run_id));
			const activeIds = new Set<string>();
			for (const run of observed) {
				if (!headIds.has(run.run_id) && !isTerminalRun(run)) activeIds.add(run.run_id);
			}
			// Rotate a bounded batch so large histories cannot create request fan-out.
			const queue = [...new Set([...(previous?.refreshQueue ?? []), ...activeIds])].filter((id) =>
				activeIds.has(id),
			);
			const batch = queue.slice(0, HISTORICAL_RUN_REFRESH_LIMIT);
			const results = await Promise.allSettled(
				batch.map((runId) =>
					client.fetchQuery({
						...jobRunQueryOptions(projectId, notebookId, jobId ?? '', runId),
						retry: false,
					}),
				),
			);
			signal.throwIfAborted();
			const updates = new Map<string, JobRun>();
			for (const result of results) {
				if (result.status === 'fulfilled') updates.set(result.value.run_id, result.value);
			}
			if (
				page.next_cursor &&
				previous?.observed.length &&
				!previous.observed.some((run) => headIds.has(run.run_id)) &&
				client.getQueryData(historyKey)
			) {
				// A burst larger than one page can leave a gap ahead of the old history cursor.
				await client.cancelQueries({ queryKey: historyKey, exact: true });
				signal.throwIfAborted();
				client.setQueryData(historyKey, { pages: [page], pageParams: [null] });
			}
			return {
				...page,
				observed: observed.map((run) => updates.get(run.run_id) ?? run),
				refreshQueue: [...queue.slice(batch.length), ...batch],
			};
		},
		enabled: !!jobId && !consumer,
		refetchInterval: (query) =>
			mergeJobRuns(query.state.data?.observed ?? [], ...historyRuns()).some(
				(run) => !isTerminalRun(run),
			)
				? RUNS_POLL_INTERVAL_MS
				: IDLE_RUNS_POLL_INTERVAL_MS,
	});
	const history = useInfiniteQuery({
		queryKey: historyKey,
		queryFn: ({ pageParam, signal }) => fetchPage(pageParam, signal),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.next_cursor,
		// A filtered 200 can revoke shared runs on any loaded page.
		enabled: !!jobId && consumer,
		staleTime: consumer ? 0 : Infinity,
		refetchInterval: (query) => {
			if (!consumer) return false;
			return query.state.data?.pages.some((page) => page.items.some((run) => !isTerminalRun(run)))
				? RUNS_POLL_INTERVAL_MS
				: IDLE_RUNS_POLL_INTERVAL_MS;
		},
	});
	const primary = consumer ? history : latest;
	const accessDenied = lostRunAccess(latest.error) || lostRunAccess(history.error);
	const waitingForAccess = consumer && !history.isFetchedAfterMount;
	const pages = history.data?.pages;
	const head = consumer ? pages?.[0] : latest.data;
	const visible =
		!!head && !accessDenied && !waitingForAccess && !(consumer && history.isRefetchError);
	const hasNextPage = visible && (pages ? history.hasNextPage : !!head.next_cursor);
	return {
		accessDenied,
		isPending: primary.isPending || waitingForAccess,
		refetch: primary.refetch,
		data: visible
			? mergeJobRuns(
					consumer ? [] : (latest.data?.observed ?? []),
					...(pages?.map((page) => page.items) ?? []),
				)
			: undefined,
		latestRuns: visible ? head.items : undefined,
		isError: latest.isError || history.isError,
		hasNextPage,
		isFetchingNextPage: history.isFetching,
		fetchNextPage: () => {
			if (!jobId || !hasNextPage) return Promise.resolve();
			if (!pages && head) {
				const { items, next_cursor } = head;
				client.setQueryData(historyKey, { pages: [{ items, next_cursor }], pageParams: [null] });
			}
			return history.fetchNextPage();
		},
	};
}

export function useJobRunQuery(
	projectId: string,
	notebookId: string,
	jobId: string | null,
	runId: string | null,
	enabled: boolean,
	refreshAccess = false,
) {
	return useQuery({
		...jobRunQueryOptions(projectId, notebookId, jobId ?? '', runId ?? ''),
		enabled: enabled && !!jobId && !!runId,
		retry: false,
		staleTime: refreshAccess ? 0 : RUNS_POLL_INTERVAL_MS,
		refetchInterval: (query) =>
			lostRunAccess(query.state.error)
				? false
				: query.state.data && !isTerminalRun(query.state.data)
					? RUNS_POLL_INTERVAL_MS
					: refreshAccess
						? IDLE_RUNS_POLL_INTERVAL_MS
						: false,
	});
}

export function useCancelJobRun(projectId: string, notebookId: string) {
	return useApiMutation(
		({ jobId, runId, graceSeconds }: { jobId: string; runId: string; graceSeconds?: number }) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/cancel', {
					body: graceSeconds === undefined ? undefined : { grace_seconds: graceSeconds },
					params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
				}),
			),
		({ jobId, runId }) => [
			jobKeys.runs(projectId, notebookId, jobId),
			jobKeys.run(projectId, notebookId, jobId, runId),
		],
		{ suppressErrorToast: true },
	);
}

async function fetchRunArtifact(
	projectId: string,
	notebookId: string,
	jobId: string,
	runId: string,
	artifact: 'html' | 'logs',
): Promise<string | null> {
	const res = await fetch(
		`${notebookPath(projectId, notebookId)}/jobs/${encodeURIComponent(jobId)}/runs/${encodeURIComponent(runId)}/${artifact}`,
	);
	if (res.status === 404) {
		const error = await apiErrorFromResponse(res, 'Run not found');
		if (isApiErrorCode(error, 'NO_RUN_OUTPUT')) return null;
		throw error;
	}
	if (!res.ok)
		throw await apiErrorFromResponse(res, `Failed to load run ${artifact} (HTTP ${res.status})`);
	return res.text();
}

export function useJobRunArtifactQuery(run: JobRun, artifact: 'html' | 'logs') {
	const { project_id, notebook_id, job_id, run_id } = run;
	const key = artifact === 'html' ? jobKeys.runHtml : jobKeys.runLogs;
	return useQuery({
		queryKey: key(project_id, notebook_id, job_id, run_id),
		queryFn: () => fetchRunArtifact(project_id, notebook_id, job_id, run_id, artifact),
		staleTime: Infinity,
	});
}

const RUN_FOLLOW_RETRY_MS = 2000;
/** Replace the view this long before its credential expires. */
const RUN_FOLLOW_RENEW_MARGIN_MS = 60_000;

// Each view embeds a short-lived credential. Reopening Output needs a fresh one.
export function useJobRunFollowQuery(run: JobRun) {
	const { project_id: projectId, notebook_id: notebookId, job_id: jobId, run_id: runId } = run;
	return useQuery({
		queryKey: jobKeys.runFollow(projectId, notebookId, jobId, runId),
		queryFn: async ({ signal }) => {
			try {
				return await apiData(
					apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/jobs/{jid}/runs/{rid}/follow', {
						signal,
						params: { path: { pid: projectId, nid: notebookId, jid: jobId, rid: runId } },
					}),
				);
			} catch (error) {
				if (isApiErrorCode(error, 'RUN_NOT_FOLLOWABLE')) return null;
				throw error;
			}
		},
		refetchOnMount: 'always',
		gcTime: 0,
		staleTime: Number.POSITIVE_INFINITY,
		// A new view remounts the frame, so refetch only when the current one must be replaced.
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		refetchInterval: (query) => {
			if (lostRunAccess(query.state.error)) return false;
			const view = query.state.data;
			if (!view) return RUN_FOLLOW_RETRY_MS;
			return Math.max(
				Date.parse(view.expires_at) - Date.now() - RUN_FOLLOW_RENEW_MARGIN_MS,
				RUN_FOLLOW_RETRY_MS,
			);
		},
	});
}

// Sessions

export function projectSessionsQueryOptions(projectId: string) {
	return queryOptions({
		queryKey: sessionKeys.listByProject(projectId),
		queryFn: async () =>
			(
				await apiData(
					apiClient.GET('/api/v1/projects/{pid}/sessions', {
						params: { path: { pid: projectId } },
					}),
				)
			).items,
		refetchInterval: SESSIONS_POLL_INTERVAL_MS,
		staleTime: SESSIONS_POLL_INTERVAL_MS,
	});
}

// Background polls must not suspend the notebook table.
export function useProjectSessionsQuery(projectId: string, enabled = true) {
	return useQuery({ ...projectSessionsQueryOptions(projectId), enabled });
}

/**
 * Provisioning a cold sandbox can take a while (the kernel may build its uv venv
 * on first boot), and teardown saves the notebook and destroys the sandbox
 * synchronously with no server-side budget bounding it — so both override the
 * client's default 20s timeout. Must exceed the provisioner's waitForPort budget.
 */
export const SESSION_LIFECYCLE_TIMEOUT_MS = 150_000; // 2.5 minutes

interface StartSessionOptions {
	visitId?: string;
	signal?: AbortSignal;
	onProgress?: (progress: SandboxStartupSnapshot) => void;
	/** The editor URL, when the hub can show the saved notebook before the sandbox runs. */
	onEditorPage?: (url: string) => void;
	timeoutMs?: number;
}

function startSessionRequest(
	projectId: string,
	notebookId: string,
	mode: 'edit' | 'app',
	{
		computeProfile,
		editIntent,
		visitId,
		signal,
		onProgress,
		onEditorPage,
		timeoutMs = SESSION_LIFECYCLE_TIMEOUT_MS,
	}: StartSessionOptions & {
		computeProfile?: 'default';
		editIntent?: 'temporary';
	} = {},
) {
	const params = { path: { pid: projectId, nid: notebookId } };
	const body = {
		...(mode === 'app' ? { mode, ...(visitId ? { app_visit_id: visitId } : {}) } : {}),
		...(computeProfile ? { compute_profile: computeProfile } : {}),
		...(editIntent ? { edit_intent: editIntent } : {}),
	};
	return readSessionStart(
		apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions', {
			params,
			parseAs: 'stream',
			...(onProgress ? { headers: { Accept: 'text/event-stream' } } : {}),
			...(Object.keys(body).length > 0 ? { body } : {}),
			// A late app response supplies the assignment needed to release an abandoned visit.
			signal: mode === 'app' ? undefined : signal,
			timeout: timeoutMs,
		}),
		onProgress,
		onEditorPage,
	);
}

function useStartSessionRequest(
	projectId: string,
	notebookId: string,
	mode: 'edit' | 'app',
	computeProfile?: 'default',
	editIntent?: 'temporary',
) {
	return useApiMutation(
		(options: StartSessionOptions | void) =>
			retrySessionAdmission(
				() =>
					startSessionRequest(projectId, notebookId, mode, {
						...options,
						computeProfile,
						editIntent,
					}),
				options?.signal,
			),
		() => (mode === 'app' ? [] : [sessionKeys.listByProject(projectId)]),
		{ suppressErrorToast: true },
	);
}

export function useStartSession(
	projectId: string,
	notebookId: string,
	mode: 'edit' | 'app' = 'edit',
	editIntent?: 'temporary',
) {
	return useStartSessionRequest(projectId, notebookId, mode, undefined, editIntent);
}

export function useStartSessionWithDefault(
	projectId: string,
	notebookId: string,
	mode: 'edit' | 'app' = 'edit',
	editIntent?: 'temporary',
) {
	return useStartSessionRequest(projectId, notebookId, mode, 'default', editIntent);
}

async function restartEditorSessionRequest(
	projectId: string,
	notebookId: string,
	sessionId: string,
) {
	try {
		await stopSessionSafely(projectId, notebookId, sessionId);
	} catch (err) {
		// A reaped session is already stopped, so the requested restart can continue.
		if (!isNotFoundError(err)) throw err;
	}
	return startSessionRequest(projectId, notebookId, 'edit');
}

export function useRestartApp(
	projectId: string,
	notebookId: string,
	opts?: { suppressErrorToast?: boolean },
) {
	return useApiMutation(
		(sessionId: string) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions', {
					params: { path: { pid: projectId, nid: notebookId } },
					body: { mode: 'app', replace_app_session_id: sessionId },
					timeout: SESSION_LIFECYCLE_TIMEOUT_MS,
				}),
			),
		() => [sessionKeys.listByProject(projectId)],
		opts?.suppressErrorToast ? { suppressErrorToast: true } : undefined,
	);
}

export function useRestartSession(projectId: string) {
	return useApiMutation(
		({ notebookId, sessionId }: { notebookId: string; sessionId: string }) =>
			restartEditorSessionRequest(projectId, notebookId, sessionId),
		() => [sessionKeys.listByProject(projectId)],
	);
}

export function useStopSession(
	projectId: string,
	notebookId: string,
	opts?: { suppressErrorToast?: boolean },
) {
	const invalidate = useInvalidate();
	return useApiMutation(
		async (target: StopTarget) => {
			await stopSessionSafely(projectId, notebookId, target).finally(() =>
				invalidate(sessionKeys.listByProject(projectId), sessionKeys.editor(projectId, notebookId)),
			);
			invalidate(
				notebookKeys.html(projectId, notebookId),
				notebookKeys.detail(projectId, notebookId),
				notebookKeys.versions(projectId, notebookId),
			);
		},
		undefined,
		opts?.suppressErrorToast ? { suppressErrorToast: true } : undefined,
	);
}

export function getEditorSessionState(projectId: string, notebookId: string, signal?: AbortSignal) {
	return apiData(
		apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/editor-session', {
			params: { path: { pid: projectId, nid: notebookId } },
			signal,
		}),
	);
}

export function editorSessionQueryOptions(projectId: string, notebookId: string) {
	return queryOptions({
		queryKey: sessionKeys.editor(projectId, notebookId),
		queryFn: ({ signal }) => getEditorSessionState(projectId, notebookId, signal),
	});
}

export function useEditorSessionQuery(
	projectId: string,
	notebookId: string,
	enabled = true,
	currentUserId?: string,
) {
	return useQuery({
		...editorSessionQueryOptions(projectId, notebookId),
		enabled,
		refetchInterval: (query) =>
			currentUserId && query.state.data?.holder?.user_id === currentUserId ? false : 10_000,
	});
}

export function useTakeoverEditorSession(projectId: string, notebookId: string) {
	return useApiMutation(
		(body: {
			takeover_id: string;
			expected_holder_session_id: string;
			expected_activity: 'active' | 'idle' | 'unknown' | 'starting';
			acknowledge_disruption: true;
		}) =>
			apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/editor-session/takeover', {
					params: { path: { pid: projectId, nid: notebookId } },
					body,
					timeout: 300_000,
				}),
			),
		() => [sessionKeys.editor(projectId, notebookId), sessionKeys.listByProject(projectId)],
	);
}

export function useAdminMigrationsQuery() {
	return useQuery({
		queryKey: adminKeys.migrations(),
		queryFn: () => apiData(apiClient.GET('/api/v1/admin/migrations')),
		staleTime: 5_000,
		refetchInterval: (query) =>
			query.state.status === 'error' ? false : query.state.data?.poll ? 5_000 : false,
		refetchIntervalInBackground: false,
		refetchOnWindowFocus: true,
		refetchOnReconnect: true,
		retry: 2,
	});
}

export function useRequestMigrationAttempt() {
	return useApiMutation(
		() => apiData(apiClient.POST('/api/v1/admin/migrations/run', { body: {} })),
		() => [adminKeys.migrations()],
		{ suppressErrorToast: true },
	);
}
