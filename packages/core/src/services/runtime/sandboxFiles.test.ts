import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createNotebookId, createProjectId, createVersionId } from '../../ids';
import { paths } from '../../paths';
import {
	MAX_ARTIFACT_BYTES,
	MAX_WORKSPACE_BYTES,
	MAX_WORKSPACE_FILE_BYTES,
	MAX_WORKSPACE_FILES,
} from '../../constants';
import {
	bytesOfSize,
	makeFakeSandbox,
	makeFsSandbox,
	makeWorkspaceService,
	MemoryBucket,
	RecordingBucket,
} from '../../testing';
import { execResult, listFilesFailure, readFileFailure } from '../../ports/sandbox';
import type { SandboxInstance } from '../../ports/sandbox';
import {
	WORKSPACE_DIRECTORY_MARKER,
	WORKSPACE_FILE_BYTES_CEILING,
	WORKSPACE_LIMITS,
	workspaceDirectoryMarkerPath,
} from '../../integrations/remoteWorkspace';
import {
	withWorkspaceCaptureLease,
	captureWorkspace,
	readSessionArtifacts,
	restoreWorkspace,
} from './sandboxFiles';
import type { WorkspaceRestoreOptions } from './sandboxFiles';
import { ByteBudget } from './byteBudget';

// `makeFsSandbox`'s default root — every test mounts the notebook here.
const MOUNT = '/workspace';

function nbCtx() {
	const projectId = createProjectId();
	const notebookId = createNotebookId();
	const nb = paths.project(projectId).notebook(notebookId);
	return { projectId, notebookId, nb };
}

function captureFixture(options: Parameters<typeof makeFsSandbox>[0] = {}) {
	const { projectId, notebookId, nb } = nbCtx();
	const bucket = new MemoryBucket();
	const sandbox = makeFsSandbox(options);
	return {
		...sandbox,
		bucket,
		nb,
		capture: (mode: 'workspace' | 'source' = 'workspace') =>
			captureWorkspace(sandbox.instance, bucket, projectId, notebookId, MOUNT, mode),
		captureRequired: () =>
			captureWorkspace(
				sandbox.instance,
				bucket,
				projectId,
				notebookId,
				MOUNT,
				'workspace',
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				true,
			),
		stored: async (rel: string) => (await bucket.get(nb.workspaceFile(rel)))?.text(),
	};
}

const decode = (b: Uint8Array) => new TextDecoder().decode(b);

it('rejects unsafe library limits before runtime restore or capture performs I/O', async () => {
	const { instance } = makeFakeSandbox();
	const bucket = new MemoryBucket();
	const listObjects = vi.spyOn(bucket, 'list');
	const listing = vi.fn();
	const { projectId, notebookId, nb } = nbCtx();
	const limits = { ...WORKSPACE_LIMITS, maxFileBytes: WORKSPACE_FILE_BYTES_CEILING + 1 };
	await expect(
		restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, { limits }),
	).rejects.toThrow('Workspace maxFileBytes');
	await expect(
		captureWorkspace(
			instance,
			bucket,
			projectId,
			notebookId,
			MOUNT,
			'workspace',
			listing,
			'notebook.py',
			limits,
		),
	).rejects.toThrow('Workspace maxFileBytes');
	expect(listObjects).not.toHaveBeenCalled();
	expect(listing).not.toHaveBeenCalled();
});

class VanishingObjectBucket extends MemoryBucket {
	constructor(private readonly missingKey: string) {
		super();
	}

	override async get(key: string) {
		if (key === this.missingKey) return null;
		return super.get(key);
	}
}

