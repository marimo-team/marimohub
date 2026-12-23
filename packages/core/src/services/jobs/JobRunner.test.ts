import { JOB_CAPTURE_FILES, MAX_JOB_CAPTURE_BYTES } from './liveCapture';
import type { CaptureKind } from './jobCapture';
import { JobRunService } from './JobRunService';
import { reconstruct } from '../../testing/readJobCapture';
import { JOB_CAPTURE_KINDS, toPublicJobRun } from '../../schema';
import { toSharedJobRunSummary } from './access';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ARTIFACT_BYTES } from '../../constants';
import { Millis } from '../../duration';
import type { NotebookId, ProjectId } from '../../ids';
import { paths } from '../../paths';
import type { ExecOptions, ExecResult, SandboxInstance } from '../../ports/sandbox';
import type { JobDefinition, JobRun } from '../../schema';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox,
	setupTestEnv,
	uid,
	captureFixture,
	delayedCaptureUpload,
	editTrace,
	SOURCE_MARKER,
} from '../../testing';
import type { SandboxCalls } from '../../testing';
import { listAllKeys } from '../catalog/storage';
import { SandboxProvisioner } from '../runtime/SandboxProvisioner';
import type { PreparedSandbox } from '../runtime/SandboxProvisioner';
import {
	classifyExport,
	JobRunner,
	jobShellCommand,
	MAX_RUN_LOG_BYTES,
	parseExitCode,
} from './JobRunner';

const WORKDIR = '/workspace';
const OUTPUT = `${WORKDIR}/__marimo__/job_output.html`;
const INLINE_CODE = '# /// script\n# dependencies = ["cowsay==6.1"]\n# ///\nimport cowsay';

interface JobSandbox {
	instance: SandboxInstance;
	calls: SandboxCalls;
	/** Commands the job runner executed (the ones carrying the exit marker). */
	jobCommands: string[];
}

function unquoteLaunch(sandbox: JobSandbox) {
	return sandbox.jobCommands[0].replaceAll("'\\''", "'");
}

/** A fake sandbox whose export command answers with the given exit status and output. */
function makeJobSandbox(
	opts: {
		exitCode?: number | null;
		timedOut?: boolean;
		html?: string;
		capture?: Partial<Record<CaptureKind, string>>;
		stderr?: string;
		stdout?: string;
		/** Where the job runs; a subtree pull source runs below the workdir. */
		workdir?: string;
	} = {},
): JobSandbox {
	const files: Record<string, string> = {};
	if (opts.html !== undefined) {
		files[opts.workdir ? `${opts.workdir}/__marimo__/job_output.html` : OUTPUT] = opts.html;
	}
	for (const kind of JOB_CAPTURE_KINDS) {
		const text = opts.capture?.[kind];
		if (text !== undefined)
			files[`${opts.workdir ?? WORKDIR}/__marimo__/${JOB_CAPTURE_FILES[kind]}`] = text;
	}
	const { instance, calls } = makeFakeSandbox({ files });
	const jobCommands: string[] = [];
	const baseExec = instance.exec.bind(instance);
	instance.exec = async (cmd: string, options?: ExecOptions): Promise<ExecResult> => {
		if (!cmd.includes('__MARIMOHUB_JOB_EXIT__')) return baseExec(cmd, options);
		jobCommands.push(cmd);
		calls.exec.push(cmd);
		const exitCode = opts.exitCode === undefined ? 0 : opts.exitCode;
		return {
			success: true,
			stdout: `${opts.stdout ?? 'notebook output'}\n${exitCode === null ? '' : `__MARIMOHUB_JOB_EXIT__ ${exitCode} ${opts.timedOut ? 'timeout' : 'exit'}\n`}`,
			stderr: opts.stderr ?? '',
		};
	};
	return { instance, calls, jobCommands };
}

