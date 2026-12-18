import * as editorPage from './editorPage';
import { serializedEditorPage } from '../../testing/editorPage';
import { createServices } from '../index';
import { sha256Hex } from '../../internal/sha256';
import { DirectTransferError } from '../../ports/bucket';
import type { Bucket } from '../../ports/bucket';
import { bucketStorage } from '../../ports/metadata';
import { NotebookService } from '../content/NotebookService';
import { CatalogService } from '../catalog/CatalogService';
import * as logs from '../../logs';
import * as operationalLog from '../../operationalLog';
import { createIntegrationId, createSandboxId, createVersionId } from '../../ids';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import { RuntimeCaptureClient, RuntimeMissingError } from './runtimeCapture';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundWork } from '../../ports/backgroundWork';
import {
	ACTOR,
	fakeComputeFrom,
	makeFsSandbox,
	setupTestEnv,
	queuedBackgroundWork,
} from '../../testing';
import { paths } from '../../paths';
import { MAX_ARTIFACT_BYTES } from '../../constants';
import { execResult, listFilesFailure, readFileFailure } from '../../ports/sandbox';
import { SandboxProvisioner } from './SandboxProvisioner';

async function fixture(
	files: Record<string, string> = { 'notebook.py': '# edited', 'data.csv': '1' },
) {
	const env = await setupTestEnv();
	const project = await env.projects.createProject({ name: 'Capture', description: '' }, ACTOR);
	const notebook = await env.notebooks.createNotebook(
		project.id,
		{ title: 'Capture', description: '', code: '# original' },
		ACTOR,
	);
	const { instance, calls, fs } = makeFsSandbox({ files });
	const provisioner = new SandboxProvisioner(fakeComputeFrom(instance));
	const capture = (opts?: {
		includeWorkspace?: boolean;
		persistEdits?: boolean;
		assertOwnership?: () => Promise<void>;
	}) =>
		provisioner.captureSessionResult(
			instance,
			env.notebooks,
			env.bucket,
			project.id,
			notebook.id,
			ACTOR,
			'workspace',
			undefined,
			opts,
		);
	return {
		...env,
		fs,
		project,
		notebook,
		instance,
		calls,
		provisioner,
		capture,
		nb: paths.project(project.id).notebook(notebook.id),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function coordinatorFixture(
	sharing?: 'exclusive' | 'shared',
	backgroundWork?: BackgroundWork,
) {
	const env = await fixture();
	const session = await env.sessions.createSession({
		project_id: env.project.id,
		notebook_id: env.notebook.id,
		user_id: ACTOR,
		sandbox_id: createSandboxId(),
		editor_sandbox_sharing: sharing,
	});
	await env.sessions.claimEditor(
		env.project.id,
		env.notebook.id,
		session.session_id,
		sharing ?? 'shared',
	);
	const prepare = vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue({
		token: 'checkpoint',
		directory: '/workspace',
	});
	const resume = vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
	const log = vi.spyOn(logs, 'logEvent');
	const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
	const coordinator = new SessionCaptureCoordinator({
		...env,
		compute: fakeComputeFrom(env.instance),
		persistWorkspace: 'workspace',
		metrics,
		backgroundWork,
	});
	return {
		...env,
		session,
		coordinator,
		metrics,
		prepare,
		resume,
		log,
		storedSession: () => env.sessions.getSession(env.project.id, session.session_id),
		incompleteEvents: () =>
			log.mock.calls
				.map(([event]) => event)
				.filter((event) => event.event === 'session_capture_incomplete'),
	};
}

describe('capture preparation', () => {
	it('reads a view-only edit from the paused workspace before a periodic save resumes', async () => {
		const f = await coordinatorFixture();
		f.session.integrations = [
			{ kind: 'marimo_studio', name: 'studio', version: 1, id: createIntegrationId() },
		];
		const encode = (value: string) => new TextEncoder().encode(value);
		const path = 'studio/notebook/report/index.html';
		f.fs.set('studio/notebook/report/view.toml', encode(''));
		f.fs.set(path, encode('before'));
		f.fs.set('checkpoint/notebook.py', encode('# original'));
		f.prepare.mockResolvedValue({
			token: 'checkpoint',
			directory: '/workspace/checkpoint',
			artifactSizes: { code: 10 },
		});
		f.resume.mockImplementation(async () => {
			f.fs.set(path, encode('after'));
		});
		const result = await f.coordinator.capture(f.session, f.instance, {
			trigger: 'sweep',
			includeWorkspace: false,
		});
		expect(result.critical.status).toBe('durable');
		expect(f.fs.get(path)).toEqual(encode('after'));
		expect((await f.notebooks.workspace.read(f.project.id, f.notebook.id, path)).bytes).toEqual(
			encode('before'),
		);
		expect(await f.bucket.head(f.nb.workspaceFile(path))).toBeNull();
	});

	it.each([true, false])(
		'uses checkpoint sizes without listing and enforces bounded reads (failure: %s)',
		async (fail) => {
			const f = await coordinatorFixture();
			f.prepare.mockResolvedValue({
				token: crypto.randomUUID(),
				directory: '/workspace',
				artifactSizes: { code: 8 },
			});
			const listing = vi.spyOn(f.instance, 'listFiles');
			const batch = vi.fn(async (paths: string[]) =>
				paths.map((_, i) =>
					i === 0
						? fail
							? readFileFailure('BACKEND_ERROR')
							: { success: true as const, content: '# edited' }
						: readFileFailure('NOT_FOUND'),
				),
			);
			f.instance.readFilesBounded = batch;
			const result = await f.coordinator.capture(f.session, f.instance, {
				includeWorkspace: false,
			});
			expect(result.critical.status).toBe(fail ? 'failed' : 'durable');
			expect(listing).not.toHaveBeenCalled();
			expect(batch).toHaveBeenCalledExactlyOnceWith(
				expect.any(Array),
				expect.objectContaining({
					maxBytes: MAX_ARTIFACT_BYTES,
					maxTotalBytes: MAX_ARTIFACT_BYTES,
				}),
			);
			expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe(
				fail ? '# original' : '# edited',
			);
			expect(f.resume).toHaveBeenCalledOnce();
		},
	);
	it('keeps large checkpoints on individual bounded reads', async () => {
		const f = await coordinatorFixture();
		f.prepare.mockResolvedValue({
			token: crypto.randomUUID(),
			directory: '/workspace',
			artifactSizes: { code: MAX_ARTIFACT_BYTES, session: 1 },
		});
		const batch = vi.fn();
		f.instance.readFilesBounded = batch;
		const result = await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false });
		expect(result.critical.status).toBe('durable');
		expect(batch).not.toHaveBeenCalled();
		expect(f.calls.readFile).toContain('/workspace/notebook.py');
	});

	async function pageFixture() {
		const f = await coordinatorFixture();
		const page = await serializedEditorPage('# edited');
		const capture = vi.spyOn(editorPage, 'captureEditorPage').mockResolvedValue(page);
		const coordinator = new SessionCaptureCoordinator({
			...f,
			compute: fakeComputeFrom(f.instance),
			persistWorkspace: 'source',
			workdir: '/live',
			captureEditorPages: true,
			editorPageBridgeLauncher: '/bridge.py',
		});
		return { ...f, capture, coordinator };
	}

	it('captures the editor page from the live server before the checkpoint freezes it', async () => {
		const f = await pageFixture();
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('durable');
		expect(f.capture).toHaveBeenCalledWith(
			f.instance,
			f.notebook.id,
			'/live/notebook.py',
			expect.objectContaining({
				bridge: { sandboxId: f.session.sandbox_id, launcher: '/bridge.py' },
			}),
		);
		expect(f.capture.mock.invocationCallOrder[0]).toBeLessThan(
			f.prepare.mock.invocationCallOrder[0],
		);
		expect((await f.notebooks.getEditorPage(f.project.id, f.notebook.id))?.page.html).toBe(
			'<html></html>',
		);
	});

	it.each(['success', 'status failure', 'stale generation'] as const)(
		'checks runtime status during a pending save page read before pausing (%s)',
		async (outcome) => {
			const f = await pageFixture();
			f.prepare.mockRestore();
			f.resume.mockRestore();
			const dirty = await f.sessions.acknowledgeRuntimeSave(f.project.id, f.session.session_id);
			const page = Promise.withResolvers<string | undefined>();
			const reading = Promise.withResolvers<void>();
			f.capture.mockImplementationOnce(() => {
				reading.resolve();
				return page.promise;
			});
			const requests: Record<string, unknown>[] = [];
			f.instance.requestLifecycle = async (_, request) => {
				requests.push(request);
				if (request.action === 'status') {
					if (outcome === 'status failure') throw new Error('disconnected');
					return JSON.stringify({ ok: true, generation: 7 });
				}
				if (request.action === 'prepare') {
					if (outcome === 'stale generation')
						return JSON.stringify({ ok: false, code: 'CAPTURE_EXPIRED' });
					return JSON.stringify({
						ok: true,
						state: 'paused',
						token: request.token,
						checkpoint: '/checkpoint',
						artifact_sizes: { code: 8 },
					});
				}
				return JSON.stringify({ ok: true, state: 'running' });
			};
			f.instance.readFilesBounded = async (paths) =>
				paths.map((_, i) =>
					i === 0 ? { success: true, content: '# edited' } : readFileFailure('NOT_FOUND'),
				);
			const pending = f.coordinator.capture(dirty, f.instance, { includeWorkspace: false });
			await reading.promise;
			const newer = await f.sessions.acknowledgeRuntimeSave(f.project.id, f.session.session_id);
			const beforePage = [...requests];
			page.resolve(await serializedEditorPage('# edited'));
			const result = await pending;
			expect(beforePage).toEqual([{ action: 'status' }]);
			if (outcome === 'status failure') expect(requests).toHaveLength(1);
			else
				expect(requests).toMatchObject([
					{ action: 'status' },
					{ action: 'prepare', generation: 7, background: true },
					{ action: 'abort', token: requests[1].token },
				]);
			expect((await f.storedSession()).save_dirty).toEqual(newer.save_dirty);
			if (outcome === 'success') {
				expect(result.critical.status).toBe('durable');
				expect((await f.notebooks.getEditorPage(f.project.id, f.notebook.id))?.page.html).toBe(
					'<html></html>',
				);
			} else {
				expect(result.critical).toMatchObject({ status: 'failed', retryable: true });
				expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe(
					'# original',
				);
			}
		},
	);

	it('keeps the published page while the source is unchanged', async () => {
		const f = await pageFixture();
		await f.coordinator.capture(f.session, f.instance);
		await f.coordinator.capture(await f.storedSession(), f.instance);
		expect(f.capture).toHaveBeenCalledOnce();
	});

	it('captures the page again in a later session, which can run another marimo release', async () => {
		const f = await pageFixture();
		await f.coordinator.capture(f.session, f.instance);
		const later = new Date(Date.now() + 60_000).toISOString();
		const next = { ...(await f.storedSession()), started_at: later };
		await f.coordinator.capture(next, f.instance);
		expect(f.capture).toHaveBeenCalledTimes(2);
	});

	it('captures the page again after the runtime saved the notebook', async () => {
		const f = await pageFixture();
		await f.coordinator.capture(f.session, f.instance);
		const dirty = { id: crypto.randomUUID(), acknowledged_at: new Date().toISOString() };
		await f.coordinator.capture({ ...(await f.storedSession()), save_dirty: dirty }, f.instance);
		expect(f.capture).toHaveBeenCalledTimes(2);
	});

	it('saves the source when the page capture yields nothing', async () => {
		const f = await pageFixture();
		f.capture.mockResolvedValue(undefined);
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('durable');
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
		expect(await f.notebooks.getEditorPage(f.project.id, f.notebook.id)).toBeNull();
	});

	it('saves the source when the page capture rejects', async () => {
		const f = await pageFixture();
		f.capture.mockRejectedValue(new Error('metrics backend down'));
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('durable');
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
	});

	it('drops a page captured before a concurrent edit reached the checkpoint', async () => {
		const f = await pageFixture();
		f.capture.mockResolvedValue(await serializedEditorPage('# an older revision'));
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('durable');
		expect(await f.notebooks.getEditorPage(f.project.id, f.notebook.id)).toBeNull();
		// The version still lacks a page, so the next save tries again.
		await f.coordinator.capture(await f.storedSession(), f.instance);
		expect(f.capture).toHaveBeenCalledTimes(2);
	});

	it('publishes no page when the checkpoint cannot start', async () => {
		const f = await pageFixture();
		f.prepare.mockRejectedValue(new Error('runtime unavailable'));
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('failed');
		expect(await f.notebooks.getEditorPage(f.project.id, f.notebook.id)).toBeNull();
	});

	it('does not run the page capture for a notebook that is not Python', async () => {
		const f = await pageFixture();
		const stored = JSON.parse(await (await f.bucket.get(f.nb.source))!.text()) as object;
		await f.bucket.put(f.nb.source, JSON.stringify({ ...stored, entry_notebook: 'notes.md' }));
		await f.coordinator.capture(f.session, f.instance);
		expect(f.capture).not.toHaveBeenCalled();
	});

	it('does not capture pages unless enabled', async () => {
		const f = await coordinatorFixture();
		const capture = vi.spyOn(editorPage, 'captureEditorPage');
		await f.coordinator.capture(f.session, f.instance);
		expect(capture).not.toHaveBeenCalled();
	});

	it.each(['coordinator', 'provisioner'] as const)(
		'%s captures workspace files into the published move generation',
		async (caller) => {
			const f = await coordinatorFixture();
			const generation = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
			const workspace = f.nb.workspaceAt(generation);
			await f.bucket.put(
				f.nb.meta,
				JSON.stringify({ ...f.notebook, workspace_generation: generation }),
			);
			await f.bucket.put(f.nb.workspaceFile('orphan.txt'), 'cancelled copy');
			await f.bucket.put(workspace.workspaceFile('removed.txt'), 'removed in sandbox');

			const result =
				caller === 'coordinator'
					? await f.coordinator.capture(f.session, f.instance)
					: await f.capture();
			expect(result.workspace.status).toBe('captured');
			expect(await (await f.bucket.get(workspace.workspaceFile('data.csv')))?.text()).toBe('1');
			expect(await f.bucket.get(workspace.workspaceFile('removed.txt'))).toBeNull();
			expect(await f.bucket.get(f.nb.workspaceFile('data.csv'))).toBeNull();
			expect(await (await f.bucket.get(f.nb.workspaceFile('orphan.txt')))?.text()).toBe(
				'cancelled copy',
			);
		},
	);

	it('omits the generated HTML from artifact and workspace reads while keeping user HTML', async () => {
		const f = await fixture({
			'notebook.py': '# edited',
			'__marimo__/notebook.html': '<p>snapshot</p>',
			'__marimo__/session/notebook.py.json': '{}',
			'report.html': '<p>report</p>',
		});
		const { notebooks } = createServices(f.bucket, undefined, { htmlSnapshots: false });
		const result = await f.provisioner.captureSessionResult(
			f.instance,
			notebooks,
			f.bucket,
			f.project.id,
			f.notebook.id,
			ACTOR,
			'workspace',
		);
		expect(result.critical.status).toBe('durable');
		expect(result.workspace.status).toBe('captured');
		expect(f.calls.readFile).not.toContain('/workspace/__marimo__/notebook.html');
		expect(await f.bucket.get(f.nb.workspaceFile('__marimo__/notebook.html'))).toBeNull();
		expect(await (await f.bucket.get(f.nb.workspaceFile('report.html')))?.text()).toBe(
			'<p>report</p>',
		);
	});

	it('publishes notebook edits before the deferred chat checkpoint runs and keeps them on failure', async () => {
		const queue = queuedBackgroundWork();
		const f = await coordinatorFixture('exclusive', queue.work);
		const save = vi
			.spyOn(f.notebooks.agentHistory, 'save')
			.mockRejectedValue(new Error('history storage unavailable'));
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical.status).toBe('durable');
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
		expect(save).not.toHaveBeenCalled();
		expect(queue.labels).toEqual(['agent_history.checkpoint']);
		await queue.runAll();
		expect(save).toHaveBeenCalledOnce();
	});

	it('reads the source once and skips the README before checking ownership', async () => {
		const f = await coordinatorFixture();
		const get = vi.spyOn(f.bucket, 'get');
		const detail = vi.spyOn(f.notebooks, 'getNotebook');
		const ownership = vi.fn(async () => {
			expect(get.mock.calls.filter(([key]) => key === f.nb.source)).toHaveLength(1);
			expect(get.mock.calls.some(([key]) => key === f.nb.readme)).toBe(false);
			expect(detail).not.toHaveBeenCalled();
			expect(f.prepare).not.toHaveBeenCalled();
			await f.sessions.assertCaptureOwnership(f.session);
		});
		const result = await f.coordinator.capture(f.session, f.instance, {
			assertOwnership: ownership,
		});
		expect(ownership).toHaveBeenCalledOnce();
		expect(result.critical.status).toBe('durable');
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
	});

	it('rejects a publication fenced after preparation', async () => {
		const f = await coordinatorFixture();
		const result = await f.coordinator.capture(f.session, f.instance, {
			assertOwnership: async () => {
				await f.notebooks.fenceSessionPublications(f.project.id, f.notebook.id);
				await f.sessions.assertCaptureOwnership(f.session);
			},
		});
		expect(result.critical.status).toBe('uncertain');
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# original');
	});

	it('skips remote sources without reading runtime artifacts', async () => {
		const f = await coordinatorFixture();
		await f.bucket.put(
			f.nb.source,
			JSON.stringify({
				schema_version: 1,
				type: 'git',
				provider: 'github',
				repo: 'org/repo',
				branch: 'main',
				root_path: '',
				entry_notebook: 'notebook.py',
				sync_mode: 'push',
				current_version_id: null,
				commit: null,
				last_synced_at: null,
			}),
		);
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical).toEqual({ status: 'not_required', reason: 'remote_source' });
		expect(f.prepare).not.toHaveBeenCalled();
	});

	it.each(['missing_meta', 'missing', 'invalid_json', 'invalid_schema', 'read_error'] as const)(
		'fails without runtime or publication work for a %s source',
		async (failure) => {
			const f = await coordinatorFixture();
			if (failure === 'missing_meta') await f.bucket.delete(f.nb.meta);
			if (failure === 'missing') await f.bucket.delete(f.nb.source);
			if (failure === 'invalid_json') await f.bucket.put(f.nb.source, '{');
			if (failure === 'invalid_schema') await f.bucket.put(f.nb.source, '{}');
			if (failure === 'read_error') {
				const get = f.bucket.get.bind(f.bucket);
				vi.spyOn(f.bucket, 'get').mockImplementation((key) => {
					if (key === f.nb.source) return Promise.reject(new Error('Storage unavailable'));
					return get(key);
				});
			}
			const commit = vi.spyOn(f.notebooks, 'commitSession');
			const attempt = vi.spyOn(f.sessions, 'recordCaptureAttempt');
			const result = await f.coordinator.capture(f.session, f.instance);
			expect(result.critical).toMatchObject({
				status: 'failed',
				code: 'RUNTIME_CAPTURE_UNAVAILABLE',
				retryable: true,
			});
			expect(f.prepare).not.toHaveBeenCalled();
			expect(commit).not.toHaveBeenCalled();
			expect(attempt).not.toHaveBeenCalled();
		},
	);

	it('checks ownership after preparation and rejects a lost editor claim', async () => {
		const f = await coordinatorFixture();
		const prepare = f.notebooks.prepareSessionCapture.bind(f.notebooks);
		vi.spyOn(f.notebooks, 'prepareSessionCapture').mockImplementation(async (...args) => {
			const token = await prepare(...args);
			await f.sessions.releaseEditorFor(f.session);
			const replacement = await f.sessions.createSession({
				project_id: f.project.id,
				notebook_id: f.notebook.id,
				user_id: ACTOR,
			});
			await f.sessions.claimEditor(f.project.id, f.notebook.id, replacement.session_id, 'shared');
			return token;
		});
		const commit = vi.spyOn(f.notebooks, 'commitSession');
		const result = await f.coordinator.capture(f.session, f.instance);
		expect(result.critical).toMatchObject({ status: 'failed', retryable: false });
		expect(f.prepare).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# original');
	});
});

