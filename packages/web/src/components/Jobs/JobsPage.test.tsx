import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { jobKeys, notebookKeys, projectKeys } from '@/api/queryKeys';
import { deferred } from '@/test/deferred';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { JobsPage } from './JobsPage';
import type { Job, JobRun, ProjectRole } from '@/types';
import { installMatchMedia, jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';

const PID = 'proj-x';
const NID = 'nb-1';

function job(overrides: Partial<Job> = {}): Job {
	return {
		actions: { trigger: true, manage: true },
		id: 'job-1',
		notebook_id: NID,
		project_id: PID,
		name: 'Nightly refresh',
		enabled: true,
		schedule: { cron: '0 6 * * *', timezone: 'Europe/Berlin' },
		concurrency_policy: 'forbid',
		created_by: 'u-1',
		created_at: '2026-09-01T10:00:00Z',
		updated_at: '2026-09-01T10:00:00Z',
		...overrides,
	};
}

function run(overrides: Partial<JobRun> = {}): JobRun {
	return {
		actions: {
			trigger: true,
			manage: true,
			stop: true,
			follow: true,
			inspect_output: true,
			read_logs: true,
		},
		run_id: 'run_01',
		job_id: 'job-1',
		notebook_id: NID,
		project_id: PID,
		status: 'succeeded',
		trigger: 'schedule',
		scheduled_for: '2026-09-02T04:00:00Z',
		attempt: 1,
		timeout_seconds: 1800,
		queued_at: '2026-09-02T04:00:05Z',
		started_at: '2026-09-02T04:00:30Z',
		finished_at: '2026-09-02T04:02:30Z',
		exit_code: 0,
		output: { html_bytes: 10 },
		...overrides,
	};
}

const runningRun = (overrides: Partial<JobRun> = {}) =>
	run({
		run_id: 'run_live',
		status: 'running',
		finished_at: undefined,
		exit_code: undefined,
		output: undefined,
		...overrides,
	});

interface World {
	role?: ProjectRole;
	versionsDenied?: boolean;
	jobs?: Job[];
	runs?: JobRun[];
	olderRuns?: JobRun[];
	olderRunFailures?: number;
	html?: string | null;
	logs?: string | null;
	htmlFailures?: number;
	logsFailures?: number;
	projectDenied?: boolean;
	notebookError?: 403 | 503;
	runGate?: Promise<void>;
	jobsError?: 403 | 503;
	jobsGate?: Promise<void>;
	historyDenied?: boolean;
	runError?: 429 | 503;
	stopError?: Response;
	deleteError?: Response;
	patchError?: Response;
	jobsOff?: boolean;
	jobsCapabilityMissing?: boolean;
	triggerError?: Response;
	triggerGate?: Promise<void>;
	lostResponse?: 'network' | 'malformed';
	forbiddenRun?: string;
	/**
	 * Live views a running run returns, in order: null means its server is not answering yet,
	 * and an Error fails the request.
	 */
	follow?: (string | null | Error)[];
}

function makeFetch(world: World = {}) {
	installMatchMedia();
	const jobs = world.jobs ?? [job()];
	const runs = world.runs ?? [run()];
	const olderRuns = world.olderRuns ?? [];

	let htmlFailures = world.htmlFailures ?? 0;
	let logsFailures = world.logsFailures ?? 0;
	const calls: {
		url: string;
		method: string;
		body?: unknown;
		key?: string | null;
		ifMatch?: string;
	}[] = [];
	const impl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? 'GET';
		const ifMatch = new Headers(init?.headers).get('if-match') ?? undefined;
		calls.push({
			url,
			method,
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
			key: new Headers(init?.headers).get('idempotency-key'),
			ifMatch,
		});

		if (url.endsWith('/api/v1/capabilities')) {
			return jsonOk({
				project_alerts: { available: true },
				...(world.jobsCapabilityMissing
					? {}
					: {
							jobs: world.jobsOff
								? {
										available: false,
										max_per_notebook: null,
										default_timeout_seconds: null,
										max_timeout_seconds: null,
										run_retention_days: null,
									}
								: {
										available: true,
										max_per_notebook: 5,
										default_timeout_seconds: 1800,
										max_timeout_seconds: 14_400,
										run_retention_days: 30,
									},
						}),
				compute_profiles: [],
			});
		}
		if (url.endsWith(`/projects/${PID}`)) {
			if (world.projectDenied) return jsonError('FORBIDDEN', 'Access denied', 403);
			return jsonOk({
				id: PID,
				name: 'Project',
				your_role: world.role ?? 'editor',
				members: [],
				tags: [],
			});
		}
		if (url.endsWith(`/notebooks/${NID}`)) {
			if (world.notebookError === 403) return jsonError('FORBIDDEN', 'Access denied', 403);
			if (world.notebookError === 503) return jsonError('UNAVAILABLE', 'Try again', 503);
			return jsonOk({
				meta: { id: NID, title: 'Forecast', author: 'u-1' },
				source: { type: 'local', current_version_id: 'ver-1' },
			});
		}
		if (url.includes('/users'))
			return jsonOk({ 'u-1': { id: 'u-1', email: 'ana@x.io', name: 'Ana' } });
		if (url.endsWith('/api/v1/me')) return jsonOk({ id: 'u-1' });
		if (url.endsWith('/versions'))
			return world.versionsDenied
				? jsonError('FORBIDDEN', 'No source', 403)
				: jsonOk({ items: [{ version_id: 'ver-1' }] });
		if (url.endsWith('/html')) {
			if (htmlFailures > 0) {
				htmlFailures -= 1;
				return jsonError('FORBIDDEN', 'output unavailable', 403);
			}
			if (world.html === null) return jsonError('NO_RUN_OUTPUT', 'none', 404);
			return new Response(world.html ?? '<html><body>rendered</body></html>', {
				headers: { 'content-type': 'text/html' },
			});
		}
		if (url.endsWith('/logs')) {
			if (logsFailures > 0) {
				logsFailures -= 1;
				return jsonError('FORBIDDEN', 'logs unavailable', 403);
			}
			if (world.logs === null) return jsonError('NO_RUN_OUTPUT', 'none', 404);
			return new Response(world.logs ?? 'log line', { headers: { 'content-type': 'text/plain' } });
		}
		if (method === 'POST' && url.endsWith('/runs')) {
			await world.triggerGate;
			if (world.lostResponse && runs[0]?.run_id === 'run_02') return jsonOk(runs[0]);
			if (world.triggerError) return world.triggerError;
			const queued = run({
				run_id: 'run_02',
				status: 'queued',
				trigger: 'manual',
				triggered_by: 'u-1',
				started_at: undefined,
				finished_at: undefined,
				exit_code: undefined,
				output: undefined,
				scheduled_for: undefined,
			});
			runs.unshift(queued);
			if (world.lostResponse === 'malformed')
				return Response.json({ accepted: true }, { status: 201 });
			if (world.lostResponse) throw new TypeError('Response lost');
			return jsonOk(queued, { status: 201 });
		}
		if (method === 'POST' && url.endsWith('/follow')) {
			const view = world.follow?.shift() ?? null;
			if (view instanceof Error) return jsonError('SERVICE_UNAVAILABLE', view.message, 503);
			return view === null
				? jsonError('RUN_NOT_FOLLOWABLE', 'This run cannot be followed right now', 409)
				: jsonOk({ html: view, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
		}
		if (method === 'POST' && url.endsWith('/cancel')) {
			if (world.stopError) return world.stopError;
			const target = runs.find((r) => url.includes(r.run_id));
			if (target?.status === 'running') {
				if (init?.body) {
					target.stop_request = {
						requested_by: 'u-1',
						requested_at: '2026-09-02T04:01:00Z',
						deadline_at: '2026-09-02T04:01:30Z',
					};
				} else target.status = 'cancelled';
			}
			return jsonOk(target);
		}
		if (url.endsWith('/preview-schedule'))
			return jsonOk({ evaluated_at: '2026-01-01T00:00:00Z', occurrences: [] });
		if (method === 'POST' && url.endsWith('/jobs')) {
			const body = init?.body ? (JSON.parse(String(init.body)) as Partial<Job>) : {};
			const created = job({ id: 'job-2', ...body });
			jobs.push(created);
			return jsonOk(created, { status: 201 });
		}
		if (method === 'GET' && url.endsWith('/jobs/job-1')) {
			return jsonOk(jobs.find((j) => j.id === 'job-1'));
		}
		if (method === 'PATCH' && url.includes('/jobs/')) {
			if (world.patchError) return world.patchError;
			const target = jobs.find((j) => url.endsWith(j.id))!;
			Object.assign(target, JSON.parse(String(init?.body)) as Partial<Job>);
			return jsonOk(target);
		}
		if (method === 'DELETE' && url.includes('/jobs/')) {
			if (world.deleteError) return world.deleteError;
			const index = jobs.findIndex((j) => url.endsWith(j.id));
			if (index !== -1) jobs.splice(index, 1);
			return jsonOk(undefined);
		}
		const runDetail = /\/jobs\/[^/]+\/runs\/([^/?]+)$/.exec(url);
		if (method === 'GET' && runDetail) {
			await world.runGate;
			if (world.runError === 429) return jsonError('RESOURCE_EXHAUSTED', 'Rate limited', 429);
			if (world.runError === 503) return jsonError('UNAVAILABLE', 'Try again', 503);
			if (world.forbiddenRun === runDetail[1]) return jsonError('FORBIDDEN', 'Access denied', 403);
			const found = [...runs, ...olderRuns].find((item) => item.run_id === runDetail[1]);
			return found ? jsonOk(found) : jsonError('NOT_FOUND', 'Run not found', 404);
		}
		if (/\/jobs\/[^/]+\/runs(\?.*)?$/.test(url)) {
			if (world.historyDenied) return jsonError('FORBIDDEN', 'No access', 403);
			const cursor = new URL(url, 'http://local').searchParams.get('cursor');
			if (cursor && world.olderRunFailures) {
				world.olderRunFailures -= 1;
				return jsonError('UNAVAILABLE', 'History unavailable', 503);
			}
			return cursor
				? jsonOk({ items: olderRuns, next_cursor: null })
				: jsonOk({ items: runs, next_cursor: olderRuns.length > 0 ? 'older' : null });
		}
		if (new URL(url, 'http://local').pathname.endsWith(`/notebooks/${NID}/jobs`)) {
			await world.jobsGate;
			if (world.jobsError === 403) return jsonError('FORBIDDEN', 'Access denied', 403);
			if (world.jobsError === 503) return jsonError('UNAVAILABLE', 'Try again', 503);
			return jsonOk({ items: jobs, next_cursor: null });
		}
		throw new Error(`unexpected fetch: ${method} ${url}`);
	});
	vi.stubGlobal('fetch', impl);
	return { impl, calls, jobs, runs };
}

async function openOutput() {
	await setupUser().click(await screen.findByRole('tab', { name: 'Output' }));
}

const selected = '?job=job-1&run=run_01';
const triggerCalls = (world: ReturnType<typeof makeFetch>) =>
	world.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/runs'));

const liveSelection = '?job=job-1&run=run_live';

function LocationSearch() {
	return <output aria-label="Current search">{useLocation().search}</output>;
}

function renderPage(search = '') {
	return renderWithClient(
		<Routes>
			<Route
				path="/projects/:pid/notebooks/:nid/jobs"
				element={
					<>
						<JobsPage />
						<LocationSearch />
					</>
				}
			/>
		</Routes>,
		{ route: `/projects/${PID}/notebooks/${NID}/jobs${search}` },
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('JobsPage', () => {
	it('lists jobs, selects the first, and shows its run history', async () => {
		makeFetch();
		renderPage();

		expect(await screen.findByRole('heading', { name: 'Nightly refresh' })).toBeInTheDocument();
		expect(
			screen.getAllByText('0 6 * * * · Europe/Berlin', { exact: false }).length,
		).toBeGreaterThan(0);
		const rows = await screen.findAllByTestId('run-row');
		expect(rows).toHaveLength(1);
		expect(within(rows[0]).getByText('Succeeded')).toBeInTheDocument();
		expect(within(rows[0]).getByText('schedule')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: /Nightly refresh/ })).toHaveAttribute(
			'aria-pressed',
			'true',
		);
	});

	it('loads additional run-history pages', async () => {
		makeFetch({ olderRuns: [run({ run_id: 'run_old' })] });
		const user = setupUser();
		renderPage();
		expect(await screen.findAllByTestId('run-row')).toHaveLength(1);
		await user.click(screen.getByRole('button', { name: 'Load more runs' }));
		expect(await screen.findAllByTestId('run-row')).toHaveLength(2);
	});

	it('loads a directly linked run that is not on the first history page', async () => {
		makeFetch({ olderRuns: [run({ run_id: 'run_old' })] });
		renderPage('?job=job-1&run=run_old');
		expect(await screen.findByText(/Duration 2m/)).toBeInTheDocument();
	});

	it('explains an off deployment instead of loading jobs', async () => {
		const { calls } = makeFetch({ jobsOff: true });
		renderPage();
		expect(await screen.findByText('Notebook jobs are off on this deployment')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'New job' })).not.toBeInTheDocument();
		expect(calls.some((call) => call.url.endsWith('/jobs'))).toBe(false);
	});

	it('treats a missing jobs capability as unavailable', async () => {
		const { calls } = makeFetch({ jobsCapabilityMissing: true });
		renderPage();
		expect(await screen.findByText('Notebook jobs are off on this deployment')).toBeInTheDocument();
		expect(
			calls.some(
				(call) =>
					call.method === 'GET' &&
					new URL(call.url, 'http://local').pathname.endsWith(`/notebooks/${NID}/jobs`),
			),
		).toBe(false);
	});

	it('opens a run’s rendered output in an opaque-origin iframe', async () => {
		makeFetch();
		const user = setupUser();
		const { container } = renderPage();

		const row = (await screen.findAllByTestId('run-row'))[0];
		await user.click(within(row).getByRole('button'));
		await openOutput();
		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
		const iframe = container.querySelector('iframe')!;
		expect(iframe.getAttribute('srcdoc')).toContain('rendered');
		expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
		expect(screen.getByText(/Duration 2m/)).toBeInTheDocument();
	});

	it('opens a run from the keyboard', async () => {
		makeFetch();
		const user = setupUser();
		renderPage();
		const row = (await screen.findAllByTestId('run-row'))[0];
		const button = within(row).getByRole('button');
		button.focus();
		expect(button).toHaveClass('focus-visible:ring-2');
		await user.keyboard('{Enter}');
		expect(await screen.findByText(/Duration 2m/)).toBeInTheDocument();
	});

	it('persists the selected job when linking to a run', async () => {
		makeFetch();
		const user = setupUser();
		renderPage();
		const row = (await screen.findAllByTestId('run-row'))[0];

		await user.click(within(row).getByRole('button'));

		expect(screen.getByRole('status', { name: 'Current search' })).toHaveTextContent(
			'?job=job-1&run=run_01',
		);
	});

	it('shows logs to editors on the Logs tab', async () => {
		makeFetch({ logs: 'Traceback: boom' });
		const user = setupUser();
		renderPage(selected);

		await user.click(await screen.findByRole('tab', { name: 'Logs' }));
		expect(await screen.findByText('Traceback: boom')).toBeInTheDocument();
	});

	it('requests a fresh export when a run owner loses editor access', async () => {
		const world: World = {
			role: 'editor',
			html: 'private traceback',
			runs: [run({ trigger: 'manual', triggered_by: 'u-1' })],
		};
		const { calls } = makeFetch(world);
		const { client, container } = renderPage(selected);
		const frame = () => container.querySelector('iframe')?.getAttribute('srcdoc');
		await openOutput();
		await waitFor(() => expect(frame()).toContain('private traceback'));
		world.role = 'viewer';
		world.html = 'filtered output';
		await act(async () => client.refetchQueries({ queryKey: projectKeys.detail(PID) }));
		await waitFor(() => expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull());
		await openOutput();
		expect(frame()).not.toBe('private traceback');
		await waitFor(() => expect(frame()).toContain('filtered output'));
		expect(calls.filter((c) => c.url.endsWith('/html'))).toHaveLength(2);
	});

	it('hides cached raw logs when a project refresh changes the editor to a viewer', async () => {
		const world: World = {
			role: 'editor',
			logs: 'Private traceback',
			jobs: [job({ consumer_history: 'shared' })],
		};
		makeFetch(world);
		const user = setupUser();
		const { client } = renderPage(selected);
		await user.click(await screen.findByRole('tab', { name: 'Logs' }));
		await screen.findByText('Private traceback');

		world.role = 'viewer';
		await act(async () => client.refetchQueries({ queryKey: projectKeys.detail(PID) }));
		await waitFor(() => expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull());
		expect(screen.queryByText('Private traceback')).toBeNull();
		expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveAttribute(
			'aria-selected',
			'true',
		);
	});

	it('shows an empty state when a run has no logs', async () => {
		makeFetch({ logs: ' \n' });
		const user = setupUser();
		renderPage(selected);

		await user.click(await screen.findByRole('tab', { name: 'Logs' }));
		expect(await screen.findByText('No logs were captured for this run.')).toHaveClass('italic');
	});

	it('associates artifact tabs with their panel and supports arrow-key navigation', async () => {
		makeFetch();
		const user = setupUser();
		renderPage(selected);

		await openOutput();
		const outputTab = await screen.findByRole('tab', { name: 'Output' });
		const logsTab = screen.getByRole('tab', { name: 'Logs' });
		const panel = screen.getByRole('tabpanel');
		expect(outputTab).toHaveAttribute('aria-selected', 'true');
		expect(outputTab).toHaveAttribute('aria-controls', panel.id);
		expect(panel).toHaveAttribute('aria-labelledby', outputTab.id);

		outputTab.focus();
		await user.keyboard('{ArrowRight}');
		expect(logsTab).toHaveFocus();
		expect(logsTab).toHaveAttribute('aria-selected', 'true');
		expect(panel).toHaveAttribute('aria-labelledby', logsTab.id);
	});

	it('shows an output request error and retries it', async () => {
		makeFetch({ htmlFailures: 1 });
		const user = setupUser();
		const { container } = renderPage(selected);

		await openOutput();
		expect(await screen.findByText('Failed to load run output.')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
	});

	it('shows a logs request error and retries it', async () => {
		makeFetch({ logsFailures: 1, logs: 'retried logs' });
		const user = setupUser();
		renderPage(selected);

		await user.click(await screen.findByRole('tab', { name: 'Logs' }));
		expect(await screen.findByText('Failed to load run logs.')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Retry' }));
		expect(await screen.findByText('retried logs')).toBeInTheDocument();
	});

	it('hides mutations from viewers and hides protected tabs', async () => {
		makeFetch({ role: 'viewer' });
		renderPage(selected);

		await screen.findByRole('heading', { name: 'Nightly refresh' });
		expect(screen.queryByRole('button', { name: /New job/ })).not.toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Run now/ })).not.toBeInTheDocument();
		await screen.findByRole('tab', { name: 'Overview' });
		expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull();
		expect(screen.queryByRole('tab', { name: 'Output' })).toBeNull();
	});

	it('runs a job now and selects the queued run', async () => {
		const world = makeFetch();
		const user = setupUser();
		renderPage();

		await user.click(await screen.findByRole('button', { name: /Run now/ }));
		await waitFor(() =>
			expect(
				world.calls.some((c) => c.method === 'POST' && c.url.endsWith('/jobs/job-1/runs')),
			).toBe(true),
		);
		expect(
			await screen.findByText('Waiting for the scheduler to pick this run up.'),
		).toBeInTheDocument();
	});

	it('keeps the job selected while another job’s Run now request finishes', async () => {
		const gate = deferred();
		const { calls } = makeFetch({
			jobs: [job(), job({ id: 'job-2', name: 'Weekly report' })],
			triggerGate: gate.promise,
			runs: [],
		});
		const user = setupUser();
		renderPage('?job=job-1');
		await user.click(await screen.findByRole('button', { name: /Run now/ }));
		await waitFor(() =>
			expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/jobs/job-1/runs'))).toBe(
				true,
			),
		);
		await user.click(screen.getByRole('button', { name: /Weekly report/ }));
		await screen.findByRole('heading', { name: 'Weekly report' });

		gate.resolve();
		await screen.findByText('Run queued');
		expect(screen.getByRole('status', { name: 'Current search' })).toHaveTextContent('?job=job-2');
		expect(screen.getByRole('heading', { name: 'Weekly report' })).toBeVisible();
	});

	it('allows a second job to run while the first submission is pending', async () => {
		const gate = deferred();
		const world = makeFetch({
			jobs: [job(), job({ id: 'job-2', name: 'Weekly report' })],
			triggerGate: gate.promise,
			runs: [],
		});
		const user = setupUser();
		renderPage('?job=job-1');
		const runNow = () => screen.findByRole('button', { name: 'Run now' });
		await user.click(await runNow());
		await user.click(screen.getByRole('button', { name: /Weekly report/ }));
		await user.click(await runNow());
		const requests = triggerCalls(world);
		gate.resolve();
		expect(requests.map((request) => request.url)).toEqual([
			expect.stringMatching(/\/jobs\/job-1\/runs$/),
			expect.stringMatching(/\/jobs\/job-2\/runs$/),
		]);
		await waitFor(() => expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled());
	});

	it('cancels an in-progress run after confirmation', async () => {
		const world = makeFetch({
			runs: [
				run({
					run_id: 'run_09',
					status: 'running',
					finished_at: undefined,
					exit_code: undefined,
					output: undefined,
				}),
			],
		});
		const user = setupUser();
		renderPage('?job=job-1&run=run_09');

		await user.click(await screen.findByRole('button', { name: /Cancel immediately/ }));
		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText(/Results may be lost/)).toBeInTheDocument();
		await user.click(within(dialog).getByRole('button', { name: 'Cancel immediately' }));
		await waitFor(() =>
			expect(
				world.calls.some((c) => c.method === 'POST' && c.url.endsWith('/runs/run_09/cancel')),
			).toBe(true),
		);
	});

	it('creates a job from the dialog with a parsed schedule and parameters', async () => {
		const world = makeFetch({ jobs: [] });
		const user = setupUser();
		renderPage();

		expect(await screen.findByText('No jobs yet')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: /New job/ }));
		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByText('Forecast')).toBeVisible();
		await user.type(within(dialog).getByLabelText('Name'), 'Weekly report');
		await user.selectOptions(within(dialog).getByLabelText('Schedule'), 'custom');
		const cron = within(dialog).getByLabelText(/Cron/);
		await user.clear(cron);
		await user.type(cron, '0 9 * * mon');
		const tz = within(dialog).getByLabelText(/Time zone/);
		await user.clear(tz);
		await user.type(tz, 'UTC');
		await user.type(within(dialog).getByLabelText('Parameters'), 'region=eu\nlimit=10');
		await user.click(within(dialog).getByRole('button', { name: 'Create job' }));

		await waitFor(() => {
			const create = world.calls.find((c) => c.method === 'POST' && c.url.endsWith('/jobs'));
			expect(create?.body).toEqual({
				name: 'Weekly report',
				enabled: true,
				consumer_execution: false,
				consumer_history: 'private',
				schedule: { cron: '0 9 * * mon', timezone: 'UTC' },
				parameters: { region: 'eu', limit: '10' },
				concurrency_policy: 'forbid',
			});
		});
		expect(await screen.findByRole('heading', { name: 'Weekly report' })).toBeInTheDocument();
	});

	it('keeps saved schedule defaults separate from one-off inputs', async () => {
		const world = makeFetch();
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		const edit = within(await screen.findByRole('dialog'));
		expect(edit.getByText('Forecast')).toBeVisible();
		expect(edit.getByLabelText('Schedule')).toHaveValue('daily');
		await user.type(edit.getByLabelText('Parameters'), 'region=" eu "');
		await waitFor(() =>
			expect(world.calls.find((c) => c.url.endsWith('/preview-schedule'))?.body).toEqual(
				world.jobs[0].schedule,
			),
		);
		await user.click(edit.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

		await user.click(screen.getByRole('button', { name: 'Run with inputs' }));
		const review = within(await screen.findByRole('dialog'));
		const parameters = review.getByLabelText('Parameters');
		await waitFor(() => expect(parameters).toHaveValue('region=" eu "'));
		expect(review.queryByLabelText('Schedule')).toBeNull();
		await user.clear(parameters);
		await user.type(parameters, 'region=us');
		await user.click(review.getByRole('button', { name: 'Queue run' }));
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual({ parameters: { region: 'us' } });
		expect(world.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
			{ parameters: { region: ' eu ' } },
		]);
		expect(world.jobs[0].schedule).toEqual({ cron: '0 6 * * *', timezone: 'Europe/Berlin' });
	});

	it('edits a job, clearing sections the form leaves empty', async () => {
		const world = makeFetch({
			jobs: [job({ parameters: { a: '1' }, retry: { max_retries: 2, backoff_seconds: 30 } })],
		});
		const user = setupUser();
		renderPage();

		await user.click(await screen.findByRole('button', { name: /Edit/ }));
		const dialog = await screen.findByRole('dialog');
		await user.clear(within(dialog).getByLabelText('Parameters'));
		await user.click(within(dialog).getByText('Retries, timeout and overlap'));
		const retries = within(dialog).getByLabelText('Retries on failure');
		await user.clear(retries);
		await user.type(retries, '0');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));

		await waitFor(() => {
			const patch = world.calls.find((c) => c.method === 'PATCH');
			expect(patch?.body).toMatchObject({
				parameters: null,
				retry: null,
			});
			expect(patch?.body).not.toHaveProperty('schedule');
		});
	});

	it('deletes a job after confirmation', async () => {
		const world = makeFetch();
		const user = setupUser();
		renderPage();

		await user.click(await screen.findByRole('button', { name: /Delete/ }));
		const dialog = await screen.findByRole('dialog');
		await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
		await waitFor(() => {
			expect(world.calls.find((call) => call.method === 'DELETE')?.ifMatch).toBe(
				'2026-09-01T10:00:00Z',
			);
		});
		expect(await screen.findByText('No jobs yet')).toBeInTheDocument();
	});

	it('shows an error state when the job list cannot be loaded', async () => {
		makeFetch({ jobsError: 503 });
		renderPage();
		expect(await screen.findByText('Failed to load jobs.')).toBeInTheDocument();
	});

	it('does not switch to another job when a linked job is gone', async () => {
		makeFetch();
		renderPage('?job=job-gone&run=run_01');
		expect(await screen.findByText(/This job is unavailable/)).toBeVisible();
		expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
	});

	it('shows a failed run’s sanitized error and its missing output', async () => {
		makeFetch({
			runs: [
				run({
					run_id: 'run_bad',
					status: 'failed',
					exit_code: 1,
					error: { code: 'NOTEBOOK_FAILED', message: 'One or more cells failed' },
					output: undefined,
				}),
			],
			html: null,
		});
		renderPage('?job=job-1&run=run_bad');
		expect(await screen.findByText('NOTEBOOK_FAILED')).toBeInTheDocument();
		expect(screen.getByText(/One or more cells failed/)).toBeInTheDocument();
		await openOutput();
		expect(await screen.findByText('This run produced no output.')).toBeInTheDocument();
		expect(screen.getByText('Exit 1')).toBeInTheDocument();
	});

	it('describes an in-progress run instead of loading output', async () => {
		const world = makeFetch({
			runs: [runningRun()],
		});
		renderPage(liveSelection);
		expect(await screen.findByText(/running in its own sandbox/)).toBeInTheDocument();
		expect(world.calls.some((c) => c.url.endsWith('/html'))).toBe(false);
	});

	it('follows a live run in an opaque-origin iframe once its server answers', async () => {
		const world = makeFetch({
			follow: [null, '<html><body>live view</body></html>'],
			runs: [runningRun({ live: true })],
		});
		const { container } = renderPage(liveSelection);
		await openOutput();

		expect(await screen.findByText(/A live view appears/)).toBeInTheDocument();
		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull(), {
			timeout: 5000,
		});
		const iframe = container.querySelector('iframe')!;
		expect(iframe.getAttribute('srcdoc')).toContain('live view');
		expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
		expect(iframe.getAttribute('title')).toBe('Nightly refresh live run');
		expect(world.calls.some((c) => c.url.endsWith('/html'))).toBe(false);
	});

	it('keeps describing the run while the live view fails, then shows it once it loads', async () => {
		const world = makeFetch({
			follow: [new Error('sandbox unreachable'), '<html><body>recovered view</body></html>'],
			runs: [runningRun({ live: true })],
		});
		const { container } = renderPage(liveSelection);
		await openOutput();

		expect(await screen.findByText(/A live view appears/)).toBeInTheDocument();
		await waitFor(() => expect(world.calls.some((c) => c.url.endsWith('/follow'))).toBe(true));
		expect(container.querySelector('iframe')).toBeNull();
		await waitFor(
			() =>
				expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain(
					'recovered view',
				),
			{ timeout: 8000 },
		);
	}, 12_000);

	it('replaces the live view with the stored output when the run finishes', async () => {
		const live = runningRun({ live: true });
		const world = makeFetch({ follow: ['<html><body>live view</body></html>'], runs: [live] });
		const { container } = renderPage(liveSelection);
		await openOutput();
		await waitFor(() =>
			expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('live view'),
		);

		Object.assign(live, {
			status: 'succeeded',
			finished_at: '2026-09-02T04:02:30Z',
			exit_code: 0,
			output: { html_bytes: 10 },
		});

		await waitFor(
			() => expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('rendered'),
			{ timeout: 9000 },
		);
		expect(container.querySelectorAll('iframe')).toHaveLength(1);
		expect(screen.queryByText(/Following the run/)).toBeNull();
		expect(world.calls.filter((c) => c.url.endsWith('/follow'))).toHaveLength(1);
	}, 12_000);

	it('does not request a live view for a running run that is not live', async () => {
		const world = makeFetch({
			runs: [runningRun()],
		});
		renderPage(liveSelection);

		expect(await screen.findByText(/running in its own sandbox/)).toBeInTheDocument();
		expect(world.calls.some((c) => c.url.endsWith('/follow'))).toBe(false);
	});

	it('does not describe or offer cancellation for an unknown run status', async () => {
		const world = makeFetch({
			runs: [
				run({
					run_id: 'run_future',
					status: 'unknown',
					finished_at: undefined,
					exit_code: undefined,
					output: undefined,
				}),
			],
		});
		renderPage('?job=job-1&run=run_future');

		expect(
			await screen.findByText(/status this version of marimohub does not recognize/),
		).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /Cancel immediately/ })).not.toBeInTheDocument();
		expect(world.calls.some((call) => call.url.endsWith('/html'))).toBe(false);
	});

	it('does not label an unknown trigger as manual', async () => {
		makeFetch({
			runs: [run({ trigger: 'unknown', triggered_by: 'u-1' })],
		});
		renderPage(selected);

		expect(await screen.findByText('Run trigger not recognized')).toBeInTheDocument();
		expect(screen.queryByText(/Run manually/)).not.toBeInTheDocument();
	});

	it('toasts when a manual run is rejected', async () => {
		makeFetch({
			triggerError: jsonError('RESOURCE_EXHAUSTED', 'Too many queued runs for this job', 429),
		});
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: /Run now/ }));
		expect((await screen.findAllByText(/Too many queued runs/)).length).toBeGreaterThan(0);
	});

	it('shows the empty run history for a job that never ran', async () => {
		makeFetch({ runs: [] });
		renderPage();
		expect(await screen.findByText('No runs yet.')).toBeInTheDocument();
	});

	it('marks a disabled job in the list and offers to enable it', async () => {
		const world = makeFetch({ jobs: [job({ enabled: false })] });
		const user = setupUser();
		renderPage();
		expect(await screen.findByText('Disabled')).toBeInTheDocument();
		await user.click(screen.getByRole('button', { name: 'Enable' }));
		await waitFor(() =>
			expect(world.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ enabled: true }),
		);
	});

	it('shows the image and compute profile a run provisioned with', async () => {
		makeFetch({
			runs: [run({ image: 'ghcr.io/org/gpu:1', compute_profile: 'large' })],
		});
		renderPage(selected);
		expect(await screen.findByText('large')).toBeInTheDocument();
		expect(screen.getByText('ghcr.io/org/gpu:1')).toBeVisible();
	});
});

