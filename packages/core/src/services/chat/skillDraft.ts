import { z } from 'zod';

export const draftSkillTool = 'draft_skill';

const credentialReference =
	/password|passphrase|passwd|secret|(?:access|auth|refresh)[ _-]?token|(?:api|private|access)[ _-]?key|authorization|credentials?|cookie/i;
const credentialField = `(?:${credentialReference.source}|token)`;
const assignment = new RegExp(credentialField + /["'*` \t]*(?:[:=]|\bis\b)/.source, 'i');
const lineBreak = /\r?\n|\r/;
const bullet = /^(?:[-*+] |\d+[.)]\s+)/;
const standaloneLabel = new RegExp(`^${credentialField}$`, 'i');

function startsCredentialBlock(line: string) {
	const label = line
		.trim()
		.replace(bullet, '')
		.replace(/^#+\s+/, '')
		.replaceAll(/[*_`]/g, '');
	if (standaloneLabel.test(label)) return true;
	const match = assignment.exec(line);
	if (!match) return false;
	const value = line.slice(match.index + match[0].length);
	return /^["'*`\s]*$/.test(value) || /^[|>]/.test(value.trimStart());
}

const checks = {
	'possible credentials':
		/\b(?:bearer\s+\S+|basic\s+[a-z0-9+/]{8,}={0,2}\b|sk-|gh[pousr]_|github_pat_|AKIA|xox[baprs]-)|[a-z0-9+/=]{32,}|-----BEGIN .*PRIVATE KEY-----/i,
	'credential references': credentialReference,
	'personal data':
		/@|\b(?:email|phone|address|ssn|date of birth|full name)\b|\b(?:customer|account|user|owner|contact)\s*[:=]|\d(?:[ ().+-]*\d){6}/i,
	'chat-specific references':
		/:\/\/|\b(?:this|that|our|your|my|previous|above|earlier|attached|attachment|conversation|session|yesterday|today)\b|\b(?:project|user|notebook|chat)[_-]id|(?:^|\s)(?:[a-z]:)?[~/\\]|\.(?:csv|xlsx?|parquet|json|py|ipynb|pdf|png|webp|jpe?g|txt)\b|\d{4}-\d\d-\d\d/i,
	'code or sample data':
		/[|`\t]|(?:^|\n)(?:\d+\. )?[^,\s]+,[^,\s]+(?:,|\n|$)|data:|base64|<[^<>]+>|!\[|\b\d{3,}\b/i,
};

// Comma-space alone is common in prose. Look for compact delimiters or quoted fields.
function recordRows(lines: string[]) {
	const widths = lines.map((line) => {
		const row = line.replaceAll(/"[^"\n]*"/g, '""');
		return /,\S|",|,\s*"/.test(row) ? row.split(',').length : 0;
	});
	return widths.map(
		(width, i) => width > 1 && (width === widths[i - 1] || width === widths[i + 1]),
	);
}

export function draftWarnings(text: string) {
	const warnings = new Set<string>();
	if (assignment.test(text)) warnings.add('possible credentials');
	for (const [label, pattern] of Object.entries(checks)) {
		if (pattern.test(text)) warnings.add(label);
	}
	if (lineBreak.test(text)) {
		const lines = text.split(lineBreak);
		if (lines.slice(0, -1).some(startsCredentialBlock)) warnings.add('possible credentials');
		if (recordRows(lines).some(Boolean)) warnings.add('code or sample data');
	}
	if (warnings.has('possible credentials')) warnings.delete('credential references');
	return [...warnings];
}

export const workflowSchema = z.strictObject({
	name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
	description: z.string().trim().min(1).max(160),
	steps: z.array(z.string().max(180).regex(/\S/)).min(1).max(6),
});

export const draftResultSchema = workflowSchema.extend({
	omitted: z.array(z.enum(Object.keys(checks))),
});

export type SkillDraft = z.infer<typeof draftResultSchema>;

function responseSteps(lines: string[]) {
	const list = lines.filter((line) => bullet.test(line));
	const description = lines.find((line) => /^#+ /.test(line))?.replace(/^#+ /, '') ?? '';
	const steps = (list.length > 0 ? list : lines.filter((line) => !line.startsWith('#')))
		.map((line) => line.replace(bullet, '').replaceAll('**', '').slice(0, 500))
		.filter(Boolean)
		.slice(0, 12);
	return { name: '', description, steps, omitted: [] };
}

function words(text: string) {
	const normalized = text
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
		.trim();
	return ` ${normalized} `;
}

export function pinnedFileNames(
	repositories: readonly { paths?: readonly { path: string; type: string }[] }[] = [],
) {
	return repositories
		.flatMap(({ paths }) => paths ?? [])
		.filter(({ type }) => type === 'file')
		.map(({ path }) => path.slice(path.lastIndexOf('/') + 1));
}

// A credential can span steps or appear again in metadata before its label.
function credentialScanner(omitted: Set<string>) {
	const values = new Set<string>();
	let continuation: 'next' | 'indented' | undefined;
	function scan(text: string) {
		let sensitive = false;
		for (const line of text.split(lineBreak)) {
			if (!line.trim()) continue;
			const isValue = continuation === 'next' || (continuation === 'indented' && /^\s/.test(line));
			if (isValue) {
				const value = words(line.replace(bullet, ''));
				if (value.trim()) values.add(value);
			}
			if (startsCredentialBlock(line)) continuation = 'next';
			else if (isValue || assignment.test(line)) continuation = 'indented';
			else continuation = undefined;
			if (continuation) sensitive = true;
		}
		if (sensitive) omitted.add('possible credentials');
		return sensitive;
	}
	function containsValue(text: string) {
		const normalized = words(text);
		for (const value of values) if (normalized.includes(value)) return true;
		return false;
	}
	return { scan, containsValue };
}

export function prepareDraft(
	source: string | (z.infer<typeof workflowSchema> & { omitted?: string[] }),
	fileNames: readonly string[] = [],
): SkillDraft {
	// A model can turn a filename into prose or a slug without its extension.
	const stems = fileNames
		.map((name) => {
			const extension = name.lastIndexOf('.');
			return words(extension > 0 ? name.slice(0, extension) : name);
		})
		.filter((stem) => stem.trim());
	const omitted = new Set<string>();
	function safe(value: string) {
		const warnings = draftWarnings(value);
		const normalized = words(value);
		if (stems.some((stem) => normalized.includes(stem))) warnings.push('chat-specific references');
		if (/,\S[^,\n]*,\S/.test(value)) warnings.push('code or sample data');
		for (const warning of warnings) omitted.add(warning);
		return warnings.length === 0;
	}
	const lines =
		typeof source === 'string'
			? source
					.replaceAll(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, '`code`')
					.split(lineBreak)
					.filter((line) => line.trim())
			: source.steps;
	const records = recordRows(lines);
	const credentials = credentialScanner(omitted);
	const privateDescription = typeof source !== 'string' && credentials.scan(source.description);
	const clean: string[] = [];
	for (const [i, line] of lines.entries()) {
		const sensitive = credentials.scan(line);
		if (records[i]) omitted.add('code or sample data');
		if (!sensitive && !records[i] && safe(line)) clean.push(line.trim());
	}
	const {
		name,
		description,
		steps: candidates,
		omitted: previous,
	} = typeof source === 'string' ? responseSteps(clean) : { ...source, steps: clean };
	const steps = candidates.filter((step) => !credentials.containsValue(step));
	const safeMetadata = (value: string) => safe(value) && !credentials.containsValue(value);
	const safeDescription = !privateDescription && safeMetadata(description);
	const title =
		description && safeDescription
			? description
			: (steps[0] ?? 'Describe when to use the workflow.');
	const slug =
		(safeMetadata(name) && safeDescription && name) ||
		title
			.toLowerCase()
			.replace(/^[^a-z]+/, '')
			.replaceAll(/[^a-z0-9]+/g, '-')
			.slice(0, 64)
			.replace(/-$/, '');
	for (const label of previous ?? []) omitted.add(label);
	return {
		name: slug || 'project-workflow',
		description: title.slice(0, 160),
		steps,
		omitted: [...omitted],
	};
}