describe('capture failure diagnostics and recovery', () => {
	it.each([null, 300_000, -60_000])(
		'reports prior capture age %s without leaking runtime errors',
		async (age) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
			const f = await coordinatorFixture();
			const at = age === null ? undefined : new Date(Date.now() - age).toISOString();
			f.prepare.mockRejectedValue(new Error('secret-token=private-notebook-content'));
			const result = await f.coordinator.capture(
				{
					...f.session,
					...(at ? { last_durable_capture: { at, version_id: createVersionId() } } : {}),
				},
				f.instance,
			);
			expect(result.critical).toMatchObject({
				status: 'failed',
				code: 'RUNTIME_CAPTURE_UNAVAILABLE',
			});
			const events = f.incompleteEvents();
			expect(events).toEqual([
				expect.objectContaining({
					last_durable_capture_at: at ?? null,
					durable_capture_age_ms: age === null ? null : Math.max(0, age),
				}),
			]);
			expect(JSON.stringify(events)).not.toContain('secret-token');
			expect(f.resume).not.toHaveBeenCalled();
			expect(f.calls.destroy).toBe(0);
		},
	);

	it.each(['publication', 'receipt'] as const)(
		'resumes the runtime and retries after a lost %s acknowledgement',
		async (failure) => {
			const f = await coordinatorFixture();
			if (failure === 'publication') {
				const commit = f.notebooks.commitSession.bind(f.notebooks);
				vi.spyOn(f.notebooks, 'commitSession').mockImplementationOnce(async (...args) => {
					await commit(...args);
					throw new Error('acknowledgement lost');
				});
			} else {
				vi.spyOn(f.sessions, 'recordDurableCapture').mockRejectedValueOnce(
					new Error('receipt unavailable'),
				);
			}
			const result = await f.coordinator.capture(f.session, f.instance, {
				retainRuntime: true,
				includeWorkspace: false,
			});
			const code = failure === 'publication' ? 'PUBLICATION_UNCERTAIN' : 'CAPTURE_RECEIPT_FAILED';
			expect(result).toMatchObject({
				critical: { status: 'uncertain', code },
				runtimeState: 'running',
			});
			expect(f.metrics.histogram.mock.calls.map(([name]) => name)).not.toContain(
				'sessions.capture.durable_ms',
			);
			expect(f.metrics.increment).not.toHaveBeenCalledWith('sessions.capture.durable');
			expect(f.metrics.histogram).toHaveBeenCalledWith(
				'sessions.capture.phase_ms',
				expect.any(Number),
				{ phase: failure === 'publication' ? 'publication' : 'receipt', outcome: 'failed' },
			);
			expect(result.runtime).toBeUndefined();
			expect(f.resume).toHaveBeenCalledOnce();
			expect(f.calls.destroy).toBe(0);
			expect((await f.storedSession()).last_durable_capture).toBeUndefined();
			expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
			expect(f.log).toHaveBeenCalledWith(
				expect.objectContaining({
					event: 'session_capture_incomplete',
					code,
					failure_phase: failure,
					critical_status: 'uncertain',
				}),
			);
			expect(
				(await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false })).critical
					.status,
			).toBe('durable');
			expect((await f.storedSession()).last_durable_capture).toBeDefined();
		},
	);

	it.each([false, true])(
		'resumes after a required live workspace capture (listing failure: %s)',
		async (fail) => {
			const f = await coordinatorFixture();
			f.prepare.mockResolvedValue({
				token: 'checkpoint',
				directory: '/workspace',
				artifactSizes: { code: 8 },
			});
			const list = vi.spyOn(f.instance, 'listFiles');
			if (fail) list.mockResolvedValue(listFilesFailure('BACKEND_ERROR'));
			const result = await f.coordinator.capture(f.session, f.instance, {
				includeWorkspace: 'required',
			});
			expect(result).toMatchObject({
				critical: { status: 'durable' },
				workspace: { status: fail ? 'failed' : 'captured' },
				runtimeState: 'running',
			});
			expect(list).toHaveBeenCalledBefore(f.resume);
			expect(f.resume).toHaveBeenCalledOnce();
			expect(await (await f.bucket.get(f.nb.workspaceFile('data.csv')))?.text()).toBe(
				fail ? undefined : '1',
			);
		},
	);

	it.each([
		{ maxFiles: 3, maxTotalBytes: 30, saved: false },
		{ maxFiles: 4, maxTotalBytes: 21, saved: false },
		{ maxFiles: 4, maxTotalBytes: 22, saved: true },
		{ maxFiles: 4, maxTotalBytes: 22, replace: true, saved: true },
		{ maxFiles: 4, maxTotalBytes: 30, existing: true, saved: false },
		{ maxFiles: 5, maxTotalBytes: 24, existing: true, saved: false },
		{ maxFiles: 5, maxTotalBytes: 24, session: true, saved: true },
	])(
		'reserves the published Studio overlay during best-effort capture (%o)',
		async ({ maxFiles, maxTotalBytes, saved, existing, session, replace }) => {
			const f = await coordinatorFixture();
			f.session.integrations = [
				{ kind: 'marimo_studio', name: 'studio', version: 1, id: createIntegrationId() },
			];
			const encode = (value: string) => new TextEncoder().encode(value);
			f.fs.set('pyproject.toml', encode('[project]'));
			f.fs.set('studio/notebook/dashboard/view.toml', encode('view'));
			if (session) f.fs.set('__marimo__/session/notebook.py.json', encode('{}'));
			if (existing) await f.bucket.put(f.nb.workspaceFile('old.bin'), 'old');
			if (replace) await f.bucket.put(f.nb.workspaceFile('data.csv'), '0');
			const { notebooks } = createServices(f.bucket, undefined, {
				workspaceLimits: { maxFileBytes: 20, maxFiles, maxTotalBytes },
			});
			const coordinator = new SessionCaptureCoordinator({
				...f,
				notebooks,
				compute: fakeComputeFrom(f.instance),
				persistWorkspace: 'workspace',
			});
			const result = await coordinator.capture(f.session, f.instance);
			expect(result.critical.status).toBe('durable');
			expect(result.workspace.status).toBe('captured');
			expect(await (await f.bucket.get(f.nb.workspaceFile('data.csv')))?.text()).toBe(
				saved ? '1' : undefined,
			);
		},
	);

	it.each([
		{ maxFiles: 3, maxTotalBytes: 20, status: 'failed' },
		{ maxFiles: 4, maxTotalBytes: 19, status: 'failed' },
		{ maxFiles: 4, maxTotalBytes: 20, status: 'captured' },
		{ maxFiles: 4, maxTotalBytes: 20, status: 'captured', mirror: true },
		{ maxFiles: 4, maxTotalBytes: 21, status: 'failed', retained: true },
		{ maxFiles: 5, maxTotalBytes: 20, status: 'failed', retained: true },
		{ maxFiles: 5, maxTotalBytes: 21, status: 'captured', retained: true },
		{ maxFiles: 3, maxTotalBytes: 20, status: 'failed', prior: 'unchanged' },
		{ maxFiles: 3, maxTotalBytes: 20, status: 'captured', prior: 'changed' },
	])(
		'counts checkpoint overlays in the required workspace budget (%o)',
		async ({ maxFiles, maxTotalBytes, status, mirror, retained, prior }) => {
			const f = await coordinatorFixture();
			f.prepare.mockResolvedValue({ token: 'checkpoint', directory: '/checkpoint' });
			await f.instance.writeFiles([
				{ path: '/checkpoint/notebook.py', content: '# edited' },
				...(prior
					? []
					: [{ path: '/checkpoint/__marimo__/session/notebook.py.json', content: '{}' }]),
			]);
			if (retained) await f.bucket.put(f.nb.workspaceFile('.venv/data'), '1');
			if (mirror)
				await f.instance.writeFiles([
					{ path: '/workspace/__marimo__/session/notebook.py.json', content: '{"old":1}' },
				]);
			// The checkpoint has no pyproject.toml, so the next launch inherits these nine bytes.
			await f.notebooks.commitSession(
				f.project.id,
				f.notebook.id,
				{
					code: prior === 'unchanged' ? '# edited' : '# original',
					deps: '[project]',
					session: prior ? '{}' : undefined,
				},
				ACTOR,
			);
			const { notebooks } = createServices(f.bucket, undefined, {
				workspaceLimits: { maxFileBytes: 20, maxFiles, maxTotalBytes },
			});
			const coordinator = new SessionCaptureCoordinator({
				...f,
				notebooks,
				compute: fakeComputeFrom(f.instance),
				persistWorkspace: 'workspace',
			});
			const result = await coordinator.capture(f.session, f.instance, {
				includeWorkspace: 'required',
			});
			expect(result.critical.status).toBe('durable');
			expect(result.workspace.status).toBe(status);
			expect(await (await f.bucket.get(f.nb.workspaceFile('data.csv')))?.text()).toBe(
				status === 'captured' ? '1' : undefined,
			);
		},
	);

	it('resumes after a denied direct upload without pruning the mirror or losing the source', async () => {
		const f = await coordinatorFixture();
		const prior = f.nb.workspaceFile('prior.bin');
		await f.bucket.put(prior, 'keep');
		const bytes = new Uint8Array(8 * 1024 * 1024 + 1);
		f.fs.set('large.bin', bytes);
		f.instance.readFileStream = vi.fn();
		f.instance.directFiles = {
			fingerprint: async () => ({ version: 'v1', sha256: await sha256Hex(bytes) }),
			upload: vi.fn(),
			download: vi.fn(),
		};
		const bucket: Bucket = f.bucket;
		bucket.putStream = vi.fn();
		bucket.directTransfers = {
			download: vi.fn(),
			upload: async () => {
				throw new DirectTransferError('upload_part', 403);
			},
		};
		const capture = () =>
			f.coordinator.capture(f.session, f.instance, { includeWorkspace: 'required' });
		expect(await capture()).toMatchObject({
			critical: { status: 'durable' },
			workspace: { status: 'failed' },
			runtimeState: 'running',
		});
		expect(f.incompleteEvents()[0]).toMatchObject({
			workspace_phase: 'stream',
			workspace_reason: 'upload_part',
			workspace_http_status: 403,
			workspace_files: 0,
			workspace_bytes: 0,
		});
		expect(f.calls.destroy).toBe(0);
		expect(f.resume).toHaveBeenCalledOnce();
		expect(f.instance.readFileStream).not.toHaveBeenCalled();
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# edited');
		expect(await (await f.bucket.get(prior))?.text()).toBe('keep');
		expect(await f.bucket.head(f.nb.workspaceFile('large.bin'))).toBeNull();
		bucket.directTransfers.upload = async (key) =>
			bucket.put(key, bytes, { onlyIfNotExists: true });
		expect(await capture()).toMatchObject({ workspace: { status: 'captured' } });
		expect(await f.bucket.head(prior)).toBeNull();
		expect(await f.bucket.head(f.nb.workspaceFile('large.bin'))).toMatchObject({
			size: bytes.length,
		});
	});

	it('records critical durability despite workspace failure and reports the separate failure', async () => {
		const f = await coordinatorFixture();
		const put = f.bucket.put.bind(f.bucket);
		vi.spyOn(f.bucket, 'put').mockImplementation((key, value, options) => {
			if (key === f.nb.workspaceFile('data.csv')) throw new Error('private workspace error');
			return put(key, value, options);
		});
		expect(await f.coordinator.capture(f.session, f.instance)).toMatchObject({
			critical: { status: 'durable' },
			workspace: { status: 'failed' },
			runtimeState: 'running',
		});
		expect((await f.storedSession()).last_durable_capture).toBeDefined();
		const event = f.incompleteEvents()[0];
		expect(event).toMatchObject({
			critical_status: 'durable',
			workspace_status: 'failed',
			failure_phase: 'workspace',
		});
		expect(event).not.toHaveProperty('code');
		expect(JSON.stringify(event)).not.toContain('private workspace error');
		expect(f.resume).toHaveBeenCalledOnce();
	});

	it.each([false, true])(
		'resumes a background capture before publication (retainRuntime: %s)',
		async (retainRuntime) => {
			const f = await coordinatorFixture();
			const order: string[] = [];
			f.resume.mockImplementation(async () => {
				order.push('resume');
			});
			const commit = f.notebooks.commitSession.bind(f.notebooks);
			vi.spyOn(f.notebooks, 'commitSession').mockImplementation(async (...args) => {
				order.push('commit');
				return commit(...args);
			});
			const put = f.bucket.put.bind(f.bucket);
			vi.spyOn(f.bucket, 'put').mockImplementation((key, value, options) => {
				if (key === f.nb.source) order.push('put');
				return put(key, value, options);
			});
			const result = await f.coordinator.capture(f.session, f.instance, {
				retainRuntime,
				includeWorkspace: false,
			});
			expect(result.critical.status).toBe('durable');
			if (retainRuntime) {
				expect(result.runtimeState).toBe('paused');
				expect(order).not.toContain('resume');
			} else {
				expect(result.runtimeState).toBe('running');
				expect(order[0]).toBe('resume');
				expect(order.filter((step) => step === 'resume')).toHaveLength(1);
				expect(order).toContain('put');
			}
		},
	);

	it('preserves durable publication when the runtime disappears during resume', async () => {
		const f = await coordinatorFixture();
		const report = vi.spyOn(operationalLog, 'logOperationalError');
		f.resume.mockRejectedValue(new RuntimeMissingError('sandbox gone'));
		expect(
			await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false }),
		).toMatchObject({
			critical: { status: 'durable' },
			runtimeState: 'missing',
		});
		expect((await f.storedSession()).last_durable_capture).toBeDefined();
		expect(f.log).not.toHaveBeenCalledWith(
			expect.objectContaining({ event: 'session_capture_incomplete' }),
		);
		expect(report).toHaveBeenCalledWith(
			'session_capture_resume_failed',
			expect.objectContaining({ session_id: f.session.session_id }),
			expect.any(RuntimeMissingError),
		);
	});
});