describe('restoreWorkspace', () => {
	async function overlayFixture() {
		const { nb } = nbCtx();
		const bucket = new RecordingBucket();
		const overlay = [
			{ path: 'nb.py', key: 'version/code.py' },
			{ path: 'pyproject.toml', key: 'version/deps.toml' },
		];
		for (const { path, key } of overlay) {
			await bucket.put(nb.workspaceFile(path), 'draft');
			await bucket.put(key, `committed ${path}`);
		}
		return { ...makeFakeSandbox(), nb, bucket, overlay };
	}

	it('writes files while directory marker creation is still pending', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('nb.py'), 'source');
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty')), '');
		const { instance, calls } = makeFakeSandbox();
		const written = Promise.withResolvers<void>();
		const exec = instance.exec.bind(instance);
		const writeFiles = instance.writeFiles.bind(instance);
		instance.exec = async (...args) => {
			const result = await exec(...args);
			await written.promise;
			return result;
		};
		instance.writeFiles = async (files) => {
			await writeFiles(files);
			written.resolve();
		};

		await expect(restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT)).resolves.toEqual({
			objectCount: 1,
			bytes: 6,
		});
		expect(calls.exec).toEqual(["mkdir -p '/workspace/empty'"]);
		expect(calls.writeFiles).toHaveLength(1);
	});

	it.each([false, true])(
		'restores overlays in the first batch (other files: %s)',
		async (otherFiles) => {
			const { instance, calls, nb, bucket, overlay } = await overlayFixture();
			if (otherFiles) {
				await bucket.put(nb.workspaceFile('a.bin'), bytesOfSize(5 * 1024 * 1024));
				await bucket.put(nb.workspaceFile('b.bin'), bytesOfSize(5 * 1024 * 1024));
			}

			const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
				overlay,
			});

			expect(calls.writeFiles).toHaveLength(otherFiles ? 2 : 1);
			for (const { path, key } of overlay) {
				expect(bucket.calls.get.filter((fetched) => fetched === key)).toHaveLength(1);
				expect(bucket.calls.get).not.toContain(nb.workspaceFile(path));
				expect(calls.writeFiles[0]).toContainEqual({
					path: `${MOUNT}/${path}`,
					content: new TextEncoder().encode(`committed ${path}`),
				});
				expect(
					calls.writeFiles.flat().filter((file) => file.path === `${MOUNT}/${path}`),
				).toHaveLength(1);
			}
			expect(stats).toEqual({
				objectCount: otherFiles ? 4 : 2,
				bytes:
					overlay.reduce((sum, { path }) => sum + `committed ${path}`.length, 0) +
					(otherFiles ? 10 * 1024 * 1024 : 0),
			});
		},
	);

	it('fails when an overlay object is missing', async () => {
		const { instance, calls } = makeFakeSandbox();
		await expect(
			restoreWorkspace(instance, new MemoryBucket(), 'workspace/', MOUNT, {
				overlay: [{ path: 'nb.py', key: 'missing.py' }],
			}),
		).rejects.toThrow('Workspace source missing.py not found');
		expect(calls.writeFiles).toEqual([]);
	});

	it('restores an empty overlay file into a workspace with no listed objects', async () => {
		const bucket = new RecordingBucket();
		await bucket.put('version/empty.py', '');
		const { instance, calls } = makeFakeSandbox();

		await expect(
			restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				overlay: [{ path: 'nested/empty.py', key: 'version/empty.py' }],
			}),
		).resolves.toEqual({ objectCount: 1, bytes: 0 });

		expect(calls.writeFiles).toEqual([
			[{ path: `${MOUNT}/nested/empty.py`, content: new Uint8Array() }],
		]);
		expect(calls.exec).toEqual([]);
		expect(bucket.calls.get).toEqual(['version/empty.py']);
	});

	it.each(['missing', 'get', 'bytes'] as const)(
		'does not restore draft files or partial overlays when an overlay fails at %s',
		async (failure) => {
			const { instance, calls, nb, bucket, overlay } = await overlayFixture();
			const error = new Error('bucket unavailable');
			const get = bucket.get.bind(bucket);
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (key !== 'version/deps.toml') return get(key);
				if (failure === 'missing') return null;
				if (failure === 'get') throw error;
				const object = (await get(key))!;
				vi.spyOn(object, 'bytes').mockRejectedValue(error);
				return object;
			});

			await expect(
				restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
					overlay,
				}),
			).rejects.toThrow(
				failure === 'missing' ? 'Workspace source version/deps.toml not found' : error,
			);
			expect(calls.writeFiles).toEqual([]);
			expect(calls.exec).toEqual([]);
			expect(bucket.get).not.toHaveBeenCalledWith(nb.workspaceFile('nb.py'));
			expect(bucket.get).not.toHaveBeenCalledWith(nb.workspaceFile('pyproject.toml'));
		},
	);

	it('does not write prefetched overlays when readiness rejects', async () => {
		const bucket = new RecordingBucket();
		await bucket.put('version/code.py', 'committed');
		const { instance, calls } = makeFakeSandbox();
		const ready = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const error = new Error('sandbox boot failed');
		const pending = restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
			overlay: [{ path: 'nb.py', key: 'version/code.py' }],
			waitUntilReady: () => {
				entered.resolve();
				return ready.promise;
			},
		});
		const rejected = expect(pending).rejects.toBe(error);
		await entered.promise;
		expect(bucket.calls.get).toEqual(['version/code.py']);
		expect(calls.writeFiles).toEqual([]);
		ready.reject(error);
		await rejected;
		expect(calls.writeFiles).toEqual([]);
		expect(calls.exec).toEqual([]);
	});

	it('retries the complete overlay batch without fetching it or counting it twice', async () => {
		const bucket = new RecordingBucket();
		await bucket.put('workspace/data.txt', 'data');
		await bucket.put('version/code.py', 'committed');
		const { instance, calls } = makeFakeSandbox();
		const writeFiles = instance.writeFiles.bind(instance);
		const write = vi.spyOn(instance, 'writeFiles').mockImplementation(async (files) => {
			await writeFiles(files);
			if (calls.writeFiles.length === 1) throw new Error('connection reset after partial write');
		});

		await expect(
			restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				overlay: [{ path: 'nb.py', key: 'version/code.py' }],
			}),
		).resolves.toEqual({ objectCount: 2, bytes: 13 });
		expect(write).toHaveBeenCalledTimes(2);
		expect(calls.writeFiles[0]).toEqual(calls.writeFiles[1]);
		expect(calls.writeFiles[1]).toHaveLength(2);
		expect(bucket.calls.get).toEqual(['version/code.py', 'workspace/data.txt']);
	});

	it.each(['mkdir', 'write'] as const)(
		'rejects when concurrent %s exhausts retries without repeating the successful operation',
		async (failure) => {
			const { nb } = nbCtx();
			const bucket = new MemoryBucket();
			await bucket.put(nb.workspaceFile('nb.py'), 'source');
			await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty')), '');
			const { instance } = makeFakeSandbox();
			const written = Promise.withResolvers<void>();
			const mkdirStarted = Promise.withResolvers<void>();
			const exec = vi.spyOn(instance, 'exec').mockImplementation(async () => {
				mkdirStarted.resolve();
				await written.promise;
				return execResult(failure !== 'mkdir', '', 'mkdir denied');
			});
			const write = vi.spyOn(instance, 'writeFiles').mockImplementation(async () => {
				written.resolve();
				await mkdirStarted.promise;
				if (failure === 'write') throw new Error('write denied');
			});

			await expect(restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT)).rejects.toThrow(
				failure === 'mkdir' ? 'sandbox mkdir failed: mkdir denied' : 'write denied',
			);
			expect(exec).toHaveBeenCalledTimes(failure === 'mkdir' ? 3 : 1);
			expect(write).toHaveBeenCalledTimes(failure === 'write' ? 3 : 1);
		},
	);

	it('waits for an in-flight write after directory creation exhausts retries', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('data.txt'), 'workspace data');
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty')), '');
		const { instance } = makeFakeSandbox();
		const written = Promise.withResolvers<void>();
		const write = vi.spyOn(instance, 'writeFiles').mockImplementationOnce(() => written.promise);
		const mkdir = vi
			.spyOn(instance, 'exec')
			.mockResolvedValue(execResult(false, '', 'mkdir denied'));
		let settled = false;
		const pending = restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT).finally(() => {
			settled = true;
		});
		const rejected = expect(pending).rejects.toThrow('mkdir denied');
		try {
			await vi.waitFor(() => expect(mkdir).toHaveBeenCalledTimes(3));
			expect(write).toHaveBeenCalledOnce();
			expect(settled).toBe(false);
		} finally {
			written.resolve();
		}
		await rejected;
	});

	it('drains overlay reads when another overlay fails', async () => {
		const w = await overlayFixture();
		const read = Promise.withResolvers<void>();
		const reading = Promise.withResolvers<void>();
		const get = w.bucket.get.bind(w.bucket);
		vi.spyOn(w.bucket, 'get').mockImplementation(async (key, options) => {
			if (key === 'version/code.py') throw new Error('overlay read failed');
			if (key === 'version/deps.toml') {
				reading.resolve();
				await read.promise;
			}
			return get(key, options);
		});
		let settled = false;
		const pending = restoreWorkspace(w.instance, w.bucket, w.nb.workspacePrefix, MOUNT, {
			overlay: w.overlay,
		}).finally(() => {
			settled = true;
		});
		const rejected = expect(pending).rejects.toThrow('overlay read failed');
		try {
			await reading.promise;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settled).toBe(false);
			expect(w.calls.writeFiles).toEqual([]);
		} finally {
			read.resolve();
		}
		await rejected;
	});

	it('prefetches only one byte-bounded batch and gates directories and writes on readiness', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('a.bin'), bytesOfSize(5 * 1024 * 1024));
		await bucket.put(nb.workspaceFile('b.bin'), bytesOfSize(5 * 1024 * 1024));
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty')), '');
		const get = vi.spyOn(bucket, 'get');
		const { instance, calls } = makeFakeSandbox();
		const ready = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const restore = restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
			waitUntilReady: () => {
				entered.resolve();
				return ready.promise;
			},
		});
		await entered.promise;
		expect(get).toHaveBeenCalledExactlyOnceWith(nb.workspaceFile('a.bin'));
		expect(calls.exec).toHaveLength(0);
		expect(calls.writeFiles).toHaveLength(0);
		ready.resolve();
		await expect(restore).resolves.toEqual({ objectCount: 2, bytes: 10 * 1024 * 1024 });
		expect(calls.exec).toHaveLength(1);
		expect(calls.writeFiles).toHaveLength(2);
	});

	async function pipelineFixture(capacity = 10 * 1024 * 1024) {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		const batchBytes = 5 * 1024 * 1024;
		for (const name of ['a.bin', 'b.bin', 'c.bin']) {
			await bucket.put(nb.workspaceFile(name), bytesOfSize(batchBytes));
		}
		const { instance, calls } = makeFakeSandbox();
		const budget = new ByteBudget(capacity);
		const readObject = bucket.get.bind(bucket);
		const get = vi.spyOn(bucket, 'get');
		const write = vi.spyOn(instance, 'writeFiles');
		const restore = (options: WorkspaceRestoreOptions = {}) =>
			restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
				prefetchBudget: budget,
				...options,
			});
		return { nb, bucket, instance, calls, budget, get, write, readObject, restore, batchBytes };
	}

	it('keeps an overlay batch sequential and resumes lookahead after its write', async () => {
		const w = await pipelineFixture();
		const overlay = [{ path: 'overlay.bin', key: 'version/overlay.bin' }];
		await w.bucket.put(overlay[0].key, bytesOfSize(w.batchBytes));
		const firstWritten = Promise.withResolvers<void>();
		const secondWritten = Promise.withResolvers<void>();
		w.write
			.mockImplementationOnce(() => firstWritten.promise)
			.mockImplementationOnce(() => secondWritten.promise);
		const pending = w.restore({ overlay, waitUntilReady: async () => {} });
		try {
			await vi.waitFor(() => expect(w.write).toHaveBeenCalledOnce());
			expect(w.get.mock.calls.map(([key]) => key)).toEqual([
				overlay[0].key,
				w.nb.workspaceFile('a.bin'),
			]);
			expect(w.budget.available).toBe(w.budget.capacity - w.batchBytes);
			expect(w.write.mock.calls[0][0].map(({ path }) => path)).toEqual([
				`${MOUNT}/overlay.bin`,
				`${MOUNT}/a.bin`,
			]);
			firstWritten.resolve();
			await vi.waitFor(() => expect(w.write).toHaveBeenCalledTimes(2));
			expect(w.get).toHaveBeenCalledWith(w.nb.workspaceFile('c.bin'));
			expect(w.budget.available).toBe(w.budget.capacity - w.batchBytes);
		} finally {
			firstWritten.resolve();
			secondWritten.resolve();
		}
		await expect(pending).resolves.toEqual({ objectCount: 4, bytes: 4 * w.batchBytes });
		expect(w.get.mock.calls.filter(([key]) => key === overlay[0].key)).toHaveLength(1);
		expect(w.write.mock.calls.slice(1).flatMap(([files]) => files.map(({ path }) => path))).toEqual(
			[`${MOUNT}/b.bin`, `${MOUNT}/c.bin`],
		);
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it('does not fetch lookahead when the overlay write fails', async () => {
		const w = await pipelineFixture();
		const overlay = [{ path: 'overlay.bin', key: 'version/overlay.bin' }];
		await w.bucket.put(overlay[0].key, bytesOfSize(w.batchBytes));
		w.write.mockRejectedValue(new Error('overlay write failed'));
		await expect(w.restore({ overlay, waitUntilReady: async () => {} })).rejects.toThrow(
			'overlay write failed',
		);
		expect(w.write).toHaveBeenCalledTimes(3);
		expect(w.get.mock.calls.map(([key]) => key)).toEqual([
			overlay[0].key,
			w.nb.workspaceFile('a.bin'),
		]);
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it.each([0, 5 * 1024 * 1024, 10 * 1024 * 1024])(
		'pipelines at most one batch within the shared budget (%s bytes)',
		async (capacity) => {
			const w = await pipelineFixture(capacity);
			const written = Promise.withResolvers<void>();
			const write = w.write.mockImplementationOnce(() => written.promise);
			const pending = w.restore();
			try {
				await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
				expect(w.get.mock.calls.map(([key]) => key)).toEqual(
					(capacity > 0 ? ['a.bin', 'b.bin'] : ['a.bin']).map(w.nb.workspaceFile),
				);
				expect(w.budget.available).toBe(capacity > 0 ? capacity - w.batchBytes : 0);
			} finally {
				written.resolve();
			}
			await expect(pending).resolves.toEqual({ objectCount: 3, bytes: 3 * w.batchBytes });
			expect(write.mock.calls.map(([files]) => files.map(({ path }) => path))).toEqual(
				['a.bin', 'b.bin', 'c.bin'].map((name) => [`${MOUNT}/${name}`]),
			);
			expect(w.get.mock.calls.map(([key]) => key)).toEqual(
				['a.bin', 'b.bin', 'c.bin'].map(w.nb.workspaceFile),
			);
			expect(w.budget.available).toBe(capacity);
		},
	);

	it('reuses fetched batches through a transient write failure without double-counting files', async () => {
		const w = await pipelineFixture();
		const written = Promise.withResolvers<void>();
		const write = w.write
			.mockRejectedValueOnce(new Error('transient write failure'))
			.mockImplementationOnce(() => written.promise);
		const pending = w.restore();
		try {
			await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
			expect(write.mock.calls[0]).toEqual(write.mock.calls[1]);
			expect(w.get.mock.calls.map(([key]) => key)).toEqual(
				['a.bin', 'b.bin'].map(w.nb.workspaceFile),
			);
			expect(w.budget.available).toBe(w.budget.capacity - w.batchBytes);
		} finally {
			written.resolve();
		}
		await expect(pending).resolves.toEqual({ objectCount: 3, bytes: 3 * w.batchBytes });
		expect(write).toHaveBeenCalledTimes(4);
		expect(w.get.mock.calls.map(([key]) => key)).toEqual(
			['a.bin', 'b.bin', 'c.bin'].map(w.nb.workspaceFile),
		);
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it('shares lookahead capacity across concurrent restores and falls back without blocking writes', async () => {
		const first = await pipelineFixture(5 * 1024 * 1024);
		const second = await pipelineFixture();
		const firstWritten = Promise.withResolvers<void>();
		const secondWritten = Promise.withResolvers<void>();
		const firstWrite = first.write.mockImplementationOnce(() => firstWritten.promise);
		const secondWrite = second.write.mockImplementationOnce(() => secondWritten.promise);
		const firstRestore = first.restore();
		let secondRestore: ReturnType<typeof second.restore> | undefined;
		try {
			await vi.waitFor(() => expect(firstWrite).toHaveBeenCalledOnce());
			expect(first.budget.available).toBe(0);
			secondRestore = second.restore({ prefetchBudget: first.budget });
			await vi.waitFor(() => expect(secondWrite).toHaveBeenCalledOnce());
			expect(second.get).toHaveBeenCalledExactlyOnceWith(second.nb.workspaceFile('a.bin'));
			expect(first.budget.available).toBe(0);
			firstWritten.resolve();
			await firstRestore;
			expect(first.budget.available).toBe(first.budget.capacity);
		} finally {
			firstWritten.resolve();
			secondWritten.resolve();
		}
		await expect(firstRestore).resolves.toMatchObject({ objectCount: 3 });
		await expect(secondRestore).resolves.toMatchObject({ objectCount: 3 });
		expect(first.budget.available).toBe(first.budget.capacity);
	});

	it.each([false, true])(
		'handles a vanished lookahead object without leaking its reservation (complete: %s)',
		async (requireComplete) => {
			const w = await pipelineFixture();
			w.get.mockImplementation((key, options) =>
				key === w.nb.workspaceFile('b.bin') ? Promise.resolve(null) : w.readObject(key, options),
			);
			const pending = w.restore({ requireComplete });
			if (requireComplete) {
				await expect(pending).rejects.toThrow('listed object is missing');
				expect(w.get).not.toHaveBeenCalledWith(w.nb.workspaceFile('c.bin'));
			} else {
				await expect(pending).resolves.toEqual({ objectCount: 2, bytes: 2 * w.batchBytes });
			}
			expect(w.calls.writeFiles.flat().map(({ path }) => path)).toEqual(
				(requireComplete ? ['a.bin'] : ['a.bin', 'c.bin']).map((name) => `${MOUNT}/${name}`),
			);
			expect(w.budget.available).toBe(w.budget.capacity);
		},
	);

	it('preserves the write failure when lookahead also fails', async () => {
		const w = await pipelineFixture();
		w.get.mockImplementation((key, options) =>
			key === w.nb.workspaceFile('b.bin')
				? Promise.reject(new Error('lookahead failed'))
				: w.readObject(key, options),
		);
		const writeError = new Error('write failed');
		const write = w.write.mockRejectedValue(writeError);
		await expect(w.restore()).rejects.toBe(writeError);
		expect(write).toHaveBeenCalledTimes(3);
		expect(w.get).not.toHaveBeenCalledWith(w.nb.workspaceFile('c.bin'));
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it('drains lookahead reads before rejecting a failed write and returns their budget', async () => {
		const w = await pipelineFixture();
		const read = Promise.withResolvers<void>();
		const reads = w.get.mockImplementation(async (key, options) => {
			if (key === w.nb.workspaceFile('b.bin')) await read.promise;
			return w.readObject(key, options);
		});
		const write = w.write.mockRejectedValue(new Error('write failed'));
		let settled = false;
		const pending = w.restore().finally(() => {
			settled = true;
		});
		const rejected = expect(pending).rejects.toThrow('write failed');
		try {
			await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(3));
			expect(settled).toBe(false);
			expect(w.budget.available).toBe(w.budget.capacity - w.batchBytes);
			expect(reads).not.toHaveBeenCalledWith(w.nb.workspaceFile('c.bin'));
		} finally {
			read.resolve();
		}
		await rejected;
		expect(write).toHaveBeenCalledTimes(3);
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it('settles a failed lookahead batch and the current write without starting another batch', async () => {
		const w = await pipelineFixture();
		await w.bucket.put(w.nb.workspaceFile('b2.bin'), 'pending read');
		const read = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		const reads = w.get.mockImplementation(async (key, options) => {
			if (key === w.nb.workspaceFile('b.bin')) throw new Error('read failed');
			if (key === w.nb.workspaceFile('b2.bin')) await read.promise;
			return w.readObject(key, options);
		});
		const write = w.write.mockImplementationOnce(() => written.promise);
		let settled = false;
		const pending = w.restore().finally(() => {
			settled = true;
		});
		const rejected = expect(pending).rejects.toThrow('read failed');
		try {
			await vi.waitFor(() => expect(reads).toHaveBeenCalledWith(w.nb.workspaceFile('b2.bin')));
			expect(settled).toBe(false);
			written.resolve();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settled).toBe(false);
			expect(write).toHaveBeenCalledOnce();
			expect(reads).not.toHaveBeenCalledWith(w.nb.workspaceFile('c.bin'));
		} finally {
			written.resolve();
			read.resolve();
		}
		await rejected;
		expect(w.budget.available).toBe(w.budget.capacity);
	});

	it.each([false, true])(
		'gates an empty workspace mkdir (directory marker: %s)',
		async (hasMarker) => {
			const { nb } = nbCtx();
			const bucket = new MemoryBucket();
			if (hasMarker) await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty')), '');
			const { instance, calls } = makeFakeSandbox();
			const ready = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const restore = restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
				waitUntilReady: () => {
					entered.resolve();
					return ready.promise;
				},
			});
			await entered.promise;
			expect(calls.exec).toHaveLength(0);
			ready.resolve();
			await restore;
			expect(calls.exec).toHaveLength(1);
		},
	);

	it('restores every workspace key without spending a mkdir exec', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.code, 'import marimo');
		await bucket.put(nb.deps, '[project]\nname = "nb"');
		await bucket.put(nb.workspaceFile('data/cars.csv'), 'a,b\n1,2\n');
		const { instance, fs, calls } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		// `writeFiles` creates parents (port contract), so restore spends no exec of
		// its own — a command round-trip is the expensive unit on a remote backend.
		expect(calls.exec.filter((c) => c.startsWith('mkdir -p '))).toHaveLength(0);
		expect(decode(fs.get('notebook.py')!)).toBe('import marimo');
		expect(decode(fs.get('pyproject.toml')!)).toBe('[project]\nname = "nb"');
		expect(decode(fs.get('data/cars.csv')!)).toBe('a,b\n1,2\n');
		expect(stats.objectCount).toBe(3);
		expect(stats.bytes).toBe(('import marimo' + '[project]\nname = "nb"' + 'a,b\n1,2\n').length);
	});

	it('can exclude a destination root owned by a separate restore', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('app.py'), 'print(1)');
		await bucket.put(nb.workspaceFile('.git/HEAD'), 'poisoned');
		const { instance, fs } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
			excludeRelativeRoots: ['.git'],
		});

		expect(stats.objectCount).toBe(1);
		expect(fs.has('app.py')).toBe(true);
		expect(fs.has('.git/HEAD')).toBe(false);
	});

	it('never restores stored Git hooks, at any depth', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('.git/HEAD'), 'ref: refs/heads/main\n');
		await bucket.put(nb.workspaceFile('.git/hooks/post-checkout'), '#!/bin/sh\n');
		await bucket.put(nb.workspaceFile(`.git/hooks/${WORKSPACE_DIRECTORY_MARKER}`), '');
		await bucket.put(nb.workspaceFile('pkg/.git/hooks/pre-commit'), '#!/bin/sh\n');
		const { instance, fs, calls } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
			requireComplete: true,
		});

		expect(stats.objectCount).toBe(1);
		expect([...fs.keys()].filter((path) => path.includes('hooks'))).toEqual([]);
		expect(calls.exec.some((command) => command.includes('hooks'))).toBe(false);
	});

	it('empty workspace: still creates the working dir marimo runs in', async () => {
		const { nb } = nbCtx();
		const { instance, calls } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, new MemoryBucket(), nb.workspacePrefix, MOUNT);

		// Nothing is written, so nothing else would create the cwd.
		expect(calls.exec.filter((c) => c.startsWith('mkdir -p '))).toEqual([`mkdir -p '${MOUNT}'`]);
		expect(stats).toEqual({ objectCount: 0, bytes: 0 });
	});

	it('fails after retrying an empty-directory mkdir error', async () => {
		const { nb } = nbCtx();
		const { instance } = makeFsSandbox();
		const exec = vi.fn(async () => execResult(false, '', 'permission denied'));
		const failing = { ...instance, exec };

		await expect(
			restoreWorkspace(failing, new MemoryBucket(), nb.workspacePrefix, MOUNT),
		).rejects.toThrow('sandbox mkdir failed: permission denied');
		expect(exec).toHaveBeenCalledTimes(3);
	});

	it('restores portable and legacy empty-directory markers without treating them as files', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile(workspaceDirectoryMarkerPath('empty/new')), new Uint8Array());
		await bucket.put(`${nb.workspacePrefix}empty/legacy/`, new Uint8Array());
		const { instance, calls } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(calls.exec).toHaveLength(1);
		expect(calls.exec[0]).toContain(`'${MOUNT}/empty/new'`);
		expect(calls.exec[0]).toContain(`'${MOUNT}/empty/legacy'`);
		expect(calls.writeFiles).toHaveLength(0);
		expect(stats).toEqual({ objectCount: 0, bytes: 0 });
	});

	it('writes the whole workspace in one batched call', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.code, 'import marimo');
		await bucket.put(nb.workspaceFile('data/cars.csv'), 'a,b\n1,2\n');
		const { instance, calls } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(calls.writeFiles).toHaveLength(1);
		expect(calls.writeFiles[0].map((f) => f.path).sort()).toEqual([
			`${MOUNT}/data/cars.csv`,
			`${MOUNT}/notebook.py`,
		]);
	});

	it('fetches up to 32 workspace objects concurrently', async () => {
		const { nb } = nbCtx();
		class ConcurrentGetBucket extends MemoryBucket {
			activeGets = 0;
			maxActiveGets = 0;

			override async get(key: string) {
				this.activeGets++;
				this.maxActiveGets = Math.max(this.maxActiveGets, this.activeGets);
				await Promise.resolve();
				try {
					return await super.get(key);
				} finally {
					this.activeGets--;
				}
			}
		}
		const bucket = new ConcurrentGetBucket();
		for (let i = 0; i < 33; i++) {
			await bucket.put(nb.workspaceFile(`file-${i}.txt`), 'x');
		}
		const { instance } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(bucket.maxActiveGets).toBe(32);
	});

	it('round-trips binary files byte-identically', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		const blob = new Uint8Array([0, 1, 2, 253, 254, 255, 137, 80, 78, 71]);
		await bucket.put(nb.workspaceFile('data/x.parquet'), blob);
		const { instance, fs } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect([...fs.get('data/x.parquet')!]).toEqual([...blob]);
	});

	it('sends payloads over the file channel, never inlining them into an exec argv (ARG_MAX-safe)', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		// A blob that would blow past a single shell argument if inlined; it must
		// instead flow through the file-write channel as raw bytes.
		const blob = new Uint8Array(200 * 1024).map((_, i) => i % 256);
		await bucket.put(nb.workspaceFile('data/big.bin'), blob);
		const { instance, fs, calls } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect([...fs.get('data/big.bin')!]).toEqual([...blob]);
		// The only exec is the mkdir: no command carries the payload, and nothing is
		// base64-armored through a shell (nor left behind as a temp file).
		expect(calls.exec.every((c) => c.startsWith('mkdir -p ') && c.length < 4096)).toBe(true);
		expect(calls.exec.some((c) => c.includes('base64'))).toBe(false);
		expect([...fs.keys()].some((k) => k.endsWith('.tmp'))).toBe(false);
	});

	it('splits a large workspace into byte-bounded batches (never buffers it all)', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		// 3 x 4MB against an 8MB budget => the whole set can't ride in one call.
		for (const name of ['a.bin', 'b.bin', 'c.bin']) {
			await bucket.put(nb.workspaceFile(name), new Uint8Array(4 * 1024 * 1024));
		}
		const { instance, fs, calls } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(calls.writeFiles.length).toBeGreaterThan(1);
		// Every batch stays within budget, and nothing is dropped.
		for (const batch of calls.writeFiles) {
			const bytes = batch.reduce((n, f) => n + (f.content as Uint8Array).length, 0);
			expect(bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
		}
		expect(fs.size).toBe(3);
	});

	it('still creates the working dir when the workspace is empty', async () => {
		const { nb } = nbCtx();
		const { instance, calls } = makeFsSandbox();

		await restoreWorkspace(instance, new MemoryBucket(), nb.workspacePrefix, MOUNT);

		// marimo's cwd must exist even with nothing to restore.
		expect(calls.exec.filter((c) => c.startsWith('mkdir -p '))).toEqual([`mkdir -p '${MOUNT}'`]);
		expect(calls.writeFiles).toHaveLength(0);
	});

	it('writes nothing when the workspace is empty', async () => {
		const { nb } = nbCtx();
		const { instance, fs } = makeFsSandbox();

		await restoreWorkspace(instance, new MemoryBucket(), nb.workspacePrefix, MOUNT);

		expect(fs.size).toBe(0);
	});

	it('skips a listed object that disappears during a best-effort restore', async () => {
		const { nb } = nbCtx();
		const missingKey = nb.workspaceFile('missing.txt');
		const bucket = new VanishingObjectBucket(missingKey);
		await bucket.put(missingKey, 'content');
		const { instance, calls } = makeFsSandbox();

		const stats = await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(stats).toEqual({ objectCount: 0, bytes: 0 });
		expect(calls.writeFiles).toHaveLength(0);
	});

	describe('caps', () => {
		let warn: ReturnType<typeof vi.spyOn>;
		beforeEach(() => {
			warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		});
		afterEach(() => {
			warn.mockRestore();
		});

		it('skips an oversized object *before* fetching it (never buffered), restoring the rest', async () => {
			const { nb } = nbCtx();
			const rec = new RecordingBucket(new MemoryBucket());
			await rec.put(nb.workspaceFile('small.txt'), 'ok');
			const bigKey = nb.workspaceFile('huge.bin');
			await rec.put(bigKey, bytesOfSize(MAX_WORKSPACE_FILE_BYTES + 1));
			const { instance, fs } = makeFsSandbox();

			await restoreWorkspace(instance, rec, nb.workspacePrefix, MOUNT);

			// Small file restored; oversized file never written into the sandbox.
			expect(decode(fs.get('small.txt')!)).toBe('ok');
			expect(fs.has('huge.bin')).toBe(false);
			// The oversized object was never `get`-ed, so its bytes never hit memory.
			expect(rec.calls.get).toContain(nb.workspaceFile('small.txt'));
			expect(rec.calls.get).not.toContain(bigKey);
			expect(warn).toHaveBeenCalled();
		});

		it('rejects an oversized object when a complete restore is required', async () => {
			const { nb } = nbCtx();
			const rec = new RecordingBucket(new MemoryBucket());
			const version = nb.version(createVersionId());
			const bigKey = version.gitFile('objects/huge');
			await rec.put(bigKey, bytesOfSize(MAX_WORKSPACE_FILE_BYTES + 1));
			const { instance } = makeFsSandbox();

			await expect(
				restoreWorkspace(instance, rec, version.gitPrefix, `${MOUNT}/.git`, {
					requireComplete: true,
				}),
			).rejects.toThrow('per-file cap');
			expect(rec.calls.get).not.toContain(bigKey);
		});
	});
});

