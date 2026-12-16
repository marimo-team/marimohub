/**
 * Local (dev) compute backend.
 *
 * Runs a marimo kernel as a child process ON THE HOST and exposes it directly
 * at `http://<host>:<port>` for the browser to iframe — no cloud account, no
 * container. It implements the same `SandboxProvider`/`SandboxInstance` ports as
 * the Modal and Cloudflare adapters, so the API, provisioner, and frontend are
 * unchanged.
 *
 * Requirements: `uv` (and Python) must be installed on the host PATH — that is
 * what `uv run marimo edit …` needs. This backend is for local development only;
 * it has no isolation and is not safe for shared/production use.
 *
 * Two impedance mismatches with the provider-agnostic core are handled here:
 *  - core uses sandbox-absolute workspace and control-file paths; each sandbox
 *    gets a private root and those paths are rewritten beneath it.
 *  - core hardcodes `--port 2718`; we allocate a real free port per sandbox and
 *    map the logical port (2718) → the real port so multiple kernels coexist.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { asRecord } from '@marimo-hub/core/validation';
import { requestLifecycle } from './lifecycleTransport';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
	validateOutputBudget,
	readBoundedFile,
	buildGitCloneCommand,
	launchWithProcess,
	mapWithConcurrency,
	pollUntilReady,
	withEnvPrefix,
	WRITE_CONCURRENCY,
} from '@marimo-hub/compute-commons';
import { readBinaryFile, writeBinaryFile, Utf8TailBuffer } from '@marimo-hub/compute-commons/node';
import { NotFoundError } from '@marimo-hub/core/errors';
import { KERNEL_AUTH_TOKEN_FILE } from '@marimo-hub/core/kernel-auth';
import { MARIMO_VERSION_COMMAND } from '@marimo-hub/core/marimo-launch';
import { SURFACE_STATE_ROOT } from '@marimo-hub/core/surface-state';
import type { SandboxId } from '@marimo-hub/core/ids';
import type {
	BoundedReadOptions,
	ActiveSandbox,
	ExecOptions,
	ExecResult,
	ExecStreamOptions,
	ExposePortOptions,
	ExposePortResult,
	FileInfo,
	GitCheckoutOptions,
	LaunchProcessOptions,
	ListFilesOptions,
	ListFilesResult,
	MountBucketOptions,
	ReadFileResult,
	SandboxFileWrite,
	SandboxLaunchResult,
	SandboxInstance,
	SandboxProcess,
	SandboxProvider,
	SetEnvVarsOptions,
	StartProcessOptions,
	WaitForPortOptions,
} from '@marimo-hub/core/ports/sandbox';
import { execResult, listFilesFailure, readFileFailure } from '@marimo-hub/core/ports/sandbox';

// Kernel processes can run for hours; diagnostics only need their recent output.
const OUTPUT_TAIL_CHARS = 64 * 1024;

function captureOutput(child: ChildProcess) {
	const stdout = new Utf8TailBuffer(OUTPUT_TAIL_CHARS);
	const stderr = new Utf8TailBuffer(OUTPUT_TAIL_CHARS);
	child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk));
	child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk));
	return { stdout, stderr };
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals | number): void {
	if (!child.pid) {
		child.kill(signal);
		return;
	}
	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

function childIsRunning(child: ChildProcess): boolean {
	return child.exitCode === null && child.signalCode === null;
}

async function waitForChildren(
	children: readonly ChildProcess[],
	timeoutMs: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.all(
				children.map(
					(child) =>
						new Promise<void>((resolve) => {
							if (!childIsRunning(child)) {
								resolve();
								return;
							}
							child.once('exit', () => resolve());
							child.once('error', () => resolve());
						}),
				),
			),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

const WORKSPACE = '/workspace';
const PORT_OPTION = /(['"]?)--port\1(\s+)(['"]?)(\d+)\3/;
const BIND_ADDR_OPTION = /(['"]?)--bind-addr\1(\s+)(['"]?)([^\s'"]+):(\d+)\3/;

export interface PortRange {
	start: number;
	end: number;
}

interface ReservedPort {
	port: number;
	release(): Promise<void>;
}

function bindPort(port: number, host: string): Promise<ReservedPort> {
	return new Promise((resolve, reject) => {
		const server = net.createServer((socket) => socket.destroy());
		server.unref();
		server.once('error', reject);
		server.listen(port, host, () => {
			const address = server.address();
			if (!address || typeof address === 'string') {
				server.close();
				reject(new Error('Expected a TCP listening address'));
				return;
			}
			let releasing: Promise<void> | undefined;
			resolve({
				port: address.port,
				release: () =>
					(releasing ??= new Promise<void>((done) => {
						server.close(() => done());
					})),
			});
		});
	});
}

async function allocatePort(host: string, range?: PortRange): Promise<ReservedPort> {
	if (!range) return bindPort(0, host);
	for (let port = range.start; port <= range.end; port++) {
		try {
			return await bindPort(port, host);
		} catch {
			continue;
		}
	}
	throw new Error(`no free port in range ${range.start}-${range.end}`);
}

/** Resolve once a TCP listener accepts a connection on the port, or true/false. */
function tcpReady(port: number, host: string): Promise<boolean> {
	return new Promise((resolve) => {
		const sock = net.connect({ port, host });
		sock.once('connect', () => {
			sock.destroy();
			resolve(true);
		});
		sock.once('error', () => {
			sock.destroy();
			resolve(false);
		});
	});
}

