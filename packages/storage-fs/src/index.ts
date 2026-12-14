/**
 * `Bucket` adapter backed by a directory on the local filesystem (darwin/linux).
 *
 * Keys map 1:1 to relative paths under the root, so operators can browse the
 * tree directly. Traversal is blocked by key validation plus a resolved-path
 * containment check, and reads refuse a symlink as the final path component
 * (O_NOFOLLOW). Reads additionally re-resolve the real path and refuse anything
 * that escapes the root through an intermediate symlinked directory — a link
 * pointing outside the root reads as absent, not as the external file. Writes
 * stage into a reserved `.tmp/` dir (fsync, then rename into place — atomic on a
 * single filesystem).
 *
 * ETags use device, inode, size, and nanosecond mtime, so they survive restarts (the catalog
 * compare-and-swap depends on that). Every write stamps an mtime later than the version it
 * replaces and than every earlier write in this process, so a reused inode cannot repeat an ETag.
 * `onlyIfNotExists` (hard link) is atomic even across processes; `onlyIfEtagMatches` is only
 * atomic within one process, advertised via `casScope: 'process'` and surfaced by preflight as a
 * startup warning — never point two hub replicas at the same root.
 *
 * `httpMetadata`/`customMetadata` are accepted and ignored. A key cannot be
 * both an object and a prefix of another
 * (`a` vs `a/b`); marimohub's key layout never does this.
 */
