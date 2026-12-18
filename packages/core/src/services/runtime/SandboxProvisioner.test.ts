import { LocalSourceSchema } from '../../schema';
import { SessionRetirer } from './SessionRetirer';
import { SessionService } from './SessionService';
import { RuntimeCaptureClient } from './runtimeCapture';
import type { Bucket } from '../../ports/bucket';
import type { NotebookId, ProjectId } from '../../ids';
import { WORKSPACE_LIMITS } from '../../integrations/remoteWorkspace';
import { describe, it, expect, vi } from 'vitest';
import { ByteBudget } from './byteBudget';
import { Millis } from '../../duration';
import {
	createNotebookId,
	createProjectId,
	createSandboxId,
	createVersionId,
	UserId,
} from '../../ids';
import {
	RuntimeCaptureSetupError,
	SessionPersistenceRequiredError,
	UnavailableError,
} from '../../errors';
import { paths } from '../../paths';
import { readFileFailure } from '../../ports/sandbox';
import { expectFileResult } from '../../testing/resultAssertions';
import {
	ACTOR,
	EXPOSED_URL,
	fakeComputeFrom,
	makeFakeSandbox,
	makeFsSandbox,
	makeLocalSource,
	MemoryBucket,
	setupTestEnv,
	TEST_KERNEL_AUTH_TOKEN,
} from '../../testing';
import type {
	ExecResult,
	FilesystemSnapshots,
	SandboxInstance,
	SandboxProvider,
} from '../../ports/sandbox';
import type { NotebookService } from '../content/NotebookService';
import { SandboxProvisioner } from './SandboxProvisioner';
import type { BucketConfig, ProvisionOptions, WorkspaceLoadStrategies } from './SandboxProvisioner';
import { EMPTY_PYPROJECT } from './marimoLaunch';
import * as marimoLaunch from './marimoLaunch';
import { KERNEL_AUTH_TOKEN_FILE } from './kernelAuth';
import { sandboxContextPath } from './sandboxContext';
import { captureWorkspace } from './sandboxFiles';

async function retireSandbox(
	provisioner: SandboxProvisioner,
	sandbox: SandboxInstance,
	notebooks: NotebookService,
	bucket: Bucket,
	projectId: ProjectId,
	notebookId: NotebookId,
	actor: UserId,
	persistWorkspace: 'source' | 'workspace',
	workdir = '/workspace',
	opts?: {
		persistEdits?: boolean;
		computeProfile?: string;
		computeResources?: { cpu?: number; memory_bytes?: number };
	},
) {
	const sessions = new SessionService(bucket);
	const session = await sessions.createSession({
		project_id: projectId,
		notebook_id: notebookId,
		user_id: actor,
		sandbox_id: createSandboxId(),
		ephemeral: opts?.persistEdits === false,
		compute_profile: opts?.computeProfile,
		compute_resources: opts?.computeResources,
	});
	if (!session.ephemeral)
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
	const prepare = vi
		.spyOn(RuntimeCaptureClient.prototype, 'prepare')
		.mockResolvedValue({ token: crypto.randomUUID(), directory: workdir });
	const resume = vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
	const commit = vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
	try {
		await new SessionRetirer({
			sessions,
			notebooks,
			bucket,
			compute: (provisioner as unknown as { provider: SandboxProvider }).provider,
			persistWorkspace,
			workdir,
		}).retire(session, { thumbnail: 'skip' });
	} finally {
		prepare.mockRestore();
		resume.mockRestore();
		commit.mockRestore();
	}
}

const MOUNT_PATH = '/workspace';

const bucketConfig: BucketConfig = {
	name: 'test-bucket',
	endpoint: 'https://r2.example',
};

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * A fake provider that ALSO implements the optional `FilesystemSnapshots`
 * capability, recording restore-creates, captures, and snapshot deletes so the
 * snapshot-on-teardown / restore-on-provision paths can be asserted.
 */
function makeSnapshotCompute(
	instance: SandboxInstance,
	opts: { captureId?: string; failCapture?: boolean } = {},
): SandboxProvider &
	FilesystemSnapshots & {
		createdFrom: { id: string; snapshotId: string }[];
		deleted: string[];
	} {
	const createdFrom: { id: string; snapshotId: string }[] = [];
	const deleted: string[] = [];
	return {
		filesystemSnapshotsEnabled: true,
		create: () => instance,
		proxy: async () => null,
		createFromSnapshot(id, snapshotId) {
			createdFrom.push({ id, snapshotId });
			return instance;
		},
		async captureSnapshot() {
			if (opts.failCapture) throw new Error('snapshot api down');
			return { snapshotId: opts.captureId ?? 'snap_new', sizeBytes: 123 };
		},
		async deleteSnapshot(snapshotId) {
			deleted.push(snapshotId);
		},
		createdFrom,
		deleted,
	};
}

