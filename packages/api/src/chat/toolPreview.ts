import { isRecord } from '@marimo-hub/core/validation';
import { z } from 'zod';
import { CHAT_LIMITS } from '@marimo-hub/core/chat';

// Previews are what the UI shows and what the conversation record keeps. They
// omit general payload fields and redact credential-like values. Table outputs
// have a separate bounded preview for the transcript.
// Keys are split into words (snake, kebab, camel) and matched whole, so
// `access_token` and `apiKey` are redacted while `tokens` or `security` are not.
const PRIVATE_WORDS = new Set([
	'password',
	'passwd',
	'passphrase',
	'secret',
	'privatekey',
	'accesskey',
	'token',
	'credential',
	'credentials',
	'authorization',
	'cookie',
	'apikey',
	'sessionkey',
	'connectionstring',
	'dsn',
	'url',
	'uri',
]);
function isPrivateKey(key: string): boolean {
	const words = key
		.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(/[\s_-]+/)
		.filter(Boolean);
	return words.some(
		(word, index) =>
			PRIVATE_WORDS.has(word) ||
			(index + 1 < words.length && PRIVATE_WORDS.has(word + words[index + 1])),
	);
}
const PAYLOAD_FIELD =
	/^(?:code|command|source|source_code|notebook_code|python_code|sql|content|stdout|stderr|stderrTail|query|prompt|reasoning|data|rows|records|values)$/i;
const MAX_PREVIEW = CHAT_LIMITS.previewCharacters;
const PYTHON_ERROR_TYPES = new Set([
	'AssertionError',
	'AttributeError',
	'EOFError',
	'Exception',
	'FileExistsError',
	'FileNotFoundError',
	'ImportError',
	'IndentationError',
	'IndexError',
	'KeyError',
	'ModuleNotFoundError',
	'NameError',
	'NotImplementedError',
	'OSError',
	'OverflowError',
	'PermissionError',
	'RecursionError',
	'RuntimeError',
	'StopIteration',
	'SyntaxError',
	'TabError',
	'TimeoutError',
	'TypeError',
	'UnboundLocalError',
	'UnicodeError',
	'UnicodeDecodeError',
	'UnicodeEncodeError',
	'ValueError',
	'ZeroDivisionError',
]);

/** The last Python exception class named in a failed execution's stderr. */
function pythonErrorType(value: unknown): string | undefined {
	if (
		value === null ||
		typeof value !== 'object' ||
		!('success' in value) ||
		value.success !== false ||
		!('stderr' in value) ||
		typeof value.stderr !== 'string'
	)
		return;
	let errorType: string | undefined;
	for (const match of value.stderr.slice(-64000).matchAll(/^([A-Za-z][A-Za-z0-9_]*):/gm))
		if (PYTHON_ERROR_TYPES.has(match[1])) errorType = match[1];
	return errorType;
}

const PRIVATE_KEY_BLOCK =
	/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g;

const SECRET_ASSIGNMENT =
	/\b((?:[a-z][a-z0-9_]*_)?(?:password|passwd|passphrase|(?:client[_-]?)?secret|(?:(?:access|refresh|id)[_-]?)?token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|authorization))\b\s*[=:]\s*(?:"(?:\\[^\n]|[^"\\\n])*"?|'(?:\\[^\n]|[^'\\\n])*'?|(?!\[Redacted\])[^\s"',;&]+)/gi;

const QUOTED_FIELD =
	/(["'])([\w-]+)\1(\s*:\s*)("(?:\\[^\n]|[^"\\\n])*"?|'(?:\\[^\n]|[^'\\\n])*'?|[^\s"'{}[\],]+)/g;

