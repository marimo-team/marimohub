import type { SearchDocument } from './contracts';
import { terms, termMatches } from './contracts';
import { cosineSimilarity } from './embeddings';

const SNIPPET_LENGTH = 400;
const SNIPPET_CONTEXT = 100;

export function snippet(text: string, query: string) {
	const wanted = new Set(terms(query));
	const isMatch = (word: string) => wanted.has(word.normalize('NFC').toLowerCase());
	let first = 0;
	for (const token of termMatches(text)) {
		if (isMatch(token[0])) {
			first = token.index;
			break;
		}
	}
	// Include a full code point on each side to recognize tokens crossing either boundary.
	const offset = Math.max(0, first - SNIPPET_CONTEXT - 2);
	const excerpt = text.slice(offset, first + SNIPPET_LENGTH + 2);
	const tokens = [...termMatches(excerpt)];
	let start = Math.max(0, first - SNIPPET_CONTEXT - offset);
	const leading = tokens.find((m) => m.index < start && m.index + m[0].length > start);
	if (leading) start = leading.index + leading[0].length;
	// Offsets remain UTF-16 for browser highlights, without cutting a surrogate pair.
	if (start > 0 && /[\uDC00-\uDFFF]/u.test(excerpt[start] ?? '')) start++;
	let end = Math.min(excerpt.length, start + SNIPPET_LENGTH);
	const trailing = tokens.find((m) => m.index < end && m.index + m[0].length > end);
	if (trailing && trailing.index > start) end = trailing.index;
	if (/[\uDC00-\uDFFF]/u.test(excerpt[end] ?? '')) end--;
	const value = excerpt.slice(start, end);
	return {
		text: value,
		highlights: tokens
			.filter((m) => m.index >= start && m.index + m[0].length <= end && isMatch(m[0]))
			.slice(0, 200)
			.map((m) => ({ start: m.index - start, end: m.index - start + m[0].length })),
	};
}

function countMatches(text: string, wanted: readonly string[]): number {
	if (wanted.length === 0) return 0;
	const normalized = text.normalize('NFC').toLowerCase();
	if (wanted.length === 1 && !normalized.includes(wanted[0])) return 0;
	const missing = new Set(wanted);
	for (const match of termMatches(normalized)) {
		if (missing.delete(match[0]) && missing.size === 0) break;
	}
	return wanted.length - missing.size;
}

export function rank(
	documents: SearchDocument[],
	query: string,
	embedding?: { space: string; vector: number[] },
) {
	const wanted = terms(query);
	const rows = documents.map((document) => {
		const lexical = 3 * countMatches(document.title, wanted) + countMatches(document.text, wanted);
		const vector = document.embedding;
		let semantic = 0;
		if (
			embedding &&
			vector?.space === embedding.space &&
			vector.vector.length === embedding.vector.length
		)
			semantic = cosineSimilarity(vector.vector, embedding.vector);
		return { document, lexical, semantic, score: 0 };
	});
	for (const field of ['lexical', 'semantic'] as const)
		rows
			.filter((r) => r[field] > 0)
			.sort((a, b) => b[field] - a[field] || a.document.id.localeCompare(b.document.id))
			.forEach((r, i) => {
				r.score += 1 / (60 + i + 1);
			});
	return rows
		.filter((r) => r.score > 0)
		.sort((a, b) => b.score - a.score || a.document.id.localeCompare(b.document.id));
}
export function resourceHref(projectId: string, document: SearchDocument): string {
	const base = `/projects/${encodeURIComponent(projectId)}`;
	const ref = document.resource;
	if (ref.type === 'notebook') return `${base}/notebooks/${encodeURIComponent(ref.notebook_id)}`;
	if (document.kind === 'datasource') return `${base}/integrations`;
	const params = new URLSearchParams();
	if (ref.namespace) params.set('ns', ref.namespace.join('\u001f'));
	if (ref.table) params.set('table', ref.table);
	return `${base}/data/${encodeURIComponent(ref.integration_id)}${params.size > 0 ? `?${params}` : ''}`;
}
