import { afterEach, expect, it, vi } from 'vitest';
import { ACTOR, fakeComputeFrom, makeFsSandbox, setupTestEnv } from '../../testing';
import { createSandboxId } from '../../ids';
import { paths } from '../../paths';
import { resolveNotebookWorkspace } from '../../integrations/workspaceFiles';
import { bucketStorage, MetadataStorageError } from '../../ports/metadata';
import { createServices } from '../index';
import * as logs from '../../logs';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import { SessionRetirer } from './SessionRetirer';
import { RuntimeCaptureClient, RuntimeMissingError } from './runtimeCapture';
import { restoreWorkspace } from './sandboxFiles';

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function fixture() {
	const env = await setupTestEnv();
	const { bucket } = env;
	const { id: projectId } = await env.projects.createProject(
		{ name: 'Recovery', description: '' },
		ACTOR,
	);
	const { id: notebookId } = await env.notebooks.createNotebook(
		projectId,
		{ title: 'Recovery', description: '', code: '# seed' },
		ACTOR,
	);
	const open = async () => {
		const session = await env.sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		expect(
			(await env.sessions.claimEditor(projectId, notebookId, session.session_id, 'shared')).claimed,
		).toBe(true);
		return env.sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
	};
	const initial = await open();
	const sessionId = initial.session_id;
	const { instance, fs, calls } = makeFsSandbox({
		files: { 'notebook.py': '# final', 'data.csv': '1' },
	});
	const log = vi.spyOn(logs, 'logEvent');
	vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockImplementation(async () => ({
		token: crypto.randomUUID(),
		directory: '/workspace',
	}));
	vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
	const commitStop = vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
	let fault: 'abort' | 'lost reply' | undefined;
	const services = createServices({
		...bucketStorage(bucket),
		transactions: {
			async run(_scopes, work) {
				const mode = fault;
				fault = undefined;
				// Discard the entire metadata write set for an abort. A lost reply keeps both records.
				const result = await work({
					records: mode === 'abort' ? bucket.clone() : bucket,
					sessions: { list: vi.fn().mockRejectedValue(new Error('Unexpected query')) },
				});
				if (mode)
					throw new MetadataStorageError(mode === 'abort' ? 'serialization' : 'commit-unknown');
				return result;
			},
		},
	});
	const metrics = { increment: vi.fn(), histogram: vi.fn(), gauge: vi.fn() };
	const deps = {
		...services,
		bucket,
		metrics,
		compute: fakeComputeFrom(instance),
		persistWorkspace: 'workspace' as const,
		requireWorkspaceOnStop: true,
	};
	const coordinator = new SessionCaptureCoordinator(deps);
	const retirer = new SessionRetirer(deps);
	const current = () => services.sessions.getSession(projectId, sessionId);
	const head = () => services.notebooks.beginSessionCapture(projectId, notebookId);
	const read = () => services.notebooks.getNotebookContent(projectId, notebookId);
	const request = async () => retirer.requestStop(await current());
	const background = async () =>
		coordinator.capture(await current(), instance, { includeWorkspace: false, trigger: 'save' });
	const save = () => services.sessions.acknowledgeRuntimeSave(projectId, sessionId);
	const gate = () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const commit = services.sessions.commitCapturePublication.bind(services.sessions);
		vi.spyOn(services.sessions, 'commitCapturePublication').mockImplementationOnce(
			async (...args) => {
				entered.resolve();
				await release.promise;
				return commit(...args);
			},
		);
		return { entered: entered.promise, release: release.resolve };
	};
	async function verify(expected = '# final') {
		const session = await current();
		expect(session.stop).toMatchObject({
			outcome: 'stopped',
			require_workspace: true,
			version_id: session.last_durable_capture?.version_id,
		});
		expect(session.stop?.version_id).toBe((await head()).source.current_version_id);
		expect(session.save_dirty).toBeUndefined();
		expect(session.sandbox_reclaimed_at).toBeTruthy();
		expect(log).toHaveBeenCalledWith(
			expect.objectContaining({
				event: 'session_stop_saved',
				session_id: sessionId,
				stop_attempt_id: session.stop!.id,
				previous_stop_attempt_id: session.stop!.previous_id,
				version_id: session.stop!.version_id,
			}),
		);
		expect(commitStop).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
		const fresh = await open();
		expect(fresh.sandbox_id).not.toBe(initial.sandbox_id);
		const reopened = makeFsSandbox();
		const { source, meta } = await createServices(bucket).notebooks.getNotebook(
			projectId,
			notebookId,
		);
		const { prefix, publishedFiles } = resolveNotebookWorkspace(
			paths.project(projectId).notebook(notebookId),
			source,
			meta.workspace_generation,
		);
		await restoreWorkspace(reopened.instance, bucket, prefix!, '/workspace', {
			requireComplete: true,
			overlay: Array.from(publishedFiles, ([path, key]) => ({ path, key })),
		});
		expect(new TextDecoder().decode(reopened.fs.get('notebook.py'))).toBe(expected);
		expect(new TextDecoder().decode(reopened.fs.get('data.csv'))).toBe('1');
	}
	return {
		log,
		services,
		current,
		save,
		read,
		head,
		request,
		background,
		gate,
		verify,
		fs,
		metrics,
		commitStop,
		calls,
		retirer,
		inject: (mode: NonNullable<typeof fault>) => {
			fault = mode;
		},
		warnings: () =>
			log.mock.calls.map(([e]) => e).filter((e) => e.event === 'session_capture_incomplete'),
	};
}

