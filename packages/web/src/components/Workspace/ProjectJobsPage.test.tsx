import { JobsPage } from '@/components/Jobs/JobsPage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { projectKeys } from '@/api/queryKeys';
import { projectJobsKey } from '@/api/projectJobs';
import type { RouteHandler, StubRequest } from '@/test/apiStub';
import { stubApi } from '@/test/apiStub';
import { deferred } from '@/test/deferred';
import { installMatchMedia, jsonError, renderWithClient, setupUser } from '@/test/render';
import type { Job, JobCreateBody, JobRun, ProjectRole } from '@/types';
import { ProjectJobsPage } from './ProjectJobsPage';
import { ProjectSourceGate } from './ProjectSourceGate';

const catalogSearch = '?tab=jobs';
const jobs = '/api/v1/projects/p/jobs';
const runs = '/api/v1/projects/p/runs';
const notebookJobs = '/api/v1/projects/p/notebooks/n/jobs';
const endpoint = `${notebookJobs}/j`;
const selectedRun = `${endpoint}/runs/r2`;
const job: Job = {
	id: 'j',
	name: 'Sales',
	notebook_id: 'n',
	notebook_title: 'Report',
	project_id: 'p',
	enabled: true,
	actions: { trigger: true, manage: true },
	created_at: '2026-01-01T00:00:00Z',
	updated_at: '2026-01-02T00:00:00Z',
	created_by: 'u',
	concurrency_policy: 'forbid',
	schedule: { cron: '0 9 * * 1-5', timezone: 'America/New_York' },
	next_scheduled_at: '2026-01-02T14:00:00Z',
};
const retry: JobRun = {
	run_id: 'r2',
	job_id: 'j',
	job_name: 'Sales',
	notebook_id: 'n',
	notebook_title: 'Report',
	project_id: 'p',
	trigger: 'manual',
	triggered_by: 'u',
	status: 'running',
	attempt: 2,
	retry_of: 'r1',
	queued_at: '2026-01-01T12:00:00Z',
	timeout_seconds: 300,
};

function page<T>(items: T[], next_cursor: string | null = null) {
	return { items, next_cursor };
}

async function chooseJobAction(user: ReturnType<typeof setupUser>, action: string, name = 'Sales') {
	await user.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
	await user.click(await screen.findByText(action));
}

function queries(calls: StubRequest[], path: string) {
	return calls
		.filter((c) => c.url.pathname === path)
		.map((c) => Object.fromEntries(c.url.searchParams));
}

function Navigation() {
	const navigate = useNavigate();
	const { search } = useLocation();
	return (
		<>
			<button type="button" onClick={() => void navigate(-1)}>
				History back
			</button>
			<button type="button" onClick={() => void navigate(1)}>
				History forward
			</button>
			<button type="button" onClick={() => void navigate('/projects/p/jobs')}>
				Sidebar jobs
			</button>
			<output aria-label="Query string">{search}</output>
		</>
	);
}

function Destination() {
	const location = useLocation();
	const navigate = useNavigate();
	return (
		<button type="button" onClick={() => void navigate(-1)}>
			{location.state.from}
		</button>
	);
}

function setup({
	available = true,
	notebookPage = false,
	role = 'editor',
	denied = false,
	failNext = false,
	search = '',
	routes = {},
}: {
	available?: boolean;
	notebookPage?: boolean;
	role?: ProjectRole;
	denied?: boolean;
	failNext?: boolean;
	search?: string;
	routes?: Record<string, RouteHandler>;
} = {}) {
	installMatchMedia(false);
	let failed = false;
	const api = stubApi(
		{
			'/api/v1/apps': ({ url }) =>
				url.searchParams.get('project_id') !== 'p' || denied
					? jsonError('NOT_FOUND', 'Not found', 404)
					: {
							items: [],
							next_cursor: null,
							project: { id: 'p', name: 'Analysis', your_role: role },
						},
			'/api/v1/projects/p': () =>
				denied || role === 'app-user'
					? jsonError('NOT_FOUND', 'Not found', 404)
					: { id: 'p', name: 'Analysis', your_role: role },
			'/api/v1/projects/p/notebooks': ({ url }) => {
				if (!url.searchParams.has('cursor'))
					return page([{ id: 'first', title: 'First notebook' }], 'next');
				if (failNext && !failed) {
					failed = true;
					return jsonError('UNAVAILABLE', 'Unavailable', 503);
				}
				return page([{ id: 'second', title: 'Second notebook' }]);
			},
			[`POST ${notebookJobs}/preview-schedule`]: {
				evaluated_at: '2026-01-01T00:00:00Z',
				occurrences: [job.next_scheduled_at],
			},
			[runs]: page([]),
			[jobs]: page([job]),
			...routes,
		},
		{ capabilities: { jobs: { available }, project_alerts: { available: true } } },
	);
	const user = setupUser();
	const { client } = renderWithClient(
		<>
			<Navigation />
			<Routes>
				<Route path="/projects/:pid" element={<ProjectSourceGate />}>
					<Route
						path="notebooks/:nid/jobs"
						element={notebookPage ? <JobsPage /> : <Destination />}
					/>
					<Route path="jobs" element={<ProjectJobsPage />} />
				</Route>
				<Route path="/apps" element={<h1>Apps</h1>} />
				<Route path="/projects" element={<p>Projects destination</p>} />
			</Routes>
		</>,
		{ route: `/projects/p/jobs${search}`, errorBoundary: true },
	);
	return { user, client, ...api };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Project jobs navigation', () => {
	it('keeps history gated when the availability probe fails and supports retry', async () => {
		let available = false;
		const { user, requests } = setup({
			routes: {
				'/api/v1/capabilities': () =>
					available ? { jobs: { available: true } } : jsonError('UNAVAILABLE', 'Unavailable', 503),
			},
		});
		await screen.findByText('Could not check job availability.');
		expect(requests).not.toContain(runs);
		available = true;
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await screen.findByText('No runs yet');
	});

	it('makes no list requests when jobs are disabled', async () => {
		const { requests } = setup({ available: false });
		await screen.findByText('Jobs are not enabled');
		expect(requests.some((url) => /\/(notebooks|runs|jobs)/.test(url))).toBe(false);
	});

	it('redirects app users before loading lists', async () => {
		const { requests } = setup({ role: 'app-user' });
		await screen.findByRole('heading', { name: 'Apps' });
		expect(requests).toContain('/api/v1/apps?project_id=p');
		expect(requests.filter((url) => url === '/api/v1/projects/p')).toHaveLength(1);
		expect(requests.some((url) => /\/(notebooks|runs|jobs)/.test(url))).toBe(false);
	});

	it('makes no list requests when project access is denied', async () => {
		const { requests } = setup({ denied: true });
		await waitFor(() => expect(screen.getByText('Projects destination')).toBeVisible());
		expect(requests.some((url) => /\/(notebooks|runs|jobs)/.test(url))).toBe(false);
	});
});

