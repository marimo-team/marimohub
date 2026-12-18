import { describe, expect, it } from 'vitest';
import { schedulingValidator } from './scheduling';

describe('Kubernetes scheduling allowlist', () => {
	it.each(['{', 'null', '{"label":{}}', '{"labels":{"queue":[]}}', '{"annotations":{"q":[1]}}'])(
		'rejects malformed configuration %s',
		(raw) => {
			expect(() => schedulingValidator(raw, {})).toThrow();
		},
	);

	it('counts keys across both kinds and accepts values at the byte and character limits', () => {
		const queue = 'x'.repeat(63);
		const note = 'é'.repeat(512);
		const labels = Object.fromEntries(
			Array.from({ length: 31 }, (_, i) => [`queue${i}`, ['', queue]]),
		);
		const annotations = { note: [note] };
		const validate = schedulingValidator(JSON.stringify({ labels, annotations }), {});
		validate({ labels: { queue0: '', queue30: queue }, annotations: { note } });
		expect(() =>
			schedulingValidator(
				JSON.stringify({ labels, annotations: { ...annotations, team: ['data'] } }),
				{},
			),
		).toThrow(/32 scheduling keys/);
	});

	it('budgets for the largest approved annotation together with template and identity metadata', () => {
		const raw = JSON.stringify({ annotations: { note: ['a'.repeat(1024), 'short'] } });
		const space = 256 * 1024 - 1024 - 1024 - 'note'.length - 'padding'.length;
		const build = (size: number) =>
			schedulingValidator(raw, {
				podTemplate: { metadata: { annotations: { padding: 'x'.repeat(size) } } },
			});
		expect(build(space)).toBeDefined();
		expect(() => build(space + 1)).toThrow(/Pod identity/);
	});
});