it('keeps loaded runs visible when older history fails and allows a retry', async () => {
	const world = makeFetch({ olderRuns: [run({ run_id: 'older' })], olderRunFailures: 1 });
	const user = setupUser();
	renderPage();
	await screen.findByTestId('run-row');
	await user.click(screen.getByRole('button', { name: 'Load more runs' }));
	expect(await screen.findByText('Failed to load runs.')).toBeVisible();
	expect(screen.getAllByTestId('run-row')).toHaveLength(1);
	await user.click(screen.getByRole('button', { name: 'Load more runs' }));
	await waitFor(() => expect(screen.getAllByTestId('run-row')).toHaveLength(2));
	expect(screen.queryByText('Failed to load runs.')).not.toBeInTheDocument();
	expect(world.calls.filter((call) => call.url.includes('cursor=older'))).toHaveLength(2);
});

it('keeps one intent through duplicate clicks and a lost response', async () => {
	const gate = deferred();
	const world = makeFetch({ triggerGate: gate.promise, lostResponse: 'network' });
	const user = setupUser();
	renderPage();
	await user.dblClick(await screen.findByRole('button', { name: 'Run now' }));
	expect(triggerCalls(world)).toHaveLength(1);
	gate.resolve();
	await screen.findByRole('region', { name: 'Run run_02' });
	const requests = triggerCalls(world);
	expect(requests).toHaveLength(2);
	expect(requests[0].key).toBeTruthy();
	expect(requests[0].key).toEqual(requests[1].key);
	expect(requests[0].body).toBeUndefined();
	expect(world.runs).toHaveLength(2);
});

