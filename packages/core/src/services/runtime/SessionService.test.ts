import { z } from 'zod';
import { afterEach, describe, it, expect, beforeEach, vi } from 'vitest';
import {
	createSandboxId,
	createNotebookId,
	createProjectId,
	createSessionId,
	createVersionId,
	SandboxId,
} from '../../ids';

import {
	ACTOR,
	advanceTime,
	expectNotFound,
	makeLocalSource,
	MemoryBucket,
	RecordingBucket,
	restoreClock,
	TEST_KERNEL_AUTH_TOKEN,
	uid,
} from '../../testing';
import { ConflictError, PreconditionFailedError } from '../../errors';

import type { SessionId } from '../../ids';
import { BUCKET_SCAN_CONCURRENCY } from '../../constants';
import { Millis } from '../../duration';
import { paths } from '../../paths';
import type { Source } from '../../schema';
import { StoredObjectError } from '../../schema';
import {
	isPastAuthorizationDeadline,
	isReusableSession,
	SessionService,
	sessionWorkspaceDir,
} from './SessionService';

describe('SessionService', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;

	const notebookId = createNotebookId();
	const projectId = createProjectId();

	beforeEach(() => {
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
	});

	it('counts distinct notebooks across principals and modes for a host initiator', async () => {
		const limits = { maxNotebooks: 2, maxGpuNotebooks: 1 };
		const input = {
			initiator_id: ACTOR,
			project_id: projectId,
			notebook_id: notebookId,
			user_id: uid('owner'),
			sandbox_id: createSandboxId(),
			compute_resources: { gpu: 'ANY' },
		};
		const first = await sessions.createSession(input);
		const target = {
			...input,
			project_id: createProjectId(),
			user_id: uid('other'),
			notebook_id: createNotebookId(),
		};
		await expect(sessions.assertInitiatorCapacity(target, limits)).rejects.toMatchObject({
			status: 429,
		});
		await sessions.assertInitiatorCapacity(input, limits);
		await sessions.assertInitiatorCapacity({ ...target, initiator_id: uid('second') }, limits);
		const cpu = { ...target, compute_resources: undefined };
		await sessions.assertInitiatorCapacity(cpu, limits);
		await sessions.createSession({ ...cpu, mode: 'app', sandbox_id: createSandboxId() });
		await expect(
			sessions.assertInitiatorCapacity({ ...cpu, notebook_id: createNotebookId() }, limits),
		).rejects.toMatchObject({ status: 429 });
		await sessions.markSandboxReclaimed(
			projectId,
			first.session_id,
			new Date().toISOString(),
			input.sandbox_id,
		);
		await sessions.assertInitiatorCapacity({ ...target, notebook_id: createNotebookId() }, limits);
	});

	const anonymousApp = {
		project_id: projectId,
		notebook_id: notebookId,
		user_id: uid('owner'),
		initiator_id: ACTOR,
		mode: 'app',
		anonymous_app: true,
	} as const;

	it('holds anonymous GPU capacity across projects until confirmed reclamation', async () => {
		const limits = { maxNotebooks: 2, maxGpuNotebooks: 1 };
		const input = {
			...anonymousApp,
			initiatorLimits: limits,
			sandbox_id: createSandboxId(),
			compute_resources: { gpu: 'ANY' },
		};
		const app = await sessions.createSession(input);
		await sessions.markTerminated(projectId, app.session_id);
		const replica = new SessionService(bucket);
		const target = { ...input, project_id: createProjectId(), user_id: uid('other') };
		await replica.assertInitiatorCapacity(input, limits);
		await replica.assertInitiatorCapacity({ ...target, anonymous_app: undefined }, limits);
		await replica.assertInitiatorCapacity({ ...target, initiator_id: uid('second') }, limits);
		await expect(replica.assertInitiatorCapacity(target, limits)).rejects.toMatchObject({
			status: 429,
			limit: 'gpu',
		});
		await sessions.markSandboxReclaimed(
			projectId,
			app.session_id,
			new Date().toISOString(),
			input.sandbox_id,
		);
		await replica.assertInitiatorCapacity(target, limits);
	});

	it('keeps a shared anonymous slot until the last sandbox is reclaimed', async () => {
		const limits = { maxNotebooks: 1, maxGpuNotebooks: 1 };
		const app = { ...anonymousApp, initiatorLimits: limits };
		const first = await sessions.createSession({ ...app, sandbox_id: createSandboxId() });
		const second = await sessions.createSession({ ...app, sandbox_id: createSandboxId() });
		const target = { ...app, notebook_id: createNotebookId() };
		await sessions.assertInitiatorCapacity(target, { ...limits, maxNotebooks: 2 });
		const at = new Date().toISOString();
		await sessions.markSandboxReclaimed(projectId, first.session_id, at, first.sandbox_id);
		await sessions.markSandboxReclaimed(projectId, second.session_id, at, first.sandbox_id);
		await expect(sessions.assertInitiatorCapacity(target, limits)).rejects.toMatchObject({
			status: 429,
			limit: 'initiator',
		});
		await sessions.markSandboxReclaimed(projectId, second.session_id, at, second.sandbox_id);
		await sessions.assertInitiatorCapacity(target, limits);
	});

	it.each([
		{ maxNotebooks: 1, maxGpuNotebooks: 2 },
		{ maxNotebooks: 2, maxGpuNotebooks: 1 },
	])(
		'does not let racing app and editor starts share an unreserved slot with %o',
		async (limits) => {
			const input = {
				initiator_id: ACTOR,
				project_id: projectId,
				notebook_id: notebookId,
				user_id: uid('owner'),
				compute_resources: { gpu: 'ANY' },
			};
			await sessions.createSession({ ...input, sandbox_id: createSandboxId() });
			const target = { ...input, notebook_id: createNotebookId() };
			// Without metadata transactions each replica publishes its starting record before checking.
			const other = new SessionService(bucket);
			const [app, editor] = await Promise.all([
				sessions.createSession({ ...target, mode: 'app', sandbox_id: createSandboxId() }),
				other.createSession({ ...target, mode: 'edit', sandbox_id: createSandboxId() }),
			]);
			await expect(sessions.assertInitiatorCapacity(app, limits)).rejects.toMatchObject({
				status: 429,
			});
			await expect(other.assertInitiatorCapacity(editor, limits)).rejects.toMatchObject({
				status: 429,
			});
		},
	);

	it('uses the creation ETag for promotion and the request snapshot for a fresh heartbeat', async () => {
		const created = await sessions.createSessionWithEtag({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
		});
		const get = vi.spyOn(bucket, 'get');
		await sessions.setRunning(
			projectId,
			created.value.session_id,
			'https://kernel.test',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			created,
			'provider-reference',
		);
		expect(get).not.toHaveBeenCalled();
		const known = await sessions.getSessionWithEtag(projectId, created.value.session_id);
		expect(known.value.reconnect_reference).toBe('provider-reference');
		const put = vi.spyOn(bucket, 'put');
		expect(await sessions.heartbeat(projectId, created.value.session_id, known)).toEqual(
			known.value,
		);
		expect(get).toHaveBeenCalledOnce();
		expect(put).not.toHaveBeenCalled();
	});

	it.each([0, 4097])(
		'rejects a %i-character reference without changing storage',
		async (length) => {
			const created = await sessions.createSessionWithEtag({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
			});
			const put = vi.spyOn(bucket, 'put');
			await expect(
				sessions.setRunning(
					projectId,
					created.value.session_id,
					'https://kernel.test',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					created,
					'x'.repeat(length),
				),
			).rejects.toThrow();
			expect(put).not.toHaveBeenCalled();
			expect(await sessions.getSessionWithEtag(projectId, created.value.session_id)).toEqual(
				created,
			);
		},
	);

	it('preserves concurrent metadata when saving a maximum-length reference after a CAS conflict', async () => {
		const created = await sessions.createSessionWithEtag({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
		});
		const sid = created.value.session_id;
		const checkedAt = new Date().toISOString();
		await sessions.markConnections(projectId, sid, 2, checkedAt);
		const reference = 'x'.repeat(4096);
		await sessions.setRunning(
			projectId,
			sid,
			'https://kernel.test',
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			created,
			reference,
		);
		expect(await sessions.getSession(projectId, sid)).toMatchObject({
			status: 'running',
			reconnect_reference: reference,
			active_connections: 2,
			connections_checked_at: checkedAt,
		});
		await sessions.setRunning(projectId, sid, 'https://kernel.test');
		await sessions.beginTerminating(projectId, sid);
		await sessions.markTerminated(projectId, sid);
		expect(await sessions.getSession(projectId, sid)).toMatchObject({
			status: 'terminated',
			reconnect_reference: reference,
		});
	});

	it.each(['terminating', 'terminated', 'failed'] as const)(
		'does not promote a %s session using its stale creation snapshot',
		async (status) => {
			const known = await sessions.createSessionWithEtag({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
			});
			const sid = known.value.session_id;
			if (status === 'failed') await sessions.markFailed(projectId, sid);
			else await sessions.beginTerminating(projectId, sid);
			if (status === 'terminated') await sessions.markTerminated(projectId, sid);
			const result = await sessions.setRunning(
				projectId,
				sid,
				'https://late.test',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				known,
				'late-reference',
			);
			expect(result.status).toBe(status);
			expect(result.sandbox_url).toBeUndefined();
			expect(result.reconnect_reference).toBeUndefined();
			expect((await sessions.getSession(projectId, sid)).status).toBe(status);
		},
	);

	it('gives only one stop caller teardown ownership when both use the same snapshot', async () => {
		const known = await sessions.createSessionWithEtag({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
		});
		const results = await Promise.all(
			Array.from({ length: 2 }, () =>
				sessions.beginTerminating(projectId, known.value.session_id, undefined, known),
			),
		);
		expect(results.filter((result) => result.transitioned)).toHaveLength(1);
		expect(results.map((result) => result.session.status)).toEqual(['terminating', 'terminating']);
	});

	it('does not resurrect a stopped session with a stale heartbeat snapshot', async () => {
		const created = await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: ACTOR,
		});
		await sessions.setRunning(projectId, created.session_id, 'https://kernel.test');
		const known = await sessions.getSessionWithEtag(projectId, created.session_id);
		await sessions.beginTerminating(projectId, created.session_id);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(Date.now() + 61_000);
		try {
			expect((await sessions.heartbeat(projectId, created.session_id, known)).status).toBe(
				'terminating',
			);
		} finally {
			restoreClock();
		}
	});

	describe('replaceStartingSandbox', () => {
		it('clears old reclamation and fences delayed cleanup against the replacement ID', async () => {
			const oldId = createSandboxId();
			const replacement = createSandboxId();
			const session = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
				sandbox_id: oldId,
			});
			await sessions.markSandboxReclaimed(projectId, session.session_id, new Date().toISOString());
			await sessions.replaceStartingSandbox(projectId, session.session_id, oldId, replacement);
			const result = await sessions.markSandboxReclaimed(
				projectId,
				session.session_id,
				new Date().toISOString(),
				oldId,
			);
			expect(result.sandbox_id).toBe(replacement);
			expect(result.sandbox_reclaimed_at).toBeUndefined();
		});

		it.each(['changed sandbox', 'running', 'failed'])(
			'rejects replacement of %s',
			async (reason) => {
				const oldId = createSandboxId();
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
					sandbox_id: oldId,
				});
				if (reason === 'running')
					await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');
				if (reason === 'failed')
					await sessions.markFailed(projectId, session.session_id, {
						code: 'FAILED',
						message: 'failed',
					});
				await expect(
					sessions.replaceStartingSandbox(
						projectId,
						session.session_id,
						reason === 'changed sandbox' ? createSandboxId() : oldId,
						createSandboxId(),
					),
				).rejects.toThrow('starting session sandbox changed');
				expect((await sessions.getSession(projectId, session.session_id)).sandbox_id).toBe(oldId);
			},
		);
	});

	describe('inspectSessions', () => {
		it('returns canonical session records without marking them incomplete', async () => {
			const session = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
			});

			expect(await sessions.inspectSessions()).toEqual({ sessions: [session], incomplete: false });
		});

		it.each(['project', 'session', 'flat', 'nested', 'extension'] as const)(
			'skips a valid payload with a noncanonical %s key and preserves good records',
			async (mismatch) => {
				const create = () =>
					sessions.createSession({
						project_id: projectId,
						notebook_id: notebookId,
						user_id: ACTOR,
					});
				const good = await create();
				const misplaced = await create();
				const canonicalKey = paths.session(projectId, misplaced.session_id);
				const keys = {
					project: paths.session(createProjectId(), misplaced.session_id),
					session: paths.session(projectId, createSessionId()),
					flat: `${paths.sessionsPrefix}${misplaced.session_id}.json`,
					nested: `${paths.sessionsForProject(projectId)}nested/${misplaced.session_id}.json`,
					extension: `${canonicalKey}.backup`,
				};
				await bucket.delete(canonicalKey);
				await bucket.put(keys[mismatch], JSON.stringify(misplaced));
				const put = vi.spyOn(bucket, 'put');
				const remove = vi.spyOn(bucket, 'delete');

				expect(await sessions.inspectSessions()).toEqual({ sessions: [good], incomplete: true });
				expect(put).not.toHaveBeenCalled();
				expect(remove).not.toHaveBeenCalled();
			},
		);
	});

	describe('assertReadyForMove', () => {
		it.each(['none', 'live', 'reclaimed'] as const)(
			'checks an expired session with a %s sandbox',
			async (sandbox) => {
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
					...(sandbox === 'none' ? {} : { sandbox_id: SandboxId.create() }),
				});
				const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
				try {
					await sessions.expireStale();
				} finally {
					clock.mockRestore();
				}
				if (sandbox === 'reclaimed')
					await sessions.markSandboxReclaimed(
						projectId,
						session.session_id,
						new Date().toISOString(),
					);
				const check = sessions.assertReadyForMove(projectId, new Set([notebookId]));
				if (sandbox === 'live') await expect(check).rejects.toThrow(ConflictError);
				else await expect(check).resolves.toBeUndefined();
			},
		);

		it('reads retained session records with bounded concurrency', async () => {
			for (let i = 0; i < BUCKET_SCAN_CONCURRENCY + 1; i++) {
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
				});
				await sessions.markFailed(projectId, session.session_id);
			}
			const get = bucket.get.bind(bucket);
			let reading = 0;
			let peak = 0;
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (!key.startsWith(paths.sessionsForProject(projectId))) return get(key);
				reading++;
				peak = Math.max(peak, reading);
				try {
					await Promise.resolve();
					return await get(key);
				} finally {
					reading--;
				}
			});
			await new SessionService(bucket).assertReadyForMove(projectId, new Set([notebookId]));
			expect(peak).toBeGreaterThan(1);
			expect(peak).toBeLessThanOrEqual(BUCKET_SCAN_CONCURRENCY);
		});

		it('rejects corrupt session records during the bounded project scan', async () => {
			await bucket.put(paths.session(projectId, createSessionId()), '{"broken": true}');
			await expect(sessions.assertReadyForMove(projectId, new Set([notebookId]))).rejects.toThrow(
				StoredObjectError,
			);
		});
	});

	describe('listEditorsBlockingSourceUpdate', () => {
		const states = [
			'starting',
			'running',
			'terminating',
			'failed',
			'terminated',
			'expired',
		] as const;
		const sandboxes = ['none', 'live', 'reclaimed'] as const;
		it.each(states.flatMap((status) => sandboxes.map((sandbox) => ({ status, sandbox }))))(
			'checks a $status editor with a $sandbox sandbox',
			async ({ status, sandbox }) => {
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
					...(sandbox === 'none' ? {} : { sandbox_id: SandboxId.create() }),
				});
				if (status === 'running')
					await sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
				if (status === 'terminating' || status === 'terminated')
					await sessions.beginTerminating(projectId, session.session_id);
				if (status === 'terminated') await sessions.markTerminated(projectId, session.session_id);
				if (status === 'failed') await sessions.markFailed(projectId, session.session_id);
				if (status === 'expired') {
					const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
					try {
						await sessions.expireStale();
					} finally {
						clock.mockRestore();
					}
				}
				if (sandbox === 'reclaimed')
					await sessions.markSandboxReclaimed(
						projectId,
						session.session_id,
						new Date().toISOString(),
					);
				expect((await sessions.getSession(projectId, session.session_id)).status).toBe(status);
				const blocks =
					['starting', 'running', 'terminating'].includes(status) || sandbox === 'live';
				expect(
					(await sessions.listEditorsBlockingSourceUpdate(projectId, notebookId)).map(
						(s) => s.session_id,
					),
				).toEqual(blocks ? [session.session_id] : []);
			},
		);

		it.each(['{invalid json', JSON.stringify({ status: 'unknown' })])(
			'fails closed on malformed safety-scan records: %s',
			async (record) => {
				await bucket.put(`${paths.sessionsForProject(projectId)}corrupt.json`, record);
				await expect(
					sessions.listEditorsBlockingSourceUpdate(projectId, notebookId),
				).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
				expect(await sessions.listActiveByProject(projectId)).toEqual([]);
				expect(
					await sessions.listEditorsBlockingSourceUpdate(createProjectId(), notebookId),
				).toEqual([]);
			},
		);

		it('includes every persistent editor and excludes other notebooks and discard-only sessions', async () => {
			const create = (input: Partial<Parameters<SessionService['createSession']>[0]> = {}) =>
				sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
					...input,
				});
			const first = await create();
			const second = await create({ user_id: uid('other-editor') });
			await create({ notebook_id: createNotebookId() });
			await create({ project_id: createProjectId() });
			await create({ mode: 'app', sandbox_id: SandboxId.create() });
			await create({ mode: 'edit', ephemeral: true, sandbox_id: SandboxId.create() });
			expect(
				(await sessions.listEditorsBlockingSourceUpdate(projectId, notebookId))
					.map((s) => s.session_id)
					.sort(),
			).toEqual([first.session_id, second.session_id].sort());
		});
	});

	describe('createSession', () => {
		it('creates a session with starting status', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			expect(session.status).toBe('starting');
			expect(session.notebook_id).toBe(notebookId);
			expect(session.project_id).toBe(projectId);
			expect(session.session_id).toMatch(/^sess-/);
			expect(session.kernel_auth_token).toBeUndefined();
		});

		it('persists an interactive kernel token', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
				kernel_auth_token: TEST_KERNEL_AUTH_TOKEN,
			});

			expect(session.kernel_auth_token).toBe(TEST_KERNEL_AUTH_TOKEN);
			expect((await sessions.getSession(projectId, session.session_id)).kernel_auth_token).toBe(
				TEST_KERNEL_AUTH_TOKEN,
			);
		});

		it.each(['', 'not-a-kernel-token'])(
			'rejects an invalid kernel token before persisting the session: %j',
			async (kernelAuthToken) => {
				await expect(
					sessions.createSession({
						notebook_id: notebookId,
						project_id: projectId,
						user_id: ACTOR,
						kernel_auth_token: kernelAuthToken,
					}),
				).rejects.toThrow('Invalid kernel authentication token');
				expect(await sessions.listSessions(notebookId)).toEqual([]);
			},
		);

		it('rejects a source version at or before the prune cutoff', async () => {
			const sourceVersion = createVersionId();
			await sessions.advanceVersionPruneCutoff(projectId, notebookId, sourceVersion);

			await expect(
				sessions.createSession({
					notebook_id: notebookId,
					project_id: projectId,
					user_id: ACTOR,
					source_version_id: sourceVersion,
				}),
			).rejects.toThrow(ConflictError);

			const [rejected] = await sessions.listSessions(notebookId);
			expect(rejected).toMatchObject({
				status: 'failed',
				error: { code: 'SOURCE_VERSION_PRUNED' },
			});
		});

		it('allows a source version newer than the prune cutoff', async () => {
			const cutoff = createVersionId();
			const sourceVersion = createVersionId();
			await sessions.advanceVersionPruneCutoff(projectId, notebookId, cutoff);

			await expect(
				sessions.createSession({
					notebook_id: notebookId,
					project_id: projectId,
					user_id: ACTOR,
					source_version_id: sourceVersion,
				}),
			).resolves.toMatchObject({ status: 'starting', source_version_id: sourceVersion });
		});

		it('fails closed when the prune cutoff record is corrupt', async () => {
			await bucket.put(paths.versionPruneCutoff(projectId, notebookId), '{not-json');

			await expect(
				sessions.createSession({
					notebook_id: notebookId,
					project_id: projectId,
					user_id: ACTOR,
					source_version_id: createVersionId(),
				}),
			).rejects.toThrow();

			const [rejected] = await sessions.listSessions(notebookId);
			expect(rejected).toMatchObject({
				status: 'failed',
				error: { code: 'SOURCE_VERSION_CHECK_FAILED' },
			});
		});
	});

	describe('advanceVersionPruneCutoff', () => {
		it('only advances the cutoff', async () => {
			const older = createVersionId();
			const newer = createVersionId();

			await sessions.advanceVersionPruneCutoff(projectId, notebookId, newer);
			await sessions.advanceVersionPruneCutoff(projectId, notebookId, older);

			expect(
				await (await bucket.get(paths.versionPruneCutoff(projectId, notebookId)))!.json(),
			).toEqual({ cutoff_version_id: newer });
		});

		it('does not regress after losing a CAS race to a newer cutoff', async () => {
			const older = createVersionId();
			const requested = createVersionId();
			const winner = createVersionId();
			await sessions.advanceVersionPruneCutoff(projectId, notebookId, older);

			const key = paths.versionPruneCutoff(projectId, notebookId);
			const originalPut = bucket.put.bind(bucket);
			let raced = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (putKey, value, options) => {
				if (!raced && putKey === key && options?.onlyIfEtagMatches) {
					raced = true;
					await originalPut(key, JSON.stringify({ cutoff_version_id: winner }), options);
				}
				return originalPut(putKey, value, options);
			});

			await sessions.advanceVersionPruneCutoff(projectId, notebookId, requested);

			expect(await (await bucket.get(key))!.json()).toEqual({ cutoff_version_id: winner });
		});
	});

	describe('getSession', () => {
		it('returns a previously created session', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			const loaded = await sessions.getSession(projectId, created.session_id);
			expect(loaded.session_id).toBe(created.session_id);
			expect(loaded.notebook_id).toBe(notebookId);
			expect(loaded.project_id).toBe(projectId);
			expect(loaded.user_id).toBe(ACTOR);
		});

		it('throws NotFoundError for a missing session', async () => {
			await expectNotFound(() =>
				sessions.getSession(projectId, 'sess_01HXY00000000000000000000' as SessionId),
			);
		});
	});

	describe('heartbeat', () => {
		const createRunningSession = async (service = sessions, authorizationExpiresAt?: string) => {
			const created = await service.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
				authorization_expires_at: authorizationExpiresAt,
			});
			return service.setRunning(projectId, created.session_id, 'https://sandbox.example');
		};

		it('does not promote a starting session', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			const putSpy = vi.spyOn(bucket, 'put');
			const result = await sessions.heartbeat(projectId, created.session_id);

			expect(result.status).toBe('starting');
			expect(result.last_heartbeat).toBe(created.last_heartbeat);
			expect(putSpy).not.toHaveBeenCalled();
			putSpy.mockRestore();

			const running = await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
			);
			expect(running.status).toBe('running');
		});

		it('throws NotFoundError for missing session', async () => {
			await expectNotFound(() =>
				sessions.heartbeat(projectId, 'sess_01HXY00000000000000000000' as SessionId),
			);
		});

		it('coalesces heartbeat writes within the persist interval', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');

			const putSpy = vi.spyOn(bucket, 'put');

			await sessions.heartbeat(projectId, created.session_id);
			expect(putSpy).not.toHaveBeenCalled();

			advanceTime(61 * 1000);
			await sessions.heartbeat(projectId, created.session_id);
			expect(putSpy).toHaveBeenCalledOnce();
			restoreClock();

			putSpy.mockRestore();
		});

		it.each([10_000, 59_999, 60_000, 61_000])(
			'checks the current session and coalesces writes at age %i ms',
			async (ageMs) => {
				const recording = new RecordingBucket(bucket);
				const service = new SessionService(recording);
				const known = await createRunningSession(service);
				recording.calls.get.length = 0;
				recording.calls.put.length = 0;
				advanceTime(ageMs);
				vi.setSystemTime(Date.parse(known.last_heartbeat) + ageMs);
				try {
					const result = await service.heartbeat(projectId, known.session_id);
					expect(recording.calls.get).toEqual([paths.session(projectId, known.session_id)]);
					if (ageMs < 60_000) {
						expect(result).toEqual(known);
						expect(recording.calls.put).toEqual([]);
					} else {
						expect(recording.calls.put.map(({ key }) => key)).toEqual([
							paths.session(projectId, known.session_id),
						]);
						expect(Date.parse(result.last_heartbeat)).toBeGreaterThan(
							Date.parse(known.last_heartbeat),
						);
					}
				} finally {
					restoreClock();
				}
			},
		);

		it.each(['starting', 'terminated', 'authorization-expired'] as const)(
			'reads the current %s session without writing',
			async (state) => {
				const created = await sessions.createSession({
					notebook_id: notebookId,
					project_id: projectId,
					user_id: ACTOR,
					authorization_expires_at:
						state === 'authorization-expired' ? new Date(Date.now() - 1).toISOString() : undefined,
				});
				const known =
					state === 'starting'
						? created
						: state === 'terminated'
							? await sessions.terminate(projectId, created.session_id)
							: await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');
				const get = vi.spyOn(bucket, 'get');
				const put = vi.spyOn(bucket, 'put');
				const result = await sessions.heartbeat(projectId, created.session_id);
				expect(get.mock.calls).toEqual([[paths.session(projectId, created.session_id)]]);
				expect(put).not.toHaveBeenCalled();
				expect(result).toEqual(known);
			},
		);

		it.each([
			[10_000, 'terminated'],
			[10_000, 'deleted'],
			[61_000, 'terminated'],
			[61_000, 'deleted'],
		] as const)('checks a heartbeat aged %i ms after the session was %s', async (ageMs, state) => {
			const known = await createRunningSession();
			if (state === 'terminated') await sessions.terminate(projectId, known.session_id);
			else await bucket.delete(paths.session(projectId, known.session_id));
			advanceTime(ageMs);
			try {
				const put = vi.spyOn(bucket, 'put');
				if (state === 'terminated') {
					expect(await sessions.heartbeat(projectId, known.session_id)).toMatchObject({
						status: 'terminated',
					});
				} else {
					await expectNotFound(() => sessions.heartbeat(projectId, known.session_id));
				}
				expect(put).not.toHaveBeenCalled();
			} finally {
				restoreClock();
			}
		});

		it.each([
			[10_000, 'terminating'],
			[10_000, 'terminated'],
			[10_000, 'deleted'],
			[61_000, 'terminating'],
			[61_000, 'terminated'],
			[61_000, 'deleted'],
		] as const)('only revalidates a due heartbeat aged %i ms after %s', async (ageMs, state) => {
			const running = await createRunningSession();
			const known = await sessions.getSessionWithEtag(projectId, running.session_id);
			if (state === 'terminating') await sessions.beginTerminating(projectId, running.session_id);
			else if (state === 'terminated') await sessions.terminate(projectId, running.session_id);
			else await bucket.delete(paths.session(projectId, running.session_id));
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(Date.parse(running.last_heartbeat) + ageMs);
			try {
				if (ageMs < 60_000) {
					expect(await sessions.heartbeat(projectId, running.session_id, known)).toBe(known.value);
				} else if (state === 'deleted') {
					await expectNotFound(() => sessions.heartbeat(projectId, running.session_id, known));
				} else {
					expect(await sessions.heartbeat(projectId, running.session_id, known)).toMatchObject({
						status: state,
						last_heartbeat: running.last_heartbeat,
					});
				}
			} finally {
				restoreClock();
			}
		});

		it.each([59_999, 60_000])('uses the request read for a heartbeat aged %i ms', async (ageMs) => {
			const running = await createRunningSession();
			const known = await sessions.getSessionWithEtag(projectId, running.session_id);
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(Date.parse(running.last_heartbeat) + ageMs);
			try {
				const get = vi.spyOn(bucket, 'get');
				const put = vi.spyOn(bucket, 'put');
				const result = await sessions.heartbeat(projectId, running.session_id, known);
				expect(get).not.toHaveBeenCalled();
				expect(put).toHaveBeenCalledTimes(ageMs < 60_000 ? 0 : 1);
				expect(result.last_heartbeat).toBe(
					ageMs < 60_000 ? running.last_heartbeat : new Date().toISOString(),
				);
			} finally {
				restoreClock();
			}
		});

		it('does not renew a known session at its exact authorization deadline', async () => {
			const deadline = Date.now() + 61_000;
			const running = await createRunningSession(sessions, new Date(deadline).toISOString());
			const known = await sessions.getSessionWithEtag(projectId, running.session_id);
			await sessions.terminate(projectId, running.session_id);
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(deadline);
			try {
				const put = vi.spyOn(bucket, 'put');
				expect(await sessions.heartbeat(projectId, running.session_id, known)).toMatchObject({
					status: 'running',
				});
				expect(put).not.toHaveBeenCalled();
			} finally {
				restoreClock();
			}
		});

		it('does not issue a second read for a coalesced heartbeat', async () => {
			const running = await createRunningSession();
			const known = await sessions.getSessionWithEtag(projectId, running.session_id);
			const error = new Error('session store unavailable');
			vi.spyOn(bucket, 'get').mockRejectedValueOnce(error);
			const put = vi.spyOn(bucket, 'put');
			expect(await sessions.heartbeat(projectId, running.session_id, known)).toBe(known.value);
			expect(put).not.toHaveBeenCalled();
		});

		it('observes termination at the exact authorization deadline', async () => {
			const deadline = Date.now() + 30_000;
			const known = await createRunningSession(sessions, new Date(deadline).toISOString());
			await sessions.terminate(projectId, known.session_id);
			advanceTime(30_000);
			try {
				vi.setSystemTime(deadline);
				const put = vi.spyOn(bucket, 'put');
				expect(await sessions.heartbeat(projectId, known.session_id)).toMatchObject({
					status: 'terminated',
				});
				expect(put).not.toHaveBeenCalled();
			} finally {
				restoreClock();
			}
		});

		it('does not refresh a running session after authorization expires', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
				authorization_expires_at: new Date(Date.now() + 30_000).toISOString(),
			});
			const running = await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
			);
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(Date.now() + 61_000);
			try {
				const result = await sessions.heartbeat(projectId, created.session_id);
				expect(result.last_heartbeat).toBe(running.last_heartbeat);
			} finally {
				restoreClock();
			}
		});

		it('does not revive a terminated session (stays terminated, no write)', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, created.session_id);

			const putSpy = vi.spyOn(bucket, 'put');
			const result = await sessions.heartbeat(projectId, created.session_id);

			expect(result.status).toBe('terminated');
			expect(putSpy).not.toHaveBeenCalled();

			const stored = await sessions.getSession(projectId, created.session_id);
			expect(stored.status).toBe('terminated');

			putSpy.mockRestore();
		});

		it('does not revive an expired session (stays expired, no write)', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');
			advanceTime(6 * 60 * 1000);
			expect(await sessions.expireStale()).toBe(1);
			restoreClock();

			const putSpy = vi.spyOn(bucket, 'put');
			const result = await sessions.heartbeat(projectId, session.session_id);

			expect(result.status).toBe('expired');
			expect(putSpy).not.toHaveBeenCalled();

			const stored = await sessions.getSession(projectId, session.session_id);
			expect(stored.status).toBe('expired');

			putSpy.mockRestore();
		});
	});

	describe('releaseEditorFor', () => {
		it('logs an operational error when the release fails for a non-CAS reason', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.claimEditor(projectId, notebookId, created.session_id, 'shared');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const put = vi.spyOn(bucket, 'put').mockRejectedValue(new Error('bucket down'));

			await expect(sessions.releaseEditorFor(created)).resolves.toBeUndefined();

			const line = log.mock.calls.find((call) =>
				String(call[0]).includes('editor_claim_release_failed'),
			)?.[0] as string;
			expect(line).toContain('session.editor_claim.release');
			expect(line).toContain(created.session_id);
			put.mockRestore();
			log.mockRestore();
		});

		it('stays silent when the release loses the CAS race', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.claimEditor(projectId, notebookId, created.session_id, 'shared');
			const log = vi.spyOn(console, 'error').mockImplementation(() => {});
			const put = vi
				.spyOn(bucket, 'put')
				.mockRejectedValue(new PreconditionFailedError('etag mismatch'));

			await expect(sessions.releaseEditorFor(created)).resolves.toBeUndefined();

			expect(log).not.toHaveBeenCalled();
			put.mockRestore();
			log.mockRestore();
		});
	});

	describe('rolling-deploy forward preservation', () => {
		it('a CAS rewrite keeps fields this replica does not know (e.g. the integrations pin)', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');
			const key = paths.session(projectId, session.session_id);
			const raw = await (
				await bucket.get(key)
			)
				?.json()
				.then(z.record(z.string(), z.unknown()).parse);
			const pin = [{ id: 'intg-0000000000000000', name: 'prod', kind: 'postgres', version: 3 }];
			const futureSurface = {
				status: 'starting',
				attempt_id: 'attempt-newer',
				attempt_started_at: new Date().toISOString(),
				future_routing_field: 'from-a-newer-replica',
			};
			await bucket.put(
				key,
				JSON.stringify({
					...raw,
					integrations: pin,
					future_field: 'from-a-newer-replica',
					surfaces: {
						...(raw?.surfaces as Record<string, unknown> | undefined),
						vscode: futureSurface,
					},
				}),
			);

			advanceTime(61 * 1000);
			await sessions.heartbeat(projectId, session.session_id);
			restoreClock();

			const rewritten = await (
				await bucket.get(key)
			)
				?.json()
				.then(z.record(z.string(), z.unknown()).parse);
			const rewrittenSurfaces = rewritten?.surfaces as Record<string, unknown> | undefined;
			expect(rewritten?.status).toBe('running');
			expect(rewritten?.integrations).toEqual(pin);
			expect(rewritten?.future_field).toBe('from-a-newer-replica');
			expect(rewrittenSurfaces?.vscode).toEqual(futureSurface);
		});
	});

	describe('setRunning', () => {
		it('does not replace an existing integration audit pin on a retry', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const original = [
				{ id: 'intg-0000000000000001' as never, name: 'prod', kind: 'postgres', version: 1 },
			];
			const replacement = [
				{ id: 'intg-0000000000000002' as never, name: 'prod', kind: 'postgres', version: 2 },
			];

			await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
				undefined,
				undefined,
				undefined,
				original,
			);
			const retried = await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
				undefined,
				undefined,
				undefined,
				replacement,
			);

			expect(retried.integrations).toEqual(original);
		});

		it('does not revive a terminated session (stays terminated, no write)', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, created.session_id);

			const putSpy = vi.spyOn(bucket, 'put');
			const result = await sessions.setRunning(
				projectId,
				created.session_id,
				'http://kernel',
				false,
			);

			expect(result.status).toBe('terminated');
			expect(putSpy).not.toHaveBeenCalled();

			// Confirm the stored record is also unchanged
			const stored = await sessions.getSession(projectId, created.session_id);
			expect(stored.status).toBe('terminated');

			putSpy.mockRestore();
		});

		it('does not revive an expired session (stays expired, no write)', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');
			advanceTime(6 * 60 * 1000);
			expect(await sessions.expireStale()).toBe(1);
			restoreClock();

			const putSpy = vi.spyOn(bucket, 'put');
			const result = await sessions.setRunning(
				projectId,
				session.session_id,
				'http://kernel',
				false,
			);

			expect(result.status).toBe('expired');
			expect(putSpy).not.toHaveBeenCalled();

			const stored = await sessions.getSession(projectId, session.session_id);
			expect(stored.status).toBe('expired');

			putSpy.mockRestore();
		});

		it('stamps expires_at when provided', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const deadline = new Date(Date.now() + 60_000).toISOString();

			const result = await sessions.setRunning(
				projectId,
				created.session_id,
				'http://kernel',
				false,
				undefined,
				deadline,
			);

			expect(result.status).toBe('running');
			expect(result.expires_at).toBe(deadline);
		});

		it('preserves the authorization deadline independently of the extendable lifetime', async () => {
			const authorizationDeadline = new Date(Date.now() + 30_000).toISOString();
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
				authorization_expires_at: authorizationDeadline,
			});
			const lifetimeDeadline = new Date(Date.now() + 60_000).toISOString();

			const running = await sessions.setRunning(
				projectId,
				created.session_id,
				'http://kernel',
				false,
				undefined,
				lifetimeDeadline,
			);
			const extended = await sessions.extendExpiry(
				projectId,
				created.session_id,
				new Date(Date.now() + 120_000).toISOString(),
			);

			expect(running.authorization_expires_at).toBe(authorizationDeadline);
			expect(extended.authorization_expires_at).toBe(authorizationDeadline);
			expect(extended.expires_at).not.toBe(lifetimeDeadline);
		});
	});

	describe('lifecycle mutators', () => {
		it('extendExpiry slides the deadline on a live session', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const later = new Date(Date.now() + 120_000).toISOString();

			const updated = await sessions.extendExpiry(projectId, created.session_id, later);
			expect(updated.expires_at).toBe(later);
		});

		it('extendExpiry does not touch a terminated session', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, created.session_id);

			const result = await sessions.extendExpiry(
				projectId,
				created.session_id,
				new Date().toISOString(),
			);
			expect(result.status).toBe('terminated');
			expect(result.expires_at).toBeUndefined();
		});

		it('tightens authorization to the earliest credential deadline', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const later = new Date(Date.now() + 120_000).toISOString();
			const earlier = new Date(Date.now() + 60_000).toISOString();

			const first = await sessions.tightenAuthorizationDeadline(
				projectId,
				created.session_id,
				later,
			);
			const tightened = await sessions.tightenAuthorizationDeadline(
				projectId,
				created.session_id,
				earlier,
			);
			const unchanged = await sessions.tightenAuthorizationDeadline(
				projectId,
				created.session_id,
				later,
			);

			expect(first.authorization_expires_at).toBe(later);
			expect(tightened.authorization_expires_at).toBe(earlier);
			expect(unchanged.authorization_expires_at).toBe(earlier);
		});

		it('keeps the earliest deadline across concurrent reuse requests', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const deadlines = [30_000, 90_000, 60_000].map((offset) =>
				new Date(Date.now() + offset).toISOString(),
			);

			await Promise.all(
				deadlines.map((deadline) =>
					sessions.tightenAuthorizationDeadline(projectId, created.session_id, deadline),
				),
			);

			expect(
				(await sessions.getSession(projectId, created.session_id)).authorization_expires_at,
			).toBe(deadlines[0]);
		});

		it('markSnapshotted records the save time, including on an expired record', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');
			advanceTime(6 * 60 * 1000);
			expect(await sessions.expireStale()).toBe(1);
			restoreClock();

			const at = new Date().toISOString();
			const updated = await sessions.markSnapshotted(projectId, created.session_id, at);
			expect(updated.last_snapshot_at).toBe(at);
			expect(updated.status).toBe('expired'); // bookkeeping never touches status
		});

		it('markSandboxReclaimed records the reclaim time', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const at = new Date().toISOString();

			const updated = await sessions.markSandboxReclaimed(projectId, created.session_id, at);
			expect(updated.sandbox_reclaimed_at).toBe(at);
		});
	});

	describe('terminate', () => {
		it('sets status to terminated', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			const terminated = await sessions.terminate(projectId, created.session_id);
			expect(terminated.status).toBe('terminated');
		});

		it('throws NotFoundError for missing session', async () => {
			await expectNotFound(() =>
				sessions.terminate(projectId, 'sess_01HXY00000000000000000000' as SessionId),
			);
		});
	});

	it.each(['running', 'terminating'] as const)(
		'acknowledges working-branch saves idempotently while %s and fences stale baselines',
		async (status) => {
			const launchVersion = createVersionId();
			const savedVersion = createVersionId();
			const created = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
				source_version_id: launchVersion,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');
			if (status === 'terminating') await sessions.beginTerminating(projectId, created.session_id);

			const acknowledged = await sessions.acknowledgeWorkingBranchSave(
				projectId,
				created.session_id,
				notebookId,
				launchVersion,
				savedVersion,
			);
			expect(acknowledged).toMatchObject({
				status,
				source_version_id: launchVersion,
				working_branch_version_id: savedVersion,
			});
			const put = vi.spyOn(bucket, 'put');
			await expect(
				sessions.acknowledgeWorkingBranchSave(
					projectId,
					created.session_id,
					notebookId,
					launchVersion,
					savedVersion,
				),
			).resolves.toEqual(acknowledged);
			await expect(
				sessions.acknowledgeWorkingBranchSave(
					projectId,
					created.session_id,
					notebookId,
					launchVersion,
					createVersionId(),
				),
			).rejects.toThrow(ConflictError);
			expect(put).not.toHaveBeenCalled();
			expect(await sessions.getSession(projectId, created.session_id)).toEqual(acknowledged);
			expect(await sessions.listProtectedVersionIds(projectId, notebookId)).toEqual(
				new Set([launchVersion, savedVersion]),
			);
		},
	);

	describe('terminating lifecycle + failure', () => {
		it('beginTerminating → markTerminated moves through the visible stopping state', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');

			const stopping = await sessions.beginTerminating(projectId, created.session_id);
			expect(stopping.session.status).toBe('terminating');
			expect(stopping.transitioned).toBe(true);

			// A second stop loses the transition race — it must not claim the teardown.
			const again = await sessions.beginTerminating(projectId, created.session_id);
			expect(again.session.status).toBe('terminating');
			expect(again.transitioned).toBe(false);

			const stopped = await sessions.markTerminated(projectId, created.session_id);
			expect(stopped.status).toBe('terminated');
		});

		it('atomically fences a secondary surface start when termination begins', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const running = await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
			);
			const starting = await sessions.beginSurfaceStart(projectId, created.session_id, 'vscode');

			const terminating = await sessions.beginTerminating(projectId, created.session_id);

			expect(terminating.session).toMatchObject({
				status: 'terminating',
				surfaces: {
					marimo: running.surfaces?.marimo,
					vscode: {
						status: 'stopping',
						attempt_id: expect.any(String),
						attempt_started_at: expect.any(String),
						cancelled_attempt_id: starting.attemptId,
					},
				},
			});
			expect(terminating.session.surfaces?.vscode?.attempt_id).not.toBe(starting.attemptId);
			await expect(
				sessions.setSurfaceStateForAttempt(
					projectId,
					created.session_id,
					'vscode',
					starting.attemptId!,
					{ status: 'ready', port: 8443 },
				),
			).resolves.toMatchObject({ transitioned: false });
		});

		it('gives only one concurrent surface stop ownership of the attempt', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');
			await sessions.setSurfaceState(projectId, created.session_id, 'vscode', {
				status: 'ready',
				port: 8443,
			});

			const attempts = await Promise.all([
				sessions.beginSurfaceStop(projectId, created.session_id, 'vscode'),
				sessions.beginSurfaceStop(projectId, created.session_id, 'vscode'),
			]);

			expect(attempts.filter((attempt) => attempt.transitioned)).toHaveLength(1);
			expect(attempts.filter((attempt) => !attempt.transitioned)).toHaveLength(1);
		});

		it('markFailed marks a live session failed, but never overrides a terminal/terminating one', async () => {
			const a = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			expect((await sessions.markFailed(projectId, a.session_id)).status).toBe('failed');
			// Sticky: a second markFailed/terminate can't change a terminal session.
			expect((await sessions.markTerminated(projectId, a.session_id)).status).toBe('failed');

			const b = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.beginTerminating(projectId, b.session_id); // → terminating
			expect((await sessions.markFailed(projectId, b.session_id)).status).toBe('terminating'); // not downgraded
		});

		it('CAS: setRunning racing a terminate cannot resurrect the session', async () => {
			// Models a stop that lands while provisioning is still resolving: the user
			// terminates, then the saga's setRunning commits. CAS must let the terminate win.
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			// Sneak a terminate in *before* setRunning's conditional write commits,
			// changing the ETag so setRunning loses the CAS race, re-reads the terminal
			// state, and no-ops instead of reviving the session.
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			const putSpy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, opts) => {
				if (!raced && opts?.onlyIfEtagMatches) {
					raced = true;
					await sessions.markTerminated(projectId, created.session_id);
				}
				return realPut(key, value, opts);
			});

			const result = await sessions.setRunning(
				projectId,
				created.session_id,
				'https://sandbox.example',
			);
			expect(result.status).toBe('terminated');
			const stored = await sessions.getSession(projectId, created.session_id);
			expect(stored.status).toBe('terminated');
			expect(stored.sandbox_url).toBeUndefined(); // the racing url write never landed

			putSpy.mockRestore();
		});
	});

	describe('listSessions (>1000 sessions, pagination)', () => {
		it('returns all sessions when count exceeds a single page (1050 sessions)', async () => {
			// Creating 1050 sessions — safely above the 1000-object page limit.
			// This validates that listSessions (and countActiveForUser, which delegates to it)
			// follows pagination cursors rather than stopping at the first page.
			const COUNT = 1050;
			for (let i = 0; i < COUNT; i++) {
				await sessions.createSession({
					notebook_id: notebookId,
					project_id: projectId,
					user_id: ACTOR,
				});
			}

			const list = await sessions.listSessions();
			expect(list).toHaveLength(COUNT);

			// countActiveForUser must also see all sessions (all are in 'starting' status).
			const count = await sessions.countActiveForUser(ACTOR);
			expect(count).toBe(COUNT);
		});
	});

	describe('listSessions', () => {
		it('returns all sessions', async () => {
			await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: projectId,
				user_id: ACTOR,
			});

			const list = await sessions.listSessions();
			expect(list).toHaveLength(2);
		});

		it('filters by notebookId', async () => {
			await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: projectId,
				user_id: ACTOR,
			});

			const list = await sessions.listSessions(notebookId);
			expect(list).toHaveLength(1);
			expect(list[0].notebook_id).toBe(notebookId);
		});

		it('returns empty list when no sessions exist', async () => {
			const list = await sessions.listSessions();
			expect(list).toEqual([]);
		});

		it('does not let one corrupt session record abort the whole scan', async () => {
			const valid = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			// A garbage record under the sessions prefix (e.g. a partial/legacy write)
			// must not blow up a deployment-wide scan — the good record should survive.
			await bucket.put(
				`${paths.sessionsForProject(projectId)}corrupt.json`,
				JSON.stringify({ session_id: 'not-a-valid-id', status: 'bogus' }),
			);

			const list = await sessions.listSessions();
			expect(list.map((s) => s.session_id)).toEqual([valid.session_id]);
		});
	});

	describe('listByProject', () => {
		it('includes terminal sessions regardless of reclamation and scans only the owning project', async () => {
			const create = (pid = projectId, nid = notebookId) =>
				sessions.createSession({
					project_id: pid,
					notebook_id: nid,
					user_id: ACTOR,
					sandbox_id: createSandboxId(),
				});
			const starting = await create();
			const terminated = await create();
			await sessions.markTerminated(projectId, terminated.session_id);
			const failed = await create();
			await sessions.markFailed(projectId, failed.session_id);
			const reclaimed = await create();
			await sessions.markTerminated(projectId, reclaimed.session_id);
			const reclaimedAt = new Date().toISOString();
			await sessions.markSandboxReclaimed(projectId, reclaimed.session_id, reclaimedAt);
			const otherNotebook = await create(projectId, createNotebookId());
			const otherProject = await create(createProjectId());
			const list = vi.spyOn(bucket, 'list');
			const get = vi.spyOn(bucket, 'get');

			expect(
				(await sessions.listByProject(projectId)).map((session) => session.session_id).sort(),
			).toEqual(
				[
					starting.session_id,
					terminated.session_id,
					failed.session_id,
					reclaimed.session_id,
					otherNotebook.session_id,
				].sort(),
			);
			const scoped = await sessions.listByProject(projectId, notebookId);
			expect(scoped.map((session) => session.session_id).sort()).toEqual(
				[
					starting.session_id,
					terminated.session_id,
					failed.session_id,
					reclaimed.session_id,
				].sort(),
			);
			expect(scoped.filter((session) => session.status !== 'starting')).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ status: 'terminated', sandbox_id: terminated.sandbox_id }),
					expect.objectContaining({ status: 'failed', sandbox_id: failed.sandbox_id }),
				]),
			);
			expect(
				scoped.find((session) => session.session_id === reclaimed.session_id)?.sandbox_reclaimed_at,
			).toBe(reclaimedAt);
			expect(
				scoped
					.filter((session) => !session.sandbox_reclaimed_at)
					.map((session) => session.session_id)
					.sort(),
			).toEqual([starting.session_id, terminated.session_id, failed.session_id].sort());
			expect(list).toHaveBeenCalled();
			expect(
				list.mock.calls.every(
					([options]) => options?.prefix === paths.sessionsForProject(projectId),
				),
			).toBe(true);
			expect(get.mock.calls.map(([key]) => key)).not.toContain(
				paths.session(otherProject.project_id, otherProject.session_id),
			);
			list.mockRestore();
			get.mockRestore();
		});
		it.each(['invalid JSON', 'invalid schema'])(
			'rejects cleanup scans containing %s',
			async (failure) => {
				const session = await sessions.createSession({
					project_id: projectId,
					notebook_id: notebookId,
					user_id: ACTOR,
				});
				await bucket.put(
					paths.session(projectId, session.session_id),
					failure === 'invalid JSON' ? '{' : JSON.stringify({ ...session, status: 'corrupt' }),
				);
				await expect(sessions.listByProject(projectId, notebookId)).rejects.toThrow(
					StoredObjectError,
				);
			},
		);

		it('rejects cleanup scans when a session cannot be read', async () => {
			const session = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
			});
			const read = bucket.get.bind(bucket);
			const unavailable = new Error('storage unavailable');
			const get = vi
				.spyOn(bucket, 'get')
				.mockImplementation((key) =>
					key === paths.session(projectId, session.session_id)
						? Promise.reject(unavailable)
						: read(key),
				);
			await expect(new SessionService(bucket).listByProject(projectId, notebookId)).rejects.toBe(
				unavailable,
			);
			get.mockRestore();
		});
	});

	describe('listActiveByProject', () => {
		it('returns only the project’s active (non-terminal) sessions', async () => {
			const otherProject = createProjectId();

			// Active in the target project: starting (as created) + running.
			const starting = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const running = await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, running.session_id, 'https://sandbox.example');

			// Terminal in the target project — must be excluded.
			const doomed = await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, doomed.session_id);

			// Active, but in a different project — must be excluded.
			await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: otherProject,
				user_id: ACTOR,
			});

			const active = await sessions.listActiveByProject(projectId);
			expect(active.map((s) => s.session_id).sort()).toEqual(
				[starting.session_id, running.session_id].sort(),
			);
			expect(active.every((s) => s.project_id === projectId)).toBe(true);
		});

		it('returns empty when the project has no active sessions', async () => {
			expect(await sessions.listActiveByProject(projectId)).toEqual([]);
		});

		it('lists only the project prefix, not the whole sessions tree', async () => {
			const otherProject = createProjectId();
			await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			// A session in another project — its object lives under a different prefix.
			await sessions.createSession({
				notebook_id: createNotebookId(),
				project_id: otherProject,
				user_id: ACTOR,
			});

			// The scoped read must only ever list this project's partition.
			const listSpy = vi.spyOn(bucket, 'list');
			await sessions.listActiveByProject(projectId);
			for (const call of listSpy.mock.calls) {
				expect(call[0]?.prefix).toBe(`_system/sessions/${projectId}/`);
			}
			listSpy.mockRestore();
		});

		it('returns source versions protected by present sessions for one notebook', async () => {
			const protectedVersion = createVersionId();
			const terminalVersion = createVersionId();
			const otherNotebookVersion = createVersionId();
			await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
				source_version_id: protectedVersion,
			});
			const terminal = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
				source_version_id: terminalVersion,
			});
			await sessions.markFailed(projectId, terminal.session_id);
			await sessions.createSession({
				project_id: projectId,
				notebook_id: createNotebookId(),
				user_id: ACTOR,
				source_version_id: otherNotebookVersion,
			});

			expect(await sessions.listProtectedVersionIds(projectId, notebookId)).toEqual(
				new Set([protectedVersion]),
			);
		});
	});

	describe('findReusable', () => {
		it('returns a running session with a sandbox_url for the same user/notebook', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');

			const found = await sessions.findReusable(projectId, notebookId, ACTOR);
			expect(found?.session_id).toBe(created.session_id);
			expect(found?.sandbox_url).toBe('https://sandbox.example');
		});

		it('reuses a fresh starting session so a refresh attaches instead of provisioning again', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			const found = await sessions.findReusable(projectId, notebookId, ACTOR);
			expect(found?.session_id).toBe(created.session_id);
			expect(found?.status).toBe('starting');
		});

		it('does not reuse a terminated session, or one for another user/notebook', async () => {
			const doomed = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, doomed.session_id, 'https://sandbox.example');
			await sessions.terminate(projectId, doomed.session_id);

			const otherUser = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: uid('someone-else'),
			});
			await sessions.setRunning(projectId, otherUser.session_id, 'https://other.example');

			expect(await sessions.findReusable(projectId, notebookId, ACTOR)).toBeUndefined();
			expect(await sessions.findReusable(projectId, createNotebookId(), ACTOR)).toBeUndefined();
		});

		it('does not reuse a wedged starting session past the provision window', async () => {
			await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			// The provision never resolved (still `starting`) and the window elapsed —
			// reusing it would attach a client to a dead provision forever.
			advanceTime(6 * 60 * 1000); // past HEARTBEAT_TTL_MS (5m)
			const found = await sessions.findReusable(projectId, notebookId, ACTOR);
			restoreClock();

			expect(found).toBeUndefined();
		});

		it('does not reuse a running session that has no sandbox_url', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			// Older replicas may have written this invalid intermediate state.
			await bucket.put(
				paths.session(projectId, created.session_id),
				JSON.stringify({ ...created, status: 'running' }),
			);

			expect(await sessions.findReusable(projectId, notebookId, ACTOR)).toBeUndefined();
		});
	});

	describe('expireStale', () => {
		it('expires sessions with stale heartbeats', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');

			// Move time forward past TTL (5 minutes)
			advanceTime(6 * 60 * 1000);

			const expired = await sessions.expireStale();
			expect(expired).toBe(1);

			const list = await sessions.listSessions();
			expect(list[0].status).toBe('expired');

			restoreClock();
		});

		it('does not expire sessions with recent heartbeats', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');

			const expired = await sessions.expireStale();
			expect(expired).toBe(0);
		});

		it.each(['terminated', 'expired'] as const)('skips sessions with %s status', async (status) => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});

			if (status === 'terminated') {
				await sessions.terminate(projectId, session.session_id);
			}

			advanceTime(6 * 60 * 1000);

			const expiredCount = await sessions.expireStale();
			// terminated sessions should not be re-expired
			if (status === 'terminated') {
				expect(expiredCount).toBe(0);
			}

			restoreClock();
		});

		it('skips a session whose ETag changed between scan and conditional PUT', async () => {
			const created = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, created.session_id, 'https://sandbox.example');
			const running = await sessions.getSession(projectId, created.session_id);

			advanceTime(6 * 60 * 1000); // heartbeat now stale → reaper wants to expire it

			// Sneak a concurrent transition in *between* the reaper's scan (which captured
			// the old ETag) and its conditional PUT. That other write wins; the reaper's
			// stale-ETag PUT must fail its precondition and be skipped, not clobbered.
			const realPut = bucket.put.bind(bucket);
			let raced = false;
			const putSpy = vi.spyOn(bucket, 'put').mockImplementation(async (key, value, opts) => {
				if (opts?.onlyIfEtagMatches && !raced) {
					raced = true;
					await realPut(key, JSON.stringify({ ...running, status: 'terminated' }));
				}
				return realPut(key, value, opts);
			});

			const expired = await sessions.expireStale();

			putSpy.mockRestore();
			restoreClock();

			// The concurrent terminate must stand; the reaper must not have expired it.
			expect(expired).toBe(0);
			const stored = await sessions.getSession(projectId, created.session_id);
			expect(stored.status).toBe('terminated');
		});
	});

	describe('reapTerminated', () => {
		it('deletes terminal records older than the retention window', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, session.session_id);

			advanceTime(25 * 60 * 60 * 1000); // 25h later

			const reaped = await sessions.reapTerminated();
			expect(reaped).toBe(1);
			expect(await sessions.listSessions()).toEqual([]);

			restoreClock();
		});

		it('reaps all draft text and commit markers before deleting the session, retrying partial cleanup', async () => {
			const created = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: ACTOR,
				sandbox_id: createSandboxId(),
			});
			const sid = created.session_id;
			const session = await sessions.setRunning(projectId, sid, 'https://sandbox.example');
			const id = crypto.randomUUID();
			await sessions.replacePublishRequest(session, {
				id,
				digest: 'a'.repeat(64),
				title: 'Original',
				body: 'Original text',
			});
			const claimed = await sessions.claimPublishRequest(projectId, sid, id, ACTOR, {
				title: 'Edited',
				body: 'Edited text',
			});
			await sessions.verifiedPublishCommits(session, id).add('a'.repeat(40));
			await sessions.updatePublishAttempt(projectId, sid, claimed.attempt!.id, {
				pull_request_url: 'https://github.com/o/r/pull/1',
			});
			const notebook = paths.project(projectId).notebook(notebookId);
			const prefix = notebook.publishRequestPrefix(id);
			const sibling = `${notebook.publishRequestPrefix(crypto.randomUUID())}other`;
			await bucket.put(sibling, 'keep');
			await sessions.markTerminated(projectId, sid);
			await sessions.markSandboxReclaimed(projectId, sid, new Date().toISOString());
			expect(await sessions.reapTerminated()).toBe(0);
			const { objects } = await bucket.list({ prefix });
			expect(objects).toHaveLength(3);
			advanceTime(25 * 60 * 60 * 1000);
			try {
				const remove = bucket.delete.bind(bucket);
				vi.spyOn(bucket, 'delete').mockImplementationOnce(async () => {
					await remove(objects[0].key);
					throw new Error('Partial deletion');
				});
				await expect(sessions.reapTerminated()).rejects.toThrow('Partial deletion');
				expect((await sessions.getSession(projectId, sid)).publish_draft?.id).toBe(id);
				expect(await sessions.reapTerminated()).toBe(1);
				expect((await bucket.list({ prefix })).objects).toHaveLength(0);
				expect(await sessions.listSessions()).toHaveLength(0);
				expect(await bucket.head(sibling)).toBeTruthy();
			} finally {
				restoreClock();
			}
		});

		it('keeps terminal records inside the retention window', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.terminate(projectId, session.session_id);

			const reaped = await sessions.reapTerminated();
			expect(reaped).toBe(0);
			expect(await sessions.listSessions()).toHaveLength(1);
		});

		it('does not reap active sessions regardless of age', async () => {
			const session = await sessions.createSession({
				notebook_id: notebookId,
				project_id: projectId,
				user_id: ACTOR,
			});
			await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');

			advanceTime(25 * 60 * 60 * 1000);

			const reaped = await sessions.reapTerminated();
			expect(reaped).toBe(0);

			restoreClock();
		});
	});
});

