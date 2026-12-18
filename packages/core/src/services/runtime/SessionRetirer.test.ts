import { RuntimeCaptureClient } from './runtimeCapture';
import { execResult, listFilesFailure, readFileFailure } from '../../ports/sandbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotebookId, createProjectId, createSandboxId, createVersionId } from '../../ids';
import { NotFoundError, SessionPersistenceRequiredError } from '../../errors';
import { paths } from '../../paths';
import type { FilesystemSnapshots, SandboxInstance, SandboxProvider } from '../../ports/sandbox';
import type { Session } from '../../schema';
import {
	ACTOR,
	fakeComputeFrom,
	makeFakeSandbox as makeEmptySandbox,
	makeFsSandbox,
	makeLocalSource,
	makeNotebookMeta,
	makeSession,
	makeVersion,
	MemoryBucket,
	uid,
} from '../../testing';
import { CatalogService } from '../catalog/CatalogService';
import { resolveRestoreSnapshot } from '../content/filesystemSnapshots';
import { NotebookService } from '../content/NotebookService';
import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import type { SessionCaptureResult } from './sessionCapture';

function captured(saved = true): SessionCaptureResult {
	return saved
		? {
				critical: {
					status: 'durable',
					capturedAt: new Date().toISOString(),
					publication: {
						versionId: createVersionId(),
						newVersion: true,
						capturedHtml: false,
						capturedSession: false,
					},
				},
				workspace: { status: 'skipped' },
				runtime: { token: crypto.randomUUID(), directory: '/workspace' },
				runtimeState: 'paused',
			}
		: {
				critical: { status: 'not_required', reason: 'remote_source' },
				workspace: { status: 'skipped' },
			};
}

import { SessionRetirer } from './SessionRetirer';
import { SessionService } from './SessionService';
import * as thumbnailCapture from './captureThumbnail';
import { marimoSurface } from './surfaces/marimo';
import { SurfaceManager } from './surfaces/SurfaceManager';
import { SurfaceRegistry } from './surfaces/registry';
import { vscodeSurface } from './surfaces/vscode';

function makeFakeSandbox(
	options: Parameters<typeof makeEmptySandbox>[0] = {
		files: { '/workspace/notebook.py': 'print(1)' },
	},
) {
	return makeEmptySandbox(options);
}

function snapshotProvider(
	instance: SandboxInstance,
	opts: { failCapture?: boolean } = {},
): SandboxProvider & FilesystemSnapshots {
	return {
		filesystemSnapshotsEnabled: true,
		create: () => instance,
		proxy: async () => null,
		createFromSnapshot: () => instance,
		captureSnapshot: async () => {
			if (opts.failCapture) throw new Error('snapshot unavailable');
			return { snapshotId: 'snapshot-after-takeover' };
		},
		deleteSnapshot: async () => {},
	};
}

