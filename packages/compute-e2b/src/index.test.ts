import { describe, expect, it, vi } from 'vitest';
import { NOT_A_DIRECTORY_EXIT_CODE, NOT_A_DIRECTORY_MARKER } from '@marimo-hub/compute-commons';
import { Seconds } from '@marimo-hub/core/duration';
import type { SandboxId } from '@marimo-hub/core/ids';
import { listFilesFailure } from '@marimo-hub/core/ports/sandbox';
import type { SandboxLaunchResult } from '@marimo-hub/core/ports/sandbox';
import {
	expectLaunchResult,
	expectListFilesResult,
} from '@marimo-hub/core/testing/result-assertions';
import {
	computeContract,
	isContractNonDirectoryFindCommand,
	scriptContractLaunch,
} from '@marimo-hub/core/testing/compute-contract';
import { createE2bClient, E2bCompute } from './index';
import type {
	E2bClient,
	E2bConfig,
	E2bExecResult,
	E2bSdk,
	E2bSandboxHandle,
	E2bSandboxInfo,
} from './index';

/**
 * Hermetic tests for the E2B adapter: an in-memory fake `E2bClient` (no SDK, no
 * network) keyed by the E2B id it assigns, so reconnect/list/kill-by-tag behave
 * realistically — the analogue of the CoreWeave adapter's fake-client suite.
 */

const SANDBOX_ID = 'sb-aaaaaaaaaaaaaaaa' as SandboxId;
const baseConfig: E2bConfig = { apiKey: 'key', template: 'marimo-tpl' };

interface FakeSandbox {
	info: E2bSandboxInfo;
	files: Map<string, string>;
	killed: boolean;
}

class FakeE2b implements E2bClient {
	readonly sandboxes = new Map<string, FakeSandbox>();
	readonly createCalls: {
		template?: string;
		metadata?: Record<string, string>;
		timeoutMs?: number;
		envs?: Record<string, string>;
	}[] = [];
	readonly runCalls: string[] = [];
	readonly runOptions: {
		cmd: string;
		options?: { cwd?: string; envs?: Record<string, string> };
	}[] = [];
	readonly backgroundCalls: {
		cmd: string;
		options?: { cwd?: string; envs?: Record<string, string> };
	}[] = [];
	readonly connectCalls: string[] = [];
	killedBackgroundCommands = 0;
	private seq = 0;

	constructor(
		private readonly opts: {
			failOn?: (cmd: string) => boolean;
			runResult?: (cmd: string) => E2bExecResult | undefined;
			beforeCreate?: () => Promise<void>;
			beforeKill?: (sandbox: FakeSandbox) => Promise<void>;
			/** When true, `commands.runBackground` rejects (a failed process start). */
			failBackground?: boolean;
		} = {},
	) {}

	private makeHandle(sb: FakeSandbox): E2bSandboxHandle {
		return {
			sandboxId: sb.info.sandboxId,
			commands: {
				run: async (cmd, options) => {
					this.runCalls.push(cmd);
					this.runOptions.push({ cmd, options });
					// Make the in-sandbox port probe "succeed" so waitForPort resolves fast.
					if (cmd.includes('connect_ex')) return { stdout: '', stderr: '', exitCode: 0 };
					if (this.opts.failOn?.(cmd)) return { stdout: '', stderr: 'fatal', exitCode: 1 };
					const scripted = this.opts.runResult?.(cmd);
					if (scripted) return scripted;
					return { stdout: '', stderr: '', exitCode: 0 };
				},
				runBackground: async (cmd, options) => {
					if (this.opts.failBackground) throw new Error('background start refused');
					this.backgroundCalls.push({ cmd, options });
					return {
						kill: async () => {
							this.killedBackgroundCommands += 1;
						},
					};
				},
			},
			files: {
				// The SDK's write is overloaded (single | batch); model both.
				write: async (pathOrFiles: unknown, content?: unknown) => {
					if (typeof pathOrFiles === 'string') {
						sb.files.set(pathOrFiles, content as string);
						return;
					}
					for (const f of pathOrFiles as { path: string; data: string }[]) {
						sb.files.set(f.path, f.data);
					}
				},
				read: async (path) => {
					const v = sb.files.get(path);
					if (v === undefined) throw new Error('not found');
					return v;
				},
			},
			getHost: (port) => `${port}-${sb.info.sandboxId}.e2b.app`,
			kill: async () => {
				sb.killed = true;
				await this.opts.beforeKill?.(sb);
			},
		};
	}

	async create(options: {
		template?: string;
		metadata?: Record<string, string>;
		timeoutMs?: number;
	}): Promise<E2bSandboxHandle> {
		await this.opts.beforeCreate?.();
		this.createCalls.push(options);
		const sandboxId = `e2b-${++this.seq}`;
		const sb: FakeSandbox = {
			info: { sandboxId, startedAt: '2026-01-01T00:00:00Z', metadata: options.metadata },
			files: new Map(),
			killed: false,
		};
		this.sandboxes.set(sandboxId, sb);
		return this.makeHandle(sb);
	}

	async connect(sandboxId: string): Promise<E2bSandboxHandle> {
		this.connectCalls.push(sandboxId);
		const sb = this.sandboxes.get(sandboxId);
		if (!sb) throw new Error(`no sandbox ${sandboxId}`);
		return this.makeHandle(sb);
	}

	async list(): Promise<E2bSandboxInfo[]> {
		return [...this.sandboxes.values()].filter((s) => !s.killed).map((s) => s.info);
	}
}

function stubClearedWeakRefs(): () => void {
	vi.stubGlobal(
		'WeakRef',
		class {
			constructor(_target: WeakKey) {}

			deref(): undefined {
				return undefined;
			}
		},
	);
	return () => vi.unstubAllGlobals();
}