describe('Project runs', () => {
	it('refreshes the active filter when returning from a notebook cancellation', async () => {
		let run = {
			...retry,
			actions: {
				stop: true,
				trigger: true,
				manage: true,
				inspect_output: true,
				follow: false,
				read_logs: true,
			},
		};
		const { user, calls } = setup({
			search: '?status=active',
			notebookPage: true,
			routes: {
				[runs]: () => page(run.status === 'running' ? [run] : []),
				'/api/v1/projects/p/notebooks/n': {
					meta: { id: 'n', title: 'Report' },
					source: { type: 'local' },
				},
				[notebookJobs]: page([job]),
				[`${endpoint}/runs`]: () => page([run]),
				[selectedRun]: () => run,
				[`POST ${selectedRun}/cancel`]: () => {
					run = { ...run, status: 'cancelled' };
					return run;
				},
			},
		});
		await user.click(await screen.findByRole('link', { name: /Sales.*Attempt 2/ }));
		await user.click(await screen.findByRole('button', { name: 'Cancel immediately' }));
		await user.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel immediately' }),
		);
		await waitFor(() => expect(run.status).toBe('cancelled'));
		await user.click(screen.getByRole('button', { name: 'History back' }));
		await screen.findByText('No matching runs');
		expect(queries(calls, runs).at(-1)).toMatchObject({ status: 'active' });
	});
	it('bounds empty scans, continues with the same filters and restores the exact retry on Back', async () => {
		const { user, calls } = setup({
			search: '?status=active&triggered_by_me=true',
			routes: {
				[selectedRun]: { ...retry, job_name: 'Renamed' },
				[runs]: ({ url }) => {
					const cursor = Number(url.searchParams.get('cursor'));
					return cursor < 3 ? page([], String(cursor + 1)) : page([retry]);
				},
			},
		});
		const more = await screen.findByRole('button', { name: 'Load more runs' });
		const pages = () => queries(calls, runs);
		expect(pages()).toHaveLength(3);
		await user.click(more);
		const link = await screen.findByRole('link', { name: /Sales.*Attempt 2/ });
		expect(link).toHaveAttribute('href', '/projects/p/notebooks/n/jobs?job=j&run=r2');
		expect(screen.getByRole('link', { name: 'Report' })).toHaveAttribute(
			'href',
			'/projects/p/notebooks/n/jobs',
		);
		expect(pages().map((q) => q.cursor ?? null)).toEqual([null, '1', '2', '3']);
		for (const query of pages())
			expect(query).toMatchObject({
				status: 'active',
				triggered_by_me: 'true',
			});
		link.focus();
		await user.keyboard('{Enter}');
		await user.click(
			await screen.findByRole('button', {
				name: '/projects/p/jobs?status=active&triggered_by_me=true',
			}),
		);
		expect(await screen.findByRole('link', { name: /Sales.*Attempt 2/ })).toHaveFocus();
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		const renamed = await screen.findByRole('link', { name: /Renamed.*Attempt 2/ });
		expect(renamed).toHaveAttribute('aria-current', 'true');
		expect(
			pages()
				.slice(4)
				.map((q) => q.cursor),
		).toEqual([undefined, '1', '2']);
		expect(queries(calls, selectedRun)).toHaveLength(1);
		await user.click(screen.getByRole('button', { name: 'Load more runs' }));
		await screen.findByRole('link', { name: /Sales.*Attempt 2/ });
		expect(screen.getAllByRole('link', { name: /Attempt 2/ })).toHaveLength(1);
	});
	it('composes Mine with status and replaces Mine with an exact actor plus a tag pair', async () => {
		const { user, calls } = setup();
		await user.click(await screen.findByRole('button', { name: 'Failed' }));
		await user.click(screen.getByRole('button', { name: 'Mine' }));
		const last = () => queries(calls, runs).at(-1);
		expect(last()).toEqual({ status: 'failed', triggered_by_me: 'true' });
		await user.click(screen.getByRole('button', { name: 'Filter by status' }));
		await user.click(await screen.findByText('Timed out'));
		await user.click(screen.getByRole('button', { name: 'Filters' }));
		await user.type(screen.getByLabelText('Exact user ID'), 'me');
		await user.type(screen.getByLabelText('Tag key'), 'app.name');
		await user.type(screen.getByLabelText('Tag value'), 'A & B');
		await user.keyboard('{Enter}');
		await waitFor(() =>
			expect(last()).toEqual({
				status: 'timed_out',
				triggered_by: 'me',
				tag_key: 'app.name',
				tag_value: 'A & B',
			}),
		);
	});
	it('retries errors and removes a deleted attempt or moved notebook on refresh', async () => {
		const responses = [
			jsonError('UNAVAILABLE', 'Unavailable', 503),
			page([{ ...retry, notebook_title: undefined, job_name: undefined }]),
			page([]),
		];
		const { user } = setup({ routes: { [runs]: () => responses.shift()! } });
		await user.click(await screen.findByRole('button', { name: 'Retry' }));
		expect(await screen.findByRole('link', { name: 'n' })).toBeVisible();
		expect(screen.getByRole('link', { name: /j.*Attempt 2/ })).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByText('No runs yet');
		expect(screen.queryByRole('link', { name: 'n' })).toBeNull();
	});
	it.each([401, 403, 404])('shows unavailable on %i', async (status) => {
		setup({ routes: { [runs]: jsonError('FORBIDDEN', 'Unavailable', status) } });
		expect(await screen.findByRole('alert')).toHaveTextContent('runs are unavailable');
	});
});