it('reviews completed inputs against changed defaults and source without copying computed fields', async () => {
	const world = makeFetch({
		jobs: [job({ parameters: { region: 'eu' } })],
		runs: [
			run({
				parameters: { region: 'us' },
				tags: { batch: 'old' },
				metadata: { result: 12 },
				triggered_by: 'previous',
				attempt: 2,
				retry_of: 'gone',
				source_version_id: 'ver-old',
			}),
		],
	});
	const user = setupUser();
	renderPage(selected);
	await user.click(await screen.findByRole('button', { name: 'Run again' }));
	const dialog = within(await screen.findByRole('dialog'));
	expect(dialog.getByText('region=eu')).toBeVisible();
	expect(dialog.getByText(/Previous version/)).toHaveTextContent('ver-old');
	expect(dialog.getByText(/Previous version/)).toHaveTextContent('ver-1');
	expect(dialog.getByLabelText('Parameters')).toHaveValue('region=us');
	expect(dialog.getByLabelText(/Tags/)).toHaveValue('');
	await user.click(dialog.getByRole('button', { name: 'Queue run' }));
	await screen.findByRole('region', { name: 'Run run_02' });
	expect(triggerCalls(world)[0].body).toEqual({ parameters: { region: 'us' } });
	expect(world.calls.some((c) => c.method === 'PATCH')).toBe(false);
});

