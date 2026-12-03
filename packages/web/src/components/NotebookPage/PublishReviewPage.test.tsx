import { afterEach, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { jsonError, jsonOk, renderWithClient, setupUser } from '@/test/render';
import PublishReviewPage from './PublishReviewPage';

afterEach(() => vi.unstubAllGlobals());

function renderReview() {
	renderWithClient(
		<Routes>
			<Route
				path="/projects/:pid/notebooks/:nid/sessions/:sid/publish/:publishRequestId"
				element={<PublishReviewPage />}
			/>
		</Routes>,
		{
			route: '/projects/p/notebooks/n/sessions/s/publish/review',
		},
	);
}

const branchReview = {
	state: 'pending',
	title: 'Update analysis',
	body: 'Draft',
	repo: 'owner/repo',
	head_branch: 'work',
	base_branch: 'main',
	baseline_commit: 'base',
	working_branch: true,
	files: [],
};

it('lets a disconnected reviewer read the draft and requires their GitHub account to publish', async () => {
	const fetch = vi.fn(async (input: RequestInfo | URL) => {
		const path = String(input);
		if (path.endsWith('/heartbeat')) return jsonOk({ status: 'running' });
		if (path.endsWith('/me/github')) return jsonOk({ account: { connected: false } });
		if (path.includes('/publish-requests/')) return jsonOk(branchReview);
		throw new Error(`Unexpected request ${path}`);
	});
	vi.stubGlobal('fetch', fetch);
	renderReview();
	expect(await screen.findByRole('textbox', { name: 'PR title' })).toHaveValue(branchReview.title);
	expect(screen.getByRole('link', { name: 'Connect GitHub to publish' })).toHaveAttribute(
		'href',
		'/account/github',
	);
	const button = screen.getByRole('button', { name: 'Publish' });
	expect(button).toBeDisabled();
	const requestsBeforeClick = fetch.mock.calls.length;
	await setupUser().click(button);
	expect(fetch).toHaveBeenCalledTimes(requestsBeforeClick);
});

it('submits edited PR text only on confirmation and retries the same request after a failure', async () => {
	const confirm = vi
		.fn()
		.mockReturnValueOnce(jsonError('UNAVAILABLE', 'Provider unavailable', 503))
		.mockImplementation(() => jsonOk({ pull_request_url: 'https://github.com/owner/repo/pull/1' }));
	const dismiss = vi.fn(() => jsonOk({}));
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = String(input);
			if (path.endsWith('/heartbeat')) return jsonOk({ status: 'running' });
			if (path.endsWith('/me/github'))
				return jsonOk({ account: { connected: true, login: 'alice' } });
			if (init?.method === 'DELETE') return dismiss();
			if (path.endsWith('/publish-requests/review/confirm') && init?.method === 'POST')
				return confirm(JSON.parse(String(init.body)));
			if (path.endsWith('/publish-requests/review') && init?.method === 'GET')
				return jsonOk(branchReview);
			throw new Error(`Unexpected request ${init?.method} ${path}`);
		}),
	);
	renderReview();
	const user = setupUser();
	const button = await screen.findByRole('button', { name: 'Publish as @alice' });
	await user.clear(screen.getByRole('textbox', { name: 'Description' }));
	await user.type(screen.getByRole('textbox', { name: 'Description' }), 'Reviewed');
	expect(confirm).not.toHaveBeenCalled();
	await user.click(button);
	await screen.findByText('Provider unavailable');
	expect(dismiss).not.toHaveBeenCalled();
	await user.click(button);
	expect(await screen.findByRole('link', { name: 'View pull request on GitHub' })).toHaveAttribute(
		'href',
		'https://github.com/owner/repo/pull/1',
	);
	expect(confirm.mock.calls).toEqual(
		Array(2).fill([{ title: 'Update analysis', body: 'Reviewed' }]),
	);
	expect(dismiss).not.toHaveBeenCalled();
});

it('keeps an open review alive for longer than the editor idle deadline', async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		const heartbeat = vi.fn(() => jsonOk({ status: 'running' }));
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				const path = String(input);
				if (path.endsWith('/heartbeat')) return heartbeat();
				if (path.endsWith('/me/github')) return jsonOk({ account: { connected: false } });
				return jsonOk(branchReview);
			}),
		);
		renderReview();
		await waitFor(() => expect(heartbeat).toHaveBeenCalledTimes(1));
		for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(120000));
		expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(4);
	} finally {
		vi.useRealTimers();
	}
});

it.each([403, 404])('stops heartbeats when the session responds with %i', async (status) => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		const heartbeat = vi.fn(() =>
			jsonError(status === 403 ? 'FORBIDDEN' : 'NOT_FOUND', 'Session unavailable', status),
		);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: RequestInfo | URL) => {
				const path = String(input);
				if (path.endsWith('/heartbeat')) return heartbeat();
				if (path.endsWith('/me/github'))
					return jsonOk({ account: { connected: true, login: 'alice' } });
				return jsonOk(branchReview);
			}),
		);
		renderReview();
		await screen.findByText('Session unavailable');
		window.dispatchEvent(new Event('focus'));
		await act(() => vi.advanceTimersByTimeAsync(360000));
		expect(heartbeat).toHaveBeenCalledTimes(1);
		expect(screen.getByRole('button', { name: 'Publish as @alice' })).toBeDisabled();
	} finally {
		vi.useRealTimers();
	}
});

it('shows the published PR when the reviewer reopens a completed request', async () => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (input: RequestInfo | URL) =>
			String(input).endsWith('/me/github')
				? jsonOk({ account: { connected: false } })
				: jsonOk({ state: 'published', pull_request_url: 'https://github.com/owner/repo/pull/1' }),
		),
	);
	renderReview();
	expect(await screen.findByRole('link', { name: 'View pull request on GitHub' })).toHaveAttribute(
		'href',
		'https://github.com/owner/repo/pull/1',
	);
	expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull();
});
