import { expect, it } from 'vitest';
import { createIntegrationId, UserId } from '../../ids';
import type { IntegrationDetail } from '../../ports/integrations';
import { prepareSkillUpdate, skillUpdateInput } from './skillUpdate';

it('preserves opaque config and skill metadata without mutating the source', () => {
	const sibling = { name: 'other', content: 'Stay', metadata: { hidden: true } };
	const target = { name: 'review', content: 'Before', tags: ['team'], ['__proto__']: 'opaque' };
	const detail: IntegrationDetail = {
		scope: 'project',
		kind: 'agent_context',
		id: createIntegrationId(),
		enabled: true,
		name: 'team',
		current_version: 4,
		created_at: '2026-01-01T00:00:00Z',
		updated_at: '2026-01-02T00:00:00Z',
		created_by: UserId.parse('author'),
		config: {
			allow_skill_updates_from_chat: true,
			future_setting: { list: [false, 0, null] },
			skills: [target, sibling],
		},
	};
	const before = structuredClone(detail);
	const input = skillUpdateInput.parse({
		integration_id: detail.id,
		skill_name: target.name,
		expected_revision: '4',
		content: 'After',
		reason: 'Clarify instructions',
	});
	expect(prepareSkillUpdate(detail, input)).toEqual({
		previousContent: 'Before',
		config: { ...before.config, skills: [{ ...target, content: 'After' }, sibling] },
	});
	expect(detail).toEqual(before);
});