describe('session capture outcomes', () => {
	it.each(['final-capture', 'sandbox-loss', 'storage-failure', 'hub-restart'] as const)(
		'recovers published artifact bytes after %s',
		async (failure) => {
			const artifacts = (generation: string) => ({
				'notebook.py': `# ${generation}`,
				'pyproject.toml': `[project]\nname = "${generation}"`,
				'__marimo__/notebook.html': `<p>${generation}</p>`,
				'__marimo__/session/notebook.py.json': JSON.stringify({ generation }),
				'data.csv': generation,
			});
			const env = await fixture(artifacts('saved'));
			expect((await env.capture({ includeWorkspace: false })).critical.status).toBe('durable');
			await env.instance.writeFiles(
				Object.entries(artifacts('latest')).map(([path, content]) => ({
					path: `/workspace/${path}`,
					content,
				})),
			);
			if (failure === 'storage-failure') {
				const put = env.bucket.put.bind(env.bucket);
				vi.spyOn(env.bucket, 'put').mockImplementation((key, value, options) => {
					if (key === env.nb.source) throw new Error('storage unavailable');
					return put(key, value, options);
				});
				expect((await env.capture({ includeWorkspace: false })).critical.status).toBe('uncertain');
			} else if (failure === 'final-capture') {
				expect((await env.capture()).critical.status).toBe('durable');
			}
			const recovered = new NotebookService(env.bucket, new CatalogService(env.bucket));
			const head = await recovered.beginSessionCapture(env.project.id, env.notebook.id);
			const version = head.versions[0];
			const stored = env.nb.version(version.version_id);
			const expected = artifacts(failure === 'final-capture' ? 'latest' : 'saved');
			expect(await recovered.getNotebookContent(env.project.id, env.notebook.id)).toBe(
				expected['notebook.py'],
			);
			expect(await (await env.bucket.get(stored.deps))!.text()).toBe(expected['pyproject.toml']);
			expect(
				await (await env.bucket.get(
					stored.capture(version.html_snapshot!.capture_id!).html,
				))!.text(),
			).toBe(expected['__marimo__/notebook.html']);
			expect(
				await (await env.bucket.get(
					stored.capture(version.session_snapshot!.capture_id!).session,
				))!.text(),
			).toBe(expected['__marimo__/session/notebook.py.json']);
			const data = await env.bucket.get(env.nb.workspaceFile('data.csv'));
			expect(data ? await data.text() : null).toBe(failure === 'final-capture' ? 'latest' : null);
		},
	);

	it.each(['starting', 'ready', 'stopping', 'failed'] as const)(
		'defers background capture while a secondary writer is %s',
		async (status) => {
			const env = await coordinatorFixture();
			const { session, log, prepare, coordinator } = env;
			const commit = vi.spyOn(env.notebooks, 'commitSession');
			expect(
				await coordinator.capture({ ...session, surfaces: { vscode: { status } } }, env.instance),
			).toMatchObject({
				critical: { status: 'failed', code: 'CAPTURE_UNSUPPORTED', retryable: false },
				runtimeState: 'running',
			});
			expect(log).toHaveBeenCalledWith(
				expect.objectContaining({
					event: 'session_capture_incomplete',
					session_id: session.session_id,
					code: 'CAPTURE_UNSUPPORTED',
					last_durable_capture_at: null,
					durable_capture_age_ms: null,
				}),
			);
			expect(prepare).not.toHaveBeenCalled();
			expect(commit).not.toHaveBeenCalled();
			expect(env.calls.destroy).toBe(0);
		},
	);

	it('keeps an invalid artifact actionable after native checkpoint rejection and abort', async () => {
		const env = await fixture();
		const session = await env.sessions.createSession({
			project_id: env.project.id,
			notebook_id: env.notebook.id,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		await env.sessions.claimEditor(env.project.id, env.notebook.id, session.session_id, 'shared');
		const exec = vi
			.spyOn(env.instance, 'exec')
			.mockResolvedValueOnce(
				execResult(true, JSON.stringify({ ok: true, state: 'running', generation: 0 }), ''),
			)
			.mockResolvedValueOnce(
				execResult(true, JSON.stringify({ ok: false, code: 'CAPTURE_INVALID_PATH' }), ''),
			)
			.mockResolvedValueOnce(execResult(true, JSON.stringify({ ok: true, state: 'running' }), ''));
		const commit = vi.spyOn(env.notebooks, 'commitSession');
		const coordinator = new SessionCaptureCoordinator({
			...env,
			compute: fakeComputeFrom(env.instance),
			persistWorkspace: 'source',
		});
		expect(await coordinator.capture(session, env.instance)).toMatchObject({
			critical: { status: 'failed', code: 'ARTIFACT_INVALID', retryable: false },
			runtimeState: 'running',
		});
		expect(exec.mock.calls[2][0]).toContain('"action":"abort"');
		expect(commit).not.toHaveBeenCalled();
	});

	it('revalidates ownership after acquiring the publication token', async () => {
		const env = await fixture();
		const old = await env.sessions.createSession({
			project_id: env.project.id,
			notebook_id: env.notebook.id,
			user_id: ACTOR,
		});
		await env.sessions.claimEditor(env.project.id, env.notebook.id, old.session_id, 'shared');
		expect(await env.sessions.ownsEditorClaim(old)).toBe(true);
		await env.sessions.releaseEditorFor(old);
		const replacement = await env.sessions.createSession({
			project_id: env.project.id,
			notebook_id: env.notebook.id,
			user_id: ACTOR,
		});
		await env.sessions.claimEditor(
			env.project.id,
			env.notebook.id,
			replacement.session_id,
			'shared',
		);
		await env.notebooks.fenceSessionPublications(env.project.id, env.notebook.id);
		const begin = vi.spyOn(env.notebooks, 'beginSessionCapture');
		const validate = vi.fn(async () => {
			expect(begin).toHaveBeenCalledOnce();
			await env.sessions.assertCaptureOwnership(old);
		});
		const commit = vi.spyOn(env.notebooks, 'commitSession');
		expect(await env.capture({ assertOwnership: validate })).toMatchObject({
			critical: { status: 'failed' },
		});
		expect(validate).toHaveBeenCalledOnce();
		expect(commit).not.toHaveBeenCalled();
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# original',
		);
	});

	it('returns the committed version and capture timestamp for critical success', async () => {
		const env = await fixture();
		const result = await env.capture();
		expect(result).toMatchObject({
			critical: {
				status: 'durable',
				capturedAt: expect.any(String),
				publication: { newVersion: true },
			},
			workspace: { status: 'captured' },
		});
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# edited',
		);
		expect(env.calls.destroy).toBe(0);
	});

	it('does not report a durable capture when publication returns null', async () => {
		const env = await fixture();
		vi.spyOn(env.notebooks, 'commitSession').mockResolvedValue(null);
		expect(await env.capture()).toMatchObject({
			critical: { status: 'failed', code: 'SOURCE_NOT_COMMITTED', retryable: false },
		});
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# original',
		);
	});

	it('does not publish a missing required source', async () => {
		const env = await fixture({});
		env.instance.readFileBounded = async () => readFileFailure('NOT_FOUND');
		const commit = vi.spyOn(env.notebooks, 'commitSession');
		expect(await env.capture()).toMatchObject({
			critical: { status: 'failed', code: 'SOURCE_MISSING', retryable: false },
		});
		expect(commit).not.toHaveBeenCalled();
	});

	it('keeps a critical read failure distinct from a bulk workspace failure', async () => {
		const env = await fixture();
		const read = env.instance.readFileBounded!.bind(env.instance);
		env.instance.readFileBounded = (path, options) =>
			path.endsWith('/notebook.py')
				? Promise.resolve(readFileFailure('READ_FAILED'))
				: read(path, options);
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation((key, value, opts) =>
			key === env.nb.workspaceFile('data.csv')
				? Promise.reject(new Error('Bulk failure'))
				: put(key, value, opts),
		);
		const result = await env.capture();
		expect(result).toMatchObject({
			critical: { status: 'failed', code: 'SOURCE_UNAVAILABLE' },
			workspace: { status: 'failed' },
		});
		if (result.critical.status === 'failed')
			expect(result.critical.cause).toMatchObject({ code: 'READ_FAILED' });
	});

	it('preserves confirmed critical success when only bulk workspace capture fails', async () => {
		const env = await fixture();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation((key, value, opts) =>
			key === env.nb.workspaceFile('data.csv')
				? Promise.reject(new Error('Bulk failure'))
				: put(key, value, opts),
		);
		expect(await env.capture()).toMatchObject({
			critical: { status: 'durable' },
			workspace: { status: 'failed' },
		});
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# edited',
		);
	});
	it.each([false, true])(
		'does not let optional HTML storage mask critical outcome (source failure: %s)',
		async (sourceFails) => {
			const env = await fixture({
				'notebook.py': '# edited',
				'__marimo__/notebook.html': '<p>output</p>',
			});
			const put = env.bucket.put.bind(env.bucket);
			vi.spyOn(env.bucket, 'put').mockImplementation((key, body, options) => {
				if (key.includes('/captures/') && key.endsWith('.html'))
					throw new Error('HTML unavailable');
				if (sourceFails && key === env.nb.source) throw new Error('Source unavailable');
				return put(key, body, options);
			});
			const result = await env.capture();
			expect(result.critical).toMatchObject(
				sourceFails
					? { status: 'uncertain', code: 'PUBLICATION_UNCERTAIN' }
					: { status: 'durable', publication: { capturedHtml: false } },
			);
		},
	);

	it('marks a lost publication acknowledgement uncertain even when bytes were committed', async () => {
		const env = await fixture();
		const put = env.bucket.put.bind(env.bucket);
		vi.spyOn(env.bucket, 'put').mockImplementation(async (key, value, opts) => {
			const result = await put(key, value, opts);
			if (key === env.nb.source) throw new Error('Acknowledgement lost');
			return result;
		});
		expect(await env.capture()).toMatchObject({
			critical: { status: 'uncertain', code: 'PUBLICATION_UNCERTAIN' },
		});
		expect(await env.notebooks.getNotebookContent(env.project.id, env.notebook.id)).toBe(
			'# edited',
		);
	});

	it('does not access the notebook or sandbox for discard-only captures', async () => {
		const env = await fixture();
		const get = vi.spyOn(env.notebooks, 'getNotebook');
		expect(await env.capture({ persistEdits: false })).toEqual({
			critical: { status: 'not_required', reason: 'discard' },
			workspace: { status: 'skipped' },
		});
		expect(get).not.toHaveBeenCalled();
		expect(env.calls.readFile).toHaveLength(0);
	});

	it('does not mirror bulk files during periodic source capture', async () => {
		const env = await fixture();
		expect(await env.capture({ includeWorkspace: false })).toMatchObject({
			critical: { status: 'durable' },
			workspace: { status: 'skipped' },
		});
		expect(await env.bucket.get(env.nb.workspaceFile('data.csv'))).toBeNull();
	});
	it.each(['pyproject.toml', '__marimo__/session/notebook.py.json'])(
		'rejects failed critical artifact reads for %s',
		async (relative) => {
			const env = await fixture();
			const read = env.instance.readFileBounded!.bind(env.instance);
			env.instance.readFileBounded = (path, options) =>
				path.endsWith(`/${relative}`)
					? Promise.resolve(readFileFailure('READ_FAILED'))
					: read(path, options);
			const commit = vi.spyOn(env.notebooks, 'commitSession');
			expect(await env.capture()).toMatchObject({
				critical: { status: 'failed', code: 'SOURCE_UNAVAILABLE' },
			});
			expect(commit).not.toHaveBeenCalled();
		},
	);

	it('does not block critical publication when optional HTML cannot be read', async () => {
		const env = await fixture();
		const read = env.instance.readFileBounded!.bind(env.instance);
		env.instance.readFileBounded = (path, options) =>
			path.endsWith('.html')
				? Promise.resolve(readFileFailure('READ_FAILED'))
				: read(path, options);
		expect(await env.capture()).toMatchObject({
			critical: { status: 'durable', publication: { capturedHtml: false } },
		});
	});

	it('reports unsupported bounded reads without claiming the source is missing', async () => {
		const env = await fixture();
		delete env.instance.readFileBounded;
		expect(await env.capture()).toMatchObject({
			critical: { status: 'failed', code: 'CAPTURE_UNSUPPORTED', retryable: false },
		});
	});

	it('reports an oversized critical source as non-retryable', async () => {
		const env = await fixture();
		const list = env.instance.listFiles.bind(env.instance);
		vi.spyOn(env.instance, 'listFiles').mockImplementation(async (...args) => {
			const result = await list(...args);
			if (result.success)
				for (const file of result.files) {
					if (file.relativePath === 'notebook.py') file.size = MAX_ARTIFACT_BYTES + 1;
				}
			return result;
		});
		const commit = vi.spyOn(env.notebooks, 'commitSession');
		expect(await env.capture()).toMatchObject({
			critical: { status: 'failed', code: 'ARTIFACT_TOO_LARGE', retryable: false },
		});
		expect(commit).not.toHaveBeenCalled();
	});
});

