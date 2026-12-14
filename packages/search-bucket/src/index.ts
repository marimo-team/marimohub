import { sleep } from '@marimo-hub/core/duration';
import type { Metrics } from '@marimo-hub/core/ports/metrics';
import { noopMetrics } from '@marimo-hub/core/ports/metrics';
import {
	canClaimSearchBuild,
	sameSearchBuild,
	searchSnapshotDigest,
} from '@marimo-hub/core/search/build';
import { MAX_SEARCH_CANDIDATES } from '@marimo-hub/core/search/limits';
import { selectSearchCandidates } from '@marimo-hub/core/search/embeddings';
import { withAbortSignal } from '@marimo-hub/core/async';
import { SingleFlight } from '@marimo-hub/core/cache';
import { LRUCache } from 'lru-cache';
import type { Bucket } from '@marimo-hub/core/ports/bucket';
import { PreconditionFailedError } from '@marimo-hub/core/errors';
import { searchPaths } from '@marimo-hub/core/search/paths';
import {
	MAX_INDEX_BYTES,
	SearchSnapshotSchema,
	SearchHeadSchema,
	SearchBuildSchema,
	terms,
} from '@marimo-hub/core/search/contracts';
import type {
	SearchDocument,
	SearchRetriever,
	SearchSnapshotStore,
	SearchBuild,
	SearchHead,
	SearchScope,
	SearchSnapshot,
	SearchCandidatesRequest,
} from '@marimo-hub/core/search/contracts';

const MAX_PENDING_LOADS = 64;
const CLEANUP_DELETE_BATCH_SIZE = 10;

interface Cached {
	snapshot: SearchSnapshot;
	postings: Map<string, number[]>;
	bytes: number;
}

function* keywordMatches(
	documents: SearchDocument[],
	postings: Map<string, number[]>,
	query: string,
): Generator<SearchDocument> {
	const lists = terms(query)
		.map((term) => postings.get(term))
		.filter((list) => list !== undefined);
	if (lists.length === 0) return;
	if (lists.length === 1) {
		for (const i of lists[0]) yield documents[i];
		return;
	}

	// Rare terms can be ranked without visiting the rest of a large snapshot.
	if (lists.reduce((n, list) => n + list.length, 0) <= MAX_SEARCH_CANDIDATES) {
		const hits = new Map<number, number>();
		for (const list of lists) for (const i of list) hits.set(i, (hits.get(i) ?? 0) + 1);
		for (const [i] of [...hits].sort(([a, x], [b, y]) => y - x || a - b)) yield documents[i];
		return;
	}

	// Each term occurs at most once per document. Walk in snapshot order to preserve ties.
	const counts = new Uint16Array(documents.length);
	for (const list of lists) for (const i of list) counts[i]++;
	const groups: SearchDocument[][] = [];
	for (let i = 0; i < counts.length; i++) {
		const count = counts[i];
		if (count) (groups[count] ??= []).push(documents[i]);
	}
	for (let count = groups.length - 1; count > 0; count--) {
		if (groups[count]) yield* groups[count];
	}
}

export class BucketSearchIndex implements SearchRetriever, SearchSnapshotStore {
	private readonly cache: LRUCache<string, Cached>;
	private readonly loading = new SingleFlight<string, Cached>();
	constructor(
		private readonly bucket: Bucket,
		maxCacheBytes = 64 * 1024 * 1024,
		private readonly metrics: Metrics = noopMetrics,
	) {
		this.cache = new LRUCache({ maxSize: maxCacheBytes, sizeCalculation: (entry) => entry.bytes });
	}
	private async loadHead(scope: SearchScope, signal: AbortSignal) {
		signal.throwIfAborted();
		const paths = searchPaths.scope(scope);
		const object = await this.bucket.get(paths.head);
		signal.throwIfAborted();
		if (!object) return { revision: null, head: null };
		if (object.size > 4096) throw new Error('Search head exceeds budget');
		const head = SearchHeadSchema.parse(await object.json());
		if (head.key && head.key !== paths.snapshot(head.generation))
			throw new Error('Invalid search snapshot path');
		return { revision: object.etag, head };
	}
	private async writeHead(
		scope: SearchScope,
		head: SearchHead,
		revision: string | null,
		signal: AbortSignal,
	) {
		const body = JSON.stringify(SearchHeadSchema.parse(head));
		if (new TextEncoder().encode(body).length > 4096) throw new Error('Search head exceeds budget');
		signal.throwIfAborted();
		return this.bucket.put(
			searchPaths.scope(scope).head,
			body,
			revision === null ? { onlyIfNotExists: true } : { onlyIfEtagMatches: revision },
		);
	}
	async head(scope: SearchScope, signal: AbortSignal) {
		const { revision, head } = await this.loadHead(scope, signal);
		return {
			revision,
			build: head?.build,
			deleted: head?.deleted ?? false,
			digest: head?.digest,
			verifiedAt: head?.verified_at,
		};
	}
	async claim(scope: SearchScope, build: SearchBuild, signal: AbortSignal) {
		SearchBuildSchema.parse(build);
		const { revision, head } = await this.loadHead(scope, signal);
		if (head?.deleted || !canClaimSearchBuild(head?.build, build)) return null;
		if (sameSearchBuild(head?.build, build))
			return {
				revision,
				build,
				deleted: false,
				digest: head?.digest,
				verifiedAt: head?.verified_at,
			};
		signal.throwIfAborted();
		try {
			const result = await this.writeHead(
				scope,
				{
					schema_version: 1,
					generation: crypto.randomUUID(),
					deleted: false,
					key: null,
					...head,
					build,
					verified_at: undefined,
				},
				revision,
				signal,
			);
			return { revision: result.etag, build, deleted: false, digest: head?.digest };
		} catch (error) {
			if (error instanceof PreconditionFailedError) return null;
			throw error;
		}
	}
	async read(scope: SearchScope, signal: AbortSignal) {
		const { revision, head } = await this.loadHead(scope, signal);
		if (!head || head.deleted || !head.key) return { revision, snapshot: null };
		signal.throwIfAborted();
		const cached =
			this.cache.get(head.key) ?? (await withAbortSignal(this.loadSnapshot(head.key), signal));
		signal.throwIfAborted();
		return {
			revision,
			snapshot: cached.snapshot,
			postings: cached.postings,
			verifiedAt: head.verified_at,
		};
	}
	private loadSnapshot(key: string): Promise<Cached> {
		if (!this.loading.has(key) && this.loading.size >= MAX_PENDING_LOADS)
			return Promise.reject(new Error('Search snapshot loading capacity exceeded'));
		// Each caller cancels its own wait; immutable snapshot work is shared across callers.
		return this.loading.run(key, () => this.fetchSnapshot(key));
	}
	private async fetchSnapshot(key: string): Promise<Cached> {
		const body = await this.bucket.get(key);
		if (!body || body.size > MAX_INDEX_BYTES)
			throw new Error('Search snapshot unavailable or exceeds budget');
		const started = performance.now();
		const snapshot = SearchSnapshotSchema.parse(await body.json());
		const postings = new Map<string, number[]>();
		let yieldedAt = performance.now();
		for (const [index, document] of snapshot.documents.entries()) {
			for (const term of terms(`${document.title} ${document.text}`)) {
				const list = postings.get(term);
				if (list) list.push(index);
				else postings.set(term, [index]);
			}
			if (index % 128 === 127 && performance.now() - yieldedAt >= 8) {
				await sleep(0);
				yieldedAt = performance.now();
			}
		}
		this.metrics.histogram?.('search.snapshot.parse_ms', performance.now() - started);
		const cached = { snapshot, postings, bytes: body.size * 4 };
		this.cache.set(key, cached);
		return cached;
	}

