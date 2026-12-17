import { SessionCaptureCoordinator } from './SessionCaptureCoordinator';
import { RuntimeCaptureClient, RuntimeMissingError } from './runtimeCapture';
import type { SandboxProvider, SandboxInstance } from '../../ports/sandbox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotebookId, createProjectId, createSandboxId, createVersionId } from '../../ids';
import { paths } from '../../paths';
import { MAX_ARTIFACT_BYTES } from '../../constants';
import { NotFoundError } from '../../errors';

import { execResult, listFilesFailure, readFileFailure } from '../../ports/sandbox';
import type { Session } from '../../schema';
import {
	fakeComputeFrom,
	makeFakeSandbox,
	makeFsSandbox,
	makeLocalSource,
	makeSession,
	MemoryBucket,
} from '../../testing';
import type { SandboxCalls } from '../../testing';
import { CatalogService } from '../catalog/CatalogService';
import { NotebookService } from '../content/NotebookService';
import { kernelActiveConnections } from './kernelActiveConnections';
import { SessionLifecycleService } from './sessionLifecycle';
import type { SessionLifecycleConfig } from './sessionLifecycle';
import { SessionService } from './SessionService';
import { RECLAIM_PROVISION_GRACE_MS, SessionRetirer } from './SessionRetirer';
import * as thumbnailCapture from './captureThumbnail';

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SNAPSHOT_INTERVAL_MS = 2 * 60 * 1000;
const EXTENSION_MS = 30 * 60 * 1000;

const CFG: SessionLifecycleConfig = {
	idleTimeoutMsByMode: { edit: IDLE_TIMEOUT_MS, app: IDLE_TIMEOUT_MS },
	snapshotIntervalMs: SNAPSHOT_INTERVAL_MS,
	extensionMs: EXTENSION_MS,
	connectionAware: true,
	persistWorkspace: 'source',
};

