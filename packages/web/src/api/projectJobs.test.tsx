import { act, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { stubApi } from '@/test/apiStub';
import { createTestQueryClient, jsonError, renderHookWithClient } from '@/test/render';
import { projectJobsKey, useProjectRuns } from './projectJobs';

afterEach(() => {
	vi.unstubAllGlobals();
});

const filters = { status: 'active', triggered_by_me: 'true' } as const;
const project = { queryKey: projectJobsKey('p') };

async function loadHistory(batches: number) {
	const client = createTestQueryClient();
	let failAt: string | undefined;
	const { calls } = stubApi({
		'/api/v1/projects/p/runs': ({ url }) => {
			const cursor = url.searchParams.get('cursor');
			if (cursor === failAt) {
				failAt = undefined;
				return jsonError('UNAVAILABLE', 'Offline', 503);
			}
			return { items: [], next_cursor: String(Number(cursor) + 1) };
		},
	});
	const mount = () => renderHookWithClient(() => useProjectRuns('p', filters, 'entry'), { client });
	const history = mount();
	await waitFor(() => expect(history.result.current.hasNextPage).toBe(true));
	for (let i = 1; i < batches; i++) {
		await act(async () => {
			await history.result.current.fetchNextPage();
		});
	}
	await waitFor(() => expect(history.result.current.data?.pages).toHaveLength(batches));
	expect(calls).toHaveLength(batches * 3);
	calls.length = 0;
	return {
		client,
		history,
		mount,
		calls,
		failOnceAt: (cursor: string) => {
			failAt = cursor;
		},
	};
}

it.each(['remount', 'focus', 'invalidation'] as const)(
	'bounds automatic scans after %s and resumes at the refreshed cursor',
	async (trigger) => {
		const { client, history, mount, calls } = await loadHistory(10);
		let { result } = history;
		if (trigger === 'remount') history.unmount();
		if (trigger === 'invalidation') {
			await act(() => client.invalidateQueries(project));
		} else {
			act(() => {
				client.setQueriesData(project, (data) => data, { updatedAt: Date.now() - 61_000 });
			});
			if (trigger === 'remount') result = mount().result;
			else window.dispatchEvent(new Event('visibilitychange'));
		}
		await waitFor(() => {
			expect(calls.length).toBeGreaterThan(0);
			expect(client.isFetching(project)).toBe(0);
		});
		const queries = () => calls.map(({ url }) => Object.fromEntries(url.searchParams));
		expect(queries()).toEqual([filters, { ...filters, cursor: '1' }, { ...filters, cursor: '2' }]);
		await act(async () => {
			await result.current.fetchNextPage();
		});
		expect(queries().slice(3)).toEqual(['3', '4', '5'].map((cursor) => ({ ...filters, cursor })));
	},
);

it('keeps cached batches on a partial refresh failure and retries from the start', async () => {
	const { client, history, calls, failOnceAt } = await loadHistory(3);
	failOnceAt('1');
	await act(() => client.invalidateQueries(project));
	await waitFor(() => expect(history.result.current.isRefetchError).toBe(true));
	expect(history.result.current.data?.pages).toHaveLength(3);
	await act(async () => {
		await history.result.current.refetch();
	});
	expect(calls.map(({ url }) => url.searchParams.get('cursor'))).toEqual([
		null,
		'1',
		null,
		'1',
		'2',
	]);
	await waitFor(() => expect(history.result.current.isSuccess).toBe(true));
});
