import { describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import type { CompletionSource } from '@codemirror/autocomplete';
import { json } from '@codemirror/lang-json';
import { schemaCompletion } from './schemaCompletion';
import { configurationExamples } from './configurationSchemas';
import type { ConfigurationSchema } from './configurationSchemas';
import { schemaWarnings } from './schemaWarnings';

async function completion(schema: ConfigurationSchema, text: string) {
	const pos = text.indexOf('|');
	const doc = text.replace('|', '');
	const state = EditorState.create({ doc, extensions: [json(), ...schemaCompletion(schema)] });
	const source = state.languageDataAt<CompletionSource>('autocomplete', pos)[0];
	const result = await source(new CompletionContext(state, pos, true));
	return { state, result };
}
async function complete(schema: ConfigurationSchema, text: string) {
	const { result } = await completion(schema, text);
	return result?.options.map((option) => option.label) ?? [];
}

describe('schema completion', () => {
	it('suggests top-level properties without repeating existing keys', async () => {
		expect(await complete('claude-settings', '{ | }')).toContain('permissions');
		expect(await complete('claude-settings', '{"model":"test", | }')).not.toContain('model');
	});
	it('suggests nested keys and enum values', async () => {
		expect(await complete('claude-settings', '{"permissions": { | }}')).toContain('allow');
		expect(await complete('opencode', '{"share": |}')).toContain('"manual"');
	});
	it('follows local references', async () => {
		expect(await complete('opencode', '{"permissions": [{ | }]}')).toContain('action');
		expect(await complete('opencode', '{"permissions": [{"effect": |}]}')).toContain('"ask"');
	});
	it('tolerates unfinished JSON', async () => {
		expect(await complete('claude-settings', '{"per|')).toContain('permissions');
	});
	it('keeps all examples valid against the bundled schemas', () => {
		for (const schema of Object.keys(configurationExamples) as ConfigurationSchema[])
			for (const example of configurationExamples[schema])
				expect(schemaWarnings(schema, example.value), example.label).toEqual([]);
	});
});

it.each([
	['opencode', '{"small_model": |}'],
	['opencode', '{"small_model": "custom/|"}'],
	['opencode', '{"command": {"review": {"template": "Review", "model": |}}}'],
	['claude-settings', '{"model": |}'],
] as const)('omits model catalog suggestions without fetching: %s %s', async (schema, text) => {
	const fetch = vi.spyOn(globalThis, 'fetch');
	try {
		expect(await complete(schema, text)).toEqual([]);
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
});

it('accepts custom model IDs while preserving type and format warnings', () => {
	expect(schemaWarnings('opencode', { small_model: 'custom/new-model' })).toEqual([]);
	expect(schemaWarnings('opencode', { small_model: 42 })).not.toEqual([]);
	expect(schemaWarnings('opencode', { model: 'custom/new-model' })).toEqual([]);
	expect(schemaWarnings('opencode', { model: 'missing-provider' })).not.toEqual([]);
});

it('ignores a pasted remote schema URL', async () => {
	const fetch = vi.spyOn(globalThis, 'fetch');
	try {
		expect(
			await complete('claude-settings', '{"$schema":"https://unknown.example/schema", |}'),
		).toContain('permissions');
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
});

it.each([
	['{ | }', 'username', { username: '' }],
	['{"share": |}', '"manual"', { share: 'manual' }],
	['{"per|"}', 'permissions', { permissions: [] }],
] as const)(
	'applies completions without duplicate quotes or snippet markers: %s',
	async (text, label, expected) => {
		const { state, result } = await completion('opencode', text);
		expect(result).not.toBeNull();
		const option = result!.options.find((item) => item.label === label)!;
		expect(option).toBeDefined();
		const view = new EditorView({ state });
		try {
			if (typeof option.apply === 'function')
				option.apply(view, option, result!.from, result!.to ?? result!.from);
			else
				view.dispatch({
					changes: {
						from: result!.from,
						to: result!.to ?? result!.from,
						insert: option.apply ?? option.label,
					},
				});
			expect(JSON.parse(view.state.doc.toString())).toEqual(expected);
		} finally {
			view.destroy();
		}
	},
);

it('places the cursor at an enum value after inserting its property', async () => {
	const { state, result } = await completion('opencode', '{ | }');
	const option = result!.options.find((item) => item.label === 'share')!;
	const view = new EditorView({ state });
	try {
		expect(typeof option.apply).toBe('function');
		if (typeof option.apply === 'function')
			option.apply(view, option, result!.from, result!.to ?? result!.from);
		const pos = view.state.selection.main.head;
		const text = view.state.doc.toString();
		expect(text).not.toMatch(/\$[0-9{]/);
		expect(await complete('opencode', `${text.slice(0, pos)}|${text.slice(pos)}`)).toContain(
			'"manual"',
		);
	} finally {
		view.destroy();
	}
});
