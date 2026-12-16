import { z } from 'zod';
import { vi } from 'vitest';
import { NotFoundError } from '../errors';
import type { SandboxId } from '../ids';
import type {
	BoundedReadOptions,
	ActiveSandbox,
	CreateSandboxOptions,
	ExecOptions,
	ExecResult,
	ExposePortOptions,
	FileInfo,
	ListFilesResult,
	MountBucketOptions,
	ReadFileResult,
	SandboxFileWrite,
	SandboxInstance,
	SandboxProcess,
	SandboxProvider,
	SetEnvVarsOptions,
	StartProcessOptions,
	WaitForPortOptions,
} from '../ports/sandbox';
import { execResult, listFilesFailure, readFileFailure } from '../ports/sandbox';
import { isRegenerableArtifactPath } from '../integrations/workspaceIgnore';
import { proposalSha256 } from '../services/content/proposalUtils';

function validReadBudget({ maxBytes, timeoutMs }: BoundedReadOptions): boolean {
	return (
		Number.isSafeInteger(maxBytes) &&
		maxBytes >= 0 &&
		Number.isSafeInteger(4 * Math.ceil(maxBytes / 3)) &&
		Number.isFinite(timeoutMs) &&
		timeoutMs > 0 &&
		timeoutMs <= 2 ** 31 - 1
	);
}

/** URL the fake sandbox reports from `exposePort`. */
export const EXPOSED_URL = 'https://sandbox.example/kernel';

/** Records every call the provision/teardown paths make against a fake sandbox. */
export interface SandboxCalls {
	exec: string[];
	/** Options of each `exec` call, index-aligned with `exec`. */
	execOptions: (ExecOptions | undefined)[];
	mountBucket: MountBucketOptions[];
	startProcess: { cmd: string; options?: StartProcessOptions }[];
	exposePort: { port: number; options: ExposePortOptions }[];
	/** Every file written, flattened across calls — for "was X written?" assertions. */
	writeFile: { path: string; content: string | Uint8Array }[];
	/** One entry per `writeFiles` call (the set sent in that call) — for batching assertions. */
	writeFiles: SandboxFileWrite[][];
	setEnvVars: Record<string, string>[];
	/** Vars set with `onlyIfUnset` (`SessionEnv.defaults`), recorded separately. */
	setEnvDefaults: Record<string, string>[];
	readFile: string[];
	waitForPort: number[];
	/** Options of each `waitForPort` call, index-aligned with `waitForPort`. */
	waitForPortOptions: (WaitForPortOptions | undefined)[];
	destroy: number;
	/** Method names in call order (for the methods that record), for ordering assertions. */
	sequence: string[];
}

export interface FakeSandboxOptions {
	execResult?: ExecResult;
	/** When set, `exec(cmd)` rejects if `cmd` matches this value. */
	failExec?: string;
	/** When true, `mountBucket` rejects (forcing the manual-copy fallback path). */
	failMount?: boolean;
	/** When set, `waitForPort` rejects with this error (the kernel never came up). */
	failWaitForPort?: Error;
	/** What `getLogs` returns — the kernel output surfaced on a startup failure. */
	logs?: { stdout: string; stderr: string };
	/** Files the sandbox reports as present when `readFile` is called. */
	files?: Record<string, string>;
}

/**
 * A fully-typed fake `SandboxInstance` that records its calls. Covers the methods
 * the provision/teardown path exercises (exec, mountBucket, startProcess →
 * waitForPort, exposePort, writeFile/readFile, destroy); options toggle the
 * unreachable-exec and mount-failure branches.
 */
