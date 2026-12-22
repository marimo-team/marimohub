import { describe, expect, it, vi } from 'vitest';
import { WORKSPACE_LIMITS } from '@marimo-hub/core/remote-workspace';
import { hydrateWorkspace, watchWorkspace } from './browser-files';

const bytes = (text: string) => new TextEncoder().encode(text);
function fixture() {
	const files = new Map<string, Uint8Array<ArrayBuffer>>();
	const directories = new Set(['/marimo']);
	const links = new Set<string>();
	const fs = {
		mkdirTree(path: string) {
			directories.add(path);
		},
		writeFile(path: string, data: Uint8Array | string) {
			files.set(path, typeof data === 'string' ? bytes(data) : Uint8Array.from(data));
		},
		readFile(path: string) {
			const file = files.get(path);
			if (!file) throw new Error('unreadable');
			return file.slice();
		},
		open(path: string) {
			const data = files.get(path);
			if (!data) throw new Error('unreadable');
			return data;
		},
		read(stream: Uint8Array, target: Uint8Array, offset: number, length: number, position: number) {
			const slice = stream.subarray(position, position + length);
			target.set(slice, offset);
			return slice.length;
		},
		close: vi.fn(),
		readdir(path: string) {
			const result = ['.', '..'];
			for (const file of [...files.keys(), ...directories, ...links]) {
				if (file.startsWith(path) && !file.slice(path.length).includes('/'))
					result.push(file.slice(path.length));
			}
			return result;
		},
		lstat(path: string) {
			const mode = directories.has(path) ? 1 : links.has(path) ? 2 : 0;
			return { mode, size: files.get(path)?.length ?? 0, mtime: new Date(0), ino: 1 };
		},
		isDir(mode: number) {
			return mode === 1;
		},
		isFile(mode: number) {
			return mode === 0;
		},
	};
	const workspace = hydrateWorkspace(
		fs,
		{
			entry: 'src/app.py',
			directories: ['empty'],
			files: [
				{ path: 'data.bin', bytes: new Uint8Array([0, 255]) },
				{ path: 'notebook.py', bytes: bytes('helper') },
			],
		},
		'entry',
	);
	return { workspace, files, directories, links, fs };
}