describe('JobRunner', () => {
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let pid: ProjectId;
	let nid: NotebookId;
	let job: JobDefinition;

	beforeEach(async () => {
		env = await setupTestEnv();
		const project = await env.projects.createProject({ name: 'p', description: '' }, ACTOR);
		pid = project.id;
		const notebook = await env.notebooks.createNotebook(
			pid,
			{ title: 'nb', description: '', code: 'import marimo' },
			ACTOR,
		);
		nid = notebook.id;
		job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
	});

	function runner(
		sandbox: JobSandbox,
		overrides: Partial<ConstructorParameters<typeof JobRunner>[0]> = {},
	) {
		return new JobRunner({
			bucket: env.bucket,
			compute: fakeComputeFrom(sandbox.instance),
			notebooks: env.notebooks,
			projects: env.projects,
			jobs: env.jobs,
			runs: env.jobRuns,
			sandbox: { bucket: { name: 'b', endpoint: 'https://s3' }, workdir: WORKDIR },
			...overrides,
		});
	}

	const enqueue = (overrides: Partial<Parameters<typeof env.jobRuns.enqueue>[0]> = {}) =>
		env.jobRuns.enqueue({
			job,
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 900,
			...overrides,
		});

	it('loads only the published move generation when running a local job', async () => {
		const nb = paths.project(pid).notebook(nid);
		const meta = await env.notebooks.getNotebookMeta(pid, nid);
		const generation = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
		await env.bucket.put(nb.meta, JSON.stringify({ ...meta, workspace_generation: generation }));
		await env.bucket.put(nb.workspaceAt(generation).workspaceFile('active.txt'), 'current');
		await env.bucket.put(nb.workspaceFile('orphan.txt'), 'cancelled copy');
		const sandbox = makeJobSandbox({ html: '<html/>' });

		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('succeeded');
		const files = sandbox.calls.writeFiles.flat().map((file) => file.path);
		expect(files).toContain(`${WORKDIR}/active.txt`);
		expect(files).not.toContain(`${WORKDIR}/orphan.txt`);
	});

	it.each(['acknowledge', 'deadline', 'poll_failure'] as const)(
		'observes %s and destroys an executing sandbox',
		async (mode) => {
			const sandbox = makeJobSandbox();
			const original = sandbox.instance.exec.bind(sandbox.instance);
			let release: (() => void) | undefined;
			sandbox.instance.exec = async (command, options) => {
				if (!command.includes('__MARIMOHUB_JOB_EXIT__')) return original(command, options);
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { success: true, stdout: '', stderr: '' };
			};
			const queued = await enqueue();
			const execution = runner(sandbox).execute(queued);
			try {
				await vi.waitFor(() => expect(release).toBeDefined());
				const reads =
					mode === 'poll_failure'
						? vi
								.spyOn(env.jobRuns, 'getRun')
								.mockRejectedValueOnce(new Error('storage temporarily unavailable'))
						: undefined;
				await env.jobRuns.requestStop(queued, ACTOR, 1);
				if (mode !== 'deadline') {
					await env.jobRuns.patchMetadata(queued, { saved: true });
					await env.jobRuns.acknowledgeStop(queued);
				}
				expect((await execution).status).toBe('cancelled');
				expect(sandbox.calls.destroy).toBeGreaterThan(0);
				if (reads) expect(reads.mock.calls.length).toBeGreaterThan(1);
			} finally {
				release?.();
			}
		},
	);

	it('fails before export when the execution client is not configured', async () => {
		const sandbox = makeJobSandbox();
		const result = await runner(sandbox, { appBaseUrl: 'https://hub.test' }).execute(
			await enqueue(),
		);
		expect(result.status).toBe('failed');
		expect(sandbox.jobCommands).toEqual([]);
	});

	it('provisions a run credential with the execution environment', async () => {
		const sandbox = makeJobSandbox();
		const prepare = vi.spyOn(SandboxProvisioner.prototype, 'prepare');
		const queued = await enqueue();
		await runner(sandbox, {
			appBaseUrl: 'https://hub.test',
			notebookBridge: {
				launcher: 'marimo-bridge.py',
				files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
			},
			resolveSessionEnv: async () => ({ vars: { APP_VAR: 'kept' } }),
		}).execute(queued);
		const sessionEnv = await prepare.mock.calls[0][0].sessionEnv;
		expect(sessionEnv?.vars?.MARIMOHUB_RUN_URL).toBe('https://hub.test/api/job-execution/v1');
		expect(sessionEnv?.vars?.APP_VAR).toBe('kept');
		expect(sandbox.jobCommands[0]).toContain('marimo-bridge.py');
		expect(prepare.mock.calls[0][0].notebookBridge).toBeDefined();
		expect(
			(await env.jobRuns.authenticateExecution(sessionEnv!.vars!.MARIMOHUB_RUN_CREDENTIAL)).run_id,
		).toBe(queued.run_id);
	});

	it('runs a subtree pull source from the subtree beside the repository Git directory', async () => {
		const encode = (value: string) => new TextEncoder().encode(value);
		const { meta } = await env.notebooks.synced.create(
			pid,
			{
				title: 'Pulled',
				description: '',
				repo: 'org/repo',
				branch: 'main',
				root_path: 'python',
				entry_notebook: 'app.py',
				sync_mode: 'pull',
			},
			ACTOR,
		);
		await env.notebooks.synced.sync(pid, meta.id, {
			repo: 'org/repo',
			branch: 'main',
			root_path: 'python',
			commit: 'commit-aaaa',
			files: [{ path: 'app.py', bytes: encode('import marimo') }],
			git_files: [{ path: 'HEAD', bytes: encode('ref: refs/heads/main\n') }],
		});
		const pulledJob = await env.jobs.createJob(pid, meta.id, { name: 'nightly' }, ACTOR);
		const sandbox = makeJobSandbox({ html: '<html/>', workdir: `${WORKDIR}/python` });

		const queued = await env.jobRuns.enqueue({
			job: pulledJob,
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 900,
		});

		const run = await runner(sandbox).execute(queued);

		expect(run.error).toBeUndefined();
		expect(run.status).toBe('succeeded');
		expect(sandbox.jobCommands[0]).toContain(`cd '${WORKDIR}/python'`);
		expect(unquoteLaunch(sandbox)).toContain("marimo export html 'app.py'");
		// The synced version ships a packed archive, so the layout comes from the extractor arguments.
		const extract = sandbox.calls.exec.find((command) => command.startsWith('python3 '));
		expect(extract).toMatch(/ '\/workspace' 1 'python'$/);
		expect(sandbox.calls.exec).toContainEqual(
			expect.stringContaining("sparse-checkout set --cone -- 'python'"),
		);
	});

	it('restores a pinned pull version with its own subtree after the source moved', async () => {
		const encode = (value: string) => new TextEncoder().encode(value);
		const { meta } = await env.notebooks.synced.create(
			pid,
			{
				title: 'Pulled',
				description: '',
				repo: 'org/repo',
				branch: 'main',
				entry_notebook: 'app.py',
				sync_mode: 'pull',
			},
			ACTOR,
		);
		const sync = (rootPath: string, commit: string) =>
			env.notebooks.synced.sync(pid, meta.id, {
				repo: 'org/repo',
				branch: 'main',
				root_path: rootPath,
				commit,
				files: [{ path: 'app.py', bytes: encode('import marimo') }],
				git_files: [{ path: 'HEAD', bytes: encode('ref: refs/heads/main\n') }],
			});
		const { versionId: rootVersion } = await sync('', 'commit-aaaa');
		const pulledJob = await env.jobs.createJob(pid, meta.id, { name: 'nightly' }, ACTOR);
		const queued = await env.jobRuns.enqueue({
			job: pulledJob,
			trigger: 'manual',
			triggeredBy: ACTOR,
			timeoutSeconds: 900,
			sourceVersionId: rootVersion!,
		});
		await env.notebooks.synced.updateSource(
			pid,
			meta.id,
			{ repo: 'org/repo', branch: 'main', root_path: 'python', entry_notebook: 'app.py' },
			ACTOR,
		);
		await sync('python', 'commit-bbbb');
		const sandbox = makeJobSandbox({ html: '<html/>' });

		const run = await runner(sandbox).execute(queued);

		expect(run.error).toBeUndefined();
		expect(run.status).toBe('succeeded');
		expect(run.source_version_id).toBe(rootVersion);
		expect(sandbox.jobCommands[0]).toContain(`cd '${WORKDIR}'`);
		const extract = sandbox.calls.exec.find((command) => command.startsWith('python3 '));
		expect(extract).toMatch(/ '\/workspace' 1 ''$/);
		expect(sandbox.calls.exec.some((command) => command.includes('sparse-checkout'))).toBe(false);
	});

	it('runs the export headlessly, captures the output, and destroys the sandbox', async () => {
		const log = vi.spyOn(console, 'log');
		const sandbox = makeJobSandbox({ html: '<html>rendered</html>' });
		const queued = await enqueue({
			parameters: { name: "O'Brien", count: '-2', note: '--extra=1', expression: 'a=b', empty: '' },
		});
		const workspaceBefore = await listAllKeys(
			env.bucket,
			paths.project(pid).notebook(nid).workspacePrefix,
		);

		const onDestroyed = vi.fn();
		const run = await runner(sandbox).execute(queued, onDestroyed);

		expect(onDestroyed).toHaveBeenCalledExactlyOnceWith(run.sandbox_id);
		expect(run).toMatchObject({
			status: 'succeeded',
			exit_code: 0,
			sandbox_id: expect.stringMatching(/^sb-/),
			started_at: expect.any(String),
			finished_at: expect.any(String),
			deadline_at: expect.any(String),
			output: { html_bytes: 21, logs_bytes: expect.any(Number) },
		});
		expect(run.error).toBeUndefined();
		expect(await env.jobRuns.readHtml(run)).toBe('<html>rendered</html>');
		expect(await env.jobRuns.readLogs(run)).toBe('notebook output');

		expect(sandbox.jobCommands).toHaveLength(1);
		const command = unquoteLaunch(sandbox);
		expect(command).toContain(`cd '${WORKDIR}'`);
		expect(command).toContain("marimo export html 'notebook.py' -o '__marimo__/job_output.html'");
		expect(command).toContain(
			`-- '--name=O'\\''Brien' '--count=-2' '--note=--extra=1' '--expression=a=b' '--empty='`,
		);
		expect(command).toContain('timeout -k 30 900');
		expect(command).not.toContain('MARIMOHUB_JOB_DEADLINE=');
		expect(sandbox.calls.mountBucket).toHaveLength(0);
		expect(sandbox.calls.startProcess).toHaveLength(0);
		expect(sandbox.calls.exposePort).toHaveLength(0);
		expect(sandbox.calls.destroy).toBe(1);

		// Never writes back: the workspace mirror and version chain are untouched.
		expect(await listAllKeys(env.bucket, paths.project(pid).notebook(nid).workspacePrefix)).toEqual(
			workspaceBefore,
		);
		expect(await env.notebooks.listVersions(pid, nid)).toHaveLength(1);
		expect(await env.bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
		const wideEvent = log.mock.calls
			.map(([message]) => String(message))
			.find((message) => message.includes('"event":"job_run"'));
		expect(JSON.parse(wideEvent!)).toMatchObject({
			run_files_objects: expect.any(Number),
			run_files_bytes: expect.any(Number),
		});
		log.mockRestore();
	});

	it('runs dashboard A after duplicating B and deleting the latest view', async () => {
		const { notebooks, bucket } = env;
		const view = 'studio/dashboard/view.json';
		const encode = (s: string) => new TextEncoder().encode(s);
		const nb = paths.project(pid).notebook(nid);
		await bucket.put(nb.workspaceFile(view), 'A');
		await notebooks.commitSession(
			pid,
			nid,
			{
				code: 'import marimo',
				supportingRoots: ['studio'],
				supportingFiles: new Map([[view, encode('A')]]),
			},
			ACTOR,
		);
		const versionA = (await notebooks.getNotebookSource(pid, nid)).current_version_id!;
		const queued = await enqueue({ sourceVersionId: versionA });
		await notebooks.commitSession(
			pid,
			nid,
			{ code: 'import marimo', supportingFiles: new Map([[view, encode('B')]]) },
			ACTOR,
		);
		const copy = await notebooks.duplicateNotebook(pid, nid, ACTOR);
		await notebooks.commitSession(
			pid,
			nid,
			{ code: 'import marimo', supportingFiles: new Map() },
			ACTOR,
		);
		await bucket.put(nb.workspaceFile(view), 'stale');
		const sandbox = makeJobSandbox({ html: '<html/>' });
		expect((await runner(sandbox).execute(queued)).status).toBe('succeeded');
		expect(
			sandbox.calls.writeFile.filter((f) => f.path === `${WORKDIR}/${view}`).map((f) => f.content),
		).toEqual([encode('A')]);
		expect((await notebooks.workspace.read(pid, copy.id, view)).bytes).toEqual(encode('B'));
		await expect(notebooks.workspace.read(pid, nid, view)).rejects.toThrow();
		const latest = makeJobSandbox({ html: '<html/>' });
		expect((await runner(latest).execute(await enqueue())).status).toBe('succeeded');
		expect(latest.calls.writeFile.some((f) => f.path === `${WORKDIR}/${view}`)).toBe(false);
	});
	it('loads the source version pinned when the run was queued', async () => {
		const [initial] = await env.notebooks.listVersions(pid, nid);
		const sourceVersionId = initial.version_id;
		const queued = await enqueue({ sourceVersionId });
		await env.notebooks.updateNotebook(pid, nid, { code: 'print("new")' }, ACTOR);
		const get = vi.spyOn(env.bucket, 'get');
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const run = await runner(sandbox).execute(queued);
		expect(run.status).toBe('succeeded');
		const pinned = paths.project(pid).notebook(nid).version(sourceVersionId);
		expect(get.mock.calls.some(([key]) => key === pinned.code)).toBe(true);
		expect(get.mock.calls.some(([key]) => key === pinned.deps)).toBe(true);
		const notebookWrites = sandbox.calls.writeFile.filter(
			(file) => file.path === `${WORKDIR}/notebook.py`,
		);
		expect(notebookWrites.at(-1)?.content).toEqual(new TextEncoder().encode('import marimo'));
	});

	it.each([
		{ saved: INLINE_CODE, latest: 'import marimo', inline: true },
		{ saved: 'import marimo', latest: INLINE_CODE, inline: false },
	])(
		'detects inline dependencies from the queued source version ($inline)',
		async ({ saved, latest, inline }) => {
			await env.notebooks.updateNotebook(pid, nid, { code: saved }, ACTOR);
			const { source } = await env.notebooks.getNotebook(pid, nid);
			const queued = await enqueue({ sourceVersionId: source.current_version_id! });
			await env.notebooks.updateNotebook(pid, nid, { code: latest }, ACTOR);
			const sandbox = makeJobSandbox({ html: '<html/>' });
			const run = await runner(sandbox).execute(queued);
			expect(run.status).toBe('succeeded');
			const setup = sandbox.calls.exec.join('\n');
			expect(setup.includes("uv export --script 'notebook.py'")).toBe(inline);
			const writes = sandbox.calls.writeFile.filter(
				(file) => file.path === `${WORKDIR}/notebook.py`,
			);
			expect(writes.at(-1)?.content).toEqual(new TextEncoder().encode(saved));
		},
	);

	it('installs inline dependencies from the local workspace when no source version is pinned', async () => {
		await env.notebooks.updateNotebook(pid, nid, { code: INLINE_CODE }, ACTOR);
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('succeeded');
		const setup = sandbox.calls.exec.join('\n');
		expect(setup).toContain("uv export --script 'notebook.py'");
		expect(setup).toContain('uv pip install');
	});

	it('marks a cell failure as failed but still keeps the rendered output', async () => {
		const sandbox = makeJobSandbox({ exitCode: 1, html: '<html>partial</html>', stderr: 'boom' });
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({
			status: 'failed',
			exit_code: 1,
			error: { code: 'NOTEBOOK_FAILED' },
			output: { html_bytes: 20 },
		});
		expect(await env.jobRuns.readLogs(run)).toBe('notebook output\nboom');
		expect(sandbox.calls.destroy).toBe(1);
	});

	it('reconstructs a failed run offline after teardown and keeps both captures private', async () => {
		const queued = await enqueue({
			sourceVersionId: (await env.notebooks.getNotebookSource(pid, nid)).current_version_id!,
		});
		const snapshot = captureFixture(queued, 'snapshot');
		const events = captureFixture(queued, 'events');
		const sandbox = makeJobSandbox({ exitCode: 1, html: '<html/>', capture: { snapshot, events } });
		const read = vi.spyOn(sandbox.instance, 'readFileBounded');
		await runner(sandbox, {
			liveRuns: true,
			resolveSessionEnv: async () => ({ vars: { PRIVATE_TOKEN: 'credential-9203' } }),
		}).execute(queued);
		expect(sandbox.calls.destroy).toBe(1);
		const run = await env.jobRuns.getRun(pid, nid, job.id, queued.run_id);
		expect(run.status).toBe('failed');
		const files = paths.project(pid).notebook(nid).job(job.id).run(run.run_id);
		for (const kind of JOB_CAPTURE_KINDS) {
			expect(read).toHaveBeenCalledWith(
				`/workspace/__marimo__/.job_${kind}.ndjson`,
				expect.objectContaining({ maxBytes: MAX_JOB_CAPTURE_BYTES }),
			);
			const stored = await env.bucket.get(files[kind]);
			expect(run.capture?.[kind]).toEqual({
				format: 'marimohub.job-events.v1',
				status: 'complete',
				bytes: stored!.size,
			});
			const text = await stored!.text();
			expect(text).toBe(kind === 'snapshot' ? snapshot : events);
			expect(text).not.toMatch(/credential-9203|authorization|bearer|Marimo-Attachment-Identity/i);
			const state = reconstruct(text);
			expect(state.order).toEqual(['a', 'b']);
			expect([...state.outputs]).toEqual([
				['one', '42'],
				['two', 'unavailable'],
			]);
			expect(state.completeHistory).toBe(kind === 'events');
		}
		expect(JSON.stringify(run)).not.toContain(SOURCE_MARKER);
		for (const view of [toPublicJobRun(run), toSharedJobRunSummary(run)])
			expect(view).not.toHaveProperty('capture');
		expect(await env.jobRuns.readLogs(run)).toBe('notebook output');
		expect(await env.jobRuns.readHtml(run)).toBe('<html/>');
	});

	it('uses execution order even when the host queues the batch in reverse order', async () => {
		const trace = editTrace(await enqueue(), (frames) => {
			const queued = frames
				.filter((frame) => frame.event === 'execution')
				.reverse()
				.map((frame) => {
					const { execution } = JSON.parse(frame.data);
					execution.state = { status: 'queued' };
					return { ...frame, data: JSON.stringify({ execution }) };
				});
			frames.splice(frames.findIndex((frame) => frame.event === 'ready') + 1, 0, ...queued);
			return frames;
		});
		const state = reconstruct(trace);
		expect(state.completeHistory).toBe(true);
		expect(state.order).toEqual(['a', 'b']);
		expect([...state.failedCells]).toEqual(['b']);
	});

	it('does not infer history from an unterminated summary or a missing host run', async () => {
		const run = await enqueue();
		const events = captureFixture(run, 'events');
		expect(reconstruct(events.slice(0, -1)).completeHistory).toBe(false);
		const missingHost = captureFixture(run, 'events', { host_run_id: null });
		expect(reconstruct(missingHost).completeHistory).toBe(false);
	});

	it('retains IDs for outputs with null media and skips undecodable event payloads', async () => {
		const run = await enqueue();
		const withPayload = (data: string) =>
			editTrace(run, (frames) => {
				frames.find((frame) => frame.data.includes('gone.png'))!.data = data;
				return frames;
			});
		const empty = JSON.stringify({ output: { id: 'two', execution_id: 'second', media: null } });
		expect(reconstruct(withPayload(empty)).outputs.get('two')).toBe('unavailable');
		expect(reconstruct(withPayload('{"output":{"value":NaN}}')).completeHistory).toBe(false);
	});

	it.each(['truncated', 'incomplete'] as const)(
		'keeps a %s trace without a final snapshot',
		async (status) => {
			const queued = await enqueue();
			const events = captureFixture(queued, 'events', {
				status,
				connections: status === 'incomplete' ? 2 : 1,
				reason: status === 'incomplete' ? 'gap' : 'byte_limit',
			});
			const sandbox = makeJobSandbox({ html: '<html/>', capture: { events } });
			const run = await runner(sandbox, { liveRuns: true }).execute(queued);
			expect(sandbox.calls.destroy).toBe(1);
			expect(run.status).toBe('succeeded');
			expect(run.capture?.snapshot).toBeUndefined();
			expect(run.capture?.events?.status).toBe(status);
			const files = paths.project(pid).notebook(nid).job(job.id).run(run.run_id);
			const state = reconstruct(await (await env.bucket.get(files.events))!.text());
			expect(state.completeHistory).toBe(false);
			if (status === 'incomplete') expect([...state.outputs.keys()]).toEqual(['after-reset']);
			else expect(state.order).toEqual(['a']);
		},
	);

	it.each([0, 8])(
		'sweeps a PUT arriving %i days after hard deletion despite restart and a cleanup failure',
		async (days) => {
			vi.useFakeTimers();
			try {
				const queued = await enqueue();
				const sandbox = makeJobSandbox({
					html: '<html/>',
					capture: { events: captureFixture(queued, 'events') },
				});
				const files = paths.project(pid).notebook(nid).job(job.id).run(queued.run_id);
				const upload = delayedCaptureUpload(env.bucket, files.events);
				vi.spyOn(env.bucket, 'put').mockImplementation(upload.intercept);
				const pending = runner(sandbox, { liveRuns: true }).execute(queued);
				await vi.advanceTimersByTimeAsync(Millis.seconds(11));
				const run = await pending;
				expect(run.status).toBe('succeeded');
				expect(run.capture).toBeUndefined();
				expect(sandbox.calls.destroy).toBe(1);
				const uploads = () => listAllKeys(env.bucket, paths.jobCaptureUploadsPrefix);
				expect(await uploads()).toHaveLength(1);
				await env.jobRuns.deleteMarker(run);
				await env.jobs.beginDelete(pid, nid, job.id, ACTOR);
				await env.jobRuns.deleteProjectLocators(pid, nid, job.id);
				await env.jobs.finishDelete(pid, nid, job.id);
				const sweep = () => new JobRunService(env.bucket).pruneStaleMarkers();
				vi.setSystemTime(Date.now() + Millis.days(days));
				await sweep();
				expect(await uploads()).toHaveLength(days === 0 ? 1 : 0);
				await upload.commit();
				expect(await env.bucket.head(files.events)).not.toBeNull();
				const remove = env.bucket.delete.bind(env.bucket);
				const fault = vi.spyOn(env.bucket, 'delete').mockImplementation(async (keys) => {
					if ([keys].flat().includes(files.events)) throw new Error('cleanup unavailable');
					await remove(keys);
				});
				await sweep();
				fault.mockRestore();
				expect(await env.bucket.head(files.events)).not.toBeNull();
				expect(await uploads()).toHaveLength(days === 0 ? 1 : 0);
				await sweep();
				expect(await env.bucket.head(files.events)).toBeNull();
				expect(await uploads()).toHaveLength(0);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each([500, 2500])('reserves terminal publication time with %i ms left', async (remaining) => {
		vi.useFakeTimers();
		try {
			const queued = await enqueue();
			const sandbox = makeJobSandbox({ html: '<html/>' });
			const read = vi.spyOn(sandbox.instance, 'readFileBounded');
			const put = env.jobRuns.putOutputs.bind(env.jobRuns);
			vi.spyOn(env.jobRuns, 'putOutputs').mockImplementation(async (run, output) => {
				const result = await put(run, output);
				vi.setSystemTime(Date.parse(run.deadline_at!) - remaining);
				return result;
			});
			const run = await runner(sandbox, { liveRuns: true }).execute(queued);
			expect(run.status).toBe('succeeded');
			expect(run.capture).toBeUndefined();
			const reads = read.mock.calls.filter(([path]) => path.endsWith('.ndjson'));
			expect(reads).toHaveLength(remaining < 1000 ? 0 : 2);
			for (const [, options] of reads) expect(options.timeoutMs).toBe(remaining - 1000);
			expect(sandbox.calls.destroy).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('finishes with the snapshot when the event read never settles', async () => {
		vi.useFakeTimers();
		try {
			const queued = await enqueue();
			const sandbox = makeJobSandbox({
				html: '<html/>',
				capture: { snapshot: captureFixture(queued, 'snapshot') },
			});
			const read = sandbox.instance.readFileBounded!;
			sandbox.instance.readFileBounded = (path, options) =>
				path.endsWith(JOB_CAPTURE_FILES.events) ? new Promise(() => {}) : read(path, options);
			const pending = runner(sandbox, { liveRuns: true }).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.seconds(11));
			const run = await pending;
			expect(run.status).toBe('succeeded');
			expect(run.capture?.snapshot?.status).toBe('complete');
			expect(run.capture?.events).toBeUndefined();
			expect(sandbox.calls.destroy).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('preserves ordinary outputs when optional reads fail or exceed the transport cap', async () => {
		const queued = await enqueue();
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const read = sandbox.instance.readFileBounded!;
		sandbox.instance.readFileBounded = async (path, opts) => {
			if (path.endsWith(JOB_CAPTURE_FILES.events)) throw new Error(SOURCE_MARKER);
			if (path.endsWith(JOB_CAPTURE_FILES.snapshot))
				return { success: true, content: 'x'.repeat(opts.maxBytes + 1) };
			return read(path, opts);
		};
		const run = await runner(sandbox, { liveRuns: true }).execute(queued);
		expect(run.capture).toBeUndefined();
		expect(run.status).toBe('succeeded');
		expect(await env.jobRuns.readHtml(run)).toBe('<html/>');
		expect(await env.jobRuns.readLogs(run)).toBe('notebook output');
		expect(sandbox.calls.destroy).toBe(1);
	});

	it('runs under the live runner and records how to reattach when live runs are enabled', async () => {
		const sandbox = makeJobSandbox({ exitCode: 1, html: '<html>partial</html>' });
		Object.defineProperty(sandbox.instance, 'reconnectReference', { value: 'ref-1' });
		let running: JobRun | undefined;
		const exec = sandbox.instance.exec.bind(sandbox.instance);
		sandbox.instance.exec = async (cmd, options) => {
			if (cmd.includes('__MARIMOHUB_JOB_EXIT__')) {
				running = await env.jobRuns.getRun(pid, nid, queued.job_id, queued.run_id);
			}
			return exec(cmd, options);
		};
		const sourceVersionId = (await env.notebooks.getNotebookSource(pid, nid)).current_version_id!;
		const queued = await enqueue({ parameters: { day: 'monday' }, sourceVersionId });

		const run = await runner(sandbox, {
			liveRuns: true,
			sandbox: {
				bucket: { name: 'b', endpoint: 'https://s3' },
				workdir: WORKDIR,
				assetUrl: 'https://hub.example/_marimo/{version}',
			},
		}).execute(queued);

		expect(running).toMatchObject({
			status: 'running',
			live: { workdir: WORKDIR },
			reconnect_reference: 'ref-1',
		});
		const command = unquoteLaunch(sandbox);
		expect(command).toContain('uv run --no-sync python -c ');
		expect(command).toContain('marimo_state_dir');
		expect(command).toContain('MARIMOHUB_JOB_DEADLINE=');
		expect(command).toContain(queued.run_id);
		expect(command).toContain(sourceVersionId);
		expect(command).toContain("-o '__marimo__/job_output.html' --asset-url");
		expect(command).toContain(
			"--asset-url 'https://hub.example/_marimo/{version}' -- '--day=monday'",
		);
		expect(command).not.toContain('marimo export html');
		expect(run).toMatchObject({
			status: 'failed',
			exit_code: 1,
			live: { workdir: WORKDIR },
			error: { code: 'NOTEBOOK_FAILED' },
			output: { html_bytes: 20 },
		});
	});

	it('fits live jobs with 44 KB of valid parameters in one Linux shell argument', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const parameters = Object.fromEntries(
			Array.from({ length: 11 }, (_, i) => [`p${i}`, 'x'.repeat(4000)]),
		);
		const run = await runner(sandbox, { liveRuns: true }).execute(await enqueue({ parameters }));
		expect(run.status).toBe('succeeded');
		const [command] = sandbox.jobCommands;
		expect(Buffer.byteLength(command)).toBeLessThan(128 * 1024);
		expect(command.match(/class Follower:/g)).toHaveLength(1);
	});

	it('gives the live runner the job client launcher instead of wrapping an export', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });

		const run = await runner(sandbox, {
			liveRuns: true,
			appBaseUrl: 'https://hub.test',
			notebookBridge: {
				launcher: 'marimo-bridge.py',
				files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
			},
		}).execute(await enqueue({ parameters: { day: 'monday' } }));

		expect(run).toMatchObject({ status: 'succeeded', live: { workdir: WORKDIR } });
		expect(unquoteLaunch(sandbox)).toMatch(
			/-o '__marimo__\/job_output\.html' --launcher '[^']*marimo-bridge\.py' -- '--day=monday'/,
		);
		expect(sandbox.jobCommands[0]).toContain('uv run --no-sync python -c ');
	});

	it('keeps the export when the provider cannot reattach to a sandbox', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const compute = fakeComputeFrom(sandbox.instance);
		delete compute.connectExisting;

		const run = await runner(sandbox, { liveRuns: true, compute }).execute(await enqueue());

		expect(run.status).toBe('succeeded');
		expect(run.live).toBeUndefined();
		expect(sandbox.jobCommands[0]).toContain('marimo export html');
	});

	it('leaves a run unmarked when live runs are disabled', async () => {
		const queued = await enqueue();
		const sandbox = makeJobSandbox({
			html: '<html/>',
			capture: { events: captureFixture(queued, 'events') },
		});
		Object.defineProperty(sandbox.instance, 'reconnectReference', { value: 'ref-1' });

		const run = await runner(sandbox).execute(queued);
		expect(run.capture).toBeUndefined();
		expect(sandbox.calls.readFile.some((path) => path.endsWith('.ndjson'))).toBe(false);

		expect(run.status).toBe('succeeded');
		expect(run.live).toBeUndefined();
		expect(run.reconnect_reference).toBeUndefined();
		expect(sandbox.jobCommands[0]).toContain('marimo export html');
	});

	it('marks a timeout exit as timed_out', async () => {
		const sandbox = makeJobSandbox({ exitCode: 124, timedOut: true });
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({
			status: 'timed_out',
			exit_code: 124,
			error: { code: 'RUN_TIMED_OUT' },
		});
		expect(sandbox.calls.destroy).toBe(1);
	});

	it('treats a notebook exit 124 as a failure rather than a timeout', async () => {
		const sandbox = makeJobSandbox({ exitCode: 124 });
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({
			status: 'failed',
			exit_code: 124,
			error: { code: 'NOTEBOOK_FAILED' },
		});
	});

	it('fails when the export exits cleanly without producing output', async () => {
		const sandbox = makeJobSandbox({ exitCode: 0 });
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('failed');
		expect(run.error?.code).toBe('NOTEBOOK_FAILED');
	});

	it('fails with a sanitized error when the sandbox cannot be prepared', async () => {
		const { instance, calls } = makeFakeSandbox({ failExec: 'true' });
		const run = await runner({ instance, calls, jobCommands: [] }).execute(await enqueue());
		expect(run.status).toBe('failed');
		expect(run.error).toEqual({
			code: 'SERVICE_UNAVAILABLE',
			message: 'Sandbox compute backend is not available',
		});
		expect(calls.destroy).toBe(1);
		expect(await env.bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
	});

	it('stops before provisioning when the run was cancelled while queued', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		await env.jobRuns.cancel(queued, uid('someone'));
		const run = await runner(sandbox).execute(queued);
		expect(run.status).toBe('cancelled');
		expect(sandbox.calls.exec).toHaveLength(0);
		expect(sandbox.jobCommands).toHaveLength(0);
	});

	it('destroys the sandbox and keeps cancelled when a cancel lands mid-provision', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		// Cancel from inside the reachability check: the sandbox is being prepared
		// but the run has not yet gone `running`.
		const baseExec = sandbox.instance.exec.bind(sandbox.instance);
		sandbox.instance.exec = async (cmd, options) => {
			if (cmd === 'true') await env.jobRuns.cancel(queued, uid('someone'));
			return baseExec(cmd, options);
		};
		const run = await runner(sandbox).execute(queued);
		expect(run.status).toBe('cancelled');
		expect(sandbox.jobCommands).toHaveLength(0);
		expect(sandbox.calls.destroy).toBeGreaterThanOrEqual(1);
	});

	it('fails a run whose notebook was deleted before dispatch', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		await env.notebooks.deleteNotebook(pid, nid, ACTOR);
		const run = await runner(sandbox).execute(queued);
		expect(run.status).toBe('failed');
		expect(run.error?.code).toBe('NOT_FOUND');
		expect(sandbox.calls.exec).toHaveLength(0);
	});

	it('injects the resolved session env before the export runs', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		let seen: JobRun | undefined;
		const run = await runner(sandbox, {
			resolveSessionEnv: async (context) => {
				seen = context.run;
				return {
					vars: { AWS_ACCESS_KEY_ID: 'AKIA' },
					files: [{ path: '/tmp/creds', content: 'x' }],
				};
			},
		}).execute(await enqueue());
		expect(run.status).toBe('succeeded');
		expect(seen?.status).toBe('provisioning');
		expect(sandbox.calls.setEnvVars).toEqual([{ AWS_ACCESS_KEY_ID: 'AKIA' }]);
		expect(sandbox.calls.writeFile).toContainEqual({ path: '/tmp/creds', content: 'x' });
	});
});