export function makeFakeSandbox(opts: FakeSandboxOptions = {}): {
	instance: SandboxInstance;
	calls: SandboxCalls;
} {
	const writtenFiles = new Map<string, string | Uint8Array>();
	const calls: SandboxCalls = {
		exec: [],
		execOptions: [],
		mountBucket: [],
		startProcess: [],
		exposePort: [],
		writeFile: [],
		writeFiles: [],
		setEnvVars: [],
		setEnvDefaults: [],
		readFile: [],
		waitForPort: [],
		waitForPortOptions: [],
		destroy: 0,
		sequence: [],
	};

	const process: SandboxProcess = {
		id: 'proc_1',
		command: 'uv run marimo edit',
		kill: async () => {},
		waitForPort: async (port: number, options?: WaitForPortOptions) => {
			calls.waitForPort.push(port);
			calls.waitForPortOptions.push(options);
			if (opts.failWaitForPort) throw opts.failWaitForPort;
		},
		getLogs: async () => opts.logs ?? { stdout: '', stderr: '' },
	};

	const instance: SandboxInstance = {
		exec: async (cmd: string, options?: ExecOptions): Promise<ExecResult> => {
			calls.exec.push(cmd);
			calls.execOptions.push(options);
			if (opts.failExec !== undefined && cmd === opts.failExec) {
				throw new Error('sandbox unreachable');
			}
			if (!opts.execResult && cmd.startsWith("python3 -I -c '# marimohub-agent-history"))
				return execResult(
					true,
					cmd.includes("' 'checkpoint' ")
						? '{"changed":{},"fingerprints":{}}'
						: cmd.includes("' 'capture' ")
							? '{}'
							: '[]',
					'',
				);
			return opts.execResult ?? { success: true, stdout: '', stderr: '' };
		},
		execStream: async () => new ReadableStream(),
		readFileBounded: async (path, options) => {
			if (!validReadBudget(options)) return readFileFailure();
			const result = await instance.readFile(path);
			return result.success &&
				new TextEncoder().encode(result.content).byteLength > options.maxBytes
				? readFileFailure()
				: result;
		},
		readFile: async (path: string): Promise<ReadFileResult> => {
			calls.readFile.push(path);
			const value = opts.files?.[path] ?? writtenFiles.get(path);
			const content =
				typeof value === 'string' || value === undefined ? value : new TextDecoder().decode(value);
			if (content === undefined) {
				return readFileFailure('NOT_FOUND');
			}
			return { success: true, content };
		},
		listFiles: async (path) =>
			opts.files?.[path] !== undefined || writtenFiles.has(path)
				? listFilesFailure('NOT_A_DIRECTORY')
				: { success: true, files: [] },
		writeFiles: async (files: readonly SandboxFileWrite[]) => {
			calls.writeFiles.push([...files]);
			calls.writeFile.push(...files);
			calls.sequence.push('writeFiles');
			for (const file of files) writtenFiles.set(file.path, file.content);
		},
		gitCheckout: async () => {},
		setEnvVars: async (vars: Record<string, string>, options?: SetEnvVarsOptions) => {
			if (options?.onlyIfUnset) {
				calls.setEnvDefaults.push(vars);
				calls.sequence.push('setEnvDefaults');
			} else {
				calls.setEnvVars.push(vars);
				calls.sequence.push('setEnvVars');
			}
		},
		mountBucket: async (options: MountBucketOptions) => {
			calls.mountBucket.push(options);
			if (opts.failMount) {
				throw new Error('mount failed');
			}
		},
		unmountBucket: async () => {},
		startProcess: async (cmd: string, options?: StartProcessOptions) => {
			calls.startProcess.push({ cmd, options });
			calls.sequence.push('startProcess');
			return process;
		},
		exposePort: async (port: number, options: ExposePortOptions) => {
			calls.exposePort.push({ port, options });
			return { url: EXPOSED_URL };
		},
		destroy: async () => {
			calls.destroy++;
		},
	};

	return { instance, calls };
}

const DEFAULT_FS_ROOT = '/workspace';

function fsBase64Encode(bytes: Uint8Array): string {
	let bin = '';
	for (const byte of bytes) bin += String.fromCharCode(byte);
	return btoa(bin);
}

