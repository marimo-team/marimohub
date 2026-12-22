import { z } from 'zod';

export const draftSkillTool = 'draft_skill';

const credentialReference =
	/password|passphrase|passwd|secret|(?:access|auth|refresh)[ _-]?token|(?:api|private|access)[ _-]?key|authorization|credential|cookie/i;
const credentialField = `(?:${credentialReference.source}|token)`;
const assignment = new RegExp(credentialField + /["'*` \t]*(?:[:=]|\bis\b)/.source, 'i');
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
	return !!match && /^["'*`\s|>]*$/.test(line.slice(match.index + match[0].length));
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
	if (text.includes('\n')) {
		const lines = text.split('\n');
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

export function prepareDraft(
	source: string | (z.infer<typeof workflowSchema> & { omitted?: string[] }),
	attachmentNames: readonly string[] = [],
): SkillDraft {
	// A model can turn a filename into prose or a slug without its extension.
	const stems = attachmentNames
		.map((name) => words(name.replace(/\.[^.]+$/, '')))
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
					.split(/\r?\n/)
					.filter((line) => line.trim())
			: source.steps;
	const records = recordRows(lines);
	// A label can precede its value or an entire indented block, including across tool steps.
	const clean: string[] = [];
	let continuation = typeof source !== 'string' && startsCredentialBlock(source.description);
	if (continuation) omitted.add('possible credentials');
	for (const [i, line] of lines.entries()) {
		const isValue: boolean = continuation;
		const label = startsCredentialBlock(line);
		continuation = label || (isValue && /^\s/.test(lines[i + 1] ?? ''));
		if (label) omitted.add('possible credentials');
		if (records[i]) omitted.add('code or sample data');
		if (!label && !isValue && !records[i] && safe(line)) clean.push(line.trim());
	}
	const {
		name,
		description,
		steps,
		omitted: previous,
	} = typeof source === 'string' ? responseSteps(clean) : { ...source, steps: clean };
	const safeDescription = safe(description) && !startsCredentialBlock(description);
	const title =
		description && safeDescription
			? description
			: (steps[0] ?? 'Describe when to use the workflow.');
	const slug =
		(safe(name) && safeDescription && name) ||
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