describe('capture instrumentation and publication fences', () => {
	it('measures visibility and durability after their writes, before optional workspace work', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'performance'] });
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		const f = await coordinatorFixture();
		const acknowledgedAt = Date.now() - 100;
		const put = f.bucket.put.bind(f.bucket);
		vi.spyOn(f.bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === f.nb.source) vi.setSystemTime(Date.now() + 200);
			if (key === f.nb.workspaceFile('data.csv')) vi.setSystemTime(Date.now() + 1000);
			return put(key, value, options);
		});
		const receipt = f.sessions.recordDurableCapture.bind(f.sessions);
		vi.spyOn(f.sessions, 'recordDurableCapture').mockImplementation(async (...args) => {
			vi.setSystemTime(Date.now() + 50);
			return receipt(...args);
		});
		const get = vi.spyOn(f.notebooks, 'getNotebook');
		const result = await f.coordinator.capture(
			{
				...f.session,
				save_dirty: { id: 'dirty', acknowledged_at: new Date(acknowledgedAt).toISOString() },
			},
			f.instance,
		);
		expect(result.critical.status).toBe('durable');
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.source_visible_lag_ms',
			300,
			undefined,
		);
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.durable_lag_ms',
			350,
			undefined,
		);
		for (const phase of [
			'ownership',
			'prepare',
			'artifact_read',
			'resume',
			'source_publish',
			'receipt',
			'workspace',
		])
			expect(f.metrics.histogram).toHaveBeenCalledWith(
				'sessions.capture.phase_ms',
				expect.any(Number),
				{ phase, outcome: 'success' },
			);
		expect(f.metrics.histogram).toHaveBeenCalledWith('sessions.capture.artifact_bytes', 8, {
			artifact: 'code',
		});
		expect(get).toHaveBeenCalledOnce();
	});

	it('does not let a throwing metrics exporter change publication or resume', async () => {
		const f = await coordinatorFixture();
		f.metrics.histogram.mockImplementation(() => {
			throw new Error('export failed');
		});
		f.metrics.increment.mockImplementation(() => {
			throw new Error('export failed');
		});
		expect((await f.coordinator.capture(f.session, f.instance)).critical.status).toBe('durable');
		expect(f.resume).toHaveBeenCalledOnce();
		expect((await f.storedSession()).last_durable_capture).toBeDefined();
	});

	it('records a failed phase and permits a later successful capture', async () => {
		const f = await coordinatorFixture();
		f.prepare.mockRejectedValueOnce(new Error('private contents'));
		expect((await f.coordinator.capture(f.session, f.instance)).critical.status).toBe('failed');
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.phase_ms',
			expect.any(Number),
			{ phase: 'prepare', outcome: 'failed' },
		);
		expect(f.metrics.histogram.mock.calls.map(([name]) => name)).not.toContain(
			'sessions.capture.durable_ms',
		);
		expect(JSON.stringify(f.metrics.histogram.mock.calls)).not.toContain('private contents');
		expect((await f.coordinator.capture(f.session, f.instance)).critical.status).toBe('durable');
	});

	it.each([false, true])(
		'fences an overlapping older capture after newer publication (stop: %s)',
		async (retainRuntime) => {
			const f = await coordinatorFixture();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const commit = f.notebooks.commitSession.bind(f.notebooks);
			vi.spyOn(f.notebooks, 'commitSession').mockImplementationOnce(async (...args) => {
				entered.resolve();
				await release.promise;
				return commit(...args);
			});
			const older = f.coordinator.capture(f.session, f.instance, { includeWorkspace: false });
			await entered.promise;
			try {
				await f.instance.writeFiles([{ path: '/workspace/notebook.py', content: '# newest' }]);
				expect(
					(
						await f.coordinator.capture(f.session, f.instance, {
							includeWorkspace: false,
							retainRuntime,
						})
					).critical.status,
				).toBe('durable');
			} finally {
				release.resolve();
			}
			expect((await older).critical.status).toBe('uncertain');
			const recovered = new NotebookService(f.bucket, new CatalogService(f.bucket));
			expect(await recovered.getNotebookContent(f.project.id, f.notebook.id)).toBe('# newest');
			expect(f.calls.destroy).toBe(0);
		},
	);

	it('publishes new native outputs with unchanged source, then skips identical uploads', async () => {
		const f = await coordinatorFixture();
		const output = '/workspace/__marimo__/session/notebook.py.json';
		await f.instance.writeFiles([{ path: output, content: '{"output":1}' }]);
		const first = await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false });
		await f.instance.writeFiles([{ path: output, content: '{"output":2}' }]);
		const second = await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false });
		expect(first.critical.status).toBe('durable');
		expect(second.critical).toMatchObject({
			status: 'durable',
			publication: { newVersion: false, capturedSession: true },
		});
		f.metrics.histogram.mockClear();
		expect(
			(await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false })).critical
				.status,
		).toBe('durable');
		expect(
			f.metrics.histogram.mock.calls.some(([name]) => name === 'sessions.capture.uploaded_bytes'),
		).toBe(false);
		const recovered = new NotebookService(f.bucket, new CatalogService(f.bucket));
		const head = await recovered.beginSessionCapture(f.project.id, f.notebook.id);
		const version = head.versions[0];
		const key = f.nb
			.version(version.version_id)
			.capture(version.session_snapshot!.capture_id!).session;
		expect(await (await f.bucket.get(key))!.text()).toBe('{"output":2}');
	});
});