/** Strip the single-quote wrapping `shellQuote` adds, undoing the `'\''` escape. */
function fsUnquote(s: string): string {
	return s.replace(/^'/, '').replace(/'$/, '').replaceAll(`'\\''`, `'`);
}

export interface FsSandboxOptions {
	/** Absolute mount root the in-memory filesystem is anchored at. */
	root?: string;
	/**
	 * Initial files, keyed by path relative to `root` (string or raw bytes). A
	 * `Map` is used as the live filesystem itself, so a test can edit it between calls.
	 */
	files?: Record<string, string | Uint8Array> | Map<string, Uint8Array>;
	/** Initial directories, keyed by path relative to `root`. */
	directories?: readonly string[];
	/** Overrides the size `listFiles` reports for a relative path. */
	sizes?: Record<string, number>;
}

/**
 * A fake `SandboxInstance` backed by an in-memory filesystem (relative path →
 * bytes) anchored at `root`. Unlike `makeFakeSandbox` (which only records calls),
 * this one actually round-trips file contents, so it exercises the real
 * `sandboxFiles` codec:
 *   - restore stores the bytes `writeFiles` hands over, verbatim;
 *   - bounded reads preserve bytes through base64 encoding;
 *   - `listFiles` reports current contents with real byte sizes;
 *   - `readFile` returns stored content (decoded as UTF-8).
 *
 * Returns the live `fs` map (for content assertions) and a `SandboxCalls` record
 * so tests can assert a path was *never* read (e.g. skipped before buffering).
 */
export function makeFsSandbox(opts: FsSandboxOptions = {}): {
	instance: SandboxInstance;
	fs: Map<string, Uint8Array>;
	calls: SandboxCalls;
} {
	const root = opts.root ?? DEFAULT_FS_ROOT;
	const enc = (s: string) => new TextEncoder().encode(s);
	const fs =
		opts.files instanceof Map
			? opts.files
			: new Map<string, Uint8Array>(
					Object.entries(opts.files ?? {}).map(([rel, v]) => [
						rel,
						typeof v === 'string' ? enc(v) : v,
					]),
				);
	const calls: SandboxCalls = {
		exec: [],
		execOptions: [],
		mountBucket: [],
		startProcess: [],
		exposePort: [],
		writeFile: [],
		writeFiles: [],
		setEnvVars: [],
		setEnvDefaults: [],
		readFile: [],
		waitForPort: [],
		waitForPortOptions: [],
		destroy: 0,
		sequence: [],
	};

	/** Map an absolute (or already-relative) path to its `fs` key. */
	const toRel = (path: string) =>
		path === root ? '' : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;

	const instance = {
		async exec(cmd: string, options?: ExecOptions): Promise<ExecResult> {
			calls.exec.push(cmd);
			calls.execOptions.push(options);
			// Capture: base64 -w0 '<path>' or the portable base64 < '<path>' form.
			const capture = cmd.match(/^base64(?: -w0)?(?: <)? (.+)$/);
			if (capture) {
				const rel = toRel(fsUnquote(capture[1]));
				const bytes = fs.get(rel);
				if (bytes === undefined) return execResult(false, '', 'not found');
				return { success: true, stdout: fsBase64Encode(bytes), stderr: '' };
			}
			// mkdir -p ... (and any other prep command): no-op success.
			return { success: true, stdout: '', stderr: '' };
		},
		async execStream() {
			return new ReadableStream();
		},
		async readFileBounded(path: string, options: BoundedReadOptions): Promise<ReadFileResult> {
			if (!validReadBudget(options)) return readFileFailure();
			calls.readFile.push(path);
			const bytes = fs.get(toRel(path));
			if (bytes === undefined) return readFileFailure('NOT_FOUND');
			if (bytes.length > options.maxBytes) return readFileFailure();
			return { success: true, content: fsBase64Encode(bytes), encoding: 'base64' };
		},
		async readFile(path: string): Promise<ReadFileResult> {
			calls.readFile.push(path);
			const bytes = fs.get(toRel(path));
			if (bytes === undefined) return readFileFailure('NOT_FOUND');
			return { success: true, content: new TextDecoder().decode(bytes), encoding: 'utf-8' };
		},
		async listFiles(path: string): Promise<ListFilesResult> {
			const relativePath = toRel(path);
			if (fs.has(relativePath)) return listFilesFailure('NOT_A_DIRECTORY');
			const prefix = relativePath ? `${relativePath}/` : '';
			const files: FileInfo[] = [...fs.entries()]
				.filter(([rel]) => rel.startsWith(prefix))
				.map(([rel, bytes]) => ({
					name: rel.split('/').pop() ?? rel,
					absolutePath: `${root}/${rel}`,
					relativePath: rel,
					type: 'file' as const,
					size: opts.sizes?.[rel] ?? bytes.length,
				}));
			for (const directory of opts.directories ?? []) {
				if (!directory.startsWith(prefix)) continue;
				files.push({
					name: directory.split('/').pop() ?? directory,
					absolutePath: `${root}/${directory}`,
					relativePath: directory,
					type: 'directory',
					size: 0,
				});
			}
			return { success: true, files };
		},
		async writeFiles(files: readonly SandboxFileWrite[]) {
			calls.writeFiles.push([...files]);
			calls.writeFile.push(...files);
			for (const f of files) {
				// Bytes are stored verbatim; only string content is encoded. Passing a
				// Uint8Array through `enc` would stringify it ("1,2,3") and store garbage.
				fs.set(toRel(f.path), typeof f.content === 'string' ? enc(f.content) : f.content);
			}
		},
		async gitCheckout() {},
		async setEnvVars() {},
		async mountBucket() {},
		async unmountBucket() {},
		async startProcess() {
			throw new Error('not implemented');
		},
		async exposePort() {
			return { url: EXPOSED_URL };
		},
		async destroy() {
			calls.destroy++;
		},
	} satisfies SandboxInstance;

	return { instance, fs, calls };
}