describe('SandboxProvisioner', () => {
	const projectId = createProjectId();
	const notebookId = createNotebookId();
	const sandboxId = createSandboxId();

	const startupOptions: ProvisionOptions = {
		sandboxId,
		projectId,
		notebookId,
		hostname: 'localhost',
		bucket: bucketConfig,
	};

	function stubStartupExec(instance: SandboxInstance, result: ExecResult | Promise<ExecResult>) {
		const exec = instance.exec.bind(instance);
		instance.exec = async (command, options) =>
			command.includes('sh -e ') ? result : exec(command, options);
	}

	it('injects validated Git identity into a reused edit sandbox', async () => {
		const { instance, calls } = makeFakeSandbox();
		const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
		await provisioner.provision({
			...startupOptions,
			existingSandbox: instance,
			gitIdentity: { name: 'Ada', email: 'ada@example.com' },
		});
		await provisioner.provision({
			...startupOptions,
			existingSandbox: instance,
			gitIdentity: { name: 'Grace', email: 'grace@example.com' },
		});
		expect(calls.setEnvVars.at(-1)).toMatchObject({
			GIT_AUTHOR_NAME: 'Grace',
			GIT_AUTHOR_EMAIL: 'grace@example.com',
			GIT_COMMITTER_NAME: 'Grace',
			GIT_COMMITTER_EMAIL: 'grace@example.com',
		});
		expect(
			calls.writeFiles
				.flat()
				.some(
					(file) => typeof file.content === 'string' && file.content.includes('ada@example.com'),
				),
		).toBe(false);
	});

	it.each(['app', 'job'] as const)('does not inject Git identity for %s', async (launchMode) => {
		const { instance, calls } = makeFakeSandbox();
		await new SandboxProvisioner(fakeComputeFrom(instance)).prepare({
			...startupOptions,
			launchMode,
			bucketHandle: new MemoryBucket(),
			workspaceLoadMode: 'copy-only',
			gitIdentity: { name: 'Ada', email: 'ada@example.com' },
		});
		expect(calls.setEnvVars.some((vars) => 'GIT_AUTHOR_NAME' in vars)).toBe(false);
	});

	it.each([
		{ name: '', email: 'ada@example.com' },
		{ name: 'Ada\nOther', email: 'ada@example.com' },
		{ name: 'Ada', email: 'ada@example.com\n' },
		{ name: 'Ada <admin>', email: 'ada@example.com' },
		{ name: 'Ada', email: '' },
		{ name: 'Ada', email: 'proxy-user' },
	])('starts without an unusable Git identity: %j', async (gitIdentity) => {
		const { instance, calls } = makeFakeSandbox();
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await new SandboxProvisioner(fakeComputeFrom(instance)).prepare({
				...startupOptions,
				bucketHandle: new MemoryBucket(),
				workspaceLoadMode: 'copy-only',
				gitIdentity,
			});
			expect(calls.setEnvVars.some((vars) => 'GIT_AUTHOR_NAME' in vars)).toBe(false);
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('sandbox_git_identity_skipped'));
		} finally {
			warn.mockRestore();
		}
	});

	it('boots before preparation and preserves cold adapter diagnostics', async () => {
		const { instance, calls } = makeFakeSandbox();
		const ready = deferred<void>();
		instance.ready = vi.fn(() => ready.promise);
		const drain = vi.fn(() => ({ create: 12 }));
		instance.drainTimings = drain;
		instance.drainCounters = vi.fn(() => ({ exec_calls: 2 }));
		const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
		const bootedSandbox = provisioner.boot(startupOptions);
		expect(instance.ready).toHaveBeenCalledOnce();
		expect(drain).not.toHaveBeenCalled();
		expect(calls.writeFiles).toEqual([]);
		ready.resolve();
		await bootedSandbox.ready;
		expect(drain).toHaveBeenCalledOnce();
		const result = await provisioner.provision({ ...startupOptions, bootedSandbox });
		expect(instance.ready).toHaveBeenCalledOnce();
		expect(instance.drainCounters).toHaveBeenCalledOnce();
		expect(result.counters.exec_calls).toBe(2);
		expect(result.timings).toMatchObject({
			reachable_create: 12,
			boot_overlap: expect.any(Number),
		});
		expect(calls.destroy).toBe(0);
	});

	it.each(['boot', 'setup'] as const)(
		'reclaims an externally booted sandbox on %s failure when requested',
		async (phase) => {
			const { instance, calls } = makeFakeSandbox();
			instance.ready = async () => {
				if (phase === 'boot') throw new Error('boot failed');
			};
			if (phase === 'setup')
				vi.spyOn(instance, 'exec').mockRejectedValue(new Error('setup failed'));
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bootedSandbox = provisioner.boot(startupOptions);
			const marker = vi.fn();
			await expect(
				provisioner.provision({
					...startupOptions,
					bootedSandbox,
					destroyOnFailure: true,
					onSandboxDestroyed: marker,
				}),
			).rejects.toThrow();
			expect(calls.destroy).toBe(1);
			expect(marker).toHaveBeenCalledOnce();
		},
	);

	it.each([0, 1024])(
		'consumes claim-time prefetch once with a %i byte budget',
		async (capacity) => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.workspaceFile('notebook.py'), 'print(1)');
			const list = vi.spyOn(bucketHandle, 'list');
			const get = vi.spyOn(bucketHandle, 'get');
			const budget = new ByteBudget(capacity);
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance), undefined, {
				prefetchBudget: budget,
			});
			const options: ProvisionOptions = {
				...startupOptions,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
			};
			const workspacePrefetch = provisioner.prefetchWorkspace(instance, options);
			await vi.waitFor(() => expect(list).toHaveBeenCalled());
			if (capacity > 0) await vi.waitFor(() => expect(get).toHaveBeenCalled());
			else expect(get).not.toHaveBeenCalled();
			expect(calls.writeFiles).toEqual([]);
			await provisioner.provision({ ...options, existingSandbox: instance, workspacePrefetch });
			expect(list).toHaveBeenCalledOnce();
			expect(get).toHaveBeenCalledOnce();
			expect(budget.available).toBe(capacity);
			expect(calls.writeFiles.flat()).toContainEqual({
				path: '/workspace/notebook.py',
				content: new TextEncoder().encode('print(1)'),
			});
		},
	);

	it('cancels unused prefetch without writes and returns its byte reservation', async () => {
		const { instance, calls } = makeFakeSandbox();
		const bucketHandle = new MemoryBucket();
		await bucketHandle.put(
			paths.project(projectId).notebook(notebookId).workspaceFile('notebook.py'),
			'print(1)',
		);
		const budget = new ByteBudget(1024);
		const provisioner = new SandboxProvisioner(fakeComputeFrom(instance), undefined, {
			prefetchBudget: budget,
		});
		const prefetch = provisioner.prefetchWorkspace(instance, {
			...startupOptions,
			bucketHandle,
			workspaceLoadMode: 'copy-only',
		});
		await vi.waitFor(() => expect(budget.available).toBeLessThan(1024));
		await prefetch.cancel();
		expect(budget.available).toBe(1024);
		expect(calls.writeFiles).toEqual([]);
	});

	it.each(['objects', 'archive'] as const)(
		'cancels %s prefetch during a storage read without leaking bytes or writing files',
		async (source) => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			const key =
				source === 'archive'
					? nb.version(createVersionId()).workspaceArchive
					: nb.workspaceFile('notebook.py');
			await bucketHandle.put(key, 'prefetched bytes');
			const readStarted = deferred<void>();
			const finishRead = deferred<void>();
			const get = bucketHandle.get.bind(bucketHandle);
			vi.spyOn(bucketHandle, 'get').mockImplementation(async (requested) => {
				const object = await get(requested);
				if (requested !== key || !object) return object;
				return {
					...object,
					bytes: async () => {
						readStarted.resolve();
						await finishRead.promise;
						return object.bytes();
					},
				};
			});
			const budget = new ByteBudget(1024);
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance), undefined, {
				prefetchBudget: budget,
			});
			const prefetch = provisioner.prefetchWorkspace(instance, {
				...startupOptions,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspaceArchive: source === 'archive' ? key : undefined,
			});
			await readStarted.promise;
			let cancelled = false;
			const cancellation = prefetch.cancel().then(() => {
				cancelled = true;
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(cancelled).toBe(false);
				expect(budget.available).toBeLessThan(1024);
				expect(calls.writeFiles).toEqual([]);
			} finally {
				finishRead.resolve();
			}
			await cancellation;
			expect(budget.available).toBe(1024);
			expect(calls.writeFiles).toEqual([]);
			expect(calls.exec).toEqual([]);
			expect(calls.setEnvVars).toEqual([]);
		},
	);

	it('propagates an early prefetch read failure without listing again', async () => {
		const { instance, calls } = makeFakeSandbox();
		const bucketHandle = new MemoryBucket();
		const failedRead = new Error('workspace storage unavailable');
		const list = vi.spyOn(bucketHandle, 'list').mockRejectedValue(failedRead);
		const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
		const options: ProvisionOptions = {
			...startupOptions,
			bucketHandle,
			workspaceLoadMode: 'copy-only',
		};
		const workspacePrefetch = provisioner.prefetchWorkspace(instance, options);
		await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
		await expect(
			provisioner.provision({
				...options,
				existingSandbox: instance,
				workspacePrefetch,
				destroyOnFailure: true,
			}),
		).rejects.toMatchObject({
			cause: failedRead,
			message: expect.stringContaining('restoring the notebook workspace'),
		});
		expect(list).toHaveBeenCalledOnce();
		expect(calls.startProcess).toEqual([]);
		expect(calls.destroy).toBe(1);
	});

	it('maps integration descriptors into the local process filesystem', async () => {
		const { instance, calls } = makeFakeSandbox();
		instance.resolveProcessPath = (path) => `/local${path}`;
		const dir = '/tmp/marimohub-integrations';
		const descriptor = `${dir}/personal-oauth/iceberg_rest/private.json`;
		await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			...startupOptions,
			sessionEnv: {
				vars: {
					MARIMOHUB_INTEGRATIONS_DIR: dir,
					MARIMOHUB_ICEBERG_REST_PRIVATE_PERSONAL_OAUTH: descriptor,
				},
				files: [{ path: descriptor, content: '{}' }],
			},
		});
		expect(calls.setEnvVars).toContainEqual(
			expect.objectContaining({
				MARIMOHUB_INTEGRATIONS_DIR: `/local${dir}`,
				MARIMOHUB_ICEBERG_REST_PRIVATE_PERSONAL_OAUTH: `/local${descriptor}`,
			}),
		);
	});

	it('injects mapped presentation configuration before launching an app', async () => {
		const { instance, calls } = makeFakeSandbox();
		instance.resolveProcessPath = (path) => `/local${path}`;
		const css = '/tmp/marimohub-integrations/presentation/theme.css';
		const head = '/tmp/marimohub-integrations/presentation/head.html';
		const start = instance.startProcess.bind(instance);
		instance.startProcess = async (...args) => {
			expect(calls.setEnvVars).toContainEqual(
				expect.objectContaining({
					XDG_CONFIG_HOME: '/local/tmp/marimohub-config',
					_MARIMO_APP_OVERLOAD_HTML_HEAD_FILE: `/local${head}`,
				}),
			);
			expect(calls.writeFiles.flat()).toContainEqual({
				path: '/tmp/marimohub-config/marimo/marimo.toml',
				content: expect.stringContaining(`/local${css}`),
			});
			return start(...args);
		};
		await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			...startupOptions,
			launchMode: 'app',
			sessionEnv: {
				marimoPresentation: { cssFiles: [css], htmlHeadFile: head },
				files: [
					{ path: css, content: 'body {}' },
					{ path: head, content: '<meta name="team">' },
				],
			},
		});
		expect(calls.startProcess).toHaveLength(1);
	});

	it.each(
		[false, true].flatMap((restore) =>
			['asset write', 'config write', 'environment', 'path resolution', 'malformed config'].map(
				(failure) => ({ restore, failure }),
			),
		),
	)('fails closed on $failure (snapshot restore: $restore)', async ({ restore, failure }) => {
		const { instance, calls } = makeFakeSandbox();
		const css = '/tmp/marimohub-integrations/presentation/theme.css';
		const head = '/tmp/marimohub-integrations/presentation/head.html';
		const config = '/tmp/marimohub-config/marimo/marimo.toml';
		const privateDetail = 'PRIVATE_PRESENTATION_VALUE';
		const writeFiles = instance.writeFiles.bind(instance);
		instance.writeFiles = async (files) => {
			const target =
				failure === 'asset write' ? css : failure === 'config write' ? config : undefined;
			if (target && files.some((file) => file.path === target)) {
				await writeFiles(files.filter((file) => file.path !== target));
				throw new Error(privateDetail);
			}
			return writeFiles(files);
		};
		const setEnv = instance.setEnvVars.bind(instance);
		instance.setEnvVars = async (vars, options) => {
			if (failure === 'environment' && vars._MARIMO_APP_OVERLOAD_HTML_HEAD_FILE)
				throw new Error(privateDetail);
			return setEnv(vars, options);
		};
		if (failure === 'path resolution')
			instance.resolveProcessPath = () => {
				throw new Error(privateDetail);
			};
		const provision = new SandboxProvisioner(
			restore ? makeSnapshotCompute(instance) : fakeComputeFrom(instance),
		).provision({
			...startupOptions,
			launchMode: 'app',
			...(restore ? { restoreFilesystemSnapshotId: 'snapshot' } : {}),
			sessionEnv: {
				marimoPresentation: { cssFiles: [css], htmlHeadFile: head },
				files: [
					{ path: css, content: 'body {}' },
					{ path: head, content: '<meta name="team">' },
					...(failure === 'malformed config'
						? [{ path: config, content: `[ai]\napi_key = "${privateDetail}` }]
						: []),
				],
			},
		});
		await expect(provision, failure).rejects.toBeInstanceOf(UnavailableError);
		await expect(provision, failure).rejects.not.toThrow(privateDetail);
		expect(calls.startProcess, failure).toEqual([]);
		expect(calls.destroy, failure).toBe(1);
	});

	it.each([false, true])(
		'runs current startup hooks after injection (snapshot restore: %s)',
		async (restore) => {
			const { instance, calls } = makeFakeSandbox();
			const scriptPath = '/tmp/marimohub-integrations/startup/bootstrap.sh';
			const originalExec = instance.exec.bind(instance);
			instance.exec = async (command, options) => {
				if (command.includes(`sh -e '${scriptPath}'`)) {
					expect(calls.writeFiles.flat()).toContainEqual({
						path: scriptPath,
						content: 'echo current',
					});
					expect(calls.setEnvVars).toContainEqual(
						expect.objectContaining({ BOOTSTRAP_VALUE: 'injected' }),
					);
					expect(options?.timeout).toBeGreaterThan(0);
					expect(options?.timeout).toBeLessThanOrEqual(5000);
				}
				return originalExec(command, options);
			};
			await new SandboxProvisioner(
				restore ? makeSnapshotCompute(instance) : fakeComputeFrom(instance),
			).provision({
				...startupOptions,
				...(restore ? { restoreFilesystemSnapshotId: 'snapshot' } : {}),
				startupTimeoutMs: Millis.seconds(5),
				sessionEnv: {
					files: [{ path: scriptPath, content: 'echo current' }],
					vars: { BOOTSTRAP_VALUE: 'injected' },
					startupScripts: [scriptPath],
				},
			});
			expect(
				calls.exec.filter((command) => command.includes(`sh -e '${scriptPath}'`)),
			).toHaveLength(1);
			expect(calls.startProcess).toHaveLength(1);
		},
	);

	it('does not run stale scripts from a snapshot when no current hook selects them', async () => {
		const { instance, calls } = makeFakeSandbox({
			files: {
				'/tmp/marimohub-integrations/startup/disabled.sh': 'echo stale',
			},
		});
		await new SandboxProvisioner(makeSnapshotCompute(instance)).provision({
			...startupOptions,
			restoreFilesystemSnapshotId: 'snapshot',
		});
		expect(calls.exec.some((command) => command.includes('sh -e'))).toBe(false);
	});

	it('destroys the sandbox without launching when a startup script fails', async () => {
		const { instance, calls } = makeFakeSandbox();
		stubStartupExec(instance, {
			success: false,
			error: { code: 'COMMAND_FAILED' as const },
			stdout: '',
			stderr: '__MARIMOHUB_SETUP__ step startup_script_1 1000000000\nsecret output',
		});
		await expect(
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...startupOptions,
				sessionEnv: { startupScripts: ['/tmp/setup.sh'] },
			}),
		).rejects.toThrow(/Startup script 1 failed/);
		expect(calls.startProcess).toEqual([]);
		expect(calls.destroy).toBe(1);
	});

	it('times out a hanging startup hook even for a strategy with no dependency setup', async () => {
		vi.useFakeTimers();
		const pending = deferred<ExecResult>();
		try {
			const { instance, calls } = makeFakeSandbox();
			stubStartupExec(instance, pending.promise);
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...startupOptions,
				launchStrategy: 'uv-sandbox',
				startupTimeoutMs: Millis.seconds(1),
				sessionEnv: { startupScripts: ['/tmp/hang.sh'] },
			});
			const failure = expect(provision).rejects.toMatchObject({
				code: 'PYTHON_ENV_SETUP_FAILED',
				message: expect.stringContaining('1s startup timeout'),
			});
			await vi.advanceTimersByTimeAsync(1000);
			await failure;
			expect(calls.startProcess).toEqual([]);
			expect(calls.destroy).toBe(1);
			pending.resolve({ success: true, stdout: '', stderr: '' });
			await vi.runAllTimersAsync();
			expect(calls.startProcess).toEqual([]);
		} finally {
			pending.resolve({ success: true, stdout: '', stderr: '' });
			vi.useRealTimers();
		}
	});

	it.each(['files', 'credentials'] as const)(
		'does not run startup scripts when injecting %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			if (failure === 'files')
				instance.writeFiles = async () => {
					throw new Error('file upload failed');
				};
			else
				instance.setEnvVars = async () => {
					throw new Error('credential injection failed');
				};
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...startupOptions,
					sessionEnv: {
						files: [{ path: '/tmp/setup.sh', content: 'echo ready' }],
						vars: { TOKEN: 'secret' },
						startupScripts: ['/tmp/setup.sh'],
					},
				}),
			).rejects.toThrow(/injecting session credentials/);
			expect(calls.exec.some((command) => command.includes('sh -e'))).toBe(false);
			expect(calls.startProcess).toEqual([]);
			expect(calls.destroy).toBe(1);
		},
	);

	it.each(['stdout', 'stderr'] as const)(
		'identifies the second failed hook from %s without disclosing script output',
		async (stream) => {
			const { instance, calls } = makeFakeSandbox();
			stubStartupExec(instance, {
				success: false,
				error: { code: 'COMMAND_FAILED' as const },
				stdout: '',
				stderr: '',
				[stream]:
					'__MARIMOHUB_SETUP__ step startup_script_1 1000000000\n__MARIMOHUB_SETUP__ step startup_script_2 1100000000\nPRIVATE_TOKEN=secret-value',
			});
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...startupOptions,
					sessionEnv: { startupScripts: ['/tmp/first.sh', '/tmp/second.sh'] },
				}),
			).rejects.toMatchObject({
				code: 'PYTHON_ENV_SETUP_FAILED',
				message: 'Startup script 2 failed. Check the script before restarting the workload.',
			});
			expect(calls.startProcess).toEqual([]);
			expect(calls.destroy).toBe(1);
		},
	);

	it.each([
		['pyproject_layer', 'workspace pyproject.toml'],
		['install_script_pins', 'entry notebook PEP 723 dependencies'],
	])(
		'identifies Git authentication failures during %s without disclosing stderr',
		async (step, layer) => {
			const { instance } = makeFakeSandbox();
			stubStartupExec(instance, {
				success: false,
				error: { code: 'COMMAND_FAILED' },
				stdout: '',
				stderr: `__MARIMOHUB_SETUP__ step ${step} 1000000000\nfatal: could not read Username for https://secret@example.test`,
			});
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...startupOptions,
					sessionEnv: { startupScripts: ['/tmp/setup.sh'] },
				}),
			).rejects.toMatchObject({
				code: 'PYTHON_ENV_SETUP_FAILED',
				message: `Failed to prepare the notebook Python environment (${layer}): Git dependency authentication failed. Check the repository access configured inside the sandbox`,
			});
		},
	);
	it('keeps dependency failures distinct from successful startup hooks', async () => {
		const { instance } = makeFakeSandbox();
		stubStartupExec(instance, {
			success: false,
			error: { code: 'COMMAND_FAILED' as const },
			stdout: '',
			stderr:
				'__MARIMOHUB_SETUP__ step startup_script_1 1000000000\n__MARIMOHUB_SETUP__ step pyproject_layer 1100000000\nNo solution found',
		});
		await expect(
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...startupOptions,
				sessionEnv: { startupScripts: ['/tmp/setup.sh'] },
			}),
		).rejects.toThrow('the notebook dependency constraints could not be resolved');
	});

	it('rejects conflicting runtime packages before starting a process and cleans up the sandbox', async () => {
		const { instance, calls } = makeFakeSandbox();
		await expect(
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: {
					runtimePackages: ['marimo-studio==0.4.1', 'Marimo_Studio==0.4.2'],
				},
			}),
		).rejects.toThrow('different versions');
		expect(calls.startProcess).toEqual([]);
		expect(calls.destroy).toBe(1);
	});
	it('fails closed when a required workspace copy has no bucket handle', async () => {
		const { instance, calls } = makeFakeSandbox();
		await expect(
			new SandboxProvisioner(fakeComputeFrom({ ...instance, supportsBucketMount: true })).provision(
				{
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					sessionEnv: { workspaceLoadMode: 'copy-only' },
				},
			),
		).rejects.toThrow('restoring the notebook workspace into the sandbox');
		expect(calls.mountBucket).toEqual([]);
		expect(calls.startProcess).toEqual([]);
		expect(calls.destroy).toBe(1);
	});
	it('keeps mounting available when resolved integrations do not require a copy', async () => {
		const { instance, calls } = makeFakeSandbox();
		const result = await new SandboxProvisioner(
			fakeComputeFrom({ ...instance, supportsBucketMount: true }),
		).provision({
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			sessionEnv: Promise.resolve({ vars: {} }),
		});
		expect(result.usedFallback).toBe(false);
		expect(calls.mountBucket).toHaveLength(1);
	});

	it('surfaces runtime resolution errors without retrying or launching without the integration', async () => {
		const { instance, calls } = makeFakeSandbox({
			failWaitForPort: new Error('process exited (code 1) before port 2718 was ready.'),
			logs: { stdout: '', stderr: 'No solution found: marimo-studio requires marimo==0.25.2' },
		});
		await expect(
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: { runtimePackages: ['marimo-studio==0.4.1'] },
			}),
		).rejects.toThrow('No solution found: marimo-studio requires marimo==0.25.2');
		expect(calls.startProcess).toHaveLength(1);
		expect(calls.startProcess[0].cmd).toContain("--with 'marimo-studio==0.4.1'");
		expect(calls.destroy).toBe(1);
	});

	it('launches integration packages without additional sandbox requests and retains the bridge', async () => {
		const { instance, calls } = makeFakeSandbox();
		const baseline = makeFakeSandbox();
		const options = {
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			bridgeParentOrigin: 'https://hub.example.com',
			notebookBridge: {
				launcher: 'marimo-bridge.py',
				files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
			},
		};
		await Promise.all([
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				sessionEnv: Promise.resolve({ runtimePackages: ['marimo-studio==0.4.1'] }),
			}),
			new SandboxProvisioner(fakeComputeFrom(baseline.instance)).provision(options),
		]);
		expect(calls.exec).toEqual(baseline.calls.exec);
		expect(calls.writeFiles).toEqual(baseline.calls.writeFiles);
		expect(calls.setEnvVars).toHaveLength(baseline.calls.setEnvVars.length);
		expect(calls.startProcess).toHaveLength(baseline.calls.startProcess.length);
		const start = calls.startProcess[0].cmd;
		expect(start).toContain("--with 'marimo-studio==0.4.1'");
		expect(start).not.toContain('python -m python');
		expect(start).not.toContain('python -m marimo');
		expect(start).toContain(
			`python '/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py' --quiet edit`,
		);
	});

	it.each(['edit', 'app', 'job'] as const)(
		'injects logging outside the workspace and maps its launch path for %s',
		async (mode) => {
			const { instance, calls } = makeFakeSandbox();
			instance.resolveProcessPath = (path) => `/local${path}`;
			const options: ProvisionOptions = {
				...startupOptions,
				launchMode: mode,
				sessionEnv: {
					logging: [
						{
							name: 'logs',
							url: 'https://example.test/v1/logs',
							headers: { Authorization: 'secret-token' },
							level: 'INFO',
							serviceName: 'test',
							attributes: {},
						},
					],
				},
				bridgeParentOrigin: 'https://hub.example.com',
				notebookBridge: {
					launcher: 'marimo-bridge.py',
					files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
				},
			};
			const prepared = await new SandboxProvisioner(fakeComputeFrom(instance)).prepare(options);
			const files = calls.writeFiles.flat();
			const config = files.find((file) => file.path.endsWith('/logging.json'))!;
			expect(config.path).toBe('/tmp/marimohub-logging/logging.json');
			expect(JSON.parse(config.content as string)).toMatchObject([
				{ attributes: { 'marimohub.notebook_id': notebookId, 'marimohub.mode': mode } },
			]);
			expect(prepared.launch.start).toContain("env PYTHONPATH='/local/tmp/marimohub-logging'");
			expect(prepared.launch.start).not.toContain('secret-token');
			expect(prepared.launch.start).not.toContain('--with');
			expect(prepared.launch.setup.some((step) => step.command.includes('marimohub-logging'))).toBe(
				false,
			);
			expect(calls.setEnvVars.some((vars) => 'PYTHONPATH' in vars)).toBe(false);
			if (mode !== 'job')
				expect(prepared.launch.start).toContain(
					`python '/local/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py'`,
				);
		},
	);

	it('sets the process-visible context path before launch, overriding session variables', async () => {
		const { instance, calls } = makeFakeSandbox();
		instance.resolveProcessPath = (path) => `/sandbox-root${path}`;
		const contextFile = `/tmp/marimohub-context/${sandboxId}.json`;
		const start = vi.spyOn(instance, 'startProcess');
		await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			contextFile: { path: contextFile },
			publishRequest: { url: 'https://hub/submit', key: 'mhub_review_test' },
			sessionEnv: { vars: { MARIMOHUB_CONTEXT_FILE: '/wrong.json' } },
		});
		expect(calls.setEnvVars).toEqual([
			{
				MARIMOHUB_CONTEXT_FILE: `/sandbox-root${contextFile}`,
				MARIMOHUB_PUBLISH_REQUEST_FILE: `/sandbox-root/tmp/marimohub-publish/${sandboxId}.json`,
			},
		]);
		expect(calls.writeFiles.flat()).toContainEqual({
			path: `/tmp/marimohub-publish/${sandboxId}.json`,
			content: JSON.stringify({ url: 'https://hub/submit', key: 'mhub_review_test' }),
		});
		expect(calls.sequence.indexOf('setEnvVars')).toBeLessThan(
			calls.sequence.indexOf('startProcess'),
		);
		expect(start).toHaveBeenCalledOnce();
	});

	it.each([
		{ inherited: '', session: undefined, suffix: '' },
		{
			inherited: '/physical sandbox/workspace:/existing',
			session: undefined,
			suffix: ':/existing',
		},
		{
			inherited: '/image modules:/opt/lib',
			session: undefined,
			suffix: ':/image modules:/opt/lib',
		},
		{
			inherited: '/image',
			session: ' /session modules:\n/second ',
			suffix: ': /session modules:\n/second ',
		},
	])(
		'keeps the effective Python path for all nested workspace commands: $inherited',
		async ({ inherited, session, suffix }) => {
			const { instance, calls } = makeFakeSandbox();
			instance.resolveProcessPath = (path) => `/physical sandbox${path}`;
			const vars: Record<string, string> = { PYTHONPATH: inherited };
			const setVars = instance.setEnvVars.bind(instance);
			vi.spyOn(instance, 'setEnvVars').mockImplementation(async (values, options) => {
				await setVars(values, options);
				Object.assign(vars, values);
			});
			const exec = instance.exec.bind(instance);
			vi.spyOn(instance, 'exec').mockImplementation(async (command, options) => {
				if (command.includes('PYTHONPATH')) {
					return { success: true, stdout: vars.PYTHONPATH, stderr: '' };
				}
				return exec(command, options);
			});
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				entryNotebook: 'reports/revenue.py',
				sessionEnv: session === undefined ? undefined : { vars: { PYTHONPATH: session } },
			});
			expect(vars.PYTHONPATH).toBe(`/physical sandbox/workspace${suffix}`);
			expect(calls.setEnvVars.at(-1)).toEqual({ PYTHONPATH: vars.PYTHONPATH });
			expect(calls.sequence.lastIndexOf('setEnvVars')).toBeLessThan(
				calls.sequence.indexOf('startProcess'),
			);
			expect(calls.startProcess[0].cmd).not.toContain('PYTHONPATH');
		},
	);

	it.each(['read', 'write'])(
		'does not launch when the workspace Python path %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			if (failure === 'read') {
				const exec = instance.exec.bind(instance);
				vi.spyOn(instance, 'exec').mockImplementation((command, options) =>
					command.includes('PYTHONPATH')
						? Promise.resolve({
								success: false,
								stdout: 'private path',
								stderr: 'private diagnostic',
								error: { code: 'COMMAND_FAILED' },
							})
						: exec(command, options),
				);
			} else {
				const setEnvVars = instance.setEnvVars.bind(instance);
				vi.spyOn(instance, 'setEnvVars').mockImplementation((vars, options) =>
					'PYTHONPATH' in vars
						? Promise.reject(new Error('private environment'))
						: setEnvVars(vars, options),
				);
			}
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					entryNotebook: 'reports/revenue.py',
				}),
			).rejects.toThrow('configuring the workspace Python path Error');
			expect(calls.startProcess).toEqual([]);
			expect(calls.destroy).toBe(1);
		},
	);

	it('bounds Python path configuration even when the adapter never settles', async () => {
		vi.useFakeTimers();
		try {
			const { instance, calls } = makeFakeSandbox();
			const exec = instance.exec.bind(instance);
			vi.spyOn(instance, 'exec').mockImplementation((command, options) =>
				command.includes('PYTHONPATH') ? new Promise(() => {}) : exec(command, options),
			);
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				entryNotebook: 'reports/revenue.py',
				startupTimeoutMs: Millis.of(50),
			});
			const failed = expect(provision).rejects.toThrow('configuring the workspace Python path');
			await vi.advanceTimersByTimeAsync(50);
			await failed;
			expect(calls.startProcess).toEqual([]);
			expect(calls.destroy).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('bounds the prefetched Python path read by a short startup timeout', async () => {
		vi.useFakeTimers();
		try {
			const { instance, calls } = makeFakeSandbox();
			const exec = instance.exec.bind(instance);
			const read = vi.fn<(timeout: number | undefined) => void>();
			vi.spyOn(instance, 'exec').mockImplementation((command, options) => {
				if (!command.includes('PYTHONPATH')) return exec(command, options);
				read(options?.timeout);
				return new Promise((_resolve, reject) =>
					setTimeout(() => reject(new Error('exec timed out')), (options?.timeout ?? 0) + 1),
				);
			});
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				entryNotebook: 'reports/revenue.py',
				startupTimeoutMs: Millis.of(50),
			});
			const failed = expect(provision).rejects.toThrow('configuring the workspace Python path');
			await vi.advanceTimersByTimeAsync(100);
			await failed;
			expect(read).toHaveBeenCalledExactlyOnceWith(50);
			expect(calls.startProcess).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('leaves the Python path unchanged for a root entry notebook', async () => {
		const { instance, calls } = makeFakeSandbox();
		await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			entryNotebook: 'notebook.py',
			sessionEnv: { vars: { PYTHONPATH: '/configured' } },
		});
		expect(calls.setEnvVars).toEqual([{ PYTHONPATH: '/configured' }]);
		expect(calls.exec.some((command) => command.includes('PYTHONPATH'))).toBe(false);
	});

	it.each([false, true])(
		'does not launch a kernel if context environment injection fails (existing: %s)',
		async (existing) => {
			const { instance, calls } = makeFakeSandbox();
			vi.spyOn(instance, 'setEnvVars').mockRejectedValue(new Error('environment unavailable'));
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					contextFile: { path: sandboxContextPath(sandboxId) },
					existingSandbox: existing ? instance : undefined,
				}),
			).rejects.toThrow('injecting session credentials');
			expect(calls.startProcess).toEqual([]);
			expect(calls.exposePort).toEqual([]);
			expect(calls.destroy).toBe(existing ? 0 : 1);
		},
	);

	it.each([false, true])(
		'cleans up a failed provision only when it owns the sandbox (existing: %s)',
		async (existing) => {
			const { instance, calls } = makeFakeSandbox({ failExec: 'true' });
			const provider = fakeComputeFrom(instance);
			const create = vi.spyOn(provider, 'create');
			const onSandboxDestroyed = vi.fn();
			await expect(
				new SandboxProvisioner(provider).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					existingSandbox: existing ? instance : undefined,
					onSandboxDestroyed,
				}),
			).rejects.toThrow('Sandbox compute backend is not available');
			expect(create).toHaveBeenCalledTimes(existing ? 0 : 1);
			expect(calls.destroy).toBe(existing ? 0 : 1);
			expect(onSandboxDestroyed).toHaveBeenCalledTimes(existing ? 0 : 1);
		},
	);

	describe('workspace prefetch', () => {
		function fixture() {
			const sandbox = makeFakeSandbox();
			const started = deferred<void>();
			const ready = deferred<void>();
			sandbox.instance.ready = () => {
				started.resolve();
				return ready.promise;
			};
			const bucketHandle = new MemoryBucket();
			const options = {
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
			};
			return { ...sandbox, started, ready, bucketHandle, options };
		}

		it.each(['provision', 'prepare'] as const)(
			'%s copies instead of mounting when an integration requires local filesystem semantics',
			async (operation) => {
				const { instance, calls, started, ready, bucketHandle, options } = fixture();
				const pendingEnv = deferred<{ workspaceLoadMode: 'copy-only' }>();
				const nb = paths.project(projectId).notebook(notebookId);
				await bucketHandle.put(nb.workspaceFile('notebook.py'), 'print(1)');
				const get = vi.spyOn(bucketHandle, 'get');
				const pending = new SandboxProvisioner(
					fakeComputeFrom({ ...instance, supportsBucketMount: true }),
				)[operation]({
					...options,
					sessionEnv: pendingEnv.promise,
				});
				await started.promise;
				expect(calls.mountBucket).toEqual([]);
				pendingEnv.resolve({ workspaceLoadMode: 'copy-only' });
				await vi.waitFor(() => expect(get).toHaveBeenCalledWith(nb.workspaceFile('notebook.py')));
				expect(calls.writeFiles).toEqual([]);
				ready.resolve();
				const result = await pending;
				expect(result.usedFallback).toBe(true);
				expect(calls.mountBucket).toEqual([]);
				expect(calls.writeFiles.flat()).toContainEqual({
					path: '/workspace/notebook.py',
					content: new TextEncoder().encode('print(1)'),
				});
			},
		);

		it.each(['copy-only', 'unsupported mount'] as const)(
			'prefetches files before integrations resolve for %s',
			async (reason) => {
				const { instance, ready, bucketHandle, options } = fixture();
				const pendingEnv = deferred<undefined>();
				const list = vi.spyOn(bucketHandle, 'list');
				const pending = new SandboxProvisioner(
					fakeComputeFrom({ ...instance, supportsBucketMount: reason !== 'unsupported mount' }),
				).provision({
					...options,
					sessionEnv: pendingEnv.promise,
					workspaceLoadMode: reason === 'copy-only' ? 'copy-only' : undefined,
				});
				await vi.waitFor(() => expect(list).toHaveBeenCalled());
				pendingEnv.resolve(undefined);
				ready.resolve();
				await pending;
			},
		);

		it('cleans up a failed boot without waiting for unresolved integrations', async () => {
			const { instance, calls, started, ready, options } = fixture();
			const pendingEnv = deferred<undefined>();
			const pending = new SandboxProvisioner(
				fakeComputeFrom({ ...instance, supportsBucketMount: true }),
			).provision({ ...options, sessionEnv: pendingEnv.promise });
			const rejected = expect(pending).rejects.toThrow('Sandbox compute backend is not available');
			await started.promise;
			ready.reject(new Error('boot failed'));
			await rejected;
			expect(calls.mountBucket).toEqual([]);
			expect(calls.destroy).toBe(1);
		});

		it.each(['provision', 'prepare'] as const)(
			'%s never attempts mounting or fallback when boot fails',
			async (operation) => {
				const { instance, calls, started, ready, bucketHandle, options } = fixture();
				const list = vi.spyOn(bucketHandle, 'list');
				const pending = new SandboxProvisioner(
					fakeComputeFrom({ ...instance, supportsBucketMount: true }),
				)[operation](options);
				const rejected = expect(pending).rejects.toThrow(
					'Sandbox compute backend is not available',
				);
				await started.promise;
				expect(calls.mountBucket).toHaveLength(0);
				ready.reject(new Error('pod failed'));
				await rejected;
				expect(calls.mountBucket).toHaveLength(0);
				expect(calls.writeFiles).toHaveLength(0);
				expect(calls.exec).toHaveLength(0);
				expect(list).not.toHaveBeenCalled();
				expect(calls.destroy).toBe(1);
			},
		);

		it.each(['objects', 'archive', 'missing archive'] as const)(
			'reads %s during boot but waits before touching the sandbox',
			async (source) => {
				const { instance, calls, ready, bucketHandle, options } = fixture();
				const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
				await bucketHandle.put(version.workspaceFile('app.py'), 'print(1)');
				await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main');
				if (source === 'archive') {
					await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));
				}
				const get = vi.spyOn(bucketHandle, 'get');
				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...options,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
					workspaceArchive: source === 'objects' ? undefined : version.workspaceArchive,
					sessionEnv: { files: [{ path: '/credentials', content: 'secret' }] },
				});
				await vi.waitFor(() => {
					expect(get).toHaveBeenCalledWith(
						source === 'archive' ? version.workspaceArchive : version.workspaceFile('app.py'),
					);
				});
				if (source !== 'archive') expect(get).toHaveBeenCalledWith(version.gitFile('HEAD'));
				expect(calls.writeFiles).toHaveLength(0);
				expect(calls.exec).toHaveLength(0);
				expect(calls.mountBucket).toHaveLength(0);
				expect(calls.setEnvVars).toHaveLength(0);
				ready.resolve();
				await provision;
				expect(calls.writeFiles.length).toBeGreaterThan(0);
				expect(calls.startProcess).toHaveLength(1);
			},
		);

		it.each(['objects', 'archive'] as const)(
			'reads over-budget %s after readiness and still provisions',
			async (source) => {
				const { instance, calls, started, ready, bucketHandle, options } = fixture();
				const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
				await bucketHandle.put(version.workspaceFile('app.py'), 'print(1)');
				if (source === 'archive') {
					await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));
				}
				const bodyReads: string[] = [];
				const get = bucketHandle.get.bind(bucketHandle);
				vi.spyOn(bucketHandle, 'get').mockImplementation(async (key) => {
					const body = await get(key);
					if (!body) return body;
					const bytes = body.bytes.bind(body);
					return {
						...body,
						bytes: () => {
							bodyReads.push(key);
							return bytes();
						},
					};
				});
				const budget = new ByteBudget(1);
				const provision = new SandboxProvisioner(fakeComputeFrom(instance), undefined, {
					prefetchBudget: budget,
				}).provision({
					...options,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					workspaceArchive: source === 'archive' ? version.workspaceArchive : undefined,
				});
				await started.promise;
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(bodyReads).toEqual([]);
				ready.resolve();
				await provision;
				expect(bodyReads.length).toBeGreaterThan(0);
				expect(calls.writeFiles.length).toBeGreaterThan(0);
				expect(budget.available).toBe(1);
			},
		);

		it.each(['objects', 'archive'] as const)(
			'releases the %s prefetch reservation when the provision fails',
			async (source) => {
				const { instance, ready, bucketHandle, options } = fixture();
				const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
				await bucketHandle.put(version.workspaceFile('app.py'), 'print(1)');
				if (source === 'archive') {
					await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));
				}
				vi.spyOn(instance, 'writeFiles').mockRejectedValue(new Error('sandbox write failed'));
				const budget = new ByteBudget(1024);
				ready.resolve();
				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance), undefined, {
						prefetchBudget: budget,
					}).provision({
						...options,
						workspaceLoadMode: 'copy-only',
						workspacePrefix: version.workspacePrefix,
						workspaceArchive: source === 'archive' ? version.workspaceArchive : undefined,
					}),
				).rejects.toThrow('restoring the notebook workspace');
				expect(budget.available).toBe(1024);
			},
		);

		it('keeps injected strategies behind readiness', async () => {
			const { instance, calls, ready, options } = fixture();
			const load = vi.fn(async () => ({ usedFallback: false }));
			const provision = new SandboxProvisioner(fakeComputeFrom(instance), {
				copyOnly: { load },
				mountOrCopy: { load },
			}).provision(options);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(load).not.toHaveBeenCalled();
			expect(calls.exec).toHaveLength(0);
			ready.resolve();
			await provision;
			expect(load).toHaveBeenCalledOnce();
		});

		it('waits for boot before reporting a prefetch failure and destroying the sandbox', async () => {
			const { instance, calls, ready, bucketHandle, options } = fixture();
			const list = vi
				.spyOn(bucketHandle, 'list')
				.mockRejectedValue(new Error('storage unavailable'));
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				workspaceLoadMode: 'copy-only',
			});
			const rejected = expect(provision).rejects.toThrow('restoring the notebook workspace');
			await vi.waitFor(() => expect(list).toHaveBeenCalled());
			expect(calls.destroy).toBe(0);
			ready.resolve();
			await rejected;
			expect(calls.destroy).toBe(1);
			expect(calls.writeFiles).toHaveLength(0);
		});

		it.each(['objects', 'archive'] as const)(
			'never writes prefetched %s when readiness fails during a storage read',
			async (source) => {
				const { instance, calls, ready, bucketHandle, options } = fixture();
				const read = deferred<void>();
				const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
				const key =
					source === 'archive' ? version.workspaceArchive : version.workspaceFile('app.py');
				await bucketHandle.put(key, 'content');
				const originalGet = bucketHandle.get.bind(bucketHandle);
				const get = vi.spyOn(bucketHandle, 'get').mockImplementation(async (key) => {
					await read.promise;
					return originalGet(key);
				});
				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...options,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					workspaceArchive: source === 'archive' ? key : undefined,
				});
				const rejected = expect(provision).rejects.toThrow(
					'Sandbox compute backend is not available',
				);
				await vi.waitFor(() => expect(get).toHaveBeenCalledWith(key));
				ready.reject(new Error('pod failed'));
				read.resolve();
				await rejected;
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(calls.writeFiles).toHaveLength(0);
				expect(calls.exec).toHaveLength(0);
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
				expect(get).toHaveBeenCalledOnce();
			},
		);
	});

	describe.each(['provision', 'prepare'] as const)('%s handle creation', (operation) => {
		it.each([
			{ restore: false, markerFails: false },
			{ restore: true, markerFails: false },
			{ restore: false, markerFails: true },
			{ restore: true, markerFails: true },
		])(
			'records no sandbox on synchronous failure (restore: $restore, marker fails: $markerFails)',
			async ({ restore, markerFails }) => {
				const { instance, calls } = makeFakeSandbox();
				const provider = makeSnapshotCompute(instance);
				const error = new Error('provider handle creation failed');
				vi.spyOn(provider, restore ? 'createFromSnapshot' : 'create').mockImplementation(() => {
					throw error;
				});
				const onSandboxDestroyed = vi.fn(async () => {
					if (markerFails) throw new Error('marker storage unavailable');
				});
				const provisioner = new SandboxProvisioner(provider);
				await expect(
					provisioner[operation]({
						sandboxId,
						projectId,
						notebookId,
						hostname: 'localhost',
						bucket: bucketConfig,
						restoreFilesystemSnapshotId: restore ? 'snapshot' : undefined,
						onSandboxDestroyed,
					}),
				).rejects.toBe(error);
				expect(onSandboxDestroyed).toHaveBeenCalledOnce();
				expect(calls.destroy).toBe(0);
			},
		);
	});

	describe('notebook bridge', () => {
		const payload = {
			launcher: 'marimo-bridge.py',
			files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
		};
		const options = {
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			notebookBridge: payload,
			bridgeParentOrigin: 'https://hub.example',
		};
		it.each(
			(['uv-sync-edit', 'uv-script-pins'] as const).flatMap((launchStrategy) =>
				[[], ['marimo-studio==0.4.1']].map((runtimePackages) => ({
					launchStrategy,
					runtimePackages,
				})),
			),
		)(
			'uploads the bridge while injection is pending before launching $launchStrategy with $runtimePackages',
			async ({ launchStrategy, runtimePackages }) => {
				const { instance, calls } = makeFakeSandbox();
				const pending = deferred<{ vars: Record<string, string>; runtimePackages: string[] }>();
				const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
				const provision = provisioner.provision({
					...options,
					launchStrategy,
					sessionEnv: pending.promise,
				});
				await vi.waitFor(() =>
					expect(
						calls.writeFiles.flat().some((file) => file.path.endsWith('marimo-bridge.py')),
					).toBe(true),
				);
				expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.setEnvVars).not.toContainEqual(
					expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: expect.any(String) }),
				);
				pending.resolve({ vars: { EXISTING: 'kept' }, runtimePackages });
				await provision;
				if (runtimePackages.length > 0) {
					expect(calls.startProcess[0].cmd).toContain("--with 'marimo-studio==0.4.1'");
				}
				expect(calls.startProcess[0].cmd).toContain('uv run --no-sync');
				expect(calls.startProcess[0].cmd).toContain(
					`python '/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py'`,
				);
				expect(calls.startProcess[0].cmd).toContain('--quiet edit');
				expect(calls.setEnvVars).toContainEqual(
					expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: 'https://hub.example' }),
				);
			},
		);
		it.each(['upload', 'configuration', 'payload', 'launcher'] as const)(
			'refuses capture-enabled launch after %s failure and reclaims fresh compute',
			async (failure) => {
				const { instance, calls } = makeFakeSandbox();
				const error = new Error('private-provider-detail');
				if (failure === 'launcher') instance.resolveProcessPath = () => '';
				if (failure === 'upload') vi.spyOn(instance, 'writeFiles').mockRejectedValue(error);
				if (failure === 'configuration') {
					const original = instance.setEnvVars.bind(instance);
					vi.spyOn(instance, 'setEnvVars').mockImplementation((vars) =>
						vars.MARIMOHUB_LIFECYCLE_DIR ? Promise.reject(error) : original(vars),
					);
				}
				const destroyed = vi.fn();
				const result = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...options,
					runtimeCapture: true,
					notebookBridge: failure === 'payload' ? undefined : payload,
					onSandboxDestroyed: destroyed,
				});
				await expect(result).rejects.toBeInstanceOf(
					failure === 'upload' || failure === 'configuration'
						? UnavailableError
						: RuntimeCaptureSetupError,
				);
				await expect(result).rejects.not.toThrow('private-provider-detail');
				if (failure === 'upload' || failure === 'configuration')
					await expect(result).rejects.toMatchObject({ cause: error });
				if (failure === 'payload')
					await expect(result).rejects.toThrow('notebook bridge payload is not configured');
				if (failure === 'launcher') await expect(result).rejects.toThrow('bridge launcher');
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
				expect(destroyed).toHaveBeenCalledOnce();
			},
		);
		it('rejects capture configuration after the startup budget expires', async () => {
			const { instance, calls } = makeFakeSandbox();
			let now = Date.now();
			const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
			try {
				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						...options,
						runtimeCapture: true,
						startupTimeoutMs: Millis.of(1),
					}),
				).rejects.toMatchObject({ cause: { message: 'Bridge configuration deadline exceeded' } });
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
			} finally {
				clock.mockRestore();
			}
		});
		it('rejects capture when the launch command cannot install the bridge', async () => {
			const { instance, calls } = makeFakeSandbox();
			const build = marimoLaunch.buildMarimoLaunch;
			const plan = vi
				.spyOn(marimoLaunch, 'buildMarimoLaunch')
				.mockImplementation((...args) => ({ ...build(...args), start: 'python custom.py' }));
			try {
				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						...options,
						runtimeCapture: true,
					}),
				).rejects.toThrow(RuntimeCaptureSetupError);
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
			} finally {
				plan.mockRestore();
			}
		});
		it.each([false, true])(
			'preserves supplied sandbox cleanup ownership (destroyOnFailure=%s)',
			async (destroyOnFailure) => {
				const { instance, calls } = makeFakeSandbox();
				vi.spyOn(instance, 'writeFiles').mockRejectedValue(new Error('write failed'));
				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						...options,
						runtimeCapture: true,
						existingSandbox: instance,
						destroyOnFailure,
					}),
				).rejects.toBeInstanceOf(UnavailableError);
				expect(calls.destroy).toBe(destroyOnFailure ? 1 : 0);
				expect(calls.startProcess).toHaveLength(0);
			},
		);
		it.each(['upload', 'configuration'] as const)(
			'rejects stalled capture %s and ignores late completion',
			async (failure) => {
				vi.useFakeTimers();
				try {
					const { instance, calls } = makeFakeSandbox();
					const pending = deferred<void>();
					const entered = vi.fn();
					if (failure === 'upload')
						vi.spyOn(instance, 'writeFiles').mockImplementation(() => {
							entered();
							return pending.promise;
						});
					else {
						const original = instance.setEnvVars.bind(instance);
						vi.spyOn(instance, 'setEnvVars').mockImplementation((vars) => {
							if (vars.MARIMOHUB_LIFECYCLE_DIR) {
								entered();
								return pending.promise;
							}
							return original(vars);
						});
					}
					const result = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						...options,
						runtimeCapture: true,
					});
					const rejected = expect(result).rejects.toBeInstanceOf(UnavailableError);
					await vi.waitFor(() => expect(entered).toHaveBeenCalled());
					await vi.advanceTimersByTimeAsync(10_001);
					await rejected;
					pending.resolve();
					await vi.advanceTimersByTimeAsync(1000);
					expect(calls.startProcess).toHaveLength(0);
					expect(calls.destroy).toBe(1);
				} finally {
					vi.useRealTimers();
				}
			},
		);
		it('keeps the original launch when optional bridge preparation fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			vi.spyOn(instance, 'writeFiles').mockRejectedValue(new Error('write unavailable'));
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision(options);
			expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
			expect(calls.startProcess[0].cmd).toContain("--allow-origins='https://sandbox.example'");
		});
		it('retains the runtime layer when optional bridge preparation fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			vi.spyOn(instance, 'writeFiles').mockRejectedValue(new Error('write unavailable'));
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				sessionEnv: { runtimePackages: ['marimo-studio==0.4.1'] },
			});
			expect(calls.startProcess).toHaveLength(1);
			expect(calls.startProcess[0].cmd).toContain("--with 'marimo-studio==0.4.1'");
			expect(calls.startProcess[0].cmd).toContain('python -m marimo --quiet edit');
			expect(calls.startProcess[0].cmd).not.toContain('marimo-bridge.py');
		});
		it.each(['upload', 'configuration', 'launcher'] as const)(
			'refuses job export after client %s failure and reclaims compute',
			async (failure) => {
				const { instance, calls } = makeFakeSandbox();
				const error = new Error('private-provider-detail');
				if (failure === 'launcher') instance.resolveProcessPath = () => '';
				if (failure === 'upload') vi.spyOn(instance, 'writeFiles').mockRejectedValue(error);
				if (failure === 'configuration') {
					const original = instance.setEnvVars.bind(instance);
					vi.spyOn(instance, 'setEnvVars').mockImplementation((vars) =>
						vars.MARIMOHUB_BRIDGE_INSTALL_TIMEOUT_MS ? Promise.reject(error) : original(vars),
					);
				}
				const result = new SandboxProvisioner(fakeComputeFrom(instance)).prepare({
					...options,
					launchMode: 'job',
				});
				await expect(result).rejects.toBeInstanceOf(UnavailableError);
				await expect(result).rejects.not.toThrow('private-provider-detail');
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
			},
		);
		it.each(['uv-sync-edit', 'uv-script-pins'] as const)(
			'installs the job client without activating interactive extensions for %s',
			async (launchStrategy) => {
				const { instance, calls } = makeFakeSandbox();
				const prepared = await new SandboxProvisioner(fakeComputeFrom(instance)).prepare({
					...options,
					launchMode: 'job',
					launchStrategy,
					runtimeCapture: true,
				});
				expect(prepared.launch.start).toContain(
					`uv run --no-sync python '/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py' export html `,
				);
				expect(calls.writeFiles.flat().some((file) => file.path.endsWith('marimo-bridge.py'))).toBe(
					true,
				);
				expect(calls.setEnvVars).not.toContainEqual(
					expect.objectContaining({ MARIMOHUB_LIFECYCLE_DIR: expect.any(String) }),
				);
				expect(calls.setEnvVars).not.toContainEqual(
					expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: expect.any(String) }),
				);
			},
		);
		it('installs capture coordination without a UI bridge origin', async () => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				bridgeParentOrigin: undefined,
				runtimeCapture: true,
			});
			expect(calls.writeFiles.flat()).toContainEqual({
				path: `/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py`,
				content: 'launcher',
			});
			expect(calls.setEnvVars).toContainEqual(
				expect.objectContaining({
					MARIMOHUB_LIFECYCLE_DIR: `/tmp/marimohub-bridge/${sandboxId}/lifecycle`,
				}),
			);
			expect(calls.startProcess[0].cmd).toContain('marimo-bridge.py');
		});
		it('does not claim a capture launcher for uv-sandbox sessions', async () => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				runtimeCapture: true,
				launchStrategy: 'uv-sandbox',
			});
			expect(calls.startProcess[0].cmd).not.toContain('marimo-bridge.py');
			expect(calls.setEnvVars.some((vars) => 'MARIMOHUB_LIFECYCLE_DIR' in vars)).toBe(false);
		});
		it.each([
			{ bridgeParentOrigin: undefined },
			{ notebookBridge: undefined },
			{ launchStrategy: 'uv-sandbox' as const },
		])('leaves unsupported or unconfigured launches untouched: %o', async (override) => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				...override,
			});
			expect(calls.writeFiles.flat().some((file) => file.path.endsWith('marimo-bridge.py'))).toBe(
				false,
			);
			expect(calls.setEnvVars).not.toContainEqual(
				expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: expect.any(String) }),
			);
			expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
		});
		it('uses the adapter-resolved path, including spaces, for the actual launch', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.resolveProcessPath = () => '/custom sandbox/runtime/marimo-bridge.py';
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision(options);
			expect(calls.startProcess[0].cmd).toContain(
				"python '/custom sandbox/runtime/marimo-bridge.py' --quiet edit",
			);
		});
		it('starts normally when bridge environment configuration fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			const setEnv = instance.setEnvVars.bind(instance);
			vi.spyOn(instance, 'setEnvVars').mockImplementation((vars) => {
				if (vars.MARIMOHUB_BRIDGE_PARENT_ORIGIN)
					return Promise.reject(new Error('configuration unavailable'));
				return setEnv(vars);
			});
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision(options);
			expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
		});
		it('bounds stalled preparation and ignores a late write completion', async () => {
			vi.useFakeTimers();
			try {
				const { instance, calls } = makeFakeSandbox();
				const pending = deferred<void>();
				const write = vi.spyOn(instance, 'writeFiles').mockReturnValue(pending.promise);
				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision(options);
				await vi.waitFor(() => expect(write).toHaveBeenCalled());
				await vi.advanceTimersByTimeAsync(10_001);
				await provision;
				expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
				pending.resolve();
				await vi.advanceTimersByTimeAsync(1000);
				expect(calls.startProcess).toHaveLength(1);
				expect(calls.setEnvVars).not.toContainEqual(
					expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: expect.any(String) }),
				);
			} finally {
				vi.useRealTimers();
			}
		});
		it('prepares restored sandboxes without changing the captured workspace', async () => {
			const { instance, calls } = makeFakeSandbox();
			const compute = makeSnapshotCompute(instance);
			await new SandboxProvisioner(compute).provision({
				...options,
				restoreFilesystemSnapshotId: 'restored',
			});
			expect(compute.createdFrom).toEqual([{ id: sandboxId, snapshotId: 'restored' }]);
			expect(
				calls.writeFiles.flat().filter((file) => file.path.endsWith('marimo-bridge.py')),
			).toEqual([
				{ path: `/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py`, content: 'launcher' },
			]);
			expect(calls.startProcess[0].cmd).toContain('uv run --no-sync python');
		});
	});

	describe('environment file reuse', () => {
		// Shell-environment adapters write a new private env file before any command that sees a
		// different environment; count those writes the same way.
		function trackEnvironmentFiles(instance: SandboxInstance) {
			const env: Record<string, string> = {};
			const commands: string[] = [];
			let observed = '{}';
			let writes = 0;
			const observe = (command: string) => {
				commands.push(command);
				const content = JSON.stringify(env);
				if (content === observed) return;
				observed = content;
				writes++;
			};
			const setEnvVars = instance.setEnvVars.bind(instance);
			vi.spyOn(instance, 'setEnvVars').mockImplementation(async (vars, options) => {
				commands.push(`setEnvVars ${Object.keys(vars).join(',')}`);
				await setEnvVars(vars, options);
				for (const [name, value] of Object.entries(vars)) {
					if (!options?.onlyIfUnset || env[name] === undefined) env[name] = value;
				}
			});
			const exec = instance.exec.bind(instance);
			vi.spyOn(instance, 'exec').mockImplementation(async (command, options) => {
				observe(command);
				return exec(command, options);
			});
			const startProcess = instance.startProcess.bind(instance);
			vi.spyOn(instance, 'startProcess').mockImplementation(async (command, options) => {
				observe(command);
				return startProcess(command, options);
			});
			return {
				commands,
				get writes() {
					return writes;
				},
			};
		}

		const options = {
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
			launchStrategy: 'uv-script-pins' as const,
			sessionEnv: { vars: { SESSION_TOKEN: 'secret' } },
			bridgeParentOrigin: 'https://hub.example',
			notebookBridge: {
				launcher: 'marimo-bridge.py',
				files: [{ name: 'marimo-bridge.py', content: 'launcher' }],
			},
		};

		it('applies bridge variables before setup so the launch reuses its environment file', async () => {
			const { instance, calls } = makeFakeSandbox();
			const tracked = trackEnvironmentFiles(instance);
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision(options);

			const setup = tracked.commands.findIndex((command) => command.includes('uv sync'));
			expect(setup).toBeGreaterThan(-1);
			expect(
				tracked.commands.slice(setup).filter((command) => command.startsWith('setEnvVars')),
			).toEqual([]);
			expect(calls.setEnvVars).toContainEqual(
				expect.objectContaining({ MARIMOHUB_BRIDGE_PARENT_ORIGIN: 'https://hub.example' }),
			);
			expect(calls.startProcess[0].cmd).toContain(
				`python '/tmp/marimohub-bridge/${sandboxId}/marimo-bridge.py' --quiet edit`,
			);
			expect(tracked.writes).toBe(1);
		});

		it('reads a nested entry Python path during the workspace restore', async () => {
			const { instance, calls } = makeFakeSandbox();
			const tracked = trackEnvironmentFiles(instance);
			const restore = deferred<void>();
			const mount = instance.mountBucket.bind(instance);
			vi.spyOn(instance, 'mountBucket').mockImplementation(async (mountOptions) => {
				await restore.promise;
				return mount(mountOptions);
			});
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options,
				entryNotebook: 'reports/revenue.py',
			});
			await vi.waitFor(() =>
				expect(tracked.commands.some((command) => command.includes('PYTHONPATH'))).toBe(true),
			);
			expect(tracked.commands.some((command) => command.includes('uv sync'))).toBe(false);
			restore.resolve();
			await provision;

			const setup = tracked.commands.findIndex((command) => command.includes('uv sync'));
			expect(
				tracked.commands.slice(setup).filter((command) => command.startsWith('setEnvVars')),
			).toEqual([]);
			expect(calls.setEnvVars.at(-1)).toEqual({ PYTHONPATH: MOUNT_PATH });
			// The Python path read and setup each see a new environment; the launch reuses setup's.
			expect(tracked.writes).toBe(2);
		});
	});

	describe('provision', () => {
		async function overlayFixture(loaders?: WorkspaceLoadStrategies) {
			const sandbox = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			const version = nb.version(createVersionId());
			await bucketHandle.put(nb.workspaceFile('nb.py'), 'draft');
			await bucketHandle.put(version.code, 'committed');
			const provisioner = new SandboxProvisioner(fakeComputeFrom(sandbox.instance), loaders);
			return {
				...sandbox,
				bucketHandle,
				nb,
				version,
				provision: (overrides: Partial<ProvisionOptions> = {}) =>
					provisioner.provision({
						sandboxId,
						projectId,
						notebookId,
						hostname: 'localhost',
						bucket: bucketConfig,
						bucketHandle,
						workspaceLoadMode: 'copy-only',
						workspaceOverlay: [{ path: 'nb.py', key: version.code }],
						...overrides,
					}),
			};
		}

		it.each([false, true])(
			'writes the committed notebook once in the copy-only batch (Git: %s)',
			async (withGit) => {
				const { calls, bucketHandle, nb, version, provision } = await overlayFixture();
				await bucketHandle.put(nb.workspaceFile('data.csv'), 'data');
				if (withGit) await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main');

				const result = await provision(withGit ? { gitPrefix: version.gitPrefix } : {});

				const notebookWrites = calls.writeFiles.filter((files) =>
					files.some(({ path }) => path === `${MOUNT_PATH}/nb.py`),
				);
				expect(notebookWrites).toEqual([
					[
						{ path: `${MOUNT_PATH}/nb.py`, content: new TextEncoder().encode('committed') },
						{ path: `${MOUNT_PATH}/data.csv`, content: new TextEncoder().encode('data') },
						{ path: `${MOUNT_PATH}/pyproject.toml`, content: EMPTY_PYPROJECT },
					],
				]);
				expect(calls.mountBucket).toEqual([]);
				expect(result.counters.files_objects).toBe(withGit ? 4 : 3);
			},
		);

		it.each([undefined, false])(
			'applies the overlay when an injected copy loader does not report it (%s)',
			async (overlayApplied) => {
				const load = vi.fn<WorkspaceLoadStrategies['copyOnly']['load']>(async (ctx) => {
					await ctx.sandbox.writeFiles([{ path: `${ctx.mountPath}/nb.py`, content: 'draft' }]);
					return { usedFallback: true, overlayApplied };
				});
				const { calls, provision } = await overlayFixture({
					copyOnly: { load },
					mountOrCopy: { load },
				});

				await provision();

				expect(load).toHaveBeenCalledOnce();
				expect(
					calls.writeFiles.flat().filter(({ path }) => path === `${MOUNT_PATH}/nb.py`),
				).toEqual([
					{ path: `${MOUNT_PATH}/nb.py`, content: 'draft' },
					{ path: `${MOUNT_PATH}/nb.py`, content: new TextEncoder().encode('committed') },
				]);
			},
		);

		it.each(['copy-only', 'mount-or-copy'] as const)(
			'does not repeat an overlay applied by an injected %s loader',
			async (workspaceLoadMode) => {
				const load = vi.fn<WorkspaceLoadStrategies['copyOnly']['load']>(async (ctx) => {
					expect(ctx.overlay).toHaveLength(1);
					await ctx.sandbox.writeFiles([{ path: `${ctx.mountPath}/nb.py`, content: 'committed' }]);
					return { usedFallback: true, overlayApplied: true };
				});
				const { calls, bucketHandle, provision } = await overlayFixture({
					copyOnly: { load },
					mountOrCopy: { load },
				});
				const get = vi.spyOn(bucketHandle, 'get');

				await provision({ workspaceLoadMode });

				expect(
					calls.writeFiles.flat().filter(({ path }) => path === `${MOUNT_PATH}/nb.py`),
				).toEqual([{ path: `${MOUNT_PATH}/nb.py`, content: 'committed' }]);
				expect(get).not.toHaveBeenCalled();
			},
		);

		it.each(['sandbox', 'bucket', 'mount failure'] as const)(
			'merges the overlay when mount-or-copy falls back because of %s',
			async (reason) => {
				const { instance, calls, bucketHandle, nb, version, provision } = await overlayFixture();
				await bucketHandle.put(nb.workspaceFile('data.csv'), 'data');
				if (reason === 'sandbox') {
					Object.defineProperty(instance, 'supportsBucketMount', { value: false });
				}
				const mount = vi.spyOn(instance, 'mountBucket');
				if (reason === 'mount failure') mount.mockRejectedValue(new Error('mount unsupported'));
				const get = vi.spyOn(bucketHandle, 'get');

				await provision({
					workspaceLoadMode: undefined,
					bucket: { ...bucketConfig, mountable: reason !== 'bucket' },
				});

				expect(
					calls.writeFiles.filter((files) =>
						files.some(({ path }) => path === `${MOUNT_PATH}/nb.py`),
					),
				).toEqual([
					[
						{ path: `${MOUNT_PATH}/nb.py`, content: new TextEncoder().encode('committed') },
						{ path: `${MOUNT_PATH}/data.csv`, content: new TextEncoder().encode('data') },
						{ path: `${MOUNT_PATH}/pyproject.toml`, content: EMPTY_PYPROJECT },
					],
				]);
				expect(get).not.toHaveBeenCalledWith(nb.workspaceFile('nb.py'));
				expect(get.mock.calls.filter(([key]) => key === version.code)).toHaveLength(1);
				expect(mount).toHaveBeenCalledTimes(reason === 'mount failure' ? 1 : 0);
			},
		);

		it('applies the overlay after a successful mount', async () => {
			const { instance, calls, provision } = await overlayFixture();
			const write = instance.writeFiles.bind(instance);
			instance.writeFiles = async (files) => {
				if (files.some(({ path }) => path === `${MOUNT_PATH}/nb.py`)) {
					expect(calls.mountBucket).toHaveLength(1);
				}
				await write(files);
			};

			const result = await provision({ workspaceLoadMode: undefined });

			expect(result.usedFallback).toBe(false);
			expect(calls.writeFiles.flat().filter(({ path }) => path === `${MOUNT_PATH}/nb.py`)).toEqual([
				{ path: `${MOUNT_PATH}/nb.py`, content: new TextEncoder().encode('committed') },
			]);
		});

		it('reports a missing overlay object after a successful mount like the copy path', async () => {
			const { calls, bucketHandle, version, provision } = await overlayFixture();
			await bucketHandle.delete(version.code);

			const rejected = provision({ workspaceLoadMode: undefined });

			await expect(rejected).rejects.toBeInstanceOf(UnavailableError);
			await expect(rejected).rejects.toMatchObject({
				message:
					'Failed to start sandbox while restoring the notebook workspace into the sandbox NotFoundError [NOT_FOUND]',
				cause: expect.objectContaining({ message: `Workspace source ${version.code} not found` }),
			});
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.startProcess).toEqual([]);
		});

		it.each(['missing', 'write'] as const)(
			'destroys the sandbox without launching when the app overlay fails (%s)',
			async (failure) => {
				const { instance, calls, bucketHandle, version, provision } = await overlayFixture();
				if (failure === 'missing') await bucketHandle.delete(version.code);
				const writeFiles = instance.writeFiles.bind(instance);
				instance.writeFiles = async (files) => {
					if (files.some(({ path }) => path === `${MOUNT_PATH}/nb.py`)) {
						throw new Error('overlay write failed');
					}
					await writeFiles(files);
				};

				await expect(provision()).rejects.toMatchObject({
					message: expect.stringContaining(
						'Failed to start sandbox while restoring the notebook workspace',
					),
					cause: expect.objectContaining({
						message:
							failure === 'missing'
								? `Workspace source ${version.code} not found`
								: 'overlay write failed',
					}),
				});
				expect(calls.startProcess).toEqual([]);
				expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
				expect(calls.destroy).toBe(1);
			},
		);

		it.each([false, true])(
			'preserves the overlay with a configured archive (present: %s)',
			async (present) => {
				const { instance, calls, bucketHandle, nb, version, provision } = await overlayFixture();
				if (present)
					await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));
				const get = vi.spyOn(bucketHandle, 'get');
				const writeFiles = instance.writeFiles.bind(instance);
				instance.writeFiles = async (files) => {
					if (present && files.some(({ path }) => path === `${MOUNT_PATH}/nb.py`)) {
						expect(calls.exec.some((command) => command.startsWith('python3 '))).toBe(true);
					}
					await writeFiles(files);
				};

				await provision({ workspaceArchive: version.workspaceArchive });

				expect(
					calls.writeFiles.flat().filter(({ path }) => path === `${MOUNT_PATH}/nb.py`),
				).toEqual([
					{ path: `${MOUNT_PATH}/nb.py`, content: new TextEncoder().encode('committed') },
				]);
				expect(get.mock.calls.filter(([key]) => key === version.code)).toHaveLength(1);
				expect(get).not.toHaveBeenCalledWith(nb.workspaceFile('nb.py'));
				expect(calls.startProcess).toHaveLength(1);
			},
		);

		const provisionOptions = {
			sandboxId,
			projectId,
			notebookId,
			hostname: 'localhost',
			bucket: bucketConfig,
		};

		it('happy path with mount: usedFallback false, returns exposed url, starts marimo on port 2718', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const result = await provisioner.provision(provisionOptions);

			expect(result.usedFallback).toBe(false);
			expect(result.url).toBe(EXPOSED_URL);
			expect(result.sandbox).toBe(instance);
			expect(result.timings.total).toEqual(expect.any(Number));

			expect(calls.exec).toContain('true');
			// Bucket was mounted (no fallback file copy).
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.mountBucket[0].mountPath).toBe(MOUNT_PATH);
			expect(calls.writeFile).toHaveLength(0);

			expect(calls.startProcess).toHaveLength(1);
			expect(calls.startProcess[0].options?.cwd).toBe(MOUNT_PATH);
			expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
			expect(calls.startProcess[0].cmd).toContain('2718');
			expect(calls.waitForPort).toEqual([2718]);
			expect(calls.exposePort[0].port).toBe(2718);
			expect(calls.exposePort[0].options.token).toBe(sandboxId);

			// No asset-url arg unless configured.
			expect(calls.startProcess[0].cmd).not.toContain('--asset-url');
			// Binds all interfaces so the external ingress can reach the kernel.
			expect(calls.startProcess[0].cmd).toContain('--host 0.0.0.0');
		});

		it.each([false, true])(
			'reserves the tunnel origin before launch (supervised: %s)',
			async (supervised) => {
				const { instance, calls } = makeFakeSandbox();
				const reservation = deferred<{ url: string }>();
				const url = 'https://random.trycloudflare.com:8443/notebook?provider=one';
				instance.prepareExposure = vi.fn(() => reservation.promise);
				instance.exposePort = vi.fn(async () => {
					expect(calls.startProcess).toHaveLength(1);
					return { url };
				});
				if (supervised) {
					instance.launchProcess = async (command, launch) => ({
						success: true,
						process: await instance.startProcess(command, launch),
						timings: { setup: 0, start: 0, waitport: 0 },
					});
				}
				const provisioning = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...provisionOptions,
					kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
					cookiePartitioned: true,
				});
				await vi.waitFor(() => expect(instance.prepareExposure).toHaveBeenCalledOnce());
				expect(calls.startProcess).toHaveLength(0);
				reservation.resolve({ url });
				expect((await provisioning).url).toBe(url);
				expect(calls.startProcess[0].cmd).toContain(
					"--allow-origins='https://random.trycloudflare.com:8443'",
				);
				expect(instance.exposePort).toHaveBeenCalledOnce();
			},
		);

		it('uses the Hub origin for proxy exposure without exposing the upstream before launch', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.exposePort = vi.fn(async () => {
				expect(calls.startProcess).toHaveLength(1);
				return { url: 'http://internal:2718' };
			});
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...provisionOptions,
				baseUrl: '/prefix/proxy/token',
				publicUrl: 'https://hub.example:8443/prefix/proxy/token/',
			});
			expect(calls.startProcess[0].cmd).toContain("--allow-origins='https://hub.example:8443'");
			expect(calls.startProcess[0].cmd).not.toContain("--allow-origins='http://internal");
		});

		it('cleans up when the exposed origin changes after launch', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.prepareExposure = async () => ({ url: 'https://first.example' });
			instance.exposePort = async () => ({ url: 'https://different.example' });
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision(provisionOptions),
			).rejects.toMatchObject({ cause: { message: 'Sandbox origin changed after launch' } });
			expect(calls.destroy).toBe(1);
		});

		it.each([
			['https://kernel.example:8443', true],
			['http://kernel.example:2718', false],
		] as const)('partitions the kernel cookie for %s: %s', async (url, partitioned) => {
			const { instance, calls } = makeFakeSandbox();
			instance.prepareExposure = async () => ({ url });
			instance.exposePort = async () => ({ url });
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...provisionOptions,
				kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
				cookiePartitioned: true,
			});
			expect(calls.startProcess[0].cmd).toMatch(
				new RegExp(`^\\(export MARIMO_SERVER_SESSION_COOKIE_PARTITIONED=${partitioned}; `),
			);
		});

		it('does not set the cookie policy for tokenless sessions', async () => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...provisionOptions,
				cookiePartitioned: true,
			});
			expect(calls.startProcess[0].cmd).not.toContain('MARIMO_SERVER_SESSION_COOKIE_PARTITIONED');
		});

		it('names the owner to the provider, project and user', async () => {
			const { instance } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			const userId = UserId.parse('user_owner');

			await new SandboxProvisioner(compute).provision({
				sandboxId,
				projectId,
				userId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
			});

			expect(compute.lastCreateOptions?.owner).toEqual({ projectId, userId });
		});

		it('runs resolved launch setup before starting the kernel', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				...provisionOptions,
				entryNotebook: 'apps/dash.py',
				launchStrategy: 'uv-script-pins',
			});

			// Notebook pins apply last; their export prunes marimo so the image owns it.
			const cmd = calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			const order = [
				cmd.indexOf('uv sync --inexact'),
				cmd.indexOf("uv export --script 'apps/dash.py'"),
				cmd.lastIndexOf('uv pip install'),
			];
			expect(Math.min(...order)).toBeGreaterThanOrEqual(0);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			expect(cmd).toContain('--prune marimo');
			expect(cmd).toContain('--no-install-package marimo');
			expect(cmd).not.toContain('MARIMOHUB_MARIMO_VERSION');
			expect(cmd).not.toContain('marimo==');
			expect(calls.startProcess[0].cmd).toContain("marimo --quiet edit 'apps/dash.py'");
			expect(calls.startProcess[0].cmd).not.toContain('export PYTHONPATH');
			expect(calls.setEnvVars).toContainEqual({ PYTHONPATH: MOUNT_PATH });
			expect(calls.startProcess[0].cmd).not.toContain('uv sync');
		});

		it('writes session files before the launch strategy resolves', async () => {
			const { instance, calls } = makeFakeSandbox();
			const strategy = deferred<'uv-script-pins'>();
			const writeFiles = instance.writeFiles.bind(instance);
			vi.spyOn(instance, 'writeFiles').mockImplementationOnce(async (files) => {
				const result = await writeFiles(files);
				expect(calls.exec.length).toBeGreaterThan(0);
				expect(calls.startProcess).toEqual([]);
				strategy.resolve('uv-script-pins');
				return result;
			});
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...provisionOptions,
				entryNotebook: 'apps/dash.py',
				launchStrategy: strategy.promise,
				sessionEnv: { files: [{ path: '/config', content: 'configured' }] },
			});
			expect(instance.writeFiles).toHaveBeenCalled();
			expect(
				calls.exec.some((command) => command.includes("uv export --script 'apps/dash.py'")),
			).toBe(true);
			expect(calls.startProcess[0].cmd).toContain("marimo --quiet edit 'apps/dash.py'");
		});

		it.each(['provision', 'prepare'] as const)(
			'%s cleans up a strategy rejection that arrives before boot finishes',
			async (operation) => {
				const { instance, calls } = makeFakeSandbox();
				const ready = deferred<void>();
				const started = deferred<void>();
				instance.ready = () => {
					started.resolve();
					return ready.promise;
				};
				const strategy = deferred<'uv-script-pins'>();
				const error = new Error('strategy unavailable');
				const pending = new SandboxProvisioner(fakeComputeFrom(instance))[operation]({
					...provisionOptions,
					launchStrategy: strategy.promise,
				});
				const rejected = expect(pending).rejects.toBe(error);
				await started.promise;
				try {
					strategy.reject(error);
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(calls.startProcess).toEqual([]);
				} finally {
					ready.resolve();
				}
				await rejected;
				expect(calls.destroy).toBe(1);
				expect(calls.startProcess).toEqual([]);
				expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
			},
		);

		it.each([
			{ operation: 'provision', first: 'load' },
			{ operation: 'provision', first: 'inject' },
			{ operation: 'prepare', first: 'load' },
			{ operation: 'prepare', first: 'inject' },
		] as const)(
			'$operation waits for workspace loading and injection before strategy failure cleanup ($first first)',
			async ({ operation, first }) => {
				const { instance, calls } = makeFakeSandbox();
				const work = { load: deferred<void>(), inject: deferred<void>() };
				const started = { load: deferred<void>(), inject: deferred<void>() };
				vi.spyOn(instance, 'mountBucket').mockImplementation(async () => {
					started.load.resolve();
					await work.load.promise;
				});
				vi.spyOn(instance, 'setEnvVars').mockImplementation(async () => {
					started.inject.resolve();
					await work.inject.promise;
				});
				const strategy = deferred<'uv-script-pins'>();
				const error = new Error('strategy unavailable');
				const onSandboxDestroyed = vi.fn();
				const pending = new SandboxProvisioner(fakeComputeFrom(instance))[operation]({
					...provisionOptions,
					launchStrategy: strategy.promise,
					sessionEnv: { vars: { TOKEN: 'secret' } },
					onSandboxDestroyed,
				});
				const rejected = expect(pending).rejects.toBe(error);
				await Promise.all([started.load.promise, started.inject.promise]);
				try {
					strategy.reject(error);
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(calls.destroy).toBe(0);
					work[first].resolve();
					await new Promise((resolve) => setTimeout(resolve, 0));
					expect(calls.destroy).toBe(0);
					expect(onSandboxDestroyed).not.toHaveBeenCalled();
				} finally {
					work.load.resolve();
					work.inject.resolve();
					await rejected;
				}
				expect(calls.destroy).toBe(1);
				expect(onSandboxDestroyed).toHaveBeenCalledOnce();
				expect(calls.startProcess).toEqual([]);
				expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
			},
		);

		it('records setup step timings and logs bounded uv output when setup is slow', async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date('2026-08-26T13:47:00Z'));
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const { instance: base, calls } = makeFakeSandbox();
				const instance: SandboxInstance = {
					...base,
					async exec(command, options) {
						if (!command.includes('uv sync')) return base.exec(command, options);
						calls.exec.push(command);
						vi.setSystemTime(Date.now() + 2_100);
						return {
							success: true,
							stdout: '',
							stderr: [
								'__MARIMOHUB_SETUP__ step pyproject_layer 1000000000',
								'x'.repeat(5_000),
								'Resolved 42 packages in 1.5s',
								'Prepared 12 packages in 0.4s',
								'Installed 12 packages in 0.1s',
								'__MARIMOHUB_SETUP__ complete 3100000000',
							].join('\n'),
						};
					},
				};

				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				});

				expect(result.timings).toMatchObject({
					setup_pyproject_layer: 2_100,
				});
				expect(calls.exec.find((command) => command.includes('uv sync'))).toContain(
					'__MARIMOHUB_SETUP__ step pyproject_layer',
				);

				expect(warn).toHaveBeenCalledOnce();
				const record = JSON.parse(String(warn.mock.calls[0][0])) as Record<string, unknown>;
				expect(record).toMatchObject({
					level: 'warn',
					event: 'sandbox_setup_slow',
					provision_setup_ms: 2_100,
					provision_setup_pyproject_layer_ms: 2_100,
				});
				const stderrTail = String(record.setup_stderr_tail);
				expect(new TextEncoder().encode(stderrTail).byteLength).toBeLessThanOrEqual(4_096);
				expect(stderrTail).toContain('Installed 12 packages in 0.1s');
			} finally {
				vi.useRealTimers();
				warn.mockRestore();
			}
		});

		it('defaults to the project-managed env when no launch strategy is given', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
			});

			const cmd = calls.exec.find((command) => command.includes('uv sync --inexact'))!;
			expect(cmd).toContain('uv sync --inexact');
			expect(cmd).not.toContain('uv export');
			expect(cmd).not.toContain('marimohub-script-requirements.txt');
		});

		it('installs agent instructions in the adapter home before starting the session', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.getHomeDirectory = async () => '/home/custom';
			const exec = instance.exec;
			instance.exec = async (cmd, options) => {
				if (cmd.includes('# marimohub-agent-context-install'))
					calls.sequence.push('installAgentContext');
				return exec(cmd, options);
			};
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: {
					files: [{ path: '.claude/CLAUDE.md', content: 'Use polars.', relativeTo: 'home' }],
				},
			});
			const payload = calls.writeFiles
				.flat()
				.find((file) => file.path.startsWith('/tmp/.marimohub-agent-context-'));
			expect(payload).toBeDefined();
			expect(JSON.parse(String(payload!.content))).toMatchObject({
				home: '/home/custom',
				files: [{ path: '.claude/CLAUDE.md', content: 'Use polars.' }],
			});
			expect(calls.startProcess).toHaveLength(1);
			expect(calls.sequence).toEqual([
				'setEnvDefaults',
				'writeFiles',
				'installAgentContext',
				'startProcess',
			]);
		});

		it('injects environment variables while agent HOME lookup is pending', async () => {
			const { instance, calls } = makeFakeSandbox();
			const home = deferred<string>();
			instance.getHomeDirectory = () => home.promise;
			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: {
					vars: { TEAM_SETTING: 'value' },
					defaults: { MARIMO_SETTING: 'default' },
					files: [{ path: '.claude/CLAUDE.md', content: 'instructions', relativeTo: 'home' }],
				},
			});
			try {
				await vi.waitFor(() => {
					expect(calls.setEnvVars).toContainEqual({ TEAM_SETTING: 'value' });
					expect(calls.setEnvDefaults).toContainEqual({
						MARIMO_SERVER_TRANSPORT: 'sse',
						MARIMO_SETTING: 'default',
					});
				});
				expect(calls.startProcess).toEqual([]);
			} finally {
				home.resolve('/home/appuser');
				await provision;
			}
		});

		it('clears agent context and presentation inherited from a filesystem snapshot', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				restoreFilesystemSnapshotId: 'previous',
			});
			expect(calls.setEnvVars).toContainEqual({
				MARIMOHUB_AGENT_CONTEXT_DIR: '',
				XDG_CONFIG_HOME: '/tmp/marimohub-config',
				_MARIMO_APP_OVERLOAD_HTML_HEAD_FILE: 'None',
			});
			expect(calls.writeFiles.flat()).toContainEqual({
				path: '/tmp/marimohub-config/marimo/marimo.toml',
				content: '',
			});
		});

		it.each(['home lookup', 'manifest read', 'cleanup', 'file write'] as const)(
			'does not start a session when agent context %s fails',
			async (failure) => {
				const { instance, calls } = makeFakeSandbox();
				instance.getHomeDirectory = async () => {
					if (failure === 'home lookup') throw new Error('home unavailable');
					return '/home/appuser';
				};
				const exec = instance.exec;
				instance.exec = async (cmd, options) =>
					(failure === 'cleanup' || failure === 'manifest read') &&
					cmd.includes('# marimohub-agent-context-install')
						? {
								success: false,
								stdout: failure === 'manifest read' ? 'invalid_manifest' : 'io_error',
								stderr: '',
								error: { code: 'COMMAND_FAILED' },
							}
						: exec(cmd, options);
				const write = instance.writeFiles;
				instance.writeFiles = async (files) => {
					if (
						failure === 'file write' &&
						files.some((file) => file.path.startsWith('/tmp/.marimohub-agent-context-'))
					)
						throw new Error('disk full');
					await write(files);
				};
				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						sandboxId,
						projectId,
						notebookId,
						hostname: 'localhost',
						bucket: bucketConfig,
						restoreFilesystemSnapshotId: 'previous',
						sessionEnv: {
							files: [{ path: '.claude/CLAUDE.md', content: 'instructions', relativeTo: 'home' }],
						},
					}),
				).rejects.toThrow('injecting session credentials');
				expect(calls.startProcess).toEqual([]);
				expect(calls.destroy).toBe(1);
			},
		);

		it('accepts sessionEnv as a promise, injecting it once resolved', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: Promise.resolve({
					vars: { A: '1' },
					files: [{ path: '/creds', content: 'hi' }],
				}),
			});

			expect(calls.writeFile).toContainEqual({ path: '/creds', content: 'hi' });
			expect(calls.setEnvVars).toContainEqual({ A: '1' });
		});

		it('forwards the resolved base image to provider.create', async () => {
			const { instance } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			const provisioner = new SandboxProvisioner(compute);

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				image: 'ghcr.io/marimo/custom:1',
			});

			expect(compute.lastCreateOptions).toEqual({
				reuse: false,
				owner: { projectId },
				image: 'ghcr.io/marimo/custom:1',
			});
		});

		it('forwards a user home to sandbox creation', async () => {
			const { instance } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			const provisioner = new SandboxProvisioner(compute);
			const userHome = { key: 'ada@example.com', path: '/mnt/ada@example.com' };

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				userHome,
			});

			expect(compute.lastCreateOptions).toEqual({ reuse: false, owner: { projectId }, userHome });
		});

		it('destroys the sandbox when a sessionEnv promise rejects (fail-closed creds)', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					sessionEnv: Promise.reject(new Error('secret_resolution_failed')),
				}),
			).rejects.toThrow('secret_resolution_failed');

			expect(calls.destroy).toBe(1);
		});

		it('does not run environment setup if credential injection fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.setEnvVars = async () => {
				throw new Error('credential_write_failed');
			};
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					sessionEnv: { vars: { A: '1' } },
				}),
			).rejects.toThrow('Failed to start sandbox while injecting session credentials');
			expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('merges adapter-drained timings onto the result as reachable_*', async () => {
			const { instance } = makeFakeSandbox();
			// Simulate CoreWeave surfacing its lazy create/find split (hidden in `reachable`).
			instance.drainTimings = () => ({ create: 42, find: 7 });
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
			});

			expect(result.timings.reachable_create).toBe(42);
			expect(result.timings.reachable_find).toBe(7);
		});

		it('excludes warm claim telemetry while retaining provisioning telemetry', async () => {
			const { instance, calls } = makeFakeSandbox();
			let timings: Record<string, number> = { find: 42 };
			let drainedExecs = 0;
			instance.drainTimings = () => {
				const recorded = timings;
				timings = {};
				return recorded;
			};
			instance.drainCounters = () => {
				const execs = calls.exec.length - drainedExecs;
				drainedExecs = calls.exec.length;
				return { execs };
			};
			instance.ready = async () => {
				timings.boot = 7;
			};
			await instance.exec('true');
			const claimExecs = calls.exec.length;

			const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				existingSandbox: instance,
			});

			expect(result.timings).not.toHaveProperty('reachable_find');
			expect(result.timings.reachable_boot).toBe(7);
			expect(result.counters.execs).toBeGreaterThan(0);
			expect(result.counters.execs).toBe(calls.exec.length - claimExecs);
		});

		it('installs the HTML auto-export policy for editors without the notebook bridge', async () => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				htmlSnapshots: false,
			});
			expect(calls.startProcess[0].cmd).toContain(
				"python3 -I '/tmp/marimohub-html-snapshot-policy'",
			);
			expect(calls.writeFiles.flat().map((file) => file.path)).toContain(
				'/tmp/marimohub-html-snapshot-policy/__main__.py',
			);
		});

		it('passes --asset-url when assetUrl is set', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const assetUrl = 'https://cdn.jsdelivr.net/npm/@marimo-team/frontend@{version}/dist';

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				assetUrl,
			});

			expect(calls.startProcess[0].cmd).toContain(`--asset-url='${assetUrl}'`);
		});

		it('restores two streams on a claimed sandbox before starting the kernel deadline', async () => {
			vi.useFakeTimers();
			try {
				const { instance, calls } = makeFakeSandbox();
				const bucketHandle = new MemoryBucket();
				const nb = paths.project(projectId).notebook(notebookId);
				const bytes = new Uint8Array(9 * 1024 * 1024);
				for (const path of ['a.bin', 'b.bin'])
					await bucketHandle.put(nb.workspaceFile(path), bytes);
				Object.assign(bucketHandle, {
					getStream: async (key: string) => ({
						...(await bucketHandle.head(key)),
						body: new ReadableStream({
							start(controller) {
								controller.enqueue(bytes);
								controller.close();
							},
						}),
					}),
				});
				let restored = 0;
				instance.writeFileStream = async (_path, chunks) => {
					for await (const chunk of chunks) restored += chunk.byteLength;
					await new Promise((resolve) => setTimeout(resolve, 65_000));
				};
				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: { ...bucketConfig, mountable: false },
					bucketHandle,
					workspaceLoadMode: 'copy-only',
					existingSandbox: instance,
					startupTimeoutMs: Millis.seconds(60),
				});
				await vi.advanceTimersByTimeAsync(64_999);
				expect(restored).toBe(2 * bytes.length);
				expect(calls.startProcess).toHaveLength(0);
				await vi.advanceTimersByTimeAsync(1);
				await provision;
				expect(calls.waitForPortOptions).toEqual([{ timeout: 60_000 }]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('gives the remaining startup timeout to the kernel port wait', async () => {
			const defaulted = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(defaulted.instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
			});
			expect(defaulted.calls.waitForPortOptions).toHaveLength(1);
			const defaultTimeout = defaulted.calls.waitForPortOptions[0]!.timeout;
			expect(defaultTimeout).toBeGreaterThan(119_000);
			expect(defaultTimeout).toBeLessThanOrEqual(120_000);

			vi.useFakeTimers();
			try {
				const configured = makeFakeSandbox();
				const exec = configured.instance.exec.bind(configured.instance);
				configured.instance.exec = async (command, options) => {
					const result = await exec(command, options);
					if (command.includes('uv sync --inexact')) {
						await new Promise((resolve) => setTimeout(resolve, 30_000));
					}
					return result;
				};

				const provision = new SandboxProvisioner(fakeComputeFrom(configured.instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					startupTimeoutMs: Millis.seconds(300),
				});
				await vi.advanceTimersByTimeAsync(30_000);
				await provision;

				const setupIndex = configured.calls.exec.findIndex((command) =>
					command.includes('uv sync --inexact'),
				);
				expect(setupIndex).toBeGreaterThanOrEqual(0);
				expect(configured.calls.execOptions[setupIndex]?.timeout).toBe(300_000);
				expect(configured.calls.waitForPortOptions).toEqual([{ timeout: 270_000 }]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('starts the Python setup deadline after credential resolution', async () => {
			vi.useFakeTimers();
			try {
				const { instance, calls } = makeFakeSandbox();
				const sessionEnv = deferred<undefined>();
				instance.ready = async () => {};
				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					sessionEnv: sessionEnv.promise,
					startupTimeoutMs: Millis.seconds(1),
				});
				await vi.advanceTimersByTimeAsync(2_000);
				expect(calls.exec.some((command) => command.includes('uv sync'))).toBe(false);
				sessionEnv.resolve(undefined);
				await provision;
				expect(calls.startProcess).toHaveLength(1);
			} finally {
				vi.useRealTimers();
			}
		});

		it('names the startup timeout (and the config var) when the port wait consumes the full window', async () => {
			const { instance } = makeFakeSandbox({
				failWaitForPort: new Error('timed out after 0ms'),
				logs: { stdout: 'Resolved 42 packages', stderr: '' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			// A 0ms window means the (instant) rejection has already consumed it, so
			// the deadline classification triggers without waiting out a real timeout.
			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					startupTimeoutMs: Millis.of(0),
				}),
			).rejects.toThrow(
				/not ready within the 0s startup timeout \(MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS\)[\s\S]*Resolved 42 packages/,
			);
		});

		it('classifies on the attribution line only — appended output echoing "before port" stays a timeout', async () => {
			const { instance } = makeFakeSandbox({
				// An adapter timeout error whose appended process-output tail happens
				// to contain the crash phrase.
				failWaitForPort: new Error(
					'timed out waiting for port 2718 after 0ms.\n' +
						'earlier attempt: process exited (code 1) before port 2718 was ready.',
				),
			});
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					startupTimeoutMs: Millis.of(0),
				}),
			).rejects.toThrow(/startup timeout \(MARIMOHUB_SANDBOX_STARTUP_TIMEOUT_SECONDS\)/);
		});

		it('reads an adapter-attributed crash as a crash even at the deadline', async () => {
			const { instance } = makeFakeSandbox({
				failWaitForPort: new Error('process exited (code 1) before port 2718 was ready.'),
				logs: { stdout: '', stderr: 'boom' },
			});
			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					// 0ms: the whole window is consumed, so only the adapter's "before
					// port" attribution keeps this from reading as a timeout.
					startupTimeoutMs: Millis.of(0),
				})
				.catch((err: unknown) => err);
			expect((failure as Error).message).not.toContain('startup timeout');
			expect((failure as Error).message).toContain('boom');
		});

		it('keeps a pre-deadline kernel crash distinct from a startup timeout', async () => {
			const { instance } = makeFakeSandbox({
				failWaitForPort: new Error('process exited before the port opened'),
				logs: { stdout: '', stderr: 'ModuleNotFoundError: no module named marimo' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const failure = await provisioner
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				})
				.catch((err: unknown) => err);
			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).toContain('starting the marimo kernel');
			expect((failure as Error).message).toContain('ModuleNotFoundError');
			expect((failure as Error).message).not.toContain('startup timeout');
		});

		it('redacts a token-bearing startup URL from captured kernel output', async () => {
			const { instance } = makeFakeSandbox({
				failWaitForPort: new Error('process exited before the port opened'),
				logs: {
					stdout: `Open http://localhost:2718/?access_token=${TEST_KERNEL_AUTH_TOKEN}&mode=edit`,
					stderr: '',
				},
			});

			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
				})
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).toContain('access_token=[REDACTED]&mode=edit');
			expect((failure as Error).message).not.toContain(TEST_KERNEL_AUTH_TOKEN);
		});

		it('injects sessionEnv (files + env) BEFORE starting the kernel', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: {
					vars: { AWS_ACCESS_KEY_ID: 'CWAK', AWS_ENDPOINT_URL_S3: 'https://cwobject.com' },
					files: [{ path: '/var/run/marimohub/wif-token', content: 'eyJ.jwt.sig' }],
				},
			});

			expect(calls.setEnvVars).toEqual([
				{ AWS_ACCESS_KEY_ID: 'CWAK', AWS_ENDPOINT_URL_S3: 'https://cwobject.com' },
			]);
			expect(calls.writeFile).toEqual([
				{ path: '/var/run/marimohub/wif-token', content: 'eyJ.jwt.sig' },
			]);
			// Env + token file must land before the kernel process starts.
			expect(calls.sequence).toEqual([
				'writeFiles',
				'setEnvVars',
				'setEnvDefaults',
				'startProcess',
			]);
		});

		it('batches the kernel token, context, and credentials before launching marimo', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
				contextFile: {
					path: sandboxContextPath(sandboxId),
					content: '{"public_url":"https://hub.example/proxy/route/"}',
				},
				cookiePartitioned: true,
				sessionEnv: { files: [{ path: '/creds', content: 'credential' }] },
			});

			expect(calls.writeFile).toEqual([
				{ path: '/creds', content: 'credential' },
				{
					path: sandboxContextPath(sandboxId),
					content: '{"public_url":"https://hub.example/proxy/route/"}',
				},
				{ path: KERNEL_AUTH_TOKEN_FILE, content: TEST_KERNEL_AUTH_TOKEN },
			]);
			expect(calls.writeFiles).toHaveLength(1);
			expect(calls.sequence).toEqual([
				'writeFiles',
				'setEnvVars',
				'setEnvDefaults',
				'startProcess',
			]);
			expect(calls.startProcess[0].cmd).toContain(
				`--token --token-password-file '${KERNEL_AUTH_TOKEN_FILE}'`,
			);
			expect(calls.startProcess[0].cmd).not.toContain(TEST_KERNEL_AUTH_TOKEN);
			expect(calls.startProcess[0].cmd).toMatch(
				/^\(export MARIMO_SERVER_SESSION_COOKIE_PARTITIONED=true; /,
			);
		});

		it('destroys the sandbox without starting marimo when the token file cannot be written', async () => {
			const { instance, calls } = makeFakeSandbox();
			const writeFiles = instance.writeFiles.bind(instance);
			instance.writeFiles = async (files) => {
				await writeFiles(files);
				if (files.some(({ path }) => path === KERNEL_AUTH_TOKEN_FILE)) {
					throw new Error('token file write denied');
				}
			};

			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
					sessionEnv: { files: [{ path: '/creds', content: 'credential' }] },
				})
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			expect((failure as Error).message).toContain('injecting session credentials');
			expect((failure as Error).message).not.toContain(TEST_KERNEL_AUTH_TOKEN);
			expect(calls.writeFiles).toHaveLength(1);
			expect(calls.writeFiles[0].map((file) => file.path)).toEqual([
				'/creds',
				KERNEL_AUTH_TOKEN_FILE,
			]);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it.each(['', 'not-a-kernel-token'])(
			'rejects an invalid supplied kernel token without starting marimo: %j',
			async (kernelAuthToken) => {
				const { instance, calls } = makeFakeSandbox();

				await expect(
					new SandboxProvisioner(fakeComputeFrom(instance)).provision({
						sandboxId,
						projectId,
						notebookId,
						hostname: 'localhost',
						bucket: bucketConfig,
						kernelAuthToken,
					}),
				).rejects.toThrow('injecting session credentials');
				expect(calls.writeFiles).toHaveLength(0);
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
			},
		);

		it.each([
			KERNEL_AUTH_TOKEN_FILE,
			'/tmp/./.marimohub-kernel-token',
			'/tmp/credentials/../.marimohub-kernel-token',
			'//tmp//.marimohub-kernel-token',
			'/tmp/.marimohub-kernel-token/',
			'/../../tmp/.marimohub-kernel-token',
		])('rejects a session file that targets the reserved kernel token path: %s', async (path) => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
					sessionEnv: { files: [{ path, content: 'overwrite' }] },
				}),
			).rejects.toThrow('injecting session credentials');
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('injects sessionEnv defaults with onlyIfUnset, before the kernel starts', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: { defaults: { XDG_CACHE_HOME: '/tmp/marimohub-cache' } },
			});

			expect(calls.setEnvDefaults).toEqual([
				{ MARIMO_SERVER_TRANSPORT: 'sse', XDG_CACHE_HOME: '/tmp/marimohub-cache' },
			]);
			expect(calls.setEnvVars).toHaveLength(0);
			expect(calls.sequence).toEqual(['setEnvDefaults', 'startProcess']);
		});

		it('defaults to SSE when sessionEnv holds only empty objects', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: { vars: {}, defaults: {}, files: [] },
			});

			expect(calls.setEnvVars).toHaveLength(0);
			expect(calls.setEnvDefaults).toEqual([{ MARIMO_SERVER_TRANSPORT: 'sse' }]);
			expect(calls.sequence).toEqual(['setEnvDefaults', 'startProcess']);
		});

		it('does not call setEnvVars/writeFile when sessionEnv is omitted', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
			});

			expect(calls.setEnvVars).toHaveLength(0);
			expect(calls.writeFile).toHaveLength(0);
			expect(calls.sequence).toEqual(['setEnvDefaults', 'startProcess']);
		});

		it('preserves a project transport override', async () => {
			const { instance, calls } = makeFakeSandbox();
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: { defaults: { MARIMO_SERVER_TRANSPORT: 'ws' } },
			});
			expect(calls.setEnvDefaults).toEqual([{ MARIMO_SERVER_TRANSPORT: 'ws' }]);
		});

		it('fallback path: mountBucket throws -> usedFallback true, restoreWorkspace copies the workspace in', async () => {
			const { instance, calls } = makeFakeSandbox({ failMount: true });
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			// Seed the bucket handle so the fallback copy has a workspace to restore.
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.code, 'import marimo as mo');
			await bucketHandle.put(nb.deps, '[project]\nname = "nb"');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
			});

			expect(result.usedFallback).toBe(true);
			expect(result.url).toBe(EXPOSED_URL);

			// Fallback restored both workspace files into the mount path, in one batched
			// write of raw bytes (no per-file base64/temp-file dance).
			const restored = calls.writeFiles.flat().map((f) => f.path);
			expect(restored).toContain(`${MOUNT_PATH}/notebook.py`);
			expect(restored).toContain(`${MOUNT_PATH}/pyproject.toml`);
			// marimo still started after the fallback copy.
			expect(calls.startProcess).toHaveLength(1);
		});

		it('never attempts the mount when the backend advertises supportsBucketMount: false', async () => {
			const { instance: base, calls } = makeFakeSandbox({ failMount: true });
			const instance = { ...base, supportsBucketMount: false };
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.code, 'import marimo as mo');
			await bucketHandle.put(nb.deps, '[project]\nname = "nb"');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
			});

			expect(result.usedFallback).toBe(true);
			expect(calls.mountBucket).toHaveLength(0);
		});

		it('never attempts the mount when storage has no mount configuration', async () => {
			const { instance: base, calls } = makeFakeSandbox({ failMount: true });
			const instance = { ...base, supportsBucketMount: true };
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.code, 'import marimo as mo');
			await bucketHandle.put(nb.deps, '[project]\nname = "nb"');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: { ...bucketConfig, mountable: false },
				bucketHandle,
			});

			expect(result.usedFallback).toBe(true);
			expect(calls.mountBucket).toHaveLength(0);
		});

		it('does not hide a mount failure when the backend advertises mount support', async () => {
			const { instance: base, calls } = makeFakeSandbox({ failMount: true });
			const instance = { ...base, supportsBucketMount: true };
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle: new MemoryBucket(),
				}),
			).rejects.toThrow('Failed to start sandbox while mounting the notebook workspace');
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.writeFiles).toHaveLength(0);
			expect(calls.startProcess).toHaveLength(0);
		});

		// A command round-trip is the dominant unit of startup cost on a remote
		// backend (~220ms each on CoreWeave), so these lock in the count.
		describe('command round-trips', () => {
			it('uses combined launch after checked setup and keeps phase timings', async () => {
				const { instance, calls } = makeFakeSandbox();
				instance.ready = async () => {};
				let launchOptions: Parameters<NonNullable<SandboxInstance['launchProcess']>>[1] | undefined;
				instance.launchProcess = async (command, options) => {
					launchOptions = options;
					return {
						success: true,
						process: await instance.startProcess(command, { cwd: options.cwd }),
						timings: { setup: 0, start: 3, waitport: 17 },
					};
				};

				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				});

				expect(calls.exec).toHaveLength(1);
				expect(calls.exec[0]).toContain('uv sync');
				expect(calls.startProcess).toHaveLength(1);
				expect(result.timings).toMatchObject({
					setup: expect.any(Number),
					start: 3,
					waitport: 17,
				});
				expect(launchOptions?.setup).toBeUndefined();
				expect(launchOptions?.startupTimeout).toBeLessThanOrEqual(120_000);
			});

			it('a dependency-free copy-path provision needs no setup exec', async () => {
				const { instance, calls } = makeFakeSandbox({ failMount: true });
				const bucketHandle = new MemoryBucket();
				const nb = paths.project(projectId).notebook(notebookId);
				await bucketHandle.put(nb.code, 'import marimo as mo');
				await bucketHandle.put(nb.workspaceFile('data/cars.csv'), 'a,b\n1,2\n');
				// `ready()` stands in for an adapter that resolves lazily (CoreWeave).
				instance.ready = async () => {};

				await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
				});

				// writeFiles creates parents and ready() replaces the reachability exec.
				expect(calls.exec).toEqual([]);
				expect(calls.startProcess).toHaveLength(1);
			});

			it('prefers ready() over a no-op exec, and falls back when absent', async () => {
				const withReady = makeFakeSandbox();
				let readied = 0;
				withReady.instance.ready = async () => {
					readied++;
				};
				await new SandboxProvisioner(fakeComputeFrom(withReady.instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				});
				expect(readied).toBe(1);
				expect(withReady.calls.exec).not.toContain('true');

				const withoutReady = makeFakeSandbox();
				await new SandboxProvisioner(fakeComputeFrom(withoutReady.instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				});
				expect(withoutReady.calls.exec).toContain('true');
			});

			it('checks launch setup before starting the kernel process', async () => {
				const { instance, calls } = makeFakeSandbox();
				instance.ready = async () => {};
				const exec = instance.exec.bind(instance);
				const startProcess = instance.startProcess.bind(instance);
				let setupComplete = false;
				instance.exec = async (command, options) => {
					const result = await exec(command, options);
					if (command.includes('uv sync')) setupComplete = true;
					return result;
				};
				instance.startProcess = async (command, options) => {
					expect(setupComplete).toBe(true);
					return startProcess(command, options);
				};

				await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				});

				expect(calls.exec).toHaveLength(1);
				expect(calls.exec[0]).toContain('uv sync');
				expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
				expect(calls.startProcess[0].cmd).not.toContain('uv sync');
			});
		});

		it('reports a checked setup failure without starting the kernel', async () => {
			const { instance: base, calls } = makeFakeSandbox();
			const instance: SandboxInstance = {
				...base,
				async exec(command) {
					if (!command.includes('uv sync')) return base.exec(command);
					calls.exec.push(command);
					return {
						success: false,
						stdout: '',
						stderr: 'failed to remove directory: Permission denied',
						error: { code: 'COMMAND_FAILED' },
					};
				},
			};

			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				})
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({
				name: 'PythonEnvironmentSetupError',
				code: 'PYTHON_ENV_SETUP_FAILED',
				status: 503,
			});

			expect((failure as Error).message).toContain('does not allow replacing');
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('stops a hanging environment setup at the shared startup deadline', async () => {
			vi.useFakeTimers();
			const pendingSetup = deferred<ExecResult>();
			try {
				const { instance, calls } = makeFakeSandbox();
				const exec = instance.exec.bind(instance);
				instance.exec = (command, options) =>
					command.includes('uv sync') ? pendingSetup.promise : exec(command, options);

				const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					startupTimeoutMs: Millis.seconds(1),
				});
				const failure = expect(provision).rejects.toThrow(
					'Failed to prepare the notebook Python environment within the 1s startup timeout',
				);
				await vi.advanceTimersByTimeAsync(1_000);

				await failure;
				expect(calls.startProcess).toHaveLength(0);
				expect(calls.destroy).toBe(1);
			} finally {
				pendingSetup.resolve({ success: true, stdout: '', stderr: '' });
				vi.useRealTimers();
			}
		});

		it('surfaces a setup failure after credential injection', async () => {
			const { instance: base, calls } = makeFakeSandbox();
			const sessionEnv = deferred<undefined>();
			const instance: SandboxInstance = {
				...base,
				async exec(command, options) {
					if (!command.includes('uv sync')) return base.exec(command, options);
					calls.exec.push(command);
					calls.execOptions.push(options);
					return {
						success: false,
						stdout: '',
						stderr: 'resolution failed',
						error: { code: 'COMMAND_FAILED' },
					};
				},
			};

			const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: sessionEnv.promise,
			});

			sessionEnv.resolve(undefined);
			await expect(provision).rejects.toMatchObject({ code: 'PYTHON_ENV_SETUP_FAILED' });
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		}, 1_000);

		it.each([
			[
				'a malformed pyproject',
				'tomllib.TOMLDecodeError: Invalid value (at end of document)',
				'pyproject.toml could not be parsed',
			],
			[
				'a missing TOML parser',
				"ModuleNotFoundError: No module named 'tomllib'",
				'sandbox Python does not include the tomllib parser',
			],
		])('classifies %s as a checked setup failure', async (_case, stderr, expectedMessage) => {
			const { instance: base, calls } = makeFakeSandbox();
			const instance: SandboxInstance = {
				...base,
				async exec(command) {
					if (!command.includes('uv sync')) return base.exec(command);
					calls.exec.push(command);
					return {
						success: false,
						stdout: '',
						stderr,
						error: { code: 'COMMAND_FAILED' },
					};
				},
			};

			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				})
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({ code: 'PYTHON_ENV_SETUP_FAILED', status: 503 });
			expect((failure as Error).message).toContain(expectedMessage);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('mount failure without a bucket handle rejects instead of starting an empty workspace', async () => {
			const { instance, calls } = makeFakeSandbox({ failMount: true });
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				}),
			).rejects.toThrow(/mounting the notebook workspace/i);

			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('copy-only mode skips mount and launches the configured entry notebook', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.workspaceFile('apps/my_app.py'), 'import marimo as mo');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				entryNotebook: 'apps/my_app.py',
				workspaceLoadMode: 'copy-only',
			});

			expect(result.usedFallback).toBe(true);
			expect(calls.mountBucket).toHaveLength(0);
			expect(calls.writeFiles.flat().some((f) => f.path.endsWith('apps/my_app.py'))).toBe(true);
			expect(calls.startProcess[0].cmd).toContain("marimo --quiet edit 'apps/my_app.py'");
		});

		it('restores a packed synced workspace without listing or fetching individual files', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			const archive = new Uint8Array([80, 75, 3, 4]);
			await bucketHandle.put(version.workspaceArchive, archive);
			await bucketHandle.put(version.workspaceFile('app.py'), 'canonical');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			const list = vi.spyOn(bucketHandle, 'list');
			const get = vi.spyOn(bucketHandle, 'get');

			const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
				workspaceArchive: version.workspaceArchive,
			});

			expect(list).not.toHaveBeenCalled();
			expect(get).toHaveBeenCalledExactlyOnceWith(version.workspaceArchive);
			expect(calls.writeFiles).toHaveLength(1);
			expect(calls.writeFiles[0]).toHaveLength(2);
			expect(
				calls.writeFiles[0].every(({ path }) =>
					path.startsWith(`${MOUNT_PATH}/.marimohub-packed-restore/`),
				),
			).toBe(true);
			expect(calls.writeFile.some((file) => file.path.endsWith('app.py'))).toBe(false);
			expect(calls.exec.some((command) => command.startsWith('python3 '))).toBe(true);
			expect(calls.exec.find((command) => command.startsWith('python3 '))).toMatch(/ 1 ''$/);
			expect(
				calls.exec.some((command) =>
					command.includes("git config --global --add safe.directory '/workspace'"),
				),
			).toBe(true);
			expect(result.counters).toMatchObject({
				files_objects: 1,
				files_bytes: archive.byteLength,
				files_archive_used: 1,
				files_archive_missing: 0,
				files_archive_failed: 0,
				files_archive_bytes: archive.byteLength,
			});
		});

		it('does not bypass the mount strategy when an archive is passed outside copy-only mode', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));
			const get = vi.spyOn(bucketHandle, 'get');

			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceArchive: version.workspaceArchive,
			});

			expect(get).not.toHaveBeenCalledWith(version.workspaceArchive);
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.exec.some((command) => command.startsWith('python3 '))).toBe(false);
		});

		it('falls back to canonical objects when the packed workspace is absent', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'canonical');

			const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				workspaceArchive: version.workspaceArchive,
			});

			expect(calls.writeFile).toContainEqual({
				path: `${MOUNT_PATH}/app.py`,
				content: expect.anything(),
			});
			expect(result.counters).toMatchObject({
				files_archive_used: 0,
				files_archive_missing: 1,
				files_archive_failed: 0,
			});
		});

		it('cleans up and falls back when packed extraction fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			const exec = instance.exec.bind(instance);
			instance.exec = async (command, options) => {
				const result = await exec(command, options);
				return command.startsWith('python3 ')
					? {
							success: false,
							stdout: '',
							stderr: 'invalid archive',
							error: { code: 'COMMAND_FAILED' },
						}
					: result;
			};
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceArchive, new Uint8Array([1, 2, 3]));
			await bucketHandle.put(version.workspaceFile('app.py'), 'canonical');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});

			try {
				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					workspaceArchive: version.workspaceArchive,
				});

				expect(calls.exec.some((command) => command.startsWith('rm -rf -- '))).toBe(true);
				expect(calls.writeFile).toContainEqual({
					path: `${MOUNT_PATH}/app.py`,
					content: expect.anything(),
				});
				expect(result.counters).toMatchObject({
					files_archive_used: 0,
					files_archive_missing: 0,
					files_archive_failed: 1,
				});
			} finally {
				log.mockRestore();
			}
		});

		it('falls back to canonical objects when fetching the packed archive fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'canonical');
			const realGet = bucketHandle.get.bind(bucketHandle);
			vi.spyOn(bucketHandle, 'get').mockImplementation((key) => {
				if (key === version.workspaceArchive) throw new Error('archive read unavailable');
				return realGet(key);
			});
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});

			try {
				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					workspaceArchive: version.workspaceArchive,
				});

				expect(calls.writeFile).toContainEqual({
					path: `${MOUNT_PATH}/app.py`,
					content: expect.anything(),
				});
				expect(result.counters).toMatchObject({
					files_archive_used: 0,
					files_archive_missing: 0,
					files_archive_failed: 1,
				});
			} finally {
				log.mockRestore();
			}
		});

		it('classifies a combined-launch setup failure the same way', async () => {
			const { instance, calls } = makeFakeSandbox();
			instance.launchProcess = async () => ({
				success: false,
				reason: 'setup_exit',
				exitCode: 2,
				stdout: '',
				stderr: 'TOMLDecodeError: Invalid value',
				timings: { setup: 7, start: 2, waitport: 0 },
			});

			const failure = await new SandboxProvisioner(fakeComputeFrom(instance))
				.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				})
				.catch((error: unknown) => error);

			expect(failure).toMatchObject({ code: 'PYTHON_ENV_SETUP_FAILED', status: 503 });
			expect((failure as Error).message).toContain('pyproject.toml could not be parsed');
			expect(calls.destroy).toBe(1);
		});

		it('restores pull-source Git metadata into the workspace .git directory', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			await bucketHandle.put(version.gitFile('objects/pack/pack-a.pack'), 'pack');
			await bucketHandle.put(version.gitFile('hooks/post-checkout'), '#!/bin/sh\n');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				entryNotebook: 'app.py',
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
			});

			const restored = calls.writeFiles.flat().map((file) => file.path);
			expect(restored).toContain(`${MOUNT_PATH}/app.py`);
			expect(restored).toContain(`${MOUNT_PATH}/.git/HEAD`);
			expect(restored).toContain(`${MOUNT_PATH}/.git/objects/pack/pack-a.pack`);
			expect(restored.some((path) => path.includes('/.git/hooks'))).toBe(false);
			expect(result.counters).toMatchObject({ files_objects: 4 });
			expect(
				calls.exec.some((command) =>
					command.includes("git config --global --add safe.directory '/workspace'"),
				),
			).toBe(true);
		});

		it('restores a subtree pull source beside the repository Git directory', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				entryNotebook: 'app.py',
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
				gitRootPath: 'python/apps',
			});

			const restored = calls.writeFiles.flat().map((file) => file.path);
			expect(restored).toContain(`${MOUNT_PATH}/python/apps/app.py`);
			expect(restored).toContain(`${MOUNT_PATH}/.git/HEAD`);
			expect(result.counters).toMatchObject({ files_objects: 3 });
			const gitCommands = calls.exec.filter((command) => command.includes('safe.directory'));
			expect(gitCommands).toHaveLength(1);
			expect(gitCommands[0]).toContain("git config --global --add safe.directory '/workspace'\n");
			expect(gitCommands[0]).toContain(
				"cd '/workspace' && git -c 'safe.directory=/workspace' sparse-checkout set --cone -- 'python/apps'",
			);
			const sparseCheckout = calls.exec.findIndex((command) => command.includes('sparse-checkout'));
			expect(calls.execOptions[sparseCheckout]?.timeout).toBe(60_000);
			expect(calls.startProcess[0].options?.cwd).toBe(`${MOUNT_PATH}/python/apps`);
			expect(calls.startProcess[0].cmd).toContain("marimo --quiet edit 'app.py'");
		});

		it('unpacks a subtree pull source archive with Git metadata at the repository root', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceArchive, new Uint8Array([80, 75, 3, 4]));

			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
				gitRootPath: 'python',
				workspaceArchive: version.workspaceArchive,
			});

			const extract = calls.exec.find((command) => command.startsWith('python3 '));
			expect(extract).toMatch(/ '\/workspace' 1 'python'$/);
			expect(
				calls.writeFiles[0].every(({ path }) =>
					path.startsWith(`${MOUNT_PATH}/.marimohub-packed-restore/`),
				),
			).toBe(true);
			expect(calls.exec).toContainEqual(
				expect.stringContaining("sparse-checkout set --cone -- 'python'"),
			);
		});

		it('ignores a root path without pull-source Git metadata', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');

			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				entryNotebook: 'app.py',
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitRootPath: 'python',
			});

			expect(calls.writeFiles.flat().map((file) => file.path)).toContain(`${MOUNT_PATH}/app.py`);
			expect(calls.exec.some((command) => command.includes('sparse-checkout'))).toBe(false);
			expect(calls.startProcess[0].options?.cwd).toBe(MOUNT_PATH);
		});

		it('keeps provisioning when the sparse checkout cannot be configured', async () => {
			const { instance, calls } = makeFakeSandbox();
			const exec = instance.exec.bind(instance);
			instance.exec = async (command, options) => {
				const result = await exec(command, options);
				return command.includes('sparse-checkout set')
					? {
							success: false,
							stdout: '',
							stderr: 'git: sparse-checkout is not a git command',
							error: { code: 'COMMAND_FAILED' },
						}
					: result;
			};
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});

			try {
				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					entryNotebook: 'app.py',
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
					gitRootPath: 'python',
				});

				expect(result.url).toBeTruthy();
				expect(calls.destroy).toBe(0);
				expect(calls.startProcess[0].options?.cwd).toBe(`${MOUNT_PATH}/python`);
				expect(log).toHaveBeenCalledWith(expect.stringContaining('git_sparse_checkout_failed'));
			} finally {
				log.mockRestore();
			}
		});

		it('falls back to the subtree layout when packed extraction fails', async () => {
			const { instance, calls } = makeFakeSandbox();
			const exec = instance.exec.bind(instance);
			instance.exec = async (command, options) => {
				const result = await exec(command, options);
				return command.startsWith('python3 ')
					? {
							success: false,
							stdout: '',
							stderr: 'invalid archive',
							error: { code: 'COMMAND_FAILED' },
						}
					: result;
			};
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceArchive, new Uint8Array([1, 2, 3]));
			await bucketHandle.put(version.workspaceFile('app.py'), 'canonical');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});

			try {
				const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
					gitRootPath: 'python',
					workspaceArchive: version.workspaceArchive,
				});

				const restored = calls.writeFiles.flat().map((file) => file.path);
				expect(restored).toContain(`${MOUNT_PATH}/python/app.py`);
				expect(restored).toContain(`${MOUNT_PATH}/.git/HEAD`);
				expect(restored).not.toContain(`${MOUNT_PATH}/app.py`);
				expect(result.counters).toMatchObject({ files_archive_failed: 1 });
				expect(calls.exec).toContainEqual(
					expect.stringContaining("sparse-checkout set --cone -- 'python'"),
				);
			} finally {
				log.mockRestore();
			}
		});

		it('rejects an unsafe root path before touching the sandbox', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');

			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
					gitRootPath: '../escape',
				}),
			).rejects.toThrow('Unsafe workspace root path');

			expect(calls.writeFiles).toHaveLength(0);
			expect(calls.writeFile).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('preserves Git metadata stored in an ordinary copied workspace', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.workspaceFile('.git/HEAD'), 'ref: refs/heads/main\n');

			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
			});

			expect(calls.writeFiles.flat().map((file) => file.path)).toEqual(
				expect.arrayContaining([`${MOUNT_PATH}/app.py`, `${MOUNT_PATH}/.git/HEAD`]),
			);
		});

		it('restores copied workspace and Git metadata concurrently', async () => {
			const { instance: base, calls } = makeFakeSandbox();
			const writeFiles = base.writeFiles.bind(base);
			let inFlight = 0;
			let maxInFlight = 0;
			const instance: SandboxInstance = {
				...base,
				supportsBucketMount: false,
				async writeFiles(files) {
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					await new Promise((resolve) => setTimeout(resolve, 20));
					await writeFiles(files);
					inFlight--;
				},
			};
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.workspaceFile('.git/config'), 'stale');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');

			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
			});

			expect(maxInFlight).toBe(2);
			expect(calls.writeFiles.flat().map((file) => file.path)).toEqual(
				expect.arrayContaining([`${MOUNT_PATH}/app.py`, `${MOUNT_PATH}/.git/HEAD`]),
			);
			expect(calls.writeFiles.flat().map((file) => file.path)).not.toContain(
				`${MOUNT_PATH}/.git/config`,
			);
		});

		it.each([
			{ maxFileBytes: 2, maxTotalBytes: 6, maxFiles: 2 },
			{ maxFileBytes: 3, maxTotalBytes: 5, maxFiles: 2 },
			{ maxFileBytes: 3, maxTotalBytes: 6, maxFiles: 1 },
		])('rejects incomplete session restores after lowering limits: %j', async (workspaceLimits) => {
			const bucketHandle = new MemoryBucket();
			const nb = paths.project(projectId).notebook(notebookId);
			await bucketHandle.put(nb.workspaceFile('a.csv'), '123');
			await bucketHandle.put(nb.workspaceFile('b.csv'), '456');
			const options: ProvisionOptions = {
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: { ...bucketConfig, mountable: false },
				bucketHandle,
				workspaceLimits,
			};
			for (const workspaceLoadMode of ['copy-only', 'mount-or-copy'] as const) {
				const { instance, calls } = makeFsSandbox();
				const start = vi.spyOn(instance, 'startProcess');
				const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
				await expect(provisioner.provision({ ...options, workspaceLoadMode })).rejects.toThrow(
					'restoring the notebook workspace',
				);
				expect(start).not.toHaveBeenCalled();
				expect(calls.destroy).toBe(1);
				expect(await (await bucketHandle.get(nb.workspaceFile('a.csv')))!.text()).toBe('123');
				expect(await (await bucketHandle.get(nb.workspaceFile('b.csv')))!.text()).toBe('456');
			}
			const { instance } = makeFsSandbox();
			const limits = { maxFileBytes: 3, maxTotalBytes: 6, maxFiles: 2 };
			await new SandboxProvisioner(fakeComputeFrom(instance)).prepare({
				...options,
				workspaceLimits: limits,
			});
			await captureWorkspace(
				instance,
				bucketHandle,
				projectId,
				notebookId,
				MOUNT_PATH,
				'workspace',
				undefined,
				undefined,
				limits,
			);
			expect(await (await bucketHandle.get(nb.workspaceFile('a.csv')))!.text()).toBe('123');
			expect(await (await bucketHandle.get(nb.workspaceFile('b.csv')))!.text()).toBe('456');
		});

		it('restores Git objects above the default cap using configured workspace limits', async () => {
			const { instance, calls } = makeFakeSandbox();
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			const size = WORKSPACE_LIMITS.maxFileBytes + 1;
			await bucketHandle.put(version.gitFile('objects/pack/large.pack'), new Uint8Array(size));
			const result = await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				workspaceLoadMode: 'copy-only',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
				workspaceLimits: { maxFileBytes: size, maxTotalBytes: size, maxFiles: 1 },
			});
			const restored = calls.writeFiles
				.flat()
				.find(({ path }) => path === `${MOUNT_PATH}/.git/objects/pack/large.pack`);
			expect(restored?.content).toBeInstanceOf(Uint8Array);
			expect(restored?.content).toHaveLength(size);
			expect(result.counters).toMatchObject({
				files_objects: 2,
				files_bytes: size + new TextEncoder().encode(EMPTY_PYPROJECT).byteLength,
			});
		});

		it('restores Git metadata after a successful workspace mount', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle,
				entryNotebook: 'app.py',
				workspacePrefix: version.workspacePrefix,
				gitPrefix: version.gitPrefix,
			});

			expect(result.usedFallback).toBe(false);
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.writeFiles.flat().map((file) => file.path)).toEqual([`${MOUNT_PATH}/.git/HEAD`]);
			expect(result.counters).toMatchObject({ files_objects: 1 });
		});

		it('fails provisioning when a later Git metadata batch cannot be restored', async () => {
			const { instance, calls } = makeFakeSandbox();
			const writeFiles = instance.writeFiles.bind(instance);
			let gitWriteAttempts = 0;
			const failingInstance: SandboxInstance = {
				...instance,
				async writeFiles(files) {
					await writeFiles(files);
					if (files.some((file) => file.path.includes('/.git/')) && ++gitWriteAttempts > 1) {
						throw new Error('Git pack write failed');
					}
				},
			};
			const provisioner = new SandboxProvisioner(fakeComputeFrom(failingInstance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			await bucketHandle.put(
				version.gitFile('objects/pack/pack-a.pack'),
				new Uint8Array(8 * 1024 * 1024),
			);

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					entryNotebook: 'app.py',
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
				}),
			).rejects.toThrow('restoring Git metadata into the sandbox');
			expect(gitWriteAttempts).toBeGreaterThan(1);
			expect(calls.writeFiles.flat().map((file) => file.path)).toEqual(
				expect.arrayContaining([
					`${MOUNT_PATH}/.git/HEAD`,
					`${MOUNT_PATH}/.git/objects/pack/pack-a.pack`,
				]),
			);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('fails provisioning when the stored Git directory is empty', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					entryNotebook: 'app.py',
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
				}),
			).rejects.toThrow('restoring Git metadata into the sandbox');
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('fails provisioning instead of skipping an unsafe Git metadata path', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const bucketHandle = new MemoryBucket();
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());
			await bucketHandle.put(version.workspaceFile('app.py'), 'import marimo as mo');
			await bucketHandle.put(version.gitFile('HEAD'), 'ref: refs/heads/main\n');
			await bucketHandle.put(`${version.gitPrefix}../config`, 'unsafe');

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					bucketHandle,
					entryNotebook: 'app.py',
					workspaceLoadMode: 'copy-only',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
				}),
			).rejects.toThrow('restoring Git metadata into the sandbox');
			expect(calls.writeFiles.flat().some((file) => file.path.includes('/.git/'))).toBe(false);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('fails provisioning when Git metadata has no bucket handle', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const version = paths.project(projectId).notebook(notebookId).version(createVersionId());

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
					entryNotebook: 'app.py',
					workspacePrefix: version.workspacePrefix,
					gitPrefix: version.gitPrefix,
				}),
			).rejects.toThrow('restoring Git metadata into the sandbox');
			expect(calls.mountBucket).toHaveLength(1);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		});

		it('uses the injected workspace loader selected by workspaceLoadMode', async () => {
			const { instance, calls } = makeFakeSandbox();
			const selected: string[] = [];
			const loaders: WorkspaceLoadStrategies = {
				copyOnly: {
					async load(ctx) {
						selected.push(`copy:${ctx.projectId}:${ctx.notebookId}`);
						return { usedFallback: true, stats: { objectCount: 2, bytes: 40 } };
					},
				},
				mountOrCopy: {
					async load() {
						selected.push('mount');
						return { usedFallback: false };
					},
				},
			};
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance), loaders);

			const result = await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				workspaceLoadMode: 'copy-only',
			});

			expect(result.usedFallback).toBe(true);
			expect(selected).toEqual([`copy:${projectId}:${notebookId}`]);
			expect(calls.mountBucket).toHaveLength(0);
			expect(calls.startProcess).toHaveLength(1);
			// What the copy moved rides the same wide event, so a slow `files` phase is
			// attributable to workspace size rather than guesswork.
			expect(result.counters).toMatchObject({ files_objects: 2, files_bytes: 40 });
		});

		it('reports the compute backend as unavailable when the reachability probe fails', async () => {
			const { instance, calls } = makeFakeSandbox({ failExec: 'true' });
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				}),
			).rejects.toThrow('Sandbox compute backend is not available');

			// Never got past the reachability check.
			expect(calls.mountBucket).toHaveLength(0);
			expect(calls.startProcess).toHaveLength(0);
		});

		it('rethrows the original provisioning error when the cleanup destroy also throws', async () => {
			const { instance: base } = makeFakeSandbox({ failExec: 'true' });
			// Provisioning fails at reachability; the compensating destroy then also
			// throws. The caller must see the original failure, not the destroy error.
			const instance = {
				...base,
				destroy: async () => {
					throw new Error('destroy boom');
				},
			} as unknown as SandboxInstance;
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await expect(
				provisioner.provision({
					sandboxId,
					projectId,
					notebookId,
					hostname: 'localhost',
					bucket: bucketConfig,
				}),
			).rejects.toThrow(/not available/i);
		});
	});

	describe('teardown', () => {
		it('reads the notebook back, cuts a version with HTML + session snapshots, then destroys', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const nb = paths.project(project.id).notebook(created.id);

			const { instance, calls } = makeFakeSandbox({
				files: {
					[`${MOUNT_PATH}/notebook.py`]: 'print(2)  # edited',
					[`${MOUNT_PATH}/pyproject.toml`]: '[project]\nname = "edited"',
					[`${MOUNT_PATH}/__marimo__/notebook.html`]: '<html>output</html>',
					[`${MOUNT_PATH}/__marimo__/session/notebook.py.json`]: '{"version":"1"}',
				},
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'source',
			);

			// Read all four artifacts (code, deps, the two __marimo__ snapshots) back.
			expect(calls.readFile).toContain(`${MOUNT_PATH}/notebook.py`);
			expect(calls.readFile).toContain(`${MOUNT_PATH}/__marimo__/notebook.html`);
			expect(calls.readFile).toContain(`${MOUNT_PATH}/__marimo__/session/notebook.py.json`);

			expect(await env.notebooks.getNotebookContent(project.id, created.id)).toBe(
				'print(2)  # edited',
			);

			// A new version was cut (initial + this one) and source points at it.
			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(2);
			const source = await (await env.bucket.get(nb.source))!.json().then(LocalSourceSchema.parse);
			const ver = nb.version(source.current_version_id);

			// HTML + session snapshots landed in that version's folder, with descriptors.
			expect(
				await (
					await env.bucket.get(
						ver.capture(source.publication!.versions[0].html_snapshot!.capture_id!).html,
					)
				)?.text(),
			).toBe('<html>output</html>');
			expect(
				await (
					await env.bucket.get(
						ver.capture(source.publication!.versions[0].session_snapshot!.capture_id!).session,
					)
				)?.text(),
			).toBe('{"version":"1"}');
			const verMeta = source.publication!.versions[0];
			expect(verMeta.html_snapshot!.size_bytes).toBeGreaterThan(0);
			expect(verMeta.session_snapshot!.size_bytes).toBeGreaterThan(0);

			expect(calls.destroy).toBe(1);
		});

		it('missing required source retains the sandbox without cutting a version', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox(); // sandbox reports no files

			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			await expect(
				retireSandbox(
					provisioner,
					instance,
					env.notebooks,
					env.bucket,
					project.id,
					created.id,
					ACTOR,
					'source',
				),
			).rejects.toBeInstanceOf(SessionPersistenceRequiredError);

			// The last reachable runtime is retained when the required source is missing.
			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(1);
			expect(calls.destroy).toBe(0);
		});

		it('retains the sandbox when critical publication fails', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: '' }, ACTOR);
			const notebook = await env.notebooks.createNotebook(
				project.id,
				{ title: 'N', description: '', code: '# original' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: { '/workspace/notebook.py': '# edited' },
			});
			const commit = vi
				.spyOn(env.notebooks, 'commitSession')
				.mockRejectedValue(new Error('bucket down'));
			await expect(
				retireSandbox(
					new SandboxProvisioner(fakeComputeFrom(instance)),
					instance,
					env.notebooks,
					env.bucket,
					project.id,
					notebook.id,
					ACTOR,
					'source',
				),
			).rejects.toBeInstanceOf(SessionPersistenceRequiredError);
			expect(commit).toHaveBeenCalledOnce();
			expect(calls.destroy).toBe(0);
		});

		it('persistEdits: false destroys without reading back, committing, or snapshotting', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: {
					[`${MOUNT_PATH}/notebook.py`]: 'print(2)  # viewer edit',
					[`${MOUNT_PATH}/__marimo__/notebook.html`]: '<html>output</html>',
				},
			});
			const compute = makeSnapshotCompute(instance, { captureId: 'snap_new' });
			const provisioner = new SandboxProvisioner(compute);

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'workspace',
				undefined,
				{ persistEdits: false },
			);

			expect(calls.readFile).toHaveLength(0);
			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(1);
			expect(await env.notebooks.getFsSnapshot(project.id, created.id)).toBeNull();
			expect(calls.destroy).toBe(1);
		});

		it("workspace mode: captures runtime files into the notebook's workspace, then destroys", async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const nb = paths.project(project.id).notebook(created.id);

			const runtimeFiles = {
				'data/cars.csv': 'a,b\n1,2\n',
				'__marimo__/notebook.html': '<html>output</html>',
				'__marimo__/session/notebook.py.json': '{"version":"1"}',
				'.git/HEAD': 'ref: refs/heads/main\n',
				'.env': 'EXAMPLE=value\n',
				'.gitignore': '*.csv\n',
			};
			const { instance, calls } = makeFsSandbox({
				files: {
					'notebook.py': 'print(2)',
					'pyproject.toml': '[project]',
					...runtimeFiles,
				},
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'workspace',
			);

			for (const [path, content] of Object.entries(runtimeFiles)) {
				expect(await (await env.bucket.get(nb.workspaceFile(path)))?.text()).toBe(content);
			}
			expect(calls.destroy).toBe(1);
		});

		it('stops after critical persistence when optional workspace capture fails', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: '' }, ACTOR);
			const notebook = await env.notebooks.createNotebook(
				project.id,
				{ title: 'N', description: '', code: '# original' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: { '/workspace/notebook.py': '# edited' },
			});
			vi.spyOn(instance, 'listFiles').mockRejectedValue(new Error('workspace unavailable'));
			await retireSandbox(
				new SandboxProvisioner(fakeComputeFrom(instance)),
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				notebook.id,
				ACTOR,
				'workspace',
			);
			expect(await env.notebooks.getNotebookContent(project.id, notebook.id)).toBe('# edited');
			expect(calls.destroy).toBe(1);
		});

		it('still destroys the sandbox when captureFilesystemSnapshot fails (best-effort)', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/notebook.py`]: 'print(2)  # edited' },
			});
			// The snapshot capture API is down; teardown must swallow it and still destroy.
			const compute = makeSnapshotCompute(instance, { failCapture: true });
			const provisioner = new SandboxProvisioner(compute);

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'source',
			);

			expect(calls.destroy).toBe(1);
		});

		it('GitHub teardown destroys without reading back or persisting edits', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const { meta } = await env.notebooks.synced.create(
				project.id,
				{
					title: 'GitHub NB',
					description: 'd',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);
			await env.notebooks.synced.sync(project.id, meta.id, {
				repo: 'org/repo',
				branch: 'main',
				root_path: '',
				commit: 'abc123',
				files: [{ path: 'app.py', bytes: new TextEncoder().encode('print("cached")') }],
			});
			const { instance, calls } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/app.py`]: 'print("edited")' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				meta.id,
				ACTOR,
				'workspace',
			);

			expect(calls.readFile).toHaveLength(0);
			expect(calls.destroy).toBe(1);
			expect(await env.notebooks.getNotebookContent(project.id, meta.id)).toBe('print("cached")');
			expect(await env.notebooks.listVersions(project.id, meta.id)).toHaveLength(1);
		});
	});

	describe('captureSession', () => {
		it.each(['READ_FAILED', 'BACKEND_ERROR'] as const)(
			'rejects unreadable notebook code while still capturing workspace files (%s)',
			async (code) => {
				const env = await setupTestEnv();
				const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
				const created = await env.notebooks.createNotebook(
					project.id,
					{ title: 'NB', description: 'd', code: 'print(1)' },
					ACTOR,
				);
				const { instance, calls } = makeFsSandbox({
					files: { 'notebook.py': 'print(2)', 'data.csv': '1,2' },
				});
				const read = instance.readFileBounded!.bind(instance);
				instance.readFileBounded = async (path, options) =>
					path === `${MOUNT_PATH}/notebook.py` ? readFileFailure(code) : read(path, options);
				const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

				await expect(
					provisioner.captureSession(
						instance,
						env.notebooks,
						env.bucket,
						project.id,
						created.id,
						ACTOR,
						'workspace',
					),
				).rejects.toMatchObject({ code, object: 'notebook.py' });

				expect(await env.notebooks.getNotebookContent(project.id, created.id)).toBe('print(1)');
				expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(1);
				const nb = paths.project(project.id).notebook(created.id);
				expect(await (await env.bucket.get(nb.workspaceFile('data.csv')))!.text()).toBe('1,2');
				expect(calls.destroy).toBe(0);
			},
		);

		it.each(['workspace', 'source'] as const)(
			'lists the sandbox once per capture in %s mode',
			async (mode) => {
				const env = await setupTestEnv();
				const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
				const created = await env.notebooks.createNotebook(
					project.id,
					{ title: 'NB', description: 'd', code: 'print(1)' },
					ACTOR,
				);
				const nb = paths.project(project.id).notebook(created.id);
				await env.bucket.put(nb.workspaceFile('stale.csv'), 'old');
				const { instance } = makeFsSandbox({
					files: { 'notebook.py': 'print(2)', 'data.csv': '1,2' },
				});
				const listFiles = vi.spyOn(instance, 'listFiles');
				const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

				await provisioner.captureSession(
					instance,
					env.notebooks,
					env.bucket,
					project.id,
					created.id,
					ACTOR,
					mode,
				);

				expect(listFiles).toHaveBeenCalledOnce();
				expect(await env.notebooks.getNotebookContent(project.id, created.id)).toBe('print(2)');
				expect(await env.bucket.get(nb.workspaceFile('stale.csv'))).toBeNull();
				expect(await env.bucket.get(nb.workspaceFile('data.csv'))).toEqual(
					mode === 'workspace' ? expect.anything() : null,
				);
			},
		);

		it('saves the session edits as a version WITHOUT destroying the sandbox', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/notebook.py`]: 'print(2)  # edited' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const saved = await provisioner.captureSession(
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'source',
			);

			expect(saved).toBe(true);
			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(2);
			expect(calls.destroy).toBe(0);
		});

		it('does not cut a new version when the content is unchanged (dedupe)', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const { instance } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/notebook.py`]: 'print(2)  # edited' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const capture = () =>
				provisioner.captureSession(
					instance,
					env.notebooks,
					env.bucket,
					project.id,
					created.id,
					ACTOR,
					'source',
				);

			await capture();
			await capture(); // same content read back again

			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(2);
		});

		it('returns false for a synced source (session edits are never persisted)', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const { meta } = await env.notebooks.synced.create(
				project.id,
				{
					title: 'GitHub NB',
					description: 'd',
					repo: 'org/repo',
					branch: 'main',
					entry_notebook: 'app.py',
				},
				ACTOR,
			);
			const { instance, calls } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/app.py`]: 'print("edited")' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const saved = await provisioner.captureSession(
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				meta.id,
				ACTOR,
				'workspace',
			);

			expect(saved).toBe(false);
			expect(calls.readFile).toHaveLength(0);
			expect(calls.destroy).toBe(0);
		});

		it('persistEdits: false returns false without touching the sandbox or the bucket', async () => {
			const { instance, calls } = makeFakeSandbox({
				files: { [`${MOUNT_PATH}/notebook.py`]: 'print(2)' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const notebooks = { getNotebook: vi.fn() } as unknown as NotebookService;

			const saved = await provisioner.captureSession(
				instance,
				notebooks,
				new MemoryBucket(),
				projectId,
				notebookId,
				ACTOR,
				'workspace',
				undefined,
				{ persistEdits: false },
			);

			expect(saved).toBe(false);
			expect(notebooks.getNotebook).not.toHaveBeenCalled();
			expect(calls.readFile).toHaveLength(0);
		});

		it('rethrows a commit failure (after the workspace capture) so callers retry', async () => {
			const { instance, calls } = makeFakeSandbox({
				files: { '/workspace/notebook.py': 'print(1)' },
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const failingNotebooks = {
				workspace: { limits: WORKSPACE_LIMITS },
				getNotebook: async () => ({ meta: {}, source: makeLocalSource() }),
				beginSessionCapture: async () => ({ source: makeLocalSource() }),
				commitSession: async () => {
					throw new Error('commit boom');
				},
			} as unknown as NotebookService;

			await expect(
				provisioner.captureSession(
					instance,
					failingNotebooks,
					new MemoryBucket(),
					projectId,
					notebookId,
					ACTOR,
					'source',
				),
			).rejects.toThrow('commit boom');
			expect(calls.destroy).toBe(0);
		});

		it('rethrows when the source policy cannot be read (never commit blind)', async () => {
			const { instance, calls } = makeFakeSandbox();
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const commitSession = vi.fn();
			const failingNotebooks = {
				workspace: { limits: WORKSPACE_LIMITS },
				getNotebook: async () => {
					throw new Error('metadata unavailable');
				},
				commitSession,
			} as unknown as NotebookService;

			await expect(
				provisioner.captureSession(
					instance,
					failingNotebooks,
					new MemoryBucket(),
					projectId,
					notebookId,
					ACTOR,
					'source',
				),
			).rejects.toThrow('metadata unavailable');
			expect(commitSession).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
		});

		it('preserves the critical commit error when workspace capture also fails', async () => {
			const { instance: base, calls } = makeFakeSandbox({
				files: { '/workspace/notebook.py': 'print(1)' },
			});
			const instance = {
				...base,
				listFiles: async () => {
					throw new Error('workspace list boom');
				},
			} as unknown as SandboxInstance;
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const failingNotebooks = {
				workspace: { limits: WORKSPACE_LIMITS },
				getNotebook: async () => ({ meta: {}, source: makeLocalSource() }),
				beginSessionCapture: async () => ({ source: makeLocalSource() }),
				commitSession: async () => {
					throw new Error('commit boom');
				},
			} as unknown as NotebookService;
			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

			await expect(
				provisioner.captureSession(
					instance,
					failingNotebooks,
					new MemoryBucket(),
					projectId,
					notebookId,
					ACTOR,
					'workspace',
				),
			).rejects.toThrow('commit boom');

			expect(calls.destroy).toBe(0);
			errorSpy.mockRestore();
		});

		it('includeWorkspace: false saves the source but never touches the workspace mirror', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			const nb = paths.project(project.id).notebook(created.id);
			const { instance } = makeFsSandbox({
				files: {
					'notebook.py': 'print(2)',
					'data/cars.csv': 'a,b\n1,2\n',
				},
			});
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));

			const saved = await provisioner.captureSession(
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'workspace',
				undefined,
				{ includeWorkspace: false },
			);

			expect(saved).toBe(true);
			expect(await env.notebooks.listVersions(project.id, created.id)).toHaveLength(2);
			expect(await env.bucket.get(nb.workspaceFile('data/cars.csv'))).toBeNull();
		});
	});

	// Integration: the provisioner delegates to the filesystemSnapshots module at the
	// two lifecycle moments (the module's own logic is unit-tested separately).
	describe('filesystem snapshots (delegation)', () => {
		it.each(['read', 'commit'] as const)(
			'preserves the last good snapshot and retains the runtime after a %s failure',
			async (failure) => {
				const env = await setupTestEnv();
				const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
				const created = await env.notebooks.createNotebook(
					project.id,
					{ title: 'NB', description: 'd', code: 'print(1)' },
					ACTOR,
				);
				await env.notebooks.setFsSnapshot(project.id, created.id, {
					snapshot_id: 'known-good',
					captured_at: '2020-01-01T00:00:00.000Z',
				});
				const { instance, calls } = makeFakeSandbox({
					files: { [`${MOUNT_PATH}/notebook.py`]: 'print(2)' },
				});
				if (failure === 'read') {
					instance.readFileBounded = async () => ({
						success: false,
						content: '',
						error: {
							code: 'READ_FAILED',
							reason: 'timeout',
							exec_code: 'COMMAND_FAILED',
							stdout_bytes: 12,
							stderr: 'private backend details',
						},
					});
				} else {
					vi.spyOn(env.notebooks, 'commitSession').mockRejectedValue(new Error('bucket down'));
				}
				const compute = makeSnapshotCompute(instance);
				const captureSnapshot = vi.spyOn(compute, 'captureSnapshot');
				const error = vi.spyOn(console, 'error').mockImplementation(() => {});
				try {
					await expect(
						retireSandbox(
							new SandboxProvisioner(compute),
							instance,
							env.notebooks,
							env.bucket,
							project.id,
							created.id,
							ACTOR,
							'source',
						),
					).rejects.toBeInstanceOf(SessionPersistenceRequiredError);

					expect(captureSnapshot).not.toHaveBeenCalled();
					expect(compute.deleted).toEqual([]);
					expect(await env.notebooks.getFsSnapshot(project.id, created.id)).toMatchObject({
						snapshot_id: 'known-good',
					});
					expect(calls.destroy).toBe(0);
					expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
						event: 'session_capture_failed',
						...(failure === 'read'
							? {
									error: {
										code: 'READ_FAILED',
										object: 'notebook.py',
										reason: 'timeout',
										exec_code: 'COMMAND_FAILED',
										stdout_bytes: 12,
									},
								}
							: {}),
					});
					expect(JSON.stringify(error.mock.calls)).not.toContain('private backend details');
				} finally {
					error.mockRestore();
				}
			},
		);

		it('teardown captures a snapshot, writes the pointer, and GCs the previous one', async () => {
			const env = await setupTestEnv();
			const project = await env.projects.createProject({ name: 'P', description: 'd' }, ACTOR);
			const created = await env.notebooks.createNotebook(
				project.id,
				{ title: 'NB', description: 'd', code: 'print(1)' },
				ACTOR,
			);
			// A previous snapshot that latest-wins GC should delete.
			await env.notebooks.setFsSnapshot(project.id, created.id, {
				snapshot_id: 'snap_old',
				captured_at: '2020-01-01T00:00:00.000Z',
			});

			const { instance, calls } = makeFakeSandbox({
				files: { '/workspace/notebook.py': 'print(1)' },
			});
			const compute = makeSnapshotCompute(instance, { captureId: 'snap_new' });
			const provisioner = new SandboxProvisioner(compute);

			await retireSandbox(
				provisioner,
				instance,
				env.notebooks,
				env.bucket,
				project.id,
				created.id,
				ACTOR,
				'source',
			);

			const fs = await env.notebooks.getFsSnapshot(project.id, created.id);
			expect(fs?.snapshot_id).toBe('snap_new');
			expect(fs?.size_bytes).toBe(123);
			expect(compute.deleted).toEqual(['snap_old']); // previous reclaimed
			expect(calls.destroy).toBe(1);
		});

		it('provision restores via createFromSnapshot when a snapshot id is given', async () => {
			const oldPath = sandboxContextPath(createSandboxId());
			const contextFile = sandboxContextPath(sandboxId);
			const { instance, calls } = makeFakeSandbox({
				files: { [oldPath]: '{"public_url":"https://old.example/"}' },
			});
			const compute = makeSnapshotCompute(instance);
			const provisioner = new SandboxProvisioner(compute);
			const start = instance.startProcess;
			vi.spyOn(instance, 'startProcess').mockImplementation(async (...args) => {
				expect(calls.setEnvVars).toContainEqual({
					MARIMOHUB_CONTEXT_FILE: contextFile,
					MARIMOHUB_AGENT_CONTEXT_DIR: '',
					XDG_CONFIG_HOME: '/tmp/marimohub-config',
					_MARIMO_APP_OVERLOAD_HTML_HEAD_FILE: 'None',
				});
				expect(contextFile).not.toBe(oldPath);
				expectFileResult(await instance.readFile(contextFile), {
					success: false,
					error: { code: 'NOT_FOUND' },
				});
				return start(...args);
			});

			await provisioner.provision({
				sandboxId,
				projectId,
				notebookId,
				hostname: 'localhost',
				bucket: bucketConfig,
				restoreFilesystemSnapshotId: 'snap_x',
				contextFile: { path: contextFile },
			});

			expect(compute.createdFrom).toEqual([{ id: sandboxId, snapshotId: 'snap_x' }]);
		});
	});
});

describe('registry credentials before dependency installation', () => {
	it.each(['provision', 'prepare'] as const)(
		'%s waits for credential injection before uv setup',
		async (operation) => {
			const { instance, calls } = makeFakeSandbox();
			const pending = deferred<{ vars: Record<string, string> }>();
			const injected = deferred<void>();
			const exec = instance.exec.bind(instance);
			instance.exec = async (command, options) => {
				if (command.includes('uv sync'))
					expect(calls.setEnvVars).toContainEqual({ UV_INDEX_PRIVATE_PASSWORD: 'registry-token' });
				return exec(command, options);
			};
			const setEnv = instance.setEnvVars.bind(instance);
			instance.setEnvVars = async (vars) => {
				await injected.promise;
				await setEnv(vars);
			};
			const provision = new SandboxProvisioner(fakeComputeFrom(instance))[operation]({
				sandboxId: createSandboxId(),
				projectId: createProjectId(),
				notebookId: createNotebookId(),
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: pending.promise,
			});
			await vi.waitFor(() => expect(calls.exec.length).toBeGreaterThan(0));
			expect(calls.exec.some((cmd) => cmd.includes('uv sync'))).toBe(false);
			pending.resolve({ vars: { UV_INDEX_PRIVATE_PASSWORD: 'registry-token' } });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(calls.exec.some((cmd) => cmd.includes('uv sync'))).toBe(false);
			injected.resolve();
			await provision;
			expect(calls.exec.some((cmd) => cmd.includes('uv sync'))).toBe(true);
		},
	);

	it.each(['provision', 'prepare'] as const)(
		'%s stops when credential resolution fails',
		async (operation) => {
			const { instance, calls } = makeFakeSandbox();
			const pending = deferred<{ vars: Record<string, string> }>();
			const provision = new SandboxProvisioner(fakeComputeFrom(instance))[operation]({
				sandboxId: createSandboxId(),
				projectId: createProjectId(),
				notebookId: createNotebookId(),
				hostname: 'localhost',
				bucket: bucketConfig,
				sessionEnv: pending.promise,
			});
			const failure = expect(provision).rejects.toThrow();
			pending.reject(new Error('registry unavailable'));
			await failure;
			expect(calls.exec.some((cmd) => cmd.includes('uv sync'))).toBe(false);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
		},
	);
});

describe('combined sandbox preparation', () => {
	const options = () => ({
		sandboxId: createSandboxId(),
		projectId: createProjectId(),
		notebookId: createNotebookId(),
		hostname: 'localhost',
		bucket: bucketConfig,
		workspaceLoadMode: 'copy-only' as const,
	});

	it.each([false, true])(
		'writes workspace, credentials, bridge, and agent request together (prefetch: %s)',
		async (prefetch) => {
			const { instance, calls } = makeFakeSandbox();
			Object.assign(instance, { supportsLaunchSetupOutput: true, supportsBucketMount: false });
			instance.ready = async () => {};
			const exposure = vi.fn(async () => {});
			instance.prepareExposure = exposure;
			instance.launchProcess = vi.fn(async (command, launch) => ({
				success: true as const,
				process: await instance.startProcess(command, launch),
				timings: { setup: 4, start: 2, waitport: 3 },
				setupOutput: {
					stdout: '',
					stderr:
						'__MARIMOHUB_SETUP__ step pyproject_layer 1000000\n__MARIMOHUB_SETUP__ complete 5000000\n',
				},
			}));
			const bucketHandle = new MemoryBucket();
			const input = options();
			const nb = paths.project(input.projectId).notebook(input.notebookId);
			await bucketHandle.put(nb.workspaceFile('notebook.py'), 'import marimo');
			await bucketHandle.put(nb.workspaceFile('.marimohub-packed-restore/user-file'), 'ordinary');
			const readGate = deferred<void>();
			const reading = deferred<void>();
			const get = bucketHandle.get.bind(bucketHandle);
			bucketHandle.get = async (key: string) => {
				reading.resolve();
				await readGate.promise;
				return get(key);
			};
			const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
			const configured = {
				...input,
				bucketHandle,
				kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
				sessionEnv: {
					vars: { TOKEN: 'private-env' },
					files: [
						{ path: '/tmp/integration', content: 'private-config' },
						{
							path: '.claude/CLAUDE.md',
							content: 'private-instructions',
							relativeTo: 'home' as const,
						},
					],
				},
				notebookBridge: {
					launcher: 'bridge.py',
					files: [{ name: 'bridge.py', content: 'bridge-code' }],
				},
				bridgeParentOrigin: 'https://hub.example',
			};
			const provision = provisioner.provision({
				...configured,
				...(prefetch
					? { workspacePrefetch: provisioner.prefetchWorkspace(instance, configured) }
					: {}),
			});
			await reading.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			readGate.resolve();
			const result = await provision;
			expect(calls.writeFiles).toHaveLength(1);
			const files = calls.writeFiles[0];
			expect(files).toEqual(
				expect.arrayContaining([
					{ path: '/workspace/notebook.py', content: new TextEncoder().encode('import marimo') },
					{ path: '/tmp/integration', content: 'private-config' },
					{ path: KERNEL_AUTH_TOKEN_FILE, content: TEST_KERNEL_AUTH_TOKEN },
					{ path: `/tmp/marimohub-bridge/${input.sandboxId}/bridge.py`, content: 'bridge-code' },
				]),
			);
			expect(files.some((file) => file.path.startsWith('/tmp/.marimohub-agent-context-'))).toBe(
				true,
			);
			expect(calls.exec).toEqual([]);
			const setup = vi.mocked(instance.launchProcess).mock.calls[0][1].setup!;
			expect(setup).not.toContain('uv sync');
			expect(setup).toContain('agent_context');
			expect(setup).not.toContain('--install-only');
			expect(setup).not.toContain('private-instructions');
			expect(setup).not.toContain('private-env');
			expect(exposure).toHaveBeenCalledOnce();
			expect(result.timings).toMatchObject({
				setup: 4,
				setup_pyproject_layer: 4,
				start: 2,
				waitport: 3,
			});
		},
	);

	it('rejects an opted-in adapter that omits setup output and cleans up the sandbox', async () => {
		const { instance, calls } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true });
		instance.launchProcess = async (command, launch) => ({
			success: true,
			process: await instance.startProcess(command, launch),
			timings: { setup: 1, start: 2, waitport: 3 },
		});
		await expect(
			new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options(),
				workspaceLoadMode: undefined,
			}),
		).rejects.toMatchObject({
			name: 'UnavailableError',
			message: expect.stringContaining('collecting setup output'),
			cause: expect.objectContaining({
				message: 'Adapter with supportsLaunchSetupOutput omitted setupOutput',
			}),
		});
		expect(calls.destroy).toBe(1);
		expect(calls.exposePort).toHaveLength(1);
	});

	it.each(['setup_exit', 'setup_timeout'] as const)(
		'preserves setup error classification for %s',
		async (reason) => {
			const { instance, calls } = makeFakeSandbox();
			Object.assign(instance, { supportsLaunchSetupOutput: true });
			instance.ready = async () => {};
			instance.launchProcess = async () => ({
				success: false,
				reason,
				stdout: '',
				stderr: '__MARIMOHUB_SETUP__ step startup_script_2 1000000\nprivate failure',
				timings: { setup: 10, start: 1, waitport: 0 },
			});
			await expect(
				new SandboxProvisioner(fakeComputeFrom(instance)).provision({
					...options(),
					workspaceLoadMode: undefined,
				}),
			).rejects.toMatchObject({
				name: 'PythonEnvironmentSetupError',
				message: expect.stringContaining(
					reason === 'setup_exit' ? 'Startup script 2 failed' : 'startup timeout',
				),
			});
			expect(calls.destroy).toBe(1);
		},
	);

	it('logs slow setup diagnostics from a successful supervisor result', async () => {
		const { instance } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true });
		instance.ready = async () => {};
		instance.launchProcess = async (command, launch) => ({
			success: true,
			process: await instance.startProcess(command, launch),
			timings: { setup: 3000, start: 2, waitport: 3 },
			setupOutput: {
				stdout: '',
				stderr:
					'__MARIMOHUB_SETUP__ step pyproject_layer 1000000000\nresolved dependencies\n__MARIMOHUB_SETUP__ complete 4000000000\n',
			},
		});
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
				...options(),
				workspaceLoadMode: undefined,
			});
			expect(warn.mock.calls.flat().join(' ')).toContain('sandbox_setup_slow');
			expect(warn.mock.calls.flat().join(' ')).toContain('resolved dependencies');
		} finally {
			warn.mockRestore();
		}
	});
});

it.each([false, true])(
	'handles combined bridge upload failure with capture required: %s',
	async (runtimeCapture) => {
		const { instance, calls } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true });
		instance.ready = async () => {};
		const writeFiles = instance.writeFiles.bind(instance);
		instance.writeFiles = async (files) => {
			if (files.some(({ path }) => path.includes('/marimohub-bridge/')))
				throw new Error('optional write failed');
			await writeFiles(files);
		};
		instance.launchProcess = async (command, options) => ({
			success: true,
			process: await instance.startProcess(command, options),
			setupOutput: { stdout: '', stderr: '' },
			timings: { setup: 0, start: 0, waitport: 0 },
		});
		const result = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId: createSandboxId(),
			projectId: createProjectId(),
			notebookId: createNotebookId(),
			hostname: 'localhost',
			bucket: bucketConfig,
			kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
			notebookBridge: {
				launcher: 'bridge.py',
				files: [{ name: 'bridge.py', content: 'optional' }],
			},
			bridgeParentOrigin: 'https://hub.test',
			runtimeCapture,
		});
		if (runtimeCapture) {
			await expect(result).rejects.toBeInstanceOf(UnavailableError);
			expect(calls.startProcess).toHaveLength(0);
			expect(calls.destroy).toBe(1);
			return;
		}
		await result;
		expect(calls.startProcess[0].cmd).toContain('marimo --quiet edit');
		expect(calls.startProcess[0].cmd).not.toContain('bridge.py');
		expect(calls.writeFiles.flat()).toContainEqual({
			path: KERNEL_AUTH_TOKEN_FILE,
			content: TEST_KERNEL_AUTH_TOKEN,
		});
	},
);

it('a failing workspace batch is not reported as a capture failure', async () => {
	const { instance, calls } = makeFakeSandbox();
	Object.assign(instance, { supportsLaunchSetupOutput: true });
	instance.ready = async () => {};
	const writeFiles = instance.writeFiles.bind(instance);
	instance.writeFiles = async (files) => {
		if (files.some(({ path }) => path === '/tmp/integration'))
			throw new Error('workspace write failed');
		await writeFiles(files);
	};
	instance.launchProcess = async (command, launch) => ({
		success: true,
		process: await instance.startProcess(command, launch),
		setupOutput: { stdout: '', stderr: '' },
		timings: { setup: 0, start: 0, waitport: 0 },
	});
	const result = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
		sandboxId: createSandboxId(),
		projectId: createProjectId(),
		notebookId: createNotebookId(),
		hostname: 'localhost',
		bucket: bucketConfig,
		kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
		sessionEnv: { files: [{ path: '/tmp/integration', content: 'config' }] },
		notebookBridge: { launcher: 'bridge.py', files: [{ name: 'bridge.py', content: 'bridge' }] },
		bridgeParentOrigin: 'https://hub.test',
		runtimeCapture: true,
	});
	await expect(result).rejects.toMatchObject({ cause: { message: 'workspace write failed' } });
	expect(calls.writeFiles.flat().some(({ path }) => path.includes('/marimohub-bridge/'))).toBe(
		false,
	);
	expect(calls.startProcess).toHaveLength(0);
	expect(calls.destroy).toBe(1);
});

describe('combined preparation failure cleanup', () => {
	it.each(['readiness', 'credentials', 'files', 'exposure'] as const)(
		'settles dependencies and destroys the sandbox after %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			Object.assign(instance, { supportsLaunchSetupOutput: true, supportsBucketMount: false });
			const fail = async () => {
				throw new Error('private-provider-detail');
			};
			instance.ready = failure === 'readiness' ? fail : async () => {};
			instance.prepareExposure = failure === 'exposure' ? fail : async () => {};
			if (failure === 'credentials') instance.setEnvVars = fail;
			if (failure === 'files') instance.writeFiles = fail;
			const launch = vi.fn();
			instance.launchProcess = launch;
			const input = {
				sandboxId: createSandboxId(),
				projectId: createProjectId(),
				notebookId: createNotebookId(),
				hostname: 'localhost',
				bucket: bucketConfig,
				bucketHandle: new MemoryBucket(),
				workspaceLoadMode: 'copy-only' as const,
				sessionEnv: {
					vars: { TOKEN: 'private' },
					files: [{ path: '/tmp/required', content: 'required' }],
				},
			};
			await input.bucketHandle.put(
				paths.project(input.projectId).notebook(input.notebookId).workspaceFile('notebook.py'),
				'notebook',
			);
			const result = new SandboxProvisioner(fakeComputeFrom(instance)).provision(input);
			await expect(result).rejects.toBeInstanceOf(UnavailableError);
			await expect(result).rejects.not.toThrow('private-provider-detail');
			expect(launch).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(1);
		},
	);

	it('waits for in-flight exposure before destroying a failed provision', async () => {
		const { instance, calls } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true });
		instance.ready = async () => {};
		const exposure = deferred<void>();
		const uploading = deferred<void>();
		instance.prepareExposure = () => exposure.promise;
		instance.writeFiles = async () => {
			uploading.resolve();
			throw new Error('upload failed');
		};
		const provision = new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId: createSandboxId(),
			projectId: createProjectId(),
			notebookId: createNotebookId(),
			hostname: 'localhost',
			bucket: bucketConfig,
			kernelAuthToken: TEST_KERNEL_AUTH_TOKEN,
		});
		const rejection = expect(provision).rejects.toBeInstanceOf(UnavailableError);
		await uploading.promise;
		expect(calls.destroy).toBe(0);
		exposure.resolve();
		await rejection;
		expect(calls.destroy).toBe(1);
		expect(calls.startProcess).toEqual([]);
	});
});

it.each([false, true])(
	'maps deferred agent payload paths with execInput support %s',
	async (execInput) => {
		const { instance, calls } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true });
		instance.ready = async () => {};
		instance.resolveProcessPath = (path) => `/mapped${path}`;
		if (execInput) instance.execInput = vi.fn();
		instance.launchProcess = vi.fn(async (command, options) => ({
			success: true as const,
			process: await instance.startProcess(command, options),
			setupOutput: { stdout: '', stderr: '' },
			timings: { setup: 0, start: 0, waitport: 0 },
		}));
		await new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId: createSandboxId(),
			projectId: createProjectId(),
			notebookId: createNotebookId(),
			hostname: 'localhost',
			bucket: bucketConfig,
			sessionEnv: {
				files: [{ path: '.claude/CLAUDE.md', relativeTo: 'home', content: 'private instructions' }],
			},
		});
		const payloads = calls.writeFiles
			.flat()
			.filter(({ path }) => path.startsWith('/tmp/.marimohub-agent-context-'));
		expect(payloads).toHaveLength(1);
		const setup = vi.mocked(instance.launchProcess).mock.calls[0][1].setup!;
		expect(setup).toContain(` < '/mapped${payloads[0].path}'`);
		expect(setup).toContain(`rm -f '/mapped${payloads[0].path}'`);
		expect(setup).not.toContain('private instructions');
		if (execInput) expect(instance.execInput).not.toHaveBeenCalled();
	},
);

it.each([
	['invalid_home', 'Invalid sandbox home directory.'],
	['invalid_manifest', 'Invalid previous agent context file list.'],
	['unsafe_path', 'Agent context paths must not contain symlinks or enter the workspace.'],
	['root_workspace', 'Agent context requires a workspace directory other than /.'],
	['private raw output', 'Could not install agent context files.'],
])('reports an actionable deferred agent-context failure for %s', async (stdout, message) => {
	const { instance, calls } = makeFakeSandbox();
	Object.assign(instance, { supportsLaunchSetupOutput: true });
	instance.ready = async () => {};
	instance.launchProcess = async () => ({
		success: false,
		reason: 'setup_exit',
		stdout,
		stderr: '__MARIMOHUB_SETUP__ step agent_context 1000000\nprivate diagnostic',
		timings: { setup: 1, start: 0, waitport: 0 },
	});
	await expect(
		new SandboxProvisioner(fakeComputeFrom(instance)).provision({
			sandboxId: createSandboxId(),
			projectId: createProjectId(),
			notebookId: createNotebookId(),
			hostname: 'localhost',
			bucket: bucketConfig,
			sessionEnv: {
				files: [{ path: '.claude/CLAUDE.md', relativeTo: 'home', content: 'private instructions' }],
			},
		}),
	).rejects.toMatchObject({ name: 'PythonEnvironmentSetupError', message });
	expect(calls.destroy).toBe(1);
});

it.each([false, true])(
	'uploads workspace files before slow credentials resolve (prefetch: %s)',
	async (prefetch) => {
		const { instance, calls } = makeFakeSandbox();
		Object.assign(instance, { supportsLaunchSetupOutput: true, supportsBucketMount: false });
		instance.ready = async () => {};
		instance.launchProcess = async (command, launch) => ({
			success: true,
			process: await instance.startProcess(command, launch),
			setupOutput: { stdout: '', stderr: '' },
			timings: { setup: 0, start: 0, waitport: 0 },
		});
		const credentials = deferred<{ files: { path: string; content: string }[] }>();
		const bucketHandle = new MemoryBucket();
		const input = {
			sandboxId: createSandboxId(),
			projectId: createProjectId(),
			notebookId: createNotebookId(),
			hostname: 'localhost',
			bucket: bucketConfig,
			bucketHandle,
			workspaceLoadMode: 'copy-only' as const,
			sessionEnv: credentials.promise,
		};
		await bucketHandle.put(
			paths.project(input.projectId).notebook(input.notebookId).workspaceFile('notebook.py'),
			'notebook',
		);
		const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
		const provision = provisioner.provision({
			...input,
			...(prefetch ? { workspacePrefetch: provisioner.prefetchWorkspace(instance, input) } : {}),
		});
		try {
			await vi.waitFor(() => expect(calls.writeFiles).toHaveLength(1));
			expect(calls.writeFiles[0]).toEqual([
				{ path: '/workspace/notebook.py', content: new TextEncoder().encode('notebook') },
				{ path: '/workspace/pyproject.toml', content: EMPTY_PYPROJECT },
			]);
			expect(calls.startProcess).toEqual([]);
		} finally {
			credentials.resolve({ files: [{ path: '/tmp/credentials', content: 'private' }] });
		}
		await provision;
		expect(calls.writeFiles).toHaveLength(2);
		expect(calls.writeFiles[1]).toEqual([{ path: '/tmp/credentials', content: 'private' }]);
	},
);

it.each([
	{ deps: undefined, skip: true },
	{ deps: '', skip: true },
	{ deps: '[project]\nname = "example"\nversion = "0.1.0"\ndependencies = []\n', skip: true },
	{ deps: '[project]\ndependencies = ["pandas"]\n', skip: false },
	{ deps: '[project]\ndependencies = [', skip: false },
	{ deps: '[tool.ruff]\nline-length = 100\n', skip: false },
])('selects pyproject setup from the transferred source: $deps', async ({ deps, skip }) => {
	const { calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
	if (deps !== undefined) await bucketHandle.put(nb.deps, deps);
	await provisioner.provision(options);
	expect(calls.exec.some((command) => command.includes('pyproject_layer'))).toBe(!skip);
	if (skip) expect(calls.exec).toEqual([]);
	expect(calls.writeFiles).toHaveLength(1);
});

it('keeps PEP 723 pins and startup-script dependency changes when skipping the empty layer', async () => {
	const { calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
	await bucketHandle.put(nb.code, '# /// script\n# dependencies = ["cowsay==6.1"]\n# ///');
	await bucketHandle.put(nb.deps, '');
	options.launchStrategy = 'uv-script-pins';
	await provisioner.provision(options);
	expect(calls.exec.join('\n')).not.toContain('pyproject_layer');
	expect(calls.exec.join('\n')).toContain('uv export --script');
	expect(calls.exec.join('\n')).toContain('uv pip install');
	calls.exec.length = 0;
	await provisioner.provision({ ...options, sessionEnv: { startupScripts: ['/tmp/setup.sh'] } });
	expect(calls.exec.join('\n')).toContain('pyproject_layer');
});

async function pyprojectFixture(combined = false) {
	const fake = makeFakeSandbox({ failMount: true });
	const sandbox = { ...fake, instance: { ...fake.instance, supportsLaunchSetupOutput: combined } };
	sandbox.instance.ready = async () => {};
	const bucketHandle = new MemoryBucket();
	const projectId = createProjectId();
	const notebookId = createNotebookId();
	const options: ProvisionOptions = {
		sandboxId: createSandboxId(),
		projectId,
		notebookId,
		bucketHandle,
		hostname: 'localhost',
		bucket: bucketConfig,
		workspaceLoadMode: 'copy-only',
	};
	const provisioner = new SandboxProvisioner(fakeComputeFrom(sandbox.instance));
	const nb = paths.project(projectId).notebook(notebookId);
	await bucketHandle.put(nb.code, 'import marimo');
	return {
		...sandbox,
		bucketHandle,
		options,
		provisioner,
		nb,
	};
}

it.each([false, true])(
	'replays the generated pyproject after a failed workspace write (combined: %s)',
	async (combined) => {
		const { instance, calls, provisioner, options } = await pyprojectFixture(combined);
		const write = instance.writeFiles.bind(instance);
		const attempts: Parameters<SandboxInstance['writeFiles']>[0][] = [];
		instance.writeFiles = async (files) => {
			attempts.push(files);
			if (attempts.length === 1) throw new Error('stream reset before writing');
			await write(files);
		};
		await provisioner.provision(options);
		expect(attempts).toHaveLength(2);
		expect(attempts[1]).toEqual(attempts[0]);
		expect(calls.writeFile).toContainEqual({
			path: '/workspace/pyproject.toml',
			content: EMPTY_PYPROJECT,
		});
		expect(calls.exec).toEqual([]);
	},
);

it.each([false, true])(
	'uses the restore listing without a pyproject HEAD (prefetch: %s)',
	async (prefetch) => {
		const { instance, calls, bucketHandle, provisioner, options } = await pyprojectFixture();
		const head = vi
			.spyOn(bucketHandle, 'head')
			.mockRejectedValue(new Error('HEAD must not be used'));
		await provisioner.provision({
			...options,
			...(prefetch ? { workspacePrefetch: provisioner.prefetchWorkspace(instance, options) } : {}),
		});
		expect(head).not.toHaveBeenCalled();
		expect(calls.exec).toEqual([]);
		expect(calls.writeFiles).toHaveLength(1);
		expect(calls.writeFiles[0]).toContainEqual({
			path: '/workspace/pyproject.toml',
			content: EMPTY_PYPROJECT,
		});
	},
);

it.each(['invalid UTF-8', 'restored snapshot', 'injected dependencies'])(
	'keeps the dependency probe for %s',
	async (scenario) => {
		const { calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
		if (scenario === 'invalid UTF-8') await bucketHandle.put(nb.deps, new Uint8Array([0xff, 0xfe]));
		if (scenario === 'restored snapshot')
			options.restoreFilesystemSnapshotId = 'snapshot-with-deps';
		if (scenario === 'injected dependencies') {
			await bucketHandle.put(nb.deps, EMPTY_PYPROJECT);
			options.sessionEnv = {
				files: [
					{ path: '/workspace/./pyproject.toml', content: '[project]\ndependencies = ["pandas"]' },
				],
			};
		}
		await provisioner.provision(options);
		expect(calls.exec.join('\n')).toContain('pyproject_layer');
		if (scenario === 'invalid UTF-8')
			expect(calls.writeFile).toContainEqual({
				path: '/workspace/pyproject.toml',
				content: new Uint8Array([0xff, 0xfe]),
			});
		expect(calls.startProcess).toHaveLength(1);
	},
);

it('destroys the sandbox without launching when dependency validation fails', async () => {
	const { instance, calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
	await bucketHandle.put(nb.deps, '[project]\ndependencies = [');
	const exec = instance.exec.bind(instance);
	instance.exec = async (command, opts) =>
		command.includes('pyproject_layer')
			? {
					success: false,
					stdout: '',
					stderr: 'TOMLDecodeError: invalid input',
					error: { code: 'COMMAND_FAILED' },
				}
			: exec(command, opts);
	await expect(provisioner.provision(options)).rejects.toThrow(
		'pyproject.toml could not be parsed',
	);
	expect(calls.startProcess).toEqual([]);
	expect(calls.destroy).toBe(1);
});

it.each([true, false])(
	'inspects the selected version dependency overlay (dependencies: %s)',
	async (hasDependencies) => {
		const { calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
		const withDependencies = '[project]\ndependencies = ["pandas"]';
		await bucketHandle.put(nb.deps, hasDependencies ? '' : withDependencies);
		const version = nb.version(createVersionId());
		await bucketHandle.put(version.deps, hasDependencies ? withDependencies : '');
		await provisioner.provision({
			...options,
			workspaceOverlay: [{ path: 'pyproject.toml', key: version.deps }],
		});
		expect(calls.exec.join('\n').includes('pyproject_layer')).toBe(hasDependencies);
		const written = calls.writeFile.filter((file) => file.path === '/workspace/pyproject.toml');
		expect(written).toEqual([
			{
				path: '/workspace/pyproject.toml',
				content: hasDependencies ? withDependencies : EMPTY_PYPROJECT,
			},
		]);
	},
);

it('preserves a UTF-8 BOM for sandbox-side validation', async () => {
	const { calls, bucketHandle, nb, provisioner, options } = await pyprojectFixture();
	const content = '\uFEFF[project]\ndependencies = []';
	await bucketHandle.put(nb.deps, content);
	await provisioner.provision(options);
	expect(calls.exec.join('\n')).toContain('pyproject_layer');
	expect(calls.writeFile).toContainEqual({ path: '/workspace/pyproject.toml', content });
});

it('replays the generated manifest through retry exhaustion and never launches', async () => {
	const { instance, calls, provisioner, options } = await pyprojectFixture();
	const attempts: Parameters<SandboxInstance['writeFiles']>[0][] = [];
	instance.writeFiles = async (files) => {
		attempts.push(files);
		throw new Error('storage transport unavailable');
	};
	await expect(provisioner.provision(options)).rejects.toThrow('restoring the notebook workspace');
	expect(attempts).toHaveLength(3);
	for (const batch of attempts)
		expect(batch).toContainEqual({ path: '/workspace/pyproject.toml', content: EMPTY_PYPROJECT });
	expect(calls.startProcess).toEqual([]);
	expect(calls.destroy).toBe(1);
});
