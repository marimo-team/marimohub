import { withDeadline } from '../async';
import type { EmbeddingProvider, SearchCandidatesRequest, SearchDocument } from './contracts';
import { MAX_EMBEDDING_DIMENSIONS, MAX_SEARCH_CANDIDATES } from './limits';

export function validateEmbeddingVectors(
	vectors: unknown,
	expectedCount: number,
): asserts vectors is number[][] {
	if (!Array.isArray(vectors) || vectors.length !== expectedCount)
		throw new Error('Invalid embedding response');
	let dimensions: number | undefined;
	for (const vector of vectors) {
		if (
			!Array.isArray(vector) ||
			vector.length === 0 ||
			vector.length > MAX_EMBEDDING_DIMENSIONS ||
			vector.includes(undefined) ||
			!vector.every(Number.isFinite) ||
			!vector.some((value) => value !== 0) ||
			(dimensions !== undefined && vector.length !== dimensions)
		)
			throw new Error('Invalid embedding response');
		dimensions = vector.length;
	}
}

export async function embedWithDeadline(
	provider: EmbeddingProvider,
	texts: string[],
	options: { signal: AbortSignal; timeoutMs: number },
): Promise<number[][]> {
	const vectors = await withDeadline((signal) => provider.embed(texts, signal), {
		...options,
		timeoutError: () => new Error('Embedding deadline'),
	});
	validateEmbeddingVectors(vectors, texts.length);
	return vectors;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
	let dot = 0;
	let left = 0;
	let right = 0;
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i];
		left += a[i] * a[i];
		right += b[i] * b[i];
	}
	const norm = Math.sqrt(left) * Math.sqrt(right);
	return norm ? dot / norm : 0;
}

/** Positive-similarity documents in the query's embedding space, most similar first. */
export function topKBySimilarity(
	documents: Iterable<SearchDocument>,
	embedding: NonNullable<SearchDocument['embedding']>,
	k: number,
): SearchDocument[] {
	if (k <= 0) return [];
	const best: { document: SearchDocument; similarity: number }[] = [];
	for (const document of documents) {
		const vector = document.embedding;
		if (vector?.space !== embedding.space || vector.vector.length !== embedding.vector.length)
			continue;
		const similarity = cosineSimilarity(vector.vector, embedding.vector);
		if (!(similarity > 0) || (best.length === k && similarity <= best[k - 1].similarity)) continue;
		// Insert after equal scores to keep the original snapshot order at the cutoff.
		let low = 0;
		let high = best.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (best[mid].similarity < similarity) high = mid;
			else low = mid + 1;
		}
		best.splice(low, 0, { document, similarity });
		if (best.length > k) best.pop();
	}
	return best.map(({ document }) => document);
}

/**
 * Keyword and semantic candidates each keep at least half of the candidate budget; either side
 * may use the other's unused share. Only dropped keyword matches make the result partial:
 * semantic retrieval is top-K by definition. `keyword` must be ordered best-first (most distinct
 * query terms matched); the cut keeps its prefix.
 */
export function selectSearchCandidates(
	keyword: Iterable<SearchDocument>,
	documents: readonly SearchDocument[],
	{ kinds, embedding }: Pick<SearchCandidatesRequest, 'kinds' | 'embedding'>,
): { documents: SearchDocument[]; partial: boolean } {
	const admitted = (d: SearchDocument) => !kinds || kinds.includes(d.kind);
	const lexical: SearchDocument[] = [];
	const matched = embedding ? new Set<SearchDocument>() : undefined;
	let overflow = false;
	for (const document of keyword) {
		if (!admitted(document)) continue;
		// Even matches beyond the cutoff must be excluded from semantic retrieval.
		matched?.add(document);
		if (lexical.length < MAX_SEARCH_CANDIDATES) lexical.push(document);
		else {
			overflow = true;
			if (!embedding) break;
		}
	}
	if (!embedding) return { documents: lexical, partial: overflow };
	function* unmatched() {
		for (const document of documents) {
			if (admitted(document) && !matched!.has(document)) yield document;
		}
	}
	const semantic = topKBySimilarity(unmatched(), embedding, MAX_SEARCH_CANDIDATES);
	const semanticCount = Math.min(
		semantic.length,
		Math.max(MAX_SEARCH_CANDIDATES / 2, MAX_SEARCH_CANDIDATES - lexical.length),
	);
	const lexicalCount = Math.min(lexical.length, MAX_SEARCH_CANDIDATES - semanticCount);
	return {
		documents: [...lexical.slice(0, lexicalCount), ...semantic.slice(0, semanticCount)],
		partial: overflow || lexical.length > lexicalCount,
	};
}