it('rejects an in-flight publication after editor replacement fences the source head', async () => {
	const f = await coordinatorFixture();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const commit = f.notebooks.commitSession.bind(f.notebooks);
	vi.spyOn(f.notebooks, 'commitSession').mockImplementationOnce(async (...args) => {
		entered.resolve();
		await release.promise;
		return commit(...args);
	});
	const capture = f.coordinator.capture(f.session, f.instance, { includeWorkspace: false });
	await entered.promise;
	try {
		await f.sessions.releaseEditorFor(f.session);
		const replacement = await f.sessions.createSession({
			project_id: f.project.id,
			notebook_id: f.notebook.id,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		await f.sessions.claimEditor(f.project.id, f.notebook.id, replacement.session_id, 'shared');
		await f.notebooks.fenceSessionPublications(f.project.id, f.notebook.id);
	} finally {
		release.resolve();
	}
	expect((await capture).critical).toMatchObject({
		status: 'uncertain',
		code: 'PUBLICATION_UNCERTAIN',
	});
	expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# original');
	expect((await f.storedSession()).last_durable_capture).toBeUndefined();
	expect(f.metrics.histogram.mock.calls.map(([name]) => name)).not.toContain(
		'sessions.capture.source_visible_ms',
	);
	expect(f.resume).toHaveBeenCalledOnce();
});

describe('capture boundary failures', () => {
	it('preserves a newer save acknowledgement that arrives during publication', async () => {
		const f = await coordinatorFixture();
		const first = await f.sessions.acknowledgeRuntimeSave(f.project.id, f.session.session_id);
		const commit = f.notebooks.commitSession.bind(f.notebooks);
		let newer: Awaited<ReturnType<typeof f.sessions.acknowledgeRuntimeSave>>;
		vi.spyOn(f.notebooks, 'commitSession').mockImplementationOnce(async (...args) => {
			newer = await f.sessions.acknowledgeRuntimeSave(f.project.id, f.session.session_id);
			return commit(...args);
		});
		expect(
			(await f.coordinator.capture(first, f.instance, { includeWorkspace: false })).critical.status,
		).toBe('durable');
		expect((await f.storedSession()).save_dirty).toEqual(newer!.save_dirty);
		expect(
			(await f.coordinator.capture(newer!, f.instance, { includeWorkspace: false })).critical
				.status,
		).toBe('durable');
		expect((await f.storedSession()).save_dirty).toBeUndefined();
	});

	it('records critical durability while optional workspace upload remains blocked', async () => {
		const f = await coordinatorFixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const put = f.bucket.put.bind(f.bucket);
		vi.spyOn(f.bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === f.nb.workspaceFile('data.csv')) {
				entered.resolve();
				await release.promise;
				throw new Error('workspace upload failed');
			}
			return put(key, value, options);
		});
		const capture = f.coordinator.capture(f.session, f.instance);
		await entered.promise;
		try {
			expect((await f.storedSession()).last_durable_capture).toBeDefined();
			expect(f.metrics.increment).toHaveBeenCalledWith('sessions.capture.durable');
			expect(f.resume).toHaveBeenCalledOnce();
		} finally {
			release.resolve();
		}
		expect(await capture).toMatchObject({
			critical: { status: 'durable' },
			workspace: { status: 'failed' },
			runtimeState: 'running',
		});
	});

	it('does not publish partial artifacts when the native session upload fails', async () => {
		const f = await coordinatorFixture();
		await f.instance.writeFiles([
			{ path: '/workspace/__marimo__/notebook.html', content: '<p>new</p>' },
			{ path: '/workspace/__marimo__/session/notebook.py.json', content: '{"output":1}' },
		]);
		const put = f.bucket.put.bind(f.bucket);
		vi.spyOn(f.bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key.includes('/captures/') && key.endsWith('.json'))
				throw new Error('session upload failed');
			return put(key, value, options);
		});
		expect(
			await f.coordinator.capture(f.session, f.instance, {
				retainRuntime: true,
				includeWorkspace: false,
			}),
		).toMatchObject({
			critical: { status: 'uncertain', code: 'PUBLICATION_UNCERTAIN' },
			runtimeState: 'running',
		});
		expect(await f.notebooks.getNotebookContent(f.project.id, f.notebook.id)).toBe('# original');
		expect((await f.storedSession()).last_durable_capture).toBeUndefined();
		expect(f.metrics.histogram.mock.calls.map(([name]) => name)).not.toContain(
			'sessions.capture.source_visible_ms',
		);
		expect(f.calls.destroy).toBe(0);
	});

	it('retains uncertainty when both publication and runtime resume fail', async () => {
		const f = await coordinatorFixture();
		vi.spyOn(f.notebooks, 'commitSession').mockRejectedValueOnce(
			new Error('publication unavailable'),
		);
		f.resume.mockRejectedValueOnce(new Error('resume unavailable'));
		expect(
			await f.coordinator.capture(f.session, f.instance, {
				retainRuntime: true,
				includeWorkspace: false,
			}),
		).toMatchObject({
			critical: { status: 'uncertain', code: 'PUBLICATION_UNCERTAIN', retryable: true },
			runtimeState: 'unknown',
		});
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.phase_ms',
			expect.any(Number),
			{ phase: 'resume', outcome: 'failed' },
		);
		expect((await f.storedSession()).last_durable_capture).toBeUndefined();
		expect(f.calls.destroy).toBe(0);
		expect(
			(await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false })).critical
				.status,
		).toBe('durable');
	});

	it('counts UTF-8 bytes and empty artifacts after resuming the background runtime', async () => {
		const f = await coordinatorFixture();
		await f.instance.writeFiles([
			{ path: '/workspace/notebook.py', content: '# é🙂' },
			{ path: '/workspace/__marimo__/notebook.html', content: '' },
		]);
		expect(
			(await f.coordinator.capture(f.session, f.instance, { includeWorkspace: false })).critical
				.status,
		).toBe('durable');
		expect(f.metrics.histogram).toHaveBeenCalledWith('sessions.capture.artifact_bytes', 8, {
			artifact: 'code',
		});
		expect(f.metrics.histogram).toHaveBeenCalledWith('sessions.capture.artifact_bytes', 0, {
			artifact: 'html',
		});
		const bytesCall = f.metrics.histogram.mock.calls.findIndex(
			([name]) => name === 'sessions.capture.artifact_bytes',
		);
		expect(f.resume).toHaveBeenCalledOnce();
		expect(f.resume.mock.invocationCallOrder[0]).toBeLessThan(
			f.metrics.histogram.mock.invocationCallOrder[bytesCall],
		);
	});

	it('clamps lag when a save acknowledgement is ahead of the local clock', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const f = await coordinatorFixture();
		expect(
			(
				await f.coordinator.capture(
					{
						...f.session,
						save_dirty: {
							id: 'future',
							acknowledged_at: new Date(Date.now() + 60_000).toISOString(),
						},
					},
					f.instance,
					{ includeWorkspace: false },
				)
			).critical.status,
		).toBe('durable');
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.source_visible_lag_ms',
			0,
			undefined,
		);
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.durable_lag_ms',
			0,
			undefined,
		);
	});
});