it.each([true, false])(
	'distinguishes omitted parameters from an empty override, use defaults %s',
	async (defaults) => {
		const world = makeFetch({ jobs: [job({ parameters: { a: 'new' } })] });
		const user = setupUser();
		renderPage(selected);
		await user.click(await screen.findByRole('button', { name: 'Run again' }));
		const dialog = within(await screen.findByRole('dialog'));
		expect(dialog.getByText('Unavailable or empty')).toBeVisible();
		if (defaults) await user.click(dialog.getByLabelText(/Use current defaults/));
		await user.click(dialog.getByRole('button', { name: 'Queue run' }));
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual(defaults ? {} : { parameters: {} });
	},
);

it.each([429, 403])('keeps the draft after validation and %s rejection', async (status) => {
	const world = makeFetch({
		jobs: [job({ parameters: { a: '42' } })],
		triggerError: jsonError(
			status === 429 ? 'RESOURCE_EXHAUSTED' : 'FORBIDDEN',
			'Cannot queue',
			status,
		),
	});
	const user = setupUser();
	renderPage();
	(await screen.findByRole('button', { name: 'Run with inputs' })).focus();
	await user.keyboard('{Enter}');
	const dialog = within(await screen.findByRole('dialog'));
	const tags = dialog.getByLabelText(/Tags/);
	await user.type(tags, 'bad');
	await user.click(dialog.getByRole('button', { name: 'Queue run' }));
	expect(await dialog.findByRole('alert')).toHaveTextContent(/JSON object/);
	expect(triggerCalls(world)).toHaveLength(0);
	await user.clear(tags);
	await user.click(tags);
	await user.paste('{"team":"test"}');
	await user.click(dialog.getByText(/Advanced/));
	await user.click(dialog.getByLabelText(/Metadata/));
	await user.paste('{"n":2,"debug":true}');
	await user.click(dialog.getByRole('button', { name: 'Queue run' }));
	expect(await dialog.findByText('Cannot queue')).toBeVisible();
	expect(tags).toHaveValue('{"team":"test"}');
	expect(triggerCalls(world)[0].body).toEqual({
		parameters: { a: '42' },
		tags: { team: 'test' },
		metadata: { n: 2, debug: true },
	});
});

it('withholds actions without explicit hints, including live follow', async () => {
	const world = makeFetch({
		jobs: [job({ actions: undefined })],
		runs: [runningRun({ live: true, actions: undefined })],
	});
	renderPage(liveSelection);
	await screen.findByRole('tab', { name: 'Overview' });
	expect(
		screen.queryByRole('button', { name: /Run now|Edit|Request stop|Cancel immediately/ }),
	).toBeNull();
	expect(screen.queryByRole('tab', { name: 'Output' })).toBeNull();
	expect(world.calls.some((c) => c.url.endsWith('/follow'))).toBe(false);
});