export interface GitWorkingTreeSandboxOptions extends FsSandboxOptions {
	files: NonNullable<FsSandboxOptions['files']>;
	diff?: readonly (readonly [status: string, path: string])[];
	untracked?: readonly string[];
	/** Raw `git diff -z` stdout; overrides `diff`. */
	diffOutput?: string;
	/** Raw `git ls-files -z` stdout; overrides `untracked`. */
	untrackedOutput?: string;
	gitAvailable?: boolean;
	baseCommitAvailable?: boolean;
	baseCommitOutput?: string;
	baseCommitStderr?: string;
	diffFails?: boolean;
	secureReadFailures?: readonly string[];
}

const QUOTED_ARG = String.raw`'(?:[^']|'\\'')*'`;
const PYTHON_FILE_ARGS = new RegExp(`(${QUOTED_ARG}) (${QUOTED_ARG}) (\\d+)( allow-missing)?$`);
const SHELL_CWD = new RegExp(`^cd (${QUOTED_ARG}) && git `);

/**
 * `makeFsSandbox` plus canned answers for the Git commands proposal capture
 * and working-branch capture run: `diff`/`ls-files` listings, the O_NOFOLLOW
 * read and hash scripts (served from the in-memory files under `root`, which
 * stands in for the Git root). Nothing models `.gitignore`; only the capture
 * pathspec's excluded directories are dropped from `ls-files --cached`.
 */