it.each(['wrong-attempt', 'wrong-lease', 'expired'] as const)(
	'rejects %s stop ownership before preparing a checkpoint',
	async (failure) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const f = await coordinatorFixture();
		const requested = await f.sessions.requestStop(f.project.id, f.session.session_id);
		const leaseId = crypto.randomUUID();
		const claimed = (await f.sessions.claimStop(requested, leaseId))!;
		const lease = {
			attemptId: failure === 'wrong-attempt' ? crypto.randomUUID() : claimed.stop!.id,
			leaseId: failure === 'wrong-lease' ? crypto.randomUUID() : leaseId,
		};
		if (failure === 'expired') vi.setSystemTime(new Date(claimed.stop!.lease_expires_at!));
		const commit = vi.spyOn(f.notebooks, 'commitSession');
		expect(
			(
				await f.coordinator.capture(claimed, f.instance, {
					retainRuntime: true,
					includeWorkspace: false,
					stopLease: lease,
					assertOwnership: () => f.sessions.assertCaptureOwnership(claimed, lease),
				})
			).critical,
		).toMatchObject({ status: 'failed', retryable: true });
		expect(f.prepare).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.phase_ms',
			expect.any(Number),
			{ phase: 'ownership', outcome: 'failed' },
		);
		expect(f.calls.destroy).toBe(0);
	},
);