describe('E2bCompute', () => {
	it('strictly reconnects to an owned sandbox without creating', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).writeFiles([{ path: '/existing', content: 'saved' }]);
		const sandbox = compute.connectExisting(SANDBOX_ID, { reuse: false });
		expect(await sandbox.readFile('/existing')).toMatchObject({ success: true, content: 'saved' });
		expect(fake.connectCalls).toEqual(['e2b-1']);
		expect(fake.createCalls).toHaveLength(1);
		await sandbox.destroy();
		await sandbox.destroy();
		expect([...fake.sandboxes.values()][0].killed).toBe(true);
	});

	it.each(['missing', 'stopped', 'foreign'] as const)(
		'never creates a strict connection to a %s sandbox',
		async (state) => {
			const fake = new FakeE2b();
			const compute = new E2bCompute(baseConfig, fake);
			if (state === 'stopped') {
				await compute.create(SANDBOX_ID).exec('true');
				[...fake.sandboxes.values()][0].killed = true;
			} else if (state === 'foreign') {
				await fake.create({ metadata: { 'mh-sandbox-id': SANDBOX_ID, 'mh-owner': 'other' } });
			}
			const count = fake.createCalls.length;
			const sandbox = compute.connectExisting(SANDBOX_ID);
			await expect(sandbox.exec('true')).rejects.toThrow('no longer available');
			await expect(sandbox.destroy()).resolves.toBeUndefined();
			expect(fake.createCalls).toHaveLength(count);
			expect(fake.runCalls).toHaveLength(state === 'stopped' ? 1 : 0);
		},
	);

	it('invalidates cached create handles when a strict connection destroys the sandbox', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).exec('true');
		await compute.connectExisting(SANDBOX_ID).destroy();
		await compute.create(SANDBOX_ID).exec('true');
		expect(fake.createCalls).toHaveLength(2);
		expect([...fake.sandboxes.values()].map((sandbox) => sandbox.killed)).toEqual([true, false]);
	});

	it('does not borrow an in-flight create promise for a strict connection', async () => {
		const pending = Promise.withResolvers<void>();
		const fake = new FakeE2b({ beforeCreate: () => pending.promise });
		const compute = new E2bCompute(baseConfig, fake);
		const creating = compute.create(SANDBOX_ID).exec('true');
		try {
			await expect(compute.connectExisting(SANDBOX_ID).exec('true')).rejects.toThrow(
				'no longer available',
			);
			expect(fake.createCalls).toHaveLength(0);
		} finally {
			pending.resolve();
			await creating;
		}
		expect(fake.createCalls).toHaveLength(1);
	});

	it.each([false, true])(
		'waits for shared teardown before using a cached strict attachment (kill fails: %s)',
		async (failKill) => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const fake = new FakeE2b({
				beforeKill: async (sandbox) => {
					started.resolve();
					await release.promise;
					if (failKill) {
						sandbox.killed = false;
						throw new Error('kill unavailable');
					}
				},
			});
			const compute = new E2bCompute(baseConfig, fake);
			await compute.create(SANDBOX_ID).exec('created');
			const attached = compute.connectExisting(SANDBOX_ID);
			await attached.exec('attached');
			const destroying = compute.create(SANDBOX_ID).destroy();
			const destroyed = failKill
				? expect(destroying).rejects.toThrow('kill unavailable')
				: expect(destroying).resolves.toBeUndefined();
			await started.promise;
			const operation = expect(attached.exec('during teardown')).rejects.toThrow(
				failKill ? 'kill unavailable' : 'no longer available',
			);
			try {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(fake.runCalls).toEqual(['created', 'attached']);
			} finally {
				release.resolve();
				await Promise.all([destroyed, operation]);
			}
			if (failKill) {
				await attached.exec('retry');
				expect(fake.connectCalls).toEqual(['e2b-1', 'e2b-1']);
			}
			expect(fake.createCalls).toHaveLength(1);
		},
	);

	it('invalidates cached strict attachments after another instance completes teardown', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).exec('created');
		const attached = compute.connectExisting(SANDBOX_ID);
		await attached.exec('attached');
		await compute.create(SANDBOX_ID).destroy();
		await expect(attached.exec('after teardown')).rejects.toThrow('no longer available');
		expect(fake.runCalls).toEqual(['created', 'attached']);
		expect(fake.createCalls).toHaveLength(1);
	});

	it('does not kill cached handles twice when discovery returns stale or duplicate entries', async () => {
		const kills: string[] = [];
		const fake = new FakeE2b({
			beforeKill: async (sandbox) => {
				if (kills.includes(sandbox.info.sandboxId)) throw new Error('already killed');
				kills.push(sandbox.info.sandboxId);
			},
		});
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).exec('created');
		const attached = compute.connectExisting(SANDBOX_ID);
		await attached.exec('attached');
		await fake.create({
			metadata: { 'mh-sandbox-id': SANDBOX_ID, 'mh-owner': 'marimohub' },
		});
		const stale = await fake.list();
		vi.spyOn(fake, 'list').mockResolvedValue([...stale, ...stale]);
		await expect(attached.destroy()).resolves.toBeUndefined();
		expect(kills).toEqual(['e2b-1', 'e2b-2']);
		expect(fake.connectCalls).toEqual(['e2b-1', 'e2b-2']);
	});

	it('propagates strict reconnect failures without falling back to create', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).exec('true');
		vi.spyOn(fake, 'connect').mockRejectedValueOnce(new Error('connection refused'));
		await expect(compute.connectExisting(SANDBOX_ID).exec('true')).rejects.toThrow(
			'connection refused',
		);
		expect(fake.createCalls).toHaveLength(1);
	});

	it('create stamps our SandboxId + owner tag in metadata', async () => {
		const fake = new FakeE2b();
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await sb.writeFiles([{ path: '/home/appuser/notebooks/notebook.py', content: 'print(1)\n' }]);

		const created = [...fake.sandboxes.values()][0];
		expect(created.info.metadata?.['mh-sandbox-id']).toBe(SANDBOX_ID);
		expect(created.info.metadata?.['mh-owner']).toBe('marimohub');
		expect(created.files.get('/home/appuser/notebooks/notebook.py')).toBe('print(1)\n');
	});

	it('a per-create image override replaces the configured template', async () => {
		const fake = new FakeE2b();
		await new E2bCompute(baseConfig, fake)
			.create(SANDBOX_ID, { image: 'override-tpl' })
			.exec('true');

		expect(fake.createCalls[0]?.template).toBe('override-tpl');
	});

	it('passes maxLifetimeSeconds to E2B as timeoutMs', async () => {
		const fake = new FakeE2b();

		await new E2bCompute({ ...baseConfig, maxLifetimeSeconds: Seconds.of(90) }, fake)
			.create(SANDBOX_ID)
			.exec('true');

		expect(fake.createCalls[0]?.timeoutMs).toBe(90_000);
	});

	it('reuses the existing sandbox (reconnect by metadata tag), not a second create', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).writeFiles([{ path: '/a', content: '1' }]);
		// A fresh instance for the same id must find + reuse the live sandbox.
		await compute.create(SANDBOX_ID).writeFiles([{ path: '/b', content: '2' }]);
		expect(fake.sandboxes.size).toBe(1);
		const only = [...fake.sandboxes.values()][0];
		expect(only.files.get('/a')).toBe('1');
		expect(only.files.get('/b')).toBe('2');
	});

	it('does not reconnect to or destroy another owner sandbox with the same id', async () => {
		const fake = new FakeE2b();
		await fake.create({
			metadata: { 'mh-sandbox-id': SANDBOX_ID, 'mh-owner': 'another-deployment' },
		});
		const compute = new E2bCompute(baseConfig, fake);
		const sb = compute.create(SANDBOX_ID);

		await sb.writeFiles([{ path: '/owned', content: 'yes' }]);
		expect(fake.createCalls).toHaveLength(2);
		const foreign = [...fake.sandboxes.values()].find(
			(sandbox) => sandbox.info.metadata?.['mh-owner'] === 'another-deployment',
		)!;
		const owned = [...fake.sandboxes.values()].find(
			(sandbox) => sandbox.info.metadata?.['mh-owner'] === 'marimohub',
		)!;
		expect(foreign.files.has('/owned')).toBe(false);
		expect(owned.files.get('/owned')).toBe('yes');

		await sb.destroy();
		expect(foreign.killed).toBe(false);
		expect(owned.killed).toBe(true);
	});

	it('destroy reconnects by metadata when the instance has no cached handle', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).writeFiles([{ path: '/a', content: '1' }]);

		await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).destroy();

		expect([...fake.sandboxes.values()][0].killed).toBe(true);
	});

	it('exposePort returns the per-port public https URL', async () => {
		const fake = new FakeE2b();
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		const { url } = await sb.exposePort(2718, { hostname: 'ignored' });
		expect(url).toMatch(/^https:\/\/2718-e2b-\d+\.e2b\.app$/);
	});

	it('listActive returns only our owned sandboxes, mapped back to our SandboxId', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await compute.create(SANDBOX_ID).writeFiles([{ path: '/a', content: '1' }]);
		// A co-tenant sandbox (different owner) must be excluded.
		await fake.create({ metadata: { 'mh-owner': 'someone-else', 'mh-sandbox-id': 'sb-zzz' } });

		const active = await compute.listActive();
		expect(active).toEqual([{ id: SANDBOX_ID, createdAt: '2026-01-01T00:00:00Z' }]);
	});

	it('listActive drops malformed sandbox ids even when the owner tag matches', async () => {
		const fake = new FakeE2b();
		await fake.create({ metadata: { 'mh-owner': 'marimohub', 'mh-sandbox-id': 'e2b-native-id' } });

		await expect(new E2bCompute(baseConfig, fake).listActive()).resolves.toEqual([]);
	});

	it('mountBucket throws so the provisioner falls back to file copy', async () => {
		const sb = new E2bCompute(baseConfig, new FakeE2b()).create(SANDBOX_ID);
		await expect(
			sb.mountBucket({ bucketName: 'b', endpoint: 'e', mountPath: '/m', prefix: 'p' }),
		).rejects.toThrow();
	});

	it('writeFiles sends a Uint8Array subarray as its own byte range only', async () => {
		const fake = new FakeE2b();
		const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const view = backing.subarray(2, 5); // bytes [2,3,4]
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await sb.writeFiles([{ path: '/a.bin', content: view }]);
		const stored = [...fake.sandboxes.values()][0].files.get('/a.bin') as unknown as ArrayBuffer;
		expect(stored.byteLength).toBe(3);
		expect([...new Uint8Array(stored)]).toEqual([2, 3, 4]);
	});

	it('batches bytes via files.write (ArrayBuffer), never a shell argv (ARG_MAX)', async () => {
		const fake = new FakeE2b();
		const big = new Uint8Array(1024 * 1024);
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await sb.writeFiles([{ path: '/big.bin', content: big }]);
		// Bytes go over the files API — no exec/command is used to write them.
		expect(fake.runCalls).toEqual([]);
		const stored = [...fake.sandboxes.values()][0].files.get('/big.bin') as unknown as ArrayBuffer;
		expect(stored.byteLength).toBe(big.length);
	});

	it('destroy resolves as a no-op when no handle and no matching sandbox exist', async () => {
		const fake = new FakeE2b();
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await expect(sb.destroy()).resolves.toBeUndefined();
		expect([...fake.sandboxes.values()].some((s) => s.killed)).toBe(false);
	});

	it.each(['cached', 'reconnected'] as const)(
		'propagates failed destruction of a %s sandbox and permits retry',
		async (kind) => {
			const fake = new FakeE2b();
			const compute = new E2bCompute(baseConfig, fake);
			const sandbox = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
			await sandbox.exec('true');
			const native = [...fake.sandboxes.values()][0];
			const handle = await fake.connect(native.info.sandboxId);
			const kill = vi.spyOn(handle, 'kill').mockRejectedValueOnce(new Error('kill unavailable'));
			if (kind === 'cached') {
				vi.spyOn(fake, 'connect').mockResolvedValue(handle);
				const attached = compute.connectExisting(SANDBOX_ID);
				await attached.exec('true');
				await expect(attached.destroy()).rejects.toThrow('kill unavailable');
				await attached.destroy();
			} else {
				vi.spyOn(fake, 'connect').mockResolvedValue(handle);
				const attached = new E2bCompute(baseConfig, fake).connectExisting(SANDBOX_ID);
				await expect(attached.destroy()).rejects.toThrow('kill unavailable');
				await attached.destroy();
			}
			expect(kill).toHaveBeenCalledTimes(2);
			expect(native.killed).toBe(true);
		},
	);

	it('propagates a failed destruction lookup while the sandbox remains listed', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).exec('true');
		vi.spyOn(fake, 'connect').mockRejectedValueOnce(new Error('connect unavailable'));
		const sandbox = compute.connectExisting(SANDBOX_ID);
		await expect(sandbox.destroy()).rejects.toThrow('connect unavailable');
		expect([...fake.sandboxes.values()][0].killed).toBe(false);
		await sandbox.destroy();
		expect([...fake.sandboxes.values()][0].killed).toBe(true);
	});

	it('tolerates a raced disappearance only after confirming the sandbox is absent', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).exec('true');
		vi.spyOn(fake, 'connect').mockImplementationOnce(async () => {
			[...fake.sandboxes.values()][0].killed = true;
			throw new Error('sandbox no longer exists');
		});
		await expect(compute.connectExisting(SANDBOX_ID).destroy()).resolves.toBeUndefined();
		expect(fake.createCalls).toHaveLength(1);
	});

	it('propagates failed confirmation of a kill rather than assuming absence', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).exec('true');
		const originalList = fake.list.bind(fake);
		vi.spyOn(fake, 'list')
			.mockImplementationOnce(originalList)
			.mockRejectedValueOnce(new Error('list unavailable'));
		vi.spyOn(fake, 'connect').mockRejectedValueOnce(new Error('connect unavailable'));
		await expect(compute.connectExisting(SANDBOX_ID).destroy()).rejects.toThrow('list unavailable');
	});

	it('destroy kills the sandbox', async () => {
		const fake = new FakeE2b();
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await sb.writeFiles([{ path: '/a', content: '1' }]);
		await sb.destroy();
		expect([...fake.sandboxes.values()][0].killed).toBe(true);
	});

	it('concurrent calls through separate instances provision exactly one sandbox', async () => {
		const fake = new FakeE2b();
		const compute = new E2bCompute(baseConfig, fake);
		await Promise.all([
			compute.create(SANDBOX_ID).exec('true'),
			compute.create(SANDBOX_ID).writeFiles([{ path: '/a', content: '1' }]),
			compute.create(SANDBOX_ID).exposePort(2718, { hostname: 'ignored' }),
		]);
		expect(fake.createCalls).toHaveLength(1);
		expect(fake.sandboxes.size).toBe(1);
	});

	it('waits for destroy before provisioning a replacement', async () => {
		let signalKillStarted!: () => void;
		let releaseKill!: () => void;
		const killStarted = new Promise<void>((resolve) => {
			signalKillStarted = resolve;
		});
		const killReleased = new Promise<void>((resolve) => {
			releaseKill = resolve;
		});
		let pauseNextKill = true;
		const restoreWeakRefs = stubClearedWeakRefs();
		try {
			const fake = new FakeE2b({
				beforeKill: async () => {
					if (!pauseNextKill) return;
					pauseNextKill = false;
					signalKillStarted();
					await killReleased;
				},
			});
			const compute = new E2bCompute(baseConfig, fake);
			await compute.create(SANDBOX_ID).exec('true');

			const destroying = compute.create(SANDBOX_ID).destroy();
			await killStarted;
			const replacing = compute.create(SANDBOX_ID).exec('true');
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(fake.createCalls).toHaveLength(1);

			releaseKill();
			await destroying;
			await replacing;

			expect(fake.createCalls).toHaveLength(2);
			const live = [...fake.sandboxes.values()].filter((sandbox) => !sandbox.killed);
			expect(live).toHaveLength(1);
			expect(live[0].info.metadata?.['mh-owner']).toBe('marimohub');
		} finally {
			releaseKill();
			restoreWeakRefs();
		}
	});

	it('shares a retry between the original instance and a fresh wrapper', async () => {
		class FlakyCreateE2b extends FakeE2b {
			failuresRemaining = 1;

			override async create(options: Parameters<FakeE2b['create']>[0]): Promise<E2bSandboxHandle> {
				if (this.failuresRemaining-- > 0) throw new Error('provision failed');
				return super.create(options);
			}
		}
		const fake = new FlakyCreateE2b();
		const compute = new E2bCompute(baseConfig, fake);
		const sb = compute.create(SANDBOX_ID);
		await expect(sb.exec('true')).rejects.toThrow('provision failed');
		await Promise.all([sb.exec('true'), compute.create(SANDBOX_ID).exec('true')]);
		expect(fake.createCalls).toHaveLength(1);
		expect(fake.sandboxes.size).toBe(1);
	});

	it('retains pending provision state across temporary wrappers, then releases it', async () => {
		let signalCreateStarted!: () => void;
		let releaseCreate!: () => void;
		const createStarted = new Promise<void>((resolve) => {
			signalCreateStarted = resolve;
		});
		const createReleased = new Promise<void>((resolve) => {
			releaseCreate = resolve;
		});
		let createAttempts = 0;
		const restoreWeakRefs = stubClearedWeakRefs();
		try {
			const fake = new FakeE2b({
				beforeCreate: async () => {
					createAttempts += 1;
					signalCreateStarted();
					await createReleased;
				},
			});
			const compute = new E2bCompute(baseConfig, fake);
			const first = compute.create(SANDBOX_ID).exec('true');
			await createStarted;
			const second = compute.create(SANDBOX_ID).exec('true');
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(createAttempts).toBe(1);

			releaseCreate();
			await Promise.all([first, second]);
			expect(fake.createCalls).toHaveLength(1);

			await compute.create(SANDBOX_ID).exec('true');
			expect(fake.connectCalls).toHaveLength(1);
		} finally {
			releaseCreate();
			restoreWeakRefs();
		}
	});

	it('destroy kills every sandbox carrying our id, not just the first match', async () => {
		const fake = new FakeE2b();
		await fake.create({
			metadata: { 'mh-sandbox-id': SANDBOX_ID, 'mh-owner': 'marimohub' },
		});
		await fake.create({
			metadata: { 'mh-sandbox-id': SANDBOX_ID, 'mh-owner': 'marimohub' },
		});

		await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).destroy();

		expect([...fake.sandboxes.values()].every((sandbox) => sandbox.killed)).toBe(true);
	});

	it('readFile returns success:false when the SDK read throws', async () => {
		const res = await new E2bCompute(baseConfig, new FakeE2b())
			.create(SANDBOX_ID)
			.readFile('/missing.py');

		expect(res).toEqual({
			success: false,
			content: '',
			error: { code: 'READ_FAILED' },
		});
	});

	it('exec reports success:false on a non-zero command result', async () => {
		const fake = new FakeE2b({ failOn: (cmd) => cmd === 'bad' });

		await expect(new E2bCompute(baseConfig, fake).create(SANDBOX_ID).exec('bad')).resolves.toEqual({
			success: false,
			stdout: '',
			stderr: 'fatal',
			error: { code: 'COMMAND_FAILED' },
		});
	});

	it('execStream exposes stdout as a readable stream', async () => {
		const fake = new FakeE2b({
			runResult: (cmd) =>
				cmd === 'stream' ? { stdout: 'stream output', stderr: '', exitCode: 0 } : undefined,
		});

		const stream = await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).execStream('stream');

		expect(await new Response(stream).text()).toBe('stream output');
	});

	it('passes accumulated environment variables to command runs and background processes', async () => {
		const fake = new FakeE2b({
			runResult: (cmd) =>
				cmd.startsWith('cat /tmp/marimohub-kernel.log')
					? { stdout: 'kernel log', stderr: '', exitCode: 0 }
					: undefined,
		});
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);

		await sb.setEnvVars({ TOKEN: 'abc' });
		await sb.setEnvVars({ MODE: 'prod' });
		await sb.exec('echo env');
		const proc = await sb.startProcess('uv run marimo edit app.py', { cwd: '/workspace' });
		expect(await proc.getLogs()).toEqual({ stdout: 'kernel log', stderr: '' });
		await proc.kill();

		expect(fake.runOptions.find((r) => r.cmd === 'echo env')?.options?.envs).toEqual({
			TOKEN: 'abc',
			MODE: 'prod',
		});
		expect(fake.backgroundCalls[0]).toMatchObject({
			cmd: 'uv run marimo edit app.py > /tmp/marimohub-kernel.log 2>&1',
			options: { cwd: '/workspace', envs: { TOKEN: 'abc', MODE: 'prod' } },
		});
		expect(fake.killedBackgroundCommands).toBe(1);
	});

	it('startProcess.waitForPort resolves once the in-sandbox probe succeeds', async () => {
		const fake = new FakeE2b();
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		const proc = await sb.startProcess('uv run marimo edit x.py --host 0.0.0.0 --port 2718');
		await expect(proc.waitForPort(2718, { timeout: 2000 })).resolves.toBeUndefined();
	});

	it('launchProcess returns a supervisor failure without waiting for the startup deadline', async () => {
		const state: { fake?: FakeE2b } = {};
		const fake = new FakeE2b({
			runResult: (cmd) => {
				if (!cmd.startsWith('cat /tmp/marimohub-kernel.log')) return;
				const launch = state.fake?.backgroundCalls[0]?.cmd ?? '';
				const nonce = launch.match(/ '([0-9a-f]{32})' '\d+' /)?.[1];
				if (!nonce) throw new Error('launch nonce not found');
				return {
					stdout:
						`setup output\n__MARIMOHUB_LAUNCH_${nonce}__` +
						'{"event":"setup_exit","setupMs":12,"waitportMs":0,"exitCode":7}\n',
					stderr: '',
					exitCode: 0,
				};
			},
		});
		state.fake = fake;

		const result = await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).launchProcess!(
			'run kernel',
			{ setup: 'run setup', port: 2718, startupTimeout: 60_000 },
		);

		expect(result).toEqual({
			success: false,
			reason: 'setup_exit',
			exitCode: 7,
			stdout: 'setup output\n',
			stderr: '',
			timings: { setup: 12, start: expect.any(Number), waitport: 0 },
		});
		expect(fake.runCalls.some((cmd) => cmd.includes('connect_ex'))).toBe(false);
	});

	describe('launchProcess failure paths', () => {
		const launch = (
			fake: FakeE2b,
			options: { setup?: string } = {},
		): Promise<SandboxLaunchResult> =>
			new E2bCompute(baseConfig, fake).create(SANDBOX_ID).launchProcess!('run kernel', {
				...options,
				port: 2718,
				startupTimeout: 5,
			});

		it('classifies an expired deadline with unfinished setup as setup_timeout and kills the kernel', async () => {
			const fake = new FakeE2b();

			const result = await launch(fake, { setup: 'run setup' });

			expectLaunchResult(result, { success: false });
			if (result.success) throw new Error('expected a launch failure');
			expect(result.reason).toBe('setup_timeout');
			expect(fake.killedBackgroundCommands).toBe(1);
		});

		it('classifies an expired deadline with no setup as readiness_timeout and kills the kernel', async () => {
			const fake = new FakeE2b();

			const result = await launch(fake);

			expectLaunchResult(result, { success: false });
			if (result.success) throw new Error('expected a launch failure');
			expect(result.reason).toBe('readiness_timeout');
			expect(fake.killedBackgroundCommands).toBe(1);
		});

		it('maps a getLogs failure to transport_failure and kills the kernel', async () => {
			const fake = new FakeE2b({
				runResult: (cmd) => {
					if (cmd.startsWith('cat /tmp/marimohub-kernel.log')) throw new Error('logs unavailable');
					return;
				},
			});

			const result = await launch(fake);

			expectLaunchResult(result, { success: false });
			if (result.success) throw new Error('expected a launch failure');
			expect(result.reason).toBe('transport_failure');
			expect(result.stderr).toBe('logs unavailable');
			expect(fake.killedBackgroundCommands).toBe(1);
		});

		it('maps a startProcess failure to transport_failure', async () => {
			const fake = new FakeE2b({ failBackground: true });

			const result = await launch(fake);

			expectLaunchResult(result, { success: false });
			if (result.success) throw new Error('expected a launch failure');
			expect(result.reason).toBe('transport_failure');
			expect(result.stderr).toBe('background start refused');
			expect(fake.killedBackgroundCommands).toBe(0);
		});
	});

	it('merges defined launch environment variables into the background command', async () => {
		const state: { fake?: FakeE2b } = {};
		const fake = new FakeE2b({
			runResult: (cmd) => {
				if (!cmd.startsWith('cat /tmp/marimohub-kernel.log')) return;
				const launch = state.fake?.backgroundCalls[0]?.cmd ?? '';
				const nonce = launch.match(/ '([0-9a-f]{32})' '\d+' /)?.[1];
				if (!nonce) throw new Error('launch nonce not found');
				return {
					stdout: `__MARIMOHUB_LAUNCH_${nonce}__{"event":"ready","setupMs":2,"waitportMs":3}\n`,
					stderr: '',
					exitCode: 0,
				};
			},
		});
		state.fake = fake;
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);
		await sb.setEnvVars({ TOKEN: 'sandbox', MODE: 'prod' });

		const result = await sb.launchProcess!('run kernel', {
			port: 2718,
			startupTimeout: 60_000,
			env: { TOKEN: 'launch', REQUEST_ID: 'request', OMITTED: undefined },
		});

		expect(result.success).toBe(true);
		expect(fake.backgroundCalls[0]?.options?.envs).toEqual({
			TOKEN: 'launch',
			MODE: 'prod',
			REQUEST_ID: 'request',
		});
	});

	describe('listFiles()', () => {
		const findOutput = (lines: string[]) => `${lines.join('\0')}\0`;

		it('parses find output and filters hidden files', async () => {
			const fake = new FakeE2b({
				runResult: (cmd) =>
					cmd.includes('find')
						? {
								stdout: findOutput([
									'f\t10\t/workspace/a.py',
									'd\t4096\t/workspace/sub',
									'l\t0\t/workspace/link',
									'f\t5\t/workspace/.hidden',
								]),
								stderr: '',
								exitCode: 0,
							}
						: undefined,
			});
			const res = await new E2bCompute(baseConfig, fake).create(SANDBOX_ID).listFiles('/workspace');
			expectListFilesResult(res, {
				success: true,
				files: [
					{
						name: 'a.py',
						absolutePath: '/workspace/a.py',
						relativePath: 'a.py',
						type: 'file',
						size: 10,
					},
					{
						name: 'sub',
						absolutePath: '/workspace/sub',
						relativePath: 'sub',
						type: 'directory',
						size: 4096,
					},
					{
						name: 'link',
						absolutePath: '/workspace/link',
						relativePath: 'link',
						type: 'symlink',
						size: 0,
					},
				],
			});
		});

		it('includes hidden files when requested and omits maxdepth for recursive listings', async () => {
			const fake = new FakeE2b({
				runResult: (cmd) =>
					cmd.includes('find')
						? { stdout: findOutput(['f\t5\t/workspace/.hidden']), stderr: '', exitCode: 0 }
						: undefined,
			});
			const res = await new E2bCompute(baseConfig, fake)
				.create(SANDBOX_ID)
				.listFiles('/workspace', { recursive: true, includeHidden: true });
			expect(res.files.map((f) => f.name)).toEqual(['.hidden']);
			expect(fake.runCalls.find((c) => c.includes('find'))).not.toContain('-maxdepth 1');
		});

		it('returns success:false when find fails', async () => {
			const fake = new FakeE2b({
				runResult: (cmd) =>
					cmd.includes('find') ? { stdout: '', stderr: 'missing', exitCode: 1 } : undefined,
			});
			await expect(
				new E2bCompute(baseConfig, fake).create(SANDBOX_ID).listFiles('/workspace'),
			).resolves.toEqual(listFilesFailure());
		});
	});

	it('applies onlyIfUnset vars as a guarded prefix, not run envs', async () => {
		const fake = new FakeE2b({});
		const sb = new E2bCompute(baseConfig, fake).create(SANDBOX_ID);

		await sb.setEnvVars({ TOKEN: 'abc' });
		await sb.setEnvVars({ CACHE: '/tmp/c' }, { onlyIfUnset: true });
		await sb.exec('echo env');

		const run = fake.runOptions.find((r) => r.cmd.endsWith('echo env'));
		expect(run?.cmd).toBe('[ -n "${CACHE+x}" ] || export CACHE=\'/tmp/c\'; echo env');
		expect(run?.options?.envs).toEqual({ TOKEN: 'abc' });

		const proc = await sb.startProcess('run kernel', { cwd: '/workspace' });
		await proc.kill();
		expect(fake.backgroundCalls[0]).toMatchObject({
			cmd: '[ -n "${CACHE+x}" ] || export CACHE=\'/tmp/c\'; run kernel > /tmp/marimohub-kernel.log 2>&1',
			options: { cwd: '/workspace', envs: { TOKEN: 'abc' } },
		});
	});

	describe('gitCheckout', () => {
		it('runs a shell-quoted git clone (injection-safe via compute-commons)', async () => {
			const fake = new FakeE2b();
			await new E2bCompute(baseConfig, fake)
				.create(SANDBOX_ID)
				.gitCheckout('https://x/y', { branch: 'main', targetDir: 'w' });
			expect(fake.runCalls).toContain("git clone --branch 'main' 'https://x/y' 'w'");
		});

		it('throws when the clone fails', async () => {
			const fake = new FakeE2b({ failOn: (cmd) => cmd.includes('git clone') });
			await expect(
				new E2bCompute(baseConfig, fake).create(SANDBOX_ID).gitCheckout('https://x/y'),
			).rejects.toThrow(/git checkout failed/);
		});
	});
});

