import { visit, parseDocument, isMap } from 'yaml';
import type { Document } from 'yaml';
import { z } from 'zod';
import { MAX_SKILL_BYTES } from '../../constants';
export { MAX_SKILLS, MAX_SKILL_BYTES } from '../../constants';
export { toBase64 } from '../../internal/base64url';

export const MAX_SKILL_FILES = 32;
export const MAX_SUPPORT_BYTES = 512 * 1024;
export const MAX_SUPPORT_FILE_BYTES = 256 * 1024;
const MAX_INTEGRATION_SUPPORT_BYTES = 2 * 1024 * 1024;
export const MAX_SUPPORT_PATH = 240;
export const SUPPORT_PATH =
	/^(references|assets|scripts)(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}){1,6}$/;
export const RESERVED_SUPPORT_PART =
	/^(?:skill\.md|agents\.md|claude\.md|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function safeSupportPath(path: string) {
	return (
		path.length <= MAX_SUPPORT_PATH &&
		SUPPORT_PATH.test(path) &&
		path.split('/').every((part) => !part.endsWith('.') && !RESERVED_SUPPORT_PART.test(part))
	);
}

function decodeText(raw: string) {
	return new TextDecoder('utf-8', { fatal: true }).decode(
		Uint8Array.from(raw, (c) => c.charCodeAt(0)),
	);
}

export function referenceText(base64: string) {
	return decodeText(atob(base64));
}

const skillFile = z.strictObject({
	path: z
		.string()
		.max(MAX_SUPPORT_PATH)
		.refine(safeSupportPath, { error: 'Unsafe skill file path', abort: true })
		.describe('Relative path under references/, assets/ or scripts/.'),
	base64: z
		.string()
		.max(Math.ceil(MAX_SUPPORT_FILE_BYTES / 3) * 4)
		.describe('Standard padded base64. Up to 256 KiB decoded.'),
});
export type SkillFile = z.infer<typeof skillFile>;

export interface SkillBundle {
	name: string;
	content: string;
	files?: SkillFile[];
}

export const SKILL_REQUIREMENTS = ['references', 'sandbox_assets', 'script_execution'] as const;
export type SkillRequirement = (typeof SKILL_REQUIREMENTS)[number];

export function bundleRequirements(files: readonly SkillFile[] = []) {
	const requirements: SkillRequirement[] = [];
	if (files.some((file) => file.path.startsWith('references/'))) requirements.push('references');
	if (files.some((file) => file.path.startsWith('assets/'))) requirements.push('sandbox_assets');
	if (files.some((file) => file.path.startsWith('scripts/'))) requirements.push('script_execution');
	return requirements;
}

export const ASSET_WARNING = 'Assets are read-only in sandboxes and unavailable in project chat.';
export const SCRIPT_WARNING =
	'Scripts are stored for review only. They are never installed or run.';

export function exceedsSupportLimit(skills: readonly SkillBundle[]) {
	return (
		skills.reduce((sum, skill) => sum + supportBytes(skill.files), 0) >
		MAX_INTEGRATION_SUPPORT_BYTES
	);
}

export function supportBytes(files: readonly SkillFile[] = []) {
	return files.reduce(
		(total, { base64 }) =>
			total + (base64.length / 4) * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0),
		0,
	);
}

function validateBundle(files: SkillFile[], ctx: z.RefinementCtx) {
	if (files.length > MAX_SKILL_FILES) return;
	if (supportBytes(files) > MAX_SUPPORT_BYTES) {
		ctx.addIssue({ code: 'custom', message: 'Supporting files exceed 512 KiB per skill.' });
		return;
	}
	const paths = new Set(files.map((file) => file.path.toLowerCase()));
	const seen = new Set<string>();
	for (const [index, { path, base64 }] of files.entries()) {
		const invalid = (message: string) => ctx.addIssue({ code: 'custom', path: [index], message });
		const key = path.toLowerCase();
		const parts = key.split('/');
		if (seen.has(key) || parts.some((_, i) => i > 0 && paths.has(parts.slice(0, i).join('/')))) {
			invalid('Duplicate or conflicting skill file path.');
			continue;
		}
		seen.add(key);
		let raw: string;
		try {
			raw = atob(base64);
		} catch {
			invalid('Invalid base64 file data.');
			continue;
		}
		if (btoa(raw) !== base64 || raw.length > MAX_SUPPORT_FILE_BYTES) {
			invalid('Use standard padded base64 for files up to 256 KiB.');
			continue;
		}
		if (!path.startsWith('references/')) continue;
		if (raw.length > MAX_SKILL_BYTES) {
			invalid('References must be at most 64 KiB.');
			continue;
		}
		try {
			if (decodeText(raw).includes('\0')) invalid('References cannot contain NUL bytes.');
		} catch {
			invalid('References must be UTF-8 text.');
		}
	}
}

export const skillFiles = z
	.array(skillFile)
	.min(1)
	.max(MAX_SKILL_FILES)
	.superRefine(validateBundle)
	.describe(
		'Up to 32 files and 512 KiB per skill, 2 MiB per integration. References must be UTF-8 text up to 64 KiB.',
	);

const dynamicCommand = /(?:^|\s)!`[^`]+`|```[ \t]*!/;
const restrictedFields = [
	'hooks',
	'allowed-tools',
	'mcpServers',
	'settings',
	'credentials',
	'scripts',
	'<<',
];

export function importWarning(
	doc: Document,
	{ body, description }: { body: string; description?: string },
) {
	// An alias used as a mapping key can hide a hook from doc.has().
	let alias = false;
	visit(doc, {
		Alias() {
			alias = true;
			return visit.BREAK;
		},
	});
	if (alias) return 'Remove YAML aliases before importing.';
	const restricted = restrictedFields.find((key) => doc.has(key));
	if (restricted) return `Remove “${restricted}” from the YAML frontmatter before importing.`;
	if (description && /^.{1025}/su.test(description))
		return 'Shorten the description to 1,024 characters or fewer.';
	// Claude Code runs these placeholders before the model sees the Markdown.
	if (dynamicCommand.test(body)) return 'Remove dynamic context commands before importing.';
}

export function safeBundleInstructions(content: string) {
	if (content.includes('\0')) return false;
	const normalized = content.trimStart().replaceAll('\r\n', '\n').replaceAll('\r', '\n');
	const opening = /^---[ \t]*\n/.exec(normalized);
	if (!opening) return !dynamicCommand.test(content);
	const rest = normalized.slice(opening[0].length);
	const closing = /^---(?:\r?\n|$)/m.exec(rest);
	if (!closing) return false;
	try {
		const doc = parseDocument(rest.slice(0, closing.index));
		return (
			doc.errors.length === 0 &&
			isMap(doc.contents) &&
			!importWarning(doc, { body: rest.slice(closing.index + closing[0].length) })
		);
	} catch {
		return false;
	}
}
