import { z } from 'zod';
import type { HostEvent, HostReply } from './events';

export const MAX_RENDER_BYTES = 8 * 1024 * 1024;
const id = z.string().min(1).max(256);
const display = z.object({ mimetype: z.string(), data: z.string() });
const position = z.object({
	line: z.number().int().nonnegative(),
	character: z.number().int().nonnegative(),
});
const range = z.object({ start: position, end: position });
const related = z.array(z.object({ cell_id: id, message: z.string(), range: range.nullable() }));
const cell = z.object({
	id,
	notebook_id: id,
	code: z.string(),
	name: z.string(),
	config: z.object({
		column: z.number().nullable(),
		disabled: z.boolean(),
		hide_code: z.boolean(),
		expand_output: z.boolean(),
	}),
	etag: id,
	code_fingerprint: id,
	version: z.number().int().nonnegative(),
});
const document = z.object({
	notebook_id: id,
	order: z.array(id).max(10_000),
	app_config: z.record(z.string(), z.unknown()),
	etag: id,
	saved_etag: id.nullable(),
	order_etag: id,
	app_config_etag: id,
	version: z.number().int().nonnegative(),
});
const outcome = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('value'), display: display.nullable() }),
	z.object({ kind: z.literal('interrupted') }),
	z.object({ kind: z.literal('skipped'), message: z.string(), reason: z.string(), related }),
	z.object({
		kind: z.literal('error'),
		error: z.object({
			kind: z.string(),
			message: z.string(),
			name: z.string().nullable(),
			source: z.string().nullable(),
			severity: z.string(),
			traceback: display.nullable(),
			range: range.nullable(),
			related,
		}),
	}),
]);
const revision = z.object({ execution: id, update: z.number().int().nonnegative() });
const variable = z.object({ execution_id: id, name: z.string(), revision });
const execution = z.object({
	id,
	cell_id: id,
	code_fingerprint: id,
	status: z.literal('completed'),
	outcome: outcome.nullable(),
	started_at: z.string().nullable(),
	completed_at: z.string(),
	runtime_id: z.null(),
	run_id: z.null(),
	caused_by: z.null(),
	code: z.null(),
	depends_on: z.record(z.string(), revision.nullable()),
});
const consoleItem = z.object({
	id,
	execution_id: id,
	seq: z.number().int().nonnegative(),
	name: z.enum(['stdout', 'stderr']),
	text: z.string(),
});
const displayItem = display.extend({ id, execution_id: id, seq: z.number().int().nonnegative() });

export const RenderSnapshotSchema = z.object({
	format: z.literal(1),
	captured_at: z.iso.datetime(),
	source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
	marimo_version: z.string().min(1).max(256),
	document,
	cells: z.array(cell).max(10_000),
	executions: z.array(execution).max(10_000),
	console: z.array(consoleItem).max(20_000),
	displays: z.array(displayItem).max(20_000),
});
export type RenderSnapshot = z.infer<typeof RenderSnapshotSchema>;
export const RenderArtifactSchema = RenderSnapshotSchema.omit({ captured_at: true });

function currentExecutions(candidates: RenderSnapshot['executions'], variables: unknown[]) {
	const bindings = new Map<string, Map<string, z.infer<typeof variable>>>();
	for (const value of variables) {
		const binding = variable.parse(value);
		const named = bindings.get(binding.name) ?? new Map();
		if (named.has(binding.revision.execution)) throw new Error('Ambiguous render variable');
		named.set(binding.revision.execution, binding);
		bindings.set(binding.name, named);
	}
	const retained = new Set(candidates.map((record) => record.id));
	if (retained.size !== candidates.length) throw new Error('Duplicate render execution');
	const dependents = new Map<string, Set<string>>();
	const stale = new Set<string>();
	for (const record of candidates) {
		for (const [name, expected] of Object.entries(record.depends_on)) {
			const named = bindings.get(name);
			if (expected === null) {
				if (named?.size) stale.add(record.id);
				continue;
			}
			const binding = named?.get(expected.execution);
			if (
				!binding ||
				binding.revision.update !== expected.update ||
				!retained.has(binding.execution_id)
			) {
				stale.add(record.id);
				continue;
			}
			// Carried-forward values keep an older revision, but freshness belongs to their current binder.
			const readers = dependents.get(binding.execution_id) ?? new Set();
			readers.add(record.id);
			dependents.set(binding.execution_id, readers);
		}
	}
	// Set iteration visits newly added dependents, including cycles, without recursive stack growth.
	for (const id of stale) {
		retained.delete(id);
		for (const reader of dependents.get(id) ?? []) stale.add(reader);
	}
	return candidates.filter((record) => retained.has(record.id));
}

