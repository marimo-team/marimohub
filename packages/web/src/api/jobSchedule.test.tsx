import { act } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { jsonError, jsonOk, renderHookWithClient } from '@/test/render';
import { useJobSchedulePreview } from './jobSchedule';

const schedule = { cron: '* * * * *', timezone: 'UTC' };

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

async function advance(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

it('refreshes at the next occurrence on the server clock and stops on failure', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2040-01-01T00:00:00Z'));
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			jsonOk({ evaluated_at: '2026-01-01T00:00:57.500Z', occurrences: ['2026-01-01T00:01:00Z'] }),
		)
		.mockResolvedValueOnce(
			jsonOk({ evaluated_at: '2026-01-01T00:01:00Z', occurrences: ['2026-01-01T00:02:00Z'] }),
		)
		.mockResolvedValueOnce(jsonError('UNAVAILABLE', 'Try again', 503));
	vi.stubGlobal('fetch', fetch);
	const { result } = renderHookWithClient(() => useJobSchedulePreview('p', 'n', schedule));
	await advance(2499);
	expect(fetch).toHaveBeenCalledOnce();
	await advance(2);
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(result.current.data?.occurrences).toEqual(['2026-01-01T00:02:00Z']);
	await advance(60_000);
	expect(fetch).toHaveBeenCalledTimes(3);
	expect(result.current.error?.message).toContain('Try again');
	await advance(120_000);
	expect(fetch).toHaveBeenCalledTimes(3);
});

it('cancels the pending refresh when the dialog closes', async () => {
	vi.useFakeTimers();
	const fetch = vi.fn().mockResolvedValueOnce(
		jsonOk({
			evaluated_at: '2026-01-01T00:00:59Z',
			occurrences: ['2026-01-01T00:01:00Z'],
		}),
	);
	vi.stubGlobal('fetch', fetch);
	const { unmount } = renderHookWithClient(() => useJobSchedulePreview('p', 'n', schedule));
	await advance(500);
	unmount();
	await advance(1000);
	expect(fetch).toHaveBeenCalledOnce();
});

it.each([{ occurrences: [] }, { occurrences: ['2030-01-01T00:00:00Z'] }])(
	'does not poll rapidly for empty or distant previews %j',
	async ({ occurrences }) => {
		vi.useFakeTimers();
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(jsonOk({ evaluated_at: '2026-01-01T00:00:00Z', occurrences }));
		vi.stubGlobal('fetch', fetch);
		renderHookWithClient(() => useJobSchedulePreview('p', 'n', schedule));
		await advance(300_000);
		expect(fetch).toHaveBeenCalledOnce();
	},
);
