import { isRecord } from '@marimo-hub/core/validation';
import { APP_HEARTBEAT_INTERVAL_MS } from '@marimo-hub/core/constants';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiClient, apiData, ApiRequestError } from '@/api/client';
import { usePreviewQuery } from '@/api/previews';
import { previewKeys } from '@/api/queryKeys';
import { SESSION_LIFECYCLE_TIMEOUT_MS, useCapabilitiesQuery } from '@/api/hooks';
import { leaveAppVisit } from '@/api/sessionVisits';
import {
	EDITOR_HEARTBEAT_INTERVAL_MS,
	SESSION_STATUS_INTERVAL_MS,
	sessionStartPollDelayMs,
	sessionStartupDeadlineMs,
} from '@/lib/sessions';

type Runtime = {
	userId: string;
	startedAt: number;
	nid: string;
	sid: string;
	mode: 'app' | 'edit';
	version?: string;
	assignment?: { visit_id: string; generation: string };
};
function isTerminalSessionError(error: unknown): boolean {
	return (
		error instanceof ApiRequestError &&
		error.status !== undefined &&
		[403, 404, 409].includes(error.status)
	);
}

function isEndedSession(session: { status: string; sandbox_url?: string } | undefined): boolean {
	return (
		!!session &&
		(session.status === 'running' ? !session.sandbox_url : session.status !== 'starting')
	);
}

function readRuntime(key: string, userId: string): Runtime | null {
	try {
		const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
		return isRecord(value) &&
			typeof value.nid === 'string' &&
			typeof value.sid === 'string' &&
			value.userId === userId &&
			value.mode === 'edit'
			? {
					userId,
					mode: value.mode,
					sid: value.sid,
					nid: value.nid,
					version: typeof value.version === 'string' ? value.version : undefined,
					startedAt: Date.now(),
				}
			: null;
	} catch {
		return null;
	}
}

