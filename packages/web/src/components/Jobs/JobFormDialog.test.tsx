import { z } from 'zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobKeys } from '@/api/queryKeys';
import { deferred } from '@/test/deferred';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { JobFormDialog } from './JobFormDialog';
import { formatJobParameters, parseJobParameters } from '@/lib/jobs';
import type { Job } from '@/types';
import { jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';

const PID = 'proj-x';
const NID = 'nb-1';

function makeFetch(
	opts: {
		alerts?: boolean;
		available?: boolean;
		preview?: (body: { cron: string; timezone: string }) => Promise<Response> | Response;
		patch?: (version: string | null) => Response;
		reload?: Job | (() => Response | Promise<Response>);
		createResponse?: Response;
		maxTimeout?: number;
	} = {},
) {
	const calls: { url: string; method: string; body?: unknown }[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (url.endsWith('/api/v1/capabilities')) {
				return jsonOk({
					project_alerts: { available: opts.alerts ?? true },
					jobs: {
						available: opts.available ?? true,
						max_per_notebook: 5,
						default_timeout_seconds: 1800,
						max_timeout_seconds: opts.maxTimeout ?? 14_400,
						run_retention_days: 30,
					},
				});
			}
			if (method === 'POST' && url.endsWith('/jobs')) {
				return opts.createResponse ?? jsonOk({ id: 'job-new', name: 'x' }, { status: 201 });
			}
			if (url.endsWith('/preview-schedule'))
				return (
					opts.preview?.(
						z
							.object({ cron: z.string(), timezone: z.string() })
							.parse(JSON.parse(String(init?.body))),
					) ?? jsonOk({ evaluated_at: '2026-01-01T00:00:00Z', occurrences: [] })
				);
			if (method === 'GET' && opts.reload)
				return typeof opts.reload === 'function' ? opts.reload() : jsonOk(opts.reload);
			if (method === 'PATCH')
				return (
					opts.patch?.(new Headers(init?.headers).get('if-match')) ??
					jsonOk({ id: 'job-1', name: 'x' })
				);
			throw new Error(`unexpected fetch: ${method} ${url}`);
		}),
	);
	return calls;
}

function renderDialog(job?: Job, initialJob?: Job) {
	const onClose = vi.fn();
	const onSaved = vi.fn();
	const rendered = renderWithClient(
		<JobFormDialog
			isOpen
			onClose={onClose}
			projectId={PID}
			notebookId={NID}
			job={job}
			initialJob={initialJob}
			onSaved={onSaved}
		/>,
	);
	return { ...rendered, onClose, onSaved };
}