// Inline masking can consume just a YAML scalar marker, leaving the indented value exposed.
function redactCredentialBlocks(text: string) {
	if (!text.includes(':') || !/[\r\n]/.test(text)) return text;
	const lines = text.split(/\r?\n|\r/);
	const output: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const field = /^([ \t]*(?:-[ \t]+)?)(["']?)([\w.-]+(?: [\w.-]+)*)\2[ \t]*:/.exec(line);
		if (field && isPrivateKey(field[3].replaceAll('.', '_'))) {
			let end = i + 1;
			while (end < lines.length) {
				const child = lines[end];
				if (child.trim() && child.length - child.trimStart().length <= field[1].length) break;
				end++;
			}
			if (end > i + 1) {
				output.push(`${field[0]} [Redacted]`);
				i = end - 1;
				continue;
			}
		}
		output.push(line);
	}
	return output.length === lines.length ? text : output.join('\n');
}

/** Mask inline credentials in free text; links survive so the model can still use them. */
export function redactSecretText(value: string): string {
	return redactCredentialBlocks(value)
		.replaceAll(PRIVATE_KEY_BLOCK, '[Redacted]')
		.replaceAll(QUOTED_FIELD, (field, quote: string, key: string, separator: string) =>
			isPrivateKey(key) ? `${quote}${key}${quote}${separator}${quote}[Redacted]${quote}` : field,
		)
		.replaceAll(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [Redacted]')
		.replaceAll(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, '[Redacted]')
		.replaceAll(SECRET_ASSIGNMENT, '$1=[Redacted]')
		.replaceAll(/([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s"'/@]+@/gi, '$1[Redacted]@');
}

/** Previews additionally drop links: stored transcripts should not point at internal hosts. */
export function redactPreviewText(value: string): string {
	return redactSecretText(value).replaceAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, '[URL omitted]');
}

/** Table rows are positional, so key-based redaction misses credential-named columns. */
function redactTableRows(columns: unknown[], rows: unknown[]): unknown[] {
	const hidden = columns.map((name) => typeof name === 'string' && isPrivateKey(name));
	if (!hidden.includes(true)) return rows;
	return rows.map((row) =>
		Array.isArray(row) ? row.map((cell, index) => (hidden[index] ? '[Redacted]' : cell)) : row,
	);
}

/** Consent cards and saved observations keep the bounded payload with credentials masked. */
export function redactSecrets(value: unknown): unknown {
	if (typeof value === 'string') return redactSecretText(value);
	if (Array.isArray(value)) return value.map(redactSecrets);
	if (isRecord(value)) {
		const record = value;
		const table =
			Array.isArray(record.columns) && Array.isArray(record.rows)
				? { ...record, rows: redactTableRows(record.columns, record.rows) }
				: record;
		return Object.fromEntries(
			Object.entries(table).map(([key, child]) => [
				key,
				isPrivateKey(key) ? '[Redacted]' : redactSecrets(child),
			]),
		);
	}
	return value;
}

/** Short, redacted failure line for a tool error. */
export function toolErrorSummary(value: unknown): string | undefined {
	if (typeof value === 'string') return redactPreviewText(value.split('\n', 1)[0]).slice(0, 160);
	if (
		value === null ||
		typeof value !== 'object' ||
		!('message' in value) ||
		typeof value.message !== 'string'
	)
		return;
	const code = 'code' in value && typeof value.code === 'string' ? `${value.code}: ` : '';
	return toolErrorSummary(`${code}${value.message}`);
}

export function toolPreview(value: unknown): string {
	let remaining = MAX_PREVIEW;
	const visit = (item: unknown, depth: number): unknown => {
		if (remaining <= 0 || depth > 5) return '[Omitted]';
		if (typeof item === 'string') {
			const sanitized = redactPreviewText(item);
			const limit = Math.min(400, remaining);
			remaining -= Math.min(sanitized.length, limit);
			return sanitized.length > limit ? `${sanitized.slice(0, limit)}…` : sanitized;
		}
		if (Array.isArray(item)) return item.slice(0, 8).map((child) => visit(child, depth + 1));
		if (item !== null && typeof item === 'object') {
			return Object.fromEntries(
				Object.entries(item)
					.slice(0, 20)
					.map(([key, child]) => {
						remaining -= key.length;
						const isErrorCode =
							key === 'code' && typeof child === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/.test(child);
						if (isPrivateKey(key) || (PAYLOAD_FIELD.test(key) && !isErrorCode))
							return [key, '[Redacted or omitted]'];
						return [key, visit(child, depth + 1)];
					}),
			);
		}
		remaining -= String(item).length;
		return item;
	};
	const errorType = pythonErrorType(value);
	const previewValue =
		errorType && value !== null && typeof value === 'object'
			? { ...value, error_type: errorType }
			: value;
	const preview = JSON.stringify(visit(previewValue, 0), null, 2) ?? '';
	return preview.length > MAX_PREVIEW ? `${preview.slice(0, MAX_PREVIEW - 1)}…` : preview;
}

/**
 * Widest array or object the model receives. Paged tools are clamped to this `limit`; a page
 * cut by the character budget loses its `next_cursor`.
 */
export const MODEL_OUTPUT_ITEMS = 100;
const MODEL_OUTPUT_CHARACTERS = 20000;
const SMALL_SCALAR_CHARACTERS = 256;

function isSmallScalar(key: string, value: unknown): boolean {
	if (typeof value === 'string')
		return key === 'next_cursor' || value.length <= SMALL_SCALAR_CHARACTERS;
	return value === null || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Cap what the model receives from a tool: long strings, deep nesting, and wide
 * arrays are trimmed and the trimmed paths are listed so the model knows.
 */
export function boundedOutput(data: Record<string, unknown>): Record<string, unknown> {
	let remaining = MODEL_OUTPUT_CHARACTERS;
	let pageCut = false;
	const truncated: string[] = [];
	const visit = (value: unknown, path: string, depth: number): unknown => {
		if (remaining <= 0 || depth > 12) {
			truncated.push(path);
			return '[Content omitted]';
		}
		if (typeof value === 'string') {
			const limit = Math.min(12000, remaining);
			remaining -= Math.min(value.length, limit);
			if (value.length > limit) {
				truncated.push(path);
				return `${value.slice(0, limit)}\n[Remaining content omitted]`;
			}
			return value;
		}
		if (Array.isArray(value)) {
			if (value.length > MODEL_OUTPUT_ITEMS) truncated.push(path);
			return value
				.slice(0, MODEL_OUTPUT_ITEMS)
				.map((entry, index) => visit(entry, `${path}[${index}]`, depth + 1));
		}
		if (value !== null && typeof value === 'object') {
			if (Object.keys(value).length > MODEL_OUTPUT_ITEMS) truncated.push(path);
			return Object.fromEntries(
				Object.entries(value)
					.slice(0, MODEL_OUTPUT_ITEMS)
					.map(([key, child]) => {
						remaining -= key.length;
						return [key, visit(child, `${path}.${key}`, depth + 1)];
					}),
			);
		}
		remaining -= String(value).length;
		return value;
	};
	// Upstream cursors are opaque, so a page cut by the budget keeps only its whole items and
	// drops `next_cursor`, which would otherwise skip the cut items.
	const page = (items: unknown[], path: string): unknown[] => {
		const kept: unknown[] = [];
		for (const [index, entry] of items.slice(0, MODEL_OUTPUT_ITEMS).entries()) {
			const before = truncated.length;
			const item = visit(entry, `${path}[${index}]`, 2);
			if (remaining <= 0 && truncated.length > before) {
				truncated.length = before;
				pageCut = true;
				break;
			}
			kept.push(item);
		}
		if (pageCut || items.length > MODEL_OUTPUT_ITEMS) truncated.push(path);
		return kept;
	};
	// A cut cursor or count is unusable, so small top-level scalars bypass the budget.
	const output: Record<string, unknown> = {};
	const entries = Object.entries(data);
	if (entries.length > MODEL_OUTPUT_ITEMS) truncated.push('$');
	for (const [key, child] of entries.slice(0, MODEL_OUTPUT_ITEMS)) {
		remaining -= key.length;
		if (isSmallScalar(key, child)) output[key] = child;
		else if (Array.isArray(child) && 'next_cursor' in data) output[key] = page(child, `$.${key}`);
		else output[key] = visit(child, `$.${key}`, 1);
	}
	if (pageCut) delete output.next_cursor;
	if (truncated.length > 0) output.truncated_paths = truncated.slice(0, 30);
	return output;
}

const TableOutput = z.object({
	columns: z.array(z.string()),
	rows: z.array(z.union([z.array(z.unknown()), z.literal('[Content omitted]')])),
	truncated: z.boolean().optional(),
	truncated_paths: z.array(z.string()).optional(),
});

export function toolOutputPreview(value: unknown): string {
	const parsed = TableOutput.safeParse(value);
	if (!parsed.success) return toolPreview(value);
	const data = parsed.data;
	let contentTruncated = false;
	const shorten = (text: string, limit: number) => {
		const redacted = redactPreviewText(text);
		if (redacted.length > limit) contentTruncated = true;
		return redacted.slice(0, limit);
	};
	const columns = data.columns.slice(0, 50).map((name) => shorten(name, 100));
	const rows = redactTableRows(data.columns, data.rows.slice(0, 100))
		.filter((row) => Array.isArray(row))
		.map((row) => {
			if (row.length !== data.columns.length) contentTruncated = true;
			return columns.map((_, index) => {
				const cell = row[index];
				if (cell === null || cell === undefined) return null;
				if (typeof cell === 'number' || typeof cell === 'boolean') return cell;
				if (typeof cell === 'string') return shorten(cell, 200);
				contentTruncated = true;
				return '[Omitted]';
			});
		});
	const output = {
		columns,
		rows,
		truncated:
			contentTruncated ||
			data.truncated === true ||
			!!data.truncated_paths?.length ||
			data.rows.length > rows.length ||
			data.columns.length > columns.length,
	};
	while (JSON.stringify(output).length > MAX_PREVIEW && rows.length > 0) {
		rows.pop();
		output.truncated = true;
	}
	if (JSON.stringify(output).length > MAX_PREVIEW) return toolPreview(value);
	return JSON.stringify(output);
}
