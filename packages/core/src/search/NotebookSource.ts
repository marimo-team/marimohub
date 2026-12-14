import { asRecord, isRecord } from '../internal/validation';
import { publicationArtifactKey } from '../services/content/localPublication';
import { MAX_SEARCH_TEXT_LENGTH } from './limits';
import { NotFoundError } from '../errors';
import { htmlText } from './text';
import type { Bucket } from '../ports/bucket';
import type { CatalogService } from '../services/catalog/CatalogService';
import type { NotebookService } from '../services/content/NotebookService';
import { assertNotMoving } from '../services/content/notebookMoveRecord';
import type { AuthorizationService } from '../services/authorization/AuthorizationService';
import type { AuthenticatedPrincipal } from '../ports/auth';
import type { Project, SnapshotNotebookEntry } from '../schema';
import { weakMemo } from '../cache';
import type { ResourceSecurityLabels } from '../securityLabels';
import { NotebookMetaSchema, SourceSchema } from '../schema';
import { paths } from '../paths';
import { resolveNotebookWorkspace } from '../integrations/workspaceFiles';
import { sha256Hex } from '../internal/sha256';
import { forEachWithConcurrency, mapWithConcurrency } from '../concurrency';
import type { SearchDocument, SearchSnapshot, SearchSource } from './contracts';

const MAX_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_HTML_LENGTH = 32 * 1024;
const PAGE_SIZE = 25;

const orderedNotebooks = weakMemo((entries: readonly SnapshotNotebookEntry[]) =>
	entries.filter((entry) => entry.status !== 'deleted').sort((a, b) => a.id.localeCompare(b.id)),
);

const documentsByNotebook = weakMemo((previous: SearchSnapshot) => {
	const groups = new Map<string, SearchDocument[]>();
	for (const document of previous.documents) {
		if (document.resource.type !== 'notebook') continue;
		const id = document.resource.notebook_id;
		const group = groups.get(id);
		if (group) group.push(document);
		else groups.set(id, [document]);
	}
	return groups;
});