/** Rewrite `/workspace` references in a shell command to a sandbox's real root. */
export function rewriteWorkspace(cmd: string, root: string): string {
	const resolved = path.join(root, WORKSPACE);
	// Callers can already supply process paths through resolveProcessPath.
	return cmd
		.split(resolved)
		.map((part) => part.replaceAll(WORKSPACE, resolved))
		.join(resolved);
}

export function rewriteSandboxPaths(cmd: string, root: string): string {
	return rewriteWorkspace(cmd, root)
		.replaceAll(SURFACE_STATE_ROOT, path.join(root, SURFACE_STATE_ROOT.slice(1)))
		.replaceAll(KERNEL_AUTH_TOKEN_FILE, path.join(root, KERNEL_AUTH_TOKEN_FILE.slice(1)));
}

/**
 * Scan from `start` for the end of the current shell command, i.e. the first
 * top-level (outside single/double quotes) separator — `&&`, `||`, `|`, `;`, or
 * a backgrounding `&`. Returns `cmd.length` if none. Not a full shell parser:
 * it tracks quoting so an `&&` inside a quoted argument is not mistaken for a
 * separator, which is enough for the launch commands we rewrite.
 */
function commandSegmentEnd(cmd: string, start: number): number {
	let quote: '"' | "'" | null = null;
	for (let i = start; i < cmd.length; i++) {
		const ch = cmd[i];
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ';' || ch === '|' || ch === '&') return i;
	}
	return cmd.length;
}

/**
 * Adjust a `uv run … marimo …` command for local execution. Pure (no `this`) so
 * the branchy rewrite logic is unit-testable:
 *  - inject `--with marimo` so marimo is available even if the notebook's
 *    pyproject.toml doesn't declare it (installed into an ephemeral env);
 *  - append `--host <bindHost>` when binding a non-default interface (Docker:
 *    0.0.0.0), so the kernel is reachable through the published port.
 * Commands without a `uv run` launch segment and already-configured ones pass
 * through unchanged.
 */
