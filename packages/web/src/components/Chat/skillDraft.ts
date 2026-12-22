import { draftResultSchema, draftSkillTool, prepareDraft } from '@marimo-hub/core/chat/skill-draft';
import type { SkillDraft } from '@marimo-hub/core/chat/skill-draft';
import type { ChatUIMessage, ChatSkillSummary } from '@/api/conversations';
import { isToolPart, readToolPreview } from './toolActivityModel';

export function skillDraftSource(
	message: ChatUIMessage,
	attachmentNames: readonly string[] = [],
): {
	proposal?: SkillDraft;
	workflow?: string;
} {
	if (message.role !== 'assistant') return {};
	let hasDraft = false;
	for (let i = message.parts.length - 1; i >= 0; i--) {
		const part = message.parts[i];
		if (!isToolPart(part) || part.toolName !== draftSkillTool) continue;
		hasDraft = true;
		if (part.state !== 'output-available') continue;
		const result = draftResultSchema.safeParse(readToolPreview(part.output));
		if (!result.success) continue;
		const proposal = prepareDraft(result.data, attachmentNames);
		if (proposal.steps.length > 0) return { proposal };
	}
	// A failed draft's summary and intermediate tool narration aren't workflow steps.
	if (hasDraft) return {};
	const workflow = message.parts
		.slice(message.parts.findLastIndex(isToolPart) + 1)
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('\n')
		.trim();
	return { workflow };
}

export function draftForReview(draft: SkillDraft, skills: ChatSkillSummary[]) {
	const { name, description, steps, omitted } = draft;
	const body = steps.map((step, i) => `${i + 1}. ${step}`).join('\n');
	return {
		omitted,
		similar: similarSkills(draft, skills),
		skill: {
			name,
			content: `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`,
		},
	};
}

function similarSkills(draft: SkillDraft, skills: ChatSkillSummary[]) {
	const words = (value: string) => new Set(value.toLowerCase().match(/[a-z0-9]{4,}/g));
	const terms = [...words(`${draft.name} ${draft.description}`)];
	const matches: { name: string; score: number }[] = [];
	for (const skill of skills) {
		const other = words(`${skill.name} ${skill.access.can_read ? (skill.description ?? '') : ''}`);
		const overlap = terms.filter((term) => other.has(term));
		const score = skill.name === draft.name ? Infinity : overlap.length;
		if (score > 0) matches.push({ name: skill.name, score });
	}
	return matches
		.sort((a, b) => b.score - a.score)
		.slice(0, 3)
		.map((item) => item.name);
}
