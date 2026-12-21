import { isMap, isScalar, parseDocument, visit } from 'yaml';
import type { Document } from 'yaml';
import type { Skill } from '@/lib/agentSkills';

interface Frontmatter {
	body: string;
	name?: string;
	description?: string;
	warning?: string;
	nameRange?: [number, number];
}

const restrictedFields = [
	'hooks',
	'allowed-tools',
	'mcpServers',
	'settings',
	'credentials',
	'scripts',
	'<<',
];

function importWarning(doc: Document, { body, description }: Frontmatter) {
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
	if (/(?:^|\s)!`[^`]+`|```[ \t]*!/.test(body))
		return 'Remove dynamic context commands before importing.';
}

export function inspectSkill({ content, name }: { content: string; name?: string }): Frontmatter {
	const opening = /^---\r?\n/.exec(content);
	if (!opening)
		return { body: content, warning: 'Missing YAML frontmatter. Start SKILL.md with ---.' };
	const rest = content.slice(opening[0].length);
	const closing = /^---(?:\r?\n|$)/m.exec(rest);
	if (!closing)
		return { body: content, warning: 'Close YAML frontmatter with a line containing ---.' };
	const body = rest.slice(closing.index + closing[0].length);
	try {
		const doc = parseDocument(rest.slice(0, closing.index));
		if (doc.errors.length > 0 || !isMap(doc.contents)) {
			return { body, warning: 'Invalid YAML frontmatter. Check the name and description fields.' };
		}
		const title = doc.get('name', true);
		const description = doc.get('description');
		const info: Frontmatter = { body };
		if (typeof description === 'string' && description.trim()) info.description = description;
		if (!isScalar(title) || typeof title.value !== 'string') {
			info.warning = 'Add a name to the YAML frontmatter.';
		} else {
			info.name = title.value;
			if (name !== undefined && title.value !== name) {
				info.warning = 'The frontmatter name differs from the skill name.';
			} else if (title.range && !title.type?.startsWith('BLOCK')) {
				const offset = opening[0].length;
				info.nameRange = [offset + title.range[0], offset + title.range[1]];
			}
		}
		if (!info.description) info.warning ??= 'Add a description to the YAML frontmatter.';
		if (name === undefined) info.warning ??= importWarning(doc, info);
		return info;
	} catch {
		return { body, warning: 'Could not parse YAML frontmatter.' };
	}
}

// Only update a matching scalar. Re-serializing YAML would lose user formatting and comments.
export function renameSkill(skill: Skill, name: string): Skill {
	const range = inspectSkill(skill).nameRange;
	const content = range
		? skill.content.slice(0, range[0]) + JSON.stringify(name) + skill.content.slice(range[1])
		: skill.content;
	return { name, content };
}
