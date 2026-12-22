import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	ForbiddenError,
	ResourceExhaustedError,
	UnavailableError,
	ValidationError,
} from '@marimo-hub/core';
import { setupDiscovery } from '../testing/integrationDiscovery';
import { mcpPrincipal, mcpRequest } from '../testing/mcp';
import * as browse from './browse';
import { sampleIntegrationTable, searchIntegrationTables } from './discovery';
import { DATA_MAX_BYTES, dataBytes } from './bounds';

async function context() {
	const { deps, project, catalog, listTables, previewRows } = await setupDiscovery();
	return {
		deps,
		pid: project.id,
		iid: catalog.id,
		user: mcpPrincipal,
		request: mcpRequest,
		listTables,
		previewRows,
	};
}
const search = { q: 'order', namespace: ['sales'], limit: 20 };
afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('bounded table discovery failures', () => {
	it.each(['search', 'preview'] as const)(
		'discards %s results when the credential expires during the read',
		async (operation) => {
			const target = await context();
			const expires = Date.now() + 60_000;
			target.user = {
				...mcpPrincipal,
				credential: { ...mcpPrincipal.credential, expiresAt: new Date(expires).toISOString() },
			};
			const expire = () => {
				vi.spyOn(Date, 'now').mockReturnValue(expires);
			};
			target.listTables.mockImplementationOnce(async () => {
				expire();
				return { items: ['orders'], next_cursor: null };
			});
			target.previewRows.mockImplementationOnce(async () => {
				expire();
				return { columns: ['secret'], rows: [[1]] };
			});
			const pending =
				operation === 'search'
					? searchIntegrationTables(target, search)
					: sampleIntegrationTable(target, {
							namespace: ['sales'],
							table: 'orders',
							limit: 1,
							include_profile: 'only',
						});
			await expect(pending).rejects.toBeInstanceOf(ForbiddenError);
			expect(
				operation === 'search' ? target.listTables : target.previewRows,
			).toHaveBeenCalledOnce();
		},
	);

	it('continues through empty pages and deduplicates repeated table names', async () => {
		const target = await context();
		const list = vi
			.spyOn(browse, 'listIntegrationTables')
			.mockResolvedValueOnce({ items: [], next_cursor: 'second' })
			.mockResolvedValueOnce({ items: ['orders', 'orders'], next_cursor: null });
		const result = await searchIntegrationTables(target, search);
		expect(result.items).toEqual([
			{ integration_id: target.iid, namespace: ['sales'], table: 'orders' },
		]);
		expect(result.coverage.partial).toBe(false);
		expect(list).toHaveBeenCalledTimes(2);
	});

	it('reports item and UTF-8 byte caps without claiming complete coverage', async () => {
		const target = await context();
		const list = vi
			.spyOn(browse, 'listIntegrationTables')
			.mockResolvedValue({ items: ['orders', 'order_items'], next_cursor: null });
		expect(await searchIntegrationTables(target, { ...search, limit: 1 })).toMatchObject({
			items: [{ table: 'orders' }],
			coverage: { partial: true, reason: 'limit' },
		});
		list.mockResolvedValue({ items: ['orders', `order_${'界'.repeat(6000)}`], next_cursor: null });
		const result = await searchIntegrationTables(target, search);
		expect(result).toMatchObject({
			items: [{ table: 'orders' }],
			coverage: { partial: true, reason: 'bytes' },
		});
		expect(dataBytes(result)).toBeLessThanOrEqual(DATA_MAX_BYTES);
	});

	it('stops at the browse-call budget even when pages contain no matches', async () => {
		const target = await context();
		let page = 0;
		const list = vi
			.spyOn(browse, 'listIntegrationTables')
			.mockImplementation(async () => ({ items: [], next_cursor: String(++page) }));
		expect(await searchIntegrationTables(target, search)).toMatchObject({
			items: [],
			coverage: { partial: true, reason: 'budget' },
		});
		expect(list).toHaveBeenCalledTimes(32);
	});

	it('retains partial results on rate limiting but propagates authorization and invalid-cursor errors', async () => {
		const target = await context();
		const list = vi
			.spyOn(browse, 'listIntegrationTables')
			.mockResolvedValueOnce({ items: ['orders'], next_cursor: 'next' })
			.mockRejectedValue(new ResourceExhaustedError('Rate limited'));
		expect(await searchIntegrationTables(target, search)).toMatchObject({
			items: [{ table: 'orders' }],
			coverage: { partial: true, reason: 'budget' },
		});
		for (const error of [
			new ForbiddenError('Denied'),
			new ValidationError('Invalid cursor'),
			new UnavailableError('Catalog down'),
		]) {
			list.mockRejectedValue(error);
			await expect(searchIntegrationTables(target, search)).rejects.toBe(error);
		}
	});

	it('charges cold pages to the table-search budget and leaves the browse budget intact', async () => {
		const target = await context();
		let page = 0;
		target.listTables.mockImplementation(async () => ({
			items: [`orders_${++page}`],
			next_cursor: String(page),
		}));
		const wide = { ...search, limit: 50 };
		const exhausted = await searchIntegrationTables(target, wide);
		expect(exhausted).toMatchObject({ coverage: { partial: true, reason: 'budget' } });
		expect(target.listTables).toHaveBeenCalledTimes(32);
		for (let i = 0; i < 20; i++) {
			expect(browse.consumeIntegrationBudget(target.deps, 'browse', target.user.id)).toBe(true);
		}

		for (let i = 0; i < 27; i++) {
			browse.consumeIntegrationBudget(target.deps, 'tableSearch', target.user.id);
		}
		target.listTables.mockClear();
		const partial = await searchIntegrationTables(target, { ...wide, namespace: ['other'] });
		expect(target.listTables).toHaveBeenCalledTimes(5);
		expect(partial).toMatchObject({ coverage: { partial: true, reason: 'budget' } });
		expect(partial.items).toHaveLength(5);
	});

	it('reports a repeated cursor as a cycle', async () => {
		const target = await context();
		target.listTables.mockResolvedValue({ items: [], next_cursor: 'same' });
		expect(await searchIntegrationTables(target, search)).toMatchObject({
			coverage: { partial: true, reason: 'cycle' },
		});
	});

	it('times out uncooperative metadata calls and ignores their late result', async () => {
		const target = await context();
		vi.useFakeTimers();
		let resolve!: (page: { items: string[]; next_cursor: null }) => void;
		const list = vi.spyOn(browse, 'listIntegrationTables').mockImplementation(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		const pending = searchIntegrationTables(target, search);
		await vi.advanceTimersByTimeAsync(6500);
		const result = await pending;
		expect(result).toMatchObject({ items: [], coverage: { partial: true, reason: 'timeout' } });
		resolve({ items: ['orders'], next_cursor: null });
		await vi.advanceTimersByTimeAsync(0);
		expect(result.items).toEqual([]);
		expect(list).toHaveBeenCalledOnce();
	});

	it('withholds partial hits if access cannot be confirmed after a timeout', async () => {
		const target = await context();
		vi.useFakeTimers();
		const secondPage = Promise.withResolvers<void>();
		target.listTables
			.mockResolvedValueOnce({ items: ['orders'], next_cursor: 'next' })
			.mockImplementationOnce(() => {
				secondPage.resolve();
				vi.spyOn(browse, 'confirmCatalogAccess').mockImplementationOnce(
					() => new Promise(() => {}),
				);
				return new Promise(() => {});
			});
		const rejected = expect(searchIntegrationTables(target, search)).rejects.toThrow(
			'Could not confirm table search access',
		);
		await secondPage.promise;
		await vi.advanceTimersByTimeAsync(7500);
		await rejected;
		expect(target.listTables).toHaveBeenCalledTimes(2);
	});

	it('rejects cancellation rather than returning a successful partial search', async () => {
		const target = await context();
		const controller = new AbortController();
		let started!: () => void;
		const ready = new Promise<void>((resolve) => {
			started = resolve;
		});
		vi.spyOn(browse, 'listIntegrationTables').mockImplementation(() => {
			started();
			return new Promise(() => {});
		});
		const pending = searchIntegrationTables({ ...target, signal: controller.signal }, search);
		const rejected = expect(pending).rejects.toThrow('Stopped');
		await ready;
		controller.abort(new Error('Stopped'));
		await rejected;
	});

	it('handles empty and mixed-type profile samples without exposing values', async () => {
		const target = await context();
		const preview = vi
			.spyOn(browse, 'previewIntegrationTable')
			.mockResolvedValue({ kind: 'test_catalog', columns: ['value'], rows: [] });
		const input = {
			namespace: ['sales'],
			table: 'orders',
			limit: 20,
			include_profile: 'only' as const,
		};
		expect((await sampleIntegrationTable(target, input)).profile).toMatchObject({
			rows_sampled: 0,
			columns: [{ null_count: 0, distinct_count: 0 }],
		});
		preview.mockResolvedValue({
			kind: 'test_catalog',
			columns: ['value'],
			rows: [[null], [], [1], ['1'], [true], [{ secret: 'private' }]],
		});
		const result = await sampleIntegrationTable(target, input);
		expect(result.profile?.columns).toEqual([
			{ name: 'value', null_count: 2, non_null_count: 4, distinct_count: 3, unsupported_count: 1 },
		]);
		expect(JSON.stringify(result)).not.toContain('private');
	});
});
