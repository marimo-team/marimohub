import { afterEach, expect, it, vi } from 'vitest';
import { ProjectId, UserId, createIntegrationId } from '../../ids';
import { MemoryBucket } from '../../testing/MemoryBucket';
import { ResourceExhaustedError, ValidationError } from '../../errors';
import { IntegrationSetupService } from './IntegrationSetupService';

afterEach(() => vi.restoreAllMocks());

function service(bucket = new MemoryBucket()) {
	return new IntegrationSetupService(
		bucket,
		ProjectId.parse('proj-0000000000000000'),
		UserId.parse('alice'),
	);
}

it('bounds active requests and reclaims expired slots', async () => {
	const setup = service();
	const first = await setup.start('postgres', 'chat');
	for (let i = 1; i < 32; i++) await setup.start('postgres', 'chat');
	await expect(setup.start('postgres', 'chat')).rejects.toThrow(ResourceExhaustedError);
	vi.spyOn(Date, 'now').mockReturnValue(Date.parse(first.expires_at));
	await expect(setup.start('postgres', 'chat')).resolves.toMatchObject({ status: 'pending' });
	await expect(setup.get(first.request_id)).rejects.toThrow('expired');
});

it('permits corrections after validation without exposing the underlying error', async () => {
	const setup = service();
	const request = await setup.start('postgres', 'chat');
	await expect(
		setup.save(request.request_id, 'postgres', async () => {
			throw new ValidationError('private input');
		}),
	).rejects.toThrow('Check the connection name and configuration.');
	const id = createIntegrationId();
	const create = vi.fn(async () => ({ id }));
	await expect(setup.save(request.request_id, 'postgres', create)).resolves.toEqual({ id });
	await expect(setup.get(request.request_id)).resolves.toMatchObject({
		request_id: request.request_id,
		kind: request.kind,
		destination: request.destination,
		status: 'completed',
		integration_id: id,
	});
	expect(create).toHaveBeenCalledWith(expect.any(Function));
});

it.each([
	['validation', ValidationError],
	['capacity', ResourceExhaustedError],
] as const)(
	'does not reopen a claim for a %s error after publication began',
	async (_, Failure) => {
		const setup = service();
		const { request_id } = await setup.start('postgres', 'mcp');
		const candidate = createIntegrationId();
		await expect(
			setup.save(request_id, 'postgres', async (markPublishing) => {
				await markPublishing(candidate);
				expect(await setup.get(request_id, async () => false)).not.toHaveProperty('integration_id');
				throw new Failure('private input');
			}),
		).rejects.toThrow('Could not confirm creation');
		const create = vi.fn(async () => ({ id: createIntegrationId() }));
		await expect(setup.save(request_id, 'postgres', create)).rejects.toThrow('already submitted');
		expect(create).not.toHaveBeenCalled();
		expect(await setup.get(request_id, async (id) => id === candidate)).toMatchObject({
			status: 'completed',
			integration_id: candidate,
		});
	},
);

it('recovers a late publication after expiry and pruning only within the grace period', async () => {
	const bucket = new MemoryBucket();
	const setup = service(bucket);
	const otherTab = service(bucket);
	const { request_id, expires_at } = await setup.start('postgres', 'chat');
	const candidate = createIntegrationId();
	const expiry = Date.parse(expires_at);
	const now = vi.spyOn(Date, 'now').mockReturnValue(expiry - 1);
	const staged = Promise.withResolvers<void>();
	const fail = Promise.withResolvers<never>();
	const save = setup.save(request_id, 'postgres', async (markPublishing) => {
		await markPublishing(candidate);
		staged.resolve();
		return fail.promise;
	});
	await staged.promise;
	now.mockReturnValue(expiry + 1);
	const pruning = otherTab.start('postgres', 'chat');
	fail.reject(new Error('lost acknowledgement'));
	await Promise.all([pruning, expect(save).rejects.toThrow('Could not confirm creation')]);
	await otherTab.start('postgres', 'mcp');
	const pending = await setup.get(request_id, async () => false);
	expect(pending.status).toBe('unconfirmed');
	expect(pending).not.toHaveProperty('integration_id');
	now.mockReturnValue(expiry + 15 * 60_000 - 1);
	expect(await setup.get(request_id, async (id) => id === candidate)).toMatchObject({
		status: 'completed',
		integration_id: candidate,
	});
	now.mockReturnValue(expiry + 15 * 60_000);
	await expect(setup.get(request_id, async () => true)).rejects.toThrow('expired');
});