describe('captureWorkspace', () => {
	it('does not follow symlinks or capture other special filesystem entries', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance, calls } = makeFsSandbox({ files: { 'ordinary.txt': 'safe' } });
		const listFiles = vi.fn(async () => ({
			success: true as const,
			files: [
				{
					name: 'ordinary.txt',
					absolutePath: `${MOUNT}/ordinary.txt`,
					relativePath: 'ordinary.txt',
					type: 'file' as const,
					size: 4,
				},
				{
					name: 'outside',
					absolutePath: `${MOUNT}/outside`,
					relativePath: 'outside',
					type: 'symlink' as const,
					size: 100,
				},
				{
					name: 'socket',
					absolutePath: `${MOUNT}/socket`,
					relativePath: 'socket',
					type: 'other' as const,
					size: 0,
				},
			],
		}));

		await captureWorkspace(
			{ ...instance, listFiles },
			bucket,
			projectId,
			notebookId,
			MOUNT,
			'workspace',
		);

		expect(await bucket.get(nb.workspaceFile('ordinary.txt'))).not.toBeNull();
		expect(await bucket.get(nb.workspaceFile('outside'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('socket'))).toBeNull();
		expect(calls.exec.some((command) => command.includes('outside'))).toBe(false);
		expect(calls.exec.some((command) => command.includes('socket'))).toBe(false);
	});

	it('captures empty directories as portable marker objects', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance } = makeFsSandbox({ directories: ['empty', 'nested/empty'] });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		for (const directory of ['empty', 'nested/empty']) {
			expect(
				await bucket.get(nb.workspaceFile(workspaceDirectoryMarkerPath(directory))),
			).not.toBeNull();
		}
		const keys = (await bucket.list({ prefix: nb.workspacePrefix })).objects.map(
			(object) => object.key,
		);
		expect(keys.every((key) => !key.endsWith('/'))).toBe(true);
	});

	it('removes obsolete portable and legacy markers during mirror cleanup', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile(`old/${WORKSPACE_DIRECTORY_MARKER}`), new Uint8Array());
		await bucket.put(`${nb.workspacePrefix}legacy/`, new Uint8Array());
		const { instance } = makeFsSandbox();

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(await bucket.get(nb.workspaceFile(`old/${WORKSPACE_DIRECTORY_MARKER}`))).toBeNull();
		expect(await bucket.get(`${nb.workspacePrefix}legacy/`)).toBeNull();
	});
	it('source mode: uploads no runtime files (commitSession owns the source files)', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'import marimo',
				'pyproject.toml': '[project]',
				'data/cars.csv': 'a,b\n',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'source');

		// Nothing captured — not even the runtime data.
		expect(await bucket.get(nb.workspaceFile('data/cars.csv'))).toBeNull();
		expect(await bucket.get(nb.code)).toBeNull();
	});

	it('workspace mode: captures runtime files but excludes source files', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'import marimo',
				'pyproject.toml': '[project]',
				'__marimo__/notebook.html': '<html></html>',
				'data/cars.csv': 'a,b\n1,2\n',
				'out.txt': 'hello',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		// Runtime files captured.
		expect(decode(await (await bucket.get(nb.workspaceFile('data/cars.csv')))!.bytes())).toBe(
			'a,b\n1,2\n',
		);
		expect(decode(await (await bucket.get(nb.workspaceFile('out.txt')))!.bytes())).toBe('hello');
		expect(await bucket.get(nb.code)).toBeNull();
		expect(await bucket.get(nb.deps)).toBeNull();
		expect(await (await bucket.get(nb.workspaceFile('__marimo__/notebook.html')))?.text()).toBe(
			'<html></html>',
		);
	});

	it('captures and restores marimo state, dotfiles, and hidden directories', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const files = {
			'__marimo__/notebook.html': '<html>output</html>',
			'__marimo__/session/notebook.py.json': '{"version":"1"}',
			'__marimo__/cache/state.bin': new Uint8Array([0, 255, 128]),
			'pkg/__marimo__/state.json': '{}',
			'.env': 'EXAMPLE=value\n',
			'.gitignore': '*.csv\n',
			'.git/HEAD': 'ref: refs/heads/main\n',
			'.git/objects/ab/cdef': new Uint8Array([0, 137, 254, 255]),
			'pkg/.config/.settings': 'enabled=true\n',
		};
		const { instance, fs } = makeFsSandbox({ files });
		const listFiles = vi.fn(instance.listFiles.bind(instance));

		await captureWorkspace(
			{ ...instance, listFiles },
			bucket,
			projectId,
			notebookId,
			MOUNT,
			'workspace',
		);

		expect(listFiles).toHaveBeenCalledWith(MOUNT, { recursive: true, includeHidden: true });
		const restored = makeFsSandbox();
		await restoreWorkspace(restored.instance, bucket, nb.workspacePrefix, MOUNT);
		expect(restored.fs).toEqual(fs);
	});

	it.each(['__marimo__/cache/state.bin', '.env', '.gitignore', '.git/HEAD', 'pkg/.config/file'])(
		'mirror-deletes removed workspace file %s',
		async (path) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			await bucket.put(nb.workspaceFile(path), 'old');
			const { instance } = makeFsSandbox();

			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

			expect(await bucket.get(nb.workspaceFile(path))).toBeNull();
		},
	);

	it('workspace mode: excludes regenerable .venv and __pycache__ (incl. nested) junk', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance } = makeFsSandbox({
			files: {
				'data/cars.csv': 'a,b\n',
				'.venv/bin/python': 'binary',
				'pkg/.venv/bin/python': 'binary',
				'__pycache__/mod.cpython-312.pyc': 'bytecode',
				'pkg/__pycache__/util.cpython-312.pyc': 'bytecode', // nested, not at root
				'.pytest_cache/v/cache/lastfailed': '{}',
				'.ruff_cache/0.5.0/x': 'cache',
				'pkg/.mypy_cache/3.12/mod.json': '{}',
				'.ipynb_checkpoints/nb-checkpoint.ipynb': '{}',
				'web/node_modules/pkg/index.js': 'js',
				'data/.DS_Store': 'finder',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		// Real data captured; venv + bytecode caches (root and nested) skipped.
		expect(await bucket.get(nb.workspaceFile('data/cars.csv'))).not.toBeNull();
		expect(await bucket.get(nb.workspaceFile('.venv/bin/python'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('pkg/.venv/bin/python'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('__pycache__/mod.cpython-312.pyc'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('pkg/__pycache__/util.cpython-312.pyc'))).toBeNull();
		const stored = (await bucket.list({ prefix: nb.workspacePrefix })).objects.map((o) => o.key);
		expect(stored).toEqual([nb.workspaceFile('data/cars.csv')]);
	});

	it.each(['workspace', 'source'] as const)(
		'%s mode skips tagged caches; only source mode keeps their stored copies',
		async (mode) => {
			const cache = '__marimo__/react/deno';
			const protectedPaths = [
				`${cache}/current.js`,
				`${cache}/old/nested.js`,
				`${cache}/CACHEDIR.TAG`,
				workspaceDirectoryMarkerPath(cache),
				`${cache}/legacy/`,
			];
			const { calls, bucket, nb, capture, stored } = captureFixture({
				files: {
					[`${cache}/current.js`]: 'changed',
					[`${cache}/nested/new.js`]: 'new',
					[`${cache}/CACHEDIR.TAG`]: '',
					[`${cache}-sibling/source.tsx`]: 'source',
				},
				directories: [cache, `${cache}/nested`],
			});
			for (const path of protectedPaths) await bucket.put(nb.workspaceFile(path), 'stored');
			await bucket.put(nb.workspaceFile(`${cache}-sibling/removed.js`), 'stale');

			await capture(mode);

			for (const path of protectedPaths) {
				expect(await stored(path)).toBe(mode === 'source' ? 'stored' : undefined);
			}
			expect(await bucket.get(nb.workspaceFile(`${cache}/nested/new.js`))).toBeNull();
			expect(
				await bucket.get(nb.workspaceFile(workspaceDirectoryMarkerPath(`${cache}/nested`))),
			).toBeNull();
			expect(await bucket.get(nb.workspaceFile(`${cache}-sibling/removed.js`))).toBeNull();
			expect(await stored(`${cache}-sibling/source.tsx`)).toBe(
				mode === 'workspace' ? 'source' : undefined,
			);
			expect(calls.readFile).toEqual(
				mode === 'workspace' ? [`${MOUNT}/${cache}-sibling/source.tsx`] : [],
			);
		},
	);

	it('excludes tagged caches before spending the file and byte budgets', async () => {
		const cacheFiles = Object.fromEntries(
			Array.from({ length: MAX_WORKSPACE_FILES }, (_, i) => [`__marimo__/deno/${i}.js`, 'cache']),
		);
		const { calls, bucket, nb, capture } = captureFixture({
			files: {
				...cacheFiles,
				'__marimo__/deno/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55',
				'__marimo__/react/view.tsx': 'source',
			},
			sizes: Object.fromEntries(
				Object.keys(cacheFiles).map((path) => [path, MAX_WORKSPACE_FILE_BYTES]),
			),
		});

		await capture();

		expect(calls.readFile).toEqual([`${MOUNT}/__marimo__/react/view.tsx`]);
		expect((await bucket.list({ prefix: nb.workspacePrefix })).objects.map((o) => o.key)).toEqual([
			nb.workspaceFile('__marimo__/react/view.tsx'),
		]);
	});

	it.each(['workspace', 'source'] as const)(
		'%s mode skips the entire workspace when its root is tagged',
		async (mode) => {
			const { calls, bucket, nb, capture, stored } = captureFixture({
				files: { 'new.txt': 'new', 'CACHEDIR.TAG': '' },
			});
			await bucket.put(nb.workspaceFile('old.txt'), 'stored');

			await capture(mode);

			expect(calls.readFile).toEqual([]);
			expect(await stored('old.txt')).toBe(mode === 'source' ? 'stored' : undefined);
			expect((await bucket.list({ prefix: nb.workspacePrefix })).objects).toHaveLength(
				mode === 'source' ? 1 : 0,
			);
		},
	);

	it.each(['directory', 'symlink', 'other'] as const)(
		'does not treat a %s named CACHEDIR.TAG as a cache tag',
		async (type) => {
			const { instance, capture, stored } = captureFixture({
				files: { 'data/CACHEDIR.TAG': '', 'data/source.txt': 'source' },
			});

			const listFiles = instance.listFiles.bind(instance);
			vi.spyOn(instance, 'listFiles').mockImplementation(async (...args) => {
				const result = await listFiles(...args);
				if (result.success) {
					for (const file of result.files) {
						if (file.name === 'CACHEDIR.TAG') file.type = type;
					}
				}
				return result;
			});

			await capture();

			expect(await stored('data/source.txt')).toBe('source');
		},
	);

	it.each(['cachedir.tag', 'CacheDir.Tag', 'CACHEDIR.TAG.bak', 'prefixCACHEDIR.TAG'])(
		'does not exclude a folder containing the lookalike marker %s',
		async (name) => {
			const { bucket, nb, capture, stored } = captureFixture({
				files: { [`data/${name}`]: '', 'data/source.txt': 'source' },
			});
			await bucket.put(nb.workspaceFile('data/deleted.txt'), 'stale');

			await capture();

			expect(await stored('data/source.txt')).toBe('source');
			expect(await bucket.get(nb.workspaceFile(`data/${name}`))).not.toBeNull();
			expect(await bucket.get(nb.workspaceFile('data/deleted.txt'))).toBeNull();
		},
	);

	it.each([
		'/CACHEDIR.TAG',
		'../CACHEDIR.TAG',
		'cache/../CACHEDIR.TAG',
		'cache//CACHEDIR.TAG',
		'cache\\nested/CACHEDIR.TAG',
		'cache\nextra/CACHEDIR.TAG',
		`${WORKSPACE_DIRECTORY_MARKER}/CACHEDIR.TAG`,
	])('ignores unsafe or reserved tag paths from the listing: %j', async (tag) => {
		const stale = tag.replace('CACHEDIR.TAG', 'deleted.txt');
		const { calls, bucket, nb, capture, stored } = captureFixture({
			files: { [tag]: '', 'source.txt': 'source' },
		});
		await bucket.put(nb.workspaceFile(stale), 'stale');

		await capture();

		expect(calls.readFile).toEqual([`${MOUNT}/source.txt`]);
		expect(await stored('source.txt')).toBe('source');
		expect(await bucket.get(nb.workspaceFile(stale))).toBeNull();
	});

	it('removes stored tagged caches and resumes capture after a tag is removed', async () => {
		const { fs, bucket, nb, capture, stored } = captureFixture({
			files: {
				'cache/source.txt': 'changed',
				'cache/nested/new.txt': 'new',
				'cache/nested/CACHEDIR.TAG': '',
				'cache/CACHEDIR.TAG': '',
			},
		});
		for (const path of ['cache/source.txt', 'cache/deleted.txt', 'cache/nested/deleted.txt']) {
			await bucket.put(nb.workspaceFile(path), 'stored');
		}

		await capture();
		expect((await bucket.list({ prefix: nb.workspacePrefix })).objects).toEqual([]);

		fs.delete('cache/CACHEDIR.TAG');
		await capture();

		expect(await stored('cache/source.txt')).toBe('changed');
		expect(await bucket.get(nb.workspaceFile('cache/deleted.txt'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('cache/nested/deleted.txt'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('cache/nested/new.txt'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('cache/nested/CACHEDIR.TAG'))).toBeNull();
	});

	it('does not read an oversized tag or unreadable cache contents', async () => {
		const { instance, bucket, nb, capture, stored } = captureFixture({
			files: { 'cache/CACHEDIR.TAG': '', 'cache/unreadable.bin': '', 'source.txt': 'source' },
			sizes: { 'cache/CACHEDIR.TAG': MAX_WORKSPACE_FILE_BYTES + 1 },
		});
		await bucket.put(nb.workspaceFile('cache/unreadable.bin'), 'stored');
		const read = instance.readFileBounded!.bind(instance);
		vi.spyOn(instance, 'readFileBounded').mockImplementation((path, options) => {
			if (path.startsWith(`${MOUNT}/cache/`)) throw new Error('cache is unreadable');
			return read(path, options);
		});

		await capture();

		expect(instance.readFileBounded).toHaveBeenCalledOnce();
		expect(await stored('source.txt')).toBe('source');
		expect(await bucket.get(nb.workspaceFile('cache/unreadable.bin'))).toBeNull();
		expect(await bucket.get(nb.workspaceFile('cache/CACHEDIR.TAG'))).toBeNull();
	});

	it('source mode skips the sandbox listing when no stored key is deletable', async () => {
		const { instance, bucket, nb, capture } = captureFixture({
			files: { 'notebook.py': 'x', 'data.csv': 'a' },
		});
		await bucket.put(nb.code, 'x');
		await bucket.put(nb.workspaceFile('.venv/bin/python'), 'cached');
		const listFiles = vi.spyOn(instance, 'listFiles');

		await capture('source');

		expect(listFiles).not.toHaveBeenCalled();
		expect(await bucket.get(nb.workspaceFile('.venv/bin/python'))).not.toBeNull();
	});

	it('converges when a cache captured before tag detection is restored', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const legacy = {
			'__marimo__/deno/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55',
			'__marimo__/deno/dep.js': 'cached',
			'data.csv': 'a,b',
		};
		for (const [path, content] of Object.entries(legacy)) {
			await bucket.put(nb.workspaceFile(path), content);
		}

		const first = makeFsSandbox({ files: {} });
		await restoreWorkspace(first.instance, bucket, nb.workspacePrefix, MOUNT);
		expect(first.fs.has('__marimo__/deno/dep.js')).toBe(true);
		await captureWorkspace(first.instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect((await bucket.list({ prefix: nb.workspacePrefix })).objects.map((o) => o.key)).toEqual([
			nb.workspaceFile('data.csv'),
		]);
		expect(warn.mock.calls.flat().join('\n')).toContain('__marimo__/deno contains CACHEDIR.TAG');

		const second = makeFsSandbox({ files: {} });
		const stats = await restoreWorkspace(second.instance, bucket, nb.workspacePrefix, MOUNT);
		expect(stats.objectCount).toBe(1);
		expect(second.fs.has('__marimo__/deno/dep.js')).toBe(false);
		warn.mockRestore();
	});

	it('warns once per outermost tagged directory, louder for a tagged root', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const nested = captureFixture({
			files: {
				'a/CACHEDIR.TAG': '',
				'a/b/CACHEDIR.TAG': '',
				'c/CACHEDIR.TAG': '',
				'keep.txt': 'keep',
			},
		});
		await nested.capture();
		const tagWarnings = () =>
			warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('CACHEDIR'));
		expect(tagWarnings()).toEqual([
			expect.stringContaining('captureWorkspace: a contains CACHEDIR.TAG'),
			expect.stringContaining('captureWorkspace: c contains CACHEDIR.TAG'),
		]);

		warn.mockClear();
		const root = captureFixture({
			files: { CACHEDIR: '', 'CACHEDIR.TAG': '', 'x/CACHEDIR.TAG': '' },
		});
		await root.capture();
		expect(tagWarnings()).toEqual([expect.stringContaining('the workspace root contains')]);
		warn.mockRestore();
	});

	it('workspace mode: round-trips binary files byte-identically', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const blob = new Uint8Array([0, 255, 16, 128, 200, 7]);
		const { instance } = makeFsSandbox({ files: { 'data/x.parquet': blob } });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		const stored = await (await bucket.get(nb.workspaceFile('data/x.parquet')))!.bytes();
		expect([...stored]).toEqual([...blob]);
	});

	it('mirror-deletes stale workspace keys not present in the sandbox (never the source files)', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		// Pre-existing workspace: source files + a stale data file no longer in the sandbox.
		await bucket.put(nb.code, 'import marimo');
		await bucket.put(nb.deps, '[project]');
		await bucket.put(nb.workspaceFile('data/old.csv'), 'stale');
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'import marimo',
				'pyproject.toml': '[project]',
				'data/new.csv': 'fresh',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		// Stale data dropped, fresh data captured.
		expect(await bucket.get(nb.workspaceFile('data/old.csv'))).toBeNull();
		expect(decode(await (await bucket.get(nb.workspaceFile('data/new.csv')))!.bytes())).toBe(
			'fresh',
		);
		// Source files were left untouched by the mirror-delete.
		expect(await bucket.get(nb.code)).not.toBeNull();
		expect(await bucket.get(nb.deps)).not.toBeNull();
	});

	it('source mode still mirror-deletes stale runtime data (downgrade from workspace)', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.code, 'import marimo');
		await bucket.put(nb.workspaceFile('data/cars.csv'), 'data');
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'import marimo',
				'data/cars.csv': 'data',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'source');

		// Source mode captures nothing, so the previously-captured runtime data is
		// mirror-deleted, while the source file is preserved.
		expect(await bucket.get(nb.workspaceFile('data/cars.csv'))).toBeNull();
		expect(await bucket.get(nb.code)).not.toBeNull();
	});

	describe('caps', () => {
		let warn: ReturnType<typeof vi.spyOn>;
		beforeEach(() => {
			warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		});
		afterEach(() => {
			warn.mockRestore();
		});

		it('skips files past the file-count cap and warns per skip', async () => {
			const { projectId, notebookId } = nbCtx();
			const bucket = new MemoryBucket();
			// One file over the 1000-file cap so exactly one skip+warn is exercised.
			const files: Record<string, string> = {};
			for (let i = 0; i < 1001; i++) files[`f${i}.txt`] = 'x';
			const { instance } = makeFsSandbox({ files });

			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

			// 1000 captured, 1 skipped with a warning.
			const listed = await bucket.list({
				prefix: paths.project(projectId).notebook(notebookId).workspacePrefix,
			});
			expect(listed.objects).toHaveLength(1000);
			expect(warn).toHaveBeenCalled();
		});

		it('skips a file past the per-file cap *before* reading it, and warns', async () => {
			const { projectId, notebookId, nb } = nbCtx();
			const rec = new RecordingBucket(new MemoryBucket());
			const { instance } = makeFsSandbox({
				files: { 'small.txt': 'ok', 'huge.bin': bytesOfSize(MAX_WORKSPACE_FILE_BYTES + 1) },
			});

			await captureWorkspace(instance, rec, projectId, notebookId, MOUNT, 'workspace');

			expect(await rec.get(nb.workspaceFile('small.txt'))).not.toBeNull();
			expect(await rec.get(nb.workspaceFile('huge.bin'))).toBeNull();
			// Oversized file was never put (so never base64-read into memory either).
			expect(rec.calls.put.map((p) => p.key)).not.toContain(nb.workspaceFile('huge.bin'));
			expect(warn).toHaveBeenCalled();
		});

		it('skips files that would exceed the total-byte cap and warns', async () => {
			const { projectId, notebookId } = nbCtx();
			const bucket = new MemoryBucket();
			const files = Object.fromEntries(
				Array.from({ length: 5 }, (_, i) => [`f${i}.bin`, bytesOfSize(24)]),
			);
			const { instance, calls } = makeFsSandbox({ files });
			await captureWorkspace(
				instance,
				bucket,
				projectId,
				notebookId,
				MOUNT,
				'workspace',
				undefined,
				undefined,
				{ ...WORKSPACE_LIMITS, maxTotalBytes: 100, maxFileBytes: 25 },
			);
			expect(calls.readFile).toHaveLength(4);
			const listed = await bucket.list({
				prefix: paths.project(projectId).notebook(notebookId).workspacePrefix,
			});
			expect(listed.objects).toHaveLength(4);
			expect(warn).toHaveBeenCalled();
		});
	});

	describe('robustness', () => {
		let warn: ReturnType<typeof vi.spyOn>;
		beforeEach(() => {
			warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		});
		afterEach(() => {
			warn.mockRestore();
		});

		describe.each(['workspace', 'source'] as const)('%s mode listing failures', (mode) => {
			it.each(['returned', 'thrown'])(
				'preserves stored files after a %s error',
				async (failure) => {
					const { instance, bucket, nb, capture, stored } = captureFixture({
						files: { 'cache/CACHEDIR.TAG': '', 'data.txt': 'changed' },
					});
					for (const path of ['cache/old.txt', 'data.txt']) {
						await bucket.put(nb.workspaceFile(path), 'stored');
					}
					const list = vi.spyOn(instance, 'listFiles');
					const put = vi.spyOn(bucket, 'put');
					const remove = vi.spyOn(bucket, 'delete');
					if (failure === 'thrown') {
						list.mockRejectedValue(new Error('sandbox disconnected'));
						if (mode === 'workspace') {
							await expect(capture(mode)).rejects.toThrow('sandbox disconnected');
						} else {
							await capture(mode);
							expect(warn).toHaveBeenCalled();
						}
					} else {
						list.mockResolvedValue(listFilesFailure());
						await capture(mode);
						expect(warn).toHaveBeenCalled();
					}

					expect(put).not.toHaveBeenCalled();
					expect(remove).not.toHaveBeenCalled();
					expect(await stored('cache/old.txt')).toBe('stored');
					expect(await stored('data.txt')).toBe('stored');
				},
			);
		});

		it('workspace mode: an unreadable file is skipped, the rest still captured', async () => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			const { instance: base } = makeFsSandbox({ files: { 'good.txt': 'g', 'bad.txt': 'b' } });
			const instance = {
				...base,
				readFileBounded: async (
					path: string,
					options: Parameters<NonNullable<typeof base.readFileBounded>>[1],
				) => (path.includes('bad.txt') ? readFileFailure() : base.readFileBounded!(path, options)),
			} as unknown as typeof base;

			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

			expect(decode(await (await bucket.get(nb.workspaceFile('good.txt')))!.bytes())).toBe('g');
			expect(await bucket.get(nb.workspaceFile('bad.txt'))).toBeNull();
			expect(warn).toHaveBeenCalled();
		});
	});
});