/** Projects a complete host read into saved results, without live runtime authority or cursors. */
export function captureRenderSnapshot(reply: HostReply): RenderSnapshot {
	const events = reply.events ?? [];
	if (reply.status !== 200 || events.at(-1)?.event !== 'ready' || events.length > 50_000)
		throw new Error('Incomplete render snapshot');
	if (new TextEncoder().encode(JSON.stringify(reply)).byteLength > MAX_RENDER_BYTES)
		throw new Error('Render snapshot exceeds limit');
	const proof = z
		.object({ source_sha256: z.string(), marimo_version: z.string() })
		.parse(reply.body);
	const records = (kind: string) => events.filter((e) => e.event === kind).map((e) => e.data[kind]);
	if (records('document').length !== 1 || events.some((e) => e.event === 'reset'))
		throw new Error('Incoherent render document');
	const doc = document.parse(records('document')[0]);
	const cells = records('cell').map((value) => cell.parse(value));
	const byId = new Map(cells.map((c) => [c.id, c]));
	if (
		doc.notebook_id !== reply.notebook.id ||
		doc.saved_etag !== doc.etag ||
		byId.size !== cells.length ||
		new Set(doc.order).size !== cells.length ||
		doc.order.length !== cells.length ||
		doc.order.some((id) => !byId.has(id)) ||
		cells.some((c) => c.notebook_id !== doc.notebook_id)
	)
		throw new Error('Uncommitted render document');
	const candidates = records('execution').flatMap((value) => {
		const raw = z.record(z.string(), z.unknown()).parse(value);
		const owner = byId.get(String(raw.cell_id));
		if (!owner || raw.status !== 'completed' || raw.code_fingerprint !== owner.code_fingerprint)
			return [];
		return [
			execution.parse({ ...raw, runtime_id: null, run_id: null, caused_by: null, code: null }),
		];
	});
	const executions = currentExecutions(candidates, records('variable'));
	const executionIds = new Set(executions.map((e) => e.id));
	const items = (kind: string) =>
		records(kind).filter((value) =>
			executionIds.has(String((value as { execution_id?: unknown })?.execution_id)),
		);
	return RenderSnapshotSchema.parse({
		format: 1,
		captured_at: new Date().toISOString(),
		...proof,
		document: { ...doc, notebook_id: 'saved' },
		cells: cells.map((c) => ({ ...c, notebook_id: 'saved' })),
		executions,
		console: items('console'),
		displays: items('display'),
	});
}

export function renderSnapshotEvents(snapshot: RenderSnapshot, notebookId: string): HostEvent[] {
	return [
		...snapshot.cells.map((cell) => ({
			event: 'cell',
			data: { cell: { ...cell, notebook_id: notebookId } },
		})),
		{ event: 'document', data: { document: { ...snapshot.document, notebook_id: notebookId } } },
		...snapshot.executions.map((execution) => ({ event: 'execution', data: { execution } })),
		...snapshot.console.map((console) => ({ event: 'console', data: { console } })),
		...snapshot.displays.map((display) => ({ event: 'display', data: { display } })),
		{ event: 'ready', id: `saved:${snapshot.source_sha256}`, data: {} },
	];
}