it('retains a stop deadline and allows immediate cancellation during grace', async () => {
	const world = makeFetch({ runs: [runningRun()] });
	const user = setupUser();
	renderPage(liveSelection);
	await user.click(await screen.findByRole('button', { name: 'Request stop' }));
	const dialog = within(await screen.findByRole('dialog'));
	const grace = dialog.getByRole('spinbutton');
	await user.clear(grace);
	await user.type(grace, '301');
	await user.click(dialog.getByRole('button', { name: 'Request stop' }));
	expect(world.calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
	await user.clear(grace);
	await user.type(grace, '30');
	await user.click(dialog.getByRole('button', { name: 'Request stop' }));
	await screen.findByText(/Stop deadline/);
	expect(world.calls.find((c) => c.url.endsWith('/cancel'))?.body).toEqual({ grace_seconds: 30 });
	expect(screen.queryByRole('button', { name: 'Request stop' })).toBeNull();
	await user.click(screen.getByRole('button', { name: 'Cancel immediately' }));
	await user.click(
		within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel immediately' }),
	);
	await waitFor(() => expect(world.runs[0].status).toBe('cancelled'));
});

it('shows completion when a run finishes during stop confirmation', async () => {
	const world = makeFetch({ runs: [runningRun()] });
	const user = setupUser();
	renderPage(liveSelection);
	await user.click(await screen.findByRole('button', { name: 'Request stop' }));
	world.runs[0] = run({ run_id: 'run_live' });
	await user.click(
		within(await screen.findByRole('dialog')).getByRole('button', { name: 'Request stop' }),
	);
	await within(screen.getByRole('region', { name: 'Run run_live' })).findByText('Succeeded');
	expect(screen.queryByRole('button', { name: 'Request stop' })).toBeNull();
});

it('navigates a scheduled retry, identifies backoff and hides an inaccessible predecessor', async () => {
	const world: World = {
		runs: [
			run({ status: 'failed' }),
			runningRun({
				status: 'queued',
				attempt: 2,
				retry_of: 'run_01',
				started_at: undefined,
				eligible_at: '2099-01-01T00:00:00Z',
			}),
		],
	};
	makeFetch(world);
	const user = setupUser();
	const { client } = renderPage(selected);
	await user.click(await screen.findByRole('button', { name: /Retry scheduled/ }));
	await screen.findByText(/retry backoff/);
	expect(screen.getByLabelText('Current search')).toHaveTextContent('run=run_live');
	await screen.findByRole('button', { name: /Previous attempt/ });
	world.forbiddenRun = 'run_01';
	await act(() => client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', 'run_01') }));
	await waitFor(() =>
		expect(screen.queryByRole('button', { name: /Previous attempt/ })).toBeNull(),
	);
});

it('compares with an older success and checks version availability and attempt access', async () => {
	const world: World = {
		runs: [
			run({ status: 'failed', attempt: 2, parameters: { limit: '10' }, source_version_id: 'gone' }),
		],
		olderRuns: [
			run({
				run_id: 'old',
				parameters: { limit: '12' },
				source_version_id: 'ver-1',
				metadata: { rows: 40 },
			}),
		],
	};
	makeFetch(world);
	const user = setupUser();
	const { client } = renderPage(selected);
	await user.click(await screen.findByRole('tab', { name: 'Compare' }));
	await user.click(await screen.findByRole('button', { name: 'Load older attempts' }));
	await screen.findByText('gone (unavailable)');
	expect(screen.getByRole('combobox')).toHaveValue('old');
	expect(screen.getByRole('link', { name: 'ver-1' })).toHaveAttribute(
		'href',
		expect.stringMatching(/versions\/ver-1$/),
	);
	expect(screen.getByRole('row', { name: /limit Changed/ })).toHaveTextContent('1012');
	expect(screen.getByRole('row', { name: /rows Changed/ })).toHaveTextContent('Missing40');
	expect(screen.getByRole('row', { name: /Attempt Changed/ })).toBeVisible();
	world.forbiddenRun = 'old';
	await act(() => client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', 'old') }));
	await screen.findByText(/Comparison unavailable/);
	expect(screen.queryByText('40')).toBeNull();
});

it('does not treat hidden active inputs as a changed value', async () => {
	makeFetch({ role: 'viewer', runs: [runningRun(), run({ parameters: { limit: '10' } })] });
	const user = setupUser();
	renderPage(liveSelection);
	await user.click(await screen.findByRole('tab', { name: 'Compare' }));
	const row = await screen.findByRole('row', { name: /limit Redacted/ });
	expect(row).not.toHaveTextContent('Changed');
});

it.each([
	'/projects/proj-x/jobs?q=report&status=failed',
	'/projects/other/jobs?x=1',
	'//example.org',
])('checks the return path %s across selection changes', async (from) => {
	makeFetch();
	const user = setupUser();
	renderWithClient(
		<Routes>
			<Route
				path="/"
				element={
					<Link state={{ from }} to={`/projects/${PID}/notebooks/${NID}/jobs?job=job-1&run=gone`}>
						Dashboard
					</Link>
				}
			/>
			<Route path="/projects/:pid/notebooks/:nid/jobs" element={<JobsPage />} />
		</Routes>,
		{ route: '/' },
	);
	await user.click(screen.getByText('Dashboard'));
	await screen.findByText(/This run is unavailable/);
	await user.click(await screen.findByRole('button', { name: 'Open run run_01' }));
	await screen.findByRole('tab', { name: 'Overview' });
	expect(screen.getByRole('link', { name: 'Back to project jobs' })).toHaveAttribute(
		'href',
		from.includes('proj-x') ? from : '/projects/proj-x/jobs',
	);
});

it('allows an opted-in consumer to trigger and stop and follow their own run on demand', async () => {
	const world = makeFetch({
		role: 'viewer',
		jobs: [job({ consumer_execution: true, actions: { trigger: true, manage: false } })],
		runs: [
			runningRun({
				live: true,
				triggered_by: 'u-1',
				trigger: 'manual',
				actions: {
					trigger: true,
					manage: false,
					stop: true,
					follow: true,
					inspect_output: true,
					read_logs: false,
				},
			}),
		],
	});
	renderPage(liveSelection);
	expect(await screen.findByRole('button', { name: 'Request stop' })).toBeVisible();
	expect(screen.getByRole('button', { name: 'Run with inputs' })).toBeVisible();
	expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
	expect(await screen.findByRole('tab', { name: 'Output' })).toBeVisible();
	expect(world.calls.some((call) => call.url.endsWith('/follow'))).toBe(false);
});

it('shows the owner a plain text summary and output without granting log access', async () => {
	makeFetch({
		role: 'viewer',
		runs: [
			run({
				status: 'failed',
				trigger: 'manual',
				triggered_by: 'u-1',
				diagnostic_summary: '<b>Check the date range</b>',
				actions: {
					trigger: false,
					manage: false,
					stop: false,
					follow: false,
					inspect_output: true,
					read_logs: false,
				},
			}),
		],
	});
	renderPage('?job=job-1&run=run_01');
	expect(await screen.findByText(/<b>Check the date range<\/b>/)).toBeVisible();
	expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull();
	await openOutput();
});

it('closes output when action hints disappear and waits for another explicit request', async () => {
	const { runs, calls } = makeFetch();
	const { client, container } = renderPage(selected);
	const refresh = () =>
		client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', 'run_01') });
	await openOutput();
	await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
	runs[0] = run({ actions: undefined });
	await act(refresh);
	await waitFor(() => expect(screen.queryByRole('tab', { name: 'Output' })).toBeNull());
	expect(screen.queryByRole('tab', { name: 'Logs' })).toBeNull();
	expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
	expect(container.querySelector('iframe')).toBeNull();
	runs[0] = run();
	await act(refresh);
	expect(await screen.findByRole('tab', { name: 'Output' })).toHaveAttribute(
		'aria-selected',
		'false',
	);
	expect(calls.filter((c) => c.url.endsWith('/html'))).toHaveLength(1);
	await openOutput();
	await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
	expect(calls.filter((c) => c.url.endsWith('/html'))).toHaveLength(2);
});

it('removes cached output and run actions when the detail loses access', async () => {
	const world: World = {};
	makeFetch(world);
	const { client, container } = renderPage(selected);
	await openOutput();
	await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
	world.forbiddenRun = 'run_01';
	await act(() => client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', 'run_01') }));
	await screen.findByText(/This run is unavailable/);
	expect(container.querySelector('iframe')).toBeNull();
	expect(screen.queryByRole('button', { name: 'Run again' })).toBeNull();
});

it('distinguishes exhausted retries from a skipped overlap', async () => {
	makeFetch({
		jobs: [job({ retry: { max_retries: 1, backoff_seconds: 30 } })],
		runs: [
			run({ status: 'timed_out', attempt: 2 }),
			run({
				run_id: 'overlap',
				status: 'skipped',
				error: { code: 'CONCURRENCY_FORBIDDEN', message: 'Already running' },
			}),
		],
	});
	const user = setupUser();
	renderPage(selected);
	await screen.findByText(/Retries exhausted under current settings/);
	await user.click(await screen.findByRole('button', { name: 'Open run overlap' }));
	await screen.findByText(/Skipped due to overlap/);
	expect(screen.queryByText(/Retries exhausted/)).toBeNull();
});

describe('typed run review', () => {
	const saved = job({
		parameters: { region: 'eu', count: '0', publish: 'false', note: '' },
		parameter_schema: {
			fields: {
				region: { type: 'choice', required: true, choices: ['eu', 'us'] },
				count: { type: 'number', min: -2 },
				publish: { type: 'boolean' },
				note: { type: 'string' },
			},
			unknown_keys: 'reject',
		},
	});

	it('reviews stale inputs against current rules and sends only the corrected one-off values', async () => {
		const world = makeFetch({
			jobs: [saved],
			runs: [
				run({
					parameters: { region: 'gone', count: '-3', extra: 'old' },
					tags: { team: 'sales' },
					metadata: { result: 1 },
				}),
			],
		});
		const user = setupUser();
		renderPage(selected);
		await user.click(await screen.findByRole('button', { name: 'Run again' }));
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		await waitFor(() => expect(submit).toBeEnabled());
		expect(dialog.getByText(/region=gone/)).toBeVisible();
		expect(dialog.getByText(/region=eu/)).toBeVisible();
		expect(dialog.getByRole('combobox', { name: 'region' })).toHaveValue('gone');
		expect(dialog.getByLabelText('extra')).toHaveValue('old');
		expect(dialog.queryByLabelText('Parameter key')).toBeNull();
		await user.click(submit);
		expect(await dialog.findByRole('alert')).toHaveTextContent(/listed choices/);
		await user.selectOptions(dialog.getByRole('combobox', { name: 'region' }), 'us');
		await user.click(submit);
		expect(dialog.getByRole('alert')).toHaveTextContent(/at least -2/);
		const count = dialog.getByLabelText('count');
		await user.clear(count);
		await user.type(count, '-2.0');
		await user.click(submit);
		expect(dialog.getByRole('alert')).toHaveTextContent(/Unknown parameter "extra"/);
		expect(triggerCalls(world)).toHaveLength(0);
		await user.click(dialog.getByRole('button', { name: 'Omit extra' }));
		await user.click(dialog.getByRole('button', { name: 'Copy previous tags' }));
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual({
			parameters: { region: 'us', count: '-2' },
			tags: { team: 'sales' },
		});
		expect(world.calls.some((c) => c.method === 'PATCH')).toBe(false);
	});

	it.each([false, true])(
		'keeps edits when toggling current defaults, submit defaults %s',
		async (useDefaults) => {
			const world = makeFetch({ jobs: [saved] });
			const user = setupUser();
			renderPage();
			await user.click(await screen.findByRole('button', { name: 'Run with inputs' }));
			const dialog = within(await screen.findByRole('dialog'));
			expect(dialog.getByLabelText('count')).toHaveValue('0');
			expect(dialog.getByLabelText('publish')).toHaveValue('false');
			await user.selectOptions(dialog.getByRole('combobox', { name: 'region' }), 'us');
			const toggle = dialog.getByLabelText(/Use current defaults/);
			await user.click(toggle);
			expect(dialog.getByText(/region=eu/)).toBeVisible();
			await user.click(toggle);
			expect(dialog.getByRole('combobox', { name: 'region' })).toHaveValue('us');
			if (useDefaults) await user.click(toggle);
			await user.click(dialog.getByRole('button', { name: 'Queue run' }));
			await screen.findByRole('region', { name: 'Run run_02' });
			expect(triggerCalls(world)[0].body).toEqual(
				useDefaults ? {} : { parameters: { ...saved.parameters, region: 'us' } },
			);
		},
	);

	it('validates an in-progress override against refreshed rules without replacing edits', async () => {
		const source = job({
			parameters: { count: '1', extra: 'carry' },
			parameter_schema: { fields: { count: { type: 'number' } } },
		});
		const options: World = { jobs: [source] };
		const world = makeFetch(options);
		const user = setupUser();
		renderPage();
		const open = await screen.findByRole('button', { name: 'Run with inputs' });
		const gate = deferred();
		options.jobsGate = gate.promise;
		source.parameters = { count: '2' };
		source.parameter_schema = {
			fields: { count: { type: 'number', max: 2 } },
			unknown_keys: 'reject',
		};
		await user.click(open);
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		const count = dialog.getByLabelText('count');
		await user.clear(count);
		await user.type(count, '3');
		expect(submit).toBeDisabled();
		gate.resolve();
		await waitFor(() => expect(submit).toBeEnabled());
		expect(count).toHaveValue('3');
		expect(dialog.getByLabelText('extra')).toHaveValue('carry');
		await user.click(submit);
		expect(dialog.getByRole('alert')).toHaveTextContent(/at most 2/);
		expect(triggerCalls(world)).toHaveLength(0);
		await user.click(dialog.getByLabelText(/Use current defaults/));
		expect(dialog.queryByRole('alert')).toBeNull();
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual({});
	});

	it('keeps text edits and applies new typed rules when the schema arrives mid-edit', async () => {
		const source = job();
		const options: World = { jobs: [source] };
		const world = makeFetch(options);
		const user = setupUser();
		renderPage();
		const open = await screen.findByRole('button', { name: 'Run with inputs' });
		const gate = deferred();
		options.jobsGate = gate.promise;
		source.parameter_schema = { fields: { count: { type: 'number', min: 1 } } };
		await user.click(open);
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		const field = dialog.getByLabelText('Parameters');
		await user.type(field, 'count=0');
		gate.resolve();
		await waitFor(() => expect(submit).toBeEnabled());
		await user.click(submit);
		expect(dialog.getByRole('alert')).toHaveTextContent(/at least 1/);
		expect(triggerCalls(world)).toHaveLength(0);
		expect(field).toHaveValue('count=0');
		await user.type(field, '2.0');
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual({ parameters: { count: '2' } });
	});

	it('does not fill an empty previous map with required saved defaults', async () => {
		const world = makeFetch({ jobs: [saved], runs: [run({ parameters: {} })] });
		const user = setupUser();
		renderPage(selected);
		await user.click(await screen.findByRole('button', { name: 'Run again' }));
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		await waitFor(() => expect(submit).toBeEnabled());
		expect(dialog.getByRole('combobox', { name: 'region' })).toHaveValue('');
		await user.click(submit);
		expect(dialog.getByRole('alert')).toHaveTextContent(/region.*required/);
		expect(triggerCalls(world)).toHaveLength(0);
		await user.selectOptions(dialog.getByRole('combobox', { name: 'region' }), 'us');
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		expect(triggerCalls(world)[0].body).toEqual({ parameters: { region: 'us' } });
	});

	it('keeps free-form keys and the typed draft after rejection', async () => {
		const world = makeFetch({
			jobs: [
				job({
					parameter_schema: { fields: { count: { type: 'number' } } },
					parameters: { count: '1', extra: '--flag=1' },
				}),
			],
			triggerError: jsonError('VALIDATION_ERROR', 'Updated rules', 422),
		});
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Run with inputs' }));
		const dialog = within(await screen.findByRole('dialog'));
		await user.type(dialog.getByLabelText('Parameter key'), 'text{Enter}');
		await user.type(dialog.getByLabelText('text'), 'a=b');
		expect(triggerCalls(world)).toHaveLength(0);
		await user.click(dialog.getByRole('button', { name: 'Queue run' }));
		expect(await dialog.findByText('Updated rules')).toBeVisible();
		expect(dialog.getByLabelText('text')).toHaveValue('a=b');
		expect(triggerCalls(world)[0].body).toEqual({
			parameters: { count: '1', extra: '--flag=1', text: 'a=b' },
		});
	});
});

describe('run edge cases', () => {
	it.each([false, true])(
		'refreshes defaults before submission without replacing edits (edited %s)',
		async (edited) => {
			const world: World = {};
			const { jobs, calls } = makeFetch(world);
			const user = setupUser();
			renderPage();
			const open = await screen.findByRole('button', { name: 'Run with inputs' });
			const gate = deferred();
			world.jobsGate = gate.promise;
			jobs[0].parameters = { limit: '99' };
			await user.click(open);
			const dialog = within(await screen.findByRole('dialog'));
			const field = dialog.getByLabelText('Parameters');
			const submit = dialog.getByRole('button', { name: 'Queue run' });
			if (edited) await user.type(field, 'limit=10');
			const pending = submit.hasAttribute('disabled');
			gate.resolve();
			await waitFor(() => expect(submit).toBeEnabled());
			expect(field).toHaveValue(edited ? 'limit=10' : 'limit=99');
			expect(pending).toBe(true);
			await user.click(submit);
			await screen.findByRole('region', { name: 'Run run_02' });
			expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
				parameters: { limit: edited ? '10' : '99' },
			});
		},
	);

	it('rejects repeated parameter keys instead of silently replacing input', async () => {
		const world = makeFetch();
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Run with inputs' }));
		const dialog = within(await screen.findByRole('dialog'));
		await user.type(dialog.getByLabelText('Parameters'), 'limit=10\nlimit=20');
		await user.click(dialog.getByRole('button', { name: 'Queue run' }));
		expect(await dialog.findByRole('alert')).toHaveTextContent(/duplicate.*limit/i);
		expect(triggerCalls(world)).toHaveLength(0);
	});

	it('requests a fresh live view after leaving Output', async () => {
		const world = makeFetch({
			runs: [runningRun({ live: true })],
			follow: ['original view', 'renewed view'],
		});
		const user = setupUser();
		const { container } = renderPage(liveSelection);
		await openOutput();
		await waitFor(() =>
			expect(container.querySelector('iframe')).toHaveAttribute('srcdoc', 'original view'),
		);
		await user.click(screen.getByRole('tab', { name: 'Overview' }));
		await openOutput();
		await waitFor(() =>
			expect(container.querySelector('iframe')).toHaveAttribute('srcdoc', 'renewed view'),
		);
		expect(world.calls.filter((c) => c.url.endsWith('/follow'))).toHaveLength(2);
	});

	it('compares seconds within a minute and distinguishes metadata types', async () => {
		makeFetch({
			runs: [
				run({ status: 'failed', metadata: { n: '1' } }),
				run({ run_id: 'earlier', finished_at: '2026-09-02T04:02:31Z', metadata: { n: 1 } }),
			],
		});
		const user = setupUser();
		renderPage(selected);
		await user.click(await screen.findByRole('tab', { name: 'Compare' }));
		const duration = await screen.findByRole('row', { name: /Elapsed including provisioning/ });
		expect(duration).toHaveTextContent('Changed');
		expect(duration).toHaveTextContent('2m 1s');
		expect(screen.getByRole('row', { name: /^n Changed/ })).toHaveTextContent('"1"');
	});

	it('hides cached history and selected output when list access is revoked', async () => {
		const world: World = {};
		makeFetch(world);
		const { client, container } = renderPage(selected);
		await openOutput();
		await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
		world.historyDenied = true;
		await act(() => client.refetchQueries({ queryKey: jobKeys.runs(PID, NID, 'job-1') }));
		await screen.findByText('Failed to load runs.');
		expect(screen.queryByTestId('run-row')).toBeNull();
		expect(container.querySelector('iframe')).toBeNull();
	});

	it('starts with fresh pages after access is restored', async () => {
		const world: World = { olderRuns: [run({ run_id: 'old' })] };
		const { runs } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'Load more runs' }));
		await screen.findByRole('button', { name: 'Open run old' });
		world.historyDenied = true;
		const refresh = () => client.refetchQueries({ queryKey: jobKeys.runs(PID, NID, 'job-1') });
		await act(refresh);
		await screen.findByText('Failed to load runs.');
		world.historyDenied = false;
		runs[0] = run({ run_id: 'visible' });
		await act(refresh);
		await screen.findByRole('button', { name: 'Open run visible' });
		expect(screen.queryByRole('button', { name: 'Open run old' })).toBeNull();
		expect(screen.queryByRole('button', { name: 'Open run run_01' })).toBeNull();
	});

	it('preserves the notebook draft through an editor to manager role change', async () => {
		const world: World = { role: 'editor' };
		makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		await user.type(await screen.findByLabelText('Parameters'), 'region=us');
		world.role = 'manager';
		await act(() => client.refetchQueries({ queryKey: projectKeys.detail(PID) }));
		await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
		expect(screen.getByLabelText('Parameters')).toHaveValue('region=us');
	});

	it('withholds cached viewer grants until the notebook jobs refresh', async () => {
		const world: World = {
			role: 'viewer',
			jobs: [job({ actions: { manage: false, trigger: true } })],
		};
		const { jobs } = makeFetch(world);
		const { client } = renderPage();
		const refresh = () => act(() => client.refetchQueries({ queryKey: projectKeys.detail(PID) }));
		await screen.findByRole('button', { name: 'Run now' });
		world.role = 'editor';
		jobs[0] = job();
		await refresh();
		await screen.findByRole('button', { name: 'Edit' });
		const gate = deferred();
		world.jobsGate = gate.promise;
		world.role = 'viewer';
		jobs[0] = job({ actions: { manage: false, trigger: false } });
		await refresh();
		await waitFor(() => expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull());
		const cachedAction = screen.queryByRole('button', { name: 'Run now' });
		gate.resolve();
		expect(cachedAction).toBeNull();
		await waitFor(() => expect(client.isFetching({ queryKey: jobKeys.list(PID, NID) })).toBe(0));
		expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
	});

	it('drops an active editor view and its parameters on a role downgrade', async () => {
		const world: World = {
			role: 'editor',
			runs: [
				runningRun({
					parameters: { region: 'private-value' },
					error: { code: 'PRIVATE', message: 'diagnostics' },
				}),
			],
		};
		const { runs } = makeFetch(world);
		const { client } = renderPage(liveSelection);
		await screen.findByText('private-value');
		world.role = 'viewer';
		runs[0] = runningRun({ actions: undefined });
		await act(() => client.refetchQueries({ queryKey: projectKeys.detail(PID) }));
		await waitFor(() => expect(screen.queryByText('private-value')).toBeNull());
		await screen.findByRole('tab', { name: 'Overview' });
		expect(screen.queryByText('PRIVATE')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Request stop' })).toBeNull();
	});

	it('reuses the key for an uncertain submission but issues a new key for a changed payload', async () => {
		const world: World = { triggerError: jsonError('UNAVAILABLE', 'Lost confirmation', 503) };
		const requests = makeFetch(world);
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Run with inputs' }));
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		await user.click(submit);
		await dialog.findByText('Lost confirmation');
		world.triggerError = jsonError('UNAVAILABLE', 'Still unavailable', 503);
		await user.click(submit);
		await dialog.findByText('Still unavailable');
		world.triggerError = undefined;
		await user.type(dialog.getByLabelText('Parameters'), 'region=us');
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		const [first, retry, changed] = triggerCalls(requests);
		expect(first.key).toBeTruthy();
		expect(retry.key).toBe(first.key);
		expect(changed.key).not.toBe(first.key);
	});
	it('lets the reader retry a temporary run lookup failure', async () => {
		const world: World = { runError: 503 };
		makeFetch(world);
		const user = setupUser();
		renderPage(selected);
		const retry = await screen.findByRole('button', { name: 'Retry loading run' });
		world.runError = undefined;
		await user.click(retry);
		await screen.findByRole('region', { name: 'Run run_01' });
	});

	it('keeps a rejected stop open, with its requested grace period', async () => {
		const world: World = {
			runs: [runningRun()],
			stopError: jsonError('UNAVAILABLE', 'Could not stop', 503),
		};
		makeFetch(world);
		const user = setupUser();
		renderPage(liveSelection);
		await user.click(await screen.findByRole('button', { name: 'Request stop' }));
		const dialog = within(await screen.findByRole('dialog'));
		const grace = dialog.getByRole('spinbutton');
		await user.clear(grace);
		await user.type(grace, '15');
		await user.click(dialog.getByRole('button', { name: 'Request stop' }));
		expect(await dialog.findByRole('alert')).toHaveTextContent('Could not stop');
		expect(grace).toHaveValue(15);
		expect(screen.queryByText(/Stop deadline/)).toBeNull();
	});
});