describe('JobRunner unhappy paths', () => {
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let pid: ProjectId;
	let nid: NotebookId;
	let job: JobDefinition;

	beforeEach(async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		env = await setupTestEnv();
		const project = await env.projects.createProject({ name: 'p', description: '' }, ACTOR);
		pid = project.id;
		const notebook = await env.notebooks.createNotebook(
			pid,
			{ title: 'nb', description: '', code: 'import marimo' },
			ACTOR,
		);
		nid = notebook.id;
		job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function runner(
		sandbox: JobSandbox,
		overrides: Partial<ConstructorParameters<typeof JobRunner>[0]> = {},
	) {
		return new JobRunner({
			bucket: env.bucket,
			compute: fakeComputeFrom(sandbox.instance),
			notebooks: env.notebooks,
			projects: env.projects,
			jobs: env.jobs,
			runs: env.jobRuns,
			sandbox: { bucket: { name: 'b', endpoint: 'https://s3' }, workdir: WORKDIR },
			...overrides,
		});
	}

	const enqueue = () =>
		env.jobRuns.enqueue({ job, trigger: 'manual', triggeredBy: ACTOR, timeoutSeconds: 900 });

	it('fails with a class-name-only error when the export exec rejects', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const baseExec = sandbox.instance.exec.bind(sandbox.instance);
		sandbox.instance.exec = async (cmd, options) => {
			if (cmd.includes('__MARIMOHUB_JOB_EXIT__')) throw new Error('grpc stream reset: secret=abc');
			return baseExec(cmd, options);
		};
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('failed');
		expect(run.error).toEqual({ code: 'RUN_FAILED', message: 'The run failed (Error)' });
		expect(JSON.stringify(run)).not.toContain('secret=abc');
		expect(sandbox.calls.destroy).toBe(1);
		expect(await env.bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
	});

	it('lands timed_out when the exec RPC itself times out without a marker', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const baseExec = sandbox.instance.exec.bind(sandbox.instance);
		sandbox.instance.exec = async (cmd, options) => {
			if (!cmd.includes('__MARIMOHUB_JOB_EXIT__')) return baseExec(cmd, options);
			return {
				success: false,
				stdout: '',
				stderr: 'command timed out after 900000ms',
				error: { code: 'COMMAND_FAILED' },
			};
		};
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({ status: 'timed_out', error: { code: 'RUN_TIMED_OUT' } });
		expect(run.exit_code).toBeUndefined();
	});

	it('lands timed_out when the exec never returns, once the in-process deadline passes', async () => {
		vi.useFakeTimers();
		try {
			const sandbox = makeJobSandbox({ html: '<html/>' });
			const baseExec = sandbox.instance.exec.bind(sandbox.instance);
			sandbox.instance.exec = (cmd, options) =>
				cmd.includes('__MARIMOHUB_JOB_EXIT__') ? new Promise(() => {}) : baseExec(cmd, options);
			const queued = await env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
			const pending = runner(sandbox).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.seconds(60) + Millis.minutes(3));
			const run = await pending;
			expect(run).toMatchObject({ status: 'timed_out', error: { code: 'RUN_TIMED_OUT' } });
			expect(run.output).toBeUndefined();
			expect(sandbox.calls.destroy).toBe(1);
			expect(await env.bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it('lands timed_out when context loading exceeds the persisted deadline', async () => {
		vi.useFakeTimers();
		try {
			const sandbox = makeJobSandbox({ html: '<html/>' });
			vi.spyOn(env.projects, 'getProject').mockImplementation(() => new Promise(() => {}));
			const queued = await env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
			const pending = runner(sandbox).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.minutes(11) + 1);
			const run = await pending;
			expect(run).toMatchObject({
				status: 'timed_out',
				deadline_at: expect.any(String),
				error: { code: 'RUN_TIMED_OUT' },
			});
			expect(sandbox.calls.exec).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('lands timed_out when provisioning exceeds the persisted deadline', async () => {
		vi.useFakeTimers();
		try {
			const sandbox = makeJobSandbox({ html: '<html/>' });
			const queued = await env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
			const pending = runner(sandbox, {
				provisioner: { prepare: () => new Promise(() => {}) } as never,
			}).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.minutes(11) + 1);
			const run = await pending;
			expect(run).toMatchObject({ status: 'timed_out', error: { code: 'RUN_TIMED_OUT' } });
			expect(sandbox.jobCommands).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('lands timed_out when output persistence exceeds the persisted deadline', async () => {
		vi.useFakeTimers();
		try {
			const sandbox = makeJobSandbox({ html: '<html/>' });
			vi.spyOn(env.jobRuns, 'putOutputs').mockImplementation(() => new Promise(() => {}));
			const queued = await env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
			const pending = runner(sandbox).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.minutes(11) + 1);
			const run = await pending;
			expect(run).toMatchObject({ status: 'timed_out', error: { code: 'RUN_TIMED_OUT' } });
			expect(run.output).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it('destroys a sandbox whose preparation finishes after the run timed out', async () => {
		vi.useFakeTimers();
		try {
			const sandbox = makeJobSandbox({ html: '<html/>' });
			const provisioner = new SandboxProvisioner(fakeComputeFrom(sandbox.instance));
			const prepare = provisioner.prepare.bind(provisioner);
			let completePreparation!: () => void;
			vi.spyOn(provisioner, 'prepare').mockImplementation(async (options) => {
				const prepared = await prepare(options);
				return new Promise<PreparedSandbox>((resolve) => {
					completePreparation = () => resolve(prepared);
				});
			});
			const queued = await env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });
			const pending = runner(sandbox, { provisioner }).execute(queued);
			await vi.advanceTimersByTimeAsync(Millis.minutes(11) + 1);
			expect((await pending).status).toBe('timed_out');
			expect(sandbox.calls.destroy).toBe(0);

			completePreparation();
			await vi.advanceTimersByTimeAsync(0);
			expect(sandbox.calls.destroy).toBe(1);
			expect(sandbox.jobCommands).toHaveLength(0);
			expect((await env.jobRuns.getRun(pid, nid, job.id, queued.run_id)).status).toBe('timed_out');
		} finally {
			vi.useRealTimers();
		}
	});

	it('fails when the captured outputs cannot be persisted', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		vi.spyOn(env.jobRuns, 'putOutputs').mockRejectedValueOnce(new Error('bucket down'));
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({ status: 'failed', error: { code: 'RUN_FAILED' } });
		expect(sandbox.calls.destroy).toBe(1);
	});

	it('still finishes the run when destroying the sandbox throws', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		sandbox.instance.destroy = async () => {
			throw new Error('provider unavailable');
		};
		const onDestroyed = vi.fn();
		const run = await runner(sandbox).execute(await enqueue(), onDestroyed);
		expect(onDestroyed).not.toHaveBeenCalled();
		expect(run.status).toBe('succeeded');
		expect(await env.bucket.head(paths.jobRunMarker(pid, run.run_id))).not.toBeNull();
		expect(
			vi
				.mocked(console.error)
				.mock.calls.some((c) => String(c[0]).includes('job_sandbox_destroy_failed')),
		).toBe(true);
	});

	it('keeps only the tail of oversized logs', async () => {
		const sandbox = makeJobSandbox({
			html: '<html/>',
			stdout: 'x'.repeat(MAX_RUN_LOG_BYTES + 5000),
		});
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('succeeded');
		const logs = (await env.jobRuns.readLogs(run))!;
		expect(logs.startsWith('[… ')).toBe(true);
		expect(new TextEncoder().encode(logs).byteLength).toBeLessThanOrEqual(MAX_RUN_LOG_BYTES + 64);
		expect(run.output?.logs_bytes).toBeLessThanOrEqual(MAX_RUN_LOG_BYTES + 64);
	});

	it('does not persist marimo session state without a restore API', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const { instance } = makeFakeSandbox({
			files: {
				[OUTPUT]: '<html/>',
				[`${WORKDIR}/__marimo__/session/notebook.py.json`]: '{"cells":[]}',
			},
		});
		sandbox.instance.readFile = instance.readFile;
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.output).toMatchObject({ html_bytes: 7 });
		expect(run.output).not.toHaveProperty('session_bytes');
		expect(
			await env.bucket.head(
				`${paths.project(pid).notebook(nid).job(job.id).run(run.run_id).base}session.json`,
			),
		).toBeNull();
	});

	it('omits an export past the artifact cap instead of buffering it', async () => {
		const sandbox = makeJobSandbox({ html: '<html>huge</html>' });
		sandbox.instance.listFiles = async (path) =>
			path === `${WORKDIR}/__marimo__`
				? {
						success: true,
						files: [
							{
								name: 'job_output.html',
								absolutePath: OUTPUT,
								relativePath: '__marimo__/job_output.html',
								type: 'file',
								size: MAX_ARTIFACT_BYTES + 1,
							},
						],
					}
				: { success: true, files: [] };
		const run = await runner(sandbox).execute(await enqueue());
		expect(run).toMatchObject({ status: 'failed', error: { code: 'NOTEBOOK_FAILED' } });
		expect(run.error?.message).toContain('without producing output');
		expect(sandbox.calls.readFile).not.toContain(OUTPUT);
	});

	it('fails closed when the credential env cannot be resolved', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const run = await runner(sandbox, {
			resolveSessionEnv: async () => {
				throw new Error('integration render failed: password=hunter2');
			},
		}).execute(await enqueue());
		expect(run.status).toBe('failed');
		expect(run.error).toEqual({
			code: 'SERVICE_UNAVAILABLE',
			message: 'Failed to start sandbox while resolving credentials',
		});
		expect(sandbox.jobCommands).toHaveLength(0);
		expect(sandbox.calls.destroy).toBeGreaterThanOrEqual(1);
	});

	it('keeps a cancel that lands while the export is running', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		const baseExec = sandbox.instance.exec.bind(sandbox.instance);
		sandbox.instance.exec = async (cmd, options) => {
			if (cmd.includes('__MARIMOHUB_JOB_EXIT__')) await env.jobRuns.cancel(queued, uid('someone'));
			return baseExec(cmd, options);
		};
		const run = await runner(sandbox).execute(queued);
		expect(run.status).toBe('cancelled');
		expect(run.cancelled_by).toBe('someone');
		// The captured output is still stored for inspection; the record stays cancelled.
		expect(await env.jobRuns.readHtml(run)).toBe('<html/>');
		expect(sandbox.calls.destroy).toBe(1);
	});

	it('fails a git-synced notebook that has not been synced yet', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const detail = await env.notebooks.getNotebook(pid, nid);
		vi.spyOn(env.notebooks, 'getNotebook').mockResolvedValue({
			...detail,
			source: {
				schema_version: 1,
				type: 'git',
				provider: 'github',
				repo: 'org/repo',
				branch: 'main',
				root_path: '',
				entry_notebook: 'app.py',
				sync_mode: 'push',
				current_version_id: null,
				commit: null,
				last_synced_at: null,
			},
		});
		const run = await runner(sandbox).execute(await enqueue());
		expect(run.status).toBe('failed');
		expect(run.error?.message).toContain('has not been synced');
		expect(sandbox.jobCommands).toHaveLength(0);
	});

	it('fails when the job definition was deleted before dispatch', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		await env.jobs.finishDelete(pid, nid, job.id);
		// The delete wiped the run record too; the runner reports the missing run.
		await expect(runner(sandbox).execute(queued)).rejects.toThrow('not found');
		expect(sandbox.calls.exec).toHaveLength(0);
	});

	it('fails when the project is soft-deleted', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const queued = await enqueue();
		await env.projects.deleteProject(pid, ACTOR);
		const run = await runner(sandbox).execute(queued);
		expect(run).toMatchObject({ status: 'failed', error: { code: 'NOT_FOUND' } });
	});

	it('fails a queued run before allocation if its scheduling policy is no longer available', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const compute = fakeComputeFrom(sandbox.instance);
		const create = vi.spyOn(compute, 'create');
		await env.projects.updateProject(
			pid,
			{ scheduling_metadata: { labels: { queue: 'removed' } } },
			ACTOR,
		);
		const queued = await enqueue();
		const run = await runner(sandbox, { compute }).execute(queued);
		expect(run).toMatchObject({ status: 'failed', error: { code: 'BAD_REQUEST' } });
		expect(run.sandbox_id).toBeUndefined();
		expect(run.scheduling_metadata).toBeUndefined();
		expect(create).not.toHaveBeenCalled();
		expect(sandbox.calls.exec).toHaveLength(0);
	});

	it('records the scheduling metadata sent to the job sandbox', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const compute = Object.assign(fakeComputeFrom(sandbox.instance), {
			validateSchedulingMetadata: vi.fn(),
		});
		await env.projects.updateProject(
			pid,
			{ scheduling_metadata: { labels: { queue: 'batch' }, annotations: { team: 'science' } } },
			ACTOR,
		);
		await env.notebooks.updateNotebook(
			pid,
			nid,
			{ scheduling_metadata: { labels: { queue: 'fast' } } },
			ACTOR,
		);
		const run = await runner(sandbox, { compute }).execute(await enqueue());
		const effective = { labels: { queue: 'fast' }, annotations: { team: 'science' } };
		expect(compute.validateSchedulingMetadata).toHaveBeenCalledWith(effective);
		expect(compute.lastCreateOptions?.schedulingMetadata).toEqual(effective);
		expect(run.scheduling_metadata).toEqual(effective);
	});

	it('applies the notebook’s compute profile only when editors may override', async () => {
		await env.notebooks.updateNotebook(pid, nid, { compute_profile: 'large' }, ACTOR);
		const profiles = [
			{ name: 'small', resources: { cpu: 1 } },
			{ name: 'large', resources: { cpu: 4 } },
		];
		const locked = makeJobSandbox({ html: '<html/>' });
		const lockedCompute = fakeComputeFrom(locked.instance);
		await runner(locked, {
			compute: lockedCompute,
			sandbox: {
				bucket: { name: 'b' },
				workdir: WORKDIR,
				computeProfiles: profiles,
				computeProfileOverride: 'none',
			},
		}).execute(await enqueue());
		expect(lockedCompute.lastCreateOptions?.resources).toEqual({ cpu: 1 });
		expect(lockedCompute.lastCreateOptions?.computeProfile).toBe('small');

		const open = makeJobSandbox({ html: '<html/>' });
		const openCompute = fakeComputeFrom(open.instance);
		const openRun = await runner(open, {
			compute: openCompute,
			sandbox: {
				bucket: { name: 'b' },
				workdir: WORKDIR,
				images: ['ghcr.io/org/default:1', 'ghcr.io/org/gpu:1'],
				computeProfiles: profiles,
				computeProfileOverride: 'editors',
			},
		}).execute(await enqueue());
		expect(openCompute.lastCreateOptions?.resources).toEqual({ cpu: 4 });
		expect(openCompute.lastCreateOptions?.computeProfile).toBe('large');
		// The applied image and profile are recorded on the run, as on a session.
		expect(openRun).toMatchObject({
			image: 'ghcr.io/org/default:1',
			compute_profile: 'large',
			compute_resources: { cpu: 4 },
		});

		// A profile the operator removed falls back to the default and is logged.
		await env.notebooks.updateNotebook(pid, nid, { compute_profile: 'gone' }, ACTOR);
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const fallback = makeJobSandbox({ html: '<html/>' });
		const fallbackCompute = fakeComputeFrom(fallback.instance);
		await runner(fallback, {
			compute: fallbackCompute,
			sandbox: {
				bucket: { name: 'b' },
				workdir: WORKDIR,
				computeProfiles: profiles,
				computeProfileOverride: 'editors',
			},
		}).execute(await enqueue());
		expect(fallbackCompute.lastCreateOptions?.resources).toEqual({ cpu: 1 });
		expect(fallbackCompute.lastCreateOptions?.computeProfile).toBe('small');
		const line = logSpy.mock.calls.find((c) =>
			String(c[0]).includes('stored_config_fallback'),
		)?.[0] as string;
		expect(JSON.parse(line)).toMatchObject({
			level: 'warn',
			config: 'compute_profile',
			reason: 'selection_unavailable',
			recovered: true,
		});
		expect(line).not.toContain('gone');
	});
});