describe('captureWorkspace selection order', () => {
	let warn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		warn.mockRestore();
	});

	const storedKeys = async (bucket: MemoryBucket, prefix: string) =>
		(await bucket.list({ prefix })).objects.map((o) => o.key.slice(prefix.length));

	it('skips an oversized .git wholesale, keeps the stored copy, and still captures data listed later', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('.git/HEAD'), 'ref: refs/heads/old\n');
		await bucket.put(nb.workspaceFile('.git/objects/old'), 'old object');
		const files: Record<string, string> = { '.git/HEAD': 'ref: refs/heads/main\n' };
		for (let i = 0; i < MAX_WORKSPACE_FILES; i++) files[`.git/objects/${i}`] = 'x';
		files['data/a.csv'] = 'a,b\n';
		const { instance, calls } = makeFsSandbox({ files });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(await storedKeys(bucket, nb.workspacePrefix)).toEqual(
			['.git/HEAD', '.git/objects/old', 'data/a.csv'].sort(),
		);
		expect(await (await bucket.get(nb.workspaceFile('.git/HEAD')))?.text()).toBe(
			'ref: refs/heads/old\n',
		);
		expect(calls.readFile.filter((path) => path.includes('/.git/'))).toHaveLength(0);
		const gitWarnings = warn.mock.calls.filter((args: unknown[]) =>
			String(args[0]).includes('.git'),
		);
		expect(gitWarnings).toHaveLength(1);
	});

	it('captures a .git that fits the remaining budget, without its hooks', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('.git/hooks/post-checkout'), '#!/bin/sh\n');
		const { instance } = makeFsSandbox({
			files: {
				'.git/HEAD': 'ref: refs/heads/main\n',
				'.git/objects/ab/cdef': new Uint8Array([1, 2, 3]),
				'.git/hooks/pre-commit': '#!/bin/sh\nexit 1\n',
				'app.py': 'print(1)',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(await storedKeys(bucket, nb.workspacePrefix)).toEqual(
			['.git/HEAD', '.git/objects/ab/cdef', 'app.py'].sort(),
		);
		expect(warn).not.toHaveBeenCalled();
	});

	it('captures a nested repository that fits as a whole', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const { instance } = makeFsSandbox({
			files: {
				'pkg/.git/HEAD': 'ref: refs/heads/main\n',
				'pkg/.git/objects/ab/cdef': new Uint8Array([1, 2, 3]),
				'pkg/.git/hooks/pre-commit': '#!/bin/sh\n',
				'pkg/module.py': 'x = 1',
			},
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(await storedKeys(bucket, nb.workspacePrefix)).toEqual(
			['pkg/.git/HEAD', 'pkg/.git/objects/ab/cdef', 'pkg/module.py'].sort(),
		);
		expect(warn).not.toHaveBeenCalled();
	});

	it('skips an oversized nested repository wholesale and keeps its stored copy', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('pkg/.git/HEAD'), 'ref: refs/heads/old\n');
		await bucket.put(nb.workspaceFile('pkg/.git/objects/old'), 'old object');
		await bucket.put(nb.workspaceFile('pkg/.git/hooks/post-checkout'), '#!/bin/sh\n');
		const files: Record<string, string> = {
			'.git/HEAD': 'ref: refs/heads/main\n',
			'pkg/.git/HEAD': 'ref: refs/heads/main\n',
			'data/a.csv': 'a,b\n',
		};
		for (let i = 0; i < MAX_WORKSPACE_FILES; i++) files[`pkg/.git/objects/${i}`] = 'x';
		const { instance, calls } = makeFsSandbox({ files });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(await storedKeys(bucket, nb.workspacePrefix)).toEqual(
			[
				'.git/HEAD',
				'data/a.csv',
				'pkg/.git/HEAD',
				'pkg/.git/hooks/post-checkout',
				'pkg/.git/objects/old',
			].sort(),
		);
		expect(await (await bucket.get(nb.workspaceFile('pkg/.git/HEAD')))?.text()).toBe(
			'ref: refs/heads/old\n',
		);
		expect(calls.readFile.filter((path) => path.includes('/pkg/.git/'))).toHaveLength(0);
		const gitWarnings = warn.mock.calls.filter((args: unknown[]) =>
			String(args[0]).includes('pkg/.git'),
		);
		expect(gitWarnings).toHaveLength(1);
	});

	it('spends the file budget on visible files, then __marimo__, then other hidden paths', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const files: Record<string, string> = {
			'.cache/hidden.bin': 'h',
			'__marimo__/cache/state.bin': 'm',
		};
		for (let i = 0; i < MAX_WORKSPACE_FILES - 1; i++) files[`data/${i}.csv`] = 'x';
		const { instance } = makeFsSandbox({ files });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		const stored = await storedKeys(bucket, nb.workspacePrefix);
		expect(stored).toHaveLength(MAX_WORKSPACE_FILES);
		expect(stored).toContain('__marimo__/cache/state.bin');
		expect(stored).not.toContain('.cache/hidden.bin');
		expect(stored.filter((key) => key.startsWith('data/'))).toHaveLength(MAX_WORKSPACE_FILES - 1);
	});
});

describe('workspace metadata edge cases', () => {
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('round-trips empty dotfiles and empty hidden or marimo directories', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const directories = ['.git/refs/heads', 'pkg/.config', '__marimo__/cache'];
		const { instance, fs } = makeFsSandbox({
			files: { '.env': '', '.gitignore': '' },
			directories,
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');
		const restored = makeFsSandbox();
		await restoreWorkspace(restored.instance, bucket, nb.workspacePrefix, MOUNT);

		expect(restored.fs).toEqual(fs);
		expect(restored.calls.exec).toHaveLength(1);
		for (const directory of directories) {
			expect(restored.calls.exec[0]).toContain(`'${MOUNT}/${directory}'`);
		}
	});

	it.each(['source', 'workspace'] as const)(
		'%s capture retains the stored HTML file when snapshot capture is disabled',
		async (mode) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			const entry = 'app/report.py';
			const path = 'app/__marimo__/report.html';
			const { instance } = makeFsSandbox({ files: { [path]: 'new' } });
			await bucket.put(nb.workspaceFile(path), 'retained');
			await captureWorkspace(
				instance,
				bucket,
				projectId,
				notebookId,
				MOUNT,
				mode,
				undefined,
				entry,
				undefined,
				false,
			);
			expect(await (await bucket.get(nb.workspaceFile(path)))?.text()).toBe('retained');
		},
	);

	it('source mode removes stored metadata without touching source files or versioned snapshots', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const version = nb.version(createVersionId());
		const files = {
			'.env': 'EXAMPLE=value',
			'.gitignore': '*.csv',
			'.git/HEAD': 'ref: refs/heads/main',
			'__marimo__/notebook.html': '<html>workspace</html>',
			'__marimo__/session/notebook.py.json': '{}',
		};
		for (const [path, content] of Object.entries(files)) {
			await bucket.put(nb.workspaceFile(path), content);
		}
		const preserved = [nb.code, nb.deps, version.html, version.session];
		for (const key of preserved) await bucket.put(key, 'saved');
		const { instance, calls } = makeFsSandbox({ files });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'source');

		for (const path of Object.keys(files)) {
			expect(await bucket.get(nb.workspaceFile(path))).toBeNull();
		}
		for (const key of preserved) expect(await (await bucket.get(key))?.text()).toBe('saved');
		expect(calls.readFile).toHaveLength(0);
	});

	it('excludes Python artifacts inside hidden and marimo directories without excluding lookalikes', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const excluded = ['.config/.venv/bin/python', '__marimo__/__pycache__/cache.pyc'];
		const included = ['.venv-backup/config', '__pycache__.txt', '__marimo__/cache/value'];
		const { instance, calls } = makeFsSandbox({
			files: Object.fromEntries([...excluded, ...included].map((path) => [path, 'contents'])),
			directories: ['.config/.venv', '__marimo__/__pycache__'],
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(
			(await bucket.list({ prefix: nb.workspacePrefix })).objects.map((o) => o.key).sort(),
		).toEqual(included.map((path) => nb.workspaceFile(path)).sort());
		for (const path of excluded) expect(calls.readFile).not.toContain(`${MOUNT}/${path}`);
	});

	it('never reads unsafe or reserved paths returned by the hidden-file listing', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const unsafe = [
			'.git/../../outside',
			'/tmp/.env',
			'.config/../outside',
			'.git\\config',
			'.env\nextra',
			WORKSPACE_DIRECTORY_MARKER,
			`.git/${WORKSPACE_DIRECTORY_MARKER}/config`,
		];
		const { instance, calls } = makeFsSandbox({
			files: Object.fromEntries([...unsafe, '.git/config'].map((path) => [path, 'contents'])),
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		expect(calls.readFile).toEqual([`${MOUNT}/.git/config`]);
		expect((await bucket.list({ prefix: nb.workspacePrefix })).objects.map((o) => o.key)).toEqual([
			nb.workspaceFile('.git/config'),
		]);
	});

	it.each(['NOT_FOUND', 'READ_FAILED', 'malformed base64'] as const)(
		'preserves saved metadata after %s while saving readable siblings',
		async (failure) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			const failedPaths = ['.env', '.git/objects/ab/cdef', '__marimo__/cache/state'];
			for (const path of failedPaths) await bucket.put(nb.workspaceFile(path), 'last good');
			await bucket.put(nb.workspaceFile('.git/refs/heads/deleted'), 'stale');
			const { instance } = makeFsSandbox({
				files: {
					...Object.fromEntries(failedPaths.map((path) => [path, 'new'])),
					'.gitignore': '*.csv',
				},
			});
			const read = instance.readFileBounded!.bind(instance);
			vi.spyOn(instance, 'readFileBounded').mockImplementation(async (path, options) => {
				if (path === `${MOUNT}/.gitignore`) return read(path, options);
				return failure === 'malformed base64'
					? { success: true, content: '!!!!', encoding: 'base64' }
					: readFileFailure(failure);
			});

			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

			for (const path of failedPaths) {
				expect(await (await bucket.get(nb.workspaceFile(path)))?.text()).toBe('last good');
			}
			expect(await (await bucket.get(nb.workspaceFile('.gitignore')))?.text()).toBe('*.csv');
			expect(await (await bucket.get(nb.workspaceFile('.git/refs/heads/deleted')))?.text()).toBe(
				'stale',
			);
		},
	);

	it.each(['.git/objects/ab/cdef', '__marimo__/cache/state'])(
		'preserves %s when its listed size exceeds the file limit',
		async (path) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			await bucket.put(nb.workspaceFile(path), 'last good');
			const { instance, calls } = makeFsSandbox({
				files: { [path]: 'new', '.env': '' },
				sizes: { [path]: MAX_WORKSPACE_FILE_BYTES + 1 },
			});

			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

			expect(await (await bucket.get(nb.workspaceFile(path)))?.text()).toBe('last good');
			expect(calls.readFile).not.toContain(`${MOUNT}/${path}`);
			expect(await (await bucket.get(nb.workspaceFile('.env')))?.text()).toBe('');
		},
	);

	it.each(['listing', 'read', 'upload'] as const)(
		'preserves stored metadata and skips cleanup when %s throws',
		async (stage) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			const stored = ['.env', '.git/HEAD', '__marimo__/cache/state'];
			for (const path of stored) await bucket.put(nb.workspaceFile(path), 'last good');
			const { instance } = makeFsSandbox({ files: { '.env': 'new' } });
			const error = new Error(`${stage} unavailable`);
			if (stage === 'listing') vi.spyOn(instance, 'listFiles').mockRejectedValue(error);
			if (stage === 'read') vi.spyOn(instance, 'readFileBounded').mockRejectedValue(error);
			if (stage === 'upload') vi.spyOn(bucket, 'put').mockRejectedValue(error);
			const remove = vi.spyOn(bucket, 'delete');

			await expect(
				captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace'),
			).rejects.toThrow(error);

			for (const path of stored) {
				expect(await (await bucket.get(nb.workspaceFile(path)))?.text()).toBe('last good');
			}
			expect(remove).not.toHaveBeenCalled();
		},
	);
});