describe('Project catalog', () => {
	it('restores the second page and focus on Back until an explicit refresh', async () => {
		const { user, calls } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: ({ url }) =>
					url.searchParams.has('cursor')
						? page([job])
						: page([{ ...job, id: 'other', name: 'First job' }], 'next'),
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Load more jobs' }));
		await user.click(await screen.findByRole('link', { name: 'Sales' }));
		await user.click(await screen.findByRole('button', { name: '/projects/p/jobs?tab=jobs' }));
		const restored = await screen.findByRole('link', { name: 'Sales' });
		expect(restored).toHaveFocus();
		expect(restored).toHaveAttribute('aria-current', 'true');
		expect(screen.getByRole('button', { name: 'Run Sales' })).toBeEnabled();
		expect(queries(calls, jobs)).toEqual([{}, { cursor: 'next' }]);

		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByRole('button', { name: 'Load more jobs' });
		expect(screen.queryByRole('link', { name: 'Sales' })).toBeNull();
		expect(queries(calls, jobs)).toEqual([{}, { cursor: 'next' }, {}]);
	});

	function setupRoleChange(
		initial: ProjectRole,
		load: (role: ProjectRole) => Promise<ReturnType<typeof page<Job | JobRun>> | Response>,
		path = jobs,
	) {
		let role = initial;
		const { user, client } = setup({
			search: path === jobs ? catalogSearch : '',
			routes: {
				'/api/v1/projects/p': () => ({ id: 'p', name: 'Analysis', your_role: role }),
				[path]: () => load(role),
			},
		});
		async function changeRole(next: ProjectRole) {
			role = next;
			await act(() => client.refetchQueries({ queryKey: projectKeys.detail('p') }));
		}
		return { user, changeRole };
	}

	it.each([
		['jobs', jobs, 'No jobs yet'],
		['runs', runs, 'No runs yet'],
	])('rechecks %s on Back after a role change away from the list', async (_, path, empty) => {
		let shared = true;
		const { user, changeRole } = setupRoleChange(
			'viewer',
			async () => (shared ? page([path === jobs ? job : retry]) : page([])),
			path,
		);
		await user.click(await screen.findByRole('link', { name: /^Sales/ }));
		const back = await screen.findByRole('button', { name: /^\/projects\/p\/jobs/ });
		await changeRole('editor');
		shared = false;
		await changeRole('viewer');
		await user.click(back);
		await screen.findByText(empty);
		expect(screen.queryByRole('link', { name: /^Sales/ })).toBeNull();
	});

	it('keeps unsaved parameters when the project role changes from editor to manager', async () => {
		const { user, changeRole } = setupRoleChange('editor', async () => page([job]));
		await chooseJobAction(user, 'Edit');
		await user.type(await screen.findByLabelText('Parameters'), 'region=us');
		await changeRole('manager');
		await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
		expect(screen.getByLabelText('Parameters')).toHaveValue('region=us');
	});

	it.each(['revoked', 'failed'])(
		'withholds cached viewer grants on return (%s refresh)',
		async (result) => {
			const gate = deferred();
			let returning = false;
			const { user, changeRole } = setupRoleChange('viewer', async (role) => {
				if (role === 'editor') return page([job]);
				if (returning) {
					await gate.promise;
					if (result === 'failed') return jsonError('UNAVAILABLE', 'Offline', 503);
					return page([
						{ ...job, name: 'Updated sales', actions: { manage: false, trigger: false } },
					]);
				}
				return page([{ ...job, actions: { manage: false, trigger: true } }]);
			});
			await screen.findByRole('button', { name: 'Run Sales' });
			await changeRole('editor');
			await screen.findByRole('button', { name: 'Actions for Sales' });
			returning = true;
			await changeRole('viewer');
			await waitFor(() => expect(screen.queryByRole('button', { name: 'New job' })).toBeNull());
			const cachedAction = screen.queryByRole('button', { name: 'Run Sales' });
			gate.resolve();
			expect(cachedAction).toBeNull();
			await screen.findByText(result === 'failed' ? 'Could not load jobs.' : 'Updated sales');
			expect(screen.queryByRole('button', { name: /^Run / })).toBeNull();
			if (result === 'failed') {
				returning = false;
				await user.click(screen.getByRole('button', { name: 'Retry' }));
				await screen.findByRole('button', { name: 'Run Sales' });
			}
		},
	);

	it('drops the editor draft and cached actions while checking a new role', async () => {
		const gate = deferred();
		const { user, changeRole } = setupRoleChange('editor', async (role) => {
			if (role === 'editor') return page([job]);
			await gate.promise;
			return page([{ ...job, actions: { manage: false, trigger: true } }]);
		});
		await chooseJobAction(user, 'Edit');
		await screen.findByLabelText('Name');
		await changeRole('viewer');
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull();
		gate.resolve();
		await screen.findByRole('button', { name: 'Run Sales' });
		expect(screen.queryByRole('button', { name: 'Actions for Sales' })).toBeNull();
	});

	it('renders server times, duplicate names and explicit grants only', async () => {
		setup({
			search: catalogSearch,
			role: 'viewer',
			routes: {
				[jobs]: page([
					job,
					{ ...job, id: 'j2', enabled: false, actions: undefined },
					{ ...job, id: 'j3', schedule: undefined, actions: { trigger: false, manage: false } },
				]),
			},
		});
		const table = await screen.findByRole('table');
		const links = within(table).getAllByRole('link', { name: 'Sales' });
		expect(links.map((link) => link.getAttribute('href'))).toEqual(
			['j', 'j2', 'j3'].map((id) => `/projects/p/notebooks/n/jobs?job=${id}`),
		);
		expect(table).toHaveTextContent('Weekdays at 09:00');
		expect(table).toHaveTextContent('America/New_York');
		expect(table).toHaveTextContent(/Jan 2,? 09:00/);
		expect(table).toHaveTextContent('Paused');
		expect(table).toHaveTextContent('Manual only');
		expect(screen.getAllByRole('button', { name: 'Run Sales' })).toHaveLength(1);
		expect(screen.getAllByRole('button', { name: 'Actions for Sales' })).toHaveLength(1);
		expect(screen.queryByRole('button', { name: 'New job' })).toBeNull();
	});
	it.each([true, false])(
		'distinguishes an empty catalog from no notebooks (has notebooks %s)',
		async (hasNotebooks) => {
			setup({
				search: catalogSearch,
				routes: {
					[jobs]: page([]),
					'/api/v1/projects/p/notebooks': page(hasNotebooks ? [{ id: 'n' }] : []),
				},
			});
			expect(
				await screen.findByText(hasNotebooks ? 'No jobs yet' : 'No notebooks yet'),
			).toBeVisible();
		},
	);
	it('keeps notebook choices on a failed page, retries and opens the shared create form', async () => {
		const { user } = setup({ failNext: true });
		await user.click(await screen.findByRole('button', { name: 'New job' }));
		await user.click(await screen.findByRole('button', { name: 'Load more notebooks' }));
		const retryButton = await screen.findByRole('button', { name: 'Retry' });
		expect(screen.getByText('First notebook')).toBeVisible();
		await user.click(retryButton);
		await user.click(await screen.findByText('Second notebook'));
		expect(
			within(await screen.findByRole('dialog', { name: 'New job' })).getByText('Second notebook'),
		).toBeVisible();
		expect(await screen.findByRole('button', { name: 'Create job' })).toBeVisible();
	});
	it('searches notebooks by title and disambiguates identical titles by ID', async () => {
		const { user, calls } = setup({
			routes: {
				'POST /api/v1/projects/p/notebooks/two/jobs': { ...job },
				'/api/v1/projects/p/notebooks': ({ url }) =>
					page(
						url.searchParams.get('q') === 'Data'
							? ['one', 'two'].map((id) => ({ id, title: 'Data' }))
							: [],
					),
			},
		});
		await user.click(await screen.findByRole('button', { name: 'New job' }));
		await user.type(screen.getByRole('searchbox'), 'Data');
		await user.click(await screen.findByRole('button', { name: /Data.*two/ }));
		await user.type(await screen.findByLabelText('Name'), 'Report');
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await waitFor(() =>
			expect(
				calls.some(
					(c) => c.method === 'POST' && c.url.pathname === '/api/v1/projects/p/notebooks/two/jobs',
				),
			).toBe(true),
		);
	});
	it('creates a private manual copy with the original execution settings and no alerts', async () => {
		const original: Job = {
			...job,
			consumer_execution: true,
			consumer_history: 'shared',
			notifications: { on: ['success', 'failure'] },
			parameters: { region: 'west' },
			retry: { max_retries: 3, backoff_seconds: 90 },
			timeout_seconds: 300,
			concurrency_policy: 'allow',
		};
		const created: JobCreateBody = {
			name: 'Sales (copy)',
			enabled: false,
			consumer_execution: false,
			consumer_history: 'private',
			parameters: original.parameters,
			retry: original.retry,
			timeout_seconds: 300,
			concurrency_policy: 'allow',
		};
		let saved = false;
		const copy = {
			...job,
			...created,
			id: 'copy',
			schedule: undefined,
			next_scheduled_at: undefined,
		};
		const { user, calls } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: () => page(saved ? [original, copy] : [original]),
				[`POST ${notebookJobs}`]: () => {
					saved = true;
					return copy;
				},
			},
		});
		await chooseJobAction(user, 'Duplicate');
		const dialog = within(await screen.findByRole('dialog', { name: 'New job' }));
		expect(dialog.getByText('Report')).toBeVisible();
		expect(dialog.getByLabelText('Name')).toHaveValue('Sales (copy)');
		expect(dialog.getByLabelText('Parameters')).toHaveValue('region=west');
		expect(dialog.getByLabelText('Schedule')).toHaveValue('manual');
		await user.click(dialog.getByText('Retries, timeout and overlap'));
		expect(dialog.getByLabelText('Retries on failure')).toHaveValue('3');
		expect(dialog.getByLabelText('Retry backoff (seconds)')).toHaveValue('90');
		await user.click(dialog.getByText('App access'));
		expect(dialog.getByRole('switch', { name: /Allow app/ })).not.toBeChecked();
		expect(dialog.getByRole('radio', { name: /^Private/ })).toBeChecked();
		await user.click(dialog.getByText('Project alerts'));
		for (const toggle of dialog.getAllByRole('switch', { name: /Notify when/ }))
			expect(toggle).not.toBeChecked();
		const writes = () =>
			calls
				.filter((c) => c.method !== 'GET')
				.map(({ method, url, body }) => ({ method, path: url.pathname, body }));
		expect(writes()).toEqual([]);
		await user.click(dialog.getByRole('button', { name: 'Create job' }));
		expect(await screen.findByRole('link', { name: 'Sales (copy)' })).toHaveAttribute(
			'href',
			'/projects/p/notebooks/n/jobs?job=copy',
		);
		expect(writes()).toEqual([{ method: 'POST', path: notebookJobs, body: created }]);
	});

	it('keeps the duplicate draft after a rejected create and leaves the source unchanged', async () => {
		const name = 'x'.repeat(120);
		const { user, calls } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: page([{ ...job, name }]),
				[`POST ${notebookJobs}`]: () => jsonError('FORBIDDEN', 'Cannot create a copy', 403),
			},
		});
		await chooseJobAction(user, 'Duplicate', name);
		expect(await screen.findByLabelText('Name')).toHaveValue(name);
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await screen.findAllByText('Cannot create a copy');
		expect(screen.getByLabelText('Name')).toHaveValue(name);
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(screen.getByRole('link', { name })).toBeVisible();
		expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(1);
	});

	it('sends the displayed revision and refreshes actions on conflict', async () => {
		let allowed = true;
		const { user, fetch } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: () => page([{ ...job, actions: { manage: allowed, trigger: allowed } }]),
				[`PATCH ${endpoint}`]: () => {
					allowed = false;
					return jsonError('PRECONDITION_FAILED', 'Stale', 412);
				},
			},
		});
		await chooseJobAction(user, 'Pause schedule');
		await screen.findByText(/Someone else changed/);
		const init = fetch.mock.calls.find(([, o]) => o?.method === 'PATCH')![1];
		expect(new Headers(init?.headers).get('if-match')).toBe(job.updated_at);
		expect(JSON.parse(String(init?.body))).toEqual({ enabled: false });
		await waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Actions for Sales' })).toBeNull(),
		);
		expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull();
	});

	it('resumes a schedule, runs on demand and confirms deletion separately', async () => {
		const { user, calls, fetch } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: page([{ ...job, enabled: false }]),
				[`POST ${endpoint}/runs`]: { ...retry },
				[`PATCH ${endpoint}`]: { ...job },
				[`DELETE ${endpoint}`]: {},
			},
		});
		await chooseJobAction(user, 'Resume schedule');
		await screen.findByText('Schedule resumed');
		expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ enabled: true });
		await user.click(screen.getByRole('button', { name: 'Run Sales' }));
		await screen.findByText('Run queued');
		const init = fetch.mock.calls.find(([, o]) => o?.method === 'POST')![1];
		expect(new Headers(init?.headers).get('idempotency-key')).toBeTruthy();
		await chooseJobAction(user, 'Delete job');
		const dialog = await screen.findByRole('dialog');
		expect(dialog).toHaveTextContent('also deletes its run history');
		expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
		await user.click(within(dialog).getByRole('button', { name: 'Delete job' }));
		await screen.findByText('Job deleted');
		expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
	});
	it.each([false, true])(
		'reuses the project submission key after a lost confirmation (later page %s)',
		async (later) => {
			let first = true;
			const { user, fetch } = setup({
				search: catalogSearch,
				routes: {
					[jobs]: ({ url }) =>
						!later || url.searchParams.has('cursor')
							? page([job])
							: page([{ ...job, id: 'other', name: 'Another job' }], 'next'),
					[`POST ${endpoint}/runs`]: () => {
						if (first) {
							first = false;
							return Response.json({ accepted: true }, { status: 201 });
						}
						return { ...retry };
					},
				},
			});
			const button = () => screen.findByRole('button', { name: 'Run Sales' });
			const nextPage = async () => {
				if (later) await user.click(await screen.findByRole('button', { name: 'Load more jobs' }));
			};
			await nextPage();
			await user.click(await button());
			if (later)
				await waitFor(() => expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull());
			await nextPage();
			await waitFor(() => expect(screen.getByRole('button', { name: 'Run Sales' })).toBeEnabled());
			await user.click(await button());
			await screen.findByText('Run queued');
			const keys = fetch.mock.calls
				.filter(([, o]) => o?.method === 'POST')
				.map(([, o]) => new Headers(o?.headers).get('idempotency-key'));
			expect(keys[0]).toBeTruthy();
			expect(keys).toEqual([keys[0], keys[0]]);
		},
	);
	it('keeps a pending submission disabled after remounting its catalog row', async () => {
		const gate = deferred();
		const { user, calls } = setup({
			search: catalogSearch,
			routes: {
				[`POST ${endpoint}/runs`]: async () => {
					await gate.promise;
					return { ...retry };
				},
			},
		});
		const button = () => screen.findByRole('button', { name: 'Run Sales' });
		await user.click(await button());
		await user.click(screen.getByRole('link', { name: 'Runs' }));
		await screen.findByText('No runs yet');
		await user.click(screen.getByRole('link', { name: 'Jobs' }));
		const remounted = await button();
		const disabled = remounted.hasAttribute('disabled');
		gate.resolve();
		await screen.findByText('Run queued');
		await waitFor(() => expect(screen.getByRole('button', { name: 'Run Sales' })).toBeEnabled());
		expect(disabled).toBe(true);
		expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
	});

	it('blocks keyboard deletion during catalog revalidation', async () => {
		const gate = deferred();
		let checking = false;
		const { user, client, calls } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: async () => {
					if (checking) await gate.promise;
					return page([job]);
				},
			},
		});
		await chooseJobAction(user, 'Delete job');
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Delete job' });
		checking = true;
		const refresh = client.refetchQueries({ queryKey: projectJobsKey('p') });
		await waitFor(() => expect(submit).toBeDisabled());
		fireEvent.submit(submit.closest('form')!);
		gate.resolve();
		await act(() => refresh);
		await waitFor(() => expect(submit).toBeEnabled());
		expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
	});

	it.each(['revoked', 'changed', 'failed'])(
		'discards a delete confirmation after a %s catalog refresh',
		async (change) => {
			let response: ReturnType<typeof page<Job>> | Response = page([job]);
			const { user, client, calls } = setup({
				search: catalogSearch,
				routes: { [jobs]: () => response },
			});
			await chooseJobAction(user, 'Delete job');
			await screen.findByRole('dialog');
			const refresh = () => client.refetchQueries({ queryKey: projectJobsKey('p') });
			if (change === 'revoked') response = page([{ ...job, actions: undefined }]);
			if (change === 'changed') response = page([{ ...job, updated_at: '2026-03-01T00:00:00Z' }]);
			if (change === 'failed') response = jsonError('UNAVAILABLE', 'Offline', 503);
			await act(refresh);
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			response = page([job]);
			await act(refresh);
			await screen.findByRole('button', { name: 'Actions for Sales' });
			expect(screen.queryByRole('dialog')).toBeNull();
			expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
		},
	);

	it('refreshes grants after a denied trigger', async () => {
		let granted = true;
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: () => page([{ ...job, actions: { trigger: granted, manage: false } }]),
				[`POST ${endpoint}/runs`]: () => {
					granted = false;
					return jsonError('FORBIDDEN', 'Access revoked', 403);
				},
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Run Sales' }));
		await screen.findByText('Access revoked');
		await waitFor(() => expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull());
	});
	it('continues past empty definition pages with the same name filter and opens Edit', async () => {
		const { user, calls } = setup({
			search: `${catalogSearch}&q=Sale`,
			routes: {
				[jobs]: ({ url }) => (url.searchParams.has('cursor') ? page([job]) : page([], 'next')),
			},
		});
		await chooseJobAction(user, 'Edit');
		expect(queries(calls, jobs)).toEqual([{ q: 'Sale' }, { q: 'Sale', cursor: 'next' }]);
		expect(await screen.findByLabelText('Name')).toHaveValue('Sales');
	});
});