function job(overrides: Partial<Job> = {}): Job {
	return {
		id: 'job-1',
		notebook_id: NID,
		project_id: PID,
		name: 'Existing',
		enabled: false,
		schedule: { cron: '15 7 * * *', timezone: 'Asia/Tokyo' },
		parameters: { region: 'ap' },
		retry: { max_retries: 2, backoff_seconds: 120 },
		timeout_seconds: 900,
		concurrency_policy: 'allow',
		notifications: { on: ['failure'] },
		created_by: 'u',
		created_at: '2026-09-01T00:00:00Z',
		updated_at: '2026-09-01T00:00:00Z',
		...overrides,
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('job parameters', () => {
	it('parses raw and JSON-quoted values without losing whitespace', () => {
		expect(parseJobParameters('a=1\n\nb=" two "\nc==\nd="line\\nnext"')).toEqual({
			a: '1',
			b: ' two ',
			c: '=',
			d: 'line\nnext',
		});
		expect(formatJobParameters({ a: ' plain ', b: 'line\nnext', c: 'simple' })).toBe(
			'a=" plain "\nb="line\\nnext"\nc=simple',
		);
	});

	it('round-trips every string value through the editor format', () => {
		const parameters = {
			leading: ' value',
			trailing: 'value ',
			multiline: 'line one\nline two',
			quote: '"literal"',
			carriageReturn: 'before\rafter',
		};
		expect(parseJobParameters(formatJobParameters(parameters))).toEqual(parameters);
	});

	it('rejects lines without a flag-safe key', () => {
		expect(() => parseJobParameters('just text')).toThrow('is not key=value');
		expect(() => parseJobParameters('b = two')).toThrow('is not key=value');
		expect(() => parseJobParameters('1bad=1')).toThrow('is not key=value');
		expect(() => parseJobParameters('=value')).toThrow('is not key=value');
		expect(() => parseJobParameters('a="unterminated')).toThrow('not a valid JSON string');
	});
});

describe('JobFormDialog', () => {
	const typedDefaults: Partial<Job> = {
		schedule: undefined,
		parameters: { count: '0', publish: 'false', legacy: ' first\nsecond ', note: '' },
		parameter_schema: {
			fields: {
				count: { type: 'number', label: 'Rows', min: -2, max: 10, required: true },
				publish: { type: 'boolean' },
				note: { type: 'string' },
			},
		},
	};

	it('duplicates typed rules and unlisted values into a private manual draft', async () => {
		const calls = makeFetch();
		const user = setupUser();
		const source = job({
			...typedDefaults,
			enabled: true,
			consumer_execution: true,
			consumer_history: 'shared',
		});
		renderDialog(undefined, source);
		expect(await screen.findByLabelText(/Rows/)).toHaveValue('0');
		expect(screen.getByLabelText('publish')).toHaveValue('false');
		expect(screen.getByLabelText('legacy')).toHaveValue(' first\nsecond ');
		expect(screen.getByLabelText('Schedule')).toHaveValue('manual');
		const count = screen.getByLabelText(/Rows/);
		await user.clear(count);
		await user.type(count, '-3');
		expect(await screen.findByRole('alert')).toHaveTextContent(/at least -2/);
		const create = screen.getByRole('button', { name: 'Create job' });
		expect(create).toBeDisabled();
		expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
		await user.clear(count);
		await user.type(count, '-2.00');
		await user.click(create);
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
				name: source.name,
				enabled: false,
				consumer_execution: false,
				consumer_history: 'private',
				parameters: { ...source.parameters, count: '-2' },
				parameter_schema: source.parameter_schema,
				concurrency_policy: source.concurrency_policy,
				retry: source.retry,
				timeout_seconds: source.timeout_seconds,
			}),
		);
		expect(source.parameters?.count).toBe('0');
	});

	it('converts valid free-form defaults to typed inputs without submitting the dialog', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog();
		await user.type(await screen.findByLabelText('Name'), 'Report');
		const text = screen.getByLabelText('Parameters');
		await user.type(text, 'count=-2\ncount=1');
		const define = screen.getByRole('button', { name: 'Define typed inputs' });
		expect(define).toBeDisabled();
		await user.clear(text);
		await user.type(text, 'count=-2.50\nregion=" East "');
		await user.click(define);
		const settings = async (name: string) => {
			const toggle = screen.getByLabelText(`Input settings for ${name}`);
			await user.click(toggle);
			return within(toggle.closest('details')!);
		};
		const count = await settings('count');
		await user.selectOptions(count.getByLabelText('Type'), 'number');
		await user.click(count.getByLabelText('Required'));
		await user.type(screen.getByLabelText('Parameter key'), 'send{Enter}');
		expect(calls.some((c) => c.method === 'POST')).toBe(false);
		const send = await settings('send');
		await user.selectOptions(send.getByLabelText('Type'), 'boolean');
		await user.selectOptions(screen.getByLabelText('send'), 'false');
		await user.click(screen.getByLabelText('Reject keys without a rule'));
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({
				parameters: { count: '-2.5', region: ' East ', send: 'false' },
				parameter_schema: {
					unknown_keys: 'reject',
					fields: {
						count: { type: 'number', required: true },
						region: { type: 'string' },
						send: { type: 'boolean' },
					},
				},
			}),
		);
	});

	it('patches edited defaults without rewriting rules or dropping unknown keys', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job(typedDefaults));
		await user.selectOptions(await screen.findByLabelText('publish'), 'true');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
				parameters: { ...typedDefaults.parameters, publish: 'true' },
			}),
		);
	});

	it('requires resolving extra keys before saving strict rules', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job(typedDefaults));
		await user.click(await screen.findByLabelText('Reject keys without a rule'));
		const save = screen.getByRole('button', { name: 'Save' });
		expect(save).toBeDisabled();
		expect(screen.getByLabelText('legacy')).toHaveValue(' first\nsecond ');
		await user.click(screen.getByRole('button', { name: 'Add rule' }));
		await user.click(save);
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
				parameter_schema: {
					fields: { ...typedDefaults.parameter_schema?.fields, legacy: { type: 'string' } },
					unknown_keys: 'reject',
				},
			}),
		);
	});

	it('clears only the rules and preserves the saved values verbatim', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job(typedDefaults));
		await user.click(await screen.findByRole('button', { name: 'Remove input rules' }));
		expect(screen.getByLabelText('Parameters')).toHaveValue(
			formatJobParameters(typedDefaults.parameters),
		);
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ parameter_schema: null }),
		);
	});

	it('replaces typed rules and values only after explicit stale reload', async () => {
		const fresh = job({
			schedule: undefined,
			parameters: { region: 'us' },
			parameter_schema: { fields: { region: { type: 'choice', choices: ['us', 'eu'] } } },
			updated_at: '2026-10-01T00:00:00Z',
		});
		const patch = vi
			.fn()
			.mockReturnValueOnce(jsonError('PRECONDITION_FAILED', 'Stale', 412))
			.mockReturnValueOnce(jsonOk(fresh));
		const calls = makeFetch({ patch, reload: fresh });
		const user = setupUser();
		renderDialog(job(typedDefaults));
		await user.selectOptions(await screen.findByLabelText('publish'), 'true');
		const save = screen.getByRole('button', { name: 'Save' });
		await user.click(save);
		const reload = await screen.findByRole('button', { name: 'Reload saved job' });
		expect(screen.getByLabelText('publish')).toHaveValue('true');
		await user.click(reload);
		const region = await screen.findByLabelText('region');
		expect(region).toHaveValue('us');
		expect(screen.queryByLabelText('publish')).toBeNull();
		await user.selectOptions(region, 'eu');
		await user.click(save);
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
		expect(calls.filter((c) => c.method === 'PATCH')[1].body).toEqual({
			parameters: { region: 'eu' },
		});
	});

	it('allows removing the last value while retaining a strict empty schema', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(
			job({
				schedule: undefined,
				parameters: { a: '' },
				parameter_schema: { fields: { a: { type: 'string' } }, unknown_keys: 'reject' },
			}),
		);
		await user.click(await screen.findByRole('button', { name: 'Omit a' }));
		await user.click(screen.getByLabelText('Input settings for a'));
		await user.click(screen.getByRole('button', { name: 'Remove definition for a' }));
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
				parameters: null,
				parameter_schema: { fields: {}, unknown_keys: 'reject' },
			}),
		);
	});

	it('duplicates as an unsaved manual job without copying access or alerts', async () => {
		const calls = makeFetch();
		const user = setupUser();
		const original = job({
			enabled: true,
			consumer_execution: true,
			consumer_history: 'shared',
			notebook_title: 'Report',
			next_scheduled_at: '2026-10-03T22:15:00Z',
			actions: { trigger: true, manage: true },
		});
		renderDialog(undefined, original);
		expect(await screen.findByLabelText('Name')).toHaveValue(original.name);
		expect(screen.getByLabelText('Schedule')).toHaveValue('manual');
		await user.click(screen.getByText('App access'));
		await user.click(await screen.findByText('Project alerts'));
		expect(screen.getByRole('switch', { name: /Allow app/ })).not.toBeChecked();
		expect(screen.getByRole('radio', { name: /^Private/ })).toBeChecked();
		expect(
			await screen.findByRole('switch', { name: /Notify when a run fails/ }),
		).not.toBeChecked();
		expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await waitFor(() =>
			expect(calls.filter((c) => c.method !== 'GET')).toEqual([
				{
					method: 'POST',
					url: expect.stringMatching(/\/jobs$/),
					body: {
						name: original.name,
						enabled: false,
						consumer_execution: false,
						consumer_history: 'private',
						parameters: original.parameters,
						retry: original.retry,
						timeout_seconds: original.timeout_seconds,
						concurrency_policy: original.concurrency_policy,
					},
				},
			]),
		);
	});

	it('creates weekdays at nine from a keyboard zone search and displays five pairs', async () => {
		const times = Array.from({ length: 5 }, (_, i) => `2026-01-0${i + 5}T08:00:00.000Z`);
		const calls = makeFetch({
			preview: () => jsonOk({ evaluated_at: '2026-01-04T00:00Z', occurrences: times }),
		});
		const user = setupUser();
		renderDialog();
		await user.type(await screen.findByLabelText('Name'), 'Morning');
		await user.selectOptions(screen.getByLabelText('Schedule'), 'weekdays');
		const zone = screen.getByLabelText('Time zone');
		await user.clear(zone);
		await user.type(zone, 'berl');
		await screen.findByRole('option', { name: 'Europe/Berlin' });
		await user.keyboard('{ArrowDown}{Enter}');
		expect(zone).toHaveValue('Europe/Berlin');
		const table = await screen.findByRole('table');
		expect(table.querySelectorAll('time')).toHaveLength(10);
		expect(table).toHaveTextContent('09:00');
		await user.click(screen.getByRole('button', { name: 'Create job' }));
		await waitFor(() =>
			expect(calls.find((c) => c.url.endsWith('/jobs'))?.body).toMatchObject({
				schedule: { cron: '0 9 * * 1-5', timezone: 'Europe/Berlin' },
			}),
		);
	});

	it.each(['0  9 * * mon', '05 09 * * *', '*/15 9-17 * * 1-5'])(
		'preserves unsupported cron %s verbatim on rename',
		async (cron) => {
			const calls = makeFetch();
			const user = setupUser();
			renderDialog(job({ schedule: { cron, timezone: 'UTC' } }));
			expect(await screen.findByLabelText('Cron expression')).toHaveValue(cron);
			await user.selectOptions(screen.getByLabelText('Schedule'), 'daily');
			await user.selectOptions(screen.getByLabelText('Schedule'), 'custom');
			expect(screen.getByLabelText('Cron expression')).toHaveValue(cron);
			await user.type(screen.getByLabelText('Name'), ' renamed');
			await user.click(screen.getByRole('button', { name: 'Save' }));
			await waitFor(() =>
				expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ name: 'Existing renamed' }),
			);
		},
	);

	it.each([
		['hourly', '15 * * * *'],
		['daily', '15 7 * * *'],
		['weekly', '15 7 * * 0'],
		['weekdays', '15 7 * * 1-5'],
	])('round-trips the %s preset while changing only the zone', async (mode, cron) => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job({ schedule: { cron, timezone: 'Europe/Berlin' } }));
		expect(await screen.findByLabelText('Schedule')).toHaveValue(mode);
		const zone = screen.getByLabelText('Time zone');
		await user.clear(zone);
		await user.type(zone, 'UTC');
		await user.tab();
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
				schedule: { cron, timezone: 'UTC' },
			}),
		);
	});

	it('preserves schedule and input edits against the original version on refresh', async () => {
		const saved = job({ ...typedDefaults, schedule: { cron: '5 * * * *', timezone: 'UTC' } });
		const patch = vi.fn(() => jsonOk(saved));
		const calls = makeFetch({ patch });
		const user = setupUser();
		const { rerender, onClose, onSaved } = renderDialog(saved);
		const name = await screen.findByLabelText('Name');
		await user.type(name, ' draft');
		await user.selectOptions(screen.getByLabelText('publish'), 'true');
		const minute = screen.getByLabelText('Minute past hour');
		expect(minute).toHaveValue('05');
		await user.selectOptions(minute, '07');
		await user.selectOptions(screen.getByLabelText('Schedule'), 'daily');
		expect(screen.getByLabelText('Time')).toHaveValue('09:07');
		await user.selectOptions(screen.getByLabelText('Schedule'), 'hourly');
		rerender(
			<JobFormDialog
				isOpen
				onClose={onClose}
				onSaved={onSaved}
				projectId={PID}
				notebookId={NID}
				job={job({ name: 'Remote', updated_at: '2026-10-01T00:00:00Z' })}
			/>,
		);
		expect(name).toHaveValue('Existing draft');
		expect(screen.getByLabelText('publish')).toHaveValue('true');
		expect(screen.getByLabelText('Minute past hour')).toHaveValue('07');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(patch).toHaveBeenCalledWith(saved.updated_at));
		expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
			name: 'Existing draft',
			parameters: { ...saved.parameters, publish: 'true' },
			schedule: { cron: '7 * * * *', timezone: 'UTC' },
		});
	});

	it('clears only the schedule when switching to manual', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job());
		await user.selectOptions(await screen.findByLabelText('Schedule'), 'manual');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ schedule: null }),
		);
	});

	it('ignores a slow preview for the old time zone', async () => {
		const slow = deferred<Response>();
		const calls = makeFetch({
			preview: ({ timezone }) =>
				timezone === 'Asia/Tokyo'
					? slow.promise
					: jsonOk({ occurrences: ['2026-04-01T09:00:00Z'] }),
		});
		const user = setupUser();
		renderDialog(job());
		await waitFor(() => expect(calls.some((c) => c.url.endsWith('/preview-schedule'))).toBe(true));
		const zone = screen.getByLabelText('Time zone');
		await user.clear(zone);
		await user.type(zone, 'UTC');
		await screen.findByRole('table');
		await act(async () => slow.resolve(jsonOk({ occurrences: [] })));
		expect(screen.getByRole('table')).toHaveTextContent('UTC');
	});

	it.each([
		['UNAUTHORIZED', 401],
		['NOT_FOUND', 404],
		['FORBIDDEN', 403],
	] as const)('shows %s for the current schedule', async (code, status) => {
		makeFetch({ preview: () => jsonError(code, 'Cannot preview this schedule', status) });
		const user = setupUser();
		renderDialog(job());
		await user.type(await screen.findByLabelText('Name'), ' renamed');
		expect(await screen.findByText('Cannot preview this schedule')).toBeVisible();
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
	});

	it.each([
		{ cron: '0 8 * * *', timezone: '+02:00' },
		{ cron: 'Jan 1 2030 12:34 GMT', timezone: 'UTC' },
	])('allows a rename when preview rejects the saved $cron in $timezone', async (schedule) => {
		const calls = makeFetch({
			preview: () => jsonError('VALIDATION_ERROR', 'Invalid schedule', 422),
		});
		const user = setupUser();
		renderDialog(job({ schedule }));
		await user.type(await screen.findByLabelText('Name'), ' renamed');
		expect(await screen.findByText(/can save other changes/i)).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ name: 'Existing renamed' }),
		);
	});

	it('blocks an invalid changed schedule until reverted', async () => {
		const calls = makeFetch({
			preview: () => jsonError('VALIDATION_ERROR', 'Invalid schedule', 422),
		});
		const user = setupUser();
		renderDialog(job({ schedule: { cron: '0 8 * * *', timezone: '+02:00' } }));
		await user.type(await screen.findByLabelText('Name'), ' renamed');
		const schedule = screen.getByLabelText('Schedule');
		await user.selectOptions(schedule, 'weekdays');
		expect(await screen.findByText('Invalid schedule')).toBeVisible();
		const save = screen.getByRole('button', { name: 'Save' });
		expect(save).toBeDisabled();
		await user.click(save);
		expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
		await user.selectOptions(schedule, 'daily');
		expect(await screen.findByText(/can save other changes/i)).toBeVisible();
		expect(save).toBeEnabled();
	});

	it('retries a failed preview without saving or losing the draft', async () => {
		const preview = vi
			.fn()
			.mockReturnValueOnce(jsonError('UNAVAILABLE', 'Please try again', 503))
			.mockReturnValueOnce(jsonOk({ occurrences: ['2026-04-01T09:00:00Z'] }));
		const calls = makeFetch({ preview });
		const user = setupUser();
		renderDialog(job());
		const name = await screen.findByLabelText('Name');
		await user.type(name, ' draft');
		expect(await screen.findByText('Please try again')).toBeVisible();
		await user.click(screen.getByRole('button', { name: 'Retry preview' }));
		expect(await screen.findByRole('table')).toBeVisible();
		expect(name).toHaveValue('Existing draft');
		expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
	});

	it('invalidates only the stale notebook list and waits for an explicit reload', async () => {
		const pending = deferred<Response>();
		const reload = vi.fn(() => pending.promise);
		const calls = makeFetch({
			reload,
			patch: () => jsonError('PRECONDITION_FAILED', 'Stale', 412),
		});
		const user = setupUser();
		const { client } = renderDialog(job());
		const list = jobKeys.list(PID, NID);
		const other = jobKeys.list(PID, 'other');
		client.setQueryData(list, [job()]);
		client.setQueryData(other, []);
		const name = await screen.findByLabelText('Name');
		await user.type(name, ' draft');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		const button = await screen.findByRole('button', { name: 'Reload saved job' });
		expect(client.getQueryState(list)?.isInvalidated).toBe(true);
		expect(client.getQueryState(other)?.isInvalidated).toBe(false);
		expect(reload).not.toHaveBeenCalled();
		await user.click(button);
		await waitFor(() => expect(button).toBeDisabled());
		await user.click(button);
		expect(reload).toHaveBeenCalledOnce();
		expect(name).toHaveValue('Existing draft');
		expect(calls.filter((c) => c.method === 'GET' && c.url.endsWith('/jobs/job-1'))).toHaveLength(
			1,
		);
		await act(async () => pending.resolve(jsonOk(job({ name: 'New version' }))));
		await waitFor(() => expect(name).toHaveValue('New version'));
	});

	it('keeps the draft after a failed stale reload and lets the author retry', async () => {
		const reload = vi
			.fn()
			.mockReturnValueOnce(jsonError('UNAVAILABLE', 'Reload failed', 503))
			.mockReturnValueOnce(jsonOk(job({ name: 'Recovered' })));
		const calls = makeFetch({
			reload,
			patch: () => jsonError('PRECONDITION_FAILED', 'Stale', 412),
		});
		const user = setupUser();
		renderDialog(job());
		const name = await screen.findByLabelText('Name');
		await user.type(name, ' draft');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		const button = await screen.findByRole('button', { name: 'Reload saved job' });
		await user.click(button);
		expect((await screen.findAllByText(/Reload failed/)).length).toBeGreaterThan(0);
		expect(name).toHaveValue('Existing draft');
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
		await user.click(button);
		await waitFor(() => expect(name).toHaveValue('Recovered'));
		expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
	});

	it('does not preview on an unavailable deployment', async () => {
		const calls = makeFetch({ available: false });
		renderDialog(job());
		expect(await screen.findByText(/Jobs are unavailable/)).toBeVisible();
		expect(calls.some((c) => c.url.endsWith('/preview-schedule'))).toBe(false);
	});

	it('keeps stale edits until explicit reload and then uses the fresh version', async () => {
		const fresh = job({ name: 'Remote', updated_at: '2026-10-01T00:00:00Z' });
		const patch = vi
			.fn()
			.mockReturnValueOnce(jsonError('PRECONDITION_FAILED', 'Stale', 412))
			.mockReturnValueOnce(jsonOk(fresh));
		makeFetch({ patch, reload: fresh });
		const user = setupUser();
		const { onSaved } = renderDialog(job());
		const name = await screen.findByLabelText('Name');
		await user.type(name, ' draft');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		const reload = await screen.findByRole('button', { name: 'Reload saved job' });
		expect(name).toHaveValue('Existing draft');
		await user.click(reload);
		await waitFor(() => expect(name).toHaveValue('Remote'));
		await user.type(name, ' revised');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() => expect(onSaved).toHaveBeenCalled());
		expect(patch).toHaveBeenNthCalledWith(1, job().updated_at);
		expect(patch).toHaveBeenNthCalledWith(2, fresh.updated_at);
	});

	it.each([
		{ consumer_execution: false, consumer_history: 'private' as const },
		{ consumer_execution: true, consumer_history: 'private' as const },
		{ consumer_execution: false, consumer_history: 'shared' as const },
		{ consumer_execution: true, consumer_history: 'shared' as const },
	])('creates and reopens app settings: %j', async (settings) => {
		const calls = makeFetch();
		const user = setupUser();
		const { unmount } = renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.click(within(dialog).getByText('App access'));
		const execution = within(dialog).getByRole('switch', {
			name: 'Allow app users to run this job',
		});
		const history = within(dialog).getByRole('radiogroup', { name: 'Run history' });
		expect(execution).not.toBeChecked();
		expect(within(history).getByRole('radio', { name: /^Private/ })).toBeChecked();
		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		if (settings.consumer_execution) await user.click(execution);
		if (settings.consumer_history === 'shared') {
			await user.click(within(history).getByRole('radio', { name: /^Shared/ }));
		}
		await user.click(within(dialog).getByRole('button', { name: 'Create job' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject(settings),
		);
		const saved = job(calls.find((call) => call.method === 'POST')?.body as Partial<Job>);
		unmount();

		renderDialog(saved);
		const reopened = await screen.findByRole('dialog');
		await user.click(within(reopened).getByText('App access'));
		expect(
			within(reopened).getByRole('switch', { name: 'Allow app users to run this job' }),
		).toHaveProperty('checked', settings.consumer_execution);
		expect(
			within(reopened).getByRole('radio', {
				name: settings.consumer_history === 'shared' ? /^Shared/ : /^Private/,
			}),
		).toBeChecked();
		await user.type(within(reopened).getByLabelText('Name'), ' renamed');
		await user.click(within(reopened).getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
				name: 'Report renamed',
			}),
		);
	});

	it('keeps history independent when execution is disabled using the keyboard', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job({ consumer_execution: true, consumer_history: 'shared' }));
		const dialog = await screen.findByRole('dialog');
		await user.click(within(dialog).getByText('App access'));
		const execution = within(dialog).getByRole('switch', {
			name: 'Allow app users to run this job',
		});
		execution.focus();
		await user.keyboard(' ');
		expect(execution).not.toBeChecked();
		const shared = within(dialog).getByRole('radio', { name: /^Shared/ });
		expect(shared).toBeChecked();
		expect(shared).toBeEnabled();
		await user.tab();
		expect(shared).toHaveFocus();
		await user.keyboard('{ArrowUp}');
		expect(within(dialog).getByRole('radio', { name: /^Private/ })).toBeChecked();
		await user.keyboard('{ArrowDown}');
		expect(shared).toBeChecked();
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
				consumer_execution: false,
			}),
		);
	});

	it('can rename a saved job whose parameter contains a Unicode paragraph separator', async () => {
		const calls = makeFetch();
		const user = setupUser();
		const parameters = { prompt: 'First paragraph.\u2029Second paragraph.' };
		renderDialog(job({ parameters }));
		const dialog = await screen.findByRole('dialog');
		await user.type(within(dialog).getByLabelText('Name'), ' renamed');
		const save = within(dialog).getByRole('button', { name: 'Save' });
		expect(within(dialog).getByLabelText('Parameters')).toHaveValue(
			formatJobParameters(parameters),
		);
		expect(save).toBeEnabled();
		await user.click(save);
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
				name: 'Existing renamed',
			}),
		);
	});

	it('uses the wider job-form layout', async () => {
		makeFetch();
		renderDialog();
		const dialog = await screen.findByRole('dialog');

		expect(dialog.parentElement).toHaveClass('max-w-2xl');
		expect(
			await within(dialog).findByLabelText('Timeout (seconds, up to 14400)'),
		).toBeInTheDocument();
	});

	it('blocks submit until the name is set and shows field errors once touched', async () => {
		makeFetch();
		const user = setupUser();
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		const submit = within(dialog).getByRole('button', { name: 'Create job' });
		expect(submit).toBeDisabled();

		const parameters = within(dialog).getByLabelText('Parameters');
		await user.type(parameters, 'nonsense');
		await user.tab();
		expect(await within(dialog).findByText(/is not key=value/)).toBeInTheDocument();
		await user.clear(parameters);

		await user.click(within(dialog).getByText('Retries, timeout and overlap'));
		const timeout = within(dialog).getByLabelText(/Timeout/);
		await user.type(timeout, '30');
		await user.tab();
		expect(await within(dialog).findByText('At least 60 seconds')).toBeInTheDocument();
		await user.clear(timeout);

		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		await waitFor(() => expect(submit).toBeEnabled());
	});

	it('requires a cron and time zone once a schedule is enabled', async () => {
		makeFetch();
		const user = setupUser();
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		await user.selectOptions(within(dialog).getByLabelText('Schedule'), 'custom');
		const cron = within(dialog).getByLabelText(/Cron/);
		await user.clear(cron);
		const timezone = within(dialog).getByLabelText(/Time zone/);
		await user.clear(timezone);
		await user.tab();
		expect(await within(dialog).findByText('Cron expression is required')).toBeInTheDocument();
		expect(await within(dialog).findByText('Time zone is required')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Create job' })).toBeDisabled();
	});

	it('requires correcting an over-limit duplicate after capabilities arrive', async () => {
		const calls = makeFetch({ maxTimeout: 120 });
		const user = setupUser();
		renderDialog(undefined, job({ timeout_seconds: 900 }));
		expect(await screen.findByText('At most 120 seconds')).toBeVisible();
		const create = screen.getByRole('button', { name: 'Create job' });
		expect(create).toBeDisabled();
		const timeout = screen.getByLabelText(/Timeout/);
		await user.clear(timeout);
		expect(timeout).toBeVisible();
		await user.type(timeout, '120');
		await user.click(create);
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ timeout_seconds: 120 }),
		);
	});

	it('keeps an existing timeout above a lowered deployment cap on rename', async () => {
		const calls = makeFetch({ maxTimeout: 120 });
		const user = setupUser();
		renderDialog(job({ timeout_seconds: 900 }));
		await screen.findByLabelText('Timeout (seconds, up to 120)');
		await user.type(screen.getByLabelText('Name'), ' renamed');
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ name: 'Existing renamed' }),
		);
	});

	it('treats a whitespace-only timeout as clearing the saved override', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job());
		await user.click(await screen.findByText('Retries, timeout and overlap'));
		fireEvent.change(screen.getByLabelText(/Timeout/), { target: { value: '   ' } });
		await user.click(screen.getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ timeout_seconds: null }),
		);
	});

	it('rejects duplicate parameter keys instead of silently replacing defaults', async () => {
		makeFetch();
		const user = setupUser();
		renderDialog(job());
		const params = await screen.findByLabelText('Parameters');
		await user.type(params, '{Enter}region=eu');
		await user.tab();
		expect(await screen.findByText(/Duplicate parameter.*region/)).toBeVisible();
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
	});

	it('rejects a timeout above the deployment capability limit', async () => {
		makeFetch({ maxTimeout: 120 });
		const user = setupUser();
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		await user.click(within(dialog).getByText('Retries, timeout and overlap'));
		const timeout = await within(dialog).findByLabelText(/Timeout \(seconds, up to 120\)/);
		await user.type(timeout, '121');
		await user.tab();

		expect(await within(dialog).findByText('At most 120 seconds')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Create job' })).toBeDisabled();
	});

	it('hides the notification toggles when project alerts are unavailable', async () => {
		makeFetch({ alerts: false });
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		await within(dialog).findByLabelText('Name');
		expect(within(dialog).queryByText(/Notify when a run fails/)).not.toBeInTheDocument();
	});

	it('preserves existing notifications when project alerts are unavailable', async () => {
		const calls = makeFetch({ alerts: false });
		const user = setupUser();
		renderDialog(job({ notifications: { on: ['failure', 'success'] } }));
		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).queryByText(/Notify when a run fails/)).not.toBeInTheDocument();

		await user.type(within(dialog).getByLabelText('Name'), ' renamed');
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));
		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toEqual({
				name: 'Existing renamed',
			}),
		);
	});

	it('allows an empty retry backoff when retries are disabled', async () => {
		makeFetch();
		const user = setupUser();
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		await user.click(within(dialog).getByText('Retries, timeout and overlap'));
		await user.clear(within(dialog).getByLabelText('Retry backoff (seconds)'));
		await user.tab();

		await waitFor(() =>
			expect(within(dialog).getByRole('button', { name: 'Create job' })).toBeEnabled(),
		);
	});

	it('requires a retry backoff when retries are enabled', async () => {
		makeFetch();
		const user = setupUser();
		renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.click(within(dialog).getByText('Retries, timeout and overlap'));
		const retries = within(dialog).getByLabelText('Retries on failure');
		await user.clear(retries);
		await user.type(retries, '1');
		const backoff = within(dialog).getByLabelText('Retry backoff (seconds)');
		await user.clear(backoff);
		await user.tab();

		expect(await within(dialog).findByText('Whole seconds, at most 3600')).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Create job' })).toBeDisabled();
	});

	it('surfaces a server rejection as a toast and keeps the dialog open', async () => {
		makeFetch({
			createResponse: jsonError('VALIDATION_ERROR', 'schedule.timezone: Unknown time zone', 422),
		});
		const user = setupUser();
		const { onClose } = renderDialog();
		const dialog = await screen.findByRole('dialog');
		await user.type(within(dialog).getByLabelText('Name'), 'Report');
		await user.click(within(dialog).getByRole('button', { name: 'Create job' }));
		expect((await screen.findAllByText(/Unknown time zone/)).length).toBeGreaterThan(0);
		expect(onClose).not.toHaveBeenCalled();
	});

	it('seeds an edit from the job and sends notifications and retries', async () => {
		const calls = makeFetch();
		const user = setupUser();
		const { onSaved } = renderDialog(job());
		const dialog = await screen.findByRole('dialog');
		expect(within(dialog).getByLabelText('Name')).toHaveValue('Existing');
		expect(within(dialog).getByLabelText('Schedule')).toHaveValue('daily');
		expect(within(dialog).getByLabelText('Time')).toHaveValue('07:15');
		expect(within(dialog).getByLabelText('Parameters')).toHaveValue('region=ap');
		expect(within(dialog).getByLabelText('Retries on failure')).toHaveValue('2');

		await user.click(await within(dialog).findByText('Project alerts'));
		await user.click(
			await within(dialog).findByRole('switch', { name: /Notify when a run succeeds/ }),
		);
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(onSaved).toHaveBeenCalled());
		const patch = calls.find((c) => c.method === 'PATCH');
		expect(patch?.url).toContain('/jobs/job-1');
		expect(patch?.body).toEqual({ notifications: { on: ['failure', 'success'] } });
	});

	it('requires an explicit supported policy before saving an unknown policy', async () => {
		const calls = makeFetch();
		const user = setupUser();
		renderDialog(job({ concurrency_policy: 'unknown' }));
		const dialog = await screen.findByRole('dialog');

		expect(within(dialog).getByText(/uses an unsupported concurrency policy/)).toBeInTheDocument();
		expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();

		await user.click(within(dialog).getByRole('radio', { name: /Run anyway/ }));
		await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save' })).toBeEnabled());
		await user.click(within(dialog).getByRole('button', { name: 'Save' }));

		await waitFor(() =>
			expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
				concurrency_policy: 'allow',
			}),
		);
	});
});