it.each([false, true])(
	'records transactional durability before metadata and catalog work (stop: %s)',
	async (retainRuntime) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const f = await coordinatorFixture();
		const start = Date.now();
		let elapsed = 0;
		vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
		const advance = (ms: number) => {
			elapsed += ms;
			vi.setSystemTime(start + elapsed);
		};
		const services = createServices({
			...bucketStorage(f.bucket),
			transactions: {
				async run(_scopes, work) {
					const result = await work({
						records: f.bucket,
						sessions: { list: vi.fn().mockRejectedValue(new Error('Unexpected indexed query')) },
					});
					advance(200);
					return result;
				},
			},
		});
		let session = await services.sessions.acknowledgeRuntimeSave(
			f.project.id,
			f.session.session_id,
		);
		let stopLease: { attemptId: string; leaseId: string } | undefined;
		if (retainRuntime) {
			session = await services.sessions.requestStop(f.project.id, session.session_id);
			const leaseId = crypto.randomUUID();
			session = (await services.sessions.claimStop(session, leaseId))!;
			stopLease = { attemptId: session.stop!.id, leaseId };
		}
		const separateReceipt = vi.spyOn(services.sessions, 'recordDurableCapture');
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const put = f.bucket.put.bind(f.bucket);
		vi.spyOn(f.bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === f.nb.meta) {
				entered.resolve();
				await release.promise;
				advance(500);
			}
			return put(key, value, options);
		});
		const reconcile = services.catalog.updateNotebookEntry.bind(services.catalog);
		vi.spyOn(services.catalog, 'updateNotebookEntry').mockImplementation(async (...args) => {
			advance(700);
			return reconcile(...args);
		});
		const coordinator = new SessionCaptureCoordinator({
			...f,
			...services,
			compute: fakeComputeFrom(f.instance),
			persistWorkspace: 'source',
			metrics: f.metrics,
		});
		const capture = coordinator.capture(session, f.instance, {
			retainRuntime,
			includeWorkspace: false,
			stopLease,
			...(stopLease
				? { assertOwnership: () => services.sessions.assertCaptureOwnership(session, stopLease) }
				: {}),
		});
		await entered.promise;
		const atCommit = [...f.metrics.histogram.mock.calls];
		release.resolve();
		expect((await capture).critical.status).toBe('durable');
		expect(atCommit).toContainEqual(['sessions.capture.durable_ms', 200, undefined]);
		expect(atCommit).toContainEqual(['sessions.capture.durable_lag_ms', 200, undefined]);
		expect(
			f.metrics.histogram.mock.calls.filter(([name]) => name === 'sessions.capture.durable_ms'),
		).toHaveLength(1);
		expect(f.metrics.increment).toHaveBeenCalledExactlyOnceWith('sessions.capture.durable');
		expect(f.metrics.histogram).toHaveBeenCalledWith(
			'sessions.capture.total_ms',
			1400,
			expect.anything(),
		);
		expect(separateReceipt).not.toHaveBeenCalled();
		expect((await f.storedSession()).last_durable_capture).toBeDefined();
	},
);

