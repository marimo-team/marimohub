import { describe, expect, it } from 'vitest';
import { captureRenderSnapshot, renderSnapshotEvents } from './renderSnapshot';
import type { HostReply } from './events';
import { createRenderHostApp } from './createRenderHostApp';

function reply(): HostReply {
	return {
		status: 200,
		notebook: { id: 'n', operations: ['runtime.run'] },
		body: { source_sha256: 'a'.repeat(64), marimo_version: 'preview' },
		events: [
			{
				event: 'cell',
				data: {
					cell: {
						id: 'c',
						notebook_id: 'n',
						code: '1',
						name: '_',
						config: { column: null, disabled: false, hide_code: false, expand_output: false },
						etag: 'c1',
						code_fingerprint: 'f1',
						version: 1,
					},
				},
			},
			{
				event: 'document',
				data: {
					document: {
						notebook_id: 'n',
						order: ['c'],
						app_config: {},
						etag: 'd1',
						saved_etag: 'd1',
						order_etag: 'o1',
						app_config_etag: 'a1',
						version: 1,
					},
				},
			},
			{ event: 'runtime', data: { runtime: { id: 'r', token: 'secret' } } },
			{ event: 'attachment', data: { attachment: { id: 'a' } } },
			{
				event: 'execution',
				id: 'cursor',
				data: {
					request_id: 'request',
					execution: {
						id: 'e',
						cell_id: 'c',
						code_fingerprint: 'f1',
						runtime_id: 'r',
						run_id: 'run',
						caused_by: null,
						code: null,
						depends_on: {},
						status: 'completed',
						outcome: { kind: 'value', display: { mimetype: 'text/html', data: '<b>1</b>' } },
						started_at: null,
						completed_at: '2026-11-06T00:00:00Z',
						token: 'secret',
					},
				},
			},
			{
				event: 'console',
				data: { console: { id: 'o', execution_id: 'e', seq: 0, name: 'stdout', text: 'hi' } },
			},
			{
				event: 'display',
				data: {
					display: { id: 'd', execution_id: 'e', seq: 1, mimetype: 'text/plain', data: 'one' },
				},
			},
			{ event: 'ready', id: 'cursor', data: {} },
		],
	};
}

describe('render snapshots', () => {
	it.each([
		'foreign-document',
		'foreign-cell',
		'duplicate-cell',
		'duplicate-order',
		'missing-ordered-cell',
		'duplicate-document',
		'failed-response',
		'missing-proof',
	])('rejects %s', (kind) => {
		const input = reply();
		const events = input.events!;
		if (kind === 'foreign-document')
			Object.assign(events[1].data.document!, { notebook_id: 'other' });
		if (kind === 'foreign-cell') Object.assign(events[0].data.cell!, { notebook_id: 'other' });
		if (kind === 'duplicate-cell') events.unshift(events[0]);
		if (kind === 'duplicate-order') Object.assign(events[1].data.document!, { order: ['c', 'c'] });
		if (kind === 'missing-ordered-cell')
			Object.assign(events[1].data.document!, { order: ['missing'] });
		if (kind === 'duplicate-document') events.unshift(events[1]);
		if (kind === 'failed-response') input.status = 503;
		if (kind === 'missing-proof') input.body = undefined;
		expect(() => captureRenderSnapshot(input)).toThrow();
	});
	it.each([
		{
			kind: 'error',
			error: {
				kind: 'exception',
				message: 'division by zero',
				name: 'ZeroDivisionError',
				source: 'marimo',
				severity: 'error',
				traceback: { mimetype: 'text/plain', data: 'trace' },
				range: null,
				related: [],
			},
		},
		{ kind: 'skipped', reason: 'upstream-failed', message: 'Upstream failed', related: [] },
		{ kind: 'interrupted' },
	])('preserves a completed $kind outcome and stderr', (outcome) => {
		const input = reply();
		Object.assign(input.events![4].data.execution!, { outcome });
		Object.assign(input.events![5].data.console!, { name: 'stderr' });
		const result = captureRenderSnapshot(input);
		expect(result.executions[0].outcome).toEqual(outcome);
		expect(result.console[0].name).toBe('stderr');
	});
	it('retains code and completed outputs without live authority, metadata, or cursors', () => {
		const input = reply();
		const snapshot = captureRenderSnapshot(input);
		expect(snapshot.executions[0]).toMatchObject({ runtime_id: null, run_id: null });
		expect(snapshot.console[0]?.text).toBe('hi');
		expect(snapshot.displays[0]?.data).toBe('one');
		const events = renderSnapshotEvents(snapshot, 'hub-id');
		expect(events[0]?.data.cell).toMatchObject({ notebook_id: 'hub-id' });
		expect(events.at(-1)).toMatchObject({ event: 'ready', data: {} });
		expect(JSON.stringify(snapshot)).not.toMatch(/secret|cursor|request_id|attachment/);
		expect(input.events?.[4]?.id).toBe('cursor');
	});
	it('rejects oversized payloads', () => {
		const input = reply();
		input.events!.unshift({
			event: 'display',
			data: { display: { data: 'x'.repeat(8 * 1024 * 1024) } },
		});
		expect(() => captureRenderSnapshot(input)).toThrow('exceeds limit');
	});
	it.each(['running', 'stale', 'scratch'])(
		'excludes %s executions and their output items',
		(kind) => {
			const input = reply();
			Object.assign(
				input.events![4].data.execution!,
				kind === 'running'
					? { status: 'running' }
					: kind === 'stale'
						? { code_fingerprint: 'old' }
						: { cell_id: null },
			);
			const snapshot = captureRenderSnapshot(input);
			expect(snapshot.executions).toEqual([]);
			expect(snapshot.console).toEqual([]);
			expect(snapshot.displays).toEqual([]);
		},
	);
	it.each(['missing-ready', 'unsaved', 'missing-cell', 'reset'])('rejects %s snapshots', (kind) => {
		const input = reply();
		if (kind === 'missing-ready') input.events!.pop();
		if (kind === 'unsaved') Object.assign(input.events![1].data.document!, { saved_etag: 'old' });
		if (kind === 'missing-cell') input.events!.shift();
		if (kind === 'reset') input.events!.unshift({ event: 'reset', data: {} });
		expect(() => captureRenderSnapshot(input)).toThrow();
	});
	it('serves a finite, filtered read-only stream with no resumable cursor', async () => {
		const app = createRenderHostApp({
			load: async (_, id) => ({
				notebook: { id, project_id: 'p', name: 'Saved', updated_at: 'now' },
				versionId: 'v',
				render: captureRenderSnapshot(reply()),
			}),
		});
		const res = await app.request('/notebooks/hub/events?types=cell,document', {
			headers: { 'Last-Event-ID': 'old' },
		});
		expect(res.headers.get('cache-control')).toBe('no-store');
		const text = await res.text();
		expect(text).toContain('"notebook_id":"hub"');
		expect(text).toContain('event: ready');
		expect(text).not.toContain('event: execution');
		expect(text).toContain('id: saved:');
		expect(text).not.toContain('cursor');
		expect((await app.request('/notebooks/hub/run', { method: 'POST' })).status).toBe(501);
	});
});