describe('Catalog drafts during refresh', () => {
	const first = { ...job, id: 'first', name: 'First job' };
	const latest = page([{ ...first, name: 'Latest job' }], 'more');

	async function refreshDraft(
		action: 'Edit' | 'Duplicate',
		...responses: (ReturnType<typeof page<Job>> | Response)[]
	) {
		let refreshed = false;
		const context = setup({
			search: catalogSearch,
			routes: {
				[jobs]: ({ url }) => {
					if (refreshed) return responses.shift() ?? latest;
					return url.searchParams.has('cursor') ? page([job]) : page([first], 'more');
				},
				[`PATCH ${endpoint}`]: () => jsonError('PRECONDITION_FAILED', 'Stale', 412),
				[`POST ${notebookJobs}`]: { ...job, id: 'copy', name: 'Unsaved draft' },
			},
		});
		const { user, client, calls } = context;
		await user.click(await screen.findByRole('button', { name: 'Load more jobs' }));
		await chooseJobAction(user, action);
		const name = await screen.findByLabelText('Name');
		await user.clear(name);
		await user.type(name, 'Unsaved draft');
		refreshed = true;
		act(() => {
			client.setQueriesData({ queryKey: projectJobsKey('p') }, (data) => data, {
				updatedAt: Date.now() - 61_000,
			});
		});
		window.dispatchEvent(new Event('visibilitychange'));
		await waitFor(() => expect(queries(calls, jobs)).toEqual([{}, { cursor: 'more' }, {}]));
		return context;
	}

	it.each([
		['leaves the loaded pages', latest],
		[
			'returns with a newer revision',
			page([{ ...job, name: 'Latest job', updated_at: '2026-02-01T00:00:00Z' }]),
		],
	] as const)(
		'keeps an edit and submits the opening revision when the job %s',
		async (_, response) => {
			const { user, fetch } = await refreshDraft('Edit', response);
			await screen.findByText('Latest job');
			expect(screen.getByLabelText('Name')).toHaveValue('Unsaved draft');
			await user.click(screen.getByRole('button', { name: 'Save' }));
			await screen.findByRole('button', { name: 'Reload saved job' });
			expect(screen.getByLabelText('Name')).toHaveValue('Unsaved draft');
			const patch = fetch.mock.calls.find(([, init]) => init?.method === 'PATCH')?.[1];
			expect(new Headers(patch?.headers).get('if-match')).toBe(job.updated_at);
		},
	);

	it('creates the duplicate after its second-page row unmounts', async () => {
		const { user, calls } = await refreshDraft('Duplicate');
		await screen.findByText('Latest job');
		expect(screen.getByLabelText('Name')).toHaveValue('Unsaved draft');
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(
			calls.find((c) => c.url.pathname === notebookJobs && c.method === 'POST')?.body,
		).toMatchObject({
			name: 'Unsaved draft',
			enabled: false,
			consumer_history: 'private',
		});
	});

	it.each([
		['Edit', 'manage is denied', page([{ ...job, actions: { manage: false, trigger: true } }])],
		['Duplicate', 'grants are missing', page([{ ...job, actions: undefined }])],
		['Edit', 'catalog access is revoked', jsonError('FORBIDDEN', 'Access revoked', 403)],
		['Duplicate', 'the job disappears from the complete catalog', page([first])],
	] as const)('closes %s when %s', async (action, _, response) => {
		const { calls } = await refreshDraft(action, response);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(calls.some((c) => c.method === 'PATCH' || c.url.pathname === notebookJobs)).toBe(false);
	});

	it('keeps a draft on a transient catalog error', async () => {
		const { calls, user } = await refreshDraft(
			'Duplicate',
			jsonError('UNAVAILABLE', 'Unavailable', 503),
		);
		await screen.findByText('Could not load jobs.');
		const submit = screen.getByRole('button', { name: 'Create job' });
		expect(submit).toBeDisabled();
		fireEvent.submit(submit.closest('form')!);
		expect(calls.some((c) => c.method === 'POST' && c.url.pathname === notebookJobs)).toBe(false);
		await user.click(screen.getByRole('button', { name: 'Retry refresh' }));
		await waitFor(() => expect(submit).toBeEnabled());
		expect(screen.getByLabelText('Name')).toHaveValue('Unsaved draft');
	});
});