	async publish(
		scope: SearchScope,
		snapshot: SearchSnapshot | null,
		revision: string | null,
		signal: AbortSignal,
	) {
		signal.throwIfAborted();
		const current = await this.loadHead(scope, signal);
		if (current.revision !== revision || (snapshot && current.head?.deleted)) return false;
		const generation = crypto.randomUUID();
		const paths = searchPaths.scope(scope);
		const key = snapshot ? paths.snapshot(generation) : null;
		let digest: string | undefined;
		if (snapshot && key) {
			const parsed = SearchSnapshotSchema.parse(snapshot);
			const serialized = JSON.stringify(parsed);
			if (new TextEncoder().encode(serialized).length > MAX_INDEX_BYTES)
				throw new Error('Search snapshot exceeds budget');
			digest = await searchSnapshotDigest(parsed);
			signal.throwIfAborted();
			await this.bucket.put(key, serialized, { onlyIfNotExists: true });
		}
		signal.throwIfAborted();
		try {
			await this.writeHead(
				scope,
				{
					schema_version: 1,
					generation,
					deleted: snapshot === null,
					key,
					build: current.head?.build,
					digest,
					verified_at: snapshot?.indexed_at,
				},
				revision,
				signal,
			);
			return true;
		} catch (error) {
			if (error instanceof PreconditionFailedError) return false;
			throw error;
		}
	}
	async touch(scope: SearchScope, revision: string, signal: AbortSignal) {
		const current = await this.loadHead(scope, signal);
		if (current.revision !== revision || !current.head?.key || current.head.deleted) return false;
		try {
			await this.writeHead(
				scope,
				{ ...current.head, verified_at: new Date().toISOString() },
				revision,
				signal,
			);
			return true;
		} catch (error) {
			if (error instanceof PreconditionFailedError) return false;
			throw error;
		}
	}
	async prune(scope: SearchScope, signal: AbortSignal): Promise<void> {
		const paths = searchPaths.scope(scope);
		const { revision, head } = await this.loadHead(scope, signal);
		signal.throwIfAborted();
		if (!head) return;
		const page = await this.bucket.list({ prefix: paths.snapshots, limit: 100 });
		signal.throwIfAborted();
		const expired = page.objects.filter(
			(item) => item.key !== head.key && Date.now() - item.uploaded.getTime() > 24 * 3_600_000,
		);
		if (expired.length === 0) return;
		signal.throwIfAborted();
		try {
			await this.writeHead(scope, { ...head, fence: crypto.randomUUID() }, revision, signal);
		} catch (error) {
			if (error instanceof PreconditionFailedError) return;
			throw error;
		}
		for (let offset = 0; offset < expired.length; offset += CLEANUP_DELETE_BATCH_SIZE) {
			signal.throwIfAborted();
			await this.bucket.delete(
				expired.slice(offset, offset + CLEANUP_DELETE_BATCH_SIZE).map((item) => item.key),
			);
		}
		signal.throwIfAborted();
	}

	async candidates(
		scope: SearchScope,
		{ query, kinds, embedding }: SearchCandidatesRequest,
		signal: AbortSignal,
	) {
		const loaded = await this.read(scope, signal);
		if (!loaded.snapshot) return { documents: [], partial: true };
		const { documents } = loaded.snapshot;
		const selected = selectSearchCandidates(
			keywordMatches(documents, loaded.postings, query),
			documents,
			{ kinds, embedding },
		);
		return {
			documents: selected.documents,
			indexedAt: loaded.snapshot.indexed_at,
			verifiedAt: loaded.verifiedAt,
			partial: loaded.snapshot.partial || selected.partial,
		};
	}
}