describe('execution workspace', () => {
	it('serializes layouts before capture and rejects unsafe paths before serialization', () => {
		const { workspace, files, directories, links } = fixture();
		const path = 'src/layouts/app.grid.json';
		const serialize = vi.fn(() => {
			directories.add('/marimo/src/layouts');
			files.set(`/marimo/${path}`, bytes('grid'));
		});
		links.add('/marimo/src/layouts');
		expect(() => workspace.capture(serialize)).toThrow('Unsupported workspace entry');
		expect(serialize).not.toHaveBeenCalled();
		links.clear();
		expect(() =>
			workspace.capture(() => {
				throw new Error('save failed');
			}),
		).toThrow('save failed');
		expect(() => workspace.acknowledge()).toThrow('No pending');
		expect(workspace.capture(serialize).files).toEqual([{ path, bytes: bytes('grid') }]);
		expect(workspace.acknowledge()).toBe(false);
		expect(workspace.changed()).toBe(false);
	});
	it('overlays layout bytes for recovery without mutating the live workspace', () => {
		const { workspace, files, directories } = fixture();
		const path = 'src/layouts/app.slides.json';
		directories.add('/marimo/src/layouts');
		files.set(`/marimo/${path}`, bytes('old'));
		const layout = { path, bytes: bytes('new') };
		expect(workspace.download(layout).files.filter((file) => file.path === path)).toEqual([layout]);
		expect(workspace.capture().files).toEqual([{ path, bytes: bytes('old') }]);
		expect(() => workspace.download({ ...layout, path: '../escape' })).toThrow();
	});
	it('keeps a nested entry separate from a regular notebook.py and notices equal-size edits on flush', () => {
		const { workspace, files } = fixture();
		expect(files.get('/marimo/src/app.py')).toEqual(bytes('entry'));
		expect(workspace.changed()).toBe(false);
		files.set('/marimo/notebook.py', bytes('change'));
		expect(workspace.capture().files).toEqual([{ path: 'notebook.py', bytes: bytes('change') }]);
		expect(workspace.acknowledge()).toBe(false);
		expect(workspace.capture().files).toEqual([]);
	});
	it('detects a Python overwrite that preserves size, inode and mtime without a manual save', () => {
		const { workspace, files } = fixture();
		expect(workspace.changed()).toBe(false);
		files.set('/marimo/notebook.py', bytes('edited'));
		expect(Array.from({ length: 3 }, () => workspace.changed())).toContain(true);
		expect(workspace.changed()).toBe(true);
		expect(workspace.capture().files).toEqual([{ path: 'notebook.py', bytes: bytes('edited') }]);
		expect(workspace.acknowledge()).toBe(false);
		expect(workspace.changed()).toBe(false);
	});
	it('bounds each background read and checks the full file on explicit save', () => {
		const { workspace, files, fs } = fixture();
		const path = '/marimo/a.bin';
		const chunk = 1024 * 1024;
		const file = new Uint8Array(2 * chunk);
		files.set(path, file);
		workspace.capture();
		expect(workspace.acknowledge()).toBe(false);
		fs.close.mockClear();
		const reads = vi.spyOn(fs, 'read');
		const fullReads = vi.spyOn(fs, 'readFile');
		file[chunk] = 1;
		expect(workspace.changed()).toBe(false);
		expect(workspace.changed()).toBe(true);
		expect(reads.mock.calls.map((args) => args.slice(3))).toEqual([
			[chunk, 0],
			[chunk, chunk],
		]);
		expect(fullReads).not.toHaveBeenCalled();
		expect(fs.close).toHaveBeenCalledTimes(2);
		expect(workspace.capture().files[0].bytes[chunk]).toBe(1);
		expect(workspace.acknowledge()).toBe(false);
		file[chunk] = 2;
		expect(workspace.changed()).toBe(false);
		expect(workspace.capture().files[0].bytes[chunk]).toBe(2);
	});

	it('closes streams after a failed read and surfaces a short read', () => {
		const { workspace, fs } = fixture();
		vi.spyOn(fs, 'read')
			.mockImplementationOnce(() => {
				throw new Error('read failed');
			})
			.mockReturnValueOnce(0);
		expect(() => workspace.changed()).toThrow('read failed');
		expect(fs.close).toHaveBeenCalledOnce();
		expect(() => workspace.changed()).toThrow('Incomplete');
		expect(fs.close).toHaveBeenCalledTimes(2);
	});

	it('only signals changes, pausing during publication and stopping after an error', () => {
		vi.useFakeTimers();
		try {
			const { workspace, files, links } = fixture();
			const notify = vi.fn();
			watchWorkspace(workspace, notify);
			vi.advanceTimersByTime(4000);
			expect(notify).not.toHaveBeenCalled();
			files.set('/marimo/new', bytes('file'));
			vi.advanceTimersByTime(2000);
			expect(notify).toHaveBeenCalledExactlyOnceWith({});
			workspace.capture();
			files.delete('/marimo/new');
			vi.advanceTimersByTime(6000);
			expect(notify).toHaveBeenCalledOnce();
			expect(workspace.acknowledge()).toBe(true);
			vi.advanceTimersByTime(2000);
			expect(notify).toHaveBeenCalledTimes(2);
			links.add('/marimo/link');
			vi.advanceTimersByTime(6000);
			expect(notify).toHaveBeenCalledTimes(3);
			expect(notify).toHaveBeenLastCalledWith({ error: expect.stringContaining('Unsupported') });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('recovers a file larger than the upload limit without allowing it to sync', () => {
		const { workspace, files } = fixture();
		const large = new Uint8Array(WORKSPACE_LIMITS.maxFileBytes + 1);
		large[large.length - 1] = 123;
		files.set('/marimo/large', large);
		expect(() => workspace.capture()).toThrow('file limits');
		const recovered = workspace.download().files.find((file) => file.path === 'large');
		expect(recovered?.bytes.length).toBe(large.length);
		expect(recovered?.bytes.at(-1)).toBe(123);
		expect(() => workspace.capture()).toThrow('file limits');
	});
	it('keeps edits that race a save dirty, and downloads do not acknowledge writes', () => {
		const { workspace, files, directories } = fixture();
		files.delete('/marimo/data.bin');
		directories.delete('/marimo/empty');
		files.set('/marimo/new', bytes('one'));
		expect(workspace.changed()).toBe(true);
		const first = workspace.capture();
		expect(first.deleted).toEqual(['data.bin']);
		expect(first.removedDirectories).toEqual(['empty']);
		expect(workspace.download().files).toContainEqual({ path: 'new', bytes: bytes('one') });
		files.set('/marimo/new', bytes('two!'));
		expect(workspace.acknowledge()).toBe(true);
		expect(workspace.capture().files).toEqual([{ path: 'new', bytes: bytes('two!') }]);
	});
	it('keeps an equal-size write with an unchanged timestamp dirty across acknowledgement', () => {
		const { workspace, files } = fixture();
		files.set('/marimo/data.bin', bytes('ab'));
		expect(workspace.capture().files).toEqual([{ path: 'data.bin', bytes: bytes('ab') }]);
		files.set('/marimo/data.bin', bytes('cd'));
		expect(workspace.acknowledge()).toBe(true);
		expect(workspace.changed()).toBe(true);
		expect(workspace.capture().files).toEqual([{ path: 'data.bin', bytes: bytes('cd') }]);
		expect(workspace.acknowledge()).toBe(false);
		expect(workspace.changed()).toBe(false);
	});
	it('keeps markers when populated folders become empty and records zero-byte renames', () => {
		const { workspace, files } = fixture();
		files.set('/marimo/empty/old', bytes(''));
		expect(workspace.capture().files).toEqual([{ path: 'empty/old', bytes: bytes('') }]);
		expect(workspace.acknowledge()).toBe(false);
		files.delete('/marimo/empty/old');
		files.set('/marimo/moved', bytes(''));
		expect(workspace.capture()).toEqual({
			files: [{ path: 'moved', bytes: bytes('') }],
			deleted: ['empty/old'],
			directories: [],
			removedDirectories: [],
		});
		expect(workspace.download().directories).toEqual(['empty']);
	});
	it('refuses to turn a missing root into mass deletion or acknowledge a failed capture', () => {
		const { workspace, directories } = fixture();
		directories.delete('/marimo');
		expect(() => workspace.capture()).toThrow('Workspace root');
		expect(() => workspace.acknowledge()).toThrow('No pending');
		directories.add('/marimo');
		expect(workspace.capture().deleted).toEqual([]);
	});
	it('does not publish a directory or symlink replacing the entry', () => {
		const { workspace, files, directories, links } = fixture();
		files.delete('/marimo/src/app.py');
		directories.add('/marimo/src/app.py');
		files.set('/marimo/src/app.py/child', bytes('hidden'));
		expect(() => workspace.capture()).toThrow('entry');
		directories.delete('/marimo/src/app.py');
		links.add('/marimo/src/app.py');
		expect(() => workspace.capture()).toThrow('entry');
	});
	it('ignores regenerated files and refuses to follow links', () => {
		const { workspace, files, links, directories } = fixture();
		directories.add('/marimo/__pycache__');
		files.set('/marimo/__pycache__/hidden', bytes('generated'));
		expect(workspace.changed()).toBe(false);
		links.add('/marimo/link');
		expect(() => workspace.capture()).toThrow('Unsupported workspace entry');
		expect(workspace.download().files.map((file) => file.path)).toEqual([
			'data.bin',
			'notebook.py',
		]);
		links.clear();
		expect(workspace.capture().files).toEqual([]);
	});
	it('does not turn a new cache tag into a deletion of a saved Studio view', () => {
		const { workspace, files, directories } = fixture();
		const path = 'studio/dashboard/view.toml';
		directories.add('/marimo/studio');
		directories.add('/marimo/studio/dashboard');
		files.set(`/marimo/${path}`, bytes('saved'));
		expect(workspace.capture().files).toEqual([{ path, bytes: bytes('saved') }]);
		expect(workspace.acknowledge()).toBe(false);

		files.set('/marimo/studio/dashboard/CACHEDIR.TAG', bytes(''));
		expect(workspace.capture().deleted).not.toContain(path);
	});
	it('only skips cache directories tagged with a regular file', () => {
		const { workspace, files, directories, links } = fixture();
		directories.add('/marimo/cache');
		files.set('/marimo/cache/file', bytes('data'));
		files.set('/marimo/cache/CACHEDIR.TAG', bytes(''));
		expect(workspace.capture().files).toEqual([]);
		files.delete('/marimo/cache/CACHEDIR.TAG');
		links.add('/marimo/cache/CACHEDIR.TAG');
		expect(() => workspace.capture()).toThrow('Unsupported workspace entry');
		links.clear();
		expect(workspace.capture().files).toEqual([{ path: 'cache/file', bytes: bytes('data') }]);
	});
	it('never treats a failed read as a deletion', () => {
		const { workspace, files, fs } = fixture();
		files.set('/marimo/new', bytes('a'));
		files.delete('/marimo/data.bin');
		const { readFile } = fs;
		fs.readFile = () => {
			throw new Error('read failed');
		};
		expect(() => workspace.capture()).toThrow('read failed');
		fs.readFile = readFile;
		expect(workspace.capture().deleted).toEqual(['data.bin']);
		expect(workspace.capture().deleted).toEqual(['data.bin']);
	});
});
