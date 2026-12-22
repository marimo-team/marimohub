import { withAbortSignal } from '@marimo-hub/core';
import type { AuthenticatedPrincipal, Project, ProjectId } from '@marimo-hub/core';
import { ForbiddenError, NotFoundError } from '@marimo-hub/core/errors';
import type { ApiDeps, ResolvedApiDeps } from '../context';
import {
	assertProjectActionOn,
	authorizationService,
	canDeploymentAction,
	delegatedPrincipalFailure,
	loadVisibleProject,
	principalDeadline,
} from '../shared';

export interface ConversationOperationContext {
	deps: ResolvedApiDeps;
	principal: AuthenticatedPrincipal;
	pid: ProjectId;
	signal?: AbortSignal;
	appBaseUrl?: string;
}

export function chatAvailable(deps: Pick<ApiDeps, 'ai'>): boolean {
	return Boolean(deps.ai?.chat && (deps.ai.chatRuntime || deps.ai.languageModelFor));
}

export function requireChat(deps: Pick<ApiDeps, 'ai'>): void {
	if (!chatAvailable(deps)) throw new NotFoundError('Project chat is not enabled');
}

/** Chat acts with a person's authority; machine credentials cannot hold conversations. */
export function assertConversationPrincipal(principal: AuthenticatedPrincipal): void {
	if (principal.credential.kind === 'service-account')
		throw new ForbiddenError('Project chat requires a human identity');
}

/** When the caller's session or entitlements lapse; throws once they already have. */
export function chatPrincipalDeadline(principal: AuthenticatedPrincipal): number {
	const deadline = principalDeadline(principal);
	if (!(deadline > Date.now())) throw new ForbiddenError('Chat authorization has expired');
	return deadline;
}

export async function assertChatPrincipalCurrent(
	deps: Pick<ApiDeps, 'services'>,
	principal: AuthenticatedPrincipal,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const failure = await withAbortSignal(delegatedPrincipalFailure(deps, principal), signal);
	signal?.throwIfAborted();
	if (failure === 'expired') throw new ForbiddenError('Chat authorization has expired');
	if (failure === 'revoked') throw new ForbiddenError('Personal access token has been revoked');
	if (failure === 'suspended') throw new ForbiddenError('User account is suspended');
}

export async function loadAuthorizedChatProject({
	deps,
	principal,
	pid,
	signal,
}: ConversationOperationContext): Promise<Project> {
	await assertChatPrincipalCurrent(deps, principal, signal);
	const project = await withAbortSignal(
		loadVisibleProject(deps.services.projects, pid, principal, deps),
		signal,
	);
	signal?.throwIfAborted();
	chatPrincipalDeadline(principal);
	return project;
}

export async function chatIntegrationManagement(
	deps: ResolvedApiDeps,
	principal: AuthenticatedPrincipal,
	project: Project,
) {
	const [manage, org] = await Promise.all([
		authorizationService(deps).authorize(principal, 'integration.manage', {
			kind: 'project',
			project,
		}),
		deps.orgIntegrations !== undefined &&
			canDeploymentAction(principal, 'org-integration.manage', deps),
	]);
	return { project: manage.allowed, org };
}

export async function authorizeChatCatalog(input: ConversationOperationContext) {
	const project = await authorizeConversation(input);
	await assertProjectActionOn(project, input.principal, 'integration.read', input.deps);
	return project;
}

export async function authorizeConversation(input: ConversationOperationContext): Promise<Project> {
	input.signal?.throwIfAborted();
	requireChat(input.deps);
	assertConversationPrincipal(input.principal);
	return loadAuthorizedChatProject(input);
}