function loadSdkStub(sdk: {
	Sandbox: {
		create?: () => Promise<unknown>;
		connect?: () => Promise<unknown>;
		list?: E2bSdk['Sandbox']['list'];
	};
}): () => Promise<E2bSdk> {
	return async () => sdk as E2bSdk;
}

describe('createE2bClient', () => {
	it('cleans up output that overflows before the SDK returns its handle', async () => {
		const handle = {
			disconnect: vi.fn(async () => {}),
			kill: vi.fn(async () => {}),
			wait: vi.fn(),
		};
		const run = vi.fn(async (_cmd, options) => {
			options.onStdout('too much');
			return handle;
		});
		const sdk = { Sandbox: { connect: async () => ({ commands: { run } }) } };
		const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
		await expect(sandbox.commands.run('read', { maxOutputBytes: 1 })).rejects.toThrow();
		expect(handle.wait).not.toHaveBeenCalled();
		expect(handle.disconnect).toHaveBeenCalledOnce();
		expect(handle.kill).toHaveBeenCalledOnce();
	});

	it.each([undefined, 0])('does not cancel immediately for timeout %s', async (timeoutMs) => {
		vi.useFakeTimers();
		let finish!: (result: { stdout: string; stderr: string; exitCode: number }) => void;
		const handle = {
			disconnect: vi.fn(async () => {}),
			kill: vi.fn(async () => {}),
			wait: () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		};
		const sdk = {
			Sandbox: { connect: async () => ({ commands: { run: async () => handle } }) },
		};
		try {
			const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
			const result = sandbox.commands.run('read', { maxOutputBytes: 1, timeoutMs });
			await vi.advanceTimersByTimeAsync(timeoutMs === 0 ? 20_000 : 100);
			expect(handle.kill).not.toHaveBeenCalled();
			finish({ stdout: '', stderr: '', exitCode: 0 });
			await expect(result).resolves.toEqual({ stdout: '', stderr: '', exitCode: 0 });
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, false])('disconnects and kills bounded reads (overflow: %s)', async (overflow) => {
		let emit: ((chunk: string) => void) | undefined;
		const disconnect = vi.fn(async () => {});
		const kill = vi.fn(async () => {});
		const process = {
			disconnect,
			kill,
			wait: async () => {
				if (overflow) emit!('12345');
				return new Promise(() => {});
			},
		};
		const run = vi.fn(async (_cmd, options) => {
			emit = options.onStdout;
			return process;
		});
		const sdk = {
			Sandbox: { connect: vi.fn(async () => ({ sandboxId: 'e2b-1', commands: { run } })) },
		};
		const client = createE2bClient(baseConfig, loadSdkStub(sdk));
		const sandbox = await client.connect('e2b-1');
		await expect(
			sandbox.commands.run('read', { maxOutputBytes: 4, timeoutMs: 10 }),
		).rejects.toThrow();
		expect(disconnect).toHaveBeenCalled();
		expect(kill).toHaveBeenCalled();
	});

	it('cleans up a command that starts after its read deadline', async () => {
		vi.useFakeTimers();
		const process = {
			disconnect: vi.fn(async () => {}),
			kill: vi.fn(async () => {}),
			wait: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
		};
		let completeStartup!: (handle: typeof process) => void;
		const run = vi.fn(
			() =>
				new Promise<typeof process>((resolve) => {
					completeStartup = resolve;
				}),
		);
		const sdk = {
			Sandbox: { connect: async () => ({ sandboxId: 'e2b-1', commands: { run } }) },
		};
		try {
			const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
			const result = sandbox.commands.run('read', { maxOutputBytes: 4, timeoutMs: 10 });
			const assertion = expect(result).rejects.toThrow('cancelled');
			await vi.advanceTimersByTimeAsync(10);
			completeStartup(process);
			await assertion;
			expect(process.wait).not.toHaveBeenCalled();
			expect(process.disconnect).toHaveBeenCalledOnce();
			expect(process.kill).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('accepts combined output at the byte limit and cleans up after success', async () => {
		const process = {
			disconnect: vi.fn(async () => {}),
			kill: vi.fn(async () => {}),
			wait: vi.fn(async () => ({ stdout: 'ab', stderr: 'é', exitCode: 0 })),
		};
		const run = vi.fn(async (_cmd, options) => {
			options.onStdout('ab');
			options.onStderr('é');
			return process;
		});
		const sdk = {
			Sandbox: { connect: async () => ({ sandboxId: 'e2b-1', commands: { run } }) },
		};
		const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
		await expect(
			sandbox.commands.run('read', { maxOutputBytes: 4, timeoutMs: 100 }),
		).resolves.toEqual({ stdout: 'ab', stderr: 'é', exitCode: 0 });
		expect(process.disconnect).toHaveBeenCalledOnce();
		expect(process.kill).toHaveBeenCalledOnce();
	});

	it.each(['startup', 'wait'] as const)('returns capped nonzero exits from %s', async (stage) => {
		const failure = Object.assign(new Error('command failed'), {
			stdout: 'out',
			stderr: 'err',
			exitCode: 7,
		});
		const handle = {
			disconnect: vi.fn(async () => {}),
			kill: vi.fn(async () => {}),
			wait: vi.fn(async () => {
				throw failure;
			}),
		};
		const run = vi.fn(async () => {
			if (stage === 'startup') throw failure;
			return handle;
		});
		const sdk = { Sandbox: { connect: async () => ({ commands: { run } }) } };
		const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
		await expect(sandbox.commands.run('bad', { maxOutputBytes: 6 })).resolves.toEqual({
			stdout: 'out',
			stderr: 'err',
			exitCode: 7,
		});
		if (stage === 'wait') {
			expect(handle.disconnect).toHaveBeenCalledOnce();
			expect(handle.kill).toHaveBeenCalledOnce();
		}
	});

	it.each(['transport', 'output', 'callback'] as const)(
		'does not normalize capped %s faults as command exits',
		async (failureKind) => {
			const transportError = new Error('connection lost');
			const failure = Object.assign(new Error('command failed'), {
				stdout: 'abc',
				stderr: 'é',
				exitCode: 7,
			});
			let onOutput!: (chunk: string) => void;
			const handle = {
				disconnect: vi.fn(async () => {}),
				kill: vi.fn(async () => {}),
				wait: vi.fn(async () => {
					if (failureKind === 'transport') throw transportError;
					if (failureKind === 'callback') {
						try {
							onOutput('too much');
						} catch {
							/* SDK reports its command exit after the callback. */
						}
					}
					throw failure;
				}),
			};
			const run = vi.fn(async (_cmd, options) => {
				onOutput = options.onStdout;
				return handle;
			});
			const sdk = { Sandbox: { connect: async () => ({ commands: { run } }) } };
			const sandbox = await createE2bClient(baseConfig, loadSdkStub(sdk)).connect('e2b-1');
			await expect(sandbox.commands.run('bad', { maxOutputBytes: 4 })).rejects.toThrow(
				failureKind === 'transport'
					? 'connection lost'
					: failureKind === 'output'
						? 'byte limit'
						: 'cancelled',
			);
			expect(handle.disconnect).toHaveBeenCalled();
			expect(handle.kill).toHaveBeenCalled();
		},
	);

	it('threads apiKey (and domain) into every SDK call', async () => {
		const handle = {
			sandboxId: 'e2b-1',
			commands: { run: vi.fn(), kill: vi.fn() },
			files: { write: vi.fn(), read: vi.fn() },
			getHost: vi.fn(),
			kill: vi.fn(),
		};
		const create = vi.fn(async () => handle);
		const connect = vi.fn(async () => handle);
		const list = vi.fn(() => []);
		const sdk = { Sandbox: { create, connect, list } };
		const client = createE2bClient(
			{ apiKey: 'my-key', template: 'tpl', domain: 'e2b.internal' },
			loadSdkStub(sdk),
		);

		await client.create({});
		await client.connect('e2b-1');
		await client.list();

		expect(create).toHaveBeenCalledWith(expect.anything(), {
			apiKey: 'my-key',
			domain: 'e2b.internal',
		});
		expect(connect).toHaveBeenCalledWith('e2b-1', { apiKey: 'my-key', domain: 'e2b.internal' });
		expect(list).toHaveBeenCalledWith({ apiKey: 'my-key', domain: 'e2b.internal' });
	});

	it('passes connection options to the default template and accepts legacy list results', async () => {
		const create = vi.fn(async () => ({ sandboxId: 'e2b-1' }));
		const info = { sandboxId: 'e2b-1', startedAt: '2026-01-01T00:00:00Z' };
		const client = createE2bClient(
			{ apiKey: 'my-key' },
			loadSdkStub({
				Sandbox: { create, list: async () => [info] },
			}),
		);
		await client.create({});
		expect(create).toHaveBeenCalledWith({ apiKey: 'my-key' });
		await expect(client.list()).resolves.toEqual([info]);
	});

	it('runBackground does not throw when the SDK exposes no commands.kill', async () => {
		const sdk = {
			Sandbox: {
				connect: vi.fn(async () => ({
					sandboxId: 'e2b-1',
					commands: { run: vi.fn(async () => ({ pid: 'p1' })) }, // no kill
					files: { write: vi.fn(), read: vi.fn() },
					getHost: vi.fn(),
					kill: vi.fn(),
				})),
			},
		};
		const client = createE2bClient(baseConfig, loadSdkStub(sdk));
		const sb = await client.connect('e2b-1');
		const handle = await sb.commands.runBackground('sleep 1');
		await expect(handle.kill()).resolves.toBeUndefined();
	});

	it('surfaces a loadSdk failure (e.g. the e2b SDK is not installed)', async () => {
		// Inject a deterministic failing loader instead of relying on `e2b` being absent
		// from the environment, and assert the failure reaches the caller.
		const client = createE2bClient(baseConfig, async () => {
			throw new Error("Cannot find package 'e2b'");
		});
		await expect(client.create({})).rejects.toThrow(/Cannot find package 'e2b'/);
	});

	it('surfaces CommandExitError-like SDK failures as command results', async () => {
		const sdk = {
			Sandbox: {
				create: vi.fn(async () => ({
					sandboxId: 'e2b-1',
					commands: {
						run: vi.fn(async () => {
							throw Object.assign(new Error('command failed'), {
								exitCode: 7,
								stdout: 'out',
								stderr: 'err',
							});
						}),
					},
					files: { write: vi.fn(), read: vi.fn() },
					getHost: vi.fn(),
					kill: vi.fn(),
				})),
			},
		};
		const client = createE2bClient(baseConfig, loadSdkStub(sdk));
		const sb = await client.create({});

		await expect(sb.commands.run('bad')).resolves.toEqual({
			stdout: 'out',
			stderr: 'err',
			exitCode: 7,
		});
	});

	it('wraps background commands with SDK kill and drains paginated list results', async () => {
		const kill = vi.fn(async () => {});
		const paginator = {
			hasNext: true,
			nextItems: vi.fn(async () => {
				paginator.hasNext = false;
				return [
					{
						sandboxId: 'e2b-1',
						startedAt: new Date('2026-01-01T00:00:00.000Z'),
						metadata: { a: 'b' },
					},
				];
			}),
		};
		const sdk = {
			Sandbox: {
				connect: vi.fn(async () => ({
					sandboxId: 'e2b-1',
					commands: {
						run: vi.fn(async () => ({ pid: 'pid-1', stdout: '', stderr: '', exitCode: 0 })),
						kill,
					},
					files: { write: vi.fn(), read: vi.fn() },
					getHost: vi.fn((port: number) => `${port}-e2b-1.e2b.app`),
					kill: vi.fn(),
				})),
				list: vi.fn(() => paginator),
			},
		};
		const client = createE2bClient(baseConfig, loadSdkStub(sdk));

		await expect(client.list()).resolves.toEqual([
			{
				sandboxId: 'e2b-1',
				startedAt: '2026-01-01T00:00:00.000Z',
				metadata: { a: 'b' },
			},
		]);
		const sb = await client.connect('e2b-1');
		const handle = await sb.commands.runBackground('sleep 1');
		await handle.kill();

		expect(paginator.nextItems).toHaveBeenCalledOnce();
		expect(kill).toHaveBeenCalledWith('pid-1');
		expect(sb.getHost(2718)).toBe('2718-e2b-1.e2b.app');
	});
});

computeContract(
	'E2bCompute',
	() => {
		// The adapter reads kernel output via `cat` of the log file, so the fake
		// serves the scripted supervisor transcript for the last launched command.
		const state: { fake?: FakeE2b } = {};
		const fake = new FakeE2b({
			failOn: (cmd) => cmd.includes('mh-contract-fail'),
			runResult: (cmd) => {
				if (cmd.startsWith('cat /tmp/marimohub-kernel.log')) {
					const launch = scriptContractLaunch(state.fake?.backgroundCalls.at(-1)?.cmd);
					if (launch) return { stdout: launch.transcript, stderr: '', exitCode: 0 };
				}
				return isContractNonDirectoryFindCommand(cmd)
					? {
							stdout: '',
							stderr: NOT_A_DIRECTORY_MARKER,
							exitCode: NOT_A_DIRECTORY_EXIT_CODE,
						}
					: undefined;
			},
		});
		state.fake = fake;
		return new E2bCompute(baseConfig, fake);
	},
	{
		mountFallsBack: true,
		secondaryPort: 8443,
		semantics: {
			failingCommand: 'mh-contract-fail',
			launch: {},
			// The SDK does not distinguish a missing file from other read failures.
			absentFile: { path: '/contract-absent.txt', code: 'READ_FAILED' },
		},
	},
);
