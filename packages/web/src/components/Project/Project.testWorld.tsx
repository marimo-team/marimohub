import { asRecord } from '@marimo-hub/core/validation';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Project } from './Project';
import { makeCapabilities } from '@/test/apiStub';
import { installMatchMedia, jsonError, jsonOk, renderWithClient } from '@/test/render';
import type { NotebookEntry, NotebookTemplate, ProjectDetail, Session } from '@/types';
import type { WorkspaceItem } from '@marimo-hub/client';

export const PID = 'proj-x';

export const project = (): ProjectDetail => ({
	id: PID,
	owner: 'me',
	members: [],
	status: 'active',
	created_at: '2025-03-05T14:00:00Z',
	updated_at: '2025-03-05T14:00:00Z',
	name: 'Sales',
	description: 'revenue',
	tags: [],
	default_role: 'inherit',
	federation: { enabled: false },
	federation_effective: { enabled: false, source: 'project' },
	your_role: 'manager',
});

export const notebook = (): NotebookEntry => ({
	id: 'nb-1',
	title: 'Forecast',
	description: '',
	tags: [],
	status: 'active',
	author: 'me',
	source_type: 'local',
	created_at: '2025-03-05T14:00:00Z',
	updated_at: '2025-03-05T14:00:00Z',
	last_run_at: null,
});

export const runningSession = (): Session => ({
	session_id: 'sess-1',
	project_id: PID,
	notebook_id: 'nb-1',
	status: 'running',
	mode: 'edit',
	can: { attach: false, stop: false },
	started_at: '2025-03-05T14:00:00Z',
	last_heartbeat: '2025-03-05T14:00:00Z',
	sandbox_url: 'https://sandbox.example/kernel',
});

export const stoppableSession = (): Session => ({
	...runningSession(),
	can: { attach: true, stop: true },
});

export const template: NotebookTemplate = {
	id: 'nb-report',
	project_id: 'proj-starters',
	project_name: 'Starters',
	title: 'Weekly report',
	description: 'Revenue by region',
	updated_at: notebook().updated_at,
};

