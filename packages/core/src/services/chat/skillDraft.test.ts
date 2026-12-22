import { expect, it } from 'vitest';
import { draftWarnings, prepareDraft, workflowSchema } from './skillDraft';

const draft = { name: 'compare-sales', description: 'Compare sales' };

it('drops pasted records, fenced content and private paths from a prose response', () => {
	const result = prepareDraft(
		[
			'# Check totals',
			'Normalize units.',
			'name,region,amount',
			'Alice,Europe,42',
			'Account: Jane Doe',
			'Read C:\\Users\\private\\input.webp',
			'~~~',
			'secret contents',
			'~~~',
			'Tokenize descriptions.',
		].join('\n'),
	);
	expect(result.steps).toEqual(['Normalize units.', 'Tokenize descriptions.']);
});

it.each([
	'## Password\nLemonPoppy!\nNormalize totals.',
	'**Access token**\nLemonPoppy!\nNormalize totals.',
	'Password:\nLemonPoppy!\nNormalize totals.',
	'## API key:\n\n  LemonPoppy!\n  MorePrivate!\nNormalize totals.',
	'Password: |\n  LemonPoppy!\n  MorePrivate!\nNormalize totals.',
	'password: |-\n  LemonPoppy!\nNormalize totals.',
	'  "api_key": >+2 # folded\r\n    LemonPoppy!\r\n\r\n    MorePrivate!\r\nNormalize totals.',
	'  - client_secret: |2-\n      LemonPoppy!\n      MorePrivate!\nNormalize totals.',
	'**Access token:**\n- LemonPoppy!\n- Normalize totals.',
])('removes credential continuations before deriving any draft field', (text) => {
	const result = prepareDraft(text);
	expect(result.omitted).toContain('possible credentials');
	expect(result.steps).toEqual(['Normalize totals.']);
	expect(result.name).toBe('normalize-totals');
	expect(result.description).toBe('Normalize totals.');
	expect(JSON.stringify(result)).not.toMatch(/lemonpoppy|moreprivate/i);
});

it.each([
	'First Name,Last Name,Region\nAlice Smith,New York,East\nBob Smith,Los Angeles,West',
	'"Full Name","City, State","Region"\n"Alice Smith","New York, NY","East"\n"Bob Smith","Los Angeles, CA","West"',
	'City,Sales Region\nNew York,North East\nLos Angeles,West Coast',
])('omits whole record blocks from responses and conversational drafts', (records) => {
	const steps = ['Normalize totals.', ...records.split('\n'), 'Report differences.'];
	const answer = prepareDraft(['# Analyze records', ...steps].join('\n'));
	const proposal = prepareDraft({ ...draft, steps });
	for (const result of [answer, proposal]) {
		expect(result.steps).toEqual(['Normalize totals.', 'Report differences.']);
		expect(result.omitted).toContain('code or sample data');
		expect(JSON.stringify(result)).not.toMatch(/smith|york|angeles|region/i);
	}
});

it('keeps prose containing commas and token analysis steps', () => {
	const steps = [
		'Count tokens per sentence',
		'Plot token frequency',
		'Compare means, medians, and ranges.',
	];
	expect(prepareDraft(steps.join('\n')).steps).toEqual(steps);
	expect(prepareDraft({ ...draft, steps }).steps).toEqual(steps);
});

it('distinguishes credential context from likely secrets in manual edits', () => {
	expect(draftWarnings('Count tokens per sentence. Plot token frequency.')).toEqual([]);
	expect(draftWarnings('Rotate the access token.')).toEqual(['credential references']);
	expect(draftWarnings('Token:\nLemonPoppy!')).toContain('possible credentials');
	expect(draftWarnings('Authorization: Bearer value')).toContain('possible credentials');
	expect(draftWarnings('api_key=DEMO_PLACEHOLDER')).toContain('possible credentials');
});

it('retains indentation until the entire labeled tool block has been removed', () => {
	const steps = ['Password: >-', '  LemonPoppy!', '  MorePrivate!', 'Normalize totals.  '];
	const result = prepareDraft(workflowSchema.parse({ ...draft, steps }));
	expect(result.steps).toEqual(['Normalize totals.']);
	expect(result.omitted).toContain('possible credentials');
	expect(workflowSchema.safeParse({ ...draft, steps: ['  '] }).success).toBe(false);
});

it('keeps consecutive instructions with commas in responses and tool input', () => {
	const steps = [
		'First, normalize the totals.',
		'Next, compare each region.',
		'Finally, summarize deviations.',
	];
	const response = steps.map((step, index) => `${index + 1}. ${step}`).join('\n');
	expect(prepareDraft(response).steps).toEqual(steps);
	expect(prepareDraft(workflowSchema.parse({ ...draft, steps })).steps).toEqual(steps);
	expect(draftWarnings(response)).toEqual([]);
});

it('filters attachment names, record headings and credential labels before deriving draft metadata', () => {
	const file = 'Raven_payroll.csv';
	const steps = ['Compare totals.'];
	for (const source of [
		'# Raven payroll\nCompare totals.',
		'# Alice Smith,New York,East\nCompare totals.',
		{ name: 'raven-payroll', description: 'Analyze Raven payroll', steps },
		{ name: 'alice-smith', description: 'Alice Smith,New York,East', steps },
		{ name: 'payroll', description: 'Password:', steps: ['LemonPoppy!', ...steps] },
	]) {
		const result = prepareDraft(source, [file]);
		expect(result.steps).toEqual(steps);
		expect(JSON.stringify(result)).not.toMatch(/raven|alice|york|lemonpoppy/i);
		expect(result.description).toBe('Compare totals.');
	}
});

it('omits credential values repeated outside the block in draft metadata or instructions', () => {
	const steps = ['password: |-', '  LemonPoppy!', 'Use LemonPoppy!', 'Compare totals.'];
	for (const source of [
		['# LemonPoppy!', ...steps].join('\n'),
		{ name: 'lemonpoppy', description: 'Use LemonPoppy!', steps },
	]) {
		const result = prepareDraft(source);
		expect(result.steps).toEqual(['Compare totals.']);
		expect(result.omitted).toContain('possible credentials');
		expect(JSON.stringify(result)).not.toMatch(/lemonpoppy/i);
	}
});

it.each([
	'password: |-\n  LemonPoppy!',
	'password:\n  |-\n    LemonPoppy!',
	'password: # credentials\r\n\r\n  >-\r\n    LemonPoppy!',
	'password=[Redacted]\n  LemonPoppy!',
	'password: !!str\n  LemonPoppy!',
])('checks multiline credential values before using draft metadata (%#)', (block) => {
	for (const source of [
		`# LemonPoppy!\n${block}\nCompare totals.`,
		{ name: 'lemonpoppy', description: 'Use LemonPoppy!', steps: [block, 'Compare totals.'] },
		{ name: 'lemonpoppy', description: block, steps: ['Use LemonPoppy!', 'Compare totals.'] },
	]) {
		expect(prepareDraft(source)).toEqual({
			name: 'compare-totals',
			description: 'Compare totals.',
			steps: ['Compare totals.'],
			omitted: ['possible credentials'],
		});
	}
});

it('filters a filename-derived slug even if the description is safe', () => {
	const result = prepareDraft(
		{ name: 'raven-payroll', description: 'Check totals', steps: ['Compare totals.'] },
		['Raven_Payroll.sql'],
	);
	expect(result).toMatchObject({ name: 'check-totals', omitted: ['chat-specific references'] });
});
