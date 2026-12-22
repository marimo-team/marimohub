import {
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '@marimo-hub/core/workspace-ignore';
import { WORKSPACE_LIMITS } from '@marimo-hub/core/remote-workspace';
import type { BrowserWorkspace, WorkspaceChanges } from './browser-protocol';

interface EmscriptenFS {
	mkdirTree(path: string): void;
	open(path: string, flags: string): unknown;
	read(
		stream: unknown,
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	): number;
	close(stream: unknown): void;
	readdir(path: string): string[];
	lstat(path: string): { mode: number; size: number; mtime: Date; ino: number };
	isDir(mode: number): boolean;
	isFile(mode: number): boolean;
	readFile(path: string): Uint8Array<ArrayBuffer>;
	writeFile(path: string, bytes: Uint8Array | string): void;
}

interface Snapshot {
	files: Map<string, Uint8Array<ArrayBuffer>>;
	directories: Set<string>;
}

function equalBytes(left: Uint8Array | undefined, right: Uint8Array) {
	if (!left || left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
	return true;
}

function difference(
	current: Snapshot & { ignored: Set<string> },
	previous: Snapshot,
): WorkspaceChanges {
	const ignored = (path: string) => {
		for (let i = 0; i < path.length; i++)
			if (path[i] === '/' && current.ignored.has(path.slice(0, i))) return true;
		return current.ignored.has(path);
	};
	const files = [];
	for (const [path, bytes] of current.files) {
		if (!equalBytes(previous.files.get(path), bytes)) files.push({ path, bytes });
	}
	return {
		files,
		deleted: [...previous.files.keys()].filter(
			(path) => !current.files.has(path) && !ignored(path),
		),
		directories: [...current.directories].filter((path) => !previous.directories.has(path)),
		removedDirectories: [...previous.directories].filter(
			(path) => !current.directories.has(path) && !ignored(path),
		),
	};
}

export interface WorkspaceSession {
	changed(): boolean;
	capture(serialize?: () => void): WorkspaceChanges;
	acknowledge(): boolean;
	download(layout?: BrowserWorkspace['files'][number]): BrowserWorkspace;
}

export function watchWorkspace(
	workspace: WorkspaceSession,
	notify: (change: { error?: string }) => void,
) {
	const timer = setInterval(() => {
		try {
			if (workspace.changed()) notify({});
		} catch (cause) {
			clearInterval(timer);
			notify({ error: cause instanceof Error ? cause.message : 'Cannot read workspace' });
		}
	}, 2000);
}

const root = '/marimo';

export function hydrateWorkspace(
	fs: EmscriptenFS,
	workspace: BrowserWorkspace,
	code: string,
): WorkspaceSession {
	const entry = validateFolderImportPath(workspace.entry);
	let markers = new Set(workspace.directories);
	const write = (path: string, bytes: Uint8Array | string) => {
		const file = `${root}/${validateFolderImportPath(path)}`;
		fs.mkdirTree(file.slice(0, file.lastIndexOf('/')));
		fs.writeFile(file, bytes);
	};
	for (const path of workspace.directories)
		fs.mkdirTree(`${root}/${validateFolderImportPath(path)}`);
	for (const file of workspace.files) write(file.path, file.bytes);
	write(entry, code);

	// Always walk from an absolute root. Python can change the working directory.
	function scan(
		mode: 'metadata' | 'capture' | 'download',
		layout?: BrowserWorkspace['files'][number],
	) {
		if (!fs.isDir(fs.lstat(root).mode)) throw new Error('Workspace root is unavailable');
		const files = new Map<string, Uint8Array<ArrayBuffer>>();
		const directories = new Set<string>();
		const ignored = new Set<string>();
		const stamps: [string, number, number, number][] = [];
		let total = layout?.bytes.length ?? 0;
		if (layout) {
			if (total > WORKSPACE_LIMITS.maxTotalBytes)
				throw new Error('Workspace exceeds browser file limits');
			files.set(validateFolderImportPath(layout.path), layout.bytes);
		}
		function visit(relative: string) {
			const directory = `${root}/${relative}`;
			const children = fs
				.readdir(directory)
				.filter((name) => name !== '.' && name !== '..')
				.sort();
			if (
				relative &&
				children.includes('CACHEDIR.TAG') &&
				fs.isFile(fs.lstat(`${directory}CACHEDIR.TAG`).mode)
			) {
				// A cache tag excludes a subtree from capture, but says nothing about deletions.
				ignored.add(relative.slice(0, -1));
				return;
			}
			let empty = true;
			for (const name of children) {
				const path = relative + name;
				if (isFolderImportExcludedPath(path)) continue;
				empty = false;
				const absolute = `${root}/${path}`;
				const stat = fs.lstat(absolute);
				if (path === entry) {
					if (!fs.isFile(stat.mode) && mode !== 'download')
						throw new Error(`Invalid notebook entry: ${path}`);
					continue;
				}
				if (fs.isDir(stat.mode)) {
					visit(`${path}/`);
					continue;
				}
				// Following a link could read packages, devices, or files outside this workspace.
				if (!fs.isFile(stat.mode)) {
					if (mode === 'download') continue;
					throw new Error(`Unsupported workspace entry: ${path}`);
				}
				if (path === layout?.path) continue;
				total += stat.size;
				if (
					total > WORKSPACE_LIMITS.maxTotalBytes ||
					(mode !== 'download' && stat.size > WORKSPACE_LIMITS.maxFileBytes) ||
					stamps.length + (layout ? 1 : 0) >= WORKSPACE_LIMITS.maxFiles
				)
					throw new Error('Workspace exceeds browser file limits');
				stamps.push([path, stat.ino, stat.size, stat.mtime.getTime()]);
				if (mode !== 'metadata') files.set(validateFolderImportPath(path), fs.readFile(absolute));
			}
			const path = relative.slice(0, -1);
			if (relative && (empty || markers.has(path))) {
				if (directories.size >= WORKSPACE_LIMITS.maxFiles)
					throw new Error('Too many workspace directories');
				directories.add(validateFolderImportPath(path));
			}
		}
		visit('');
		return { files, directories, ignored, stamp: JSON.stringify([stamps, [...directories]]) };
	}
	let previous = scan('capture');
	let pending: ReturnType<typeof scan> | undefined;
	let needsCapture = false;
	// Python can restore mtimes. Check up to 1 MiB per tick without copying a whole large file.
	const buffer = new Uint8Array(1024 * 1024);
	let entries = [...previous.files];
	let index = 0;
	let offset = 0;
	function checkContents(limit: number) {
		let budget = limit;
		while (index < entries.length && budget > 0) {
			const [path, bytes] = entries[index];
			if (offset === bytes.length) {
				index++;
				offset = 0;
				continue;
			}
			const size = Math.min(buffer.length, budget, bytes.length - offset);
			const stream = fs.open(`${root}/${path}`, 'r');
			try {
				if (fs.read(stream, buffer, 0, size, offset) !== size)
					throw new Error(`Incomplete workspace read: ${path}`);
			} finally {
				fs.close(stream);
			}
			if (!equalBytes(bytes.subarray(offset, offset + size), buffer.subarray(0, size))) return true;
			offset += size;
			budget -= size;
		}
		if (index === entries.length) index = 0;
		return false;
	}
	return {
		changed() {
			if (pending) return false;
			if (scan('metadata').stamp !== previous.stamp || needsCapture) return true;
			needsCapture = checkContents(buffer.length);
			return needsCapture;
		},
		capture(serialize) {
			if (serialize) {
				// Reject symlinks before marimo opens the entry and layout for writing.
				scan('metadata');
				serialize();
			}
			pending = scan('capture');
			needsCapture = false;
			return difference(pending, previous);
		},
		acknowledge() {
			if (!pending) throw new Error('No pending workspace capture');
			previous = pending;
			pending = undefined;
			markers = previous.directories;
			entries = [...previous.files];
			index = 0;
			offset = 0;
			// A same-tick overwrite can preserve all metadata while the save is in flight.
			needsCapture = scan('metadata').stamp !== previous.stamp || checkContents(Infinity);
			return needsCapture;
		},
		download(layout) {
			const { files, directories } = scan('download', layout);
			return {
				entry,
				files: [...files].map(([path, bytes]) => ({ path, bytes })),
				directories: [...directories],
			};
		},
	};
}