describe('readSessionArtifacts', () => {
	it('batches small checkpoint artifacts after one listing without individual transport reads', async () => {
		const { instance } = makeFakeSandbox();
		const batch = vi.fn(async () => [
			{ success: true as const, content: '\ufeff# café\r\n' },
			readFileFailure('NOT_FOUND'),
			readFileFailure('READ_FAILED'),
			{ success: true as const, content: '{"version":1}' },
		]);
		const listing = vi.fn(instance.listFiles);
		const single = vi.fn(instance.readFileBounded);
		const artifacts = await readSessionArtifacts(
			{ ...instance, listFiles: listing, readFileBounded: single, readFilesBounded: batch },
			MOUNT,
			undefined,
			'nested/app.py',
			undefined,
			true,
		);
		expect(artifacts).toEqual({
			code: '\ufeff# café\r\n',
			deps: undefined,
			html: undefined,
			session: '{"version":1}',
		});
		expect(batch).toHaveBeenCalledExactlyOnceWith(
			[
				'/workspace/nested/app.py',
				'/workspace/pyproject.toml',
				'/workspace/nested/__marimo__/app.html',
				'/workspace/nested/__marimo__/session/app.py.json',
			],
			{ maxBytes: MAX_ARTIFACT_BYTES, maxTotalBytes: MAX_ARTIFACT_BYTES, timeoutMs: 10000 },
		);
		expect(listing).toHaveBeenCalledOnce();
		expect(single).not.toHaveBeenCalled();
	});

	it('excludes oversized HTML from the batch budget and still requires readable session state', async () => {
		const entry = 'nested/report.v2.py';
		const html = 'nested/__marimo__/report.v2.html';
		const session = 'nested/__marimo__/session/report.v2.py.json';
		const { instance } = makeFsSandbox({
			files: { [entry]: 'code', [html]: 'large', [session]: '{}' },
			sizes: { [html]: MAX_ARTIFACT_BYTES + 1 },
		});
		const batch = vi.fn(async (paths: string[]) =>
			Promise.all(
				paths.map((path) =>
					instance.readFileBounded!(path, { maxBytes: MAX_ARTIFACT_BYTES, timeoutMs: 1000 }),
				),
			),
		);
		const capture = () =>
			readSessionArtifacts(
				{ ...instance, readFilesBounded: batch },
				MOUNT,
				undefined,
				entry,
				undefined,
				true,
				false,
			);
		expect(await capture()).toEqual({
			code: 'code',
			deps: undefined,
			html: undefined,
			session: '{}',
		});
		expect(batch.mock.calls[0][0]).toEqual([
			`${MOUNT}/${entry}`,
			`${MOUNT}/pyproject.toml`,
			`${MOUNT}/${session}`,
		]);
		batch.mockResolvedValueOnce([
			{ success: true, content: 'code' },
			readFileFailure('NOT_FOUND'),
			readFileFailure('BACKEND_ERROR'),
		]);
		await expect(capture()).rejects.toMatchObject({ code: 'BACKEND_ERROR', object: 'session' });
	});

	it('gives a batch one read deadline per listed artifact', async () => {
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'code',
				'pyproject.toml': 'deps',
				'__marimo__/session/notebook.py.json': '{}',
			},
		});
		const batch = vi.fn(async () => [
			{ success: true as const, content: 'code' },
			{ success: true as const, content: 'deps' },
			readFileFailure('NOT_FOUND'),
			{ success: true as const, content: '{}' },
		]);
		await readSessionArtifacts(
			{ ...instance, readFilesBounded: batch },
			MOUNT,
			undefined,
			undefined,
			undefined,
			true,
		);
		expect(batch).toHaveBeenCalledWith(
			expect.any(Array),
			expect.objectContaining({ timeoutMs: 30_000 }),
		);
	});

	it.each(['code', 'deps', 'session'])('rejects failed critical %s in a batch', async (field) => {
		const { instance } = makeFakeSandbox();
		const fields = ['code', 'deps', 'html', 'session'];
		const readFilesBounded = async () =>
			fields.map((name) =>
				name === field
					? readFileFailure('BACKEND_ERROR')
					: { success: true as const, content: 'data' },
			);
		await expect(
			readSessionArtifacts(
				{ ...instance, readFilesBounded },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toMatchObject({
			code: 'BACKEND_ERROR',
			object: field === 'code' ? 'notebook.py' : field,
		});
	});

	it('rejects a missing batch response without falling back to individual reads', async () => {
		const { instance } = makeFakeSandbox();
		const single = vi.fn(instance.readFileBounded);
		const readFilesBounded = vi.fn();
		await expect(
			readSessionArtifacts(
				{ ...instance, readFilesBounded, readFileBounded: single },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toThrow('Incomplete bounded read batch');
		expect(single).not.toHaveBeenCalled();
	});

	it('refuses an incomplete batch instead of treating omitted results as missing files', async () => {
		const { instance } = makeFakeSandbox();
		const readFilesBounded = async () => [{ success: true as const, content: 'source' }];
		await expect(
			readSessionArtifacts(
				{ ...instance, readFilesBounded },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toThrow('Incomplete bounded read batch');
	});

	it('rejects malformed encoded critical content from a batch without retrying individual reads', async () => {
		const { instance } = makeFakeSandbox();
		const single = vi.fn(instance.readFileBounded);
		const readFilesBounded = async () => [
			{ success: true as const, content: '!!!!', encoding: 'base64' as const },
			...Array.from({ length: 3 }, () => readFileFailure('NOT_FOUND')),
		];
		await expect(
			readSessionArtifacts(
				{ ...instance, readFileBounded: single, readFilesBounded },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toMatchObject({ code: 'READ_FAILED', object: 'notebook.py' });
		expect(single).not.toHaveBeenCalled();
	});

	it('uses individual reads when four maximum-sized artifacts exceed the batch budget', async () => {
		const { instance } = makeFsSandbox({
			files: {
				'notebook.py': 'code',
				'pyproject.toml': 'deps',
				'__marimo__/notebook.html': 'html',
				'__marimo__/session/notebook.py.json': 'session',
			},
			sizes: {
				'notebook.py': MAX_ARTIFACT_BYTES,
				'pyproject.toml': MAX_ARTIFACT_BYTES,
				'__marimo__/notebook.html': MAX_ARTIFACT_BYTES,
				'__marimo__/session/notebook.py.json': MAX_ARTIFACT_BYTES,
			},
		});
		const readFilesBounded = vi.fn();
		const single = vi.fn(instance.readFileBounded);
		expect(
			await readSessionArtifacts(
				{ ...instance, readFilesBounded, readFileBounded: single },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).toEqual({ code: 'code', deps: 'deps', html: 'html', session: 'session' });
		expect(readFilesBounded).not.toHaveBeenCalled();
		expect(single).toHaveBeenCalledTimes(4);
	});

	it('does not trust a present artifact with an unknown listed size for batch eligibility', async () => {
		const { instance } = makeFsSandbox({ files: { 'notebook.py': 'code' } });
		const listed = await instance.listFiles(MOUNT);
		if (!listed.success) throw new Error('Fixture listing failed');
		const readFilesBounded = vi.fn();
		const listFiles = async () => ({
			success: true as const,
			files: listed.files.map((file) => ({ ...file, size: undefined as unknown as number })),
		});
		expect(
			await readSessionArtifacts(
				{ ...instance, readFilesBounded, listFiles },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).toMatchObject({ code: 'code' });
		expect(readFilesBounded).not.toHaveBeenCalled();
	});

	it('rejects actual aggregate bytes that exceed the budget despite a successful empty listing', async () => {
		const { instance } = makeFakeSandbox();
		const content = 'x'.repeat(MAX_ARTIFACT_BYTES / 2 + 1);
		const readFilesBounded = async () => [
			{ success: true as const, content },
			{ success: true as const, content },
			readFileFailure('NOT_FOUND'),
			readFileFailure('NOT_FOUND'),
		];
		const single = vi.fn(instance.readFileBounded);
		await expect(
			readSessionArtifacts(
				{ ...instance, readFilesBounded, readFileBounded: single },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toThrow('Bounded read batch exceeds byte limit');
		expect(single).not.toHaveBeenCalled();
	});

	it('uses individual reads when the listing cannot establish batch eligibility', async () => {
		const { instance } = makeFakeSandbox({ files: { '/workspace/notebook.py': 'code' } });
		const readFilesBounded = vi.fn();
		const listFiles = vi.fn(async () => listFilesFailure('BACKEND_ERROR'));
		expect(
			await readSessionArtifacts(
				{ ...instance, readFilesBounded, listFiles },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).toMatchObject({ code: 'code' });
		expect(readFilesBounded).not.toHaveBeenCalled();
	});

	it('does not retry individual reads after a batch transport failure', async () => {
		const { instance } = makeFakeSandbox();
		const single = vi.fn(instance.readFileBounded);
		const readFilesBounded = vi.fn(async () => {
			throw new Error('transport offline');
		});
		await expect(
			readSessionArtifacts(
				{ ...instance, readFilesBounded, readFileBounded: single },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).rejects.toThrow('transport offline');
		expect(single).not.toHaveBeenCalled();
	});

	it('reports a missing critical source without replacing it with optional contents', async () => {
		const { instance } = makeFakeSandbox();
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const readFilesBounded = async () => [
				readFileFailure('NOT_FOUND'),
				...Array.from({ length: 3 }, () => ({ success: true as const, content: 'optional' })),
			];
			expect(
				await readSessionArtifacts(
					{ ...instance, readFilesBounded },
					MOUNT,
					undefined,
					'notebook.py',
					undefined,
					true,
				),
			).toMatchObject({ code: undefined, deps: 'optional', session: 'optional' });
			expect(error).toHaveBeenCalledOnce();
		} finally {
			error.mockRestore();
		}
	});

	it('keeps individual bounded reads for providers without the batch capability', async () => {
		const { instance } = makeFakeSandbox({ files: { '/workspace/notebook.py': 'source' } });
		const readFileBounded = vi.fn(instance.readFileBounded);
		expect(
			await readSessionArtifacts(
				{ ...instance, readFileBounded },
				MOUNT,
				undefined,
				'notebook.py',
				undefined,
				true,
			),
		).toMatchObject({ code: 'source' });
		expect(readFileBounded).toHaveBeenCalledTimes(4);
	});

	describe.each(['utf-8', 'base64'] as const)('%s notebook transport', (encoding) => {
		it.each([
			{ name: 'BOM, CRLF, and Unicode', code: '\ufeff# café α 🐍\r\n' },
			{ name: 'plain UTF-8', code: '# café α 🐍\r\n' },
			{ name: 'BOM only', code: '\ufeff' },
			{ name: 'empty source', code: '' },
			{ name: 'repeated and embedded BOMs', code: '\ufeff\ufeff# a\ufeffb\n' },
		])('preserves $name at a custom entrypoint', async ({ code }) => {
			const entryNotebook = 'nested/app.py';
			const { instance } =
				encoding === 'base64'
					? makeFsSandbox({ files: { [entryNotebook]: code } })
					: makeFakeSandbox({ files: { [`${MOUNT}/${entryNotebook}`]: code } });

			const artifacts = await readSessionArtifacts(instance, MOUNT, undefined, entryNotebook);

			expect(artifacts.code).toBe(code);
		});
	});

	it.each([
		{
			name: 'BOM before malformed UTF-8',
			bytes: [0xef, 0xbb, 0xbf, 0xc3, 0x28, 0xff],
			expected: '\ufeff\ufffd(\ufffd',
		},
		{ name: 'truncated BOM', bytes: [0xef, 0xbb], expected: '\ufffd' },
	])('retains replacement decoding for $name', async ({ bytes, expected }) => {
		const { instance } = makeFsSandbox({ files: { 'notebook.py': Uint8Array.from(bytes) } });

		expect((await readSessionArtifacts(instance, MOUNT)).code).toBe(expected);
	});

	it.each(['READ_FAILED', 'BACKEND_ERROR'] as const)(
		'rejects a notebook read failure with its adapter error code (%s)',
		async (code) => {
			const { instance } = makeFakeSandbox();
			instance.readFileBounded = async () => readFileFailure(code);

			await expect(readSessionArtifacts(instance, MOUNT)).rejects.toMatchObject({
				code,
				operation: 'sandbox.read_session_artifacts',
				object: 'notebook.py',
			});
		},
	);

	it('logs a missing notebook and still returns optional artifacts', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const { instance } = makeFakeSandbox({
				files: { [`${MOUNT}/pyproject.toml`]: '[project]' },
			});

			expect(await readSessionArtifacts(instance, MOUNT)).toMatchObject({
				code: undefined,
				deps: '[project]',
			});
			expect(error).toHaveBeenCalledOnce();
			expect(JSON.parse(error.mock.calls[0][0])).toMatchObject({
				event: 'session_notebook_missing',
				operation: 'sandbox.read_session_artifacts',
				error: { code: 'NOT_FOUND', object: 'notebook.py' },
			});
		} finally {
			error.mockRestore();
		}
	});

	it('omits failed optional reads without rejecting the notebook capture', async () => {
		const { instance } = makeFakeSandbox();
		instance.readFileBounded = async (path) =>
			path === `${MOUNT}/notebook.py`
				? { success: true, content: 'saved' }
				: readFileFailure('BACKEND_ERROR');

		expect(await readSessionArtifacts(instance, MOUNT)).toEqual({
			code: 'saved',
			deps: undefined,
			html: undefined,
			session: undefined,
		});
	});

	it('reads code, deps, and both __marimo__ snapshots when present', async () => {
		const { instance } = makeFakeSandbox({
			files: {
				[`${MOUNT}/notebook.py`]: 'import marimo as mo',
				[`${MOUNT}/pyproject.toml`]: '[project]',
				[`${MOUNT}/__marimo__/notebook.html`]: '<html>output</html>',
				[`${MOUNT}/__marimo__/session/notebook.py.json`]: '{"version":"1"}',
			},
		});

		const artifacts = await readSessionArtifacts(instance, MOUNT);

		expect(artifacts).toEqual({
			code: 'import marimo as mo',
			deps: '[project]',
			html: '<html>output</html>',
			session: '{"version":"1"}',
		});
	});

	it('omits artifacts the sandbox cannot read', async () => {
		const { instance } = makeFakeSandbox({
			files: { [`${MOUNT}/notebook.py`]: 'code only' }, // no deps / html / session
		});

		const artifacts = await readSessionArtifacts(instance, MOUNT);

		expect(artifacts.code).toBe('code only');
		expect(artifacts.deps).toBeUndefined();
		expect(artifacts.html).toBeUndefined();
		expect(artifacts.session).toBeUndefined();
	});

	it('omits an oversized artifact (e.g. HTML) *before* reading it, and warns', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const { instance, calls } = makeFsSandbox({
			files: {
				'notebook.py': 'import marimo as mo',
				'__marimo__/notebook.html': bytesOfSize(MAX_ARTIFACT_BYTES + 1),
			},
		});

		const artifacts = await readSessionArtifacts(instance, MOUNT);

		expect(artifacts.code).toBe('import marimo as mo');
		expect(artifacts.html).toBeUndefined();
		// The oversized HTML was never read into memory.
		expect(calls.readFile).toContain(`${MOUNT}/notebook.py`);
		expect(calls.readFile).not.toContain(`${MOUNT}/__marimo__/notebook.html`);
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
	});
});

describe('sandboxFiles security', () => {
	it('restoreWorkspace never writes outside workingDir when a bucket key contains ".."', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		// A poisoned object key (e.g. from a compromised/synced source) that would
		// resolve to a path above the working dir if concatenated naively.
		await bucket.put(`${nb.workspacePrefix}../../etc/pwned.txt`, 'owned');
		await bucket.put(nb.workspaceFile('safe.txt'), 'ok');
		const { instance, calls } = makeFsSandbox();

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		// Every written path MUST stay under the working dir — no `..` escape.
		for (const batch of calls.writeFiles) {
			for (const f of batch) {
				expect(f.path.startsWith(`${MOUNT}/`)).toBe(true);
				expect(f.path).not.toContain('/../');
			}
		}
		// The mkdir prep must likewise not create a directory above the working dir.
		for (const cmd of calls.exec) {
			if (cmd.startsWith('mkdir -p ')) expect(cmd).not.toContain('/../');
		}
	});

	it('restoreWorkspace rejects reserved internal paths in complete snapshots', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('data/.marimohub-directory/file.txt'), 'poison');
		const { instance, calls } = makeFsSandbox();

		await expect(
			restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, { requireComplete: true }),
		).rejects.toThrow('unsafe workspace path');
		expect(calls.writeFiles).toHaveLength(0);
	});

	it('rejects an unsafe path when a complete restore is required', async () => {
		const { nb } = nbCtx();
		const version = nb.version(createVersionId());
		const bucket = new MemoryBucket();
		await bucket.put(`${version.gitPrefix}../config`, 'unsafe');
		const { instance, calls } = makeFsSandbox();

		await expect(
			restoreWorkspace(instance, bucket, version.gitPrefix, `${MOUNT}/.git`, {
				requireComplete: true,
			}),
		).rejects.toThrow('unsafe workspace path');
		expect(calls.writeFiles).toHaveLength(0);
	});

	it('rejects a listed object that disappears during a complete restore', async () => {
		const { nb } = nbCtx();
		const version = nb.version(createVersionId());
		const missingKey = version.gitFile('objects/missing');
		const bucket = new VanishingObjectBucket(missingKey);
		await bucket.put(missingKey, 'object');
		const { instance, calls } = makeFsSandbox();

		await expect(
			restoreWorkspace(instance, bucket, version.gitPrefix, `${MOUNT}/.git`, {
				requireComplete: true,
			}),
		).rejects.toThrow('listed object is missing');
		expect(calls.writeFiles).toHaveLength(0);
	});

	it('captureWorkspace shell-safely handles a filename with shell metacharacters', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		// `$(id)` would execute if the filename were interpolated unquoted into `sh -lc`.
		const { instance } = makeFsSandbox({ files: { '$(id).csv': 'a,b\n1,2\n' } });

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		const stored = await bucket.get(nb.workspaceFile('$(id).csv'));
		expect(decode(await stored!.bytes())).toBe('a,b\n1,2\n');
	});

	it('restoreWorkspace retries a transient writeFiles fault, then succeeds', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('a.txt'), 'hi');
		const { instance: base, fs } = makeFsSandbox();
		let attempts = 0;
		const instance = {
			...base,
			writeFiles: async (files: Parameters<typeof base.writeFiles>[0]) => {
				attempts++;
				if (attempts < 2) throw new Error('ECONNRESET');
				return base.writeFiles(files);
			},
		} as unknown as typeof base;

		await restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT);

		expect(attempts).toBe(2);
		expect(decode(fs.get('a.txt')!)).toBe('hi');
	});

	it('restoreWorkspace does not retry a write the adapter marks non-retryable', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('a.txt'), 'hi');
		const { instance: base } = makeFsSandbox();
		const expired = Object.assign(new Error('File write retry budget expired'), {
			retryable: false,
		});
		const writeFiles = vi.fn(async () => {
			throw expired;
		});
		const instance = { ...base, writeFiles } as unknown as typeof base;

		await expect(restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT)).rejects.toBe(
			expired,
		);
		expect(writeFiles).toHaveBeenCalledOnce();
	});

	it('restoreWorkspace throws after exhausting write attempts', async () => {
		const { nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('a.txt'), 'hi');
		const { instance: base } = makeFsSandbox();
		const instance = {
			...base,
			writeFiles: async () => {
				throw new Error('ECONNRESET');
			},
		} as unknown as typeof base;

		await expect(restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT)).rejects.toThrow(
			'ECONNRESET',
		);
	});
});