describe('Project jobs failure recovery', () => {
	it('requires a tag key but respects an exact empty tag value', async () => {
		const { user, calls } = setup();
		await user.click(await screen.findByRole('button', { name: 'Filters' }));
		await user.type(screen.getByLabelText('Tag value'), 'orphan');
		await user.click(screen.getByRole('button', { name: 'Apply filters' }));
		expect(await screen.findByText('Enter a key for the tag value.')).toBeVisible();
		await user.type(screen.getByLabelText('Tag key'), 'app-version');
		await user.clear(screen.getByLabelText('Tag value'));
		await user.click(screen.getByRole('button', { name: 'Apply filters' }));
		await screen.findByText('No matching runs');
		expect(queries(calls, runs)).toEqual([{}, { tag_key: 'app-version', tag_value: '' }]);
	});

	it('removes old actions immediately while changing the catalog search', async () => {
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: ({ url }) => page(url.searchParams.has('q') ? [] : [job]),
			},
		});
		await screen.findByRole('button', { name: 'Run Sales' });
		await user.type(screen.getByRole('searchbox'), 'x');
		expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull();
		await screen.findByText('No matching jobs');
		await user.clear(screen.getByRole('searchbox'));
		await screen.findByRole('button', { name: 'Run Sales' });
	});

	it('removes stale notebook choices as soon as a search starts', async () => {
		const { user } = setup({
			routes: {
				'/api/v1/projects/p/notebooks': ({ url }) =>
					page(url.searchParams.has('q') ? [] : [{ id: 'n', title: 'Original' }]),
			},
		});
		await user.click(await screen.findByRole('button', { name: 'New job' }));
		await screen.findByText('Original');
		await user.type(screen.getByRole('searchbox'), 'x');
		expect(screen.queryByText('Original')).toBeNull();
		await screen.findByText('No matching notebooks');
	});

	it('refreshes active history when a trigger settles after leaving the catalog', async () => {
		const pending = deferred();
		let queued = false;
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[runs]: () => page(queued ? [retry] : []),
				[`POST ${endpoint}/runs`]: async () => {
					await pending.promise;
					queued = true;
					return { ...retry };
				},
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Run Sales' }));
		await user.click(screen.getByRole('link', { name: 'Runs' }));
		await screen.findByText('No runs yet');
		pending.resolve();
		expect(await screen.findByRole('link', { name: /Sales.*Attempt 2/ })).toBeVisible();
	});

	it('keeps the failed edit open and reads the current revision before editing again', async () => {
		let changed = false;
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: () =>
					page([changed ? { ...job, name: 'Renamed', updated_at: '2026-02-01T00:00:00Z' } : job]),
				[`PATCH ${endpoint}`]: () => {
					changed = true;
					return jsonError('PRECONDITION_FAILED', 'Stale', 412);
				},
			},
		});
		await chooseJobAction(user, 'Edit');
		await user.type(await screen.findByLabelText('Name'), ' draft');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await screen.findByRole('button', { name: 'Reload saved job' });
		expect(screen.getByLabelText('Name')).toHaveValue('Sales draft');
		await user.click(screen.getByRole('button', { name: 'Cancel' }));
		await chooseJobAction(user, 'Edit', 'Renamed');
		expect(await screen.findByLabelText('Name')).toHaveValue('Renamed');
	});

	it('hides previously loaded notebook choices when access is revoked during pagination', async () => {
		const { user } = setup({
			routes: {
				'/api/v1/projects/p/notebooks': ({ url }) =>
					url.searchParams.has('cursor')
						? jsonError('FORBIDDEN', 'No longer available', 403)
						: page([{ id: 'n', title: 'Private notebook' }], 'next'),
			},
		});
		await user.click(await screen.findByRole('button', { name: 'New job' }));
		await user.click(await screen.findByRole('button', { name: 'Load more notebooks' }));
		await screen.findByRole('alert');
		expect(screen.queryByText('Private notebook')).toBeNull();
	});

	it('hides stale actions when a permission refresh fails', async () => {
		let denied = false;
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: () => (denied ? jsonError('UNAVAILABLE', 'Unavailable', 503) : page([job])),
				[`POST ${endpoint}/runs`]: () => {
					denied = true;
					return jsonError('FORBIDDEN', 'Access revoked', 403);
				},
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Run Sales' }));
		await screen.findByText(/Could not load jobs/);
		expect(screen.queryByRole('button', { name: 'Run Sales' })).toBeNull();
	});

	it('stops a cursor cycle spanning multiple load-more clicks and can restart at page one', async () => {
		let fixed = false;
		const { user } = setup({
			routes: {
				[runs]: ({ url }) => {
					const cursor = url.searchParams.get('cursor');
					return page(
						[{ ...retry, run_id: cursor ?? 'first' }],
						fixed ? null : cursor === 'a' ? 'b' : 'a',
					);
				},
			},
		});
		for (let i = 0; i < 2; i++)
			await user.click(await screen.findByRole('button', { name: 'Load more runs' }));
		expect(await screen.findByRole('alert')).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Load more runs' })).toBeNull();
		fixed = true;
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(screen.getAllByRole('link', { name: /Attempt 2/ })).toHaveLength(1);
	});

	it('preserves loaded attempts during a transient failure and retries with the same cursor', async () => {
		let failed = false;
		const { user, calls } = setup({
			search: '?status=active',
			routes: {
				[runs]: ({ url }) => {
					if (!url.searchParams.has('cursor')) return page([retry], 'more');
					if (!failed) {
						failed = true;
						return jsonError('UNAVAILABLE', 'Unavailable', 503);
					}
					return page([{ ...retry, run_id: 'older' }]);
				},
			},
		});
		await user.click(await screen.findByRole('button', { name: 'Load more runs' }));
		await screen.findByRole('alert');
		expect(screen.getByRole('link', { name: /Attempt 2/ })).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await screen.findByRole('link', { name: /older/ });
		expect(queries(calls, runs).map((q) => q.cursor ?? null)).toEqual([null, 'more', 'more']);
	});

	it.each([
		'?tag_value=orphan',
		'?tag_key=env',
		'?triggered_by_me=true&triggered_by=other',
		'?status=typo',
	])('does not silently change an invalid shared filter %s', async (query) => {
		const { user, requests } = setup({ search: query });
		await screen.findByRole('alert');
		expect(requests.some((url) => url.startsWith(runs))).toBe(false);
		await user.click(screen.getByRole('button', { name: 'Clear filters' }));
		await screen.findByText('No runs yet');
	});
});