import { randomUUID } from 'node:crypto';
import { BUCKET_SCAN_CONCURRENCY } from '@marimo-hub/core/constants';
import { KeyedSerialQueue, mapWithConcurrency } from '@marimo-hub/core/concurrency';
import { constants, mkdirSync, realpathSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import {
	parseBucketJson,
	assertValidBucketListLimit,
	compareBucketKeys,
} from '@marimo-hub/core/ports/bucket';
import type {
	Bucket,
	BucketListOptions,
	BucketListResult,
	BucketObject,
	BucketObjectBody,
	BucketGetOptions,
	BucketGetResult,
	BucketPutOptions,
} from '@marimo-hub/core/ports/bucket';

export interface FsStorageConfig {
	/** Host directory that confines all objects. Created if missing. */
	root: string;
}

/** Staging area for atomic writes; reserved — rejected as a key prefix and skipped by list(). */
const TMP_DIR = '.tmp';

/**
 * open() failures that mean "no object at this key": missing file, a file
 * where a directory was expected (ENOTDIR), a directory itself (EISDIR), a
 * symlink refused by O_NOFOLLOW (ELOOP on linux, EMLINK on darwin), or a key
 * segment longer than the filesystem name limit (ENAMETOOLONG — no such object
 * could ever exist, so treat it as absent rather than surfacing a raw errno).
 */
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EMLINK', 'ENAMETOOLONG']);

/**
 * put() serialization shared by every instance in this process, keyed by
 * root + key — two FsStorage instances on one root must contend for the same
 * lock or `casScope: 'process'` would silently be instance-scoped.
 */
const putLocks = new KeyedSerialQueue<string>();

function errCode(err: unknown): string | undefined {
	return err instanceof Error && 'code' in err
		? String((err as { code?: unknown }).code)
		: undefined;
}

function statEtag(stat: BigIntStats): string {
	return `${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}`;
}

function streamFile(handle: fsp.FileHandle, size: number): ReadableStream<Uint8Array> {
	let remaining = size;
	return new ReadableStream({
		async pull(controller) {
			try {
				if (remaining > 0) {
					const buffer = new Uint8Array(Math.min(remaining, 256 * 1024));
					const { bytesRead } = await handle.read(buffer);
					if (!bytesRead) throw new Error('Unexpected end of bucket file');
					remaining -= bytesRead;
					controller.enqueue(buffer.subarray(0, bytesRead));
				}
				if (!remaining) {
					await handle.close();
					controller.close();
				}
			} catch (error) {
				await handle.close();
				throw error;
			}
		},
		cancel: () => handle.close(),
	});
}

async function lstatIfPresent(filePath: string): Promise<BigIntStats | null> {
	try {
		return await fsp.lstat(filePath, { bigint: true });
	} catch (err) {
		if (NOT_FOUND_CODES.has(errCode(err) ?? '')) return null;
		throw err;
	}
}

/** Highest mtime stamped by this process; see `stampMtime`. */
let lastIssuedMtimeNs = 0n;

const MTIME_STEP_NS = 1_000n;
/** Doubling from 1 µs, this covers filesystems with timestamp granularity up to about an hour. */
const MAX_MTIME_ATTEMPTS = 32;

function wallClockNs(): bigint {
	return BigInt(Math.floor((performance.timeOrigin + performance.now()) * 1000)) * 1000n;
}

/**
 * A new file can reuse the inode freed by an earlier version of the same key (overwritten or
 * deleted) within one coarse kernel mtime tick, so a same-size write could repeat an old ETag and
 * pass a stale CAS. The staged file therefore gets an explicit mtime later than the version it
 * replaces and than every mtime this process issued before. `utimes` takes float seconds and the
 * filesystem may quantize further, so re-stat and step forward until the mtime really advanced.
 * Residual: two processes recreating one key with the same reused inode and size in the same
 * microsecond can still collide.
 */
async function stampMtime(
	tmp: string,
	staged: BigIntStats,
	previousMtimeNs?: bigint,
): Promise<BigIntStats> {
	const floor =
		previousMtimeNs !== undefined && previousMtimeNs > lastIssuedMtimeNs
			? previousMtimeNs
			: lastIssuedMtimeNs;
	const wall = wallClockNs();
	let target = wall > floor + MTIME_STEP_NS ? wall : floor + MTIME_STEP_NS;
	// Reserve before awaiting so concurrent writes to other keys stay strictly ordered.
	lastIssuedMtimeNs = target;
	let step = MTIME_STEP_NS;
	for (let attempt = 0; attempt < MAX_MTIME_ATTEMPTS; attempt++) {
		await fsp.utimes(tmp, staged.atime, Number(target) / 1e9);
		const stat = await fsp.stat(tmp, { bigint: true });
		if (stat.mtimeNs > floor) {
			if (stat.mtimeNs > lastIssuedMtimeNs) lastIssuedMtimeNs = stat.mtimeNs;
			return stat;
		}
		target += step;
		step *= 2n;
		if (target > lastIssuedMtimeNs) lastIssuedMtimeNs = target;
	}
	throw new Error('Filesystem storage could not advance a staged file mtime past its predecessor');
}

function assertValidKey(key: string): void {
	if (key === '') throw new Error('Bucket key must be non-empty');
	if (key.includes('\0')) throw new Error('Invalid bucket key: contains a null byte');
	if (key.includes('\\')) throw new Error(`Invalid bucket key (keys are '/'-separated): "${key}"`);
	if (key.startsWith('/')) throw new Error(`Invalid bucket key (absolute path): "${key}"`);
	const segments = key.split('/');
	if (segments.some((s) => s === '' || s === '.' || s === '..')) {
		throw new Error(`Invalid bucket key (empty, "." or ".." segment): "${key}"`);
	}
	if (segments[0] === TMP_DIR) {
		throw new Error(`Invalid bucket key ("${TMP_DIR}/" is reserved): "${key}"`);
	}
}

export class FsStorage implements Bucket {
	/** CAS is per-process only; preflight reads this and downgrades its storage check to a warn. */
	readonly casScope = 'process' as const;

	private readonly root: string;
	/** `root` with a trailing separator (already present when root is `/`). */
	private readonly rootPrefix: string;
	private readonly tmpDir: string;

	constructor(config: FsStorageConfig) {
		mkdirSync(config.root, { recursive: true });
		this.root = realpathSync(config.root);
		this.rootPrefix = this.root.endsWith(path.sep) ? this.root : this.root + path.sep;
		this.tmpDir = path.join(this.root, TMP_DIR);
		mkdirSync(this.tmpDir, { recursive: true });
	}

	private resolvePath(key: string): string {
		assertValidKey(key);
		const abs = path.resolve(this.root, key);
		// assertValidKey already guarantees containment; defense in depth.
		if (!abs.startsWith(this.rootPrefix)) {
			throw new Error(`Bucket key escapes the storage root: "${key}"`);
		}
		return abs;
	}

	private async withObject<T>(
		key: string,
		read: (
			handle: fsp.FileHandle,
			stat: BigIntStats,
			stream: () => ReadableStream<Uint8Array>,
		) => Promise<T>,
	): Promise<T | null> {
		const filePath = this.resolvePath(key);
		for (let attempt = 0; attempt < 8; attempt++) {
			let handle: fsp.FileHandle;
			try {
				handle = await fsp.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
			} catch (err) {
				if (NOT_FOUND_CODES.has(errCode(err) ?? '')) return null;
				throw err;
			}
			let streaming = false;
			try {
				const stat = await handle.stat({ bigint: true });
				if (!stat.isFile()) return null;
				// O_NOFOLLOW only guards the final component; an intermediate symlinked
				// directory can still escape the root. Re-resolve the real path, refuse
				// anything outside the root, and require the opened fd to still be that same
				// inode (dev+ino) — so a static escaping symlink reads as absent.
				//
				// Threat model: this is defense-in-depth against a MISCONFIGURED tree (e.g.
				// an operator-mounted symlink escaping the root), NOT a race-free guarantee.
				// Node exposes no beneath-resolving open (openat2/RESOLVE_BENEATH), so an
				// attacker able to swap symlinks inside the root *concurrently* could still
				// win the open→realpath→stat window — but such an attacker already has write
				// access to the hub's private storage tree and has fully compromised it.
				let real: string;
				let realStat: BigIntStats;
				try {
					real = await fsp.realpath(filePath);
					if (real !== this.root && !real.startsWith(this.rootPrefix)) return null;
					realStat = await fsp.stat(real, { bigint: true });
				} catch (err) {
					// The path vanished (or a segment did) after open — treat as absent so
					// list()'s concurrent-delete behavior stays intact.
					if (NOT_FOUND_CODES.has(errCode(err) ?? '')) return null;
					throw err;
				}
				if (realStat.ino !== stat.ino || realStat.dev !== stat.dev) continue;
				return await read(handle, stat, () => {
					const body = streamFile(handle, Number(stat.size));
					streaming = true;
					return body;
				});
			} finally {
				if (!streaming) await handle.close();
			}
		}
		throw new Error(`Object kept changing while opening "${key}"`);
	}

	get(key: string): Promise<BucketObjectBody | null>;
	get(key: string, options?: BucketGetOptions): Promise<BucketGetResult>;
	async get(key: string, options?: BucketGetOptions): Promise<BucketGetResult> {
		return this.withObject(key, async (handle, stat) => {
			const etag = statEtag(stat);
			if (options?.ifNoneMatch && options.ifNoneMatch === etag)
				return { key, etag, notModified: true as const };
			const body = await handle.readFile();
			return {
				key,
				etag,
				size: body.length,
				uploaded: stat.mtime,
				text: async () => new TextDecoder().decode(body),
				json: async () => parseBucketJson(new TextDecoder().decode(body)),
				bytes: async () => body,
			};
		});
	}

	async getStream(key: string) {
		return this.withObject(key, async (_handle, stat, stream) => ({
			key,
			etag: statEtag(stat),
			size: Number(stat.size),
			uploaded: stat.mtime,
			body: stream(),
		}));
	}

	async head(key: string): Promise<BucketObject | null> {
		return this.withObject(key, async (_handle, stat) => ({
			key,
			etag: statEtag(stat),
			size: Number(stat.size),
			uploaded: stat.mtime,
		}));
	}

	private withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const lockKey = `${this.root}\0${key}`;
		return putLocks.run(lockKey, fn);
	}

	private async assertContainedParent(filePath: string): Promise<void> {
		let directory = path.dirname(filePath);
		while (directory !== this.root) {
			try {
				const real = await fsp.realpath(directory);
				if (real !== this.root && !real.startsWith(this.rootPrefix)) {
					throw new Error('Storage path escapes the root through a symlink');
				}
				return;
			} catch (error) {
				if (errCode(error) !== 'ENOENT') throw error;
			}
			directory = path.dirname(directory);
		}
	}

	async put(
		key: string,
		value: string | Uint8Array,
		options?: BucketPutOptions,
	): Promise<BucketObject> {
		const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
		return this.putStream(
			key,
			(async function* () {
				yield bytes;
			})(),
			bytes.length,
			options,
		);
	}

	async putStream(
		key: string,
		chunks: AsyncIterable<Uint8Array>,
		size: number,
		options?: BucketPutOptions,
	): Promise<BucketObject> {
		const filePath = this.resolvePath(key);
		if (options?.onlyIfEtagMatches !== undefined && options?.onlyIfNotExists) {
			throw new Error('onlyIfEtagMatches and onlyIfNotExists are mutually exclusive');
		}
		return this.withKeyLock(key, async () => {
			await this.assertContainedParent(filePath);
			let written = 0;
			const tmp = path.join(this.tmpDir, randomUUID());
			try {
				const handle = await fsp.open(tmp, 'wx');
				try {
					for await (const chunk of chunks) {
						written += chunk.byteLength;
						if (written > size) throw new Error('Stream exceeds declared size');
						await handle.writeFile(chunk);
					}
					if (written !== size) throw new Error('Stream does not match declared size');
					// Flush to disk before the rename publishes the file, so a crash
					// can't leave a renamed-but-empty object behind.
					await handle.sync();
				} finally {
					await handle.close();
				}
				// rename/link preserve mtime, so the stamped stat is the published one.
				const staged = await fsp.stat(tmp, { bigint: true });
				let stat: BigIntStats;
				await fsp.mkdir(path.dirname(filePath), { recursive: true });
				if (options?.onlyIfNotExists) {
					stat = await stampMtime(tmp, staged);
					try {
						await fsp.link(tmp, filePath);
					} catch (err) {
						if (errCode(err) === 'EEXIST') {
							throw new PreconditionFailedError(`Key "${key}" already exists`);
						}
						throw err;
					}
				} else {
					const previous =
						options?.onlyIfEtagMatches === undefined
							? await lstatIfPresent(filePath)
							: await this.withObject(key, async (_handle, current) => current);
					if (
						options?.onlyIfEtagMatches !== undefined &&
						(!previous || statEtag(previous) !== options.onlyIfEtagMatches)
					) {
						throw new PreconditionFailedError(`ETag mismatch for key "${key}"`);
					}
					stat = await stampMtime(tmp, staged, previous?.mtimeNs);
					await fsp.rename(tmp, filePath);
				}
				return { key, etag: statEtag(stat), size, uploaded: stat.mtime };
			} finally {
				// ENOENT after a successful rename (the staged file was consumed).
				await fsp.unlink(tmp).catch(() => {});
			}
		});
	}

	async delete(key: string | string[]): Promise<void> {
		for (const k of Array.isArray(key) ? key : [key]) {
			const filePath = this.resolvePath(k);
			try {
				await this.assertContainedParent(filePath);
				await fsp.unlink(filePath);
			} catch (err) {
				const code = errCode(err);
				if (code === 'ENOENT' || code === 'ENOTDIR') continue;
				// A key that resolves to a directory holds no object (get/head return
				// null), so deleting it is an idempotent no-op rather than a raw
				// EISDIR (linux) / EPERM (darwin). Only skip when it really is a dir —
				// a genuine permission fault on a file must still surface.
				if (code === 'EISDIR' || code === 'EPERM') {
					const st = await fsp.lstat(filePath).catch(() => null);
					if (!st || st.isDirectory()) continue;
				}
				throw err;
			}
			// Best-effort prune of now-empty parent dirs, stopping at the root.
			for (
				let dir = path.dirname(filePath);
				dir.startsWith(this.rootPrefix);
				dir = path.dirname(dir)
			) {
				try {
					await fsp.rmdir(dir);
				} catch {
					break;
				}
			}
		}
	}

	private async *walkKeys(prefix: string, after?: string, parent = ''): AsyncGenerator<string> {
		// Descend only through directory entries, never a caller-supplied path or symlink.
		const entries = await fsp
			.readdir(path.join(this.root, parent), { withFileTypes: true })
			.catch((err: unknown) => {
				if (parent && NOT_FOUND_CODES.has(errCode(err) ?? '')) return [];
				throw err;
			});
		const children: string[] = [];
		for (const entry of entries) {
			if (!parent && entry.name === TMP_DIR) continue;
			const key = parent + entry.name;
			if (entry.isDirectory()) {
				// Include the slash in the sort key so a.json precedes a/child.
				const dir = `${key}/`;
				if (!dir.startsWith(prefix) && !prefix.startsWith(dir)) continue;
				if (after && !after.startsWith(dir) && compareBucketKeys(dir, after) < 0) continue;
				children.push(dir);
			} else if (
				entry.isFile() &&
				key.startsWith(prefix) &&
				(!after || compareBucketKeys(key, after) > 0)
			) {
				children.push(key);
			}
		}
		for (const key of children.sort(compareBucketKeys)) {
			if (key.endsWith('/')) yield* this.walkKeys(prefix, after, key);
			else yield key;
		}
	}

	async list(options?: BucketListOptions): Promise<BucketListResult> {
		assertValidBucketListLimit(options?.limit);
		const prefix = options?.prefix ?? '';
		const delimiter = options?.delimiter;
		const limit = options?.limit ?? 1000;
		// Both `cursor` (resume token) and `startAfter` are exclusive lower bounds on
		// the key; honor whichever is larger.
		const after = [options?.cursor, options?.startAfter]
			.filter(Boolean)
			.sort(compareBucketKeys)
			.pop();

		const prefixes = new Set<string>();
		const objectKeys: string[] = [];
		let emitted = 0;
		let lastConsumed: string | undefined;
		let truncated = false;
		for await (const key of this.walkKeys(prefix, after)) {
			if (delimiter) {
				const rest = key.slice(prefix.length);
				const idx = rest.indexOf(delimiter);
				if (idx !== -1) {
					const delimitedPrefix = prefix + rest.slice(0, idx + delimiter.length);
					if (prefixes.has(delimitedPrefix)) {
						lastConsumed = key;
						continue;
					}
					if (emitted === limit) {
						truncated = true;
						break;
					}
					prefixes.add(delimitedPrefix);
					emitted++;
					lastConsumed = key;
					continue;
				}
			}
			if (emitted === limit) {
				truncated = true;
				break;
			}
			objectKeys.push(key);
			emitted++;
			lastConsumed = key;
		}

		const heads = await mapWithConcurrency(objectKeys, BUCKET_SCAN_CONCURRENCY, (key) =>
			this.head(key),
		);
		return {
			// Files can disappear between the walk and the metadata read.
			objects: heads.filter((object) => object !== null),
			truncated,
			cursor: truncated ? lastConsumed : undefined,
			delimitedPrefixes: [...prefixes].sort(compareBucketKeys),
		};
	}

	/**
	 * Boot self-check (called duck-typed by preflight): a wrong-etag put must be
	 * rejected, and concurrent CAS puts from one base etag yield at most one winner.
	 */
	async verifyConditionalWrites(): Promise<void> {
		// Unique per run so the probe can never clobber a real object.
		const probeKey = `_system/.cas-probe-${randomUUID()}`;

		await this.put(probeKey, 'v1');
		let rejected = false;
		try {
			await this.put(probeKey, 'v2', { onlyIfEtagMatches: 'this-etag-is-wrong' });
		} catch (err) {
			if (!(err instanceof PreconditionFailedError)) {
				await this.delete(probeKey).catch(() => {});
				throw err;
			}
			rejected = true;
		}
		if (!rejected) {
			await this.delete(probeKey).catch(() => {});
			throw new Error(
				'Filesystem storage CAS probe failed: a put with a wrong etag was accepted. The catalog ' +
					'compare-and-swap protocol is unsafe on this root.',
			);
		}

		const seed = await this.put(probeKey, 'v3');
		const N = 8;
		const results = await Promise.allSettled(
			Array.from({ length: N }, (_, i) =>
				this.put(probeKey, `r${i}`, { onlyIfEtagMatches: seed.etag }),
			),
		);
		await this.delete(probeKey).catch(() => {});
		for (const r of results) {
			if (r.status === 'rejected' && !(r.reason instanceof PreconditionFailedError)) throw r.reason;
		}
		const winners = results.filter((r) => r.status === 'fulfilled').length;
		if (winners > 1) {
			throw new Error(
				`Filesystem storage CAS probe failed: ${winners} concurrent conditional puts from the ` +
					'same etag were accepted (expected at most 1).',
			);
		}
	}
}