export function makeFetch(
	options: {
		notebooks?: NotebookEntry[];
		copyDestinations?: { id: string; name: string }[];
		sessions?: Session[];
		capabilities?: unknown;
		role?: ProjectDetail['your_role'];
		project?: Partial<ProjectDetail>;
		sessionDeleteError?: boolean;
		workspaceEntries?: Record<string, WorkspaceItem[]>;
	} = {},
) {
	const notebooks = options.notebooks ?? [notebook()];
	const sessions = options.sessions ?? [];
	const capabilities = options.capabilities ?? makeCapabilities({ jobs: { available: true } });
	const proj = {
		...project(),
		...options.project,
		...(options.role ? { your_role: options.role } : {}),
	};
	const calls: { url: string; method: string; body: unknown }[] = [];
	const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const parsedUrl = new URL(url, 'http://localhost');
		const method = init?.method ?? 'GET';
		const body = typeof init?.body === 'string' ? asRecord(JSON.parse(init.body)) : undefined;
		calls.push({ url, method, body });

		if (method === 'GET' && parsedUrl.pathname.endsWith('/notebook-templates')) {
			return jsonOk({
				items: parsedUrl.searchParams.get('q') === 'missing' ? [] : [template],
				next_cursor: null,
			});
		}
		if (method === 'GET' && url.endsWith('/projects/proj-starters/notebooks/nb-report/content'))
			return jsonOk({ code: 'print(42)' });
		if (method === 'POST' && url.endsWith('/projects/proj-starters/notebooks/nb-report/copy'))
			return jsonOk({ ...notebook(), id: 'nb-report-copy', title: body?.title, project_id: PID });
		if (method === 'DELETE' && url.endsWith(`/projects/${PID}`)) return jsonOk(null);
		if (method === 'PATCH' && url.endsWith(`/projects/${PID}`)) return jsonOk(project());
		if (method === 'POST' && url.endsWith(`/projects/${PID}/notebooks`))
			return jsonOk({ id: 'nb-new', title: body?.title });
		if (method === 'DELETE' && url.endsWith(`/projects/${PID}/notebooks/nb-1`)) return jsonOk(null);
		if (
			method === 'GET' &&
			parsedUrl.pathname.endsWith('/projects') &&
			parsedUrl.searchParams.get('editable_only') === 'true' &&
			parsedUrl.searchParams.get('status') === 'active'
		)
			return jsonOk({ items: options.copyDestinations ?? [], next_cursor: null });
		if (method === 'POST' && url.endsWith(`/projects/${PID}/notebooks/nb-1/copy`))
			return jsonOk({
				...notebook(),
				id: 'nb-copy',
				title: body?.title,
				project_id: body?.destination_project_id,
			});
		if (method === 'POST' && url.endsWith(`/projects/${PID}/notebooks/nb-1/duplicate`))
			return jsonOk({ ...notebook(), id: 'nb-copy', title: 'Forecast (copy)' });
		if (method === 'POST' && url.endsWith(`/projects/${PID}/notebooks/nb-1/sync-token/rotate`))
			return jsonOk({ sync_token: 'rotated-token' });
		if (method === 'PATCH' && url.endsWith(`/projects/${PID}/notebooks/nb-1`))
			return jsonOk({ ...notebook(), compute_profile: body?.compute_profile });
		if (method === 'PATCH' && url.endsWith(`/projects/${PID}/notebooks/nb-1/source`))
			return jsonOk({ source: body });
		if (
			method === 'GET' &&
			parsedUrl.pathname.includes(`/projects/${PID}/notebooks/nb-1/sessions/`)
		) {
			return jsonOk(
				sessions.find((session) => parsedUrl.pathname.endsWith(`/${session.session_id}`)) ??
					runningSession(),
			);
		}
		if (method === 'DELETE' && url.includes(`/projects/${PID}/notebooks/nb-1/sessions/`)) {
			if (options.sessionDeleteError) return jsonError('INTERNAL_ERROR', 'restart failed');
			return jsonOk(null);
		}
		if (method === 'POST' && url.endsWith(`/projects/${PID}/notebooks/nb-1/sessions`))
			return jsonOk({
				...runningSession(),
				session_id: 'sess-restarted',
				mode: body?.mode ?? 'edit',
			});
		if (method === 'GET' && url.endsWith(`/projects/${PID}/notebooks/nb-1`))
			return jsonOk({
				meta: notebook(),
				readme: null,
				source:
					notebooks.find((entry) => entry.id === 'nb-1')?.source_type === 'git'
						? {
								type: 'git',
								provider: 'github',
								repo: 'acme/analytics',
								branch: 'main',
								root_path: 'apps',
								entry_notebook: 'dashboard.py',
								sync_mode: 'push',
								current_version_id: 'ver-1',
								commit: 'abc123',
								last_synced_at: '2025-03-05T14:00:00Z',
							}
						: { type: 'local', current_version_id: 'ver-1' },
			});
		if (method === 'GET' && url.endsWith(`/projects/${PID}/notebooks/nb-1/content`))
			return jsonOk({ code: 'print("download")' });
		if (method === 'GET' && url.endsWith(`/projects/${PID}/notebooks/nb-1/workspace.zip`))
			return new Response(new Blob(['zip']), { status: 200 });
		if (
			method === 'GET' &&
			parsedUrl.pathname.endsWith(`/projects/${PID}/notebooks/nb-1/workspace/access`)
		)
			return jsonOk({
				writable: true,
				read_only_reason: null,
				protected_paths: [
					{ path: '/notebook.py', denied_operations: ['move', 'delete'] },
					{ path: '/pyproject.toml', denied_operations: ['move', 'delete'] },
				],
			});
		if (
			method === 'GET' &&
			parsedUrl.pathname.endsWith(`/projects/${PID}/notebooks/nb-1/workspace/entries`)
		)
			return jsonOk({
				items: options.workspaceEntries?.[parsedUrl.searchParams.get('path') ?? '/'] ?? [
					{
						path: '/notebook.py',
						name: 'notebook.py',
						kind: 'file',
						size: 18,
						modified_at: 1_741_183_200_000,
						mime_type: 'text/x-python',
					},
				],
			});
		if (method === 'GET' && url.endsWith(`/projects/${PID}/notebooks/nb-1/html`))
			return new Response('<html>outputs</html>', {
				status: 200,
				headers: { 'content-type': 'text/html' },
			});

		if (method === 'GET' && parsedUrl.pathname.endsWith(`/projects/${PID}/thumbnails`))
			return jsonOk({});
		if (method === 'GET' && parsedUrl.pathname.endsWith(`/projects/${PID}/notebooks`)) {
			const q = parsedUrl.searchParams.get('q')?.toLocaleLowerCase();
			const tag = parsedUrl.searchParams.get('tag');
			const status = parsedUrl.searchParams.get('status');
			const items = notebooks.filter(
				(entry) =>
					(status ? entry.status === status : entry.status !== 'deleted') &&
					(!tag || entry.tags.includes(tag)) &&
					(!q || `${entry.title} ${entry.description}`.toLocaleLowerCase().includes(q)),
			);
			return jsonOk({ items, next_cursor: null });
		}
		if (url.includes(`/projects/${PID}/sessions`))
			return jsonOk({ items: sessions, next_cursor: null });
		if (url.includes('/capabilities')) return jsonOk(capabilities);
		if (url.includes('/users')) return jsonOk({});
		if (url.endsWith(`/projects/${PID}`)) return jsonOk(proj);
		throw new Error(`unexpected fetch: ${method} ${url}`);
	});
	vi.stubGlobal('fetch', impl);
	return calls;
}

export async function renderProject(route = `/projects/${PID}`) {
	const result = renderWithClient(
		<Routes>
			<Route path="/projects/proj-other" element={<div>Destination project</div>} />
			<Route path="/projects/:pid" element={<Project />} />
			<Route path="/projects/:pid/notebooks/:nid/snapshot" element={<div>snapshot page</div>} />
			<Route path="/projects" element={<div>home</div>} />
		</Routes>,
		{ route, suspenseFallback: <div>loading</div> },
	);
	await waitFor(() => expect(screen.getByRole('heading', { name: 'Sales' })).toBeInTheDocument());
	await waitFor(() => expect(screen.getByRole('status')).not.toHaveTextContent('Loading'));
	return result;
}

export async function chooseNotebookAction(
	user: ReturnType<typeof userEvent.setup>,
	...path: string[]
) {
	await user.click(screen.getByRole('button', { name: /Notebook actions for/ }));
	for (const name of path) await user.click(await screen.findByRole('menuitem', { name }));
}

export function installDownloadMocks() {
	const createObjectURL = vi.fn(() => 'blob:download');
	const revokeObjectURL = vi.fn();
	const DownloadURL = class extends URL {};
	DownloadURL.createObjectURL = createObjectURL;
	DownloadURL.revokeObjectURL = revokeObjectURL;
	vi.stubGlobal('URL', DownloadURL);
	return { createObjectURL, revokeObjectURL };
}

beforeEach(() => {
	installMatchMedia();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});
