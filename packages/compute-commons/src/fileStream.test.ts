import { exec } from 'node:child_process';
import {
	mkdtemp,
	readFile,
	realpath,
	readdir,
	rename,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, it, expect, describe } from 'vitest';
import { readBinaryFile, writeBinaryFile, readFileRanges, writeFileRanges } from './fileStream';

function execute(command: string, input?: Uint8Array) {
	// Drain stdout while delivering large range inputs. Synchronous pipes can
	// stall on the final read waiting for EOF.
	return new Promise<{ success: boolean; stdout: string }>((resolve) => {
		let inputFailed = false;
		const child = exec(command, { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
			resolve({ success: !error && !inputFailed, stdout });
		});
		child.stdin!.on('error', () => {
			inputFailed = true;
		});
		child.stdin!.end(input);
	});
}

describe.each(['binary', 'ranges'])('%s sandbox transport', (mode) => {
	let root: string;
	let path: string;
	beforeEach(async () => {
		root = await realpath(await mkdtemp(join(tmpdir(), 'hub-transfer-')));
		path = join(root, "data's file");
	});
	afterEach(async () => rm(root, { recursive: true, force: true }));
	const read = (size: number) =>
		mode === 'binary'
			? readBinaryFile(['python3'], path, size)
			: readFileRanges(path, size, (cmd) => execute(cmd));
	const write = (chunks: AsyncIterable<Uint8Array>, size: number) =>
		mode === 'binary'
			? writeBinaryFile(['python3'], path, chunks, size)
			: writeFileRanges(path, chunks, size, execute);
	const data = Buffer.alloc(3 * 1024 * 1024 + 1, 255);

	if (mode === 'ranges') {
		it('rejects a replayed earlier response of the same length', async () => {
			const size = 4 * 1024 * 1024;
			await writeFile(path, Buffer.alloc(size));
			let first: Awaited<ReturnType<typeof execute>> | undefined;
			const stream = readFileRanges(
				path,
				size,
				async (command) => (first ??= await execute(command)),
			);
			expect((await stream.next()).done).toBe(false);
			await expect(stream.next()).rejects.toThrow('Invalid sandbox range');
		});

		it('keeps the old file when exec closes without a status before the rename', async () => {
			await writeFile(path, 'old');
			async function* source() {
				yield Buffer.from('new');
			}
			await expect(
				writeFileRanges(path, source(), 3, (command, input) =>
					command.includes(' publish ')
						? Promise.resolve({ success: true, stdout: '' })
						: execute(command, input),
				),
			).rejects.toThrow('Incomplete sandbox restore');
			expect(await readFile(path, 'utf8')).toBe('old');
			expect(await readdir(root)).toEqual(["data's file"]);
		});
	}

	it('validates even a zero-byte capture against the source', async () => {
		await writeFile(path, '');
		expect(await Array.fromAsync(read(0))).toEqual([]);
		await writeFile(path, 'changed');
		await expect(Array.fromAsync(read(0))).rejects.toThrow();
	});

	it('round trips bytes across chunk boundaries', async () => {
		await write(
			(async function* () {
				yield data.subarray(0, 45);
				yield data.subarray(45);
			})(),
			data.length,
		);
		const parts = [];
		for await (const chunk of read(data.length)) parts.push(chunk);
		expect(Buffer.concat(parts).equals(data)).toBe(true);
	});

	it.each(['absent', 'existing'])(
		'keeps a concurrent edit to an initially %s destination',
		async (initial) => {
			if (initial === 'existing') await writeFile(path, 'old');
			async function* source() {
				yield data.subarray(0, 2 * 1024 * 1024);
				await writeFile(join(root, 'edit'), 'new');
				await rename(join(root, 'edit'), path);
				yield data.subarray(2 * 1024 * 1024);
			}
			await expect(write(source(), data.length)).rejects.toThrow();
			expect(await readFile(path, 'utf8')).toBe('new');
			expect(await readdir(root)).toEqual(["data's file"]);
		},
	);

	it('rejects a symlink destination without replacing it', async () => {
		const target = join(root, 'target');
		await writeFile(target, 'old');
		await symlink(target, path);
		await expect(
			write(
				(async function* () {
					yield Buffer.from('new');
				})(),
				3,
			),
		).rejects.toThrow();
		expect(await realpath(path)).toBe(target);
		expect(await readFile(target, 'utf8')).toBe('old');
	});

	it('refuses a same-size replacement of the staging file', async () => {
		await writeFile(path, 'old');
		async function* source() {
			yield data.subarray(0, 2 * 1024 * 1024);
			const temporary = (await readdir(root)).find((name) => name.startsWith('.restore-'));
			if (!temporary) throw new Error('missing staging file');
			const staged = join(root, temporary);
			await rename(staged, join(root, 'displaced'));
			await writeFile(staged, Buffer.alloc(mode === 'ranges' ? 2 * 1024 * 1024 : data.length));
			yield data.subarray(2 * 1024 * 1024);
		}
		await expect(write(source(), data.length)).rejects.toThrow();
		expect(await readFile(path, 'utf8')).toBe('old');
		expect((await readdir(root)).sort()).toEqual(["data's file", 'displaced']);
	});

	it.each([-1, 1])('preserves the destination when the size is off by %i byte', async (delta) => {
		await writeFile(path, 'old');
		await expect(
			write(
				(async function* () {
					yield data;
				})(),
				data.length + delta,
			),
		).rejects.toThrow();
		expect(await readFile(path, 'utf8')).toBe('old');
		expect(await readdir(root)).toEqual(["data's file"]);
	});

	it('cleans staging on an error after the last byte', async () => {
		await writeFile(path, 'old');
		await expect(
			write(
				(async function* () {
					yield data;
					throw new Error('checksum');
				})(),
				data.length,
			),
		).rejects.toThrow('checksum');
		expect(await readFile(path, 'utf8')).toBe('old');
		expect(await readdir(root)).toEqual(["data's file"]);
	});
	it('rejects equal-length replacements during capture', async () => {
		await writeFile(path, data);
		const collect = async () => {
			let changed = false;
			for await (const _chunk of read(data.length)) {
				if (!changed) {
					await rm(path);
					await writeFile(path, data);
					changed = true;
				}
			}
		};
		await expect(collect()).rejects.toThrow();
	});
	it('rejects symlink parents for both directions', async () => {
		await writeFile(path, 'original');
		await symlink(root, join(root, 'link'));
		const original = path;
		path = join(root, 'link', "data's file");
		await expect(read(8).next()).rejects.toThrow();
		await expect(
			write(
				(async function* () {
					yield data;
				})(),
				data.length,
			),
		).rejects.toThrow();
		expect(await readFile(original, 'utf8')).toBe('original');
	});
});

it.each(['YQ==\nextra', 'YQ!!', 'YQ=\n', 'YR=='])(
	'rejects malformed or trailing range data %j',
	async (body) => {
		const stream = readFileRanges('/work/data', 1, async (command) => ({
			success: true,
			stdout: `${command.split(' ').at(-1)} 1:2:1:3:4\n${body}`,
		}));
		await expect(stream.next()).rejects.toThrow();
	},
);
