import { expect, it } from 'vitest';
import type { ChatUIMessage } from '@/api/conversations';
import { skillDraftSource } from './skillDraft';

const tool = {
	type: 'dynamic-tool',
	toolName: 'draft_skill',
	toolCallId: 'draft',
	input: {},
	state: 'output-available',
} as const;
const message = (output: unknown): ChatUIMessage => ({
	id: 'reply',
	role: 'assistant',
	parts: [{ ...tool, output }],
});
const draft = {
	name: 'compare-sales',
	description: 'Compare sales',
	steps: ['Check totals.'],
	omitted: [],
};

it.each([
	'{"name":"truncated…',
	{ code: 'INVALID_DRAFT' },
	{ ...draft, files: [] },
	{ ...draft, steps: [] },
])('ignores an incomplete or rejected draft preview', (output) => {
	expect(skillDraftSource(message(output)).proposal).toBeUndefined();
});

it('rechecks tool previews before showing a proposal from history', () => {
	const { proposal: result } = skillDraftSource(
		message({
			...draft,
			description: 'Contact ada@example.org',
			steps: ['Check totals.', 'Read sample.webp', 'Use Bearer private-value'],
		}),
	);
	expect(result?.steps).toEqual(['Check totals.']);
	expect(JSON.stringify(result)).not.toMatch(/example.org|sample.webp|private-value/);
});