export function prepareMarimoCommand(command: string, bindHost: string): string {
	// Local sandboxes supply marimo through uv, including for the runtime-layer version lookup.
	const cmd = command.replaceAll(
		MARIMO_VERSION_COMMAND,
		MARIMO_VERSION_COMMAND.replace('uv run ', 'uv run --with marimo '),
	);
	const uvRunPrefix = /(^|(?:&&|;)\s*)uv run (?=[^&]*\bmarimo\b)/;
	const match = uvRunPrefix.exec(cmd);
	if (!match) return cmd;
	// Localize edits to the launch segment (`uv run … marimo …`), which runs from
	// `uv run` to the next top-level separator (or end of string). Flags injected
	// outside it would land on an unrelated setup/teardown command.
	const launchStart = match.index + match[1].length;
	const launchEnd = commandSegmentEnd(cmd, launchStart);
	let segment = cmd.slice(launchStart, launchEnd);
	if (!segment.includes('--with marimo')) {
		segment = segment.replace(/^uv run /, 'uv run --with marimo ');
	}
	if (bindHost !== '127.0.0.1' && !segment.includes('--host')) {
		segment = segment.replace(/\s*$/, ` --host ${bindHost}$&`);
	}
	return cmd.slice(0, launchStart) + segment + cmd.slice(launchEnd);
}

export interface LocalComputeOptions {
	/** Parent directory for local sandbox roots. Defaults to the OS temporary directory. */
	root?: string;
	/** Host the exposed kernel URL points at (what the browser hits). Default `localhost`. */
	host?: string;
	/**
	 * Interface marimo binds to. Default `127.0.0.1` (host mode). In Docker set
	 * `0.0.0.0` so the kernel is reachable through a published container port.
	 */
	bindHost?: string;
	/**
	 * Restrict kernel ports to this inclusive range. Required in Docker, where
	 * only a fixed published range is reachable; omit on the host for ephemeral
	 * ports.
	 */
	ports?: PortRange;
}

class LocalSandboxInstance implements SandboxInstance {
	readonly supportsBucketMount = false;
	private readonly root: string;
	private readonly host: string;
	private readonly bindHost: string;
	private readonly ports?: PortRange;
	private readonly children = new Set<ChildProcess>();
	/** Logical port (as named in core, e.g. 2718) → real allocated host port. */
	private readonly portMap = new Map<number, number>();
	// Hold listeners until launch so concurrently prepared sandboxes cannot claim the same port.
	private readonly portReservations = new Map<number, Promise<ReservedPort>>();
	private readonly pendingWrites = new Set<Promise<unknown>>();
	private env: Record<string, string> = {};
	private envDefaults: Record<string, string> = {};
	private destroyPromise?: Promise<void>;
	private initialized = false;
	/** ISO timestamp the instance was constructed — surfaced via listActive(). */
	readonly createdAt = new Date().toISOString();

	/** True while at least one kernel child process is still running. */
	hasLiveChildren(): boolean {
		return this.children.size > 0;
	}

	constructor(
		id: SandboxId,
		opts: Required<Pick<LocalComputeOptions, 'root' | 'host' | 'bindHost'>> &
			Pick<LocalComputeOptions, 'ports'>,
		private readonly onDestroyed?: () => void,
	) {
		this.root = path.join(opts.root, `marimohub-sandbox-${id}`);
		this.host = opts.host;
		this.bindHost = opts.bindHost;
		this.ports = opts.ports;
	}

	/**
	 * Resolve an absolute sandbox path (e.g. /workspace/...) under this sandbox
	 * root, or `null` if it would escape the root. path.join normalizes, so a `..`
	 * in a notebook-controlled path could otherwise read/write anywhere the server
	 * user can.
	 */
	private resolveContained(p: string): string | null {
		const abs = path.join(this.root, p);
		const rootPrefix = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
		if (abs !== this.root && !abs.startsWith(rootPrefix)) return null;
		return abs;
	}

	/** Map a sandbox path under the root, throwing if it escapes. */
	private mapPath(p: string): string {
		const abs = this.resolveContained(p);
		if (abs === null) throw new Error(`sandbox path escapes the sandbox root: ${p}`);
		return abs;
	}

	async getHomeDirectory(): Promise<string> {
		await this.ensureRoot();
		const home = '/home/appuser';
		await mkdir(this.mapPath(home), { recursive: true });
		await this.setEnvVars({ HOME: this.mapPath(home) });
		return home;
	}