export function makeGitWorkingTreeSandbox(options: GitWorkingTreeSandboxOptions) {
	const root = options.root ?? DEFAULT_FS_ROOT;
	const sandbox = makeFsSandbox(options);
	/** `fs` key for `path` relative to `directory`, or undefined outside `root`. */
	const keyOf = (directory: string, path: string): string | undefined => {
		const absolute = path ? `${directory}/${path}` : directory;
		if (absolute === root) return '';
		return absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : undefined;
	};
	const excludedByPathspec = (key: string) =>
		isRegenerableArtifactPath(key) ||
		key.split('/').some((segment) => segment === '.git' || segment === '__marimo__');
	const cannedAnswer = async (command: string): Promise<ExecResult | undefined> => {
		if (command.includes('test -e .git')) {
			return options.gitAvailable === false
				? execResult(false, '', 'not a repository')
				: execResult(true, 'git-working-tree', '');
		}
		if (command.includes('rev-parse --verify')) {
			return options.baseCommitAvailable === false
				? execResult(false, '', options.baseCommitStderr ?? 'unknown revision')
				: execResult(true, options.baseCommitOutput ?? `${'a'.repeat(40)}\n`, '');
		}
		if (command.includes('diff --name-status')) {
			if (options.diffFails) return execResult(false, '', 'diff failed');
			const output =
				options.diffOutput ??
				(options.diff ?? [])
					.flatMap(([status, path]) => [status, path])
					.map((field) => `${field}\0`)
					.join('');
			return execResult(true, output, '');
		}
		if (command.includes('ls-files --cached --others --exclude-standard')) {
			// Git lists paths relative to its cwd, which is the workdir, not the Git root.
			const cwd = fsUnquote(SHELL_CWD.exec(command)![1]);
			const output = [...sandbox.fs.keys()]
				.filter((key) => !excludedByPathspec(key))
				.map((key) => `${root}/${key}`)
				.filter((absolute) => absolute.startsWith(`${cwd}/`))
				.map((absolute) => `${absolute.slice(cwd.length + 1)}\0`)
				.join('');
			return execResult(true, output, '');
		}
		if (command.includes('ls-files --others')) {
			return execResult(
				true,
				options.untrackedOutput ?? (options.untracked ?? []).map((path) => `${path}\0`).join(''),
				'',
			);
		}
		if (command.includes('hashlib.sha256')) {
			const [, gitRoot, batch, limit] = PYTHON_FILE_ARGS.exec(command)!;
			const digests: Record<string, unknown>[] = [];
			for (const path of z.array(z.string()).parse(JSON.parse(fsUnquote(batch)))) {
				const key = keyOf(fsUnquote(gitRoot), path);
				if (key !== undefined && options.secureReadFailures?.includes(key)) {
					return execResult(false, '', 'not a regular file');
				}
				const bytes = key === undefined ? undefined : sandbox.fs.get(key);
				if (key === undefined || bytes === undefined) {
					digests.push({ path, missing: true });
					continue;
				}
				const size = options.sizes?.[key] ?? bytes.length;
				digests.push(
					size > Number(limit)
						? { path, error: 'too_large' }
						: { path, size_bytes: size, sha256: await proposalSha256(bytes) },
				);
			}
			return execResult(true, `${JSON.stringify(digests)}\n`, '');
		}
		if (command.includes('os.O_NOFOLLOW')) {
			const match = PYTHON_FILE_ARGS.exec(command);
			if (!match) return execResult(false, '', 'unsafe or missing file');
			const key = keyOf(fsUnquote(match[1]), fsUnquote(match[2]));
			if (key === undefined || options.secureReadFailures?.includes(key)) {
				return execResult(false, '', 'unsafe or missing file');
			}
			const bytes = sandbox.fs.get(key);
			if (bytes === undefined) {
				return match[4] ? execResult(true, '-', '') : execResult(false, '', 'not found');
			}
			return execResult(true, fsBase64Encode(bytes), '');
		}
		return undefined;
	};
	const exec = vi.fn<SandboxInstance['exec']>(async (command, execOptions) => {
		const canned = await cannedAnswer(command);
		// Delegation records the call itself; canned answers must be recorded here.
		if (canned === undefined) return sandbox.instance.exec(command, execOptions);
		sandbox.calls.exec.push(command);
		sandbox.calls.execOptions.push(execOptions);
		return canned;
	});
	return { ...sandbox, instance: { ...sandbox.instance, exec }, exec };
}

