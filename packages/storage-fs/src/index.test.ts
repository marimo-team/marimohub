import { metadataCompositionContract } from '@marimo-hub/core/testing/metadata-contract';
import { bucketStorage } from '@marimo-hub/core/ports/metadata';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, afterAll, vi } from 'vitest';
import { createNotebookId, createProjectId } from '@marimo-hub/core/ids';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import { makeWorkspaceService } from '@marimo-hub/core/testing/workspace-fixtures';
import { bucketContract } from '@marimo-hub/core/testing/contract';
import { FsStorage } from './index';

vi.mock('node:fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof fsp>();
	return { ...actual, open: vi.fn(actual.open), utimes: vi.fn(actual.utimes) };
});

const tmpRoots: string[] = [];
afterAll(() => {
	for (const root of tmpRoots) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
	const root = mkdtempSync(path.join(os.tmpdir(), 'marimohub-fs-'));
	tmpRoots.push(root);
	return root;
}

function makeEscapingSymlink() {
	const parent = makeRoot();
	const root = path.join(parent, 'store');
	const external = path.join(parent, 'external');
	mkdirSync(external);
	const bucket = new FsStorage({ root });
	// O_NOFOLLOW only protects the final path component.
	symlinkSync(external, path.join(root, 'proj'));
	return { bucket, external };
}

bucketContract('FsStorage', () => new FsStorage({ root: makeRoot() }));
metadataCompositionContract('filesystem bucket', async () =>
	bucketStorage(new FsStorage({ root: makeRoot() })),
);

describe('FsStorage', () => {
	it('reads a complete version when an existing key is replaced during get', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		await bucket.put('head.json', 'first');
		const open = vi.mocked(fsp.open);
		const openFile = open.getMockImplementation()!;
		open.mockImplementationOnce(async (...args) => {
			const handle = await openFile(...args);
			await bucket.put('head.json', 'second');
			return handle;
		});

		const object = await bucket.get('head.json');
		expect(['first', 'second']).toContain(await object?.text());
	});

	it('reads metadata and validates conditional writes without reading the existing body', async () => {
		const root = makeRoot();
		const bucket = new FsStorage({ root });
		const original = await bucket.put('large.bin', new Uint8Array(1024 * 1024).fill(7));
		const handle = await fsp.open(path.join(root, 'large.bin'));
		const readFile = vi.spyOn(Object.getPrototypeOf(handle), 'readFile').mockImplementation(() => {
			throw new Error('Metadata must not buffer the whole object');
		});
		await handle.close();
		try {
			expect(await bucket.head('large.bin')).toMatchObject({
				etag: original.etag,
				size: original.size,
			});
			expect((await bucket.list()).objects).toEqual([await bucket.head('large.bin')]);
			expect(await bucket.get('large.bin', { ifNoneMatch: original.etag })).toEqual({
				key: 'large.bin',
				etag: original.etag,
				notModified: true,
			});
			await expect(
				bucket.put('large.bin', 'replacement', { onlyIfEtagMatches: original.etag }),
			).resolves.toMatchObject({ size: 11 });
			expect(readFile).not.toHaveBeenCalled();
		} finally {
			readFile.mockRestore();
		}
		expect(await (await bucket.get('large.bin'))!.text()).toBe('replacement');
	});

	it('streams atomically and preserves the destination on source or size failure', async () => {
		const root = makeRoot();
		const bucket = new FsStorage({ root });
		await bucket.put('data', 'old');
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array([1, 2]);
					expect(await (await bucket.get('data'))!.text()).toBe('old');
					throw new Error('source failed');
				})(),
				3,
			),
		).rejects.toThrow('source failed');
		expect(await (await bucket.get('data'))!.text()).toBe('old');
		expect(await fsp.readdir(path.join(root, '.tmp'))).toEqual([]);
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array([1]);
				})(),
				2,
			),
		).rejects.toThrow('declared size');
		expect(await (await bucket.get('data'))!.text()).toBe('old');
		expect(await fsp.readdir(path.join(root, '.tmp'))).toEqual([]);
		await expect(
			bucket.putStream(
				'data',
				(async function* () {
					yield new Uint8Array([1, 2, 3]);
				})(),
				2,
			),
		).rejects.toThrow('Stream exceeds declared size');
		expect(await (await bucket.get('data'))!.text()).toBe('old');
		expect(await fsp.readdir(path.join(root, '.tmp'))).toEqual([]);
		const result = await bucket.putStream(
			'data',
			(async function* () {
				yield new Uint8Array([1, 2]);
				yield new Uint8Array([3]);
			})(),
			3,
		);
		expect(result.size).toBe(3);
		expect(new Uint8Array(await (await bucket.get('data'))!.bytes())).toEqual(
			new Uint8Array([1, 2, 3]),
		);
	});

	it('stores parent and nested app-link records independently and lists all index depths', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		const registry = '_system/deep-links/';
		const index = 'projects/project/notebooks/notebook/deep-links/';
		const slugs = ['team', 'team/overview', 'team/overview/details'];
		for (const slug of slugs) {
			await bucket.put(`${index}${slug}.json`, '', { onlyIfNotExists: true });
			await bucket.put(`${registry}${slug}.json`, JSON.stringify({ slug }), {
				onlyIfNotExists: true,
			});
		}
		const keys: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix: index, limit: 1, cursor });
			keys.push(...page.objects.map((object) => object.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		expect(keys.map((key) => key.slice(index.length).replace(/\.json$/, ''))).toEqual(slugs);
		const childKey = `${registry}team/overview.json`;
		const child = (await bucket.get(childKey))!;
		await bucket.put(childKey, JSON.stringify({ released: true }), {
			onlyIfEtagMatches: child.etag,
		});
		await expect(
			bucket.put(childKey, 'stale', { onlyIfEtagMatches: child.etag }),
		).rejects.toBeInstanceOf(PreconditionFailedError);
		for (const slug of ['team', 'team/overview/details']) {
			expect(await (await bucket.get(`${registry}${slug}.json`))!.json()).toEqual({ slug });
		}
		await bucket.delete(keys);
		expect((await bucket.list({ prefix: index })).objects).toEqual([]);
		expect((await bucket.list({ prefix: registry })).objects).toHaveLength(3);
	});

	it('round-trips empty workspace directories through portable marker objects', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		const projectId = createProjectId();
		const notebookId = createNotebookId();
		const { service } = makeWorkspaceService(bucket);

		await service.createDirectory(projectId, notebookId, 'empty/nested');

		expect(await service.stat(projectId, notebookId, 'empty/nested')).toMatchObject({
			path: 'empty/nested',
			kind: 'directory',
		});
		expect((await service.list(projectId, notebookId, 'empty/nested')).items).toEqual([]);
	});

	describe('key validation / path traversal', () => {
		const badKeys = [
			'',
			'.',
			'..',
			'../escape',
			'a/../../escape',
			'a/..',
			'a/./b',
			'/etc/passwd',
			'a\0b',
			'a\\b',
			'a//b',
			'.tmp/x',
		];

		it.each(badKeys)('rejects %j on every operation', async (key) => {
			const bucket = new FsStorage({ root: makeRoot() });
			await expect(bucket.get(key)).rejects.toThrow(/Invalid bucket key|non-empty/);
			await expect(bucket.head(key)).rejects.toThrow(/Invalid bucket key|non-empty/);
			await expect(bucket.put(key, 'x')).rejects.toThrow(/Invalid bucket key|non-empty/);
			await expect(bucket.delete(key)).rejects.toThrow(/Invalid bucket key|non-empty/);
		});

		it('never touches files outside the root', async () => {
			const parent = makeRoot();
			const root = path.join(parent, 'store');
			const sentinel = path.join(parent, 'sentinel.txt');
			writeFileSync(sentinel, 'untouched');

			const bucket = new FsStorage({ root });
			await expect(bucket.put('../sentinel.txt', 'clobbered')).rejects.toThrow();
			await expect(bucket.get('../sentinel.txt')).rejects.toThrow();
			await expect(bucket.delete('../sentinel.txt')).rejects.toThrow();
			expect(readFileSync(sentinel, 'utf8')).toBe('untouched');
		});
	});

	describe('symlinks', () => {
		it('does not read or list through a symlink pointing outside the root', async () => {
			const parent = makeRoot();
			const root = path.join(parent, 'store');
			const secret = path.join(parent, 'secret.txt');
			writeFileSync(secret, 'secret');

			const bucket = new FsStorage({ root });
			symlinkSync(secret, path.join(root, 'link'));

			expect(await bucket.get('link')).toBeNull();
			expect(await bucket.head('link')).toBeNull();
			const listed = await bucket.list();
			expect(listed.objects.map((o) => o.key)).toEqual([]);
		});

		it('put replaces a symlink instead of writing through it', async () => {
			const parent = makeRoot();
			const root = path.join(parent, 'store');
			const target = path.join(parent, 'target.txt');
			writeFileSync(target, 'original');

			const bucket = new FsStorage({ root });
			symlinkSync(target, path.join(root, 'link'));

			await bucket.put('link', 'replaced');
			expect(readFileSync(target, 'utf8')).toBe('original');
			expect(await (await bucket.get('link'))!.text()).toBe('replaced');
		});
	});

	describe('etag stability across instances', () => {
		it('etags survive a new instance on the same root and support CAS', async () => {
			const root = makeRoot();
			const a = new FsStorage({ root });
			const put = await a.put('proj/n.json', '{"v":1}');

			const b = new FsStorage({ root });
			const head = await b.head('proj/n.json');
			expect(head!.etag).toBe(put.etag);

			const updated = await b.put('proj/n.json', '{"v":2}', { onlyIfEtagMatches: put.etag });
			expect(updated.etag).not.toBe(put.etag);
			await expect(
				b.put('proj/n.json', '{"v":3}', { onlyIfEtagMatches: put.etag }),
			).rejects.toBeInstanceOf(PreconditionFailedError);
		});

		it.each(['plain', 'conditional'] as const)(
			'advances mtime past the replaced version so %s same-size writes never repeat an etag',
			async (mode) => {
				const root = makeRoot();
				const bucket = new FsStorage({ root });
				const file = path.join(root, 'catalog.json');
				await bucket.put('catalog.json', '{"v":1}');
				// Pin the previous mtime ahead of the wall clock; later writes must still exceed it.
				const tick = Math.floor(Date.now() / 1000) + 3600;
				await fsp.utimes(file, tick, tick);
				const first = (await bucket.head('catalog.json'))!.etag;
				const mtimes = [(await fsp.stat(file, { bigint: true })).mtimeNs];
				const etags = [first];
				for (const value of ['{"v":2}', '{"v":3}']) {
					const written = await bucket.put(
						'catalog.json',
						value,
						mode === 'conditional' ? { onlyIfEtagMatches: etags.at(-1) } : undefined,
					);
					etags.push(written.etag);
					expect((await bucket.head('catalog.json'))!.etag).toBe(written.etag);
					mtimes.push((await fsp.stat(file, { bigint: true })).mtimeNs);
				}
				expect(new Set(etags).size).toBe(3);
				expect(mtimes[1]).toBeGreaterThan(mtimes[0]);
				expect(mtimes[2]).toBeGreaterThan(mtimes[1]);
				await expect(
					bucket.put('catalog.json', '{"v":4}', { onlyIfEtagMatches: first }),
				).rejects.toBeInstanceOf(PreconditionFailedError);
				expect(await (await bucket.get('catalog.json'))!.text()).toBe('{"v":3}');
			},
		);

		it('stamps a recreated key past the deleted version so its old etag cannot match', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			const file = path.join(root, 'catalog.json');
			const ahead = Date.now() + 3_600_000;
			const now = vi.spyOn(performance, 'now').mockReturnValue(ahead - performance.timeOrigin);
			try {
				const original = await bucket.put('catalog.json', '{"v":1}');
				const originalMtime = (await fsp.stat(file, { bigint: true })).mtimeNs;
				// Explicit stamp even with no previous version: the kernel clock is an hour behind.
				expect(originalMtime).toBeGreaterThanOrEqual(BigInt(ahead - 1) * 1_000_000n);
				await bucket.delete('catalog.json');
				const recreated = await bucket.put('catalog.json', '{"v":1}');
				expect((await fsp.stat(file, { bigint: true })).mtimeNs).toBeGreaterThan(originalMtime);
				expect(recreated.etag).not.toBe(original.etag);
				await expect(
					bucket.put('catalog.json', '{"v":2}', { onlyIfEtagMatches: original.etag }),
				).rejects.toBeInstanceOf(PreconditionFailedError);
				await bucket.delete('catalog.json');
				const created = await bucket.put('catalog.json', '{"v":1}', { onlyIfNotExists: true });
				expect(created.etag).not.toBe(recreated.etag);
			} finally {
				now.mockRestore();
			}
		});

		it('retries when utimes leaves the staged mtime behind the replaced version', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			const file = path.join(root, 'catalog.json');
			await bucket.put('catalog.json', '{"v":1}');
			const tick = Math.floor(Date.now() / 1000) + 7200;
			await fsp.utimes(file, tick, tick);
			const previous = await bucket.head('catalog.json');
			const previousMtime = (await fsp.stat(file, { bigint: true })).mtimeNs;
			const utimes = vi.mocked(fsp.utimes);
			utimes.mockClear();
			utimes.mockImplementationOnce(async () => {});
			const written = await bucket.put('catalog.json', '{"v":2}');
			expect(utimes.mock.calls.length).toBeGreaterThanOrEqual(2);
			const mtime = (await fsp.stat(file, { bigint: true })).mtimeNs;
			expect(mtime).toBeGreaterThan(previousMtime);
			expect(written.etag).not.toBe(previous!.etag);
			expect((await bucket.head('catalog.json'))!.etag).toBe(written.etag);
		});

		it('refuses to publish when the filesystem never advances the staged mtime', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			const file = path.join(root, 'catalog.json');
			await bucket.put('catalog.json', '{"v":1}');
			const tick = Math.floor(Date.now() / 1000) + 10_800;
			await fsp.utimes(file, tick, tick);
			const utimes = vi.mocked(fsp.utimes);
			utimes.mockImplementation(async () => {});
			try {
				await expect(bucket.put('catalog.json', '{"v":2}')).rejects.toThrow(/could not advance/);
			} finally {
				utimes.mockReset();
			}
			expect(await (await bucket.get('catalog.json'))!.text()).toBe('{"v":1}');
			expect(await fsp.readdir(path.join(root, '.tmp'))).toEqual([]);
		});

		it('CAS race across two instances in one process has exactly one winner', async () => {
			const root = makeRoot();
			const a = new FsStorage({ root });
			const b = new FsStorage({ root });
			const seed = await a.put('shared.json', '0');

			const results = await Promise.allSettled(
				Array.from({ length: 10 }, (_, i) =>
					(i % 2 === 0 ? a : b).put('shared.json', String(i + 1), {
						onlyIfEtagMatches: seed.etag,
					}),
				),
			);
			expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
			for (const r of results) {
				if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(PreconditionFailedError);
			}
		});

		it('onlyIfEtagMatches with an empty etag never writes unconditionally', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			await bucket.put('guarded.json', 'original');
			await expect(
				bucket.put('guarded.json', 'clobbered', { onlyIfEtagMatches: '' }),
			).rejects.toBeInstanceOf(PreconditionFailedError);
			expect(await (await bucket.get('guarded.json'))!.text()).toBe('original');
		});

		it('onlyIfNotExists loses across two instances sharing a root', async () => {
			const root = makeRoot();
			const a = new FsStorage({ root });
			const b = new FsStorage({ root });

			await a.put('once.txt', 'first', { onlyIfNotExists: true });
			await expect(b.put('once.txt', 'second', { onlyIfNotExists: true })).rejects.toBeInstanceOf(
				PreconditionFailedError,
			);
			expect(await (await a.get('once.txt'))!.text()).toBe('first');
		});
	});

	describe('list semantics', () => {
		async function seeded(): Promise<FsStorage> {
			const bucket = new FsStorage({ root: makeRoot() });
			await bucket.put('a/1.json', '{}');
			await bucket.put('a/2.json', '{}');
			await bucket.put('a/sub/3.json', '{}');
			await bucket.put('b/4.json', '{}');
			return bucket;
		}

		it('lists all objects sorted without options', async () => {
			const result = await (await seeded()).list();
			expect(result.objects.map((o) => o.key)).toEqual([
				'a/1.json',
				'a/2.json',
				'a/sub/3.json',
				'b/4.json',
			]);
		});

		it('merges directories and files in UTF-8 key order across page boundaries', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			const keys = ['a.json', 'a/1', 'a/2', 'a0', 'a', 'a😀/x'];
			for (const key of keys) await bucket.put(key, 'x');
			let cursor: string | undefined;
			const seen: string[] = [];
			do {
				const page = await bucket.list({ prefix: 'a', limit: 2, cursor });
				seen.push(...page.objects.map((object) => object.key));
				cursor = page.cursor;
			} while (cursor);
			expect(seen).toEqual(keys);
		});

		it('never descends through a prefix naming a symlink or a parent path', async () => {
			const { bucket, external } = makeEscapingSymlink();
			writeFileSync(path.join(external, 'secret'), 'secret');
			for (const prefix of ['proj/', '../external/']) {
				expect((await bucket.list({ prefix, delimiter: '/' })).objects).toEqual([]);
			}
		});

		it('uses delimiter to group prefixes', async () => {
			const result = await (await seeded()).list({ prefix: 'a/', delimiter: '/' });
			expect(result.objects.map((o) => o.key)).toEqual(['a/1.json', 'a/2.json']);
			expect(result.delimitedPrefixes).toEqual(['a/sub/']);
		});

		it('prefix matches on string, not directory, boundaries', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			await bucket.put('p/1', 'a');
			await bucket.put('projects/x', 'b');
			const result = await bucket.list({ prefix: 'p' });
			expect(result.objects.map((o) => o.key)).toEqual(['p/1', 'projects/x']);
		});

		it('respects limit with truncated + cursor resume', async () => {
			const bucket = await seeded();
			const page1 = await bucket.list({ limit: 3 });
			expect(page1.objects.map((o) => o.key)).toEqual(['a/1.json', 'a/2.json', 'a/sub/3.json']);
			expect(page1.truncated).toBe(true);
			expect(page1.cursor).toBe('a/sub/3.json');

			const page2 = await bucket.list({ limit: 3, cursor: page1.cursor });
			expect(page2.objects.map((o) => o.key)).toEqual(['b/4.json']);
			expect(page2.truncated).toBe(false);
			expect(page2.cursor).toBeUndefined();
		});

		it('startAfter is an exclusive lower bound; the larger of cursor/startAfter wins', async () => {
			const bucket = await seeded();
			const result = await bucket.list({ startAfter: 'a/2.json' });
			expect(result.objects.map((o) => o.key)).toEqual(['a/sub/3.json', 'b/4.json']);

			const both = await bucket.list({ startAfter: 'a/1.json', cursor: 'a/sub/3.json' });
			expect(both.objects.map((o) => o.key)).toEqual(['b/4.json']);
		});

		it('paginates delimited listings', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			for (let i = 0; i < 5; i++) await bucket.put(`p/${i}/data`, '{}');

			const first = await bucket.list({ prefix: 'p/', delimiter: '/', limit: 2 });
			expect(first.truncated).toBe(true);
			expect(first.delimitedPrefixes).toEqual(['p/0/', 'p/1/']);

			const second = await bucket.list({
				prefix: 'p/',
				delimiter: '/',
				limit: 2,
				cursor: first.cursor,
			});
			expect(second.truncated).toBe(true);
			expect(second.delimitedPrefixes).toEqual(['p/2/', 'p/3/']);
		});
	});

	describe('delete', () => {
		it('accepts an array and ignores missing keys', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			await bucket.put('x/1', 'a');
			await bucket.put('x/2', 'b');
			await bucket.delete(['x/1', 'x/2', 'x/missing']);
			expect((await bucket.list()).objects).toEqual([]);
		});

		it('prunes now-empty parent directories but keeps the root and non-empty dirs', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			await bucket.put('deep/nested/dir/file.txt', 'x');
			await bucket.put('deep/other.txt', 'y');

			await bucket.delete('deep/nested/dir/file.txt');
			expect(existsSync(path.join(root, 'deep/nested'))).toBe(false);
			expect(existsSync(path.join(root, 'deep/other.txt'))).toBe(true);

			await bucket.delete('deep/other.txt');
			expect(existsSync(path.join(root, 'deep'))).toBe(false);
			expect(existsSync(root)).toBe(true);
		});
	});

	describe('hygiene', () => {
		it('never lists entries under the .tmp staging dir', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			writeFileSync(path.join(root, '.tmp', 'stray'), 'leftover');
			await bucket.put('real.txt', 'x');
			expect((await bucket.list()).objects.map((o) => o.key)).toEqual(['real.txt']);
		});

		it('leaves no staged files behind after puts', async () => {
			const root = makeRoot();
			const bucket = new FsStorage({ root });
			await bucket.put('a.txt', '1');
			await bucket.put('a.txt', '2', { onlyIfEtagMatches: (await bucket.head('a.txt'))!.etag });
			await expect(bucket.put('a.txt', '3', { onlyIfNotExists: true })).rejects.toThrow();
			expect(await fsp.readdir(path.join(root, '.tmp'))).toEqual([]);
		});

		it('verifyConditionalWrites resolves and leaves no probe object', async () => {
			const bucket = new FsStorage({ root: makeRoot() });
			await bucket.verifyConditionalWrites();
			expect((await bucket.list()).objects).toEqual([]);
		});
	});
});

