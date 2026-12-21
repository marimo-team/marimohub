import { readSupportingFiles } from './readSupportingFiles';
import { isRecord } from '@marimo-hub/core/validation';
import type { Skill } from '@/lib/agentSkills';
import { MAX_SKILL_BYTES } from '@/lib/agentSkills';
import { inspectSkill } from './frontmatter';

const MAX_FILES = 10_000;
const MAX_DEPTH = 32;
const MAX_MANIFESTS = 64;
const MAX_CANDIDATES = 128;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const MANIFEST = '/.claude-plugin/plugin.json';

export interface SkillSource extends Skill {
	path: string;
	description?: string;
	error?: string;
}

export interface Discovery {
	sources: SkillSource[];
	warnings: string[];
}

function safePath(path: string) {
	return (
		path.length <= 1024 &&
		!/[\\:]/.test(path) &&
		!path.includes('\0') &&
		path.split('/').every((part) => part && part !== '.' && part !== '..')
	);
}

function skillDirectories(content: string) {
	const manifest: unknown = JSON.parse(content);
	if (!isRecord(manifest)) throw new Error('Expected a plugin object.');
	if (!('skills' in manifest)) return;
	const paths: unknown[] = Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills];
	if (paths.length > MAX_CANDIDATES) throw new Error('Too many directories.');
	return paths.map((path) => {
		if (path === '.' || path === './') return '';
		if (typeof path !== 'string' || !path.startsWith('./')) return null;
		const relative = path.slice(2).replace(/\/$/, '');
		return safePath(relative) ? relative : null;
	});
}

export async function discoverSkills(files: FileList | readonly File[]): Promise<Discovery> {
	if (files.length > MAX_FILES)
		throw new Error('Choose a smaller folder with at most 10,000 files.');
	const selection = new Map<string, File>();
	const manifests = new Map<string, File>();
	const markdown = new Map<string, File>();
	const directories = new Map<string, string[]>();
	const candidates = new Set<string>();
	const hasSkillsDirectory = new Set<string>();
	for (const file of files) {
		const path = file.webkitRelativePath || file.name;
		if (!safePath(path)) throw new Error('Unsafe file path.');
		const parts = path.split('/');
		if (parts.length > MAX_DEPTH) {
			throw new Error('Path is too deeply nested. Choose a smaller folder.');
		}
		if (/(^|\/)(\.git|node_modules|\.venv)\//.test(path)) continue;
		for (let i = 1; i < parts.length - 1; i++) {
			if (parts[i] === 'skills') hasSkillsDirectory.add(parts.slice(0, i).join('/'));
		}
		if (selection.has(path)) throw new Error('Duplicate file path in selection.');
		selection.set(path, file);
		if (path.endsWith(MANIFEST)) manifests.set(path, file);
		else if (parts.at(-1) === 'SKILL.md') {
			markdown.set(path, file);
			if (parts.length <= 2 || parts.at(-3) === 'skills') candidates.add(path);
			// A plugin path can point at a skill or its parent directory.
			for (const dir of [parts.slice(0, -1).join('/'), parts.slice(0, -2).join('/')]) {
				const entries = directories.get(dir) ?? [];
				entries.push(path);
				directories.set(dir, entries);
			}
		}
	}
	if (manifests.size > MAX_MANIFESTS) throw new Error('Choose at most 64 plugins with manifests.');

	let bytes = 0;
	function reserve(size: number) {
		bytes += size;
		if (bytes > MAX_TOTAL_BYTES)
			throw new Error('Skill files and manifests exceed 4 MiB. Choose a smaller folder.');
	}
	async function read(file: File) {
		if (file.size > MAX_SKILL_BYTES) return;
		reserve(file.size);
		try {
			return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
		} catch {
			return;
		}
	}

	const warnings: string[] = [];
	for (const [path, file] of manifests) {
		const root = path.slice(0, -MANIFEST.length);
		const single = `${root}/SKILL.md`;
		// A selected plugin root follows the same discovery rules as a nested plugin.
		if (!root.includes('/')) candidates.delete(single);
		const content = await read(file);
		if (content === undefined) {
			warnings.push(`${path} could not be read or exceeds 64 KiB. Ignoring custom paths.`);
			continue;
		}
		try {
			const paths = skillDirectories(content);
			if (paths === undefined) {
				if (!hasSkillsDirectory.has(root) && markdown.has(single)) candidates.add(single);
				continue;
			}
			if (paths.includes(null))
				warnings.push(
					`${path} contains invalid skill paths. Only local plugin directories are allowed.`,
				);
			const missing: string[] = [];
			for (const relative of new Set(paths)) {
				if (relative === null) continue;
				const directory = relative ? `${root}/${relative}` : root;
				const entries = directories.get(directory);
				if (!entries) missing.push(directory);
				else for (const entry of entries) candidates.add(entry);
			}
			if (missing.length > 0) {
				const other =
					missing.length === 1
						? ''
						: missing.length === 2
							? ' and one other directory'
							: ` and ${missing.length - 1} other directories`;
				warnings.push(`No SKILL.md found in ${missing[0]}${other}.`);
			}
		} catch {
			warnings.push(`Invalid manifest at ${path}. Ignoring custom paths.`);
		}
	}

	if (candidates.size > MAX_CANDIDATES)
		throw new Error(`Choose a smaller folder with at most ${MAX_CANDIDATES} skills.`);
	const sources: SkillSource[] = [];
	for (const path of [...candidates].sort()) {
		const file = markdown.get(path)!;
		const name = path.split('/').at(-2) ?? file.name;
		const content = await read(file);
		if (content === undefined) {
			const error =
				file.size > MAX_SKILL_BYTES
					? 'SKILL.md exceeds 64 KiB.'
					: 'Could not read SKILL.md as UTF-8.';
			sources.push({ path, name, content: '', error });
			continue;
		}
		const info = inspectSkill({ content });
		const support = await readSupportingFiles(path, selection, reserve);
		sources.push({
			...support,
			path,
			name: info.name ?? name,
			description: info.description,
			content,
			error: content.includes('\0')
				? 'SKILL.md contains binary data.'
				: (info.warning ?? support.error),
		});
	}
	return { sources, warnings };
}