/** A fake `SandboxProvider` that records the options of its last `create` call. */
export interface FakeCompute extends SandboxProvider {
	lastCreateOptions?: CreateSandboxOptions;
}

export interface FakeComputeOptions {
	/** Advertised provider capabilities; omit to model a single-port backend. */
	capabilities?: SandboxProvider['capabilities'];
}

/** Wrap a `SandboxInstance` in a single-sandbox `SandboxProvider`. */
export function fakeComputeFrom(
	instance: SandboxInstance,
	options: FakeComputeOptions = {},
): FakeCompute {
	const provider: FakeCompute = {
		...(options.capabilities ? { capabilities: options.capabilities } : {}),
		create(_id, createOptions) {
			provider.lastCreateOptions = createOptions;
			return instance;
		},
		connectExisting: () => instance,
		proxy: async () => null,
	};
	return provider;
}

/**
 * A healthy fake `SandboxProvider`. Pass `FakeSandboxOptions` to exercise failure
 * branches — e.g. `makeFakeCompute({ failExec: 'true' })` makes the reachability
 * check throw so provisioning rejects.
 */
export function makeFakeCompute(opts: FakeSandboxOptions & FakeComputeOptions = {}): FakeCompute {
	const { capabilities, ...sandbox } = opts;
	return fakeComputeFrom(makeFakeSandbox(sandbox).instance, { capabilities });
}

/**
 * A no-op `SandboxProvider` for routes that never provision a sandbox. `proxy`
 * returns null; `create` throws to surface accidental provisioning in tests.
 */
export const noopCompute: SandboxProvider = {
	create: () => {
		throw new Error('noopCompute.create() should not be called');
	},
	proxy: async () => null,
};

/**
 * A `SandboxProvider` double for the reconciler: records which sandbox ids get
 * destroyed and lets a test set what `listActive()` reports as the provider's
 * live truth.
 */
export class RecordingCompute implements SandboxProvider {
	readonly destroyed: string[] = [];
	active: ActiveSandbox[] = [];

	create(id: SandboxId): SandboxInstance {
		return this.instance(id);
	}

	private instance(id: SandboxId): SandboxInstance {
		const provider = this;
		// The reconciler's save-on-reap reads session artifacts off the sandbox
		// before destroying it; the fake reports no files so `commitSession` runs
		// with empty artifacts. `destroy()` records the teardown.
		return {
			...makeFakeSandbox().instance,
			async exec(command: string) {
				return command.includes('/api/status/connections')
					? execResult(true, '0', '')
					: execResult(false, '', 'Unsupported fake command');
			},
			async readFile() {
				return readFileFailure('NOT_FOUND');
			},
			async listFiles() {
				return listFilesFailure();
			},
			async destroy() {
				provider.destroyed.push(id);
				provider.active = provider.active.filter((item) => item.id !== id);
			},
		};
	}

	async proxy(): Promise<Response | null> {
		return null;
	}

	connectExisting(id: SandboxId): SandboxInstance {
		// Attachment itself never fails: like real providers, a missing sandbox fails on first use.
		const attached = this.instance(id);
		const missing = () => !this.active.some((sandbox) => sandbox.id === id);
		const gone = () => Promise.reject(new NotFoundError(`Sandbox ${id} is no longer available`));
		return {
			...attached,
			exec: (...args: Parameters<SandboxInstance['exec']>) =>
				missing() ? gone() : attached.exec(...args),
			readFile: (...args: Parameters<SandboxInstance['readFile']>) =>
				missing() ? gone() : attached.readFile(...args),
			listFiles: (...args: Parameters<SandboxInstance['listFiles']>) =>
				missing() ? gone() : attached.listFiles(...args),
		};
	}

	async listActive(): Promise<ActiveSandbox[]> {
		return this.active;
	}
}
