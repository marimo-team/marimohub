import {
	BUCKET_SCAN_CONCURRENCY,
	HostNotebookId,
	isSafeWorkspacePath,
	mapWithConcurrency,
	NotFoundError,
	sessionMode,
	workspaceSourcePolicy,
} from '@marimo-hub/core';
import type {
	AuthenticatedPrincipal,
	NotebookDetail,
	NotebookId,
	Project,
	ProjectId,
	PublicNotebookEntry,
	Session,
	WorkspaceSourcePolicy,
} from '@marimo-hub/core';
import { OPERATIONS, RUNTIME_OPERATIONS } from '@marimo-hub/host-protocol';
import type { HostCatalogSnapshot, HostEvent, HostNotebookRecord } from '@marimo-hub/host-protocol';
import type { ApiDeps } from '../context';
import { withRequestMemo } from '../requestMemo';
import { authorizeMcpSession } from '../mcp/sessionActivity';
import { authorizationService, loadAuthorizedNotebook, loadVisibleProject } from '../shared';

export function parseHostNotebookId(id: string) {
	try {
		return HostNotebookId.parse(id);
	} catch {
		throw new NotFoundError('Notebook not found');
	}
}

export async function loadHostNotebook(
	deps: ApiDeps,
	principal: AuthenticatedPrincipal,
	id: string,
) {
	const parsed = parseHostNotebookId(id);
	const project = await loadVisibleProject(
		deps.services.projects,
		parsed.projectId,
		principal,
		deps,
	);
	const notebook = await loadAuthorizedNotebook(
		deps,
		project,
		parsed.notebookId,
		principal,
		'project.read',
	);
	let session: Session | undefined;
	if (parsed.sessionId) {
		try {
			session = await deps.services.sessions.getSession(project.id, parsed.sessionId);
		} catch (error) {
			if (error instanceof NotFoundError) throw new NotFoundError('Notebook not found');
			throw error;
		}
	}
	if (session) {
		if (
			session.notebook_id !== notebook.meta.id ||
			sessionMode(session) !== 'edit' ||
			!session.ephemeral ||
			session.user_id !== principal.id ||
			!['starting', 'running'].includes(session.status)
		)
			throw new NotFoundError('Notebook not found');
		await authorizeMcpSession(deps, principal, session);
	}
	return { project, notebook, session };
}

export async function projectOperations(
	deps: ApiDeps,
	principal: AuthenticatedPrincipal,
	project: Project,
) {
	const decision = await authorizationService(deps).authorize(principal, 'notebook.write', {
		kind: 'project',
		project,
	});
	return decision.allowed ? ['notebook.create'] : [];
}

type HostNotebookMeta = Pick<
	NotebookDetail['meta'],
	'id' | 'title' | 'updated_at' | 'security_labels'
>;
type HostNotebookSubject = HostNotebookMeta & { workspace: WorkspaceSourcePolicy };

export function hostNotebookSubject({
	meta,
	source,
}: {
	meta: HostNotebookMeta;
	source: NotebookDetail['source'];
}): HostNotebookSubject {
	const { id, title, updated_at, security_labels } = meta;
	return { id, title, updated_at, security_labels, workspace: workspaceSourcePolicy(source) };
}

async function listedNotebookSubject(
	deps: ApiDeps,
	project: Project,
	entry: PublicNotebookEntry,
): Promise<HostNotebookSubject> {
	const [source, labels] = await Promise.all([
		deps.services.notebooks.getNotebookSource(project.id, entry.id, { consistency: 'validated' }),
		deps.services.notebooks.getSecurityLabels(project.id, entry.id, { consistency: 'validated' }),
	]);
	return hostNotebookSubject({ meta: { ...entry, security_labels: labels ?? undefined }, source });
}