it.each(['stop wins', 'background wins'] as const)(
	'%s with a newer dirty generation and unchanged bytes',
	async (order) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const f = await fixture();
		await f.save();
		await f.save();
		const first = f.gate();
		const capture = f.background();
		await first.entered;
		const latest = await f.save();
		first.release();
		expect((await capture).critical.status).toBe('durable');
		expect(await f.read()).toBe('# final');
		expect((await f.current()).save_dirty).toEqual(latest.save_dirty);
		const prior = await f.head();
		vi.setSystemTime(Date.now() + 7600);
		const second = f.gate();
		const follow = f.background();
		await second.entered;
		if (order === 'background wins') {
			second.release();
			expect((await follow).critical.status).toBe('durable');
			expect((await f.current()).save_dirty).toBeUndefined();
			expect(f.warnings()).toHaveLength(0);
		}
		const stop = await f.request();
		if (order !== 'background wins') {
			second.release();
			expect((await follow).critical).toMatchObject({
				status: 'uncertain',
				code: 'PUBLICATION_UNCERTAIN',
				retryable: true,
			});
			expect(f.warnings()).toMatchObject([
				{
					critical_status: 'uncertain',
					workspace_status: 'skipped',
					durable_capture_age_ms: 7600,
					capture_mode: 'background',
					capture_trigger: 'save',
					failure_phase: 'source_publish',
					publication_failure: 'active_stop',
					save_dirty_id: latest.save_dirty!.id,
					publication_generation: prior.source.publication!.generation,
					last_durable_version_id: prior.source.current_version_id,
					stop_attempt_id: stop.stop!.id,
				},
			]);
			expect(f.metrics.histogram).toHaveBeenCalledWith(
				'sessions.capture.phase_ms',
				expect.any(Number),
				{ phase: 'source_publish', outcome: 'failed' },
			);
		}
		await f.retirer.stop(stop);
		await f.verify();
		const next = await f.head();
		expect(next.etag).not.toBe(prior.etag);
		expect(next.source.current_version_id).toBe(prior.source.current_version_id);
		expect(await f.read()).toBe('# final');
	},
);

it('fences an older checkpoint after a newer publication', async () => {
	const f = await fixture();
	f.fs.set('notebook.py', new TextEncoder().encode('# old'));
	await f.save();
	const gate = f.gate();
	const old = f.background();
	await gate.entered;
	f.fs.set('notebook.py', new TextEncoder().encode('# final'));
	await f.save();
	expect((await f.background()).critical.status).toBe('durable');
	gate.release();
	expect((await old).critical).toMatchObject({
		code: 'PUBLICATION_UNCERTAIN',
	});
	expect(f.warnings()).toMatchObject([
		{ publication_failure: 'stale_head', failure_phase: 'source_publish' },
	]);
	expect(await f.read()).toBe('# final');
	await f.retirer.stop(await f.request());
	await f.verify();
});