it('does not report confirmed durability after a lost transaction acknowledgement', async () => {
	const f = await coordinatorFixture();
	const services = createServices({
		...bucketStorage(f.bucket),
		transactions: {
			async run(_scopes, work) {
				await work({
					records: f.bucket,
					sessions: { list: vi.fn().mockRejectedValue(new Error('Unexpected indexed query')) },
				});
				throw new Error('Commit acknowledgement lost');
			},
		},
	});
	const coordinator = new SessionCaptureCoordinator({
		...f,
		...services,
		compute: fakeComputeFrom(f.instance),
		persistWorkspace: 'source',
		metrics: f.metrics,
	});
	expect(
		await coordinator.capture(f.session, f.instance, {
			retainRuntime: true,
			includeWorkspace: false,
		}),
	).toMatchObject({
		critical: { status: 'uncertain', code: 'PUBLICATION_UNCERTAIN' },
		runtimeState: 'running',
	});
	expect((await f.storedSession()).last_durable_capture).toBeDefined();
	expect(f.metrics.histogram.mock.calls.map(([name]) => name)).not.toContain(
		'sessions.capture.durable_ms',
	);
	expect(f.metrics.increment).not.toHaveBeenCalledWith('sessions.capture.durable');
	expect(f.resume).toHaveBeenCalledOnce();
	expect(f.calls.destroy).toBe(0);
});