describe('Project job history entries', () => {
	it('scopes the attempt and focus to the originating entry, even for identical URLs', async () => {
		let refreshed = false;
		const { user } = setup({
			routes: {
				[runs]: () =>
					refreshed
						? page([{ ...retry, job_name: 'Newer', run_id: 'new' }], 'older')
						: page([retry]),
			},
		});
		await user.click(await screen.findByRole('link', { name: /Sales.*Attempt 2/ }));
		await screen.findByRole('button', { name: '/projects/p/jobs' });
		await user.click(screen.getByRole('button', { name: 'Sidebar jobs' }));
		const fresh = await screen.findByRole('link', { name: /Sales.*Attempt 2/ });
		expect(fresh).not.toHaveAttribute('aria-current');
		expect(fresh).not.toHaveFocus();
		refreshed = true;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByText('Newer');
		await user.click(screen.getByRole('button', { name: 'History back' }));
		await user.click(await screen.findByRole('button', { name: '/projects/p/jobs' }));
		expect(await screen.findByRole('link', { name: /Sales.*Attempt 2/ })).toHaveFocus();
	});

	it('tracks the catalog URL when selecting Jobs again and navigating back and forward', async () => {
		const { user } = setup({
			search: catalogSearch,
			routes: {
				[jobs]: ({ url }) =>
					page(
						url.searchParams.has('q') ? [job] : [job, { ...job, id: 'second', name: 'Payroll' }],
					),
			},
		});
		const search = await screen.findByRole<HTMLInputElement>('searchbox');
		act(() => {
			for (const letter of 'Sales')
				fireEvent.input(search, { target: { value: search.value + letter } });
		});
		expect(search).toHaveValue('Sales');
		await screen.findByRole('link', { name: 'Sales' });
		expect(screen.queryByText('Payroll')).toBeNull();
		expect(screen.getByLabelText('Query string')).toHaveTextContent('?tab=jobs&q=Sales');
		await user.click(screen.getByRole('link', { name: 'Jobs' }));
		expect(screen.getByRole('searchbox')).toHaveValue('');
		await screen.findByText('Payroll');
		await user.click(screen.getByRole('button', { name: 'History back' }));
		expect(screen.getByRole('searchbox')).toHaveValue('Sales');
		await screen.findByText('Sales');
		expect(screen.queryByText('Payroll')).toBeNull();
		await user.click(screen.getByRole('button', { name: 'History forward' }));
		expect(screen.getByRole('searchbox')).toHaveValue('');
		await screen.findByText('Payroll');
	});

	async function selectActiveAttempt(user: ReturnType<typeof setupUser>) {
		await user.click(await screen.findByText('Sales'));
		await user.click(await screen.findByRole('button', { name: '/projects/p/jobs?status=active' }));
		expect((await screen.findByText('Sales')).closest('a')).toHaveFocus();
	}

	it('retains the last attempt on a full page when a new run moves it past the boundary', async () => {
		const others = Array.from({ length: 99 }, (_, i) => ({
			...retry,
			job_name: 'Other',
			run_id: `other-${i}`,
		}));
		let refreshed = false;
		const { user, calls } = setup({
			search: '?status=active',
			routes: {
				[runs]: ({ url }) => {
					if (url.searchParams.get('cursor') === 'older') return page([retry], 'next');
					if (url.searchParams.get('cursor') === 'next')
						return page([{ ...retry, job_name: 'Oldest', run_id: 'old' }]);
					return refreshed
						? page([{ ...retry, job_name: 'Newest', run_id: 'new' }, ...others], 'older')
						: page([...others, retry]);
				},
			},
		});
		await selectActiveAttempt(user);
		refreshed = true;
		await user.click(screen.getByRole('button', { name: 'Refresh' }));
		await screen.findByText('Newest');
		expect(screen.getByText('Sales').closest('a')).toHaveAttribute('aria-current', 'true');
		expect(queries(calls, runs)).toEqual([
			{ status: 'active' },
			{ status: 'active' },
			{ status: 'active', cursor: 'older' },
		]);
		await user.click(screen.getByRole('button', { name: 'Load more runs' }));
		await screen.findByText('Oldest');
		expect(screen.getAllByText('Sales')).toHaveLength(1);
	});

	async function refreshDisplaced(detail: RouteHandler) {
		let refreshed = false;
		const context = setup({
			search: '?status=active',
			routes: {
				[runs]: ({ url }) => {
					if (!refreshed) return page([retry]);
					const cursor = Number(url.searchParams.get('cursor'));
					return page(
						[{ ...retry, job_name: 'Newer', run_id: `new-${cursor}` }],
						String(cursor + 1),
					);
				},
				[selectedRun]: detail,
			},
		});
		const { user } = context;
		await selectActiveAttempt(user);
		refreshed = true;
		await user.click(await screen.findByRole('button', { name: 'Refresh' }));
		return context;
	}

	it.each([
		['no longer active', { ...retry, status: 'succeeded' }],
		['forbidden', jsonError('FORBIDDEN', 'Forbidden', 403)],
		['deleted', jsonError('NOT_FOUND', 'Not found', 404)],
	] as const)(
		'drops a displaced attempt that is %s and keeps pagination available',
		async (_, detail) => {
			const { calls } = await refreshDisplaced(detail);
			await screen.findByRole('link', { name: /new-2/ });
			expect(queries(calls, runs)).toHaveLength(4);
			expect(queries(calls, selectedRun)).toHaveLength(1);
			expect(screen.queryByText('Sales')).toBeNull();
			expect(screen.queryByRole('alert')).toBeNull();
			expect(screen.getByRole('button', { name: 'Load more runs' })).toBeEnabled();
		},
	);

	it('retries a failed selection check from the first page without losing the current list', async () => {
		let failed = true;
		const { user, calls } = await refreshDisplaced(() =>
			failed ? jsonError('UNAVAILABLE', 'Offline', 503) : { ...retry, job_name: 'Renamed' },
		);
		await screen.findByRole('alert');
		expect(screen.getByRole('link', { name: /Sales.*Attempt 2/ })).toHaveAttribute(
			'aria-current',
			'true',
		);
		failed = false;
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await screen.findByRole('link', { name: /Renamed.*Attempt 2/ });
		expect(
			queries(calls, runs)
				.slice(-3)
				.map((q) => q.cursor),
		).toEqual([undefined, '1', '2']);
		expect(screen.queryByRole('alert')).toBeNull();
	});
});
