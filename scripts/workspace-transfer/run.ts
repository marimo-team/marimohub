import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { LocalCompute } from '../../packages/compute-local/src/index';
import { UserId } from '../../packages/core/src/ids';
import { paths } from '../../packages/core/src/paths';
import { createServices } from '../../packages/core/src/services/index';
import {
	captureWorkspace,
	restoreWorkspace,
	WorkspaceCaptureError,
} from '../../packages/core/src/services/runtime/sandboxFiles';
import { startFixture } from '../../packages/storage-s3/testing/fixture';
import { makeSandbox } from './sandbox';

const { values, positionals } = parseArgs({
	options: {
		live: { type: 'boolean' },
		rustfs: { type: 'boolean' },
		direct: { type: 'boolean' },
		controller: { type: 'boolean' },
		'drop-put': { type: 'boolean' },
	},
	allowPositionals: true,
});
const [scenario = 'smoke'] = positionals;
assert(!(values.live && values.rustfs));
assert(!(values.direct && values.controller));
const dropPut = values['drop-put'] ?? false;
assert(
	!dropPut || (values.direct && !values.live && ['smoke', 'large'].includes(scenario)),
	'--drop-put requires local smoke or large with --direct',
);
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const MiB = 1024 ** 2;
const cases = { smoke: [4, 8 * MiB + 1], large: [4, 225 * MiB], many: [13500, 4096] };
assert(positionals.length <= 1 && (scenario === 'full' || Object.hasOwn(cases, scenario)));
const seed = 42;
const mount = '/workspace';
const limits = { maxFiles: 14000, maxFileBytes: 256 * MiB, maxTotalBytes: 1024 * MiB };

async function sample(name: keyof typeof cases, direct: boolean) {
	const [count, size] = cases[name];
	const bytes = count * size;
	const phases: Record<string, unknown> = {};
	const calls: Record<string, number> = {};
	const result: Record<string, unknown> = {
		revision,
		provider: values.live ? 'external' : values.rustfs ? 'rustfs' : 'minio',
		name,
		direct,
		dropPut,
		count,
		size,
		bytes,
		seed,
		phases,
	};
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'transfer-')));
	const compute = new LocalCompute({ root });
	const fixture = await startFixture(values.live ?? false, values.rustfs).catch(() => null);
	let phase = 'start';
	try {
		assert(fixture);
		phase = 'setup';
		const bucket = fixture.storage(direct);
		const { catalog, projects, notebooks } = createServices(bucket);
		const actor = UserId.parse('synthetic');
		await catalog.initialize(actor);
		const { id: pid } = await projects.createProject({ name: 'Transfer', description: '' }, actor);
		const { id: nid } = await notebooks.createNotebook(
			pid,
			{ title: 'Transfer', description: '', code: '# fixture' },
			actor,
		);
		const nb = paths.project(pid).notebook(nid);
		const { ca, counters } = fixture;
		const fresh = () => makeSandbox(compute, ca, calls, dropPut);
		let sandbox = fresh();
		function files(action: 'generate' | 'verify' | 'change') {
			return execFileSync(
				'python3',
				[
					'-I',
					join(import.meta.dirname, 'files.py'),
					action,
					sandbox.resolveProcessPath!(mount),
					String(count),
					String(size),
					String(seed),
				],
				{
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'ignore'],
					env: { PATH: process.env.PATH },
				},
			).trim();
		}
		function counts() {
			return { ...counters(), ...calls };
		}
		async function time(label: string, operation: () => Promise<unknown>, transfer = true) {
			phase = label;
			const before = counts();
			const ops: Record<string, number> = {};
			const start = performance.now();
			let success = false;
			try {
				await operation();
				success = true;
			} finally {
				const ms = performance.now() - start;
				for (const [key, n] of Object.entries(counts())) {
					const delta = n - (before[key] ?? 0);
					if (delta) ops[key] = delta;
				}
				phases[label] = {
					success,
					ms: +ms.toFixed(2),
					logicalMiBps: success && transfer ? +((bytes * 1000) / ms / MiB).toFixed(2) : undefined,
					ops,
				};
			}
			return ops;
		}
		const stop = () =>
			captureWorkspace(
				sandbox,
				bucket,
				pid,
				nid,
				mount,
				'workspace',
				undefined,
				undefined,
				limits,
				true,
				undefined,
				true,
			);
		async function roundTrip(label: 'first' | 'changed', manifest: string) {
			const stopped = await time(`${label}Stop`, stop);
			if (name !== 'many' && (direct || label === 'first')) {
				const uploads = label === 'first' ? count : 3;
				assert.equal(stopped[direct ? 'signedPut' : 'controllerRead'], uploads);
				if (dropPut) {
					assert.equal(stopped.droppedPut, uploads);
					assert.equal(stopped.AbortMultipartUpload, uploads);
					assert.equal(stopped.controllerRead, uploads);
					assert.equal(stopped.CreateMultipartUpload, 2 * uploads);
					assert.equal(stopped.CompleteMultipartUpload, uploads);
				}
			}
			await sandbox.destroy();
			sandbox = fresh();
			assert(!existsSync(sandbox.resolveProcessPath!(mount)));
			const reopened = await time(`${label}Reopen`, () =>
				restoreWorkspace(sandbox, bucket, nb.workspacePrefix, mount, {
					limits,
					requireComplete: true,
				}),
			);
			await time(`${label}Verify`, async () => assert.equal(files('verify'), manifest));
			if (name !== 'many') assert.equal(reopened[direct ? 'signedGet' : 'controllerWrite'], count);
		}
		phase = 'generate';
		const original = files('generate');
		result.manifest = original;
		await roundTrip('first', original);
		const ops = await time('unchangedStop', stop);
		assert(!ops.PutObject && !ops.CreateMultipartUpload && !ops.signedPut);
		phase = 'change';
		const changed = files('change');
		assert.notEqual(original, changed);
		result.changedManifest = changed;
		await roundTrip('changed', changed);
		await time('tombstone', () => notebooks.deleteNotebook(pid, nid, actor), false);
		assert.equal((await notebooks.listNotebooks(pid)).length, 0);
		assert(await bucket.head(nb.meta));
		await time('purge', () => notebooks.hardDeleteNotebook(pid, nid), false);
		const remaining = await bucket.list({ prefix: `${nb.base}/` });
		assert(!remaining.truncated && remaining.objects.length === 0);
		result.notebookObjects = 0;
	} catch (error) {
		result.error = { phase, ...(error instanceof WorkspaceCaptureError && error.details) };
		process.exitCode = 1;
	}
	try {
		if (fixture) {
			const inventory = await fixture.stats();
			result.inventory = inventory;
			assert.equal(inventory.multipartUploads, 0);
		}
	} catch {
		result.inventoryFailed = true;
		process.exitCode = 1;
	}
	const closed = await Promise.allSettled([
		compute[Symbol.asyncDispose]().finally(() => rmSync(root, { recursive: true, force: true })),
		fixture?.close(),
	]);
	const cleanup = fixture !== null && closed.every((status) => status.status === 'fulfilled');
	console.log(JSON.stringify({ ...result, calls, cleanup }));
	if (!cleanup) process.exitCode = 1;
	return cleanup;
}

for (const name of Object.keys(cases) as (keyof typeof cases)[]) {
	if (scenario !== name && !(scenario === 'full' && name !== 'smoke')) continue;
	const modes = values.controller
		? [false]
		: values.direct || name === 'many'
			? [true]
			: [true, false];
	for (const direct of modes) {
		if (!(await sample(name, direct)) || (values.live && process.exitCode)) break;
	}
	if (process.exitCode) break;
}
