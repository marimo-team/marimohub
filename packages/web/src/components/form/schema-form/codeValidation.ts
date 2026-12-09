import { isRecord } from '@marimo-hub/core/validation';
import { parse } from 'smol-toml';
import { branchForValue, hintFor, isSecretNode } from './model';
import type { FieldHint, JsonSchemaNode, UiHints } from './model';

export type CodeLanguage = NonNullable<FieldHint['code_language']>;

export function parseConfiguration(value: string, language: CodeLanguage): unknown {
	return language === 'json' ? JSON.parse(value) : parse(value);
}

export function configurationError(value: string, language: CodeLanguage): string | undefined {
	if (value === '') return undefined;
	try {
		const parsed = parseConfiguration(value, language);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
			return 'Configuration must be an object.';
	} catch {
		// Parser exceptions can quote credentials from the document.
		return language === 'json'
			? 'Invalid JSON. Check quotes, commas, and matching braces.'
			: 'Invalid TOML. Check keys, quoted values, and table headers.';
	}
	return undefined;
}

export function validateCodeFields(
	node: JsonSchemaNode,
	value: unknown,
	hints: UiHints,
	path = '',
): Record<string, string> {
	const branch = branchForValue(node, value);
	if (branch) return validateCodeFields(branch, value, hints, path);
	if (isSecretNode(node)) return {};
	const language = hintFor(hints, path)?.code_language;
	if (language && typeof value === 'string') {
		const error = configurationError(value, language);
		return error ? { [path]: error } : {};
	}
	if (value === undefined || value === null) return {};
	const errors: Record<string, string> = {};
	if (node.type === 'object' && isRecord(value)) {
		for (const [key, child] of Object.entries(node.properties ?? {})) {
			Object.assign(
				errors,
				validateCodeFields(child, value[key], hints, path ? `${path}.${key}` : key),
			);
		}
	} else if (node.type === 'array' && Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			Object.assign(errors, validateCodeFields(node.items ?? {}, item, hints, `${path}[${index}]`));
		}
	}
	return errors;
}
