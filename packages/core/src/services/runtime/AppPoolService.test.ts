import { APP_PRESENCE_PERSIST_INTERVAL_MS } from '../../constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	createNotebookId,
	createProjectId,
	createSandboxId,
	createSessionId,
	createVersionId,
	UserId,
} from '../../ids';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { SessionService } from './SessionService';
import { AppPoolService } from './AppPoolService';
import { makeLocalSource } from '../../testing/fixtures';
import { paths } from '../../paths';
import { NotFoundError, UnavailableError } from '../../errors';
import { DEFAULT_APP_POOL_POLICY } from './AppPoolRouter';
import type { AppPoolPolicy } from './AppPoolRouter';

describe('app pool admission and lifecycle', () => {
	const pid = createProjectId();
	const nid = createNotebookId();
	const v1 = createVersionId();
	const v2 = createVersionId();
	const v3 = createVersionId();
	let now: number;
	let bucket: MemoryBucket;
	let sessions: SessionService;
	let pool: AppPoolService;
	let policy: AppPoolPolicy;

	beforeEach(async () => {
		now = Date.now();
		bucket = new MemoryBucket();
		await bucket.put(paths.project(pid).notebook(nid).source, JSON.stringify(makeLocalSource(v1)));
		sessions = new SessionService(bucket);
		policy = { ...DEFAULT_APP_POOL_POLICY, maxVisitsPerSession: 4 };
		pool = new AppPoolService(bucket, sessions, policy, undefined, () => now);
	});

	const admit = async (user = 'alice', versionId = v1, visitId = 'tab', service = pool) => {
		if (versionId !== v1)
			await bucket.put(
				paths.project(pid).notebook(nid).source,
				JSON.stringify(makeLocalSource(versionId)),
			);
		return service.admit({
			projectId: pid,
			notebookId: nid,
			userId: UserId.parse(user),
			versionId,
			visitId,
			startupMs: 900_000,
		});
	};
	it('binds a warm sandbox only under the current startup token', async () => {
		const admission = await admit();
		const id = createSandboxId();
		await expect(
			pool.bindWarmSandbox(pid, nid, admission.member.session_id, 'stale', id),
		).rejects.toThrow('expired');
		expect((await pool.store.read(pid, nid))?.members[0].sandbox_id).toBe(
			admission.member.sandbox_id,
		);
		await pool.bindWarmSandbox(
			pid,
			nid,
			admission.member.session_id,
			admission.member.operation_token,
			id,
		);
		expect((await pool.store.read(pid, nid))?.members[0].sandbox_id).toBe(id);
		now += 900_001;
		await expect(
			pool.bindWarmSandbox(
				pid,
				nid,
				admission.member.session_id,
				admission.member.operation_token,
				createSandboxId(),
			),
		).rejects.toThrow('expired');
		expect((await pool.store.read(pid, nid))?.members[0].sandbox_id).toBe(id);
	});

	const ready = async (
		admission: Awaited<ReturnType<typeof admit>>,
		authorizationExpiresAt?: string,
	) => {
		await sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: admission.member.user_id,
			mode: 'app',
			app_pool: true,
			session_id: admission.member.session_id,
			sandbox_id: admission.member.sandbox_id,
			source_version_id: admission.member.source_version_id,
			authorization_expires_at: authorizationExpiresAt,
		});
		await sessions.setRunning(pid, admission.member.session_id, 'https://sandbox.example');
		await pool.complete(pid, nid, admission.member.session_id, admission.member.operation_token);
		return admission;
	};
	const visit = (
		admission: Awaited<ReturnType<typeof admit>>,
		visitId = admission.assignment.visit_id!,
	) => ({
		visit_id: visitId,
		generation: admission.assignment.generation,
	});
	const renew = (admission: Awaited<ReturnType<typeof admit>>) =>
		pool.heartbeat(
			pid,
			nid,
			admission.assignment.user_id,
			admission.member.session_id,
			visit(admission),
		);
	const depart = (admission: Awaited<ReturnType<typeof admit>>) =>
		pool.leave(
			pid,
			nid,
			admission.assignment.user_id,
			admission.member.session_id,
			visit(admission),
		);
	const effects = () => ({ probe: vi.fn(async () => 0), retire: vi.fn(async () => true) });

	it('checks an empty deletion tombstone with one read and no writes', async () => {
		await pool.store.retireForDeletion(pid, nid);
		const get = vi.spyOn(bucket, 'get');
		const put = vi.spyOn(bucket, 'put');
		const list = vi.spyOn(bucket, 'list');
		const cleanup = effects();
		await pool.reconcile(pid, nid, cleanup);
		expect(get.mock.calls).toEqual([[paths.appPool(pid, nid)]]);
		expect(put).not.toHaveBeenCalled();
		expect(list).not.toHaveBeenCalled();
		expect(cleanup.probe).not.toHaveBeenCalled();
		expect(cleanup.retire).not.toHaveBeenCalled();
	});

	it('reuses a running member with one pool read before the routing CAS', async () => {
		const first = await ready(await admit());
		const get = vi.spyOn(bucket, 'get');
		const second = await admit('bob');
		expect(second.kind).toBe('reuse');
		expect(second.member.session_id).toBe(first.member.session_id);
		expect(get.mock.calls.filter(([key]) => key === paths.appPool(pid, nid))).toHaveLength(1);
		expect(
			get.mock.calls.filter(([key]) => key === paths.session(pid, first.member.session_id)),
		).toHaveLength(1);
	});

	it.each(['synchronize', 'admit'] as const)(
		'reuses observations across a %s CAS retry without overwriting a concurrent ready member',
		async (operation) => {
			const first = await ready(await admit());
			const concurrent = {
				...first.member,
				session_id: createSessionId(),
				sandbox_id: createSandboxId(),
				state: 'ready' as const,
			};
			await sessions.createSession({
				project_id: pid,
				notebook_id: nid,
				user_id: concurrent.user_id,
				mode: 'app',
				app_pool: true,
				session_id: concurrent.session_id,
				sandbox_id: concurrent.sandbox_id,
				source_version_id: concurrent.source_version_id,
			});
			await sessions.setRunning(pid, concurrent.session_id, 'https://concurrent.example');
			now += policy.userLeaseMs + policy.reconnectGraceMs + 1;
			const getSession = sessions.getSession.bind(sessions);
			const read = vi.spyOn(sessions, 'getSession').mockImplementationOnce(async (...args) => {
				const session = await getSession(...args);
				await pool.store.mutate(pid, nid, (snapshot) => {
					snapshot.members[0].state = 'retiring';
					snapshot.members.push(concurrent);
					return { pool: snapshot, value: undefined };
				});
				return session;
			});
			const put = vi.spyOn(bucket, 'put');
			if (operation === 'synchronize') {
				await pool.synchronize(pid, nid);
			} else {
				const admission = await admit('bob');
				expect(admission.kind).toBe('reuse');
				expect(admission.member.session_id).toBe(concurrent.session_id);
			}
			const synchronized = await pool.store.read(pid, nid);
			expect(read.mock.calls).toEqual([[pid, first.member.session_id]]);
			expect(put.mock.calls.filter(([key]) => key === paths.appPool(pid, nid))).toHaveLength(3);
			expect(synchronized!.members).toMatchObject([
				{ session_id: first.member.session_id, state: 'retiring' },
				{ session_id: concurrent.session_id, state: 'ready' },
			]);
		},
	);

	it('fails admission without changing the pool when a member read is unavailable', async () => {
		const first = await ready(await admit());
		const before = await pool.store.read(pid, nid);
		const error = new UnavailableError('Storage temporarily unavailable');
		vi.spyOn(sessions, 'getSession').mockRejectedValueOnce(error);
		const put = vi.spyOn(bucket, 'put');
		await expect(admit('bob')).rejects.toBe(error);
		expect(put).not.toHaveBeenCalled();
		expect(await pool.store.read(pid, nid)).toEqual(before);
		expect(await admit('bob')).toMatchObject({
			kind: 'reuse',
			member: { session_id: first.member.session_id, state: 'ready' },
		});
	});

	it.each(['ready', 'draining'] as const)(
		'retires a missing %s session before re-admission',
		async (state) => {
			const first = await ready(await admit());
			if (state === 'draining') await ready(await admit('bob', v2));
			await bucket.delete(paths.session(pid, first.member.session_id));
			const next = await admit('alice', state === 'draining' ? v2 : v1);
			expect(next.member.session_id).not.toBe(first.member.session_id);
			expect(next.assignment.generation).not.toBe(first.assignment.generation);
			expect(
				(await pool.inspect(pid, nid)).find(
					(member) => member.session_id === first.member.session_id,
				),
			).toMatchObject({ state: 'retiring', users: 0 });
			expect(
				await pool.heartbeat(
					pid,
					nid,
					UserId.parse('alice'),
					first.member.session_id,
					visit(first),
				),
			).toBe(false);
			const cleanup = effects();
			await pool.reconcile(pid, nid, cleanup);
			expect(cleanup.retire).toHaveBeenCalledWith(
				expect.objectContaining({ session_id: first.member.session_id }),
				null,
			);
		},
	);

	it('retains a live recordless startup until the reservation deadline', async () => {
		const first = await admit();
		const second = await admit('bob');
		expect(second.kind).toBe('reuse');
		expect(second.member.session_id).toBe(first.member.session_id);
		now = first.member.operation_expires_at;
		await pool.synchronize(pid, nid);
		expect((await pool.inspect(pid, nid))[0]).toMatchObject({ state: 'retiring', users: 0 });
	});

	it('rejects startup heartbeats at the operation deadline and frees the visit slot', async () => {
		const first = await admit();
		now = first.member.operation_expires_at - 1;
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first)),
		).toBe(true);
		now++;
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first)),
		).toBe(false);
		expect((await pool.store.read(pid, nid))?.assignments).toEqual([]);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			false,
		);
		const replacement = await admit();
		expect(replacement.member.session_id).not.toBe(first.member.session_id);
	});

	it('does not infer missing records from a partial legacy adoption snapshot', async () => {
		const first = await ready(await admit());
		await pool.synchronize(pid, nid, []);
		expect((await pool.inspect(pid, nid))[0]).toMatchObject({
			session_id: first.member.session_id,
			state: 'ready',
		});
	});

	it('does not retire a startup published while its missing record is being read', async () => {
		const first = await admit();
		vi.spyOn(sessions, 'getSession').mockImplementationOnce(async () => {
			now = first.member.operation_expires_at - 1;
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
			await ready(first);
			now++;
			throw new NotFoundError('not yet published');
		});
		await pool.synchronize(pid, nid);
		expect((await pool.inspect(pid, nid))[0]).toMatchObject({ state: 'ready', users: 1 });
	});

	it('bounds steady admission and maintenance reads to pool members without bucket scans', async () => {
		const first = await ready(await admit());
		const get = vi.spyOn(bucket, 'get');
		const put = vi.spyOn(bucket, 'put');
		const list = vi.spyOn(bucket, 'list');
		const poolKey = paths.appPool(pid, nid);
		const sessionKey = paths.session(pid, first.member.session_id);
		await admit('bob');
		expect(list).not.toHaveBeenCalled();
		expect(get.mock.calls.map(([key]) => key)).toEqual([
			poolKey,
			sessionKey,
			paths.project(pid).notebook(nid).source,
			paths.project(pid).notebook(nid).source,
		]);
		expect(put.mock.calls.map(([key]) => key)).toEqual([poolKey]);
		get.mockClear();
		put.mockClear();
		await pool.reconcile(pid, nid, effects());
		expect(list).not.toHaveBeenCalled();
		expect(get.mock.calls.map(([key]) => key)).toEqual([poolKey, sessionKey]);
		expect(put).not.toHaveBeenCalled();
	});

	it('coalesces presence writes across service instances without buffering accepted renewals', async () => {
		const first = await ready(await admit());
		const other = new AppPoolService(bucket, sessions, policy, undefined, () => now);
		const get = vi.spyOn(bucket, 'get');
		const put = vi.spyOn(bucket, 'put');
		const renew = (service: AppPoolService) =>
			service.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		for (let tick = 0; tick < 4; tick++) {
			now += APP_PRESENCE_PERSIST_INTERVAL_MS / 2;
			expect(await renew(tick % 2 ? other : pool)).toBe(true);
		}
		expect(get).toHaveBeenCalledTimes(4);
		expect(put).toHaveBeenCalledTimes(2);
		get.mockClear();
		put.mockClear();
		expect(await renew(other)).toBe(true);
		expect(put).not.toHaveBeenCalled();
		now += policy.userLeaseMs - 1;
		expect(await other.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			true,
		);
		now += 1;
		expect(await renew(pool)).toBe(false);
	});

	it('persists explicit departure even when the heartbeat write was coalesced', async () => {
		const first = await ready(await admit());
		now += 30_000;
		await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		const put = vi.spyOn(bucket, 'put');
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		expect(put).toHaveBeenCalledOnce();
		now += policy.reconnectGraceMs;
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			false,
		);
	});

	it('packs four accounts, expands for the fifth, and reuses released space', async () => {
		const first = await ready(await admit());
		for (const user of ['bob', 'charlie', 'dan'])
			expect((await admit(user)).member.session_id).toBe(first.member.session_id);
		const second = await ready(await admit('eve'));
		expect(second.kind).toBe('reserve');
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		now += policy.reconnectGraceMs + 1;
		expect((await admit('frank')).member.session_id).toBe(first.member.session_id);
	});

	it('defaults to one unlimited sandbox per version', async () => {
		delete policy.maxVisitsPerSession;
		const first = await ready(await admit());
		for (let i = 0; i < 12; i++)
			expect((await admit(`user-${i}`)).member.session_id).toBe(first.member.session_id);
		expect((await pool.inspect(pid, nid))[0].users).toBe(13);
	});

	it('counts concurrent tabs and devices separately and releases only the departed visit', async () => {
		const first = await ready(await admit());
		const secondTab = await admit('alice', v1, 'phone');
		expect(secondTab.assignment.generation).not.toBe(first.assignment.generation);
		expect((await pool.inspect(pid, nid))[0].users).toBe(2);
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		now += policy.reconnectGraceMs + 1;
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			true,
		);
	});

	it('allocates three browser sessions from one account across two two-slot sandboxes', async () => {
		policy.maxVisitsPerSession = 2;
		const first = await ready(await admit());
		const second = await admit('alice', v1, 'second');
		now++;
		const third = await ready(await admit('alice', v1, 'third'));
		expect(second.member.session_id).toBe(first.member.session_id);
		expect(third.member.session_id).not.toBe(first.member.session_id);
		expect((await pool.inspect(pid, nid)).map((member) => member.users)).toEqual([2, 1]);
		for (const admission of [first, second, third]) {
			expect(
				await pool.canAccess(pid, nid, UserId.parse('alice'), admission.member.session_id),
			).toBe(true);
			expect(await renew(admission)).toBe(true);
		}
		await depart(first);
		expect((await pool.inspect(pid, nid))[0].users).toBe(2);
		now += policy.reconnectGraceMs;
		expect((await pool.inspect(pid, nid)).map((member) => member.users)).toEqual([1, 1]);
		expect((await admit('alice', v1, 'fourth')).member.session_id).toBe(first.member.session_id);
	});

	it('expires each visit independently and revokes access only to its sandbox', async () => {
		policy.maxVisitsPerSession = 1;
		const first = await ready(await admit());
		const second = await ready(await admit('alice', v1, 'second'));
		now += policy.userLeaseMs / 2;
		await renew(second);
		now += policy.userLeaseMs / 2;
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			false,
		);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), second.member.session_id)).toBe(
			true,
		);
		expect((await pool.inspect(pid, nid)).map((member) => member.users)).toEqual([0, 1]);
	});

	it.each(['user', 'sandbox', 'visit', 'generation'] as const)(
		'rejects presence tokens with a mismatched %s without changing sibling visits',
		async (mismatch) => {
			const first = await ready(await admit());
			const sibling = await admit('alice', v1, 'phone');
			await admit('bob');
			const userId = UserId.parse(mismatch === 'user' ? 'bob' : 'alice');
			const sessionId = mismatch === 'sandbox' ? createSessionId() : first.member.session_id;
			const token = {
				visit_id: mismatch === 'visit' ? 'phone' : 'tab',
				generation:
					mismatch === 'generation' ? sibling.assignment.generation : first.assignment.generation,
			};
			const before = await pool.store.read(pid, nid);
			const put = vi.spyOn(bucket, 'put');
			expect(await pool.heartbeat(pid, nid, userId, sessionId, token)).toBe(false);
			await pool.leave(pid, nid, userId, sessionId, token);
			expect(put).not.toHaveBeenCalled();
			expect(await pool.store.read(pid, nid)).toEqual(before);
		},
	);

	it.each(['heartbeat', 'departure'] as const)(
		'does not acknowledge or apply a failed %s write and permits retry',
		async (operation) => {
			const first = await ready(await admit());
			const sibling = await admit('alice', v1, 'phone');
			now += APP_PRESENCE_PERSIST_INTERVAL_MS;
			const before = await pool.store.read(pid, nid);
			const failure = new Error('storage unavailable');
			const put = vi.spyOn(bucket, 'put').mockRejectedValueOnce(failure);
			const act = () => (operation === 'heartbeat' ? renew(first) : depart(first));
			await expect(act()).rejects.toBe(failure);
			expect(await pool.store.read(pid, nid)).toEqual(before);
			put.mockRestore();
			await act();
			const after = await pool.store.read(pid, nid);
			expect(after?.assignments.find((item) => item.visit_id === 'phone')).toEqual(
				sibling.assignment,
			);
			expect(after?.assignments.find((item) => item.visit_id === 'tab')).toMatchObject(
				operation === 'heartbeat'
					? { visits: [{ visit_id: 'tab', expires_at: now + policy.userLeaseMs }] }
					: { visits: [], grace_until: now + policy.reconnectGraceMs },
			);
		},
	);

	it('duplicate departure does not extend grace or release a re-admitted visit', async () => {
		policy.maxVisitsPerSession = 1;
		const first = await ready(await admit());
		await depart(first);
		const deadline = now + policy.reconnectGraceMs;
		now++;
		await depart(first);
		expect((await pool.store.read(pid, nid))?.assignments[0].grace_until).toBe(deadline);
		now = deadline;
		const replacement = await admit();
		expect(replacement.assignment.generation).not.toBe(first.assignment.generation);
		await depart(first);
		expect(await renew(first)).toBe(false);
		expect(await renew(replacement)).toBe(true);
		expect((await pool.inspect(pid, nid))[0].users).toBe(1);
	});

	it('keeps an over-capacity migrated sandbox accessible but blocks new visits until space opens', async () => {
		policy.maxVisitsPerSession = 1;
		policy.maxSessionsPerVersion = 1;
		const first = await ready(await admit());
		await pool.store.mutate(pid, nid, (record) => {
			delete record.assignments[0].visit_id;
			record.assignments[0].visits.push({
				visit_id: 'phone',
				expires_at: now + policy.userLeaseMs,
			});
			return { pool: record, value: undefined };
		});
		const phone = await admit('alice', v1, 'phone');
		expect(phone.member.session_id).toBe(first.member.session_id);
		expect(await renew(first)).toBe(true);
		expect(await renew(phone)).toBe(true);
		await expect(admit('alice', v1, 'third')).rejects.toMatchObject({ status: 429 });
		await depart(first);
		now += policy.reconnectGraceMs;
		await expect(admit('alice', v1, 'third')).rejects.toMatchObject({ status: 429 });
		await depart(phone);
		now += policy.reconnectGraceMs;
		expect((await admit('alice', v1, 'third')).member.session_id).toBe(first.member.session_id);
	});

	it('retains legacy grace without inventing a visit identity or restarting its deadline', async () => {
		policy.maxVisitsPerSession = 1;
		policy.maxSessionsPerVersion = 1;
		const first = await ready(await admit());
		const deadline = now + policy.reconnectGraceMs;
		await pool.store.mutate(pid, nid, (record) => {
			delete record.assignments[0].visit_id;
			record.assignments[0].visits = [];
			record.assignments[0].grace_until = deadline;
			return { pool: record, value: undefined };
		});
		expect(await renew(first)).toBe(false);
		await depart(first);
		await expect(admit()).rejects.toMatchObject({ status: 429 });
		now = deadline;
		const next = await admit();
		expect(next.member.session_id).toBe(first.member.session_id);
		expect(next.assignment.generation).not.toBe(first.assignment.generation);
		expect((await pool.store.read(pid, nid))?.assignments).toEqual([next.assignment]);
	});

	it('splits stored account assignments into visit slots without moving existing sessions', async () => {
		policy.maxVisitsPerSession = 2;
		const first = await ready(await admit());
		await pool.store.mutate(pid, nid, (record) => {
			delete record.assignments[0].visit_id;
			record.assignments[0].visits.push({
				visit_id: 'phone',
				expires_at: now + policy.userLeaseMs,
			});
			return { pool: record, value: undefined };
		});
		expect((await pool.inspect(pid, nid))[0].users).toBe(2);
		const phone = await admit('alice', v1, 'phone');
		expect(phone.member.session_id).toBe(first.member.session_id);
		expect(phone.assignment.generation).toBe(first.assignment.generation);
		const third = await admit('alice', v1, 'third');
		expect(third.member.session_id).not.toBe(first.member.session_id);
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		expect(
			await pool.heartbeat(
				pid,
				nid,
				UserId.parse('alice'),
				phone.member.session_id,
				visit(phone, 'phone'),
			),
		).toBe(true);
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first)),
		).toBe(false);
	});

	it('does not overbook when independent tabs from the same account race for capacity', async () => {
		policy.maxVisitsPerSession = 2;
		policy.maxSessionsPerVersion = 2;
		const results = await Promise.allSettled(
			Array.from({ length: 6 }, (_, i) =>
				admit(
					'alice',
					v1,
					`tab-${i}`,
					new AppPoolService(bucket, sessions, policy, undefined, () => now),
				),
			),
		);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(4);
		for (const result of results)
			if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 429 });
		expect((await pool.inspect(pid, nid)).map((member) => member.users)).toEqual([2, 2]);
	});

	it('retains stickiness during grace but uses the latest version after departure', async () => {
		const first = await ready(await admit());
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		const reconnected = await admit('alice', v2);
		expect(reconnected.member.session_id).toBe(first.member.session_id);
		expect(reconnected.assignment.generation).not.toBe(first.assignment.generation);
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(reconnected));
		now += policy.reconnectGraceMs + 1;
		const next = await admit('alice', v2);
		expect(next.member.source_version_id).toBe(v2);
		expect(next.assignment.generation).not.toBe(first.assignment.generation);
	});

	it('pins visits across repeated releases while allowing rollover surge', async () => {
		policy.maxSessionsPerVersion = 1;
		const first = await ready(await admit());
		await ready(await admit('bob', v2));
		await ready(await admit('charlie', v3));
		expect((await admit('alice', v3)).member.session_id).toBe(first.member.session_id);
		expect((await pool.inspect(pid, nid)).map((member) => member.state)).toEqual([
			'draining',
			'draining',
			'ready',
		]);
	});

	it('rejects a full pool without overbooking or losing existing assignments', async () => {
		policy.maxVisitsPerSession = 1;
		policy.maxSessionsPerVersion = 1;
		const first = await ready(await admit());
		await expect(admit('bob')).rejects.toMatchObject({ status: 429 });
		expect((await admit()).member.session_id).toBe(first.member.session_id);
	});

	it('reserves starting capacity before compute or session creation', async () => {
		policy.maxVisitsPerSession = 1;
		const first = await admit();
		const second = await admit('bob');
		expect(first.member.session_id).not.toBe(second.member.session_id);
	});

	it('independent instances race for the last slot without over-admission', async () => {
		policy.maxVisitsPerSession = 1;
		policy.maxSessionsPerVersion = 1;
		const contenders = Array.from({ length: 8 }, (_, i) =>
			admit(
				`user-${i}`,
				v1,
				'tab',
				new AppPoolService(bucket, sessions, policy, undefined, () => now),
			),
		);
		const results = await Promise.allSettled(contenders);
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		for (const result of results)
			if (result.status === 'rejected') expect(result.reason).toMatchObject({ status: 429 });
		expect((await pool.inspect(pid, nid))[0].users).toBe(1);
	});

	it('duplicate visit admissions have only one provisioning winner', async () => {
		const results = await Promise.all(Array.from({ length: 6 }, () => admit('alice', v1, 'tab')));
		expect(results.filter((result) => result.kind === 'reserve')).toHaveLength(1);
		expect(new Set(results.map((result) => result.member.session_id)).size).toBe(1);
		expect((await pool.inspect(pid, nid))[0].users).toBe(1);
	});

	it('prefers ready capacity to a starting sandbox', async () => {
		policy.maxVisitsPerSession = 1;
		const first = await ready(await admit());
		await admit('bob');
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		now += policy.reconnectGraceMs + 1;
		expect((await admit('charlie')).member.session_id).toBe(first.member.session_id);
	});

	it('does not regress the observed version for a delayed arrival', async () => {
		await admit('alice', v2);
		await expect(admit('bob', v1)).rejects.toMatchObject({ status: 409 });
		expect((await pool.store.read(pid, nid))?.latest_version_id).toBe(v2);
	});

	it('observes the latest version while preserving a reconnecting visit assignment', async () => {
		const first = await ready(await admit());
		const reconnect = await admit('alice', v2, 'tab');
		expect(reconnect.assignment.generation).toBe(first.assignment.generation);
		expect(reconnect.member.session_id).toBe(first.member.session_id);
		expect(reconnect.member.state).toBe('draining');
		expect((await pool.store.read(pid, nid))?.latest_version_id).toBe(v2);
		await expect(admit('alice', v1)).rejects.toMatchObject({ status: 409 });
		expect((await pool.store.read(pid, nid))?.latest_version_id).toBe(v2);
	});

	it.each(
		(['reserve', 'reuse', 'replace'] as const).flatMap((operation) =>
			['alice', 'bob'].map((user) => [operation, user] as const),
		),
	)(
		'%s compensates a source commit during CAS for %s without removing existing visits',
		async (operation, user) => {
			const first = await ready(await admit());
			if (operation === 'reserve') policy.maxVisitsPerSession = 1;
			const put = bucket.put.bind(bucket);
			let committed = false;
			vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
				if (key === paths.appPool(pid, nid) && !committed) {
					committed = true;
					await put(paths.project(pid).notebook(nid).source, JSON.stringify(makeLocalSource(v2)));
				}
				return put(key, value, options);
			});
			const admission =
				operation === 'replace'
					? pool.replace({
							projectId: pid,
							notebookId: nid,
							userId: UserId.parse(user),
							versionId: v1,
							startupMs: 900_000,
							replacesSessionId: first.member.session_id,
						})
					: admit(user, v1, 'phone');
			await expect(admission).rejects.toMatchObject({ status: 409 });
			const stored = await pool.store.read(pid, nid);
			expect(stored?.assignments.map((item) => [item.user_id, item.visit_id])).toEqual([
				['alice', 'tab'],
			]);
			const abandoned = stored?.members.filter(
				(item) => item.session_id !== first.member.session_id,
			);
			expect(abandoned).toEqual([]);
			expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
				true,
			);
			const next = await admit(user, v2, 'phone');
			expect(next.member.source_version_id).toBe(v2);
		},
	);

	it.each(['reserve', 'reuse'] as const)(
		'%s compensates a failed post-CAS source read without removing sibling visits',
		async (operation) => {
			const first = await ready(await admit());
			if (operation === 'reserve') policy.maxVisitsPerSession = 1;
			const sourceKey = paths.project(pid).notebook(nid).source;
			const get = bucket.get.bind(bucket);
			const failure = new Error('source unavailable');
			let sourceReads = 0;
			vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
				if (key === sourceKey && ++sourceReads === 2) throw failure;
				return get(key);
			});
			await expect(admit('alice', v1, 'phone')).rejects.toBe(failure);
			const stored = await pool.store.read(pid, nid);
			expect(stored?.assignments.map((item) => [item.user_id, item.visit_id])).toEqual([
				['alice', 'tab'],
			]);
			expect(stored?.members).toHaveLength(1);
			expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
				true,
			);
			await pool.reconcile(pid, nid, effects());
			expect((await pool.inspect(pid, nid)).map((item) => item.session_id)).toEqual([
				first.member.session_id,
			]);
		},
	);

	it('releases a new visit slot when the session read after admission fails', async () => {
		policy.maxVisitsPerSession = 2;
		policy.maxSessionsPerVersion = 1;
		const first = await ready(await admit());
		const failure = new UnavailableError('session unavailable');
		const getSession = sessions.getSession.bind(sessions);
		vi.spyOn(sessions, 'getSession')
			.mockImplementationOnce(getSession)
			.mockRejectedValueOnce(failure);
		await expect(
			pool.admit({
				projectId: pid,
				notebookId: nid,
				userId: UserId.parse('bob'),
				versionId: v1,
				visitId: 'tab',
				startupMs: 900_000,
				readSession: true,
			}),
		).rejects.toBe(failure);
		await expect(admit('carol')).resolves.toMatchObject({
			member: { session_id: first.member.session_id },
		});
	});

	it('preserves reconnect grace when the post-admission source check fails', async () => {
		const first = await ready(await admit());
		await depart(first);
		await ready(await admit('bob', v2));
		const sourceKey = paths.project(pid).notebook(nid).source;
		const get = bucket.get.bind(bucket);
		const failure = new UnavailableError('source unavailable');
		let reads = 0;
		vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			if (key === sourceKey && ++reads === 2) throw failure;
			return get(key);
		});

		await expect(admit('alice', v2)).rejects.toBe(failure);
		now += 1;
		const retry = await admit('alice', v2);
		expect(retry.member.session_id).toBe(first.member.session_id);
	});

	it('allows provisioning on retry after the reservation commits but its response is lost', async () => {
		policy.maxSessionsPerVersion = 1;
		const put = bucket.put.bind(bucket);
		const lost = new Error('lost response');
		const spy = vi.spyOn(bucket, 'put').mockImplementation(async (key, body, options) => {
			const result = await put(key, body, options);
			if (key === paths.appPool(pid, nid)) {
				spy.mockRestore();
				throw lost;
			}
			return result;
		});

		const admission = await admit().catch((error: unknown) => {
			expect(error).toBe(lost);
			return admit();
		});
		expect(admission.kind).toBe('reserve');
	});

	it('preserves a newer assignment when stale admission compensation loses a race', async () => {
		const first = await ready(await admit());
		const get = bucket.get.bind(bucket);
		const put = bucket.put.bind(bucket);
		const sourceKey = paths.project(pid).notebook(nid).source;
		let sourceReads = 0;
		let current: Awaited<ReturnType<typeof admit>> | undefined;
		vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			if (key === sourceKey && ++sourceReads === 2) {
				await put(sourceKey, JSON.stringify(makeLocalSource(v2)));
				await pool.store.mutate(pid, nid, (stored) => {
					stored.assignments = stored.assignments.filter((item) => item.user_id !== 'bob');
					return { pool: stored, value: undefined };
				});
				current = await admit('bob', v2);
			}
			return get(key);
		});
		await expect(admit('bob')).rejects.toMatchObject({ status: 409 });
		expect(current).toBeDefined();
		const stored = await pool.store.read(pid, nid);
		expect(stored?.latest_version_id).toBe(v2);
		expect(stored?.assignments.find((item) => item.user_id === 'bob')).toEqual(current?.assignment);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			true,
		);
	});

	it('rechecks the authoritative head after a competing admission wins CAS', async () => {
		await ready(await admit());
		const put = bucket.put.bind(bucket);
		let entered!: () => void;
		let release!: () => void;
		const writing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		vi.spyOn(bucket, 'put').mockImplementation(async (key, value, options) => {
			if (key === paths.appPool(pid, nid) && !held) {
				held = true;
				entered();
				await gate;
			}
			return put(key, value, options);
		});
		const delayed = admit('bob');
		const rejected = expect(delayed).rejects.toMatchObject({ status: 409 });
		await writing;
		await admit('carol', v2);
		release();
		await rejected;
		const stored = await pool.store.read(pid, nid);
		expect(stored?.latest_version_id).toBe(v2);
		expect(stored?.assignments.some((assignment) => assignment.user_id === 'bob')).toBe(false);
	});

	it('reserves one replacement across replicas and keeps other assignments sticky', async () => {
		const operator = await ready(await admit());
		const target = await ready(await admit('bob', v2));
		await pool.invalidate(pid, nid, target.member.session_id);
		const other = new AppPoolService(bucket, sessions, policy, undefined, () => now);
		const input = {
			projectId: pid,
			notebookId: nid,
			userId: UserId.parse('alice'),
			versionId: v2,
			replacesSessionId: target.member.session_id,
			startupMs: 900_000,
		};
		const results = await Promise.all([pool.replace(input), other.replace(input)]);
		expect(results.map((result) => result.kind).sort()).toEqual(['reserve', 'reuse']);
		expect(results[0].member.session_id).toBe(results[1].member.session_id);
		expect(results[0].member.session_id).not.toBe(operator.member.session_id);
		expect(await other.canAccess(pid, nid, UserId.parse('alice'), operator.member.session_id)).toBe(
			true,
		);
		expect(
			await other.canAccess(pid, nid, UserId.parse('alice'), results[0].member.session_id),
		).toBe(false);
	});

	it('replaces the selected sandbox at a one-session version limit', async () => {
		policy.maxSessionsPerVersion = 1;
		const target = await ready(await admit());
		const input = {
			projectId: pid,
			notebookId: nid,
			userId: UserId.parse('alice'),
			versionId: v1,
			startupMs: 900_000,
			replacesSessionId: target.member.session_id,
		};
		const replacement = await pool.replace(input);
		expect(replacement.kind).toBe('reserve');
		expect((await pool.replace(input)).member.session_id).toBe(replacement.member.session_id);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), target.member.session_id)).toBe(
			true,
		);
	});

	it('reserves the latest source when an older replacement already exists', async () => {
		policy.maxSessionsPerVersion = 1;
		const target = await ready(await admit());
		const input = {
			projectId: pid,
			notebookId: nid,
			userId: UserId.parse('alice'),
			versionId: v1,
			startupMs: 900_000,
			replacesSessionId: target.member.session_id,
		};
		const previous = await pool.replace(input);
		await bucket.put(paths.project(pid).notebook(nid).source, JSON.stringify(makeLocalSource(v2)));
		const latest = await pool.replace({ ...input, versionId: v2 });
		expect(latest.kind).toBe('reserve');
		expect(latest.member.session_id).not.toBe(previous.member.session_id);
		expect(latest.member.source_version_id).toBe(v2);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), target.member.session_id)).toBe(
			true,
		);
	});

	it('rejects a reused replacement if the source changes after its initial head check', async () => {
		const target = await ready(await admit());
		const input = {
			projectId: pid,
			notebookId: nid,
			userId: UserId.parse('alice'),
			versionId: v1,
			startupMs: 900_000,
			replacesSessionId: target.member.session_id,
		};
		const previous = await pool.replace(input);
		const sourceKey = paths.project(pid).notebook(nid).source;
		const get = bucket.get.bind(bucket);
		let changed = false;
		vi.spyOn(bucket, 'get').mockImplementation(async (key) => {
			const object = await get(key);
			if (key === sourceKey && !changed) {
				changed = true;
				await bucket.put(sourceKey, JSON.stringify(makeLocalSource(v2)));
			}
			return object;
		});
		await expect(pool.replace(input)).rejects.toMatchObject({ status: 409 });
		const stored = await pool.store.read(pid, nid);
		expect(
			stored?.members.find((item) => item.session_id === previous.member.session_id)?.state,
		).toBe('starting');
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), target.member.session_id)).toBe(
			true,
		);
	});

	it.each(['starting', 'retiring'] as const)(
		'releases an owned %s reservation before session creation',
		async (state) => {
			const admission = await admit();
			await admit('bob');
			if (state === 'retiring') await pool.invalidate(pid, nid, admission.member.session_id);
			await pool.releaseReservation(
				pid,
				nid,
				admission.member.session_id,
				admission.member.operation_token,
			);
			expect((await pool.store.read(pid, nid))?.members).toEqual([]);
			expect((await pool.store.read(pid, nid))?.assignments).toEqual([]);
			expect((await admit()).kind).toBe('reserve');
		},
	);

	it('does not release another operation token or a ready sandbox', async () => {
		const admission = await admit();
		const put = vi.spyOn(bucket, 'put');
		await pool.releaseReservation(pid, nid, admission.member.session_id, 'stale-token');
		expect(put).not.toHaveBeenCalled();
		expect((await pool.store.read(pid, nid))?.members).toHaveLength(1);
		await ready(admission);
		put.mockClear();
		await pool.releaseReservation(
			pid,
			nid,
			admission.member.session_id,
			admission.member.operation_token,
		);
		expect(put).not.toHaveBeenCalled();
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), admission.member.session_id)).toBe(
			true,
		);
	});

	it('enforces the current-version cap for explicit replacement reservations', async () => {
		policy.maxSessionsPerVersion = 1;
		const old = await ready(await admit());
		await ready(await admit('bob', v2));
		await pool.invalidate(pid, nid, old.member.session_id);
		await expect(
			pool.replace({
				projectId: pid,
				notebookId: nid,
				userId: UserId.parse('alice'),
				versionId: v2,
				replacesSessionId: old.member.session_id,
				startupMs: 900_000,
			}),
		).rejects.toMatchObject({ status: 429 });
	});

	it.each(['admit', 'replace'] as const)(
		'%s rejects missing, corrupt, or unavailable heads without reserving',
		async (operation) => {
			const sourceKey = paths.project(pid).notebook(nid).source;
			const input = {
				projectId: pid,
				notebookId: nid,
				userId: UserId.parse('alice'),
				versionId: v1,
				startupMs: 900_000,
				replacesSessionId: (await admit()).member.session_id,
			};
			await pool.invalidate(pid, nid, input.replacesSessionId);
			await pool.synchronize(pid, nid);
			const before = await pool.store.read(pid, nid);
			for (const content of [
				null,
				'invalid JSON',
				JSON.stringify({ schema_version: 1, type: 'local' }),
			]) {
				if (content === null) await bucket.delete(sourceKey);
				else await bucket.put(sourceKey, content);
				await expect(pool[operation](input)).rejects.toThrow();
				expect(await pool.store.read(pid, nid)).toEqual(before);
			}
			const get = bucket.get.bind(bucket);
			const failure = new Error('source unavailable');
			vi.spyOn(bucket, 'get').mockImplementation((key) =>
				key === sourceKey ? Promise.reject(failure) : get(key),
			);
			await expect(pool[operation](input)).rejects.toBe(failure);
			expect(await pool.store.read(pid, nid)).toEqual(before);
		},
	);

	it.each(['admit', 'replace'] as const)(
		'%s reports capacity rejection consistently',
		async (operation) => {
			policy.maxSessionsPerVersion = 1;
			policy.maxVisitsPerSession = 1;
			const first = await ready(await admit());
			const versionId = operation === 'replace' ? v2 : v1;
			if (operation === 'replace') await ready(await admit('carol', versionId));
			const metrics = { increment: vi.fn(), gauge: vi.fn() };
			const service = new AppPoolService(bucket, sessions, policy, metrics, () => now);
			await expect(
				service[operation]({
					projectId: pid,
					notebookId: nid,
					userId: UserId.parse('bob'),
					versionId,
					startupMs: 900_000,
					replacesSessionId: first.member.session_id,
				}),
			).rejects.toMatchObject({ status: 429 });
			expect(metrics.increment).toHaveBeenCalledWith('app_pool.admission', 1, {
				decision: 'busy',
				operation,
			});
			expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
				true,
			);
		},
	);

	it('reports reconciled visits without object ID tags', async () => {
		await ready(await admit());
		const metrics = { increment: vi.fn(), gauge: vi.fn() };
		const service = new AppPoolService(bucket, sessions, policy, metrics, () => now);
		await service.reconcile(pid, nid, effects());
		expect(metrics.gauge).toHaveBeenCalledExactlyOnceWith('app_pool.visits', 1);
	});

	it('does not treat session lookup failures as missing sandboxes', async () => {
		await ready(await admit());
		const before = await pool.store.read(pid, nid);
		const failure = new Error('session lookup unavailable');
		vi.spyOn(sessions, 'getSession').mockRejectedValueOnce(failure);
		await expect(admit('bob')).rejects.toBe(failure);
		expect(await pool.store.read(pid, nid)).toEqual(before);
	});

	it.each(['probe', 'retire'] as const)(
		'continues maintenance after a %s failure and retries safely',
		async (stage) => {
			policy.maxVisitsPerSession = 1;
			const first = await ready(await admit());
			await ready(await admit('bob'));
			now += policy.userLeaseMs + policy.idleMs;
			const cleanup = effects();
			cleanup[stage].mockRejectedValueOnce(new Error('provider unavailable'));
			await pool.reconcile(pid, nid, cleanup);
			expect(await pool.inspect(pid, nid)).toEqual([
				expect.objectContaining({
					session_id: first.member.session_id,
					state: stage === 'probe' ? 'ready' : 'retiring',
				}),
			]);
			await pool.reconcile(pid, nid, cleanup);
			expect(await pool.inspect(pid, nid)).toEqual([]);
		},
	);

	it('requires a recorded API visit for legacy-compatible heartbeats on managed members', async () => {
		const first = await ready(await admit());
		expect(await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			false,
		);
		await admit('alice', v1, 'api');
		expect(await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			true,
		);
		expect(await pool.heartbeat(pid, nid, UserId.parse('intruder'), first.member.session_id)).toBe(
			false,
		);
	});

	it.each(['unknown', 'departed'] as const)(
		'rejects a %s visit even when its assignment generation is current',
		async (state) => {
			const first = await ready(await admit());
			const phone = await admit('alice', v1, 'phone');
			const invalidVisit = visit(first, state === 'unknown' ? 'unknown' : 'tab');
			if (state === 'departed')
				await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, invalidVisit);
			const before = await pool.store.read(pid, nid);
			const put = vi.spyOn(bucket, 'put');
			expect(
				await pool.heartbeat(
					pid,
					nid,
					UserId.parse('alice'),
					first.member.session_id,
					invalidVisit,
				),
			).toBe(false);
			expect(put).not.toHaveBeenCalled();
			expect(await pool.store.read(pid, nid)).toEqual(before);
			expect(
				await pool.heartbeat(
					pid,
					nid,
					UserId.parse('alice'),
					first.member.session_id,
					visit(phone, 'phone'),
				),
			).toBe(true);
		},
	);

	it.each(['running', 'terminating', 'failed', 'authorization boundary'] as const)(
		'reconciles a %s session without letting presence override mandatory retirement',
		async (state) => {
			const first = await ready(await admit(), new Date(now + 1).toISOString());
			if (state === 'terminating') await sessions.beginTerminating(pid, first.member.session_id);
			if (state === 'failed') await sessions.markFailed(pid, first.member.session_id);
			if (state === 'authorization boundary') now++;
			await pool.synchronize(pid, nid);
			const retained = state === 'running';
			expect((await pool.inspect(pid, nid))[0]).toMatchObject({
				state: retained ? 'ready' : 'retiring',
				users: retained ? 1 : 0,
			});
			expect(
				await pool.heartbeat(
					pid,
					nid,
					UserId.parse('alice'),
					first.member.session_id,
					visit(first),
				),
			).toBe(retained);
		},
	);

	it('keeps a retirement intent if its final session lookup fails', async () => {
		const first = await ready(await admit());
		await pool.invalidate(pid, nid, first.member.session_id);
		const getSession = sessions.getSession.bind(sessions);
		vi.spyOn(sessions, 'getSession')
			.mockImplementationOnce(getSession)
			.mockRejectedValueOnce(new Error('storage unavailable'));
		const cleanup = effects();
		await pool.reconcile(pid, nid, cleanup);
		expect(cleanup.retire).not.toHaveBeenCalled();
		expect((await pool.inspect(pid, nid))[0].state).toBe('retiring');
		await pool.reconcile(pid, nid, cleanup);
		expect(cleanup.retire).toHaveBeenCalledOnce();
		expect(await pool.inspect(pid, nid)).toEqual([]);
	});

	it('does not tear down a member already reclaimed by another replica during the probe', async () => {
		await ready(await admit());
		now += policy.userLeaseMs + policy.idleMs;
		const other = new AppPoolService(bucket, sessions, policy, undefined, () => now);
		const inner = effects();
		const outer = effects();
		outer.probe.mockImplementationOnce(async () => {
			await other.reconcile(pid, nid, inner);
			return 0;
		});
		await pool.reconcile(pid, nid, outer);
		expect(inner.retire).toHaveBeenCalledOnce();
		expect(outer.retire).not.toHaveBeenCalled();
		expect(await pool.inspect(pid, nid)).toEqual([]);
	});

	it('a slow old provision completes as draining', async () => {
		const first = await admit();
		await admit('bob', v2);
		await ready(first);
		expect((await pool.inspect(pid, nid))[0].state).toBe('draining');
	});

	it('rejects expired startup completion and reclaims a recordless reservation', async () => {
		const first = await admit();
		now += 900_001;
		await expect(
			pool.complete(pid, nid, first.member.session_id, first.member.operation_token),
		).rejects.toMatchObject({ status: 409 });
		const cleanup = effects();
		await pool.reconcile(pid, nid, cleanup);
		expect(cleanup.retire).toHaveBeenCalledWith(
			expect.objectContaining({ session_id: first.member.session_id }),
			null,
		);
		expect(await pool.inspect(pid, nid)).toEqual([]);
	});

	it('fences completion by operation token', async () => {
		const first = await admit();
		await expect(pool.complete(pid, nid, first.member.session_id, 'wrong')).rejects.toMatchObject({
			status: 409,
		});
	});

	it('expired heartbeats cannot reacquire a full slot', async () => {
		const first = await ready(await admit());
		now += policy.userLeaseMs + 1;
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first)),
		).toBe(false);
		expect(await pool.canAccess(pid, nid, UserId.parse('alice'), first.member.session_id)).toBe(
			false,
		);
	});

	it('stale leave and heartbeat cannot alter a replacement assignment', async () => {
		const first = await ready(await admit());
		now += policy.userLeaseMs + 1;
		const next = await admit();
		await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first)),
		).toBe(false);
		expect(
			await pool.heartbeat(pid, nid, UserId.parse('alice'), next.member.session_id, visit(next)),
		).toBe(true);
	});

	it.each(['leave', 'lease expiry'] as const)(
		'starts idle retirement after %s, independently of slot expiry',
		async (departure) => {
			const first = await ready(await admit());
			const presenceEnd =
				now + (departure === 'leave' ? policy.reconnectGraceMs : policy.userLeaseMs);
			if (departure === 'leave')
				await pool.leave(pid, nid, UserId.parse('alice'), first.member.session_id, visit(first));
			const cleanup = effects();
			now = presenceEnd - 1;
			await pool.reconcile(pid, nid, cleanup);
			expect((await pool.inspect(pid, nid))[0].users).toBe(1);
			now = presenceEnd;
			await pool.reconcile(pid, nid, cleanup);
			expect((await pool.inspect(pid, nid))[0].users).toBe(0);
			expect((await pool.store.read(pid, nid))?.members[0].idle_since).toBe(presenceEnd);
			now = presenceEnd + policy.idleMs - 1;
			await pool.reconcile(pid, nid, cleanup);
			expect(cleanup.probe).not.toHaveBeenCalled();
			expect(cleanup.retire).not.toHaveBeenCalled();
			now++;
			await pool.reconcile(pid, nid, cleanup);
			expect(cleanup.retire).toHaveBeenCalledOnce();
		},
	);

	it('a delayed maintenance pass measures idle time from the last visit expiry', async () => {
		const first = await ready(await admit());
		now += 10_000;
		await admit('bob');
		const lastVisitExpiry = now + policy.userLeaseMs;
		now = lastVisitExpiry + policy.idleMs;
		const cleanup = effects();
		await pool.reconcile(pid, nid, cleanup);
		expect(cleanup.retire).toHaveBeenCalledWith(
			expect.objectContaining({ session_id: first.member.session_id, idle_since: lastVisitExpiry }),
			expect.objectContaining({ session_id: first.member.session_id }),
		);
	});

	it('an admission during the retirement probe prevents teardown', async () => {
		const first = await ready(await admit());
		now += policy.userLeaseMs + 1;
		await pool.synchronize(pid, nid);
		now += policy.idleMs;
		const cleanup = effects();
		cleanup.probe.mockImplementation(async () => {
			await admit('bob');
			return 0;
		});
		await pool.reconcile(pid, nid, cleanup);
		expect(cleanup.retire).not.toHaveBeenCalled();
		expect((await pool.inspect(pid, nid))[0].session_id).toBe(first.member.session_id);
	});

	it.each([null, 1])(
		'protects idle kernels when the connection probe returns %s',
		async (connections) => {
			await ready(await admit());
			now += policy.userLeaseMs + 1;
			await pool.synchronize(pid, nid);
			now += policy.idleMs;
			const retire = vi.fn(async () => true);
			await pool.reconcile(pid, nid, { probe: async () => connections, retire });
			expect(retire).not.toHaveBeenCalled();
		},
	);

	it('retains failed cleanup and retries it after a service restart', async () => {
		const first = await admit();
		await pool.invalidate(pid, nid, first.member.session_id);
		await pool.reconcile(pid, nid, { ...effects(), retire: async () => false });
		expect((await pool.inspect(pid, nid))[0].state).toBe('retiring');
		const restarted = new AppPoolService(bucket, sessions, policy, undefined, () => now);
		await restarted.reconcile(pid, nid, effects());
		expect(await pool.inspect(pid, nid)).toEqual([]);
	});

	it('keeps project and starter caps occupied through failed retirement', async () => {
		const admission = await admit();
		const session = await sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: UserId.parse('alice'),
			mode: 'app',
			app_pool: true,
			session_id: admission.member.session_id,
			sandbox_id: admission.member.sandbox_id,
		});
		await pool.invalidate(pid, nid, session.session_id);
		const retire = vi.fn(async () => {
			await sessions.beginTerminating(pid, session.session_id);
			await sessions.markTerminated(pid, session.session_id);
			return false;
		});
		await pool.reconcile(pid, nid, { ...effects(), retire });
		expect(retire).toHaveBeenCalledOnce();
		expect((await pool.inspect(pid, nid))[0].state).toBe('retiring');
		expect(await sessions.countActiveAppsForProject(pid)).toBe(1);
		expect(await sessions.countActiveForUser(UserId.parse('alice'), 'project')).toBe(1);
		retire.mockImplementation(async () => {
			await sessions.markSandboxReclaimed(pid, session.session_id, new Date(now).toISOString());
			return true;
		});
		await pool.reconcile(pid, nid, { ...effects(), retire });
		expect(retire).toHaveBeenCalledTimes(2);
		expect(await pool.inspect(pid, nid)).toEqual([]);
		expect(await sessions.countActiveAppsForProject(pid)).toBe(0);
		expect(await sessions.countActiveForUser(UserId.parse('alice'), 'project')).toBe(0);
	});

	it('protects reserved and retiring source versions until reclamation', async () => {
		const admission = await admit();
		expect(await sessions.listProtectedVersionIds(pid, nid)).toEqual(new Set([v1]));
		await pool.invalidate(pid, nid, admission.member.session_id);
		expect(await sessions.listProtectedVersionIds(pid, nid)).toEqual(new Set([v1]));
		await pool.reconcile(pid, nid, effects());
		expect(await sessions.listProtectedVersionIds(pid, nid)).toEqual(new Set());
	});

	it('late completion and invalidation do not recreate a deleted pool', async () => {
		const admission = await admit();
		await bucket.delete(paths.appPool(pid, nid));
		await expect(ready(admission)).rejects.toMatchObject({ status: 409 });
		await pool.invalidate(pid, nid, admission.member.session_id);
		expect(await pool.store.read(pid, nid)).toBeNull();
	});

	it('adopts a legacy singleton for drain-only access and heartbeat registration', async () => {
		const legacy = await sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: UserId.parse('alice'),
			mode: 'app',
			sandbox_id: (await admit()).member.sandbox_id,
		});
		await pool.synchronize(pid, nid, [legacy]);
		expect(await pool.heartbeat(pid, nid, UserId.parse('legacy-user'), legacy.session_id)).toBe(
			true,
		);
		expect((await admit('bob')).member.session_id).not.toBe(legacy.session_id);
		expect(
			(await pool.inspect(pid, nid)).find((item) => item.session_id === legacy.session_id)?.state,
		).toBe('draining');
	});

	it('fences legacy fallback and late adoption after deletion', async () => {
		const admission = await ready(await admit());
		const legacy = await sessions.createSession({
			project_id: pid,
			notebook_id: nid,
			user_id: UserId.parse('alice'),
			mode: 'app',
			sandbox_id: admission.member.sandbox_id,
		});
		expect(await pool.canAccess(pid, nid, UserId.parse('legacy'), legacy.session_id, true)).toBe(
			true,
		);
		await pool.store.retireForDeletion(pid, nid);
		expect(await pool.canAccess(pid, nid, UserId.parse('legacy'), legacy.session_id, true)).toBe(
			false,
		);
		await pool.synchronize(pid, nid, [legacy]);
		expect(
			(await pool.inspect(pid, nid)).find((member) => member.session_id === legacy.session_id),
		).toMatchObject({ state: 'retiring', users: 0 });
		expect(await pool.heartbeat(pid, nid, UserId.parse('legacy'), legacy.session_id)).toBe(false);
		await expect(admit()).rejects.toMatchObject({ status: 404 });
		await expect(
			pool.complete(pid, nid, admission.member.session_id, admission.member.operation_token),
		).rejects.toMatchObject({ status: 409 });
	});
});