	resolveProcessPath(p: string): string {
		return this.mapPath(p);
	}

	private get processHost(): string {
		if (this.bindHost === '0.0.0.0') return '127.0.0.1';
		if (this.bindHost === '::') return '::1';
		return this.bindHost;
	}

	resolveProcessUrl(url: string): string {
		const resolved = new URL(url);
		const host = this.processHost;
		resolved.hostname = net.isIP(host) === 6 ? `[${host}]` : host;
		const port = Number(resolved.port || (resolved.protocol === 'https:' ? 443 : 80));
		resolved.port = String(this.portMap.get(port) ?? port);
		return resolved.toString();
	}

	async isPortReady(port: number, options?: Omit<WaitForPortOptions, 'timeout'>): Promise<boolean> {
		try {
			await fetch(this.resolveProcessUrl(`http://127.0.0.1:${port}${options?.path ?? '/'}`), {
				redirect: 'manual',
				signal: AbortSignal.timeout(2_000),
			});
			return true;
		} catch {
			return false;
		}
	}

	/** Map sandbox-absolute paths in a shell command beneath the local sandbox root. */
	private rewriteCmd(cmd: string): string {
		return rewriteSandboxPaths(cmd, this.root);
	}

	/** Adjust a `uv run … marimo …` command for local execution (see {@link prepareMarimoCommand}). */
	private prepareMarimoCmd(cmd: string): string {
		return prepareMarimoCommand(cmd, this.bindHost);
	}

	private async ensureRoot(): Promise<void> {
		this.assertActive();
		if (this.initialized) await stat(this.root);
		else {
			await this.trackWrite(mkdir(this.root, { recursive: true }));
			this.initialized = true;
		}
		this.assertActive();
	}

	private assertActive(): void {
		if (this.destroyPromise) throw new Error('local sandbox has been destroyed');
	}

