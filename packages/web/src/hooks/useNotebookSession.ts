import { SessionKeptRunningError } from '@/api/sessionStop';
import { errorMessage } from '@/lib/errors';
import { prefetchMarimoAssets } from '@/lib/marimoAssets';
import { useSandboxPreconnect } from './useSandboxPreconnect';
import { leaveAppVisit } from '@/api/sessionVisits';
import { MAX_TIMER_DELAY_MS } from '@marimo-hub/core/async';
import { APP_HEARTBEAT_INTERVAL_MS } from '@marimo-hub/core/constants';
import { useSessionHeartbeat } from './useSessionHeartbeat';
import { useAsyncLoop } from './useAsyncLoop';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { RetainedEditorContext } from '@/context/RetainedEditorContext';
import { apiClient, apiData, ApiRequestError } from '@/api/client';
import {
	getEditorSessionState,
	useRestartApp,
	useStartSession,
	useStartSessionWithDefault,
	useStopSession,
} from '@/api/hooks';
import { isNotFoundError } from '@/api/request';
import { useGeneration } from '@/hooks/useGeneration';
import type { Session } from '@/types';
import type { SandboxStartupSnapshot } from '@marimo-hub/core/ports/sandbox';
import { sessionStartPollDelayMs, sessionStartupDeadlineMs } from '@/lib/sessions';

const DEFAULT_APP_HEARTBEAT_INTERVAL_SECONDS = APP_HEARTBEAT_INTERVAL_MS / 1000;

/** Startup-timeout fallback when capabilities are unavailable (server default). */
const DEFAULT_STARTUP_TIMEOUT_S = 120;

export interface SessionError {
	message: string;
	/** The API error code (e.g. `FORBIDDEN`), when the failure was an API error. */
	code?: string;
	kind: 'request' | 'startup' | 'access';
	generic?: boolean;
}

function toSessionError(err: unknown): SessionError {
	return {
		message: errorMessage(err),
		code: err instanceof ApiRequestError ? err.code : undefined,
		kind: 'request',
	};
}

/** `receivedAt` is the client clock when this phase/attempt arrived; `started_at` is the server's. */
export type StartupProgressView = SandboxStartupSnapshot & { receivedAt: number };

/** Why a watched session stopped being renderable — see `ended` below. */
export type SessionEnded = Session['status'] | 'gone' | 'access_lost' | 'takeover';

export interface NotebookSession {
	startup: StartupProgressView | undefined;
	session: Session | null;
	diagnosticSession: Session | null;
	error: SessionError | null;
	/** Provisioning: the start request is in flight, or the kernel is booting. */
	isProvisioning: boolean;
	isRecoveringStop: boolean;
	/** Running with a usable preview URL. */
	isRunning: boolean;
	/** The sandbox iframe URL once running, or while the saved notebook shows during startup. */
	sandboxUrl: string | undefined;
	/** The frame shows the saved notebook and connects by itself once the sandbox runs. */
	showsSavedNotebook: boolean;
	/** Return to the startup view: the frame could not show the saved notebook. */
	dismissSavedNotebook: () => void;
	/**
	 * The session ended underneath the page (stopped, taken over, expired, or
	 * failed). Carries the last-seen terminal status —
	 * `'gone'` when the record had already been reaped, `'access_lost'` when the
	 * app runs on without this caller. Render the terminal panel, never an error
	 * toast loop.
	 */
	ended: SessionEnded | null;
	endedByUserId: string | null;
	/** (Re)start the session — fired once on mount and again by the retry button. */
	start: () => void;
	startPersistent: () => void;
	startWithDefault: () => void;
	defaultRetryAttempted: boolean;
	/** Stop the current session (saves files, tears down the sandbox). */
	stop: () => Promise<boolean>;
	/** Replace the selected app sandbox or restart the editor, then re-enter through admission. */
	restart: () => void;
	acknowledgeWorkingBranchSave: (sessionId: string, versionId: string) => void;
}