describe('SessionLifecycleService', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;
	let notebooks: NotebookService;
	let sandboxCalls: SandboxCalls;
	let compute: ReturnType<typeof fakeComputeFrom>;
	let probe: ReturnType<typeof vi.fn>;

	const projectId = createProjectId();
	const notebookId = createNotebookId();
	const sandboxId = createSandboxId();
	const now = Date.now();
	const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(now);
		vi.spyOn(RuntimeCaptureClient.prototype, 'prepare').mockResolvedValue({
			token: crypto.randomUUID(),
			directory: '/workspace',
		});
		vi.spyOn(RuntimeCaptureClient.prototype, 'resume').mockResolvedValue();
		vi.spyOn(RuntimeCaptureClient.prototype, 'commitStop').mockResolvedValue();
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
		notebooks = new NotebookService(bucket, new CatalogService(bucket));
		// The sweep saves through the real captureSession path; stub the notebook
		// metadata (local source → session edits persist) and the commit so these
		// tests don't need a populated catalog (the save wiring itself is covered
		// by the SandboxProvisioner tests).
		vi.spyOn(notebooks, 'getNotebook').mockResolvedValue({ source: makeLocalSource() } as never);
		vi.spyOn(notebooks, 'prepareSessionCapture').mockResolvedValue({
			source: makeLocalSource(),
		} as never);
		vi.spyOn(notebooks, 'commitSession').mockResolvedValue({
			versionId: createVersionId(),
			newVersion: true,
			capturedHtml: false,
			capturedSession: false,
		});
		const fake = makeFakeSandbox({ files: { '/workspace/notebook.py': 'print(1)' } });
		sandboxCalls = fake.calls;
		compute = fakeComputeFrom(fake.instance);
		probe = vi.fn(async () => 0);
	});

	afterEach(() => {
		// Restore prototype spies (e.g. SandboxProvisioner.teardown) so a per-test
		// mock never leaks into a sibling; beforeEach re-establishes the fixtures.
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const makeService = (overrides: Partial<SessionLifecycleConfig> = {}) =>
		new SessionLifecycleService(
			sessions,
			notebooks,
			compute,
			bucket,
			{ ...CFG, ...overrides },
			probe as (sandbox: SandboxInstance) => Promise<number | null>,
		);

	/** Write a fully-formed session record directly (statuses/timestamps at will). */
	async function putSession(overrides: Partial<Session> = {}): Promise<Session> {
		const session = makeSession({
			project_id: projectId,
			notebook_id: notebookId,
			sandbox_id: sandboxId,
			started_at: iso(-60 * 60 * 1000),
			last_heartbeat: iso(0),
			...overrides,
		});
		await bucket.put(
			paths.session(session.project_id, session.session_id),
			JSON.stringify(session),
		);
		return session;
	}

	const getStored = (s: Session) => sessions.getSession(s.project_id, s.session_id);

	it('saves extra files for a folder import when the default is source only', async () => {
		const { instance, calls } = makeFsSandbox({
			files: { 'main.py': '# saved', 'data.csv': 'updated' },
		});
		compute = fakeComputeFrom(instance);
		vi.mocked(notebooks.prepareSessionCapture).mockResolvedValue({
			source: { ...makeLocalSource(), entry_notebook: 'main.py' },
		} as never);
		await putSession({ last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1) });
		await makeService().sweep(now);
		const key = paths.project(projectId).notebook(notebookId).workspaceFile('data.csv');
		expect(await (await bucket.get(key))?.text()).toBe('updated');
		expect(calls.destroy).toBe(1);
	});

	it.each(['idle', 'lifetime', 'expired'] as const)(
		'runs the host callback before %s editor teardown',
		async (trigger) => {
			const session = await putSession({
				sandbox_url: 'https://kernel.example',
				status: trigger === 'expired' ? 'expired' : 'running',
				expires_at: trigger === 'lifetime' ? iso(-1) : undefined,
				last_heartbeat: trigger === 'idle' ? iso(-IDLE_TIMEOUT_MS - 1) : iso(0),
			});
			let destroyed: number | undefined;
			const beforeEditorExpiry = vi.fn(async () => {
				destroyed = sandboxCalls.destroy;
			});
			await makeService({ beforeEditorExpiry }).sweep(now);

			expect(beforeEditorExpiry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ session_id: session.session_id }),
				expect.objectContaining({ readFile: expect.any(Function) }),
				expect.any(AbortSignal),
			);
			expect(destroyed).toBe(0);
			expect(sandboxCalls.destroy).toBe(1);
		},
	);

	it.each([{ ephemeral: true }, { mode: 'app' as const }, { authorization_expires_at: iso(-1) }])(
		'skips the expiry callback for %o',
		async (attributes) => {
			await putSession({ ...attributes, expires_at: iso(-1) });
			const beforeEditorExpiry = vi.fn();
			await makeService({ beforeEditorExpiry }).sweep(now);

			expect(beforeEditorExpiry).not.toHaveBeenCalled();
			expect(sandboxCalls.destroy).toBe(1);
		},
	);

	it('resumes an explicit stop without also invoking the expiry callback', async () => {
		const session = await putSession();
		await sessions.requestStop(projectId, session.session_id, {});
		const beforeEditorExpiry = vi.fn();
		await makeService({ beforeEditorExpiry }).sweep(now);
		expect(beforeEditorExpiry).not.toHaveBeenCalled();
		expect(sandboxCalls.destroy).toBe(1);
	});

	it('expires the editor even when host work never resolves', async () => {
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
		vi.setSystemTime(now);
		await putSession({ expires_at: iso(-1) });
		const beforeEditorExpiry = vi.fn(
			(_session: Session, _sandbox: SandboxInstance, _signal: AbortSignal) =>
				new Promise<void>(() => {}),
		);
		const sweep = makeService({ beforeEditorExpiry }).sweep(now);
		await vi.advanceTimersByTimeAsync(5000);
		await sweep;
		expect(beforeEditorExpiry.mock.calls[0][2].aborted).toBe(true);
		expect(sandboxCalls.destroy).toBe(1);
	});

	it.each(['idle', 'lifetime', 'expired'] as const)(
		'retains required workspace files on %s retirement when listing fails',
		async (trigger) => {
			const { instance, calls } = makeFsSandbox({
				files: { 'notebook.py': '# saved', 'data.csv': 'new' },
			});
			compute = fakeComputeFrom(instance);
			const list = vi.spyOn(instance, 'listFiles').mockResolvedValue(listFilesFailure());
			const key = paths.project(projectId).notebook(notebookId).workspaceFile('data.csv');
			await bucket.put(key, 'old');
			const session = await putSession({
				sandbox_url: 'https://kernel.example',
				status: trigger === 'expired' ? 'expired' : 'running',
				expires_at: trigger === 'lifetime' ? iso(-1) : undefined,
				last_heartbeat: trigger === 'idle' ? iso(-IDLE_TIMEOUT_MS - 1) : iso(0),
			});
			const svc = makeService({ persistWorkspace: 'workspace', requireWorkspaceOnStop: true });
			await svc.sweep(now);

			expect(calls.destroy).toBe(0);
			expect((await getStored(session)).stop).toMatchObject({
				outcome: 'retained',
				failure: { code: 'WORKSPACE_CAPTURE_FAILED' },
			});
			expect(await (await bucket.get(key))?.text()).toBe('old');

			// Terminal records need explicit recovery. Live editors retry after backoff.
			if (trigger === 'expired') return;
			list.mockRestore();
			vi.setSystemTime(now + EXTENSION_MS);
			await svc.sweep();
			expect(await (await bucket.get(key))?.text()).toBe('new');
			expect(calls.destroy).toBe(1);
		},
	);

	it.each([
		{ persistWorkspace: 'workspace', requireWorkspaceOnStop: false },
		{ persistWorkspace: 'source', requireWorkspaceOnStop: true },
	] as const)('still stops without a required workspace in $persistWorkspace mode', async (cfg) => {
		const session = await putSession({ expires_at: iso(-1) });
		await makeService(cfg).sweep(now);
		expect((await getStored(session)).stop?.require_workspace).toBeUndefined();
		expect(sandboxCalls.destroy).toBe(1);
	});

	it('finishes an interrupted stop after sandbox reclamation has been recorded', async () => {
		const session = await putSession({ mode: 'app' });
		await sessions.requestStop(projectId, session.session_id);
		const update = sessions.updateStop.bind(sessions);
		const outage = vi.spyOn(sessions, 'updateStop').mockImplementation((selected, lease, patch) => {
			if (patch.outcome === 'stopped') throw new Error('stop receipt unavailable');
			return update(selected, lease, patch);
		});

		await makeService().sweep(now);
		expect(await getStored(session)).toMatchObject({
			status: 'terminating',
			sandbox_reclaimed_at: expect.any(String),
			stop: { outcome: 'stopping' },
		});
		outage.mockRestore();
		vi.setSystemTime(now + EXTENSION_MS);
		await makeService().sweep();
		expect(await getStored(session)).toMatchObject({
			status: 'terminated',
			stop: { outcome: 'stopped', finalized_at: expect.any(String) },
		});
		expect(sandboxCalls.destroy).toBe(1);
	});

	it('captures later edits without replaying a retained interactive stop', async () => {
		const session = await putSession({
			expires_at: iso(60 * 60_000),
			last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS),
			last_heartbeat: iso(0),
		});
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const requested = await sessions.requestStop(projectId, session.session_id, {
			key: 'interactive',
		});
		const lease = crypto.randomUUID();
		await sessions.claimStop(requested, lease);
		const retained = await sessions.updateStop(requested, lease, {
			outcome: 'retained',
			runtime_state: 'running',
			failure: { code: 'SOURCE_UNAVAILABLE', retryable: true },
		});
		const stop = vi.spyOn(SessionRetirer.prototype, 'stop');
		const sweep = await makeService().sweep(now);
		const current = await getStored(session);
		expect(sweep.snapshotted).toBe(1);
		expect(current.last_durable_capture?.at).toBe(iso(0));
		expect(current.stop).toEqual(retained.stop);
		expect(current.status).toBe('running');
		expect(await sessions.ownsEditorClaim(current)).toBe(true);
		expect(stop).not.toHaveBeenCalled();
		expect(RuntimeCaptureClient.prototype.commitStop).not.toHaveBeenCalled();
		expect(RuntimeCaptureClient.prototype.resume).toHaveBeenCalledOnce();
		expect(sandboxCalls.destroy).toBe(0);
	});

	it('releases a retained non-retryable stop once the sandbox is confirmed gone', async () => {
		const session = await putSession({
			expires_at: iso(60 * 60_000),
			last_snapshot_at: iso(0),
			last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1000),
		});
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const requested = await sessions.requestStop(projectId, session.session_id, { key: 'first' });
		const lease = crypto.randomUUID();
		await sessions.claimStop(requested, lease);
		await sessions.updateStop(requested, lease, {
			outcome: 'retained',
			runtime_state: 'running',
			failure: { code: 'CAPTURE_UNSUPPORTED', retryable: false },
		});
		await sessions.releaseStopLease(requested, lease);
		probe.mockRejectedValue(new NotFoundError('sandbox gone'));
		vi.mocked(RuntimeCaptureClient.prototype.prepare).mockRejectedValue(
			new RuntimeMissingError('sandbox gone'),
		);

		await makeService().sweep(now);

		const current = await getStored(session);
		expect(current.stop).toMatchObject({ outcome: 'stopped', trigger: 'reconcile' });
		expect(current.sandbox_reclaimed_at).toBeDefined();
		expect(await sessions.ownsEditorClaim(current)).toBe(false);
		expect(await sessions.countActiveForUser(session.user_id)).toBe(0);
	});

	it('releases an expired record with a retained running stop once its sandbox is gone', async () => {
		const session = await putSession({ last_heartbeat: iso(-10 * 60 * 1000) });
		await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
		const requested = await sessions.requestStop(projectId, session.session_id, { key: 'first' });
		const lease = crypto.randomUUID();
		await sessions.claimStop(requested, lease);
		const retained = await sessions.updateStop(requested, lease, {
			outcome: 'retained',
			runtime_state: 'running',
			failure: { code: 'SOURCE_UNAVAILABLE', retryable: true },
		});
		await sessions.releaseStopLease(retained, lease);
		await bucket.put(
			paths.session(projectId, session.session_id),
			JSON.stringify({ ...(await getStored(session)), status: 'expired' }),
		);
		probe.mockRejectedValue(new NotFoundError('sandbox gone'));
		vi.mocked(RuntimeCaptureClient.prototype.prepare).mockRejectedValue(
			new RuntimeMissingError('sandbox gone'),
		);

		expect((await makeService().sweep(now)).reclaimed).toBe(1);

		const current = await getStored(session);
		expect(current.stop).toMatchObject({
			outcome: 'stopped',
			trigger: 'reconcile',
			previous_id: retained.stop!.id,
		});
		expect(current.sandbox_reclaimed_at).toBeDefined();
		expect(await sessions.ownsEditorClaim(current)).toBe(false);
		expect(await sessions.countActiveForUser(session.user_id)).toBe(0);
	});

	it('records durable capture metrics for periodic snapshots', async () => {
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		await putSession({ last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });

		expect((await makeService({ metrics }).sweep(now)).snapshotted).toBe(1);

		expect(metrics.increment).toHaveBeenCalledWith('sessions.capture.durable');
	});

	it('shares one short thumbnail deadline across a lifecycle sweep', async () => {
		await putSession({ status: 'expired' });
		await putSession({ status: 'expired', sandbox_id: createSandboxId() });
		const started = Date.now();
		vi.spyOn(Date, 'now').mockReturnValue(started);
		const reclaim = vi
			.spyOn(SessionRetirer.prototype, 'reclaim')
			.mockResolvedValue({ reclaimed: true, saved: false });
		await makeService().sweep(now);
		expect(reclaim).toHaveBeenCalledTimes(2);
		expect(reclaim.mock.calls.map((call) => call[1]?.thumbnailDeadlineAt)).toEqual([
			started + 3000,
			started + 3000,
		]);
	});

	describe('lifetime deadline', () => {
		it('reaps a session past its deadline with no editors (save + destroy + terminated)', async () => {
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });

			const result = await makeService().sweep(now);

			expect(result.reapedExpired).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect(notebooks.commitSession).toHaveBeenCalled(); // saved before destroy
			expect((await getStored(s)).status).toBe('terminated');
		});

		it('extends the deadline instead of reaping while editors are connected', async () => {
			probe.mockResolvedValue(2);
			const authorizationExpiresAt = iso(60 * 60 * 1000);
			const s = await putSession({
				expires_at: iso(-1000),
				authorization_expires_at: authorizationExpiresAt,
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.extended).toBe(1);
			expect(result.reapedExpired).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			const stored = await getStored(s);
			expect(stored.status).toBe('running');
			expect(stored.expires_at).toBe(iso(EXTENSION_MS));
			expect(stored.authorization_expires_at).toBe(authorizationExpiresAt);
		});

		it('keeps the later extension when two sweeps finish their connection probes out of order', async () => {
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });
			probe.mockResolvedValue(1).mockImplementationOnce(async () => {
				await makeService().sweep(now + 5000);
				return 1;
			});

			await makeService().sweep(now);

			expect(probe).toHaveBeenCalledTimes(2);
			expect((await getStored(s)).expires_at).toBe(iso(EXTENSION_MS + 5000));
		});

		it('does not report a lifetime extension if the deadline write fails', async () => {
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });
			probe.mockResolvedValue(1);
			vi.spyOn(sessions, 'extendExpiry').mockRejectedValueOnce(new Error('Storage unavailable'));

			const result = await makeService().sweep(now);

			expect((await getStored(s)).expires_at).toBe(s.expires_at);
			expect(result.extended).toBe(0);
		});

		it('destroys an entitlement-authorized kernel at its deadline despite active connections', async () => {
			probe.mockResolvedValue(2);
			const s = await putSession({
				sandbox_url: 'https://kernel.example.com/',
				expires_at: iso(60 * 60 * 1000),
				authorization_expires_at: iso(-1000),
				last_snapshot_at: iso(0),
			});

			const result = await makeService({
				persistWorkspace: 'workspace',
				requireWorkspaceOnStop: true,
			}).sweep(now);

			expect(probe).not.toHaveBeenCalled();
			expect(result.extended).toBe(0);
			expect(result.reapedExpired).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).status).toBe('terminated');
		});

		it('extends (not reaps) on a null probe while the heartbeat is fresh', async () => {
			// A probe hiccup is "unknown", not "no editors" — never kill a possibly
			// live editor at the deadline on a transient exec failure.
			probe.mockResolvedValue(null);
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });

			const result = await makeService().sweep(now);

			expect(result.extended).toBe(1);
			expect(result.reapedExpired).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).status).toBe('running');
		});

		it('reaps rather than extends when the probe finds the sandbox gone', async () => {
			probe.mockRejectedValue(new NotFoundError('sandbox gone'));
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });

			const result = await makeService().sweep(now);

			expect(result.extended).toBe(0);
			expect(result.reapedExpired).toBe(1);
			expect((await getStored(s)).status).toBe('terminated');
		});

		it('reaps on a null probe once the heartbeat is also stale (kernel dead)', async () => {
			probe.mockResolvedValue(null);
			await putSession({
				expires_at: iso(-1000),
				last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1000),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reapedIdle).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
		});

		it('no-ops when an explicit stop owns the stop lease', async () => {
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });
			const requested = await sessions.requestStop(s.project_id, s.session_id);
			await sessions.claimStop(requested, crypto.randomUUID());

			const result = await makeService().sweep(now);

			expect(result.reapedExpired).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
		});

		it('reaps on schedule without probing when connectionAware is off', async () => {
			await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });

			const result = await makeService({ connectionAware: false }).sweep(now);

			expect(probe).not.toHaveBeenCalled();
			expect(result.reapedExpired).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
		});

		it('retains the runtime when the live save fails', async () => {
			// Persistence failure must leave the only live copy intact.
			const captureSpy = vi
				.spyOn(SessionCaptureCoordinator.prototype, 'capture')
				.mockResolvedValue({
					critical: {
						status: 'failed',
						code: 'SOURCE_UNAVAILABLE',
						retryable: true,
						cause: new Error('save failed'),
					},
					workspace: { status: 'skipped' },
					runtimeState: 'running',
				});
			const s = await putSession({ expires_at: iso(-1000), last_snapshot_at: iso(0) });

			const result = await makeService().sweep(now);

			expect(captureSpy).toHaveBeenCalled();
			expect(result.reapedExpired).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).status).toBe('running');
		});
	});

	describe('ephemeral (viewer) sessions', () => {
		it('reaps at the deadline WITHOUT saving — destroy only', async () => {
			const s = await putSession({
				ephemeral: true,
				expires_at: iso(-1000),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reapedExpired).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).status).toBe('terminated');
		});

		it('reclaims an expired record without saving', async () => {
			await putSession({
				ephemeral: true,
				status: 'expired',
				last_heartbeat: iso(-10 * 60 * 1000),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
		});
	});

	it('honors a shorter per-session idle deadline for disposable previews', async () => {
		const session = await putSession({
			ephemeral: true,
			idle_timeout_ms: 300_000,
			last_heartbeat: iso(-301_000),
			expires_at: iso(3_600_000),
		});
		const result = await makeService().sweep(now);
		expect(result.reapedIdle).toBe(1);
		expect((await getStored(session)).sandbox_reclaimed_at).toBeDefined();
		expect(notebooks.commitSession).not.toHaveBeenCalled();
	});

	describe('idle reaping', () => {
		it('keeps the editor alive when its heartbeat arrives during the idle probe', async () => {
			const session = await putSession({
				last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1000),
				expires_at: iso(EXTENSION_MS),
				last_snapshot_at: iso(0),
			});
			await sessions.claimEditor(projectId, notebookId, session.session_id, 'shared');
			probe.mockImplementationOnce(async () => {
				await sessions.heartbeat(projectId, session.session_id);
				return 0;
			});

			await makeService().sweep(now);
			const current = await getStored(session);
			expect(current.last_heartbeat).toBe(iso(0));
			expect(current.status).toBe('running');
			expect(sandboxCalls.destroy).toBe(0);
		});

		it('reaps a stale-heartbeat session with no editors', async () => {
			const s = await putSession({
				last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1000),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reapedIdle).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect((await getStored(s)).status).toBe('terminated');
		});

		it('keeps a stale session alive while editors are connected', async () => {
			probe.mockResolvedValue(1);
			const s = await putSession({
				last_heartbeat: iso(-IDLE_TIMEOUT_MS - 1000),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reapedIdle).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).status).toBe('running');
		});

		it('never probes or reaps a healthy session (fresh heartbeat, before deadline)', async () => {
			const s = await putSession({
				started_at: iso(-1000),
				expires_at: iso(60 * 60 * 1000),
				editor_sandbox_sharing: 'exclusive',
			});

			await makeService().sweep(now);

			expect(probe).not.toHaveBeenCalled();
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).status).toBe('running');
		});

		it('stamps connections for a legacy persistent editor using the shared default', async () => {
			probe.mockResolvedValue(3);
			const s = await putSession({
				expires_at: iso(60 * 60 * 1000),
				editor_sandbox_sharing: undefined,
			});

			await makeService().sweep(now);

			expect(probe).toHaveBeenCalledOnce();
			expect(await getStored(s)).toMatchObject({
				active_connections: 3,
				connections_checked_at: iso(0),
			});
		});

		it('does not probe a healthy ephemeral editor for shared connection status', async () => {
			await putSession({
				ephemeral: true,
				expires_at: iso(60 * 60 * 1000),
				editor_sandbox_sharing: undefined,
			});

			await makeService().sweep(now);

			expect(probe).not.toHaveBeenCalled();
		});
	});

	describe('terminal-record reclaim', () => {
		it.each(['unsupported', 'unavailable'])(
			'does not allocate a replacement when strict attachment is %s',
			async (attachment) => {
				const create = vi.spyOn(compute, 'create');
				compute.connectExisting =
					attachment === 'unsupported'
						? undefined
						: () => {
								throw new Error('Sandbox unavailable');
							};
				const session = await putSession({
					status: 'expired',
					sandbox_url: 'https://kernel.example',
					last_heartbeat: iso(-(RECLAIM_PROVISION_GRACE_MS + 1)),
				});

				const result = await makeService().sweep(now);

				expect(create).not.toHaveBeenCalled();
				expect(probe).not.toHaveBeenCalled();
				expect(result.reclaimed).toBe(0);
				expect(sandboxCalls.destroy).toBe(0);
				expect(notebooks.commitSession).not.toHaveBeenCalled();
				expect((await getStored(session)).sandbox_reclaimed_at).toBeUndefined();
			},
		);

		it.each([
			{ connectionAware: true, active: null },
			{ connectionAware: true, active: 2 },
			{ connectionAware: false, active: null },
			{ connectionAware: false, active: 2 },
		])(
			'retains an expired sandbox after provision grace when active=$active and connectionAware=$connectionAware',
			async ({ connectionAware, active }) => {
				probe.mockResolvedValue(active);
				const session = await putSession({
					status: 'expired',
					started_at: iso(-(RECLAIM_PROVISION_GRACE_MS + 1)),
					last_heartbeat: iso(-(RECLAIM_PROVISION_GRACE_MS + 1)),
				});

				const result = await makeService({ connectionAware, snapshotIntervalMs: 0 }).sweep(now);

				expect(probe).toHaveBeenCalled();
				expect(result.reclaimed).toBe(0);
				expect(sandboxCalls.destroy).toBe(0);
				expect(notebooks.commitSession).not.toHaveBeenCalled();
				expect((await getStored(session)).sandbox_reclaimed_at).toBeUndefined();
			},
		);

		it('saves + destroys the lingering sandbox of an expired record, exactly once', async () => {
			const s = await putSession({
				status: 'expired',
				sandbox_url: 'https://kernel.example',
				last_heartbeat: iso(-10 * 60 * 1000),
			});
			const svc = makeService();

			const first = await svc.sweep(now);
			expect(first.reclaimed).toBe(1);
			expect(sandboxCalls.destroy).toBeGreaterThanOrEqual(1);
			expect(notebooks.commitSession).toHaveBeenCalled();
			const stored = await getStored(s);
			expect(stored.status).toBe('expired'); // terminal statuses are sticky
			expect(stored.sandbox_reclaimed_at).toBeDefined();

			const destroysAfterFirst = sandboxCalls.destroy;
			const second = await svc.sweep(now);
			expect(second.reclaimed).toBe(0);
			expect(sandboxCalls.destroy).toBe(destroysAfterFirst); // no second teardown
		});

		it('does not stamp the reclaim marker when the destroy fails (retried next sweep)', async () => {
			const failing = {
				...makeFakeSandbox().instance,
				readFile: async () => ({
					success: false as const,
					content: '' as const,
					error: { code: 'READ_FAILED' as const },
				}),
				listFiles: async () => listFilesFailure(),
				destroy: async () => {
					throw new Error('compute API down');
				},
			} as unknown as SandboxInstance;
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });

			const svc = new SessionLifecycleService(
				sessions,
				notebooks,
				fakeComputeFrom(failing),
				bucket,
				CFG,
				probe as (sandbox: SandboxInstance) => Promise<number | null>,
			);
			const result = await svc.sweep(now);

			expect(result.reclaimed).toBe(0);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeUndefined();
		});

		it('confirm-destroys a terminated record still holding a sandbox, without probe or save', async () => {
			const s = await putSession({ status: 'terminated' });

			const result = await makeService().sweep(now);

			expect(probe).not.toHaveBeenCalled();
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect(sandboxCalls.destroy).toBe(1);
			expect(result.reclaimed).toBe(0); // routine confirm, not a recovered leak
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		// Legacy-shape record (no `surfaces`): nothing proves the restore finished.
		it('leaves a fresh expired record without surface state alone (provision may still be restoring files)', async () => {
			const s = await putSession({
				status: 'expired',
				started_at: iso(-6 * 60 * 1000),
				last_heartbeat: iso(-6 * 60 * 1000),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeUndefined();
		});

		it('reclaims a fresh expired record that already finished provisioning', async () => {
			const started = iso(-6 * 60 * 1000);
			const s = await putSession({
				status: 'expired',
				started_at: started,
				last_heartbeat: started,
				surfaces: { marimo: { status: 'ready', port: 2718, started_at: started } },
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(1);
			expect(notebooks.commitSession).toHaveBeenCalledOnce();
			expect(sandboxCalls.destroy).toBe(1);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		it('reclaims a provisioned idle record WITHOUT saving when a newer live session owns the notebook', async () => {
			const started = iso(-6 * 60 * 1000);
			const s = await putSession({
				status: 'expired',
				started_at: started,
				last_heartbeat: started,
				surfaces: { marimo: { status: 'ready', port: 2718, started_at: started } },
			});
			await putSession({
				status: 'running',
				sandbox_id: createSandboxId(),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		it('still requires a confirmed idle kernel within the provision grace when connection-aware reaping is off', async () => {
			probe.mockResolvedValue(1);
			const started = iso(-6 * 60 * 1000);
			const s = await putSession({
				status: 'expired',
				started_at: started,
				last_heartbeat: started,
				surfaces: { marimo: { status: 'ready', port: 2718, started_at: started } },
			});

			const result = await makeService({ connectionAware: false }).sweep(now);

			expect(probe).toHaveBeenCalledOnce();
			expect(result.reclaimed).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeUndefined();
		});

		it.each([
			{ age: RECLAIM_PROVISION_GRACE_MS - 1, reclaimed: 0 },
			{ age: RECLAIM_PROVISION_GRACE_MS, reclaimed: 1 },
		])('ends the provision grace exactly $age ms after start', async ({ age, reclaimed }) => {
			vi.spyOn(Date, 'now').mockReturnValue(now);
			await putSession({
				status: 'expired',
				started_at: iso(-age),
				last_heartbeat: iso(-age),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(reclaimed);
		});

		it('keeps the provision grace for a provisioned record when the editor probe is unknown', async () => {
			probe.mockResolvedValue(null);
			const started = iso(-6 * 60 * 1000);
			const s = await putSession({
				status: 'expired',
				started_at: started,
				last_heartbeat: started,
				surfaces: { marimo: { status: 'ready', port: 2718, started_at: started } },
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeUndefined();
		});

		it('authorization expiry overrides active editors and the provision-reclaim grace', async () => {
			probe.mockResolvedValue(3);
			const s = await putSession({
				status: 'expired',
				started_at: iso(-6 * 60 * 1000),
				last_heartbeat: iso(-6 * 60 * 1000),
				authorization_expires_at: iso(-1000),
			});

			const result = await makeService().sweep(now);

			expect(result.reapedExpired).toBe(1);
			expect(sandboxCalls.destroy).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		it('destroys WITHOUT saving when a newer live session owns the notebook', async () => {
			// The old sandbox's content is stale by definition — committing it would
			// clobber the live session's head version.
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });
			await putSession({
				status: 'running',
				sandbox_id: createSandboxId(),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(1);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		it('spares an expired record with editors, but never snapshots it once superseded', async () => {
			probe.mockResolvedValue(1);
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });
			await putSession({
				status: 'running',
				sandbox_id: createSandboxId(),
				last_snapshot_at: iso(0),
			});

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(0);
			expect(sandboxCalls.destroy).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).sandbox_reclaimed_at).toBeUndefined();
		});

		it('never snapshots a displaced claim holder while its takeover replacement is live', async () => {
			probe.mockResolvedValue(1);
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });
			const replacement = await putSession({
				status: 'running',
				sandbox_id: createSandboxId(),
				last_snapshot_at: iso(0),
			});
			await bucket.put(
				paths.editorClaim(projectId, notebookId),
				JSON.stringify({
					session_id: s.session_id,
					sharing: 'exclusive',
					claimed_at: iso(-60 * 60 * 1000),
					transfer: {
						takeover_id: 'takeover-1',
						requested_by: replacement.user_id,
						expected_activity: 'active',
						phase: 'ready',
						requested_at: iso(-60 * 1000),
						replacement_session_id: replacement.session_id,
					},
				}),
			);
			expect(await sessions.ownsEditorClaim(s)).toBe(true);

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).last_snapshot_at).toBeUndefined();
		});

		it('reclaims an expired record whose sandbox vanished instead of failing the pass', async () => {
			probe.mockRejectedValue(new NotFoundError('sandbox gone'));
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(1);
			expect((await getStored(s)).sandbox_reclaimed_at).toBeDefined();
		});

		it('records the lifecycle reconnect metric when attaching to an expired sandbox', async () => {
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			await putSession({
				status: 'expired',
				last_heartbeat: iso(-10 * 60 * 1000),
				reconnect_reference: 'saved-reference',
			});

			await makeService({ metrics }).sweep(now);

			expect(metrics.increment).toHaveBeenCalledWith('sandbox.reconnect', 1, {
				path: 'poll',
				method: 'reference',
			});
		});

		it('spares and snapshots an expired record with editors when it still owns the notebook', async () => {
			probe.mockResolvedValue(1);
			const s = await putSession({ status: 'expired', last_heartbeat: iso(-10 * 60 * 1000) });

			const result = await makeService().sweep(now);

			expect(result.reclaimed).toBe(0);
			expect(result.snapshotted).toBe(1);
			expect(sandboxCalls.destroy).toBe(0);
			const stored = await getStored(s);
			expect(stored.sandbox_reclaimed_at).toBeUndefined();
			expect(stored.last_snapshot_at).toBe(iso(0));
		});
	});

	describe('periodic snapshots', () => {
		it.each(['adapter error', 'oversized payload', 'malformed base64'])(
			'retries a notebook read after %s after bounded backoff without advancing the durable timestamp',
			async (failure) => {
				const { instance, calls } = makeFakeSandbox({
					files: { '/workspace/notebook.py': 'edited' },
				});
				const read = vi.spyOn(instance, 'readFileBounded');
				if (failure === 'adapter error') {
					read.mockResolvedValue(readFileFailure('READ_FAILED'));
				} else if (failure === 'oversized payload') {
					read.mockResolvedValue({ success: true, content: 'x'.repeat(MAX_ARTIFACT_BYTES + 1) });
				} else {
					read.mockResolvedValue({ success: true, content: '!!!!', encoding: 'base64' });
				}
				compute = fakeComputeFrom(instance);
				vi.spyOn(console, 'error').mockImplementation(() => {});
				const s = await putSession({ last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });
				const service = makeService();

				expect((await service.sweep(now)).snapshotted).toBe(0);
				expect((await getStored(s)).last_snapshot_at).toBe(iso(-SNAPSHOT_INTERVAL_MS - 1000));
				expect(notebooks.commitSession).not.toHaveBeenCalled();

				read.mockRestore();
				vi.setSystemTime(now + 1000);
				expect((await service.sweep(now + 1000)).snapshotted).toBe(0);
				vi.setSystemTime(now + 60_000);
				expect((await service.sweep(now + 60_000)).snapshotted).toBe(1);
				expect((await getStored(s)).last_snapshot_at).toBe(iso(60_000));
				expect(notebooks.commitSession).toHaveBeenCalledWith(
					projectId,
					notebookId,
					expect.objectContaining({ code: 'edited' }),
					s.user_id,
					expect.anything(),
					undefined,
					expect.anything(),
				);
				expect(calls.destroy).toBe(0);
			},
		);

		it('saves a due session source-only and advances last_snapshot_at', async () => {
			const render = vi.spyOn(thumbnailCapture, 'captureThumbnail');
			const captureSpy = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
			const s = await putSession({
				expires_at: iso(60 * 60 * 1000),
				last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000),
			});

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(1);
			expect(render).not.toHaveBeenCalled();
			expect(notebooks.commitSession).toHaveBeenCalledOnce();
			// Source-only: the workspace mirror is refreshed at teardown, not per snapshot.
			expect(captureSpy).toHaveBeenCalledWith(s, expect.anything(), {
				includeWorkspace: false,
				trigger: 'sweep',
			});
			expect((await getStored(s)).last_snapshot_at).toBe(iso(0));
			expect(sandboxCalls.destroy).toBe(0);
		});

		it('falls back to started_at when the session has never been snapshotted', async () => {
			await putSession({ started_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(1);
		});

		it('skips a session snapshotted within the interval', async () => {
			const ownsClaim = vi.spyOn(sessions, 'ownsEditorClaim');
			await putSession({ last_snapshot_at: iso(-1000) });

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect(ownsClaim).not.toHaveBeenCalled();
		});

		it('drains persisted dirty intent from a fresh sweeper with periodic snapshots disabled', async () => {
			const s = await putSession({ last_snapshot_at: iso(-1000) });
			await sessions.acknowledgeRuntimeSave(s.project_id, s.session_id);
			sessions = new SessionService(bucket);
			const result = await makeService({ snapshotIntervalMs: 0 }).sweep(now);
			expect(result.snapshotted).toBe(1);
			expect((await getStored(s)).save_dirty).toBeUndefined();
		});

		it('reports the oldest dirty generation and clears backlog gauges on the next sweep', async () => {
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const service = makeService({ metrics, snapshotIntervalMs: 0 });
			for (const offset of [-42_000, -1_000]) {
				const editor = await putSession({
					notebook_id: createNotebookId(),
					sandbox_id: createSandboxId(),
				});
				await sessions.acknowledgeRuntimeSave(projectId, editor.session_id, iso(offset));
			}
			await putSession({
				notebook_id: createNotebookId(),
				status: 'terminated',
				sandbox_reclaimed_at: iso(-1),
				save_dirty: { id: crypto.randomUUID(), acknowledged_at: iso(-50_000) },
			});
			expect((await service.sweep(now)).snapshotted).toBe(2);
			expect(metrics.gauge).toHaveBeenCalledWith('sessions.save.dirty_count', 2);
			expect(metrics.gauge).toHaveBeenCalledWith('sessions.save.dirty_age_ms', 42_000);
			await service.sweep(now);
			expect(metrics.gauge).toHaveBeenCalledWith('sessions.save.dirty_count', 0);
			expect(metrics.gauge).toHaveBeenCalledWith('sessions.save.dirty_age_ms', 0);
		});

		it('drains save intent even if dirty gauges fail', async () => {
			const gauge = vi.fn((name: string) => {
				if (name === 'sessions.save.dirty_count') throw new Error('exporter offline');
			});
			const editor = await putSession();
			await sessions.acknowledgeRuntimeSave(projectId, editor.session_id);
			const service = makeService({
				metrics: { gauge, increment: vi.fn() },
				snapshotIntervalMs: 0,
			});
			expect((await service.sweep(now)).snapshotted).toBe(1);
			expect(gauge).toHaveBeenCalledWith('sessions.save.dirty_count', 1);
			expect((await getStored(editor)).save_dirty).toBeUndefined();
		});

		it('retains a failed capture through restart and retries after the persisted delay', async () => {
			const s = await putSession({ last_snapshot_at: iso(-1000) });
			const dirty = await sessions.acknowledgeRuntimeSave(s.project_id, s.session_id);
			vi.mocked(RuntimeCaptureClient.prototype.prepare).mockRejectedValueOnce(
				new Error('runtime unavailable'),
			);
			expect((await makeService({ snapshotIntervalMs: 0 }).sweep(now)).snapshotted).toBe(0);
			expect((await getStored(s)).save_dirty).toEqual(dirty.save_dirty);
			expect((await getStored(s)).last_capture_attempt_at).toBe(iso(0));
			sessions = new SessionService(bucket);
			expect((await makeService({ snapshotIntervalMs: 0 }).sweep(now + 59_999)).snapshotted).toBe(
				0,
			);
			vi.setSystemTime(now + 60_000);
			expect((await makeService({ snapshotIntervalMs: 0 }).sweep(now + 60_000)).snapshotted).toBe(
				1,
			);
			expect((await getStored(s)).save_dirty).toBeUndefined();
		});

		it('drains older attempts before recently attempted sessions', async () => {
			const recent = await putSession({
				notebook_id: createNotebookId(),
				last_capture_attempt_at: iso(-70_000),
				save_dirty: { id: crypto.randomUUID(), acknowledged_at: iso(-120_000) },
			});
			const older = await putSession({
				notebook_id: createNotebookId(),
				last_capture_attempt_at: iso(-90_000),
				save_dirty: { id: crypto.randomUUID(), acknowledged_at: iso(-120_000) },
			});
			const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
			await makeService({ snapshotIntervalMs: 0 }).sweep(now);
			expect(capture.mock.calls.map(([session]) => session.session_id)).toEqual([
				older.session_id,
				recent.session_id,
			]);
		});

		it('is disabled by snapshotIntervalMs = 0', async () => {
			const ownsClaim = vi.spyOn(sessions, 'ownsEditorClaim');
			await putSession({ started_at: iso(-60 * 60 * 1000) });

			const result = await makeService({ snapshotIntervalMs: 0 }).sweep(now);

			expect(result.snapshotted).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect(ownsClaim).not.toHaveBeenCalled();
		});

		it('skips a transient claim read failure without aborting other snapshots', async () => {
			const unavailable = await putSession({
				last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000),
			});
			const eligible = await putSession({
				notebook_id: createNotebookId(),
				sandbox_id: createSandboxId(),
				last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000),
			});
			vi.spyOn(sessions, 'ownsEditorClaim').mockImplementation(async (session) => {
				if (session.session_id === unavailable.session_id) throw new Error('bucket unavailable');
				return session.session_id === eligible.session_id;
			});

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(1);
			expect(notebooks.commitSession).toHaveBeenCalledOnce();
			expect((await getStored(unavailable)).last_snapshot_at).toBe(
				iso(-SNAPSHOT_INTERVAL_MS - 1000),
			);
			expect((await getStored(eligible)).last_snapshot_at).toBe(iso(0));
		});

		it('does not advance last_snapshot_at when the save fails (retried next sweep)', async () => {
			vi.mocked(notebooks.commitSession).mockRejectedValue(new Error('bucket down'));
			const s = await putSession({ last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(0);
			expect((await getStored(s)).last_snapshot_at).toBe(iso(-SNAPSHOT_INTERVAL_MS - 1000));
		});

		it('never snapshots an ephemeral (viewer) session', async () => {
			await putSession({ ephemeral: true, last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
		});

		it('advances last_snapshot_at for a synced source (nothing to persist, checked per interval)', async () => {
			vi.mocked(notebooks.prepareSessionCapture).mockResolvedValue(null);
			vi.mocked(notebooks.getNotebook).mockResolvedValue({
				source: { schema_version: 1, type: 'git' },
			} as never);
			const s = await putSession({ last_snapshot_at: iso(-SNAPSHOT_INTERVAL_MS - 1000) });

			const result = await makeService().sweep(now);

			expect(result.snapshotted).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
			expect((await getStored(s)).last_snapshot_at).toBe(iso(0));
		});

		it('clears save intent for a synced source so later sweeps do not capture again', async () => {
			vi.mocked(notebooks.prepareSessionCapture).mockResolvedValue(null);
			const capture = vi.spyOn(SessionCaptureCoordinator.prototype, 'capture');
			const s = await putSession({ last_snapshot_at: iso(-1000) });
			await sessions.acknowledgeRuntimeSave(s.project_id, s.session_id);

			await makeService({ snapshotIntervalMs: 0 }).sweep(now);
			expect(capture).toHaveBeenCalledOnce();
			expect((await getStored(s)).save_dirty).toBeUndefined();

			vi.setSystemTime(now + 120_000);
			await makeService({ snapshotIntervalMs: 0 }).sweep(now + 120_000);
			expect(capture).toHaveBeenCalledOnce();
		});
	});

	describe('candidate selection', () => {
		it('ignores starting and sandboxless sessions', async () => {
			await putSession({ status: 'starting', started_at: iso(-60 * 60 * 1000) });
			await putSession({ sandbox_id: undefined, started_at: iso(-60 * 60 * 1000) });

			const result = await makeService().sweep(now);

			expect(result).toEqual({
				snapshotted: 0,
				extended: 0,
				reapedExpired: 0,
				reapedIdle: 0,
				reclaimed: 0,
			});
			expect(sandboxCalls.destroy).toBe(0);
			expect(notebooks.commitSession).not.toHaveBeenCalled();
		});
	});

	it.each(['surface stop', 'sandbox handle'])(
		'continues sweeping after a %s failure',
		async (failure) => {
			const badId = createSandboxId();
			const goodId = createSandboxId();
			const bad = makeFakeSandbox({
				execResult: execResult(false, '', 'sandbox unavailable', 'BACKEND_ERROR'),
			});
			const good = makeFakeSandbox();
			const connectExisting: SandboxProvider['create'] = (id) => {
				if (id === badId && failure === 'sandbox handle') throw new Error('Sandbox unavailable');
				return id === badId ? bad.instance : good.instance;
			};
			const compute: SandboxProvider = {
				create: connectExisting,
				connectExisting,
				proxy: async () => null,
			};

			await putSession({
				status: 'expired',
				last_heartbeat: iso(-10 * 60 * 1000),
				sandbox_id: badId,
				sandbox_url: 'https://kernel.example',
				surfaces: {
					vscode: {
						status: 'ready',
						port: 8443,
						url: 'https://vscode.example',
						started_at: iso(0),
					},
				},
			});
			const healthy = await putSession({
				status: 'expired',
				last_heartbeat: iso(-10 * 60 * 1000),
				sandbox_id: goodId,
			});

			const svc = new SessionLifecycleService(
				sessions,
				notebooks,
				compute,
				bucket,
				{ ...CFG, snapshotIntervalMs: 0, connectionAware: false },
				async () => 0,
			);

			await expect(svc.sweep(now)).resolves.toMatchObject({
				reclaimed: 1,
			});
			expect(good.calls.destroy).toBe(1);
			if (failure === 'surface stop') {
				expect(bad.calls.exec.length).toBeGreaterThan(0);
				expect(bad.calls.destroy).toBe(0);
			}
			expect(
				(await sessions.getSession(projectId, healthy.session_id)).sandbox_reclaimed_at,
			).toBeDefined();
		},
	);
});

describe('kernelActiveConnections', () => {
	const sandboxWith = (exec: SandboxInstance['exec']) => ({ exec }) as SandboxInstance;

	it('authenticates the probe and keeps a missing-file fallback', async () => {
		let command = '';
		const sandbox = sandboxWith(async (cmd) => {
			command = cmd;
			return { success: true, stdout: '3\n', stderr: '' };
		});
		expect(await kernelActiveConnections(sandbox)).toBe(3);
		expect(command).toContain('p.exists()');
		expect(command).toContain('"Authorization":"Bearer "+p.read_text().strip()');
		expect(command).toContain('if p.exists() else {}');
	});

	it('shell-quotes an unexpected base path', async () => {
		let command = '';
		const sandbox = sandboxWith(async (cmd) => {
			command = cmd;
			return { success: true, stdout: '0\n', stderr: '' };
		});
		const basePath = `/proxy/'";touch /tmp/probe-injection;#`;

		expect(await kernelActiveConnections(sandbox, basePath)).toBe(0);
		expect(command).toMatch(/^python3 -c '/);
		expect(command).toContain(`'\\''`);
		expect(command).not.toContain(`-c "`);
	});

	it('returns null when the exec fails', async () => {
		const sandbox = sandboxWith(async () => ({
			success: false,
			stdout: '',
			stderr: 'boom',
			error: { code: 'COMMAND_FAILED' },
		}));
		expect(await kernelActiveConnections(sandbox)).toBeNull();
	});

	it('returns null on garbage output', async () => {
		const sandbox = sandboxWith(async () => ({ success: true, stdout: 'Traceback…', stderr: '' }));
		expect(await kernelActiveConnections(sandbox)).toBeNull();
	});

	it('returns null on partially numeric output', async () => {
		const sandbox = sandboxWith(async () => ({ success: true, stdout: '2garbage\n', stderr: '' }));
		expect(await kernelActiveConnections(sandbox)).toBeNull();
	});

	it('returns null on a digit run too long to be a safe integer', async () => {
		// `Number('9'.repeat(309))` is Infinity, and JSON.stringify writes that into
		// the session record as null — a value SessionSchema rejects, leaving the
		// record permanently unreadable and its sandbox invisible to every sweep.
		const sandbox = sandboxWith(async () => ({
			success: true,
			stdout: `${'9'.repeat(309)}\n`,
			stderr: '',
		}));
		expect(await kernelActiveConnections(sandbox)).toBeNull();
	});

	it('bounds provider execution and treats a probe timeout as unknown', async () => {
		const exec = vi.fn<SandboxInstance['exec']>().mockRejectedValue(new Error('timed out'));
		expect(await kernelActiveConnections(sandboxWith(exec))).toBeNull();
		expect(exec).toHaveBeenCalledWith(expect.any(String), { timeout: 10_000 });
	});

	it('returns null when the exec throws (sandbox unreachable)', async () => {
		const sandbox = sandboxWith(async () => {
			throw new Error('unreachable');
		});
		expect(await kernelActiveConnections(sandbox)).toBeNull();
	});
});
