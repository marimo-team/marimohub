import {
	useAddMember,
	useDeleteNotebook,
	useDeleteProject,
	useProjectsQuery,
	useProjectRoster,
	refreshBrowseQueries,
	resetBrowseRefreshBudgetForTests,
	useBrowseCapabilityQuery,
	useBrowseTablePreview,
	useBrowseTablesQuery,
	useCapabilitiesQuery,
	useDataQuerySchemaQuery,
	useDownloadWorkspace,
	useEditorSessionQuery,
	useJobsQuery,
	useNotebookHtmlQuery,
	useNotebookQuery,
	useRestartApp,
	useRestartSession,
	useRunSandboxStartupTest,
	useStartSession,
	useStopSession,
	useSyncNotebookNow,
	useUpdateGitSource,
	useUpdateIntegration,
	useUpdateNotebook,
	useUpdateProject,
	useUserQuery,
	useUsersQuery,
	useUserSearchQuery,
	useVersionQuery,
} from './hooks';
import { useCancelJobRun } from './jobRunMutations';
import { useJobRunQuery, useJobRunsQuery } from './jobRuns';
import { conversationKeys, useChatSkills, useDecidePermission } from './conversations';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { jsonError, jsonOk, renderHookWithClient } from '@/test/render';
import { deferred } from '@/test/deferred';
import { appKeys, browseKeys, jobKeys, notebookKeys, projectKeys, sessionKeys } from './queryKeys';

const PID = 'proj-1';
const NID = 'nb-1';
const session = {
	project_id: PID,
	notebook_id: NID,
	started_at: new Date(0).toISOString(),
	last_heartbeat: new Date(0).toISOString(),
	can: { attach: true, stop: true },
	mode: 'edit',
	status: 'running',
};

type FetchHandler = (url: RequestInfo | URL, init?: RequestInit | Request) => Promise<Response>;

function requestUrl(input: RequestInfo | URL): string {
	if (input instanceof Request) {
		const url = new URL(input.url);
		return `${url.pathname}${url.search}`;
	}
	return String(input);
}

/** Stub the network with a URL/method router; anything unrouted is a test bug. */
function stubFetch(handler: FetchHandler) {
	const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) =>
		handler(requestUrl(url), url instanceof Request ? url : init),
	);
	vi.stubGlobal('fetch', fetchMock);
	return fetchMock;
}

const urlsOf = (fetchMock: ReturnType<typeof stubFetch>) =>
	fetchMock.mock.calls.map(([url]) => requestUrl(url));

function requestOf(fetchMock: ReturnType<typeof stubFetch>, index = 0): Request {
	const [input, init] = fetchMock.mock.calls[index] ?? [];
	if (input === undefined) throw new Error('expected a request');
	return input instanceof Request
		? input
		: new Request(new URL(String(input), 'http://test.local'), init);
}

/** The query keys passed to `invalidateQueries`, in call order. */
function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): unknown[] {
	return spy.mock.calls.map((call) => (call[0] as { queryKey: unknown }).queryKey);
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('useProjectsQuery', () => {
	it.each(['http', 'network'] as const)(
		'rejects a partial roster after a %s failure and retries from the first page',
		async (failure) => {
			let fail = true;
			const fetchMock = stubFetch(async (input) => {
				const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
				if (cursor === null)
					return jsonOk({ items: [{ id: 'first', tags: ['ops'] }], next_cursor: 'page-2' });
				if (fail) {
					if (failure === 'network') throw new TypeError('Failed to fetch');
					return jsonError('INTERNAL_ERROR', 'Second page failed', 500);
				}
				return jsonOk({ items: [{ id: 'second', tags: ['ops/infra'] }], next_cursor: null });
			});
			const { result } = renderHookWithClient(
				() => useProjectsQuery({ tag_namespace: 'ops' }, { throwOnError: false }),
				{ toaster: false },
			);
			await waitFor(() => expect(result.current.isError).toBe(true));
			expect(result.current.data).toBeUndefined();
			expect(result.current.error).toBeInstanceOf(Error);
			fail = false;
			await act(async () => {
				await result.current.refetch();
			});
			await waitFor(() => expect(result.current.isSuccess).toBe(true));
			expect(result.current.data?.map((project) => project.id)).toEqual(['first', 'second']);
			expect(
				urlsOf(fetchMock).map((url) => new URL(url, 'http://localhost').searchParams.get('cursor')),
			).toEqual([null, 'page-2', null, 'page-2']);
			for (const url of urlsOf(fetchMock))
				expect(new URL(url, 'http://localhost').searchParams.get('tag_namespace')).toBe('ops');
		},
	);

	it.each([
		['same', 'same'],
		['a', 'b', 'a'],
	])('rejects a pagination cycle %j without publishing partial projects', async (...cursors) => {
		let page = 0;
		const fetchMock = stubFetch(async () =>
			jsonOk({
				items: [{ id: `project-${page}`, tags: ['ops'] }],
				next_cursor: cursors[page++] ?? null,
			}),
		);
		const { result } = renderHookWithClient(() => useProjectsQuery({}, { throwOnError: false }), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe(
			'Project listing did not advance; refusing a partial roster.',
		);
		expect(result.current.data).toBeUndefined();
		expect(fetchMock).toHaveBeenCalledTimes(cursors.length);
	});
});

describe('useUsersQuery', () => {
	it('dedupes and sorts ids so any input ordering shares one cache entry', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ a: { id: 'a' }, b: { id: 'b' } }));

		const { result } = renderHookWithClient(
			() => ({
				first: useUsersQuery(['b', 'a']),
				second: useUsersQuery(['a', 'b', 'a']),
			}),
			{ toaster: false },
		);

		await waitFor(() => expect(result.current.first.data).toBeDefined());
		expect(result.current.second.data).toBe(result.current.first.data);
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it('batches large user directories and merges identities across every response', async () => {
		const ids = Array.from({ length: 205 }, (_, index) => `user-${index}`);
		const directory = Object.fromEntries(
			ids.map((id) => [
				id,
				{ id, name: `Name ${id}`, email: `${id}@example.com`, picture_url: null },
			]),
		);
		const batches: string[][] = [];
		stubFetch(async (input) => {
			const batch = new URL(String(input), 'http://test.local').searchParams.get('ids')!.split(',');
			batches.push(batch);
			if (batch.length > 100) return jsonError('VALIDATION_ERROR', 'Too many ids', 422);
			return jsonOk(
				Object.fromEntries(batch.filter((id) => id in directory).map((id) => [id, directory[id]])),
			);
		});
		const { result } = renderHookWithClient(
			() => useUsersQuery([...ids, ids[0], undefined, 'unknown']),
			{ toaster: false },
		);

		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(batches.map((batch) => batch.length)).toEqual([100, 100, 6]);
		expect(batches.flat().sort()).toEqual([...ids, 'unknown'].sort());
		expect(result.current.data).toEqual(directory);
	});

	it('reports a failed batch instead of returning an incomplete directory', async () => {
		const ids = Array.from({ length: 101 }, (_, index) => `user-${index}`);
		stubFetch(async (input) => {
			const batch = new URL(String(input), 'http://test.local').searchParams.get('ids')!.split(',');
			return batch.length === 1
				? jsonError('SERVICE_UNAVAILABLE', 'Unavailable', 503)
				: jsonOk({ [batch[0]]: { id: batch[0] } });
		});
		const { result } = renderHookWithClient(() => useUsersQuery(ids), { toaster: false });

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.data).toBeUndefined();
	});

	it('filters out undefined ids and encodes the joined list', async () => {
		const fetchMock = stubFetch(async () => jsonOk({}));

		renderHookWithClient(() => useUsersQuery(['u2', undefined, 'u1', undefined]), {
			toaster: false,
		});

		await waitFor(() => expect(fetchMock).toHaveBeenCalled());
		expect(urlsOf(fetchMock)[0]).toBe('/api/v1/users?ids=u1%2Cu2');
	});

	it('does not fetch for an empty or all-undefined list', async () => {
		const fetchMock = stubFetch(async () => jsonOk({}));

		const { result } = renderHookWithClient(
			() => ({ empty: useUsersQuery([]), blank: useUsersQuery([undefined, undefined]) }),
			{ toaster: false },
		);

		await act(async () => {});
		expect(fetchMock).not.toHaveBeenCalled();
		expect(result.current.empty.data).toBeUndefined();
		expect(result.current.blank.data).toBeUndefined();
	});
});