describe('JobRunner provenance', () => {
	let env: Awaited<ReturnType<typeof setupTestEnv>>;
	let pid: ProjectId;
	let nid: NotebookId;
	let job: JobDefinition;

	beforeEach(async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		env = await setupTestEnv();
		const project = await env.projects.createProject({ name: 'p', description: '' }, ACTOR);
		pid = project.id;
		const notebook = await env.notebooks.createNotebook(
			pid,
			{ title: 'nb', description: '', code: 'import marimo' },
			ACTOR,
		);
		nid = notebook.id;
		job = await env.jobs.createJob(pid, nid, { name: 'nightly' }, ACTOR);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const enqueue = () => env.jobRuns.enqueue({ job, trigger: 'manual', timeoutSeconds: 60 });

	it('boots the notebook’s stored base image and records it', async () => {
		await env.notebooks.updateNotebook(
			pid,
			nid,
			{ base_image: 'ghcr.io/org/gpu:1', app_base_image: 'ghcr.io/org/default:1' },
			ACTOR,
		);
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const compute = fakeComputeFrom(sandbox.instance);
		const run = await new JobRunner({
			bucket: env.bucket,
			compute,
			notebooks: env.notebooks,
			projects: env.projects,
			jobs: env.jobs,
			runs: env.jobRuns,
			sandbox: {
				bucket: { name: 'b' },
				workdir: WORKDIR,
				images: ['ghcr.io/org/default:1', 'ghcr.io/org/gpu:1'],
			},
		}).execute(await enqueue());
		expect(compute.lastCreateOptions?.image).toBe('ghcr.io/org/gpu:1');
		expect(run.image).toBe('ghcr.io/org/gpu:1');
	});

	it('falls back to the default image when the stored one is no longer offered, and logs it', async () => {
		await env.notebooks.updateNotebook(pid, nid, { base_image: 'ghcr.io/org/retired:1' }, ACTOR);
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const compute = fakeComputeFrom(sandbox.instance);
		const run = await new JobRunner({
			bucket: env.bucket,
			compute,
			notebooks: env.notebooks,
			projects: env.projects,
			jobs: env.jobs,
			runs: env.jobRuns,
			sandbox: { bucket: { name: 'b' }, workdir: WORKDIR, images: ['ghcr.io/org/default:1'] },
		}).execute(await enqueue());
		expect(compute.lastCreateOptions?.image).toBe('ghcr.io/org/default:1');
		expect(run.image).toBe('ghcr.io/org/default:1');
		const line = vi
			.mocked(console.log)
			.mock.calls.find((c) => String(c[0]).includes('stored_config_fallback'))?.[0] as string;
		expect(JSON.parse(line)).toMatchObject({
			level: 'warn',
			config: 'base_image',
			reason: 'selection_unavailable',
			recovered: true,
		});
		expect(line).not.toContain('ghcr.io/org/retired:1');
	});

	it('records the default profile name when the notebook stores none', async () => {
		const sandbox = makeJobSandbox({ html: '<html/>' });
		const run = await new JobRunner({
			bucket: env.bucket,
			compute: fakeComputeFrom(sandbox.instance),
			notebooks: env.notebooks,
			projects: env.projects,
			jobs: env.jobs,
			runs: env.jobRuns,
			sandbox: {
				bucket: { name: 'b' },
				workdir: WORKDIR,
				computeProfile: 'standard',
				resources: { cpu: 2, memoryBytes: 1024 },
			},
		}).execute(await enqueue());
		expect(run).toMatchObject({
			compute_profile: 'standard',
			compute_resources: { cpu: 2, memory_bytes: 1024 },
		});
		expect(run.image).toBeUndefined();
	});
});

describe('jobShellCommand', () => {
	it('bounds the command, echoes the exit status, and quotes parameters', async () => {
		const command = await jobShellCommand(
			makeFakeSandbox().instance,
			'/w',
			'uv run marimo export html',
			{ timeout_seconds: 30, parameters: { k: 'v w' } },
		);
		expect(command).toContain("cd '/w'");
		expect(command).toContain("rm -f '__marimo__/job_output.html'");
		expect(command).toContain('timeout -k 30 30 "$@"');
		expect(command.replaceAll("'\\''", "'")).toContain("uv run marimo export html -- '--k=v w'");
		expect(command).toContain("'__marimo__/.job_exit_status'");
		expect(command).toContain('case "$status" in 124|137) outcome=timeout');
		expect(command).toMatch(/printf '\\n__MARIMOHUB_JOB_EXIT__ %s %s\\n' "\$status" "\$outcome"$/);
		expect(parseExitCode('x\n__MARIMOHUB_JOB_EXIT__ 3 exit\n')).toBe(3);
		expect(parseExitCode('__MARIMOHUB_JOB_EXIT__ 9 exit\nreal output')).toBeUndefined();
		expect(parseExitCode('__MARIMOHUB_JOB_EXIT__ 9 exit\n__MARIMOHUB_JOB_EXIT__ 3 timeout\n')).toBe(
			3,
		);
		expect(parseExitCode('no marker')).toBeUndefined();
	});
});

describe('classifyExport', () => {
	const ok: ExecResult = { success: true, stdout: '', stderr: '' };
	const failed = (stderr = ''): ExecResult => ({
		success: false,
		stdout: '',
		stderr,
		error: { code: 'COMMAND_FAILED' },
	});

	it('succeeds only with a zero status and an output file', () => {
		expect(classifyExport({ result: ok, exitCode: 0, hasHtml: true, timeoutSeconds: 60 })).toEqual({
			event: 'succeed',
		});
		expect(
			classifyExport({ result: ok, exitCode: 0, hasHtml: false, timeoutSeconds: 60 }),
		).toMatchObject({ event: 'fail', error: { code: 'NOTEBOOK_FAILED' } });
	});

	it('uses the timeout outcome or an exec-level timeout', () => {
		expect(
			classifyExport({
				result: ok,
				exitCode: 124,
				timedOut: true,
				hasHtml: false,
				timeoutSeconds: 60,
			}),
		).toEqual({
			event: 'timeout',
			error: { code: 'RUN_TIMED_OUT', message: 'The run exceeded its 60s timeout' },
		});
		expect(
			classifyExport({
				result: failed('command timed out after 60000ms'),
				exitCode: undefined,
				hasHtml: false,
				timeoutSeconds: 60,
			}).event,
		).toBe('timeout');
	});

	it('does not infer a timeout from exit status 124 alone', () => {
		expect(
			classifyExport({ result: ok, exitCode: 124, hasHtml: false, timeoutSeconds: 60 }),
		).toMatchObject({ event: 'fail', error: { code: 'NOTEBOOK_FAILED' } });
	});

	it('distinguishes a cell failure, a missing export, and an exec failure', () => {
		const cells = classifyExport({ result: ok, exitCode: 1, hasHtml: true, timeoutSeconds: 60 });
		expect(cells.error).toMatchObject({ code: 'NOTEBOOK_FAILED' });
		expect(cells.error?.message).toContain('One or more cells failed');
		const missing = classifyExport({ result: ok, exitCode: 2, hasHtml: false, timeoutSeconds: 60 });
		expect(missing.error?.message).toContain('without producing output');
		expect(
			classifyExport({ result: failed(), exitCode: undefined, hasHtml: false, timeoutSeconds: 60 }),
		).toEqual({
			event: 'fail',
			error: { code: 'RUN_FAILED', message: 'The run command failed (COMMAND_FAILED)' },
		});
		expect(
			classifyExport({ result: ok, exitCode: undefined, hasHtml: true, timeoutSeconds: 60 }).error
				?.message,
		).toContain('no exit status');
	});
});