export class NotebookSource implements SearchSource {
	readonly revision = 5;
	readonly id = 'notebooks';
	readonly embeddable = true;
	readonly incremental = true;
	readonly kinds = ['notebook', 'code', 'output'] as const;
	constructor(
		private readonly bucket: Bucket,
		private readonly catalog: CatalogService,
		private readonly notebooks: NotebookService,
		private readonly authz: AuthorizationService,
	) {}
	private async source(
		project: Project,
		notebookId: Parameters<NotebookService['getNotebookMeta']>[1],
		signal: AbortSignal,
	) {
		signal.throwIfAborted();
		const nb = paths.project(project.id).notebook(notebookId);
		const [metaObject, sourceObject] = await Promise.all([
			this.bucket.get(nb.meta),
			this.bucket.get(nb.source),
		]);
		if (!metaObject) throw new NotFoundError('Notebook metadata is missing');
		if (metaObject.size > MAX_ARTIFACT_BYTES)
			throw new Error('Notebook metadata exceeds the read budget');
		const meta = NotebookMetaSchema.parse(await metaObject.json());
		if (meta.id !== notebookId || meta.project_id !== project.id)
			throw new Error('Notebook identity mismatch');
		assertNotMoving(meta, notebookId);
		if (meta.status === 'deleted' || meta.preview) return null;
		if (!sourceObject || sourceObject.size > MAX_ARTIFACT_BYTES)
			throw new Error('Notebook source is missing or exceeds the read budget');
		const source = SourceSchema.parse(await sourceObject.json());
		const { codeKey } = resolveNotebookWorkspace(nb, source, meta.workspace_generation);
		const publication =
			source.type === 'local'
				? source.publication?.versions.find(
						(version) => version.version_id === source.current_version_id,
					)
				: undefined;
		const outputKey =
			source.current_version_id &&
			(!(source.type === 'local' && source.publication) || publication?.session_snapshot)
				? publicationArtifactKey(
						project.id,
						notebookId,
						source.current_version_id,
						'session',
						publication?.session_snapshot,
					)
				: undefined;
		const [code, session] = await Promise.all([
			codeKey ? this.bucket.head(codeKey) : null,
			outputKey ? this.bucket.head(outputKey) : null,
		]);
		const output =
			session ??
			(this.notebooks.htmlSnapshots &&
			source.current_version_id &&
			(!(source.type === 'local' && source.publication) || publication?.html_snapshot)
				? await this.bucket.head(
						publicationArtifactKey(
							project.id,
							notebookId,
							source.current_version_id,
							'html',
							publication?.html_snapshot,
						),
					)
				: null);
		return {
			meta,
			code,
			output,
			reusable: [metaObject, sourceObject, code, output].every((object) => !object || object.etag),
			fingerprint: await sha256Hex(
				JSON.stringify([
					this.revision,
					metaObject.etag,
					source.type === 'local' && source.publication
						? { ...source, publication: undefined }
						: sourceObject.etag,
					code?.key,
					code?.etag,
					output?.key,
					output?.etag,
				]),
			),
		};
	}
	async page(
		project: Project,
		cursor: string | undefined,
		signal: AbortSignal,
		previous?: SearchSnapshot | null,
	) {
		signal.throwIfAborted();
		const current = await this.catalog.getCurrentSnapshotEntry();
		const entries = current.byProjectId.get(project.id)?.notebooks;
		const batch: SnapshotNotebookEntry[] = [];
		let more = false;
		// Keep the cursor's existing string comparison even for legacy IDs whose locale order differs.
		for (const entry of entries ? orderedNotebooks(entries) : []) {
			if (cursor && entry.id <= cursor) continue;
			if (batch.length === PAGE_SIZE) {
				more = true;
				break;
			}
			batch.push(entry);
		}
		const reusable = previous ? documentsByNotebook(previous) : undefined;
		let partial = false;
		const loadNotebook = async (entry: SnapshotNotebookEntry) => {
			try {
				const source = await this.source(project, entry.id, signal);
				if (!source) return [];
				const old = reusable?.get(entry.id);
				const stored = old?.[0] && parseNotebookFingerprint(old[0].fingerprint);
				if (
					source.reusable &&
					old &&
					stored?.content === source.fingerprint &&
					stored.count === old.length &&
					(stored.coverage === 'complete' || stored.coverage === 'partial') &&
					old.every((doc) => doc.fingerprint === old[0].fingerprint)
				) {
					partial ||= stored.coverage === 'partial';
					return old;
				}
				let incomplete = false;
				let retry = false;
				const truncated = () => {
					incomplete = true;
				};
				const base = {
					resource: { type: 'notebook' as const, notebook_id: entry.id },
					title: source.meta.title.slice(0, 256),
					fingerprint: source.fingerprint,
				};
				const notebookText = `${source.meta.title}\n${boundedHtmlText(source.meta.description, truncated)}`;
				incomplete ||= notebookText.length > MAX_SEARCH_TEXT_LENGTH;
				const docs: SearchDocument[] = [
					{
						...base,
						id: `${entry.id}:notebook`,
						kind: 'notebook',
						text: notebookText.slice(0, MAX_SEARCH_TEXT_LENGTH),
					},
				];
				for (const kind of ['code', 'output'] as const) {
					const head = source[kind];
					if (!head) continue;
					if (head.size > MAX_ARTIFACT_BYTES) {
						incomplete = true;
						continue;
					}
					signal.throwIfAborted();
					const object = await this.bucket.get(head.key);
					if (!object || object.etag !== head.etag || object.size > MAX_ARTIFACT_BYTES) {
						incomplete = retry = true;
						continue;
					}
					let text = await object.text();
					if (kind === 'output') {
						try {
							text = head.key.endsWith('/session.json')
								? savedOutputText(text, truncated)
								: boundedHtmlText(text, truncated);
						} catch {
							incomplete = retry = true;
							continue;
						}
					}
					incomplete ||= text.length > MAX_SEARCH_TEXT_LENGTH;
					if (text)
						docs.push({
							...base,
							id: `${entry.id}:${kind}`,
							kind,
							text: text.slice(0, MAX_SEARCH_TEXT_LENGTH),
						});
				}
				const coverage = retry ? 'retry' : incomplete ? 'partial' : 'complete';
				const fingerprint = `${source.fingerprint}:${docs.length}:${coverage}`;
				for (const doc of docs) doc.fingerprint = fingerprint;
				partial ||= incomplete;
				return docs;
			} catch {
				signal.throwIfAborted();
				partial = true;
				return [];
			}
		};
		const groups = await mapWithConcurrency(batch, 4, loadNotebook, { signal });
		return {
			documents: groups.flat(),
			cursor: more ? batch.at(-1)!.id : undefined,
			partial,
		};
	}
	async validate(
		project: Project,
		documents: SearchDocument[],
		principal: AuthenticatedPrincipal,
		phase: 'rank' | 'return',
		signal: AbortSignal,
	) {
		signal.throwIfAborted();
		// SearchService checks the selected page before exposing any results.
		if (phase === 'rank')
			return { documents: await this.rankable(project, documents, principal), partial: false };
		const ids = [
			...new Set(
				documents.flatMap((d) => (d.resource.type === 'notebook' ? [d.resource.notebook_id] : [])),
			),
		];
		const allowed = new Map<string, string>();
		await forEachWithConcurrency(
			ids,
			8,
			async (id) => {
				try {
					const current = await this.source(project, id, signal);
					if (!current) return;
					const decision = await this.authz.authorize(principal, 'project.read', {
						kind: 'project',
						project,
						notebookLabels: current.meta.security_labels,
					});
					if (!decision.allowed) return;
					signal.throwIfAborted();
					allowed.set(id, current.fingerprint);
				} catch (error) {
					signal.throwIfAborted();
					if (!(error instanceof NotFoundError)) throw error;
				}
			},
			{ signal },
		);
		const validated = documents.filter(
			(d) =>
				d.resource.type === 'notebook' &&
				allowed.has(d.resource.notebook_id) &&
				allowed.get(d.resource.notebook_id) === parseNotebookFingerprint(d.fingerprint).content,
		);
		return { documents: validated, partial: validated.length !== documents.length };
	}
	/**
	 * Drops moving notebooks and those whose snapshot label overrides the principal cannot satisfy,
	 * so hidden hits do not take ranked slots. Indeterminate projections stay for the authoritative
	 * return check.
	 */
	private async rankable(
		project: Project,
		documents: SearchDocument[],
		principal: AuthenticatedPrincipal,
	) {
		const entries = (await this.catalog.getCurrentSnapshotEntry()).byProjectId.get(
			project.id,
		)?.notebooks;
		const hidden = new Set<string>();
		const known = new Map<string, ResourceSecurityLabels>();
		for (const entry of entries ?? [])
			if (entry.moving) hidden.add(entry.id);
			else if (entry.security_labels && !entry.security_labels_pending)
				known.set(entry.id, entry.security_labels);
		const ids = [
			...new Set(
				documents.flatMap((d) =>
					d.resource.type === 'notebook' && known.has(d.resource.notebook_id)
						? [d.resource.notebook_id]
						: [],
				),
			),
		];
		if (ids.length > 0) {
			const satisfied = await this.authz.projectLabelConstraints(
				principal,
				ids.map((id) => known.get(id)!),
			);
			for (const [i, id] of ids.entries()) if (!satisfied[i]) hidden.add(id);
		}
		if (hidden.size === 0) return documents;
		return documents.filter(
			(d) => d.resource.type !== 'notebook' || !hidden.has(d.resource.notebook_id),
		);
	}
}