describe('useUserSearchQuery', () => {
	it('is disabled below two characters after trimming, and enabled at two', async () => {
		const fetchMock = stubFetch(async () => jsonOk([]));

		const { rerender } = renderHookWithClient(({ q }: { q: string }) => useUserSearchQuery(q), {
			initialProps: { q: ' a ' },
			toaster: false,
		});

		await act(async () => {});
		expect(fetchMock).not.toHaveBeenCalled();

		rerender({ q: ' ab ' });
		await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
		expect(urlsOf(fetchMock)[0]).toBe('/api/v1/users/search?q=ab');
	});

	it('keeps the previous results while a new query is in flight', async () => {
		let releaseSecond!: () => void;
		const secondInFlight = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		stubFetch(async (url) => {
			const q = new URL(String(url), 'http://test.local').searchParams.get('q');
			if (q === 'ab') return jsonOk([{ id: 'u1', email: 'a@b.c', name: 'Ada' }]);
			await secondInFlight;
			return jsonOk([{ id: 'u2', email: 'b@b.c', name: 'Bob' }]);
		});

		const { result, rerender } = renderHookWithClient(
			({ q }: { q: string }) => useUserSearchQuery(q),
			{ initialProps: { q: 'ab' }, toaster: false },
		);
		await waitFor(() => expect(result.current.data?.[0]?.id).toBe('u1'));

		rerender({ q: 'abc' });
		await waitFor(() => expect(result.current.isPlaceholderData).toBe(true));
		// The option list must not blank out between keystrokes.
		expect(result.current.data?.[0]?.id).toBe('u1');

		releaseSecond();
		await waitFor(() => expect(result.current.data?.[0]?.id).toBe('u2'));
		expect(result.current.isPlaceholderData).toBe(false);
	});
});

describe('useNotebookQuery', () => {
	const notebookDetail = (sourceType: 'local' | 'git') => ({
		meta: { id: NID, title: 'NB', author: 'me' },
		source: { type: sourceType, current_version_id: 'ver-head' },
	});

	it('function-form refetchIntervalMs polls when the fetched detail asks for it', async () => {
		const fetchMock = stubFetch(async () => jsonOk(notebookDetail('git')));

		renderHookWithClient(
			() =>
				useNotebookQuery(PID, NID, {
					refetchIntervalMs: (n) => (n?.source.type === 'git' ? 20 : undefined),
				}),
			{ toaster: false },
		);

		await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3));
	});

	it('function-form refetchIntervalMs returning undefined never polls', async () => {
		const fetchMock = stubFetch(async () => jsonOk(notebookDetail('local')));

		const { result } = renderHookWithClient(
			() =>
				useNotebookQuery(PID, NID, {
					refetchIntervalMs: (n) => (n?.source.type === 'git' ? 5 : undefined),
				}),
			{ toaster: false },
		);

		await waitFor(() => expect(result.current.data).toBeDefined());
		// Long enough for several 5ms ticks to have fired if polling were armed.
		await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});

describe('useNotebookHtmlQuery', () => {
	const htmlPath = `/api/v1/projects/${PID}/notebooks/${NID}/html`;

	it('shows the first captured outputs when reopening snapshots after kernel shutdown', async () => {
		let stopped = false;
		stubFetch(async (url, init) => {
			if (init?.method === 'DELETE') {
				stopped = true;
				return jsonOk({ status: 'terminated' });
			}
			expect(url).toBe(htmlPath);
			return stopped
				? new Response('<p>New output</p>')
				: jsonError('NO_HTML_SNAPSHOT', 'no outputs', 404);
		});
		const useSnapshot = () => useNotebookHtmlQuery(PID, NID);
		const first = renderHookWithClient(useSnapshot, { toaster: false });
		await waitFor(() => expect(first.result.current.data).toBeNull());
		first.unmount();

		const options = { client: first.client, toaster: false };
		const stop = renderHookWithClient(() => useStopSession(PID, NID), options);
		await act(async () => {
			await stop.result.current.mutateAsync('session-1');
		});
		expect(stopped).toBe(true);
		const reopened = renderHookWithClient(useSnapshot, options);
		await waitFor(() => expect(reopened.result.current.isFetching).toBe(false));
		expect(reopened.result.current.data?.html).toBe('<p>New output</p>');
	});

	it('resolves null when the notebook simply has no snapshot yet', async () => {
		const fetchMock = stubFetch(async () => jsonError('NO_HTML_SNAPSHOT', 'no outputs', 404));

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data).toBeNull();
		expect(urlsOf(fetchMock)[0]).toBe(htmlPath);
	});

	it('throws when the notebook itself is gone', async () => {
		stubFetch(async () => jsonError('NOT_FOUND', 'gone', 404));

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe('gone');
	});

	it('names the version, not the notebook, when a pinned snapshot 404s', async () => {
		const fetchMock = stubFetch(async () => jsonError('NOT_FOUND', 'gone', 404));

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID, 'ver-old'), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe('gone');
		expect(urlsOf(fetchMock)[0]).toBe(
			`/api/v1/projects/${PID}/notebooks/${NID}/versions/ver-old/html`,
		);
	});

	it('throws with the status on a server error', async () => {
		stubFetch(async () => new Response('nope', { status: 500 }));

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error?.message).toBe('Failed to load notebook outputs (HTTP 500)');
	});

	it('returns the html and the captured-at and version headers', async () => {
		stubFetch(
			async () =>
				new Response('<h1>out</h1>', {
					status: 200,
					headers: {
						'content-type': 'text/html',
						'X-Marimohub-Captured-At': '2025-03-05T14:00:00Z',
						'X-Marimohub-Version-Id': 'ver-1',
					},
				}),
		);

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.data).toBeTruthy());
		expect(result.current.data).toEqual({
			html: '<h1>out</h1>',
			capturedAt: '2025-03-05T14:00:00Z',
			versionId: 'ver-1',
		});
	});

	it('reports a null capturedAt when the header is absent', async () => {
		stubFetch(
			async () =>
				new Response('<h1>out</h1>', { status: 200, headers: { 'content-type': 'text/html' } }),
		);

		const { result } = renderHookWithClient(() => useNotebookHtmlQuery(PID, NID), {
			toaster: false,
		});

		await waitFor(() => expect(result.current.data).toBeTruthy());
		expect(result.current.data?.capturedAt).toBeNull();
	});
});

