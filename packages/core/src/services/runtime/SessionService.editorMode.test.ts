import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNotebookId, createProjectId, createSandboxId } from '../../ids';
import type { UserId } from '../../ids';
import { paths } from '../../paths';
import { makeSession, MemoryBucket, uid } from '../../testing';
import { SessionService } from './SessionService';

const USER_A = uid('user_a');
const USER_B = uid('user_b');

describe('SessionService editor claims', () => {
	let bucket: MemoryBucket;
	let sessions: SessionService;
	const projectId = createProjectId();
	const notebookId = createNotebookId();

	beforeEach(() => {
		bucket = new MemoryBucket();
		sessions = new SessionService(bucket);
	});

	afterEach(() => vi.useRealTimers());

	async function running(user: UserId, ephemeral = false) {
		const session = await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: user,
			ephemeral,
			mode: 'edit',
			editor_sandbox_sharing: 'exclusive',
		});
		return sessions.setRunning(projectId, session.session_id, 'https://kernel.example');
	}

	it('allows exactly one concurrent persistent claimant', async () => {
		const [a, b] = await Promise.all([running(USER_A), running(USER_B)]);
		const results = await Promise.all([
			sessions.claimEditor(projectId, notebookId, a.session_id, 'shared', USER_A),
			sessions.claimEditor(projectId, notebookId, b.session_id, 'shared', USER_B),
		]);
		expect(results.filter((result) => result.claimed)).toHaveLength(1);
		expect(new Set(results.map((result) => result.claim.session_id))).toHaveLength(1);
	});

	it('shares the claim holder in shared mode and reports an exclusive owner', async () => {
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'shared', USER_A);
		expect(
			(await sessions.findReusableEditor(projectId, notebookId, USER_B, 'shared', false)).session
				?.session_id,
		).toBe(owner.session_id);

		await sessions.releaseEditorFor(owner);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		const exclusive = await sessions.findReusableEditor(
			projectId,
			notebookId,
			USER_B,
			'exclusive',
			false,
		);
		expect(exclusive.ownedByOther?.session_id).toBe(owner.session_id);
	});

	it.each(['reuse', 'preflight'] as const)(
		'refreshes a cached requested transfer that expires before %s',
		async (check) => {
			vi.useFakeTimers();
			const owner = await running(USER_A);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
			const claim = await sessions.reserveTakeover(projectId, notebookId, {
				takeoverId: 'expiring-request',
				requestedBy: USER_B,
				expectedHolder: owner.session_id,
				expectedActivity: 'idle',
			});
			vi.advanceTimersByTime(5 * 60 * 1000 - 1);
			if (check === 'reuse') {
				const list = bucket.list.bind(bucket);
				vi.spyOn(bucket, 'list').mockImplementationOnce(async (options) => {
					vi.advanceTimersByTime(1);
					return list(options);
				});
				const result = await sessions.findReusableEditor(
					projectId,
					notebookId,
					USER_A,
					'exclusive',
					false,
					{ claim },
				);
				expect(result.session?.session_id).toBe(owner.session_id);
				expect(result.takeoverInProgress).toBeUndefined();
			} else {
				vi.advanceTimersByTime(1);
				await expect(
					sessions.isClaimRetiring(projectId, notebookId, USER_A, { claim }),
				).resolves.toBe(false);
			}
			expect(
				await (await bucket.get(paths.editorClaim(projectId, notebookId)))?.json(),
			).not.toHaveProperty('transfer');
		},
	);

	it.each(['reuse', 'preflight'] as const)(
		'preserves a transfer that entered draining after the cached claim before %s',
		async (check) => {
			vi.useFakeTimers();
			const owner = await running(USER_A);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
			const claim = await sessions.reserveTakeover(projectId, notebookId, {
				takeoverId: 'draining-request',
				requestedBy: USER_B,
				expectedHolder: owner.session_id,
				expectedActivity: 'idle',
			});
			await sessions.setTakeoverPhase(projectId, notebookId, 'draining-request', 'draining');
			vi.advanceTimersByTime(5 * 60 * 1000);
			if (check === 'reuse') {
				const result = await sessions.findReusableEditor(
					projectId,
					notebookId,
					USER_A,
					'exclusive',
					false,
					{ claim },
				);
				expect(result.takeoverInProgress).toBe(true);
			} else {
				await expect(
					sessions.isClaimRetiring(projectId, notebookId, USER_A, { claim }),
				).rejects.toMatchObject({ code: 'TAKEOVER_IN_PROGRESS' });
			}
			expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer?.phase).toBe(
				'draining',
			);
		},
	);

	it('keeps temporary editor sessions outside the persistent claim', async () => {
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		const temporary = await running(USER_B, true);
		const found = await sessions.findReusableEditor(
			projectId,
			notebookId,
			USER_B,
			'exclusive',
			true,
		);
		expect(found.session?.session_id).toBe(temporary.session_id);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
			owner.session_id,
		);
	});

	it.each(['shared', 'exclusive'] as const)(
		'loads the %s claim holder without scanning history, including on a fresh replica',
		async (sharing) => {
			const owner = await running(USER_A);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, sharing, USER_A);
			await running(USER_B);
			const reader = new SessionService(bucket);
			const list = vi.spyOn(bucket, 'list');
			const get = vi.spyOn(bucket, 'get');
			const result = await reader.findReusableEditor(projectId, notebookId, USER_B, sharing, false);
			expect(sharing === 'shared' ? result.session : result.ownedByOther).toEqual(owner);
			expect(list).not.toHaveBeenCalled();
			expect(get.mock.calls.map(([key]) => key)).toEqual([
				paths.editorClaim(projectId, notebookId),
				paths.session(projectId, owner.session_id),
			]);
			await sessions.markFailed(projectId, owner.session_id);
			const stale = await reader.findReusableEditor(projectId, notebookId, USER_B, sharing, false);
			expect(stale).toEqual({ sharing });
			expect(list).not.toHaveBeenCalled();
		},
	);

	it.each(['missing', 'wrong-notebook', 'app', 'temporary'] as const)(
		'does not attach to a %s claim holder',
		async (state) => {
			const owner = await running(USER_A);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, 'shared', USER_A);
			const key = paths.session(projectId, owner.session_id);
			if (state === 'missing') await bucket.delete(key);
			else
				await bucket.put(
					key,
					JSON.stringify({
						...owner,
						notebook_id: state === 'wrong-notebook' ? createNotebookId() : notebookId,
						mode: state === 'app' ? 'app' : 'edit',
						ephemeral: state === 'temporary',
					}),
				);
			expect(
				await sessions.findReusableEditor(projectId, notebookId, USER_B, 'shared', false),
			).toEqual({ sharing: 'shared' });
		},
	);

	it('retains legacy adoption and rejects ambiguous unclaimed editors', async () => {
		const owner = await running(USER_A);
		const list = vi.spyOn(bucket, 'list');
		expect(
			(await sessions.findReusableEditor(projectId, notebookId, USER_A, 'exclusive', false))
				.session,
		).toEqual(owner);
		expect(list).toHaveBeenCalled();
		await bucket.delete(paths.editorClaim(projectId, notebookId));
		await running(USER_B);
		await expect(
			sessions.findReusableEditor(projectId, notebookId, USER_A, 'exclusive', false),
		).rejects.toMatchObject({ code: 'CONFLICT' });
	});

	it('protects a claimed sandbox until teardown confirms it was reclaimed', async () => {
		const owner = await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: USER_A,
			sandbox_id: createSandboxId(),
			mode: 'edit',
			editor_sandbox_sharing: 'exclusive',
		});
		const runningOwner = await sessions.setRunning(
			projectId,
			owner.session_id,
			'https://owner.example',
		);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		const replacement = await running(USER_B);

		await sessions.beginTerminating(projectId, owner.session_id);
		expect(
			(
				await sessions.claimEditor(
					projectId,
					notebookId,
					replacement.session_id,
					'exclusive',
					USER_B,
				)
			).claimed,
		).toBe(false);

		await sessions.markTerminated(projectId, owner.session_id);
		expect(
			(
				await sessions.claimEditor(
					projectId,
					notebookId,
					replacement.session_id,
					'exclusive',
					USER_B,
				)
			).claimed,
		).toBe(false);

		await sessions.markSandboxReclaimed(
			projectId,
			runningOwner.session_id,
			new Date().toISOString(),
		);
		expect(
			(
				await sessions.claimEditor(
					projectId,
					notebookId,
					replacement.session_id,
					'exclusive',
					USER_B,
				)
			).claimed,
		).toBe(true);
	});

	it.each([undefined, -1, 0, 1])(
		'bounds a terminal claim only at a guaranteed sandbox deadline (%s)',
		async (offset) => {
			vi.useFakeTimers();
			const owner = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: USER_A,
				sandbox_id: createSandboxId(),
			});
			await sessions.setRunning(
				projectId,
				owner.session_id,
				'https://kernel.example',
				undefined,
				undefined,
				undefined,
				undefined,
				offset === undefined ? undefined : new Date(Date.now() + offset).toISOString(),
			);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, 'shared');
			await sessions.terminate(projectId, owner.session_id);
			const replacement = await running(USER_B);
			const result = await sessions.claimEditor(
				projectId,
				notebookId,
				replacement.session_id,
				'shared',
			);
			expect(result.claimed).toBe(offset !== undefined && offset <= 0);
		},
	);

	it('preserves unknown editor claim and transfer fields during CAS mutations', async () => {
		const owner = await running(USER_A);
		const key = paths.editorClaim(projectId, notebookId);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'future-fields',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		const stored = await bucket.get(key);
		const claim = (await stored!.json()) as Record<string, unknown>;
		await bucket.put(
			key,
			JSON.stringify({
				...claim,
				future_claim_field: { value: 1 },
				transfer: {
					...(claim.transfer as Record<string, unknown>),
					future_transfer_field: ['kept'],
				},
			}),
		);

		await sessions.setTakeoverPhase(projectId, notebookId, 'future-fields', 'draining');

		const updated = (await (await bucket.get(key))!.json()) as Record<string, unknown>;
		expect(updated.future_claim_field).toEqual({ value: 1 });
		expect(updated.transfer).toMatchObject({
			phase: 'draining',
			future_transfer_field: ['kept'],
		});

		const replacement = await running(USER_B);
		await sessions.setTakeoverPhase(
			projectId,
			notebookId,
			'future-fields',
			'ready',
			replacement.session_id,
		);
		await sessions.completeTakeover(projectId, notebookId, 'future-fields', replacement.session_id);
		const completed = (await (await bucket.get(key))!.json()) as Record<string, unknown>;
		expect(completed.future_claim_field).toEqual({ value: 1 });
		expect(completed.transfer).toBeUndefined();
	});

	it('preserves unknown editor claim fields when replacing a free claim', async () => {
		const owner = await running(USER_A);
		const key = paths.editorClaim(projectId, notebookId);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.releaseEditorFor(owner);
		const stored = await bucket.get(key);
		await bucket.put(
			key,
			JSON.stringify({
				...(await stored!.json().then(z.record(z.string(), z.unknown()).parse)),
				future_claim_field: 'kept',
			}),
		);
		const replacement = await running(USER_B);

		await sessions.claimEditor(projectId, notebookId, replacement.session_id, 'exclusive', USER_B);

		expect(await (await bucket.get(key))!.json()).toMatchObject({
			session_id: replacement.session_id,
			future_claim_field: 'kept',
		});
	});

	it.each(['terminated', 'failed'] as const)(
		'adopts a pre-claim editor when another sandbox is already %s',
		async (terminalStatus) => {
			const owner = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: USER_A,
				sandbox_id: createSandboxId(),
				mode: 'edit',
			});
			const stale = await sessions.createSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: USER_B,
				sandbox_id: createSandboxId(),
				mode: 'edit',
			});
			const runningOwner = await sessions.setRunning(
				projectId,
				owner.session_id,
				'https://owner.example',
			);
			await sessions.setRunning(projectId, stale.session_id, 'https://stale.example');
			if (terminalStatus === 'terminated') {
				await sessions.terminate(projectId, stale.session_id);
			} else {
				await sessions.markFailed(projectId, stale.session_id);
			}

			await expect(sessions.ownsEditorClaim(runningOwner)).resolves.toBe(true);
			expect((await sessions.getEditorClaim(projectId, notebookId))?.session_id).toBe(
				runningOwner.session_id,
			);
		},
	);

	it('keeps an unreclaimed expired sandbox in the pre-claim conflict set', async () => {
		vi.useFakeTimers();
		const stale = await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: USER_B,
			sandbox_id: createSandboxId(),
			mode: 'edit',
		});
		await sessions.setRunning(projectId, stale.session_id, 'https://stale.example');
		vi.advanceTimersByTime(6 * 60 * 1000);
		const owner = await sessions.createSession({
			project_id: projectId,
			notebook_id: notebookId,
			user_id: USER_A,
			sandbox_id: createSandboxId(),
			mode: 'edit',
		});
		const runningOwner = await sessions.setRunning(
			projectId,
			owner.session_id,
			'https://owner.example',
		);
		await sessions.expireStale();

		await expect(sessions.ownsEditorClaim(runningOwner)).resolves.toBe(false);
		expect(await sessions.getEditorClaim(projectId, notebookId)).toBeUndefined();
	});

	it('reserves takeover idempotently and only releases ready state to the requester', async () => {
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		const request = {
			takeoverId: 'takeover-1',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		} as const;
		await sessions.reserveTakeover(projectId, notebookId, request);
		expect((await sessions.reserveTakeover(projectId, notebookId, request)).transfer?.phase).toBe(
			'requested',
		);
		await expect(
			sessions.reserveTakeover(projectId, notebookId, {
				...request,
				expectedActivity: 'active',
			}),
		).rejects.toMatchObject({ code: 'EDIT_SESSION_CHANGED' });
		await sessions.setTakeoverPhase(projectId, notebookId, 'takeover-1', 'ready');
		const readyRetry = await sessions.reserveTakeover(projectId, notebookId, request);
		expect(readyRetry.transfer?.phase).toBe('ready');
		const failedReplacement = await running(USER_B);
		const firstAttempt = await sessions.claimEditor(
			projectId,
			notebookId,
			failedReplacement.session_id,
			'exclusive',
			USER_B,
		);
		expect(firstAttempt.claim.transfer?.replacement_session_id).toBe(failedReplacement.session_id);
		await sessions.markFailed(projectId, failedReplacement.session_id);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer?.phase).toBe('ready');

		const replacement = await running(USER_B);
		const retry = await sessions.claimEditor(
			projectId,
			notebookId,
			replacement.session_id,
			'exclusive',
			USER_B,
		);
		expect(retry.claimed).toBe(true);
		expect(retry.claim.transfer?.replacement_session_id).toBe(replacement.session_id);
		const completed = await sessions.completeTakeover(
			projectId,
			notebookId,
			'takeover-1',
			replacement.session_id,
		);
		expect(completed.session_id).toBe(replacement.session_id);
	});

	it.each(['live', 'retiring', 'reclaimed', 'deadline', 'missing', 'unreserved'] as const)(
		'preflight and acquisition use the ready transfer replacement: %s',
		async (state) => {
			const displaced = makeSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: USER_A,
				status: 'expired',
				sandbox_id: createSandboxId(),
			});
			await bucket.put(paths.session(projectId, displaced.session_id), JSON.stringify(displaced));
			await sessions.claimEditor(projectId, notebookId, displaced.session_id, 'exclusive', USER_A);
			await sessions.reserveTakeover(projectId, notebookId, {
				takeoverId: 'replacement-test',
				requestedBy: USER_B,
				expectedHolder: displaced.session_id,
				expectedActivity: 'idle',
			});
			const reserved = makeSession({
				project_id: projectId,
				notebook_id: notebookId,
				user_id: USER_B,
				status: state === 'live' ? 'running' : 'expired',
				sandbox_url: 'https://reserved.example',
				sandbox_id: createSandboxId(),
				sandbox_reclaimed_at: state === 'reclaimed' ? new Date().toISOString() : undefined,
				sandbox_deadline_at:
					state === 'deadline' ? new Date(Date.now() - 1).toISOString() : undefined,
			});
			if (state !== 'missing')
				await bucket.put(paths.session(projectId, reserved.session_id), JSON.stringify(reserved));
			await sessions.setTakeoverPhase(
				projectId,
				notebookId,
				'replacement-test',
				'ready',
				state === 'unreserved' ? undefined : reserved.session_id,
			);
			const before = await sessions.getEditorClaim(projectId, notebookId);
			expect(await sessions.isClaimRetiring(projectId, notebookId, USER_B)).toBe(
				state === 'retiring',
			);
			expect(await sessions.getEditorClaim(projectId, notebookId)).toEqual(before);
			const candidate = await running(USER_B);
			const result = await sessions.claimEditor(
				projectId,
				notebookId,
				candidate.session_id,
				'exclusive',
				USER_B,
			);
			const blocked = state === 'live' || state === 'retiring';
			expect(result.claimed).toBe(!blocked);
			if (blocked) expect(result.claim.session_id).toBe(reserved.session_id);
			else expect(result.claim.transfer?.replacement_session_id).toBe(candidate.session_id);
		},
	);

	it.each(['requested', 'draining', 'ready'] as const)(
		'preflight and acquisition enforce takeover ownership in %s',
		async (phase) => {
			const owner = await running(USER_A);
			await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
			await sessions.reserveTakeover(projectId, notebookId, {
				takeoverId: 'owned-transfer',
				requestedBy: USER_B,
				expectedHolder: owner.session_id,
				expectedActivity: 'idle',
			});
			if (phase !== 'requested')
				await sessions.setTakeoverPhase(projectId, notebookId, 'owned-transfer', phase);
			const candidate = await running(USER_A);
			await expect(sessions.isClaimRetiring(projectId, notebookId, USER_A)).rejects.toMatchObject({
				code: 'TAKEOVER_IN_PROGRESS',
			});
			await expect(
				sessions.claimEditor(projectId, notebookId, candidate.session_id, 'exclusive', USER_A),
			).rejects.toMatchObject({ code: 'TAKEOVER_IN_PROGRESS' });
		},
	);

	it('grants only one drain lease and releases it only for its owner', async () => {
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'lease-race',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'lease-race', 'draining');

		const attempts = await Promise.all([
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'lease-race', 'lease-a'),
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'lease-race', 'lease-b'),
		]);
		expect(attempts.filter(Boolean)).toHaveLength(1);
		const winner = attempts[0] ? 'lease-a' : 'lease-b';
		const loser = attempts[0] ? 'lease-b' : 'lease-a';

		await sessions.releaseTakeoverDrainLease(projectId, notebookId, 'lease-race', loser);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer).toMatchObject({
			drain_lease_id: winner,
		});

		await sessions.releaseTakeoverDrainLease(projectId, notebookId, 'lease-race', winner);
		await expect(
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'lease-race', loser),
		).resolves.toBe(true);
	});

	it('recovers an abandoned drain lease after its bounded lifetime', async () => {
		vi.useFakeTimers();
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'expired-lease',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'expired-lease', 'draining');
		await sessions.acquireTakeoverDrainLease(
			projectId,
			notebookId,
			'expired-lease',
			'lease-abandoned',
		);

		vi.advanceTimersByTime(10 * 60 * 1000);

		await expect(
			sessions.renewTakeoverDrainLease(projectId, notebookId, 'expired-lease', 'lease-abandoned'),
		).resolves.toBe(false);
		await expect(
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'expired-lease', 'lease-recovery'),
		).resolves.toBe(true);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer).toMatchObject({
			drain_lease_id: 'lease-recovery',
		});
	});

	it('extends a drain lease only for its current owner', async () => {
		vi.useFakeTimers();
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'renewed-lease',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'renewed-lease', 'draining');
		await sessions.acquireTakeoverDrainLease(projectId, notebookId, 'renewed-lease', 'lease-owner');

		vi.advanceTimersByTime(9 * 60 * 1000);
		await expect(
			sessions.renewTakeoverDrainLease(projectId, notebookId, 'renewed-lease', 'lease-owner'),
		).resolves.toBe(true);
		await expect(
			sessions.renewTakeoverDrainLease(projectId, notebookId, 'renewed-lease', 'lease-other'),
		).resolves.toBe(false);

		vi.advanceTimersByTime(2 * 60 * 1000);
		await expect(
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'renewed-lease', 'lease-other'),
		).resolves.toBe(false);
	});

	it('stops renewing after thirty minutes without forward progress', async () => {
		vi.useFakeTimers();
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'stuck-lease',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'stuck-lease', 'draining');
		await sessions.acquireTakeoverDrainLease(projectId, notebookId, 'stuck-lease', 'lease-stuck');

		for (let minute = 1; minute < 30; minute++) {
			vi.advanceTimersByTime(60 * 1000);
			await expect(
				sessions.renewTakeoverDrainLease(projectId, notebookId, 'stuck-lease', 'lease-stuck'),
			).resolves.toBe(true);
		}
		await expect(
			sessions.advanceTakeoverDrainLease(
				projectId,
				notebookId,
				'stuck-lease',
				'lease-stuck',
				'capturing',
			),
		).resolves.toBe(true);

		vi.advanceTimersByTime(60 * 1000);
		await expect(
			sessions.renewTakeoverDrainLease(projectId, notebookId, 'stuck-lease', 'lease-stuck'),
		).resolves.toBe(false);
		await expect(
			sessions.acquireTakeoverDrainLease(projectId, notebookId, 'stuck-lease', 'lease-recovery'),
		).resolves.toBe(true);
	});

	it('starts a new no-progress window only when the drain stage advances', async () => {
		vi.useFakeTimers();
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'progressing-lease',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'progressing-lease', 'draining');
		await sessions.acquireTakeoverDrainLease(
			projectId,
			notebookId,
			'progressing-lease',
			'lease-owner',
		);

		for (let minute = 1; minute < 30; minute++) {
			vi.advanceTimersByTime(60 * 1000);
			await sessions.renewTakeoverDrainLease(
				projectId,
				notebookId,
				'progressing-lease',
				'lease-owner',
			);
		}
		await expect(
			sessions.advanceTakeoverDrainLease(
				projectId,
				notebookId,
				'progressing-lease',
				'lease-owner',
				'snapshotting',
			),
		).resolves.toBe(true);

		vi.advanceTimersByTime(2 * 60 * 1000);
		await expect(
			sessions.renewTakeoverDrainLease(projectId, notebookId, 'progressing-lease', 'lease-owner'),
		).resolves.toBe(true);
		expect((await sessions.getEditorClaim(projectId, notebookId))?.transfer).toMatchObject({
			drain_lease_stage: 'snapshotting',
		});
	});

	it('allows only the drain lease owner to finish recovery', async () => {
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'finished-lease',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		await sessions.setTakeoverPhase(projectId, notebookId, 'finished-lease', 'draining');
		await sessions.acquireTakeoverDrainLease(
			projectId,
			notebookId,
			'finished-lease',
			'lease-owner',
		);

		await expect(
			sessions.finishTakeoverDrainLease(projectId, notebookId, 'finished-lease', 'lease-other'),
		).rejects.toMatchObject({ code: 'EDIT_SESSION_CHANGED' });
		await sessions.finishTakeoverDrainLease(projectId, notebookId, 'finished-lease', 'lease-owner');
		const transfer = (await sessions.getEditorClaim(projectId, notebookId))?.transfer;
		expect(transfer?.phase).toBe('ready');
		expect(transfer).not.toHaveProperty('drain_lease_id');
		expect(transfer).not.toHaveProperty('drain_lease_expires_at');
		expect(transfer).not.toHaveProperty('drain_lease_stage');
		expect(transfer).not.toHaveProperty('drain_lease_progress_deadline_at');
	});

	it('expires only an abandoned pre-drain takeover reservation', async () => {
		vi.useFakeTimers();
		const owner = await running(USER_A);
		await sessions.claimEditor(projectId, notebookId, owner.session_id, 'exclusive', USER_A);
		await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'abandoned',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'idle',
		});
		vi.advanceTimersByTime(5 * 60 * 1000);
		const replacement = await sessions.reserveTakeover(projectId, notebookId, {
			takeoverId: 'replacement',
			requestedBy: USER_B,
			expectedHolder: owner.session_id,
			expectedActivity: 'active',
		});
		expect(replacement.transfer?.takeover_id).toBe('replacement');
		await sessions.setTakeoverPhase(projectId, notebookId, 'replacement', 'draining');
		vi.advanceTimersByTime(60 * 60 * 1000);
		await expect(
			sessions.reserveTakeover(projectId, notebookId, {
				takeoverId: 'too-late',
				requestedBy: USER_B,
				expectedHolder: owner.session_id,
				expectedActivity: 'active',
			}),
		).rejects.toMatchObject({ code: 'TAKEOVER_IN_PROGRESS' });
	});
});