// Group size detects incomplete snapshots. Coverage distinguishes truncation from failed reads.
function parseNotebookFingerprint(value: string) {
	const [content, count, coverage] = value.split(':');
	return { content, count: Number(count), coverage };
}

function boundedHtmlText(value: string, truncated: () => void): string {
	if (value.length > MAX_HTML_LENGTH) truncated();
	return htmlText(value.slice(0, MAX_HTML_LENGTH));
}

export function savedOutputText(text: string, truncated: () => void = () => {}): string {
	const session = asRecord(JSON.parse(text));
	if (!Array.isArray(session?.cells)) return '';
	const out: string[] = [];
	let remaining = MAX_HTML_LENGTH;
	for (const cell of session.cells) {
		if (!isRecord(cell) || !Array.isArray(cell.outputs)) continue;
		for (const output of cell.outputs) {
			if (!isRecord(output) || output.type !== 'data' || !isRecord(output.data)) continue;
			const plain = output.data['text/plain'];
			const html = output.data['text/html'];
			const value = typeof plain === 'string' ? plain : html;
			if (typeof value !== 'string') continue;
			if (value.length > remaining) truncated();
			if (remaining === 0) continue;
			const bounded = value.slice(0, remaining);
			out.push(typeof plain === 'string' ? bounded : htmlText(bounded));
			remaining -= bounded.length;
		}
	}
	return out.join('\n');
}