/** Synchronize a notebook page with session startup, presence, and termination. */
export function useNotebookSession(
	projectId: string,
	notebookId: string,
	{
		enabled = true,
		mode = 'edit',
		editIntent,
		startupTimeoutSeconds,
		marimoAssetUrl,
		appHeartbeatIntervalSeconds = DEFAULT_APP_HEARTBEAT_INTERVAL_SECONDS,
	}: {
		enabled?: boolean;
		mode?: 'edit' | 'app';
		editIntent?: 'temporary';
		/** Fail startup after this deployment timeout plus the grace in `sessionStartupDeadlineMs`. */
		startupTimeoutSeconds?: number;
		marimoAssetUrl?: string;
		appHeartbeatIntervalSeconds?: number;
	} = {},
): NotebookSession {
	const startSession = useStartSession(projectId, notebookId, mode, editIntent);
	const startPersistentSession = useStartSession(projectId, notebookId, mode);
	const startDefaultSession = useStartSessionWithDefault(projectId, notebookId, mode, editIntent);
	// Stop/restart failures render inline (session panel), never as a toast.
	const stopSession = useStopSession(projectId, notebookId, { suppressErrorToast: true });
	const restartApp = useRestartApp(projectId, notebookId, { suppressErrorToast: true });

	const [session, setSession] = useState<Session | null>(null);
	useSandboxPreconnect(session?.sandbox_url);
	const [diagnosticSession, setDiagnosticSession] = useState<Session | null>(null);
	const [error, setError] = useState<SessionError | null>(null);
	const [ended, setEnded] = useState<SessionEnded | null>(null);
	const [endedByUserId, setEndedByUserId] = useState<string | null>(null);
	const [defaultRetryAttempted, setDefaultRetryAttempted] = useState(false);
	// StrictMode can orphan the mutation observer during its mount/remount cycle,
	// leaving `startSession.isPending` stuck. Track this request independently.
	const [admissionPhase, setAdmissionPhase] = useState<'starting' | 'recovering' | null>(null);
	const [startup, setStartup] = useState<StartupProgressView>();
	const [savedNotebookUrl, setSavedNotebookUrl] = useState<string>();
	// Keep the loading panel visible while teardown or replacement precedes admission.
	const [restarting, setRestarting] = useState(false);
	const sessionRef = useRef<Session | null>(null);
	const mountedRef = useRef(true);
	const startedRef = useRef(false);
	// Bumped by every start/stop/restart: a poll issued before one still lands
	// afterwards, re-arming the dying session or failing the fresh one.
	const generation = useGeneration();
	const admissionRef = useRef<AbortController | undefined>(undefined);
	const invalidateSession = useCallback(() => {
		admissionRef.current?.abort();
		admissionRef.current = undefined;
		return generation.bump();
	}, [generation]);
	// When this client began watching a still-`starting` session (client clock, so
	// server/client skew can't fail a fresh start). Null while nothing is starting.
	const startingSinceRef = useRef<number | null>(null);

	// The state and the ref must move together: the ref is what handlers entered
	// under an older render read, so a `setSession` without it re-arms a session
	// the user has already left behind.
	const commitSession = useCallback((next: Session | null) => {
		setDiagnosticSession(null);
		// Polls for the same startup must not reset its timeout.
		if (next?.status !== 'starting') {
			startingSinceRef.current = null;
		} else if (
			startingSinceRef.current === null ||
			sessionRef.current?.session_id !== next.session_id
		) {
			startingSinceRef.current = Date.now();
		}
		let committed =
			next && next.session_id === sessionRef.current?.session_id && !next.app_assignment
				? { ...next, app_assignment: sessionRef.current.app_assignment }
				: next;
		const acknowledged = sessionRef.current?.working_branch_version_id;
		// A poll started before save completion must not erase the acknowledged baseline.
		if (
			committed &&
			committed.session_id === sessionRef.current?.session_id &&
			acknowledged &&
			(!committed.working_branch_version_id || committed.working_branch_version_id < acknowledged)
		) {
			committed = { ...committed, working_branch_version_id: acknowledged };
		}
		sessionRef.current = committed;
		setSession(committed);
	}, []);

	// A missing URL can mean revoked access or an expired pool assignment.
	const concludeAccessLost = useCallback(
		(admitted = false) => {
			invalidateSession();
			commitSession(null);
			if (mode === 'app') setEnded(admitted ? 'expired' : 'access_lost');
			else
				setError({
					message: 'You no longer have access to this session.',
					code: 'FORBIDDEN',
					kind: 'access',
				});
		},
		[mode, commitSession, invalidateSession],
	);

	const handleStopError = useCallback(
		(error: unknown) => {
			if (!(error instanceof SessionKeptRunningError)) {
				setError(toSessionError(error));
			} else if (error.session.status === 'expired' || !error.session.can.attach) {
				commitSession(null);
				setError({
					kind: 'request',
					message:
						'The editor still holds unsaved changes. Select Retry to review the save options.',
				});
			} else {
				commitSession(error.session);
				setError(null);
			}
		},
		[commitSession],
	);

	const startWithMutation = useCallback(
		(mutation: typeof startSession) => {
			setDiagnosticSession(null);
			const gen = invalidateSession();
			const controller = new AbortController();
			admissionRef.current = controller;
			setError(null);
			setEnded(null);
			setEndedByUserId(null);
			setAdmissionPhase('starting');
			setStartup(undefined);
			setSavedNotebookUrl(undefined);
			void prefetchMarimoAssets(marimoAssetUrl);
			// Separate attempts need separate visits so late cleanup cannot release the winner.
			void mutation
				.mutateAsync({
					visitId: mode === 'app' ? crypto.randomUUID() : undefined,
					onProgress: (progress) => {
						if (mountedRef.current && generation.isCurrent(gen) && !controller.signal.aborted)
							setStartup((previous) => ({
								...progress,
								receivedAt:
									previous?.phase === progress.phase && previous.attempt === progress.attempt
										? previous.receivedAt
										: Date.now(),
							}));
					},
					onEditorPage: (url) => {
						if (mountedRef.current && generation.isCurrent(gen) && !controller.signal.aborted)
							setSavedNotebookUrl(url);
					},
					timeoutMs: sessionStartupDeadlineMs(startupTimeoutSeconds ?? DEFAULT_STARTUP_TIMEOUT_S),
					signal: controller.signal,
				})
				.then(
					(data) => {
						if (!mountedRef.current || !generation.isCurrent(gen)) {
							leaveAppVisit(projectId, notebookId, data);
							return;
						}
						setAdmissionPhase(null);
						if (data.status === 'running' && !data.sandbox_url) {
							concludeAccessLost(data.can?.attach ?? false);
							return;
						}
						commitSession(data);
					},
					async (err: unknown) => {
						if (!mountedRef.current || controller.signal.aborted || !generation.isCurrent(gen))
							return;

						if (
							mode === 'edit' &&
							err instanceof ApiRequestError &&
							['CONFLICT', 'EDIT_SESSION_RETIRING'].includes(err.code)
						) {
							setAdmissionPhase('recovering');
							const state = await getEditorSessionState(
								projectId,
								notebookId,
								controller.signal,
							).catch(() => null);
							if (!mountedRef.current || !generation.isCurrent(gen)) return;
							if (state?.recoverable_session_id) {
								try {
									await stopSession.mutateAsync({
										recoverSessionId: state.recoverable_session_id,
										signal: controller.signal,
									});
									if (controller.signal.aborted || !generation.isCurrent(gen)) return;
									commitSession(null);
									setEnded('terminated');
								} catch (error) {
									if (controller.signal.aborted || !generation.isCurrent(gen)) return;
									handleStopError(error);
								} finally {
									if (!controller.signal.aborted && generation.isCurrent(gen))
										setAdmissionPhase(null);
								}
								return;
							}
						}
						setAdmissionPhase(null);
						setError(toSessionError(err));
					},
				);
		},
		[
			concludeAccessLost,
			handleStopError,
			commitSession,
			generation,
			invalidateSession,
			stopSession,
			projectId,
			notebookId,
			mode,
			marimoAssetUrl,
			startupTimeoutSeconds,
		],
	);

	const start = useCallback(() => {
		startWithMutation(startSession);
	}, [startWithMutation, startSession]);
	const startPersistent = useCallback(() => {
		startedRef.current = true;
		startWithMutation(startPersistentSession);
	}, [startWithMutation, startPersistentSession]);
	const startWithDefault = useCallback(() => {
		setDefaultRetryAttempted(true);
		startWithMutation(startDefaultSession);
	}, [startWithMutation, startDefaultSession]);

	const stop = useCallback(async (): Promise<boolean> => {
		const s = sessionRef.current;
		const gen = invalidateSession();
		setAdmissionPhase(null);
		setRestarting(false);
		if (restarting) {
			commitSession(null);
			return true;
		}
		if (!s) return true;
		try {
			await stopSession.mutateAsync(s.session_id);
			if (!generation.isCurrent(gen)) return false;
			commitSession(null);
			return true;
		} catch (err) {
			if (!generation.isCurrent(gen)) return false;
			if (isNotFoundError(err)) {
				commitSession(null);
				return true;
			}
			handleStopError(err);
			return false;
		}
	}, [stopSession, handleStopError, commitSession, generation, invalidateSession, restarting]);

	const restart = useCallback(() => {
		const s = sessionRef.current;
		const gen = invalidateSession();
		setError(null);
		setEnded(null);
		setEndedByUserId(null);
		if (s) {
			if (mode === 'app') commitSession(null);
			setRestarting(true);
			const mutation = mode === 'app' ? restartApp : stopSession;
			mutation.mutate(s.session_id, {
				onSuccess: () => {
					if (!mountedRef.current || !generation.isCurrent(gen)) return;
					setRestarting(false);
					start();
				},
				onError: (err) => {
					if (!mountedRef.current || !generation.isCurrent(gen)) return;
					setRestarting(false);
					// Already gone (stopped/reaped underneath us): the restart intent
					// still holds, so start fresh.
					if (mode !== 'app' && isNotFoundError(err)) {
						start();
						return;
					}
					handleStopError(err);
				},
			});
		} else {
			start();
		}
	}, [
		stopSession,
		restartApp,
		mode,
		start,
		handleStopError,
		commitSession,
		generation,
		invalidateSession,
	]);

	// Start once, on the first enabled render (guarded so strict-mode's
	// double-invoke doesn't provision two sandboxes).
	useEffect(() => {
		if (!enabled || startedRef.current) return;
		startedRef.current = true;
		start();
	}, [enabled, start]);

	const startFailedMessage =
		mode === 'app' ? 'The app failed to start.' : 'The kernel failed to start.';

	const failStart = useCallback(
		(failure?: Session['error'], code?: string, failedSession?: Session) => {
			// Terminal: invalidate in-flight polls so a late `running` response
			// cannot resurrect the session after the failure is shown.
			invalidateSession();
			setError(
				failure
					? { message: failure.message, code: failure.code, kind: 'startup' }
					: {
							message: startFailedMessage,
							...(code ? { code } : {}),
							kind: 'startup',
							generic: true,
						},
			);
			commitSession(null);
			setDiagnosticSession(failedSession ?? null);
		},
		[startFailedMessage, commitSession, invalidateSession],
	);

	// Ignore stale responses. Retry request failures except 404 on the next tick.
	// The promise settles once the response has been handled and never rejects.
	const pollSession = useCallback(
		(
			sessionId: string,
			onNext: (next: Session) => void,
			onGone: () => void,
			isLive: () => boolean = () => true,
			signal?: AbortSignal,
		): Promise<void> => {
			const gen = generation.current();
			const current = () => generation.isCurrent(gen) && isLive();
			return apiData(
				apiClient.GET('/api/v1/projects/{pid}/notebooks/{nid}/sessions/{sid}', {
					signal,
					timeout: 25_000,
					params: {
						path: { pid: projectId, nid: notebookId, sid: sessionId },
						query: { wait: 20 },
					},
				}),
			)
				.then((next) => {
					if (current()) onNext(next);
				})
				.catch((err: unknown) => {
					if (current() && isNotFoundError(err)) onGone();
				});
		},
		[projectId, notebookId, generation],
	);

	// A lost provisioning request can leave the record starting indefinitely. Returns the
	// ms left before the deadline, or null once startup is over or has been failed.
	const enforceStartupDeadline = (): number | null => {
		// These timers can fire after a commit but before its re-render, so read the ref.
		const session = sessionRef.current;
		if (session?.status !== 'starting' || startingSinceRef.current === null) return null;
		// Match the server's timeout message, which excludes the grace period.
		const timeoutSeconds = startupTimeoutSeconds ?? DEFAULT_STARTUP_TIMEOUT_S;
		const remaining =
			sessionStartupDeadlineMs(timeoutSeconds) - (Date.now() - startingSinceRef.current);
		if (remaining >= 0) return remaining;
		failStart(
			{
				code: 'STARTUP_TIMEOUT',
				message: `${mode === 'app' ? 'The app' : 'The kernel'} did not start within ${timeoutSeconds}s.`,
			},
			undefined,
			session,
		);
		return null;
	};

	// Reused sessions can return before provisioning finishes, so watch them until ready.
	const pollStartingSession = (
		sessionId: string,
		isLive: () => boolean,
		signal: AbortSignal,
	): Promise<void> => {
		const current = sessionRef.current;
		if (current?.session_id !== sessionId || current.status !== 'starting')
			return Promise.resolve();
		return pollSession(
			sessionId,
			(next) => {
				if (next.status === 'running' && !next.sandbox_url) {
					concludeAccessLost(next.can?.attach ?? false);
				} else if (next.status === 'running' || next.status === 'starting') {
					commitSession(next);
				} else if (next.status !== 'terminating') {
					failStart(next.error, undefined, next.status === 'failed' ? next : undefined);
				}
			},
			// The record vanished mid-start (reaped, or the notebook deleted).
			() => failStart(undefined, 'NOT_FOUND'),
			isLive,
			signal,
		);
	};
	const startingSessionId = session?.status === 'starting' ? session.session_id : null;
	const onLoopError = (error: Error) => setError(toSessionError(error));
	useAsyncLoop({
		key: startingSessionId,
		initial: 0,
		delay: (attempt) => {
			const since = startingSinceRef.current;
			return sessionStartPollDelayMs(attempt, since === null ? 0 : Date.now() - since);
		},
		step: async (attempt, signal) => {
			await pollStartingSession(startingSessionId!, () => !signal.aborted, signal);
			return attempt + 1;
		},
		onError: onLoopError,
	});
	// A hung request must not postpone the deadline; read current capabilities each time it fires.
	useAsyncLoop({
		key: startingSessionId,
		initial: 0,
		delay: (remaining) => remaining,
		step: async () => {
			const remaining = enforceStartupDeadline();
			return remaining === null ? null : Math.min(Math.ceil(remaining) + 1, MAX_TIMER_DELAY_MS);
		},
		onError: onLoopError,
	});

	const concludeSession = useCallback(
		(status: SessionEnded, endedBy: string | null = null) => {
			invalidateSession();
			commitSession(null);
			setEnded(status);
			setEndedByUserId(endedBy);
		},
		[commitSession, invalidateSession],
	);

	const updateRunningSession = useCallback(
		(next: Session) => {
			if (next.stop && next.stop.outcome !== 'stopped') {
				commitSession(next);
			} else if (next.status === 'running') {
				if (next.sandbox_url) commitSession(next);
				else concludeAccessLost(next.can?.attach ?? false);
			} else if (next.status !== 'starting') {
				concludeSession(
					next.ended_reason === 'takeover' ? 'takeover' : next.status,
					next.ended_by_user_id ?? null,
				);
				if (next.status === 'failed') setDiagnosticSession(next);
			}
		},
		[commitSession, concludeAccessLost, concludeSession],
	);

	const heartbeatActive =
		session?.status === 'running' ||
		(!!session?.stop && session.stop.outcome !== 'stopped') ||
		(mode === 'app' && session?.status === 'starting');

	useSessionHeartbeat({
		pid: projectId,
		nid: notebookId,
		sid: heartbeatActive ? session?.session_id : undefined,
		appIntervalSeconds: mode === 'app' ? appHeartbeatIntervalSeconds : undefined,
		assignment: mode === 'app' ? session?.app_assignment : undefined,
		generation,
		onSession: updateRunningSession,
		onEnded: (reason) => (reason === 'forbidden' ? concludeAccessLost() : concludeSession(reason)),
		onError: onLoopError,
	});

	useEffect(() => {
		mountedRef.current = true;
		const leave = () => {
			if (mode === 'app') leaveAppVisit(projectId, notebookId, sessionRef.current);
		};
		const onPageHide = (event: PageTransitionEvent) => {
			if (!event.persisted) leave();
		};
		window.addEventListener('pagehide', onPageHide);
		return () => {
			mountedRef.current = false;
			// StrictMode reconnects effects before this microtask; a real departure cancels admission.
			queueMicrotask(() => {
				if (!mountedRef.current) admissionRef.current?.abort();
			});
			window.removeEventListener('pagehide', onPageHide);
			leave();
		};
	}, [mode, projectId, notebookId]);

	const acknowledgeWorkingBranchSave = useCallback(
		(sessionId: string, versionId: string) => {
			const current = sessionRef.current;
			if (!mountedRef.current || current?.session_id !== sessionId || current.status !== 'running')
				return;
			if (current.working_branch_version_id && current.working_branch_version_id >= versionId)
				return;
			commitSession({ ...current, working_branch_version_id: versionId });
		},
		[commitSession],
	);

	const isProvisioning = restarting || admissionPhase !== null || session?.status === 'starting';
	useEffect(() => {
		if (isProvisioning) void prefetchMarimoAssets(marimoAssetUrl);
	}, [isProvisioning, marimoAssetUrl]);
	const isRunning =
		(session?.status === 'running' || (!!session?.stop && session.stop.outcome !== 'stopped')) &&
		!!session?.sandbox_url;
	// Only this client's own start request announces the page, so it never outlives that request.
	const showsSavedNotebook =
		!isRunning && admissionPhase === 'starting' && !error && !!savedNotebookUrl;
	const dismissSavedNotebook = useCallback(() => setSavedNotebookUrl(undefined), []);
	const reportRetentionReady = useContext(RetainedEditorContext);
	useEffect(
		() => reportRetentionReady?.(isRunning ? session?.session_id : undefined),
		[isRunning, session?.session_id, reportRetentionReady],
	);

	return {
		acknowledgeWorkingBranchSave,
		startup: admissionPhase === 'starting' ? startup : undefined,
		isRecoveringStop: admissionPhase === 'recovering',
		session,
		diagnosticSession,
		error,
		isProvisioning,
		isRunning,
		sandboxUrl: isRunning
			? session?.sandbox_url
			: showsSavedNotebook
				? savedNotebookUrl
				: undefined,
		showsSavedNotebook,
		dismissSavedNotebook,
		ended,
		endedByUserId,
		start,
		startPersistent,
		startWithDefault,
		defaultRetryAttempted,
		stop,
		restart,
	};
}