describe('captureWorkspace mirror-delete after a skipped file', () => {
	let warn: ReturnType<typeof vi.spyOn>;
	beforeEach(() => {
		warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => {
		warn.mockRestore();
	});

	it('does not mirror-delete a still-present file whose read failed transiently', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('data/keep.csv'), 'last good copy');
		const { instance } = makeFsSandbox({
			files: { 'notebook.py': 'import marimo', 'data/keep.csv': 'newer content' },
		});
		const read = instance.readFileBounded!.bind(instance);
		instance.readFileBounded = async (path, options) => {
			if (path.includes('data/keep.csv')) return readFileFailure();
			return read(path, options);
		};

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		const stored = await bucket.get(nb.workspaceFile('data/keep.csv'));
		expect(decode(await stored!.bytes())).toBe('last good copy');
		expect(warn).toHaveBeenCalledWith('captureWorkspace: could not read data/keep.csv; skipping');
	});

	it('does not mirror-delete a still-present file skipped by the per-file cap', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('data/big.bin'), 'older smaller copy');
		const { instance } = makeFsSandbox({
			files: { 'notebook.py': 'import marimo', 'data/big.bin': 'x' },
			sizes: { 'data/big.bin': MAX_WORKSPACE_FILE_BYTES + 1 },
		});

		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');

		const stored = await bucket.get(nb.workspaceFile('data/big.bin'));
		expect(decode(await stored!.bytes())).toBe('older smaller copy');
		expect(warn).toHaveBeenCalledWith(
			`captureWorkspace: per-file cap (${MAX_WORKSPACE_FILE_BYTES}) exceeded; skipping data/big.bin (${MAX_WORKSPACE_FILE_BYTES + 1} bytes)`,
		);
	});
});

describe('capture transport budgets', () => {
	it('rejects a notebook above the listed size limit without reading it', async () => {
		const { instance } = makeFsSandbox({
			files: { 'notebook.py': 'edited' },
			sizes: { 'notebook.py': MAX_ARTIFACT_BYTES + 1 },
		});
		const read = vi.spyOn(instance, 'readFileBounded');

		await expect(readSessionArtifacts(instance, MOUNT)).rejects.toMatchObject({
			code: 'READ_FAILED',
			object: 'notebook.py',
		});
		expect(read.mock.calls.some(([path]) => path.endsWith('/notebook.py'))).toBe(false);
	});

	it.each([
		['text size limit', () => ({ content: 'x'.repeat(MAX_ARTIFACT_BYTES + 1) })],
		[
			'encoded base64 size limit',
			() => ({
				content: 'A'.repeat(4 * Math.ceil(MAX_ARTIFACT_BYTES / 3) + 4),
				encoding: 'base64' as const,
			}),
		],
		[
			'decoded base64 size limit',
			() => ({
				content: 'A'.repeat(4 * Math.ceil(MAX_ARTIFACT_BYTES / 3)),
				encoding: 'base64' as const,
			}),
		],
		['decoded UTF-8 size limit', () => ({ content: 'é'.repeat(MAX_ARTIFACT_BYTES / 2 + 1) })],
		['malformed base64', () => ({ content: '!!!!', encoding: 'base64' as const })],
	] as const)('rejects notebook content refused for %s', async (_reason, content) => {
		const { instance } = makeFakeSandbox();
		instance.readFileBounded = async (path) =>
			path === `${MOUNT}/notebook.py`
				? { success: true, ...content() }
				: readFileFailure('NOT_FOUND');

		await expect(readSessionArtifacts(instance, MOUNT)).rejects.toMatchObject({
			code: 'READ_FAILED',
			object: 'notebook.py',
		});
	});

	it.each(['source', 'workspace'] as const)(
		'warns once without changing stored content when bounded reads are unsupported (%s)',
		async (mode) => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				const { projectId, notebookId, nb } = nbCtx();
				const bucket = new MemoryBucket();
				await bucket.put(nb.workspaceFile('previous.csv'), 'saved data');
				const { instance } = makeFsSandbox({ files: { 'notebook.py': 'new code' } });
				const bounded = instance.readFileBounded;
				instance.readFileBounded = undefined;
				const list = vi.spyOn(instance, 'listFiles');
				const legacy = vi.spyOn(instance, 'readFile');
				const exec = vi.spyOn(instance, 'exec');
				expect(await readSessionArtifacts(instance, MOUNT)).toEqual({});
				await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, mode);
				await readSessionArtifacts(instance, MOUNT);
				expect(warn).toHaveBeenCalledExactlyOnceWith(
					expect.stringContaining(
						'New sandbox changes will not be saved; stored content is preserved',
					),
				);
				expect(list).not.toHaveBeenCalled();
				expect(legacy).not.toHaveBeenCalled();
				expect(exec).not.toHaveBeenCalled();
				expect(await (await bucket.get(nb.workspaceFile('previous.csv')))!.text()).toBe(
					'saved data',
				);
				instance.readFileBounded = bounded;
				expect((await readSessionArtifacts(instance, MOUNT)).code).toBe('new code');
			} finally {
				warn.mockRestore();
			}
		},
	);

	it.each(['missing', 'failed', 'stale'] as const)(
		'caps actual artifact bytes with %s listing metadata',
		async (listing) => {
			const { instance } = makeFsSandbox({
				files: {
					'notebook.py': 'saved',
					'__marimo__/notebook.html': bytesOfSize(MAX_ARTIFACT_BYTES + 1),
				},
				sizes: { '__marimo__/notebook.html': 1 },
			});
			if (listing === 'missing') instance.listFiles = async () => ({ success: true, files: [] });
			if (listing === 'failed') instance.listFiles = async () => listFilesFailure();
			const legacy = vi.spyOn(instance, 'readFile');
			const result = await readSessionArtifacts(instance, MOUNT);
			expect(result.code).toBe('saved');
			expect(result.html).toBeUndefined();
			expect(legacy).not.toHaveBeenCalled();
		},
	);

	it('omits malformed base64 while preserving other artifacts', async () => {
		const { instance } = makeFsSandbox({
			files: { 'notebook.py': 'saved', 'pyproject.toml': 'dependencies' },
		});
		const read = instance.readFileBounded!.bind(instance);
		instance.readFileBounded = (path, options) =>
			path.endsWith('.html')
				? Promise.resolve({ success: true, content: '!!!!', encoding: 'base64' })
				: read(path, options);
		const result = await readSessionArtifacts(instance, MOUNT);
		expect(result).toMatchObject({ code: 'saved', deps: 'dependencies', html: undefined });
	});

	it('propagates unexpected adapter failures so a save cannot silently lose changes', async () => {
		const { instance } = makeFsSandbox();
		instance.readFileBounded = async () => {
			throw new Error('connection lost');
		};
		await expect(readSessionArtifacts(instance, MOUNT)).rejects.toThrow('connection lost');
	});

	it.each(['directory', 'symlink'] as const)(
		'never reads artifacts listed as a %s',
		async (type) => {
			const { instance } = makeFsSandbox({ files: { 'notebook.py': 'saved' } });
			const list = instance.listFiles.bind(instance);
			instance.listFiles = async (...args) => {
				const result = await list(...args);
				return result.success
					? { ...result, files: result.files.map((file) => ({ ...file, type })) }
					: result;
			};
			const read = vi.spyOn(instance, 'readFileBounded');
			await expect(readSessionArtifacts(instance, MOUNT)).rejects.toMatchObject({
				code: 'READ_FAILED',
			});
			expect(read.mock.calls.some(([path]) => path.endsWith('/notebook.py'))).toBe(false);
		},
	);

	it('reserves worst-case file bytes before reads and holds the slots until uploads finish', async () => {
		const { projectId, notebookId } = nbCtx();
		const { instance } = makeFsSandbox({
			files: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`file-${i}`, 'x'])),
		});
		const bucket = new MemoryBucket();
		let releaseReads!: () => void;
		let releaseUploads!: () => void;
		const reads = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		const uploads = new Promise<void>((resolve) => {
			releaseUploads = resolve;
		});
		const limits: number[] = [];
		instance.readFileBounded = vi.fn(async (_path, { maxBytes }) => {
			limits.push(maxBytes);
			await reads;
			return { success: true as const, content: 'x' };
		});
		const put = bucket.put.bind(bucket);
		const upload = vi.spyOn(bucket, 'put').mockImplementation(async (...args) => {
			await uploads;
			return put(...args);
		});
		const capture = captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');
		await vi.waitFor(() =>
			expect(limits).toHaveLength(MAX_WORKSPACE_BYTES / MAX_WORKSPACE_FILE_BYTES),
		);
		expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThanOrEqual(MAX_WORKSPACE_BYTES);
		releaseReads();
		await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(limits.length));
		expect(limits).toHaveLength(MAX_WORKSPACE_BYTES / MAX_WORKSPACE_FILE_BYTES);
		releaseUploads();
		await capture;
		expect(instance.readFileBounded).toHaveBeenCalledTimes(9);
	});

	it.each(['unsupported', 'refused'] as const)(
		'preserves present workspace files with %s bounded reads',
		async (kind) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			await bucket.put(nb.workspaceFile('data.csv'), 'previous');
			const { instance } = makeFsSandbox({ files: { 'data.csv': 'new contents' } });
			instance.readFileBounded = kind === 'unsupported' ? undefined : async () => readFileFailure();
			const legacy = vi.spyOn(instance, 'readFile');
			await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');
			expect(await (await bucket.get(nb.workspaceFile('data.csv')))!.text()).toBe('previous');
			expect(legacy).not.toHaveBeenCalled();
		},
	);

	it('enforces the total workspace limit against actual concurrent reads and preserves skipped files', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`file-${i}`, 'x']));
		for (const name of Object.keys(files)) await bucket.put(nb.workspaceFile(name), 'previous');
		const { instance } = makeFsSandbox({ files });
		const content = 'x'.repeat(MAX_WORKSPACE_FILE_BYTES);
		instance.readFileBounded = async () => ({ success: true, content });
		const captured: { path: string; bytes: number }[] = [];
		vi.spyOn(bucket, 'put').mockImplementation(async (path, bytes) => {
			captured.push({ path, bytes: (bytes as Uint8Array).byteLength });
			return {
				key: path,
				etag: 'captured',
				size: (bytes as Uint8Array).byteLength,
				uploaded: new Date(),
			};
		});
		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');
		expect(captured).toHaveLength(4);
		expect(captured.reduce((sum, file) => sum + file.bytes, 0)).toBe(MAX_WORKSPACE_BYTES);
		const skipped = Object.keys(files).find(
			(name) => !captured.some((file) => file.path === nb.workspaceFile(name)),
		)!;
		expect(await (await bucket.get(nb.workspaceFile(skipped)))!.text()).toBe('previous');
	});

	it('retains the last workspace copy when a file outgrows its listed size', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('growing'), 'last good');
		const { instance } = makeFsSandbox({
			files: { growing: bytesOfSize(MAX_WORKSPACE_FILE_BYTES + 1), good: 'saved' },
			sizes: { growing: 1 },
		});
		await captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace');
		expect(await (await bucket.get(nb.workspaceFile('growing')))!.text()).toBe('last good');
		expect(await (await bucket.get(nb.workspaceFile('good')))!.text()).toBe('saved');
	});

	it('never falls back to the legacy transport for unsupported or failed bounded reads', async () => {
		const { instance } = makeFakeSandbox({ files: { [`${MOUNT}/notebook.py`]: 'code' } });
		const legacy = vi.spyOn(instance, 'readFile');
		expect(
			(await readSessionArtifacts({ ...instance, readFileBounded: undefined }, MOUNT)).code,
		).toBeUndefined();
		await expect(
			readSessionArtifacts(
				{
					...instance,
					readFileBounded: async () => readFileFailure(),
				},
				MOUNT,
			),
		).rejects.toMatchObject({ code: 'READ_FAILED' });
		expect(legacy).not.toHaveBeenCalled();
	});
});