it.each(['abort', 'lost reply'] as const)('background %s then stop and restore', async (mode) => {
	const f = await fixture();
	await f.save();
	f.inject(mode);
	expect((await f.background()).critical).toMatchObject({ code: 'PUBLICATION_UNCERTAIN' });
	expect(await f.read()).toBe(mode === 'abort' ? '# seed' : '# final');
	expect(f.warnings()).toMatchObject([
		{
			publication_failure: mode === 'abort' ? 'transaction_aborted' : 'commit_unknown',
			failure_phase: 'source_publish',
		},
	]);
	expect(!!(await f.current()).save_dirty).toBe(mode === 'abort');
	expect(!!(await f.current()).last_durable_capture).toBe(mode !== 'abort');
	await f.retirer.stop(await f.request());
	await f.verify();
});

it.each(['abort', 'lost reply'] as const)(
	'stop %s retains runtime until explicit retry',
	async (mode) => {
		const f = await fixture();
		await f.save();
		const stop = await f.request();
		f.inject(mode);
		const retained = await f.retirer.stop(stop);
		expect(retained.stop).toMatchObject({
			outcome: 'uncertain',
			failure: { code: 'PUBLICATION_UNCERTAIN' },
		});
		expect(f.warnings()).toMatchObject([
			{
				capture_mode: 'stop',
				stop_attempt_id: stop.stop!.id,
				publication_failure: mode === 'abort' ? 'transaction_aborted' : 'commit_unknown',
			},
		]);
		expect(f.log).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: 'session_stop_saved' }),
		);
		expect(f.commitStop).not.toHaveBeenCalled();
		expect(f.calls.destroy).toBe(0);
		expect(await f.read()).toBe(mode === 'abort' ? '# seed' : '# final');
		f.fs.set('notebook.py', new TextEncoder().encode('# later'));
		await f.save();
		await f.retirer.stop(
			await f.retirer.requestStop(await f.current(), {
				previousId: retained.stop!.id,
				key: crypto.randomUUID(),
			}),
		);
		await f.verify('# later');
	},
);

it('a delayed older save cannot overwrite changed bytes after stop and reopen', async () => {
	const f = await fixture();
	f.fs.set('notebook.py', new TextEncoder().encode('# old'));
	await f.save();
	const gate = f.gate();
	const old = f.background();
	await gate.entered;
	f.fs.set('notebook.py', new TextEncoder().encode('# final'));
	await f.save();
	await f.retirer.stop(await f.request());
	await f.verify();
	const restored = await f.head();
	gate.release();
	expect((await old).critical).toMatchObject({ code: 'PUBLICATION_UNCERTAIN' });
	expect(f.warnings()).toMatchObject([{ publication_failure: 'ownership_lost' }]);
	expect((await f.head()).etag).toBe(restored.etag);
	expect(await f.read()).toBe('# final');
});

it('keeps unclassified errors and private values out of publication diagnostics', async () => {
	const f = await fixture();
	await f.save();
	vi.spyOn(f.services.sessions, 'commitCapturePublication').mockRejectedValueOnce(
		Object.assign(new Error('private message'), {
			kind: 'commit-unknown',
			reason: 'private detail',
		}),
	);
	expect((await f.background()).critical).toMatchObject({
		code: 'PUBLICATION_UNCERTAIN',
		retryable: true,
	});
	expect(f.warnings()).toMatchObject([
		{ publication_failure: 'unknown', failure_phase: 'source_publish' },
	]);
	expect(JSON.stringify(f.warnings())).not.toContain('private');
});

it.each(['abort', 'lost reply'] as const)(
	'does not report a saved stop when the runtime disappears after a background %s',
	async (mode) => {
		const f = await fixture();
		await f.save();
		f.inject(mode);
		expect((await f.background()).critical).toMatchObject({ code: 'PUBLICATION_UNCERTAIN' });
		vi.mocked(RuntimeCaptureClient.prototype.prepare).mockRejectedValueOnce(
			new RuntimeMissingError('gone'),
		);
		const result = await f.retirer.stop(await f.request());
		expect(result.sandbox_reclaimed_at).toBeTruthy();
		expect(result.stop?.version_id).toBeUndefined();
		expect(f.log).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: 'session_stop_saved' }),
		);
		expect(await f.read()).toBe(mode === 'abort' ? '# seed' : '# final');
	},
);