describe('useJobRunsQuery', () => {
	it.each([
		{ name: 'empty', items: [] },
		{ name: 'finished', items: [{ run_id: 'run-old', status: 'succeeded' }] },
	])('discovers new runs with $name history', async ({ items: initialRuns }) => {
		vi.useFakeTimers();
		try {
			let runs = initialRuns;
			const fetchMock = stubFetch(async () => jsonOk({ items: runs, next_cursor: null }));
			const { result, unmount } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job-1'), {
				toaster: false,
			});
			await vi.waitFor(() => expect(result.current.data).toEqual(initialRuns));

			runs = [{ run_id: 'run-new', status: 'running' }, ...initialRuns];
			await act(async () => {
				await vi.advanceTimersByTimeAsync(55_000);
			});
			expect(fetchMock).toHaveBeenCalledOnce();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			await vi.waitFor(() => expect(result.current.data).toEqual(runs));
			expect(fetchMock).toHaveBeenCalledTimes(2);

			runs = [{ run_id: 'run-new', status: 'succeeded' }, ...initialRuns];
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			await vi.waitFor(() => expect(result.current.data).toEqual(runs));
			expect(fetchMock).toHaveBeenCalledTimes(3);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(55_000);
			});
			expect(fetchMock).toHaveBeenCalledTimes(3);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			expect(fetchMock).toHaveBeenCalledTimes(4);

			unmount();
			await vi.advanceTimersByTimeAsync(120_000);
			expect(fetchMock).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it('does not fetch without a selected job', async () => {
		vi.useFakeTimers();
		try {
			const fetchMock = stubFetch(async () => jsonOk({ items: [], next_cursor: null }));
			const { unmount } = renderHookWithClient(() => useJobRunsQuery(PID, NID, null), {
				toaster: false,
			});
			await vi.advanceTimersByTimeAsync(120_000);
			expect(fetchMock).not.toHaveBeenCalled();
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('useJobRunQuery', () => {
	it('polls a directly loaded active run until it reaches a terminal status', async () => {
		vi.useFakeTimers();
		try {
			let status: 'running' | 'succeeded' = 'running';
			const fetchMock = stubFetch(async () =>
				jsonOk({
					run_id: 'run-1',
					job_id: 'job-1',
					notebook_id: NID,
					project_id: PID,
					status,
					trigger: 'manual',
					attempt: 1,
					timeout_seconds: 600,
					queued_at: '2026-09-02T10:00:00Z',
					started_at: '2026-09-02T10:00:01Z',
					...(status === 'succeeded' ? { finished_at: '2026-09-02T10:00:02Z', exit_code: 0 } : {}),
				}),
			);

			const { result, client, unmount } = renderHookWithClient(
				() => useJobRunQuery(PID, NID, 'job-1', 'run-1', true),
				{ toaster: false },
			);
			await vi.waitFor(() => expect(result.current.data?.status).toBe('running'));

			status = 'succeeded';
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			await vi.waitFor(() => expect(result.current.data?.status).toBe('succeeded'));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(15_000);
			});
			expect(fetchMock).toHaveBeenCalledTimes(2);
			expect(client.getQueryData(jobKeys.run(PID, NID, 'job-1', 'run-1'))).toMatchObject({
				status: 'succeeded',
			});
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('useJobsQuery', () => {
	it('loads every cursor page of jobs', async () => {
		const fetchMock = stubFetch(async (url) => {
			const cursor = new URL(String(url), 'http://test.local').searchParams.get('cursor');
			return cursor
				? jsonOk({ items: [{ id: 'job-2', name: 'Second' }], next_cursor: null })
				: jsonOk({ items: [{ id: 'job-1', name: 'First' }], next_cursor: 'page-2' });
		});

		const { result } = renderHookWithClient(() => useJobsQuery(PID, NID), { toaster: false });

		await waitFor(() =>
			expect(result.current.data?.map((job) => job.id)).toEqual(['job-1', 'job-2']),
		);
		expect(urlsOf(fetchMock)).toHaveLength(2);
		expect(new URL(urlsOf(fetchMock)[1], 'http://test.local').searchParams.get('cursor')).toBe(
			'page-2',
		);
	});
});

describe('useStartSession', () => {
	const sessionsPath = `/api/v1/projects/${PID}/notebooks/${NID}/sessions`;

	it('forwards editor admission cancellation to the POST', async () => {
		const started = deferred<void>();
		let signal: AbortSignal | undefined;
		const fetchMock = stubFetch(async (_url, init) => {
			signal = init?.signal ?? undefined;
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener(
					'abort',
					() => reject(new DOMException('Cancelled', 'AbortError')),
					{ once: true },
				);
				started.resolve();
			});
		});
		const controller = new AbortController();
		const { result } = renderHookWithClient(() => useStartSession(PID, NID), {
			toaster: false,
		});
		let mutation!: ReturnType<typeof result.current.mutateAsync>;
		act(() => {
			mutation = result.current.mutateAsync({ signal: controller.signal });
		});
		const rejected = expect(mutation).rejects.toMatchObject({ name: 'AbortError' });
		await started.promise;
		controller.abort();
		await rejected;
		expect(signal?.aborted).toBe(true);
		expect(await requestOf(fetchMock).clone().text()).toBe('');
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it('creates an edit session with no body at all', async () => {
		const fetchMock = stubFetch(async () =>
			jsonOk({ ...session, session_id: 'sess-1', status: 'running' }),
		);

		const { result } = renderHookWithClient(() => useStartSession(PID, NID), { toaster: false });
		await act(async () => {
			await result.current.mutateAsync();
		});

		const request = requestOf(fetchMock);
		expect(requestUrl(request)).toBe(sessionsPath);
		expect(request.method).toBe('POST');
		expect(await request.clone().text()).toBe('');
	});

	it('creates an app session with a JSON mode body', async () => {
		const fetchMock = stubFetch(async () =>
			jsonOk({ ...session, session_id: 'sess-1', mode: 'app', status: 'running' }),
		);

		const { result, client } = renderHookWithClient(() => useStartSession(PID, NID, 'app'), {
			toaster: false,
		});
		const invalidations = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync();
		});

		const request = requestOf(fetchMock);
		expect(requestUrl(request)).toBe(sessionsPath);
		expect(request.method).toBe('POST');
		expect(await request.clone().text()).toBe('{"mode":"app"}');
		expect(request.headers.get('content-type')).toBe('application/json');
		expect(invalidatedKeys(invalidations)).toEqual([]);
	});
});

describe('app session replacement', () => {
	it('sends the selected sandbox ID in one replacement request and refreshes the list', async () => {
		const timeout = vi.spyOn(AbortSignal, 'timeout');
		const fetchMock = stubFetch(async () =>
			jsonOk({ ...session, session_id: 'sess-2', mode: 'app' }),
		);
		const { result, client } = renderHookWithClient(() => useRestartApp(PID, NID), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync('sess-1');
		});
		expect(fetchMock).toHaveBeenCalledOnce();
		const request = requestOf(fetchMock);
		expect(request.method).toBe('POST');
		expect(await request.clone().json()).toEqual({ mode: 'app', replace_app_session_id: 'sess-1' });
		expect(timeout).toHaveBeenCalledWith(150_000);
		expect(invalidatedKeys(spy)).toEqual([sessionKeys.listByProject(PID)]);
	});

	it('reports replacement failure without falling back to ordinary admission', async () => {
		const fetchMock = stubFetch(async () => jsonError('INTERNAL_ERROR', 'teardown failed', 500));
		const { result } = renderHookWithClient(() => useRestartApp(PID, NID), { toaster: false });
		await act(async () => {
			await expect(result.current.mutateAsync('sess-1')).rejects.toThrow('teardown failed');
		});
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});

describe('edit session restart', () => {
	const useRestart = () => {
		const mutation = useRestartSession(PID);
		return () => mutation.mutateAsync({ notebookId: NID, sessionId: 'sess-1' });
	};
	const expectedBody = '';

	const sessionsPath = `/api/v1/projects/${PID}/notebooks/${NID}/sessions`;

	function restartFetch(stop: () => Promise<Response>) {
		return stubFetch(async (url, init) => {
			const method = init?.method ?? 'GET';
			if (method === 'DELETE' && String(url) === `${sessionsPath}/sess-1?wait=true&force=false`)
				return stop();
			if (method === 'GET' && String(url) === `${sessionsPath}/sess-1`)
				return jsonOk({ ...session, session_id: 'sess-1', status: 'running' });
			if (method === 'POST' && String(url) === sessionsPath) {
				return jsonOk({ ...session, session_id: 'sess-2', mode: 'app', status: 'running' });
			}
			throw new Error(`unexpected fetch: ${method} ${String(url)}`);
		});
	}

	it('stops the old session, then starts a fresh session', async () => {
		const fetchMock = restartFetch(async () => jsonOk(undefined));

		const { result, client } = renderHookWithClient(useRestart, {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current();
		});

		const methods = fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${requestUrl(url)}`);
		expect(methods).toEqual([
			`DELETE ${sessionsPath}/sess-1?wait=true&force=false`,
			`POST ${sessionsPath}`,
		]);
		expect(requestOf(fetchMock).headers.get('idempotency-key')).toEqual(expect.any(String));
		expect(await requestOf(fetchMock, 1).clone().text()).toBe(expectedBody);
		expect(invalidatedKeys(spy)).toEqual([sessionKeys.listByProject(PID)]);
	});

	it('still starts when the old session is already gone (404)', async () => {
		const fetchMock = restartFetch(async () => jsonError('NOT_FOUND', 'Session not found', 404));

		const { result } = renderHookWithClient(useRestart, { toaster: false });
		let started: { session_id?: string } | undefined;
		await act(async () => {
			started = await result.current();
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(started).toMatchObject({ session_id: 'sess-2' });
	});

	it('aborts without starting when the stop fails for any other reason', async () => {
		const fetchMock = restartFetch(async () => jsonError('INTERNAL_ERROR', 'teardown failed', 500));

		const { result, client } = renderHookWithClient(useRestart, {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await expect(result.current()).rejects.toThrow('teardown failed');
		});

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
		expect(spy).not.toHaveBeenCalled();
	});
});

describe('session mutation toast suppression', () => {
	// Start/stop failures on the notebook page render as the inline session
	// panel; the meta flag is what keeps the global mutation-cache toast quiet.
	it('useStartSession marks failures to skip the global error toast', async () => {
		stubFetch(async () => jsonError('SERVICE_UNAVAILABLE', 'no capacity', 503));

		const { result, client } = renderHookWithClient(() => useStartSession(PID, NID), {
			toaster: false,
		});
		await act(async () => {
			await result.current.mutateAsync().catch(() => {});
		});

		expect(client.getMutationCache().getAll().at(-1)?.meta).toEqual({ suppressErrorToast: true });
	});

	it('useStopSession suppresses the toast only when asked', async () => {
		stubFetch(async () => jsonError('FORBIDDEN', 'teardown failed', 403));

		const { result, client } = renderHookWithClient(
			() => ({
				quiet: useStopSession(PID, NID, { suppressErrorToast: true }),
				loud: useStopSession(PID, NID),
			}),
			{ toaster: false },
		);
		await act(async () => {
			await result.current.quiet.mutateAsync('sess-1').catch(() => {});
			await result.current.loud.mutateAsync('sess-2').catch(() => {});
		});

		const metas = client
			.getMutationCache()
			.getAll()
			.map((mutation) => mutation.meta);
		expect(metas).toEqual([{ suppressErrorToast: true }, undefined]);
	});
});

describe('admin diagnostic mutation toast suppression', () => {
	it('keeps startup-test failures inline instead of also showing a global toast', async () => {
		stubFetch(async () => jsonError('RESOURCE_EXHAUSTED', 'already running', 429));

		const { result, client } = renderHookWithClient(() => useRunSandboxStartupTest(), {
			toaster: false,
		});
		await act(async () => {
			await result.current.mutateAsync({}).catch(() => {});
		});

		expect(client.getMutationCache().getAll().at(-1)?.meta).toEqual({
			suppressErrorToast: true,
		});
	});
});

it('sends discriminated decisions to the permission endpoint', async () => {
	const fetchMock = stubFetch(async () => jsonOk({ accepted: true }));
	const { result } = renderHookWithClient(() =>
		useDecidePermission(conversationKeys('alice', PID)),
	);
	const path = `/api/v1/projects/${PID}/conversations/chat/permissions/request`;
	const review_id = crypto.randomUUID();
	const decisions = [
		{ type: 'tool', decision: 'allow' },
		{ type: 'skill_update', decision: 'edit', review_id, content: '  New guide\r\n' },
		{ type: 'skill_update', decision: 'approve', review_id },
		{ type: 'skill_update', decision: 'reject', review_id },
	] as const;
	for (const [index, decision] of decisions.entries()) {
		await act(async () => {
			await result.current.mutateAsync({ cid: 'chat', rid: 'request', decision });
		});
		const request = requestOf(fetchMock, index);
		expect(requestUrl(request)).toBe(path);
		expect(await request.json()).toEqual(decision);
	}
});

it.each(['org' as const, { pid: PID }])(
	'refreshes chat skill summaries after a %j integration edit',
	async (scope) => {
		const path = `/api/v1/projects/${PID}/chat-skills`;
		let reads = 0;
		const fetchMock = stubFetch(async (url, init) => {
			if (init?.method === 'PATCH') return jsonOk({ id: 'int-1' });
			if (url !== path) throw new Error(String(url));
			const revision = String(++reads);
			const access = { chat_writable: scope !== 'org' && reads > 1 };
			return jsonOk({ skills: [{ name: 'analysis', revision, access }] });
		});
		const { result } = renderHookWithClient(() => ({
			catalog: useChatSkills(PID),
			edit: useUpdateIntegration(scope),
		}));
		await waitFor(() => expect(result.current.catalog.data?.skills[0].revision).toBe('1'));
		await act(async () => {
			await result.current.edit.mutateAsync({
				id: 'int-1',
				config: { allow_skill_updates_from_chat: true },
			});
		});
		await waitFor(() => expect(result.current.catalog.data?.skills[0].revision).toBe('2'));
		expect(result.current.catalog.data?.skills[0].access.chat_writable).toBe(scope !== 'org');
		expect(urlsOf(fetchMock)).toHaveLength(3);
	},
);

describe('useUpdateIntegration conflict recovery', () => {
	const scope = { pid: PID };

	it('refetches the stale integration after a 412 so a retry gets a fresh ETag', async () => {
		stubFetch(async () => jsonError('PRECONDITION_FAILED', 'stale etag', 412));

		const { result, client } = renderHookWithClient(() => useUpdateIntegration(scope), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync({ id: 'int-1', etag: 'W/"1"', name: 'n' }).catch(() => {});
		});

		expect(invalidatedKeys(spy)).toEqual([
			projectKeys.integrations(PID),
			[...browseKeys.all, PID],
			projectKeys.integration(PID, 'int-1'),
		]);
	});

	// Browse results embed the config and name (capability, snippets), so a
	// successful edit must drop them project-wide — a rename would otherwise
	// keep serving snippets that load the old instance name.
	it('a successful update also drops the project browse results', async () => {
		stubFetch(async () => jsonOk({ id: 'int-1', name: 'renamed' }));

		const { result, client } = renderHookWithClient(() => useUpdateIntegration(scope), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync({ id: 'int-1', etag: 'W/"1"', name: 'renamed' });
		});

		expect(invalidatedKeys(spy)).toContainEqual([...browseKeys.all, PID]);
	});

	it('leaves the cache alone on non-conflict failures', async () => {
		stubFetch(async () => jsonError('FORBIDDEN', 'no', 403));

		const { result, client } = renderHookWithClient(() => useUpdateIntegration(scope), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync({ id: 'int-1', etag: 'W/"1"', name: 'n' }).catch(() => {});
		});

		expect(spy).not.toHaveBeenCalled();
	});
});

describe('list + detail invalidation', () => {
	it('useUpdateNotebook drops both the list and the notebook it patched', async () => {
		stubFetch(async () => jsonOk({ notebook_id: NID }));

		const { result, client } = renderHookWithClient(() => useUpdateNotebook(PID), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current.mutateAsync({ notebookId: NID, title: 'Renamed' });
		});

		expect(invalidatedKeys(spy)).toEqual([
			notebookKeys.list(PID),
			notebookKeys.detail(PID, NID),
			appKeys.lists(),
			appKeys.detail(PID, NID),
		]);
	});

	it('useUpdateGitSource invalidates the list and notebook detail it patched', async () => {
		stubFetch(async () => jsonOk({ source: { type: 'git' } }));

		const { result, client } = renderHookWithClient(() => useUpdateGitSource(PID), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current.mutateAsync({
				notebookId: NID,
				repo: 'org/repo',
				branch: 'main',
				root_path: 'apps',
				entry_notebook: 'dashboard.py',
			});
		});

		expect(invalidatedKeys(spy)).toEqual([
			notebookKeys.list(PID),
			notebookKeys.detail(PID, NID),
			notebookKeys.sourceDrift(PID, NID),
		]);
	});

	it('useSyncNotebookNow invalidates drift, versions, detail, and the list', async () => {
		stubFetch(async () => jsonOk({ synced: true, commit: 'abc', version_id: 'ver-2' }));

		const { result, client } = renderHookWithClient(() => useSyncNotebookNow(PID), {
			toaster: false,
		});
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current.mutateAsync(NID);
		});

		expect(invalidatedKeys(spy)).toEqual([
			notebookKeys.sourceDrift(PID, NID),
			notebookKeys.versions(PID, NID),
			notebookKeys.detail(PID, NID),
			notebookKeys.list(PID),
		]);
	});

	it('refreshes app visibility and user access after a project default changes', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ project_id: PID }));
		const { result, client } = renderHookWithClient(() => useUpdateProject(), { toaster: false });
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current.mutateAsync({ projectId: PID, default_role: 'none' });
		});

		expect(await requestOf(fetchMock).clone().json()).toEqual({ default_role: 'none' });
		expect(invalidatedKeys(spy)).toEqual([
			projectKeys.list(),
			projectKeys.detail(PID),
			['user', 'me'],
			['apps'],
		]);
	});

	it('useUpdateProject drops both the list and the project it patched', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ project_id: PID }));

		const { result, client } = renderHookWithClient(() => useUpdateProject(), { toaster: false });
		const spy = vi.spyOn(client, 'invalidateQueries');

		await act(async () => {
			await result.current.mutateAsync({ projectId: PID, name: 'Renamed' });
		});

		const request = requestOf(fetchMock);
		expect(requestUrl(request)).toBe(`/api/v1/projects/${PID}`);
		expect(request.method).toBe('PATCH');
		// `projectId` addresses the resource; it must not be sent as a patch field.
		expect(await request.clone().text()).toBe('{"name":"Renamed"}');
		expect(invalidatedKeys(spy)).toEqual([
			projectKeys.list(),
			projectKeys.detail(PID),
			appKeys.lists(),
			appKeys.details(PID),
		]);
	});

	it.each([
		{ choice: { user_id: 'u-1' }, path: 'members' },
		{ choice: { email: 'new@x.io' }, path: 'members' },
		{ choice: { group: '/teams/data' }, path: 'group-members' },
	])('useAddMember POSTs $choice to /$path', async ({ choice, path }) => {
		const fetchMock = stubFetch(async () => jsonOk({ project_id: PID }, { status: 201 }));
		const { result } = renderHookWithClient(() => useAddMember(PID), { toaster: false });

		await act(async () => {
			await result.current.mutateAsync({ ...choice, role: 'viewer' });
		});

		const request = requestOf(fetchMock);
		expect(requestUrl(request)).toBe(`/api/v1/projects/${PID}/${path}`);
		expect(request.method).toBe('POST');
		expect(await request.clone().json()).toEqual({ ...choice, role: 'viewer' });
	});
});

describe('useDownloadWorkspace', () => {
	it('throws with the status when the zip route fails', async () => {
		stubFetch(async () => new Response('nope', { status: 503 }));

		const { result } = renderHookWithClient(() => useDownloadWorkspace(PID), { toaster: false });

		await act(async () => {
			await expect(
				result.current.mutateAsync({ notebookId: NID, title: 'My Notebook' }),
			).rejects.toThrow('Failed to download workspace (503)');
		});
	});
});

describe('deployment-scoped queries', () => {
	it.each([
		['useVersionQuery', useVersionQuery],
		['useCapabilitiesQuery', useCapabilitiesQuery],
		['useUserQuery', useUserQuery],
	] as const)('%s does not retry a failure', async (_name, useHook) => {
		const fetchMock = stubFetch(async () => jsonError('INTERNAL_ERROR', 'boom', 500));

		const { result } = renderHookWithClient(() => useHook(), { toaster: false });

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});

describe('useEditorSessionQuery', () => {
	it('stops polling after the current user owns the persistent editor session', async () => {
		vi.useFakeTimers();
		try {
			const fetchMock = stubFetch(async () =>
				jsonOk({
					sharing: 'exclusive',
					holder: {
						session_id: 'sess-1',
						user_id: 'me',
						status: 'running',
						started_at: '2026-08-02T12:00:00Z',
						activity: { state: 'active' },
					},
					can_take_over: false,
				}),
			);

			const { result, unmount } = renderHookWithClient(
				() => useEditorSessionQuery(PID, NID, true, 'me'),
				{ toaster: false },
			);
			await vi.waitFor(() => expect(result.current.isSuccess).toBe(true));

			await act(async () => {
				await vi.advanceTimersByTimeAsync(30_000);
			});

			expect(fetchMock).toHaveBeenCalledOnce();
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});

const catalogEntry = { id: 'int-1', current_version: 1, updated_at: '2026-01-01T00:00:00Z' };

describe('browse request cancellation', () => {
	it('forwards the query signal when a browse view unmounts', async () => {
		let requestSignal: AbortSignal | undefined;
		const fetchMock = stubFetch(async (_url, init) => {
			requestSignal = (init instanceof Request ? init.signal : init?.signal) ?? undefined;
			return new Promise<Response>((_resolve, reject) => {
				requestSignal?.addEventListener('abort', () =>
					reject(new DOMException('canceled', 'AbortError')),
				);
			});
		});
		const { unmount } = renderHookWithClient(
			() => useBrowseTablesQuery(PID, catalogEntry, ['sales']),
			{
				toaster: false,
			},
		);
		await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

		unmount();

		expect(requestSignal?.aborted).toBe(true);
	});

	it('previews a selected sheet without adding warehouse consent', async () => {
		const data = { columns: ['total'], rows: [[42]] };
		const fetchMock = stubFetch(async () => jsonOk(data));
		const { result } = renderHookWithClient(() => useBrowseTablePreview(PID, 'int-1'));
		const input = { namespace: ['Workbook'], table: 'Quarterly sales', limit: 5 };
		await act(async () => {
			await expect(result.current.mutateAsync(input)).resolves.toEqual(data);
		});
		expect(fetchMock).toHaveBeenCalledOnce();
		expect(await requestOf(fetchMock).json()).toEqual(input);
	});

	it.each([403, 404, 422])(
		'leaves preview error %s to the caller without resetting the catalog',
		async (status) => {
			const fetchMock = stubFetch(async () => jsonError('DENIED', 'Range unavailable', status));
			const { client, result } = renderHookWithClient(() => useBrowseTablePreview(PID, 'int-1'), {
				toaster: false,
			});
			const capability = browseKeys.capability(PID, 'int-1');
			const schema = browseKeys.schema(PID, catalogEntry, ['Workbook'], 'Summary');
			client.setQueryData(capability, { metadata: true });
			client.setQueryData(schema, { columns: [] });
			const errorToast = vi.spyOn(toast, 'error');
			const onError = vi.fn();
			act(() =>
				result.current.mutate({ namespace: ['Workbook'], table: 'Summary', limit: 5 }, { onError }),
			);
			await waitFor(() => expect(onError).toHaveBeenCalledOnce());
			expect(onError.mock.calls[0][0]).toMatchObject({ status, message: 'Range unavailable' });
			expect(client.getQueryData(capability)).toEqual({ metadata: true });
			expect(client.getQueryData(schema)).toEqual({ columns: [] });
			expect(errorToast).not.toHaveBeenCalled();
			expect(fetchMock).toHaveBeenCalledOnce();
		},
	);

	it('does not dispatch a preview if its owner unmounts before the mutation starts', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ columns: [], rows: [] }));
		const { result, unmount } = renderHookWithClient(() => useBrowseTablePreview(PID, 'int-1'));
		const pending = result.current.mutateAsync({
			namespace: ['main', 'sales'],
			table: 'orders',
			allow_warehouse_cost: true,
		});
		unmount();
		await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('aborts an in-flight preview mutation when its owner unmounts', async () => {
		let requestSignal: AbortSignal | undefined;
		const fetchMock = stubFetch(async (_url, init) => {
			requestSignal = (init instanceof Request ? init.signal : init?.signal) ?? undefined;
			return new Promise<Response>((_resolve, reject) => {
				requestSignal?.addEventListener('abort', () =>
					reject(new DOMException('canceled', 'AbortError')),
				);
			});
		});
		const { result, unmount } = renderHookWithClient(() => useBrowseTablePreview(PID, 'int-1'), {
			toaster: false,
		});
		act(() => result.current.mutate({ namespace: ['sales'], table: 'orders' }));
		await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

		unmount();

		expect(requestSignal?.aborted).toBe(true);
	});

	it('does not toast when an abort cancels an in-flight preview', async () => {
		const errorToast = vi.spyOn(toast, 'error');
		const started = deferred<void>();
		let requestSignal: AbortSignal | undefined;
		stubFetch(async (_url, init) => {
			requestSignal = (init instanceof Request ? init.signal : init?.signal) ?? undefined;
			return new Promise<Response>((_resolve, reject) => {
				requestSignal?.addEventListener('abort', () =>
					reject(new DOMException('The user aborted a request.', 'AbortError')),
				);
				started.resolve();
			});
		});
		const { result, unmount } = renderHookWithClient(() => useBrowseTablePreview(PID, 'int-1'), {
			toaster: false,
		});
		let mutation!: ReturnType<typeof result.current.mutateAsync>;
		act(() => {
			mutation = result.current.mutateAsync({ namespace: ['sales'], table: 'orders' });
		});
		const rejected = expect(mutation).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
		await started.promise;

		unmount();

		await rejected;
		expect(requestSignal?.aborted).toBe(true);
		expect(errorToast).not.toHaveBeenCalled();
	});
});

describe('refreshBrowseQueries', () => {
	beforeEach(() => {
		resetBrowseRefreshBudgetForTests();
	});

	it('freshly refetches mounted queries, drops unmounted ones, then clears the flag', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ items: ['orders'], next_cursor: null }));
		const { result, client } = renderHookWithClient(
			() => useBrowseTablesQuery(PID, catalogEntry, ['sales']),
			{ toaster: false },
		);
		await waitFor(() => expect(result.current.data).toBeDefined());

		// A result whose component has unmounted (a collapsed tree node).
		client.setQueryData(browseKeys.schema(PID, catalogEntry, ['sales'], 'orders'), { columns: [] });

		fetchMock.mockClear();
		await refreshBrowseQueries(client);

		expect(urlsOf(fetchMock).some((url) => url.includes('fresh=true'))).toBe(true);
		expect(
			client.getQueryState(browseKeys.schema(PID, catalogEntry, ['sales'], 'orders')),
		).toBeUndefined();

		// The bypass flag must not leak past the round.
		fetchMock.mockClear();
		await act(async () => {
			await result.current.refetch();
		});
		expect(urlsOf(fetchMock).some((url) => url.includes('fresh=true'))).toBe(false);
	});
});

describe('refreshBrowseQueries budget', () => {
	beforeEach(() => {
		resetBrowseRefreshBudgetForTests();
	});

	it('refetches every retained page of an infinite query, each fresh', async () => {
		const fetchMock = stubFetch(async (url) => {
			const cursor = new URL(String(url), 'http://test.local').searchParams.get('cursor');
			return cursor === null
				? jsonOk({ items: ['orders'], next_cursor: 'p2' })
				: jsonOk({ items: ['refunds'], next_cursor: null });
		});
		const { result, client } = renderHookWithClient(
			() => useBrowseTablesQuery(PID, catalogEntry, ['sales']),
			{ toaster: false },
		);
		await waitFor(() => expect(result.current.hasNextPage).toBe(true));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.data?.pages).toHaveLength(2));

		fetchMock.mockClear();
		await refreshBrowseQueries(client);

		// Two pages retained → two page fetches, both bypassing the server cache.
		expect(urlsOf(fetchMock).filter((url) => url.includes('fresh=true'))).toHaveLength(2);
	});

	it('the rolling window stops adding fresh at 30 page fetches, then replenishes', async () => {
		const fetchMock = stubFetch(async () => jsonOk({ items: ['orders'], next_cursor: null }));
		const { result, client } = renderHookWithClient(
			() => useBrowseTablesQuery(PID, catalogEntry, ['sales']),
			{ toaster: false },
		);
		await waitFor(() => expect(result.current.data).toBeDefined());

		for (let i = 0; i < 30; i++) {
			await refreshBrowseQueries(client);
		}
		const freshCount = urlsOf(fetchMock).filter((url) => url.includes('fresh=true')).length;
		expect(freshCount).toBe(30);

		fetchMock.mockClear();
		await refreshBrowseQueries(client);
		expect(fetchMock).toHaveBeenCalled();
		expect(urlsOf(fetchMock).some((url) => url.includes('fresh=true'))).toBe(false);

		// ROLLING, not a hard cap: once the window passes, the allowance returns.
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
		fetchMock.mockClear();
		await refreshBrowseQueries(client);
		expect(urlsOf(fetchMock).some((url) => url.includes('fresh=true'))).toBe(true);
	});

	it('does not reuse non-cacheable SQL completions when reopening the editor', async () => {
		const second = deferred<Response>();
		const fetch = stubFetch(async () => second.promise);
		fetch.mockResolvedValueOnce(jsonOk({ tables: [{ name: 'private' }], cacheable: false }));
		const useSchema = () => useDataQuerySchemaQuery(PID, 'int-1', 'revision');
		const first = renderHookWithClient(useSchema);
		await waitFor(() => expect(first.result.current.data?.tables[0].name).toBe('private'));
		first.unmount();
		const reopened = renderHookWithClient(useSchema, { client: first.client });
		expect(reopened.result.current.data).toBeUndefined();
		second.resolve(jsonOk({ tables: [{ name: 'public' }] }));
		await waitFor(() => expect(reopened.result.current.data?.tables[0].name).toBe('public'));
	});

	it('capability lookups ride along without spending fresh budget', async () => {
		const fetchMock = stubFetch(async (url) =>
			String(url).includes('/browse/tables')
				? jsonOk({ items: ['orders'], next_cursor: null })
				: jsonOk({ surfaces: { tables: { available: true, preview: false } } }),
		);
		const { result, client } = renderHookWithClient(
			() => ({
				capability: useBrowseCapabilityQuery(PID, 'int-1'),
				tables: useBrowseTablesQuery(PID, catalogEntry, ['sales']),
			}),
			{ toaster: false },
		);
		await waitFor(() => expect(result.current.tables.data).toBeDefined());

		fetchMock.mockClear();
		// If the capability lookup were charged, only ~15 of these table
		// refetches could carry fresh before the mirror ran dry.
		for (let i = 0; i < 30; i++) {
			await refreshBrowseQueries(client);
		}
		const urls = urlsOf(fetchMock);
		expect(urls.filter((url) => url.includes('fresh=true'))).toHaveLength(30);
		expect(urls.some((url) => url.endsWith('/browse'))).toBe(true);
	});
});

describe('delete mutations and the apps gallery cache', () => {
	it.each([
		{ name: 'notebook', useMutation: () => useDeleteNotebook(PID), id: NID },
		{ name: 'project', useMutation: () => useDeleteProject(), id: PID },
	])('invalidates the apps gallery after deleting a $name', async ({ useMutation, id }) => {
		stubFetch(async () => jsonOk({ deleted: true }));
		const { result, client } = renderHookWithClient(useMutation, { toaster: false });
		client.setQueryData(['apps', 'detail', 'other-project', NID], { title: 'Unrelated app' });
		const spy = vi.spyOn(client, 'invalidateQueries');
		await act(async () => {
			await result.current.mutateAsync(id);
		});
		if (id === PID) {
			expect(invalidatedKeys(spy)).toContainEqual(['apps']);
			expect(invalidatedKeys(spy)).toContainEqual(['user', 'me']);
		} else {
			expect(invalidatedKeys(spy)).toContainEqual(['apps', 'list']);
			expect(invalidatedKeys(spy)).toContainEqual(['apps', 'detail', PID]);
			expect(invalidatedKeys(spy)).not.toContainEqual(['apps']);
			expect(client.getQueryState(['apps', 'detail', 'other-project', NID])?.isInvalidated).toBe(
				false,
			);
		}
	});
});

describe('job history polling', () => {
	it.each(['editor', 'viewer'] as const)(
		'stops a cyclic history cursor (role %s)',
		async (role) => {
			let recovered = false;
			const fetch = stubFetch(async (input) => {
				const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
				return jsonOk({
					items: [{ run_id: cursor ?? 'new', status: 'succeeded' }],
					next_cursor: recovered ? `valid-${cursor ?? ''}` : cursor === 'a' ? 'b' : 'a',
				});
			});
			const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job', role), {
				toaster: false,
			});
			await waitFor(() => expect(result.current.hasNextPage).toBe(true));
			for (const n of [2, 3]) {
				await act(async () => {
					await result.current.fetchNextPage();
				});
				await waitFor(() => expect(result.current.data).toHaveLength(n));
			}
			expect(result.current.hasNextPage).toBe(false);
			expect(result.current.isError).toBe(true);
			await act(async () => {
				await result.current.fetchNextPage();
			});
			expect(fetch).toHaveBeenCalledTimes(3);
			recovered = true;
			await act(async () => {
				await result.current.refetch();
			});
			await waitFor(() => expect(result.current.hasNextPage).toBe(true));
			expect(result.current.isError).toBe(false);
		},
	);

	it('resumes pagination when a pruned history grows past one page again', async () => {
		const run = (id: number) => ({
			run_id: String(id),
			status: 'succeeded',
			queued_at: new Date(id * 1_000).toISOString(),
		});
		let visible = [4, 3, 2, 1];
		const fetch = stubFetch(async (input) => {
			const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
			const start = cursor ? visible.indexOf(Number(cursor)) + 1 : 0;
			const items = visible.slice(start, start + 2).map(run);
			return jsonOk({
				items,
				next_cursor: start + items.length < visible.length ? items.at(-1)?.run_id : null,
			});
		});
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.hasNextPage).toBe(true));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.data).toEqual(visible.map(run)));

		visible = [4, 3];
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.data).toEqual(visible.map(run)));
		expect(result.current.hasNextPage).toBe(false);

		visible = [5, 4, 3];
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.hasNextPage).toBe(true));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.hasNextPage).toBe(false));
		expect(urlsOf(fetch).at(-1)).toContain('cursor=4');
		expect(result.current.data).toEqual(visible.map(run));
	});

	it('removes pruned runs when the server returns the entire remaining history', async () => {
		const retained = { run_id: 'recent', status: 'succeeded', queued_at: '2026-12-01T12:00:00Z' };
		const pruned = { run_id: 'older', status: 'succeeded', queued_at: '2026-10-01T12:00:00Z' };
		let items = [retained, pruned];
		stubFetch(async () => jsonOk({ items, next_cursor: null }));
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toEqual([retained, pruned]));
		items = [retained];
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.latestRuns).toEqual([retained]));
		expect(result.current.data).toEqual([retained]);
	});

	it('reopens exhausted history when a burst of runs leaves a gap between head polls', async () => {
		let newest = 200;
		const runs = (first: number, last: number) =>
			Array.from({ length: first - last + 1 }, (_, index) => ({
				run_id: `run-${first - index}`,
				status: 'succeeded',
				queued_at: new Date((first - index) * 1_000).toISOString(),
			}));
		stubFetch(async (input) => {
			const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
			if (cursor === 'before-101') return jsonOk({ items: runs(100, 1), next_cursor: null });
			if (cursor === 'before-251')
				return jsonOk({ items: runs(250, 151), next_cursor: 'before-151' });
			if (cursor === 'before-151')
				return jsonOk({ items: runs(150, 51), next_cursor: 'before-51' });
			if (cursor === 'before-51') return jsonOk({ items: runs(50, 1), next_cursor: null });
			return jsonOk({
				items: runs(newest, newest - 99),
				next_cursor: newest === 200 ? 'before-101' : 'before-251',
			});
		});
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toHaveLength(100));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.hasNextPage).toBe(false));
		newest = 350;
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.hasNextPage).toBe(true));
		for (let page = 0; page < 3; page++) {
			await act(async () => {
				await result.current.fetchNextPage();
			});
		}
		await waitFor(() => expect(result.current.data).toHaveLength(350));
		expect(result.current.data?.map((run) => run.run_id)).toEqual(
			runs(350, 1).map((run) => run.run_id),
		);
		expect(result.current.hasNextPage).toBe(false);
	});

	it('does not start historical refreshes after an abandoned head request resolves', async () => {
		const pending = deferred<Response>();
		let polling = false;
		const fetch = stubFetch(async (input) => {
			const url = new URL(String(input), 'http://localhost');
			if (url.searchParams.has('cursor'))
				return jsonOk({ items: [{ run_id: 'old', status: 'running' }], next_cursor: null });
			if (polling) return pending.promise;
			return jsonOk({ items: [{ run_id: 'new', status: 'succeeded' }], next_cursor: 'older' });
		});
		const { result, unmount } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toHaveLength(1));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.data).toHaveLength(2));
		polling = true;
		let refresh!: Promise<unknown>;
		act(() => {
			refresh = result.current.refetch();
		});
		await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
		unmount();
		await act(async () => {
			pending.resolve(jsonOk({ items: [], next_cursor: null }));
			await refresh;
		});
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it('retains every observed run across successive head pages after history is exhausted', async () => {
		const runs = (newest: number, oldest: number) =>
			Array.from({ length: newest - oldest + 1 }, (_, i) => ({
				run_id: `run-${newest - i}`,
				status: 'succeeded',
			}));
		let head = runs(200, 101);
		const fetch = stubFetch(async (input) =>
			jsonOk(
				new URL(String(input), 'http://localhost').searchParams.has('cursor')
					? { items: runs(100, 1), next_cursor: null }
					: { items: head, next_cursor: 'older' },
			),
		);
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toHaveLength(100));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.data).toHaveLength(200));
		for (const [newest, oldest] of [
			[250, 151],
			[301, 202],
		]) {
			head = runs(newest, oldest);
			await act(async () => {
				await result.current.refetch();
			});
			await waitFor(() => expect(result.current.data).toHaveLength(newest));
		}
		expect(result.current.data?.map((run) => run.run_id)).toEqual(
			runs(301, 1).map((run) => run.run_id),
		);
		expect(result.current.hasNextPage).toBe(false);
		expect(urlsOf(fetch).filter((url) => url.includes('cursor='))).toHaveLength(1);
	});

	it('refreshes unfinished history in bounded batches and stops after terminal results, including retries', async () => {
		vi.useFakeTimers();
		try {
			const historical = Array.from({ length: 9 }, (_, i) => ({
				run_id: `old-${i}`,
				status: i % 2 ? 'queued' : 'running',
			}));
			let failed = false;
			const details: string[] = [];
			const fetch = stubFetch(async (input) => {
				const url = new URL(String(input), 'http://localhost');
				const id = url.pathname.split('/').at(-1)!;
				if (id !== 'runs') {
					details.push(id);
					if (id === 'old-0' && !failed) {
						failed = true;
						return jsonError('UNAVAILABLE', 'Try again', 503);
					}
					return jsonOk({ run_id: id, status: 'succeeded' });
				}
				return jsonOk(
					url.searchParams.has('cursor')
						? { items: [...historical, { run_id: 'done', status: 'succeeded' }], next_cursor: null }
						: { items: [{ run_id: 'new', status: 'succeeded' }], next_cursor: 'older' },
				);
			});
			const { result, unmount } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
				toaster: false,
			});
			await vi.waitFor(() => expect(result.current.data).toHaveLength(1));
			await act(async () => {
				await result.current.fetchNextPage();
			});
			await vi.waitFor(() => expect(result.current.data).toHaveLength(11));
			for (let tick = 0; tick < 3; tick++) {
				const before = details.length;
				await act(async () => {
					await vi.advanceTimersByTimeAsync(5_000);
				});
				expect(details.length - before).toBeGreaterThan(0);
				expect(details.length - before).toBeLessThanOrEqual(4);
			}
			await vi.waitFor(() =>
				expect(result.current.data?.every((run) => run.status === 'succeeded')).toBe(true),
			);
			expect(details.filter((id) => id === 'old-0')).toHaveLength(2);
			expect(details).not.toContain('done');
			expect(details).not.toContain('new');
			const completed = details.length;
			await act(async () => {
				await vi.advanceTimersByTimeAsync(60_000);
			});
			expect(details).toHaveLength(completed);
			expect(urlsOf(fetch).filter((url) => url.includes('cursor='))).toHaveLength(1);
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});

	it('updates an unselected historical run after cancellation invalidates the list', async () => {
		let cancelled = false;
		const fetch = stubFetch(async (input, init) => {
			const url = new URL(String(input), 'http://localhost');
			if (init?.method === 'POST') {
				cancelled = true;
				return jsonOk({ run_id: 'old', status: 'cancelled' });
			}
			if (url.pathname.endsWith('/runs/old'))
				return jsonOk({ run_id: 'old', status: cancelled ? 'cancelled' : 'running' });
			return jsonOk(
				url.searchParams.has('cursor')
					? { items: [{ run_id: 'old', status: 'running' }], next_cursor: null }
					: { items: [{ run_id: 'new', status: 'succeeded' }], next_cursor: 'older' },
			);
		});
		const { result } = renderHookWithClient(
			() => ({ runs: useJobRunsQuery(PID, NID, 'job'), cancel: useCancelJobRun(PID, NID) }),
			{ toaster: false },
		);
		await waitFor(() => expect(result.current.runs.data).toHaveLength(1));
		await act(async () => {
			await result.current.runs.fetchNextPage();
		});
		await waitFor(() => expect(result.current.runs.data).toHaveLength(2));
		await act(async () => {
			await result.current.cancel.mutateAsync({ jobId: 'job', runId: 'old' });
		});
		await waitFor(() =>
			expect(result.current.runs.data?.find((run) => run.run_id === 'old')?.status).toBe(
				'cancelled',
			),
		);
		expect(urlsOf(fetch).filter((url) => url.includes('cursor='))).toHaveLength(1);
	});

	it('keeps observed runs and fresh statuses when a history page arrives after a head poll', async () => {
		const older = deferred<Response>();
		let head = [{ run_id: 'first', status: 'running' }];
		stubFetch(async (input) =>
			new URL(String(input), 'http://localhost').searchParams.has('cursor')
				? older.promise
				: jsonOk({ items: head, next_cursor: 'older' }),
		);
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toHaveLength(1));
		let pending!: Promise<unknown>;
		act(() => {
			pending = result.current.fetchNextPage();
		});
		head = [
			{ run_id: 'new', status: 'succeeded' },
			{ run_id: 'first', status: 'succeeded' },
		];
		await act(async () => {
			await result.current.refetch();
		});
		await act(async () => {
			older.resolve(
				jsonOk({
					items: [
						{ run_id: 'first', status: 'running' },
						{ run_id: 'older', status: 'succeeded' },
					],
					next_cursor: null,
				}),
			);
			await pending;
		});
		await waitFor(() => expect(result.current.data).toHaveLength(3));
		expect(result.current.data?.find((run) => run.run_id === 'first')?.status).toBe('succeeded');
	});

	it('does not fetch runs or history without a selected job', async () => {
		const fetch = stubFetch(async () => {
			throw new Error('Unexpected request');
		});
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, null), {
			toaster: false,
		});
		await act(async () => {
			await result.current.fetchNextPage();
		});
		expect(fetch).not.toHaveBeenCalled();
	});

	it('retains runs through history and head failures, then retries without refetching history', async () => {
		let failHistory = true;
		let failHead = false;
		const fetch = stubFetch(async (input) => {
			const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
			if (cursor ? failHistory : failHead) return jsonError('UNAVAILABLE', 'Runs unavailable', 503);
			return jsonOk({
				items: [{ run_id: cursor ? 'older' : 'newest', status: 'succeeded' }],
				next_cursor: cursor ? null : 'history',
			});
		});
		const { result } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
			toaster: false,
		});
		await waitFor(() => expect(result.current.data).toHaveLength(1));
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.data?.map((run) => run.run_id)).toEqual(['newest']);
		expect(result.current.hasNextPage).toBe(true);
		failHistory = false;
		await act(async () => {
			await result.current.fetchNextPage();
		});
		await waitFor(() => expect(result.current.data).toHaveLength(2));
		failHead = true;
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.data?.map((run) => run.run_id)).toEqual(['newest', 'older']);
		failHead = false;
		await act(async () => {
			await result.current.refetch();
		});
		await waitFor(() => expect(result.current.isError).toBe(false));
		expect(urlsOf(fetch).filter((url) => url.includes('cursor='))).toHaveLength(2);
	});

	it('retains loaded history without polling it, and deduplicates a shifting head', async () => {
		vi.useFakeTimers();
		try {
			let items = [
				{ run_id: 'first', status: 'running' },
				{ run_id: 'second', status: 'succeeded' },
			];
			const fetch = stubFetch(async (input) => {
				const cursor = new URL(String(input), 'http://localhost').searchParams.get('cursor');
				return jsonOk(
					cursor
						? { items: [{ run_id: 'third', status: 'succeeded' }], next_cursor: null }
						: { items, next_cursor: 'history' },
				);
			});
			const { result, unmount } = renderHookWithClient(() => useJobRunsQuery(PID, NID, 'job'), {
				toaster: false,
			});
			await vi.waitFor(() => expect(result.current.data).toHaveLength(2));
			await act(async () => {
				await result.current.fetchNextPage();
			});
			await vi.waitFor(() => expect(result.current.data).toHaveLength(3));
			items = [
				{ run_id: 'new', status: 'running' },
				{ run_id: 'first', status: 'succeeded' },
			];
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			await vi.waitFor(() =>
				expect(result.current.data?.map((run) => run.run_id)).toEqual([
					'new',
					'first',
					'second',
					'third',
				]),
			);
			expect(result.current.data?.find((run) => run.run_id === 'first')?.status).toBe('succeeded');
			items = [{ run_id: 'new', status: 'succeeded' }];
			await act(async () => {
				await vi.advanceTimersByTimeAsync(5_000);
			});
			await vi.waitFor(() =>
				expect(result.current.data?.find((run) => run.run_id === 'first')?.status).toBe(
					'succeeded',
				),
			);
			expect(urlsOf(fetch).filter((url) => url.includes('cursor='))).toHaveLength(1);
			unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('project roster cache', () => {
	it('shares the default active list and retains it across a remount', async () => {
		const fetch = stubFetch(async () => jsonOk({ items: [], next_cursor: null }));
		const first = renderHookWithClient(() => [useProjectRoster(), useProjectsQuery({})], {
			toaster: false,
		});
		await waitFor(() => expect(first.result.current.every((query) => query.isSuccess)).toBe(true));
		expect(fetch).toHaveBeenCalledOnce();
		first.unmount();
		const second = renderHookWithClient(() => useProjectRoster(), {
			toaster: false,
			client: first.client,
		});
		expect(second.result.current.isSuccess).toBe(true);
		expect(fetch).toHaveBeenCalledOnce();
	});
});