describe('configured workspace round-trip limits', () => {
	it.each([
		{ maxFiles: 2, maxTotalBytes: 100, error: 'file count cap (2)' },
		{ maxFiles: 10, maxTotalBytes: 6, error: 'total-byte cap (6)' },
	])(
		'rejects strict restores beyond $error before reading or writing bodies',
		async ({ error, ...aggregate }) => {
			const { nb } = nbCtx();
			const bucket = new RecordingBucket();
			const { instance, calls } = makeFakeSandbox();
			await bucket.put(nb.workspaceFile('a'), '1234');
			await bucket.put(nb.workspaceFile('b'), '567');
			await bucket.put(nb.workspaceFile('c'), '89');
			await expect(
				restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
					limits: { maxFileBytes: 10, ...aggregate },
					requireComplete: true,
				}),
			).rejects.toThrow(error);
			expect(bucket.calls.get).toEqual([]);
			expect(calls.writeFiles).toEqual([]);
			expect(calls.exec).toEqual([]);
		},
	);

	it.each([
		{ maxFiles: 2, maxTotalBytes: 100, selected: ['a', 'b'], bytes: 7 },
		{ maxFiles: 10, maxTotalBytes: 6, selected: ['a', 'c'], bytes: 6 },
	])(
		'skips excess files without fetching them (count=$maxFiles, bytes=$maxTotalBytes)',
		async ({ selected, bytes, ...aggregate }) => {
			const { nb } = nbCtx();
			const bucket = new RecordingBucket();
			const { instance, calls } = makeFakeSandbox();
			await bucket.put(nb.workspaceFile('a'), '1234');
			await bucket.put(nb.workspaceFile('b'), '567');
			await bucket.put(nb.workspaceFile('c'), '89');
			const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
			try {
				await expect(
					restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
						limits: { maxFileBytes: 10, ...aggregate },
					}),
				).resolves.toEqual({ objectCount: 2, bytes });
				expect(bucket.calls.get).toEqual(selected.map((name) => nb.workspaceFile(name)));
				expect(calls.writeFiles.flat().map(({ path }) => path)).toEqual(
					selected.map((name) => `${MOUNT}/${name}`),
				);
				expect(warning).toHaveBeenCalledOnce();
			} finally {
				warning.mockRestore();
			}
		},
	);

	it.each([
		{ maxFiles: 2, maxTotalBytes: 100, error: 'file count cap (2)' },
		{ maxFiles: 10, maxTotalBytes: 6, error: 'total-byte cap (6)' },
	])('counts overlays once against $error', async ({ error, ...aggregate }) => {
		const { nb } = nbCtx();
		const bucket = new RecordingBucket();
		const { instance, calls } = makeFakeSandbox();
		await bucket.put(nb.workspaceFile('a'), 'stale');
		await bucket.put(nb.workspaceFile('b'), '123');
		await bucket.put(nb.workspaceFile('c'), '45');
		await bucket.put('version/code.py', 'ab');
		const options = {
			limits: { maxFileBytes: 10, ...aggregate },
			overlay: [{ path: 'a', key: 'version/code.py' }],
		};
		await expect(
			restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
				...options,
				requireComplete: true,
			}),
		).rejects.toThrow(error);
		expect(bucket.calls.get).toEqual([]);
		expect(calls.writeFiles).toEqual([]);
		const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			await expect(
				restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, options),
			).resolves.toEqual({ objectCount: 2, bytes: 5 });
			expect(bucket.calls.get).toEqual(['version/code.py', nb.workspaceFile('b')]);
			expect(calls.writeFiles.flat()).toEqual([
				{ path: `${MOUNT}/a`, content: new TextEncoder().encode('ab') },
				{ path: `${MOUNT}/b`, content: new TextEncoder().encode('123') },
			]);
		} finally {
			warning.mockRestore();
		}
	});

	it('strictly restores an overlay without counting its oversized stale draft', async () => {
		const { nb } = nbCtx();
		const bucket = new RecordingBucket();
		const { instance, calls } = makeFakeSandbox();
		await bucket.put(nb.workspaceFile('notebook.py'), 'oversized stale draft');
		await bucket.put(nb.workspaceFile('data'), '123');
		await bucket.put('version/code.py', 'ab');
		await expect(
			restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
				requireComplete: true,
				limits: { maxFileBytes: 3, maxTotalBytes: 5, maxFiles: 2 },
				overlay: [{ path: 'notebook.py', key: 'version/code.py' }],
			}),
		).resolves.toEqual({ objectCount: 2, bytes: 5 });
		expect(bucket.calls.get).toEqual(['version/code.py', nb.workspaceFile('data')]);
		expect(calls.writeFiles.flat()).toEqual([
			{ path: `${MOUNT}/notebook.py`, content: new TextEncoder().encode('ab') },
			{ path: `${MOUNT}/data`, content: new TextEncoder().encode('123') },
		]);
	});

	it.each([
		{ maxFileBytes: 10, maxFiles: 1, maxTotalBytes: 100 },
		{ maxFileBytes: 10, maxFiles: 10, maxTotalBytes: 5 },
		{ maxFileBytes: 2, maxFiles: 10, maxTotalBytes: 100 },
	])('rejects an over-budget overlay before reading any body (%j)', async (limits) => {
		const bucket = new RecordingBucket();
		const { instance, calls } = makeFakeSandbox();
		await bucket.put('version/code.py', 'abc');
		await bucket.put('version/deps.toml', 'def');
		await expect(
			restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				limits,
				overlay: [
					{ path: 'a', key: 'version/code.py' },
					{ path: 'b', key: 'version/deps.toml' },
				],
			}),
		).rejects.toThrow('source overlay exceeds workspace limits');
		expect(bucket.calls.get).toEqual([]);
		expect(calls.writeFiles).toEqual([]);
		expect(calls.exec).toEqual([]);
	});

	it('uses the injected per-file cap for restore and capture', async () => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new RecordingBucket();
		const sandbox = makeFsSandbox();
		const limits = { maxFileBytes: 4, maxTotalBytes: 8, maxFiles: 2 };
		await bucket.put(nb.workspaceFile('data'), '12345');
		await expect(
			restoreWorkspace(sandbox.instance, bucket, nb.workspacePrefix, MOUNT, {
				limits,
				requireComplete: true,
			}),
		).rejects.toThrow('per-file cap (4)');
		await restoreWorkspace(sandbox.instance, bucket, nb.workspacePrefix, MOUNT, {
			limits: { ...limits, maxFileBytes: 5 },
		});
		expect(decode(sandbox.fs.get('data')!)).toBe('12345');
		await bucket.put(nb.workspaceFile('data'), 'stale');
		await captureWorkspace(
			sandbox.instance,
			bucket,
			projectId,
			notebookId,
			MOUNT,
			'workspace',
			undefined,
			undefined,
			{ ...limits, maxFileBytes: 5 },
		);
		expect(await (await bucket.get(nb.workspaceFile('data')))!.text()).toBe('12345');
	});
});

it('routes ordinary workspace files and overlays through a retryable sink after readiness', async () => {
	const { nb } = nbCtx();
	const bucket = new MemoryBucket();
	await bucket.put(nb.workspaceFile('data.txt'), 'workspace');
	await bucket.put(nb.workspaceFile('.marimohub-packed-restore/user-file'), 'ordinary file');
	await bucket.put('source/notebook.py', 'overlay');
	const { instance, calls } = makeFakeSandbox();
	const ready = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const writeFiles = vi
		.fn<SandboxInstance['writeFiles']>()
		.mockRejectedValueOnce(new Error('retry transfer'))
		.mockResolvedValue(undefined);
	const restore = restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, {
		writeFiles,
		overlay: [{ path: 'notebook.py', key: 'source/notebook.py' }],
		waitUntilReady: () => {
			waiting.resolve();
			return ready.promise;
		},
	});
	try {
		await waiting.promise;
		expect(writeFiles).not.toHaveBeenCalled();
	} finally {
		ready.resolve();
	}
	await expect(restore).resolves.toEqual({ objectCount: 3, bytes: 9 + 13 + 7 });
	expect(writeFiles).toHaveBeenCalledTimes(2);
	expect(writeFiles.mock.calls[0]).toEqual(writeFiles.mock.calls[1]);
	expect(
		writeFiles.mock.calls[0][0].map(({ path, content }) => ({
			path,
			content: typeof content === 'string' ? content : decode(content),
		})),
	).toEqual(
		expect.arrayContaining([
			{ path: `${MOUNT}/data.txt`, content: 'workspace' },
			{ path: `${MOUNT}/.marimohub-packed-restore/user-file`, content: 'ordinary file' },
			{ path: `${MOUNT}/notebook.py`, content: 'overlay' },
		]),
	);
	expect(calls.writeFiles).toEqual([]);
});

describe('workspace defaults', () => {
	const defaultFiles = [{ path: 'pyproject.toml', content: new TextEncoder().encode('default') }];

	it.each([false, true])(
		'batches absent defaults with source files and retries them (empty: %s)',
		async (empty) => {
			const bucket = new MemoryBucket();
			const { instance, calls } = makeFakeSandbox();
			if (!empty) await bucket.put('workspace/notebook.py', 'code');
			const head = vi.spyOn(bucket, 'head');
			const writeFiles = vi.fn(instance.writeFiles.bind(instance));
			writeFiles.mockRejectedValueOnce(new Error('stream reset'));
			const stats = await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				defaultFiles,
				writeFiles,
			});
			expect(head).not.toHaveBeenCalled();
			expect(writeFiles).toHaveBeenCalledTimes(2);
			expect(writeFiles.mock.calls[1]).toEqual(writeFiles.mock.calls[0]);
			expect(calls.writeFiles).toHaveLength(1);
			expect(calls.writeFiles[0]).toContainEqual({
				path: `${MOUNT}/pyproject.toml`,
				content: defaultFiles[0].content,
			});
			expect(stats).toEqual({ objectCount: empty ? 1 : 2, bytes: empty ? 7 : 11 });
		},
	);

	it.each(['listing', 'overlay'] as const)(
		'preserves a manifest present in the %s',
		async (source) => {
			const bucket = new MemoryBucket();
			const { instance, calls } = makeFakeSandbox();
			const key = source === 'listing' ? 'workspace/pyproject.toml' : 'versions/pyproject.toml';
			await bucket.put(key, 'original');
			await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				defaultFiles,
				overlay: source === 'overlay' ? [{ path: 'pyproject.toml', key }] : undefined,
			});
			expect(calls.writeFile).toEqual([
				{ path: `${MOUNT}/pyproject.toml`, content: new TextEncoder().encode('original') },
			]);
		},
	);

	it('reserves overlay bytes and suppresses defaults across listing pages', async () => {
		const bucket = new MemoryBucket();
		const { instance, calls } = makeFakeSandbox();
		await bucket.put('version/source', 'xx');
		await bucket.put('workspace/a', 'aaa');
		await bucket.put('workspace/notebook.py', 'stale');
		await bucket.put('workspace/pyproject.toml', 'bb');
		const list = bucket.list.bind(bucket);
		const pages = vi
			.spyOn(bucket, 'list')
			.mockImplementation((options) => list({ ...options, limit: 1 }));
		const get = vi.spyOn(bucket, 'get');
		const options = {
			defaultFiles,
			limits: { maxFiles: 3, maxFileBytes: 10, maxTotalBytes: 4 },
			overlay: [{ path: 'notebook.py', key: 'version/source' }],
		};
		await expect(
			restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				...options,
				requireComplete: true,
			}),
		).rejects.toThrow('total-byte cap');
		expect(pages).toHaveBeenCalledOnce();
		expect(get).not.toHaveBeenCalled();
		expect(calls.writeFile).toEqual([]);
		await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, options);
		expect(get.mock.calls.map(([key]) => key)).toEqual([
			'version/source',
			'workspace/pyproject.toml',
		]);
		expect(calls.writeFile).toEqual([
			{ path: `${MOUNT}/notebook.py`, content: new TextEncoder().encode('xx') },
			{ path: `${MOUNT}/pyproject.toml`, content: new TextEncoder().encode('bb') },
		]);
	});

	it('does not replace a listed file skipped by workspace limits', async () => {
		const bucket = new MemoryBucket();
		const { instance, calls } = makeFakeSandbox();
		await bucket.put('workspace/pyproject.toml', 'oversized');
		await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
			defaultFiles,
			limits: { ...WORKSPACE_LIMITS, maxFileBytes: 1 },
		});
		expect(calls.writeFile).toEqual([]);
	});

	it('does not replace a listed file that disappears before GET', async () => {
		const bucket = new VanishingObjectBucket('workspace/pyproject.toml');
		const { instance, calls } = makeFakeSandbox();
		await bucket.put('workspace/pyproject.toml', 'original');
		await expect(
			restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
				defaultFiles,
				requireComplete: true,
			}),
		).rejects.toThrow('listed object is missing');
		expect(calls.writeFile).toEqual([]);
	});

	it('deduplicates defaults and respects excluded roots', async () => {
		const { instance, calls } = makeFakeSandbox();
		await restoreWorkspace(instance, new MemoryBucket(), 'workspace/', MOUNT, {
			defaultFiles: [
				...defaultFiles,
				...defaultFiles,
				{ path: 'excluded/file', content: new Uint8Array() },
			],
			excludeRelativeRoots: ['excluded'],
		});
		expect(calls.writeFile).toHaveLength(1);
	});

	it.each(['../escape', '/absolute', '.git/hooks/pre-commit'])(
		'rejects unsafe default path %s',
		async (path) => {
			const { instance, calls } = makeFakeSandbox();
			await expect(
				restoreWorkspace(instance, new MemoryBucket(), 'workspace/', MOUNT, {
					defaultFiles: [{ path, content: new Uint8Array() }],
				}),
			).rejects.toThrow('unsafe default path');
			expect(calls.writeFile).toEqual([]);
		},
	);

	it('keeps generated defaults outside source quotas', async () => {
		const { instance, calls } = makeFakeSandbox();
		const bucket = new MemoryBucket();
		await bucket.put('workspace/data', 'x');
		await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
			defaultFiles,
			limits: { maxTotalBytes: 1, maxFileBytes: 1, maxFiles: 1 },
		});
		expect(calls.writeFile).toHaveLength(2);
	});
});

describe('large workspace transfers', () => {
	const part = new Uint8Array(8 * 1024 * 1024);
	it.each(['short', 'long', 'late error', 'storage error'])(
		'aborts multipart and skips mirror cleanup on %s',
		async (failure) => {
			const { projectId, notebookId, nb } = nbCtx();
			const bucket = new MemoryBucket();
			const { instance } = makeFsSandbox({
				files: { large: 'old' },
				sizes: { large: part.length + 1 },
			});
			const key = nb.workspaceFile('large');
			const other = nb.workspaceFile('other');
			await bucket.put(key, 'old');
			await bucket.put(other, 'preserve');
			const abort = vi.fn(),
				complete = vi.fn(),
				closed = vi.fn();
			Object.assign(bucket, {
				multipart: {
					create: async () => ({ uploadId: 'test' }),
					putPart: async () => {
						if (failure === 'storage error') throw new Error('write failed');
						return { etag: 'abc', partNumber: 1 };
					},
					abort: abort.mockResolvedValue(undefined),
					complete,
				},
			});
			instance.readFileStream = async function* () {
				try {
					yield part;
					if (failure !== 'short') yield new Uint8Array(failure === 'long' ? 2 : 1);
					if (failure === 'late error') throw new Error('file changed');
				} finally {
					closed();
				}
			};
			await expect(
				captureWorkspace(instance, bucket, projectId, notebookId, MOUNT, 'workspace'),
			).rejects.toThrow();
			expect(closed).toHaveBeenCalledOnce();
			expect(abort).toHaveBeenCalledWith(key, 'test');
			expect(complete).not.toHaveBeenCalled();
			expect(await (await bucket.get(key))?.text()).toBe('old');
			expect(await (await bucket.get(other))?.text()).toBe('preserve');
		},
	);
	it('rejects a storage writer that reads the declared bytes but skips EOF', async () => {
		const size = part.length * 2;
		const { instance, bucket, nb, stored, capture } = captureFixture({
			files: { large: 'data' },
			sizes: { large: size },
		});
		const old = await bucket.put(nb.workspaceFile('large'), 'old');
		await bucket.put(nb.workspaceFile('other'), 'preserve');
		const closed = vi.fn();
		instance.readFileStream = async function* () {
			try {
				yield part;
				yield part;
				throw new Error('file changed');
			} finally {
				closed();
			}
		};
		Object.assign(bucket, {
			async putStream(_key: string, source: AsyncIterable<Uint8Array>) {
				const reader = source[Symbol.asyncIterator]();
				await reader.next();
				await reader.next();
				return old;
			},
		});
		await expect(capture()).rejects.toThrow('incomplete file transfer');
		expect(closed).toHaveBeenCalledOnce();
		expect(await stored('large')).toBe('old');
		expect(await stored('other')).toBe('preserve');
	});
	it('uses a size-checked buffered GET when the provider cannot stream a default-sized file', async () => {
		const bucket = new MemoryBucket();
		const { instance, calls } = makeFakeSandbox();
		const data = new Uint8Array(part.length + 1);
		data[part.length] = 42;
		await bucket.put('workspace/data', data);
		Object.assign(bucket, { getStream: vi.fn().mockResolvedValue(undefined) });
		let lastByte: number | undefined;
		instance.writeFileStream = async (path, chunks) => {
			expect(path).toBe('/workspace/data');
			for await (const chunk of chunks) lastByte = chunk.at(-1);
		};
		const result = await restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
			requireComplete: true,
		});
		expect(result).toEqual({ objectCount: 1, bytes: data.length });
		expect(calls.writeFiles).toHaveLength(0);
		expect(lastByte).toBe(42);
	});

	it.each(['missing', 'unbounded'] as const)(
		'avoids buffered GETs for %s objects',
		async (reason) => {
			const bucket = new MemoryBucket();
			const { instance } = makeFakeSandbox();
			await bucket.put('workspace/data', new Uint8Array(part.length + 1));
			Object.assign(bucket, { getStream: async () => (reason === 'missing' ? null : undefined) });
			const get = vi.spyOn(bucket, 'get');
			instance.writeFileStream = vi.fn();
			await expect(
				restoreWorkspace(instance, bucket, 'workspace/', MOUNT, {
					requireComplete: true,
					limits:
						reason === 'missing'
							? WORKSPACE_LIMITS
							: { ...WORKSPACE_LIMITS, maxFileBytes: WORKSPACE_FILE_BYTES_CEILING },
				}),
			).rejects.toThrow('unavailable for streaming');
			expect(get).not.toHaveBeenCalled();
		},
	);

	it('cancels storage when the sandbox disappears before reading', async () => {
		const { instance } = makeFakeSandbox();
		const bucket = new MemoryBucket();
		const cancel = vi.fn();
		const object = {
			key: 'workspace/large',
			size: part.length + 1,
			etag: 'x',
			uploaded: new Date(),
		};
		Object.assign(bucket, {
			list: async () => ({ objects: [object], truncated: false }),
			getStream: async () => ({ ...object, body: new ReadableStream({ cancel }) }),
		});
		instance.writeFileStream = async () => {
			throw Object.assign(new Error('terminated'), { retryable: false });
		};
		await expect(restoreWorkspace(instance, bucket, 'workspace/', MOUNT)).rejects.toThrow(
			'terminated',
		);
		expect(cancel).toHaveBeenCalledOnce();
	});
});