describe('job access and refresh', () => {
	it('drops shared rows and comparison choices on a filtered 200 with a continuation cursor', async () => {
		const mine = run({ triggered_by: 'u-1', status: 'failed' });
		const older = [run({ run_id: 'shared-old', parameters: { limit: 'private' } })];
		const { runs, calls } = makeFetch({
			role: 'viewer',
			jobs: [job({ consumer_history: 'shared' })],
			runs: [mine, run({ run_id: 'shared-head' })],
			olderRuns: older,
		});
		const user = setupUser();
		const { client } = renderPage(selected);
		await user.click(await screen.findByRole('tab', { name: 'Compare' }));
		await user.click(await screen.findByRole('button', { name: 'Load older attempts' }));
		await user.selectOptions(
			screen.getByRole('combobox'),
			await screen.findByRole('option', { name: /shared-old/ }),
		);
		await screen.findByText('private');
		runs.pop();
		older[0] = run({ run_id: 'own-old', triggered_by: 'u-1' });
		await act(() => client.refetchQueries({ queryKey: jobKeys.runs(PID, NID, 'job-1') }));
		await screen.findByRole('button', { name: 'Open run own-old' });
		expect(screen.queryByRole('button', { name: /Open run shared/ })).toBeNull();
		expect(screen.queryByRole('option', { name: /shared/ })).toBeNull();
		expect(screen.queryByText('private')).toBeNull();
		expect(calls.filter((c) => c.url.includes('cursor=older'))).toHaveLength(2);
	});

	it('withholds old viewer pages if an empty filtered head is followed by a failed refresh', async () => {
		const older = [run({ run_id: 'old' })];
		const world: World = { role: 'viewer', olderRuns: older };
		const { runs } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'Load more runs' }));
		await screen.findByRole('button', { name: 'Open run old' });
		runs.length = 0;
		older[0] = run({ run_id: 'own', triggered_by: 'u-1' });
		world.olderRunFailures = 1;
		const refresh = () => client.refetchQueries({ queryKey: jobKeys.runs(PID, NID, 'job-1') });
		await act(refresh);
		await screen.findByText('Failed to load runs.');
		expect(screen.queryByTestId('run-row')).toBeNull();
		await act(refresh);
		await screen.findByRole('button', { name: 'Open run own' });
		expect(screen.getAllByTestId('run-row')).toHaveLength(1);
	});

	it.each(['revoked', 'missing actions', 'removed', 'reordered', 'revised', 'failed refresh'])(
		'discards stale delete confirmation before switching jobs (%s)',
		async (change) => {
			const other = job({ id: 'job-2', name: 'Weekly report' });
			const world: World = { jobs: [job(), other] };
			const { jobs, calls } = makeFetch(world);
			const user = setupUser();
			const { client } = renderPage();
			await user.click(await screen.findByRole('button', { name: 'Delete' }));
			await screen.findByText(/Delete "Nightly refresh"/);
			const refresh = () => client.refetchQueries({ queryKey: jobKeys.list(PID, NID) });
			if (change === 'revoked') jobs[0].actions = { trigger: true, manage: false };
			if (change === 'missing actions') jobs[0].actions = undefined;
			if (change === 'removed') jobs.shift();
			if (change === 'reordered') jobs.reverse();
			if (change === 'revised') jobs[0].updated_at = '2026-09-03T10:00:00Z';
			if (change === 'failed refresh') world.jobsError = 503;
			await act(refresh);
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			if (world.jobsError) {
				world.jobsError = undefined;
				await act(refresh);
			}
			await user.click(await screen.findByRole('button', { name: /Weekly report/ }));
			await screen.findByRole('heading', { name: 'Weekly report' });
			await user.keyboard('{Enter}');
			expect(screen.queryByRole('dialog')).toBeNull();
			expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
			await user.click(screen.getByRole('button', { name: 'Delete' }));
			await screen.findByText(/Delete "Weekly report"/);
		},
	);

	it('blocks delete while revalidating and allows the same revision after success', async () => {
		const world: World = {};
		const { calls } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'Delete' }));
		const confirm = within(await screen.findByRole('dialog')).getByRole('button', {
			name: 'Delete',
		});
		const gate = deferred();
		world.jobsGate = gate.promise;
		const refresh = client.refetchQueries({ queryKey: jobKeys.list(PID, NID) });
		await waitFor(() => expect(confirm).toBeDisabled());
		expect(confirm).toHaveAccessibleName('Checking access…');
		fireEvent.submit(confirm.closest('form')!);
		expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
		gate.resolve();
		await act(() => refresh);
		await waitFor(() => expect(confirm).toBeEnabled());
		await user.click(confirm);
		await screen.findByText('No jobs yet');
		expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
	});

	it.each([403, 412])('refreshes the job after a rejected delete (%s)', async (status) => {
		const { calls, jobs } = makeFetch({
			deleteError: jsonError(
				status === 403 ? 'FORBIDDEN' : 'PRECONDITION_FAILED',
				'Job changed',
				status,
			),
		});
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Delete' }));
		const dialog = within(await screen.findByRole('dialog'));
		jobs[0] = job({ name: 'Renamed', updated_at: '2026-09-03T10:00:00Z', actions: undefined });
		await user.click(dialog.getByRole('button', { name: 'Delete' }));
		await screen.findByRole('heading', { name: 'Renamed' });
		expect(screen.queryByRole('dialog')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
		expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
	});

	it('preserves the grace period while retrying a failed jobs refresh', async () => {
		const world: World = { runs: [runningRun()] };
		const { calls } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage(liveSelection);
		await user.click(await screen.findByRole('button', { name: 'Request stop' }));
		const dialog = within(await screen.findByRole('dialog'));
		const grace = dialog.getByRole('spinbutton');
		const submit = dialog.getByRole('button', { name: 'Request stop' });
		await user.clear(grace);
		await user.type(grace, '42');
		world.jobsError = 503;
		await act(() => client.refetchQueries({ queryKey: jobKeys.list(PID, NID) }));
		const retry = await dialog.findByRole('button', { name: 'Retry refresh' });
		expect(submit).toBeDisabled();
		await user.keyboard('{Enter}');
		expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
		world.jobsError = undefined;
		await user.click(retry);
		await waitFor(() => expect(submit).toBeEnabled());
		expect(grace).toHaveValue(42);
		await user.click(submit);
		await screen.findByText(/Stop deadline/);
		expect(calls.find((c) => c.url.endsWith('/cancel'))?.body).toEqual({ grace_seconds: 42 });
	});

	it('retains a new job draft on a temporary failure and clears it on notebook denial', async () => {
		const world: World = {};
		const { calls } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'New job' }));
		const dialog = within(await screen.findByRole('dialog'));
		const create = dialog.getByRole('button', { name: 'Create job' });
		await user.type(dialog.getByLabelText('Name'), 'Unsaved');
		const refresh = () => client.refetchQueries({ queryKey: notebookKeys.detail(PID, NID) });
		world.notebookError = 503;
		await act(refresh);
		const retry = await dialog.findByRole('button', { name: 'Retry refresh' });
		expect(create).toBeDisabled();
		await user.keyboard('{Enter}');
		world.notebookError = undefined;
		await user.click(retry);
		await waitFor(() => expect(create).toBeEnabled());
		expect(dialog.getByLabelText('Name')).toHaveValue('Unsaved');
		world.notebookError = 403;
		await act(refresh);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		world.notebookError = undefined;
		await act(refresh);
		await screen.findByRole('button', { name: 'New job' });
		expect(screen.queryByDisplayValue('Unsaved')).toBeNull();
		expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/jobs'))).toBe(false);
	});

	it.each(['Delete', 'New job', 'Edit', 'Run with inputs', 'Request stop'])(
		'closes %s on project denial and stays closed after recovery',
		async (label) => {
			const world: World = { runs: [runningRun()] };
			makeFetch(world);
			const user = setupUser();
			const { client } = renderPage(liveSelection);
			await user.click(await screen.findByRole('button', { name: label }));
			await screen.findByRole('dialog');
			const refresh = () => client.refetchQueries({ queryKey: projectKeys.detail(PID) });
			world.projectDenied = true;
			await act(refresh);
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			world.projectDenied = false;
			await act(refresh);
			await screen.findByRole('button', { name: label });
			expect(screen.queryByRole('dialog')).toBeNull();
		},
	);

	it.each(['Run again', 'Request stop', 'Cancel immediately'])(
		'blocks %s during detail refresh and discards the target on revoked action',
		async (label) => {
			const rerun = label === 'Run again';
			const attempt = rerun ? run() : runningRun();
			const world: World = { runs: [attempt] };
			const { calls } = makeFetch(world);
			const user = setupUser();
			const { client } = renderPage(rerun ? selected : liveSelection);
			await user.click(await screen.findByRole('button', { name: label }));
			const submit = within(await screen.findByRole('dialog')).getByRole('button', {
				name: rerun ? 'Queue run' : label,
			});
			await waitFor(() => expect(submit).toBeEnabled());
			const gate = deferred();
			world.runGate = gate.promise;
			const refresh = () =>
				client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', attempt.run_id) });
			const pending = refresh();
			await waitFor(() => expect(submit).toBeDisabled());
			fireEvent.submit(submit.closest('form')!);
			expect(calls.some((c) => c.method === 'POST' && /\/(runs|cancel)$/.test(c.url))).toBe(false);
			const action = rerun ? 'trigger' : 'stop';
			attempt.actions![action] = false;
			gate.resolve();
			await act(() => pending);
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			attempt.actions![action] = true;
			await act(refresh);
			await screen.findByRole('button', { name: label });
			expect(screen.queryByRole('dialog')).toBeNull();
		},
	);

	it('waits for access before explicitly reloading a conflicting job revision', async () => {
		const world: World = { patchError: jsonError('PRECONDITION_FAILED', 'Stale', 412) };
		const { jobs, calls } = makeFetch(world);
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		const dialog = within(await screen.findByRole('dialog'));
		const name = dialog.getByLabelText('Name');
		const save = dialog.getByRole('button', { name: 'Save' });
		await user.type(name, ' draft');
		jobs[0] = job({ name: 'Remote', updated_at: '2026-09-03T10:00:00Z' });
		world.jobsError = 503;
		await user.click(save);
		const retry = await dialog.findByRole('button', { name: 'Retry refresh' });
		const reload = dialog.getByRole('button', { name: 'Reload saved job' });
		expect(reload).toBeDisabled();
		expect(name).toHaveValue('Nightly refresh draft');
		world.jobsError = undefined;
		await user.click(retry);
		await waitFor(() => expect(reload).toBeEnabled());
		expect(name).toHaveValue('Nightly refresh draft');
		expect(save).toBeDisabled();
		expect(calls.some((c) => c.method === 'GET' && c.url.endsWith('/jobs/job-1'))).toBe(false);
		await user.click(reload);
		await waitFor(() => expect(name).toHaveValue('Remote'));
		world.patchError = undefined;
		await user.type(name, ' updated');
		await user.click(save);
		await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
		expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.ifMatch)).toEqual([
			job().updated_at,
			jobs[0].updated_at,
		]);
	});

	it('keeps the edit draft and its original revision across a failed jobs refresh', async () => {
		const world: World = {};
		const { jobs, calls } = makeFetch(world);
		const user = setupUser();
		const { client } = renderPage();
		await user.click(await screen.findByRole('button', { name: 'Edit' }));
		const dialog = within(await screen.findByRole('dialog'));
		const save = dialog.getByRole('button', { name: 'Save' });
		await user.selectOptions(dialog.getByLabelText('Schedule'), 'manual');
		await user.type(dialog.getByLabelText('Parameters'), 'region=eu');
		expect(save).toBeEnabled();

		world.jobsError = 503;
		await act(() => client.refetchQueries({ queryKey: jobKeys.list(PID, NID) }));
		const retry = await dialog.findByRole('button', { name: 'Retry refresh' });
		expect(screen.getByRole('dialog')).toContainElement(save);
		expect(save).toBeDisabled();
		await user.click(save);
		await user.click(dialog.getByLabelText('Name'));
		await user.keyboard('{Enter}');
		expect(calls.some((c) => c.method === 'PATCH')).toBe(false);

		const gate = deferred();
		world.jobsGate = gate.promise;
		world.jobsError = undefined;
		const revision = jobs[0].updated_at;
		jobs[0] = job({ updated_at: '2026-09-02T12:00:00Z', parameters: { region: 'us' } });
		jobs.unshift(job({ id: 'new-first', actions: undefined }));
		await user.click(retry);
		await waitFor(() => expect(retry).toBeDisabled());
		expect(save).toBeDisabled();
		gate.resolve();
		await waitFor(() => expect(save).toBeEnabled());
		expect(dialog.getByLabelText('Schedule')).toHaveValue('manual');
		expect(dialog.getByLabelText('Parameters')).toHaveValue('region=eu');
		await user.click(save);
		await waitFor(() =>
			expect(calls.filter((c) => c.method === 'PATCH')).toEqual([
				expect.objectContaining({
					url: expect.stringMatching(/jobs\/job-1$/),
					ifMatch: revision,
					body: { schedule: null, parameters: { region: 'eu' } },
				}),
			]),
		);
	});

	it.each(['denied', 'removed', 'revoked', 'missing actions'])(
		'clears the edit target and stays closed on recovery (%s)',
		async (change) => {
			const world: World = {};
			const { jobs, calls } = makeFetch(world);
			const user = setupUser();
			const { client } = renderPage();
			await user.click(await screen.findByRole('button', { name: 'Edit' }));
			await user.type(await screen.findByLabelText('Parameters'), 'region=eu');
			const refresh = () => client.refetchQueries({ queryKey: jobKeys.list(PID, NID) });
			if (change === 'denied') world.jobsError = 403;
			if (change === 'removed') jobs.splice(0, 1, job({ id: 'another' }));
			if (change === 'revoked') jobs[0].actions = { trigger: true, manage: false };
			if (change === 'missing actions') jobs[0].actions = undefined;
			await act(refresh);
			await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
			world.jobsError = undefined;
			jobs[0] = job();
			await act(refresh);
			await screen.findByRole('button', { name: 'Edit' });
			expect(screen.queryByRole('dialog')).toBeNull();
			expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
		},
	);

	it.each(['run', 'jobs', 'throttled'])(
		'protects edits during a failed %s refresh and retries before submission',
		async (source) => {
			const world: World = {};
			const requests = makeFetch(world);
			const user = setupUser();
			const { client } = renderPage(selected);
			await user.click(await screen.findByRole('button', { name: 'Run again' }));
			const dialog = within(await screen.findByRole('dialog'));
			const submit = dialog.getByRole('button', { name: 'Queue run' });
			await user.type(dialog.getByLabelText('Parameters'), 'region=eu');
			await user.click(dialog.getByLabelText(/Tags/));
			await user.paste('{"team":"a"}');
			world.jobsError = source === 'jobs' ? 503 : undefined;
			world.runError = source === 'run' ? 503 : source === 'throttled' ? 429 : undefined;
			await act(() =>
				client.refetchQueries({
					queryKey:
						source === 'jobs' ? jobKeys.list(PID, NID) : jobKeys.run(PID, NID, 'job-1', 'run_01'),
				}),
			);
			const retry = await dialog.findByRole('button', { name: 'Retry refresh' });
			expect(submit).toBeDisabled();
			await user.click(submit);
			expect(triggerCalls(requests)).toHaveLength(0);
			world.jobsError = undefined;
			world.runError = undefined;
			await user.click(retry);
			await waitFor(() => expect(submit).toBeEnabled());
			await user.click(submit);
			await screen.findByRole('region', { name: 'Run run_02' });
			expect(triggerCalls(requests)[0].body).toEqual({
				parameters: { region: 'eu' },
				tags: { team: 'a' },
			});
		},
	);

	it('discards a draft on confirmed loss of access and does not reopen it on recovery', async () => {
		const world: World = {};
		makeFetch(world);
		const user = setupUser();
		const { client } = renderPage(selected);
		await user.click(await screen.findByRole('button', { name: 'Run again' }));
		await user.type(await screen.findByLabelText('Parameters'), 'region=secret');
		const refresh = () =>
			client.refetchQueries({ queryKey: jobKeys.run(PID, NID, 'job-1', 'run_01') });
		world.forbiddenRun = 'run_01';
		await act(refresh);
		await screen.findByText(/This run is unavailable/);
		expect(screen.queryByDisplayValue('region=secret')).toBeNull();
		world.forbiddenRun = undefined;
		await act(refresh);
		await screen.findByRole('button', { name: 'Run again' });
		expect(screen.queryByRole('dialog')).toBeNull();
	});

	it('retries a malformed 201 with the key of the already queued run', async () => {
		const world = makeFetch({ lostResponse: 'malformed' });
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Run with inputs' }));
		const dialog = within(await screen.findByRole('dialog'));
		const submit = dialog.getByRole('button', { name: 'Queue run' });
		await user.click(submit);
		await dialog.findByText(/201.*malformed response envelope/);
		await user.click(submit);
		await screen.findByRole('region', { name: 'Run run_02' });
		const [first, retry] = triggerCalls(world);
		expect(first.key).toBeTruthy();
		expect(retry.key).toBe(first.key);
		expect(world.runs).toHaveLength(2);
	});

	it('preserves an uncertain Run now key when an unrelated input review is cancelled', async () => {
		const world = makeFetch({ lostResponse: 'malformed' });
		const user = setupUser();
		renderPage();
		await user.click(await screen.findByRole('button', { name: 'Run now' }));
		await screen.findByText(/malformed response envelope/);
		await user.click(screen.getByRole('button', { name: 'Run with inputs' }));
		await user.click(
			within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }),
		);
		await user.click(screen.getByRole('button', { name: 'Run now' }));
		await screen.findByRole('region', { name: 'Run run_02' });
		const [first, retry] = triggerCalls(world);
		expect(first.key).toBeTruthy();
		expect(retry.key).toBe(first.key);
	});

	it('uses a fresh key after a definitive rejection', async () => {
		const world: World = { triggerError: jsonError('FORBIDDEN', 'Not allowed', 403) };
		const requests = makeFetch(world);
		const user = setupUser();
		renderPage();
		const button = await screen.findByRole('button', { name: 'Run now' });
		await user.click(button);
		await screen.findByText('Not allowed');
		world.triggerError = undefined;
		await user.click(button);
		await screen.findByRole('region', { name: 'Run run_02' });
		const [first, retry] = triggerCalls(requests);
		expect(retry.key).not.toBe(first.key);
	});

	it('treats absent fields on a viewer’s own active attempt as missing', async () => {
		const owned = { triggered_by: 'u-1', trigger: 'manual' as const, actions: undefined };
		makeFetch({
			role: 'viewer',
			runs: [
				runningRun(owned),
				run({ ...owned, compute_profile: 'large', parameters: { limit: '10' } }),
			],
		});
		const user = setupUser();
		renderPage(liveSelection);
		await user.click(await screen.findByRole('tab', { name: 'Compare' }));
		expect(await screen.findByRole('row', { name: /limit Changed/ })).toHaveTextContent(
			'Missing10',
		);
		expect(screen.getByRole('row', { name: /Profile Changed/ })).toHaveTextContent('Missinglarge');
		expect(screen.queryByText('Redacted')).toBeNull();
	});

	it.each(['available', 'denied', 'app-user'])(
		'checks version access for a non-editor (%s)',
		async (access) => {
			const { calls } = makeFetch({
				role: access === 'app-user' ? 'app-user' : 'viewer',
				versionsDenied: access === 'denied',
				runs: [run({ source_version_id: 'ver-1', actions: undefined })],
			});
			renderPage(selected);
			if (access === 'available') {
				expect(await screen.findByRole('link', { name: 'ver-1' })).toHaveAttribute(
					'href',
					expect.stringMatching(/versions\/ver-1$/),
				);
			} else {
				await screen.findByText(access === 'denied' ? 'ver-1 (unavailable)' : 'ver-1');
				expect(screen.queryByRole('link', { name: /ver-1/ })).toBeNull();
				if (access === 'app-user')
					expect(calls.some((c) => c.url.endsWith('/versions'))).toBe(false);
			}
		},
	);

	it('labels time spent on a failed sandbox as elapsed time', async () => {
		makeFetch({
			runs: [
				run({
					status: 'failed',
					exit_code: undefined,
					error: { code: 'PROVISION_FAILED', message: 'No sandbox' },
				}),
			],
		});
		renderPage(selected);
		expect(
			(await screen.findByText('Elapsed including provisioning')).nextElementSibling,
		).toHaveTextContent('2m 0s');
		expect(screen.getByText('Queue to start').nextElementSibling).toHaveTextContent('25s');
		expect(screen.queryByText('Execution')).toBeNull();
	});
});