export function usePreviewSession(pid: string, nid: string, previewId: string, userId: string) {
	const storageKey = `preview-session:${userId}:${pid}:${nid}:${previewId}`;
	const [runtime, setRuntime] = useState<Runtime | null>(() => readRuntime(storageKey, userId));
	const [timedOutRuntime, setTimedOutRuntime] = useState<Runtime | null>(null);
	const present = useRef(true);
	const releaseVisit = useRef<(() => void) | null>(null);
	useLayoutEffect(() => {
		present.current = true;
		const leave = () => {
			present.current = false;
			releaseVisit.current?.();
		};
		const onPageHide = (event: PageTransitionEvent) => {
			if (!event.persisted) leave();
		};
		window.addEventListener('pagehide', onPageHide);
		return () => {
			leave();
			releaseVisit.current = null;
			window.removeEventListener('pagehide', onPageHide);
		};
	}, []);
	const lastHeartbeat = useRef<{ runtime: Runtime | null; at: number } | null>(null);
	const startupTimedOut = !!runtime && timedOutRuntime === runtime;
	const preview = usePreviewQuery(pid, nid, previewId);
	const { refetch: refetchPreview } = preview;
	const [preparationError, setPreparationError] = useState<string | null>(null);
	const prepare = async () => {
		try {
			await apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/previews/{prid}/prepare', {
					params: { path: { pid, nid, prid: previewId } },
				}),
			);
			setPreparationError(null);
			await refetchPreview();
		} catch {
			setPreparationError('Unable to request preparation. Try again.');
		}
	};
	const lazy = preview.data?.eager === false;
	const canPrepare = !!(preview.data?.can.app || preview.data?.can.edit);
	// A visit must not restart a failed preview, or each page view would reset its failure cap;
	// "Prepare latest" is the explicit retry.
	const visitFailed = useEffectEvent(() => preview.data?.preparation === 'failed');
	useEffect(() => {
		if (!lazy || !canPrepare || visitFailed()) return;
		let active = true;
		void apiData(
			apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/previews/{prid}/prepare', {
				params: { path: { pid, nid, prid: previewId } },
			}),
		)
			.then(() => {
				if (active) return refetchPreview();
			})
			.catch(() => {
				if (active) setPreparationError('Unable to request preparation. Try again.');
			});
		return () => {
			active = false;
		};
	}, [pid, nid, previewId, lazy, canPrepare, refetchPreview]);
	const capabilities = useCapabilitiesQuery();
	const heartbeatInterval =
		runtime?.mode === 'app'
			? (capabilities.data?.app_pool?.heartbeat_interval_seconds ??
					APP_HEARTBEAT_INTERVAL_MS / 1000) * 1000
			: EDITOR_HEARTBEAT_INTERVAL_MS;
	const start = useMutation({
		mutationFn: async (mode: 'app' | 'edit') => {
			if (runtime?.mode === 'edit') {
				await apiData(
					apiClient.DELETE('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}', {
						params: {
							path: { pid, nid: runtime.nid, sid: runtime.sid },
							query: { wait: 'true' },
						},
						timeout: SESSION_LIFECYCLE_TIMEOUT_MS,
					}),
				).catch((error: unknown) => {
					if (!isTerminalSessionError(error)) throw error;
				});
				if (readRuntime(storageKey, userId)?.sid === runtime.sid) {
					try {
						sessionStorage.removeItem(storageKey);
					} catch {
						// Browser storage can be unavailable.
					}
				}
				setRuntime(null);
				if (!present.current) throw new DOMException('Preview closed', 'AbortError');
			}

			return apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/previews/{prid}/sessions', {
					params: { path: { pid, nid, prid: previewId } },
					body: { mode, ...(mode === 'app' ? { app_visit_id: crypto.randomUUID() } : {}) },
					timeout: SESSION_LIFECYCLE_TIMEOUT_MS,
				}),
			);
		},
		onSuccess: (session, mode) => {
			if (mode === 'app' && !present.current) {
				leaveAppVisit(pid, session.notebook_id, session);
				return;
			}
			releaseVisit.current?.();
			releaseVisit.current =
				mode === 'app' ? () => leaveAppVisit(pid, session.notebook_id, session) : null;
			const next: Runtime = {
				userId,
				startedAt: Date.now(),
				nid: session.notebook_id,
				sid: session.session_id,
				mode,
				version: session.origin?.revision_id,
				assignment: session.app_assignment,
			};
			setRuntime(next);
			try {
				if (mode === 'edit') sessionStorage.setItem(storageKey, JSON.stringify(next));
				else sessionStorage.removeItem(storageKey);
			} catch {
				// Storage can be unavailable or full; the session still runs without resume support.
			}
		},
	});
	const session = useQuery({
		queryKey: previewKeys.session(
			userId,
			pid,
			previewId,
			runtime
				? {
						notebookId: runtime.nid,
						sessionId: runtime.sid,
						visitId: runtime.assignment?.visit_id,
					}
				: undefined,
		),
		queryFn: async () => {
			const params = { path: { pid, nid: runtime!.nid, sid: runtime!.sid } };
			if (
				runtime?.mode === 'edit' &&
				lastHeartbeat.current?.runtime === runtime &&
				Date.now() - lastHeartbeat.current.at < heartbeatInterval
			) {
				return apiData(
					apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}', { params }),
				);
			}
			const response = await apiData(
				apiClient.POST('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}/heartbeat', {
					params,
					...(runtime?.assignment ? { body: runtime.assignment } : {}),
				}),
			);
			lastHeartbeat.current = { runtime, at: Date.now() };
			return response;
		},
		enabled: !!runtime && !!preview.data && !preview.isError && !startupTimedOut,
		refetchInterval: (query) =>
			isTerminalSessionError(query.state.error) || isEndedSession(query.state.data)
				? false
				: query.state.data?.status === 'running'
					? runtime?.mode === 'app'
						? heartbeatInterval
						: SESSION_STATUS_INTERVAL_MS
					: // Counts restart with each runtime because the key is per session; a 0 ms
						// interval would disable polling, hence the floor of one attempt.
						sessionStartPollDelayMs(
							Math.max(1, query.state.dataUpdateCount + query.state.errorUpdateCount),
							runtime ? Date.now() - runtime.startedAt : 0,
						),
		refetchIntervalInBackground: true,
		retry: false,
		gcTime: 0,
	});
	const sessionEnded = isTerminalSessionError(session.error) || isEndedSession(session.data);
	const startupTimeoutMs = sessionStartupDeadlineMs(
		capabilities.data?.sandbox_startup_timeout_seconds,
	);
	useEffect(() => {
		if (!runtime || sessionEnded || session.data?.status === 'running' || startupTimedOut) return;
		const timer = window.setTimeout(
			() => setTimedOutRuntime(runtime),
			Math.max(0, runtime.startedAt + startupTimeoutMs - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [runtime, sessionEnded, session.data?.status, startupTimedOut, startupTimeoutMs]);
	const sandboxUrl =
		!sessionEnded && !startupTimedOut && !preview.isError && session.data?.status === 'running'
			? session.data.sandbox_url
			: undefined;
	return {
		prepare,
		preparationError,
		preview,
		runtime,
		start,
		session,
		sessionEnded,
		startupTimedOut,
		sandboxUrl,
	};
}