it('bounds simultaneous large restores before opening storage streams', async () => {
	const bucket = new MemoryBucket();
	const { instance } = makeFakeSandbox();
	const part = new Uint8Array(8 * 1024 * 1024);
	const object = { key: 'workspace/data', size: part.length * 2, etag: 'v1', uploaded: new Date() };
	let active = 0,
		peak = 0;
	Object.assign(bucket, {
		list: async () => ({ objects: [object], truncated: false }),
		getStream: async () => {
			peak = Math.max(peak, ++active);
			return {
				...object,
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(part);
						controller.enqueue(part);
						controller.close();
					},
				}),
			};
		},
	});
	instance.writeFileStream = async (_path, chunks) => {
		for await (const chunk of chunks) expect(chunk).toBe(part);
		active--;
	};
	const results = await Promise.all(
		Array.from({ length: 8 }, () => restoreWorkspace(instance, bucket, 'workspace/', MOUNT)),
	);
	expect(peak).toBe(4);
	expect(active).toBe(0);
	expect(results.every((result) => result.bytes === object.size)).toBe(true);
});

describe('streamed restore failures', () => {
	const first = new Uint8Array(8 * 1024 * 1024);
	const object = {
		key: 'workspace/data',
		size: first.length + 1,
		etag: 'v1',
		uploaded: new Date(),
	};
	function fixture() {
		const bucket = new MemoryBucket();
		const { instance } = makeFakeSandbox();
		const cancel = vi.fn();
		const getStream = vi.fn(async () => ({
			...object,
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(first);
				},
				cancel,
			}),
		}));
		Object.assign(bucket, {
			list: async () => ({ objects: [object], truncated: false }),
			getStream,
		});
		return {
			instance,
			cancel,
			getStream,
			restore: () => restoreWorkspace(instance, bucket, 'workspace/', MOUNT),
		};
	}
	it.each(['returns', 'throws'])(
		'releases a partially consumed storage stream when the adapter %s',
		async (mode) => {
			const { instance, cancel, getStream, restore } = fixture();
			instance.writeFileStream = async (_path, chunks) => {
				await chunks[Symbol.asyncIterator]().next();
				if (mode === 'throws') throw Object.assign(new Error('disconnected'), { retryable: false });
			};
			await expect(restore()).rejects.toThrow(mode === 'throws' ? 'disconnected' : 'incomplete');
			expect(cancel).toHaveBeenCalledTimes(getStream.mock.calls.length);
		},
	);
	it('retries opening storage but never replays a dispatched stream over a new destination', async () => {
		const { instance, cancel, getStream, restore } = fixture();
		getStream.mockRejectedValueOnce(new Error('transient'));
		const write = vi.fn(async () => {
			throw new Error('destination changed');
		});
		instance.writeFileStream = write;
		await expect(restore()).rejects.toThrow('destination changed');
		expect(getStream).toHaveBeenCalledTimes(2);
		expect(write).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('cancels each attempt when storage disagrees with the listing', async () => {
		const { instance, cancel, getStream, restore } = fixture();
		const open = getStream.getMockImplementation()!;
		getStream.mockImplementation(async () => ({ ...(await open()), size: object.size + 1 }));
		instance.writeFileStream = vi.fn();
		await expect(restore()).rejects.toThrow('size changed');
		expect(instance.writeFileStream).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledTimes(getStream.mock.calls.length);
	});
});

it.each([
	['limit', 6],
	['read', 6],
	['truncated', 7],
	['grown', 5],
] as const)(
	'preserves the stored file when required capture fails (%s)',
	async (failure, listedBytes) => {
		const { projectId, notebookId, nb } = nbCtx();
		const bucket = new MemoryBucket();
		await bucket.put(nb.workspaceFile('extra'), 'old');
		const { instance } = makeFsSandbox({
			files: { extra: 'latest' },
			sizes: { extra: listedBytes },
		});
		if (failure === 'read') instance.readFileBounded = async () => readFileFailure('NOT_FOUND');
		await expect(
			captureWorkspace(
				instance,
				bucket,
				projectId,
				notebookId,
				MOUNT,
				'workspace',
				undefined,
				'notebook.py',
				failure === 'limit' ? { ...WORKSPACE_LIMITS, maxFileBytes: 1 } : WORKSPACE_LIMITS,
				true,
				undefined,
				true,
			),
		).rejects.toThrow(failure === 'limit' ? 'capture limits' : 'read failed');
		expect(await (await bucket.get(nb.workspaceFile('extra')))?.text()).toBe('old');
	},
);

it('captures nine files within two command slots and restores every byte', async () => {
	const files = Object.fromEntries(
		Array.from({ length: 9 }, (_, i) => [`data/${i}`, new Uint8Array(4096).fill(i)]),
	);
	const { instance, fs, bucket, nb, captureRequired } = captureFixture({ files });
	const read = instance.readFileBounded!;
	let active = 0;
	instance.readFileBounded = async (path, options) => {
		if (active >= 2) return readFileFailure();
		active++;
		try {
			return await read(path, options);
		} finally {
			active--;
		}
	};
	const batch = vi.fn<NonNullable<SandboxInstance['readFilesBounded']>>(async (paths, options) =>
		Promise.all(paths.map((path) => read(path, options))),
	);
	instance.readFilesBounded = batch;
	await captureRequired();
	const fresh = makeFsSandbox();
	await restoreWorkspace(fresh.instance, bucket, nb.workspacePrefix, MOUNT, {
		requireComplete: true,
	});
	expect(fresh.fs).toEqual(fs);
	expect(batch).toHaveBeenCalledOnce();
	expect(active).toBe(0);
});

it('rejects a short read batch before publication and preserves stale objects', async () => {
	const { instance, bucket, nb, captureRequired } = captureFixture({ files: { a: 'a', b: 'b' } });
	await bucket.put(nb.workspaceFile('old'), 'saved');
	instance.readFilesBounded = async () => [{ success: true, content: 'a' }];
	await expect(captureRequired()).rejects.toThrow('read failed');
	expect(await bucket.head(nb.workspaceFile('a'))).toBeNull();
	expect(await bucket.head(nb.workspaceFile('old'))).toBeTruthy();
});

it('retries transient read admission but stops scheduling after a permanent failure', async () => {
	const { instance, bucket, nb, captureRequired } = captureFixture({
		files: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`item-${i}`, 'x'])),
	});
	const read = vi
		.fn<NonNullable<SandboxInstance['readFilesBounded']>>()
		.mockImplementationOnce(async (paths) =>
			paths.map(() => ({
				success: false,
				content: '',
				error: { code: 'READ_FAILED', reason: 'transport_error' },
			})),
		)
		.mockImplementation(async () => []);
	instance.readFilesBounded = read;
	await bucket.put(nb.workspaceFile('old'), 'kept');
	await expect(captureRequired()).rejects.toMatchObject({
		details: { workspace_phase: 'read', workspace_reason: 'incomplete_batch', workspace_files: 0 },
	});
	expect(read).toHaveBeenCalledTimes(2);
	expect(await bucket.head(nb.workspaceFile('old'))).toBeTruthy();
});

it.each([
	['io_error', 'io_error'],
	['private diagnostic', 'other'],
])('limits required read diagnostics to known reasons (%s)', async (reason, expected) => {
	const { instance, captureRequired } = captureFixture({ files: { a: 'a' } });
	instance.readFileBounded = async () => ({
		success: false,
		content: '',
		error: { code: 'READ_FAILED', reason },
	});
	await expect(captureRequired()).rejects.toMatchObject({
		details: { workspace_phase: 'read', workspace_reason: expected },
	});
});

it('skips identical paginated captures after a fresh restore and only uploads changed files', async () => {
	const files = new Map(
		Array.from({ length: 1005 }, (_, i) => [`nested/file-${i}`, Uint8Array.of(i % 256, 0, 255)]),
	);
	files.set('empty', new Uint8Array());
	const { projectId, notebookId, nb } = nbCtx();
	const bucket = new MemoryBucket();
	const capture = (sandbox: SandboxInstance) =>
		captureWorkspace(
			sandbox,
			bucket,
			projectId,
			notebookId,
			MOUNT,
			'workspace',
			undefined,
			undefined,
			{ ...WORKSPACE_LIMITS, maxFiles: 2000 },
			true,
			undefined,
			true,
		);
	const initial = makeFsSandbox({ files });
	await capture(initial.instance);
	const fresh = makeFsSandbox();
	await restoreWorkspace(fresh.instance, bucket, nb.workspacePrefix, MOUNT, {
		limits: { ...WORKSPACE_LIMITS, maxFiles: 2000 },
		requireComplete: true,
	});
	expect(fresh.fs).toEqual(files);
	const writes = vi.spyOn(bucket, 'put');
	await capture(fresh.instance);
	expect(writes).not.toHaveBeenCalled();
	fresh.fs.set('nested/file-2', Uint8Array.of(0, 0, 255));
	fresh.fs.set('new', fresh.fs.get('empty')!);
	fresh.fs.delete('empty');
	await capture(fresh.instance);
	expect(
		writes.mock.calls
			.map(([k]) => k)
			.filter((k) => k.startsWith(nb.workspacePrefix))
			.sort(),
	).toEqual([nb.workspaceFile('nested/file-2'), nb.workspaceFile('new')]);
	expect(await bucket.head(nb.workspaceFile('empty'))).toBeNull();
	const reopened = makeFsSandbox();
	await restoreWorkspace(reopened.instance, bucket, nb.workspacePrefix, MOUNT, {
		limits: { ...WORKSPACE_LIMITS, maxFiles: 2000 },
		requireComplete: true,
	});
	expect(reopened.fs).toEqual(fresh.fs);
});

it('does not mirror deletions after a partial best-effort read', async () => {
	const { bucket, instance, nb, capture } = captureFixture({ files: { a: 'a' } });
	await bucket.put(nb.workspaceFile('keep'), 'saved');
	instance.readFileBounded = async () => readFileFailure();
	await capture();
	expect(await bucket.head(nb.workspaceFile('keep'))).not.toBeNull();
});

it('retries a failed batch transport with the same paths before publishing', async () => {
	const { instance, captureRequired, stored } = captureFixture({ files: { a: 'aa', b: 'bb' } });
	const batch = vi
		.fn<NonNullable<SandboxInstance['readFilesBounded']>>()
		.mockImplementationOnce(async (paths) =>
			paths.map(() => ({
				success: false,
				content: '',
				error: { code: 'READ_FAILED', reason: 'transport_error' },
			})),
		)
		.mockImplementation(async (paths, options) =>
			Promise.all(paths.map((path) => instance.readFileBounded!(path, options))),
		);
	instance.readFilesBounded = batch;
	await captureRequired();
	expect(batch).toHaveBeenCalledTimes(2);
	expect(batch.mock.calls[0]).toEqual(batch.mock.calls[1]);
	expect(await stored('a')).toBe('aa');
	expect(await stored('b')).toBe('bb');
});

it.each(['missing cursor', 'repeated cursor', 'wrong prefix'])(
	'refuses an unsafe workspace page (%s) before transfer or cleanup',
	async (failure) => {
		const { bucket, nb, instance, captureRequired } = captureFixture({ files: { a: 'new' } });
		const other = await bucket.put('unrelated/file', 'private');
		const saved = await bucket.put(nb.workspaceFile('old'), 'saved');
		const list = vi.spyOn(bucket, 'list');
		for (let i = 0; i < 2; i++)
			list.mockResolvedValueOnce({
				objects: failure === 'wrong prefix' ? [other] : [saved],
				truncated: failure !== 'wrong prefix',
				cursor: failure === 'repeated cursor' ? 'same' : undefined,
				delimitedPrefixes: [],
			});
		await expect(captureRequired()).rejects.toThrow('Invalid workspace listing');
		list.mockRestore();
		const write = vi.spyOn(instance, 'writeFiles');
		vi.spyOn(bucket, 'list').mockResolvedValueOnce({
			objects: [other],
			truncated: false,
			delimitedPrefixes: [],
		});
		await expect(
			restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT, { requireComplete: true }),
		).rejects.toThrow('Invalid workspace listing');
		expect(write).not.toHaveBeenCalled();
		expect(await bucket.head(other.key)).toEqual(other);
		expect(await bucket.head(saved.key)).toEqual(saved);
		expect(await bucket.head(nb.workspaceFile('a'))).toBeNull();
	},
);

it('serializes concurrent captures through cleanup and releases the lease after a failed save', async () => {
	const { projectId, notebookId, nb } = nbCtx();
	const bucket = new MemoryBucket();
	const { service } = makeWorkspaceService(bucket);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const first = makeFsSandbox({ files: { a: 'old' } }).instance;
	const second = makeFsSandbox({ files: { a: 'new' } }).instance;
	const read = vi.spyOn(second, 'readFileBounded');
	first.readFileBounded = async () => {
		started.resolve();
		await release.promise;
		throw Object.assign(new Error('interrupted'), { retryable: false });
	};
	const save = (sandbox: SandboxInstance) =>
		withWorkspaceCaptureLease(service, projectId, notebookId, undefined, (progress) =>
			captureWorkspace(
				sandbox,
				bucket,
				projectId,
				notebookId,
				MOUNT,
				'workspace',
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				true,
				undefined,
				progress,
			),
		);
	const failure = expect(save(first)).rejects.toThrow('interrupted');
	await started.promise;
	const next = save(second);
	await Promise.resolve();
	expect(read).not.toHaveBeenCalled();
	release.resolve();
	await Promise.all([failure, next]);
	expect(await (await bucket.get(nb.workspaceFile('a')))!.text()).toBe('new');
	expect(await (await bucket.get(nb.workspaceMutationClaim))!.json()).toMatchObject({
		holder: null,
	});
});

it('preserves the last copy and skips cleanup on a short best-effort read', async () => {
	const { instance, bucket, nb, capture, stored } = captureFixture({ files: { data: 'abcdef' } });
	await bucket.put(nb.workspaceFile('data'), 'previous');
	await bucket.put(nb.workspaceFile('other'), 'keep');
	instance.readFileBounded = async () => ({ success: true, content: 'abc' });
	await capture();
	expect(await stored('data')).toBe('previous');
	expect(await stored('other')).toBe('keep');
});

it.each(['repeated key', 'unexpected cursor', 'collapsed prefix'])(
	'rejects an ambiguous storage inventory before restoring or deleting files (%s)',
	async (failure) => {
		const { bucket, nb, instance, captureRequired } = captureFixture();
		const saved = await bucket.put(nb.workspaceFile('old'), 'saved');
		vi.spyOn(bucket, 'list').mockImplementation(async (options) => {
			const more = failure === 'repeated key' && !options?.cursor;
			return {
				objects: [saved],
				truncated: more,
				cursor: more || failure === 'unexpected cursor' ? 'next' : undefined,
				delimitedPrefixes: failure === 'collapsed prefix' ? [`${nb.workspacePrefix}dir/`] : [],
			};
		});
		const write = vi.spyOn(instance, 'writeFiles');
		await expect(restoreWorkspace(instance, bucket, nb.workspacePrefix, MOUNT)).rejects.toThrow(
			'Invalid workspace listing',
		);
		expect(write).not.toHaveBeenCalled();
		await expect(captureRequired()).rejects.toThrow('Invalid workspace listing');
		expect(await bucket.head(saved.key)).toEqual(saved);
	},
);

it('does not reconcile deletions when one sandbox path is both a file and a directory', async () => {
	const { bucket, nb, instance, captureRequired } = captureFixture({ files: { data: 'abc' } });
	const saved = await bucket.put(nb.workspaceFile('old'), 'saved');
	const listed = await instance.listFiles(MOUNT);
	if (!listed.success) throw new Error('Listing failed');
	const file = listed.files[0];
	vi.spyOn(instance, 'listFiles').mockResolvedValue({
		success: true,
		files: [file, { ...file, type: 'directory', size: 0 }],
	});
	await expect(captureRequired()).rejects.toThrow('Invalid workspace listing');
	expect(await bucket.head(saved.key)).toEqual(saved);
	expect(await bucket.head(nb.workspaceFile('data'))).toBeNull();
});
