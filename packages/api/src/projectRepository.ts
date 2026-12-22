import type { AuthenticatedPrincipal, ProjectId } from '@marimo-hub/core';
import type { ChatRepository } from '@marimo-hub/core/chat';
import { ForbiddenError, UnavailableError, ValidationError } from '@marimo-hub/core/errors';
import { GITHUB_ORIGIN, gitHubRepository } from '@marimo-hub/core/git-repo';
import {
	MAX_REPOSITORY_FILE_BYTES,
	RepositoryNavigationSchema,
} from '@marimo-hub/core/ports/source-control';
import type { RepositoryNavigation } from '@marimo-hub/core/ports/source-control';
import { isSafeWorkspaceRootPath } from '@marimo-hub/core/remote-workspace';
import { redactSecretText } from './chat/toolPreview';
import { withRequestMemo } from './requestMemo';
import type { ResolvedApiDeps } from './context';
import { assertProjectActionOn, authMethodFor, delegatedPrincipalFailure } from './shared';

const REPOSITORY_TEXT_BYTES = 16 * 1024;

interface ProjectRepositoryContext {
	deps: ResolvedApiDeps;
	principal: AuthenticatedPrincipal;
	pid: ProjectId;
	signal?: AbortSignal;
}

async function authorizeProject({ deps, principal, pid, signal }: ProjectRepositoryContext) {
	signal?.throwIfAborted();
	if (
		authMethodFor(principal.credential.kind) !== 'session' ||
		(await delegatedPrincipalFailure(deps, principal))
	)
		throw new ForbiddenError('Sign in to use your connected GitHub account');
	const project = await deps.services.projects.getProject(pid, { consistency: 'validated' });
	await assertProjectActionOn(project, principal, 'project.read', deps);
}

async function authorizeRepository(context: ProjectRepositoryContext, repo: string) {
	const { deps, principal, pid, signal } = context;
	await authorizeProject(context);
	const repository = gitHubRepository(repo, GITHUB_ORIGIN)?.url;
	if (!repository) throw new ValidationError('Invalid GitHub repository');
	const account = await deps.githubAccounts?.reference(principal.id);
	const reader = await deps.sourceControl?.getUserRepositoryReader?.('github', pid, principal.id);
	if (!reader) throw new ForbiddenError('Connected GitHub access is unavailable');
	signal?.throwIfAborted();
	// A tree walk can span many requests. Discard the result if access changed in flight.
	const confirmAccess = async () => {
		await authorizeProject({ ...context, deps: withRequestMemo(deps) });
		deps.sourceControl?.assertRepositoryAllowed?.('github', repository, pid);
		if (account) await deps.githubAccounts?.assertCurrent(principal.id, account);
		signal?.throwIfAborted();
	};
	return { repository, reader, confirmAccess };
}

function checkPath(path: string) {
	if (!path || path.length > 1024 || path.trim() !== path || !isSafeWorkspaceRootPath(path))
		throw new ValidationError('Invalid repository path');
}

export async function browseProjectRepository(
	context: ProjectRepositoryContext,
	repo: string,
	selection: RepositoryNavigation,
) {
	const parsed = RepositoryNavigationSchema.safeParse(selection);
	if (!parsed.success) throw new ValidationError('Invalid repository selection');
	if (parsed.data.operation === 'directory' && parsed.data.path) checkPath(parsed.data.path);
	const { repository, reader, confirmAccess } = await authorizeRepository(context, repo);
	const result = await reader.browse({
		repository,
		selection: parsed.data,
		signal: context.signal,
	});
	await confirmAccess();
	if ('pyproject' in result) throw new UnavailableError('Unexpected repository response');
	return { repository, ...result };
}

export function inRepositoryScope(
	{ paths }: ChatRepository,
	path: string,
	type: 'file' | 'directory',
) {
	return (
		paths.length === 0 ||
		paths.some(
			(entry) =>
				(entry.type === type && entry.path === path) ||
				(entry.type === 'directory' && path.startsWith(`${entry.path}/`)),
		)
	);
}

export type RepositoryTextResult =
	| { status: 'ok'; text: string; truncated: boolean }
	| { status: 'missing' | 'unsupported' | 'too_large' | 'binary' };

export async function readProjectRepositoryFile(
	context: ProjectRepositoryContext,
	pin: ChatRepository,
	path: string,
): Promise<RepositoryTextResult> {
	checkPath(path);
	if (!/^[a-f0-9]{40}$/i.test(pin.ref)) throw new ValidationError('A full commit SHA is required');
	if (!inRepositoryScope(pin, path, 'file'))
		throw new ForbiddenError('File is outside the selected repository paths');
	const { repository, reader, confirmAccess } = await authorizeRepository(context, pin.repository);
	const result = await reader.readFile({
		repository,
		commit: pin.ref,
		path,
		signal: context.signal,
	});
	await confirmAccess();
	if (result.status !== 'ok') return { status: result.status };
	const { bytes } = result;
	if (bytes.length > MAX_REPOSITORY_FILE_BYTES) return { status: 'too_large' };
	if (bytes.includes(0)) return { status: 'binary' };
	let source: string;
	try {
		source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		return { status: 'binary' };
	}
	// Truncating first can hide the end of a credential, such as the @ in URL userinfo.
	const text = redactSecretText(source);
	const { read } = new TextEncoder().encodeInto(text, new Uint8Array(REPOSITORY_TEXT_BYTES));
	return { status: 'ok', text: text.slice(0, read), truncated: read < text.length };
}