	private spawnShell(
		command: string,
		options: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean } = {},
	): ChildProcess {
		this.assertActive();
		// Spawn env entries are forced; guarded defaults defer to the inherited host env.
		return spawn('sh', ['-c', withEnvPrefix(command, {}, this.envDefaults)], {
			cwd: options.cwd ?? this.root,
			env: { ...process.env, ...this.env, ...options.env },
			detached: options.detached,
		});
	}

	private trackChild(child: ChildProcess): ChildProcess {
		this.children.add(child);
		const forget = () => this.children.delete(child);
		child.once('exit', () => {
			// The shell's group must not outlive its ownership record.
			killProcessGroup(child, 'SIGKILL');
			forget();
		});
		child.once('error', forget);
		return child;
	}

	async requestLifecycle(directory: string, request: Record<string, unknown>) {
		await this.ensureRoot();
		return requestLifecycle(this.resolveProcessPath(directory), request);
	}

	async exec(cmd: string, options?: ExecOptions): Promise<ExecResult> {
		return this.runCommand(this.rewriteCmd(cmd), options);
	}

	private async runCommand(cmd: string, options?: ExecOptions): Promise<ExecResult> {
		if (options?.maxOutputBytes !== undefined) validateOutputBudget(options.maxOutputBytes);
		await this.ensureRoot();
		return new Promise((resolve) => {
			const child = this.trackChild(this.spawnShell(cmd, { detached: true }));
			let overflow = false;
			let bytes = 0;
			const stdout = new Utf8TailBuffer(options?.maxOutputBytes ?? OUTPUT_TAIL_CHARS);
			const stderr = new Utf8TailBuffer(options?.maxOutputBytes ?? OUTPUT_TAIL_CHARS);
			const append = (chunk: Buffer, sink: Utf8TailBuffer) => {
				if (overflow) return;
				bytes += chunk.length;
				if (options?.maxOutputBytes !== undefined && bytes > options.maxOutputBytes) {
					overflow = true;
					killProcessGroup(child, 'SIGKILL');
					return;
				}
				sink.append(chunk);
			};
			child.stdout?.on('data', (chunk: Buffer) => append(chunk, stdout));
			child.stderr?.on('data', (chunk: Buffer) => append(chunk, stderr));
			let timedOut = false;
			const timer =
				options?.timeout !== undefined && options.timeout > 0
					? setTimeout(
							() => {
								timedOut = true;
								killProcessGroup(child, 'SIGKILL');
							},
							Math.max(1, options.timeout - Math.min(100, options.timeout / 10)),
						)
					: undefined;
			timer?.unref();
			child.on('error', (err) => {
				clearTimeout(timer);
				resolve(
					execResult(false, stdout.toString(), stderr.toString() + String(err), 'SPAWN_FAILED'),
				);
			});
			child.on('close', (code) => {
				clearTimeout(timer);
				const timeoutMessage = timedOut ? `command timed out after ${options?.timeout}ms` : '';
				resolve(
					execResult(
						!timedOut && !overflow && code === 0,
						stdout.toString(),
						[stderr.toString(), timeoutMessage].filter(Boolean).join('\n'),
					),
				);
			});
		});
	}

	async execStream(cmd: string, _options?: ExecStreamOptions): Promise<ReadableStream> {
		await this.ensureRoot();
		const child = this.trackChild(this.spawnShell(this.rewriteCmd(cmd), { detached: true }));
		// An undrained stderr pipe can fill and block the child before stdout completes.
		child.stderr?.resume();
		const stdout = child.stdout ?? Readable.from([]);
		stdout.once('close', () => {
			if (stdout.readableAborted) killProcessGroup(child, 'SIGKILL');
		});
		const stream = Readable.toWeb(stdout);
		if (!(stream instanceof ReadableStream)) throw new Error('Expected a Web ReadableStream');
		return stream;
	}

	private async streamPath(p: string) {
		this.assertActive();
		const mapped = this.mapPath(p);
		await this.ensureRoot();
		return path.join(
			await realpath(path.dirname(this.root)),
			path.basename(this.root),
			path.relative(this.root, mapped),
		);
	}
	async *readFileStream(p: string, size: number) {
		const target = await this.streamPath(p);
		this.assertActive();
		yield* readBinaryFile(['python3'], target, size);
	}
	async writeFileStream(p: string, chunks: AsyncIterable<Uint8Array>, size: number) {
		const target = await this.streamPath(p);
		this.assertActive();
		await this.trackWrite(writeBinaryFile(['python3'], target, chunks, size));
	}
	async readFileBounded(p: string, options: BoundedReadOptions): Promise<ReadFileResult> {
		let mapped: string;
		try {
			mapped = this.mapPath(p);
		} catch {
			return readFileFailure();
		}
		await this.ensureRoot();
		// macOS temporary directories have trusted symlink ancestors (/var -> /private/var).
		const parent = await realpath(path.dirname(this.root));
		const target = path.join(parent, path.basename(this.root), path.relative(this.root, mapped));
		return readBoundedFile(target, options, (command, limits) => this.runCommand(command, limits));
	}

	async readFile(p: string): Promise<ReadFileResult> {
		try {
			const content = await readFile(this.mapPath(p), 'utf-8');
			return { success: true, content, encoding: 'utf-8' };
		} catch (err) {
			const code = asRecord(err)?.code;
			return readFileFailure(code === 'ENOENT' || code === 'ENOTDIR' ? 'NOT_FOUND' : 'READ_FAILED');
		}
	}

	async listFiles(p: string, options?: ListFilesOptions): Promise<ListFilesResult> {
		try {
			const base = this.mapPath(p);
			const files: FileInfo[] = [];
			const visit = async (directory: string, relativeDirectory: string): Promise<void> => {
				const entries = await readdir(directory, { withFileTypes: true });
				for (const entry of entries) {
					if (!options?.includeHidden && entry.name.startsWith('.')) continue;
					const relativePath = relativeDirectory
						? path.join(relativeDirectory, entry.name)
						: entry.name;
					const hostPath = path.join(directory, entry.name);
					let size = 0;
					try {
						size = (await stat(hostPath)).size;
					} catch {
						// Metadata is best-effort; the entry is still useful to callers.
					}
					files.push({
						name: entry.name,
						absolutePath: path.join(p, relativePath),
						relativePath,
						type: entry.isDirectory()
							? 'directory'
							: entry.isSymbolicLink()
								? 'symlink'
								: entry.isFile()
									? 'file'
									: 'other',
						size,
					});
					if (options?.recursive && entry.isDirectory()) {
						await visit(hostPath, relativePath);
					}
				}
			};
			await visit(base, '');
			return { success: true, files };
		} catch (error) {
			return listFilesFailure(
				asRecord(error)?.code === 'ENOTDIR' ? 'NOT_A_DIRECTORY' : 'LIST_FAILED',
			);
		}
	}

	async writeFiles(files: readonly SandboxFileWrite[]): Promise<void> {
		this.assertActive();
		// Local writes are cheap (no round-trip), so a plain bounded loop is enough.
		const pending = mapWithConcurrency(files, WRITE_CONCURRENCY, async (f) => {
			const abs = this.resolveContained(f.path);
			if (abs === null) {
				console.warn(`writeFiles: skipping path outside sandbox root: ${f.path}`);
				return;
			}
			await mkdir(path.dirname(abs), { recursive: true });
			// `encoding` applies to string content only; bytes are written verbatim.
			await writeFile(abs, f.content, typeof f.content === 'string' ? 'utf-8' : null);
		});
		await this.trackWrite(pending);
	}

	private async trackWrite(pending: Promise<unknown>): Promise<void> {
		this.pendingWrites.add(pending);
		try {
			await pending;
		} finally {
			this.pendingWrites.delete(pending);
		}
	}

	async gitCheckout(repo: string, options?: GitCheckoutOptions): Promise<void> {
		// shellQuote'd args (via buildGitCloneCommand) close the injection hole the
		// previous raw interpolation left open.
		const res = await this.exec(buildGitCloneCommand(repo, options));
		if (!res.success) throw new Error(`git checkout failed: ${res.stderr}`);
	}

	async setEnvVars(vars: Record<string, string>, options?: SetEnvVarsOptions): Promise<void> {
		if (options?.onlyIfUnset) {
			this.envDefaults = { ...this.envDefaults, ...vars };
		} else {
			this.env = { ...this.env, ...vars };
		}
	}

	async mountBucket(_options: MountBucketOptions): Promise<void> {
		// Intentional: no FUSE locally. Throwing makes SandboxProvisioner fall
		// back to copying notebook files into the workspace.
		throw new Error('local compute uses file copy, not bucket mount');
	}

	async unmountBucket(_mountPath: string): Promise<void> {
		// No-op: nothing was mounted.
	}

	async startProcess(cmd: string, options?: StartProcessOptions): Promise<SandboxProcess> {
		await this.ensureRoot();

		// Map the logical port in the command (e.g. 2718) to a real free port so
		// concurrent sandboxes don't collide on the same host.
		const portMatch = PORT_OPTION.exec(cmd);
		const bindAddrMatch = BIND_ADDR_OPTION.exec(cmd);
		const logical = portMatch
			? Number(portMatch[4])
			: bindAddrMatch
				? Number(bindAddrMatch[5])
				: undefined;
		let command = this.prepareMarimoCmd(this.rewriteCmd(cmd));
		if (logical !== undefined) {
			const { port: real } = await this.reservePort(logical);
			if (portMatch) {
				command = command.replace(
					PORT_OPTION,
					(_match, flagQuote, spacing, valueQuote) =>
						`${flagQuote}--port${flagQuote}${spacing}${valueQuote}${real}${valueQuote}`,
				);
			} else {
				command = command.replace(
					BIND_ADDR_OPTION,
					(_match, flagQuote, spacing, valueQuote, address) =>
						`${flagQuote}--bind-addr${flagQuote}${spacing}${valueQuote}${address}:${real}${valueQuote}`,
				);
			}
			if (command.includes('__MARIMOHUB_LAUNCH_')) {
				command = command.replace(new RegExp(`'${logical}'$`), `'${real}'`);
			}
		}

		const cwd = options?.cwd ? this.mapPath(options.cwd) : this.root;
		await mkdir(cwd, { recursive: true });
		this.assertActive();
		if (logical !== undefined) await (await this.reservePort(logical)).release();
		this.assertActive();

		const child = this.trackChild(
			this.spawnShell(command, {
				cwd,
				env: options?.env,
				detached: true,
			}),
		);

		const { stdout, stderr } = captureOutput(child);

		let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
		child.on('exit', (code, signal) => {
			exitInfo = { code, signal };
		});

		const portMap = this.portMap;
		const processHost = this.processHost;
		const id = String(child.pid ?? `proc-${this.children.size}`);

		const proc: SandboxProcess = {
			id,
			command,
			async kill(signal?: string) {
				const name = signal?.toUpperCase() ?? 'SIGTERM';
				const signals: Readonly<Record<string, number | undefined>> = os.constants.signals;
				const signalNumber = signals[name];
				if (typeof signalNumber !== 'number') throw new Error(`Unknown signal: ${name}`);
				killProcessGroup(child, signalNumber);
			},
			async waitForPort(port: number, opts?: WaitForPortOptions) {
				const real = portMap.get(port) ?? port;
				const timeout = opts?.timeout ?? 30_000;
				await pollUntilReady(
					() => {
						// A process that exited before the port opened is unrecoverable —
						// throw to abort the wait immediately (pollUntilReady won't retry).
						if (exitInfo) {
							throw new Error(
								`process exited (code ${exitInfo.code}) before port ${port} was ready.\n${stderr.toString() || stdout.toString()}`,
							);
						}
						return tcpReady(real, processHost);
					},
					{
						timeoutMs: timeout,
						intervalMs: 200,
						timeoutMessage: () =>
							`timed out waiting for port ${port} after ${timeout}ms.\n${stderr.toString() || stdout.toString()}`,
					},
				);
			},
			async getLogs() {
				return { stdout: stdout.toString(), stderr: stderr.toString() };
			},
		};
		return proc;
	}

	async launchProcess(cmd: string, options: LaunchProcessOptions): Promise<SandboxLaunchResult> {
		return launchWithProcess({
			setup: options.setup,
			command: this.prepareMarimoCmd(cmd),
			port: options.port,
			startupTimeout: options.startupTimeout,
			waitForPort: options.waitForPort,
			start: (command) =>
				this.startProcess(command, {
					cwd: options.cwd,
					env: options.env,
					processId: options.processId,
				}),
		});
	}

	private reservePort(port: number): Promise<ReservedPort> {
		const cached = this.portReservations.get(port);
		if (cached) return cached;
		const pending = allocatePort(this.bindHost, this.ports).then(async (reserved) => {
			try {
				this.assertActive();
				this.portMap.set(port, reserved.port);
				return reserved;
			} catch (error) {
				await reserved.release();
				throw error;
			}
		});
		this.portReservations.set(port, pending);
		void pending.catch(() => {
			if (this.portReservations.get(port) === pending) this.portReservations.delete(port);
		});
		return pending;
	}

	async prepareExposure(port: number, _options: ExposePortOptions): Promise<ExposePortResult> {
		await this.ensureRoot();
		const reserved = await this.reservePort(port);
		return { url: `http://${this.host}:${reserved.port}` };
	}

	async exposePort(port: number, _options: ExposePortOptions): Promise<ExposePortResult> {
		const real = this.portMap.get(port) ?? port;
		return { url: `http://${this.host}:${real}` };
	}

	async destroy(): Promise<void> {
		if (this.destroyPromise) return this.destroyPromise;
		const children = [...this.children];
		this.destroyPromise = (async () => {
			for (const child of children) killProcessGroup(child, 'SIGTERM');
			await waitForChildren(children, 2_000);
			for (const child of children) {
				if (childIsRunning(child)) killProcessGroup(child, 'SIGKILL');
			}
			await waitForChildren(children, 500);
			this.children.clear();
			await Promise.allSettled(
				[...this.portReservations.values()].map(async (pending) => (await pending).release()),
			);
			this.portReservations.clear();
			this.portMap.clear();
			await Promise.allSettled(this.pendingWrites);
			await rm(this.root, { recursive: true, force: true });
			this.onDestroyed?.();
		})();
		return this.destroyPromise;
	}
}

