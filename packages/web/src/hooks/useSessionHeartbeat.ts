import { useMemo } from 'react';
import { apiClient, apiData, ApiRequestError } from '@/api/client';
import { isNotFoundError } from '@/api/request';
import { heartbeatRetryDelay } from '@/api/sessionRetryPolicy';
import { EDITOR_HEARTBEAT_INTERVAL_MS } from '@/lib/sessions';
import type { Session } from '@/types';
import { useAsyncLoop } from './useAsyncLoop';
import type { Generation } from './useGeneration';

export function useSessionHeartbeat({
	pid,
	nid,
	sid,
	appIntervalSeconds,
	assignment,
	immediate = false,
	generation,
	onSession,
	onEnded,
	onError,
}: {
	pid: string;
	nid: string;
	sid?: string;
	appIntervalSeconds?: number;
	assignment?: Session['app_assignment'];
	immediate?: boolean;
	generation?: Generation;
	onSession: (session: Session) => void;
	onEnded: (reason: 'gone' | 'forbidden' | 'expired', error: Error) => void;
	onError: (error: Error) => void;
}) {
	const key = useMemo(
		() => (sid ? { pid, nid, sid, appIntervalSeconds } : null),
		[pid, nid, sid, appIntervalSeconds],
	);
	useAsyncLoop({
		key,
		initial: { first: true, failures: 0, retryAfter: 0 },
		delay: ({ first, failures, retryAfter }) => {
			if (first && immediate) return 0;
			const interval =
				appIntervalSeconds === undefined
					? EDITOR_HEARTBEAT_INTERVAL_MS
					: appIntervalSeconds * 1000 * (0.8 + Math.random() * 0.2);
			return heartbeatRetryDelay(failures, interval, retryAfter, Math.random());
		},
		step: async ({ failures }, signal) => {
			if (!sid) return null;
			const gen = generation?.current();
			const current = () => !signal.aborted && generation?.current() === gen;
			let next: Session;
			try {
				next = await apiData(
					apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}/heartbeat', {
						params: { path: { pid, nid, sid } },
						signal,
						timeout: 10_000,
						...(assignment && { body: assignment }),
					}),
				);
			} catch (error) {
				if (!current()) return { first: false, failures: 0, retryAfter: 0 };
				const reason =
					isNotFoundError(error) || (error instanceof ApiRequestError && error.status === 404)
						? 'gone'
						: error instanceof ApiRequestError && error.status === 403
							? 'forbidden'
							: error instanceof ApiRequestError && error.code === 'APP_ASSIGNMENT_EXPIRED'
								? 'expired'
								: undefined;
				if (reason && error instanceof Error) {
					onEnded(reason, error);
					return null;
				}
				return {
					first: false,
					failures: failures + 1,
					retryAfter: error instanceof ApiRequestError ? (error.retryAfterMs ?? 0) : 0,
				};
			}
			if (current()) onSession(next);
			return { first: false, failures: 0, retryAfter: 0 };
		},
		onError,
	});
}