export async function notebookRecord(
	deps: ApiDeps,
	principal: AuthenticatedPrincipal,
	project: Project,
	notebook: HostNotebookSubject,
	session?: Session,
): Promise<HostNotebookRecord & { entry_notebook: string | null }> {
	const authz = authorizationService(deps);
	const resource = { project, notebookLabels: notebook.security_labels ?? null };
	const [write, start, attach] = await Promise.all([
		authz.authorize(principal, 'notebook.write', {
			kind: 'project',
			...resource,
		}),
		authz.authorize(principal, 'session.start', {
			kind: 'session-start',
			...resource,
			mode: 'edit',
		}),
		authz.authorize(principal, 'session.attach', {
			kind: 'session',
			...resource,
			session: session ?? {
				mode: 'edit',
				ephemeral: false,
				user_id: principal.id,
				editor_sandbox_sharing: deps.policy.editorSandboxSharing,
			},
		}),
	]);
	const { entryNotebook, persistSessionEdits } = notebook.workspace;
	const operations: string[] = [];
	if (write.allowed && !session) operations.push('notebook.update');
	// Viewer throwaways are outside the host editor protocol.
	if (start.allowed && start.role !== 'viewer' && attach.allowed) {
		operations.push(
			...RUNTIME_OPERATIONS.filter((operation) => {
				if (operation === 'notebook.save') return write.allowed && !session && persistSessionEdits;
				// Scratch Python can write workspace files even when its bindings are temporary.
				if (operation === 'runtime.execute' || operation === 'notebook.edit') return write.allowed;
				return true;
			}),
		);
	}
	return {
		id: HostNotebookId.create(project.id, notebook.id, session?.session_id),
		project_id: project.id,
		// Host paths are relative to a project root. Hub notebooks each have their own workspace.
		path: null,
		entry_notebook:
			isSafeWorkspacePath(entryNotebook) && !/^[a-z]:/i.test(entryNotebook) ? entryNotebook : null,
		name: session ? `${notebook.title} (temporary)` : notebook.title,
		modified_at: notebook.updated_at,
		operations,
	};
}

export interface HostCatalog extends HostCatalogSnapshot {
	/** Present sessions per visible project, so runtime discovery need not list them again. */
	sessions: Map<ProjectId, Session[]>;
}

export const HUB_HOST = { operations: OPERATIONS };

export async function catalogEvents(
	rawDeps: ApiDeps,
	principal: AuthenticatedPrincipal,
	signal?: AbortSignal,
): Promise<HostCatalog> {
	// SSE can refresh the catalog repeatedly after the caller's access changes.
	const deps = withRequestMemo(rawDeps);
	const events: HostEvent[] = [{ event: 'host', data: { host: HUB_HOST } }];
	const sessionsByProject = new Map<ProjectId, Session[]>();
	const projects = await deps.services.projects.listProjects({
		subject: principal,
		policy: deps.policy,
		resourceSecurity: deps.resourceSecurity,
	});
	for (const entry of projects) {
		signal?.throwIfAborted();
		const project = await loadVisibleProject(deps.services.projects, entry.id, principal, deps);
		events.push({
			event: 'project',
			data: {
				project: {
					id: project.id,
					name: project.name,
					root: null,
					status: 'indexed',
					message: null,
					operations: await projectOperations(deps, principal, project),
				},
			},
		});
		const notebooks = await deps.services.notebooks.listNotebooks(project.id, {
			subject: principal,
			policy: deps.policy,
			resourceSecurity: deps.resourceSecurity,
		});
		const subjects = new Map<NotebookId, HostNotebookSubject>();
		const records = await mapWithConcurrency(
			notebooks,
			BUCKET_SCAN_CONCURRENCY,
			async (notebook) => {
				signal?.throwIfAborted();
				const subject = await listedNotebookSubject(deps, project, notebook);
				subjects.set(notebook.id, subject);
				return notebookRecord(deps, principal, project, subject);
			},
		);
		for (const notebook of records) events.push({ event: 'notebook', data: { notebook } });
		const sessions = await deps.services.sessions.listActiveByProject(project.id);
		sessionsByProject.set(project.id, sessions);
		for (const session of sessions) {
			if (!session.ephemeral || sessionMode(session) !== 'edit' || session.user_id !== principal.id)
				continue;
			const subject = subjects.get(session.notebook_id);
			if (!subject || !['starting', 'running'].includes(session.status)) continue;
			try {
				await authorizeMcpSession(deps, principal, session);
			} catch {
				continue;
			}
			events.push({
				event: 'notebook',
				data: {
					notebook: await notebookRecord(deps, principal, project, subject, session),
				},
			});
		}
	}
	return { events, sessions: sessionsByProject };
}
