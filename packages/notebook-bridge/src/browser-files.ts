import {
	isFolderImportExcludedPath,
	validateFolderImportPath,
} from '@marimo-hub/core/workspace-ignore';
import { WORKSPACE_LIMITS } from '@marimo-hub/core/remote-workspace';
import type { BrowserWorkspace, WorkspaceChanges } from './browser-protocol';

interface EmscriptenFS {
	mkdirTree(path: string): void;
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

function difference(current: Snapshot, previous: Snapshot): WorkspaceChanges {
	const files = [];
	for (const [path, bytes] of current.files) {
		if (!equalBytes(previous.files.get(path), bytes)) files.push({ path, bytes });
	}
	return {
		files,
		deleted: [...previous.files.keys()].filter((path) => !current.files.has(path)),
		directories: [...current.directories].filter((path) => !previous.directories.has(path)),
		removedDirectories: [...previous.directories].filter((path) => !current.directories.has(path)),
	};
}

export interface WorkspaceSession {
	changed(): boolean;
	capture(serialize?: () => void): WorkspaceChanges;
	acknowledge(): boolean;
	download(layout?: BrowserWorkspace['files'][number]): BrowserWorkspace;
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
			)
				return;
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
		return { files, directories, stamp: JSON.stringify([stamps, [...directories]]) };
	}
	let previous = scan('capture');
	let pending: ReturnType<typeof scan> | undefined;
	let needsCapture = false;
	// Python can restore mtimes. Spread byte checks over polls, charging large files
	// against future polls instead of rereading the whole tree every second.
	const bytesPerPoll = 1024 * 1024;
	let budget = 0;
	let unchecked = previous.files.entries();
	return {
		changed() {
			if (needsCapture || scan('metadata').stamp !== (pending ?? previous).stamp) return true;
			if (pending) return false;
			budget = Math.min(bytesPerPoll, budget + bytesPerPoll);
			while (budget > 0) {
				const next = unchecked.next();
				if (next.done) {
					unchecked = previous.files.entries();
					break;
				}
				const [path, bytes] = next.value;
				if (bytes.length === 0) continue;
				budget -= bytes.length;
				if (!equalBytes(bytes, fs.readFile(`${root}/${path}`))) {
					needsCapture = true;
					return true;
				}
			}
			return false;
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
			unchecked = previous.files.entries();
			budget = 0;
			if (scan('metadata').stamp !== previous.stamp) return true;
			// A same-tick overwrite can preserve all metadata while the save is in flight.
			for (const [path, bytes] of previous.files) {
				if (!equalBytes(bytes, fs.readFile(`${root}/${path}`))) {
					needsCapture = true;
					return true;
				}
			}
			return false;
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