describe('SessionRetirer', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;
	let notebooks: NotebookService;
	const projectId = createProjectId();
	const notebookId = createNotebookId();

	beforeEach(async () => {
		vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue({
			token: crypto.randomUUID(),
			directory: '/workspace',
		});
		vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
		vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
		vi.spyOn(RuntimeCaptureClient.prototype, 'status').mockImplementation(async () => ({
			ok: true,
			state: 'stopped',
			token: (await sessions.listSessions()).find((item) => item.stop?.runtime_token)?.stop
				?.runtime_token,
		}));
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
		notebooks = new NotebookService(bucket, new CatalogService(bucket));
		const meta = makeNotebookMeta({ id: notebookId, project_id: projectId });
		await bucket.put(paths.project(projectId).notebook(notebookId).meta, JSON.stringify(meta));
		vi.spyOn(notebooks, 'getNotebook').mockResolvedValue({
			meta,
			source: makeLocalSource(),
			readme: null,
		});
		vi.spyOn(notebooks, 'prepareSessionCapture').mockResolvedValue({
			source: makeLocalSource(),
		} as never);
		vi.spyOn(notebooks, 'commitSession').mockResolvedValue({
			versionId: createVersionId(),
			newVersion: true,
			capturedHtml: false,
			capturedSession: false,
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function persistentSession(overrides: Partial<Session> = {}): Promise<Session> {
		const session = makeSession({
			project_id: projectId,
			notebook_id: notebookId,
			sandbox_id: createSandboxId(),
			editor_sandbox_sharing: 'exclusive',
			...overrides,
		});
		await bucket.put(paths.session(projectId, session.session_id), JSON.stringify(session));
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'exclusive');
		return session;
	}

	function expiredEditor(overrides: Partial<Session> = {}) {
		return persistentSession({
			status: 'expired',
			sandbox_url: 'https://kernel.example',
			started_at: new Date(Date.now() - 60 * 60_000).toISOString(),
			...overrides,
		});
	}

	function retirer(compute: SandboxProvider): SessionRetirer {
		return new SessionRetirer({
			sessions,
			notebooks,
			compute,
			bucket,
			persistWorkspace: 'source',
		});
	}

	async function reserveTakeover(session: Session, takeoverId: string): Promise<void> {
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId,
			requestedBy: uid('user_01HXY00000000000000000001'),
			expectedHolder: session.session_id,
			expectedActivity: 'idle',
		});
	}

	it.each(['missing', 'transport'] as const)(
		'never creates compute when strict retirement reconnect reports %s',
		async (failure) => {
			const session = await persistentSession({ status: 'failed' });
			const { instance, calls } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			const create = vi.spyOn(compute, 'create');
			vi.spyOn(compute, 'connectExisting').mockImplementation(() => {
				throw failure === 'missing'
					? new NotFoundError('Runtime gone')
					: new Error('Provider unavailable');
			});
			const result = await retirer(compute).reclaim(session);
			expect(result.reclaimed).toBe(failure === 'missing');
			expect(create).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
			expect(
				(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at !==
					undefined,
			).toBe(failure === 'missing');
		},
	);

	it('retains legacy retirement for a provider without strict reconnect', async () => {
		const session = await persistentSession({ status: 'failed' });
		const { instance, calls } = makeFakeSandbox();
		const create = vi.fn(() => instance);
		expect((await retirer({ create, proxy: async () => null }).reclaim(session)).reclaimed).toBe(
			true,
		);
		expect(create).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
	});

	it.each(['retire', 'takeover'] as const)(
		'retains the editor on an incomplete required workspace listing during %s',
		async (operation) => {
			const { instance, calls } = makeFsSandbox({
				files: { 'notebook.py': '# saved', 'data.csv': 'new' },
			});
			vi.spyOn(instance, 'listFiles').mockResolvedValue(listFilesFailure());
			const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
			const service = new SessionRetirer({
				sessions,
				notebooks,
				compute: fakeComputeFrom(instance),
				bucket,
				persistWorkspace: 'workspace',
				requireWorkspaceOnStop: true,
				metrics,
			});
			const session = await persistentSession();
			if (operation === 'takeover') {
				await reserveTakeover(session, 'workspace-retry');
				await expect(
					service.retireForTakeover(session, uid('user_01HXY00000000000000000001')),
				).rejects.toThrow('The editor could not be saved and remains retained');
			} else {
				await expect(service.retire(session, { thumbnail: 'skip' })).rejects.toBeInstanceOf(
					SessionPersistenceRequiredError,
				);
			}
			expect(calls.destroy).toBe(0);
			expect((await sessions.getSession(projectId, session.session_id)).stop).toMatchObject({
				outcome: 'retained',
				failure: { code: 'WORKSPACE_CAPTURE_FAILED' },
			});
			expect(metrics.increment).toHaveBeenCalledWith(
				'sessions.stop',
				1,
				expect.objectContaining({ outcome: 'retained' }),
			);
			expect(metrics.histogram).not.toHaveBeenCalledWith(
				'sessions.age_at_stop_seconds',
				expect.anything(),
				expect.anything(),
			);
		},
	);

	it.each([true, false])('records one terminal stop after a replay (force=%s)', async (force) => {
		const metrics = { increment: vi.fn(), gauge: vi.fn(), histogram: vi.fn() };
		const { instance } = makeFakeSandbox();
		const service = new SessionRetirer({
			sessions,
			notebooks,
			compute: fakeComputeFrom(instance),
			bucket,
			persistWorkspace: 'source',
			metrics,
		});
		const session = await persistentSession();
		const requested = await service.requestStop(session, { force });
		const stopped = await service.stop(requested);
		await service.stop(stopped);
		const tags = { mode: 'edit', reason: 'user', outcome: force ? 'forced' : 'saved' };
		expect(metrics.increment.mock.calls.filter(([name]) => name === 'sessions.stop')).toEqual([
			['sessions.stop', 1, tags],
		]);
		expect(metrics.histogram).toHaveBeenCalledWith(
			'sessions.age_at_stop_seconds',
			expect.any(Number),
			tags,
		);
	});

	it('uses the persisted reference for capture and destruction', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession({ reconnect_reference: 'teardown-reference' });
		const provider = fakeComputeFrom(instance);
		const create = vi.spyOn(provider, 'create');
		const connect = vi.spyOn(provider, 'connectExisting');
		await sessions.beginTerminating(projectId, session.session_id);
		await retirer(provider).retire(session, { thumbnail: 'skip' });
		expect(connect).toHaveBeenCalledExactlyOnceWith(session.sandbox_id, {
			owner: { projectId, userId: session.user_id },
			reconnectReference: 'teardown-reference',
		});
		expect(create).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
	});

	it.each(['skip', 'bounded', 'full'] as const)(
		'applies the %s thumbnail policy before destruction',
		async (thumbnail) => {
			const { instance } = makeFakeSandbox();
			vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured());
			const capture = vi.spyOn(thumbnailCapture, 'captureThumbnail').mockResolvedValue();
			const destroy = vi.spyOn(instance, 'destroy');
			const session = await persistentSession();
			await sessions.beginTerminating(projectId, session.session_id);
			const started = Date.now();
			await retirer(fakeComputeFrom(instance)).retire(session, { thumbnail });
			if (thumbnail === 'skip') expect(capture).not.toHaveBeenCalled();
			else {
				expect(capture).toHaveBeenCalledOnce();
				const deadline = capture.mock.calls[0][6]!;
				{
					expect(deadline).toBeGreaterThanOrEqual(started + 3_000);
					expect(deadline).toBeLessThanOrEqual(Date.now() + 3_000);
				}
				expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
					destroy.mock.invocationCallOrder[0],
				);
			}
			expect(destroy).toHaveBeenCalledOnce();
		},
	);

	it.each([true, false])(
		'captures a bounded thumbnail before pausing writers (enabled=%s)',
		async (enabled) => {
			const { instance } = makeFakeSandbox();
			const order: string[] = [];
			vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockImplementation(async () => {
				order.push('save');
				return captured();
			});
			vi.spyOn(thumbnailCapture, 'captureThumbnail').mockImplementation(async () => {
				order.push('thumbnail');
			});
			vi.spyOn(instance, 'destroy').mockImplementation(async () => {
				order.push('destroy');
			});
			const session = await persistentSession();
			await sessions.beginTerminating(projectId, session.session_id);
			await new SessionRetirer({
				sessions,
				notebooks,
				compute: fakeComputeFrom(instance),
				bucket,
				persistWorkspace: 'source',
				automaticThumbnails: enabled,
			}).retire(session);
			expect(order).toEqual(enabled ? ['thumbnail', 'save', 'destroy'] : ['save', 'destroy']);
		},
	);

	it.each([
		{ source: 'subtree', version: 'none', expected: '/srv/work/python' },
		{ source: 'subtree', version: 'pinned', expected: '/srv/work/old' },
		{ source: 'subtree', version: 'legacy', expected: '/srv/work/python' },
		{ source: 'subtree', version: 'missing', expected: '/srv/work/python' },
		{ source: 'missing', version: 'none', expected: '/srv/work' },
	] as const)(
		'captures thumbnails from the $source workspace dir ($version version)',
		async ({ source, version, expected }) => {
			const { instance } = makeFakeSandbox();
			vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured());
			const capture = vi.spyOn(thumbnailCapture, 'captureThumbnail').mockResolvedValue();
			const getSource = vi.spyOn(notebooks, 'getNotebookSource');
			if (source === 'subtree') {
				getSource.mockResolvedValue({
					schema_version: 1,
					type: 'git',
					provider: 'github',
					repo: 'org/repo',
					branch: 'main',
					root_path: 'python',
					entry_notebook: 'nb.py',
					sync_mode: 'pull',
					current_version_id: null,
					commit: null,
					last_synced_at: null,
				} as never);
			} else {
				getSource.mockRejectedValue(new NotFoundError('gone'));
			}
			const sourceVersionId = createVersionId();
			if (version === 'pinned' || version === 'legacy') {
				await bucket.put(
					paths.project(projectId).notebook(notebookId).version(sourceVersionId).meta,
					JSON.stringify(
						makeVersion({
							version_id: sourceVersionId,
							notebook_id: notebookId,
							commit: 'abc123',
							...(version === 'pinned'
								? {
										git_source: {
											provider: 'github',
											repo: 'org/repo',
											branch: 'main',
											root_path: 'old',
											entry_notebook: 'nb.py',
											commit: 'abc123',
										},
									}
								: {}),
						}),
					),
				);
			}
			const session = await persistentSession(
				version === 'none' ? {} : { source_version_id: sourceVersionId },
			);
			await sessions.beginTerminating(projectId, session.session_id);
			await new SessionRetirer({
				sessions,
				notebooks,
				compute: fakeComputeFrom(instance),
				bucket,
				persistWorkspace: 'source',
				workdir: '/srv/work',
			}).retire(session);
			expect(capture.mock.calls[0]?.[5]).toBe(expected);
		},
	);

	it.each(['ineligible', 'failed'] as const)(
		'skips requested thumbnails and retains a failed %s save',
		async (result) => {
			const { instance } = makeFakeSandbox();
			const order: string[] = [];
			vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockImplementation(async () => {
				order.push('save');
				if (result === 'failed') throw new Error('save failed');
				return captured(false);
			});
			vi.spyOn(thumbnailCapture, 'captureThumbnail').mockImplementation(async () => {
				order.push('thumbnail');
			});
			vi.spyOn(instance, 'destroy').mockImplementation(async () => {
				order.push('destroy');
			});
			const session = await persistentSession();
			await sessions.beginTerminating(projectId, session.session_id);
			const stopping = retirer(fakeComputeFrom(instance)).retire(session, { thumbnail: 'skip' });
			if (result === 'failed')
				await expect(stopping).rejects.toBeInstanceOf(SessionPersistenceRequiredError);
			else await stopping;
			expect(order).toEqual(result === 'failed' ? ['save'] : ['save', 'destroy']);
		},
	);

	it('marks a destroyed editor as reclaimed before releasing its claim', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);
		const releaseEditor = sessions.releaseEditorFor.bind(sessions);
		vi.spyOn(sessions, 'releaseEditorFor').mockImplementation(async (retired) => {
			expect(await sessions.getSession(projectId, session.session_id)).toMatchObject({
				status: 'terminated',
				sandbox_reclaimed_at: expect.any(String),
			});
			return releaseEditor(retired);
		});

		await retirer(fakeComputeFrom(instance)).retire(session);

		expect(calls.destroy).toBe(1);
		expect(sessions.releaseEditorFor).toHaveBeenCalledOnce();
		expect(await sessions.listEditorsBlockingSourceUpdate(projectId, notebookId)).toEqual([]);
	});

	it('does not mark the sandbox reclaimed while another stop owns its teardown', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);

		await retirer(fakeComputeFrom(instance)).retire(session, { teardown: false });

		expect(calls.destroy).toBe(0);
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
		expect(await sessions.listEditorsBlockingSourceUpdate(projectId, notebookId)).toHaveLength(1);
		expect(await sessions.getEditorClaim(projectId, notebookId)).toMatchObject({
			session_id: session.session_id,
		});
	});

	it.each(['skip', 'bounded'] as const)(
		'applies the %s thumbnail policy when reclaiming an expired editor',
		async (thumbnail) => {
			const { instance } = makeFakeSandbox();
			vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured());
			const capture = vi.spyOn(thumbnailCapture, 'captureThumbnail').mockResolvedValue();
			const session = await expiredEditor();
			const started = Date.now();
			expect(await retirer(fakeComputeFrom(instance)).reclaim(session, { thumbnail })).toEqual({
				reclaimed: true,
				saved: true,
			});
			if (thumbnail === 'skip') expect(capture).not.toHaveBeenCalled();
			else {
				expect(capture).toHaveBeenCalledOnce();
				expect(capture.mock.calls[0][6]).toBeGreaterThanOrEqual(started + 3_000);
				expect(capture.mock.calls[0][6]).toBeLessThanOrEqual(Date.now() + 3_000);
			}
		},
	);

	it('retains the editor claim until a failed destroy is later confirmed', async () => {
		const { instance } = makeFakeSandbox();
		let destroyFails = true;
		instance.destroy = async () => {
			if (destroyFails) throw new Error('compute unavailable');
		};
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);
		const service = retirer({ create: () => instance, proxy: async () => null });

		await expect(service.retire(session)).rejects.toBeInstanceOf(SessionPersistenceRequiredError);

		const terminated = await sessions.getSession(projectId, session.session_id);
		expect(terminated.status).toBe('terminating');
		expect(terminated.sandbox_reclaimed_at).toBeUndefined();
		expect(await sessions.getEditorClaim(projectId, notebookId)).toMatchObject({
			session_id: session.session_id,
		});

		destroyFails = false;
		expect(await service.reclaim(terminated, { save: false })).toEqual({
			reclaimed: true,
			saved: true,
		});
		expect(await sessions.getEditorClaim(projectId, notebookId)).toMatchObject({
			session_id: null,
		});
	});

	it('rereads stale terminal input and refuses to reclaim a running session', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		expect(
			await retirer(fakeComputeFrom(instance)).reclaim(
				{ ...session, status: 'expired' },
				{ save: true },
			),
		).toEqual({ reclaimed: false, reason: 'not_terminal' });
		expect(calls.destroy).toBe(0);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
	});

	async function retainedEditor(state: 'running' | 'unknown' = 'running') {
		const now = new Date().toISOString();
		return expiredEditor({
			stop: {
				id: crypto.randomUUID(),
				outcome: state === 'running' ? 'retained' : 'uncertain',
				force: false,
				trigger: 'idle',
				requested_at: now,
				updated_at: now,
				runtime_state: state,
			},
		});
	}

	it.each(['running', 'unknown'] as const)(
		'rechecks expired %s stops across outages and restarts',
		async (state) => {
			const session = await retainedEditor(state);
			const { instance, calls } = makeFakeSandbox();
			const compute = fakeComputeFrom(instance);
			instance.isAbsent = vi
				.fn()
				.mockRejectedValueOnce(new Error('timeout'))
				.mockResolvedValue(true);
			const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
			expect((await retirer(compute).reclaim(session)).reclaimed).toBe(false);
			expect(await sessions.ownsEditorClaim(session)).toBe(true);
			await Promise.all([retirer(compute).reclaim(session), retirer(compute).reclaim(session)]);
			const current = await sessions.getSession(projectId, session.session_id);
			expect(current.stop).toMatchObject({ outcome: 'stopped', previous_id: session.stop!.id });
			expect(current.sandbox_reclaimed_at).toBeDefined();
			expect(await sessions.ownsEditorClaim(current)).toBe(false);
			expect(await retirer(compute).reclaim(session)).toEqual({ reclaimed: true, saved: false });
			expect(capture).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
		},
	);

	it('retries an idle retained capture, keeping ownership through capture and deletion failures', async () => {
		const session = await retainedEditor();
		const { instance, calls } = makeFakeSandbox();
		const compute = fakeComputeFrom(instance);
		let absent = false;
		instance.isAbsent = async () => absent;
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockResolvedValueOnce({
				critical: {
					status: 'failed',
					code: 'SOURCE_UNAVAILABLE',
					retryable: true,
					cause: new Error('offline'),
				},
				workspace: { status: 'skipped' },
				runtimeState: 'running',
			})
			.mockResolvedValue(captured());
		const retry = () =>
			new SessionRetirer({
				sessions,
				notebooks,
				compute,
				bucket,
				persistWorkspace: 'source',
				probe: async () => 0,
			}).reclaim(session, { requireIdle: true });
		expect((await retry()).reclaimed).toBe(false);
		expect(calls.destroy).toBe(0);
		expect(await sessions.ownsEditorClaim(session)).toBe(true);
		await Promise.all([retry(), retry()]);
		expect(capture).toHaveBeenCalledTimes(2);
		expect(calls.destroy).toBe(1);
		expect(await sessions.ownsEditorClaim(session)).toBe(true);
		absent = true;
		expect(await retry()).toEqual({ reclaimed: true, saved: true });
		expect(capture).toHaveBeenCalledTimes(2);
		expect(await sessions.ownsEditorClaim(session)).toBe(false);
	});

	it('rejects provider evidence for a previous sandbox binding', async () => {
		const session = await retainedEditor();
		const { instance, calls } = makeFakeSandbox();
		const replacement = { ...session, sandbox_id: createSandboxId() };
		instance.isAbsent = async () => {
			await bucket.put(paths.session(projectId, session.session_id), JSON.stringify(replacement));
			return true;
		};
		expect((await retirer(fakeComputeFrom(instance)).reclaim(session)).reclaimed).toBe(false);
		const current = await sessions.getSession(projectId, session.session_id);
		expect(current.sandbox_id).toBe(replacement.sandbox_id);
		expect(current.sandbox_reclaimed_at).toBeUndefined();
		expect(await sessions.ownsEditorClaim(current)).toBe(true);
		expect(calls.destroy).toBe(0);
	});

	it('never retries a retained save over a replacement editor', async () => {
		const session = await retainedEditor();
		await sessions.releaseEditorFor(session);
		const replacement = await persistentSession();
		const { instance, calls } = makeFakeSandbox();
		instance.isAbsent = async () => false;
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
		expect((await retirer(fakeComputeFrom(instance)).reclaim(session)).reclaimed).toBe(false);
		expect(capture).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(0);
		expect(await sessions.ownsEditorClaim(replacement)).toBe(true);
	});

	it.each(['retained', 'uncertain'] as const)(
		'only explicit admin reclaim can discard an expired %s stop',
		async (outcome) => {
			const stop = {
				id: crypto.randomUUID(),
				outcome,
				force: false,
				trigger: 'idle' as const,
				requested_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
				runtime_state: 'running' as const,
			};
			const session = await expiredEditor({ stop, terminating_at: stop.updated_at });
			const { instance, calls } = makeFakeSandbox();
			const service = retirer({ create: () => instance, proxy: async () => null });
			expect(await service.reclaim(session)).toEqual({
				reclaimed: false,
				reason: 'persistence_required',
			});
			expect(await service.reclaim(session, { requestedBy: ACTOR, save: true })).toEqual({
				reclaimed: false,
				reason: 'attachment_unsupported',
			});
			expect((await sessions.getSession(projectId, session.session_id)).stop?.id).toBe(stop.id);
			expect(calls.destroy).toBe(0);
			expect(await service.reclaim(session, { requestedBy: ACTOR, save: false })).toEqual({
				reclaimed: true,
				saved: false,
			});
			expect(calls.destroy).toBe(1);
		},
	);

	it('does not replace a save in progress with an admin discard', async () => {
		const session = await expiredEditor();
		const requested = await sessions.requestStop(projectId, session.session_id);
		const leaseId = crypto.randomUUID();
		const leased = (await sessions.claimStop(requested, leaseId))!;
		await sessions.updateStop(leased, leaseId, { outcome: 'capturing' });
		const { instance, calls } = makeFakeSandbox();
		const service = retirer(fakeComputeFrom(instance));
		expect(await service.reclaim(session, { save: false, requestedBy: ACTOR })).toEqual({
			reclaimed: false,
			reason: 'teardown_grace',
		});
		expect((await sessions.getSession(projectId, session.session_id)).stop).toMatchObject({
			id: requested.stop!.id,
			force: false,
			outcome: 'capturing',
			lease_id: leaseId,
		});
		expect(calls.destroy).toBe(0);
	});

	it('waits for a fresh Stop even if the stale reaper expires its record', async () => {
		vi.useFakeTimers();
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession({
			started_at: new Date(Date.now() - 60 * 60_000).toISOString(),
		});
		await sessions.beginTerminating(projectId, session.session_id);
		vi.setSystemTime(Date.now() + 6 * 60_000);
		await sessions.expireStale();
		expect(await retirer(fakeComputeFrom(instance)).reclaim(session)).toEqual({
			reclaimed: false,
			reason: 'teardown_grace',
		});
		expect(calls.destroy).toBe(0);
		vi.setSystemTime(Date.now() + 9 * 60_000);
		expect(await retirer(fakeComputeFrom(instance)).reclaim(session)).toMatchObject({
			reclaimed: true,
		});
	});

	it('does not save an expired sandbox over a newer persistent editor', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await expiredEditor();
		await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
		});
		expect(await retirer(fakeComputeFrom(instance)).reclaim(session, { save: true })).toEqual({
			reclaimed: true,
			saved: false,
		});
		expect(calls.destroy).toBe(1);
		expect(notebooks.commitSession).not.toHaveBeenCalled();
	});

	it.each(['failed', 'expired'] as const)(
		'never captures an incomplete %s provision',
		async (status) => {
			const { instance, calls } = makeFakeSandbox();
			const connectExisting = vi.fn(() => instance);
			const session = await persistentSession({
				status,
				started_at: new Date(Date.now() - 60 * 60_000).toISOString(),
			});
			expect(
				await retirer({ ...fakeComputeFrom(instance), connectExisting }).reclaim(session, {
					save: true,
				}),
			).toEqual({ reclaimed: true, saved: false });
			expect(connectExisting).toHaveBeenCalledOnce();
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(1);
		},
	);

	it('retains the claim without allocating when attachment fails', async () => {
		const session = await expiredEditor();
		const connectExisting = vi.fn(() => {
			throw new Error('Attachment unavailable');
		});
		const create = vi.fn(() => {
			throw new Error('Replacement allocation attempted');
		});
		expect(
			await retirer({ create, connectExisting, proxy: async () => null }).reclaim(session),
		).toEqual({ reclaimed: false, reason: 'attachment_failed' });
		expect(connectExisting).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
	});

	it('releases the claim without allocating when attachment finds the sandbox gone', async () => {
		const session = await expiredEditor();
		const connectExisting = vi.fn(() => {
			throw new NotFoundError('Sandbox missing');
		});
		const create = vi.fn(() => {
			throw new Error('Replacement allocation attempted');
		});
		expect(
			await retirer({ create, connectExisting, proxy: async () => null }).reclaim(session),
		).toEqual({ reclaimed: true, saved: false });
		expect(create).not.toHaveBeenCalled();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
	});

	it('releases the claim when the idle probe finds the sandbox gone', async () => {
		const session = await expiredEditor();
		const { instance, calls } = makeFakeSandbox();
		vi.spyOn(instance, 'exec').mockRejectedValue(new NotFoundError('Sandbox missing'));
		const create = vi.fn(() => {
			throw new Error('Replacement allocation attempted');
		});
		expect(
			await retirer({ create, connectExisting: () => instance, proxy: async () => null }).reclaim(
				session,
				{ requireIdle: true },
			),
		).toEqual({ reclaimed: true, saved: false });
		expect(create).not.toHaveBeenCalled();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
	});

	it.each(['1', '', '0'])('automatic reclaim requires confirmed idle: %j', async (output) => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => {});
		const session = await expiredEditor();
		const { instance, calls } = makeFakeSandbox();
		vi.spyOn(instance, 'exec').mockResolvedValue(execResult(true, output, ''));
		expect(
			await retirer(fakeComputeFrom(instance)).reclaim(session, { requireIdle: true }),
		).toEqual(
			output === '0'
				? { reclaimed: true, saved: true }
				: { reclaimed: false, reason: output === '1' ? 'kernel_active' : 'kernel_unreachable' },
		);
		expect(calls.destroy).toBe(output === '0' ? 1 : 0);
		if (output !== '0') {
			const line = log.mock.calls.find(([line]) =>
				String(line).includes('session_reclaim_skipped'),
			)?.[0] as string;
			expect(JSON.parse(line)).toMatchObject({
				level: output === '1' ? 'info' : 'warn',
				event: 'session_reclaim_skipped',
				session_id: session.session_id,
				project_id: projectId,
				notebook_id: notebookId,
				sandbox_id: session.sandbox_id,
				status: 'expired',
				reason: output === '1' ? 'kernel_active' : 'kernel_unreachable',
			});
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
				session.session_id,
			);
		} else {
			expect(
				log.mock.calls.some(([line]) => String(line).includes('session_reclaim_skipped')),
			).toBe(false);
		}
	});

	it('requires strict attach for saving but permits explicit discard without it', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await expiredEditor();
		const service = retirer({ create: () => instance, proxy: async () => null });
		expect(await service.reclaim(session)).toEqual({
			reclaimed: false,
			reason: 'attachment_unsupported',
		});
		expect(calls.destroy).toBe(0);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
		expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
		expect(calls.destroy).toBe(1);
	});

	it.each(['record', 'siblings'] as const)(
		'does not reclaim when the %s read fails',
		async (read) => {
			const session = await expiredEditor();
			const { instance, calls } = makeFakeSandbox();
			const provider = fakeComputeFrom(instance);
			const connect = vi.spyOn(provider, 'connectExisting');
			if (read === 'record')
				vi.spyOn(sessions, 'getSession').mockRejectedValueOnce(new Error('storage unavailable'));
			else
				vi.spyOn(sessions, 'listByProject').mockRejectedValueOnce(new Error('storage unavailable'));
			await expect(retirer(provider).reclaim(session)).rejects.toThrow('storage unavailable');
			expect(connect).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
				session.session_id,
			);
			expect(
				(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
			).toBeUndefined();
		},
	);

	it('retries a failed reclaimed stamp after confirmed destruction', async () => {
		const session = await expiredEditor();
		const { instance, calls } = makeFakeSandbox();
		vi.spyOn(sessions, 'markSandboxReclaimed').mockRejectedValueOnce(
			new Error('write unavailable'),
		);
		const service = retirer(fakeComputeFrom(instance));
		expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeUndefined();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
		expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
		expect(calls.destroy).toBe(2);
	});

	it('retries a failed claim release without destroying an already reclaimed sandbox again', async () => {
		const session = await expiredEditor();
		const { instance, calls } = makeFakeSandbox();
		const put = bucket.put.bind(bucket);
		let failRelease = true;
		vi.spyOn(bucket, 'put').mockImplementation((key, body, options) => {
			if (failRelease && key === paths.editorClaim(projectId, notebookId)) {
				failRelease = false;
				throw new Error('claim storage unavailable');
			}
			return put(key, body, options);
		});
		const service = retirer(fakeComputeFrom(instance));
		expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
		expect(
			(await sessions.getSession(projectId, session.session_id)).sandbox_reclaimed_at,
		).toBeDefined();
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			session.session_id,
		);
		expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBeNull();
		expect(calls.destroy).toBe(1);
	});

	it('does not release a replacement claim when an older destruction completes late', async () => {
		const session = await expiredEditor();
		const { instance } = makeFakeSandbox();
		const entered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(instance, 'destroy').mockImplementation(async () => {
			entered.resolve();
			await finish.promise;
		});
		const reclaim = retirer(fakeComputeFrom(instance)).reclaim(session, { save: false });
		await entered.promise;
		let replacement: Session;
		try {
			await sessions.markSandboxReclaimed(projectId, session.session_id, new Date().toISOString());
			replacement = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
			});
			expect(
				(await sessions.claimEditor(projectId, notebookId, replacement.session_id, 'exclusive'))
					.claimed,
			).toBe(true);
		} finally {
			finish.resolve();
		}
		expect(await reclaim).toMatchObject({ reclaimed: true });
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			replacement.session_id,
		);
	});

	it.each(['expired', 'terminating'] as const)(
		'honors the exact reclaim grace boundary for %s',
		async (status) => {
			const now = Date.now();
			const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
			const { instance, calls } = makeFakeSandbox();
			const session = await expiredEditor({
				status,
				sandbox_url: undefined,
				started_at: new Date(now).toISOString(),
				...(status === 'terminating' ? { terminating_at: new Date(now).toISOString() } : {}),
			});
			const service = retirer(fakeComputeFrom(instance));
			clock.mockReturnValue(now + 15 * 60_000 - 1);
			expect(await service.reclaim(session, { save: false })).toEqual({
				reclaimed: false,
				reason: status === 'expired' ? 'provision_grace' : 'teardown_grace',
			});
			expect(calls.destroy).toBe(0);
			clock.mockReturnValue(now + 15 * 60_000);
			expect(await service.reclaim(session, { save: false })).toMatchObject({ reclaimed: true });
			expect(calls.destroy).toBe(1);
		},
	);

	it('skips save at the authorization boundary even during provision grace', async () => {
		const now = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(now);
		const session = await expiredEditor({
			started_at: new Date(now).toISOString(),
			authorization_expires_at: new Date(now).toISOString(),
		});
		const { instance, calls } = makeFakeSandbox();
		const provider = fakeComputeFrom(instance);
		const connect = vi.spyOn(provider, 'connectExisting');
		expect(await retirer(provider).reclaim(session, { save: true })).toMatchObject({
			reclaimed: true,
		});
		expect(connect).toHaveBeenCalledOnce();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
	});

	it.each([false, true])(
		'retains after a capture failure (unreachable editor: %s)',
		async (requireIdle) => {
			const session = await expiredEditor({
				reclaim_probe_failed_since: new Date(Date.now() - 300_000).toISOString(),
			});
			const { instance, calls } = makeFakeSandbox();
			const provider = { ...snapshotProvider(instance), connectExisting: () => instance };
			const capture = vi.spyOn(provider, 'captureSnapshot');
			vi.spyOn(notebooks, 'commitSession').mockRejectedValueOnce(new Error('commit unavailable'));
			expect(await retirer(provider).reclaim(session, { requireIdle })).toMatchObject({
				reclaimed: false,
			});
			expect(notebooks.commitSession).toHaveBeenCalledOnce();
			expect(capture).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
				session.session_id,
			);
		},
	);

	it('can destroy immediately without capturing after an authorization deadline', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);

		await retirer({ create: () => instance, proxy: async () => null }).retire(session, {
			captureBeforeDestroy: false,
		});

		expect(calls.destroy).toBe(1);
		expect(notebooks.getNotebook).not.toHaveBeenCalled();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(await sessions.getSession(projectId, session.session_id)).toMatchObject({
			status: 'terminated',
			sandbox_reclaimed_at: expect.any(String),
		});
		expect(await sessions.getEditorClaim(projectId, notebookId)).toMatchObject({
			session_id: null,
		});
	});

	it('stops VS Code and OpenCode before destroying their shared sandbox', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession({
			surfaces: {
				vscode: { status: 'ready', port: 8443, url: 'https://vscode.example/' },
				opencode: { status: 'ready', port: 4096, url: 'https://opencode.example/' },
			},
		});
		await sessions.beginTerminating(projectId, session.session_id);

		await retirer(fakeComputeFrom(instance)).retire(session);

		const stopCommands = calls.exec.filter((command) => command.includes('/surface.pid'));
		expect(stopCommands.some((command) => command.includes('/vscode/surface.pid'))).toBe(true);
		expect(stopCommands.some((command) => command.includes('/opencode/surface.pid'))).toBe(true);
		expect(calls.destroy).toBe(1);
	});

	it('waits for every secondary stop and retains after a stop failure', async () => {
		vi.useFakeTimers();
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession({
			surfaces: {
				vscode: { status: 'ready', port: 8443, url: 'https://vscode.example/' },
				opencode: { status: 'ready', port: 4096, url: 'https://opencode.example/' },
			},
		});
		await sessions.beginTerminating(projectId, session.session_id);
		let stopped = false;
		instance.exec = async (command) => {
			if (command.includes('/vscode/surface.pid')) {
				return execResult(false, '', 'stop failed');
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
			stopped = true;
			return execResult(true, '', '');
		};
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
		vi.spyOn(console, 'error').mockImplementation(() => {});

		const retiring = expect(
			retirer(fakeComputeFrom(instance)).retire(session),
		).rejects.toBeInstanceOf(SessionPersistenceRequiredError);
		await vi.advanceTimersByTimeAsync(0);
		expect(calls.destroy).toBe(0);
		expect(stopped).toBe(false);
		await vi.advanceTimersByTimeAsync(100);
		await retiring;

		expect(stopped).toBe(true);
		expect(calls.destroy).toBe(0);
		expect(capture).not.toHaveBeenCalled();
	});

	it.each(['capture', 'read'] as const)(
		'does not snapshot or advance the restore pointer when %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			const compute = snapshotProvider(instance);
			const captureSnapshot = vi.spyOn(compute, 'captureSnapshot');
			const deleteSnapshot = vi.spyOn(compute, 'deleteSnapshot');
			await notebooks.setFsSnapshot(projectId, notebookId, {
				snapshot_id: 'known-good',
				captured_at: new Date().toISOString(),
			});
			if (failure === 'read') {
				instance.readFileBounded = async () => ({
					success: false,
					content: '',
					error: {
						code: 'READ_FAILED',
						reason: 'timeout',
						exec_code: 'COMMAND_FAILED',
						stdout_bytes: 12,
						stderr: 'private backend details',
					},
				});
			} else {
				vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockRejectedValue(
					new Error('bucket unavailable'),
				);
			}
			const error = vi.spyOn(console, 'error').mockImplementation(() => {});
			const session = await persistentSession();
			await sessions.beginTerminating(projectId, session.session_id);

			await expect(retirer(compute).retire(session)).rejects.toBeInstanceOf(
				SessionPersistenceRequiredError,
			);

			if (failure === 'read') {
				expect(error.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
					expect.objectContaining({
						event: 'session_capture_failed',
						error: expect.objectContaining({
							code: 'READ_FAILED',
							reason: 'timeout',
							exec_code: 'COMMAND_FAILED',
							stdout_bytes: 12,
						}),
					}),
				);
				expect(JSON.stringify(error.mock.calls)).not.toContain('private backend details');
			}

			expect(captureSnapshot).not.toHaveBeenCalled();
			expect(deleteSnapshot).not.toHaveBeenCalled();
			expect(await notebooks.getFsSnapshot(projectId, notebookId)).toMatchObject({
				snapshot_id: 'known-good',
			});
			expect((await sessions.getSession(projectId, session.session_id)).status).toBe(
				failure === 'read' ? 'running' : 'terminating',
			);
			expect(calls.destroy).toBe(0);
		},
	);

	it('snapshots and GCs the previous snapshot after a successful capture', async () => {
		const { instance } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const deleteSnapshot = vi.spyOn(compute, 'deleteSnapshot');
		await notebooks.setFsSnapshot(projectId, notebookId, {
			snapshot_id: 'previous',
			captured_at: new Date().toISOString(),
		});
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured());
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);

		await retirer(compute).retire(session);

		expect(await notebooks.getFsSnapshot(projectId, notebookId)).toMatchObject({
			snapshot_id: 'snapshot-after-takeover',
		});
		expect(deleteSnapshot).toHaveBeenCalledWith('previous');
	});

	it('does not snapshot when the capture reports nothing persisted', async () => {
		const { instance } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const captureSnapshot = vi.spyOn(compute, 'captureSnapshot');
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured(false));
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);

		await retirer(compute).retire(session);

		expect(captureSnapshot).not.toHaveBeenCalled();
	});

	it('fences a probing secondary surface before capturing the workspace', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		let enteredProbe!: () => void;
		const probing = new Promise<void>((resolve) => {
			enteredProbe = resolve;
		});
		let finishProbe!: () => void;
		const probeGate = new Promise<void>((resolve) => {
			finishProbe = resolve;
		});
		const vscode = vscodeSurface();
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([
				marimoSurface,
				{
					...vscode,
					probe: async () => {
						enteredProbe();
						await probeGate;
						return { available: true };
					},
				},
			]),
		);
		const begun = await manager.begin(session, 'vscode', {
			user: { id: ACTOR, email: 'owner@example.com' },
			workspaceDir: '/workspace',
			exposure: 'subdomain',
			hostname: 'sandbox.example',
		});
		await probing;
		await sessions.beginTerminating(projectId, session.session_id);
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockImplementation(async () => {
			expect(
				(await sessions.getSession(projectId, session.session_id)).surfaces?.vscode?.status,
			).toBe('stopped');
			return captured(false);
		});

		await retirer(fakeComputeFrom(instance)).retire(session);
		finishProbe();

		await expect(begun.completion).rejects.toThrow('cancelled');
		expect(calls.startProcess).toHaveLength(0);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
	});

	it('cancels a stale launcher before capturing the workspace', async () => {
		const { instance } = makeFakeSandbox();
		const session = await persistentSession();
		let markerCreated = false;
		const originalExec = instance.exec.bind(instance);
		instance.exec = async (cmd, options) => {
			const result = await originalExec(cmd, options);
			if (cmd.includes('touch') && cmd.includes('/cancel-')) markerCreated = true;
			return result;
		};
		let enteredStart!: () => void;
		const starting = new Promise<void>((resolve) => {
			enteredStart = resolve;
		});
		let releaseStart!: () => void;
		const startGate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let launchCommandRan = false;
		const originalStartProcess = instance.startProcess.bind(instance);
		instance.startProcess = async (cmd, options) => {
			enteredStart();
			await startGate;
			if (!markerCreated) launchCommandRan = true;
			return originalStartProcess(cmd, options);
		};
		const manager = new SurfaceManager(
			fakeComputeFrom(instance),
			sessions,
			new SurfaceRegistry([marimoSurface, vscodeSurface()]),
		);
		const begun = await manager.begin(session, 'vscode', {
			user: { id: ACTOR, email: 'owner@example.com' },
			workspaceDir: '/workspace',
			exposure: 'subdomain',
			hostname: 'sandbox.example',
		});
		await starting;
		await sessions.beginTerminating(projectId, session.session_id);
		let enteredCapture!: () => void;
		const capturing = new Promise<void>((resolve) => {
			enteredCapture = resolve;
		});
		let releaseCapture!: () => void;
		const captureGate = new Promise<void>((resolve) => {
			releaseCapture = resolve;
		});
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockImplementation(async () => {
			enteredCapture();
			await captureGate;
			return captured(false);
		});

		const retirement = retirer(fakeComputeFrom(instance)).retire(session);
		await capturing;
		expect(markerCreated).toBe(true);
		expect(launchCommandRan).toBe(false);

		releaseStart();
		await expect(begun.completion).rejects.toThrow('cancelled');
		expect(launchCommandRan).toBe(false);
		releaseCapture();
		await retirement;
	});

	it('finalizes a captured session despite a transient final status read failure', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockResolvedValue(captured(false));
		const getSession = vi
			.spyOn(sessions, 'getSession')
			.mockResolvedValueOnce(session)
			.mockRejectedValueOnce(new Error('Storage unavailable'));

		await retirer(fakeComputeFrom(instance)).retire(session);

		expect(getSession).toHaveBeenCalled();
		expect(capture).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
	});

	it.each(['initial read', 'fence write', 'fenced read'] as const)(
		'retains unsaved state for retry when the secondary surface %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			const session = await persistentSession({
				surfaces: {
					vscode: {
						status: 'starting',
						attempt_id: 'start-attempt',
						attempt_started_at: new Date().toISOString(),
					},
				},
			});
			await sessions.beginTerminating(projectId, session.session_id);
			const error = new Error('Storage unavailable');
			if (failure === 'fence write') {
				vi.spyOn(sessions, 'beginSurfaceStop').mockRejectedValueOnce(error);
			} else {
				const read = vi.spyOn(sessions, 'getSession');
				if (failure === 'fenced read') read.mockResolvedValueOnce(session);
				read.mockRejectedValueOnce(error);
			}
			const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');

			await expect(retirer(fakeComputeFrom(instance)).retire(session)).rejects.toBeInstanceOf(
				SessionPersistenceRequiredError,
			);

			expect(capture).not.toHaveBeenCalled();
			expect(calls.destroy).toBe(0);
			expect(await sessions.getSession(projectId, session.session_id)).toMatchObject({
				status: 'terminating',
			});
			expect(await sessions.ownsEditorClaim(session)).toBe(true);
		},
	);

	it('does not capture when a starting surface cannot be cancelled', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession({
			surfaces: {
				vscode: {
					status: 'starting',
					attempt_id: 'start-attempt',
					attempt_started_at: new Date().toISOString(),
				},
			},
		});
		await sessions.beginTerminating(projectId, session.session_id);
		instance.exec = async () => ({
			success: false,
			stdout: '',
			stderr: 'sandbox unavailable',
			error: { code: 'BACKEND_ERROR' },
		});
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');

		await expect(retirer(fakeComputeFrom(instance)).retire(session)).rejects.toBeInstanceOf(
			SessionPersistenceRequiredError,
		);

		expect(capture).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(0);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminating');
	});

	it('skips provider snapshots when the final capture versions Studio files', async () => {
		const { instance, calls } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const snapshot = vi.spyOn(compute, 'captureSnapshot');
		const session = await persistentSession();
		await sessions.beginTerminating(projectId, session.session_id);
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue({
			...captured(),
			versionedPaths: ['studio/notebook'],
		});
		await retirer(compute).retire(session, { thumbnail: 'skip' });
		expect(snapshot).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
	});

	it('saves isolated notebook edits without retaining the sandbox filesystem', async () => {
		const { instance, calls } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const snapshot = vi.spyOn(compute, 'captureSnapshot');
		const session = await persistentSession({ isolated_editor: true, initiator_id: uid('alice') });
		await sessions.beginTerminating(projectId, session.session_id);
		await retirer(compute).retire(session, { thumbnail: 'skip' });

		expect(notebooks.commitSession).toHaveBeenCalledOnce();
		expect(snapshot).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
	});

	it('captures an owner-scoped filesystem snapshot during takeover', async () => {
		const thumbnail = vi.spyOn(thumbnailCapture, 'captureThumbnail');
		const { instance, calls } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const session = await persistentSession();
		const nextOwner = uid('user_01HXY00000000000000000001');

		await retirer(compute).retireForTakeover(session, nextOwner);
		expect(thumbnail).not.toHaveBeenCalled();

		const snapshot = await notebooks.getFsSnapshot(projectId, notebookId);
		expect(snapshot).toMatchObject({
			snapshot_id: 'snapshot-after-takeover',
			owner_user_id: ACTOR,
		});
		expect(
			await resolveRestoreSnapshot(compute, notebooks, projectId, notebookId, {
				sharing: 'exclusive',
				userId: nextOwner,
			}),
		).toBeUndefined();
		expect(
			await resolveRestoreSnapshot(compute, notebooks, projectId, notebookId, {
				sharing: 'exclusive',
				userId: ACTOR,
			}),
		).toEqual(snapshot ?? undefined);
		expect(calls.destroy).toBe(1);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
	});

	it('skips the filesystem snapshot when takeover persistence is ineligible', async () => {
		const { instance, calls } = makeFakeSandbox();
		const compute = snapshotProvider(instance);
		const captureSnapshot = vi.spyOn(compute, 'captureSnapshot');
		const session = await persistentSession();
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockResolvedValue(captured(false));

		await retirer(compute).retireForTakeover(session, uid('user_01HXY00000000000000000001'));

		expect(captureSnapshot).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(1);
	});

	it('does not continue takeover teardown after losing the terminating transition', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		vi.spyOn(sessions, 'beginTerminating').mockResolvedValue({
			session: { ...session, status: 'terminating' },
			transitioned: false,
		});

		await expect(
			retirer({ create: () => instance, proxy: async () => null }).retireForTakeover(
				session,
				uid('user_01HXY00000000000000000001'),
			),
		).rejects.toThrow('already started terminating');
		expect(notebooks.commitSession).not.toHaveBeenCalled();
		expect(calls.destroy).toBe(0);
	});

	it('still destroys the takeover sandbox when filesystem snapshot capture fails', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		vi.spyOn(console, 'error').mockImplementation(() => {});

		await retirer(snapshotProvider(instance, { failCapture: true })).retireForTakeover(
			session,
			uid('user_01HXY00000000000000000001'),
		);

		expect(calls.destroy).toBe(1);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
	});

	it.each(['capture', 'read'] as const)(
		'keeps a takeover draining when its final %s fails',
		async (failure) => {
			const { instance, calls } = makeFakeSandbox();
			const session = await persistentSession();
			await reserveTakeover(session, 'capture-retry');
			const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
			const read = vi.spyOn(instance, 'readFileBounded');
			if (failure === 'read') {
				read.mockResolvedValue(readFileFailure('READ_FAILED'));
			} else {
				capture.mockRejectedValueOnce(new Error('final save failed'));
			}
			const service = retirer({ create: () => instance, proxy: async () => null });

			await expect(
				service.retireForTakeover(session, uid('user_01HXY00000000000000000001')),
			).rejects.toThrow('The editor could not be saved and remains retained');
			expect((await sessions.getSession(projectId, session.session_id)).stop?.outcome).toMatch(
				/retained|uncertain/,
			);
			expect(calls.destroy).toBe(0);

			await sessions.setTakeoverPhase(projectId, notebookId, 'capture-retry', 'draining');
			if (failure === 'read') read.mockRestore();
			else capture.mockResolvedValueOnce(captured());
			expect(await service.completeTakeoverDrain(session, 'capture-retry', 'lease-retry')).toBe(
				true,
			);
			expect(calls.destroy).toBe(1);
			expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
		},
	);

	it('resumes after destruction when the terminal status write fails', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'terminal-retry');
		const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
		vi.spyOn(sessions, 'markTerminated')
			.mockRejectedValueOnce(new Error('session record unavailable'))
			.mockRejectedValueOnce(new Error('session record unavailable'));
		const service = retirer({ create: () => instance, proxy: async () => null });

		await expect(
			service.retireForTakeover(session, uid('user_01HXY00000000000000000001')),
		).rejects.toThrow('session record unavailable');
		const draining = await sessions.getSession(projectId, session.session_id);
		expect(draining).toMatchObject({
			status: 'terminating',
			stop: expect.objectContaining({ outcome: 'stopped' }),
			sandbox_reclaimed_at: expect.any(String),
		});

		await sessions.setTakeoverPhase(projectId, notebookId, 'terminal-retry', 'draining');
		expect(await service.completeTakeoverDrain(draining, 'terminal-retry', 'lease-retry')).toBe(
			true,
		);

		expect(capture).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminated');
	});

	it('repeats capture safely when the durable runtime receipt write is interrupted', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'capture-marker-retry');
		await sessions.setTakeoverPhase(projectId, notebookId, 'capture-marker-retry', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockResolvedValue(captured());
		const updateStop = sessions.updateStop.bind(sessions);
		let fail = true;
		vi.spyOn(sessions, 'updateStop').mockImplementation(async (...args) => {
			if (args[2].outcome === 'durable' && fail) {
				fail = false;
				throw new Error('capture marker unavailable');
			}
			return updateStop(...args);
		});
		const service = retirer({ create: () => instance, proxy: async () => null });

		await expect(
			service.completeTakeoverDrain(session, 'capture-marker-retry', 'lease-first'),
		).rejects.toThrow('The editor could not be saved and remains retained');
		expect(calls.destroy).toBe(0);
		await expect(
			service.completeTakeoverDrain(session, 'capture-marker-retry', 'lease-second'),
		).resolves.toBe(true);

		expect(capture).toHaveBeenCalledTimes(2);
		expect(calls.destroy).toBe(1);
	});

	it('repeats destroy safely when the reclaimed marker write is interrupted', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'destroy-marker-retry');
		await sessions.setTakeoverPhase(projectId, notebookId, 'destroy-marker-retry', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockResolvedValue(captured());
		vi.spyOn(sessions, 'markSandboxReclaimed').mockRejectedValueOnce(
			new Error('reclaimed marker unavailable'),
		);
		const service = retirer({ create: () => instance, proxy: async () => null });

		await expect(
			service.completeTakeoverDrain(session, 'destroy-marker-retry', 'lease-first'),
		).rejects.toThrow('The editor could not be saved and remains retained');
		expect(calls.destroy).toBe(1);
		await expect(
			service.completeTakeoverDrain(session, 'destroy-marker-retry', 'lease-second'),
		).resolves.toBe(true);

		expect(capture).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(2);
	});

	it('serializes concurrent retries of a draining takeover', async () => {
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'concurrent-retry');
		await sessions.setTakeoverPhase(projectId, notebookId, 'concurrent-retry', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		let releaseCapture!: () => void;
		let captureStarted!: () => void;
		const captureGate = new Promise<void>((resolve) => {
			releaseCapture = resolve;
		});
		const started = new Promise<void>((resolve) => {
			captureStarted = resolve;
		});
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockImplementation(async () => {
				captureStarted();
				await captureGate;
				return captured();
			});
		const service = retirer({ create: () => instance, proxy: async () => null });

		const first = service.completeTakeoverDrain(session, 'concurrent-retry', 'lease-first');
		await started;
		await expect(
			service.completeTakeoverDrain(session, 'concurrent-retry', 'lease-second'),
		).resolves.toBe(false);
		releaseCapture();
		await expect(first).resolves.toBe(true);

		expect(capture).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
	});

	it('renews the drain lease throughout a capture lasting longer than its deadline', async () => {
		vi.useFakeTimers();
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'long-capture');
		await sessions.setTakeoverPhase(projectId, notebookId, 'long-capture', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		let releaseCapture!: () => void;
		let captureStarted!: () => void;
		const captureGate = new Promise<void>((resolve) => {
			releaseCapture = resolve;
		});
		const started = new Promise<void>((resolve) => {
			captureStarted = resolve;
		});
		const capture = vi
			.spyOn(SessionCaptureCoordinator.prototype, 'capture')
			.mockImplementation(async () => {
				captureStarted();
				await captureGate;
				return captured();
			});
		const renew = vi.spyOn(sessions, 'renewTakeoverDrainLease');
		const service = retirer({ create: () => instance, proxy: async () => null });

		const first = service.completeTakeoverDrain(session, 'long-capture', 'lease-first');
		await started;
		await vi.advanceTimersByTimeAsync(11 * 60 * 1000);

		await expect(
			service.completeTakeoverDrain(session, 'long-capture', 'lease-second'),
		).resolves.toBe(false);
		releaseCapture();
		await expect(first).resolves.toBe(true);

		expect(renew).toHaveBeenCalled();
		expect(capture).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer?.phase).toBe('ready');
	});

	it('renews the drain lease throughout sandbox destruction', async () => {
		vi.useFakeTimers();
		const { instance, calls } = makeFakeSandbox();
		const originalDestroy = instance.destroy.bind(instance);
		let releaseDestroy!: () => void;
		let destroyStarted!: () => void;
		const destroyGate = new Promise<void>((resolve) => {
			releaseDestroy = resolve;
		});
		const started = new Promise<void>((resolve) => {
			destroyStarted = resolve;
		});
		instance.destroy = async () => {
			destroyStarted();
			await destroyGate;
			await originalDestroy();
		};
		const session = await persistentSession();
		await reserveTakeover(session, 'long-destroy');
		await sessions.setTakeoverPhase(projectId, notebookId, 'long-destroy', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		const service = retirer({ create: () => instance, proxy: async () => null });

		const first = service.completeTakeoverDrain(session, 'long-destroy', 'lease-first');
		await started;
		await vi.advanceTimersByTimeAsync(11 * 60 * 1000);

		await expect(
			service.completeTakeoverDrain(session, 'long-destroy', 'lease-second'),
		).resolves.toBe(false);
		releaseDestroy();
		await expect(first).resolves.toBe(true);

		expect(notebooks.commitSession).toHaveBeenCalledOnce();
		expect(calls.destroy).toBe(1);
	});

	it('yields a drain that makes no progress for thirty minutes', async () => {
		vi.useFakeTimers();
		const { instance, calls } = makeFakeSandbox();
		const session = await persistentSession();
		await reserveTakeover(session, 'stuck-capture');
		await sessions.setTakeoverPhase(projectId, notebookId, 'stuck-capture', 'draining');
		await sessions.beginTerminating(projectId, session.session_id, {
			reason: 'takeover',
			by: uid('user_01HXY00000000000000000001'),
		});
		let releaseCapture!: () => void;
		let captureStarted!: () => void;
		const captureGate = new Promise<void>((resolve) => {
			releaseCapture = resolve;
		});
		const started = new Promise<void>((resolve) => {
			captureStarted = resolve;
		});
		vi.spyOn(SessionCaptureCoordinator.prototype, 'capture').mockImplementation(async () => {
			captureStarted();
			await captureGate;
			return captured();
		});
		const service = retirer({ create: () => instance, proxy: async () => null });

		const stuck = service.completeTakeoverDrain(session, 'stuck-capture', 'lease-stuck');
		await started;
		await vi.advanceTimersByTimeAsync(31 * 60 * 1000);
		await expect(
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'stuck-capture', 'lease-recovery'),
		).resolves.toBe(true);

		releaseCapture();
		await expect(stuck).rejects.toThrow('no longer owned');
		expect(calls.destroy).toBe(0);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer).toMatchObject({
			drain_lease_id: 'lease-recovery',
		});
	});

	it('retains the sandbox when a secondary surface refuses to stop', async () => {
		const { instance, calls } = makeFakeSandbox({
			execResult: execResult(false, '', 'sandbox unavailable', 'BACKEND_ERROR'),
		});
		const session = await persistentSession({
			status: 'terminating',
			surfaces: {
				vscode: {
					status: 'ready',
					port: 8443,
					url: 'https://vscode.example',
					started_at: new Date().toISOString(),
				},
			},
		});
		const service = retirer(fakeComputeFrom(instance));

		await expect(service.retire(session)).rejects.toBeInstanceOf(SessionPersistenceRequiredError);

		expect(calls.destroy).toBe(0);
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('terminating');
	});
});