describe('SessionService terminal retention', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;
	const notebookId = createNotebookId();
	const projectId = createProjectId();

	beforeEach(() => {
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
	});

	afterEach(() => restoreClock());

	it('keeps a terminal record whose sandbox has not been confirmed reclaimed', async () => {
		const session = await sessions.createSession({
			notebook_id: notebookId,
			project_id: projectId,
			user_id: ACTOR,
			sandbox_id: createSandboxId(),
		});
		await sessions.setRunning(projectId, session.session_id, 'https://sandbox.example');

		advanceTime(25 * 60 * 60 * 1000);
		await sessions.expireStale();
		expect((await sessions.getSession(projectId, session.session_id)).status).toBe('expired');

		const reaped = await sessions.reapTerminated();

		expect(reaped).toBe(0);
		expect(await sessions.listSessions()).toHaveLength(1);
	});
});

describe('session predicates', () => {
	const now = Date.parse('2026-01-01T00:00:00.000Z');
	const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

	it.each([
		{ deadline: undefined, expired: false },
		{ deadline: iso(1), expired: false },
		{ deadline: iso(0), expired: true },
		{ deadline: iso(-1), expired: true },
	])('treats the authorization deadline as inclusive ($deadline)', ({ deadline, expired }) => {
		expect(isPastAuthorizationDeadline({ authorization_expires_at: deadline }, now)).toBe(expired);
	});

	it.each([
		{ status: 'running', sandbox_url: 'http://k', age: Millis.hours(1), reusable: true },
		{ status: 'running', sandbox_url: undefined, age: 0, reusable: false },
		{ status: 'starting', sandbox_url: undefined, age: Millis.minutes(5) - 1, reusable: true },
		{ status: 'starting', sandbox_url: undefined, age: Millis.minutes(5), reusable: false },
		{ status: 'terminating', sandbox_url: 'http://k', age: 0, reusable: false },
	] as const)(
		'reuses a $status session aged $age ms: $reusable',
		({ status, sandbox_url, age, reusable }) => {
			expect(isReusableSession({ status, sandbox_url, started_at: iso(-Number(age)) }, now)).toBe(
				reusable,
			);
		},
	);

	it('runs a pull source from its subtree and everything else from the workdir', () => {
		const git = {
			schema_version: 1,
			type: 'git',
			provider: null,
			repo: 'org/repo',
			branch: 'main',
			root_path: 'python',
			sync_mode: 'pull',
			current_version_id: null,
			commit: null,
			last_synced_at: null,
		} as unknown as Source;
		expect(sessionWorkspaceDir(git, '/workspace')).toBe('/workspace/python');
		expect(sessionWorkspaceDir({ ...git, sync_mode: 'push' } as Source, '/workspace')).toBe(
			'/workspace',
		);
		expect(sessionWorkspaceDir(makeLocalSource(), '/workspace')).toBe('/workspace');
	});
});