/**
 * A strict attachment to a sandbox that is not running. Every use fails with
 * `NotFoundError`, per the port contract; destroy still cleans up a stopped
 * instance's root so teardown stays idempotent.
 */
function missingSandbox(id: SandboxId, stopped?: LocalSandboxInstance): SandboxInstance {
	const gone = () => Promise.reject(new NotFoundError(`Existing sandbox ${id} is not running`));
	return {
		supportsBucketMount: false,
		exec: gone,
		execStream: gone,
		readFile: gone,
		listFiles: gone,
		writeFiles: gone,
		gitCheckout: gone,
		setEnvVars: gone,
		mountBucket: gone,
		unmountBucket: gone,
		startProcess: gone,
		exposePort: gone,
		destroy: async () => {
			await stopped?.destroy();
		},
	};
}

export class LocalCompute implements SandboxProvider {
	readonly capabilities = { multiPort: true, sessionSpecificPaths: true } as const;
	private readonly root: string;
	private readonly host: string;
	private readonly bindHost: string;
	private readonly ports?: PortRange;
	// Re-resolution must return the same live instance so teardown can find its
	// child process; destroy evicts it so a later create gets fresh state.
	private readonly instances = new Map<SandboxId, LocalSandboxInstance>();
	private disposePromise?: Promise<void>;