describe('FsStorage negative / edge cases', () => {
	const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

	it('does not follow an intermediate symlink dir that escapes the root', async () => {
		const { bucket, external } = makeEscapingSymlink();
		writeFileSync(path.join(external, 'passwd'), 'root:x:0:0');

		expect(await bucket.get('proj/passwd')).toBeNull();
		expect(await bucket.head('proj/passwd')).toBeNull();
	});

	it('rejects put when both onlyIfEtagMatches and onlyIfNotExists are supplied', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		await expect(
			bucket.put('k', 'v', { onlyIfEtagMatches: 'x', onlyIfNotExists: true }),
		).rejects.toThrow(/mutually exclusive/);
	});

	it('get and head return null for a key that resolves to a directory', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		await bucket.put('dir/child.txt', 'x');
		expect(await bucket.get('dir')).toBeNull();
		expect(await bucket.head('dir')).toBeNull();
	});

	it('delete is a no-op for a key that resolves to a directory', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		await bucket.put('dir/child.txt', 'x');
		// The key has no object (get('dir') is null), so delete must be idempotent
		// like a missing key rather than surfacing a raw EISDIR/EPERM.
		await expect(bucket.delete('dir')).resolves.toBeUndefined();
	});

	it.skipIf(isRoot)('put surfaces EACCES on an unwritable staging dir', async () => {
		const root = makeRoot();
		const bucket = new FsStorage({ root });
		chmodSync(path.join(root, '.tmp'), 0o500);
		try {
			await expect(bucket.put('x.txt', 'data')).rejects.toThrow();
		} finally {
			chmodSync(path.join(root, '.tmp'), 0o700);
		}
	});

	it('get returns null (not a raw ENAMETOOLONG) for an over-long key segment', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		const longKey = 'a'.repeat(300);
		expect(await bucket.get(longKey)).toBeNull();
	});

	it('constructor fails cleanly when the root points at an existing regular file', () => {
		const parent = makeRoot();
		const file = path.join(parent, 'not-a-dir');
		writeFileSync(file, 'x');
		expect(() => new FsStorage({ root: file })).toThrow();
	});

	it('list returns empty for an empty root and for a non-matching prefix', async () => {
		const bucket = new FsStorage({ root: makeRoot() });
		const empty = await bucket.list();
		expect(empty.objects).toEqual([]);
		expect(empty.truncated).toBe(false);

		await bucket.put('a/1', 'x');
		const none = await bucket.list({ prefix: 'zzz/' });
		expect(none.objects).toEqual([]);
		expect(none.truncated).toBe(false);
	});
});

describe('FsStorage symlink containment (writes)', () => {
	it('put does not write through an intermediate symlink dir that escapes the root', async () => {
		const { bucket, external } = makeEscapingSymlink();

		await expect(bucket.put('proj/new.txt', 'leaked')).rejects.toThrow('escapes the root');

		expect(existsSync(path.join(external, 'new.txt'))).toBe(false);
	});

	it('delete does not remove a file outside the root through an intermediate symlink dir', async () => {
		const { bucket, external } = makeEscapingSymlink();
		const secret = path.join(external, 'passwd');
		writeFileSync(secret, 'root:x:0:0');

		expect(await bucket.get('proj/passwd')).toBeNull();

		await expect(bucket.delete('proj/passwd')).rejects.toThrow('escapes the root');

		expect(existsSync(secret)).toBe(true);
		expect(readFileSync(secret, 'utf8')).toBe('root:x:0:0');
	});
});