	constructor(options?: LocalComputeOptions) {
		this.root = path.resolve(options?.root || os.tmpdir());
		this.host = options?.host || 'localhost';
		this.bindHost = options?.bindHost || '127.0.0.1';
		this.ports = options?.ports;
	}

	create(id: SandboxId): SandboxInstance {
		if (this.disposePromise) throw new Error('local compute has been disposed');
		let instance = this.instances.get(id);
		if (!instance) {
			const next = new LocalSandboxInstance(
				id,
				{
					root: this.root,
					host: this.host,
					bindHost: this.bindHost,
					ports: this.ports,
				},
				() => {
					if (this.instances.get(id) === next) this.instances.delete(id);
				},
			);
			instance = next;
			this.instances.set(id, instance);
		}
		return instance;
	}

	connectExisting(id: SandboxId): SandboxInstance {
		if (this.disposePromise) throw new Error('local compute has been disposed');
		const instance = this.instances.get(id);
		if (instance?.hasLiveChildren()) return instance;
		return missingSandbox(id, instance);
	}

	async proxy(): Promise<Response | null> {
		// The browser reaches the kernel directly at http://host:port; nothing to proxy.
		return null;
	}

	async listActive(): Promise<ActiveSandbox[]> {
		// A local sandbox is "live" only while its kernel child process is running;
		// a destroyed (or never-started) instance is dropped so the reconciler sees
		// the same truth the host process holds.
		const active: ActiveSandbox[] = [];
		for (const [id, instance] of this.instances) {
			if (instance.hasLiveChildren()) {
				active.push({ id, createdAt: instance.createdAt });
			}
		}
		return active;
	}

	private async destroyInstances(): Promise<void> {
		await Promise.all([...this.instances.values()].map((instance) => instance.destroy()));
	}

	[Symbol.asyncDispose](): Promise<void> {
		return (this.disposePromise ??= this.destroyInstances());
	}
}
